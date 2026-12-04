// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import {
	MAX_ATTEMPTS_PER_HOUR,
	startMirrorCoverageCanaryJob,
} from "@/bootstrap/jobs/mirror-coverage-canary.job";
import {
	COVERAGE_MAX_RECEIPT_READS_PER_TARGET,
	type CoverageAssignment,
	type CoverageLogger,
	type CoverageMetricsSink,
	type CoveragePorts,
	type CoverageTrade,
	closableHourStartMs,
	evaluateTenantCoverage,
	runCoverageHour,
	walkTradePages,
} from "@/features/copy-trade/coverage-canary";
import { EVENT_NAMES } from "@/shared/observability/events";

const H = Date.parse("2026-12-04T09:00:00.000Z");
const WALLET = "0xrn1000000000000000000000000000000000000a";
const NV2 = "0xe111180000d2663c0091e4f400237545b87b996b";
const tx = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
const trade = (n: number, offsetS = n): CoverageTrade => ({
	txHash: tx(n),
	timestampMs: H + offsetS * 1000,
});

function makeLogger() {
	const lines: Array<{ level: string; obj: Record<string, unknown> }> = [];
	const logger: CoverageLogger & {
		error(obj: Record<string, unknown>, msg: string): void;
	} = {
		info: (obj) => void lines.push({ level: "info", obj }),
		warn: (obj) => void lines.push({ level: "warn", obj }),
		error: (obj) => void lines.push({ level: "error", obj }),
	};
	return { logger, lines };
}

const closed = (lines: Array<{ obj: Record<string, unknown> }>) =>
	lines.filter((l) => l.obj.phase === "hour_closed").map((l) => l.obj);

const sinkInto = (
	gauges: Array<[string, unknown, number]>,
): CoverageMetricsSink => ({
	setCoverageRatio: (labels, v) => void gauges.push(["ratio", labels, v]),
	clearCoverageRatio: (labels) => void gauges.push(["clear_ratio", labels, 0]),
	setUnknownExchange: (labels, v) => void gauges.push(["unknown", labels, v]),
	clearUnknownExchange: (labels) =>
		void gauges.push(["clear_unknown", labels, 0]),
	setLastHourStartSeconds: (v) => void gauges.push(["last_hour", null, v]),
	clearLastHourStartSeconds: () =>
		void gauges.push(["clear_last_hour", null, 0]),
});

function makePorts(
	over: Partial<CoveragePorts> & { trades?: CoverageTrade[] },
) {
	const { logger, lines } = makeLogger();
	const gauges: Array<[string, unknown, number]> = [];
	const metrics = sinkInto(gauges);
	const tenants: CoverageAssignment[] = [
		{
			billingAccountId: "aaaaaaaa-1",
			targetWallet: WALLET,
			policy: "fill_driven",
			activatedAtMs: H - 86_400_000,
		},
	];
	const walkTargetTrades = vi.fn(async () => ({
		complete: true,
		trades: over.trades ?? [],
		pages: 1,
	}));
	const ports: CoveragePorts = {
		listAssignments: async () => tenants,
		walkTargetTrades,
		readDecisionTxs: async () => ({ txHashes: new Set(), truncated: false }),
		readLatestReconcileAsOfMs: async () => null,
		knownExchanges: [NV2],
		logger,
		metrics,
		...over,
	};
	return { ports, lines, gauges, walkTargetTrades };
}

describe("closableHourStartMs", () => {
	it("judges hour H only once H+1h+15m has passed", () => {
		const before = Date.parse("2026-12-04T10:14:59.999Z");
		const at = Date.parse("2026-12-04T10:15:00.000Z");
		expect(closableHourStartMs(before)).toBe(H - 3_600_000);
		expect(closableHourStartMs(at)).toBe(H);
		expect(closableHourStartMs(at + 3_599_999)).toBe(H);
		expect(closableHourStartMs(at + 3_600_000)).toBe(H + 3_600_000);
	});
});

