// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/assignment-guards/guard`
 * Purpose: The assignment guard's halt state machine (story.5046) on its own.
 *   The lane-level parity cases (night stop, budget, open cost, unreadable,
 *   pre-start, stale reads across Off/On per bug.5180, slot capacity) stay in
 *   `market-maker-lane.test.ts` and now run through this guard.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate
 */

import { MarketMakerRiskPolicySchema } from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import {
	type AssignmentGuardContext,
	type AssignmentRiskReading,
	createAssignmentRiskGuard,
	createAssignmentRiskReader,
	eventKeyOfMark,
	GUARD_UNREADABLE_HALT_AFTER,
	guardNightStartMs,
	measureAssignmentRisk,
	scopedExposureCapacityUsd,
} from "@/features/assignment-guards";

const NOW = Date.parse("2026-12-19T02:00:00Z");
const LIMITS = {
	nightLossStopUsd: 30,
	lossBudgetUsd: 100,
	maxOpenCostUsd: 100,
	startMs: NOW - 86_400_000,
};

function ctx(nowMs = NOW, live = true): AssignmentGuardContext {
	const log = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: () => log,
	};
	return {
		log: log as unknown as AssignmentGuardContext["log"],
		nowMs,
		live,
		activeMarkets: 0,
	};
}

function reading(
	over: Partial<AssignmentRiskReading> = {},
	nowMs = NOW,
): AssignmentRiskReading {
	return {
		nightStartMs: guardNightStartMs(nowMs),
		nightLossUsd: 0,
		totalLossUsd: 0,
		openCostUsd: 0,
		unmarkedShares: 0,
		...over,
	};
}

describe("assignment guard (story.5046)", () => {
	it("holds a night stop for the rest of the night even after the loss recovers, then lifts next night", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		const tripped = guard.readingArrived(reading({ nightLossUsd: 30 }), ctx());
		expect(tripped).toMatchObject({ kind: "halt", reason: "night_loss_stop" });
		if (tripped.kind !== "halt") throw new Error("expected halt");
		expect(guard.recordHalt(tripped.reason, tripped.reading)).toBe(true);

		const recovered = guard.readingArrived(
			reading({ nightLossUsd: -10 }),
			ctx(),
		);
		expect(recovered).toEqual({
			kind: "refuse",
			stopReason: "night_loss_stop",
		});

		const nextNight = NOW + 86_400_000;
		expect(
			guard.readingArrived(reading({}, nextNight), ctx(nextNight)),
		).toEqual({ kind: "admit", stopReason: null });
		expect(guard.haltReason()).toBeNull();
	});

	it("keeps a spent budget refused before any read in this process", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		const v = guard.readingArrived(reading({ totalLossUsd: 100 }), ctx());
		expect(v).toMatchObject({ kind: "halt", reason: "loss_budget_spent" });
		guard.recordHalt("loss_budget_spent", reading({ totalLossUsd: 100 }));
		expect(guard.refuseBeforeRead(ctx())).toEqual({
			kind: "refuse",
			stopReason: "loss_budget_spent",
		});
	});

	it("retries nine failed reads, gives up on the tenth, and a reset (execution off) starts the count over (bug.5263)", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		const fail = () => guard.readFailed(new TypeError("down"), ctx());
		expect(GUARD_UNREADABLE_HALT_AFTER).toBe(10);
		for (let i = 1; i < GUARD_UNREADABLE_HALT_AFTER; i++) {
			expect(fail()).toEqual({
				kind: "refuse",
				stopReason: "risk_read_failed",
			});
		}
		guard.resetFailures();
		for (let i = 1; i < GUARD_UNREADABLE_HALT_AFTER; i++) {
			expect(fail()).toEqual({
				kind: "refuse",
				stopReason: "risk_read_failed",
			});
		}
		expect(fail()).toMatchObject({
			kind: "halt",
			reason: "risk_unreadable",
			consecutiveFailures: GUARD_UNREADABLE_HALT_AFTER,
		});
	});

	it("logs one line per failed read, each with its count, and a good reading resets the count (bug.5263)", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		const lines: Record<string, unknown>[] = [];
		const c = {
			...ctx(),
			log: {
				...ctx().log,
				warn: (f: Record<string, unknown>) => lines.push(f),
			},
		} as ReturnType<typeof ctx>;
		for (let i = 0; i < 3; i++) guard.readFailed(new TypeError("down"), c);
		expect(lines.map((l) => l.consecutive_failures)).toEqual([1, 2, 3]);
		expect(lines[2]).toMatchObject({
			phase: "risk_read_failed",
			halt_after: GUARD_UNREADABLE_HALT_AFTER,
		});
		guard.readingArrived(reading({}), ctx());
		guard.readFailed(new TypeError("down"), c);
		expect(lines.at(-1)?.consecutive_failures).toBe(1);
	});

	it("gives a new slot zero capacity without a reading, and its share of headroom with one", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		expect(guard.slotCapUsd(60, 4)).toBe(0);
		guard.readingArrived(reading({ openCostUsd: 20 }), ctx());
		expect(guard.slotCapUsd(60, 4)).toBe(20);
		guard.invalidate();
		expect(guard.slotCapUsd(60, 4)).toBe(0);
	});

	it("fails closed without a reader and admits nothing before the risk start", async () => {
		const guard = createAssignmentRiskGuard({
			limits: { ...LIMITS, startMs: NOW + 60_000 },
		});
		await expect(guard.read()).rejects.toThrow("risk_reader_missing");
		expect(guard.refuseBeforeRead(ctx())).toEqual({
			kind: "refuse",
			stopReason: "canary_not_started",
		});
	});

	it("changes no stop reason for a caller that is no longer live", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		expect(
			guard.readingArrived(reading({ nightLossUsd: 30 }), ctx(NOW, false)),
		).toEqual({ kind: "refuse" });
		expect(guard.readFailed(new Error("x"), ctx(NOW, false))).toEqual({
			kind: "refuse",
		});
	});
});

