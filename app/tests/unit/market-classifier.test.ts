// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Golden unit tests for pure, append-only versioned `market-classifier/v1`
 * (`task.1791071395`). Covers version registry & `Object.hasOwn` prototype-key
 * refusal (`??`), `ABSENT_IS_OLD` defaults on empty/malformed inputs, all 3
 * orthogonal axes (`vertical`, `structure`, `state`), `scale=100` & `scale=1000`
 * probability-band parity, custom-config fail-closed invariants, determinism,
 * JSON round-trip canonicalization, and `hashCanonical` golden pins.
 */

import { describe, expect, it } from "vitest";
import { hashCanonical } from "@/features/algorithms/contract";
import {
	ANCHOR_PRECEDENCE,
	classifyMarket,
	classifyMarketAtVersion,
	MARKET_CLASSIFIER_ABSENT_VERSION,
	MARKET_CLASSIFIER_CONFIG,
	MARKET_CLASSIFIER_CUSTOM_VERSION,
	MARKET_CLASSIFIER_LATEST_VERSION,
	MARKET_CLASSIFIER_SELECTOR_ID,
	MARKET_CLASSIFIER_VERSION,
	MARKET_CLASSIFIER_VERSIONS,
	type MarketClassifierInput,
	type MarketProfile,
	resolveMarketClassifierVersion,
} from "@/features/algorithms/selectors";