describe("walkTradePages", () => {
	it("walks cursors, lowercases and dedupes tx hashes keeping the earliest timestamp", async () => {
		const pages = [
			{
				rows: [
					{ transactionHash: "0xAB", timestamp: 200 },
					{ transactionHash: "0xcd", timestamp: 150 },
				],
				nextCursor: "c1",
			},
			{
				rows: [{ transactionHash: "0xab", timestamp: 100 }],
				nextCursor: null,
			},
		];
		const seen: Array<string | undefined> = [];
		const walk = await walkTradePages({
			listPage: async (cursor) => {
				seen.push(cursor);
				return pages[seen.length - 1] as (typeof pages)[number];
			},
		});
		expect(seen).toEqual([undefined, "c1"]);
		expect(walk.complete).toBe(true);
		expect(walk.pages).toBe(2);
		expect(walk.trades).toEqual([
			{ txHash: "0xab", timestampMs: 100_000 },
			{ txHash: "0xcd", timestampMs: 150_000 },
		]);
	});

	it("reports an exhausted page budget as incomplete, never as a short list", async () => {
		const walk = await walkTradePages({
			maxPages: 3,
			listPage: async (cursor) => ({
				rows: [{ transactionHash: `0x${cursor ?? "0"}`, timestamp: 1 }],
				nextCursor: `${Number(cursor ?? "0") + 1}`,
			}),
		});
		expect(walk.complete).toBe(false);
		expect(walk.pages).toBe(3);
	});

	it("stops on a repeating cursor instead of looping", async () => {
		const walk = await walkTradePages({
			maxPages: 10,
			listPage: async () => ({ rows: [], nextCursor: "same" }),
		});
		expect(walk.complete).toBe(false);
		expect(walk.pages).toBe(2);
	});
});

describe("evaluateTenantCoverage", () => {
	it("excludes trades before the tenant's activation from the denominator", () => {
		const result = evaluateTenantCoverage({
			trades: [trade(1, 10), trade(2, 700)],
			policy: "fill_driven",
			activatedAtMs: H + 600_000,
			decisionTxs: new Set(),
			latestReconcileAsOfMs: null,
		});
		expect(result.excludedPreActivation).toBe(1);
		expect(result.eligible).toBe(1);
		expect(result.missing.map((t) => t.txHash)).toEqual([tx(2)]);
	});

	it("covers a position-gap trade only when a reconcile snapshot is as-of at or after it", () => {
		const base = {
			trades: [trade(1, 100), trade(2, 2000)],
			policy: "position_gap" as const,
			activatedAtMs: 0,
			decisionTxs: new Set<string>(),
		};
		const stale = evaluateTenantCoverage({
			...base,
			latestReconcileAsOfMs: H + 1000_000,
		});
		expect(stale.covered).toBe(1);
		expect(stale.missing.map((t) => t.txHash)).toEqual([tx(2)]);
		const fresh = evaluateTenantCoverage({
			...base,
			latestReconcileAsOfMs: H + 2000_000,
		});
		expect(fresh.covered).toBe(2);
		const none = evaluateTenantCoverage({
			...base,
			latestReconcileAsOfMs: null,
		});
		expect(none.covered).toBe(0);
	});
});