describe("assignment risk reader rewards income offset (task.1791071340)", () => {
	const WALLET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
	const COND =
		"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const exposureRow = {
		market_id: `prediction-market:polymarket:${COND}`,
		executed_usdc: 40,
		executed_shares: 20,
		order_count: 1,
		token_id: "12345",
	};

	const baseDeps = () => ({
		limits: LIMITS,
		algorithmId: "poly.rewards-maker",
		now: () => NOW,
		exposureWindows: vi.fn(async () => ({
			total: [exposureRow],
			night: [exposureRow],
		})),
		readMarks: vi.fn(async () => [
			{
				conditionId: COND,
				closed: false,
				tokens: [{ tokenId: "12345" }],
				outcomePrices: [0.5],
			},
		]),
	});

	it("preserves ABSENT_IS_OLD when readRewardsIncome is omitted", async () => {
		const read = createAssignmentRiskReader(baseDeps());
		const r = await read();
		expect(r.totalLossUsd).toBeCloseTo(30, 6);
		expect(r.nightLossUsd).toBeCloseTo(30, 6);
		expect(r.openCostUsd).toBeCloseTo(40, 6);
	});

	it("subtracts verified rewards from totalLossUsd and nightLossUsd without altering openCostUsd", async () => {
		const readRewardsIncome = vi.fn(async () => ({
			totalUsd: 12.5,
			nightUsd: 4,
			complete: true,
		}));
		const onRewardsIncomeError = vi.fn();
		const read = createAssignmentRiskReader({
			...baseDeps(),
			walletAddress: WALLET.toUpperCase().replace("0X", "0x"),
			readRewardsIncome,
			onRewardsIncomeError,
		});
		const r = await read();
		expect(readRewardsIncome).toHaveBeenCalledWith(
			expect.objectContaining({
				algorithm_id: "poly.rewards-maker",
				wallet_address: WALLET,
			}),
		);
		expect(r.totalLossUsd).toBeCloseTo(17.5, 6);
		expect(r.nightLossUsd).toBeCloseTo(26, 6);
		expect(r.openCostUsd).toBeCloseTo(40, 6);
		expect(onRewardsIncomeError).not.toHaveBeenCalled();
	});

	it("stays silent on zero-row wallets (no warning noise) and credits 0", async () => {
		const onRewardsIncomeError = vi.fn();
		const read = createAssignmentRiskReader({
			...baseDeps(),
			walletAddress: WALLET,
			readRewardsIncome: async () => ({
				totalUsd: 0,
				nightUsd: 0,
				complete: true,
			}),
			onRewardsIncomeError,
		});
		const r = await read();
		expect(r.totalLossUsd).toBeCloseTo(30, 6);
		expect(r.nightLossUsd).toBeCloseTo(30, 6);
		expect(onRewardsIncomeError).not.toHaveBeenCalled();
	});

	it("conservatively credits 0 on throw, incomplete, NaN, or negative rewards", async () => {
		for (const impl of [
			async () => {
				throw new Error("db_timeout");
			},
			async () => ({ totalUsd: 10, nightUsd: 5, complete: false }),
			async () => ({ totalUsd: Number.NaN, nightUsd: 0, complete: true }),
			async () => ({ totalUsd: -5, nightUsd: 2, complete: true }),
		]) {
			const onRewardsIncomeError = vi.fn();
			const read = createAssignmentRiskReader({
				...baseDeps(),
				walletAddress: WALLET,
				readRewardsIncome: impl,
				onRewardsIncomeError,
			});
			const r = await read();
			expect(r.totalLossUsd).toBeCloseTo(30, 6);
			expect(r.nightLossUsd).toBeCloseTo(30, 6);
			expect(r.openCostUsd).toBeCloseTo(40, 6);
		}
	});

	it("skips readRewardsIncome when walletAddress is missing or invalid", async () => {
		const readRewardsIncome = vi.fn(async () => ({
			totalUsd: 20,
			nightUsd: 20,
			complete: true,
		}));
		const read = createAssignmentRiskReader({
			...baseDeps(),
			walletAddress: "not-a-wallet",
			readRewardsIncome,
		});
		const r = await read();
		expect(readRewardsIncome).not.toHaveBeenCalled();
		expect(r.totalLossUsd).toBeCloseTo(30, 6);
	});
});

