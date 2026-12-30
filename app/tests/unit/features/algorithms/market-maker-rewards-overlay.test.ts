// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
	MarketMakerControlPolicySchema,
	MarketMakerMarketSelectorSchema,
	MarketMakerPlannerConfigSchema,
	marketMakerTargetLiveSlots,
} from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	joinMarketMakerRewardsInput,
	MarketMakerConfigSchema,
	type MarketMakerRewardsConfig,
	type MarketMakerRewardsInput,
	marketMakerDefinition,
	planRewardsOverlay,
	splitMarketMakerRewardsInput,
	staleOwnedRewardsBids,
} from "@/features/algorithms/market-maker";
import { MARKET_MAKER_REWARDS_REASON_CLASSES } from "@/features/algorithms/market-maker/rewards-overlay";
import {
	MARKET_MAKER_PLANNER_DIGEST,
	MARKET_MAKER_REWARDS_PLANNER_DIGEST,
	plannerDigestForPolicy,
} from "@/features/algorithms/market-maker/runtime/planner-digest";
import {
	REWARDS_RANKER_ABSENT_VERSION,
	REWARDS_RANKER_LATEST_VERSION,
	REWARDS_RANKER_V3_VERSION,
	resolveRewardsRankerVersion,
	selectRewardsSeedsAtVersion,
} from "@/features/algorithms/selectors";
import { measureAssignmentRisk } from "@/features/assignment-guards/limits";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureSnapshot,
} from "@/features/market-features";
import {
	ALLOWED_QUOTE_POSITION_BRANCHES,
	ISO_TIMESTAMPTZ_SQL_RE,
	SELF_MANAGED_REWARDS_SWEEP_AFTER_MINUTES,
} from "@/features/trading/order-ledger.types";

const PLANNER_DIR = path.resolve(
	"src/features/algorithms/market-maker/planner",
);
const OVERLAY_FILE = path.resolve(
	"src/features/algorithms/market-maker/rewards-overlay.ts",
);
const REWARDS_RANKER_RULES_DIR = path.resolve(
	"src/features/algorithms/selectors/rewards-ranker/rules",
);

/**
 * Flat SHA-1 git tree hash (`40` lowercase hex chars, matching
 * `poly.maker.twin-source.v1.contract.ts:37` and `market-selector.test.ts`).
 */
function logicalTreeHashFromPaths(files: readonly string[]): string {
	const seen = new Set<string>();
	const entries = files.map((file) => {
		const name = path.basename(file);
		if (seen.has(name)) throw new Error(`duplicate digest file name: ${name}`);
		seen.add(name);
		const stat = statSync(file);
		if (!stat.isFile()) throw new Error(`digest path must be a file: ${file}`);
		const data = readFileSync(file);
		const blob = createHash("sha1")
			.update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]))
			.digest();
		const mode = stat.mode & 0o111 ? "100755" : "100644";
		return {
			name,
			bytes: Buffer.concat([Buffer.from(`${mode} ${name}\0`), blob]),
		};
	});
	entries.sort((a, b) =>
		Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
	);
	const body = Buffer.concat(entries.map((e) => e.bytes));
	return createHash("sha1")
		.update(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]))
		.digest("hex");
}

function listFlatFiles(dir: string): string[] {
	return readdirSync(dir)
		.sort()
		.map((name) => path.join(dir, name));
}

const NOW = 1_800_000_000_000;

function baseRewardsConfig(
	overrides: Partial<MarketMakerRewardsConfig> = {},
): MarketMakerRewardsConfig {
	return {
		...DEFAULT_MARKET_MAKER_CONFIG,
		engineVersion: "v2",
		hedgeCapBasis: "unmatched",
		maxHedgePairSum: 0.98,
		pairSum: 0.99,
		sizeShares: 20,
		inventoryCapShares: 20,
		marketCapUsd: 40,
		maxUnhedgedCostUsd: 25,
		minFairPrice: 0.27,
		maxFairPrice: 0.73,
		rewardsBand: {
			quoteOffsetFraction: 0.35,
			maxQuoteOffsetCents: 1.5,
			staleBookMs: 45_000,
			requoteTicks: 2,
			minHoursToExpiry: 2,
		},
		weatherFloor: { enabled: true },
		...overrides,
	};
}

function baseRewardsInput(
	overrides: Partial<MarketMakerRewardsInput> = {},
): MarketMakerRewardsInput {
	return {
		nowMs: NOW,
		conditionId: "0xweather1",
		tokens: [
			{
				tokenId: "yes-1",
				outcome: "YES",
				book: {
					bestBid: 0.49,
					bestAsk: 0.51,
					bestBidShares: 100,
					bestAskShares: 100,
					observedAtMs: NOW - 1_000,
				},
				metadata: {
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: NOW - 5_000,
				},
			},
			{
				tokenId: "no-1",
				outcome: "NO",
				book: {
					bestBid: 0.49,
					bestAsk: 0.51,
					bestBidShares: 100,
					bestAskShares: 100,
					observedAtMs: NOW - 1_000,
				},
				metadata: {
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: NOW - 5_000,
				},
			},
		],
		game: null,
		account: {
			holdings: [],
			foreignExposure: [],
			observedAtMs: NOW - 1_000,
		},
		ownOrders: [],
		rewards: { maxSpreadCents: 4.5, minSizeShares: 20 },
		endDateMs: NOW + 12 * 3_600_000,
		externalSignals: {
			weatherFloor: { unit: "C", bracketMaxInclusive: 15, observedHigh: 12 },
			weatherObservedAtMs: NOW - 10_000,
		},
		...overrides,
	};
}