describe("runCoverageHour", () => {
	const signal = new AbortController().signal;

	it("logs the coverage and missing ratio per (tenant, target) and sets the gauge", async () => {
		const { ports, lines, gauges } = makePorts({
			trades: [trade(1), trade(2), trade(3)],
			readDecisionTxs: async () => ({
				txHashes: new Set([tx(1), tx(2), tx(99)]),
				truncated: false,
			}),
		});
		const outcome = await runCoverageHour(ports, H, { signal });
		expect(outcome.completedWallets).toEqual([WALLET]);
		const [line] = closed(lines);
		expect(line).toMatchObject({
			event: EVENT_NAMES.POLY_MIRROR_COVERAGE_CANARY,
			hour_start: "2026-12-04T09:00:00.000Z",
			billing_account_id: "aaaaaaaa-1",
			target_wallet: WALLET,
			policy: "fill_driven",
			trades: 3,
			covered: 2,
			missing: 1,
			missing_tx_sample: [tx(3)],
		});
		expect(line?.coverage_ratio).toBeCloseTo(2 / 3, 10);
		expect(line?.missing_ratio).toBeCloseTo(1 / 3, 10);
		expect(gauges).toContainEqual([
			"ratio",
			{ tenant: "aaaaaaaa", target: WALLET, policy: "fill_driven" },
			2 / 3,
		]);
	});

	it("walks a target once for every tenant that mirrors it", async () => {
		const second: CoverageAssignment = {
			billingAccountId: "bbbbbbbb-2",
			targetWallet: WALLET.toUpperCase().replace("0X", "0x"),
			policy: "position_gap",
			activatedAtMs: 0,
		};
		const { ports, lines, walkTargetTrades } = makePorts({
			trades: [trade(1, 100)],
			listAssignments: async () => [
				{
					billingAccountId: "aaaaaaaa-1",
					targetWallet: WALLET,
					policy: "fill_driven",
					activatedAtMs: 0,
				},
				second,
			],
			readLatestReconcileAsOfMs: async () => H + 500_000,
		});
		await runCoverageHour(ports, H, { signal });
		expect(walkTargetTrades).toHaveBeenCalledTimes(1);
		expect(walkTargetTrades).toHaveBeenCalledWith(
			expect.objectContaining({
				wallet: WALLET,
				startSec: H / 1000,
				endSec: H / 1000 + 3599,
			}),
		);
		const rows = closed(lines);
		expect(rows.map((r) => [r.policy, r.covered, r.missing])).toEqual([
			["fill_driven", 0, 1],
			["position_gap", 1, 0],
		]);
	});

	it("withholds the ratio and the gauge when a tenant's decisions cannot be read", async () => {
		const { ports, lines, gauges } = makePorts({
			trades: [trade(1)],
			readDecisionTxs: async () => {
				throw new Error("statement timeout");
			},
		});
		const outcome = await runCoverageHour(ports, H, { signal });
		expect(outcome.tenantsUnavailable).toBe(1);
		expect(closed(lines)).toHaveLength(0);
		expect(
			lines.find((l) => l.obj.phase === "tenant_unavailable")?.obj,
		).toMatchObject({
			reason: "decision_read_failed",
		});
		expect(gauges.filter((g) => g[0] === "ratio")).toHaveLength(0);
		expect(gauges.filter((g) => g[0] === "clear_ratio")).toHaveLength(1);
	});

	it("treats a truncated decision read as unavailable, not as missing trades", async () => {
		const { ports, lines } = makePorts({
			trades: [trade(1)],
			readDecisionTxs: async () => ({ txHashes: new Set(), truncated: true }),
		});
		await runCoverageHour(ports, H, { signal });
		expect(closed(lines)).toHaveLength(0);
		expect(
			lines.find((l) => l.obj.phase === "tenant_unavailable")?.obj.reason,
		).toBe("decision_read_truncated");
	});

	it("marks a 429 as retryable and emits no ratio", async () => {
		const { ports, lines } = makePorts({
			walkTargetTrades: async () => {
				throw Object.assign(new Error("cooldown"), { status: 429 });
			},
		});
		const outcome = await runCoverageHour(ports, H, { signal });
		expect(outcome.failedWallets).toEqual([
			{ wallet: WALLET, reason: "rate_limited" },
		]);
		expect(outcome.completedWallets).toEqual([]);
		expect(closed(lines)).toHaveLength(0);
	});

	it("does not judge a target whose walk hit the page budget", async () => {
		const { ports } = makePorts({
			walkTargetTrades: async () => ({
				complete: false,
				trades: [trade(1)],
				pages: 10,
			}),
		});
		const outcome = await runCoverageHour(ports, H, { signal });
		expect(outcome.failedWallets[0]?.reason).toBe("walk_incomplete");
	});

	it("reads at most 20 receipts for undecided txs and counts unknown exchanges", async () => {
		const trades = Array.from({ length: 25 }, (_, i) => trade(i + 1, i + 1));
		const readOrderFilledEmitters = vi.fn(async (hash: string) =>
			hash === tx(2)
				? ["0xDEAD00000000000000000000000000000000beef"]
				: hash === tx(3)
					? []
					: [NV2],
		);
		const { ports, lines, gauges } = makePorts({
			trades,
			readDecisionTxs: async () => ({
				txHashes: new Set([tx(1)]),
				truncated: false,
			}),
			readOrderFilledEmitters,
		});
		await runCoverageHour(ports, H, { signal });
		expect(readOrderFilledEmitters).toHaveBeenCalledTimes(
			COVERAGE_MAX_RECEIPT_READS_PER_TARGET,
		);
		// earliest undecided first; the decided tx(1) is never read
		expect(readOrderFilledEmitters.mock.calls[0]?.[0]).toBe(tx(2));
		expect(readOrderFilledEmitters.mock.calls.some((c) => c[0] === tx(1))).toBe(
			false,
		);
		const [line] = closed(lines);
		expect(line).toMatchObject({
			undecided_target_txs: 24,
			receipts_read: 20,
			receipts_no_order_filled: 1,
			unknown_exchange: 1,
			receipts_enabled: true,
			receipts_truncated: true,
			undecided_receipts_unread: 4,
			undecided_by_emitter: {
				"0xdead00000000000000000000000000000000beef": 1,
				[NV2]: 18,
			},
		});
		const unknown = lines.filter(
			(l) => l.obj.event === EVENT_NAMES.POLY_MIRROR_COVERAGE_UNKNOWN_EXCHANGE,
		);
		expect(unknown).toHaveLength(1);
		expect(unknown[0]?.obj).toMatchObject({
			tx_hash: tx(2),
			emitters: ["0xdead00000000000000000000000000000000beef"],
		});
		// 24 undecided txs but only 20 receipts: the count is partial, so no series.
		expect(gauges.filter((g) => g[0] === "unknown")).toHaveLength(0);
		expect(gauges).toContainEqual(["clear_unknown", { target: WALLET }, 0]);
	});

	it("publishes unknown_exchange only when receipts covered every undecided tx", async () => {
		const readOrderFilledEmitters = vi.fn(async (hash: string) =>
			hash === tx(1) ? ["0xe333000000000000000000000000000000000000"] : [NV2],
		);
		const { ports, lines, gauges } = makePorts({
			trades: [trade(1), trade(2), trade(3)],
			readOrderFilledEmitters,
		});
		await runCoverageHour(ports, H, { signal });
		expect(closed(lines)[0]).toMatchObject({
			receipts_truncated: false,
			unknown_exchange: 1,
			undecided_by_emitter: {
				"0xe333000000000000000000000000000000000000": 1,
				[NV2]: 2,
			},
		});
		expect(gauges).toContainEqual(["unknown", { target: WALLET }, 1]);
	});

	it("withholds unknown_exchange when receipts are disabled or none could be read", async () => {
		const disabled = makePorts({ trades: [trade(1)] });
		await runCoverageHour(disabled.ports, H, { signal });
		expect(disabled.gauges.filter((g) => g[0] === "unknown")).toHaveLength(0);
		expect(disabled.gauges).toContainEqual([
			"clear_unknown",
			{ target: WALLET },
			0,
		]);
		const failing = makePorts({
			trades: [trade(1)],
			readOrderFilledEmitters: async () => null,
		});
		await runCoverageHour(failing.ports, H, { signal });
		expect(failing.gauges.filter((g) => g[0] === "unknown")).toHaveLength(0);
		expect(closed(failing.lines)[0]).toMatchObject({
			receipts_failed: 1,
			undecided_receipts_unread: 1,
			undecided_by_emitter: {},
		});
	});

	it("withholds unknown_exchange when some receipts fail, even if others were read", async () => {
		const { ports, lines, gauges } = makePorts({
			trades: [trade(1), trade(2), trade(3)],
			readOrderFilledEmitters: async (hash) =>
				hash === tx(2) ? null : ["0xe333000000000000000000000000000000000000"],
		});
		await runCoverageHour(ports, H, { signal });
		expect(closed(lines)[0]).toMatchObject({
			receipts_read: 2,
			receipts_failed: 1,
			unknown_exchange: 2,
			undecided_receipts_unread: 1,
		});
		expect(gauges.filter((g) => g[0] === "unknown")).toHaveLength(0);
		expect(gauges).toContainEqual(["clear_unknown", { target: WALLET }, 0]);
	});

	it("does not touch the unknown_exchange gauge once the pass is aborted", async () => {
		const controller = new AbortController();
		const { ports, gauges } = makePorts({
			trades: [trade(1)],
			readOrderFilledEmitters: async () => {
				controller.abort(new Error("stopped"));
				return ["0xe333000000000000000000000000000000000000"];
			},
		});
		await expect(
			runCoverageHour(ports, H, { signal: controller.signal }),
		).rejects.toThrow("stopped");
		expect(gauges.filter((g) => g[0].includes("unknown"))).toHaveLength(0);
	});

	it("bounds both reads at hour end plus the close lag, not at now()", async () => {
		const readDecisionTxs = vi.fn(async (_args: { untilMs: number }) => ({
			txHashes: new Set<string>(),
			truncated: false,
		}));
		const readLatestReconcileAsOfMs = vi.fn(
			async (_args: { untilMs: number }) => null,
		);
		const { ports } = makePorts({
			trades: [trade(1)],
			listAssignments: async () => [
				{
					billingAccountId: "aaaaaaaa-1",
					targetWallet: WALLET,
					policy: "fill_driven",
					activatedAtMs: 0,
				},
				{
					billingAccountId: "bbbbbbbb-2",
					targetWallet: WALLET,
					policy: "position_gap",
					activatedAtMs: 0,
				},
			],
			readDecisionTxs,
			readLatestReconcileAsOfMs,
		});
		await runCoverageHour(ports, H, { signal });
		const bound = H + 3_600_000 + 900_000;
		expect(readDecisionTxs.mock.calls[0]?.[0].untilMs).toBe(bound);
		expect(readLatestReconcileAsOfMs.mock.calls[0]?.[0].untilMs).toBe(bound);
	});

	it("logs the raw denominator as trades plus excluded_pre_activation", async () => {
		const { ports, lines } = makePorts({
			trades: [trade(1, 10), trade(2, 700)],
			listAssignments: async () => [
				{
					billingAccountId: "aaaaaaaa-1",
					targetWallet: WALLET,
					policy: "fill_driven",
					activatedAtMs: H + 600_000,
				},
			],
		});
		await runCoverageHour(ports, H, { signal });
		expect(closed(lines)[0]).toMatchObject({
			trades_total: 2,
			trades: 1,
			excluded_pre_activation: 1,
		});
	});

	it("removes every series of a target whose walk failed", async () => {
		const { ports, gauges } = makePorts({
			walkTargetTrades: async () => {
				throw Object.assign(new Error("cooldown"), { status: 429 });
			},
		});
		await runCoverageHour(ports, H, { signal });
		expect(gauges).toContainEqual([
			"clear_ratio",
			{ tenant: "aaaaaaaa", target: WALLET, policy: "fill_driven" },
			0,
		]);
		expect(gauges).toContainEqual(["clear_unknown", { target: WALLET }, 0]);
	});

	it("removes the ratio series for an hour without trades", async () => {
		const { ports, gauges } = makePorts({ trades: [] });
		await runCoverageHour(ports, H, { signal });
		expect(gauges.filter((g) => g[0] === "clear_ratio")).toHaveLength(1);
	});

	it("reads no receipts when every trade has a decision", async () => {
		const readOrderFilledEmitters = vi.fn(async () => [NV2]);
		const { ports, lines } = makePorts({
			trades: [trade(1), trade(2)],
			readDecisionTxs: async () => ({
				txHashes: new Set([tx(1), tx(2)]),
				truncated: false,
			}),
			readOrderFilledEmitters,
		});
		await runCoverageHour(ports, H, { signal });
		expect(readOrderFilledEmitters).not.toHaveBeenCalled();
		expect(closed(lines)[0]).toMatchObject({
			coverage_ratio: 1,
			missing_ratio: 0,
		});
	});

	it("reports no ratio, not zero, for an hour without trades", async () => {
		const { ports, lines, gauges } = makePorts({ trades: [] });
		await runCoverageHour(ports, H, { signal });
		expect(closed(lines)[0]).toMatchObject({ trades: 0, coverage_ratio: null });
		expect(gauges.filter((g) => g[0] === "ratio")).toHaveLength(0);
	});

	it("is idempotent: a repeated hour emits the same numbers", async () => {
		const { ports, lines } = makePorts({
			trades: [trade(1), trade(2)],
			readDecisionTxs: async () => ({
				txHashes: new Set([tx(1)]),
				truncated: false,
			}),
		});
		await runCoverageHour(ports, H, { signal });
		await runCoverageHour(ports, H, { signal });
		const [first, second] = closed(lines);
		expect(second).toEqual(first);
	});
});

