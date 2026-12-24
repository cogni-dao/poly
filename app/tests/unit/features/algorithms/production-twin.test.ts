// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/algorithms/production-twin`
 * Purpose: The falsifiers of the design atom `production-twin` (task.1791071152): the skew fold,
 *   the match rule (version key AND policy hash), the follower plan (owner choice, resume marker,
 *   backwards revisions), the skew calculator's journal epoch, the delta's cohort rule, and the
 *   stamp service's no-read 404 path. Pure; no database, no network.
 * Links: https://poly.cognidao.org/knowledge/production-twin
 */

import type { PolyMakerTwinSettled } from "@cogni/poly-node-contracts";
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import {
	compareTwinSettled,
	createTwinVersionSkewCalculator,
} from "@/bootstrap/capabilities/twin-calculators";
import { createTwinSourceService } from "@/bootstrap/twin/twin-source-service";
import { MARKET_MAKER_REFERENCE_CONFIG } from "@/features/algorithms/market-maker/presets";
import {
	foldTwinSkew,
	makerFollowedPolicyHash,
	makerPolicyHash,
	planTwinFollow,
	resolveMakerVersion,
	sourceSideOf,
	TWIN_ROW_REFRESH_MS,
	type TwinStateRow,
	twinStateOf,
} from "@/features/algorithms/market-maker/twin";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T = Date.parse("2026-12-18T21:00:00.000Z");
const MAKER = "poly.market-maker.two-sided";
const DIGEST = "46037dc0cb10916235b0bf6daabd09145b240b58";

const market = {
	kind: "ranked_universe",
	liveSlots: 4,
} as unknown as Record<string, unknown>;
const policy = (
	maxMarkets: number,
	risk: Record<string, number>,
): Record<string, unknown> => ({
	market: { ...market, liveSlots: maxMarkets },
	config: MARKET_MAKER_REFERENCE_CONFIG,
	maxMarkets,
	risk,
});
const REV22 = policy(4, {
	nightLossStopUsd: 40,
	lossBudgetUsd: 50,
	maxOpenCostUsd: 500,
});
const REV19 = policy(2, {
	nightLossStopUsd: 20,
	lossBudgetUsd: 50,
	maxOpenCostUsd: 120,
});

function running(entryConfig: unknown, digest = DIGEST) {
	return resolveMakerVersion({
		algorithmId: MAKER,
		revision: 22,
		desiredEnabled: true,
		entryConfig,
		observation: {
			observedRevision: 22,
			status: "ENABLED",
			availabilityReason: null,
			plannerDigest: digest,
		},
	});
}

describe("foldTwinSkew", () => {
	it("reads 0 skew hours for 7 healthy days refreshed every 120 s", () => {
		const rows: TwinStateRow[] = [
			{
				startedAt: T - 8 * DAY,
				lastSeenAt: T - 8 * DAY,
				state: "match",
				reason: null,
			},
		];
		// One row per state; refreshes move last_seen_at forward.
		const lastSeen = T - TWIN_ROW_REFRESH_MS;
		rows[0] = { ...(rows[0] as TwinStateRow), lastSeenAt: lastSeen };
		const fold = foldTwinSkew(rows, { startMs: T - 7 * DAY, endMs: T });
		expect(fold.skewMs).toBe(0);
		expect(fold.matchMs).toBe(7 * DAY);
	});

	it("counts a dead follower's gap and unknown time as skew, by reason", () => {
		const rows: TwinStateRow[] = [
			{
				startedAt: T - 10 * HOUR,
				lastSeenAt: T - 6 * HOUR,
				state: "match",
				reason: null,
			},
			{
				startedAt: T - 3 * HOUR,
				lastSeenAt: T - 2 * HOUR,
				state: "unknown",
				reason: "twin_unknown",
			},
			{
				startedAt: T - 2 * HOUR,
				lastSeenAt: T,
				state: "source_off",
				reason: null,
			},
		];
		const fold = foldTwinSkew(rows, { startMs: T - 10 * HOUR, endMs: T });
		expect(fold.sourceOffMs).toBe(2 * HOUR);
		expect(fold.byReasonMs.twin_unknown).toBe(HOUR);
		// Coverage of the first row ends at last_seen + 210 s; the rest of the gap is uncovered.
		expect(fold.uncoveredMs).toBe(3 * HOUR - 210_000);
		expect(fold.skewMs).toBe(HOUR + 3 * HOUR - 210_000);
	});
});

