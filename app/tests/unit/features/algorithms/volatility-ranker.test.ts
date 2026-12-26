// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for pure versioned `volatility-ranker/v1` selector
 * (`story.5066`, `task.1791071329`). Covers determinism, dimensional math
 * (BV oscillation vs single jump, RV=0 null safety, closed-form liquidity
 * factor), gamma scaling, 90s climax hold, 1-per-event dedupe, pre-start and
 * terminal/suspended refusals, hero swap hysteresis (60s / >=15%), and
 * `Object.hasOwn` version resolution rejecting prototype keys.
 */

import { describe, expect, it } from "vitest";
import {
	computeVolatilityLiquidityFactor,
	computeVolatilityMetrics,
	EMPTY_VOLATILITY_HERO_STATE,
	EMPTY_VOLATILITY_RANK_STATE,
	estimateRemainingMinutesFromClock,
	rankVolatilityAtVersion,
	rankVolatilityMarkets,
	resolveVolatilityHero,
	resolveVolatilityRankerVersion,
	VOLATILITY_RANKER_ABSENT_VERSION,
	VOLATILITY_RANKER_CONFIG,
	VOLATILITY_RANKER_LATEST_VERSION,
	VOLATILITY_RANKER_V2_VERSION,
	type VolatilityCandidateInput,
} from "@/features/algorithms/selectors";

const BASE_NOW = 1_800_000_000_000;

function makeCandidate(
	overrides: Partial<VolatilityCandidateInput> = {},
): VolatilityCandidateInput {
	return {
		conditionId: "0xaaa",
		eventSlug: "nba-lal-bos-2026-12-25",
		marketSlug: "nba-lal-bos-2026-12-25",
		question: "Lakers vs. Celtics",
		marketClass: "sports_esports",
		sportOrAsset: "nba",
		marketType: "moneyline",
		outcomes: ["Lakers", "Celtics"],
		tokenIds: ["t1", "t2"],
		bestBid: 0.49,
		bestAsk: 0.51,
		volumeUsd: 50_000,
		liquidityUsd: 40_000,
		closed: false,
		ended: false,
		lifecyclePhase: "live",
		period: "Q4",
		score: "98-97",
		startedAtMs: BASE_NOW - 130 * 60_000,
		endDateMs: BASE_NOW + 60 * 60_000,
		series: [],
		...overrides,
	};
}

