// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	classifyPricingRegimeFromSnapshot,
	classifyPricingRegimeSeries,
	createPricingRegimeClassifier,
	createStreamingFeatureEngine,
	DEFAULT_PRICING_REGIME_CONFIG,
	isPricingRegimeToxic,
	type PricingRegimeBarObservation,
	pricingRegimeActionPosture,
} from "@/features/market-features";

const CLASSIFIER_PATH = path.resolve(
	__dirname,
	"../../../../src/features/market-features/pricing-regime-classifier.ts",
);

function makeBars(
	prices: readonly number[],
	startMs = 1_700_000_000_000,
	stepMs = 10_000,
): PricingRegimeBarObservation[] {
	return prices.map((price, i) => ({
		observedAtMs: startMs + i * stepMs,
		price,
	}));
}

describe("pricing-regime-classifier (task.1791071432)", () => {
	it("enforces static purity (zero clocks, RNG, I/O, node:*, zod)", () => {
		const src = readFileSync(CLASSIFIER_PATH, "utf8");
		// Strip comments before scanning identifiers.
		const code = src
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/\/\/[^\n]*/g, "");
		expect(code).not.toMatch(/Date\.now\s*\(/);
		expect(code).not.toMatch(/performance\.now\s*\(/);
		expect(code).not.toMatch(/Math\.random\s*\(/);
		expect(code).not.toMatch(/node:/);
		expect(code).not.toMatch(/from\s+["']zod["']/);
		expect(code).not.toMatch(/\bfetch\s*\(/);
	});

	it("preserves exact bit-identical prefix invariance across >= 60 bars", () => {
		const prices: number[] = [];
		let p = 0.5;
		for (let i = 0; i < 80; i++) {
			if (i < 20) p = 0.5 + (i % 2 === 0 ? 0.005 : -0.005);
			else if (i === 25) p = 0.58;
			else if (i === 26) p = 0.53;
			else if (i >= 30 && i < 42) p = Math.min(0.78, p + 0.018);
			else if (i >= 42 && i < 55) p = 0.5 + Math.sin(i * 0.9) * 0.04;
			else if (i >= 55 && i < 65) p = Math.min(0.92, p + 0.04);
			else p = Math.max(0.15, p - 0.05);
			prices.push(Number(Math.min(0.99, Math.max(0.01, p)).toFixed(4)));
		}
		const bars = makeBars(prices);
		const full = classifyPricingRegimeSeries(bars);
		expect(full).toHaveLength(80);
		for (let t = 0; t < bars.length; t++) {
			const prefixLast = classifyPricingRegimeSeries(bars.slice(0, t + 1)).at(
				-1,
			);
			expect(prefixLast).toEqual(full[t]);
		}
	});

	it("abstains below minWarmupBars (15) and resets on backward clock or invalid input", () => {
		const bars = makeBars(Array.from({ length: 16 }, () => 0.5));
		const signals = classifyPricingRegimeSeries(bars);
		for (let i = 0; i < 14; i++) {
			expect(signals[i]?.warmedUp).toBe(false);
			expect(signals[i]?.confidence).toBe(0);
			expect(pricingRegimeActionPosture(signals[i]!)).toBe("freeze_openings");
		}
		expect(signals[14]?.warmedUp).toBe(true);
		expect(signals[14]?.regime).toBe("stationary_chop");
		expect(pricingRegimeActionPosture(signals[14]!)).toBe(
			"allow_if_anchored_or_ev_positive",
		);

		const clf = createPricingRegimeClassifier();
		for (const bar of bars) clf.observe(bar);
		const backwards = clf.observe({
			observedAtMs: bars[15]!.observedAtMs - 1,
			price: 0.5,
		});
		expect(backwards.warmedUp).toBe(false);
		expect(backwards.confidence).toBe(0);

		for (const bar of bars) clf.observe(bar);
		const badPrice = clf.observe({
			observedAtMs: bars[15]!.observedAtMs + 10_000,
			price: Number.NaN,
		});
		expect(badPrice.warmedUp).toBe(false);
		expect(badPrice.confidence).toBe(0);
	});

	it("classifies all 5 regimes accurately in bar mode", () => {
		// 1. stationary_chop
		const chop = classifyPricingRegimeSeries(
			makeBars(
				Array.from({ length: 25 }, (_, i) => (i % 2 === 0 ? 0.5 : 0.505)),
			),
		).at(-1)!;
		expect(chop.regime).toBe("stationary_chop");
		expect(isPricingRegimeToxic(chop)).toBe(false);

		// 2. one_way_blowout (price > 0.80)
		const blowout = classifyPricingRegimeSeries(
			makeBars(Array.from({ length: 20 }, () => 0.85)),
		).at(-1)!;
		expect(blowout.regime).toBe("one_way_blowout");
		expect(isPricingRegimeToxic(blowout)).toBe(true);

		// 3. post_shock_overshoot (sudden jump >= 0.03 without strong trend)
		const shockPrices = [
			...Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0.5 : 0.502)),
			0.56,
		];
		const overshoot = classifyPricingRegimeSeries(makeBars(shockPrices)).at(
			-1,
		)!;
		expect(overshoot.regime).toBe("post_shock_overshoot");
		expect(overshoot.shockProb).toBeGreaterThan(0);

		// 4. lead_flip_inflection (crosses 0.50 smoothly without >= 0.03 jump)
		const flipPrices = [...Array.from({ length: 16 }, () => 0.48), 0.49, 0.51];
		const flip = classifyPricingRegimeSeries(makeBars(flipPrices)).at(-1)!;
		expect(flip.regime).toBe("lead_flip_inflection");

		// 5. momentum_continuation (steady climb strictly above 0.50: trendScore ~ 0.54)
		const momPrices = [
			0.55, 0.56, 0.57, 0.58, 0.59, 0.6, 0.61, 0.62, 0.63, 0.64, 0.65, 0.66,
			0.67, 0.68, 0.67, 0.66, 0.65, 0.66, 0.67, 0.68,
		];
		const mom = classifyPricingRegimeSeries(makeBars(momPrices)).at(-1)!;
		expect(mom.regime).toBe("momentum_continuation");
		expect(mom.trendScore).toBeGreaterThanOrEqual(0.35);
		expect(mom.trendScore).toBeLessThan(0.6);
	});

	it("enforces PIT externalFair sign matching streaming-feature-engine.ts:687", () => {
		const clf = createPricingRegimeClassifier();
		const baseMs = 1_700_000_000_000;
		const fresh = clf.observe({
			observedAtMs: baseMs,
			price: 0.5,
			externalFair: {
				pHat: 0.56,
				sigmaModel: 0.05,
				observedAtMs: baseMs - 1_000,
			},
		});
		expect(fresh.externalFairBasisCents).toBeCloseTo(6, 6);

		const future = clf.observe({
			observedAtMs: baseMs + 1_000,
			price: 0.5,
			externalFair: {
				pHat: 0.56,
				sigmaModel: 0.05,
				observedAtMs: baseMs + 2_000,
			},
		});
		expect(future.externalFairBasisCents).toBeNull();

		const stale = clf.observe({
			observedAtMs: baseMs + 40_000,
			price: 0.5,
			externalFair: {
				pHat: 0.56,
				sigmaModel: 0.05,
				observedAtMs:
					baseMs +
					40_000 -
					DEFAULT_PRICING_REGIME_CONFIG.maxExternalFairAgeMs -
					1,
			},
		});
		expect(stale.externalFairBasisCents).toBeNull();
	});

	it("keeps bounded memory and finite outputs across 10,000 bars", () => {
		const clf = createPricingRegimeClassifier();
		let p = 0.5;
		for (let i = 0; i < 10_000; i++) {
			p = Math.min(0.95, Math.max(0.05, 0.5 + Math.sin(i * 0.07) * 0.25));
			const sig = clf.observe({
				observedAtMs: 1_700_000_000_000 + i * 1_000,
				price: p,
			});
			expect(Number.isFinite(sig.trendScore)).toBe(true);
			expect(Number.isFinite(sig.reversionScore)).toBe(true);
			expect(Number.isFinite(sig.shockProb)).toBe(true);
			expect(Number.isFinite(sig.confidence)).toBe(true);
			expect(sig.confidence).toBeGreaterThanOrEqual(0);
			expect(sig.confidence).toBeLessThanOrEqual(1);
		}
	});

	it("produces bit-identical StreamingFeatureSnapshot + PricingRegimeSignal parity between live and replay feeds", () => {
		const t0 = 1_700_000_000_000;
		// Calm 5s-spaced sequence stays stationary_chop with L2 + trade fields populated.
		const calmLive = createStreamingFeatureEngine({
			endDateMs: t0 + 3_600_000,
		});
		const calmReplay = createStreamingFeatureEngine({
			endDateMs: t0 + 3_600_000,
		});
		for (let i = 0; i < 18; i++) {
			const t = t0 + i * 5_000;
			const bid = i % 2 === 0 ? 0.49 : 0.491;
			const ask = bid + 0.02;
			const book = {
				observedAtMs: t,
				bestBid: bid,
				bestBidShares: 100,
				bestAsk: ask,
				bestAskShares: 100,
				bidDepthWithin2c: 220,
				askDepthWithin2c: 180,
				topBids: [
					{ price: bid, size: 100 },
					{ price: bid - 0.01, size: 120 },
				],
				topAsks: [
					{ price: ask, size: 100 },
					{ price: ask + 0.01, size: 80 },
				],
			};
			calmLive.observeBook(book, t);
			calmReplay.observeBook(book, t);
		}
		const calmLiveSnap = calmLive.snapshot(t0 + 90_000);
		const calmReplaySnap = calmReplay.snapshot(t0 + 90_000);
		expect(calmLiveSnap).toEqual(calmReplaySnap);
		expect(calmLiveSnap.askDepthWithin2c).toBe(180);
		expect(calmLiveSnap.obiL5).not.toBeNull();
		expect(calmLiveSnap.depthImbalance2c).not.toBeNull();
		const calmLiveSig = classifyPricingRegimeFromSnapshot(calmLiveSnap);
		const calmReplaySig = classifyPricingRegimeFromSnapshot(calmReplaySnap);
		expect(calmLiveSig).toEqual(calmReplaySig);
		expect(calmLiveSig.warmedUp).toBe(true);
		expect(calmLiveSig.regime).toBe("stationary_chop");

		// Rapid 1s flicker + trades triggers toxic parity identically across live and replay.
		const liveEngine = createStreamingFeatureEngine({
			endDateMs: t0 + 3_600_000,
		});
		const replayEngine = createStreamingFeatureEngine({
			endDateMs: t0 + 3_600_000,
		});
		for (let i = 0; i < 20; i++) {
			const t = t0 + i * 1_000;
			const bid = i % 2 === 0 ? 0.49 : 0.5;
			const ask = bid + 0.02;
			const book = {
				observedAtMs: t,
				bestBid: bid,
				bestBidShares: 100,
				bestAsk: ask,
				bestAskShares: 80,
				bidDepthWithin2c: 220,
				askDepthWithin2c: 180,
				topBids: [
					{ price: bid, size: 100 },
					{ price: bid - 0.01, size: 120 },
				],
				topAsks: [
					{ price: ask, size: 80 },
					{ price: ask + 0.01, size: 100 },
				],
			};
			liveEngine.observeBook(book, t);
			replayEngine.observeBook(book, t);
			if (i === 5 || i === 12) {
				const trade = {
					observedAtMs: t + 100,
					price: ask,
					size: 15,
					side: "BUY" as const,
				};
				liveEngine.observeTrade(trade);
				replayEngine.observeTrade(trade);
			}
		}
		const liveSnap = liveEngine.snapshot(t0 + 20_000);
		const replaySnap = replayEngine.snapshot(t0 + 20_000);
		expect(liveSnap).toEqual(replaySnap);
		expect(liveSnap.lastTradePrice).toBe(0.51);
		expect(liveSnap.lastTradeSide).toBe("BUY");

		const liveSig = classifyPricingRegimeFromSnapshot(liveSnap);
		const replaySig = classifyPricingRegimeFromSnapshot(replaySnap);
		expect(liveSig).toEqual(replaySig);
		expect(liveSig.warmedUp).toBe(true);
		expect(isPricingRegimeToxic(liveSig)).toBe(true);

		// Snapshot adapter must enforce strict 15-sample warmup even though engine warms at 5.
		const smallEngine = createStreamingFeatureEngine();
		for (let i = 0; i < 6; i++) {
			smallEngine.observeBook(
				{
					observedAtMs: t0 + i * 1_000,
					bestBid: 0.49,
					bestBidShares: 50,
					bestAsk: 0.51,
					bestAskShares: 50,
				},
				t0 + i * 1_000,
			);
		}
		const smallSnap = smallEngine.snapshot(t0 + 6_000);
		expect(smallSnap.warmedUp).toBe(true);
		const smallSig = classifyPricingRegimeFromSnapshot(smallSnap);
		expect(smallSig.warmedUp).toBe(false);
		expect(isPricingRegimeToxic(smallSig)).toBe(true);
	});
});