describe("twinStateOf", () => {
	it("reads revision 22 vs a twin copy of revision 19 as skew (policy), not match", () => {
		const v = running(MARKET_MAKER_REFERENCE_CONFIG);
		expect(v.state).toBe("known");
		const state = twinStateOf({
			source: {
				version: v,
				followedPolicyHash: makerFollowedPolicyHash(REV22),
			},
			twin: {
				version: v,
				followedPolicyHash: makerFollowedPolicyHash(REV19),
			},
		});
		expect(state).toEqual({ state: "skew", reason: "policy" });
	});

	it("reads match only when key and followed policy hash are equal", () => {
		const v = running(MARKET_MAKER_REFERENCE_CONFIG);
		expect(
			twinStateOf({
				source: {
					version: v,
					followedPolicyHash: makerFollowedPolicyHash(REV22),
				},
				twin: {
					version: v,
					followedPolicyHash: makerFollowedPolicyHash(REV22),
				},
			}),
		).toEqual({ state: "match", reason: null });
	});

	it("fails closed as unknown when either side lacks a followed policy hash", () => {
		const v = running(MARKET_MAKER_REFERENCE_CONFIG);
		const hash = makerFollowedPolicyHash(REV22);
		expect(
			twinStateOf({
				source: { version: v, followedPolicyHash: null },
				twin: { version: v, followedPolicyHash: hash },
			}),
		).toEqual({ state: "unknown", reason: "source_unknown" });
		expect(
			twinStateOf({
				source: { version: v, followedPolicyHash: hash },
				twin: { version: v, followedPolicyHash: null },
			}),
		).toEqual({ state: "unknown", reason: "twin_unknown" });
		expect(
			twinStateOf({
				source: { version: v, followedPolicyHash: null },
				twin: { version: v, followedPolicyHash: null },
			}),
		).toEqual({ state: "unknown", reason: "source_unknown" });
	});

	it("names a planner difference first", () => {
		const s = running(MARKET_MAKER_REFERENCE_CONFIG);
		const t = running(MARKET_MAKER_REFERENCE_CONFIG, "f".repeat(40));
		expect(
			twinStateOf({
				source: {
					version: s,
					followedPolicyHash: makerFollowedPolicyHash(REV22),
				},
				twin: {
					version: t,
					followedPolicyHash: makerFollowedPolicyHash(REV22),
				},
			}),
		).toEqual({ state: "skew", reason: "planner" });
	});

	it("reads a risk-only difference via sourceSideOf as match while keeping full policy_hash distinct (bug.5339)", () => {
		const v = running(MARKET_MAKER_REFERENCE_CONFIG);
		expect(v.state).toBe("known");
		if (v.state !== "known") return;
		const twinRiskPolicy = policy(4, {
			nightLossStopUsd: 40,
			lossBudgetUsd: 50,
			maxOpenCostUsd: 1200,
		});
		const stamp = {
			control: { revision: 22, desired_enabled: true, policy: REV22 },
			policy_hash: makerPolicyHash(REV22),
			version: { key: v.key, state: "known" as const, reason: null },
			settled: null,
			settled_reason: "not_requested",
		};
		expect(makerPolicyHash(REV22)).not.toBe(makerPolicyHash(twinRiskPolicy));
		expect(
			twinStateOf({
				source: sourceSideOf(stamp),
				twin: {
					version: v,
					followedPolicyHash: makerFollowedPolicyHash(twinRiskPolicy),
				},
			}),
		).toEqual({ state: "match", reason: null });
	});

	it("treats a stamp missing followed policy fields as unknown, never match", () => {
		const v = running(MARKET_MAKER_REFERENCE_CONFIG);
		expect(v.state).toBe("known");
		if (v.state !== "known") return;
		const partialStamp = {
			control: {
				revision: 22,
				desired_enabled: true,
				policy: { risk: { maxOpenCostUsd: 800 } },
			},
			policy_hash: makerPolicyHash({ risk: { maxOpenCostUsd: 800 } }),
			version: { key: v.key, state: "known" as const, reason: null },
			settled: null,
			settled_reason: "not_requested",
		};
		const side = sourceSideOf(partialStamp);
		expect(side.followedPolicyHash).toBeNull();
		expect(
			twinStateOf({
				source: side,
				twin: {
					version: v,
					followedPolicyHash: makerFollowedPolicyHash(REV22),
				},
			}),
		).toEqual({ state: "unknown", reason: "source_unknown" });
		expect(
			twinStateOf({
				source: side,
				twin: { version: v, followedPolicyHash: null },
			}),
		).toEqual({ state: "unknown", reason: "source_unknown" });
	});

	it("keeps an unconfirmed runtime unknown, never a match", () => {
		const v = resolveMakerVersion({
			algorithmId: MAKER,
			revision: 18,
			desiredEnabled: true,
			entryConfig: MARKET_MAKER_REFERENCE_CONFIG,
			observation: {
				observedRevision: 15,
				status: "ENABLED",
				availabilityReason: "revision_mismatch",
				plannerDigest: DIGEST,
			},
		});
		expect(v).toEqual({ state: "unknown", reason: "revision_unconfirmed" });
	});
});

