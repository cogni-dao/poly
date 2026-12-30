// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { assignChronologicalEventSplits } from "../../app/src/features/fair-value";
import {
	assetAllowed,
	buildDayFlooredDiurnalProfile,
	CUMULATIVE_TRIALS,
	classifyExpandedBarrierVerdict,
	computeCscvPbo,
	computeExpandedStats,
	computeFiveTermMarkout,
	DEFAULT_NOTIONAL_USD,
	dayFloorMs,
	deflatedSharpeRatio,
	detectCryptoSymbol,
	fetchJson,
	fetchPaginatedTrades,
	floorToTick,
	getHttpStatsSnapshot,
	isBarrierTouchedCausal,
	parseCliArgs,
	parseExpandedCryptoBarrier,
	parseMarketCadenceAndStartMs,
	pricePr1000Barrier,
	resetHttpStateForTests,
	resolveTickSize,
	runFixtureMode,
	type SimulatedTrade,
	serializeBounded,
	simulateExpandedMakerFill,
	studentTBonfThreshold,
	studentTCdf,
	type TradePrint,
} from "./go1000-barrier-corpus-expand";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

describe("go1000-barrier-corpus-expand", () => {
	it("stays standalone and pure of side-effectful imports and banned builtins", () => {
		const src = readFileSync(
			resolve("scripts/quant/go1000-barrier-corpus-expand.ts"),
			"utf8",
		);
		assert.doesNotMatch(src, /from\s+["']\.\/go1000-vrp-l2-shadow/);
		assert.doesNotMatch(
			src,
			/from\s+["'](?:node:)?(?:child_process|worker_threads|inspector|vm|v8|cluster|repl|module|wasi)["']/,
		);
	});

	it("parses multi-asset crypto barriers and rejects out-of-scope markets", () => {
		assert.deepEqual(
			parseExpandedCryptoBarrier("Will Bitcoin reach $120k in December?"),
			{ symbol: "BTCUSDT", barrier: 120_000, touchDir: "up" },
		);
		assert.deepEqual(
			parseExpandedCryptoBarrier("Will Solana dip to $120 this week?"),
			{ symbol: "SOLUSDT", barrier: 120, touchDir: "down" },
		);
		assert.deepEqual(parseExpandedCryptoBarrier("Will XRP hit $3.50?"), {
			symbol: "XRPUSDT",
			barrier: 3.5,
			touchDir: "up",
		});
		assert.deepEqual(
			parseExpandedCryptoBarrier(
				"What price will Dogecoin hit in January?",
				"↓ $0.18",
			),
			{ symbol: "DOGEUSDT", barrier: 0.18, touchDir: "down" },
		);
		assert.deepEqual(parseExpandedCryptoBarrier("Will BNB crash to $500?"), {
			symbol: "BNBUSDT",
			barrier: 500,
			touchDir: "down",
		});
		assert.deepEqual(
			parseExpandedCryptoBarrier("Will Bitcoin Cash reach $800?"),
			{ symbol: "BCHUSDT", barrier: 800, touchDir: "up" },
		);
		assert.equal(detectCryptoSymbol("ETH/BTC ratio"), null);
		assert.equal(
			parseExpandedCryptoBarrier("Will Bitcoin go up or down 5m?"),
			null,
		);
		assert.equal(parseExpandedCryptoBarrier("Will ETH/BTC reach 0.05?"), null);
		assert.equal(
			parseExpandedCryptoBarrier("Will BTC dominance hit 60%?"),
			null,
		);
		assert.equal(assetAllowed("BTCUSDT", "btc_eth"), true);
		assert.equal(assetAllowed("SOLUSDT", "btc_eth"), false);
		assert.equal(assetAllowed("SOLUSDT", "core4"), true);
		assert.equal(assetAllowed("DOGEUSDT", "core4"), false);
		assert.equal(assetAllowed("DOGEUSDT", "all"), true);
	});

	it("classifies Trap #4 market startDate cadences accurately", () => {
		const endMs = Date.UTC(2026, 11, 20, 17, 0, 0);
		assert.equal(
			parseMarketCadenceAndStartMs(
				"BTC hit $100k on Dec 20",
				new Date(endMs - DAY_MS).toISOString(),
				new Date(endMs - 30 * DAY_MS).toISOString(),
				endMs,
			).cadence,
			"daily",
		);
		assert.equal(
			parseMarketCadenceAndStartMs(
				"BTC hit $100k Dec 14-20",
				new Date(endMs - 6 * DAY_MS).toISOString(),
				new Date(endMs - 30 * DAY_MS).toISOString(),
				endMs,
			).cadence,
			"weekly",
		);
		assert.equal(
			parseMarketCadenceAndStartMs(
				"What price will BTC hit in December?",
				new Date(endMs - 20 * DAY_MS).toISOString(),
				undefined,
				endMs,
			).cadence,
			"monthly",
		);
		assert.equal(
			parseMarketCadenceAndStartMs(
				"BTC reach $150k in 2026?",
				new Date(endMs - 90 * DAY_MS).toISOString(),
				undefined,
				endMs,
			).cadence,
			"quarterly_plus",
		);
	});

	it("enforces Trap #7 tick rounding and conservative maker fill haircuts", () => {
		assert.equal(resolveTickSize(0.97, 0.01, "market"), 0.01);
		assert.equal(resolveTickSize(0.97, 0.001, "market"), 0.001);
		assert.equal(resolveTickSize(0.97, null, "market"), 0.001);
		assert.equal(resolveTickSize(0.97, 0.001, "coarse_010"), 0.01);
		assert.equal(resolveTickSize(0.97, 0.01, "fine_001"), 0.001);
		assert.equal(floorToTick(0.968, 0.01), 0.96);
		assert.equal(floorToTick(0.968, 0.001), 0.968);

		const asOfMs = Date.UTC(2026, 11, 10, 5, 0, 0);
		const endMs = asOfMs + 12 * HOUR_MS;
		const market = {
			eventId: "ev1",
			marketId: "m1",
			endMs,
			symbol: "BTCUSDT",
			cadence: "daily" as const,
			barrier: 100_000,
			touchDir: "up" as const,
			tickSize: 0.001,
			asOfMs,
		};
		// First print is small (20 sh) at 0.964 after +90s; second is 220 sh at 0.958 after +400s.
		const prints: TradePrint[] = [
			{ tsMs: asOfMs + 90_000, price: 0.964, size: 20 },
			{ tsMs: asOfMs + 400_000, price: 0.958, size: 220 },
		];
		const strict = simulateExpandedMakerFill(
			market,
			"NO",
			0.97,
			0.99,
			0, // adverse barrier touch loss!
			prints,
			{ makerOffset: 0.005, minEdge: 0.005, tickMode: "fine_001" },
		);
		assert.ok(strict.trade);
		assert.equal(strict.trade.fillPrice, 0.965);
		assert.equal(strict.trade.settlementOutcome, 0);
		assert.ok(strict.trade.netPnlUsd < -99);
		assert.ok(strict.trade.markout.identityError < 1e-12);

		// Coarse 0.01 tick floors 0.965 -> 0.96, missing the 0.964 print and filling only on 0.958.
		const coarse = simulateExpandedMakerFill(
			market,
			"NO",
			0.97,
			0.99,
			0,
			prints,
			{ makerOffset: 0.005, minEdge: 0.005, tickMode: "coarse_010" },
		);
		assert.ok(coarse.trade);
		assert.equal(coarse.trade.fillPrice, 0.96);
		assert.equal(coarse.trade.fillTsMs, asOfMs + 400_000);

		// Queue haircut (200 sh & 2 distinct prints) skips the first small print.
		const queued = simulateExpandedMakerFill(
			market,
			"NO",
			0.97,
			0.99,
			0,
			prints,
			{
				makerOffset: 0.005,
				minEdge: 0.005,
				minFillShares: 200,
				minDistinctPrints: 2,
			},
		);
		assert.ok(queued.trade);
		assert.equal(queued.trade.fillTsMs, asOfMs + 400_000);

		// Latency 300s skips the +90s print and fills at +400s.
		const lat300 = simulateExpandedMakerFill(
			market,
			"NO",
			0.97,
			0.99,
			0,
			prints,
			{ makerOffset: 0.005, minEdge: 0.005, latencyMs: 300_000 },
		);
		assert.ok(lat300.trade);
		assert.equal(lat300.trade.fillTsMs, asOfMs + 400_000);

		// Size50 skips the 20sh print (only fills once cumulative >= 50).
		const size50 = simulateExpandedMakerFill(
			market,
			"NO",
			0.97,
			0.99,
			0,
			prints,
			{ makerOffset: 0.005, minEdge: 0.005, minFillShares: 50 },
		);
		assert.ok(size50.trade);
		assert.equal(size50.trade.fillTsMs, asOfMs + 400_000);

		// Causal pre-touch check detects high >= barrier inside window.
		assert.equal(
			isBarrierTouchedCausal(
				100_000,
				"up",
				asOfMs - DAY_MS,
				asOfMs,
				99_000,
				[
					{
						openMs: asOfMs - 2 * HOUR_MS,
						open: 99_000,
						high: 100_100,
						low: 98_500,
						close: 99_200,
						closeMs: asOfMs - HOUR_MS,
					},
				],
				[],
				[],
			),
			true,
		);
	});

	it("computes Student-t Bonferroni, DSR, CSCV PBO, exact loss stats, and scoped verdicts", () => {
		assert.ok(Math.abs(studentTCdf(0, 12) - 0.5) < 1e-6);
		// Exact one-sided t_{12, 0.95} = 1.7823; zFloor=2 raises N=1 to 2.
		assert.equal(studentTBonfThreshold(12, 1, 0) > 1.78, true);
		assert.equal(studentTBonfThreshold(12, 1, 0) < 1.79, true);
		assert.ok(studentTBonfThreshold(12, 55, 2) > 3.5);
		assert.ok(
			studentTBonfThreshold(12, 55, 2) > studentTBonfThreshold(500, 55, 2),
		);

		const strongRets = Array.from({ length: 160 }, (_, i) =>
			i === 50 ? -0.2 : 0.03,
		);
		const dsrStrong = deflatedSharpeRatio(strongRets, CUMULATIVE_TRIALS);
		assert.ok(dsrStrong.dsr !== null && dsrStrong.dsr > 0.9);
		const dsrNoise = deflatedSharpeRatio(
			Array.from({ length: 160 }, (_, i) => (i % 2 === 0 ? 0.02 : -0.02)),
			CUMULATIVE_TRIALS,
		);
		assert.ok(dsrNoise.dsr !== null && dsrNoise.dsr < 0.1);

		// Dominant strategy 0 gives low PBO; tied/inverted noise gives higher PBO.
		const dominant = [
			Array.from({ length: 64 }, () => 0.05),
			Array.from({ length: 64 }, (_, i) => (i % 2 === 0 ? 0.01 : -0.01)),
			Array.from({ length: 64 }, (_, i) => (i % 3 === 0 ? 0.02 : -0.02)),
		];
		const pboDom = computeCscvPbo(dominant, 8);
		assert.equal(pboDom.nCombos, 70);
		assert.ok(pboDom.pbo !== null && pboDom.pbo < 0.1);

		const noisy = [
			Array.from({ length: 64 }, (_, i) => (i < 32 ? 0.03 : -0.03)),
			Array.from({ length: 64 }, (_, i) => (i < 32 ? -0.03 : 0.03)),
			Array.from({ length: 64 }, (_, i) => (i % 2 === 0 ? 0.02 : -0.02)),
		];
		const pboNoise = computeCscvPbo(noisy, 8);
		assert.ok(pboNoise.pbo !== null && pboNoise.pbo >= 0.5);

		// Build 160 trades with 1 loss -> verify exact loss counts & exBest3/exBest5.
		const mkTrade = (i: number, outcome: 0 | 1): SimulatedTrade => {
			const m = computeFiveTermMarkout({
				side: 1,
				midAtDecision: 0.965,
				fillPrice: 0.96,
				midAt60s: outcome === 1 ? 0.97 : 0.9,
				settlementOutcome: outcome,
				feePerShare: 0,
			});
			assert.ok(m.identityError < 1e-12);
			return {
				eventId: `ev_${i}`,
				marketId: `m_${i}`,
				eventEndMs: Date.UTC(2026, 0, 1) + i * HOUR_MS,
				symbol: "BTCUSDT",
				cadence: "daily",
				barrier: 100_000,
				touchDir: "up",
				outcomeSide: "NO",
				executionMode: "maker_only",
				signalTsMs: i,
				fillTsMs: i + 1,
				midAtDecision: 0.965,
				fillPrice: 0.96,
				modelProb: 0.99,
				settlementOutcome: outcome,
				notionalUsd: DEFAULT_NOTIONAL_USD,
				feePerShare: 0,
				netPnlUsd: (DEFAULT_NOTIONAL_USD / 0.96) * m.netPerShare,
				hasRealM60: true,
				markout: m,
			};
		};
		const trades = Array.from({ length: 160 }, (_, i) =>
			mkTrade(i, i === 80 ? 0 : 1),
		);
		const stats = computeExpandedStats(trades, {
			executionMode: "maker_only",
			nQuoted: 200,
			trialCount: CUMULATIVE_TRIALS,
		});
		assert.equal(stats.nEvents, 160);
		assert.equal(stats.nLossEvents, 1);
		assert.equal(stats.nLossFills, 1);
		assert.equal(stats.worstEvents.length, 1);
		assert.ok(stats.exBest3 && stats.exBest3.nEvents === 157);
		assert.ok(stats.exBest5 && stats.exBest5.nEvents === 155);
		assert.equal(stats.tailCensored, false);

		// Bailey & López de Prado (2014): 159 wins (+4.17%) + 1 full (-100%) loss yields
		// extreme negative skew/kurtosis that pushes DSR < 0.95 -> BASELINE_REJECTED.
		const skewRejected = classifyExpandedBarrierVerdict({
			primary: stats,
			size50: stats,
			tick010: stats,
			pbo: pboDom,
			testedScope: "test",
			notTested: "test",
			reopenCondition: "test",
		});
		assert.ok(stats.dsr !== null && stats.dsr < 0.95);
		assert.equal(skewRejected.verdict, "BASELINE_REJECTED");
		assert.equal(skewRejected.capitalGate, "BLOCK RELEASE");

		// Larger sample (500 events, fill=0.95, 1 full loss) clears DSR>=0.95, t>=tBonfStudent,
		// exBest3/5>0, H1/H2>0, and PBO<0.50 -> CONDITIONAL_GO_PREVIEW_PAPER (live BLOCK RELEASE).
		const bigTrades = Array.from({ length: 500 }, (_, i) => {
			const outcome: 0 | 1 = i === 250 ? 0 : 1;
			const m = computeFiveTermMarkout({
				side: 1,
				midAtDecision: 0.955,
				fillPrice: 0.95,
				midAt60s: outcome === 1 ? 0.96 : 0.9,
				settlementOutcome: outcome,
				feePerShare: 0,
			});
			return {
				...mkTrade(i, outcome),
				midAtDecision: 0.955,
				fillPrice: 0.95,
				netPnlUsd: (DEFAULT_NOTIONAL_USD / 0.95) * m.netPerShare,
				markout: m,
			};
		});
		const bigStats = computeExpandedStats(bigTrades, {
			executionMode: "maker_only",
			nQuoted: 550,
			trialCount: CUMULATIVE_TRIALS,
		});
		assert.ok(
			bigStats.dsr !== null && bigStats.dsr >= 0.95,
			`dsr=${bigStats.dsr}`,
		);
		const go = classifyExpandedBarrierVerdict({
			primary: bigStats,
			size50: bigStats,
			tick010: bigStats,
			pbo: pboDom,
			testedScope: "test",
			notTested: "test",
			reopenCondition: "test",
		});
		assert.equal(go.verdict, "CONDITIONAL_GO_PREVIEW_PAPER");
		assert.equal(go.capitalGate, "BLOCK RELEASE");

		const rej = classifyExpandedBarrierVerdict({
			primary: bigStats,
			size50: bigStats,
			tick010: bigStats,
			pbo: pboNoise,
			testedScope: "test",
			notTested: "test",
			reopenCondition: "test",
		});
		assert.equal(rej.verdict, "BASELINE_REJECTED");
		assert.equal(rej.capitalGate, "BLOCK RELEASE");

		const censored = computeExpandedStats(
			Array.from({ length: 40 }, (_, i) => mkTrade(i, 1)),
			{
				executionMode: "maker_only",
				nQuoted: 50,
				trialCount: CUMULATIVE_TRIALS,
			},
		);
		assert.equal(censored.tailCensored, true);
		assert.equal(censored.ruleOf3LossUpperBoundPct, 7.5);
		assert.equal(
			classifyExpandedBarrierVerdict({
				primary: censored,
				size50: censored,
				tick010: censored,
				pbo: pboDom,
				testedScope: "test",
				notTested: "test",
				reopenCondition: "test",
			}).verdict,
			"UNPROVEN",
		);
	});

	it("runs deterministic offline fixture mode and bounds serialized payload", () => {
		const args = parseCliArgs([
			"--mode",
			"historical-expand",
			"--assets",
			"core4",
			"--max-events",
			"0",
			"--soft-deadline-s",
			"800",
		]);
		assert.equal(args.mode, "historical-expand");
		assert.equal(args.assets, "core4");
		assert.equal(args.maxEvents, 0);
		assert.equal(args.softDeadlineSec, 800);

		const fx = runFixtureMode();
		assert.equal(fx.mode, "fixture");
		const json = serializeBounded(fx);
		assert.ok(Buffer.byteLength(json, "utf8") < 22_000);
	});

	it("verifies down-touch, non-touch, future-bar and pre-window exclusion in isBarrierTouchedCausal", () => {
		const winStart = Date.UTC(2026, 11, 10, 0, 0, 0);
		const asOfMs = winStart + 12 * HOUR_MS;
		const bar = (closeMs: number, high: number, low: number) => ({
			openMs: closeMs - HOUR_MS,
			open: (high + low) / 2,
			high,
			low,
			close: (high + low) / 2,
			closeMs,
		});
		// Down touch via kline low <= barrier.
		assert.equal(
			isBarrierTouchedCausal(
				90_000,
				"down",
				winStart,
				asOfMs,
				95_000,
				[bar(asOfMs - HOUR_MS, 96_000, 89_500)],
				[],
				[],
			),
			true,
		);
		// Down touch via spot <= barrier.
		assert.equal(
			isBarrierTouchedCausal(
				90_000,
				"down",
				winStart,
				asOfMs,
				90_000,
				[],
				[],
				[],
			),
			true,
		);
		// Non-touch up and down.
		assert.equal(
			isBarrierTouchedCausal(
				100_000,
				"up",
				winStart,
				asOfMs,
				95_000,
				[bar(asOfMs - HOUR_MS, 99_999, 92_000)],
				[],
				[],
			),
			false,
		);
		assert.equal(
			isBarrierTouchedCausal(
				90_000,
				"down",
				winStart,
				asOfMs,
				95_000,
				[bar(asOfMs - HOUR_MS, 98_000, 90_001)],
				[],
				[],
			),
			false,
		);
		// Future bar crossing barrier (closeMs > asOfMs) must NOT trigger touch.
		assert.equal(
			isBarrierTouchedCausal(
				100_000,
				"up",
				winStart,
				asOfMs,
				95_000,
				[bar(asOfMs + 1_000, 105_000, 95_000)],
				[],
				[],
			),
			false,
		);
		assert.equal(
			isBarrierTouchedCausal(
				90_000,
				"down",
				winStart,
				asOfMs,
				95_000,
				[bar(asOfMs + 1_000, 95_000, 85_000)],
				[],
				[],
			),
			false,
		);
		// Pre-window bar crossing barrier (closeMs < windowStartMs) must NOT trigger touch.
		assert.equal(
			isBarrierTouchedCausal(
				100_000,
				"up",
				winStart,
				asOfMs,
				95_000,
				[bar(winStart - 1_000, 105_000, 95_000)],
				[],
				[],
			),
			false,
		);
	});

	it("keeps DEV/VAL/HOLDOUT and H25 chronological event splits disjoint with overlapCount=0", () => {
		const base = Date.UTC(2026, 0, 1, 0, 0, 0);
		const obs = [];
		for (let ev = 0; ev < 40; ev += 1) {
			for (let k = 0; k < 2; k += 1) {
				obs.push({
					eventId: `ev_${String(ev).padStart(2, "0")}`,
					marketId: `mkt_${ev}_${k}`,
					eventEndMs: base + ev * DAY_MS + k * HOUR_MS,
					modelProb: 0.5,
					marketProb: 0.5,
					outcome: (ev % 2) as 0 | 1,
				});
			}
		}
		const s30 = assignChronologicalEventSplits(obs, {
			dev: 0.3,
			val: 0.35,
			holdout: 0.35,
		});
		assert.equal(s30.overlapCount, 0);
		const byEv = new Map<string, Set<string>>();
		const endBySplit: Record<string, number[]> = {
			DEV: [],
			VAL: [],
			HOLDOUT: [],
		};
		for (const row of s30.assigned) {
			const set = byEv.get(row.eventId) ?? new Set<string>();
			set.add(row.split);
			byEv.set(row.eventId, set);
			endBySplit[row.split]?.push(row.eventEndMs);
		}
		for (const set of byEv.values()) assert.equal(set.size, 1);
		const maxDev = Math.max(...(endBySplit.DEV ?? [0]));
		const minVal = Math.min(...(endBySplit.VAL ?? [0]));
		const maxVal = Math.max(...(endBySplit.VAL ?? [0]));
		const minHold = Math.min(...(endBySplit.HOLDOUT ?? [0]));
		assert.ok(maxDev <= minVal);
		assert.ok(maxVal <= minHold);

		const s25 = assignChronologicalEventSplits(obs, {
			dev: 0.5,
			val: 0.25,
			holdout: 0.25,
		});
		assert.equal(s25.overlapCount, 0);
		const h35Set = new Set(
			s30.assigned.filter((r) => r.split === "HOLDOUT").map((r) => r.eventId),
		);
		const h25Set = new Set(
			s25.assigned.filter((r) => r.split === "HOLDOUT").map((r) => r.eventId),
		);
		assert.ok(h25Set.size > 0);
		for (const evId of h25Set) assert.ok(h35Set.has(evId));
	});

	it("enforces fetchJson concurrency, gap, retry caps, no-retry statuses, and deadline abort", async () => {
		const noSleep = async () => {};
		const now = 1_000_000;
		const okDeadline = now + 60_000;

		// 1. maxConc & per-host minGapMs.
		resetHttpStateForTests();
		let inFlight = 0;
		let peak = 0;
		const sleeps: number[] = [];
		const mockConc = (async () => {
			inFlight += 1;
			if (inFlight > peak) peak = inFlight;
			await new Promise((r) => setTimeout(r, 15));
			inFlight -= 1;
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as typeof fetch;
		const concSleep = async (ms: number) => {
			sleeps.push(ms);
			await new Promise((r) => setTimeout(r, 5));
		};
		await Promise.all([
			fetchJson("https://conc.test/1", () => {}, {
				maxConc: 2,
				minGapMs: 50,
				fetchImpl: mockConc,
				sleepFn: concSleep,
				nowFn: () => now,
				deadlineMs: okDeadline,
			}),
			fetchJson("https://conc.test/2", () => {}, {
				maxConc: 2,
				minGapMs: 50,
				fetchImpl: mockConc,
				sleepFn: concSleep,
				nowFn: () => now,
				deadlineMs: okDeadline,
			}),
			fetchJson("https://conc.test/3", () => {}, {
				maxConc: 2,
				minGapMs: 50,
				fetchImpl: mockConc,
				sleepFn: concSleep,
				nowFn: () => now,
				deadlineMs: okDeadline,
			}),
		]);
		assert.ok(peak <= 2, `peak=${peak}`);
		assert.ok(sleeps.some((ms) => ms >= 50));

		// 2. Retry cap on 429 and 500 -> exactly 1 + maxRetries calls & onErr invoked.
		for (const status of [429, 500]) {
			resetHttpStateForTests();
			let calls = 0;
			let errs = 0;
			const out = await fetchJson(
				"https://retry.test/x",
				() => {
					errs += 1;
				},
				{
					maxRetries: 2,
					minGapMs: 0,
					fetchImpl: (async () => {
						calls += 1;
						return new Response("err", { status });
					}) as typeof fetch,
					sleepFn: noSleep,
					nowFn: () => now,
					deadlineMs: okDeadline,
				},
			);
			assert.equal(out, null);
			assert.equal(calls, 3);
			assert.equal(errs, 1);
			assert.equal(getHttpStatsSnapshot().retries, 2);
		}

		// 3. No-retry on 403, 404, 451 (and 400 when ignoreHttp400=true).
		for (const [status, ignore400] of [
			[403, false],
			[404, false],
			[451, false],
			[400, true],
		] as const) {
			resetHttpStateForTests();
			let calls = 0;
			let errs = 0;
			const out = await fetchJson(
				"https://noretry.test/x",
				() => {
					errs += 1;
				},
				{
					maxRetries: 3,
					minGapMs: 0,
					ignoreHttp400: ignore400,
					fetchImpl: (async () => {
						calls += 1;
						return new Response("stop", { status });
					}) as typeof fetch,
					sleepFn: noSleep,
					nowFn: () => now,
					deadlineMs: okDeadline,
				},
			);
			assert.equal(out, null);
			assert.equal(calls, 1);
			assert.equal(errs, 0);
			assert.equal(getHttpStatsSnapshot().retries, 0);
			if (status === 404 || status === 400) {
				assert.equal(getHttpStatsSnapshot().notFound, 1);
			}
		}

		// 4. softDeadlineMs abort -> 0 fetch calls.
		resetHttpStateForTests();
		let abortedCalls = 0;
		const aborted = await fetchJson("https://deadline.test/x", () => {}, {
			fetchImpl: (async () => {
				abortedCalls += 1;
				return new Response("{}", { status: 200 });
			}) as typeof fetch,
			sleepFn: noSleep,
			nowFn: () => now,
			deadlineMs: now + 5_000,
		});
		assert.equal(aborted, null);
		assert.equal(abortedCalls, 0);
	});

	it("paginates fetchPaginatedTrades via cursor and marks truncated=true on null/maxPages", async () => {
		const noSleep = async () => {};
		const now = 1_000_000;
		const okDeadline = now + 60_000;
		const asOfMs = Date.UTC(2026, 11, 10, 12, 0, 0);

		// 1. Cursor pagination reaches asOfMs - 4h cleanly.
		resetHttpStateForTests();
		const urls: string[] = [];
		const okRes = await fetchPaginatedTrades(
			"0xcond",
			"yesTok",
			asOfMs,
			() => {},
			{
				maxPages: 4,
				minGapMs: 0,
				sleepFn: noSleep,
				nowFn: () => now,
				deadlineMs: okDeadline,
				fetchImpl: (async (u: string | URL | Request) => {
					const s = String(u);
					urls.push(s);
					if (!s.includes("cursor=")) {
						return new Response(
							JSON.stringify({
								data: [
									{
										timestamp: asOfMs - HOUR_MS,
										price: 0.97,
										size: 50,
										token_id: "yesTok",
									},
								],
								pagination: { next_cursor: "c2" },
							}),
							{ status: 200 },
						);
					}
					return new Response(
						JSON.stringify({
							data: [
								{
									timestamp: asOfMs - 5 * HOUR_MS,
									price: 0.96,
									size: 60,
									token_id: "yesTok",
								},
							],
							pagination: { next_cursor: "c3" },
						}),
						{ status: 200 },
					);
				}) as typeof fetch,
			},
		);
		assert.equal(urls.length, 2);
		assert.equal(okRes.truncatedBeforeAsOf, false);
		assert.equal(okRes.coversAsOf, true);
		assert.equal(okRes.prints.length, 2);

		// 2. HTTP/network failure (res === null) on page 2 sets truncatedBeforeAsOf=true.
		resetHttpStateForTests();
		const nullRes = await fetchPaginatedTrades(
			"0xcond",
			"yesTok",
			asOfMs,
			() => {},
			{
				maxPages: 4,
				maxRetries: 0,
				minGapMs: 0,
				sleepFn: noSleep,
				nowFn: () => now,
				deadlineMs: okDeadline,
				fetchImpl: (async (u: string | URL | Request) => {
					if (!String(u).includes("cursor=")) {
						return new Response(
							JSON.stringify({
								data: [
									{
										timestamp: asOfMs - HOUR_MS,
										price: 0.97,
										size: 50,
										token_id: "yesTok",
									},
								],
								next_cursor: "c2",
							}),
							{ status: 200 },
						);
					}
					return new Response("boom", { status: 500 });
				}) as typeof fetch,
			},
		);
		assert.equal(nullRes.truncatedBeforeAsOf, true);

		// 3. Exhausting maxPages before reaching asOfMs - 4h sets truncatedBeforeAsOf=true.
		resetHttpStateForTests();
		const capRes = await fetchPaginatedTrades(
			"0xcond",
			"yesTok",
			asOfMs,
			() => {},
			{
				maxPages: 2,
				minGapMs: 0,
				sleepFn: noSleep,
				nowFn: () => now,
				deadlineMs: okDeadline,
				fetchImpl: (async () =>
					new Response(
						JSON.stringify({
							data: [
								{
									timestamp: asOfMs - HOUR_MS,
									price: 0.97,
									size: 50,
									token_id: "yesTok",
								},
							],
							pagination: { next_cursor: "more" },
						}),
						{ status: 200 },
					)) as typeof fetch,
			},
		);
		assert.equal(capRes.truncatedBeforeAsOf, true);
	});

	it("floors diurnal profile strictly to UTC day start, avoids SVI diurnal double-count, and reuses passesTBonf", () => {
		const dayStart = Date.UTC(2026, 11, 10, 0, 0, 0);
		assert.equal(dayFloorMs(dayStart + 23 * HOUR_MS + 59_000), dayStart);
		const makeRv = (extraAfterMidnight: number) => {
			const bars = [];
			for (let h = 48; h >= 1; h -= 1) {
				const hs = dayStart - h * HOUR_MS;
				bars.push({
					hourStartMs: hs,
					closeMs: hs + HOUR_MS - 1,
					close: 100_000,
					rvSumSq: 1e-4,
					barCount: 12,
				});
			}
			if (extraAfterMidnight > 0) {
				for (let h = 0; h < extraAfterMidnight; h += 1) {
					const hs = dayStart + h * HOUR_MS;
					bars.push({
						hourStartMs: hs,
						closeMs: hs + HOUR_MS - 1,
						close: 100_000,
						rvSumSq: 100, // huge future spike after midnight!
						barCount: 12,
					});
				}
			}
			return bars;
		};
		const pClean = buildDayFlooredDiurnalProfile(
			makeRv(0),
			dayStart + 18 * HOUR_MS,
		);
		const pFuture = buildDayFlooredDiurnalProfile(
			makeRv(12),
			dayStart + 18 * HOUR_MS,
		);
		assert.deepEqual(pFuture, pClean);

		// When rvAnn == sviIvAnn and diurnalMult == 1, result equals diurnalMult == 1 baseline;
		// when diurnalMult == 4 and sviIvAnn is fixed at 0.5, SVI leg is NOT multiplied by 4.
		const endMs = dayStart + 24 * HOUR_MS;
		const asOfMs = dayStart + 12 * HOUR_MS;
		const pNoSvi = pricePr1000Barrier({
			variant: "pr1000_bgk_vrp_carry",
			barrier: 105_000,
			touchDir: "up",
			spot: 100_000,
			spotMs: asOfMs,
			rv24: 0.5,
			rv7: 0.5,
			endMs,
			asOfMs,
			diurnalMult: 4,
			rnCarryAnn: 0,
			trail7dAnn: 0,
			sviIvAnn: null,
		});
		const pWithSvi = pricePr1000Barrier({
			variant: "pr1000_bgk_vrp_carry",
			barrier: 105_000,
			touchDir: "up",
			spot: 100_000,
			spotMs: asOfMs,
			rv24: 0.5,
			rv7: 0.5,
			endMs,
			asOfMs,
			diurnalMult: 4,
			rnCarryAnn: 0,
			trail7dAnn: 0,
			sviIvAnn: 0.5,
		});
		assert.ok(pNoSvi !== null && pWithSvi !== null && pWithSvi < pNoSvi);

		// Unrounded passesTBonf === false must reject even if rounded tStat >= tBonfStudent.
		const base = computeExpandedStats(
			Array.from({ length: 120 }, (_, i) => ({
				eventId: `e_${i}`,
				marketId: `m_${i}`,
				eventEndMs: dayStart + i * HOUR_MS,
				symbol: "BTCUSDT",
				cadence: "daily" as const,
				barrier: 100_000,
				touchDir: "up" as const,
				outcomeSide: "NO" as const,
				executionMode: "maker_only" as const,
				signalTsMs: i,
				fillTsMs: i + 1,
				midAtDecision: 0.96,
				fillPrice: 0.95,
				modelProb: 0.99,
				settlementOutcome: (i === 60 ? 0 : 1) as 0 | 1,
				notionalUsd: 100,
				feePerShare: 0,
				netPnlUsd: i === 60 ? -100 : (100 / 0.95) * 0.05,
				hasRealM60: true,
				markout: computeFiveTermMarkout({
					side: 1,
					midAtDecision: 0.96,
					fillPrice: 0.95,
					midAt60s: 0.96,
					settlementOutcome: (i === 60 ? 0 : 1) as 0 | 1,
					feePerShare: 0,
				}),
			})),
			{ executionMode: "maker_only", nQuoted: 120, trialCount: 55 },
		);
		const forcedFail = {
			...base,
			tStat: base.tBonfStudent + 0.01,
			dsr: 0.99,
			passesTBonf: false,
		};
		const pboOk = {
			pbo: 0.1,
			nBlocks: 8,
			nCombos: 70,
			nStrategies: 5,
			medianOosLogit: 1,
		};
		assert.equal(
			classifyExpandedBarrierVerdict({
				primary: forcedFail,
				size50: forcedFail,
				tick010: forcedFail,
				pbo: pboOk,
				testedScope: "t",
				notTested: "t",
				reopenCondition: "t",
			}).verdict,
			"BASELINE_REJECTED",
		);
	});
});
