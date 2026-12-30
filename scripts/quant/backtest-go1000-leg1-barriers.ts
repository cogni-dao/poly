#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/backtest-go1000-leg1-barriers.ts
 * Purpose: 🚩 TAKER — PAYS FEE, BLOCKED ON PROD (PAPER ONLY) (fd={r:0.01, e:1}).
 *   Expanded >=300-event resolved crypto barrier OOS backtest (spike.5050) for
 *   go1000 Leg 1 ([0.01, 0.25] pre-touch barrier tail) + expanded Leg 2 barrier
 *   carry ([0.95, 0.995]) with Clone-First baseline, 3 structural pivots
 *   (GBM martingale drift, side-consistent conservative vol/t3, YES/NO + up/down
 *   + horizon slices), causal ex-ante strike selection, Trap #11 truncation
 *   audit, Brier calibration, and Bonferroni trial correction.
 * Scope: Read-only CLI under scripts/quant/ only; Node 22 --permission safe
 *   (node:fs, node:path, node:url + global fetch only); never imported by runtime.
 * Invariants:
 *   - 🚩 TAKER — PAYS FEE, BLOCKED ON PROD (PAPER ONLY) (fd={r:0.01, e:1}).
 *   - Strictly causal Binance klines (closeMs <= t_signal * 1000).
 *   - Ex-ante strike picker uses only windowStartSec klines (zero winnerIdx look-ahead).
 *   - Spot-past-barrier and t_signal >= t_touch - 120s both block pre-touch entries.
 *   - result.json capped <= 11,800 B (avoids bug.5369 Cloudflare HTTP 502 above ~14.3 KiB).
 * Links: https://poly.cognidao.org/work/items/spike.5050,
 *   https://poly.cognidao.org/knowledge/trader-go1000,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const STRATEGY_FLAG =
	"🚩 TAKER — PAYS FEE, BLOCKED ON PROD (PAPER ONLY)";
export const LIVE_FD = { r: 0.01, e: 1, to: true } as const;
export const MAX_RESULT_BYTES = 11_800;

const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";

export interface ParsedBarrierSpec {
	family: "crypto_barrier";
	symbol: string;
	barrier: number;
	touchDir: "up" | "down";
	windowStartSec: number;
}

export interface Kline {
	openMs: number;
	open: number;
	high: number;
	low: number;
	close: number;
	closeMs: number;
}

export interface BarrierMarketCandidate {
	conditionId: string;
	eventId: string;
	eventSlug: string;
	title: string;
	endSec: number;
	startSec: number | null;
	outcomes: [string, string];
	tokenIds: [string, string];
	winnerIdx: 0 | 1;
	spec: ParsedBarrierSpec;
}

export interface BarrierSignalInput {
	pAsk: number;
	spot: number;
	barrier: number;
	touchDir: "up" | "down";
	sigma7d: number;
	sigma24h: number;
	tRemSec: number;
	alreadyTouched: boolean;
	isNo: boolean;
	minEdge?: number;
	maxPrice?: number;
	mode: "clone_pr972" | "gbm_martingale" | "side_consistent_conservative";
}

export interface SignalResult {
	trigger: boolean;
	modelProb: number;
	unitFee: number;
	edge: number;
	reason: string;
}

export interface BacktestTrade {
	conditionId: string;
	eventId: string;
	symbol: string;
	outcome: string;
	isNo: boolean;
	touchDir: "up" | "down";
	horizonBucket: "le_7d" | "gt_7d";
	leg: "L1_clone" | "L1_gbm" | "L1_cons" | "L2_barrier";
	signalTs: number;
	execTs: number;
	endSec: number;
	pSignal: number;
	pExec: number;
	modelProb: number;
	won: boolean;
	notionalUsd: number;
	feeUsd: number;
	netPnlUsd: number;
	title: string;
}

export interface ClusteredStats {
	nMarkets: number;
	nEvents: number;
	notionalUsd: number;
	netPnlUsd: number;
	roiPct: number;
	winRatePct: number;
	avgPrice: number;
	avgModelProb: number;
	calibGapMktC: number;
	calibGapModelC: number;
	modelBrier: number | null;
	mktBrier: number | null;
	eventTStat: number;
	exBest3Usd: number;
	exBest5Usd: number;
	maxDrawdownUsd: number;
	h1PnlUsd: number;
	h2PnlUsd: number;
}

export interface Leg1Verdict {
	verdict: "CONDITIONAL_GO" | "UNPROVEN" | "BASELINE_REJECTED";
	flag: string;
	trialCount: number;
	tBonf: number;
	testedScope: string;
	notTested: string;
	reopenCondition: string;
	reasons: string[];
}

export interface Leg1CliArgs {
	targetEvents: number;
	daysBack: number;
	maxMarkets: number;
	softDeadlineSec: number;
}

const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const clamp01 = (p: number): number =>
	Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 0.5;
const sleep = (ms: number): Promise<void> =>
	new Promise((res) => setTimeout(res, ms));

/** Standard normal CDF (Abramowitz & Stegun 26.2.17). */
export function normCdf(x: number): number {
	if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
	const t = 1 / (1 + 0.2316419 * Math.abs(x));
	const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
	const p =
		d *
		t *
		(0.31938153 +
			t *
				(-0.356563782 +
					t * (1.781477937 + t * (-1.821255978 + 1.330274429 * t))));
	return x >= 0 ? 1 - p : p;
}

