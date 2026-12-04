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

function makePorts(
	over: Partial<CoveragePorts> & { trades?: CoverageTrade[] },
) {
	const { logger, lines } = makeLogger();
	const gauges: Array<[string, unknown, number]> = [];
	const metrics: CoverageMetricsSink = {
		setCoverageRatio: (labels, v) => void gauges.push(["ratio", labels, v]),
		setUnknownExchange: (labels, v) => void gauges.push(["unknown", labels, v]),
	};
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
		now: () => H + 75 * 60_000,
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
		});
		const unknown = lines.filter(
			(l) => l.obj.event === EVENT_NAMES.POLY_MIRROR_COVERAGE_UNKNOWN_EXCHANGE,
		);
		expect(unknown).toHaveLength(1);
		expect(unknown[0]?.obj).toMatchObject({
			tx_hash: tx(2),
			emitters: ["0xdead00000000000000000000000000000000beef"],
		});
		expect(gauges).toContainEqual(["unknown", { target: WALLET }, 1]);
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
			deps: {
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
		const { deps, lines } = jobDeps({ listActivity });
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
});