describe("volatility-ranker/v1", () => {
	it("resolves pinned absent version and refuses unknown or prototype keys", () => {
		const def = resolveVolatilityRankerVersion(undefined);
		expect(def?.id).toBe(VOLATILITY_RANKER_ABSENT_VERSION);
		expect(resolveVolatilityRankerVersion("volatility-ranker/v1")?.id).toBe(
			"volatility-ranker/v1",
		);
		expect(resolveVolatilityRankerVersion("volatility-ranker/v99")).toBeNull();
		expect(resolveVolatilityRankerVersion("toString")).toBeNull();
		expect(resolveVolatilityRankerVersion("__proto__")).toBeNull();
		expect(resolveVolatilityRankerVersion("constructor")).toBeNull();
	});

	it("computes closed-form liquidityFactor bounded in [0.65, 1.0]", () => {
		expect(computeVolatilityLiquidityFactor(0)).toBe(0.65);
		expect(computeVolatilityLiquidityFactor(-500)).toBe(0.65);
		expect(computeVolatilityLiquidityFactor(100_000)).toBe(1);
		expect(computeVolatilityLiquidityFactor(5_000_000)).toBe(1);
		const mid = computeVolatilityLiquidityFactor(10_000);
		expect(mid).toBeGreaterThan(0.65);
		expect(mid).toBeLessThan(1);
	});

	it("emits null (never 0 or NaN) during warmup and flat RV === 0", () => {
		const empty = computeVolatilityMetrics({
			mid: 0.5,
			estimatedMinutesRemaining: 10,
			spreadCents: 2,
			liquidityUsd: 20_000,
			series: [],
			nowMs: BASE_NOW,
		});
		expect(empty.oscillationBv).toBeNull();
		expect(empty.reversalRatio).toBeNull();
		expect(empty.jumpShare).toBeNull();
		expect(empty.regime).toBe("quiet");
		expect(Number.isFinite(empty.score)).toBe(true);

		const flat = computeVolatilityMetrics({
			mid: 0.5,
			estimatedMinutesRemaining: 10,
			spreadCents: 2,
			liquidityUsd: 20_000,
			series: [
				{ tsMs: BASE_NOW - 120_000, mid: 0.5 },
				{ tsMs: BASE_NOW - 60_000, mid: 0.5 },
				{ tsMs: BASE_NOW, mid: 0.5 },
			],
			nowMs: BASE_NOW,
		});
		expect(flat.oscillationBv).toBeNull();
		expect(flat.reversalRatio).toBeNull();
		expect(flat.jumpShare).toBeNull();
	});

	it("separates sustained two-way oscillation from an isolated single jump", () => {
		const singleJump = computeVolatilityMetrics({
			mid: 0.7,
			estimatedMinutesRemaining: 15,
			spreadCents: 2,
			liquidityUsd: 50_000,
			series: [
				{ tsMs: BASE_NOW - 180_000, mid: 0.3 },
				{ tsMs: BASE_NOW - 150_000, mid: 0.3 },
				{ tsMs: BASE_NOW - 120_000, mid: 0.7 },
				{ tsMs: BASE_NOW - 90_000, mid: 0.7 },
				{ tsMs: BASE_NOW - 60_000, mid: 0.7 },
				{ tsMs: BASE_NOW, mid: 0.7 },
			],
			nowMs: BASE_NOW,
		});
		// One delta >= minDeltaCents -> fewer than 2 non-trivial deltas, monotonic reversalRatio = 0.
		expect(singleJump.oscillationBv).toBeNull();
		expect(singleJump.jumpShare).toBeNull();
		expect(singleJump.reversalRatio).toBe(0);

		const jumpPlusTiny = computeVolatilityMetrics({
			mid: 0.71,
			estimatedMinutesRemaining: 15,
			spreadCents: 2,
			liquidityUsd: 50_000,
			series: [
				{ tsMs: BASE_NOW - 180_000, mid: 0.3 },
				{ tsMs: BASE_NOW - 120_000, mid: 0.7 },
				{ tsMs: BASE_NOW - 60_000, mid: 0.71 },
			],
			nowMs: BASE_NOW,
		});
		expect(jumpPlusTiny.jumpShare).toBeGreaterThan(0.9);
		expect(jumpPlusTiny.regime).toBe("jump");

		const chop = computeVolatilityMetrics({
			mid: 0.5,
			estimatedMinutesRemaining: 15,
			spreadCents: 2,
			liquidityUsd: 50_000,
			series: [
				{ tsMs: BASE_NOW - 240_000, mid: 0.44 },
				{ tsMs: BASE_NOW - 210_000, mid: 0.56 },
				{ tsMs: BASE_NOW - 180_000, mid: 0.44 },
				{ tsMs: BASE_NOW - 150_000, mid: 0.56 },
				{ tsMs: BASE_NOW - 120_000, mid: 0.44 },
				{ tsMs: BASE_NOW - 90_000, mid: 0.56 },
				{ tsMs: BASE_NOW - 60_000, mid: 0.44 },
				{ tsMs: BASE_NOW - 30_000, mid: 0.56 },
				{ tsMs: BASE_NOW, mid: 0.5 },
			],
			nowMs: BASE_NOW,
		});
		expect(chop.oscillationBv).not.toBeNull();
		expect(chop.oscillationBv as number).toBeGreaterThan(10);
		expect(chop.jumpShare).toBe(0);
		expect(chop.reversalRatio).toBeGreaterThan(0.9);
		expect(chop.regime).toBe("chop");
	});

	it("scales impendingGamma higher near 50% and near resolution", () => {
		const soonCoin = computeVolatilityMetrics({
			mid: 0.5,
			estimatedMinutesRemaining: 5,
			spreadCents: 2,
			liquidityUsd: 50_000,
			series: [],
			nowMs: BASE_NOW,
		});
		const farCoin = computeVolatilityMetrics({
			mid: 0.5,
			estimatedMinutesRemaining: 60,
			spreadCents: 2,
			liquidityUsd: 50_000,
			series: [],
			nowMs: BASE_NOW,
		});
		const soonLopsided = computeVolatilityMetrics({
			mid: 0.9,
			estimatedMinutesRemaining: 5,
			spreadCents: 2,
			liquidityUsd: 50_000,
			series: [],
			nowMs: BASE_NOW,
		});
		expect(soonCoin.impendingGamma).toBeGreaterThan(farCoin.impendingGamma);
		expect(soonCoin.impendingGamma).toBeGreaterThan(
			soonLopsided.impendingGamma,
		);
	});

	it("is deterministic across input order, enforces 1-per-event, and refuses invalid markets", () => {
		const a = makeCandidate({
			conditionId: "0x1",
			eventSlug: "ev-a",
			bestBid: 0.49,
			bestAsk: 0.51,
		});
		const aSpread = makeCandidate({
			conditionId: "0x2",
			eventSlug: "ev-a",
			marketType: "spreads",
			bestBid: 0.48,
			bestAsk: 0.52,
		});
		const suspended = makeCandidate({
			conditionId: "0x3",
			eventSlug: "ev-sus",
			period: "SUS",
		});
		const preStart = makeCandidate({
			conditionId: "0x4",
			eventSlug: "ev-pre",
			lifecyclePhase: "pre_start",
			startedAtMs: BASE_NOW + 30 * 60_000,
			period: "NS",
		});
		const missingLiq = makeCandidate({
			conditionId: "0x5",
			eventSlug: "ev-noliq",
			liquidityUsd: null,
		});
		const crypto = makeCandidate({
			conditionId: "0x6",
			eventSlug: "btc-updown-5m-123",
			marketClass: "crypto_short",
			sportOrAsset: "btc",
			marketType: "updown_5m",
			volumeUsd: 3_000,
			liquidityUsd: 4_000,
			endDateMs: BASE_NOW + 3 * 60_000,
			startedAtMs: null,
			period: null,
			score: null,
		});

		const ver = resolveVolatilityRankerVersion(undefined);
		expect(ver).not.toBeNull();
		if (!ver) throw new Error("expected default volatility ranker version");
		const r1 = rankVolatilityAtVersion(ver, {
			markets: [a, aSpread, suspended, preStart, missingLiq, crypto],
			nowMs: BASE_NOW,
		});
		const r2 = rankVolatilityAtVersion(ver, {
			markets: [crypto, missingLiq, preStart, suspended, aSpread, a],
			nowMs: BASE_NOW,
		});
		expect(r1).toEqual(r2);
		expect(r1.ranked.map((m) => m.eventSlug).sort()).toEqual([
			"btc-updown-5m-123",
			"ev-a",
		]);
		expect(r1.excludedCounts.terminal_or_suspended).toBe(1);
		expect(r1.excludedCounts.pre_start).toBe(1);
		expect(r1.excludedCounts.missing_field).toBe(1);
		expect(r1.excludedCounts.secondary_event_market).toBe(1);
	});

	it("retains prior Top-5 market in climax_hold for 90s then drops it, refusing fresh out-of-band", () => {
		const freshExtreme = makeCandidate({
			conditionId: "0xfresh",
			eventSlug: "ev-fresh",
			bestBid: 0.96,
			bestAsk: 0.98,
		});
		const first = rankVolatilityMarkets({
			markets: [
				makeCandidate({ conditionId: "0xhero", eventSlug: "ev-hero" }),
				freshExtreme,
			],
			nowMs: BASE_NOW,
			prevState: EMPTY_VOLATILITY_RANK_STATE,
		});
		expect(first.ranked.map((m) => m.conditionId)).toEqual(["0xhero"]);
		expect(first.excludedCounts.out_of_band).toBe(1);

		const breaking = makeCandidate({
			conditionId: "0xhero",
			eventSlug: "ev-hero",
			bestBid: 0.95,
			bestAsk: 0.97,
		});
		const holdStart = rankVolatilityMarkets({
			markets: [breaking],
			nowMs: BASE_NOW + 30_000,
			prevState: first.nextState,
		});
		expect(holdStart.ranked[0]?.phase).toBe("climax_hold");
		expect(holdStart.ranked[0]?.climaxRemainingSec).toBe(90);

		const holdMid = rankVolatilityMarkets({
			markets: [breaking],
			nowMs: BASE_NOW + 30_000 + 60_000,
			prevState: holdStart.nextState,
		});
		expect(holdMid.ranked[0]?.phase).toBe("climax_hold");
		expect(holdMid.ranked[0]?.climaxRemainingSec).toBe(30);

		const expired = rankVolatilityMarkets({
			markets: [breaking],
			nowMs: BASE_NOW + 30_000 + 91_000,
			prevState: holdMid.nextState,
		});
		expect(expired.ranked).toHaveLength(0);
		expect(expired.excludedCounts.out_of_band).toBe(1);
	});

	it("applies 60s / >=15% hero swap hysteresis and swaps immediately when hero exits Top N", () => {
		const baseHero = makeCandidate({
			conditionId: "0xhero",
			eventSlug: "ev-1",
		});
		const baseChal = makeCandidate({
			conditionId: "0xchal",
			eventSlug: "ev-2",
		});
		const initial = rankVolatilityMarkets({
			markets: [baseHero, baseChal],
			nowMs: BASE_NOW,
		});
		const h0 = initial.ranked.find((m) => m.conditionId === "0xhero");
		const c0 = initial.ranked.find((m) => m.conditionId === "0xchal");
		if (!h0 || !c0)
			throw new Error("expected both hero and challenger markets");
		const hPick = resolveVolatilityHero(
			[
				{ ...h0, metrics: { ...h0.metrics, score: 10 }, rank: 1 },
				{ ...c0, metrics: { ...c0.metrics, score: 9 }, rank: 2 },
			],
			EMPTY_VOLATILITY_HERO_STATE,
			BASE_NOW,
		);
		expect(hPick.heroConditionId).toBe("0xhero");

		// Challenger jumps to 12.0 (+20% lead over 10.0) -> armed, not swapped yet.
		const armed = resolveVolatilityHero(
			[
				{ ...c0, metrics: { ...c0.metrics, score: 12 }, rank: 1 },
				{ ...h0, metrics: { ...h0.metrics, score: 10 }, rank: 2 },
			],
			hPick.nextState,
			BASE_NOW + 30_000,
		);
		expect(armed.heroConditionId).toBe("0xhero");
		expect(armed.challenger?.conditionId).toBe("0xchal");
		expect(armed.challenger?.heldSeconds).toBe(0);

		// Held 30s (< 60s) -> still hero.
		const holding = resolveVolatilityHero(
			[
				{ ...c0, metrics: { ...c0.metrics, score: 12 }, rank: 1 },
				{ ...h0, metrics: { ...h0.metrics, score: 10 }, rank: 2 },
			],
			armed.nextState,
			BASE_NOW + 60_000,
		);
		expect(holding.heroConditionId).toBe("0xhero");
		expect(holding.challenger?.heldSeconds).toBe(30);

		// Held 60s (>= heroSwapHoldMs) -> swaps cleanly!
		const swapped = resolveVolatilityHero(
			[
				{ ...c0, metrics: { ...c0.metrics, score: 12 }, rank: 1 },
				{ ...h0, metrics: { ...h0.metrics, score: 10 }, rank: 2 },
			],
			holding.nextState,
			BASE_NOW + 30_000 + VOLATILITY_RANKER_CONFIG.heroSwapHoldMs,
		);
		expect(swapped.heroConditionId).toBe("0xchal");
		expect(swapped.challenger).toBeNull();

		// Hero drops out completely -> swaps immediately.
		const exited = resolveVolatilityHero(
			[{ ...h0, metrics: { ...h0.metrics, score: 10 }, rank: 1 }],
			swapped.nextState,
			BASE_NOW + 100_000,
		);
		expect(exited.heroConditionId).toBe("0xhero");
	});
});

