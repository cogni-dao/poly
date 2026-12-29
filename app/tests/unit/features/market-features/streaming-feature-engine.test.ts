// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `createStreamingFeatureEngine`, live `facts-feed.ts` seam,
 * replay `catalog-replay-lib.ts` seam, static purity invariants, and
 * 20k-frame bounded-memory execution (story.5071 / task.1791071413).
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import {
	createMarketMakerFactsFeed,
	createRewardsFactsFeed,
	type MarketMakerBookSource,
	type MarketMakerBookUpdate,
	type MarketMakerTradeUpdate,
	marketMakerAssignment,
} from "@/features/algorithms/market-maker/runtime";
import {
	createStreamingFeatureEngine,
	type StreamingBookObservation,
} from "@/features/market-features";
import { EVENT_NAMES } from "@/shared/observability/events";
import { createCatalogStreamingFeatureTracker } from "../../../../../scripts/quant/catalog-replay-lib";

const SILENT_LOGGER = {
	debug() {},
	info() {},
	warn() {},
	error() {},
	child() {
		return SILENT_LOGGER;
	},
};

function makeBook(
	tMs: number,
	bid: number,
	bidSize: number,
	ask: number,
	askSize: number,
	extra: Partial<StreamingBookObservation> = {},
): StreamingBookObservation {
	return {
		observedAtMs: tMs,
		bestBid: bid,
		bestBidShares: bidSize,
		bestAsk: ask,
		bestAskShares: askSize,
		...extra,
	};
}