describe("assignment guard e-process integration (task.1791071403)", () => {
	const E_CFG = { alpha: 0.05, rMin: 0, minSettledMarkets: 1 };
	const E_LIMITS = { ...LIMITS, eProcess: E_CFG };

	it("orders permanent stops before night_loss_stop and upgrades a latched night stop immediately", () => {
		const guard = createAssignmentRiskGuard({ limits: E_LIMITS });
		const triggeredE = {
			eValue: 25,
			threshold: 20,
			settledMarkets: 12,
			meanNormalizedReturn: -0.3,
			triggered: true,
		};

		// Simultaneous e_process_kill + night_loss_stop -> e_process_kill wins.
		expect(
			guard.readingArrived(
				reading({ nightLossUsd: 40, eProcess: triggeredE }),
				ctx(),
			),
		).toMatchObject({ kind: "halt", reason: "e_process_kill" });

		// Simultaneous loss_budget_spent + e_process_kill -> loss_budget_spent wins.
		expect(
			guard.readingArrived(
				reading({ totalLossUsd: 120, eProcess: triggeredE }),
				ctx(),
			),
		).toMatchObject({ kind: "halt", reason: "loss_budget_spent" });

		// Upgrade an already-latched night_loss_stop immediately.
		const nightHalt = guard.readingArrived(
			reading({ nightLossUsd: 35 }),
			ctx(),
		);
		expect(nightHalt).toMatchObject({
			kind: "halt",
			reason: "night_loss_stop",
		});
		guard.recordHalt("night_loss_stop", reading({ nightLossUsd: 35 }));
		expect(guard.readingArrived(reading({ nightLossUsd: 35 }), ctx())).toEqual({
			kind: "refuse",
			stopReason: "night_loss_stop",
		});
		expect(
			guard.readingArrived(
				reading({ nightLossUsd: 35, eProcess: triggeredE }),
				ctx(),
			),
		).toMatchObject({ kind: "halt", reason: "e_process_kill" });
		guard.recordHalt("e_process_kill", reading({ eProcess: triggeredE }));
		expect(guard.refuseBeforeRead(ctx())).toEqual({
			kind: "refuse",
			stopReason: "e_process_kill",
		});
	});

	it("preserves ABSENT_IS_OLD logs and emits optional e-process telemetry only when configured", () => {
		const plainLines: Record<string, unknown>[] = [];
		const plainGuard = createAssignmentRiskGuard({ limits: LIMITS });
		plainGuard.readingArrived(reading({}), {
			...ctx(),
			log: {
				...ctx().log,
				info: (f: Record<string, unknown>) => plainLines.push(f),
			},
		} as ReturnType<typeof ctx>);
		expect(plainGuard.limitLogFields()).toEqual({
			night_loss_stop_usd: LIMITS.nightLossStopUsd,
			loss_budget_usd: LIMITS.lossBudgetUsd,
			max_open_cost_usd: LIMITS.maxOpenCostUsd,
		});
		expect(Object.hasOwn(plainLines[0] ?? {}, "e_process_value")).toBe(false);

		const eLines: Record<string, unknown>[] = [];
		const eGuard = createAssignmentRiskGuard({ limits: E_LIMITS });
		eGuard.readingArrived(
			reading({
				eProcess: {
					eValue: 2.5,
					threshold: 20,
					settledMarkets: 4,
					meanNormalizedReturn: -0.05,
					triggered: false,
				},
			}),
			{
				...ctx(),
				log: {
					...ctx().log,
					info: (f: Record<string, unknown>) => eLines.push(f),
				},
			} as ReturnType<typeof ctx>,
		);
		expect(eGuard.limitLogFields()).toEqual({
			night_loss_stop_usd: LIMITS.nightLossStopUsd,
			loss_budget_usd: LIMITS.lossBudgetUsd,
			max_open_cost_usd: LIMITS.maxOpenCostUsd,
			e_process_alpha: 0.05,
			e_process_r_min: 0,
			e_process_min_settled: 1,
		});
		expect(eLines[0]).toMatchObject({
			e_process_value: 2.5,
			e_process_threshold: 20,
			e_process_settled_markets: 4,
		});
	});

	it("unions own_gross_total marks for merged conditions and refuses merge-reduced fallback without own_gross_total", async () => {
		const MERGED_COND =
			"0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
		const readMarks = vi.fn(async (ids: readonly string[]) =>
			ids.map((id) => ({
				conditionId: id,
				closed: true,
				tokens: [{ tokenId: `${id}-yes` }, { tokenId: `${id}-no` }],
				outcomePrices: [1, 0],
				eventId: `ev-${id}`,
			})),
		);
		const withOwnGross = createAssignmentRiskReader({
			limits: E_LIMITS,
			algorithmId: "poly.market-maker.two-sided",
			now: () => NOW,
			exposureWindows: async () => ({
				night: [],
				total: [], // cleanly merged out of total!
				own_gross_total: [
					{
						market_id: `prediction-market:polymarket:${MERGED_COND}`,
						token_id: `${MERGED_COND}-yes`,
						executed_shares: 10,
						executed_usdc: 4.5,
					},
					{
						market_id: `prediction-market:polymarket:${MERGED_COND}`,
						token_id: `${MERGED_COND}-no`,
						executed_shares: 10,
						executed_usdc: 4.5,
					},
				],
				merged_realized_loss_usd: -1,
				night_merged_realized_loss_usd: 0,
			}),
			readMarks,
		});
		const r1 = await withOwnGross();
		expect(readMarks).toHaveBeenCalledWith([MERGED_COND]);
		expect(r1.eProcess?.settledMarkets).toBe(1);
		expect(r1.eProcess?.meanNormalizedReturn).toBeCloseTo(0.1, 12);

		// Post-merge payload lacking own_gross_total MUST NOT score residual-leg bias.
		const residualOnly = createAssignmentRiskReader({
			limits: E_LIMITS,
			algorithmId: "poly.market-maker.two-sided",
			now: () => NOW,
			exposureWindows: async () => ({
				night: [],
				total: [
					{
						market_id: `prediction-market:polymarket:${MERGED_COND}`,
						token_id: `${MERGED_COND}-no`,
						executed_shares: 1,
						executed_usdc: 0.5,
					},
				],
				merged_realized_loss_usd: -4.5,
			}),
			readMarks,
		});
		const r2 = await residualOnly();
		expect(r2.eProcess?.settledMarkets).toBe(0);
		expect(r2.eProcess?.triggered).toBe(false);
	});
});

