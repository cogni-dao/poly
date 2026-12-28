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
} from "@/features/algorithms/market-maker/runtime";
import {
	MARKET_MAKER_PLANNER_DIGEST,
	MARKET_MAKER_REWARDS_PLANNER_DIGEST,
	MARKET_MAKER_V3_PLANNER_DIGEST,
	plannerDigestForPolicy,
} from "@/features/algorithms/market-maker/runtime/planner-digest";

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
			"0196285d1aef424d1488591d50930ba3e7d954a8",
		);
		const expectedV3Digest = computeFlatGitTreeSha1([
			path.join(ALGO_DIR, "market-maker/planner"),
			path.join(ALGO_DIR, "market-maker/v3-intelligent.ts"),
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
		expect(MARKET_MAKER_V3_REASONS).toHaveLength(6);
		expect(MARKET_MAKER_V3_REASON_CLASSES.external_fair_missing).toBe(
			"failure",
		);
		expect(MARKET_MAKER_V3_REASON_CLASSES.external_fair_stale).toBe("failure");
		expect(MARKET_MAKER_V3_REASON_CLASSES.adverse_freeze).toBe("expected_hold");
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

		// Reject v3-only keys when engineVersion !== "v3".
		for (const bad of [
			{ gamma: 0.5 },
			{ skewMaxLogit: 0.45 },
			{ maxFeedAgeMs: 1_000 },
			{ queueCostCents: 1 },
			{ adverseFreezeCents: 5 },
			{ sellUnwindEnabled: true },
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
});
