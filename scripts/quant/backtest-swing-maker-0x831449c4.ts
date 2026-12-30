#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: scripts/quant/backtest-swing-maker-0x831449c4.ts
 * Purpose: Independent OOS non-sports swing-maker prototype backtest & live L2 shadow
 *   audit (spike.5048) comparing 4 causal p_hat + patient maker BUY + passive +7c..+15c
 *   SELL (and MERGE-equiv pair-lock) pivots against negative control BP2a.
 * Scope: Read-only scripts/quant/ CLI; imports only ./polymarket-research-lib + node:*.
 * Invariants:
 *   - Trap #3: queries Gamma with end_date_max/min (never closedTime alone).
 *   - Trap #1: rejects any prices-history series with median(dt) > 900s.
 *   - Strictly causal ts <= t signals; DEV-only FLB fit; frozen newest-25% HOLDOUT.
 *   - Tick-snapped (0.01) passive orders, strict trade-through fills, $0 maker fee,
 *     diagnostic live-fd taker fees, finite-df Student-t Bonferroni, DSR, peak locked capital.
 * Links: https://poly.cognidao.org/work/items/spike.5048
 * @internal
 */
// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	cachedFetchJson,
	computeTakerFeePerShare,
	type FeeDescriptor,
	type GammaEventLike,
	getActiveEvents,
	getBook,
	getClobMarket,
	getPriceHistory,
	isEthicsBlocked,
	isSportsEvent,
	logit,
	mean,
	median,
	normCdf,
	type PriceHistoryPoint,
	parseCliFlag,
	parseJsonArray,
	quantile,
	saveJson,
	sigmoid,
	stddev,
} from "./polymarket-research-lib";

const GEO_RE =
	/\b(iran|iranian|blockade|war|bomb|sanction|israel|ukraine|russia|gaza|hamas|hezbollah|ceasefire|military strike|airstrike|invade|invasion|missile|nuclear|taiwan|north korea)\b/i;
const SHORT_CRYPTO_WEATHER_RE =
	/\b(highest temp|lowest temp|temperature|weather|rain|snow|celsius|fahrenheit|up or down|updown|5m|15m|5-minute|15-minute)\b/i;
const STAKE_USD = 100;
const R_MIN = 0.02;
const DEFAULT_FD: FeeDescriptor = { r: 0.01, e: 1, to: true };
const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10_000) / 10_000;
const toTs = (s?: string) => {
	const ms = Date.parse(s ?? "");
	return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
};

export type SplitName = "DEV" | "VAL" | "HOLDOUT";
export type Side = "YES" | "NO";

export interface SimMarket {
	eventId: string;
	eventTitle: string;
	eventEndTs: number;
	conditionId: string;
	title: string;
	category: string;
	negRisk: boolean;
	yesTokenId: string;
	settleYes: 0 | 1;
	startTs: number;
	endTs: number;
	pts: PriceHistoryPoint[];
	fd: FeeDescriptor;
	split: SplitName;
}

export interface SimTrade {
	arm: string;
	eventId: string;
	conditionId: string;
	split: SplitName;
	side: Side;
	entryTs: number;
	exitTs: number;
	entryPrice: number;
	exitPrice: number;
	exitType: "passive_sell" | "pair_lock" | "settle" | "max_hold";
	shares: number;
	costUsd: number;
	pnlUsd: number;
	ret: number;
	takerRetDiag: number;
	halfSpreadC: number | null;
	m1hC: number | null;
	m24hC: number | null;
	macroDriftC: number | null;
	mSettleC: number;
	mergedPairs?: number;
	totalLots?: number;
	sigSumYes?: number;
}

export interface SignalSpec {
	t: number;
	side: Side;
	buyLim: number;
	expireTs: number;
	sellTargetDelta: number;
	customSellLim?: number;
	sigSumYes?: number;
	pNowSide?: number;
}

export function roundToTick(
	p: number,
	tick = 0.01,
	mode: "floor" | "ceil" | "nearest" = "nearest",
): number {
	const scaled = p / tick;
	const k =
		mode === "floor"
			? Math.floor(scaled + 1e-9)
			: mode === "ceil"
				? Math.ceil(scaled - 1e-9)
				: Math.round(scaled);
	return Math.min(0.99, Math.max(0.01, r4(k * tick)));
}

export function classifyNonSports(text: string): string {
	const l = text.toLowerCase();
	if (
		/openai|anthropic|claude|grok|gemini|gpt|llama|deepseek|ai model|nvidia|apple|microsoft|google|meta|tesla|spacex|chip|semiconductor/.test(
			l,
		)
	)
		return "tech_ai";
	if (
		/\bfed\b|fomc|interest rate|bps|cpi|inflation|gdp|unemployment|payroll|recession|tariff|treasury|yield|central bank|ecb|boj|economy|macro|oil|gold|sp500|s&p|nasdaq|ipo|earnings/.test(
			l,
		)
	)
		return "macro_econ";
	if (
		/election|president|senate|house|governor|mayor|trump|biden|democrat|republican|congress|parliament|poll|approval|cabinet|minister|politics|shutdown|nominee|primary/.test(
			l,
		)
	)
		return "politics";
	if (
		/movie|box office|album|song|billboard|spotify|netflix|oscar|grammy|emmy|youtube|tiktok|celebrity|pop culture/.test(
			l,
		)
	)
		return "culture";
	return "other";
}

function medianDtSec(pts: readonly PriceHistoryPoint[]): number {
	if (pts.length < 4) return Number.POSITIVE_INFINITY;
	const dts: number[] = [];
	for (let i = 1; i < pts.length; i++) {
		const d = (pts[i]?.timestamp ?? 0) - (pts[i - 1]?.timestamp ?? 0);
		if (d > 0) dts.push(d);
	}
	return dts.length ? median(dts) : Number.POSITIVE_INFINITY;
}

function pxAtOrBefore(
	pts: readonly PriceHistoryPoint[],
	target: number,
	maxLag = 14_400,
): number | null {
	let lo = 0;
	let hi = pts.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const m = (lo + hi) >> 1;
		if ((pts[m]?.timestamp ?? 0) <= target) {
			ans = m;
			lo = m + 1;
		} else hi = m - 1;
	}
	if (ans < 0) return null;
	const p = pts[ans] as PriceHistoryPoint;
	return target - p.timestamp <= maxLag ? p.price : null;
}

function pxAtOrAfter(
	pts: readonly PriceHistoryPoint[],
	target: number,
	maxAhead = 14_400,
): number | null {
	let lo = 0;
	let hi = pts.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const m = (lo + hi) >> 1;
		if ((pts[m]?.timestamp ?? 0) >= target) {
			ans = m;
			hi = m - 1;
		} else lo = m + 1;
	}
	if (ans < 0) return null;
	const p = pts[ans] as PriceHistoryPoint;
	return p.timestamp - target <= maxAhead ? p.price : null;
}

function sidePx(yesP: number, side: Side): number {
	return side === "YES" ? yesP : 1 - yesP;
}