describe("P2 rewards convergence digests & schemas (task.1791071363)", () => {
	it("preserves MARKET_MAKER_PLANNER_DIGEST byte-identically when rewardsBand is absent", () => {
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			"fffc2272a650cf86236268a423902737dba1333d",
		);
		expect(plannerDigestForPolicy(DEFAULT_MARKET_MAKER_CONFIG)).toBe(
			MARKET_MAKER_PLANNER_DIGEST,
		);
		expect(plannerDigestForPolicy(baseRewardsConfig())).toBe(
			MARKET_MAKER_REWARDS_PLANNER_DIGEST,
		);
	});

	it("pins MARKET_MAKER_REWARDS_PLANNER_DIGEST to the real flat tree hash", () => {
		const computed = logicalTreeHashFromPaths([
			...listFlatFiles(PLANNER_DIR),
			OVERLAY_FILE,
			path.resolve(
				PLANNER_DIR,
				"../../../market-features/pricing-regime-classifier.ts",
			),
			...listFlatFiles(REWARDS_RANKER_RULES_DIR),
		]);
		expect(MARKET_MAKER_REWARDS_PLANNER_DIGEST).toBe(computed);
	});

	it("keeps MarketMakerPlannerConfigSchema and MarketMakerConfigSchema identical for rewards fields", () => {
		const valid = baseRewardsConfig({
			entryPhase: "always_open_until_expiry",
		} as never);
		expect(MarketMakerPlannerConfigSchema.safeParse(valid)).toEqual(
			MarketMakerConfigSchema.safeParse(valid),
		);
		expect(MarketMakerConfigSchema.safeParse(valid).success).toBe(true);

		const badNoV2 = { ...valid, engineVersion: "v0" };
		expect(MarketMakerPlannerConfigSchema.safeParse(badNoV2).success).toBe(
			false,
		);
		expect(MarketMakerConfigSchema.safeParse(badNoV2).success).toBe(false);

		const badNoUnmatched = { ...valid, hedgeCapBasis: undefined };
		expect(
			MarketMakerPlannerConfigSchema.safeParse(badNoUnmatched).success,
		).toBe(false);
		expect(MarketMakerConfigSchema.safeParse(badNoUnmatched).success).toBe(
			false,
		);

		const badWeatherAlone = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			weatherFloor: { enabled: true },
		};
		expect(
			MarketMakerPlannerConfigSchema.safeParse(badWeatherAlone).success,
		).toBe(false);
		expect(MarketMakerConfigSchema.safeParse(badWeatherAlone).success).toBe(
			false,
		);

		const badFailClosedWithoutRewardsBand = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			entryPhase: "always_open_until_expiry" as const,
			weatherFloor: { enabled: true, failClosed: true },
		};
		expect(
			MarketMakerPlannerConfigSchema.safeParse(badFailClosedWithoutRewardsBand)
				.success,
		).toBe(false);
		expect(
			MarketMakerConfigSchema.safeParse(badFailClosedWithoutRewardsBand)
				.success,
		).toBe(false);

		const withShields = baseRewardsConfig({
			entryPhase: "always_open_until_expiry",
			rewardsBand: {
				quoteOffsetFraction: 0.35,
				maxQuoteOffsetCents: 1.5,
				staleBookMs: 45_000,
				requoteTicks: 2,
				minHoursToExpiry: 2,
				dropCancelEager: true,
				maxEventSumProb: 1.03,
			},
			weatherFloor: { enabled: true, failClosed: true },
		} as never);
		expect(MarketMakerPlannerConfigSchema.safeParse(withShields)).toEqual(
			MarketMakerConfigSchema.safeParse(withShields),
		);
		expect(MarketMakerConfigSchema.safeParse(withShields).success).toBe(true);

		const badMaxEventSumProbZero = {
			...withShields,
			rewardsBand: { ...withShields.rewardsBand, maxEventSumProb: 0 },
		};
		const badMaxEventSumProbOver = {
			...withShields,
			rewardsBand: { ...withShields.rewardsBand, maxEventSumProb: 2.01 },
		};
		expect(
			MarketMakerPlannerConfigSchema.safeParse(badMaxEventSumProbZero).success,
		).toBe(false);
		expect(
			MarketMakerConfigSchema.safeParse(badMaxEventSumProbZero).success,
		).toBe(false);
		expect(
			MarketMakerPlannerConfigSchema.safeParse(badMaxEventSumProbOver).success,
		).toBe(false);
		expect(
			MarketMakerConfigSchema.safeParse(badMaxEventSumProbOver).success,
		).toBe(false);

		const sel = MarketMakerMarketSelectorSchema.safeParse({
			kind: "rewards_ranked_universe",
			version: REWARDS_RANKER_V3_VERSION,
			scoringSlotCapUsd: 40,
		});
		expect(sel.success).toBe(true);
		if (sel.success) {
			expect(
				marketMakerTargetLiveSlots({ market: sel.data, maxMarkets: 3 }),
			).toBe(3);
		}
	});
});