describe("StreamingFeatureEngine (story.5071 / task.1791071413)", () => {
	it("contains zero I/O, Date.now(), Math.random(), or node:* imports", () => {
		const enginePath = path.resolve(
			"src/features/market-features/streaming-feature-engine.ts",
		);
		const src = readFileSync(enginePath, "utf8");
		// Strip comments so invariant descriptions do not trigger false positives.
		const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		expect(code).not.toMatch(/\bDate\.now\s*\(/);
		expect(code).not.toMatch(/\bMath\.random\s*\(/);
		expect(code).not.toMatch(/from\s+["']node:/);
		expect(code).not.toMatch(/\bfetch\s*\(/);
		expect(code).not.toMatch(/\bconsole\./);
		expect(code).not.toMatch(/\bperformance\.now\s*\(/);
	});

	it("computes Tier 1..4 indicators accurately and fails closed when optional inputs are absent", () => {
		const baseMs = 1_700_000_000_000;
		const endDateMs = baseMs + 10 * 60_000;
		const engine = createStreamingFeatureEngine({
			endDateMs,
			warmupMinSamples: 3,
		});

		const s1 = engine.observeBook(
			makeBook(baseMs, 0.48, 30, 0.52, 10, {
				bidDepthWithin2c: 50,
				askDepthWithin2c: null,
			}),
		);
		expect(s1.mid).toBeCloseTo(0.5, 12);
		expect(s1.spreadCents).toBeCloseTo(4, 12);
		// Stoikov microPrice = (0.48*10 + 0.52*30) / 40 = 0.51
		expect(s1.microPrice).toBeCloseTo(0.51, 12);
		expect(s1.obiL1).toBeCloseTo(0.5, 12);
		// Fail closed: never substitute L1 for L5 or compute imbalance without askDepthWithin2c
		expect(s1.obiL5).toBeNull();
		expect(s1.obiL5Levels).toBeNull();
		expect(s1.bidDepthWithin2c).toBe(50);
		expect(s1.askDepthWithin2c).toBeNull();
		expect(s1.depthImbalance2c).toBeNull();
		expect(s1.lastTradePrice).toBeNull();
		expect(s1.warmedUp).toBe(false);
		expect(s1.pinGamma).toBeCloseTo((0.5 * 0.5) / Math.sqrt(10), 10);

		const s2 = engine.observeBook(
			makeBook(baseMs + 500, 0.49, 25, 0.52, 10, {
				bidDepthWithin2c: 60,
				askDepthWithin2c: 20,
				topBids: [
					{ price: 0.49, size: 25 },
					{ price: 0.48, size: 35 },
				],
				topAsks: [
					{ price: 0.52, size: 10 },
					{ price: 0.53, size: 10 },
					{ price: 0.54, size: 10 },
				],
			}),
		);
		expect(s2.depthImbalance2c).toBeCloseTo((60 - 20) / 80, 12);
		expect(s2.obiL5).toBeCloseTo((60 - 30) / 90, 12);
		expect(s2.obiL5Levels).toBe(2);
		// OFI: bestBid moved up 0.48->0.49 => eBid = +25; bestAsk unchanged 0.52->0.52 => eAsk = 0
		expect(s2.ofi1s).toBeCloseTo(25, 12);
		expect(s2.warmedUp).toBe(false);

		const s3 = engine.observeBook(makeBook(baseMs + 1_200, 0.5, 40, 0.52, 10));
		expect(s3.warmedUp).toBe(true);
		expect(s3.sampleCount).toBe(3);
		expect(s3.spanMs).toBe(1_200);
		expect(s3.logitReturn1s).not.toBeNull();
		expect(s3.logitReturn5s).toBeNull();
		expect(s3.rv).toBeGreaterThan(0);
		expect(s3.bv).toBeGreaterThan(0);
		expect(s3.jumpRatio).toBeGreaterThanOrEqual(0);
		expect(s3.jumpRatio).toBeLessThanOrEqual(1);
		expect(s3.efficiencyRatio).toBeCloseTo(1, 10);
		expect(s3.hawkesLambda).toBeGreaterThan(0.05);

		// External fair basis
		engine.observeExternalFair({ observedAtMs: baseMs + 1_100, pStar: 0.54 });
		const withFair = engine.snapshot(baseMs + 1_300);
		expect(withFair.externalFairBasisCents).toBeCloseTo(
			(0.54 - 0.51) * 100,
			10,
		);
		expect(withFair.externalFairAgeMs).toBe(200);

		// Expired endDateMs -> pinGamma strictly null
		engine.setEndDateMs(baseMs + 1_000);
		expect(engine.snapshot(baseMs + 1_300).pinGamma).toBeNull();
		engine.setEndDateMs(null);
		expect(engine.snapshot(baseMs + 1_300).pinGamma).toBeNull();
	});

	it("computes exact pi/2 BNS bipower variation, varianceRatio5, zDislocation, and Page CUSUM", () => {
		const baseMs = 1_700_000_000_000;
		const engine = createStreamingFeatureEngine({ warmupMinSamples: 5 });
		const mids = [
			0.5, 0.51, 0.505, 0.52, 0.51, 0.53, 0.515, 0.54, 0.52, 0.55, 0.53, 0.65,
		];
		const logits = mids.map((m) => Math.log(m / (1 - m)));
		const rets: number[] = [];
		for (let i = 1; i < logits.length; i++) {
			rets.push((logits[i] as number) - (logits[i - 1] as number));
		}
		const expectedRv = rets.reduce((acc, r) => acc + r * r, 0);
		let expectedBvSum = 0;
		for (let i = 1; i < rets.length; i++) {
			expectedBvSum +=
				Math.abs(rets[i] as number) * Math.abs(rets[i - 1] as number);
		}
		const expectedBv = (Math.PI / 2) * expectedBvSum;

		let snap = engine.snapshot(baseMs);
		for (let i = 0; i < mids.length; i++) {
			const m = mids[i] as number;
			snap = engine.observeBook(
				makeBook(baseMs + i * 1_000, m - 0.01, 10, m + 0.01, 10),
			);
		}
		expect(snap.rv).toBeCloseTo(expectedRv, 12);
		expect(snap.bv).toBeCloseTo(expectedBv, 12);
		expect(snap.varianceRatio5).not.toBeNull();
		expect(snap.zDislocation).not.toBeNull();
		expect(snap.cusumUp).toBeGreaterThan(0);
	});

	it("preserves exact 50/50 prefix invariance (zero lookahead)", () => {
		const baseMs = 1_700_000_000_000;
		const frames: StreamingBookObservation[] = [];
		for (let i = 0; i < 40; i++) {
			const m = 0.45 + 0.002 * i + (i % 3 === 0 ? 0.01 : -0.005);
			frames.push(
				makeBook(baseMs + i * 500, m - 0.01, 10 + i, m + 0.01, 15 + (i % 5), {
					bidDepthWithin2c: 40 + i,
					askDepthWithin2c: 30 + (i % 7),
					topBids: [{ price: m - 0.01, size: 10 + i }],
					topAsks: [{ price: m + 0.01, size: 15 + (i % 5) }],
				}),
			);
		}
		const prefix = createStreamingFeatureEngine({
			endDateMs: baseMs + 300_000,
		});
		const full = createStreamingFeatureEngine({ endDateMs: baseMs + 300_000 });
		let prefixSnap = prefix.snapshot(baseMs);
		let fullMidSnap = full.snapshot(baseMs);
		for (let i = 0; i < frames.length; i++) {
			const f = frames[i] as StreamingBookObservation;
			if (i <= 19) prefixSnap = prefix.observeBook(f);
			const s = full.observeBook(f);
			if (i === 19) fullMidSnap = s;
		}
		expect(fullMidSnap).toStrictEqual(prefixSnap);
	});

	it("fails closed on null/crossed books, backward clock jumps, and invalid trades", () => {
		const baseMs = 1_700_000_000_000;
		const engine = createStreamingFeatureEngine({ warmupMinSamples: 2 });

		engine.observeBook(makeBook(baseMs, 0.49, 10, 0.51, 10));
		engine.observeBook(makeBook(baseMs + 1_000, 0.5, 10, 0.52, 10));
		expect(engine.snapshot(baseMs + 1_000).warmedUp).toBe(true);

		// Invalid trades are silently ignored fail-closed.
		engine.observeTrade({
			observedAtMs: baseMs + 1_100,
			price: 0,
			size: 5,
			side: "BUY",
		});
		engine.observeTrade({
			observedAtMs: baseMs + 1_100,
			price: 1,
			size: 5,
			side: "BUY",
		});
		engine.observeTrade({
			observedAtMs: baseMs + 1_100,
			price: Number.NaN,
			size: 5,
			side: "BUY",
		});
		engine.observeTrade({
			observedAtMs: baseMs + 1_100,
			price: 0.5,
			size: 0,
			side: "BUY",
		});
		engine.observeTrade({
			observedAtMs: 0,
			price: 0.5,
			size: 5,
			side: "SELL",
		});
		expect(engine.snapshot(baseMs + 1_100).lastTradePrice).toBeNull();

		// Valid trade accepted; older trade ignored.
		engine.observeTrade({
			observedAtMs: baseMs + 1_200,
			price: 0.51,
			size: 12,
			side: "BUY",
		});
		engine.observeTrade({
			observedAtMs: baseMs + 1_150,
			price: 0.48,
			size: 99,
			side: "SELL",
		});
		const afterTrade = engine.snapshot(baseMs + 1_500);
		expect(afterTrade.lastTradePrice).toBe(0.51);
		expect(afterTrade.lastTradeSide).toBe("BUY");
		expect(afterTrade.lastTradeSize).toBe(12);
		expect(afterTrade.lastTradeAgeMs).toBe(300);

		// Backward book clock jump resets book state cleanly.
		const steppedBack = engine.observeBook(
			makeBook(baseMs + 500, 0.48, 10, 0.5, 10),
		);
		expect(steppedBack.sampleCount).toBe(1);
		expect(steppedBack.warmedUp).toBe(false);
		expect(steppedBack.cusumUp).toBe(0);
		expect(steppedBack.cusumDown).toBe(0);

		// Crossed / null book resets book state fail-closed.
		const crossed = engine.observeBook(
			makeBook(baseMs + 600, 0.55, 10, 0.5, 10),
		);
		expect(crossed.mid).toBeNull();
		expect(crossed.warmedUp).toBe(false);
		expect(crossed.sampleCount).toBe(0);
	});

	it("stays bounded in memory and fast across 20,000 sequential frames", () => {
		const baseMs = 1_700_000_000_000;
		const engine = createStreamingFeatureEngine({
			endDateMs: baseMs + 86_400_000,
		});
		let snap = engine.snapshot(baseMs);
		for (let i = 0; i < 20_000; i++) {
			const wave = 0.5 + 0.08 * Math.sin(i * 0.01);
			snap = engine.observeBook(
				makeBook(baseMs + i * 250, wave - 0.01, 20, wave + 0.01, 25, {
					bidDepthWithin2c: 50,
					askDepthWithin2c: 45,
				}),
			);
		}
		expect(snap.sampleCount).toBe(20_000);
		expect(snap.warmedUp).toBe(true);
		expect(snap.logitReturn60m).not.toBeNull();
		expect(snap.rv).not.toBeNull();
	});

	it("produces bit-exact parity between live facts-feed.ts and replay catalog-replay-lib.ts", () => {
		const TOKEN_A = "tok-yes";
		const TOKEN_B = "tok-no";
		const baseMs = 1_700_000_000_000;
		let wallMs = baseMs;
		let bookListener: ((u: MarketMakerBookUpdate) => void) | null = null;
		let tradeListener: ((t: MarketMakerTradeUpdate) => void) | null = null;

		const books: MarketMakerBookSource = {
			subscribe(_ids, cb) {
				bookListener = cb;
				return () => {
					bookListener = null;
				};
			},
			subscribeTrades(_ids, cb) {
				tradeListener = cb;
				return () => {
					tradeListener = null;
				};
			},
		};

		const assignment = marketMakerAssignment(
			{
				lane: "parity-test",
				billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
				createdByUserId: "22222222-2222-4222-8222-222222222222",
				venue: "paper",
				market: { kind: "first_live_nba_moneyline" },
				config: DEFAULT_MARKET_MAKER_CONFIG,
			},
			`0x${"11".repeat(32)}`,
			[
				{ tokenId: TOKEN_A, outcome: "Yes" },
				{ tokenId: TOKEN_B, outcome: "No" },
			],
		);

		const feed = createMarketMakerFactsFeed({
			assignment,
			books,
			readMetadata: async () => null,
			readGame: async () => null,
			wallNow: () => wallMs,
			logger: SILENT_LOGGER,
			setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
			clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
		});
		const replay = createCatalogStreamingFeatureTracker();

		// Replay-shaped updates: bidDepthWithin2c present; askDepthWithin2c/topBids/topAsks absent.
		const steps = [
			{ t: baseMs, bb: 0.48, bs: 20, ba: 0.52, as: 15, d2: 55 },
			{ t: baseMs + 400, bb: 0.49, bs: 25, ba: 0.52, as: 12, d2: 60 },
			{ t: baseMs + 1_100, bb: 0.5, bs: 30, ba: 0.53, as: 18, d2: 70 },
			{ t: baseMs + 2_200, bb: 0.51, bs: 18, ba: 0.53, as: 22, d2: 45 },
			{ t: baseMs + 3_500, bb: 0.5, bs: 24, ba: 0.52, as: 20, d2: 50 },
		];
		for (const step of steps) {
			wallMs = step.t;
			bookListener?.({
				tokenId: TOKEN_A,
				book: {
					bestBid: step.bb,
					bestBidShares: step.bs,
					bestAsk: step.ba,
					bestAskShares: step.as,
					observedAtMs: step.t,
				},
				unavailableReason: null,
				tickSize: 0.01,
				bidDepthWithin2c: step.d2,
				askDepthWithin2c: null,
				topBids: null,
				topAsks: null,
				observedAtMs: step.t,
			});
			replay.observeBook(
				TOKEN_A,
				{
					observedAtMs: step.t,
					bestBid: step.bb,
					bestBidShares: step.bs,
					bestAsk: step.ba,
					bestAskShares: step.as,
					bidDepthWithin2c: step.d2,
					askDepthWithin2c: null,
					topBids: null,
					topAsks: null,
				},
				step.t,
			);
		}
		wallMs = baseMs + 4_000;
		const liveSnap = feed.current()?.streamingFeatures?.[TOKEN_A];
		const replaySnap = replay.snapshot(TOKEN_A, wallMs);
		expect(liveSnap).toStrictEqual(replaySnap);
		expect(liveSnap?.obiL5).toBeNull();
		expect(liveSnap?.askDepthWithin2c).toBeNull();
		expect(liveSnap?.depthImbalance2c).toBeNull();
		expect(liveSnap?.lastTradePrice).toBeNull();

		// Confirm live trade wiring propagates through subscribeTrades.
		tradeListener?.({
			tokenId: TOKEN_A,
			price: 0.51,
			size: 7,
			side: "BUY",
			observedAtMs: baseMs + 3_900,
		});
		expect(feed.current()?.streamingFeatures?.[TOKEN_A]?.lastTradePrice).toBe(
			0.51,
		);
		feed.stop();
	});

	it("accumulates >512 high-rate OFI updates inside 30s without silent truncation", () => {
		const baseMs = 1_700_000_000_000;
		const engine = createStreamingFeatureEngine({ warmupMinSamples: 2 });
		// 600 updates spaced 40ms apart (24s total); every update increases bestBidShares by +1 => OFI = +1 per step.
		engine.observeBook(makeBook(baseMs, 0.49, 10, 0.51, 10));
		let lastSnap = engine.snapshot(baseMs);
		for (let i = 1; i <= 600; i++) {
			lastSnap = engine.observeBook(
				makeBook(baseMs + i * 40, 0.49, 10 + i, 0.51, 10),
			);
		}
		expect(lastSnap.ofi30s).toBeCloseTo(600, 9);
		expect(lastSnap.ofi5s).toBeGreaterThanOrEqual(125);
		expect(lastSnap.ofi5s).toBeLessThanOrEqual(128);
	});

	it("clears future trade/externalFair on backward book jump and masks future events in snapshot(nowMs)", () => {
		const baseMs = 1_700_000_000_000;
		const engine = createStreamingFeatureEngine({ warmupMinSamples: 2 });
		engine.observeBook(makeBook(baseMs + 1_000, 0.49, 10, 0.51, 10));
		engine.observeTrade({
			observedAtMs: baseMs + 2_000,
			price: 0.51,
			size: 10,
			side: "BUY",
		});
		engine.observeExternalFair({
			observedAtMs: baseMs + 2_000,
			pStar: 0.55,
		});

		// Causal masking: snapshot at t=1_500 must NOT expose t=2_000 trade or externalFair.
		const masked = engine.snapshot(baseMs + 1_500);
		expect(masked.lastTradePrice).toBeNull();
		expect(masked.lastTradeAgeMs).toBeNull();
		expect(masked.externalFairBasisCents).toBeNull();
		expect(masked.externalFairAgeMs).toBeNull();

		// Visible at t=2_000.
		const visible = engine.snapshot(baseMs + 2_000);
		expect(visible.lastTradePrice).toBe(0.51);
		expect(visible.externalFairBasisCents).toBeCloseTo(5, 10);

		// Backward book jump to t=500 clears future trade/externalFair and lets t=600 trade through.
		const stepped = engine.observeBook(
			makeBook(baseMs + 500, 0.48, 10, 0.5, 10),
		);
		expect(stepped.lastTradePrice).toBeNull();
		expect(stepped.externalFairBasisCents).toBeNull();

		engine.observeTrade({
			observedAtMs: baseMs + 600,
			price: 0.49,
			size: 4,
			side: "SELL",
		});
		const recovered = engine.snapshot(baseMs + 700);
		expect(recovered.lastTradePrice).toBe(0.49);
		expect(recovered.lastTradeSide).toBe("SELL");
		expect(recovered.lastTradeAgeMs).toBe(100);
	});

	it("wires createRewardsFactsFeed with StreamingFeatureEngine, subscribeTrades, and bounded telemetry", () => {
		const TOKEN_A = "rew-yes";
		const TOKEN_B = "rew-no";
		const baseMs = 1_700_000_000_000;
		let wallMs = baseMs;
		let bookListener: ((u: MarketMakerBookUpdate) => void) | null = null;
		let tradeListener: ((t: MarketMakerTradeUpdate) => void) | null = null;
		const logged: Array<Record<string, unknown>> = [];
		const logger = {
			debug() {},
			info(obj: Record<string, unknown>) {
				logged.push(obj);
			},
			warn() {},
			error() {},
			child() {
				return logger;
			},
		};
		const books: MarketMakerBookSource = {
			subscribe(_ids, cb) {
				bookListener = cb;
				return () => {
					bookListener = null;
				};
			},
			subscribeTrades(_ids, cb) {
				tradeListener = cb;
				return () => {
					tradeListener = null;
				};
			},
		};
		const assignment = marketMakerAssignment(
			{
				lane: "candidate-a",
				billingAccountId: "c424c617-a5d2-4653-b928-72944df5a147",
				createdByUserId: "22222222-2222-4222-8222-222222222222",
				venue: "paper",
				market: { kind: "first_live_nba_moneyline" },
				config: DEFAULT_MARKET_MAKER_CONFIG,
			},
			`0x${"22".repeat(32)}`,
			[
				{ tokenId: TOKEN_A, outcome: "Yes" },
				{ tokenId: TOKEN_B, outcome: "No" },
			],
		);
		const feed = createRewardsFactsFeed({
			assignment,
			rewardsMeta: { maxSpreadCents: 4, minSizeShares: 5 },
			endDateMs: baseMs + 3_600_000,
			books,
			readRestBookTop: async () => null,
			readMetadata: async () => null,
			now: () => wallMs,
			logger,
			lane: "candidate-a",
			mode: "paper",
			setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
			clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
		});
		for (let i = 0; i < 6; i++) {
			wallMs = baseMs + i * 500;
			bookListener?.({
				tokenId: TOKEN_A,
				book: {
					bestBid: 0.48,
					bestBidShares: 20 + i,
					bestAsk: 0.52,
					bestAskShares: 18,
					observedAtMs: wallMs,
				},
				unavailableReason: null,
				tickSize: 0.01,
				bidDepthWithin2c: 60,
				askDepthWithin2c: 40,
				topBids: [
					{ price: 0.48, size: 20 + i },
					{ price: 0.47, size: 40 },
				],
				topAsks: [
					{ price: 0.52, size: 18 },
					{ price: 0.53, size: 22 },
				],
				observedAtMs: wallMs,
			});
		}
		wallMs += 50;
		tradeListener?.({
			tokenId: TOKEN_A,
			price: 0.51,
			size: 9,
			side: "BUY",
			observedAtMs: wallMs,
		});
		const snap = feed.current()?.streamingFeatures?.[TOKEN_A];
		expect(snap?.warmedUp).toBe(true);
		expect(snap?.obiL5Levels).toBe(2);
		expect(snap?.askDepthWithin2c).toBe(40);
		expect(snap?.lastTradePrice).toBe(0.51);
		const featLogs = logged.filter(
			(e) => e.event === EVENT_NAMES.POLY_MARKET_MAKER_STREAMING_FEATURES,
		);
		expect(featLogs.length).toBe(3); // initial, warmed_up transition, first trade
		expect(featLogs.at(-1)).toMatchObject({
			feed_kind: "rewards",
			obi_l5_levels: 2,
			ask_depth_2c: 40,
			warmed_up: true,
			has_last_trade: true,
			last_trade_price: 0.51,
		});
		feed.stop();
	});
});