/** Strict trade-through passive fill simulator for BUY then passive SELL / pair-lock / settle. */
export function simulateSwingOrder(
	m: SimMarket,
	sig: SignalSpec,
	arm: string,
	pairLockMode = false,
	maxHoldSec = 0,
	holdToSettle = false,
	fillBuffer = 0.001,
	takerEntry = false,
): SimTrade | null {
	const pts = m.pts;
	let fillIdx = -1;
	let entryPrice = 0;
	let entryFee = 0;
	let shares = 0;
	if (takerEntry) {
		const tCap = Math.min(sig.t + 1800, m.endTs - 3600);
		for (let i = 0; i < pts.length; i++) {
			const pt = pts[i] as PriceHistoryPoint;
			if (pt.timestamp < sig.t) continue;
			if (pt.timestamp > tCap) break;
			fillIdx = i;
			break;
		}
		if (fillIdx < 0) return null;
		const fp = pts[fillIdx] as PriceHistoryPoint;
		entryPrice = roundToTick(
			Math.min(0.99, sidePx(fp.price, sig.side) + 0.01),
			0.01,
			"ceil",
		);
		if (entryPrice <= 0.01 || entryPrice >= 0.99) return null;
		entryFee = computeTakerFeePerShare(entryPrice, m.fd);
		shares = STAKE_USD / (entryPrice + entryFee);
	} else {
		const buyLim = roundToTick(sig.buyLim, 0.01, "floor");
		if (buyLim <= 0.01 || buyLim >= 0.99) return null;
		const endLim = Math.min(sig.expireTs, m.endTs - 3600);
		for (let i = 0; i < pts.length; i++) {
			const pt = pts[i] as PriceHistoryPoint;
			if (pt.timestamp <= sig.t) continue;
			if (pt.timestamp > endLim) break;
			const px = sidePx(pt.price, sig.side);
			if (px < buyLim - fillBuffer) {
				fillIdx = i;
				break;
			}
		}
		if (fillIdx < 0) return null;
		entryPrice = buyLim;
		shares = STAKE_USD / entryPrice;
	}
	const fillPt = pts[fillIdx] as PriceHistoryPoint;
	const entryTs = fillPt.timestamp;
	const settleSide = sig.side === "YES" ? m.settleYes : 1 - m.settleYes;
	const sellLim = roundToTick(
		sig.customSellLim ?? Math.min(0.99, entryPrice + sig.sellTargetDelta),
		0.01,
		"ceil",
	);
	const oppLim = roundToTick(Math.max(0.01, 1 - sellLim), 0.01, "floor");
	const exitDeadline =
		maxHoldSec > 0 ? Math.min(m.endTs, entryTs + maxHoldSec) : m.endTs;

	let exitTs = m.endTs;
	let exitPrice: number = settleSide;
	let exitType: SimTrade["exitType"] = "settle";
	if (!holdToSettle) {
		for (let j = fillIdx + 1; j < pts.length; j++) {
			const pt = pts[j] as PriceHistoryPoint;
			if (pt.timestamp > exitDeadline) break;
			const px = sidePx(pt.price, sig.side);
			const oppPx = 1 - px;
			if (px > sellLim + fillBuffer) {
				exitTs = pt.timestamp;
				exitPrice = sellLim;
				exitType = "passive_sell";
				break;
			}
			if (pairLockMode && oppPx < oppLim - fillBuffer) {
				exitTs = pt.timestamp;
				exitPrice = 1 - oppLim;
				exitType = "pair_lock";
				break;
			}
		}
	}
	if (exitType === "settle" && maxHoldSec > 0 && exitDeadline < m.endTs) {
		const mk = pxAtOrBefore(pts, exitDeadline, 86_400);
		if (mk !== null) {
			exitTs = exitDeadline;
			exitPrice = sidePx(mk, sig.side);
			exitType = "max_hold";
		}
	}
	const pnlUsd = shares * (exitPrice - entryPrice - entryFee);
	const tEntry = takerEntry ? entryPrice : Math.min(0.99, entryPrice + 0.01);
	const tEntryFee = takerEntry
		? entryFee
		: computeTakerFeePerShare(tEntry, m.fd);
	const tExit =
		exitType === "settle" ? exitPrice : Math.max(0.01, exitPrice - 0.01);
	const tExitFee =
		exitType === "settle" ? 0 : computeTakerFeePerShare(tExit, m.fd);
	const takerRetDiag =
		(tExit - tExitFee - (tEntry + tEntryFee)) / (tEntry + tEntryFee);

	const mPre = pxAtOrBefore(pts, entryTs - 60, 1800);
	const m1h = pxAtOrAfter(pts, entryTs + 3600, 3600);
	const m24h = pxAtOrAfter(pts, entryTs + 86_400, 14_400);
	const hs = mPre !== null ? (sidePx(mPre, sig.side) - entryPrice) * 100 : null;
	const m1v = m1h !== null ? (sidePx(m1h, sig.side) - entryPrice) * 100 : null;
	const m24v =
		m24h !== null ? (sidePx(m24h, sig.side) - entryPrice) * 100 : null;
	const mac =
		m24h !== null ? (settleSide - sidePx(m24h, sig.side)) * 100 : null;
	return {
		arm,
		eventId: m.eventId,
		conditionId: m.conditionId,
		split: m.split,
		side: sig.side,
		entryTs,
		exitTs,
		entryPrice,
		exitPrice,
		exitType,
		shares,
		costUsd: STAKE_USD,
		pnlUsd,
		ret: pnlUsd / STAKE_USD,
		takerRetDiag,
		halfSpreadC: hs,
		m1hC: m1v,
		m24hC: m24v,
		macroDriftC: mac,
		mSettleC: (settleSide - entryPrice) * 100,
		...(sig.sigSumYes !== undefined ? { sigSumYes: sig.sigSumYes } : {}),
	};
}

/** Arm 0: PR #960 BP2a blind two-sided pairing negative control (no p_hat, no SELL exits). */
export function runBp2aMarket(m: SimMarket): SimTrade | null {
	const pts = m.pts;
	if (pts.length < 15) return null;
	const h = 0.02;
	let qYes = 0;
	let qNo = 0;
	let cost = 0;
	let firstTs = 0;
	let i = 0;
	while (i < pts.length - 4) {
		const base = pts[i] as PriceHistoryPoint;
		const ref = base.price;
		if (ref < 0.08 || ref > 0.92) {
			i += 1;
			continue;
		}
		const yesBid = roundToTick(ref - h, 0.01, "floor");
		const noBid = roundToTick(1 - ref - h, 0.01, "floor");
		let filled = false;
		for (let j = i + 1; j < Math.min(pts.length, i + 25); j++) {
			const pt = pts[j] as PriceHistoryPoint;
			if (pt.timestamp - base.timestamp > 7200) break;
			if (pt.price < yesBid - 0.001 && qYes - qNo < 4) {
				qYes += 1;
				cost += yesBid;
				if (!firstTs) firstTs = pt.timestamp;
				i = j;
				filled = true;
				break;
			}
			if (pt.price > 1 - noBid + 0.001 && qNo - qYes < 4) {
				qNo += 1;
				cost += noBid;
				if (!firstTs) firstTs = pt.timestamp;
				i = j;
				filled = true;
				break;
			}
		}
		if (!filled) i += 2;
	}
	if (qYes + qNo < 4 || cost <= 0) return null;
	const val = qYes * m.settleYes + qNo * (1 - m.settleYes);
	const pnlRaw = val - cost;
	const ret = pnlRaw / cost;
	return {
		arm: "BP2a_NEGATIVE_CONTROL",
		eventId: m.eventId,
		conditionId: m.conditionId,
		split: m.split,
		side: qYes >= qNo ? "YES" : "NO",
		entryTs: firstTs,
		exitTs: m.endTs,
		entryPrice: cost / (qYes + qNo),
		exitPrice: val / (qYes + qNo),
		exitType: "settle",
		shares: qYes + qNo,
		costUsd: STAKE_USD,
		pnlUsd: STAKE_USD * ret,
		ret,
		takerRetDiag: ret - 0.02,
		halfSpreadC: null,
		m1hC: null,
		m24hC: null,
		macroDriftC: null,
		mSettleC: ret * 100,
	};
}

/** Arm 1: Strictly causal NegRisk cross-bracket simplex p_hat signals (ALL brackets included). */
export function computeNegRiskSimplexSignals(
	brackets: readonly SimMarket[],
	tpDelta = 0.1,
	maxLagSec = 7200,
): Map<string, SignalSpec[]> {
	const out = new Map<string, SignalSpec[]>();
	if (brackets.length < 3) return out;
	const tMin = Math.max(...brackets.map((b) => b.pts[0]?.timestamp ?? 0));
	const tMax = Math.min(...brackets.map((b) => b.endTs - 7200));
	if (tMax <= tMin) return out;
	for (let t = tMin; t <= tMax; t += 3600) {
		const prices: number[] = [];
		let ok = true;
		for (const b of brackets) {
			const p = pxAtOrBefore(b.pts, t, maxLagSec);
			if (p === null) {
				ok = false;
				break;
			}
			prices.push(p);
		}
		if (!ok) continue;
		const sumYes = prices.reduce((s, p) => s + p, 0);
		if (sumYes > 0.97 && sumYes < 1.03) continue;
		for (let idx = 0; idx < brackets.length; idx++) {
			const m = brackets[idx] as SimMarket;
			const pY = prices[idx] as number;
			const pHatY = pY / sumYes;
			if (sumYes >= 1.03) {
				const pNo = 1 - pY;
				const pHatNo = 1 - pHatY;
				if (pNo >= 0.15 && pNo <= 0.85 && pHatNo - pNo >= 0.03) {
					const arr = out.get(m.conditionId) ?? [];
					arr.push({
						t,
						side: "NO",
						buyLim: Math.min(pNo - 0.01, pHatNo - 0.03),
						expireTs: t + 48 * 3600,
						sellTargetDelta: tpDelta,
						sigSumYes: sumYes,
						pNowSide: pNo,
					});
					out.set(m.conditionId, arr);
				}
			} else if (sumYes <= 0.97) {
				if (pY >= 0.15 && pY <= 0.85 && pHatY - pY >= 0.03) {
					const arr = out.get(m.conditionId) ?? [];
					arr.push({
						t,
						side: "YES",
						buyLim: Math.min(pY - 0.01, pHatY - 0.03),
						expireTs: t + 48 * 3600,
						sellTargetDelta: tpDelta,
						sigSumYes: sumYes,
						pNowSide: pY,
					});
					out.set(m.conditionId, arr);
				}
			}
		}
	}
	return out;
}

