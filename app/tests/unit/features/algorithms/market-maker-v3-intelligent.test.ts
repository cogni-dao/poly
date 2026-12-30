// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for opt-in `engineVersion: "v3"` intelligent continuous MM planner
 * (`task.1791071405`). Covers digest immutability, ABSENT_IS_OLD schema
 * isolation, JOIN_INVERTS_SPLIT, fail-closed PAUSED gates, logit-AS / tau /
 * anti-sniffer skew math, scale=100 & scale=1000 tick parity,
 * SAME_RULE_NO_CHURN + Moallemi-Yuan jump defense, adverseFreezeCents,
 * opt-in sellUnwindEnabled + NEVER_SHORT, and runtime BUY-only fail-closed guard.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { MarketMakerPlannerConfigSchema } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import { hashCanonical, MarketMakerConfigSchema } from "@/features/algorithms";
import {
	joinMarketMakerV3Input,
	MARKET_MAKER_V3_REASON_CLASSES,
	MARKET_MAKER_V3_REASONS,
	type MarketMakerExternalFairFact,
	type MarketMakerV3Config,
	type MarketMakerV3Input,
	marketMakerDefinition,
	POLY_MAKER_CORE_CONFIG,
	POLY_MAKER_INTELLIGENT_CONFIG,
	planV3Intelligent,
	splitMarketMakerV3Input,
	staleOwnedV3Bids,
} from "@/features/algorithms/market-maker";
import {
	createMarketMakerRuntime,
	type MarketMakerMarketFacts,
	marketMakerAccountFacts,
} from "@/features/algorithms/market-maker/runtime";
import {
	MARKET_MAKER_PLANNER_DIGEST,
	MARKET_MAKER_REWARDS_PLANNER_DIGEST,
	MARKET_MAKER_V3_PLANNER_DIGEST,
	plannerDigestForPolicy,
} from "@/features/algorithms/market-maker/runtime/planner-digest";
import {
	computeNetExposureCapBasis,
	DEFAULT_NET_EXPOSURE_CAP,
	DEFAULT_POST_SELL_COOLDOWN_MS,
	DEFAULT_SELL_MIN_TP_CENTS,
	DEFAULT_SELL_STRICT_TP_CAP_GUARD,
	flooredSellSizeUsdc,
} from "@/features/algorithms/market-maker/v3-intelligent";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureSnapshot,
} from "@/features/market-features";
import { flooredSellSizeUsdc as quoteSessionFlooredSellSizeUsdc } from "@/features/trading/quote-session";

const NOW_MS = 1_760_000_000_000;
const CONDITION_ID = "0xcond-v3-test";
const TOKEN_A = "tok-a";
const TOKEN_B = "tok-b";
const ALGO_DIR = path.resolve(
	import.meta.dirname,
	"../../../../src/features/algorithms",
);

function computeFlatGitTreeSha1(paths: readonly string[]): string {
	const seen = new Set<string>();
	const toEntry = (file: string, name: string) => {
		const stat = statSync(file);
		if (!stat.isFile()) throw new Error(`not a file: ${file}`);
		if (seen.has(name)) throw new Error(`duplicate name: ${name}`);
		seen.add(name);
		const data = readFileSync(file);
		const blob = createHash("sha1")
			.update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]))
			.digest();
		const mode = stat.mode & 0o111 ? "100755" : "100644";
		return {
			name,
			bytes: Buffer.concat([Buffer.from(`${mode} ${name}\0`), blob]),
		};
	};
	const entries = paths.flatMap((entryPath) => {
		if (statSync(entryPath).isFile()) {
			return [toEntry(entryPath, path.basename(entryPath))];
		}
		return readdirSync(entryPath).map((name) =>
			toEntry(path.join(entryPath, name), name),
		);
	});
	entries.sort((a, b) =>
		Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
	);
	const body = Buffer.concat(entries.map((entry) => entry.bytes));
	return createHash("sha1")
		.update(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]))
		.digest("hex");
}

function makeConfig(
	overrides: Partial<MarketMakerV3Config> = {},
): MarketMakerV3Config {
	return {
		observationSlots: 20,
		lookaheadMs: 3_600_000,
		firstEntryWindowMs: 30_000,
		entryPhase: "live",
		pairSum: 0.98,
		levels: 1,
		sizeShares: 5,
		maxSpreadCents: 10,
		inventoryCapShares: 15,
		marketCapUsd: 60,
		realizedLegCap: false,
		engineVersion: "v3",
		minHalfSpreadCents: 1,
		maxHedgePairSum: 0.98,
		hedgeCapBasis: "unmatched",
		gamma: 0.5,
		skewMaxLogit: 0.45,
		maxFeedAgeMs: 1_000,
		queueCostCents: 0,
		adverseFreezeCents: 0,
		sellUnwindEnabled: false,
		...overrides,
	};
}

function makeFair(
	overrides: Partial<MarketMakerExternalFairFact> = {},
): MarketMakerExternalFairFact {
	return {
		pStar: 0.5,
		observedAtMs: NOW_MS - 100,
		sourceId: "kalshi_orderbook:orderbook_delta",
		...overrides,
	};
}

function makeInput(
	overrides: Partial<MarketMakerV3Input> = {},
	tickSize = 0.01,
): MarketMakerV3Input {
	return {
		nowMs: NOW_MS,
		conditionId: CONDITION_ID,
		tokens: [
			{
				tokenId: TOKEN_A,
				outcome: "Yes",
				book: {
					bestBid: 0.48,
					bestBidShares: 100,
					bestAsk: 0.52,
					bestAskShares: 100,
					observedAtMs: NOW_MS - 200,
				},
				metadata: {
					tickSize,
					minOrderShares: 1,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: NOW_MS - 1_000,
				},
			},
			{
				tokenId: TOKEN_B,
				outcome: "No",
				book: {
					bestBid: 0.48,
					bestBidShares: 100,
					bestAsk: 0.52,
					bestAskShares: 100,
					observedAtMs: NOW_MS - 200,
				},
				metadata: {
					tickSize,
					minOrderShares: 1,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: NOW_MS - 1_000,
				},
			},
		],
		game: {
			startedAtMs: NOW_MS - 600_000,
			ended: false,
			endedConfirmed: true,
			lifecyclePhase: "live",
			period: "Q2",
			observedAtMs: NOW_MS - 500,
		},
		account: {
			holdings: [],
			foreignExposure: [],
			observedAtMs: NOW_MS - 500,
		},
		ownOrders: [],
		externalFair: makeFair(),
		...overrides,
	};
}