describe("assignment guard scoped per-market and correlated event caps (story.5073 Slice 1b)", () => {
	const COND_A =
		"0x1111111111111111111111111111111111111111111111111111111111111111";
	const COND_B =
		"0x2222222222222222222222222222222222222222222222222222222222222222";
	const COND_C =
		"0x3333333333333333333333333333333333333333333333333333333333333333";
	const COND_UNMAPPED =
		"0x4444444444444444444444444444444444444444444444444444444444444444";

	const SCOPED_LIMITS = {
		...LIMITS,
		maxOpenCostUsd: 200,
		maxMarketCostUsd: 25,
		maxEventCostUsd: 40,
	};

	const row = (condId: string, usdc: number, shares = 10) => ({
		market_id: `prediction-market:polymarket:${condId}`,
		token_id: `${condId}-yes`,
		executed_usdc: usdc,
		executed_shares: shares,
	});

	it("preserves ABSENT_IS_OLD when maxMarketCostUsd and maxEventCostUsd are omitted", () => {
		const parsed = MarketMakerRiskPolicySchema.parse({
			nightLossStopUsd: 30,
			lossBudgetUsd: 100,
			maxOpenCostUsd: 100,
		});
		expect(parsed).toEqual({
			nightLossStopUsd: 30,
			lossBudgetUsd: 100,
			maxOpenCostUsd: 100,
		});
		const measured = measureAssignmentRisk({
			nightStartMs: guardNightStartMs(NOW),
			night: [],
			total: [row(COND_A, 15)],
			marks: [
				{
					conditionId: COND_A,
					closed: false,
					tokens: [{ tokenId: `${COND_A}-yes` }],
					outcomePrices: [0.5],
					eventId: "ev-milan",
				},
			],
		});
		expect(Object.hasOwn(measured, "openCostByConditionUsd")).toBe(false);
		expect(Object.hasOwn(measured, "openCostByEventUsd")).toBe(false);
		expect(Object.hasOwn(measured, "eventGroupByKey")).toBe(false);
		expect(Object.hasOwn(measured, "unmappedEventOpenCostUsd")).toBe(false);
		const plainGuard = createAssignmentRiskGuard({ limits: LIMITS });
		plainGuard.readingArrived(reading({ openCostUsd: 20 }), ctx());
		expect(plainGuard.slotCapUsd(60, 4)).toBe(20);
		expect(plainGuard.limitLogFields()).toEqual({
			night_loss_stop_usd: LIMITS.nightLossStopUsd,
			loss_budget_usd: LIMITS.lossBudgetUsd,
			max_open_cost_usd: LIMITS.maxOpenCostUsd,
		});
	});

	it("validates MarketMakerRiskPolicySchema bounds and maxMarketCostUsd <= maxEventCostUsd", () => {
		expect(
			MarketMakerRiskPolicySchema.safeParse({
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 200,
				maxMarketCostUsd: 25,
				maxEventCostUsd: 40,
			}).success,
		).toBe(true);
		expect(
			MarketMakerRiskPolicySchema.safeParse({
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 200,
				maxMarketCostUsd: 0,
			}).success,
		).toBe(false);
		expect(
			MarketMakerRiskPolicySchema.safeParse({
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 200,
				maxEventCostUsd: Number.POSITIVE_INFINITY,
			}).success,
		).toBe(false);
		expect(
			MarketMakerRiskPolicySchema.safeParse({
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 200,
				maxMarketCostUsd: 50,
				maxEventCostUsd: 40,
			}).success,
		).toBe(false);
	});

	it("enforces per-market cap without halting unrelated markets and clamps slotCapUsd()", () => {
		const r = measureAssignmentRisk({
			nightStartMs: guardNightStartMs(NOW),
			night: [],
			total: [row(COND_A, 25)],
			marks: [
				{
					conditionId: COND_A,
					closed: false,
					tokens: [{ tokenId: `${COND_A}-yes` }],
					outcomePrices: [0.5],
					eventId: "ev-a",
				},
			],
			trackScopedOpenCost: true,
		});
		const guard = createAssignmentRiskGuard({ limits: SCOPED_LIMITS });
		expect(guard.readingArrived(r, ctx())).toEqual({
			kind: "admit",
			stopReason: null,
		});
		expect(guard.slotCapUsd(60, 2)).toBe(25);
		expect(guard.limitLogFields()).toEqual({
			night_loss_stop_usd: SCOPED_LIMITS.nightLossStopUsd,
			loss_budget_usd: SCOPED_LIMITS.lossBudgetUsd,
			max_open_cost_usd: SCOPED_LIMITS.maxOpenCostUsd,
			max_market_cost_usd: 25,
			max_event_cost_usd: 40,
		});
		expect(
			guard.scopedCapacityUsd?.({ conditionId: COND_A, eventId: "ev-a" }),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "market_cost_cap",
			marketOpenCostUsd: 25,
			eventOpenCostUsd: 25,
		});
		expect(
			guard.scopedCapacityUsd?.({ conditionId: COND_B, eventId: "ev-b" }),
		).toMatchObject({
			allowed: true,
			remainingUsd: 25,
			reason: null,
			marketOpenCostUsd: 0,
			eventOpenCostUsd: 0,
		});
	});

	it("sums correlated sibling brackets by eventId/eventSlug, excludes closed markets, and fails closed on missing/unmapped events", () => {
		expect(
			eventKeyOfMark(COND_A, {
				conditionId: COND_A,
				closed: false,
				tokens: null,
				outcomePrices: null,
				eventId: "  EV-MILAN  ",
				eventSlug: "milan-slug",
			}),
		).toBe("ev-milan");
		expect(
			eventKeyOfMark(COND_A, {
				conditionId: COND_A,
				closed: false,
				tokens: null,
				outcomePrices: null,
				eventSlug: "  Milan-Slug ",
			}),
		).toBe("milan-slug");

		const r = measureAssignmentRisk({
			nightStartMs: guardNightStartMs(NOW),
			night: [],
			total: [
				row(COND_A, 22),
				row(COND_B, 18),
				row(COND_C, 30), // closed -> excluded from open event cost
			],
			marks: [
				{
					conditionId: COND_A,
					closed: false,
					tokens: [{ tokenId: `${COND_A}-yes` }],
					outcomePrices: [0.5],
					eventId: "ev-milan",
				},
				{
					conditionId: COND_B,
					closed: false,
					tokens: [{ tokenId: `${COND_B}-yes` }],
					outcomePrices: [0.5],
					eventId: "ev-milan",
				},
				{
					conditionId: COND_C,
					closed: true,
					tokens: [{ tokenId: `${COND_C}-yes` }],
					outcomePrices: [1],
					eventId: "ev-milan",
				},
			],
			trackScopedOpenCost: true,
		});
		expect(r.openCostUsd).toBe(40);
		expect(r.openCostByEventUsd).toEqual({ "ev-milan": 40 });
		expect(r.unmappedEventOpenCostUsd).toBe(0);

		// Sibling bracket in ev-milan is refused by event_cost_cap; unrelated event passes.
		expect(
			scopedExposureCapacityUsd({
				reading: r,
				limits: SCOPED_LIMITS,
				conditionId: COND_C,
				eventId: "ev-milan",
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "event_cost_cap",
			eventOpenCostUsd: 40,
		});
		expect(
			scopedExposureCapacityUsd({
				reading: r,
				limits: SCOPED_LIMITS,
				conditionId: COND_C,
				eventId: "ev-denver",
			}),
		).toMatchObject({
			allowed: true,
			remainingUsd: 25,
			reason: null,
		});
		// Missing eventId/eventSlug fails closed when maxEventCostUsd is set.
		expect(
			scopedExposureCapacityUsd({
				reading: r,
				limits: SCOPED_LIMITS,
				conditionId: COND_C,
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "event_id_missing",
		});
		// Missing reading fails closed.
		expect(
			scopedExposureCapacityUsd({
				reading: null,
				limits: SCOPED_LIMITS,
				conditionId: COND_A,
				eventId: "ev-milan",
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
		});

		// Unmapped open exposure counts fail-closed against maxEventCostUsd.
		const rUnmapped = measureAssignmentRisk({
			nightStartMs: guardNightStartMs(NOW),
			night: [],
			total: [row(COND_UNMAPPED, 15)],
			marks: [
				{
					conditionId: COND_UNMAPPED,
					closed: false,
					tokens: [{ tokenId: `${COND_UNMAPPED}-yes` }],
					outcomePrices: [0.5],
				},
			],
			trackScopedOpenCost: true,
		});
		expect(rUnmapped.unmappedEventOpenCostUsd).toBe(15);
		expect(
			scopedExposureCapacityUsd({
				reading: rUnmapped,
				limits: { ...SCOPED_LIMITS, maxEventCostUsd: 20 },
				conditionId: COND_A,
				eventId: "ev-milan",
			}),
		).toMatchObject({
			allowed: true,
			remainingUsd: 5,
			eventOpenCostUsd: 15,
		});
	});

	it("wires reader trackScopedOpenCost strictly when maxMarketCostUsd or maxEventCostUsd is set", async () => {
		const readMarks = vi.fn(async () => [
			{
				conditionId: COND_A,
				closed: false,
				tokens: [{ tokenId: `${COND_A}-yes` }],
				outcomePrices: [0.5],
				eventSlug: "highest-temp-milan",
			},
		]);
		const exposureWindows = vi.fn(async () => ({
			night: [],
			total: [row(COND_A, 12)],
		}));

		const plain = await createAssignmentRiskReader({
			limits: LIMITS,
			algorithmId: "poly.market-maker.two-sided",
			now: () => NOW,
			exposureWindows,
			readMarks,
		})();
		expect(Object.hasOwn(plain, "openCostByConditionUsd")).toBe(false);

		const scoped = await createAssignmentRiskReader({
			limits: SCOPED_LIMITS,
			algorithmId: "poly.market-maker.two-sided",
			now: () => NOW,
			exposureWindows,
			readMarks,
		})();
		expect(scoped.openCostByConditionUsd).toEqual({ [COND_A]: 12 });
		expect(scoped.openCostByEventUsd).toEqual({ "highest-temp-milan": 12 });
		expect(scoped.unmappedEventOpenCostUsd).toBe(0);

		const marketOnly = await createAssignmentRiskReader({
			limits: { ...LIMITS, maxMarketCostUsd: 25 },
			algorithmId: "poly.market-maker.two-sided",
			now: () => NOW,
			exposureWindows,
			readMarks,
		})();
		expect(marketOnly.openCostByConditionUsd).toEqual({ [COND_A]: 12 });

		const eventOnly = await createAssignmentRiskReader({
			limits: { ...LIMITS, maxEventCostUsd: 40 },
			algorithmId: "poly.market-maker.two-sided",
			now: () => NOW,
			exposureWindows,
			readMarks,
		})();
		expect(eventOnly.openCostByEventUsd).toEqual({ "highest-temp-milan": 12 });
		expect(eventOnly.eventGroupByKey).toEqual({
			"highest-temp-milan": "highest-temp-milan",
		});
	});

	it("fails closed when scoped open-cost maps or unmapped totals are missing or non-finite", () => {
		const baseReading = reading({ openCostUsd: 10 });
		expect(
			scopedExposureCapacityUsd({
				reading: baseReading,
				limits: { ...LIMITS, maxMarketCostUsd: 25 },
				conditionId: COND_A,
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
		});
		expect(
			scopedExposureCapacityUsd({
				reading: {
					...baseReading,
					openCostByConditionUsd: { [COND_A]: Number.NaN },
				},
				limits: { ...LIMITS, maxMarketCostUsd: 25 },
				conditionId: COND_A,
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
		});
		expect(
			scopedExposureCapacityUsd({
				reading: {
					...baseReading,
					openCostByConditionUsd: { [COND_A]: Number.POSITIVE_INFINITY },
				},
				limits: { ...LIMITS, maxMarketCostUsd: 25 },
				conditionId: COND_A,
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
		});
		expect(
			scopedExposureCapacityUsd({
				reading: baseReading,
				limits: { ...LIMITS, maxEventCostUsd: 40 },
				conditionId: COND_A,
				eventId: "98765",
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
		});
		expect(
			scopedExposureCapacityUsd({
				reading: {
					...baseReading,
					openCostByEventUsd: { "98765": 10 },
				},
				limits: { ...LIMITS, maxEventCostUsd: 40 },
				conditionId: COND_A,
				eventId: "98765",
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
		});
		expect(
			scopedExposureCapacityUsd({
				reading: {
					...baseReading,
					openCostByEventUsd: { "98765": 10 },
					unmappedEventOpenCostUsd: Number.NaN,
				},
				limits: { ...LIMITS, maxEventCostUsd: 40 },
				conditionId: COND_A,
				eventId: "98765",
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
		});
		expect(
			scopedExposureCapacityUsd({
				reading: {
					...baseReading,
					openCostByEventUsd: { "98765": Number.POSITIVE_INFINITY },
					unmappedEventOpenCostUsd: 0,
				},
				limits: { ...LIMITS, maxEventCostUsd: 40 },
				conditionId: COND_A,
				eventId: "98765",
			}),
		).toMatchObject({
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
		});
	});

	it("reconciles eventId and eventSlug aliases without bypass or double counting, and conservatively sums unlinked keys", () => {
		const aliased = measureAssignmentRisk({
			nightStartMs: guardNightStartMs(NOW),
			night: [],
			total: [row(COND_A, 25), row(COND_B, 15)],
			marks: [
				{
					conditionId: COND_A,
					closed: false,
					tokens: [{ tokenId: `${COND_A}-yes` }],
					outcomePrices: [0.5],
					eventId: "98765",
					eventSlug: "highest-temp-milan",
				},
				{
					conditionId: COND_B,
					closed: false,
					tokens: [{ tokenId: `${COND_B}-yes` }],
					outcomePrices: [0.5],
					eventId: null,
					eventSlug: "highest-temp-milan",
				},
			],
			trackScopedOpenCost: true,
		});
		expect(aliased.openCostByEventUsd).toEqual({
			"98765": 40,
			"highest-temp-milan": 40,
		});
		expect(aliased.eventGroupByKey).toEqual({
			"98765": "98765",
			"highest-temp-milan": "98765",
		});
		for (const target of [
			{ eventId: null, eventSlug: "highest-temp-milan" },
			{ eventId: "98765", eventSlug: null },
			{ eventId: "98765", eventSlug: "highest-temp-milan" },
		]) {
			expect(
				scopedExposureCapacityUsd({
					reading: aliased,
					limits: SCOPED_LIMITS,
					conditionId: COND_C,
					...target,
				}),
			).toMatchObject({
				allowed: false,
				remainingUsd: 0,
				reason: "event_cost_cap",
				eventOpenCostUsd: 40,
			});
		}

		// Unlinked marks (one carries only eventId, the other only eventSlug) sum conservatively.
		const unlinked = measureAssignmentRisk({
			nightStartMs: guardNightStartMs(NOW),
			night: [],
			total: [row(COND_A, 20), row(COND_B, 15)],
			marks: [
				{
					conditionId: COND_A,
					closed: false,
					tokens: [{ tokenId: `${COND_A}-yes` }],
					outcomePrices: [0.5],
					eventId: "98765",
				},
				{
					conditionId: COND_B,
					closed: false,
					tokens: [{ tokenId: `${COND_B}-yes` }],
					outcomePrices: [0.5],
					eventSlug: "highest-temp-milan",
				},
			],
			trackScopedOpenCost: true,
		});
		expect(
			scopedExposureCapacityUsd({
				reading: unlinked,
				limits: SCOPED_LIMITS,
				conditionId: COND_C,
				eventId: "98765",
				eventSlug: "highest-temp-milan",
			}),
		).toMatchObject({
			allowed: true,
			remainingUsd: 5,
			reason: null,
			eventOpenCostUsd: 35,
		});
	});
});