describe("market-classifier/v1", () => {
	it("pins version registry, freezes config/registry, and fails closed on empty/unknown/prototype keys", () => {
		expect(MARKET_CLASSIFIER_SELECTOR_ID).toBe("market-classifier");
		expect(MARKET_CLASSIFIER_VERSION).toBe("market-classifier/v1");
		expect(MARKET_CLASSIFIER_ABSENT_VERSION).toBe("market-classifier/v1");
		expect(MARKET_CLASSIFIER_LATEST_VERSION).toBe("market-classifier/v1");
		expect(Object.isFrozen(MARKET_CLASSIFIER_CONFIG)).toBe(true);
		expect(Object.isFrozen(MARKET_CLASSIFIER_VERSIONS)).toBe(true);
		expect(Object.isFrozen(ANCHOR_PRECEDENCE)).toBe(true);

		expect(resolveMarketClassifierVersion(undefined)).toEqual({
			id: "market-classifier/v1",
			config: MARKET_CLASSIFIER_CONFIG,
		});
		expect(resolveMarketClassifierVersion("market-classifier/v1")?.id).toBe(
			"market-classifier/v1",
		);

		for (const bad of [
			"",
			" ",
			"market-classifier/v2",
			"market-classifier/custom",
			"__proto__",
			"toString",
			"constructor",
			"valueOf",
			"hasOwnProperty",
		]) {
			expect(resolveMarketClassifierVersion(bad), bad).toBeNull();
		}
	});

	it("returns frozen ABSENT_IS_OLD defaults on empty input and canonical key order", () => {
		const empty = classifyMarket({});
		expect(empty).toEqual({
			version: "market-classifier/v1",
			vertical: "other",
			structure: {
				payoffKind: "unknown",
				rewardsEligible: null,
				feeTier: "unknown",
			},
			state: {
				priceBand: "unknown",
				anchor: "unknown",
				regime: "unknown",
			},
		});
		expect(Object.isFrozen(empty)).toBe(true);
		expect(Object.isFrozen(empty.structure)).toBe(true);
		expect(Object.isFrozen(empty.state)).toBe(true);
		expect(Object.keys(empty)).toEqual([
			"version",
			"vertical",
			"structure",
			"state",
		]);
		expect(Object.keys(empty.structure)).toEqual([
			"payoffKind",
			"rewardsEligible",
			"feeTier",
		]);
		expect(Object.keys(empty.state)).toEqual(["priceBand", "anchor", "regime"]);
	});

	it("classifies vertical axis with strict Step 1–4 precedence and crypto_short tokens", () => {
		// Step 1: explicit sports flags/fields override category and weather text.
		expect(
			classifyMarket({
				isSports: true,
				category: "weather_daily",
				question: "Highest temperature in Miami?",
			}).vertical,
		).toBe("sports");
		expect(classifyMarket({ sport: " nba " }).vertical).toBe("sports");
		expect(classifyMarket({ sportsMarketType: "moneyline" }).vertical).toBe(
			"sports",
		);

		// Step 2: Object.hasOwn category lookup; prototype keys ignored; isSports=false blocks category sports.
		expect(classifyMarket({ category: "weather_daily" }).vertical).toBe(
			"weather",
		);
		expect(classifyMarket({ category: "sports_esports" }).vertical).toBe(
			"sports",
		);
		expect(
			classifyMarket({ category: "sports", isSports: false }).vertical,
		).toBe("other");
		expect(classifyMarket({ category: "macro_politics" }).vertical).toBe(
			"macro_politics",
		);
		expect(classifyMarket({ category: "crypto_short" }).vertical).toBe(
			"crypto_short",
		);
		expect(classifyMarket({ category: "__proto__" }).vertical).toBe("other");
		expect(classifyMarket({ category: "toString" }).vertical).toBe("other");

		// Step 3a: weather prefixes & tokens (including METAR & curly apostrophes).
		expect(classifyMarket({ eventSlug: "KXHIGHMIA-26DEC28" }).vertical).toBe(
			"weather",
		);
		expect(
			classifyMarket({
				eventSlug: "highest-temperature-in-miami-on-december-28-2026",
				question: "Highest temperature in Miami 74-75F?",
			}).vertical,
		).toBe("weather");
		expect(
			classifyMarket({ question: "O'Hare METAR rainfall > 0.5in?" }).vertical,
		).toBe("weather");

		// Step 3b: sports/esports prefixes & tokens; isSports=false skips sports matching.
		expect(
			classifyMarket({ eventSlug: "nba-lal-bos-2026-12-28" }).vertical,
		).toBe("sports");
		expect(classifyMarket({ eventSlug: "cs2-navi-faze" }).vertical).toBe(
			"sports",
		);
		expect(
			classifyMarket({
				eventSlug: "nba-lal-bos-2026-12-28",
				isSports: false,
			}).vertical,
		).toBe("other");

		// Step 3c: short-horizon crypto by token or minutesToExpiry <= 240 vs long-horizon residual.
		expect(
			classifyMarket({ eventSlug: "btc-updown-15m-1760000000" }).vertical,
		).toBe("crypto_short");
		expect(
			classifyMarket({
				category: "crypto",
				question: "ETH price above 4000?",
				minutesToExpiry: 240,
			}).vertical,
		).toBe("crypto_short");
		expect(
			classifyMarket({
				question: "Will Bitcoin reach $150k by December 2027?",
				minutesToExpiry: 241,
			}).vertical,
		).toBe("other");
		expect(
			classifyMarket({
				question: "Will Bitcoin reach $150k by December 2027?",
				minutesToExpiry: -5,
			}).vertical,
		).toBe("other");

		// Step 3d: macro/politics prefixes & tokens; Step 4: residual "other".
		expect(classifyMarket({ eventSlug: "KXCPI-26DEC" }).vertical).toBe(
			"macro_politics",
		);
		expect(
			classifyMarket({ question: "Fed interest rate cut in January?" })
				.vertical,
		).toBe("macro_politics");
		expect(
			classifyMarket({
				category: "culture_tech",
				question: "Avengers opening weekend box office?",
			}).vertical,
		).toBe("other");
	});

	it("classifies structure axis with tri-state rewardsEligible and taker-only feeTier (no feeRateBps)", () => {
		// payoffKind
		expect(classifyMarket({ negRisk: true }).structure.payoffKind).toBe(
			"neg_risk_bracket",
		);
		expect(classifyMarket({ negRisk: false }).structure.payoffKind).toBe(
			"binary",
		);
		expect(classifyMarket({ outcomeCount: 2 }).structure.payoffKind).toBe(
			"binary",
		);
		expect(classifyMarket({ outcomeCount: 3 }).structure.payoffKind).toBe(
			"unknown",
		);

		// rewardsEligible tri-state
		expect(
			classifyMarket({ rewardsEligible: true }).structure.rewardsEligible,
		).toBe(true);
		expect(
			classifyMarket({ rewardsEligible: false, rewardsDailyRateUsd: 50 })
				.structure.rewardsEligible,
		).toBe(false);
		expect(
			classifyMarket({ rewardsDailyRateUsd: 25 }).structure.rewardsEligible,
		).toBe(true);
		expect(
			classifyMarket({ rewardsDailyRateUsd: 25, rewardsMaxSpreadCents: 4.5 })
				.structure.rewardsEligible,
		).toBe(true);
		expect(
			classifyMarket({ rewardsDailyRateUsd: 0, rewardsMaxSpreadCents: 4.5 })
				.structure.rewardsEligible,
		).toBe(false);
		expect(
			classifyMarket({ rewardsDailyRateUsd: 25, rewardsMaxSpreadCents: 0 })
				.structure.rewardsEligible,
		).toBe(false);
		expect(
			classifyMarket({ rewardsDailyRateUsd: 25, rewardsMaxSpreadCents: -1 })
				.structure.rewardsEligible,
		).toBeNull();
		expect(
			classifyMarket({
				rewardsDailyRateUsd: 25,
				rewardsMaxSpreadCents: Number.NaN,
			}).structure.rewardsEligible,
		).toBeNull();
		expect(
			classifyMarket({ rewardsDailyRateUsd: Number.POSITIVE_INFINITY })
				.structure.rewardsEligible,
		).toBeNull();

		// feeTier: taker-only coefficient r in [0, 1]; never inferred from vertical.
		expect(classifyMarket({ takerFeeRate: 0 }).structure.feeTier).toBe("zero");
		expect(classifyMarket({ takerFeeRate: 0.01 }).structure.feeTier).toBe(
			"low",
		);
		expect(classifyMarket({ takerFeeRate: 0.02 }).structure.feeTier).toBe(
			"low",
		);
		expect(classifyMarket({ takerFeeRate: 0.04 }).structure.feeTier).toBe(
			"high",
		);
		expect(classifyMarket({ takerFeeRate: 0.05 }).structure.feeTier).toBe(
			"high",
		);
		expect(classifyMarket({ takerFeeRate: 0.0695 }).structure.feeTier).toBe(
			"high",
		);
		expect(classifyMarket({ takerFeeRate: 0.07 }).structure.feeTier).toBe(
			"high",
		);
		expect(classifyMarket({ feesEnabled: false }).structure.feeTier).toBe(
			"zero",
		);
		expect(classifyMarket({ feesEnabled: true }).structure.feeTier).toBe(
			"unknown",
		);
		expect(
			classifyMarket({ takerFeeRate: 1.5, feesEnabled: false }).structure
				.feeTier,
		).toBe("unknown");
		expect(
			classifyMarket({ takerFeeRate: -0.01, feesEnabled: false }).structure
				.feeTier,
		).toBe("unknown");
		expect(
			classifyMarket({ takerFeeRate: Number.NaN, feesEnabled: false }).structure
				.feeTier,
		).toBe("unknown");
		expect(classifyMarket({ sport: "nba" }).structure.feeTier).toBe("unknown");
		expect(
			classifyMarket({ category: "weather_daily" }).structure.feeTier,
		).toBe("unknown");
	});

	it("classifies state axis across scale=100 & scale=1000 price bands, anchor precedence, and VolatilityRegime", () => {
		// priceBand at scale=100 (0.01) and scale=1000 (0.001) ticks.
		expect(
			classifyMarket({ bestBid: 0.49, bestAsk: 0.51 }).state.priceBand,
		).toBe("core");
		expect(
			classifyMarket({ bestBid: 0.199, bestAsk: 0.201 }).state.priceBand,
		).toBe("core");
		expect(
			classifyMarket({ bestBid: 0.799, bestAsk: 0.801 }).state.priceBand,
		).toBe("core");
		expect(
			classifyMarket({ bestBid: 0.15, bestAsk: 0.17 }).state.priceBand,
		).toBe("shoulder");
		expect(
			classifyMarket({ bestBid: 0.099, bestAsk: 0.101 }).state.priceBand,
		).toBe("shoulder");
		expect(
			classifyMarket({ bestBid: 0.899, bestAsk: 0.901 }).state.priceBand,
		).toBe("shoulder");
		expect(
			classifyMarket({ bestBid: 0.004, bestAsk: 0.006 }).state.priceBand,
		).toBe("extreme");
		expect(
			classifyMarket({ bestBid: 0.901, bestAsk: 0.903 }).state.priceBand,
		).toBe("extreme");
		expect(classifyMarket({ mid: 0.5 }).state.priceBand).toBe("core");

		// Crossed or partial book NEVER falls back to mid.
		expect(
			classifyMarket({ bestBid: 0.7, bestAsk: 0.3, mid: 0.5 }).state.priceBand,
		).toBe("unknown");
		expect(classifyMarket({ bestBid: 0.5, mid: 0.5 }).state.priceBand).toBe(
			"unknown",
		);
		expect(
			classifyMarket({ bestBid: -0.01, bestAsk: 0.5, mid: 0.5 }).state
				.priceBand,
		).toBe("unknown");

		// anchor: "unknown" distinct from verified "none", trim/lowercase, precedence, stale -> "none".
		expect(classifyMarket({ anchor: "none" }).state.anchor).toBe("none");
		expect(classifyMarket({ anchor: "  Kalshi_Book  " }).state.anchor).toBe(
			"kalshi_book",
		);
		expect(classifyMarket({ anchor: "arena_feed" }).state.anchor).toBe(
			"arena_feed",
		);
		expect(classifyMarket({ anchor: "metar_nwp" }).state.anchor).toBe(
			"metar_nwp",
		);
		expect(classifyMarket({ anchor: "spot_exchange" }).state.anchor).toBe(
			"spot_exchange",
		);
		expect(classifyMarket({ anchor: "__proto__" }).state.anchor).toBe(
			"unknown",
		);
		expect(classifyMarket({ anchor: "toString" }).state.anchor).toBe("unknown");
		expect(classifyMarket({ anchors: [] }).state.anchor).toBe("none");
		expect(classifyMarket({ anchors: ["none", " NONE "] }).state.anchor).toBe(
			"none",
		);
		expect(classifyMarket({ anchors: ["bogus", "none"] }).state.anchor).toBe(
			"unknown",
		);
		expect(
			classifyMarket({
				anchors: ["spot_exchange", "metar_nwp", "kalshi_book", "arena_feed"],
			}).state.anchor,
		).toBe("arena_feed");
		expect(
			classifyMarket({ anchors: ["metar_nwp", "kalshi_book"] }).state.anchor,
		).toBe("kalshi_book");
		expect(
			classifyMarket({ anchor: "kalshi_book", anchorFresh: false }).state
				.anchor,
		).toBe("none");

		// regime: aligned 1:1 with VolatilityRegime + "unknown"; malformed inputs fail closed.
		expect(classifyMarket({ max1mJumpCents: 3 }).state.regime).toBe("jump");
		expect(classifyMarket({ max1mJumpCents: 1 }).state.regime).toBe("quiet");
		expect(
			classifyMarket({ oscillationBv: 0.2, jumpShare: 0.9 }).state.regime,
		).toBe("quiet");
		expect(
			classifyMarket({ oscillationBv: 0.8, jumpShare: 0.65 }).state.regime,
		).toBe("jump");
		expect(
			classifyMarket({ oscillationBv: 0.8, jumpShare: 0.35 }).state.regime,
		).toBe("chop");
		expect(
			classifyMarket({ oscillationBv: 0.8, jumpShare: 0.5 }).state.regime,
		).toBe("balanced");
		expect(classifyMarket({ oscillationBv: 0.8 }).state.regime).toBe("unknown");
		expect(classifyMarket({ jumpShare: 0.9 }).state.regime).toBe("unknown");
		expect(
			classifyMarket({ max1mJumpCents: 1, oscillationBv: -0.5 }).state.regime,
		).toBe("unknown");
		expect(
			classifyMarket({ max1mJumpCents: -1, oscillationBv: 0.1 }).state.regime,
		).toBe("unknown");
		expect(
			classifyMarket({ max1mJumpCents: 1, jumpShare: 1.5 }).state.regime,
		).toBe("unknown");
	});

	it("stamps custom version on overridden config and fails closed on malformed custom configs", () => {
		const validCustom = { ...MARKET_CLASSIFIER_CONFIG, lowFeeRateMax: 0.05 };
		const customProfile = classifyMarket(
			{ takerFeeRate: 0.04, mid: 0.5, max1mJumpCents: 1 },
			validCustom,
		);
		expect(customProfile.version).toBe(MARKET_CLASSIFIER_CUSTOM_VERSION);
		expect(customProfile.structure.feeTier).toBe("low");

		const broken = classifyMarket(
			{
				category: "crypto",
				question: "BTC long horizon",
				minutesToExpiry: 9999,
				takerFeeRate: 0.01,
				mid: 0.5,
				max1mJumpCents: 1,
			},
			{
				...MARKET_CLASSIFIER_CONFIG,
				cryptoShortMaxMinutes: Number.POSITIVE_INFINITY,
				lowFeeRateMax: 0,
				coreBandMinMid: 0.9,
				coreBandMaxMid: 0.1,
				jump1mCentsThreshold: 150,
			},
		);
		expect(broken.vertical).toBe("other");
		expect(broken.structure.feeTier).toBe("unknown");
		expect(broken.state.priceBand).toBe("unknown");
		expect(broken.state.regime).toBe("unknown");

		const resolved = resolveMarketClassifierVersion("market-classifier/v1");
		expect(resolved).not.toBeNull();
		if (!resolved) throw new Error("expected v1");
		expect(
			classifyMarketAtVersion(resolved, {
				category: "weather_daily",
				negRisk: true,
				takerFeeRate: 0.01,
			}).version,
		).toBe("market-classifier/v1");
	});

	it("is deterministic across permuted tags, round-trips JSON identically, and matches golden hash pins", () => {
		const resolved = resolveMarketClassifierVersion(undefined);
		expect(resolved).not.toBeNull();
		if (!resolved) throw new Error("expected absent pinned v1");

		const a = classifyMarketAtVersion(resolved, {
			eventSlug: "highest-temperature-in-miami-on-december-28-2026",
			question: "Highest temperature in Miami 74-75F?",
			tags: ["Weather", "Miami", "Daily", "Miami"],
			negRisk: true,
			rewardsDailyRateUsd: 30,
			rewardsMaxSpreadCents: 4.5,
			takerFeeRate: 0.01,
			bestBid: 0.48,
			bestAsk: 0.52,
			anchors: ["metar_nwp", "none"],
			max1mJumpCents: 1.5,
			oscillationBv: 0.2,
			jumpShare: 0.1,
		});
		const b = classifyMarketAtVersion(resolved, {
			eventSlug: "highest-temperature-in-miami-on-december-28-2026",
			question: "Highest temperature in Miami 74-75F?",
			tags: ["Daily", "Weather", "Miami"],
			negRisk: true,
			rewardsDailyRateUsd: 30,
			rewardsMaxSpreadCents: 4.5,
			takerFeeRate: 0.01,
			bestBid: 0.48,
			bestAsk: 0.52,
			anchors: ["none", "metar_nwp"],
			max1mJumpCents: 1.5,
			oscillationBv: 0.2,
			jumpShare: 0.1,
		});
		expect(JSON.stringify(a)).toBe(JSON.stringify(b));

		const corpus: readonly MarketClassifierInput[] = [
			{
				eventSlug: "highest-temperature-in-nyc-on-december-28-2026",
				negRisk: true,
				rewardsDailyRateUsd: 25,
				rewardsMaxSpreadCents: 4.5,
				takerFeeRate: 0.01,
				bestBid: 0.49,
				bestAsk: 0.51,
				anchor: "metar_nwp",
				max1mJumpCents: 1,
			},
			{
				eventSlug: "nba-lal-bos-2026-12-28",
				sport: "nba",
				sportsMarketType: "moneyline",
				negRisk: false,
				rewardsEligible: false,
				takerFeeRate: 0.05,
				bestBid: 0.42,
				bestAsk: 0.44,
				anchors: ["kalshi_book", "arena_feed"],
				oscillationBv: 0.9,
				jumpShare: 0.72,
			},
			{
				eventSlug: "KXCPI-26DEC",
				negRisk: false,
				rewardsEligible: false,
				takerFeeRate: 0.07,
				bestBid: 0.14,
				bestAsk: 0.16,
				anchor: "none",
				oscillationBv: 0.6,
				jumpShare: 0.2,
			},
			{
				eventSlug: "btc-updown-15m-1760000000",
				negRisk: false,
				rewardsEligible: false,
				takerFeeRate: 0.05,
				bestBid: 0.05,
				bestAsk: 0.06,
				anchor: "spot_exchange",
				oscillationBv: 0.7,
				jumpShare: 0.5,
			},
			{
				category: "culture_tech",
				question: "Avengers opening weekend box office?",
			},
		];

		const profiles: MarketProfile[] = corpus.map((input) =>
			classifyMarketAtVersion(resolved, input),
		);
		for (const profile of profiles) {
			expect(JSON.parse(JSON.stringify(profile))).toEqual(profile);
		}

		expect(profiles).toEqual([
			{
				version: "market-classifier/v1",
				vertical: "weather",
				structure: {
					payoffKind: "neg_risk_bracket",
					rewardsEligible: true,
					feeTier: "low",
				},
				state: {
					priceBand: "core",
					anchor: "metar_nwp",
					regime: "quiet",
				},
			},
			{
				version: "market-classifier/v1",
				vertical: "sports",
				structure: {
					payoffKind: "binary",
					rewardsEligible: false,
					feeTier: "high",
				},
				state: {
					priceBand: "core",
					anchor: "arena_feed",
					regime: "jump",
				},
			},
			{
				version: "market-classifier/v1",
				vertical: "macro_politics",
				structure: {
					payoffKind: "binary",
					rewardsEligible: false,
					feeTier: "high",
				},
				state: {
					priceBand: "shoulder",
					anchor: "none",
					regime: "chop",
				},
			},
			{
				version: "market-classifier/v1",
				vertical: "crypto_short",
				structure: {
					payoffKind: "binary",
					rewardsEligible: false,
					feeTier: "high",
				},
				state: {
					priceBand: "extreme",
					anchor: "spot_exchange",
					regime: "balanced",
				},
			},
			{
				version: "market-classifier/v1",
				vertical: "other",
				structure: {
					payoffKind: "unknown",
					rewardsEligible: null,
					feeTier: "unknown",
				},
				state: {
					priceBand: "unknown",
					anchor: "unknown",
					regime: "unknown",
				},
			},
		]);
		expect(hashCanonical(MARKET_CLASSIFIER_CONFIG)).toBe(
			"sha256:959af4b6f41aa2237b670424e2d2020603f21c551d69e7c3d51e4c4064fae8a8",
		);
		expect(hashCanonical(profiles)).toBe(
			"sha256:934a0330c29bbbba147dc6dc0c3e4560546445ac3197cdc3df7d9cb7207fc9d0",
		);
	});
});