/** Arm 2: Causal 72h bounce-free median p_hat + Layer-2 jump freeze (blocks >16c shocks). */
export function computeOvershootSignals(m: SimMarket): SignalSpec[] {
	const pts = m.pts;
	const out: SignalSpec[] = [];
	if (pts.length < 24) return out;
	const tStart = (pts[0]?.timestamp ?? 0) + 72 * 3600;
	const tEnd = m.endTs - 7200;
	for (let t = tStart; t <= tEnd; t += 3600) {
		const winYes: number[] = [];
		for (const pt of pts) {
			if (pt.timestamp >= t) break;
			if (pt.timestamp >= t - 72 * 3600) winYes.push(pt.price);
		}
		if (winYes.length < 12) continue;
		const pNowY = pxAtOrBefore(pts, t, 7200);
		const pPrevY = pxAtOrBefore(pts, t - 3600, 7200);
		if (pNowY === null || pPrevY === null) continue;
		const ancY = median(winYes);
		for (const side of ["YES", "NO"] as const) {
			const anc = side === "YES" ? ancY : 1 - ancY;
			const pNow = sidePx(pNowY, side);
			const pPrev = sidePx(pPrevY, side);
			const d = anc - pNow;
			if (
				anc >= 0.2 &&
				anc <= 0.85 &&
				d >= 0.05 &&
				d <= 0.16 &&
				pNow >= pPrev - 0.01
			) {
				const buyLim = roundToTick(pNow - 0.01, 0.01, "floor");
				const sellLim = roundToTick(
					Math.min(0.99, Math.max(buyLim + 0.07, Math.min(buyLim + 0.1, anc))),
					0.01,
					"ceil",
				);
				out.push({
					t,
					side,
					buyLim,
					expireTs: t + 24 * 3600,
					sellTargetDelta: 0.1,
					customSellLim: sellLim,
				});
			}
		}
	}
	return out;
}

/** Fit 2-parameter logit FLB recalibration sigmoid(a + b * logit(p_NO)) strictly on DEV. */
export function fitDevLogitFlb(
	samples: readonly { pNo: number; yNo: 0 | 1 }[],
) {
	if (samples.length < 30) return { a: 0, b: 1, n: samples.length };
	let a = 0;
	let b = 1;
	const lr = 0.05;
	const l2 = 0.01;
	const n = samples.length;
	for (let ep = 0; ep < 250; ep++) {
		let ga = 0;
		let gb = 0;
		for (const s of samples) {
			const x = logit(s.pNo);
			const pred = sigmoid(a + b * x);
			const err = pred - s.yNo;
			ga += err;
			gb += err * x;
		}
		a -= lr * (ga / n + l2 * a);
		b -= lr * (gb / n + l2 * (b - 1));
	}
	return { a: r4(a), b: r4(b), n };
}

/** Arm 3: Causal skewed YES+NO pair-lock + immediate MERGE (maxImbalance=1, L2 >12c freeze). */
export function runCausalPairedLockMarket(
	m: SimMarket,
	pHatSeries: ReadonlyMap<number, number>,
): SimTrade | null {
	const pts = m.pts;
	if (pts.length < 24) return null;
	let qYes = 0;
	let qNo = 0;
	let cost = 0;
	let mergeProceeds = 0;
	let mergedPairs = 0;
	let totalLots = 0;
	let firstTs = 0;
	let freezeUntil = 0;
	const tStart = (pts[0]?.timestamp ?? 0) + 72 * 3600;
	const tEnd = m.endTs - 7200;
	for (let t = tStart; t <= tEnd; t += 3600) {
		if (t < freezeUntil) continue;
		const pNow = pxAtOrBefore(pts, t, 7200);
		const pPrev = pxAtOrBefore(pts, t - 3600, 7200);
		if (pNow !== null && pPrev !== null && Math.abs(pNow - pPrev) > 0.12) {
			freezeUntil = t + 6 * 3600;
			continue;
		}
		let pHat = pHatSeries.get(t);
		if (pHat === undefined) {
			const win: number[] = [];
			for (const pt of pts) {
				if (pt.timestamp >= t) break;
				if (pt.timestamp >= t - 72 * 3600) win.push(pt.price);
			}
			if (win.length < 12) continue;
			pHat = median(win);
		}
		const yesBid = roundToTick(pHat - 0.04, 0.01, "floor");
		const noBid = roundToTick(1 - pHat - 0.04, 0.01, "floor");
		if (yesBid < 0.05 || noBid < 0.05 || yesBid + noBid > 0.94) continue;
		for (const pt of pts) {
			if (pt.timestamp <= t) continue;
			if (pt.timestamp > t + 3600) break;
			if (pt.price < yesBid - 0.001 && qYes - qNo < 1) {
				qYes += 1;
				cost += yesBid;
				totalLots += 1;
				if (!firstTs) firstTs = pt.timestamp;
			} else if (pt.price > 1 - noBid + 0.001 && qNo - qYes < 1) {
				qNo += 1;
				cost += noBid;
				totalLots += 1;
				if (!firstTs) firstTs = pt.timestamp;
			}
			if (qYes > 0 && qNo > 0) {
				const pairs = Math.min(qYes, qNo);
				mergedPairs += pairs;
				mergeProceeds += pairs;
				qYes -= pairs;
				qNo -= pairs;
			}
		}
	}
	if (totalLots === 0 || cost <= 0) return null;
	const settleVal = qYes * m.settleYes + qNo * (1 - m.settleYes);
	const pnlRaw = mergeProceeds + settleVal - cost;
	const ret = pnlRaw / cost;
	return {
		arm: "PIVOT_3_CAUSAL_PAIRED_LOCK_MERGE",
		eventId: m.eventId,
		conditionId: m.conditionId,
		split: m.split,
		side: qYes >= qNo ? "YES" : "NO",
		entryTs: firstTs,
		exitTs: m.endTs,
		entryPrice: cost / totalLots,
		exitPrice: (mergeProceeds + settleVal) / totalLots,
		exitType:
			mergedPairs > 0 && 2 * mergedPairs >= totalLots ? "pair_lock" : "settle",
		shares: totalLots,
		costUsd: STAKE_USD,
		pnlUsd: STAKE_USD * ret,
		ret,
		takerRetDiag: ret - 0.02,
		halfSpreadC: null,
		m1hC: null,
		m24hC: null,
		macroDriftC: null,
		mSettleC: ret * 100,
		mergedPairs,
		totalLots,
	};
}

function runMarketSequential(
	m: SimMarket,
	sigs: readonly SignalSpec[],
	arm: string,
	pairLockMode = false,
	maxHoldSec = 0,
	holdToSettle = false,
	fillBuffer = 0.001,
	takerEntry = false,
): SimTrade[] {
	const trades: SimTrade[] = [];
	const sorted = [...sigs].sort((a, b) => a.t - b.t);
	let busyUntil = 0;
	for (const sig of sorted) {
		if (sig.t < busyUntil) continue;
		const tr = simulateSwingOrder(
			m,
			sig,
			arm,
			pairLockMode,
			maxHoldSec,
			holdToSettle,
			fillBuffer,
			takerEntry,
		);
		if (tr) {
			trades.push(tr);
			busyUntil = tr.exitTs;
		}
	}
	return trades;
}

