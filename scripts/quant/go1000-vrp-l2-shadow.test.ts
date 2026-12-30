// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
	aggregateKlinesToHourlyRv,
	type CryptoFittedSviExpirySlice,
	oneTouchReflectionProb,
} from "../../app/src/features/fair-value";
import {
	calcPerShareFee,
	classifyGo1000VrpVerdict,
	computeEventClusteredTradeStats,
	computeFiveTermMarkout,
	computeMaxDeployableCarryUsd,
	computePairedEventDelta,
	E0_COUNTERPARTY_ECOLOGY,
	isBarrierAlreadyTouched,
	LIVE_CRYPTO_FD,
	MAKER_PRIMARY_LABEL,
	MAX_RESULT_BYTES,
	parseCryptoMarketSpec,
	priceNaiveHvBarrierForOutcome,
	pricePr1000Barrier,
	pricePr1004Digital,
	runFixtureMode,
	serializeBoundedResult,
	simulateDiagnosticTakerFill,
	simulatePassiveMakerFill,
	TAKER_DIAGNOSTIC_FLAG,
	walkAskNotional,
} from "./go1000-vrp-l2-shadow";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeSyntheticHourlyRv(asOfMs: number, hours = 180) {
	const klines = [];
	const startMs = asOfMs - hours * HOUR_MS;
	let px = 100_000;
	for (let i = 0; i < hours * 12; i += 1) {
		const openMs = startMs + i * 300_000;
		const closeMs = openMs + 299_999;
		const ret = (i % 2 === 0 ? 1 : -1) * 0.0012;
		const next = px * Math.exp(ret);
		klines.push({
			openMs,
			closeMs,
			close: next,
		});
		px = next;
	}
	return aggregateKlinesToHourlyRv(klines).filter(
		(h) => h.hourStartMs + HOUR_MS <= asOfMs,
	);
}