describe("planRewardsOverlay & staleOwnedRewardsBids invariants", () => {
	it("round-trips split/join strictly and emits position_branch rewards_maker", () => {
		const input = baseRewardsInput();
		const { facts, runFacts } = splitMarketMakerRewardsInput(input);
		expect(joinMarketMakerRewardsInput(facts, runFacts)).toEqual(input);

		const decision = marketMakerDefinition.decide(input, baseRewardsConfig());
		expect(decision.status).toBe("ready");
		expect(decision.orders).toHaveLength(2);
		expect(
			decision.orders.every((o) => o.position_branch === "rewards_maker"),
		).toBe(true);
	});

	it("cancels all open orders on weather_floor_eliminated even when book is stale", () => {
		const staleTs = NOW - 120_000;
		const input = baseRewardsInput({
			tokens: baseRewardsInput().tokens.map((t) => ({
				...t,
				book: t.book ? { ...t.book, observedAtMs: staleTs } : null,
			})),
			externalSignals: {
				weatherFloor: { unit: "C", bracketMaxInclusive: 15, observedHigh: 16 },
				weatherObservedAtMs: NOW - 1_000,
			},
			ownOrders: [
				{
					orderId: "ord-1",
					tokenId: "yes-1",
					level: 1,
					limitPrice: 0.48,
					shares: 20,
				},
			],
		});
		const plan = planRewardsOverlay(input, baseRewardsConfig());
		expect(plan.reason).toBe("weather_floor_eliminated");
		expect(plan.intents).toEqual([]);
		expect(plan.cancels).toEqual([
			{
				orderId: "ord-1",
				tokenId: "yes-1",
				level: 1,
				reason: "weather_floor_eliminated",
			},
		]);
		expect(staleOwnedRewardsBids(input, baseRewardsConfig())).toEqual(
			plan.cancels,
		);
	});

	it("cancels all open orders on near_expiry", () => {
		const input = baseRewardsInput({
			endDateMs: NOW + 3_600_000,
			ownOrders: [
				{
					orderId: "o1",
					tokenId: "yes-1",
					level: 1,
					limitPrice: 0.48,
					shares: 20,
				},
			],
		});
		const plan = planRewardsOverlay(input, baseRewardsConfig());
		expect(plan.reason).toBe("near_expiry");
		expect(plan.cancels).toHaveLength(1);
	});

	it("caps light-leg hedge by FIFO unmatchedHeavyBasis and blocks unknown lots", () => {
		const inputWithLots = baseRewardsInput({
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 20,
						costUsdc: 10.6,
						lots: [{ shares: 20, costUsdc: 10.6 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
		});
		const plan = planRewardsOverlay(
			inputWithLots,
			baseRewardsConfig({ maxHedgePairSum: 0.98 }),
		);
		const noQuote = plan.quotes.find((q) => q.tokenId === "no-1");
		expect(noQuote?.limitPrice).toBeLessThanOrEqual(0.45);
		expect(plan.diagnostics.hedgeCapBound).toBe(true);

		const inputNoLots = baseRewardsInput({
			account: {
				holdings: [{ tokenId: "yes-1", shares: 20, costUsdc: 10.6 }],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
		});
		const blocked = planRewardsOverlay(
			inputNoLots,
			baseRewardsConfig({ inventoryCapShares: 80, maxHedgePairSum: 0.98 }),
		);
		expect(blocked.quotes).toEqual([]);
		expect(blocked.diagnostics.hedgeLotsUnknown).toBe(true);
	});

	it("does not flag valid risk-reducing light-leg hedges outside rewardsMaxSpread as stale", () => {
		const input = baseRewardsInput({
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 20,
						costUsdc: 10.6,
						lots: [{ shares: 20, costUsdc: 10.6 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
			ownOrders: [
				{
					orderId: "hedge-no",
					tokenId: "no-1",
					level: 1,
					limitPrice: 0.45,
					shares: 20,
				},
			],
		});
		expect(
			staleOwnedRewardsBids(
				input,
				baseRewardsConfig({ maxHedgePairSum: 0.98 }),
			),
		).toEqual([]);
	});

	it("exempts risk-reducing light-leg hedge up to 2x marketCapUsd", () => {
		const input = baseRewardsInput({
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 40,
						costUsdc: 20,
						lots: [{ shares: 40, costUsdc: 20 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
		});
		const plan = planRewardsOverlay(
			input,
			baseRewardsConfig({
				inventoryCapShares: 80,
				marketCapUsd: 25,
				maxUnhedgedCostUsd: 40,
				maxHedgePairSum: 0.98,
			}),
		);
		expect(plan.status).toBe("quoted");
		expect(plan.intents.map((q) => q.tokenId)).toEqual(["no-1"]);
		expect(plan.detail).toBe("market_cap_hedge_only");
	});

	it("withholds opening legs outside band while preserving extremeOddsHedgeOnly", () => {
		const [baseA, baseB] = baseRewardsInput().tokens;
		if (!baseA || !baseB) throw new Error("missing base tokens");
		const input = baseRewardsInput({
			tokens: [
				{
					...baseA,
					book: {
						bestBid: 0.8,
						bestAsk: 0.82,
						bestBidShares: 50,
						bestAskShares: 50,
						observedAtMs: NOW - 500,
					},
				},
				{
					...baseB,
					book: {
						bestBid: 0.18,
						bestAsk: 0.2,
						bestBidShares: 50,
						bestAskShares: 50,
						observedAtMs: NOW - 500,
					},
				},
			],
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 20,
						costUsdc: 12,
						lots: [{ shares: 20, costUsdc: 12 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
		});
		const plan = planRewardsOverlay(
			input,
			baseRewardsConfig({
				minFairPrice: 0.27,
				maxFairPrice: 0.73,
				maxHedgePairSum: 0.98,
			}),
		);
		expect(plan.status).toBe("quoted");
		expect(plan.detail).toBe("extreme_odds_hedge_only");
		expect(plan.intents.map((q) => q.tokenId)).toEqual(["no-1"]);
	});

	it("respects maxUnhedgedCostUsd by withholding heavy leg only", () => {
		const input = baseRewardsInput({
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 20,
						costUsdc: 18,
						lots: [{ shares: 20, costUsdc: 10 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
		});
		const plan = planRewardsOverlay(
			input,
			baseRewardsConfig({ inventoryCapShares: 40, maxUnhedgedCostUsd: 20 }),
		);
		expect(plan.status).toBe("quoted");
		expect(plan.intents.map((q) => q.tokenId)).toEqual(["no-1"]);
		expect(plan.detail).toBe("max_unhedged_cost");
	});
});

describe("task.1791071397 opt-in rewards overlay shields", () => {
	it("classifies weather_floor_unavailable as failure and enforces scoped fail-closed semantics", () => {
		expect(MARKET_MAKER_REWARDS_REASON_CLASSES.weather_floor_unavailable).toBe(
			"failure",
		);
		const staleTs = NOW - 120_000;
		const staleBase = baseRewardsInput({
			tokens: baseRewardsInput().tokens.map((t) => ({
				...t,
				book: t.book ? { ...t.book, observedAtMs: staleTs } : null,
			})),
			ownOrders: [
				{
					orderId: "ord-1",
					tokenId: "yes-1",
					level: 1,
					limitPrice: 0.48,
					shares: 20,
				},
			],
		});
		const failClosedCfg = baseRewardsConfig({
			weatherFloor: { enabled: true, failClosed: true },
		});

		// Station expected + weatherFloor null -> refuse & cancel even on stale book.
		const missingFloor = {
			...staleBase,
			externalSignals: {
				weatherFloor: null,
				weatherObservedAtMs: null,
				weatherStationExpected: true,
			},
		};
		const plan = planRewardsOverlay(missingFloor, failClosedCfg);
		expect(plan.status).toBe("refused");
		expect(plan.reason).toBe("weather_floor_unavailable");
		expect(plan.detail).toBe("metar_floor_missing");
		expect(plan.cancels).toEqual([
			{
				orderId: "ord-1",
				tokenId: "yes-1",
				level: 1,
				reason: "weather_floor_unavailable",
			},
		]);
		expect(staleOwnedRewardsBids(missingFloor, failClosedCfg)).toEqual(
			plan.cancels,
		);

		// Eliminated still takes precedence over unavailable.
		const eliminatedPlan = planRewardsOverlay(
			{
				...missingFloor,
				externalSignals: {
					weatherFloor: {
						unit: "C",
						bracketMaxInclusive: 15,
						observedHigh: 16,
					},
					weatherObservedAtMs: NOW - 1_000,
					weatherStationExpected: true,
				},
			},
			failClosedCfg,
		);
		expect(eliminatedPlan.reason).toBe("weather_floor_eliminated");

		// Non-temperature pool (weatherStationExpected absent or false) is NOT refused.
		const nonWeather = baseRewardsInput({
			externalSignals: {
				weatherFloor: null,
				weatherObservedAtMs: null,
			},
		});
		expect(planRewardsOverlay(nonWeather, failClosedCfg).status).toBe("quoted");
		expect(
			planRewardsOverlay(
				{
					...nonWeather,
					externalSignals: {
						weatherFloor: null,
						weatherObservedAtMs: null,
						weatherStationExpected: false,
					},
				},
				failClosedCfg,
			).status,
		).toBe("quoted");

		// ABSENT_IS_OLD: failClosed absent/false never refuses missing floor.
		const defaultCfg = baseRewardsConfig({ weatherFloor: { enabled: true } });
		expect(
			planRewardsOverlay(
				baseRewardsInput({
					externalSignals: {
						weatherFloor: null,
						weatherObservedAtMs: null,
						weatherStationExpected: true,
					},
				}),
				defaultCfg,
			).status,
		).toBe("quoted");

		// weatherFloor.enabled: false disables failClosed as well.
		expect(
			planRewardsOverlay(
				baseRewardsInput({
					externalSignals: {
						weatherFloor: null,
						weatherObservedAtMs: null,
						weatherStationExpected: true,
					},
				}),
				baseRewardsConfig({
					weatherFloor: { enabled: false, failClosed: true },
				}),
			).status,
		).toBe("quoted");
	});

	it("eagerly cancels downward bid moves while preserving upward deadband at scale=100 and scale=1000", () => {
		const [baseA, baseB] = baseRewardsInput().tokens;
		if (!baseA || !baseB) throw new Error("missing base tokens");

		// scale=100 (tick=0.01), fair=0.50, targetOffset=0.015 => baseTargetBid = floor(0.485)=0.48
		const input100Down = baseRewardsInput({
			ownOrders: [
				{
					orderId: "o-yes",
					tokenId: "yes-1",
					level: 1,
					limitPrice: 0.49,
					shares: 20,
				},
				{
					orderId: "o-no",
					tokenId: "no-1",
					level: 1,
					limitPrice: 0.48,
					shares: 20,
				},
			],
		});
		const cfgHold = baseRewardsConfig();
		const cfgEager = baseRewardsConfig({
			rewardsBand: {
				quoteOffsetFraction: 0.35,
				maxQuoteOffsetCents: 1.5,
				staleBookMs: 45_000,
				requoteTicks: 2,
				minHoursToExpiry: 2,
				dropCancelEager: true,
			},
		});

		// Without dropCancelEager: 1c drop inside requoteTicks=2 deadband holds.
		expect(planRewardsOverlay(input100Down, cfgHold).reason).toBe("quote_hold");
		expect(staleOwnedRewardsBids(input100Down, cfgHold)).toEqual([]);

		// With dropCancelEager: 1c drop replaces immediately and flags stale_bid.
		const eagerPlan100 = planRewardsOverlay(input100Down, cfgEager);
		expect(eagerPlan100.cancels).toEqual([
			{
				orderId: "o-yes",
				tokenId: "yes-1",
				level: 1,
				reason: "replaced",
			},
		]);
		expect(
			eagerPlan100.intents.find((q) => q.tokenId === "yes-1")?.limitPrice,
		).toBe(0.48);
		expect(staleOwnedRewardsBids(input100Down, cfgEager)).toEqual([
			{
				orderId: "o-yes",
				tokenId: "yes-1",
				level: 1,
				reason: "stale_bid",
			},
		]);

		// Upward 1c move (resting 0.47 vs desired 0.48) still respects deadband=0.02.
		const input100Up = baseRewardsInput({
			ownOrders: [
				{
					orderId: "o-yes",
					tokenId: "yes-1",
					level: 1,
					limitPrice: 0.47,
					shares: 20,
				},
				{
					orderId: "o-no",
					tokenId: "no-1",
					level: 1,
					limitPrice: 0.48,
					shares: 20,
				},
			],
		});
		expect(planRewardsOverlay(input100Up, cfgEager).reason).toBe("quote_hold");
		expect(staleOwnedRewardsBids(input100Up, cfgEager)).toEqual([]);

		// Hedge leg stays exempt from dropCancelEager in staleOwnedRewardsBids
		// (orderTicks=49 > baseTargetBidTicks=48, yet <= hedgeCapTicks=53).
		const hedgeInput = baseRewardsInput({
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 20,
						costUsdc: 9,
						lots: [{ shares: 20, costUsdc: 9 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
			ownOrders: [
				{
					orderId: "h-no",
					tokenId: "no-1",
					level: 1,
					limitPrice: 0.49,
					shares: 20,
				},
			],
		});
		expect(staleOwnedRewardsBids(hedgeInput, cfgEager)).toEqual([]);

		// scale=1000 (tick=0.001): fair=0.500, targetOffset=0.015 => baseTargetBid = 0.485, deadband = 2 * 0.001 = 0.002.
		const make1000Input = (yesLimit: number) =>
			baseRewardsInput({
				tokens: [
					{
						...baseA,
						book: {
							bestBid: 0.499,
							bestAsk: 0.501,
							bestBidShares: 100,
							bestAskShares: 100,
							observedAtMs: NOW - 1_000,
						},
						metadata: {
							tickSize: 0.001,
							minOrderShares: 5,
							minOrderUsdc: 1,
							feeRateBps: 0,
							negRisk: false,
							acceptingOrders: true,
							observedAtMs: NOW - 5_000,
						},
					},
					{
						...baseB,
						book: {
							bestBid: 0.499,
							bestAsk: 0.501,
							bestBidShares: 100,
							bestAskShares: 100,
							observedAtMs: NOW - 1_000,
						},
						metadata: {
							tickSize: 0.001,
							minOrderShares: 5,
							minOrderUsdc: 1,
							feeRateBps: 0,
							negRisk: false,
							acceptingOrders: true,
							observedAtMs: NOW - 5_000,
						},
					},
				],
				ownOrders: [
					{
						orderId: "o-yes-1k",
						tokenId: "yes-1",
						level: 1,
						limitPrice: yesLimit,
						shares: 20,
					},
					{
						orderId: "o-no-1k",
						tokenId: "no-1",
						level: 1,
						limitPrice: 0.485,
						shares: 20,
					},
				],
			});
		const eager1000Down = planRewardsOverlay(make1000Input(0.486), cfgEager);
		expect(eager1000Down.cancels).toEqual([
			{
				orderId: "o-yes-1k",
				tokenId: "yes-1",
				level: 1,
				reason: "replaced",
			},
		]);
		expect(
			eager1000Down.intents.find((q) => q.tokenId === "yes-1")?.limitPrice,
		).toBe(0.485);
		expect(staleOwnedRewardsBids(make1000Input(0.486), cfgEager)).toEqual([
			{
				orderId: "o-yes-1k",
				tokenId: "yes-1",
				level: 1,
				reason: "stale_bid",
			},
		]);
		expect(planRewardsOverlay(make1000Input(0.484), cfgEager).reason).toBe(
			"quote_hold",
		);
		expect(staleOwnedRewardsBids(make1000Input(0.484), cfgEager)).toEqual([]);
	});

	it("enforces maxEventSumProb with validation order, staleness degrade, hedge-only fallback, and precedence", () => {
		const cfg = baseRewardsConfig({
			rewardsBand: {
				quoteOffsetFraction: 0.35,
				maxQuoteOffsetCents: 1.5,
				staleBookMs: 45_000,
				requoteTicks: 2,
				minHoursToExpiry: 2,
				maxEventSumProb: 1.03,
			},
		});

		// Invalid eventSumProb rejected even when timestamp is stale (finite/>0 checked first).
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -0.5]) {
			const res = planRewardsOverlay(
				baseRewardsInput({
					externalSignals: {
						weatherFloor: {
							unit: "C",
							bracketMaxInclusive: 15,
							observedHigh: 12,
						},
						weatherObservedAtMs: NOW - 1_000,
						eventSumProb: bad,
						eventSumProbObservedAtMs: NOW - 120_000,
					},
				}),
				cfg,
			);
			expect(res.status).toBe("blocked");
			expect(res.reason).toBe("invalid_input");
			expect(res.detail).toBe("event_sum_prob");
		}

		// Values > 2 stay valid and trigger overround refusal on flat book.
		const over2 = planRewardsOverlay(
			baseRewardsInput({
				externalSignals: {
					weatherFloor: {
						unit: "C",
						bracketMaxInclusive: 15,
						observedHigh: 12,
					},
					weatherObservedAtMs: NOW - 1_000,
					eventSumProb: 2.5,
					eventSumProbObservedAtMs: NOW - 1_000,
				},
				ownOrders: [
					{
						orderId: "o1",
						tokenId: "yes-1",
						level: 1,
						limitPrice: 0.48,
						shares: 20,
					},
				],
			}),
			cfg,
		);
		expect(over2.status).toBe("refused");
		expect(over2.reason).toBe("spread_outside_rewards_band");
		expect(over2.detail).toBe("event_sum_prob_exceeded");
		expect(over2.cancels).toHaveLength(1);

		// Stale eventSumProb degrades to pass-through.
		const staleSum = planRewardsOverlay(
			baseRewardsInput({
				externalSignals: {
					weatherFloor: {
						unit: "C",
						bracketMaxInclusive: 15,
						observedHigh: 12,
					},
					weatherObservedAtMs: NOW - 1_000,
					eventSumProb: 1.08,
					eventSumProbObservedAtMs: NOW - 45_001,
				},
			}),
			cfg,
		);
		expect(staleSum.status).toBe("quoted");

		// Unmatched heavy leg + known lots + wide halfSpread: enters event_overround_hedge_only.
		const [baseA, baseB] = baseRewardsInput().tokens;
		if (!baseA || !baseB) throw new Error("missing base tokens");
		const overroundHedgeInput = baseRewardsInput({
			tokens: [
				{
					...baseA,
					book: {
						bestBid: 0.44,
						bestAsk: 0.56,
						bestBidShares: 50,
						bestAskShares: 50,
						observedAtMs: NOW - 500,
					},
				},
				{
					...baseB,
					book: {
						bestBid: 0.44,
						bestAsk: 0.56,
						bestBidShares: 50,
						bestAskShares: 50,
						observedAtMs: NOW - 500,
					},
				},
			],
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 20,
						costUsdc: 10.6,
						lots: [{ shares: 20, costUsdc: 10.6 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
			externalSignals: {
				weatherFloor: { unit: "C", bracketMaxInclusive: 15, observedHigh: 12 },
				weatherObservedAtMs: NOW - 1_000,
				eventSumProb: 1.06,
				eventSumProbObservedAtMs: NOW - 1_000,
			},
			ownOrders: [
				{
					orderId: "open-yes",
					tokenId: "yes-1",
					level: 1,
					limitPrice: 0.44,
					shares: 20,
				},
				{
					orderId: "hedge-no",
					tokenId: "no-1",
					level: 1,
					limitPrice: 0.44,
					shares: 20,
				},
			],
		});
		const hedgePlan = planRewardsOverlay(overroundHedgeInput, cfg);
		expect(hedgePlan.status).toBe("quoted");
		expect(hedgePlan.detail).toBe("event_overround_hedge_only");
		expect(hedgePlan.quotes.map((q) => q.tokenId)).toEqual(["no-1"]);
		expect(hedgePlan.intents).toEqual([]);
		expect(hedgePlan.cancels.map((c) => c.orderId)).toEqual(["open-yes"]);
		expect(staleOwnedRewardsBids(overroundHedgeInput, cfg)).toEqual([
			{
				orderId: "open-yes",
				tokenId: "yes-1",
				level: 1,
				reason: "stale_bid",
			},
		]);

		// Overround hedge-only with no valid hedge side maps to spread_outside_rewards_band (not pair_too_dear).
		const impossibleCap = planRewardsOverlay(
			baseRewardsInput({
				account: {
					holdings: [
						{
							tokenId: "yes-1",
							shares: 20,
							costUsdc: 19.8,
							lots: [{ shares: 20, costUsdc: 19.8 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW - 500,
				},
				externalSignals: {
					weatherFloor: {
						unit: "C",
						bracketMaxInclusive: 15,
						observedHigh: 12,
					},
					weatherObservedAtMs: NOW - 1_000,
					eventSumProb: 1.06,
					eventSumProbObservedAtMs: NOW - 1_000,
				},
			}),
			cfg,
		);
		expect(impossibleCap.status).toBe("refused");
		expect(impossibleCap.reason).toBe("spread_outside_rewards_band");
		expect(impossibleCap.detail).toBe("no_valid_side");

		// Overround + unknown FIFO lots refuses and cancels all orders.
		const unknownLots = {
			...overroundHedgeInput,
			account: {
				holdings: [{ tokenId: "yes-1", shares: 20, costUsdc: 10.6 }],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
		};
		expect(planRewardsOverlay(unknownLots, cfg).reason).toBe(
			"spread_outside_rewards_band",
		);
		expect(staleOwnedRewardsBids(unknownLots, cfg)).toHaveLength(2);

		// extreme_odds_hedge_only takes precedence over event_overround_hedge_only.
		const combined = planRewardsOverlay(
			baseRewardsInput({
				tokens: [
					{
						...baseA,
						book: {
							bestBid: 0.8,
							bestAsk: 0.82,
							bestBidShares: 50,
							bestAskShares: 50,
							observedAtMs: NOW - 500,
						},
					},
					{
						...baseB,
						book: {
							bestBid: 0.18,
							bestAsk: 0.2,
							bestBidShares: 50,
							bestAskShares: 50,
							observedAtMs: NOW - 500,
						},
					},
				],
				account: {
					holdings: [
						{
							tokenId: "yes-1",
							shares: 20,
							costUsdc: 12,
							lots: [{ shares: 20, costUsdc: 12 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW - 500,
				},
				externalSignals: {
					weatherFloor: {
						unit: "C",
						bracketMaxInclusive: 15,
						observedHigh: 12,
					},
					weatherObservedAtMs: NOW - 1_000,
					eventSumProb: 1.06,
					eventSumProbObservedAtMs: NOW - 1_000,
				},
			}),
			cfg,
		);
		expect(combined.status).toBe("quoted");
		expect(combined.detail).toBe("extreme_odds_hedge_only");
	});

	it("enforces maxEventSumProb overround hedge-only and staleOwnedRewardsBids at scale=1000", () => {
		const [baseA, baseB] = baseRewardsInput().tokens;
		if (!baseA || !baseB) throw new Error("missing base tokens");
		const cfg = baseRewardsConfig({
			rewardsBand: {
				quoteOffsetFraction: 0.35,
				maxQuoteOffsetCents: 1.5,
				staleBookMs: 45_000,
				requoteTicks: 2,
				minHoursToExpiry: 2,
				maxEventSumProb: 1.03,
			},
		});
		const input1k = baseRewardsInput({
			tokens: [
				{
					...baseA,
					book: {
						bestBid: 0.44,
						bestAsk: 0.56,
						bestBidShares: 50,
						bestAskShares: 50,
						observedAtMs: NOW - 500,
					},
					metadata: {
						tickSize: 0.001,
						minOrderShares: 5,
						minOrderUsdc: 1,
						feeRateBps: 0,
						negRisk: false,
						acceptingOrders: true,
						observedAtMs: NOW - 5_000,
					},
				},
				{
					...baseB,
					book: {
						bestBid: 0.44,
						bestAsk: 0.56,
						bestBidShares: 50,
						bestAskShares: 50,
						observedAtMs: NOW - 500,
					},
					metadata: {
						tickSize: 0.001,
						minOrderShares: 5,
						minOrderUsdc: 1,
						feeRateBps: 0,
						negRisk: false,
						acceptingOrders: true,
						observedAtMs: NOW - 5_000,
					},
				},
			],
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 20,
						costUsdc: 10.6,
						lots: [{ shares: 20, costUsdc: 10.6 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 500,
			},
			externalSignals: {
				weatherFloor: { unit: "C", bracketMaxInclusive: 15, observedHigh: 12 },
				weatherObservedAtMs: NOW - 1_000,
				eventSumProb: 1.06,
				eventSumProbObservedAtMs: NOW - 1_000,
			},
			ownOrders: [
				{
					orderId: "open-yes-1k",
					tokenId: "yes-1",
					level: 1,
					limitPrice: 0.44,
					shares: 20,
				},
				{
					orderId: "hedge-no-1k",
					tokenId: "no-1",
					level: 1,
					limitPrice: 0.44,
					shares: 20,
				},
			],
		});
		const hedgePlan = planRewardsOverlay(input1k, cfg);
		expect(hedgePlan.status).toBe("quoted");
		expect(hedgePlan.detail).toBe("event_overround_hedge_only");
		expect(hedgePlan.quotes.map((q) => q.tokenId)).toEqual(["no-1"]);
		expect(hedgePlan.cancels.map((c) => c.orderId)).toEqual(["open-yes-1k"]);
		expect(staleOwnedRewardsBids(input1k, cfg)).toEqual([
			{
				orderId: "open-yes-1k",
				tokenId: "yes-1",
				level: 1,
				reason: "stale_bid",
			},
		]);
	});

	it("round-trips all 5 externalSignals keys via split/join and marketMakerDefinition.joinInput", () => {
		const singleKeyCases = [
			{ weatherStationExpected: true },
			{ eventSumProb: 1.04 },
			{ eventSumProbObservedAtMs: NOW - 500 },
			{
				weatherFloor: {
					unit: "F" as const,
					bracketMaxInclusive: 71,
					observedHigh: 68,
				},
				weatherObservedAtMs: NOW - 2_000,
				weatherStationExpected: true,
				eventSumProb: 1.01,
				eventSumProbObservedAtMs: NOW - 1_000,
			},
		];
		for (const externalSignals of singleKeyCases) {
			const input = baseRewardsInput({
				rewards: undefined,
				endDateMs: undefined,
				externalSignals,
			});
			const { facts, runFacts } = marketMakerDefinition.splitInput(input);
			expect(marketMakerDefinition.joinInput(facts, runFacts)).toEqual(input);
			const direct = splitMarketMakerRewardsInput(input);
			expect(
				joinMarketMakerRewardsInput(direct.facts, direct.runFacts),
			).toEqual(input);
		}
	});
});

describe("rewards-ranker/v3, guard seam, and ledger sweep guards", () => {
	it("registers v3 while keeping v1 absent default and v2 latest unchanged", () => {
		expect(REWARDS_RANKER_ABSENT_VERSION).toBe("rewards-ranker/v1");
		expect(REWARDS_RANKER_LATEST_VERSION).toBe("rewards-ranker/v2");
		const v3 = resolveRewardsRankerVersion(REWARDS_RANKER_V3_VERSION);
		if (!v3) throw new Error("v3 missing");
		const selected = selectRewardsSeedsAtVersion(
			v3,
			[
				{
					conditionId: "0xmia",
					eventSlug: "miami-dec-28",
					category: "weather_daily",
					isSports: false,
					dailyRateUsd: 20,
					maxSpreadCents: 4,
					minSizeShares: 20,
					endDateMs: NOW + 1_000,
				},
			],
			{ maxEnrich: 10, nowMs: NOW, samplingOnlyIds: new Set(["0xmia"]) },
		);
		expect(selected.map((s) => s.conditionId)).toEqual(["0xmia"]);
	});

	it("subtracts verified rewardsIncomeUsd in measureAssignmentRisk (default 0)", () => {
		const base = measureAssignmentRisk({
			nightStartMs: NOW - 3_600_000,
			night: [
				{
					market_id: "m1",
					token_id: "t1",
					executed_shares: 10,
					executed_usdc: 5,
				},
			],
			total: [
				{
					market_id: "m1",
					token_id: "t1",
					executed_shares: 10,
					executed_usdc: 5,
				},
			],
			marks: [],
		});
		expect(base.totalLossUsd).toBe(5);
		const withIncome = measureAssignmentRisk({
			nightStartMs: NOW - 3_600_000,
			night: [
				{
					market_id: "m1",
					token_id: "t1",
					executed_shares: 10,
					executed_usdc: 5,
				},
			],
			total: [
				{
					market_id: "m1",
					token_id: "t1",
					executed_shares: 10,
					executed_usdc: 5,
				},
			],
			marks: [],
			rewardsIncomeUsd: 2.5,
			nightRewardsIncomeUsd: 1,
		});
		expect(withIncome.totalLossUsd).toBe(2.5);
		expect(withIncome.nightLossUsd).toBe(4);
	});

	it("bounds converged rewards_maker sweep ceiling and ISO regex guard", () => {
		expect(SELF_MANAGED_REWARDS_SWEEP_AFTER_MINUTES).toBe(1_440);
		expect(ALLOWED_QUOTE_POSITION_BRANCHES.has("rewards_maker")).toBe(true);
		expect(ALLOWED_QUOTE_POSITION_BRANCHES.has("bogus")).toBe(false);
		const re = new RegExp(ISO_TIMESTAMPTZ_SQL_RE);
		expect(re.test("2026-12-28T16:00:00.000Z")).toBe(true);
		expect(re.test("2026-12-28T16:00:00+00:00")).toBe(true);
		expect(re.test("not-a-date")).toBe(false);
		expect(re.test("2026-12-28")).toBe(false);
	});
});

describe("task.1791071401 MarketMakerControlPolicySchema rewards/expiry selector guard", () => {
	it("rejects non-rewards_ranked_universe selectors paired with rewardsBand or always_open_until_expiry", () => {
		const basePolicy = {
			maxMarkets: 2,
			risk: {
				nightLossStopUsd: 25,
				lossBudgetUsd: 50,
				maxOpenCostUsd: 100,
			},
		};
		const rewardsCfg = baseRewardsConfig({
			entryPhase: "always_open_until_expiry",
		} as never);
		const expiryOnlyCfg = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			entryPhase: "always_open_until_expiry" as const,
		};
		const rewardsBandOnlyCfg = baseRewardsConfig();

		const disallowedSelectors = [
			{ kind: "ranked_universe" as const, liveSlots: 2, paperSlots: 0 },
			{ kind: "live_soccer_then_nba" as const },
			{ kind: "first_live_nba_moneyline" as const },
			{ kind: "live_nba_moneyline_and_total" as const },
			{ kind: "condition" as const, conditionId: "0xabc123" },
		];
		for (const market of disallowedSelectors) {
			for (const config of [rewardsCfg, expiryOnlyCfg, rewardsBandOnlyCfg]) {
				const parsed = MarketMakerControlPolicySchema.safeParse({
					...basePolicy,
					market,
					config,
				});
				expect(parsed.success).toBe(false);
				if (!parsed.success) {
					expect(
						parsed.error.issues.some((i) => i.path.join(".") === "market.kind"),
					).toBe(true);
				}
			}
		}

		// Allowed: rewards_ranked_universe with rewards/expiry config.
		expect(
			MarketMakerControlPolicySchema.safeParse({
				...basePolicy,
				market: {
					kind: "rewards_ranked_universe",
					version: REWARDS_RANKER_V3_VERSION,
					scoringSlotCapUsd: 40,
				},
				config: rewardsCfg,
			}).success,
		).toBe(true);

		// Allowed: condition and ranked_universe without rewardsBand / always_open_until_expiry.
		expect(
			MarketMakerControlPolicySchema.safeParse({
				...basePolicy,
				market: { kind: "condition", conditionId: "0xabc123" },
				config: DEFAULT_MARKET_MAKER_CONFIG,
			}).success,
		).toBe(true);
		expect(
			MarketMakerControlPolicySchema.safeParse({
				...basePolicy,
				market: {
					kind: "ranked_universe",
					liveSlots: 2,
					paperSlots: 0,
				},
				config: DEFAULT_MARKET_MAKER_CONFIG,
			}).success,
		).toBe(true);
	});
});

function makeRewardsStreamingSnapshot(
	nowMs: number,
	mode: "chop" | "warmup" | "toxic",
): StreamingFeatureSnapshot {
	const eng = createStreamingFeatureEngine();
	const count = mode === "warmup" ? 6 : 20;
	for (let i = 0; i < count; i++) {
		const t = nowMs - (count - 1 - i) * (mode === "toxic" ? 500 : 5_000);
		const bid =
			mode === "toxic"
				? i % 2 === 0
					? 0.45
					: 0.5
				: i % 2 === 0
					? 0.49
					: 0.491;
		eng.observeBook(
			{
				observedAtMs: t,
				bestBid: bid,
				bestBidShares: 100,
				bestAsk: bid + 0.02,
				bestAskShares: 100,
			},
			t,
		);
	}
	return eng.snapshot(nowMs);
}

describe("rewards-overlay Layer 2 regimeFreezeEnabled & Gate 5 parity (task.1791071432)", () => {
	it("preserves ABSENT_IS_OLD split/join and stores streamingFeatures strictly in runFacts", () => {
		const bare = baseRewardsInput();
		const sBare = splitMarketMakerRewardsInput(bare);
		expect("streamingFeatures" in sBare.facts).toBe(false);
		expect("streamingFeatures" in sBare.runFacts).toBe(false);
		expect(joinMarketMakerRewardsInput(sBare.facts, sBare.runFacts)).toEqual(
			bare,
		);

		const snap = makeRewardsStreamingSnapshot(NOW, "chop");
		const withFeat = baseRewardsInput({
			streamingFeatures: { "yes-1": snap, "no-1": snap },
		});
		const sFeat = splitMarketMakerRewardsInput(withFeat);
		expect("streamingFeatures" in sFeat.facts).toBe(false);
		expect(sFeat.runFacts.streamingFeatures).toEqual({
			"yes-1": snap,
			"no-1": snap,
		});
		expect(joinMarketMakerRewardsInput(sFeat.facts, sFeat.runFacts)).toEqual(
			withFeat,
		);
	});

	it("refuses flat openings on missing/stale/warming/toxic and preserves hedge-only + deterministic precedence", () => {
		const cfg = baseRewardsConfig({
			rewardsBand: {
				quoteOffsetFraction: 0.35,
				maxQuoteOffsetCents: 1.5,
				staleBookMs: 45_000,
				requoteTicks: 2,
				minHoursToExpiry: 2,
				regimeFreezeEnabled: true,
			},
		});
		const missing = planRewardsOverlay(baseRewardsInput(), cfg);
		expect(missing.status).toBe("refused");
		expect(missing.reason).toBe("regime_freeze");
		expect(missing.detail).toBe("streaming_features_missing");

		const staleSnap = makeRewardsStreamingSnapshot(NOW - 60_000, "chop");
		const stale = planRewardsOverlay(
			baseRewardsInput({
				streamingFeatures: { "yes-1": staleSnap, "no-1": staleSnap },
			}),
			cfg,
		);
		expect(stale.reason).toBe("regime_freeze");
		expect(stale.detail).toBe("streaming_features_stale");

		const warmSnap = makeRewardsStreamingSnapshot(NOW, "warmup");
		const warming = planRewardsOverlay(
			baseRewardsInput({
				streamingFeatures: { "yes-1": warmSnap, "no-1": warmSnap },
			}),
			cfg,
		);
		expect(warming.reason).toBe("regime_freeze");
		expect(warming.detail).toBe("regime_warming_up");

		const toxicSnap = makeRewardsStreamingSnapshot(NOW, "toxic");
		const toxicFlat = planRewardsOverlay(
			baseRewardsInput({
				streamingFeatures: { "yes-1": toxicSnap, "no-1": toxicSnap },
			}),
			cfg,
		);
		expect(toxicFlat.status).toBe("refused");
		expect(toxicFlat.reason).toBe("regime_freeze");

		// Heavy YES holding keeps FIFO-capped NO hedge live with regime_freeze_hedge_only.
		const hedgeInp = baseRewardsInput({
			account: {
				holdings: [
					{
						tokenId: "yes-1",
						shares: 10,
						costUsdc: 4.9,
						lots: [{ shares: 10, costUsdc: 4.9 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW - 1_000,
			},
			streamingFeatures: { "yes-1": toxicSnap, "no-1": toxicSnap },
		});
		const hedgePlan = planRewardsOverlay(hedgeInp, cfg);
		expect(hedgePlan.status).toBe("quoted");
		expect(hedgePlan.detail).toBe("regime_freeze_hedge_only");
		expect(hedgePlan.intents.map((i) => i.tokenId)).toEqual(["no-1"]);

		// Precedence: extreme_odds beats regime_freeze when both apply.
		const extremeInp = baseRewardsInput({
			tokens: [
				{
					...baseRewardsInput().tokens[0]!,
					book: {
						bestBid: 0.1,
						bestAsk: 0.12,
						bestBidShares: 100,
						bestAskShares: 100,
						observedAtMs: NOW - 1_000,
					},
				},
				{
					...baseRewardsInput().tokens[1]!,
					book: {
						bestBid: 0.88,
						bestAsk: 0.9,
						bestBidShares: 100,
						bestAskShares: 100,
						observedAtMs: NOW - 1_000,
					},
				},
			],
			streamingFeatures: { "yes-1": toxicSnap, "no-1": toxicSnap },
		});
		expect(planRewardsOverlay(extremeInp, cfg).reason).toBe("extreme_odds");
	});

	it("preserves Gate 5 hedgeOnly clamp and staleOwnedRewardsBids parity at scale=100 and scale=1000", () => {
		const toxicSnap = makeRewardsStreamingSnapshot(NOW, "toxic");
		const cfg = baseRewardsConfig({
			rewardsBand: {
				quoteOffsetFraction: 0.35,
				maxQuoteOffsetCents: 1.5,
				staleBookMs: 45_000,
				requoteTicks: 2,
				minHoursToExpiry: 2,
				regimeFreezeEnabled: true,
			},
		});
		const run = (tickSize: number) => {
			const inp = baseRewardsInput({
				tokens: [
					{
						...baseRewardsInput().tokens[0]!,
						metadata: { ...baseRewardsInput().tokens[0]!.metadata!, tickSize },
					},
					{
						...baseRewardsInput().tokens[1]!,
						metadata: { ...baseRewardsInput().tokens[1]!.metadata!, tickSize },
					},
				],
				account: {
					holdings: [
						{
							tokenId: "yes-1",
							shares: 10,
							costUsdc: 5.0,
							lots: [{ shares: 10, costUsdc: 5.0 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW - 1_000,
				},
				ownOrders: [
					{
						orderId: "heavy-open",
						tokenId: "yes-1",
						level: 1,
						limitPrice: 0.49,
						shares: 10,
						placedAtMs: NOW - 1_000,
					},
					{
						orderId: "light-ok",
						tokenId: "no-1",
						level: 1,
						limitPrice: 0.48,
						shares: 10,
						placedAtMs: NOW - 1_000,
					},
				],
				streamingFeatures: { "yes-1": toxicSnap, "no-1": toxicSnap },
			});
			return {
				plan: planRewardsOverlay(inp, cfg),
				stale: staleOwnedRewardsBids(inp, cfg),
				unknownStale: staleOwnedRewardsBids(
					{ ...inp, streamingFeatures: undefined },
					cfg,
				),
			};
		};
		const r100 = run(0.01);
		const r1000 = run(0.001);
		// Heavy basis=0.50, maxHedgePairSum=0.98 => hedgeCap=0.48 (< topB.bid 0.49).
		expect(r100.plan.quotes.find((q) => q.tokenId === "no-1")?.limitPrice).toBe(
			0.48,
		);
		expect(
			r1000.plan.quotes.find((q) => q.tokenId === "no-1")?.limitPrice,
		).toBe(0.48);
		expect(r100.stale.map((c) => [c.orderId, c.reason])).toEqual([
			["heavy-open", "regime_freeze"],
		]);
		expect(r1000.stale.map((c) => [c.orderId, c.reason])).toEqual([
			["heavy-open", "regime_freeze"],
		]);
		// UNKNOWN_IS_NOT_STALE when streamingFeatures are absent.
		expect(r100.unknownStale).toEqual([]);
		expect(r1000.unknownStale).toEqual([]);
	});
});