describe("market-maker v3 intelligent planner (task.1791071405)", () => {
	it("preserves v0/v1/v2 & rewards planner digests and routes v3 digest cleanly", () => {
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			"fffc2272a650cf86236268a423902737dba1333d",
		);
		expect(MARKET_MAKER_REWARDS_PLANNER_DIGEST).toBe(
			"329e5ab2856a8b9dfd3b3aba9747e23d9f63b9b1",
		);
		const expectedV3Digest = computeFlatGitTreeSha1([
			path.join(ALGO_DIR, "market-maker/planner"),
			path.join(ALGO_DIR, "market-maker/v3-intelligent.ts"),
			path.join(ALGO_DIR, "../market-features/pricing-regime-classifier.ts"),
			path.join(ALGO_DIR, "selectors/market-ranker/rules"),
		]);
		expect(MARKET_MAKER_V3_PLANNER_DIGEST).toMatch(/^[a-f0-9]{40}$/);
		expect(MARKET_MAKER_V3_PLANNER_DIGEST).toBe(expectedV3Digest);
		expect(plannerDigestForPolicy({ engineVersion: "v2" })).toBe(
			MARKET_MAKER_PLANNER_DIGEST,
		);
		expect(
			plannerDigestForPolicy({
				engineVersion: "v2",
				rewardsBand: { quoteOffsetFraction: 0.35 },
			}),
		).toBe(MARKET_MAKER_REWARDS_PLANNER_DIGEST);
		expect(plannerDigestForPolicy({ engineVersion: "v3" })).toBe(
			MARKET_MAKER_V3_PLANNER_DIGEST,
		);
		expect(MARKET_MAKER_V3_REASONS).toHaveLength(8);
		expect(MARKET_MAKER_V3_REASON_CLASSES.external_fair_missing).toBe(
			"failure",
		);
		expect(MARKET_MAKER_V3_REASON_CLASSES.external_fair_stale).toBe("failure");
		expect(MARKET_MAKER_V3_REASON_CLASSES.adverse_freeze).toBe("expected_hold");
		expect(MARKET_MAKER_V3_REASON_CLASSES.post_sell_cooldown).toBe(
			"expected_hold",
		);
		expect(MARKET_MAKER_V3_REASON_CLASSES.feed_jump_cancel).toBe("acting");
		expect(MARKET_MAKER_V3_REASON_CLASSES.quoted_v3_normal).toBe("acting");
		expect(MARKET_MAKER_V3_REASON_CLASSES.sell_unwind_post_only).toBe("acting");
	});

	it("enforces ABSENT_IS_OLD and parity between app and poly-node-contracts schemas", () => {
		expect(marketMakerDefinition.configSchemaVersion).toBe(
			"market-maker-config-v5",
		);
		const coreApp = MarketMakerConfigSchema.parse(POLY_MAKER_CORE_CONFIG);
		const coreContract = MarketMakerPlannerConfigSchema.parse(
			POLY_MAKER_CORE_CONFIG,
		);
		expect(hashCanonical(coreApp)).toBe(hashCanonical(coreContract));
		expect(coreApp).not.toHaveProperty("gamma");
		expect(coreApp).not.toHaveProperty("sellUnwindEnabled");

		const intelApp = MarketMakerConfigSchema.parse(
			POLY_MAKER_INTELLIGENT_CONFIG,
		);
		const intelContract = MarketMakerPlannerConfigSchema.parse(
			POLY_MAKER_INTELLIGENT_CONFIG,
		);
		expect(hashCanonical(intelApp)).toBe(hashCanonical(intelContract));

		// No Zod defaults injected on v3-only fields.
		const minimalV3 = {
			...POLY_MAKER_CORE_CONFIG,
			engineVersion: "v3" as const,
		};
		const parsedMin = MarketMakerConfigSchema.parse(minimalV3);
		expect(parsedMin).not.toHaveProperty("gamma");
		expect(parsedMin).not.toHaveProperty("skewMaxLogit");
		expect(parsedMin).not.toHaveProperty("maxFeedAgeMs");
		expect(parsedMin).not.toHaveProperty("queueCostCents");
		expect(parsedMin).not.toHaveProperty("adverseFreezeCents");
		expect(parsedMin).not.toHaveProperty("sellUnwindEnabled");
		expect(parsedMin).not.toHaveProperty("netExposureCap");
		expect(parsedMin).not.toHaveProperty("sellStrictTpCapGuard");
		expect(parsedMin).not.toHaveProperty("sellMinTpCents");
		expect(parsedMin).not.toHaveProperty("postSellCooldownMs");
		expect(DEFAULT_NET_EXPOSURE_CAP).toBe(false);
		expect(DEFAULT_SELL_STRICT_TP_CAP_GUARD).toBe(false);
		expect(DEFAULT_SELL_MIN_TP_CENTS).toBe(2);
		expect(DEFAULT_POST_SELL_COOLDOWN_MS).toBe(120_000);

		const netCapV3 = {
			...minimalV3,
			netExposureCap: true,
		};
		expect(hashCanonical(MarketMakerConfigSchema.parse(netCapV3))).toBe(
			hashCanonical(MarketMakerPlannerConfigSchema.parse(netCapV3)),
		);

		const strictGuardV3 = {
			...minimalV3,
			sellUnwindEnabled: true,
			sellStrictTpCapGuard: true,
			sellMinTpCents: 2,
			postSellCooldownMs: 120_000,
		};
		expect(hashCanonical(MarketMakerConfigSchema.parse(strictGuardV3))).toBe(
			hashCanonical(MarketMakerPlannerConfigSchema.parse(strictGuardV3)),
		);

		// Reject v3-only keys when engineVersion !== "v3".
		for (const bad of [
			{ gamma: 0.5 },
			{ skewMaxLogit: 0.45 },
			{ maxFeedAgeMs: 1_000 },
			{ queueCostCents: 1 },
			{ adverseFreezeCents: 5 },
			{ sellUnwindEnabled: true },
			{ netExposureCap: true },
			{ sellStrictTpCapGuard: true },
			{ sellMinTpCents: 2 },
			{ postSellCooldownMs: 120_000 },
		]) {
			expect(
				MarketMakerConfigSchema.safeParse({
					...POLY_MAKER_CORE_CONFIG,
					...bad,
				}).success,
			).toBe(false);
			expect(
				MarketMakerPlannerConfigSchema.safeParse({
					...POLY_MAKER_CORE_CONFIG,
					...bad,
				}).success,
			).toBe(false);
		}

		// Reject out-of-bounds strict TP guard knobs on both schemas.
		for (const bad of [
			{ sellMinTpCents: -1 },
			{ sellMinTpCents: 51 },
			{ postSellCooldownMs: -1 },
			{ postSellCooldownMs: 600_001 },
			{ postSellCooldownMs: 1.5 },
		]) {
			expect(
				MarketMakerConfigSchema.safeParse({ ...minimalV3, ...bad }).success,
			).toBe(false);
			expect(
				MarketMakerPlannerConfigSchema.safeParse({ ...minimalV3, ...bad })
					.success,
			).toBe(false);
		}

		// Reject v1-purged keys and rewardsBand under v3.
		for (const bad of [
			{ cancelP95Ms: 50 },
			{ filledLegPauseMs: 1000 },
			{ requoteTicks: 2 },
			{ velocityPauseCents: 2 },
			{ skewSharesPerTick: 5 },
			{ takerHedgeBandShares: 5 },
			{ rewardsBand: {} },
		]) {
			expect(
				MarketMakerConfigSchema.safeParse({
					...POLY_MAKER_INTELLIGENT_CONFIG,
					...bad,
				}).success,
			).toBe(false);
		}

		// Reject maxHedgePairSum without hedgeCapBasis: "unmatched" under v3.
		const noBasis = { ...POLY_MAKER_INTELLIGENT_CONFIG };
		delete (noBasis as { hedgeCapBasis?: string }).hedgeCapBasis;
		expect(MarketMakerConfigSchema.safeParse(noBasis).success).toBe(false);
	});

	it("enforces JOIN_INVERTS_SPLIT, snapshot invariance on observedAtMs, and zero undefined array items", () => {
		const baseWithoutV3 = makeInput();
		delete (baseWithoutV3 as { externalFair?: unknown }).externalFair;
		const untouched = splitMarketMakerV3Input(baseWithoutV3);
		expect(untouched.facts).not.toHaveProperty("externalFairFact");
		expect(untouched.facts).not.toHaveProperty("ownOrderSides");
		expect(untouched.runFacts).not.toHaveProperty("externalFairObservedAtMs");

		const cases: MarketMakerV3Input[] = [
			makeInput({ externalFair: undefined, ownOrders: [] }),
			makeInput({ externalFair: null, ownOrders: [] }),
			makeInput({
				externalFair: makeFair(),
				endDateMs: NOW_MS + 1_800_000,
			}),
			makeInput({
				externalFair: makeFair({ sigmaModel: 0.22 }),
				ownOrders: [
					{
						orderId: "o1",
						tokenId: TOKEN_A,
						level: 0,
						limitPrice: 0.45,
						shares: 5,
					},
					{
						orderId: "o2",
						tokenId: TOKEN_A,
						level: 0,
						limitPrice: 0.55,
						shares: 5,
						side: "SELL",
					},
					{
						orderId: "o3",
						tokenId: TOKEN_B,
						level: 0,
						limitPrice: 0.45,
						shares: 5,
						side: "BUY",
					},
				],
			}),
			makeInput({
				externalFair: makeFair({ sigmaModel: null }),
				ownOrders: [
					{
						orderId: "o1",
						tokenId: TOKEN_A,
						level: 0,
						limitPrice: 0.45,
						shares: 5,
						side: "BUY",
					},
				],
			}),
		];

		const cfg = makeConfig();
		for (const sample of cases) {
			const split = marketMakerDefinition.splitInput(sample) as {
				facts: Record<string, unknown>;
				runFacts: Record<string, unknown>;
			};
			if (Array.isArray(split.facts.ownOrderSides)) {
				expect(
					split.facts.ownOrderSides.every((item) => item !== undefined),
				).toBe(true);
			}
			const rejoined = marketMakerDefinition.joinInput(
				split.facts,
				split.runFacts,
			) as MarketMakerV3Input;
			expect(rejoined).toEqual(sample);
			expect(planV3Intelligent(rejoined, cfg)).toEqual(
				planV3Intelligent(sample, cfg),
			);
		}

		// Changing observedAtMs only leaves hashed facts / input_snapshot_id invariant.
		const a = splitMarketMakerV3Input(
			makeInput({ externalFair: makeFair({ observedAtMs: NOW_MS - 100 }) }),
		);
		const b = splitMarketMakerV3Input(
			makeInput({ externalFair: makeFair({ observedAtMs: NOW_MS - 400 }) }),
		);
		expect(hashCanonical(a.facts)).toBe(hashCanonical(b.facts));
		expect(
			joinMarketMakerV3Input(a.facts, a.runFacts).externalFair?.observedAtMs,
		).toBe(NOW_MS - 100);
		expect(
			joinMarketMakerV3Input(b.facts, b.runFacts).externalFair?.observedAtMs,
		).toBe(NOW_MS - 400);
	});

	it("fails closed on missing/invalid/stale externalFair, books, account, and foreign exposure while staleOwnedV3Bids returns [] on unknown", () => {
		const cfg = makeConfig();
		const restingOrder = {
			orderId: "ord-1",
			tokenId: TOKEN_A,
			level: 0,
			limitPrice: 0.45,
			shares: 5,
			side: "BUY" as const,
		};

		for (const badFair of [
			undefined,
			null,
			makeFair({ sourceId: "" }),
			makeFair({ sourceId: "   " }),
			makeFair({ pStar: 0 }),
			makeFair({ pStar: 1 }),
			makeFair({ pStar: Number.NaN }),
			makeFair({ pStar: -0.1 }),
			makeFair({ pStar: 1.2 }),
		]) {
			const inp = makeInput({
				externalFair: badFair,
				ownOrders: [restingOrder],
			});
			const plan = planV3Intelligent(inp, cfg);
			expect(plan.status).toBe("blocked");
			expect(plan.reason).toBe("external_fair_missing");
			expect(plan.intents).toEqual([]);
			expect(plan.sellIntents).toEqual([]);
			expect(plan.cancels).toEqual([
				{
					orderId: "ord-1",
					tokenId: TOKEN_A,
					level: 0,
					reason: "external_fair_missing",
				},
			]);
			expect(staleOwnedV3Bids(inp, cfg)).toEqual([]);
		}

		// Stale externalFair and future skew > 1_000 ms.
		for (const ts of [NOW_MS - 1_001, NOW_MS + 1_001]) {
			const inp = makeInput({
				externalFair: makeFair({ observedAtMs: ts }),
				ownOrders: [restingOrder],
			});
			const plan = planV3Intelligent(inp, cfg);
			expect(plan.status).toBe("blocked");
			expect(plan.reason).toBe("external_fair_stale");
			expect(plan.detail).toContain("external_fair age_ms=");
			expect(plan.cancels[0]?.reason).toBe("external_fair_stale");
			expect(staleOwnedV3Bids(inp, cfg)).toEqual([]);
		}

		// Invalid sigmaModel.
		const badSigma = planV3Intelligent(
			makeInput({
				externalFair: makeFair({ sigmaModel: -0.1 }),
				ownOrders: [restingOrder],
			}),
			cfg,
		);
		expect(badSigma.status).toBe("blocked");
		expect(badSigma.reason).toBe("invalid_input");

		// Missing account, foreign exposure, stale book.
		expect(
			planV3Intelligent(
				makeInput({ account: null, ownOrders: [restingOrder] }),
				cfg,
			).reason,
		).toBe("missing_facts");
		expect(
			planV3Intelligent(
				makeInput({
					account: {
						holdings: [],
						foreignExposure: [
							{ tokenId: TOKEN_A, algorithmId: "other", kind: "position" },
						],
						observedAtMs: NOW_MS - 100,
					},
					ownOrders: [restingOrder],
				}),
				cfg,
			).reason,
		).toBe("other_algorithm_position");

		const staleBookInp = makeInput({ ownOrders: [restingOrder] });
		(
			staleBookInp.tokens[0] as { book: { observedAtMs: number } }
		).book.observedAtMs = NOW_MS - 6_000;
		expect(planV3Intelligent(staleBookInp, cfg).reason).toBe("stale_facts");
		expect(staleOwnedV3Bids(staleBookInp, cfg)).toEqual([]);
	});

	it("preserves logit-AS complement symmetry, sigma clamping, safe tau=1.0 fallback, and anti-sniffer skew cap", () => {
		const cfg = makeConfig({
			gamma: 2.0,
			skewMaxLogit: 0.25,
			inventoryCapShares: 5,
			lookaheadMs: 3_600_000,
		});

		// Complement symmetry: pStar = p vs 1 - p with swapped books.
		const p = 0.62;
		const plan1 = planV3Intelligent(
			makeInput({
				externalFair: makeFair({ pStar: p, sigmaModel: 0.2 }),
				tokens: [
					{
						...makeInput().tokens[0]!,
						book: {
							bestBid: 0.6,
							bestBidShares: 50,
							bestAsk: 0.64,
							bestAskShares: 50,
							observedAtMs: NOW_MS - 100,
						},
					},
					{
						...makeInput().tokens[1]!,
						book: {
							bestBid: 0.36,
							bestBidShares: 50,
							bestAsk: 0.4,
							bestAskShares: 50,
							observedAtMs: NOW_MS - 100,
						},
					},
				],
			}),
			cfg,
		);
		const plan2 = planV3Intelligent(
			makeInput({
				externalFair: makeFair({ pStar: 1 - p, sigmaModel: 0.2 }),
				tokens: [
					{
						...makeInput().tokens[0]!,
						book: {
							bestBid: 0.36,
							bestBidShares: 50,
							bestAsk: 0.4,
							bestAskShares: 50,
							observedAtMs: NOW_MS - 100,
						},
					},
					{
						...makeInput().tokens[1]!,
						book: {
							bestBid: 0.6,
							bestBidShares: 50,
							bestAsk: 0.64,
							bestAskShares: 50,
							observedAtMs: NOW_MS - 100,
						},
					},
				],
			}),
			cfg,
		);
		expect(plan1.diagnostics.bidA).toBe(plan2.diagnostics.bidB);
		expect(plan1.diagnostics.bidB).toBe(plan2.diagnostics.bidA);

		// Sigma sources & clamping [0.04, 0.60].
		expect(
			planV3Intelligent(
				makeInput({ externalFair: makeFair({ sigmaModel: 2.0 }) }),
				cfg,
			).diagnostics,
		).toMatchObject({ sigmaB: 0.6, sigmaSource: "external_model" });
		expect(
			planV3Intelligent(makeInput({ externalFair: makeFair() }), cfg)
				.diagnostics,
		).toMatchObject({ sigmaB: 0.04, sigmaSource: "min_clamp" });
		const withHistory = makeInput({ externalFair: makeFair() });
		(withHistory.tokens[0] as { bookHistory: unknown[] }).bookHistory = [
			{ bestBid: 0.45, bestAsk: 0.47, observedAtMs: NOW_MS - 2_000 },
			{ bestBid: 0.53, bestAsk: 0.55, observedAtMs: NOW_MS - 1_000 },
		];
		const histDiag = planV3Intelligent(withHistory, cfg).diagnostics;
		expect(histDiag.sigmaSource).toBe("book_history");
		expect(histDiag.sigmaB).toBeGreaterThan(0.04);

		// Tau = 1.0 when endDateMs missing, far away, or lookaheadMs invalid/zero; rises to 2.0 near expiry.
		expect(planV3Intelligent(makeInput(), cfg).diagnostics.tau).toBe(1);
		expect(
			planV3Intelligent(makeInput({ endDateMs: NOW_MS + 10_000_000 }), cfg)
				.diagnostics.tau,
		).toBe(1);
		expect(
			planV3Intelligent(
				makeInput({ endDateMs: NOW_MS + 1_000 }),
				makeConfig({ lookaheadMs: 0 }),
			).diagnostics.tau,
		).toBe(1);
		expect(
			planV3Intelligent(makeInput({ endDateMs: NOW_MS }), cfg).diagnostics.tau,
		).toBe(2);

		// Anti-sniffer skew cap clamped at +/- skewMaxLogit.
		const heavy = planV3Intelligent(
			makeInput({
				externalFair: makeFair({ sigmaModel: 0.6 }),
				account: {
					holdings: [
						{
							tokenId: TOKEN_A,
							shares: 10,
							costUsdc: 5,
							lots: [{ shares: 10, costUsdc: 5 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW_MS - 100,
				},
			}),
			cfg,
		);
		expect(heavy.diagnostics.skewClipped).toBe(0.25);
		expect(heavy.diagnostics.skewRaw).toBeGreaterThan(0.25);
	});

	it("enforces SAME_RULE_NO_CHURN with EPS across scale=100 and scale=1000 and Moallemi-Yuan jump defense", () => {
		for (const tickSize of [0.01, 0.001]) {
			const scale = Math.round(1 / tickSize);
			for (const pStar of [0.123, 0.25, 0.499, 0.5, 0.777, 0.881]) {
				for (const queueCostCents of [0, 0.5, 1, 2, 5]) {
					const cfg = makeConfig({
						queueCostCents,
						sellUnwindEnabled: true,
						gamma: 1.0,
						inventoryCapShares: 20,
						minFairPrice: 0.05,
						maxFairPrice: 0.95,
					});
					const bidRef = Math.max(
						tickSize,
						Math.floor((pStar - 0.01) * scale) / scale,
					);
					const askRef = Math.min(
						1 - tickSize,
						Math.ceil((pStar + 0.01) * scale) / scale,
					);
					const bBidRef = Math.max(
						tickSize,
						Math.floor((1 - pStar - 0.01) * scale) / scale,
					);
					const bAskRef = Math.min(
						1 - tickSize,
						Math.ceil((1 - pStar + 0.01) * scale) / scale,
					);
					const inp = makeInput(
						{
							externalFair: makeFair({ pStar, sigmaModel: 0.25 }),
							account: {
								holdings: [
									{
										tokenId: TOKEN_A,
										shares: 8,
										costUsdc: 8 * pStar,
										lots: [{ shares: 8, costUsdc: 8 * pStar }],
									},
								],
								foreignExposure: [],
								observedAtMs: NOW_MS - 100,
							},
							tokens: [
								{
									...makeInput(undefined, tickSize).tokens[0]!,
									book: {
										bestBid: bidRef,
										bestBidShares: 50,
										bestAsk: askRef,
										bestAskShares: 50,
										observedAtMs: NOW_MS - 100,
									},
								},
								{
									...makeInput(undefined, tickSize).tokens[1]!,
									book: {
										bestBid: bBidRef,
										bestBidShares: 50,
										bestAsk: bAskRef,
										bestAskShares: 50,
										observedAtMs: NOW_MS - 100,
									},
								},
							],
						},
						tickSize,
					);
					const plan = planV3Intelligent(inp, cfg);
					const placedOrders = [
						...plan.intents.map((q, idx) => ({
							orderId: `b-${idx}`,
							tokenId: q.tokenId,
							level: q.level,
							limitPrice: q.limitPrice,
							shares: q.shares,
							side: "BUY" as const,
						})),
						...plan.sellIntents.map((s, idx) => ({
							orderId: `s-${idx}`,
							tokenId: s.tokenId,
							level: s.level,
							limitPrice: s.limitPrice,
							shares: s.shares,
							side: "SELL" as const,
						})),
					];
					expect(
						staleOwnedV3Bids({ ...inp, ownOrders: placedOrders }, cfg),
					).toEqual([]);
					if (plan.intents.length === 2) {
						expect(
							plan.intents[0]!.limitPrice + plan.intents[1]!.limitPrice,
						).toBeLessThanOrEqual(cfg.pairSum + 1e-9);
					}
					for (const q of plan.intents) {
						const top =
							q.tokenId === TOKEN_A
								? inp.tokens[0]!.book!
								: inp.tokens[1]!.book!;
						expect(q.limitPrice).toBeLessThanOrEqual(top.bestBid! + 1e-9);
						expect(q.limitPrice).toBeLessThan(top.bestAsk!);
					}
					for (const s of plan.sellIntents) {
						expect(s.limitPrice).toBeGreaterThanOrEqual(askRef - 1e-9);
						expect(s.limitPrice).toBeGreaterThan(bidRef);
					}
				}
			}
		}

		// Jump-defense cancels vs noise preservation.
		const cfg = makeConfig({ queueCostCents: 2 });
		const buyOrder = {
			orderId: "buy-1",
			tokenId: TOKEN_A,
			level: 0,
			limitPrice: 0.45,
			shares: 5,
			side: "BUY" as const,
		};
		// pStar 0.48 -> 0.48 - 0.45 - 0.02 = +0.01 >= 0 (noise preserved)
		expect(
			staleOwnedV3Bids(
				makeInput({
					externalFair: makeFair({ pStar: 0.48 }),
					ownOrders: [buyOrder],
				}),
				cfg,
			),
		).toEqual([]);
		// pStar 0.46 -> 0.46 - 0.45 - 0.02 = -0.01 < 0 (jump cancel!)
		expect(
			staleOwnedV3Bids(
				makeInput({
					externalFair: makeFair({ pStar: 0.46 }),
					ownOrders: [buyOrder],
				}),
				cfg,
			),
		).toEqual([
			{
				orderId: "buy-1",
				tokenId: TOKEN_A,
				level: 0,
				reason: "feed_jump_cancel",
			},
		]);
		// Book cross -> stale_bid.
		const crossedTop = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			ownOrders: [
				{
					orderId: "buy-cross",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: 0.52,
					shares: 5,
					side: "BUY",
				},
			],
		});
		expect(staleOwnedV3Bids(crossedTop, cfg)).toEqual([
			{
				orderId: "buy-cross",
				tokenId: TOKEN_A,
				level: 0,
				reason: "stale_bid",
			},
		]);
	});

	it("lifts minOrderUsdc BEFORE inventoryCapShares and keeps light-leg hedge active through wide spread", () => {
		// Low price on token B forces minOrderUsdc=$1 lift to 10 shares (> cap 8 - 0).
		const cfg = makeConfig({
			sizeShares: 5,
			inventoryCapShares: 8,
			maxSpreadCents: 3,
			minFairPrice: 0.05,
			maxFairPrice: 0.95,
		});
		const inp = makeInput({
			externalFair: makeFair({ pStar: 0.88 }),
			tokens: [
				{
					...makeInput().tokens[0]!,
					book: {
						bestBid: 0.86,
						bestBidShares: 50,
						bestAsk: 0.92, // 6c spread > 3c maxSpreadCents
						bestAskShares: 50,
						observedAtMs: NOW_MS - 100,
					},
				},
				{
					...makeInput().tokens[1]!,
					book: {
						bestBid: 0.1,
						bestBidShares: 50,
						bestAsk: 0.16, // 6c spread > 3c maxSpreadCents
						bestAskShares: 50,
						observedAtMs: NOW_MS - 100,
					},
				},
			],
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 1,
						costUsdc: 0.8,
						lots: [{ shares: 1, costUsdc: 0.8 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
		});
		const plan = planV3Intelligent(inp, cfg);
		// Heavy leg A withheld (spread + lifted size exceeds inventory cap); light leg B stays active!
		expect(plan.intents.map((q) => q.tokenId)).toEqual([TOKEN_B]);
		expect(plan.intents[0]!.shares).toBeGreaterThanOrEqual(10);

		// Balanced book: lifted common size 10 > inventoryCapShares 8 withholds both legs.
		const balanced = makeInput({
			externalFair: makeFair({ pStar: 0.88 }),
			tokens: [
				{
					...makeInput().tokens[0]!,
					book: {
						bestBid: 0.86,
						bestBidShares: 50,
						bestAsk: 0.88,
						bestAskShares: 50,
						observedAtMs: NOW_MS - 100,
					},
				},
				{
					...makeInput().tokens[1]!,
					book: {
						bestBid: 0.1,
						bestBidShares: 50,
						bestAsk: 0.12,
						bestAskShares: 50,
						observedAtMs: NOW_MS - 100,
					},
				},
			],
		});
		const balancedPlan = planV3Intelligent(balanced, cfg);
		expect(balancedPlan.status).toBe("refused");
		expect(balancedPlan.reason).toBe("inventory_cap");
		expect(balancedPlan.intents).toEqual([]);
	});

	it("applies passive adverseFreezeCents without taker orders and keeps hedge/sell active", () => {
		const cfg = makeConfig({
			adverseFreezeCents: 5,
			sellUnwindEnabled: true,
			inventoryCapShares: 20,
		});
		const inp = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 8,
						costUsdc: 8 * 0.56, // basis 0.56; pStar 0.50 <= 0.56 - 0.05
						lots: [{ shares: 8, costUsdc: 8 * 0.56 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
			ownOrders: [
				{
					orderId: "heavy-buy",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: 0.45,
					shares: 5,
					side: "BUY",
				},
			],
		});
		const plan = planV3Intelligent(inp, cfg);
		expect(plan.takes).toEqual([]);
		expect(plan.diagnostics.adverseFrozenTokenId).toBe(TOKEN_A);
		expect(plan.cancels).toEqual([
			{
				orderId: "heavy-buy",
				tokenId: TOKEN_A,
				level: 0,
				reason: "adverse_freeze",
			},
		]);
		expect(plan.intents.some((q) => q.tokenId === TOKEN_A)).toBe(false);
		expect(plan.intents.some((q) => q.tokenId === TOKEN_B)).toBe(true);
		expect(plan.sellIntents).toHaveLength(1);
		expect(plan.sellIntents[0]?.tokenId).toBe(TOKEN_A);
		expect(plan.sellIntents[0]?.side).toBe("SELL");
		expect(plan.sellIntents[0]?.positionBranch).toBe("v3_sell_unwind");

		// Unknown lots fail-closed freeze heavy BUY leg.
		const noLots = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			account: {
				holdings: [{ tokenId: TOKEN_A, shares: 8, costUsdc: 4 }],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
		});
		const unknownPlan = planV3Intelligent(
			noLots,
			makeConfig({ adverseFreezeCents: 5 }),
		);
		expect(unknownPlan.diagnostics.adverseFreezeLotsUnknown).toBe(true);
		expect(unknownPlan.diagnostics.adverseFrozenTokenId).toBe(TOKEN_A);
	});

	it("keeps sellUnwindEnabled off by default, enforces NEVER_SHORT + zero sunk-cost anchor, and fails closed cleanly in runtime", async () => {
		const baseInp = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 3,
						costUsdc: 0.9,
						lots: [{ shares: 3, costUsdc: 0.9 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
		});
		// Disabled by default.
		expect(planV3Intelligent(baseInp, makeConfig()).sellIntents).toEqual([]);

		// Enabled: NEVER_SHORT caps sellShares at min(uHeavy, held, sizeShares) = 3.
		const unwindCfg = makeConfig({ sellUnwindEnabled: true, sizeShares: 5 });
		const cheapBasisPlan = planV3Intelligent(baseInp, unwindCfg);
		const dearBasisInp = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 3,
						costUsdc: 2.7,
						lots: [{ shares: 3, costUsdc: 2.7 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
		});
		const dearBasisPlan = planV3Intelligent(dearBasisInp, unwindCfg);
		expect(cheapBasisPlan.sellIntents).toHaveLength(1);
		expect(cheapBasisPlan.sellIntents[0]?.shares).toBe(3);
		expect(cheapBasisPlan.sellIntents[0]?.limitPrice).toBeGreaterThanOrEqual(
			0.52,
		);
		// Zero sunk-cost anchor: SELL price invariant to entry price.
		expect(dearBasisPlan.sellIntents[0]?.limitPrice).toBe(
			cheapBasisPlan.sellIntents[0]?.limitPrice,
		);

		// Runtime guard: zero throw in createMarketMakerRuntime, fails closed cleanly in buildDecision.
		const facts: MarketMakerMarketFacts = {
			conditionId: CONDITION_ID,
			tokens: baseInp.tokens,
			game: baseInp.game,
			externalFair: baseInp.externalFair,
		};
		const runtime = createMarketMakerRuntime({
			assignment: {
				assignmentId: "asgn-v3",
				billingAccountId: "acct-v3",
				createdByUserId: "user-v3",
				conditionId: CONDITION_ID,
				tokens: [
					{ tokenId: TOKEN_A, outcome: "Yes" },
					{ tokenId: TOKEN_B, outcome: "No" },
				],
				config: unwindCfg,
			},
			targetId: "tgt-v3",
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: MARKET_MAKER_V3_PLANNER_DIGEST,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [
				{
					target_id: "tgt-v3",
					algorithm_id: "poly.market-maker.two-sided",
					token_id: TOKEN_A,
					executed_shares: 3,
					executed_usdc: 0.9,
					open_orders: 0,
					lots: [
						{
							shares: 3,
							costUsdc: 0.9,
							atMs: NOW_MS - 500,
							clientOrderId: "c1",
						},
					],
				},
			],
			now: () => NOW_MS,
		});
		await runtime.refreshAccount();
		const decision = await runtime.decide({
			nowMs: NOW_MS,
			correlationId: "corr-v3",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [
				{
					orderId: "ord-live",
					clientOrderId: "c-live",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: 0.45,
					shares: 5,
					placedAtMs: NOW_MS - 500,
				},
			],
		});
		expect(decision.status).toBe("ready");
		expect(decision.quoting).toBe(true);
		const sellOrder = decision.orders.find((o) => o.side === "SELL");
		expect(sellOrder).toBeDefined();
		expect(sellOrder?.tokenId).toBe(TOKEN_A);
		expect(sellOrder?.positionBranch).toBe("market_maker_unwind");
		expect(sellOrder?.sizeUsdc).toBeGreaterThan(0);
		expect(sellOrder?.shares).toBe(
			Number(
				((sellOrder?.sizeUsdc ?? 0) / (sellOrder?.limitPrice ?? 1)).toFixed(8),
			),
		);
		expect(
			(decision.record.plan as { sellIntents?: unknown[] } | null)?.sellIntents,
		).toHaveLength(1);
		// frameCancels cancels ord-live only when cancels.length > 0; returns null when nothing cancels.
		const frameDecision = runtime.frameCancels({
			nowMs: NOW_MS,
			correlationId: "corr-v3-frame",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [
				{
					orderId: "ord-live",
					clientOrderId: "c-live",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: 0.45,
					shares: 5,
					placedAtMs: NOW_MS - 500,
				},
			],
		});
		expect(frameDecision?.status).not.toBe("blocked");
		const quietFrame = runtime.frameCancels({
			nowMs: NOW_MS,
			correlationId: "corr-quiet-frame",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [
				{
					orderId: "ord-sell-resting",
					clientOrderId: "c-sell-resting",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: sellOrder?.limitPrice ?? 0.52,
					shares: sellOrder?.shares ?? 3,
					placedAtMs: NOW_MS - 500,
					side: "SELL",
				},
			],
		});
		expect(quietFrame).toBeNull();

		// recordOwnFills skips SELL fills while withSessionFills still subtracts them.
		const sellFillDecision = await runtime.decide({
			nowMs: NOW_MS,
			correlationId: "corr-sell-fill",
			trigger: { reason: "fill", observedAtMs: NOW_MS },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "c-sell-fill",
					tokenId: TOKEN_A,
					shares: 3,
					costUsdc: 1.56,
					observedAtMs: NOW_MS,
					recordedAtMs: null,
					side: "SELL",
				},
			],
		});
		expect(runtime.inventory()?.unreconciledFills).toBe(0);
		expect(sellFillDecision.orders.some((o) => o.side === "SELL")).toBe(false);

		// maxHedgePairSum with hedgeCapBasis: "unmatched" clamps light leg & fails closed on missing lots.
		const cappedPlan = planV3Intelligent(
			makeInput({
				externalFair: makeFair({ pStar: 0.5 }),
				account: {
					holdings: [
						{
							tokenId: TOKEN_A,
							shares: 8,
							costUsdc: 8 * 0.6,
							lots: [{ shares: 8, costUsdc: 8 * 0.6 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW_MS - 100,
				},
			}),
			makeConfig({ maxHedgePairSum: 0.98, hedgeCapBasis: "unmatched" }),
		);
		expect(cappedPlan.diagnostics.bidB).toBeLessThanOrEqual(0.38 + 1e-9);
		const missingLotsPlan = planV3Intelligent(
			makeInput({
				externalFair: makeFair({ pStar: 0.5 }),
				account: {
					holdings: [{ tokenId: TOKEN_A, shares: 8, costUsdc: 8 * 0.6 }],
					foreignExposure: [],
					observedAtMs: NOW_MS - 100,
				},
			}),
			makeConfig({ maxHedgePairSum: 0.98, hedgeCapBasis: "unmatched" }),
		);
		expect(missingLotsPlan.diagnostics.hedgeLotsUnknown).toBe(true);
		expect(missingLotsPlan.intents.some((q) => q.tokenId === TOKEN_B)).toBe(
			false,
		);

		// BUY-only v3 config emits QuoteOrderIntent with positionBranch "market_maker".
		const buyOnlyRuntime = createMarketMakerRuntime({
			assignment: {
				assignmentId: "asgn-v3-buy",
				billingAccountId: "acct-v3",
				createdByUserId: "user-v3",
				conditionId: CONDITION_ID,
				tokens: [
					{ tokenId: TOKEN_A, outcome: "Yes" },
					{ tokenId: TOKEN_B, outcome: "No" },
				],
				config: makeConfig({ sellUnwindEnabled: false }),
			},
			targetId: "tgt-v3",
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: MARKET_MAKER_V3_PLANNER_DIGEST,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			now: () => NOW_MS,
		});
		await buyOnlyRuntime.refreshAccount();
		const buyDecision = await buyOnlyRuntime.decide({
			nowMs: NOW_MS,
			correlationId: "corr-v3-buy",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [],
		});
		expect(buyDecision.status).toBe("ready");
		expect(buyDecision.orders.length).toBeGreaterThan(0);
		for (const order of buyDecision.orders) {
			expect(order.positionBranch).toBe("market_maker");
		}
	});

	it("computes netExposureCap FIFO matched-pair decoupling and fails closed on missing or corrupt lots", async () => {
		// Profitable balanced: matched 5 @ (0.48 + 0.50) = 4.90 <= 5 -> capBasis 0.
		expect(
			computeNetExposureCapBasis(
				{ shares: 5, costUsdc: 2.4, lots: [{ shares: 5, costUsdc: 2.4 }] },
				{ shares: 5, costUsdc: 2.5, lots: [{ shares: 5, costUsdc: 2.5 }] },
			),
		).toEqual({
			capBasisCostUsdc: 0,
			matchedPairsShares: 5,
			matchedPairLockedLossUsd: 0,
			lotsUnknown: false,
		});

		// Underwater balanced: matched 5 @ (0.52 + 0.51) = 5.15 -> lockedLoss 0.15.
		expect(
			computeNetExposureCapBasis(
				{ shares: 5, costUsdc: 2.6, lots: [{ shares: 5, costUsdc: 2.6 }] },
				{ shares: 5, costUsdc: 2.55, lots: [{ shares: 5, costUsdc: 2.55 }] },
			),
		).toEqual({
			capBasisCostUsdc: 0.15,
			matchedPairsShares: 5,
			matchedPairLockedLossUsd: 0.15,
			lotsUnknown: false,
		});

		// Mixed FIFO: oldest 5 A @ 0.48 pair with 5 B @ 0.50; newest 5 A @ 0.55 remain unmatched.
		expect(
			computeNetExposureCapBasis(
				{
					shares: 10,
					costUsdc: 5.15,
					lots: [
						{ shares: 5, costUsdc: 2.4 },
						{ shares: 5, costUsdc: 2.75 },
					],
				},
				{ shares: 5, costUsdc: 2.5, lots: [{ shares: 5, costUsdc: 2.5 }] },
			),
		).toEqual({
			capBasisCostUsdc: 2.75,
			matchedPairsShares: 5,
			matchedPairLockedLossUsd: 0,
			lotsUnknown: false,
		});

		// Partial lot slice: oldest 4 of 10 A @ 0.48 pair with 4 B @ 0.50 -> 6 * 0.48 = 2.88 unmatched.
		expect(
			computeNetExposureCapBasis(
				{ shares: 10, costUsdc: 4.8, lots: [{ shares: 10, costUsdc: 4.8 }] },
				{ shares: 4, costUsdc: 2.0, lots: [{ shares: 4, costUsdc: 2.0 }] },
			),
		).toEqual({
			capBasisCostUsdc: 2.88,
			matchedPairsShares: 4,
			matchedPairLockedLossUsd: 0,
			lotsUnknown: false,
		});

		// Dust matched <= 0.05 skips lot requirement and preserves gross cost.
		expect(
			computeNetExposureCapBasis(
				{ shares: 0.05, costUsdc: 0.025 },
				{ shares: 0.05, costUsdc: 0.025 },
			),
		).toEqual({
			capBasisCostUsdc: 0.05,
			matchedPairsShares: 0,
			matchedPairLockedLossUsd: 0,
			lotsUnknown: false,
		});

		// Missing or corrupt lots fail closed to gross cost (UNKNOWN_REFUSES).
		for (const badA of [
			{ shares: 5, costUsdc: 2.4 },
			{ shares: 5, costUsdc: 2.4, lots: [] },
			{ shares: 5, costUsdc: 2.4, lots: [{ shares: 4.9, costUsdc: 2.4 }] },
			{ shares: 5, costUsdc: 2.4, lots: [{ shares: 5, costUsdc: -1 }] },
		]) {
			expect(
				computeNetExposureCapBasis(badA, {
					shares: 5,
					costUsdc: 2.5,
					lots: [{ shares: 5, costUsdc: 2.5 }],
				}),
			).toEqual({
				capBasisCostUsdc: 4.9,
				matchedPairsShares: 0,
				matchedPairLockedLossUsd: 0,
				lotsUnknown: true,
			});
		}

		// Planner: gross heldCostUsdc 4.90 > marketCapUsd 4.80 blocks opening when off,
		// opens cleanly when netExposureCap: true, and omits netExposure diagnostics when off.
		const balancedInp = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 5,
						costUsdc: 2.4,
						lots: [{ shares: 5, costUsdc: 2.4 }],
					},
					{
						tokenId: TOKEN_B,
						shares: 5,
						costUsdc: 2.5,
						lots: [{ shares: 5, costUsdc: 2.5 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
		});
		const offPlan = planV3Intelligent(
			balancedInp,
			makeConfig({ marketCapUsd: 4.8 }),
		);
		expect(offPlan.status).toBe("refused");
		expect(offPlan.reason).toBe("market_cap");
		expect(offPlan.diagnostics).not.toHaveProperty("capBasisCostUsdc");
		expect(offPlan.diagnostics).not.toHaveProperty("matchedPairsShares");
		expect(offPlan.diagnostics).not.toHaveProperty("matchedPairLockedLossUsd");
		expect(offPlan.diagnostics).not.toHaveProperty("netExposureLotsUnknown");

		const onPlan = planV3Intelligent(
			balancedInp,
			makeConfig({ marketCapUsd: 4.8, netExposureCap: true }),
		);
		expect(onPlan.status).toBe("quoted");
		expect(onPlan.intents).toHaveLength(2);
		expect(onPlan.diagnostics.heldCostUsdc).toBe(4.9);
		expect(onPlan.diagnostics.matchedPairsShares).toBe(5);
		expect(onPlan.diagnostics.capBasisCostUsdc).toBe(0);
		expect(onPlan.diagnostics.matchedPairLockedLossUsd).toBe(0);
		expect(onPlan.diagnostics).not.toHaveProperty("netExposureLotsUnknown");

		// Missing lots with netExposureCap: true fail closed and surface netExposureLotsUnknown.
		const missingLotsInp = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			account: {
				holdings: [
					{ tokenId: TOKEN_A, shares: 5, costUsdc: 2.4 },
					{ tokenId: TOKEN_B, shares: 5, costUsdc: 2.5 },
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
		});
		const failClosedPlan = planV3Intelligent(
			missingLotsInp,
			makeConfig({ marketCapUsd: 4.8, netExposureCap: true }),
		);
		expect(failClosedPlan.status).toBe("refused");
		expect(failClosedPlan.reason).toBe("market_cap");
		expect(failClosedPlan.diagnostics.capBasisCostUsdc).toBe(4.9);
		expect(failClosedPlan.diagnostics.netExposureLotsUnknown).toBe(true);

		// Underwater pairs charge locked loss at 1x/2x marketCapUsd.
		const underwaterInp = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 5,
						costUsdc: 2.6,
						lots: [{ shares: 5, costUsdc: 2.6 }],
					},
					{
						tokenId: TOKEN_B,
						shares: 5,
						costUsdc: 2.55,
						lots: [{ shares: 5, costUsdc: 2.55 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
		});
		const lockedPlan = planV3Intelligent(
			underwaterInp,
			makeConfig({ marketCapUsd: 4.7, netExposureCap: true }),
		);
		// Two opening bids ~= 2 * 5 * 0.46 = 4.60; + 0.15 lockedLoss = 4.75 > 4.70.
		expect(lockedPlan.diagnostics.matchedPairLockedLossUsd).toBe(0.15);
		expect(lockedPlan.diagnostics.capBasisCostUsdc).toBe(0.15);
		expect(lockedPlan.status).toBe("refused");
		expect(lockedPlan.reason).toBe("market_cap");

		// marketMakerAccountFacts & runtime forward netExposureCap to preserve FIFO lots.
		const exposureRows = [
			{
				target_id: "tgt-net",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: TOKEN_A,
				executed_shares: 5,
				executed_usdc: 2.4,
				open_orders: 0,
				lots: [
					{ shares: 5, costUsdc: 2.4, atMs: NOW_MS - 500, clientOrderId: "a1" },
				],
			},
			{
				target_id: "tgt-net",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: TOKEN_B,
				executed_shares: 5,
				executed_usdc: 2.5,
				open_orders: 0,
				lots: [
					{ shares: 5, costUsdc: 2.5, atMs: NOW_MS - 400, clientOrderId: "b1" },
				],
			},
		];
		expect(
			marketMakerAccountFacts(exposureRows, "tgt-net", NOW_MS).holdings[0],
		).not.toHaveProperty("lots");
		expect(
			marketMakerAccountFacts(exposureRows, "tgt-net", NOW_MS, {
				netExposureCap: true,
			}).holdings[0]?.lots,
		).toEqual([{ shares: 5, costUsdc: 2.4 }]);

		const runtimeNoHedgeBasis = createMarketMakerRuntime({
			assignment: {
				assignmentId: "asgn-net",
				billingAccountId: "acct-net",
				createdByUserId: "user-net",
				conditionId: CONDITION_ID,
				tokens: [
					{ tokenId: TOKEN_A, outcome: "Yes" },
					{ tokenId: TOKEN_B, outcome: "No" },
				],
				config: makeConfig({
					hedgeCapBasis: undefined,
					maxHedgePairSum: undefined,
					marketCapUsd: 4.8,
					netExposureCap: true,
				}),
			},
			targetId: "tgt-net",
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: MARKET_MAKER_V3_PLANNER_DIGEST,
			facts: {
				current: () => ({
					conditionId: CONDITION_ID,
					tokens: balancedInp.tokens,
					game: balancedInp.game,
					externalFair: balancedInp.externalFair,
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => exposureRows,
			now: () => NOW_MS,
		});
		await runtimeNoHedgeBasis.refreshAccount();
		const runtimeDecision = await runtimeNoHedgeBasis.decide({
			nowMs: NOW_MS,
			correlationId: "corr-net",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [],
		});
		const runtimeDiag = (
			runtimeDecision.record.plan as {
				diagnostics: {
					capBasisCostUsdc?: number;
					netExposureLotsUnknown?: true;
				};
			}
		).diagnostics;
		expect(runtimeDecision.status).toBe("ready");
		expect(runtimeDiag.capBasisCostUsdc).toBe(0);
		expect(runtimeDiag.netExposureLotsUnknown).toBeUndefined();
	});

	it("floors SELL notional IEEE-754-safely, enforces Option 1 suppression before 2x cap, checks minOrderShares/reservedOtherSellShares, and keeps restarted SELL orders", () => {
		// Exact IEEE-754 vectors + clamping + non-positive/non-finite guards.
		expect(flooredSellSizeUsdc(5, 0.57, 5)).toBe(2.85);
		expect(flooredSellSizeUsdc(10, 0.57, 10)).toBe(5.7);
		expect(flooredSellSizeUsdc(5, 0.14, 5)).toBe(0.7);
		expect(flooredSellSizeUsdc(5.123456, 0.37, 5.123456)).toBe(1.895678);
		expect(flooredSellSizeUsdc(10, 0.57, 3)).toBe(1.71);
		expect(flooredSellSizeUsdc(0, 0.57, 5)).toBe(0);
		expect(flooredSellSizeUsdc(5, 0, 5)).toBe(0);
		expect(flooredSellSizeUsdc(5, 0.57, -1)).toBe(0);
		expect(flooredSellSizeUsdc(Number.NaN, 0.57, 5)).toBe(0);

		// Option 1 ordering: heavyIdx survives 1x marketCapUsd, then SELL(heavyIdx) suppresses
		// BUY(heavyIdx) BEFORE the 2x marketCapUsd check so finalBuyShares recomputes to
		// reqShares[lightIdx] (5, not commonLiftedShares = 20) and lightIdx survives 2x cap.
		// heldCostUsdc = 3.00; marketCapUsd = 5.00 -> 1x cap = 5.00, 2x cap = 10.00.
		// bidA = 0.05 -> reqShares[A] = 20, openingCost = 20 * 0.05 = 1.00 (3.00 + 1.00 <= 5.00).
		// bidB ~= 0.85 -> reqShares[B] = 5, lightCost = 5 * 0.85 = 4.25 (3.00 + 4.25 <= 10.00),
		// whereas without pre-2x suppression: 3.00 + 20 * 0.05 + 20 * 0.85 = 21.00 > 10.00.
		const capOrderInp = makeInput({
			externalFair: makeFair({ pStar: 0.1 }),
			tokens: [
				{
					...makeInput().tokens[0]!,
					book: {
						bestBid: 0.05,
						bestBidShares: 50,
						bestAsk: 0.09,
						bestAskShares: 50,
						observedAtMs: NOW_MS - 100,
					},
				},
				{
					...makeInput().tokens[1]!,
					book: {
						bestBid: 0.85,
						bestBidShares: 50,
						bestAsk: 0.89,
						bestAskShares: 50,
						observedAtMs: NOW_MS - 100,
					},
				},
			],
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 6,
						costUsdc: 3.0,
						lots: [{ shares: 6, costUsdc: 3.0 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
			ownOrders: [
				{
					orderId: "heavy-buy-resting",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: 0.05,
					shares: 5,
					side: "BUY",
				},
			],
		});
		const capOrderCfg = makeConfig({
			sellUnwindEnabled: true,
			marketCapUsd: 5.0,
			inventoryCapShares: 30,
			sizeShares: 5,
			minFairPrice: 0.05,
			maxFairPrice: 0.95,
		});
		const capOrderPlan = planV3Intelligent(capOrderInp, capOrderCfg);
		expect(capOrderPlan.sellIntents).toHaveLength(1);
		expect(capOrderPlan.sellIntents[0]?.tokenId).toBe(TOKEN_A);
		expect(capOrderPlan.intents.map((q) => q.tokenId)).toEqual([TOKEN_B]);
		expect(capOrderPlan.intents[0]?.shares).toBe(5);
		expect(capOrderPlan.diagnostics.sizeShares).toBe(5);
		expect(capOrderPlan.diagnostics.withheldTokenIds).toEqual([]);
		expect(capOrderPlan.cancels).toEqual([
			{
				orderId: "heavy-buy-resting",
				tokenId: TOKEN_A,
				level: 0,
				reason: "replaced",
			},
		]);

		// Sanity check: disabling sellUnwindEnabled on the exact same input leaves BUY(A)
		// in buyEligible at commonLiftedShares = 20, tripping 2x marketCapUsd on light leg B.
		const noUnwindCapPlan = planV3Intelligent(capOrderInp, {
			...capOrderCfg,
			sellUnwindEnabled: false,
		});
		expect(noUnwindCapPlan.sellIntents).toEqual([]);
		expect(noUnwindCapPlan.intents.map((q) => q.tokenId)).toEqual([TOKEN_A]);
		expect(noUnwindCapPlan.intents[0]?.shares).toBe(20);
		expect(noUnwindCapPlan.diagnostics.withheldTokenIds).toEqual([TOKEN_B]);

		// minOrderShares + reservedOtherSellShares: reserved level-1 SELL leaves too little inventory.
		const reservedInp = makeInput({
			externalFair: makeFair({ pStar: 0.5 }),
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 6,
						costUsdc: 3.0,
						lots: [{ shares: 6, costUsdc: 3.0 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
			ownOrders: [
				{
					orderId: "other-sell",
					tokenId: TOKEN_A,
					level: 1,
					limitPrice: 0.57,
					shares: 4,
					side: "SELL",
				},
			],
		});
		(
			reservedInp.tokens[0] as { metadata: { minOrderShares: number } }
		).metadata.minOrderShares = 3;
		const reservedPlan = planV3Intelligent(
			reservedInp,
			makeConfig({ sellUnwindEnabled: true, sizeShares: 5 }),
		);
		// maxSellShares = 6 - 4 = 2 < minOrderShares 3 -> no SELL emitted, so BUY(A) stays allowed.
		expect(reservedPlan.sellIntents).toEqual([]);
		expect(reservedPlan.intents.some((q) => q.tokenId === TOKEN_A)).toBe(true);

		// Post-restart slot-keep tolerance at scale=100 and scale=1000:
		// SELL within 1.5e-6 / limitPrice is kept; SELL beyond is replaced; BUY > EPS is replaced.
		for (const tickSize of [0.01, 0.001]) {
			const askPrice = tickSize === 0.01 ? 0.57 : 0.571;
			const bidPrice = tickSize === 0.01 ? 0.43 : 0.429;
			const restartInp = makeInput(
				{
					externalFair: makeFair({ pStar: 0.5 }),
					account: {
						holdings: [
							{
								tokenId: TOKEN_A,
								shares: 5.123456,
								costUsdc: 2.5,
								lots: [{ shares: 5.123456, costUsdc: 2.5 }],
							},
						],
						foreignExposure: [],
						observedAtMs: NOW_MS - 100,
					},
					tokens: [
						{
							...makeInput(undefined, tickSize).tokens[0]!,
							book: {
								bestBid: bidPrice,
								bestBidShares: 50,
								bestAsk: askPrice,
								bestAskShares: 50,
								observedAtMs: NOW_MS - 100,
							},
						},
						{
							...makeInput(undefined, tickSize).tokens[1]!,
							book: {
								bestBid: bidPrice,
								bestBidShares: 50,
								bestAsk: askPrice,
								bestAskShares: 50,
								observedAtMs: NOW_MS - 100,
							},
						},
					],
				},
				tickSize,
			);
			const restartCfg = makeConfig({
				sellUnwindEnabled: true,
				sizeShares: 10,
				maxSpreadCents: 20,
			});
			const freshPlan = planV3Intelligent(restartInp, restartCfg);
			expect(freshPlan.sellIntents).toHaveLength(1);
			const sell = freshPlan.sellIntents[0]!;
			expect(sell.shares).toBe(
				Number((sell.sizeUsdc / sell.limitPrice).toFixed(8)),
			);

			const keptPlan = planV3Intelligent(
				{
					...restartInp,
					ownOrders: [
						{
							orderId: "s-restarted",
							tokenId: sell.tokenId,
							level: 0,
							limitPrice: sell.limitPrice,
							shares: sell.shares - 1e-6 / sell.limitPrice,
							side: "SELL",
						},
					],
				},
				restartCfg,
			);
			expect(keptPlan.sellIntents).toEqual([]);
			expect(
				keptPlan.cancels.some((cancel) => cancel.orderId === "s-restarted"),
			).toBe(false);

			const driftPlan = planV3Intelligent(
				{
					...restartInp,
					ownOrders: [
						{
							orderId: "s-drifted",
							tokenId: sell.tokenId,
							level: 0,
							limitPrice: sell.limitPrice,
							shares: sell.shares - 2e-6 / sell.limitPrice,
							side: "SELL",
						},
					],
				},
				restartCfg,
			);
			expect(driftPlan.sellIntents).toHaveLength(1);
			expect(
				driftPlan.cancels.some(
					(cancel) =>
						cancel.orderId === "s-drifted" && cancel.reason === "replaced",
				),
			).toBe(true);

			const buyLight = freshPlan.intents.find((q) => q.tokenId === TOKEN_B)!;
			const buyDriftPlan = planV3Intelligent(
				{
					...restartInp,
					ownOrders: [
						{
							orderId: "b-drifted",
							tokenId: buyLight.tokenId,
							level: 0,
							limitPrice: buyLight.limitPrice,
							shares: buyLight.shares - 1e-6 / buyLight.limitPrice,
							side: "BUY",
						},
					],
				},
				restartCfg,
			);
			expect(
				buyDriftPlan.cancels.some(
					(cancel) =>
						cancel.orderId === "b-drifted" && cancel.reason === "replaced",
				),
			).toBe(true);
		}
	});

	it("passes v3 SELL sizeUsdc/shares through runtime without double-flooring churn (5.123456 @ 0.37)", async () => {
		const cfg = makeConfig({
			sellUnwindEnabled: true,
			sizeShares: 10,
			maxSpreadCents: 10,
			minFairPrice: 0.05,
			maxFairPrice: 0.95,
		});
		const inp = makeInput({
			externalFair: makeFair({ pStar: 0.35 }),
			tokens: [
				{
					...makeInput().tokens[0]!,
					book: {
						bestBid: 0.33,
						bestBidShares: 50,
						bestAsk: 0.37,
						bestAskShares: 50,
						observedAtMs: NOW_MS - 100,
					},
				},
				{
					...makeInput().tokens[1]!,
					book: {
						bestBid: 0.63,
						bestBidShares: 50,
						bestAsk: 0.67,
						bestAskShares: 50,
						observedAtMs: NOW_MS - 100,
					},
				},
			],
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 5.123456,
						costUsdc: 2.0,
						lots: [{ shares: 5.123456, costUsdc: 2.0 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 100,
			},
		});

		const planned = planV3Intelligent(inp, cfg);
		expect(planned.sellIntents).toHaveLength(1);
		const sell = planned.sellIntents[0]!;
		expect(sell.limitPrice).toBe(0.37);
		expect(sell.sizeUsdc).toBe(1.895678);
		expect(sell.shares).toBe(5.12345405);

		const runtime = createMarketMakerRuntime({
			assignment: {
				assignmentId: "asgn-sell-passthrough",
				billingAccountId: "acct-sell-passthrough",
				createdByUserId: "user-sell-passthrough",
				conditionId: CONDITION_ID,
				tokens: [
					{ tokenId: TOKEN_A, outcome: "Yes" },
					{ tokenId: TOKEN_B, outcome: "No" },
				],
				config: cfg,
			},
			targetId: "tgt-sell-passthrough",
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: MARKET_MAKER_V3_PLANNER_DIGEST,
			facts: {
				current: () => ({
					conditionId: CONDITION_ID,
					tokens: inp.tokens,
					game: inp.game,
					externalFair: inp.externalFair,
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [
				{
					target_id: "tgt-sell-passthrough",
					algorithm_id: "poly.market-maker.two-sided",
					token_id: TOKEN_A,
					executed_shares: 5.123456,
					executed_usdc: 2.0,
					open_orders: 0,
					lots: [
						{
							shares: 5.123456,
							costUsdc: 2.0,
							atMs: NOW_MS - 500,
							clientOrderId: "c-buy-a",
						},
					],
				},
			],
			now: () => NOW_MS,
		});
		await runtime.refreshAccount();
		const decision = await runtime.decide({
			nowMs: NOW_MS,
			correlationId: "corr-sell-passthrough",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [],
		});
		const sellOrder = decision.orders.find((o) => o.side === "SELL")!;
		expect(sellOrder.sizeUsdc).toBe(sell.sizeUsdc);
		expect(sellOrder.shares).toBe(sell.shares);

		// Simulate quote-session's single final safety floor: total hops drops from 3 -> 2.
		const qSizeUsdc = quoteSessionFlooredSellSizeUsdc(
			sellOrder.shares,
			sellOrder.limitPrice,
			sellOrder.shares,
		);
		const restingShares = Number((qSizeUsdc / sellOrder.limitPrice).toFixed(8));
		const shareTol = Math.max(1e-9, 1.5e-6 / sell.limitPrice);
		expect(qSizeUsdc).toBe(1.895677);
		expect(restingShares).toBe(5.12345135);
		expect(Math.abs(restingShares - sell.shares)).toBeLessThanOrEqual(shareTol);

		// Re-plan with resting order at post-quote-session shares: zero cancel-replace churn.
		const keptPlan = planV3Intelligent(
			{
				...inp,
				ownOrders: [
					{
						orderId: "s-resting-after-qs",
						tokenId: TOKEN_A,
						level: 0,
						limitPrice: sellOrder.limitPrice,
						shares: restingShares,
						side: "SELL",
					},
				],
			},
			cfg,
		);
		expect(keptPlan.sellIntents).toEqual([]);
		expect(
			keptPlan.cancels.some(
				(cancel) => cancel.orderId === "s-resting-after-qs",
			),
		).toBe(false);
	});
});

function makeV3StreamingSnapshot(
	nowMs: number,
	mode: "chop" | "warmup" | "toxic",
): StreamingFeatureSnapshot {
	const eng = createStreamingFeatureEngine();
	const n = mode === "warmup" ? 6 : 20;
	for (let i = 0; i < n; i++) {
		const t = nowMs - (n - 1 - i) * (mode === "toxic" ? 500 : 5_000);
		const bid = mode === "toxic" ? (i % 2 === 0 ? 0.44 : 0.5) : 0.49;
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

describe("v3-intelligent Layer 2 regimeFreezeEnabled & Gate 5 parity (task.1791071432)", () => {
	it("preserves ABSENT_IS_OLD split/join and stores features strictly in runFacts", () => {
		const bare = makeInput();
		const sBare = splitMarketMakerV3Input(bare);
		expect("features" in sBare.facts).toBe(false);
		expect("features" in sBare.runFacts).toBe(false);
		expect(joinMarketMakerV3Input(sBare.facts, sBare.runFacts)).toEqual(bare);

		const snap = makeV3StreamingSnapshot(NOW_MS, "chop");
		const withFeat = makeInput({
			features: { [TOKEN_A]: snap, [TOKEN_B]: snap },
		});
		const sFeat = splitMarketMakerV3Input(withFeat);
		expect("features" in sFeat.facts).toBe(false);
		expect(sFeat.runFacts.features).toEqual({
			[TOKEN_A]: snap,
			[TOKEN_B]: snap,
		});
		expect(joinMarketMakerV3Input(sFeat.facts, sFeat.runFacts)).toEqual(
			withFeat,
		);
	});

	it("rejects regimeFreezeEnabled + cycleMode=logit_oscillator in both Zod and validV3Config", () => {
		const combined = makeConfig({
			cycleMode: "logit_oscillator",
			regimeFreezeEnabled: true,
		});
		expect(MarketMakerConfigSchema.safeParse(combined).success).toBe(false);
		// Non-logit_oscillator direct call with regimeFreezeEnabled=true and missing features refuses.
		const directInvalid = planV3Intelligent(
			makeInput(),
			makeConfig({ regimeFreezeEnabled: true }),
		);
		expect(directInvalid.status).toBe("refused");
		expect(directInvalid.reason).toBe("regime_freeze");
		expect(directInvalid.detail).toBe("streaming_features_missing");
	});

	it("withholds opening legs on toxic/stale/warming snapshots while preserving light-leg hedge and SELL unwinds + eager staleOwnedV3Bids", () => {
		const chopSnap = makeV3StreamingSnapshot(NOW_MS, "chop");
		const warmSnap = makeV3StreamingSnapshot(NOW_MS, "warmup");
		const staleSnap = makeV3StreamingSnapshot(NOW_MS - 10_000, "chop");
		const toxicSnap = makeV3StreamingSnapshot(NOW_MS, "toxic");
		const cfg = makeConfig({
			regimeFreezeEnabled: true,
			sellUnwindEnabled: true,
		});

		expect(
			planV3Intelligent(
				makeInput({ features: { [TOKEN_A]: chopSnap, [TOKEN_B]: warmSnap } }),
				cfg,
			).detail,
		).toBe("regime_warming_up");
		expect(
			planV3Intelligent(
				makeInput({ features: { [TOKEN_A]: staleSnap, [TOKEN_B]: chopSnap } }),
				cfg,
			).detail,
		).toBe("streaming_features_stale");

		// Heavy TOKEN_A holding keeps TOKEN_B hedge and TOKEN_A SELL unwind live.
		const hedgeInp = makeInput({
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 6,
						costUsdc: 3.0,
						lots: [{ shares: 6, costUsdc: 3.0 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 500,
			},
			ownOrders: [
				{
					orderId: "open-buy-a",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: 0.45,
					shares: 5,
					side: "BUY",
				},
				{
					orderId: "open-buy-b",
					tokenId: TOKEN_B,
					level: 0,
					limitPrice: 0.45,
					shares: 5,
					side: "BUY",
				},
				{
					orderId: "open-sell-a",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: 0.55,
					shares: 5,
					side: "SELL",
				},
			],
			features: { [TOKEN_A]: toxicSnap, [TOKEN_B]: chopSnap },
		});
		const hedgePlan = planV3Intelligent(hedgeInp, cfg);
		expect(hedgePlan.status).toBe("quoted");
		expect(hedgePlan.reason).toBe("regime_freeze");
		expect(hedgePlan.quotes.map((q) => q.tokenId)).toEqual([TOKEN_B]);
		expect(hedgePlan.sellIntents.map((s) => s.tokenId)).toEqual([TOKEN_A]);
		expect(hedgePlan.diagnostics.regimeSignal?.warmedUp).toBe(true);

		// Partial hedge-only without SELL emits reason "regime_freeze".
		const hedgeOnlyNoSell = planV3Intelligent(hedgeInp, {
			...cfg,
			sellUnwindEnabled: false,
		});
		expect(hedgeOnlyNoSell.status).toBe("quoted");
		expect(hedgeOnlyNoSell.reason).toBe("regime_freeze");

		// Eager staleOwnedV3Bids cancels opening BUY A with regime_freeze, keeps light hedge B and SELL A.
		const eager = staleOwnedV3Bids(hedgeInp, cfg);
		expect(eager.map((c) => [c.orderId, c.reason])).toEqual([
			["open-buy-a", "regime_freeze"],
		]);
		// UNKNOWN_IS_NOT_STALE when features absent.
		expect(staleOwnedV3Bids({ ...hedgeInp, features: undefined }, cfg)).toEqual(
			[],
		);
		// Unknown account cancels both BUYs (does not exempt light leg without fresh account).
		expect(
			staleOwnedV3Bids({ ...hedgeInp, account: undefined }, cfg).map((c) => [
				c.orderId,
				c.reason,
			]),
		).toEqual([
			["open-buy-a", "regime_freeze"],
			["open-buy-b", "regime_freeze"],
		]);
	});

	it("preserves Gate 5 parity at scale=100 (tick=0.01) and scale=1000 (tick=0.001)", () => {
		const chopSnap = makeV3StreamingSnapshot(NOW_MS, "chop");
		const cfg = makeConfig({ regimeFreezeEnabled: true });
		const p100 = planV3Intelligent(
			makeInput(
				{ features: { [TOKEN_A]: chopSnap, [TOKEN_B]: chopSnap } },
				0.01,
			),
			cfg,
		);
		const p1000 = planV3Intelligent(
			makeInput(
				{ features: { [TOKEN_A]: chopSnap, [TOKEN_B]: chopSnap } },
				0.001,
			),
			cfg,
		);
		expect(p100.status).toBe("quoted");
		expect(p1000.status).toBe("quoted");
		expect(p100.quotes.map((q) => q.limitPrice)).toEqual(
			p1000.quotes.map((q) => q.limitPrice),
		);
	});
});

describe("v3-intelligent strict_tp_cap_guard (story.5069)", () => {
	it("preserves ABSENT_IS_OLD split/join and stores lastSellAtMs strictly in runFacts", () => {
		const bare = makeInput();
		const sBare = splitMarketMakerV3Input(bare);
		expect("retiredSellShares" in sBare.facts).toBe(false);
		expect("retiredSellCostUsdc" in sBare.facts).toBe(false);
		expect("lastSellAtMs" in sBare.runFacts).toBe(false);
		expect(joinMarketMakerV3Input(sBare.facts, sBare.runFacts)).toEqual(bare);

		const withFacts = makeInput({
			retiredSellShares: 5,
			retiredSellCostUsdc: 2.5,
			lastSellAtMs: NOW_MS - 30_000,
		});
		const s1 = marketMakerDefinition.splitInput(withFacts) as {
			facts: Record<string, unknown>;
			runFacts: Record<string, unknown>;
		};
		const s2 = marketMakerDefinition.splitInput({
			...withFacts,
			lastSellAtMs: NOW_MS - 5_000,
		}) as {
			facts: Record<string, unknown>;
			runFacts: Record<string, unknown>;
		};
		expect(s1.facts.retiredSellShares).toBe(5);
		expect(s1.facts.retiredSellCostUsdc).toBe(2.5);
		expect("lastSellAtMs" in s1.facts).toBe(false);
		expect(s1.runFacts.lastSellAtMs).toBe(NOW_MS - 30_000);
		expect(hashCanonical(s1.facts)).toBe(hashCanonical(s2.facts));
		expect(marketMakerDefinition.joinInput(s1.facts, s1.runFacts)).toEqual(
			withFacts,
		);
	});

	it("rejects strict TP guard keys combined with cycleMode=logit_oscillator and malformed input facts", () => {
		for (const bad of [
			{ sellStrictTpCapGuard: true },
			{ sellMinTpCents: 2 },
			{ postSellCooldownMs: 120_000 },
		]) {
			expect(
				MarketMakerConfigSchema.safeParse(
					makeConfig({ cycleMode: "logit_oscillator", ...bad }),
				).success,
			).toBe(false);
			const direct = planV3Intelligent(
				makeInput(),
				makeConfig({ cycleMode: "logit_oscillator", ...bad }),
			);
			expect(direct.status).toBe("blocked");
			expect(direct.reason).toBe("invalid_input");
		}
		expect(
			planV3Intelligent(
				makeInput({ retiredSellShares: -1 }),
				makeConfig({ sellStrictTpCapGuard: true }),
			).detail,
		).toBe("retired_sell_shares");
		expect(
			planV3Intelligent(
				makeInput({ retiredSellCostUsdc: Number.NaN }),
				makeConfig({ sellStrictTpCapGuard: true }),
			).detail,
		).toBe("retired_sell_cost_usdc");
		expect(
			planV3Intelligent(
				makeInput({ lastSellAtMs: -1 }),
				makeConfig({ sellStrictTpCapGuard: true }),
			).detail,
		).toBe("last_sell_at_ms");
	});

	it("stays bit-identical when sellStrictTpCapGuard is omitted or false", () => {
		const inp = makeInput({
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 5,
						costUsdc: 2.5,
						lots: [{ shares: 5, costUsdc: 2.5 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 500,
			},
			externalFair: makeFair({ pStar: 0.44 }),
			retiredSellShares: 15,
			retiredSellCostUsdc: 100,
			lastSellAtMs: NOW_MS - 1_000,
			tokens: [
				{
					...makeInput().tokens[0]!,
					book: {
						bestBid: 0.42,
						bestBidShares: 100,
						bestAsk: 0.45,
						bestAskShares: 100,
						observedAtMs: NOW_MS - 200,
					},
				},
				{
					...makeInput().tokens[1]!,
					book: {
						bestBid: 0.46,
						bestBidShares: 100,
						bestAsk: 0.56,
						bestAskShares: 100,
						observedAtMs: NOW_MS - 200,
					},
				},
			],
		});
		const cfgOmitted = makeConfig({
			sellUnwindEnabled: true,
			adverseFreezeCents: 3,
		});
		const cfgFalse = makeConfig({
			sellUnwindEnabled: true,
			adverseFreezeCents: 3,
			sellStrictTpCapGuard: false,
			sellMinTpCents: 5,
			postSellCooldownMs: 120_000,
		});
		const pOmitted = planV3Intelligent(inp, cfgOmitted);
		const pFalse = planV3Intelligent(inp, cfgFalse);
		expect(pFalse).toEqual(pOmitted);
		expect(pOmitted.sellIntents).toHaveLength(1);
		expect(pOmitted.diagnostics.sellGuardReason).toBeUndefined();
		expect(pOmitted.diagnostics.postSellCooldownActive).toBeUndefined();
	});

	it("withholds SELL and cancels resting SELL on adverse_freeze or unknown FIFO basis", () => {
		const adverseInp = makeInput({
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 5,
						costUsdc: 2.5,
						lots: [{ shares: 5, costUsdc: 2.5 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 500,
			},
			externalFair: makeFair({ pStar: 0.44 }),
			ownOrders: [
				{
					orderId: "resting-sell-a",
					tokenId: TOKEN_A,
					level: 0,
					limitPrice: 0.55,
					shares: 5,
					side: "SELL",
				},
			],
		});
		const adversePlan = planV3Intelligent(
			adverseInp,
			makeConfig({
				sellUnwindEnabled: true,
				adverseFreezeCents: 3,
				sellStrictTpCapGuard: true,
			}),
		);
		expect(adversePlan.sellIntents).toHaveLength(0);
		expect(adversePlan.diagnostics.sellGuardReason).toBe("adverse_freeze_hold");
		expect(adversePlan.cancels).toContainEqual({
			orderId: "resting-sell-a",
			tokenId: TOKEN_A,
			level: 0,
			reason: "adverse_freeze",
		});

		const unknownLotsInp = makeInput({
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 5,
						costUsdc: 2.5,
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 500,
			},
			externalFair: makeFair({ pStar: 0.52 }),
		});
		const unknownPlan = planV3Intelligent(
			unknownLotsInp,
			makeConfig({
				sellUnwindEnabled: true,
				adverseFreezeCents: 0,
				sellStrictTpCapGuard: true,
			}),
		);
		expect(unknownPlan.sellIntents).toHaveLength(0);
		expect(unknownPlan.diagnostics.sellGuardReason).toBe("basis_unknown");
	});

	it("enforces pair-first hold when lightLegBestBid + basis <= pairSum and strict TP floor above it", () => {
		const baseHoldings = {
			holdings: [
				{
					tokenId: TOKEN_A,
					shares: 5,
					costUsdc: 2.5,
					lots: [{ shares: 5, costUsdc: 2.5 }],
				},
			],
			foreignExposure: [],
			observedAtMs: NOW_MS - 500,
		};
		const makeBooks = (bidB: number, askA: number, tickSize = 0.01) =>
			makeInput(
				{
					account: baseHoldings,
					externalFair: makeFair({ pStar: 0.5 }),
					tokens: [
						{
							...makeInput({}, tickSize).tokens[0]!,
							book: {
								bestBid: 0.48,
								bestBidShares: 100,
								bestAsk: askA,
								bestAskShares: 100,
								observedAtMs: NOW_MS - 200,
							},
						},
						{
							...makeInput({}, tickSize).tokens[1]!,
							book: {
								bestBid: bidB,
								bestBidShares: 100,
								bestAsk: 0.55,
								bestAskShares: 100,
								observedAtMs: NOW_MS - 200,
							},
						},
					],
				},
				tickSize,
			);
		const cfg = makeConfig({
			pairSum: 0.98,
			sellUnwindEnabled: true,
			sellStrictTpCapGuard: true,
			sellMinTpCents: 2,
		});

		// 0.48 + 0.50 = 0.98 <= 0.98 -> pair-first hold, light leg hedge BUY stays active.
		const heldPair = planV3Intelligent(makeBooks(0.48, 0.52), cfg);
		expect(heldPair.sellIntents).toHaveLength(0);
		expect(heldPair.diagnostics.sellGuardReason).toBe("pair_first_hold");
		expect(heldPair.quotes.map((q) => q.tokenId)).toContain(TOKEN_B);

		// 0.49 + 0.50 = 0.99 > 0.98 -> strict TP SELL emitted at >= 0.52 (default 2c over 0.50 basis).
		const tpSell = planV3Intelligent(makeBooks(0.49, 0.51), cfg);
		expect(tpSell.sellIntents).toHaveLength(1);
		expect(tpSell.sellIntents[0]?.limitPrice).toBeGreaterThanOrEqual(0.52);
		expect(tpSell.diagnostics.sellGuardReason).toBe("strict_tp_sell");
		expect(tpSell.diagnostics.sellTpFloorPrice).toBeCloseTo(0.52, 6);
		expect(tpSell.quotes.map((q) => q.tokenId)).not.toContain(TOKEN_A);

		// SAME_RULE_NO_CHURN: resting emitted SELL never trips staleOwnedV3Bids.
		const emitted = tpSell.sellIntents[0]!;
		expect(
			staleOwnedV3Bids(
				{
					...makeBooks(0.49, 0.51),
					ownOrders: [
						{
							orderId: "s1",
							tokenId: emitted.tokenId,
							level: emitted.level,
							limitPrice: emitted.limitPrice,
							shares: emitted.shares,
							side: "SELL",
						},
					],
				},
				cfg,
			),
		).toEqual([]);

		// Custom 0c and 5c floors.
		expect(
			planV3Intelligent(makeBooks(0.49, 0.5), { ...cfg, sellMinTpCents: 0 })
				.sellIntents[0]?.limitPrice,
		).toBeGreaterThanOrEqual(0.5);
		expect(
			planV3Intelligent(makeBooks(0.49, 0.51), { ...cfg, sellMinTpCents: 5 })
				.sellIntents[0]?.limitPrice,
		).toBeGreaterThanOrEqual(0.55);

		// TP floor exceeding grid (> 1 - tick) withholds SELL cleanly.
		const highBasisInp = makeInput({
			account: {
				holdings: [
					{
						tokenId: TOKEN_A,
						shares: 5,
						costUsdc: 4.85,
						lots: [{ shares: 5, costUsdc: 4.85 }],
					},
				],
				foreignExposure: [],
				observedAtMs: NOW_MS - 500,
			},
			externalFair: makeFair({ pStar: 0.96 }),
			tokens: [
				{
					...makeInput().tokens[0]!,
					book: {
						bestBid: 0.94,
						bestBidShares: 100,
						bestAsk: 0.97,
						bestAskShares: 100,
						observedAtMs: NOW_MS - 200,
					},
				},
				{
					...makeInput().tokens[1]!,
					book: {
						bestBid: 0.03,
						bestBidShares: 100,
						bestAsk: 0.06,
						bestAskShares: 100,
						observedAtMs: NOW_MS - 200,
					},
				},
			],
		});
		const exceeds = planV3Intelligent(highBasisInp, {
			...cfg,
			sellMinTpCents: 5,
		});
		expect(exceeds.sellIntents).toHaveLength(0);
		expect(exceeds.diagnostics.sellGuardReason).toBe("tp_floor_exceeds_grid");

		// Gate 5 parity at scale=100 (0.01) and scale=1000 (0.001):
		// exact-cent, sub-cent heavyEntryBasis, TOKEN_B symmetry, tp_floor_exceeds_grid, and SAME_RULE_NO_CHURN.
		const p100 = planV3Intelligent(makeBooks(0.49, 0.51, 0.01), cfg);
		const p1000 = planV3Intelligent(makeBooks(0.49, 0.51, 0.001), cfg);
		expect(p100.sellIntents[0]?.limitPrice).toBe(
			p1000.sellIntents[0]?.limitPrice,
		);
		expect(p100.diagnostics.sellGuardReason).toBe(
			p1000.diagnostics.sellGuardReason,
		);

		const makeSubCentInput = (
			heavyToken: string,
			heavyBasis: number,
			bid: number,
			ask: number,
			tickSize: number,
			pStarA: number,
		) => {
			const isA = heavyToken === TOKEN_A;
			return makeInput({
				externalFair: makeFair({ pStar: pStarA }),
				account: {
					holdings: [
						{
							tokenId: heavyToken,
							shares: 10,
							costUsdc: 10 * heavyBasis,
							lots: [{ shares: 10, costUsdc: 10 * heavyBasis }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW_MS - 500,
				},
				tokens: [
					{
						...makeInput().tokens[0]!,
						metadata: { ...makeInput().tokens[0]!.metadata!, tickSize },
						book: {
							bestBid: isA ? bid : Number((1 - ask).toFixed(4)),
							bestBidShares: 100,
							bestAsk: isA ? ask : Number((1 - bid).toFixed(4)),
							bestAskShares: 100,
							observedAtMs: NOW_MS - 200,
						},
					},
					{
						...makeInput().tokens[1]!,
						metadata: { ...makeInput().tokens[1]!.metadata!, tickSize },
						book: {
							bestBid: isA ? Number((1 - ask).toFixed(4)) : bid,
							bestBidShares: 100,
							bestAsk: isA ? Number((1 - bid).toFixed(4)) : ask,
							bestAskShares: 100,
							observedAtMs: NOW_MS - 200,
						},
					},
				],
			});
		};

		// Sub-cent basis 0.503 + 2¢ TP = 0.523 -> ceil to 0.53 at scale=100, exact 0.523 at scale=1000.
		const subA100 = makeSubCentInput(TOKEN_A, 0.503, 0.49, 0.51, 0.01, 0.5);
		const subA1000 = makeSubCentInput(TOKEN_A, 0.503, 0.49, 0.51, 0.001, 0.5);
		const subAPlan100 = planV3Intelligent(subA100, cfg);
		const subAPlan1000 = planV3Intelligent(subA1000, cfg);
		expect(subAPlan100.sellIntents[0]?.limitPrice).toBe(0.53);
		expect(subAPlan1000.sellIntents[0]?.limitPrice).toBe(0.523);
		expect(
			staleOwnedV3Bids(
				{
					...subA100,
					ownOrders: [
						{
							orderId: "s-sub-100",
							tokenId: TOKEN_A,
							level: 0,
							limitPrice: 0.53,
							shares: subAPlan100.sellIntents[0]!.shares,
							side: "SELL",
						},
					],
				},
				cfg,
			),
		).toEqual([]);
		expect(
			staleOwnedV3Bids(
				{
					...subA1000,
					ownOrders: [
						{
							orderId: "s-sub-1000",
							tokenId: TOKEN_A,
							level: 0,
							limitPrice: 0.523,
							shares: subAPlan1000.sellIntents[0]!.shares,
							side: "SELL",
						},
					],
				},
				cfg,
			),
		).toEqual([]);

		// TOKEN_B heavy symmetry at both scales.
		const subB100 = makeSubCentInput(TOKEN_B, 0.503, 0.49, 0.51, 0.01, 0.5);
		const subB1000 = makeSubCentInput(TOKEN_B, 0.503, 0.49, 0.51, 0.001, 0.5);
		expect(planV3Intelligent(subB100, cfg).sellIntents[0]?.limitPrice).toBe(
			0.53,
		);
		expect(planV3Intelligent(subB1000, cfg).sellIntents[0]?.limitPrice).toBe(
			0.523,
		);
		expect(planV3Intelligent(subB100, cfg).sellIntents[0]?.tokenId).toBe(
			TOKEN_B,
		);
		expect(planV3Intelligent(subB1000, cfg).sellIntents[0]?.tokenId).toBe(
			TOKEN_B,
		);

		// Grid ceiling: 0.975 + 2¢ = 0.995 -> exceeds 0.99 grid at scale=100, valid 0.995 at scale=1000.
		const grid100 = planV3Intelligent(
			makeSubCentInput(TOKEN_A, 0.975, 0.96, 0.98, 0.01, 0.97),
			cfg,
		);
		const grid1000 = planV3Intelligent(
			makeSubCentInput(TOKEN_A, 0.975, 0.96, 0.98, 0.001, 0.97),
			cfg,
		);
		expect(grid100.sellIntents).toHaveLength(0);
		expect(grid100.diagnostics.sellGuardReason).toBe("tp_floor_exceeds_grid");
		expect(grid1000.sellIntents[0]?.limitPrice).toBe(0.995);
		expect(grid1000.diagnostics.sellGuardReason).toBe("strict_tp_sell");
	});

	it("preserves cumulative caps (shares + cost) and enforces flat-state post_sell_cooldown", () => {
		const cfg = makeConfig({
			inventoryCapShares: 15,
			marketCapUsd: 6,
			maxUnhedgedCostUsd: 5,
			sizeShares: 5,
			sellUnwindEnabled: true,
			sellStrictTpCapGuard: true,
			postSellCooldownMs: 120_000,
		});

		// Flat-state cumulative retiredSellShares blocks opening BUY via inventory_cap.
		const capByShares = planV3Intelligent(
			makeInput({ retiredSellShares: 12, retiredSellCostUsdc: 0 }),
			cfg,
		);
		expect(capByShares.status).toBe("refused");
		expect(capByShares.reason).toBe("inventory_cap");

		// Flat-state cumulative retiredSellCostUsdc blocks opening BUY via maxUnhedgedCostUsd/marketCapUsd.
		const capByCost = planV3Intelligent(
			makeInput({ retiredSellShares: 0, retiredSellCostUsdc: 4 }),
			cfg,
		);
		expect(capByCost.status).toBe("refused");
		expect(["inventory_cap", "market_cap"]).toContain(capByCost.reason);

		// Heavy state with retiredSellCostUsdc still permits light-leg hedge under 2 * marketCapUsd.
		const heavyWithRetired = planV3Intelligent(
			makeInput({
				retiredSellShares: 0,
				retiredSellCostUsdc: 4,
				account: {
					holdings: [
						{
							tokenId: TOKEN_A,
							shares: 5,
							costUsdc: 2.4,
							lots: [{ shares: 5, costUsdc: 2.4 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW_MS - 500,
				},
			}),
			{ ...cfg, maxUnhedgedCostUsd: 10 },
		);
		expect(heavyWithRetired.quotes.map((q) => q.tokenId)).toEqual([TOKEN_B]);

		// Flat-state post_sell_cooldown refuses new BUYs and cancels resting opening BUYs.
		const flatCooldown = planV3Intelligent(
			makeInput({
				retiredSellShares: 5,
				retiredSellCostUsdc: 2.4,
				lastSellAtMs: NOW_MS - 30_000,
				ownOrders: [
					{
						orderId: "open-buy-a",
						tokenId: TOKEN_A,
						level: 0,
						limitPrice: 0.45,
						shares: 5,
						side: "BUY",
					},
				],
			}),
			{ ...cfg, marketCapUsd: 60, maxUnhedgedCostUsd: 20 },
		);
		expect(flatCooldown.status).toBe("refused");
		expect(flatCooldown.reason).toBe("post_sell_cooldown");
		expect(flatCooldown.diagnostics.postSellCooldownActive).toBe(true);
		expect(flatCooldown.cancels).toContainEqual({
			orderId: "open-buy-a",
			tokenId: TOKEN_A,
			level: 0,
			reason: "post_sell_cooldown",
		});

		// Once cooldown elapses, flat opening resumes cleanly.
		const afterCooldown = planV3Intelligent(
			makeInput({
				retiredSellShares: 5,
				retiredSellCostUsdc: 2.4,
				lastSellAtMs: NOW_MS - 120_000,
			}),
			{ ...cfg, marketCapUsd: 60, maxUnhedgedCostUsdc: 20 },
		);
		expect(afterCooldown.status).toBe("quoted");
		expect(afterCooldown.reason).toBe("quoted_v3_normal");
		expect(afterCooldown.diagnostics.postSellCooldownActive).toBe(false);
	});

	it("computes FIFO BUY retired cost (never proceeds), hydrates flat ledger rows across restarts, and ignores flat foreign SELL rows", async () => {
		const facts: MarketMakerMarketFacts = {
			conditionId: CONDITION_ID,
			tokens: makeInput().tokens,
			game: makeInput().game,
			externalFair: makeFair(),
		};
		const baseAssignment = {
			assignmentId: "asgn-strict-guard",
			billingAccountId: "acct-strict-guard",
			createdByUserId: "user-strict-guard",
			conditionId: CONDITION_ID,
			tokens: [
				{ tokenId: TOKEN_A, outcome: "Yes" },
				{ tokenId: TOKEN_B, outcome: "No" },
			],
		};
		// 1. Unrecorded in-session SELL uses FIFO BUY cost basis ($4.00, NOT $6.00 proceeds or $0 provisional).
		const heldBuyRows = [
			{
				target_id: "tgt-strict",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: TOKEN_A,
				executed_shares: 10,
				executed_usdc: 4.0,
				open_orders: 0,
				lots: [
					{
						shares: 10,
						costUsdc: 4.0,
						atMs: NOW_MS - 60_000,
						clientOrderId: "buy-1",
					},
				],
			},
		];
		const rtOn = createMarketMakerRuntime({
			assignment: {
				...baseAssignment,
				config: makeConfig({
					inventoryCapShares: 15,
					marketCapUsd: 6,
					maxUnhedgedCostUsd: 5,
					sizeShares: 5,
					sellUnwindEnabled: true,
					sellStrictTpCapGuard: true,
					postSellCooldownMs: 120_000,
				}),
			},
			targetId: "tgt-strict",
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: MARKET_MAKER_V3_PLANNER_DIGEST,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => heldBuyRows,
			now: () => NOW_MS,
		});
		await rtOn.refreshAccount();
		const decProceeds = await rtOn.decide({
			nowMs: NOW_MS,
			correlationId: "corr-proceeds",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "sell-tp",
					tokenId: TOKEN_A,
					shares: 10,
					costUsdc: 6.0, // proceeds, must NOT be used as retiredSellCostUsdc
					observedAtMs: NOW_MS - 180_000,
					recordedAtMs: null,
					side: "SELL",
				},
			],
		});
		const diagProceeds = (
			decProceeds.record.plan as { diagnostics: Record<string, unknown> }
		).diagnostics;
		expect(diagProceeds.retiredSellShares).toBeCloseTo(10, 9);
		expect(diagProceeds.retiredSellCostUsdc).toBeCloseTo(4.0, 9);
		expect(decProceeds.status).toBe("skipped");
		expect(decProceeds.reason).toBe("inventory_cap");

		const decProvisional = await rtOn.decide({
			nowMs: NOW_MS,
			correlationId: "corr-provisional",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "sell-prov",
					tokenId: TOKEN_A,
					shares: 10,
					costUsdc: 0, // provisional limit-less SELL receipt
					observedAtMs: NOW_MS - 180_000,
					recordedAtMs: null,
					side: "SELL",
				},
			],
		});
		const diagProvisional = (
			decProvisional.record.plan as { diagnostics: Record<string, unknown> }
		).diagnostics;
		expect(diagProvisional.retiredSellShares).toBeCloseTo(10, 9);
		expect(diagProvisional.retiredSellCostUsdc).toBeCloseTo(4.0, 9);

		// 2. Restart / fresh runtime with ownFills: [] hydrates flat ledger retirement row
		//    and dedupes if the same clientOrderId reappears in ownFills.
		const hydratedRt = createMarketMakerRuntime({
			assignment: {
				...baseAssignment,
				config: makeConfig({
					inventoryCapShares: 50,
					marketCapUsd: 60,
					maxUnhedgedCostUsd: 20,
					sizeShares: 5,
					sellUnwindEnabled: true,
					sellStrictTpCapGuard: true,
					postSellCooldownMs: 120_000,
				}),
			},
			targetId: "tgt-strict",
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: MARKET_MAKER_V3_PLANNER_DIGEST,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [
				{
					target_id: "tgt-strict",
					algorithm_id: "poly.market-maker.two-sided",
					token_id: TOKEN_A,
					executed_shares: 0,
					executed_usdc: 0,
					open_orders: 0,
					applied_sell_client_order_ids: ["sell-ledger-1"],
					retired_sell_shares: 5,
					retired_sell_cost_usdc: 2.1,
					last_sell_at_ms: NOW_MS - 10_000,
				},
				// Flat foreign post-SELL row must NOT trigger foreign_position.
				{
					target_id: "tgt-foreign",
					algorithm_id: "poly.late-settle",
					token_id: TOKEN_B,
					executed_shares: 0,
					executed_usdc: 0,
					open_orders: 0,
					retired_sell_shares: 10,
					retired_sell_cost_usdc: 5.0,
					last_sell_at_ms: NOW_MS - 5_000,
				},
			],
			now: () => NOW_MS,
		});
		await hydratedRt.refreshAccount();
		const decHydrated = await hydratedRt.decide({
			nowMs: NOW_MS,
			correlationId: "corr-hydrated",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "sell-ledger-1",
					tokenId: TOKEN_A,
					shares: 5,
					costUsdc: 2.75,
					observedAtMs: NOW_MS - 10_000,
					recordedAtMs: null,
					side: "SELL",
				},
			],
		});
		const diagHydrated = (
			decHydrated.record.plan as { diagnostics: Record<string, unknown> }
		).diagnostics;
		expect(decHydrated.status).toBe("skipped");
		expect(decHydrated.reason).toBe("post_sell_cooldown");
		expect(diagHydrated.retiredSellShares).toBeCloseTo(5, 9);
		expect(diagHydrated.retiredSellCostUsdc).toBeCloseTo(2.1, 9);

		// 3. Off-mode runtime ignores SELL ownFills completely (ABSENT_IS_OLD).
		const rtOff = createMarketMakerRuntime({
			assignment: {
				...baseAssignment,
				config: makeConfig({
					sellUnwindEnabled: true,
				}),
			},
			targetId: "tgt-strict",
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: MARKET_MAKER_V3_PLANNER_DIGEST,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			now: () => NOW_MS,
		});
		await rtOff.refreshAccount();
		const decOff = await rtOff.decide({
			nowMs: NOW_MS,
			correlationId: "corr-off",
			trigger: { reason: "book_change", observedAtMs: NOW_MS },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "sell-1",
					tokenId: TOKEN_A,
					shares: 5,
					costUsdc: 2.75,
					observedAtMs: NOW_MS - 10_000,
					recordedAtMs: NOW_MS - 9_000,
					side: "SELL",
				},
			],
		});
		expect(decOff.status).toBe("ready");
		expect(decOff.reason).toBe("quoted_v3_normal");
	});
});