/** Inverse standard normal CDF (Acklam rational approximation, max err < 1.15e-9). */
export function normInv(p: number): number {
	if (p <= 0) return Number.NEGATIVE_INFINITY;
	if (p >= 1) return Number.POSITIVE_INFINITY;
	const a = [
		-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269,
		-30.66479806614716, 2.506628277459239,
	] as const;
	const b = [
		-54.47609879822406, 161.5858368580409, -155.6989798598866,
		66.80131188771972, -13.28068155288572,
	] as const;
	const c = [
		-0.007784894002430293, -0.3223964580411365, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	] as const;
	const d = [
		0.007784695709041462, 0.3224671290700398, 2.445134137142996,
		3.754408661907416,
	] as const;
	const plow = 0.02425;
	if (p < plow) {
		const q = Math.sqrt(-2 * Math.log(p));
		return (
			(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
			((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
		);
	}
	if (p > 1 - plow) {
		return -normInv(1 - p);
	}
	const q = p - 0.5;
	const r = q * q;
	return (
		((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) *
			q) /
		(((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
	);
}

/** Bonferroni one-sided z threshold max(zFloor, Phi^-1(1 - 0.05 / N)). */
export function bonferroniTThreshold(trialCount: number, zFloor = 2): number {
	const n = Math.max(1, Math.floor(trialCount));
	return r2(Math.max(zFloor, normInv(1 - 0.05 / n)));
}

/** Variance-1 Student-t (nu=3) CDF evaluated at standardized z. */
export function studentT3Cdf(z: number): number {
	if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
	const s3 = Math.sqrt(3);
	const x = z * s3;
	return (
		0.5 + (1 / Math.PI) * (x / (s3 * (1 + (x * x) / 3)) + Math.atan(x / s3))
	);
}

/** Live Polymarket crypto taker fee fd={r:0.01, e:1, to:true}, rounded to 5 dp. */
export function calcLiveTakerFee(shares: number, price: number): number {
	if (shares <= 0 || !Number.isFinite(price) || price <= 0 || price >= 1) {
		return 0;
	}
	return (
		Math.round(shares * LIVE_FD.r * (price * (1 - price)) ** LIVE_FD.e * 1e5) /
		1e5
	);
}

/** Zero-drift Brownian reflection one-touch probability (matches PR #972). */
export function oneTouchReflectionProb(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	tRemYears: number,
	useT3 = false,
): number {
	if (spot <= 0 || barrier <= 0 || sigmaAnn <= 0 || tRemYears <= 0) return 0;
	const d = Math.abs(Math.log(barrier / spot));
	const vt = sigmaAnn * Math.sqrt(tRemYears);
	const cdf = useT3 ? studentT3Cdf : normCdf;
	return clamp01(2 * (1 - cdf(d / vt)));
}

function expScaledNormCdf(scale: number, z: number): number {
	if (z >= -8) {
		if (scale > 700) return 1;
		return Math.exp(scale) * normCdf(z);
	}
	const absZ = Math.abs(z);
	const logApprox =
		scale - 0.5 * z * z - Math.log(absZ) - 0.5 * Math.log(2 * Math.PI);
	if (logApprox < -700) return 0;
	if (logApprox > 0) return 1;
	return Math.exp(logApprox);
}

/** Exact asymmetric GBM martingale (r=0, m=-0.5*sigma^2) one-touch probability. */
export function oneTouchGbmProb(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	tRemYears: number,
	touchDir: "up" | "down",
): number {
	if (spot <= 0 || barrier <= 0 || sigmaAnn <= 0 || tRemYears <= 0) return 0;
	if (touchDir === "up" && spot >= barrier) return 1;
	if (touchDir === "down" && spot <= barrier) return 1;
	const vt = sigmaAnn * Math.sqrt(tRemYears);
	const halfSig2T = 0.5 * sigmaAnn * sigmaAnn * tRemYears;
	if (touchDir === "up") {
		const b = Math.log(barrier / spot);
		return clamp01(
			normCdf((-b - halfSig2T) / vt) +
				expScaledNormCdf(-b, (-b + halfSig2T) / vt),
		);
	}
	const a = Math.log(spot / barrier);
	return clamp01(
		normCdf((-a + halfSig2T) / vt) + expScaledNormCdf(a, (-a - halfSig2T) / vt),
	);
}

/** Causal spot-past-barrier touch check. */
export function isSpotCrossedBarrier(
	touchDir: "up" | "down",
	spot: number,
	barrier: number,
): boolean {
	if (spot <= 0 || barrier <= 0) return false;
	return touchDir === "up" ? spot >= barrier : spot <= barrier;
}

/** Evaluate Leg 1 barrier tail signal under clone_pr972, gbm_martingale, or side_consistent_conservative. */
export function evaluateBarrierTailVariant(
	inp: BarrierSignalInput,
): SignalResult {
	const minEdge = inp.minEdge ?? 0.03;
	const maxPrice = inp.maxPrice ?? 0.25;
	const unitFee = calcLiveTakerFee(1, inp.pAsk);
	if (
		inp.alreadyTouched ||
		isSpotCrossedBarrier(inp.touchDir, inp.spot, inp.barrier)
	) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "post_touch_blocked",
		};
	}
	if (inp.tRemSec < 21_600) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "rem_lt_6h",
		};
	}
	if (inp.pAsk < 0.01 || inp.pAsk > maxPrice) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "price_out_of_band",
		};
	}
	if (
		!Number.isFinite(inp.sigma7d) ||
		!Number.isFinite(inp.sigma24h) ||
		inp.sigma7d <= 0 ||
		inp.sigma24h <= 0
	) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "invalid_sigma",
		};
	}
	const sMin = Math.min(inp.sigma7d, inp.sigma24h);
	const sMax = Math.max(inp.sigma7d, inp.sigma24h);
	const tYr = inp.tRemSec / (365 * 86_400);

	let modelProb: number;
	if (inp.mode === "clone_pr972") {
		const pT = oneTouchReflectionProb(inp.spot, inp.barrier, sMin, tYr, false);
		modelProb = inp.isNo ? 1 - pT : pT;
	} else if (inp.mode === "gbm_martingale") {
		const pT = oneTouchGbmProb(inp.spot, inp.barrier, sMin, tYr, inp.touchDir);
		modelProb = inp.isNo ? 1 - pT : pT;
	} else {
		// Side-consistent conservative: YES takes lowest touch prob; NO takes highest touch prob (max sigma + t3).
		if (!inp.isNo) {
			modelProb = Math.min(
				oneTouchReflectionProb(inp.spot, inp.barrier, sMin, tYr, false),
				oneTouchGbmProb(inp.spot, inp.barrier, sMin, tYr, inp.touchDir),
			);
		} else {
			const maxPTouch = Math.max(
				oneTouchReflectionProb(inp.spot, inp.barrier, sMax, tYr, false),
				oneTouchReflectionProb(inp.spot, inp.barrier, sMax, tYr, true),
				oneTouchGbmProb(inp.spot, inp.barrier, sMax, tYr, inp.touchDir),
			);
			modelProb = 1 - maxPTouch;
		}
	}
	const edge = modelProb - inp.pAsk - unitFee;
	return {
		trigger: edge >= minEdge,
		modelProb: r4(modelProb),
		unitFee: r4(unitFee),
		edge: r4(edge),
		reason: edge >= minEdge ? "ok" : "edge_below_min",
	};
}

/** Leg 2 carry signal clone for expanded barrier corpus verification. */
export function evaluateCarrySignal(inp: {
	pAsk: number;
	spot: number;
	barrier: number;
	touchDir: "up" | "down";
	sigma7d: number;
	sigma24h: number;
	tRemSec: number;
	isNo: boolean;
	minCarryEdge?: number;
}): SignalResult {
	const minCarryEdge = inp.minCarryEdge ?? 0.005;
	const unitFee = calcLiveTakerFee(1, inp.pAsk);
	if (inp.pAsk < 0.95 || inp.pAsk > 0.995) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "price_out_of_band",
		};
	}
	if (inp.tRemSec <= 0 || inp.tRemSec > 7 * 86_400) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "rem_out_of_bounds",
		};
	}
	if (inp.sigma7d <= 0 || inp.sigma24h <= 0) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "invalid_sigma",
		};
	}
	const tYr = inp.tRemSec / (365 * 86_400);
	const wrap = (p: number) => (inp.isNo ? 1 - p : p);
	const modelProb = Math.min(
		wrap(
			oneTouchReflectionProb(inp.spot, inp.barrier, inp.sigma7d, tYr, false),
		),
		wrap(
			oneTouchReflectionProb(inp.spot, inp.barrier, inp.sigma24h, tYr, false),
		),
		wrap(oneTouchReflectionProb(inp.spot, inp.barrier, inp.sigma7d, tYr, true)),
		wrap(
			oneTouchReflectionProb(inp.spot, inp.barrier, inp.sigma24h, tYr, true),
		),
	);
	const edge = modelProb - inp.pAsk - unitFee;
	return {
		trigger: edge >= minCarryEdge,
		modelProb: r4(modelProb),
		unitFee: r4(unitFee),
		edge: r4(edge),
		reason: edge >= minCarryEdge ? "ok" : "edge_below_min",
	};
}