describe("go1000-vrp-l2-shadow pure contracts", () => {
	it("labels maker primary ($0 fee) and diagnostic taker explicitly", () => {
		assert.match(MAKER_PRIMARY_LABEL, /MAKER_ONLY/);
		assert.match(MAKER_PRIMARY_LABEL, /\$0/);
		assert.match(TAKER_DIAGNOSTIC_FLAG, /🚩 TAKER — PAYS FEE, BLOCKED ON PROD/);
		assert.equal(calcPerShareFee(0.5, "maker", LIVE_CRYPTO_FD), 0);
		assert.equal(calcPerShareFee(0.5, "taker", LIVE_CRYPTO_FD), 0.0025);
		assert.equal(calcPerShareFee(0.97, "taker", LIVE_CRYPTO_FD), 0.00029);
	});

	it("preserves exact 5-term markout identity (< 1e-12) for BUY win/loss, SELL, maker & taker", () => {
		const cases = [
			{
				side: 1 as const,
				midAtDecision: 0.965,
				fillPrice: 0.96,
				midAt60s: 0.97,
				settlementOutcome: 1 as const,
				feePerShare: 0,
			},
			{
				side: 1 as const,
				midAtDecision: 0.965,
				fillPrice: 0.97,
				midAt60s: 0.95,
				settlementOutcome: 0 as const,
				feePerShare: 0.00029,
			},
			{
				side: -1 as const,
				midAtDecision: 0.4,
				fillPrice: 0.41,
				midAt60s: 0.38,
				settlementOutcome: 0 as const,
				feePerShare: 0.00242,
			},
		];
		for (const c of cases) {
			const m = computeFiveTermMarkout(c);
			assert.ok(m.netPerShare !== null && m.identityError !== null);
			assert.ok(m.identityError < 1e-12);
			assert.ok(
				Math.abs(m.m60 - (m.t1HalfSpread + m.t3InstantToxicity)) < 1e-12,
			);
		}
		const liveSnap = computeFiveTermMarkout({
			side: 1,
			midAtDecision: 0.96,
			fillPrice: 0.958,
			midAt60s: 0.961,
			settlementOutcome: null,
			feePerShare: 0,
		});
		assert.equal(liveSnap.t4MacroDrift, null);
		assert.equal(liveSnap.netPerShare, null);
		assert.equal(liveSnap.identityError, null);
	});

	it("enforces pessimistic strict trade-through passive maker fills and adverse barrier loss capture", () => {
		const asOfMs = Date.UTC(2026, 11, 20, 5, 0, 0);
		const endMs = asOfMs + 12 * HOUR_MS;
		// Touch-only print (== pLimit 0.96) must NOT fill under strictThrough=true.
		const touchOnly = simulatePassiveMakerFill({
			eventId: "e1",
			marketId: "m1",
			eventEndMs: endMs,
			symbol: "BTCUSDT",
			outcomeSide: "YES",
			asOfMs,
			midAtDecision: 0.965,
			modelProb: 0.99,
			settlementOutcome: 1,
			prints: [{ tsMs: asOfMs + 90_000, price: 0.96, size: 100 }],
			makerOffset: 0.005,
			minEdge: 0.005,
			strictThrough: true,
		});
		assert.equal(touchOnly.quoted, true);
		assert.equal(touchOnly.trade, null);

		// Same print fills under touch sensitivity (strictThrough=false).
		const touchSens = simulatePassiveMakerFill({
			eventId: "e1",
			marketId: "m1",
			eventEndMs: endMs,
			symbol: "BTCUSDT",
			outcomeSide: "YES",
			asOfMs,
			midAtDecision: 0.965,
			modelProb: 0.99,
			settlementOutcome: 1,
			prints: [{ tsMs: asOfMs + 90_000, price: 0.96, size: 100 }],
			makerOffset: 0.005,
			minEdge: 0.005,
			strictThrough: false,
		});
		assert.ok(touchSens.trade !== null);
		assert.equal(touchSens.trade.feeUsd, 0);

		// Pre-latency print (< asOfMs + 60s) must NOT fill; later crash fills adversely and records loss!
		const adverse = simulatePassiveMakerFill({
			eventId: "e2",
			marketId: "m2",
			eventEndMs: endMs,
			symbol: "BTCUSDT",
			outcomeSide: "YES",
			asOfMs,
			midAtDecision: 0.965,
			modelProb: 0.99,
			settlementOutcome: 0,
			prints: [
				{ tsMs: asOfMs + 30_000, price: 0.955, size: 100 },
				{ tsMs: asOfMs + 4 * HOUR_MS, price: 0.72, size: 200 },
				{ tsMs: asOfMs + 4 * HOUR_MS + 60_000, price: 0.5, size: 100 },
			],
			makerOffset: 0.005,
			minEdge: 0.005,
			strictThrough: true,
		});
		assert.ok(adverse.trade !== null);
		assert.equal(adverse.trade.fillTsMs, asOfMs + 4 * HOUR_MS);
		assert.ok(adverse.trade.netPnlUsd < -99);
		assert.equal(adverse.trade.feeUsd, 0);
	});

	it("enforces diagnostic taker fees, +60s delay, 0.995 cap, and excludes 5m/15m updown", () => {
		const asOfMs = Date.UTC(2026, 11, 20, 5, 0, 0);
		const endMs = asOfMs + 12 * HOUR_MS;
		const tk = simulateDiagnosticTakerFill({
			eventId: "e1",
			marketId: "m1",
			eventEndMs: endMs,
			symbol: "BTCUSDT",
			outcomeSide: "YES",
			asOfMs,
			midAtDecision: 0.965,
			modelProb: 0.992,
			settlementOutcome: 1,
			prints: [
				{ tsMs: asOfMs + 10_000, price: 0.96, size: 50 },
				{ tsMs: asOfMs + 90_000, price: 0.966, size: 100 },
				{ tsMs: asOfMs + 150_000, price: 0.975, size: 100 },
			],
			halfSpreadPenalty: 0.005,
			minEdge: 0.005,
		});
		assert.ok(tk.trade !== null);
		assert.equal(tk.trade.executionMode, "taker_diagnostic");
		assert.equal(tk.trade.fillTsMs, asOfMs + 90_000);
		assert.ok(tk.trade.feePerShare > 0);
		assert.ok(tk.trade.feeUsd > 0);
		assert.ok((tk.trade.markout.identityError ?? 1) < 1e-12);

		const cap = simulateDiagnosticTakerFill({
			eventId: "e2",
			marketId: "m2",
			eventEndMs: endMs,
			symbol: "BTCUSDT",
			outcomeSide: "YES",
			asOfMs,
			midAtDecision: 0.994,
			modelProb: 0.9999,
			settlementOutcome: 1,
			prints: [{ tsMs: asOfMs + 90_000, price: 0.994, size: 100 }],
			halfSpreadPenalty: 0.005,
			minEdge: 0.001,
		});
		assert.equal(cap.quoted, false);
		assert.equal(cap.trade, null);

		const u5 = parseCryptoMarketSpec(
			"Bitcoin Up or Down 5m",
			"btc-updown-5m",
			"ev",
			Math.floor(endMs / 1000),
		);
		assert.equal(u5.kind, "unknown");
		assert.equal(u5.skipReason, "excluded_5m_15m");
	});

	it("keeps simulateDiagnosticTakerFill strictly causal without future touch look-ahead and caps oversized serialization progressively", () => {
		const asOfMs = Date.UTC(2026, 11, 20, 5, 0, 0);
		const endMs = asOfMs + 12 * HOUR_MS;
		// Even if a barrier touches shortly after decision, entry is NOT dropped via future knowledge;
		// instead the +60s delay and causal IOC limit check (modelProb - pFill - fee < 0) govern the fill.
		const postTouchRepriced = simulateDiagnosticTakerFill({
			eventId: "e-pit-1",
			marketId: "m-pit-1",
			eventEndMs: endMs,
			symbol: "BTCUSDT",
			outcomeSide: "NO",
			asOfMs,
			midAtDecision: 0.9,
			modelProb: 0.96,
			settlementOutcome: 0,
			prints: [
				{ tsMs: asOfMs + 30_000, price: 0.9, size: 100 },
				{ tsMs: asOfMs + 90_000, price: 0.97, size: 100 },
			],
			halfSpreadPenalty: 0.005,
			minEdge: 0.01,
		});
		assert.equal(postTouchRepriced.quoted, true);
		assert.equal(postTouchRepriced.trade, null);

		const causalFillAfterCrash = simulateDiagnosticTakerFill({
			eventId: "e-pit-2",
			marketId: "m-pit-2",
			eventEndMs: endMs,
			symbol: "BTCUSDT",
			outcomeSide: "NO",
			asOfMs,
			midAtDecision: 0.9,
			modelProb: 0.96,
			settlementOutcome: 0,
			prints: [
				{ tsMs: asOfMs + 30_000, price: 0.9, size: 100 },
				{ tsMs: asOfMs + 90_000, price: 0.91, size: 100 },
			],
			halfSpreadPenalty: 0.005,
			minEdge: 0.01,
		});
		assert.equal(causalFillAfterCrash.quoted, true);
		assert.ok(causalFillAfterCrash.trade !== null);
		assert.equal(causalFillAfterCrash.trade.fillTsMs, asOfMs + 90_000);
		assert.ok(causalFillAfterCrash.trade.netPnlUsd < -99);

		// Progressive trimming drops sanity -> e0 -> nested mkT before truncating.
		const padded = {
			mode: "historical-oos",
			family: "barrier",
			sanity: { pad: "x".repeat(6_000) },
			e0: { pad: "y".repeat(6_000) },
			bucket: {
				v1: {
					mk: { nEv: 40 },
					mkT: { pad: "z".repeat(4_000) },
				},
			},
			verdict: { verdict: "BASELINE_REJECTED", capitalGate: "BLOCK RELEASE" },
		};
		const trimmed = JSON.parse(serializeBoundedResult(padded, 500)) as {
			truncated?: boolean;
			sanity?: unknown;
			e0?: unknown;
			bucket?: { v1?: { mk?: { nEv?: number }; mkT?: unknown } };
		};
		assert.equal(trimmed.truncated, undefined);
		assert.equal(trimmed.sanity, undefined);
		assert.equal(trimmed.e0, undefined);
		assert.equal(trimmed.bucket?.v1?.mk?.nEv, 40);
		assert.equal(trimmed.bucket?.v1?.mkT, undefined);
	});

	it("wires PR #1004 F(T)+VRP and PR #1000 drifted SV-t3/BGK accurately", () => {
		const asOfMs = Date.UTC(2026, 11, 20, 5, 0, 0);
		const expiryAtMs = asOfMs + 12 * HOUR_MS;
		const hourlyRv = makeSyntheticHourlyRv(asOfMs);
		const sviSlices: CryptoFittedSviExpirySlice[] = [
			{
				expiryMs: asOfMs + DAY_MS,
				forward: 100_200,
				observedAtMs: asOfMs - 60_000,
				tYears: 1 / 365,
				svi: { a: 0.0008, b: 0.001, rho: -0.2, m: 0, sigma: 0.1 },
			},
		];
		const baseCarry = {
			datedCarryAnn: 0,
			deribitFundingAnn: 0,
			binanceFundingAnn: 0,
			deribitPerpBasis: 0,
			binancePerpBasis: 0,
			fundingBlendAnn: 0,
			rnCarryAnn: 0,
			perpBasis: 0,
			forwardRn: 100_000,
			usdtUsdBasisBps: 0,
		};
		const posCarry = {
			...baseCarry,
			datedCarryAnn: 0.15,
			rnCarryAnn: 0.15,
			forwardRn: 100_000 * Math.exp(0.15 * (0.5 / 365)),
		};
		const pZero = pricePr1004Digital({
			variant: "pr1004_fwd_vrp_rn",
			direction: "above",
			strike: 100_000,
			spot: 100_000,
			spotObservedAtMs: asOfMs - 5_000,
			hourlyRv,
			rvObservedAtMs: asOfMs - 5_000,
			sviSlices,
			expiryAtMs,
			asOfMs,
			carry: baseCarry,
			sviVrpScale: 0.666,
		});
		const pPos = pricePr1004Digital({
			variant: "pr1004_fwd_vrp_rn",
			direction: "above",
			strike: 100_000,
			spot: 100_000,
			spotObservedAtMs: asOfMs - 5_000,
			hourlyRv,
			rvObservedAtMs: asOfMs - 5_000,
			sviSlices,
			expiryAtMs,
			asOfMs,
			carry: posCarry,
			sviVrpScale: 0.666,
		});
		const pUnshrunk = pricePr1004Digital({
			variant: "pr1004_fwd_vrp_rn",
			direction: "above",
			strike: 100_000,
			spot: 100_000,
			spotObservedAtMs: asOfMs - 5_000,
			hourlyRv,
			rvObservedAtMs: asOfMs - 5_000,
			sviSlices,
			expiryAtMs,
			asOfMs,
			carry: baseCarry,
			sviVrpScale: 1.0,
		});
		assert.ok(pZero && pPos && pUnshrunk);
		assert.ok(pPos.probYes > pZero.probYes);
		assert.ok((pZero.totalVariance ?? 99) < (pUnshrunk.totalVariance ?? 0));

		// PR #1000 drifted SV-t3/BGK 1m shift stays strictly below zero-drift reflection.
		const refl = oneTouchReflectionProb(
			100_000,
			104_000,
			0.55,
			0.5 / 365,
			false,
		);
		const bgk = pricePr1000Barrier({
			variant: "pr1000_drifted_bgk_vrp_carry",
			barrier: 104_000,
			touchDir: "up",
			spot: 100_000,
			spotObservedAtMs: asOfMs - 5_000,
			sigmaShortAnn: 0.55,
			sigmaLongAnn: 0.55,
			sigmaObservedAtMs: asOfMs - 5_000,
			expiryAtMs,
			asOfMs,
			diurnalMult: 1,
			rnCarryAnn: 0,
			trailingDrift7dAnn: 0,
			sviIvAnn: 0.55,
		});
		assert.ok(bgk !== null && bgk.probYes > 0 && bgk.probYes < refl);

		const touched = isBarrierAlreadyTouched(
			{
				kind: "barrier",
				barrier: 104_000,
				touchDir: "up",
				windowStartSec: Math.floor((asOfMs - DAY_MS) / 1000),
			},
			100_000,
			[
				{
					openMs: asOfMs - HOUR_MS,
					open: 101_000,
					high: 104_500,
					low: 100_000,
					close: 100_500,
					closeMs: asOfMs - 30 * 60_000,
				},
			],
		);
		assert.equal(touched.touched, true);

		const naiveB = priceNaiveHvBarrierForOutcome({
			spot: 100_000,
			barrier: 104_000,
			isNo: false,
			tRemYears: 0.5 / 365,
			sigma1h7d: 0.55,
			sigma1h24h: 0.5,
		});
		assert.ok(naiveB > 0 && naiveB < 1);
	});

	it("computes event clustering, exTop3, N_95%, paired delta, E0 check, and scoped verdict", () => {
		const fx = runFixtureMode();
		assert.equal(fx.overlapCount, 0);
		assert.equal(fx.e0, E0_COUNTERPARTY_ECOLOGY);
		assert.ok(E0_COUNTERPARTY_ECOLOGY.who.length > 20);
		assert.ok(E0_COUNTERPARTY_ECOLOGY.whyNegativeEv.length > 20);
		assert.ok(E0_COUNTERPARTY_ECOLOGY.whyFasterDesksLeaveIt.length > 20);
		const json = serializeBoundedResult(fx);
		assert.ok(Buffer.byteLength(json, "utf8") <= MAX_RESULT_BYTES);

		const baseEnd = Date.UTC(2026, 11, 1);
		const mkTrade = (i: number, won: 0 | 1) => {
			const res = simulatePassiveMakerFill({
				eventId: `ev-${i}`,
				marketId: `m-${i}`,
				eventEndMs: baseEnd + i * DAY_MS,
				symbol: "BTCUSDT",
				outcomeSide: "YES",
				asOfMs: baseEnd + i * DAY_MS - 12 * HOUR_MS,
				midAtDecision: 0.96,
				modelProb: 0.99,
				settlementOutcome: won,
				prints: [
					{ tsMs: baseEnd + i * DAY_MS - 11 * HOUR_MS, price: 0.95, size: 100 },
				],
				makerOffset: 0.005,
				minEdge: 0.005,
			});
			assert.ok(res.trade);
			return res.trade;
		};
		const trades = Array.from({ length: 25 }, (_, i) =>
			mkTrade(i, i === 0 ? 0 : 1),
		);
		const stats = computeEventClusteredTradeStats(trades, {
			executionMode: "maker_only",
			nQuoted: 30,
			trialCount: 10,
		});
		assert.equal(stats.nEvents, 25);
		assert.equal(stats.exTop3?.nEvents, 22);
		assert.ok(stats.tBonf > 2.5);
		assert.ok(stats.n95 !== null && stats.n95 > 0);
		const delta = computePairedEventDelta(trades, trades.slice(5));
		assert.equal(delta.nEventsUnion, 25);
		assert.ok(delta.deltaNetPnlUsd !== 0);

		const v = classifyGo1000VrpVerdict({
			makerStats: stats,
			testedScope: "unit",
			notTested: "live",
			reopenCondition: "shadow",
		});
		assert.equal(v.capitalGate, "BLOCK RELEASE");
		assert.notEqual(v.verdict as string, "DOMAIN_KILLED");
		assert.equal(
			walkAskNotional([{ price: 0.96, size: 20 }], 100).fillable,
			false,
		);
		assert.equal(
			computeMaxDeployableCarryUsd(
				[{ price: 0.97, size: 60 }],
				0.99,
				LIVE_CRYPTO_FD,
			),
			58.2,
		);
	});

	it("bundles cleanly with sandbox_bundle_research.mjs (Node 22 --permission policy)", () => {
		const repoRoot = resolve(import.meta.dirname, "../..");
		const outDir = resolve(repoRoot, ".context/tmp");
		mkdirSync(outDir, { recursive: true });
		const outFile = resolve(outDir, "go1000-vrp-l2-shadow-test-bundle.mjs");
		try {
			const stdout = execFileSync(
				process.execPath,
				[
					resolve(repoRoot, "scripts/quant/sandbox_bundle_research.mjs"),
					"--repo",
					repoRoot,
					"--node-cache",
					repoRoot,
					"--entry",
					"scripts/quant/go1000-vrp-l2-shadow.ts",
					"--out",
					outFile,
				],
				{ encoding: "utf8" },
			);
			const parsed = JSON.parse(stdout) as { ok: boolean; bytes: number };
			assert.equal(parsed.ok, true);
			assert.ok(parsed.bytes > 10_000);
			assert.equal(existsSync(outFile), true);
		} finally {
			rmSync(outFile, { force: true });
		}
	});
});