describe("planTwinFollow", () => {
	const source = { revision: 22, effectiveConfig: REV22 };
	const ownerDisable = {
		actorIsFollower: false,
		action: "disable",
		idempotencyKey: "owner-1",
	};

	it("cycles an enabled twin: disable, configure, enable with chained revisions", () => {
		const plan = planTwinFollow({
			source,
			twin: { revision: 18, desiredEnabled: true, effectiveConfig: REV19 },
			lastTwinCommand: null,
			lastSourceRevision: 19,
		});
		expect(plan.kind).toBe("apply");
		if (plan.kind !== "apply") return;
		expect(plan.steps.map((s) => [s.action, s.expectedRevision])).toEqual([
			["disable", 18],
			["configure", 19],
			["enable", 20],
		]);
		expect(plan.steps[0]?.idempotencyKey).toBe("twin-follow:22:18:disable");
	});

	it("never writes a twin the owner disabled, even after a production policy change", () => {
		const plan = planTwinFollow({
			source,
			twin: { revision: 19, desiredEnabled: false, effectiveConfig: REV19 },
			lastTwinCommand: ownerDisable,
			lastSourceRevision: 19,
		});
		expect(plan).toEqual({ kind: "none", reason: "twin_off_by_owner" });
	});

	it("never writes a never-configured twin", () => {
		const plan = planTwinFollow({
			source,
			twin: { revision: 1, desiredEnabled: false, effectiveConfig: null },
			lastTwinCommand: null,
			lastSourceRevision: null,
		});
		expect(plan).toEqual({ kind: "none", reason: "twin_off_by_owner" });
	});

	it("resumes after a crash or refused enable that followed a follower configure", () => {
		const plan = planTwinFollow({
			source,
			twin: { revision: 20, desiredEnabled: false, effectiveConfig: REV22 },
			lastTwinCommand: {
				actorIsFollower: true,
				action: "configure",
				idempotencyKey: "twin-follow:22:19:configure",
			},
			lastSourceRevision: 22,
		});
		expect(plan.kind).toBe("apply");
		if (plan.kind !== "apply") return;
		expect(plan.steps.map((s) => s.action)).toEqual(["enable"]);
	});

	it("finishes the cycle after a crash between disable and configure", () => {
		const plan = planTwinFollow({
			source,
			twin: { revision: 19, desiredEnabled: false, effectiveConfig: REV19 },
			lastTwinCommand: {
				actorIsFollower: true,
				action: "disable",
				idempotencyKey: "twin-follow:22:18:disable",
			},
			lastSourceRevision: 22,
		});
		expect(plan.kind === "apply" && plan.steps.map((s) => s.action)).toEqual([
			"configure",
			"enable",
		]);
	});

	describe("risk is the twin owner's (bug.5244)", () => {
		const TWIN_RISK = {
			nightLossStopUsd: 40,
			lossBudgetUsd: 50,
			maxOpenCostUsd: 1200,
		};
		const REV22_TWIN_RISK = policy(4, TWIN_RISK);
		const followerDisable = {
			actorIsFollower: true,
			action: "disable",
			idempotencyKey: "twin-follow:40:8:disable",
		};

		it("writes nothing to an enabled twin that differs only in risk", () => {
			expect(
				planTwinFollow({
					source,
					twin: {
						revision: 9,
						desiredEnabled: true,
						effectiveConfig: REV22_TWIN_RISK,
					},
					lastTwinCommand: null,
					lastSourceRevision: 22,
				}),
			).toEqual({ kind: "none", reason: "in_sync" });
		});

		it("re-enables a follower-disabled twin that differs only in risk, with no configure", () => {
			const plan = planTwinFollow({
				source,
				twin: {
					revision: 9,
					desiredEnabled: false,
					effectiveConfig: REV22_TWIN_RISK,
				},
				lastTwinCommand: followerDisable,
				lastSourceRevision: 22,
			});
			expect(plan.kind === "apply" && plan.reason).toBe("resume_enable");
			expect(plan.kind === "apply" && plan.steps.map((s) => s.action)).toEqual([
				"enable",
			]);
		});

		it("never writes an owner-disabled twin that differs only in risk", () => {
			expect(
				planTwinFollow({
					source,
					twin: {
						revision: 9,
						desiredEnabled: false,
						effectiveConfig: REV22_TWIN_RISK,
					},
					lastTwinCommand: ownerDisable,
					lastSourceRevision: 22,
				}),
			).toEqual({ kind: "none", reason: "twin_off_by_owner" });
		});

		it("configures production's market, config and maxMarkets with the twin's own risk", () => {
			const plan = planTwinFollow({
				source,
				twin: {
					revision: 18,
					desiredEnabled: true,
					effectiveConfig: policy(2, TWIN_RISK),
				},
				lastTwinCommand: null,
				lastSourceRevision: 19,
			});
			expect(plan.kind).toBe("apply");
			if (plan.kind !== "apply") return;
			expect(plan.policy).toEqual({ ...REV22, risk: TWIN_RISK });
			expect(plan.steps.map((s) => s.action)).toEqual([
				"disable",
				"configure",
				"enable",
			]);
		});

		it("carries the twin's own risk through a resumed cycle", () => {
			const plan = planTwinFollow({
				source,
				twin: {
					revision: 19,
					desiredEnabled: false,
					effectiveConfig: policy(2, TWIN_RISK),
				},
				lastTwinCommand: followerDisable,
				lastSourceRevision: 22,
			});
			expect(plan.kind === "apply" && plan.reason).toBe("resume_cycle");
			expect(plan.kind === "apply" && plan.policy).toEqual({
				...REV22,
				risk: TWIN_RISK,
			});
		});

		it("falls back to the source's risk when the twin has none", () => {
			const { risk: _risk, ...noRisk } = REV19;
			const plan = planTwinFollow({
				source,
				twin: { revision: 18, desiredEnabled: true, effectiveConfig: noRisk },
				lastTwinCommand: null,
				lastSourceRevision: 19,
			});
			expect(plan.kind === "apply" && plan.policy).toEqual(REV22);
		});

		it("reads a risk-only difference as match in the journal (bug.5339)", () => {
			expect(
				twinStateOf({
					source: {
						version: running(MARKET_MAKER_REFERENCE_CONFIG),
						followedPolicyHash: makerFollowedPolicyHash(REV22),
					},
					twin: {
						version: running(MARKET_MAKER_REFERENCE_CONFIG),
						followedPolicyHash: makerFollowedPolicyHash(REV22_TWIN_RISK),
					},
				}),
			).toEqual({ state: "match", reason: null });
		});

		it("refuses a partial source policy missing followed fields as source_policy_unavailable", () => {
			expect(
				planTwinFollow({
					source: { revision: 22, effectiveConfig: { risk: TWIN_RISK } },
					twin: {
						revision: 9,
						desiredEnabled: true,
						effectiveConfig: REV22_TWIN_RISK,
					},
					lastTwinCommand: null,
					lastSourceRevision: 22,
				}),
			).toEqual({ kind: "none", reason: "source_policy_unavailable" });
		});
	});

	it("refuses a source revision lower than the journal's newest", () => {
		expect(
			planTwinFollow({
				source: { revision: 21, effectiveConfig: REV22 },
				twin: { revision: 18, desiredEnabled: true, effectiveConfig: REV19 },
				lastTwinCommand: null,
				lastSourceRevision: 22,
			}),
		).toEqual({ kind: "none", reason: "source_revision_backwards" });
	});
});