/** Strictly causal ex-ante strike picker per event (zero winnerIdx access). */
export function pickEventMarketsCausal(
	markets: readonly BarrierMarketCandidate[],
	spotAtOpenByMarket: ReadonlyMap<string, { spot: number; sigma7d: number }>,
	maxPerEvent = 2,
): BarrierMarketCandidate[] {
	if (markets.length <= maxPerEvent) return [...markets];
	const scored = markets.map((m) => {
		const st = spotAtOpenByMarket.get(m.conditionId);
		const tYr = Math.max(
			1 / 365,
			(m.endSec - m.spec.windowStartSec) / (365 * 86_400),
		);
		const pOpen =
			st && st.spot > 0 && st.sigma7d > 0
				? oneTouchGbmProb(
						st.spot,
						m.spec.barrier,
						st.sigma7d,
						tYr,
						m.spec.touchDir,
					)
				: 0.5;
		const inTailZone =
			(pOpen >= 0.03 && pOpen <= 0.45) || (pOpen >= 0.55 && pOpen <= 0.97);
		const dist = Math.min(Math.abs(pOpen - 0.25), Math.abs(pOpen - 0.75));
		return { m, pOpen, inTailZone, dist };
	});
	scored.sort((a, b) => {
		if (a.inTailZone !== b.inTailZone) return a.inTailZone ? -1 : 1;
		return a.dist - b.dist;
	});
	return scored.slice(0, maxPerEvent).map((x) => x.m);
}

/** Aggregate trade outcomes with event clustering, Brier calibration, and H1/H2 split. */
export function computeEventClusteredStats(
	trades: readonly BacktestTrade[],
): ClusteredStats {
	if (trades.length === 0) {
		return {
			nMarkets: 0,
			nEvents: 0,
			notionalUsd: 0,
			netPnlUsd: 0,
			roiPct: 0,
			winRatePct: 0,
			avgPrice: 0,
			avgModelProb: 0,
			calibGapMktC: 0,
			calibGapModelC: 0,
			modelBrier: null,
			mktBrier: null,
			eventTStat: 0,
			exBest3Usd: 0,
			exBest5Usd: 0,
			maxDrawdownUsd: 0,
			h1PnlUsd: 0,
			h2PnlUsd: 0,
		};
	}
	const byEvent = new Map<
		string,
		{ pnl: number; notional: number; endSec: number }
	>();
	let notional = 0;
	let netPnl = 0;
	let wins = 0;
	let sumP = 0;
	let sumMp = 0;
	let sumBrierModel = 0;
	let sumBrierMkt = 0;
	const uniqueMkts = new Set<string>();
	for (const t of trades) {
		uniqueMkts.add(t.conditionId);
		notional += t.notionalUsd;
		netPnl += t.netPnlUsd;
		const y = t.won ? 1 : 0;
		if (t.won) wins++;
		sumP += t.pExec;
		sumMp += t.modelProb;
		sumBrierModel += (t.modelProb - y) ** 2;
		sumBrierMkt += (t.pExec - y) ** 2;
		const ev = byEvent.get(t.eventId) ?? {
			pnl: 0,
			notional: 0,
			endSec: t.endSec,
		};
		ev.pnl += t.netPnlUsd;
		ev.notional += t.notionalUsd;
		if (t.endSec > ev.endSec) ev.endSec = t.endSec;
		byEvent.set(t.eventId, ev);
	}
	const evs = [...byEvent.values()].sort((a, b) => a.endSec - b.endSec);
	const evRets = evs.map((e) => (e.notional > 0 ? e.pnl / e.notional : 0));
	const meanRet = evRets.reduce((s, x) => s + x, 0) / evRets.length;
	let eventTStat = 0;
	if (evs.length >= 2) {
		const variance =
			evRets.reduce((s, x) => s + (x - meanRet) * (x - meanRet), 0) /
			(evRets.length - 1);
		const sd = Math.sqrt(Math.max(0, variance));
		if (sd > 0) eventTStat = (meanRet / sd) * Math.sqrt(evRets.length);
	}
	const desc = evs.map((e) => e.pnl).sort((a, b) => b - a);
	const mid = Math.floor(evs.length / 2);
	let eq = 0;
	let peak = 0;
	let maxDd = 0;
	for (const e of evs) {
		eq += e.pnl;
		if (eq > peak) peak = eq;
		if (peak - eq > maxDd) maxDd = peak - eq;
	}
	const avgP = sumP / trades.length;
	const avgMp = sumMp / trades.length;
	const wr = wins / trades.length;
	return {
		nMarkets: uniqueMkts.size,
		nEvents: evs.length,
		notionalUsd: r2(notional),
		netPnlUsd: r2(netPnl),
		roiPct: notional > 0 ? r2((netPnl / notional) * 100) : 0,
		winRatePct: r2(wr * 100),
		avgPrice: r4(avgP),
		avgModelProb: r4(avgMp),
		calibGapMktC: r2((wr - avgP) * 100),
		calibGapModelC: r2((wr - avgMp) * 100),
		modelBrier: r4(sumBrierModel / trades.length),
		mktBrier: r4(sumBrierMkt / trades.length),
		eventTStat: r2(eventTStat),
		exBest3Usd: r2(desc.slice(3).reduce((s, x) => s + x, 0)),
		exBest5Usd: r2(desc.slice(5).reduce((s, x) => s + x, 0)),
		maxDrawdownUsd: r2(maxDd),
		h1PnlUsd: r2(evs.slice(0, mid).reduce((s, e) => s + e.pnl, 0)),
		h2PnlUsd: r2(evs.slice(mid).reduce((s, e) => s + e.pnl, 0)),
	};
}

/** Scoped verdict classifier with Bonferroni threshold and Type-II epistemic guardrails. */
export function classifyLeg1Verdict(
	variants: ReadonlyArray<{ name: string; stats60s: ClusteredStats }>,
	sampledEvents: number,
	trialCount: number,
): Leg1Verdict {
	const tBonf = bonferroniTThreshold(trialCount, 2);
	const testedScope = `Resolved BTC/ETH/SOL/XRP crypto_barrier events (sampledEvents=${sampledEvents}), /v2/trades prints at +60s delay, fd={r:0.01, e:1}, strictly pre-touch (TAKER paper-only).`;
	const notTested =
		"Live CLOB L2 orderbook depth/slippage on historical tails, Deribit SVI smile, post-touch snipes, and markets truncated past 1,000 newest prints.";
	const reopenCondition =
		"Use un-truncated CLOB L2 orderbook archive or live Deribit SVI/implied-vol barrier pricing, plus separate live paper canary if a variant clears Bonferroni.";

	const winners: string[] = [];
	const tested: Array<{ name: string; s: ClusteredStats }> = [];
	for (const v of variants) {
		const s = v.stats60s;
		if (s.nEvents >= 30) tested.push({ name: v.name, s });
		if (
			s.nEvents >= 30 &&
			s.netPnlUsd > 0 &&
			s.h1PnlUsd > 0 &&
			s.h2PnlUsd > 0 &&
			s.exBest3Usd > 0 &&
			s.eventTStat >= tBonf
		) {
			winners.push(
				`${v.name}: +$${s.netPnlUsd} (nEv=${s.nEvents}, t=${s.eventTStat}>=${tBonf}, H1=${s.h1PnlUsd}/H2=${s.h2PnlUsd}, exB3=${s.exBest3Usd})`,
			);
		}
	}
	if (winners.length > 0) {
		return {
			verdict: "CONDITIONAL_GO",
			flag: STRATEGY_FLAG,
			trialCount,
			tBonf,
			testedScope,
			notTested,
			reopenCondition,
			reasons: winners,
		};
	}
	if (
		tested.length === variants.length &&
		variants.length > 0 &&
		tested.every(
			(x) => x.s.netPnlUsd <= 0 || x.s.h2PnlUsd <= 0 || x.s.exBest3Usd <= 0,
		)
	) {
		return {
			verdict: "BASELINE_REJECTED",
			flag: STRATEGY_FLAG,
			trialCount,
			tBonf,
			testedScope,
			notTested,
			reopenCondition,
			reasons: tested.map(
				(x) =>
					`${x.name} rejected at +60s (nEv=${x.s.nEvents}, net=$${x.s.netPnlUsd}, H1=${x.s.h1PnlUsd}/H2=${x.s.h2PnlUsd}, exB3=${x.s.exBest3Usd}, t=${x.s.eventTStat} vs tBonf=${tBonf}); scoped strictly to these free-HV prototype rulesets.`,
			),
		};
	}
	return {
		verdict: "UNPROVEN",
		flag: STRATEGY_FLAG,
		trialCount,
		tBonf,
		testedScope,
		notTested,
		reopenCondition,
		reasons: variants.map(
			(v) =>
				`${v.name}: nEv=${v.stats60s.nEvents}, net=$${v.stats60s.netPnlUsd}, H1=${v.stats60s.h1PnlUsd}/H2=${v.stats60s.h2PnlUsd}, exB3=${v.stats60s.exBest3Usd}, t=${v.stats60s.eventTStat} (tBonf=${tBonf})`,
		),
	};
}