/** Sweep-line exact peak locked capital & hold turnover metrics. */
export function computeCapitalTurnover(trades: readonly SimTrade[]) {
	if (!trades.length) {
		return {
			peakLockedCapitalUsd: 0,
			medianHoldDays: 0,
			meanHoldDays: 0,
			annualizedRocPct: 0,
		};
	}
	const evs: Array<{ ts: number; delta: number }> = [];
	const holds: number[] = [];
	let minTs = Number.POSITIVE_INFINITY;
	let maxTs = 0;
	let totPnl = 0;
	for (const tr of trades) {
		evs.push({ ts: tr.entryTs, delta: tr.costUsd });
		evs.push({ ts: tr.exitTs, delta: -tr.costUsd });
		holds.push(Math.max(0, (tr.exitTs - tr.entryTs) / 86_400));
		if (tr.entryTs < minTs) minTs = tr.entryTs;
		if (tr.exitTs > maxTs) maxTs = tr.exitTs;
		totPnl += tr.pnlUsd;
	}
	evs.sort((a, b) => a.ts - b.ts || a.delta - b.delta);
	let cur = 0;
	let peak = 0;
	for (const e of evs) {
		cur += e.delta;
		if (cur > peak) peak = cur;
	}
	const spanDays = Math.max(7, (maxTs - minTs) / 86_400);
	return {
		peakLockedCapitalUsd: r2(peak),
		medianHoldDays: r2(median(holds)),
		meanHoldDays: r2(mean(holds)),
		annualizedRocPct:
			peak > 0 ? r2((totPnl / peak) * (365 / spanDays) * 100) : 0,
	};
}

/** Deflated Sharpe Ratio (Bailey & Lopez de Prado) over event-level returns. */
export function computeDeflatedSharpe(
	evRets: readonly number[],
	nTrials: number,
): number | null {
	const n = evRets.length;
	if (n < 5) return null;
	const m = mean([...evRets]);
	const sd = stddev([...evRets]);
	if (sd <= 0) return null;
	const sr = m / sd;
	let m3 = 0;
	let m4 = 0;
	for (const r of evRets) {
		const z = (r - m) / sd;
		m3 += z ** 3;
		m4 += z ** 4;
	}
	const skew = m3 / n;
	const kurt = m4 / n;
	const gamma = 0.5772156649;
	const inv = (p: number) => {
		// Rational approximation (Beasley-Springer/Moro tail)
		const q = p < 0.5 ? p : 1 - p;
		const t = Math.sqrt(-2 * Math.log(Math.max(1e-12, q)));
		const x =
			t -
			(2.515517 + 0.802853 * t + 0.010328 * t * t) /
				(1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t);
		return p < 0.5 ? -x : x;
	};
	const k = Math.max(1, nTrials);
	const sr0 =
		k <= 1
			? 0
			: Math.sqrt(1 / (n - 1)) *
				((1 - gamma) * inv(1 - 1 / k) + gamma * inv(1 - 1 / (k * Math.E)));
	const denom = Math.sqrt(
		Math.max(1e-9, 1 - skew * sr + ((kurt - 1) / 4) * sr * sr),
	);
	return r4(normCdf(((sr - sr0) * Math.sqrt(n - 1)) / denom));
}

function logGamma(x: number): number {
	const c = [
		76.18009172947146, -86.50532032941678, 24.01409824083091,
		-1.231739572450155, 0.001208650973866179, -0.000005395239384953,
	];
	let y = x;
	let tmp = x + 5.5;
	tmp -= (x + 0.5) * Math.log(tmp);
	let ser = 1.000000000190015;
	for (const cv of c) ser += cv / ++y;
	return -tmp + Math.log((2.5066282746310007 * ser) / x);
}

/** One-sided Student-t Bonferroni critical value via numerical Simpson tail integration. */
export function tBonfCrit(df: number, nTrials: number): number {
	const d = Math.max(2, Math.floor(df));
	const target = 0.05 / Math.max(1, nTrials);
	const pdf = (x: number) =>
		Math.exp(
			logGamma((d + 1) / 2) -
				logGamma(d / 2) -
				0.5 * Math.log(d * Math.PI) -
				((d + 1) / 2) * Math.log(1 + (x * x) / d),
		);
	const upperTail = (tVal: number) => {
		const b = tVal + 20;
		const steps = 400;
		const h = (b - tVal) / steps;
		let sum = pdf(tVal) + pdf(b);
		for (let i = 1; i < steps; i++)
			sum += (i % 2 === 0 ? 2 : 4) * pdf(tVal + i * h);
		return (sum * h) / 3;
	};
	let lo = 1;
	let hi = 25;
	for (let i = 0; i < 40; i++) {
		const mid = (lo + hi) / 2;
		if (upperTail(mid) > target) lo = mid;
		else hi = mid;
	}
	return r2((lo + hi) / 2);
}

export function summarizeArm(trades: readonly SimTrade[], nTrials: number) {
	if (!trades.length) {
		return {
			nEvents: 0,
			nTrades: 0,
			meanEvRetPct: 0,
			takerMeanEvRetPct: 0,
			sdEvRetPct: 0,
			tEv: 0,
			tBonfCrit: null as number | null,
			dsr: null as number | null,
			nStar80Power: null as number | null,
			totalPnlUsd: 0,
			exBest3Usd: 0,
			exBest5Usd: 0,
			worstEventLossUsd: 0,
			passiveExitPct: 0,
			pairLockPct: 0,
			settleExitPct: 0,
			markoutCents: {
				hs: null,
				m1h: null,
				m24h: null,
				macro: null,
				mSettle: null,
			},
			turnover: computeCapitalTurnover([]),
		};
	}
	const byEv = new Map<
		string,
		{ rets: number[]; tRets: number[]; pnl: number }
	>();
	for (const tr of trades) {
		const g = byEv.get(tr.eventId) ?? { rets: [], tRets: [], pnl: 0 };
		g.rets.push(tr.ret);
		g.tRets.push(tr.takerRetDiag);
		g.pnl += tr.pnlUsd;
		byEv.set(tr.eventId, g);
	}
	const evRets = [...byEv.values()].map((g) => mean(g.rets));
	const evTRets = [...byEv.values()].map((g) => mean(g.tRets));
	const evPnls = [...byEv.values()].map((g) => g.pnl).sort((a, b) => b - a);
	const sd = stddev(evRets);
	const mu = mean(evRets);
	const tEv =
		evRets.length >= 2 && sd > 0 ? mu / (sd / Math.sqrt(evRets.length)) : 0;
	const avgOpt = (fn: (t: SimTrade) => number | null) => {
		const vs = trades.map(fn).filter((v): v is number => v !== null);
		return vs.length ? r2(mean(vs)) : null;
	};
	return {
		nEvents: byEv.size,
		nTrades: trades.length,
		meanEvRetPct: r2(mu * 100),
		takerMeanEvRetPct: r2(mean(evTRets) * 100),
		sdEvRetPct: r2(sd * 100),
		tEv: r2(tEv),
		tBonfCrit:
			evRets.length >= 3 ? tBonfCrit(evRets.length - 1, nTrials) : null,
		dsr: computeDeflatedSharpe(evRets, nTrials),
		nStar80Power: sd > 0 ? Math.ceil((((2 + 0.84) * sd) / R_MIN) ** 2) : null,
		totalPnlUsd: r2(evPnls.reduce((a, b) => a + b, 0)),
		exBest3Usd: r2(evPnls.slice(3).reduce((a, b) => a + b, 0)),
		exBest5Usd: r2(evPnls.slice(5).reduce((a, b) => a + b, 0)),
		worstEventLossUsd: r2(evPnls.at(-1) ?? 0),
		passiveExitPct: r2(
			(trades.filter((t) => t.exitType === "passive_sell").length /
				trades.length) *
				100,
		),
		pairLockPct: (() => {
			const lots = trades.reduce((s, t) => s + (t.totalLots ?? 0), 0);
			if (lots > 0) {
				const mp = trades.reduce((s, t) => s + (t.mergedPairs ?? 0), 0);
				return r2(((2 * mp) / lots) * 100);
			}
			return r2(
				(trades.filter((t) => t.exitType === "pair_lock").length /
					trades.length) *
					100,
			);
		})(),
		settleExitPct: r2(
			(trades.filter((t) => t.exitType === "settle").length / trades.length) *
				100,
		),
		markoutCents: {
			hs: avgOpt((t) => t.halfSpreadC),
			m1h: avgOpt((t) => t.m1hC),
			m24h: avgOpt((t) => t.m24hC),
			macro: avgOpt((t) => t.macroDriftC),
			mSettle: avgOpt((t) => t.mSettleC),
		},
		turnover: computeCapitalTurnover(trades),
	};
}

