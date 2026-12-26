// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for client-side live volatility metric recomputation, mathematical
 * parity against frozen `volatility-ranker/v2`, sub-5m X-axis formatting, and
 * default-hidden left-edge trade-print bubbles.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { PolyVolatilityMarket } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import {
	computeVolatilityMetrics,
	VOLATILITY_RANKER_V2_CONFIG,
} from "@/features/algorithms/selectors/volatility-ranker";
import { formatAxisTime } from "@/features/volatility/components/LiveProbabilityCanvas";
import {
	computeLiveVolatilityMetrics,
	selectLiveVolatilityBucket,
} from "@/features/volatility/utils/liveVolatilityMetrics";

const BASE_NOW = 1_798_272_000_000;

function makeServerMetrics(
	overrides: Partial<PolyVolatilityMarket["metrics"]> = {},
): PolyVolatilityMarket["metrics"] {
	return {
		score: 12.0,
		impendingGamma: 12.0,
		oscillationBv: null,
		reversalRatio: null,
		jumpShare: null,
		estimatedMinutesRemaining: 4.0,
		spreadCents: 1.0,
		liquidityFactor: 0.85,
		regime: "quiet",
		...overrides,
	};
}

describe("liveVolatilityMetrics", () => {
	it("matches volatility-ranker/v2 computeVolatilityMetrics exactly across parity fixtures", () => {
		const fixtures = [
			{
				name: "empty",
				mid: 0.5,
				tauMin: 10,
				liq: 20_000,
				spread: 2,
				series: [],
			},
			{
				name: "flat",
				mid: 0.5,
				tauMin: 10,
				liq: 20_000,
				spread: 2,
				series: [
					{ tsMs: BASE_NOW - 120_000, mid: 0.5 },
					{ tsMs: BASE_NOW - 60_000, mid: 0.5 },
					{ tsMs: BASE_NOW, mid: 0.5 },
				],
			},
			{
				name: "jumpPlusTiny",
				mid: 0.71,
				tauMin: 15,
				liq: 50_000,
				spread: 2,
				series: [
					{ tsMs: BASE_NOW - 180_000, mid: 0.3 },
					{ tsMs: BASE_NOW - 120_000, mid: 0.7 },
					{ tsMs: BASE_NOW - 60_000, mid: 0.71 },
				],
			},
			{
				name: "chop",
				mid: 0.5,
				tauMin: 15,
				liq: 50_000,
				spread: 2,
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
			},
		];

		for (const fx of fixtures) {
			const expected = computeVolatilityMetrics({
				mid: fx.mid,
				estimatedMinutesRemaining: fx.tauMin,
				spreadCents: fx.spread,
				liquidityUsd: fx.liq,
				series: fx.series,
				nowMs: BASE_NOW,
				config: VOLATILITY_RANKER_V2_CONFIG,
			});
			const actual = computeLiveVolatilityMetrics({
				serverMetrics: makeServerMetrics({
					estimatedMinutesRemaining: fx.tauMin,
				}),
				marketClass: "sports_esports",
				marketType: "moneyline",
				endDateIso: null,
				liveMid: fx.mid,
				spreadCents: fx.spread,
				liquidityUsd: fx.liq,
				seriesPoints: fx.series,
				nowMs: BASE_NOW,
				bucketOverride: {
					bucketMs: VOLATILITY_RANKER_V2_CONFIG.bucketMs,
					lookbackMs: VOLATILITY_RANKER_V2_CONFIG.lookbackMs,
					minSpanMs: 0,
				},
			});
			expect(actual.metrics, fx.name).toEqual(expected);
		}
	});

	it("selects short buckets for 5m/15m crypto and 10s buckets otherwise", () => {
		expect(selectLiveVolatilityBucket("crypto_short", "updown_5m")).toEqual({
			bucketMs: 5_000,
			lookbackMs: 300_000,
			minSpanMs: 10_000,
		});
		expect(selectLiveVolatilityBucket("crypto_short", "updown_15m")).toEqual({
			bucketMs: 5_000,
			lookbackMs: 600_000,
			minSpanMs: 10_000,
		});
		expect(selectLiveVolatilityBucket("sports_esports", "moneyline")).toEqual({
			bucketMs: 10_000,
			lookbackMs: 600_000,
			minSpanMs: 20_000,
		});
	});

	it("exits Warm and updates regime/score live during a 45s 5m BTC crash (47% -> 19%)", () => {
		const ticks = [
			{ tsMs: BASE_NOW - 45_000, mid: 0.47 },
			{ tsMs: BASE_NOW - 35_000, mid: 0.44 },
			{ tsMs: BASE_NOW - 25_000, mid: 0.37 },
			{ tsMs: BASE_NOW - 15_000, mid: 0.28 },
			{ tsMs: BASE_NOW - 5_000, mid: 0.22 },
			{ tsMs: BASE_NOW, mid: 0.19 },
		];
		const endIso = new Date(BASE_NOW + 3.5 * 60_000).toISOString();
		const res = computeLiveVolatilityMetrics({
			serverMetrics: makeServerMetrics({
				oscillationBv: null,
				jumpShare: null,
				regime: "quiet",
				score: 18.0,
				impendingGamma: 18.0,
			}),
			marketClass: "crypto_short",
			marketType: "updown_5m",
			endDateIso: endIso,
			liveMid: 0.19,
			spreadCents: 1,
			liquidityUsd: 12_000,
			seriesPoints: ticks,
			nowMs: BASE_NOW,
		});
		expect(res.isLiveRealized).toBe(true);
		expect(res.bucketSec).toBe(5);
		expect(res.windowMin).toBe(5);
		expect(res.metrics.oscillationBv).not.toBeNull();
		expect(res.metrics.oscillationBv as number).toBeGreaterThan(1);
		expect(res.metrics.jumpShare).not.toBeNull();
		expect(res.metrics.regime).not.toBe("quiet");
		expect(res.metrics.impendingGamma).not.toBe(18.0);
		expect(res.metrics.score).not.toBe(18.0);
	});

	it("classifies a sudden 5m BTC shock (47% -> 46% -> 20% -> 19%) as jump regime", () => {
		const ticks = [
			{ tsMs: BASE_NOW - 40_000, mid: 0.47 },
			{ tsMs: BASE_NOW - 30_000, mid: 0.46 },
			{ tsMs: BASE_NOW - 15_000, mid: 0.2 },
			{ tsMs: BASE_NOW, mid: 0.19 },
		];
		const res = computeLiveVolatilityMetrics({
			serverMetrics: makeServerMetrics(),
			marketClass: "crypto_short",
			marketType: "updown_5m",
			endDateIso: new Date(BASE_NOW + 4 * 60_000).toISOString(),
			liveMid: 0.19,
			spreadCents: 1,
			liquidityUsd: 15_000,
			seriesPoints: ticks,
			nowMs: BASE_NOW,
		});
		expect(res.metrics.jumpShare).toBeGreaterThanOrEqual(0.65);
		expect(res.metrics.regime).toBe("jump");
	});

	it("overlays raw liveTicks so a 30s server refresh never wipes high-frequency WS buckets", () => {
		// Suppose merged `seriesPoints` was just pruned by a fresh 30s server point.
		const sparseSeriesAfterRefresh = [
			{ tsMs: BASE_NOW - 2_000, mid: 0.35 },
			{ tsMs: BASE_NOW, mid: 0.33 },
		];
		const rawLiveTicks = [
			{ tsMs: BASE_NOW - 45_000, mid: 0.47 },
			{ tsMs: BASE_NOW - 35_000, mid: 0.41 },
			{ tsMs: BASE_NOW - 20_000, mid: 0.34 },
			{ tsMs: BASE_NOW - 5_000, mid: 0.36 },
			{ tsMs: BASE_NOW, mid: 0.33 },
		];
		const res = computeLiveVolatilityMetrics({
			serverMetrics: makeServerMetrics({
				oscillationBv: null,
				regime: "quiet",
			}),
			marketClass: "crypto_short",
			marketType: "updown_5m",
			endDateIso: new Date(BASE_NOW + 3 * 60_000).toISOString(),
			liveMid: 0.33,
			spreadCents: 1,
			liquidityUsd: 10_000,
			seriesPoints: sparseSeriesAfterRefresh,
			liveTicks: rawLiveTicks,
			nowMs: BASE_NOW,
		});
		expect(res.isLiveRealized).toBe(true);
		expect(res.metrics.oscillationBv).not.toBeNull();
		expect(res.metrics.jumpShare).not.toBeNull();
		expect(res.metrics.regime).not.toBe("quiet");
	});

	it("blocks tiny boundary-straddling spans below minSpanMs from exploding BPV", () => {
		// Bucket boundary is divisible by 5_000ms. Place 3 ticks inside 5.2s across boundaries.
		const boundaryBase = Math.floor(BASE_NOW / 5_000) * 5_000;
		const tinySpanTicks = [
			{ tsMs: boundaryBase - 5_100, mid: 0.5 },
			{ tsMs: boundaryBase - 4_900, mid: 0.45 },
			{ tsMs: boundaryBase + 100, mid: 0.4 },
		];
		const res = computeLiveVolatilityMetrics({
			serverMetrics: makeServerMetrics({
				oscillationBv: null,
				jumpShare: null,
			}),
			marketClass: "crypto_short",
			marketType: "updown_5m",
			endDateIso: new Date(boundaryBase + 3 * 60_000).toISOString(),
			liveMid: 0.4,
			spreadCents: 1,
			liquidityUsd: 10_000,
			seriesPoints: tinySpanTicks,
			nowMs: boundaryBase + 200,
		});
		expect(res.isLiveRealized).toBe(false);
		expect(res.metrics.oscillationBv).toBeNull();
		expect(res.metrics.jumpShare).toBeNull();
		expect(res.metrics.regime).toBe("quiet");
	});

	it("preserves cold-load server metrics below 60s and honors UNKNOWN_IS_NULL when absent", () => {
		const fallback = computeLiveVolatilityMetrics({
			serverMetrics: makeServerMetrics({
				oscillationBv: 4.2,
				jumpShare: 0.25,
				reversalRatio: 0.72,
				regime: "chop",
			}),
			marketClass: "sports_esports",
			marketType: "moneyline",
			endDateIso: null,
			liveMid: 0.52,
			spreadCents: 2,
			liquidityUsd: 50_000,
			seriesPoints: [{ tsMs: BASE_NOW - 15_000, mid: 0.52 }],
			nowMs: BASE_NOW,
		});
		expect(fallback.isLiveRealized).toBe(false);
		expect(fallback.metrics.oscillationBv).toBe(4.2);
		expect(fallback.metrics.jumpShare).toBe(0.25);
		expect(fallback.metrics.reversalRatio).toBe(0.72);
		expect(fallback.metrics.regime).toBe("chop");

		const unknown = computeLiveVolatilityMetrics({
			serverMetrics: makeServerMetrics({
				oscillationBv: null,
				jumpShare: null,
				reversalRatio: null,
				regime: "quiet",
			}),
			marketClass: "sports_esports",
			marketType: "moneyline",
			endDateIso: null,
			liveMid: 0.52,
			spreadCents: 2,
			liquidityUsd: 50_000,
			seriesPoints: [],
			nowMs: BASE_NOW,
		});
		expect(unknown.isLiveRealized).toBe(false);
		expect(unknown.metrics.oscillationBv).toBeNull();
		expect(unknown.metrics.jumpShare).toBeNull();
		expect(unknown.metrics.reversalRatio).toBeNull();
		expect(unknown.metrics.regime).toBe("quiet");
	});
});

