// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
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