/** Non-blanket scoped verdict per quant-proof-checklist Type-II Epistemic Symmetry. */
export function evaluateSpikeVerdict(
	oosStats: ReturnType<typeof summarizeArm>,
	bp2aMeanEvRetPct: number,
	testedScope: string,
) {
	const beatBp2a = oosStats.meanEvRetPct > bp2aMeanEvRetPct;
	if (oosStats.nEvents < 20 || oosStats.nTrades < 20) {
		return {
			verdict: "UNPROVEN" as const,
			beatBp2a,
			testedScope,
			notTested:
				"Live L2 FIFO queue priority, breaking news/fundamental p_hat feeds, and on-chain MERGE gas costs.",
			reason: `Insufficient OOS sample (nEvents=${oosStats.nEvents}, nTrades=${oosStats.nTrades}).`,
		};
	}
	if (
		oosStats.meanEvRetPct > 0 &&
		oosStats.tBonfCrit !== null &&
		oosStats.tEv >= Math.max(2, oosStats.tBonfCrit) &&
		(oosStats.dsr ?? 0) >= 0.95 &&
		oosStats.exBest3Usd > 0 &&
		beatBp2a
	) {
		return {
			verdict: "GO" as const,
			beatBp2a,
			testedScope,
			notTested:
				"Live queue fill rate under competing MMs and real-money slippage; paper trade before live.",
			reason: `Cleared OOS Bonferroni (t=${oosStats.tEv}>=${oosStats.tBonfCrit}), DSR=${oosStats.dsr}, exBest3=$${oosStats.exBest3Usd}.`,
		};
	}
	return {
		verdict: "BASELINE_REJECTED" as const,
		beatBp2a,
		testedScope,
		notTested:
			"External fundamental/consensus p_hat feeds, taker entry after breaking news, and on-chain MERGE.",
		reason: `Variant failed proof gates on OOS (ret=${oosStats.meanEvRetPct}%, t=${oosStats.tEv} vs crit=${oosStats.tBonfCrit}, DSR=${oosStats.dsr}, exBest3=$${oosStats.exBest3Usd}). Does NOT kill archetype.`,
	};
}