describe("volatility-ranker/v2", () => {
	it("registers v2 as latest while keeping ABSENT_IS_OLD pinned to v1", () => {
		expect(VOLATILITY_RANKER_ABSENT_VERSION).toBe("volatility-ranker/v1");
		expect(VOLATILITY_RANKER_LATEST_VERSION).toBe(VOLATILITY_RANKER_V2_VERSION);
		expect(resolveVolatilityRankerVersion(undefined)?.id).toBe(
			"volatility-ranker/v1",
		);
		expect(resolveVolatilityRankerVersion("volatility-ranker/v2")?.id).toBe(
			"volatility-ranker/v2",
		);
	});

	it("dedupes by (eventSlug, marketType) so Moneyline, Spread, and Total each keep their sharpest line", () => {
		const v1 = resolveVolatilityRankerVersion("volatility-ranker/v1");
		const v2 = resolveVolatilityRankerVersion("volatility-ranker/v2");
		if (!v1 || !v2) throw new Error("expected v1 and v2 versions");

		const eventSlug = "nba-okc-min-2026-12-25";
		const ml = makeCandidate({
			conditionId: "0xml",
			eventSlug,
			marketSlug: "nba-okc-min-2026-12-25",
			marketType: "moneyline",
			bestBid: 0.49,
			bestAsk: 0.51,
		});
		const spreadSharp = makeCandidate({
			conditionId: "0xsp1",
			eventSlug,
			marketSlug: "nba-okc-min-2026-12-25-spread-home-3pt5",
			marketType: "spreads",
			bestBid: 0.48,
			bestAsk: 0.52,
		});
		const spreadAlt = makeCandidate({
			conditionId: "0xsp2",
			eventSlug,
			marketSlug: "nba-okc-min-2026-12-25-spread-home-7pt5",
			marketType: "spreads",
			bestBid: 0.2,
			bestAsk: 0.22,
		});
		const total = makeCandidate({
			conditionId: "0xtot",
			eventSlug,
			marketSlug: "nba-okc-min-2026-12-25-total-215pt5",
			marketType: "totals",
			bestBid: 0.47,
			bestAsk: 0.51,
		});

		const r1 = rankVolatilityAtVersion(v1, {
			markets: [ml, spreadSharp, spreadAlt, total],
			nowMs: BASE_NOW,
		});
		expect(r1.version).toBe("volatility-ranker/v1");
		expect(r1.ranked).toHaveLength(1);
		expect(r1.excludedCounts.secondary_event_market).toBe(3);

		const r2 = rankVolatilityAtVersion(v2, {
			markets: [ml, spreadSharp, spreadAlt, total],
			nowMs: BASE_NOW,
		});
		expect(r2.version).toBe("volatility-ranker/v2");
		expect(r2.ranked.map((m) => m.conditionId).sort()).toEqual([
			"0xml",
			"0xsp1",
			"0xtot",
		]);
		expect(r2.excludedCounts.secondary_event_market).toBe(1);
	});

	it("parses countdown MM:SS clocks, OT clamp, breaks, soccer count-up, and invalid clocks", () => {
		// NBA Q4 03:22 -> (3 + 22/60) * 2.1 = 7.07 min
		const nba = estimateRemainingMinutesFromClock("nba", "Q4", "03:22");
		expect(nba).not.toBeNull();
		expect(nba as number).toBeCloseTo((3 + 22 / 60) * 2.1, 2);

		// NFL Q4 15:00 -> 30.0 min
		expect(estimateRemainingMinutesFromClock("nfl", "Q4", "15:00")).toBeCloseTo(
			30,
			2,
		);
		// NHL 3P 05:00 -> 8.0 min
		expect(estimateRemainingMinutesFromClock("nhl", "3P", "05:00")).toBeCloseTo(
			8,
			2,
		);
		// CBB 2H 04:00 -> 7.2 min
		expect(estimateRemainingMinutesFromClock("cbb", "2H", "04:00")).toBeCloseTo(
			7.2,
			2,
		);
		// OT clamped to [2, 12]
		expect(estimateRemainingMinutesFromClock("nba", "OT", "08:00")).toBe(12);
		expect(estimateRemainingMinutesFromClock("nba", "OT", "00:30")).toBe(2);
		// Breaks and malformed clocks -> null fallback
		expect(estimateRemainingMinutesFromClock("nba", "HT", "00:00")).toBeNull();
		expect(estimateRemainingMinutesFromClock("nba", "Q4", "invalid")).toBeNull();
		expect(estimateRemainingMinutesFromClock("nba", "Q4", "12:99")).toBeNull();
		expect(estimateRemainingMinutesFromClock("nba", "Q4", "48:00")).toBeNull();
		expect(estimateRemainingMinutesFromClock("dota2", "Q4", "05:00")).toBeNull();
		// Soccer count-up minutes
		expect(estimateRemainingMinutesFromClock("soccer", "2H", "82'")).toBe(8);
		expect(estimateRemainingMinutesFromClock("soccer", "1H", "45+2'")).toBe(45);
		expect(estimateRemainingMinutesFromClock("soccer", "ET", "112'")).toBe(8);
		expect(estimateRemainingMinutesFromClock("soccer", "HT", "45'")).toBeNull();
	});

	it("uses live clock in v2 while v1 ignores clock and preserves lower crypto_short rollover floor in v2", () => {
		const v1 = resolveVolatilityRankerVersion("volatility-ranker/v1");
		const v2 = resolveVolatilityRankerVersion("volatility-ranker/v2");
		if (!v1 || !v2) throw new Error("expected v1 and v2 versions");

		const clockedSports = makeCandidate({
			conditionId: "0xclocked",
			startedAtMs: BASE_NOW - 125 * 60_000,
			period: "Q4",
			clock: "01:30",
		});
		const s1 = rankVolatilityAtVersion(v1, {
			markets: [clockedSports],
			nowMs: BASE_NOW,
		});
		const s2 = rankVolatilityAtVersion(v2, {
			markets: [clockedSports],
			nowMs: BASE_NOW,
		});
		// v1 ignores elapsed clock: 150 - 125 = 25 min remaining
		expect(s1.ranked[0]?.metrics.estimatedMinutesRemaining).toBeCloseTo(25, 1);
		// v2 uses Q4 01:30 countdown: 1.5 * 2.1 = 3.15 -> 3.2 min remaining
		expect(s2.ranked[0]?.metrics.estimatedMinutesRemaining).toBeCloseTo(3.2, 1);
		expect(s2.ranked[0]?.clock).toBe("01:30");

		const rolloverCrypto = makeCandidate({
			conditionId: "0xroll",
			eventSlug: "btc-updown-5m-roll",
			marketClass: "crypto_short",
			sportOrAsset: "btc",
			marketType: "updown_5m",
			volumeUsd: 800,
			liquidityUsd: 1_200,
			endDateMs: BASE_NOW + 4 * 60_000,
			startedAtMs: null,
			period: null,
			score: null,
		});
		expect(
			rankVolatilityAtVersion(v1, { markets: [rolloverCrypto], nowMs: BASE_NOW })
				.ranked,
		).toHaveLength(0);
		expect(
			rankVolatilityAtVersion(v2, { markets: [rolloverCrypto], nowMs: BASE_NOW })
				.ranked,
		).toHaveLength(1);
	});
});