describe("startMirrorCoverageCanaryJob", () => {
	function jobDeps(over: { listActivity: ReturnType<typeof vi.fn> }) {
		const gauges: Array<[string, unknown, number]> = [];
		const { logger, lines } = makeLogger();
		const targetSource = {
			listAllActive: async () => [
				{
					targetRowId: "row-1",
					billingAccountId: "aaaaaaaa-1",
					createdByUserId: "u1",
					targetWallet: WALLET as `0x${string}`,
					mirrorActivatedAt: new Date(H - 86_400_000),
					sizingPolicyKind: "target_percentile_scaled",
				},
			],
		};
		const db = {
			transaction: async (cb: (tx: unknown) => Promise<unknown>) =>
				cb({ execute: async () => [{ tx_hash: tx(1) }] }),
		};
		return {
			lines,
			gauges,
			deps: {
				metrics: sinkInto(gauges),
				db,
				targetSource: targetSource as never,
				dataApiClient: { listActivity: over.listActivity } as never,
				knownExchanges: [NV2],
				logger,
				now: () => H + 75 * 60_000,
				checkMs: 1_000_000,
			},
		};
	}

	it("closes the latest closable hour once and then idles", async () => {
		const listActivity = vi.fn(async (_wallet: string, _params: unknown) => ({
			rows: [
				{ transactionHash: tx(1), timestamp: H / 1000 + 5 },
				{ transactionHash: tx(2), timestamp: H / 1000 + 9 },
			],
			nextCursor: null,
		}));
		const { deps, lines, gauges } = jobDeps({ listActivity });
		const stop = startMirrorCoverageCanaryJob(deps);
		await vi.waitFor(() =>
			expect(lines.some((l) => l.obj.phase === "tick_complete")).toBe(true),
		);
		stop();
		expect(listActivity).toHaveBeenCalledTimes(1);
		expect(listActivity.mock.calls[0]?.[1]).toMatchObject({
			type: "TRADE",
			start: H / 1000,
			end: H / 1000 + 3599,
		});
		expect(closed(lines)[0]).toMatchObject({
			trades: 2,
			covered: 1,
			missing: 1,
			receipts_enabled: false,
		});
		expect(gauges).toContainEqual(["last_hour", null, H / 1000]);
		expect(gauges.filter((g) => g[0] === "ratio")).toHaveLength(1);
	});

	it("gives up on an unreadable target after the attempt budget", async () => {
		const listActivity = vi.fn(async (_wallet: string, _params: unknown) => {
			throw Object.assign(new Error("cooldown"), { status: 429 });
		});
		const { deps, lines } = jobDeps({ listActivity });
		vi.useFakeTimers();
		try {
			const stop = startMirrorCoverageCanaryJob({ ...deps, checkMs: 1_000 });
			await vi.advanceTimersByTimeAsync(10_000);
			stop();
		} finally {
			vi.useRealTimers();
		}
		expect(listActivity).toHaveBeenCalledTimes(MAX_ATTEMPTS_PER_HOUR);
		expect(lines.some((l) => l.obj.phase === "hour_incomplete")).toBe(true);
		expect(closed(lines)).toHaveLength(0);
	});

	it("stop() aborts the in-flight tick and silences it", async () => {
		let seen: AbortSignal | undefined;
		const listActivity = vi.fn(
			(_wallet: string, params: { signal: AbortSignal }) =>
				new Promise<never>((_resolve, reject) => {
					seen = params.signal;
					params.signal.addEventListener("abort", () =>
						reject(new Error("aborted")),
					);
				}),
		);
		const { deps, lines, gauges } = jobDeps({ listActivity });
		const stop = startMirrorCoverageCanaryJob(deps);
		await vi.waitFor(() => expect(listActivity).toHaveBeenCalled());
		stop();
		expect(seen?.aborted).toBe(true);
		await new Promise((r) => setTimeout(r, 20));
		const after = lines.filter(
			(l) => l.level === "error" || l.obj.phase === "target_unavailable",
		);
		expect(after).toHaveLength(0);
		expect(
			gauges.filter((g) => g[0] === "ratio" || g[0] === "last_hour"),
		).toHaveLength(0);
		expect(gauges).toContainEqual(["clear_last_hour", null, 0]);
	});
});