describe("poly.twin-version-skew@1", () => {
	const ctx: CalculatorContext = {
		window: {
			start: new Date(T - 7 * DAY).toISOString(),
			end: new Date(T).toISOString(),
		},
		signal: new AbortController().signal,
		budget: {
			timeoutMs: 8000,
			maxSourceCalls: 1,
			maxRows: 1,
			maxResponseBytes: 1,
		},
		read: (source) => source(new AbortController().signal, ctx.budget),
	};
	const params = {
		algorithm_id: MAKER,
		twin_billing_account_id: "6ff6ea71-3a86-4a65-b3ed-435df1e27b0d",
		days: 7,
	};

	it("reads building (insufficient_history), not hours, for a 3-day-old journal", async () => {
		const calc = createTwinVersionSkewCalculator({
			environment: "preview",
			readJournal: async () => ({
				rows: [
					{
						startedAt: T - 3 * DAY,
						lastSeenAt: T,
						state: "match",
						reason: null,
					},
				],
				firstStartedAtMs: T - 3 * DAY,
			}),
		});
		const sample = await calc.compute(params, ctx);
		expect(sample.complete).toBe(false);
		expect(sample.reason).toBe("insufficient_history");
	});

	it("reads unavailable with no journal row at all", async () => {
		const calc = createTwinVersionSkewCalculator({
			environment: "preview",
			readJournal: async () => ({ rows: [], firstStartedAtMs: null }),
		});
		const sample = await calc.compute(params, ctx);
		expect(sample.reason).toBe("history_unavailable");
	});

	it("reads skew hours once the journal covers the window", async () => {
		const calc = createTwinVersionSkewCalculator({
			environment: "preview",
			readJournal: async () => ({
				rows: [
					{
						startedAt: T - 8 * DAY,
						lastSeenAt: T - 2 * HOUR,
						state: "match",
						reason: null,
					},
					{
						startedAt: T - 2 * HOUR,
						lastSeenAt: T,
						state: "skew",
						reason: "policy",
					},
				],
				firstStartedAtMs: T - 8 * DAY,
			}),
		});
		const sample = await calc.compute(params, ctx);
		expect(sample.complete).toBe(true);
		expect(sample.value).toBe(2);
	});
});