describe("LiveProbabilityCanvas helpers & defaults", () => {
	it("includes seconds in axis timestamps when span < 5 minutes", () => {
		const ts = Date.UTC(2026, 11, 26, 9, 1, 23);
		const shortLabel = formatAxisTime(ts, 90_000);
		const longLabel = formatAxisTime(ts, 20 * 60_000);
		expect(shortLabel).toMatch(/:\d{2}:\d{2}/);
		expect(longLabel).not.toMatch(/:\d{2}:\d{2}/);
	});

	it("defaults showTradePrints to false and guards bubble drawing with showTradePrintsRef", () => {
		const canvasPath = path.resolve(
			process.cwd(),
			"src/features/volatility/components/LiveProbabilityCanvas.tsx",
		);
		const heroPath = path.resolve(
			process.cwd(),
			"src/features/volatility/components/VolatilityHeroCard.tsx",
		);
		const canvasSrc = readFileSync(canvasPath, "utf8");
		const heroSrc = readFileSync(heroPath, "utf8");
		expect(canvasSrc).toContain(
			"readonly showTradePrints?: boolean | undefined;",
		);
		expect(canvasSrc).toContain("showTradePrints = false");
		expect(canvasSrc).toContain(
			"if (showTradePrintsRef.current && prints.length > 0 && !prefersReduced)",
		);
		expect(heroSrc).not.toContain("showTradePrints={true}");
		expect(heroSrc).not.toContain("showTradePrints");
	});
});