async function main() {
	const t0 = Date.now();
	const nowSec = Math.floor(t0 / 1000);
	const maxEvents = Number(
		parseCliFlag(process.argv.slice(2), "--max-events") ?? 90,
	);
	const maxMarkets = Number(
		parseCliFlag(process.argv.slice(2), "--max-markets") ?? 180,
	);
	const liveBooksCap = Number(
		parseCliFlag(process.argv.slice(2), "--live-books") ?? 40,
	);
	const softDeadlineS = Number(
		parseCliFlag(process.argv.slice(2), "--soft-deadline-s") ?? 570,
	);
	const compact = process.argv.slice(2).includes("--compact");
	const base =
		process.env.POLY_RESEARCH_OUT_DIR ?? resolve(process.cwd(), ".context/tmp");
	const cacheDir = resolve(
		parseCliFlag(process.argv.slice(2), "--cache-dir") ??
			join(base, "cache-swing-0x831449c4"),
	);
	const el = () => (Date.now() - t0) / 1000;
	let stderrSuppressed = 0;
	const origConsoleError = console.error;
	if (compact) {
		console.error = () => {
			stderrSuppressed += 1;
		};
	}
	try {
		// 1. Tag-filtered closed events with Trap #3 end_date_max/min guard
		const nowIso = new Date(nowSec * 1000).toISOString();
		const minIso = new Date((nowSec - 180 * 86_400) * 1000).toISOString();
		const queries: Array<{ tag?: string; off: number }> = [
			{ tag: "politics", off: 0 },
			{ tag: "politics", off: 100 },
			{ tag: "politics", off: 200 },
			{ tag: "economy", off: 0 },
			{ tag: "economy", off: 100 },
			{ tag: "economy", off: 200 },
			{ tag: "finance", off: 0 },
			{ tag: "finance", off: 100 },
			{ tag: "tech", off: 0 },
			{ tag: "tech", off: 100 },
			{ tag: "pop-culture", off: 0 },
			{ tag: "pop-culture", off: 100 },
			{ tag: "business", off: 0 },
			{ tag: "business", off: 100 },
			{ off: 0 },
			{ off: 100 },
			{ off: 200 },
		];
		const evById = new Map<string, GammaEventLike>();
		for (const q of queries) {
			const tqs = q.tag ? `tag_slug=${encodeURIComponent(q.tag)}&` : "";
			const url = `https://gamma-api.polymarket.com/events?${tqs}closed=true&end_date_max=${encodeURIComponent(nowIso)}&end_date_min=${encodeURIComponent(minIso)}&order=volume&ascending=false&limit=100&offset=${q.off}`;
			const batch = await cachedFetchJson<GammaEventLike[]>(url, {
				namespace: `gm-c-${q.tag ?? "all"}`,
				ttlMs: 3_600_000,
				maxRetries: 2,
				cacheDir,
			}).catch(() => [] as GammaEventLike[]);
			if (Array.isArray(batch)) {
				for (const ev of batch) {
					const id = String(ev?.id ?? "");
					if (id && !evById.has(id)) evById.set(id, ev);
				}
			}
		}
		const rawEvents = [...evById.values()];
		const eligibleEvs = rawEvents.filter((ev) => {
			const txt = `${ev.title ?? ""} ${ev.slug ?? ""}`;
			if (isSportsEvent(ev) || isEthicsBlocked(txt) || GEO_RE.test(txt))
				return false;
			if (SHORT_CRYPTO_WEATHER_RE.test(txt)) return false;
			if (/\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|doge)\b/i.test(txt))
				return false;
			return (ev.markets ?? []).some(
				(m) =>
					m.closed &&
					m.enableOrderBook !== false &&
					Number(m.volumeNum ?? m.volume ?? 0) >= 1000,
			);
		});
		// Complete NegRisk events ONLY (3..12 total brackets, sum(settleYes)===1 verified on load)
		const nrEvs = eligibleEvs.filter((e) => {
			const len = e.markets?.length ?? 0;
			return e.negRisk && len >= 3 && len <= 12;
		});
		const binEvs = eligibleEvs.filter((e) => !e.negRisk);
		const chosenEvs: GammaEventLike[] = [];
		let ni = 0;
		let bi = 0;
		while (
			chosenEvs.length < maxEvents &&
			(ni < nrEvs.length || bi < binEvs.length)
		) {
			for (
				let k = 0;
				k < 2 && ni < nrEvs.length && chosenEvs.length < maxEvents;
				k++
			) {
				chosenEvs.push(nrEvs[ni++] as GammaEventLike);
			}
			if (bi < binEvs.length && chosenEvs.length < maxEvents) {
				chosenEvs.push(binEvs[bi++] as GammaEventLike);
			}
		}

		let trap1Rejected = 0;
		let voidsSkipped = 0;
		let incompleteNrSkipped = 0;
		let nonUnitSettleNrSkipped = 0;
		let softDeadlineHit = false;
		const markets: SimMarket[] = [];
		const completeNrEvIds = new Set<string>();
		const fdByEvent = new Map<string, FeeDescriptor>();
		for (const ev of chosenEvs) {
			if (markets.length >= maxMarkets || el() >= softDeadlineS * 0.72) {
				softDeadlineHit = el() >= softDeadlineS * 0.72;
				break;
			}
			const evId = String(ev.id ?? ev.slug ?? "");
			const evTitle = String(ev.title ?? evId);
			const cat = classifyNonSports(`${evTitle} ${ev.slug ?? ""}`);
			const evEndTs = toTs(ev.endDate || ev.closedTime);
			if (!evEndTs) continue;
			const isNr = Boolean(ev.negRisk);
			const mList = isNr
				? (ev.markets ?? [])
				: (ev.markets ?? [])
						.filter(
							(m) =>
								m.closed &&
								m.enableOrderBook !== false &&
								Number(m.volumeNum ?? m.volume ?? 0) >= 1000,
						)
						.sort(
							(a, b) =>
								Number(b.volumeNum ?? b.volume ?? 0) -
								Number(a.volumeNum ?? a.volume ?? 0),
						)
						.slice(0, 1);
			if (!mList.length) continue;
			const evMarkets: SimMarket[] = [];
			let nrOk = true;
			for (const m of mList) {
				if (
					markets.length + evMarkets.length >= maxMarkets ||
					el() >= softDeadlineS * 0.72
				) {
					nrOk = false;
					break;
				}
				const toks = parseJsonArray<string>(m.clobTokenIds);
				const ops = parseJsonArray<string>(m.outcomePrices).map(Number);
				if (
					!m.closed ||
					m.enableOrderBook === false ||
					toks.length !== 2 ||
					ops.length !== 2 ||
					!toks[0] ||
					!m.conditionId
				) {
					nrOk = false;
					continue;
				}
				if (
					!((ops[0] === 0 && ops[1] === 1) || (ops[0] === 1 && ops[1] === 0))
				) {
					voidsSkipped += 1;
					nrOk = false;
					continue;
				}
				const endTs = toTs(m.endDate || ev.endDate || m.closedTime);
				if (!endTs || endTs <= 0) {
					nrOk = false;
					continue;
				}
				const histStart = endTs - 28 * 86_400;
				const pts = await getPriceHistory(
					toks[0],
					histStart,
					endTs,
					300,
					86_400_000,
					cacheDir,
				);
				if (medianDtSec(pts) > 900 || pts.length < 24) {
					trap1Rejected += 1;
					nrOk = false;
					continue;
				}
				let fd = fdByEvent.get(evId);
				if (!fd && fdByEvent.size < 40) {
					const cm = await getClobMarket(m.conditionId, 86_400_000, cacheDir);
					fd = cm?.fd ?? DEFAULT_FD;
					fdByEvent.set(evId, fd);
				}
				evMarkets.push({
					eventId: evId,
					eventTitle: evTitle,
					eventEndTs: evEndTs,
					conditionId: m.conditionId,
					title: String(m.question ?? m.slug ?? m.conditionId),
					category: cat,
					negRisk: isNr,
					yesTokenId: toks[0],
					settleYes: ops[0] === 1 ? 1 : 0,
					startTs: histStart,
					endTs,
					pts,
					fd: fd ?? DEFAULT_FD,
					split: "DEV",
				});
			}
			if (isNr) {
				const complete =
					nrOk && evMarkets.length === mList.length && evMarkets.length >= 3;
				const settleSum = evMarkets.reduce((s, x) => s + x.settleYes, 0);
				if (complete && settleSum === 1) {
					completeNrEvIds.add(evId);
					markets.push(...evMarkets);
				} else if (complete) {
					nonUnitSettleNrSkipped += 1;
				} else {
					incompleteNrSkipped += 1;
				}
			} else {
				markets.push(...evMarkets);
			}
		}

		// Chronological event splits: DEV 50%, VAL 25%, HOLDOUT 25%
		const evOrder = [
			...new Map(markets.map((m) => [m.eventId, m.eventEndTs])).entries(),
		].sort((a, b) => a[1] - b[1]);
		const splitMap = new Map<string, SplitName>();
		const nEv = evOrder.length;
		const iDev = Math.floor(nEv * 0.5);
		const iVal = Math.floor(nEv * 0.75);
		for (let idx = 0; idx < nEv; idx++) {
			const [id] = evOrder[idx] as [string, number];
			splitMap.set(id, idx < iDev ? "DEV" : idx < iVal ? "VAL" : "HOLDOUT");
		}
		for (const m of markets) m.split = splitMap.get(m.eventId) ?? "DEV";

		// Group NegRisk markets by eventId for Arm 1
		const nrByEv = new Map<string, SimMarket[]>();
		for (const m of markets) {
			if (!m.negRisk) continue;
			const a = nrByEv.get(m.eventId) ?? [];
			a.push(m);
			nrByEv.set(m.eventId, a);
		}

		// Fit Arm 4 logistic FLB strictly on DEV hourly snapshots
		const devFlbSamples: Array<{ pNo: number; yNo: 0 | 1 }> = [];
		for (const m of markets.filter((x) => x.split === "DEV")) {
			for (let i = 0; i < m.pts.length; i += 12) {
				const pNo = 1 - (m.pts[i]?.price ?? 0.5);
				if (pNo >= 0.05 && pNo <= 0.95)
					devFlbSamples.push({ pNo, yNo: m.settleYes === 0 ? 1 : 0 });
			}
		}
		const flbModel = fitDevLogitFlb(devFlbSamples);

		const TOTAL_TRIALS = 12; // BP2a + Pivot 1..4 + 4B + 3 sensitivities + 3 forensic Pivot 1 arms
		const armTrades: Record<string, SimTrade[]> = {
			BP2a_NEGATIVE_CONTROL: [],
			PIVOT_1_NEGRISK_SIMPLEX_SWING: [],
			PIVOT_1B_SIMPLEX_HOLD: [],
			PIVOT_1C_SIMPLEX_STRICT_SYNC_2C: [],
			PIVOT_1D_SIMPLEX_TAKER_BUY: [],
			PIVOT_2_OVERSHOOT_REVERSION_SWING: [],
			PIVOT_3_CAUSAL_PAIRED_LOCK_MERGE: [],
			PIVOT_4_CAUSAL_FLB_NO_SWING: [],
			PIVOT_4B_CAUSAL_FLB_NO_HOLD: [],
			SENS_SIMPLEX_TP7C: [],
			SENS_SIMPLEX_TP15C: [],
			SENS_OVERSHOOT_MAX14D: [],
		};
		for (const m of markets) {
			const b = runBp2aMarket(m);
			if (b) armTrades.BP2a_NEGATIVE_CONTROL?.push(b);
		}
		const simplexPHatByCond = new Map<string, Map<number, number>>();
		for (const [evId, brs] of nrByEv.entries()) {
			if (!completeNrEvIds.has(evId) || brs.length < 3) continue;
			const tMin = Math.max(...brs.map((b) => b.pts[0]?.timestamp ?? 0));
			const tMax = Math.min(...brs.map((b) => b.endTs - 7200));
			for (let t = tMin; t <= tMax; t += 3600) {
				const ps = brs.map((b) => pxAtOrBefore(b.pts, t, 7200));
				if (ps.some((p) => p === null)) continue;
				const sy = (ps as number[]).reduce((s, p) => s + p, 0);
				if (sy <= 0) continue;
				for (let i = 0; i < brs.length; i++) {
					const cid = brs[i]?.conditionId ?? "";
					const pm = simplexPHatByCond.get(cid) ?? new Map<number, number>();
					pm.set(t, (ps[i] as number) / sy);
					simplexPHatByCond.set(cid, pm);
				}
			}
			for (const [cid, sigs] of computeNegRiskSimplexSignals(brs, 0.1)) {
				const m = brs.find((x) => x.conditionId === cid);
				if (!m) continue;
				armTrades.PIVOT_1_NEGRISK_SIMPLEX_SWING?.push(
					...runMarketSequential(m, sigs, "PIVOT_1_NEGRISK_SIMPLEX_SWING"),
				);
				armTrades.PIVOT_1B_SIMPLEX_HOLD?.push(
					...runMarketSequential(
						m,
						sigs,
						"PIVOT_1B_SIMPLEX_HOLD",
						false,
						0,
						true,
					),
				);
			}
			for (const [cid, sigs] of computeNegRiskSimplexSignals(brs, 0.1, 600)) {
				const m = brs.find((x) => x.conditionId === cid);
				if (!m) continue;
				armTrades.PIVOT_1C_SIMPLEX_STRICT_SYNC_2C?.push(
					...runMarketSequential(
						m,
						sigs,
						"PIVOT_1C_SIMPLEX_STRICT_SYNC_2C",
						false,
						0,
						false,
						0.02,
						false,
					),
				);
				armTrades.PIVOT_1D_SIMPLEX_TAKER_BUY?.push(
					...runMarketSequential(
						m,
						sigs,
						"PIVOT_1D_SIMPLEX_TAKER_BUY",
						false,
						0,
						false,
						0.001,
						true,
					),
				);
			}
			for (const [cid, sigs] of computeNegRiskSimplexSignals(brs, 0.07)) {
				const m = brs.find((x) => x.conditionId === cid);
				if (m)
					armTrades.SENS_SIMPLEX_TP7C?.push(
						...runMarketSequential(m, sigs, "SENS_SIMPLEX_TP7C"),
					);
			}
			for (const [cid, sigs] of computeNegRiskSimplexSignals(brs, 0.15)) {
				const m = brs.find((x) => x.conditionId === cid);
				if (m)
					armTrades.SENS_SIMPLEX_TP15C?.push(
						...runMarketSequential(m, sigs, "SENS_SIMPLEX_TP15C"),
					);
			}
		}
		for (const m of markets) {
			const s2 = computeOvershootSignals(m);
			armTrades.PIVOT_2_OVERSHOOT_REVERSION_SWING?.push(
				...runMarketSequential(m, s2, "PIVOT_2_OVERSHOOT_REVERSION_SWING"),
			);
			armTrades.SENS_OVERSHOOT_MAX14D?.push(
				...runMarketSequential(
					m,
					s2,
					"SENS_OVERSHOOT_MAX14D",
					false,
					14 * 86_400,
				),
			);
			const p3 = runCausalPairedLockMarket(
				m,
				simplexPHatByCond.get(m.conditionId) ?? new Map<number, number>(),
			);
			if (p3) armTrades.PIVOT_3_CAUSAL_PAIRED_LOCK_MERGE?.push(p3);
			// Arm 4 (+10c passive SELL) & Arm 4B (hold-to-settle ablation) on identical DEV-fitted FLB entries
			const s4: SignalSpec[] = [];
			const t0m = m.pts[0]?.timestamp ?? 0;
			for (let t = t0m; t <= m.endTs - 7200; t += 3600) {
				const py = pxAtOrBefore(m.pts, t, 7200);
				if (py === null) continue;
				const pNo = 1 - py;
				if (pNo < 0.55 || pNo > 0.9) continue;
				const pHatNo = sigmoid(flbModel.a + flbModel.b * logit(pNo));
				if (pHatNo - pNo >= 0.03) {
					s4.push({
						t,
						side: "NO",
						buyLim: pNo - 0.01,
						expireTs: t + 48 * 3600,
						sellTargetDelta: 0.1,
					});
				}
			}
			armTrades.PIVOT_4_CAUSAL_FLB_NO_SWING?.push(
				...runMarketSequential(m, s4, "PIVOT_4_CAUSAL_FLB_NO_SWING"),
			);
			armTrades.PIVOT_4B_CAUSAL_FLB_NO_HOLD?.push(
				...runMarketSequential(
					m,
					s4,
					"PIVOT_4B_CAUSAL_FLB_NO_HOLD",
					false,
					0,
					true,
				),
			);
		}

		const splitViews = (arr: readonly SimTrade[], isCompact: boolean) => {
			const oos = summarizeArm(
				arr.filter((x) => x.split === "VAL" || x.split === "HOLDOUT"),
				TOTAL_TRIALS,
			);
			const all = summarizeArm(arr, TOTAL_TRIALS);
			if (isCompact) return { OOS_POOLED: oos, ALL: all };
			return {
				DEV: summarizeArm(
					arr.filter((x) => x.split === "DEV"),
					TOTAL_TRIALS,
				),
				VAL: summarizeArm(
					arr.filter((x) => x.split === "VAL"),
					TOTAL_TRIALS,
				),
				HOLDOUT: summarizeArm(
					arr.filter((x) => x.split === "HOLDOUT"),
					TOTAL_TRIALS,
				),
				OOS_POOLED: oos,
				ALL: all,
			};
		};
		const arms = Object.fromEntries(
			Object.entries(armTrades).map(([k, arr]) => [
				k,
				splitViews(
					arr,
					compact
						? k !== "PIVOT_1_NEGRISK_SIMPLEX_SWING" &&
								k !== "BP2a_NEGATIVE_CONTROL"
						: k.startsWith("SENS_") ||
								k.startsWith("PIVOT_1B") ||
								k.startsWith("PIVOT_1C") ||
								k.startsWith("PIVOT_1D"),
				),
			]),
		);
		const bp2aOosRet = arms.BP2a_NEGATIVE_CONTROL?.OOS_POOLED.meanEvRetPct ?? 0;
		const verdicts = {
			PIVOT_1_NEGRISK_SIMPLEX_SWING: evaluateSpikeVerdict(
				arms.PIVOT_1_NEGRISK_SIMPLEX_SWING?.OOS_POOLED ??
					summarizeArm([], TOTAL_TRIALS),
				bp2aOosRet,
				"Complete NegRisk simplex p_hat (3..12 brackets, sumSettle=1, S>=1.03/<=0.97) + passive +10c SELL",
			),
			PIVOT_1B_SIMPLEX_HOLD: evaluateSpikeVerdict(
				arms.PIVOT_1B_SIMPLEX_HOLD?.OOS_POOLED ??
					summarizeArm([], TOTAL_TRIALS),
				bp2aOosRet,
				"Complete NegRisk simplex p_hat (maxLag=7200s) hold-to-settle ablation (zero SELL bounce)",
			),
			PIVOT_1C_SIMPLEX_STRICT_SYNC_2C: evaluateSpikeVerdict(
				arms.PIVOT_1C_SIMPLEX_STRICT_SYNC_2C?.OOS_POOLED ??
					summarizeArm([], TOTAL_TRIALS),
				bp2aOosRet,
				"Complete NegRisk simplex strict sync (maxLag=600s) + 2c trade-through fill stress",
			),
			PIVOT_1D_SIMPLEX_TAKER_BUY: evaluateSpikeVerdict(
				arms.PIVOT_1D_SIMPLEX_TAKER_BUY?.OOS_POOLED ??
					summarizeArm([], TOTAL_TRIALS),
				bp2aOosRet,
				"Complete NegRisk simplex strict sync (maxLag=600s) taker BUY + live fd fee + passive +10c SELL",
			),
			PIVOT_2_OVERSHOOT_REVERSION_SWING: evaluateSpikeVerdict(
				arms.PIVOT_2_OVERSHOOT_REVERSION_SWING?.OOS_POOLED ??
					summarizeArm([], TOTAL_TRIALS),
				bp2aOosRet,
				"72h bounce-free median p_hat + Layer-2 jump freeze + passive +7c..+10c SELL",
			),
			PIVOT_3_CAUSAL_PAIRED_LOCK_MERGE: evaluateSpikeVerdict(
				arms.PIVOT_3_CAUSAL_PAIRED_LOCK_MERGE?.OOS_POOLED ??
					summarizeArm([], TOTAL_TRIALS),
				bp2aOosRet,
				"Causal skewed YES+NO pair-lock + immediate MERGE (<=0.94 sum, maxImb=1, >12c freeze)",
			),
			PIVOT_4_CAUSAL_FLB_NO_SWING: evaluateSpikeVerdict(
				arms.PIVOT_4_CAUSAL_FLB_NO_SWING?.OOS_POOLED ??
					summarizeArm([], TOTAL_TRIALS),
				bp2aOosRet,
				"DEV-fitted logit FLB NO anchor [0.55,0.90] + passive +10c SELL exit",
			),
			PIVOT_4B_CAUSAL_FLB_NO_HOLD: evaluateSpikeVerdict(
				arms.PIVOT_4B_CAUSAL_FLB_NO_HOLD?.OOS_POOLED ??
					summarizeArm([], TOTAL_TRIALS),
				bp2aOosRet,
				"DEV-fitted logit FLB NO anchor [0.55,0.90] hold-to-settle ablation",
			),
		};
		const p1ByEv = new Map<string, SimTrade[]>();
		for (const tr of armTrades.PIVOT_1_NEGRISK_SIMPLEX_SWING ?? []) {
			const a = p1ByEv.get(tr.eventId) ?? [];
			a.push(tr);
			p1ByEv.set(tr.eventId, a);
		}
		const pivot1EventAudit = [...p1ByEv.entries()]
			.map(([evId, trs]) => {
				const brs = nrByEv.get(evId) ?? [];
				const sumYes = brs[0]?.eventTitle ?? evId;
				const ss = trs
					.map((t) => t.sigSumYes)
					.filter((v): v is number => v !== undefined);
				return {
					split: trs[0]?.split ?? "DEV",
					title: sumYes.slice(0, 42),
					nBr: brs.length,
					nTr: trs.length,
					noTr: trs.filter((t) => t.side === "NO").length,
					yesTr: trs.filter((t) => t.side === "YES").length,
					medSumYes: ss.length ? r4(median(ss)) : null,
					evRetPct: r2(mean(trs.map((t) => t.ret)) * 100),
					pnlUsd: r2(trs.reduce((s, t) => s + t.pnlUsd, 0)),
					mSettleC: r2(mean(trs.map((t) => t.mSettleC))),
				};
			})
			.sort((a, b) => {
				const ao = a.split === "DEV" ? 1 : 0;
				const bo = b.split === "DEV" ? 1 : 0;
				return ao - bo || Math.abs(b.pnlUsd) - Math.abs(a.pnlUsd);
			})
			.slice(0, compact ? 14 : 16);

		// Live L2 shadow snapshot on active non-sports markets
		const liveEvs = await getActiveEvents(150, 300_000, cacheDir).catch(
			() => [],
		);
		const liveBooks: Array<Record<string, unknown>> = [];
		const liveNrSums: Array<{
			title: string;
			brackets: number;
			sumYes: number;
		}> = [];
		for (const ev of liveEvs) {
			if (liveBooks.length >= liveBooksCap || el() >= softDeadlineS - 10) break;
			const txt = `${ev.title ?? ""} ${ev.slug ?? ""}`;
			if (isSportsEvent(ev) || isEthicsBlocked(txt) || GEO_RE.test(txt))
				continue;
			if (SHORT_CRYPTO_WEATHER_RE.test(txt)) continue;
			const actMkts = (ev.markets ?? []).filter(
				(m) => m.active && !m.closed && m.enableOrderBook !== false,
			);
			if (ev.negRisk && actMkts.length >= 3) {
				const sYes = actMkts.reduce(
					(s, m) =>
						s + (parseJsonArray<string>(m.outcomePrices).map(Number)[0] ?? 0),
					0,
				);
				liveNrSums.push({
					title: String(ev.title ?? "").slice(0, 48),
					brackets: actMkts.length,
					sumYes: r4(sYes),
				});
			}
			for (const m of actMkts) {
				if (liveBooks.length >= liveBooksCap || el() >= softDeadlineS - 10)
					break;
				if (!m.conditionId || Number(m.volume24hr ?? m.volumeNum ?? 0) < 500)
					continue;
				const p = parseJsonArray<string>(m.outcomePrices).map(Number)[0] ?? 0;
				if (p < 0.12 || p > 0.88) continue;
				const toks = parseJsonArray<string>(m.clobTokenIds);
				if (toks.length !== 2 || !toks[0]) continue;
				const [bk, cm] = await Promise.all([
					getBook(toks[0], 60_000, true, cacheDir),
					getClobMarket(m.conditionId, 3_600_000, cacheDir),
				]);
				if (!bk || bk.bestBid === null || bk.bestAsk === null) continue;
				const tick = cm?.mts && cm.mts > 0 ? cm.mts : 0.01;
				liveBooks.push({
					title: String(m.question ?? m.slug ?? "").slice(0, 48),
					category: classifyNonSports(txt),
					negRisk: Boolean(ev.negRisk),
					tick,
					fdR: cm?.fd?.r ?? null,
					bestBid: bk.bestBid,
					bestAsk: bk.bestAsk,
					spreadC: r2((bk.spread ?? 0) * 100),
					bidDepth25: Number.isFinite(bk.bidDepth25) ? bk.bidDepth25 : null,
					askDepth25: Number.isFinite(bk.askDepth25) ? bk.askDepth25 : null,
					bidDepth50: Number.isFinite(bk.bidDepth50) ? bk.bidDepth50 : null,
					askDepth50: Number.isFinite(bk.askDepth50) ? bk.askDepth50 : null,
					snappedBuyQuote: roundToTick(bk.bestBid, tick, "floor"),
					snappedSellExit: roundToTick(
						Math.min(0.99, bk.bestBid + 0.1),
						tick,
						"ceil",
					),
				});
			}
		}
		const spreads = liveBooks
			.map((x) => Number(x.spreadC))
			.filter(Number.isFinite);
		const report = {
			meta: {
				generatedAt: new Date().toISOString(),
				elapsedSec: r2(el()),
				softDeadlineHit,
				totalTrialsCounted: TOTAL_TRIALS,
				rawEventsFetched: rawEvents.length,
				eligibleEvents: eligibleEvs.length,
				resolvedEventsLoaded: nEv,
				marketsLoaded: markets.length,
				negRiskEventsLoaded: completeNrEvIds.size,
				incompleteNrSkipped,
				nonUnitSettleNrSkipped,
				splits: {
					DEV: evOrder.slice(0, iDev).length,
					VAL: evOrder.slice(iDev, iVal).length,
					HOLDOUT: evOrder.slice(iVal).length,
				},
				trap1Rejected,
				voidsSkipped,
				flbModelDevOnly: flbModel,
				liveBooksAudited: liveBooks.length,
				stderrSuppressed,
			},
			arms,
			verdicts,
			pivot1EventAudit,
			liveShadow: {
				liveBooksAudited: liveBooks.length,
				medianSpreadC: spreads.length ? r2(median(spreads)) : null,
				p75SpreadC: spreads.length ? r2(quantile(spreads, 0.75)) : null,
				activeNegRiskSums: liveNrSums.slice(0, compact ? 5 : 10),
				sampleBooks: liveBooks.slice(0, compact ? 3 : 10),
			},
		};
		const maxJsonBytes = compact ? 16_000 : 25_000;
		let rawJson = JSON.stringify(report);
		if (rawJson.length > maxJsonBytes) {
			report.liveShadow.sampleBooks = compact
				? []
				: report.liveShadow.sampleBooks.slice(0, 5);
			report.pivot1EventAudit = report.pivot1EventAudit.slice(0, 10);
			rawJson = JSON.stringify(report);
		}
		if (rawJson.length > maxJsonBytes) {
			report.liveShadow.activeNegRiskSums =
				report.liveShadow.activeNegRiskSums.slice(0, 5);
			if (compact && report.arms.BP2a_NEGATIVE_CONTROL) {
				report.arms.BP2a_NEGATIVE_CONTROL = {
					OOS_POOLED: report.arms.BP2a_NEGATIVE_CONTROL.OOS_POOLED,
					ALL: report.arms.BP2a_NEGATIVE_CONTROL.ALL,
				};
			}
			rawJson = JSON.stringify(report);
		}
		if (process.env.POLY_RESEARCH_RESULT_FILE)
			writeFileSync(process.env.POLY_RESEARCH_RESULT_FILE, rawJson);
		const outRaw = parseCliFlag(process.argv.slice(2), "--out");
		if (outRaw) saveJson(resolve(outRaw), report);
		console.log(
			`[swing-oos] bytes=${rawJson.length} ev=${nEv} nrComplete=${completeNrEvIds.size} mkts=${markets.length} liveBooks=${liveBooks.length} bp2aOOS=${bp2aOosRet}% stderrSuppressed=${stderrSuppressed}`,
		);
		for (const [k, v] of Object.entries(verdicts)) {
			const s = arms[k]?.OOS_POOLED;
			console.log(
				`  ${k.padEnd(36)} ${v.verdict.padEnd(18)} nEv=${s?.nEvents} ret=${s?.meanEvRetPct}% t=${s?.tEv} dsr=${s?.dsr} exB3=$${s?.exBest3Usd}`,
			);
		}
	} finally {
		console.error = origConsoleError;
	}
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
	main().catch((err) => {
		console.error("[swing-oos] fatal:", err);
		process.exitCode = 1;
	});
}