export function parseLeg1CliArgs(argv: readonly string[]): Leg1CliArgs {
	const getFlag = (name: string, def: number): number => {
		const idx = argv.indexOf(name);
		if (idx === -1) return def;
		const v = Number(argv[idx + 1]);
		if (!Number.isFinite(v) || v <= 0) {
			throw new Error(`invalid ${name}: ${argv[idx + 1]}`);
		}
		return Math.floor(v);
	};
	return {
		targetEvents: Math.max(50, getFlag("--target-events", 350)),
		daysBack: Math.max(60, getFlag("--days", 180)),
		maxMarkets: Math.max(100, getFlag("--max-markets", 550)),
		softDeadlineSec: Math.max(120, getFlag("--soft-deadline-s", 640)),
	};
}

// --- Parsing & Network ---

const MONTHS: Record<string, number> = {
	jan: 0,
	january: 0,
	feb: 1,
	february: 1,
	mar: 2,
	march: 2,
	apr: 3,
	april: 3,
	may: 4,
	jun: 5,
	june: 5,
	jul: 6,
	july: 6,
	aug: 7,
	august: 7,
	sep: 8,
	sept: 8,
	september: 8,
	oct: 9,
	october: 9,
	nov: 10,
	november: 10,
	dec: 11,
	december: 11,
};

function parseSymbol(text: string): string | null {
	const t = text.toLowerCase();
	if (/\b(bitcoin|btc)\b/.test(t)) return "BTCUSDT";
	if (/\b(ethereum|eth)\b/.test(t)) return "ETHUSDT";
	if (/\b(solana|sol)\b/.test(t)) return "SOLUSDT";
	if (/\b(xrp|ripple)\b/.test(t)) return "XRPUSDT";
	return null;
}

function parseUsd(raw: string): number | null {
	const m = raw
		.trim()
		.replace(/[$,]/g, "")
		.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
	if (!m) return null;
	const v = Number(m[1]);
	if (!Number.isFinite(v) || v <= 0) return null;
	const u = (m[2] ?? "").toLowerCase();
	return u === "k" ? v * 1000 : u === "m" ? v * 1e6 : v;
}