describe("compareTwinSettled", () => {
	const settled = (
		over: Partial<PolyMakerTwinSettled> = {},
	): PolyMakerTwinSettled => ({
		window_start: new Date(T - 7 * DAY).toISOString(),
		window_end: new Date(T).toISOString(),
		read_at: new Date(T + 60_000).toISOString(),
		outcomes_as_of: new Date(T).toISOString(),
		modes: ["paper"],
		markets: 3,
		fills: 10,
		net_pnl_usdc: 1.5,
		lookback_complete: true,
		fill_size_unknown: 0,
		unknown_fee_fills: 0,
		net_short_tokens: 0,
		outcome_conflicts: 0,
		...over,
	});

	it("gives the absolute delta inside the cohort gap", () => {
		const r = compareTwinSettled({
			output: "net_pnl_abs_delta",
			source: settled({ modes: ["live"], net_pnl_usdc: -2 }),
			twin: settled({ read_at: new Date(T + 10 * 60_000).toISOString() }),
			engineEndMs: T,
			sourceOffMs: 0,
		});
		expect(r).toEqual({ status: "ok", value: 3.5, signed: 3.5 });
	});

	it("refuses a 20-minute read gap as cohort_skew", () => {
		const r = compareTwinSettled({
			output: "fills_abs_delta",
			source: settled(),
			twin: settled({ read_at: new Date(T + 21 * 60_000).toISOString() }),
			engineEndMs: T,
			sourceOffMs: 0,
		});
		expect(r.status === "refused" && r.refusal.detail).toBe("cohort_skew");
	});

	it("names the refusing side and never reads 0", () => {
		const r = compareTwinSettled({
			output: "net_pnl_abs_delta",
			source: settled({ unknown_fee_fills: 2 }),
			twin: settled(),
			engineEndMs: T,
			sourceOffMs: 0,
		});
		expect(r.status === "refused" && r.refusal.detail).toBe(
			"source:fee_basis_unavailable:2",
		);
	});

	it("refuses a stamp window that is not 7 days ending on a whole hour", () => {
		const r = compareTwinSettled({
			output: "fills_abs_delta",
			source: settled({
				window_start: new Date(T - 30 * DAY).toISOString(),
			}),
			twin: settled(),
			engineEndMs: T,
			sourceOffMs: 0,
		});
		expect(r.status === "refused" && r.refusal.detail).toBe(
			"stamp_window_invalid",
		);
	});

	it("refuses a window with source-off time", () => {
		const r = compareTwinSettled({
			output: "fills_abs_delta",
			source: settled(),
			twin: settled(),
			engineEndMs: T,
			sourceOffMs: HOUR,
		});
		expect(r.status === "refused" && r.refusal.detail).toBe(
			"source_off_in_window",
		);
	});
});

describe("twin source service", () => {
	it("answers not_configured with no read when no source is named", async () => {
		const readSide = vi.fn();
		const readNetPnl = vi.fn();
		const service = createTwinSourceService({
			sourceAccountId: null,
			readSide,
			readNetPnl,
		});
		expect(await service({ settled: true })).toEqual({
			status: "not_configured",
		});
		expect(readSide).not.toHaveBeenCalled();
		expect(readNetPnl).not.toHaveBeenCalled();
	});
});