function parseTitleStartSec(title: string, endSec: number): number | null {
	const ed =
		endSec > 0 ? new Date(endSec * 1000) : new Date("2026-12-30T00:00:00Z");
	const ry = ed.getUTCFullYear();
	const mR = title.match(
		/\b(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\s+(\d{1,2})\s*[–-]\s*(?:[a-z]+\s+)?\d{1,2}/i,
	);
	if (mR) {
		const mo = MONTHS[(mR[1] ?? "").toLowerCase()];
		const day = Number(mR[2]);
		if (mo !== undefined && day >= 1 && day <= 31) {
			return Math.floor(
				Date.UTC(mo > ed.getUTCMonth() + 1 ? ry - 1 : ry, mo, day, 0, 0, 0) /
					1000,
			);
		}
	}
	const mM = title.match(
		/\bin\s+(january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+(\d{4}))?\b/i,
	);
	if (mM) {
		const mo = MONTHS[(mM[1] ?? "").toLowerCase()];
		if (mo !== undefined) {
			const yr = mM[2]
				? Number(mM[2])
				: mo > ed.getUTCMonth() + 1
					? ry - 1
					: ry;
			return Math.floor(Date.UTC(yr, mo, 1, 0, 0, 0) / 1000);
		}
	}
	const mO = title.match(
		/\bon\s+(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\s+(\d{1,2})\b/i,
	);
	if (mO) {
		const mo = MONTHS[(mO[1] ?? "").toLowerCase()];
		const day = Number(mO[2]);
		if (mo !== undefined && day >= 1 && day <= 31) {
			return Math.floor(
				Date.UTC(mo > ed.getUTCMonth() + 1 ? ry - 1 : ry, mo, day, 0, 0, 0) /
					1000,
			);
		}
	}
	return null;
}

function parseBarrierSpec(
	title: string,
	slug: string,
	evSlug: string,
	endSec: number,
	startSec: number | null,
	groupItemTitle = "",
): ParsedBarrierSpec | null {
	const text = `${title} ${groupItemTitle} ${slug} ${evSlug}`.toLowerCase();
	if (/\b(up or down|updown|5m|15m|5-minute|15-minute)\b/.test(text)) {
		return null;
	}
	const symbol = parseSymbol(text);
	if (!symbol) return null;
	const combinedTitle = `${title} ${groupItemTitle}`.trim();
	const isBarrier =
		/\b(reach|hit|dip to|dip below|touch|drop to|fall to|pump to|above .* by |below .* by |all[\s-]time high|ath)\b/.test(
			combinedTitle.toLowerCase(),
		) ||
		/\b(what price will .* hit|hit-on-|dip-to-|reach-)\b/.test(text) ||
		/[↑↓]\s*\$?[\d,]+/.test(combinedTitle);
	if (!isBarrier) return null;
	const m = title.match(
		/\b(reach|hit|dip to|dip below|drop to|fall to|pump to|touch|above|below)\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
	);
	const mA = !m
		? `${groupItemTitle} ${title}`.match(
				/([↑↓])\s*\$?([\d,]+(?:\.\d+)?[kKmM]?)/,
			)
		: null;
	const verb = (m?.[1] ?? mA?.[1] ?? "").toLowerCase();
	const barrier = m?.[2] ? parseUsd(m[2]) : mA?.[2] ? parseUsd(mA[2]) : null;
	if (!verb || !barrier) return null;
	const touchDir: "up" | "down" =
		verb === "↓" ||
		verb.startsWith("dip") ||
		verb.startsWith("drop") ||
		verb.startsWith("fall") ||
		verb === "below"
			? "down"
			: "up";
	const tw = parseTitleStartSec(title, endSec);
	const ws =
		tw && tw > 0
			? tw
			: startSec && startSec > 0
				? startSec
				: endSec - 30 * 86_400;
	return {
		family: "crypto_barrier",
		symbol,
		barrier,
		touchDir,
		windowStartSec: ws,
	};
}

interface GammaEvent {
	id?: string;
	slug?: string;
	startDate?: string;
	endDate?: string;
	markets?: Array<{
		conditionId?: string;
		question?: string;
		groupItemTitle?: string;
		slug?: string;
		startDate?: string;
		endDate?: string;
		createdAt?: string;
		outcomes?: string | string[];
		outcomePrices?: string | string[];
		clobTokenIds?: string | string[];
	}>;
}

interface TradeRow {
	token_id?: string;
	asset?: string;
	price?: number | string;
	timestamp?: number | string;
}

const hostState = new Map<string, { nextMs: number; inFlight: number }>();
const httpStats = { ok: 0, err: 0, retries: 0 };
let softDeadlineMs = Date.now() + 640_000;
const timeLeft = (): number => softDeadlineMs - Date.now();

async function fetchJson<T>(
	url: string,
	maxRetries = 2,
	minGapMs = 90,
	maxConc = 3,
): Promise<T | null> {
	if (timeLeft() < 14_000) return null;
	const host = new URL(url).host;
	let st = hostState.get(host);
	if (!st) {
		st = { nextMs: 0, inFlight: 0 };
		hostState.set(host, st);
	}
	while (st.inFlight >= maxConc) await sleep(20);
	st.inFlight++;
	try {
		for (let att = 0; att <= maxRetries; att++) {
			const now = Date.now();
			const wait = Math.max(0, st.nextMs - now);
			st.nextMs = Math.max(now, st.nextMs) + minGapMs;
			if (wait > 0) await sleep(wait);
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 18_000);
			try {
				const res = await fetch(url, {
					signal: ctrl.signal,
					headers: { "user-agent": "poly-go1000-leg1-barriers/1.0" },
				});
				clearTimeout(timer);
				if (res.status === 404) return null;
				if (res.status === 429 || res.status >= 500) {
					httpStats.retries++;
					if (att === maxRetries) {
						httpStats.err++;
						return null;
					}
					await sleep(450 * 2 ** att + Math.floor(Math.random() * 200));
					continue;
				}
				if (!res.ok) {
					httpStats.err++;
					return null;
				}
				httpStats.ok++;
				return (await res.json()) as T;
			} catch {
				clearTimeout(timer);
				httpStats.retries++;
				if (att === maxRetries) {
					httpStats.err++;
					return null;
				}
				await sleep(400 * 2 ** att);
			}
		}
		return null;
	} finally {
		st.inFlight--;
	}
}

async function mapPool<T, R>(
	items: readonly T[],
	conc: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let i = 0;
	await Promise.all(
		Array.from({ length: Math.min(conc, items.length) }, async () => {
			while (true) {
				const idx = i++;
				if (idx >= items.length || timeLeft() < 22_000) break;
				out[idx] = await fn(items[idx] as T);
			}
		}),
	);
	return out;
}

function parseStrList(raw: string | string[] | undefined): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function normTsSec(v: unknown): number {
	const n = Number(v);
	if (Number.isFinite(n) && n > 0) {
		return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
	}
	if (typeof v === "string") {
		const ms = Date.parse(v);
		if (Number.isFinite(ms)) return Math.floor(ms / 1000);
	}
	return 0;
}

function parseKlines(raw: unknown): Kline[] {
	if (!Array.isArray(raw)) return [];
	const out: Kline[] = [];
	for (const k of raw) {
		if (!Array.isArray(k) || k.length < 7) continue;
		out.push({
			openMs: num(k[0]),
			open: num(k[1]),
			high: num(k[2]),
			low: num(k[3]),
			close: num(k[4]),
			closeMs: num(k[6]),
		});
	}
	return out;
}

async function fetchHourlyHistory(
	symbol: string,
	startMs: number,
	endMs: number,
): Promise<Kline[]> {
	const all: Kline[] = [];
	let cur = Math.floor(startMs);
	for (let i = 0; i < 8 && cur < endMs; i++) {
		const qs = new URLSearchParams({
			symbol,
			interval: "1h",
			startTime: String(cur),
			endTime: String(Math.min(endMs, cur + 999 * 3_600_000)),
			limit: "1000",
		});
		const ks = parseKlines(
			await fetchJson<unknown[]>(
				`${BINANCE_API}/api/v3/klines?${qs}`,
				2,
				100,
				3,
			),
		);
		if (ks.length === 0) break;
		all.push(...ks);
		cur = Math.max(cur + 3_600_000, (ks.at(-1)?.openMs ?? endMs) + 3_600_000);
		if (ks.length < 950) break;
	}
	const dedup = new Map<number, Kline>();
	for (const k of all) dedup.set(k.openMs, k);
	return [...dedup.values()].sort((a, b) => a.openMs - b.openMs);
}

const k1mCache = new Map<string, Kline[]>();
async function get1mHour(symbol: string, tsSec: number): Promise<Kline[]> {
	const hourStartMs = Math.floor(tsSec / 3600) * 3_600_000;
	const key = `${symbol}:${hourStartMs}`;
	const hit = k1mCache.get(key);
	if (hit) return hit;
	const qs = new URLSearchParams({
		symbol,
		interval: "1m",
		startTime: String(hourStartMs),
		endTime: String(hourStartMs + 3_600_000),
		limit: "62",
	});
	const ks = parseKlines(
		await fetchJson<unknown[]>(`${BINANCE_API}/api/v3/klines?${qs}`, 2, 100, 3),
	);
	if (ks.length > 0 && k1mCache.size < 900) k1mCache.set(key, ks);
	return ks;
}

function realizedVol(
	hourly: readonly Kline[],
	tMs: number,
	hoursBack: number,
	minBars: number,
): number | null {
	const fromMs = tMs - hoursBack * 3_600_000;
	const bars = hourly.filter(
		(k) => k.closeMs <= tMs && k.openMs >= fromMs && k.close > 0 && k.open > 0,
	);
	if (bars.length < minBars) return null;
	const rets: number[] = [];
	for (let i = 1; i < bars.length; i++) {
		const a = bars[i - 1]?.close ?? 0;
		const b = bars[i]?.close ?? 0;
		if (a > 0 && b > 0) rets.push(Math.log(b / a));
	}
	if (rets.length < minBars - 1) return null;
	const m = rets.reduce((s, x) => s + x, 0) / rets.length;
	const v = rets.reduce((s, x) => s + (x - m) * (x - m), 0) / (rets.length - 1);
	return Math.sqrt(Math.max(0, v) * 8760);
}

function closedClose(bars: readonly Kline[], targetMs: number): number | null {
	let best: Kline | null = null;
	for (const k of bars) {
		if (k.closeMs <= targetMs) best = k;
		else break;
	}
	return best ? best.close : null;
}

async function findTouchSec(
	symbol: string,
	hourly: readonly Kline[],
	spec: ParsedBarrierSpec,
	endSec: number,
): Promise<number | null> {
	const wsMs = spec.windowStartSec * 1000;
	const endMs = (endSec + 3600) * 1000;
	const hits = (k: Kline): boolean =>
		spec.touchDir === "down" ? k.low <= spec.barrier : k.high >= spec.barrier;
	for (const hk of hourly) {
		if (hk.closeMs < wsMs) continue;
		if (hk.openMs > endMs) break;
		if (!hits(hk)) continue;
		const mBars = await get1mHour(symbol, Math.floor(hk.openMs / 1000));
		const firstM = mBars.find(
			(mk) => mk.closeMs >= wsMs && mk.openMs <= endMs && hits(mk),
		);
		if (firstM) return Math.floor(firstM.openMs / 1000);
		return Math.floor(hk.openMs / 1000);
	}
	return null;
}

async function discoverBarrierEvents(
	daysBack: number,
	targetEvents: number,
): Promise<{
	byEvent: Map<string, BarrierMarketCandidate[]>;
	scannedEvents: number;
	rawMarkets: number;
}> {
	const nowSec = Math.floor(Date.now() / 1000);
	const cutoffSec = nowSec - daysBack * 86_400;
	const seenCid = new Set<string>();
	const byEvent = new Map<string, BarrierMarketCandidate[]>();
	let scannedEvents = 0;
	let rawMarkets = 0;
	let oldestEndSeen = nowSec;

	const ingest = (evs: GammaEvent[]) => {
		scannedEvents += evs.length;
		for (const ev of evs) {
			const evSlug = String(ev.slug ?? "");
			const evId = String(ev.id ?? evSlug);
			for (const m of ev.markets ?? []) {
				const cid = String(m.conditionId ?? "").toLowerCase();
				if (!cid || seenCid.has(cid)) continue;
				const endSec = normTsSec(m.endDate ?? ev.endDate);
				if (endSec <= 0) continue;
				if (endSec < oldestEndSeen) oldestEndSeen = endSec;
				if (endSec < cutoffSec) continue;
				const outcomes = parseStrList(m.outcomes);
				const prices = parseStrList(m.outcomePrices).map(Number);
				const tokens = parseStrList(m.clobTokenIds);
				if (
					outcomes.length !== 2 ||
					prices.length !== 2 ||
					tokens.length !== 2
				) {
					continue;
				}
				let winnerIdx: 0 | 1 | null = null;
				if ((prices[0] ?? 0) >= 0.99 && (prices[1] ?? 1) <= 0.01) winnerIdx = 0;
				else if ((prices[1] ?? 0) >= 0.99 && (prices[0] ?? 1) <= 0.01) {
					winnerIdx = 1;
				}
				if (winnerIdx === null) continue;
				const title = String(m.question ?? "");
				const slug = String(m.slug ?? "");
				const startSec =
					normTsSec(m.startDate ?? ev.startDate ?? m.createdAt) || null;
				const spec = parseBarrierSpec(
					title,
					slug,
					evSlug,
					endSec,
					startSec,
					String(m.groupItemTitle ?? ""),
				);
				if (!spec) continue;
				seenCid.add(cid);
				rawMarkets++;
				const list = byEvent.get(evId) ?? [];
				list.push({
					conditionId: cid,
					eventId: evId,
					eventSlug: evSlug,
					title,
					endSec,
					startSec,
					outcomes: [outcomes[0] as string, outcomes[1] as string],
					tokenIds: [tokens[0] as string, tokens[1] as string],
					winnerIdx,
					spec,
				});
				byEvent.set(evId, list);
			}
		}
	};

	const stopTarget = Math.max(targetEvents + 150, 500);
	// 1) Up to 20 pages of closed hit-price events (2,000 events).
	for (let pg = 0; pg < 20; pg++) {
		if (byEvent.size >= stopTarget || timeLeft() < 520_000) break;
		const qs = new URLSearchParams({
			closed: "true",
			tag_slug: "hit-price",
			limit: "100",
			offset: String(pg * 100),
			order: "closedTime",
			ascending: "false",
		});
		const evs = await fetchJson<GammaEvent[]>(
			`${GAMMA_API}/events?${qs}`,
			2,
			90,
			2,
		);
		if (!Array.isArray(evs) || evs.length === 0) break;
		ingest(evs);
		if (evs.length < 100) break;
		if (pg >= 5 && oldestEndSeen < cutoffSec && byEvent.size >= targetEvents) {
			break;
		}
	}

	// 2) 15-day volume-ranked crypto-prices slices across lookback window.
	const nSlices = Math.ceil(daysBack / 15);
	for (let slice = 0; slice < nSlices; slice++) {
		if (byEvent.size >= stopTarget + 100) break;
		const sMin = new Date((cutoffSec + slice * 15 * 86_400) * 1000)
			.toISOString()
			.replace(/\.\d{3}Z$/, "Z");
		const sMax = new Date(
			Math.min(nowSec, cutoffSec + (slice + 1) * 15 * 86_400) * 1000,
		)
			.toISOString()
			.replace(/\.\d{3}Z$/, "Z");
		const qs = new URLSearchParams({
			closed: "true",
			tag_slug: "crypto-prices",
			end_date_min: sMin,
			end_date_max: sMax,
			limit: "100",
			order: "volume",
			ascending: "false",
		});
		const evs = await fetchJson<GammaEvent[]>(
			`${GAMMA_API}/events?${qs}`,
			2,
			95,
			2,
		);
		if (Array.isArray(evs) && evs.length > 0) ingest(evs);
	}

	return { byEvent, scannedEvents, rawMarkets };
}

function makeTrade(
	m: BarrierMarketCandidate,
	outIdx: 0 | 1,
	leg: BacktestTrade["leg"],
	signalTs: number,
	execTs: number,
	pSignal: number,
	pExec: number,
	modelProb: number,
	notionalUsd: number,
): BacktestTrade {
	const won = outIdx === m.winnerIdx;
	const shares = notionalUsd / pExec;
	const feeUsd = calcLiveTakerFee(shares, pExec);
	const netPnlUsd = shares * ((won ? 1 : 0) - pExec) - feeUsd;
	const outcome = m.outcomes[outIdx];
	return {
		conditionId: m.conditionId,
		eventId: m.eventId,
		symbol: m.spec.symbol,
		outcome,
		isNo: outcome.toLowerCase() === "no",
		touchDir: m.spec.touchDir,
		horizonBucket: m.endSec - signalTs <= 7 * 86_400 ? "le_7d" : "gt_7d",
		leg,
		signalTs,
		execTs,
		endSec: m.endSec,
		pSignal: r4(pSignal),
		pExec: r4(pExec),
		modelProb: r4(modelProb),
		won,
		notionalUsd,
		feeUsd: r4(feeUsd),
		netPnlUsd: r2(netPnlUsd),
		title: m.title.slice(0, 56),
	};
}

async function main(): Promise<void> {
	const startedMs = Date.now();
	const opts = parseLeg1CliArgs(process.argv.slice(2));
	softDeadlineMs = startedMs + opts.softDeadlineSec * 1000;

	const disc = await discoverBarrierEvents(opts.daysBack, opts.targetEvents);
	const allEvents = [...disc.byEvent.entries()]
		.map(([eventId, mkts]) => ({
			eventId,
			endSec: Math.max(...mkts.map((m) => m.endSec)),
			mkts,
		}))
		.sort((a, b) => a.endSec - b.endSec);

	// Stratified chronological event selection targeting >= targetEvents distinct events.
	const pickedEvents =
		allEvents.length <= opts.targetEvents
			? allEvents
			: Array.from({ length: opts.targetEvents }, (_, i) => {
					const idx = Math.round(
						(i * (allEvents.length - 1)) / Math.max(1, opts.targetEvents - 1),
					);
					return allEvents[idx] as (typeof allEvents)[number];
				});

	const symbols = [
		...new Set(pickedEvents.flatMap((e) => e.mkts.map((m) => m.spec.symbol))),
	];
	const earliestSec = Math.max(
		Math.floor(Date.now() / 1000) - (opts.daysBack + 45) * 86_400,
		pickedEvents.reduce(
			(mn, e) => Math.min(mn, ...e.mkts.map((m) => m.spec.windowStartSec)),
			Math.floor(Date.now() / 1000),
		) -
			8 * 86_400,
	);
	const hourlyBySym = new Map<string, Kline[]>();
	await mapPool(symbols, 3, async (sym) => {
		hourlyBySym.set(
			sym,
			await fetchHourlyHistory(sym, earliestSec * 1000, Date.now()),
		);
	});

	// Strictly causal ex-ante strike selection (max 2 markets/event if room, always >=1).
	const maxPerEvent = pickedEvents.length * 2 <= opts.maxMarkets ? 2 : 1;
	const selectedMarkets: BarrierMarketCandidate[] = [];
	for (const ev of pickedEvents) {
		const spotMap = new Map<string, { spot: number; sigma7d: number }>();
		for (const m of ev.mkts) {
			const h = hourlyBySym.get(m.spec.symbol) ?? [];
			const openMs = m.spec.windowStartSec * 1000;
			const sp = closedClose(h, openMs);
			const s7 = realizedVol(h, openMs, 168, 18);
			if (sp && s7) spotMap.set(m.conditionId, { spot: sp, sigma7d: s7 });
		}
		const chosen = pickEventMarketsCausal(ev.mkts, spotMap, maxPerEvent);
		selectedMarkets.push(...chosen);
	}
	const cappedMarkets = selectedMarkets.slice(0, opts.maxMarkets);
	const sampledEventIds = new Set(cappedMarkets.map((m) => m.eventId));

	const delays = [0, 60, 300] as const;
	const edges = [0.02, 0.03, 0.05] as const;
	const cloneByDelay: Record<number, BacktestTrade[]> = {
		0: [],
		60: [],
		300: [],
	};
	const cloneGrid: Record<string, BacktestTrade[]> = {
		"0.02": [],
		"0.03": [],
		"0.05": [],
	};
	const gbmByDelay: Record<number, BacktestTrade[]> = {
		0: [],
		60: [],
		300: [],
	};
	const consByDelay: Record<number, BacktestTrade[]> = {
		0: [],
		60: [],
		300: [],
	};
	const l2ByDelay: Record<number, BacktestTrade[]> = { 0: [], 60: [], 300: [] };

	let tapesWithRows = 0;
	let truncatedTapeMarkets = 0;
	let preTouchEligibleMarkets = 0;
	const eventsWithPreTouchTape = new Set<string>();

	await mapPool(cappedMarkets, 4, async (m) => {
		const hourly = hourlyBySym.get(m.spec.symbol) ?? [];
		if (hourly.length === 0) return;

		const raw = await fetchJson<{ data?: TradeRow[] }>(
			`${DATA_API}/v2/trades?condition=${m.conditionId}&taker_only=false&limit=1000`,
			2,
			80,
			4,
		);
		const rows = Array.isArray(raw?.data) ? raw.data : [];
		if (rows.length === 0) return;
		tapesWithRows++;
		if (rows.length >= 1000) truncatedTapeMarkets++;

		const tape = rows
			.map((r) => {
				const ts = normTsSec(r.timestamp);
				const price = num(r.price);
				const tok = String(r.token_id ?? r.asset ?? "");
				if (ts <= 0 || price <= 0 || price >= 1 || !tok) return null;
				return { ts, price, tok };
			})
			.filter(
				(x): x is { ts: number; price: number; tok: string } => x !== null,
			)
			.sort((a, b) => a.ts - b.ts);
		if (tape.length === 0) return;

		const hasBandPrint = tape.some(
			(t) =>
				(t.price >= 0.01 && t.price <= 0.25) ||
				(t.price >= 0.75 && t.price <= 0.995),
		);
		if (!hasBandPrint) return;

		const touchSec = await findTouchSec(
			m.spec.symbol,
			hourly,
			m.spec,
			m.endSec,
		);
		const hasPreTouchRow = tape.some(
			(t) => touchSec === null || t.ts < touchSec - 120,
		);
		if (hasPreTouchRow) {
			preTouchEligibleMarkets++;
			eventsWithPreTouchTape.add(m.eventId);
		}

		for (const outIdx of [0, 1] as const) {
			const isNo = m.outcomes[outIdx].toLowerCase() === "no";
			const targetTok = m.tokenIds[outIdx];
			const normTape = tape.map((t) => ({
				ts: t.ts,
				p: t.tok === targetTok ? t.price : 1 - t.price,
			}));
			const enteredClone = new Set<string>();
			let enteredGbm = false;
			let enteredCons = false;
			let enteredL2 = false;
			let lastScanTs = 0;

			for (let i = 0; i < normTape.length; i++) {
				const pt = normTape[i] as { ts: number; p: number };
				if (pt.ts - lastScanTs < 300) continue;
				const tRemSec = m.endSec - pt.ts;
				if (tRemSec <= 0) break;
				if (touchSec !== null && pt.ts >= touchSec - 120) continue;
				const maybeL1 =
					pt.p >= 0.01 &&
					pt.p <= 0.25 &&
					tRemSec >= 21_600 &&
					(enteredClone.size < edges.length || !enteredGbm || !enteredCons);
				const maybeL2 =
					pt.p >= 0.95 && pt.p <= 0.995 && tRemSec <= 7 * 86_400 && !enteredL2;
				if (!maybeL1 && !maybeL2) continue;

				lastScanTs = pt.ts;
				const s7 = realizedVol(hourly, pt.ts * 1000, 168, 18);
				const s24 = realizedVol(hourly, pt.ts * 1000, 24, 12);
				const spot1h = closedClose(hourly, pt.ts * 1000);
				if (!s7 || !s24 || !spot1h) continue;
				if (isSpotCrossedBarrier(m.spec.touchDir, spot1h, m.spec.barrier)) {
					continue;
				}

				const execAt = (d: number): { ts: number; p: number } | null => {
					if (d === 0) return { ts: pt.ts, p: pt.p };
					return (
						normTape.find(
							(x, idx) =>
								idx > i && x.ts >= pt.ts + d && x.ts <= pt.ts + d + 900,
						) ?? null
					);
				};

				const quickNeed1m =
					(maybeL1 &&
						evaluateBarrierTailVariant({
							pAsk: pt.p,
							spot: spot1h,
							barrier: m.spec.barrier,
							touchDir: m.spec.touchDir,
							sigma7d: s7,
							sigma24h: s24,
							tRemSec,
							alreadyTouched: false,
							isNo,
							minEdge: -0.02,
							mode: "clone_pr972",
						}).trigger) ||
					(maybeL2 &&
						evaluateCarrySignal({
							pAsk: pt.p,
							spot: spot1h,
							barrier: m.spec.barrier,
							touchDir: m.spec.touchDir,
							sigma7d: s7,
							sigma24h: s24,
							tRemSec,
							isNo,
							minCarryEdge: -0.005,
						}).trigger);
				if (!quickNeed1m) continue;

				const mBars = await get1mHour(m.spec.symbol, pt.ts);
				const spot = closedClose(mBars, pt.ts * 1000) ?? spot1h;
				if (isSpotCrossedBarrier(m.spec.touchDir, spot, m.spec.barrier)) {
					continue;
				}

				if (maybeL1) {
					for (const thr of edges) {
						const k = String(thr);
						if (enteredClone.has(k)) continue;
						const sig = evaluateBarrierTailVariant({
							pAsk: pt.p,
							spot,
							barrier: m.spec.barrier,
							touchDir: m.spec.touchDir,
							sigma7d: s7,
							sigma24h: s24,
							tRemSec,
							alreadyTouched: false,
							isNo,
							minEdge: thr,
							mode: "clone_pr972",
						});
						if (!sig.trigger) continue;
						enteredClone.add(k);
						const e60 = execAt(60);
						if (e60) {
							cloneGrid[k]?.push(
								makeTrade(
									m,
									outIdx,
									"L1_clone",
									pt.ts,
									e60.ts,
									pt.p,
									e60.p,
									sig.modelProb,
									50,
								),
							);
						}
						if (thr === 0.03) {
							for (const d of delays) {
								const ep = execAt(d);
								if (ep) {
									cloneByDelay[d]?.push(
										makeTrade(
											m,
											outIdx,
											"L1_clone",
											pt.ts,
											ep.ts,
											pt.p,
											ep.p,
											sig.modelProb,
											50,
										),
									);
								}
							}
						}
					}
					if (!enteredGbm) {
						const sig = evaluateBarrierTailVariant({
							pAsk: pt.p,
							spot,
							barrier: m.spec.barrier,
							touchDir: m.spec.touchDir,
							sigma7d: s7,
							sigma24h: s24,
							tRemSec,
							alreadyTouched: false,
							isNo,
							minEdge: 0.03,
							mode: "gbm_martingale",
						});
						if (sig.trigger) {
							enteredGbm = true;
							for (const d of delays) {
								const ep = execAt(d);
								if (ep) {
									gbmByDelay[d]?.push(
										makeTrade(
											m,
											outIdx,
											"L1_gbm",
											pt.ts,
											ep.ts,
											pt.p,
											ep.p,
											sig.modelProb,
											50,
										),
									);
								}
							}
						}
					}
					if (!enteredCons) {
						const sig = evaluateBarrierTailVariant({
							pAsk: pt.p,
							spot,
							barrier: m.spec.barrier,
							touchDir: m.spec.touchDir,
							sigma7d: s7,
							sigma24h: s24,
							tRemSec,
							alreadyTouched: false,
							isNo,
							minEdge: 0.03,
							mode: "side_consistent_conservative",
						});
						if (sig.trigger) {
							enteredCons = true;
							for (const d of delays) {
								const ep = execAt(d);
								if (ep) {
									consByDelay[d]?.push(
										makeTrade(
											m,
											outIdx,
											"L1_cons",
											pt.ts,
											ep.ts,
											pt.p,
											ep.p,
											sig.modelProb,
											50,
										),
									);
								}
							}
						}
					}
				}
				if (maybeL2) {
					const sig = evaluateCarrySignal({
						pAsk: pt.p,
						spot,
						barrier: m.spec.barrier,
						touchDir: m.spec.touchDir,
						sigma7d: s7,
						sigma24h: s24,
						tRemSec,
						isNo,
						minCarryEdge: 0.005,
					});
					if (sig.trigger) {
						enteredL2 = true;
						for (const d of delays) {
							const ep = execAt(d);
							if (ep) {
								l2ByDelay[d]?.push(
									makeTrade(
										m,
										outIdx,
										"L2_barrier",
										pt.ts,
										ep.ts,
										pt.p,
										ep.p,
										sig.modelProb,
										100,
									),
								);
							}
						}
					}
				}
			}
		}
	});

	const c60 = cloneByDelay[60] ?? [];
	const g60 = gbmByDelay[60] ?? [];
	const k60 = consByDelay[60] ?? [];
	const l260 = l2ByDelay[60] ?? [];

	const compactStats = (ts: readonly BacktestTrade[]) => {
		const s = computeEventClusteredStats(ts);
		return {
			n: s.nMarkets,
			ev: s.nEvents,
			pnl: s.netPnlUsd,
			roi: s.roiPct,
			wr: s.winRatePct,
			p: s.avgPrice,
			mp: s.avgModelProb,
			t: s.eventTStat,
			h1: s.h1PnlUsd,
			h2: s.h2PnlUsd,
			ex3: s.exBest3Usd,
			dd: s.maxDrawdownUsd,
			bM: s.modelBrier,
			bK: s.mktBrier,
		};
	};

	const mkSlices = (ts: readonly BacktestTrade[]) => ({
		yes: compactStats(ts.filter((t) => !t.isNo)),
		no: compactStats(ts.filter((t) => t.isNo)),
		up: compactStats(ts.filter((t) => t.touchDir === "up")),
		down: compactStats(ts.filter((t) => t.touchDir === "down")),
		le7d: compactStats(ts.filter((t) => t.horizonBucket === "le_7d")),
		gt7d: compactStats(ts.filter((t) => t.horizonBucket === "gt_7d")),
	});

	// Count every variant + grid + slice evaluated in this run.
	const trialCount = 12;
	const verdict = classifyLeg1Verdict(
		[
			{ name: "L1_clone_pr972", stats60s: computeEventClusteredStats(c60) },
			{ name: "L1_gbm_martingale", stats60s: computeEventClusteredStats(g60) },
			{
				name: "L1_side_consistent_conservative",
				stats60s: computeEventClusteredStats(k60),
			},
		],
		sampledEventIds.size,
		trialCount,
	);

	const ends = cappedMarkets.map((m) => m.endSec);
	const sampleTrades = [...c60, ...k60]
		.sort((a, b) => Math.abs(b.netPnlUsd) - Math.abs(a.netPnlUsd))
		.slice(0, 8)
		.map((t) => ({
			l: t.leg,
			o: t.outcome,
			d: t.touchDir,
			ps: t.pSignal,
			pe: t.pExec,
			mp: t.modelProb,
			w: t.won,
			pnl: r1(t.netPnlUsd),
			t: t.title.slice(0, 34),
		}));

	const out: Record<string, unknown> = {
		flag: STRATEGY_FLAG,
		meta: {
			elapsedSec: r2((Date.now() - startedMs) / 1000),
			softDeadlineHit: timeLeft() < 22_000,
			httpStats,
			feeBasis: LIVE_FD,
			trialCount,
			tBonf: verdict.tBonf,
		},
		universe: {
			scannedEvents: disc.scannedEvents,
			rawEvents: disc.byEvent.size,
			rawMarkets: disc.rawMarkets,
			sampledEvents: sampledEventIds.size,
			sampledMarkets: cappedMarkets.length,
			tapesWithRows,
			truncatedTapeMarkets,
			preTouchEligibleMarkets,
			eventsWithPreTouchTape: eventsWithPreTouchTape.size,
			minEndDate:
				ends.length > 0
					? new Date(Math.min(...ends) * 1000).toISOString().slice(0, 10)
					: null,
			maxEndDate:
				ends.length > 0
					? new Date(Math.max(...ends) * 1000).toISOString().slice(0, 10)
					: null,
		},
		L1_clone: {
			d0: compactStats(cloneByDelay[0] ?? []),
			d60: compactStats(c60),
			d300: compactStats(cloneByDelay[300] ?? []),
			grid: Object.fromEntries(
				edges.map((e) => [String(e), compactStats(cloneGrid[String(e)] ?? [])]),
			),
			slices: mkSlices(c60),
		},
		L1_gbm: {
			d0: compactStats(gbmByDelay[0] ?? []),
			d60: compactStats(g60),
			d300: compactStats(gbmByDelay[300] ?? []),
		},
		L1_cons: {
			d0: compactStats(consByDelay[0] ?? []),
			d60: compactStats(k60),
			d300: compactStats(consByDelay[300] ?? []),
			slices: mkSlices(k60),
		},
		L2_barrier_exp: {
			d0: compactStats(l2ByDelay[0] ?? []),
			d60: compactStats(l260),
			d300: compactStats(l2ByDelay[300] ?? []),
		},
		verdict,
		sampleTrades,
	};

	let json = JSON.stringify(out);
	for (const keep of [4, 2, 0]) {
		if (Buffer.byteLength(json, "utf8") <= MAX_RESULT_BYTES) break;
		out.sampleTrades = keep > 0 ? sampleTrades.slice(0, keep) : undefined;
		json = JSON.stringify(out);
	}
	const outFile = process.env.POLY_RESEARCH_RESULT_FILE;
	if (outFile) {
		writeFileSync(outFile, json, "utf8");
		console.log(`[leg1-exp] wrote ${Buffer.byteLength(json, "utf8")} bytes`);
	} else {
		console.log(json);
	}
	console.log(
		`[leg1-exp] done ${STRATEGY_FLAG} verdict=${verdict.verdict} ev=${sampledEventIds.size} L1c=$${computeEventClusteredStats(c60).netPnlUsd} L1k=$${computeEventClusteredStats(k60).netPnlUsd} L2=$${computeEventClusteredStats(l260).netPnlUsd}`,
	);
}

const isMain =
	typeof process.argv[1] === "string" &&
	process.argv[1].length > 0 &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (process.env.POLY_RESEARCH_RESULT_FILE || isMain) {
	main().catch((err) => {
		console.error(
			"[leg1-exp] fatal:",
			err instanceof Error ? (err.stack ?? err.message) : String(err),
		);
		process.exit(1);
	});
}
