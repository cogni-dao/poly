#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/backtest-crypto-barrier-carry.ts
 * Purpose: Independent market-wide OOS backtest prototype cloning go1000's two
 *   non-HFT Stage-B v3 mechanisms (spike.5046):
 *   - Leg 1 (barrier tail): One-Touch Reflection probability taker BUY on
 *     crypto_barrier markets when pAsk in [0.01, 0.25], tRem >= 6h, strictly
 *     pre-touch (t_signal < t_touch - 120s), conservative sigma=min(7d,24h).
 *   - Leg 2 (model-gated carry): Taker BUY in [0.95, 0.995] across barrier,
 *     daily_above, hourly_above, and updown 1h/4h/1d (explicitly excluding
 *     5m/15m) gated by min(pBs7d, pBs24h, pT3_7d, pT3_24h) - pAsk - fee.
 * Scope: Read-only CLI under scripts/quant/ only; Node 22 --permission safe
 *   (node:fs, node:path, node:url + global fetch only); never imported by runtime.
 * Invariants:
 *   - Strictly causal Binance klines (closeMs <= t_signal * 1000).
 *   - Zero post-touch sniping (enforces t_signal < t_touch - 120s on barriers).
 *   - Live taker fee fd={r:0.01, e:1, to:true} deducted on every trade.
 *   - Primary verdict evaluated at +60s execution delay with event clustering.
 *   - result.json capped <= 14,000 B (avoids hosted runner 502 on large payloads).
 * Links: https://poly.cognidao.org/work/items/spike.5046,
 *   https://poly.cognidao.org/knowledge/trader-go1000,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const LIVE_FD = { r: 0.01, e: 1, to: true } as const;
const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const MAX_RESULT_BYTES = 14_000;
const SOFT_DEADLINE_MS = Date.now() + 500_000;

export type ProtoFamily =
	| "crypto_barrier"
	| "crypto_daily_above"
	| "crypto_hourly_above"
	| "crypto_intraday_updown"
	| "crypto_bucket"
	| "other";

export interface ParsedCryptoSpec {
	family: ProtoFamily;
	symbol: string | null;
	kind: "barrier" | "above_below" | "updown" | "bucket" | "unknown";
	barrier?: number;
	touchDir?: "up" | "down";
	strike?: number;
	dir?: "above" | "below";
	lowK?: number;
	highK?: number;
	intervalSec?: number;
	skipReason?: string;
	windowStartSec?: number | null;
}

export interface BarrierTailInput {
	pAsk: number;
	spot: number;
	barrier: number;
	sigma7d: number;
	sigma24h: number;
	tRemSec: number;
	alreadyTouched: boolean;
	isNo: boolean;
	minEdge?: number;
	maxPrice?: number;
	useT3?: boolean;
}

export interface SignalResult {
	trigger: boolean;
	modelProb: number;
	unitFee: number;
	edge: number;
	reason: string;
}

export interface CarrySignalInput {
	pAsk: number;
	pBs7d: number;
	pBs24h: number;
	pT3_7d: number;
	pT3_24h: number;
	tRemSec: number;
	maxRemSec?: number;
	minCarryEdge?: number;
}

export interface BacktestTrade {
	conditionId: string;
	eventId: string;
	family: ProtoFamily;
	outcome: string;
	leg: "barrier_tail" | "carry_95_995";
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
	eventTStat: number;
	exBest3Usd: number;
	exBest5Usd: number;
	maxDrawdownUsd: number;
	h1PnlUsd: number;
	h2PnlUsd: number;
}

export interface PrototypeVerdict {
	verdict: "CONDITIONAL_GO" | "UNPROVEN" | "BASELINE_REJECTED";
	reasons: string[];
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
const timeLeft = (): number => SOFT_DEADLINE_MS - Date.now();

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

/** Variance-1 Student-t (nu=3) CDF evaluated at standardized z. */
export function studentT3Cdf(z: number): number {
	if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
	const s3 = Math.sqrt(3);
	const x = z * s3;
	return (
		0.5 + (1 / Math.PI) * (x / (s3 * (1 + (x * x) / 3)) + Math.atan(x / s3))
	);
}

/** Polymarket live crypto taker fee for fd={r:0.01, e:1, to:true}. */
export function calcLiveTakerFee(shares: number, price: number): number {
	if (shares <= 0 || !Number.isFinite(price) || price <= 0 || price >= 1) {
		return 0;
	}
	return shares * LIVE_FD.r * (price * (1 - price)) ** LIVE_FD.e;
}

/** Naive European probability of finishing past barrier at T (understates one-touch ~2x). */
export function europeanTouchProb(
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
	return clamp01(1 - cdf(d / vt));
}

/** Zero-drift Brownian reflection one-touch probability min(1, 2*(1 - cdf(|ln(B/S)|/(sigma*sqrt(T))))). */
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

/** Zero-drift digital probability P(S_T > K) or P(S_T < K). */
export function digitalAboveProb(
	spot: number,
	strike: number,
	sigmaAnn: number,
	tRemYears: number,
	dir: "above" | "below",
	useT3 = false,
): number {
	if (spot <= 0 || strike <= 0 || sigmaAnn <= 0 || tRemYears <= 0) return 0.5;
	const vt = sigmaAnn * Math.sqrt(tRemYears);
	const d2 =
		(Math.log(spot / strike) - 0.5 * sigmaAnn * sigmaAnn * tRemYears) / vt;
	const cdf = useT3 ? studentT3Cdf : normCdf;
	const pAbove = clamp01(cdf(d2));
	return dir === "above" ? pAbove : 1 - pAbove;
}

/** Zero-drift bucket probability P(lowK <= S_T <= highK). */
export function bucketProb(
	spot: number,
	lowK: number,
	highK: number,
	sigmaAnn: number,
	tRemYears: number,
	useT3 = false,
): number {
	if (
		spot <= 0 ||
		lowK <= 0 ||
		highK <= lowK ||
		sigmaAnn <= 0 ||
		tRemYears <= 0
	) {
		return 0;
	}
	const vt = sigmaAnn * Math.sqrt(tRemYears);
	const dLo =
		(Math.log(spot / lowK) - 0.5 * sigmaAnn * sigmaAnn * tRemYears) / vt;
	const dHi =
		(Math.log(spot / highK) - 0.5 * sigmaAnn * sigmaAnn * tRemYears) / vt;
	const cdf = useT3 ? studentT3Cdf : normCdf;
	return clamp01(cdf(dLo) - cdf(dHi));
}

function parseSymbol(text: string): string | null {
	const t = text.toLowerCase();
	if (/\b(bitcoin|btc)\b/.test(t)) return "BTCUSDT";
	if (/\b(ethereum|eth)\b/.test(t)) return "ETHUSDT";
	if (/\b(solana|sol)\b/.test(t)) return "SOLUSDT";
	if (/\b(xrp|ripple)\b/.test(t)) return "XRPUSDT";
	if (/\b(dogecoin|doge)\b/.test(t)) return "DOGEUSDT";
	if (/\b(bnb)\b/.test(t)) return "BNBUSDT";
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

function parseTitleStartSec(title: string, endSec: number): number | null {
	const ed =
		endSec > 0 ? new Date(endSec * 1000) : new Date("2026-12-29T00:00:00Z");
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
		if (mo !== undefined)
			return Math.floor(
				Date.UTC(mM[2] ? Number(mM[2]) : ry, mo, 1, 0, 0, 0) / 1000,
			);
	}
	const mO = title.match(
		/\bon\s+(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\s+(\d{1,2})\b/i,
	);
	if (mO) {
		const mo = MONTHS[(mO[1] ?? "").toLowerCase()];
		const day = Number(mO[2]);
		if (mo !== undefined && day >= 1 && day <= 31)
			return Math.floor(Date.UTC(ry, mo, day, 0, 0, 0) / 1000);
	}
	return null;
}

/** Parse a Polymarket crypto title/slug into a typed pricing specification (skips 5m/15m updown). */
export function parseCryptoMarketSpec(
	title: string,
	slug: string,
	eventSlug: string,
	endSec: number,
	startSec: number | null = null,
): ParsedCryptoSpec {
	const text = `${title} ${slug} ${eventSlug}`.toLowerCase();
	const symbol = parseSymbol(text);
	if (!symbol)
		return {
			family: "other",
			symbol: null,
			kind: "unknown",
			skipReason: "unsupported_symbol",
		};

	if (
		/\b(up or down|updown)\b/.test(text) ||
		/\b(5m|15m|1h|4h|5-minute|15-minute|5 min|15 min|1 hour|4 hour)\b/.test(
			text,
		)
	) {
		if (/\b(5m|15m|5-minute|15-minute|5 min|15 min)\b/.test(text)) {
			return {
				family: "crypto_intraday_updown",
				symbol,
				kind: "unknown",
				skipReason: "excluded_5m_15m",
			};
		}
		const intervalSec = /\b4h\b|4 hour/.test(text)
			? 14_400
			: /\b1d\b|up-or-down-on-/.test(text)
				? 86_400
				: 3600;
		return {
			family: "crypto_intraday_updown",
			symbol,
			kind: "updown",
			intervalSec,
		};
	}

	if (
		/\b(reach|hit|dip to|dip below|touch|drop to|fall to|pump to|above .* by |below .* by |all[\s-]time high|ath)\b/.test(
			title.toLowerCase(),
		) ||
		/\b(what price will .* hit|hit-on-|dip-to-|reach-)\b/.test(text) ||
		/[↑↓]\s*\$?[\d,]+/.test(title)
	) {
		const m = title.match(
			/\b(reach|hit|dip to|dip below|drop to|fall to|pump to|touch|above|below)\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
		);
		const mA = !m ? title.match(/([↑↓])\s*\$?([\d,]+(?:\.\d+)?[kKmM]?)/) : null;
		const verb = (m?.[1] ?? mA?.[1] ?? "").toLowerCase();
		const barrier = m?.[2] ? parseUsd(m[2]) : mA?.[2] ? parseUsd(mA[2]) : null;
		const touchDir: "up" | "down" | undefined =
			verb === "↓" ||
			verb.startsWith("dip") ||
			verb.startsWith("drop") ||
			verb.startsWith("fall") ||
			verb === "below"
				? "down"
				: verb
					? "up"
					: undefined;
		const tw = parseTitleStartSec(title, endSec);
		const ws =
			tw && tw > 0
				? tw
				: startSec && startSec > 0
					? startSec
					: endSec > 0
						? endSec - 30 * 86_400
						: null;
		if (barrier && touchDir) {
			return {
				family: "crypto_barrier",
				symbol,
				kind: "barrier",
				barrier,
				touchDir,
				windowStartSec: ws,
			};
		}
		return {
			family: "crypto_barrier",
			symbol,
			kind: "unknown",
			skipReason: "unparsed_barrier",
			windowStartSec: ws,
		};
	}

	if (
		/\b(between|range)\b/.test(title.toLowerCase()) ||
		/\$[\d,]+(?:\.\d+)?\s*[–-]\s*\$?[\d,]+/.test(title)
	) {
		const mB = title.match(
			/between\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)\s+and\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
		);
		const mD = !mB
			? title.match(
					/\$([\d,]+(?:\.\d+)?[kKmM]?)\s*[–-]\s*\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
				)
			: null;
		const pair = mB ?? mD;
		if (pair) {
			const k1 = parseUsd(pair[1] ?? "");
			const k2 = parseUsd(pair[2] ?? "");
			if (k1 && k2) {
				return {
					family: "crypto_bucket",
					symbol,
					kind: "bucket",
					lowK: Math.min(k1, k2),
					highK: Math.max(k1, k2),
				};
			}
		}
		return {
			family: "crypto_bucket",
			symbol,
			kind: "unknown",
			skipReason: "unparsed_bucket",
		};
	}

	if (/\b(above|below|greater than|less than|over|under)\b/.test(text)) {
		const hasHour =
			/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc|pt|pst|pdt)?\b/i.test(
				title,
			) || /-\d{1,2}(?:am|pm)-et\b/i.test(`${slug} ${eventSlug}`);
		const family: ProtoFamily = hasHour
			? "crypto_hourly_above"
			: "crypto_daily_above";
		const m = title.match(
			/\b(above|below|greater than|less than|over|under)\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
		);
		if (m) {
			const v = (m[1] ?? "").toLowerCase();
			const strike = parseUsd(m[2] ?? "");
			if (strike) {
				return {
					family,
					symbol,
					kind: "above_below",
					strike,
					dir:
						v === "above" || v === "over" || v.startsWith("greater")
							? "above"
							: "below",
				};
			}
		}
		return { family, symbol, kind: "unknown", skipReason: "unparsed_strike" };
	}

	return {
		family: "other",
		symbol,
		kind: "unknown",
		skipReason: "unsupported_family",
	};
}

/** Leg 1: strictly pre-touch barrier reflection tail BUY in [0.01, maxPrice]. */
export function evaluateBarrierTailSignal(inp: BarrierTailInput): SignalResult {
	const minEdge = inp.minEdge ?? 0.03;
	const maxPrice = inp.maxPrice ?? 0.25;
	const unitFee = calcLiveTakerFee(1, inp.pAsk);
	if (inp.alreadyTouched) {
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
	const sigma = Math.min(inp.sigma7d, inp.sigma24h);
	if (!Number.isFinite(sigma) || sigma <= 0) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "invalid_sigma",
		};
	}
	const pTouch = oneTouchReflectionProb(
		inp.spot,
		inp.barrier,
		sigma,
		inp.tRemSec / (365 * 86_400),
		inp.useT3 ?? false,
	);
	const modelProb = inp.isNo ? 1 - pTouch : pTouch;
	const edge = modelProb - inp.pAsk - unitFee;
	return {
		trigger: edge >= minEdge,
		modelProb: r4(modelProb),
		unitFee: r4(unitFee),
		edge: r4(edge),
		reason: edge >= minEdge ? "ok" : "edge_below_min",
	};
}

/** Leg 2: conservative model-gated taker carry in [0.95, 0.995] (hard ban on >0.995 dust). */
export function evaluateCarrySignal(inp: CarrySignalInput): SignalResult {
	const maxRemSec = inp.maxRemSec ?? 7 * 86_400;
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
	if (inp.tRemSec <= 0 || inp.tRemSec > maxRemSec) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "rem_out_of_bounds",
		};
	}
	const probs = [inp.pBs7d, inp.pBs24h, inp.pT3_7d, inp.pT3_24h];
	if (probs.some((p) => !Number.isFinite(p))) {
		return {
			trigger: false,
			modelProb: 0,
			unitFee,
			edge: 0,
			reason: "missing_model_prob",
		};
	}
	const modelProb = Math.min(...probs);
	const edge = modelProb - inp.pAsk - unitFee;
	return {
		trigger: edge >= minCarryEdge,
		modelProb: r4(modelProb),
		unitFee: r4(unitFee),
		edge: r4(edge),
		reason: edge >= minCarryEdge ? "ok" : "edge_below_min",
	};
}

/** Aggregate trade outcomes with event-level clustering and 50/50 chronological H1/H2 split. */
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
	const uniqueMarkets = new Set<string>();
	for (const t of trades) {
		uniqueMarkets.add(t.conditionId);
		notional += t.notionalUsd;
		netPnl += t.netPnlUsd;
		if (t.won) wins++;
		sumP += t.pExec;
		sumMp += t.modelProb;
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
	if (evRets.length >= 2) {
		const variance =
			evRets.reduce((s, x) => s + (x - meanRet) * (x - meanRet), 0) /
			(evRets.length - 1);
		const sd = Math.sqrt(Math.max(0, variance));
		if (sd > 0) eventTStat = (meanRet / sd) * Math.sqrt(evRets.length);
	}
	const sortedPnlsDesc = evs.map((e) => e.pnl).sort((a, b) => b - a);
	const exBest3 = sortedPnlsDesc.slice(3).reduce((s, x) => s + x, 0);
	const exBest5 = sortedPnlsDesc.slice(5).reduce((s, x) => s + x, 0);

	const midIdx = Math.floor(evs.length / 2);
	const h1Pnl = evs.slice(0, midIdx).reduce((s, e) => s + e.pnl, 0);
	const h2Pnl = evs.slice(midIdx).reduce((s, e) => s + e.pnl, 0);

	let eq = 0;
	let peak = 0;
	let maxDd = 0;
	for (const e of evs) {
		eq += e.pnl;
		if (eq > peak) peak = eq;
		if (peak - eq > maxDd) maxDd = peak - eq;
	}

	return {
		nMarkets: uniqueMarkets.size,
		nEvents: evs.length,
		notionalUsd: r2(notional),
		netPnlUsd: r2(netPnl),
		roiPct: notional > 0 ? r2((netPnl / notional) * 100) : 0,
		winRatePct: r2((wins / trades.length) * 100),
		avgPrice: r4(sumP / trades.length),
		avgModelProb: r4(sumMp / trades.length),
		eventTStat: r2(eventTStat),
		exBest3Usd: r2(exBest3),
		exBest5Usd: r2(exBest5),
		maxDrawdownUsd: r2(maxDd),
		h1PnlUsd: r2(h1Pnl),
		h2PnlUsd: r2(h2Pnl),
	};
}

/** Classify prototype OOS results strictly on +60s delay-stressed stats (never falsifies exemplar category). */
export function classifyPrototypeVerdict(
	legs: ReadonlyArray<{ name: string; stats60s: ClusteredStats }>,
): PrototypeVerdict {
	const winners: string[] = [];
	const tested: Array<{ name: string; s: ClusteredStats }> = [];
	for (const leg of legs) {
		const s = leg.stats60s;
		if (s.nEvents >= 20) tested.push({ name: leg.name, s });
		if (
			s.nEvents >= 20 &&
			s.netPnlUsd > 0 &&
			s.h1PnlUsd > 0 &&
			s.h2PnlUsd > 0 &&
			s.exBest3Usd > 0 &&
			s.eventTStat >= 1.5
		) {
			winners.push(
				`${leg.name}: +$${s.netPnlUsd} (nEv=${s.nEvents}, t=${s.eventTStat}, H1=${s.h1PnlUsd}/H2=${s.h2PnlUsd}, exB3=${s.exBest3Usd})`,
			);
		}
	}
	if (winners.length > 0) {
		return { verdict: "CONDITIONAL_GO", reasons: winners };
	}
	if (
		tested.length === legs.length &&
		legs.length > 0 &&
		tested.every((x) => x.s.netPnlUsd <= 0 || x.s.h2PnlUsd <= 0)
	) {
		return {
			verdict: "BASELINE_REJECTED",
			reasons: tested.map(
				(x) =>
					`${x.name} v1 ruleset rejected at +60s (nEv=${x.s.nEvents}, net=$${x.s.netPnlUsd}, H1=${x.s.h1PnlUsd}/H2=${x.s.h2PnlUsd}, t=${x.s.eventTStat}); scoped strictly to this prototype ruleset.`,
			),
		};
	}
	return {
		verdict: "UNPROVEN",
		reasons: legs.map(
			(l) =>
				`${l.name}: nEv=${l.stats60s.nEvents}, net=$${l.stats60s.netPnlUsd}, H1=${l.stats60s.h1PnlUsd}/H2=${l.stats60s.h2PnlUsd}, exB3=${l.stats60s.exBest3Usd}, t=${l.stats60s.eventTStat}`,
		),
	};
}

// --- Network & OOS backtest runner ---

interface Kline {
	openMs: number;
	open: number;
	high: number;
	low: number;
	close: number;
	closeMs: number;
}

interface GammaEvent {
	id?: string;
	slug?: string;
	startDate?: string;
	endDate?: string;
	markets?: Array<{
		conditionId?: string;
		question?: string;
		slug?: string;
		startDate?: string;
		endDate?: string;
		createdAt?: string;
		outcomes?: string | string[];
		outcomePrices?: string | string[];
		clobTokenIds?: string | string[];
		closed?: boolean;
	}>;
}

interface CandidateMarket {
	conditionId: string;
	eventId: string;
	eventSlug: string;
	title: string;
	slug: string;
	endSec: number;
	startSec: number | null;
	outcomes: [string, string];
	tokenIds: [string, string];
	winnerIdx: 0 | 1;
	spec: ParsedCryptoSpec;
}

interface TradeRow {
	token_id?: string;
	asset?: string;
	price?: number;
	timestamp?: number;
}

const hostState = new Map<string, { nextMs: number; inFlight: number }>();
const httpStats = { ok: 0, err: 0, retries: 0 };

async function fetchJson<T>(
	url: string,
	maxRetries = 3,
	minGapMs = 95,
	maxConc = 3,
): Promise<T | null> {
	if (timeLeft() < 15_000) return null;
	const host = new URL(url).host;
	let st = hostState.get(host);
	if (!st) {
		st = { nextMs: 0, inFlight: 0 };
		hostState.set(host, st);
	}
	while (st.inFlight >= maxConc) await sleep(25);
	st.inFlight++;
	try {
		for (let att = 0; att <= maxRetries; att++) {
			const now = Date.now();
			const wait = Math.max(0, st.nextMs - now);
			st.nextMs = Math.max(now, st.nextMs) + minGapMs;
			if (wait > 0) await sleep(wait);
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 20_000);
			try {
				const res = await fetch(url, {
					signal: ctrl.signal,
					headers: { "user-agent": "poly-barrier-carry-oos/1.0" },
				});
				clearTimeout(timer);
				if (res.status === 404) return null;
				if (res.status === 429 || res.status >= 500) {
					httpStats.retries++;
					if (att === maxRetries) {
						httpStats.err++;
						return null;
					}
					await sleep(500 * 2 ** att + Math.floor(Math.random() * 200));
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
				await sleep(450 * 2 ** att);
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
				if (idx >= items.length || timeLeft() < 25_000) break;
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
	if (Number.isFinite(n) && n > 0)
		return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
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
	for (let i = 0; i < 4 && cur < endMs; i++) {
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
				3,
				110,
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
		await fetchJson<unknown[]>(`${BINANCE_API}/api/v3/klines?${qs}`, 2, 110, 3),
	);
	if (ks.length > 0 && k1mCache.size < 600) k1mCache.set(key, ks);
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
	spec: ParsedCryptoSpec,
	endSec: number,
): Promise<number | null> {
	if (!spec.barrier || !spec.touchDir || !spec.windowStartSec) return null;
	const wsMs = spec.windowStartSec * 1000;
	const endMs = (endSec + 3600) * 1000;
	const hits = (k: Kline): boolean =>
		spec.touchDir === "down"
			? k.low <= (spec.barrier as number)
			: k.high >= (spec.barrier as number);
	for (const hk of hourly) {
		if (hk.closeMs < wsMs) continue;
		if (hk.openMs > endMs) break;
		if (!hits(hk)) continue;
		const mBars = await get1mHour(symbol, Math.floor(hk.openMs / 1000));
		const firstM = mBars.find(
			(mk) => mk.closeMs >= wsMs && mk.openMs <= endMs && hits(mk),
		);
		if (firstM) return Math.floor(firstM.openMs / 1000);
	}
	return null;
}

function stratifyPick(
	items: readonly CandidateMarket[],
	cap: number,
): CandidateMarket[] {
	if (items.length <= cap) return [...items];
	const sorted = [...items].sort((a, b) => a.endSec - b.endSec);
	const out: CandidateMarket[] = [];
	const step = (sorted.length - 1) / Math.max(1, cap - 1);
	for (let i = 0; i < cap; i++)
		out.push(sorted[Math.round(i * step)] as CandidateMarket);
	return out;
}

async function discoverUniverse(): Promise<{
	barriers: CandidateMarket[];
	carryOthers: CandidateMarket[];
	scannedEvents: number;
	rawBarriers: number;
	rawOthers: number;
	minEndDate: string | null;
	maxEndDate: string | null;
}> {
	const nowSec = Math.floor(Date.now() / 1000);
	const cutoffSec = nowSec - 75 * 86_400;
	const seenCid = new Set<string>();
	const barriers: CandidateMarket[] = [];
	const carryOthers: CandidateMarket[] = [];
	let scannedEvents = 0;

	const ingestEvents = (evs: GammaEvent[]) => {
		scannedEvents += evs.length;
		for (const ev of evs) {
			const evSlug = String(ev.slug ?? "");
			const evId = String(ev.id ?? evSlug);
			for (const m of ev.markets ?? []) {
				const cid = String(m.conditionId ?? "").toLowerCase();
				if (!cid || seenCid.has(cid)) continue;
				const endSec = normTsSec(m.endDate ?? ev.endDate);
				if (endSec < cutoffSec || endSec <= 0) continue;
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
				const spec = parseCryptoMarketSpec(
					title,
					slug,
					evSlug,
					endSec,
					startSec,
				);
				if (!spec.symbol || spec.kind === "unknown") continue;
				seenCid.add(cid);
				const cm: CandidateMarket = {
					conditionId: cid,
					eventId: evId,
					eventSlug: evSlug,
					title,
					slug,
					endSec,
					startSec,
					outcomes: [outcomes[0] as string, outcomes[1] as string],
					tokenIds: [tokens[0] as string, tokens[1] as string],
					winnerIdx,
					spec,
				};
				if (spec.kind === "barrier") barriers.push(cm);
				else if (spec.kind === "above_below" || spec.kind === "updown") {
					carryOthers.push(cm);
				}
			}
		}
	};

	// 1) Pure multi-week barrier discovery via tag_slug=hit-price (all crypto assets).
	for (let pg = 0; pg < 3; pg++) {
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
			100,
			2,
		);
		if (!Array.isArray(evs) || evs.length === 0) break;
		ingestEvents(evs);
		if (evs.length < 100) break;
	}

	// 2) Five 15-day volume-ranked slices across the last 75 days (avoids 5m/15m spam).
	for (let slice = 0; slice < 5; slice++) {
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
			limit: "60",
			order: "volume",
			ascending: "false",
		});
		const evs = await fetchJson<GammaEvent[]>(
			`${GAMMA_API}/events?${qs}`,
			2,
			100,
			2,
		);
		if (Array.isArray(evs) && evs.length > 0) ingestEvents(evs);
	}

	const pickedB = stratifyPick(barriers, 120);
	const pickedO = stratifyPick(carryOthers, 120);
	const ends = [...pickedB, ...pickedO]
		.map((m) => m.endSec)
		.filter((x) => x > 0);
	const minEndDate =
		ends.length > 0
			? new Date(Math.min(...ends) * 1000).toISOString().slice(0, 10)
			: null;
	const maxEndDate =
		ends.length > 0
			? new Date(Math.max(...ends) * 1000).toISOString().slice(0, 10)
			: null;
	return {
		barriers: pickedB,
		carryOthers: pickedO,
		scannedEvents,
		rawBarriers: barriers.length,
		rawOthers: carryOthers.length,
		minEndDate,
		maxEndDate,
	};
}

function makeTrade(
	m: CandidateMarket,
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
	return {
		conditionId: m.conditionId,
		eventId: m.eventId,
		family: m.spec.family,
		outcome: m.outcomes[outIdx],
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
		title: m.title.slice(0, 60),
	};
}

async function main(): Promise<void> {
	const startedMs = Date.now();
	const uni = await discoverUniverse();
	const allMkts = [...uni.barriers, ...uni.carryOthers];
	console.log(
		`[proto] scanned=${uni.scannedEvents} barriers=${uni.rawBarriers}->${uni.barriers.length} others=${uni.rawOthers}->${uni.carryOthers.length}`,
	);

	const syms = [
		...new Set(
			allMkts.map((m) => m.spec.symbol).filter((s): s is string => Boolean(s)),
		),
	];
	const earliestSec = Math.max(
		Math.floor(Date.now() / 1000) - 95 * 86_400,
		allMkts.reduce(
			(mn, m) => Math.min(mn, m.spec.windowStartSec ?? m.endSec - 7 * 86_400),
			Math.floor(Date.now() / 1000),
		) -
			8 * 86_400,
	);
	const hourlyBySym = new Map<string, Kline[]>();
	await mapPool(syms, 3, async (sym) => {
		hourlyBySym.set(
			sym,
			await fetchHourlyHistory(sym, earliestSec * 1000, Date.now()),
		);
	});

	const delays = [0, 60, 300] as const;
	const leg1GridEdges = [0.02, 0.03, 0.05] as const;
	const leg2GridEdges = [0.003, 0.005, 0.01] as const;

	const leg1ByDelay: Record<number, BacktestTrade[]> = {
		0: [],
		60: [],
		300: [],
	};
	const leg2ByDelay: Record<number, BacktestTrade[]> = {
		0: [],
		60: [],
		300: [],
	};
	const leg1Grid: Record<string, BacktestTrade[]> = {
		"0.02": [],
		"0.03": [],
		"0.05": [],
	};
	const leg2Grid: Record<string, BacktestTrade[]> = {
		"0.003": [],
		"0.005": [],
		"0.01": [],
	};
	let tapesWithRows = 0;

	await mapPool(allMkts, 3, async (m) => {
		const sym = m.spec.symbol;
		if (!sym) return;
		const hourly = hourlyBySym.get(sym) ?? [];
		if (hourly.length === 0) return;

		const raw = await fetchJson<{ data?: TradeRow[] }>(
			`${DATA_API}/v2/trades?condition=${m.conditionId}&taker_only=false&limit=1000`,
			2,
			85,
			3,
		);
		const rows = Array.isArray(raw?.data) ? raw.data : [];
		if (rows.length === 0) return;
		tapesWithRows++;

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

		const touchSec =
			m.spec.kind === "barrier"
				? await findTouchSec(sym, hourly, m.spec, m.endSec)
				: null;
		let upOpen: number | null = null;
		if (m.spec.kind === "updown" && m.spec.intervalSec) {
			const openSec = m.endSec - m.spec.intervalSec;
			const hHit = hourly.find(
				(k) => Math.abs(k.openMs - openSec * 1000) < 60_000,
			);
			upOpen = hHit
				? hHit.open
				: ((await get1mHour(sym, openSec)).find(
						(k) => Math.abs(k.openMs - openSec * 1000) < 60_000,
					)?.open ?? null);
		}

		for (const outIdx of [0, 1] as const) {
			const outLow = m.outcomes[outIdx].toLowerCase();
			const isNo = outLow === "no";
			const isDown = outLow === "down";
			const targetTok = m.tokenIds[outIdx];
			const normTape = tape.map((t) => ({
				ts: t.ts,
				p: t.tok === targetTok ? t.price : 1 - t.price,
			}));

			const enteredL1 = new Set<string>();
			const enteredL2 = new Set<string>();
			let lastScanTs = 0;

			for (let i = 0; i < normTape.length; i++) {
				const pt = normTape[i] as { ts: number; p: number };
				if (pt.ts - lastScanTs < 300) continue;
				const tRemSec = m.endSec - pt.ts;
				if (tRemSec <= 0) break;
				const maybeL1 =
					m.spec.kind === "barrier" &&
					pt.p >= 0.01 &&
					pt.p <= 0.25 &&
					tRemSec >= 21_600 &&
					enteredL1.size < leg1GridEdges.length;
				const maybeL2 =
					pt.p >= 0.95 &&
					pt.p <= 0.995 &&
					tRemSec <= 7 * 86_400 &&
					enteredL2.size < leg2GridEdges.length;
				if (!maybeL1 && !maybeL2) continue;
				if (
					m.spec.kind === "barrier" &&
					touchSec !== null &&
					pt.ts >= touchSec - 120
				)
					continue;

				lastScanTs = pt.ts;
				const s7 = realizedVol(hourly, pt.ts * 1000, 168, 18);
				const s24 = realizedVol(hourly, pt.ts * 1000, 24, 12);
				const spot1h = closedClose(hourly, pt.ts * 1000);
				if (!s7 || !s24 || !spot1h) continue;

				const tYr = tRemSec / (365 * 86_400);
				const preCheck = (
					spot: number,
				): {
					l1Edge: number;
					l2Edge: number;
					pBs7: number;
					pBs24: number;
					pT3_7: number;
					pT3_24: number;
				} => {
					if (m.spec.kind === "barrier" && m.spec.barrier) {
						const p1 = isNo
							? 1 - oneTouchReflectionProb(spot, m.spec.barrier, s7, tYr, false)
							: oneTouchReflectionProb(spot, m.spec.barrier, s7, tYr, false);
						const p2 = isNo
							? 1 -
								oneTouchReflectionProb(spot, m.spec.barrier, s24, tYr, false)
							: oneTouchReflectionProb(spot, m.spec.barrier, s24, tYr, false);
						const p3 = isNo
							? 1 - oneTouchReflectionProb(spot, m.spec.barrier, s7, tYr, true)
							: oneTouchReflectionProb(spot, m.spec.barrier, s7, tYr, true);
						const p4 = isNo
							? 1 - oneTouchReflectionProb(spot, m.spec.barrier, s24, tYr, true)
							: oneTouchReflectionProb(spot, m.spec.barrier, s24, tYr, true);
						const sigMin = Math.min(s7, s24);
						const pL1 = isNo
							? 1 -
								oneTouchReflectionProb(spot, m.spec.barrier, sigMin, tYr, false)
							: oneTouchReflectionProb(
									spot,
									m.spec.barrier,
									sigMin,
									tYr,
									false,
								);
						return {
							l1Edge: pL1 - pt.p - calcLiveTakerFee(1, pt.p),
							l2Edge:
								Math.min(p1, p2, p3, p4) - pt.p - calcLiveTakerFee(1, pt.p),
							pBs7: p1,
							pBs24: p2,
							pT3_7: p3,
							pT3_24: p4,
						};
					}
					if (m.spec.kind === "above_below" && m.spec.strike && m.spec.dir) {
						const p1 = isNo
							? 1 -
								digitalAboveProb(
									spot,
									m.spec.strike,
									s7,
									tYr,
									m.spec.dir,
									false,
								)
							: digitalAboveProb(
									spot,
									m.spec.strike,
									s7,
									tYr,
									m.spec.dir,
									false,
								);
						const p2 = isNo
							? 1 -
								digitalAboveProb(
									spot,
									m.spec.strike,
									s24,
									tYr,
									m.spec.dir,
									false,
								)
							: digitalAboveProb(
									spot,
									m.spec.strike,
									s24,
									tYr,
									m.spec.dir,
									false,
								);
						const p3 = isNo
							? 1 -
								digitalAboveProb(spot, m.spec.strike, s7, tYr, m.spec.dir, true)
							: digitalAboveProb(
									spot,
									m.spec.strike,
									s7,
									tYr,
									m.spec.dir,
									true,
								);
						const p4 = isNo
							? 1 -
								digitalAboveProb(
									spot,
									m.spec.strike,
									s24,
									tYr,
									m.spec.dir,
									true,
								)
							: digitalAboveProb(
									spot,
									m.spec.strike,
									s24,
									tYr,
									m.spec.dir,
									true,
								);
						return {
							l1Edge: -1,
							l2Edge:
								Math.min(p1, p2, p3, p4) - pt.p - calcLiveTakerFee(1, pt.p),
							pBs7: p1,
							pBs24: p2,
							pT3_7: p3,
							pT3_24: p4,
						};
					}
					if (m.spec.kind === "updown" && upOpen && upOpen > 0) {
						const p1 = isDown
							? 1 - digitalAboveProb(spot, upOpen, s7, tYr, "above", false)
							: digitalAboveProb(spot, upOpen, s7, tYr, "above", false);
						const p2 = isDown
							? 1 - digitalAboveProb(spot, upOpen, s24, tYr, "above", false)
							: digitalAboveProb(spot, upOpen, s24, tYr, "above", false);
						const p3 = isDown
							? 1 - digitalAboveProb(spot, upOpen, s7, tYr, "above", true)
							: digitalAboveProb(spot, upOpen, s7, tYr, "above", true);
						const p4 = isDown
							? 1 - digitalAboveProb(spot, upOpen, s24, tYr, "above", true)
							: digitalAboveProb(spot, upOpen, s24, tYr, "above", true);
						return {
							l1Edge: -1,
							l2Edge:
								Math.min(p1, p2, p3, p4) - pt.p - calcLiveTakerFee(1, pt.p),
							pBs7: p1,
							pBs24: p2,
							pT3_7: p3,
							pT3_24: p4,
						};
					}
					return {
						l1Edge: -1,
						l2Edge: -1,
						pBs7: NaN,
						pBs24: NaN,
						pT3_7: NaN,
						pT3_24: NaN,
					};
				};

				const pre = preCheck(spot1h);
				const worthConfirm =
					(maybeL1 && pre.l1Edge >= -0.02) || (maybeL2 && pre.l2Edge >= -0.005);
				if (!worthConfirm) continue;

				// Exact causal 1m verification before committing any entry.
				const mBars = await get1mHour(sym, pt.ts);
				const spot1m = closedClose(mBars, pt.ts * 1000) ?? spot1h;
				const ex = preCheck(spot1m);

				const execAt = (d: number): { ts: number; p: number } | null => {
					if (d === 0) return { ts: pt.ts, p: pt.p };
					const hit = normTape.find(
						(x, idx) => idx > i && x.ts >= pt.ts + d && x.ts <= pt.ts + d + 900,
					);
					return hit ?? null;
				};

				if (maybeL1 && m.spec.barrier) {
					for (const edgeThr of leg1GridEdges) {
						const k = String(edgeThr);
						if (enteredL1.has(k)) continue;
						const sig = evaluateBarrierTailSignal({
							pAsk: pt.p,
							spot: spot1m,
							barrier: m.spec.barrier,
							sigma7d: s7,
							sigma24h: s24,
							tRemSec,
							alreadyTouched: touchSec !== null && pt.ts >= touchSec - 120,
							isNo,
							minEdge: edgeThr,
							maxPrice: 0.25,
						});
						if (!sig.trigger) continue;
						enteredL1.add(k);
						const e60 = execAt(60);
						if (e60)
							leg1Grid[k]?.push(
								makeTrade(
									m,
									outIdx,
									"barrier_tail",
									pt.ts,
									e60.ts,
									pt.p,
									e60.p,
									sig.modelProb,
									50,
								),
							);
						if (edgeThr === 0.03) {
							for (const d of delays) {
								const exP = execAt(d);
								if (exP)
									leg1ByDelay[d]?.push(
										makeTrade(
											m,
											outIdx,
											"barrier_tail",
											pt.ts,
											exP.ts,
											pt.p,
											exP.p,
											sig.modelProb,
											50,
										),
									);
							}
						}
					}
				}
				if (maybeL2 && Number.isFinite(ex.pBs7)) {
					for (const edgeThr of leg2GridEdges) {
						const k = String(edgeThr);
						if (enteredL2.has(k)) continue;
						const sig = evaluateCarrySignal({
							pAsk: pt.p,
							pBs7d: ex.pBs7,
							pBs24h: ex.pBs24,
							pT3_7d: ex.pT3_7,
							pT3_24h: ex.pT3_24,
							tRemSec,
							minCarryEdge: edgeThr,
						});
						if (!sig.trigger) continue;
						enteredL2.add(k);
						const e60 = execAt(60);
						if (e60)
							leg2Grid[k]?.push(
								makeTrade(
									m,
									outIdx,
									"carry_95_995",
									pt.ts,
									e60.ts,
									pt.p,
									e60.p,
									sig.modelProb,
									100,
								),
							);
						if (edgeThr === 0.005) {
							for (const d of delays) {
								const exP = execAt(d);
								if (exP)
									leg2ByDelay[d]?.push(
										makeTrade(
											m,
											outIdx,
											"carry_95_995",
											pt.ts,
											exP.ts,
											pt.p,
											exP.p,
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

	const l1Stats60 = computeEventClusteredStats(leg1ByDelay[60] ?? []);
	const l2Stats60 = computeEventClusteredStats(leg2ByDelay[60] ?? []);
	const combined60 = computeEventClusteredStats([
		...(leg1ByDelay[60] ?? []),
		...(leg2ByDelay[60] ?? []),
	]);
	const verdict = classifyPrototypeVerdict([
		{ name: "leg1_barrier_tail", stats60s: l1Stats60 },
		{ name: "leg2_carry_95_995", stats60s: l2Stats60 },
	]);

	const l2ByFam: Record<string, ClusteredStats> = {};
	for (const fam of [
		"crypto_barrier",
		"crypto_daily_above",
		"crypto_hourly_above",
		"crypto_intraday_updown",
	] as const) {
		const sub = (leg2ByDelay[60] ?? []).filter((t) => t.family === fam);
		if (sub.length > 0)
			l2ByFam[fam.replace("crypto_", "")] = computeEventClusteredStats(sub);
	}

	const sampleTradesTop10 = [
		...(leg1ByDelay[60] ?? []),
		...(leg2ByDelay[60] ?? []),
	]
		.sort((a, b) => Math.abs(b.netPnlUsd) - Math.abs(a.netPnlUsd))
		.slice(0, 10)
		.map((t) => ({
			l: t.leg === "barrier_tail" ? "L1" : "L2",
			f: t.family.replace("crypto_", ""),
			o: t.outcome,
			ps: t.pSignal,
			pe: t.pExec,
			mp: t.modelProb,
			w: t.won,
			pnl: r1(t.netPnlUsd),
			t: t.title.slice(0, 42),
		}));

	const out: Record<string, unknown> = {
		meta: {
			elapsedSec: r2((Date.now() - startedMs) / 1000),
			softDeadlineHit: timeLeft() < 25_000,
			httpStats,
			feeBasis: LIVE_FD,
		},
		universe: {
			scannedEvents: uni.scannedEvents,
			rawBarriers: uni.rawBarriers,
			sampledBarriers: uni.barriers.length,
			rawOthers: uni.rawOthers,
			sampledOthers: uni.carryOthers.length,
			minEndDate: uni.minEndDate,
			maxEndDate: uni.maxEndDate,
			tapesWithRows,
			symbols: syms,
		},
		leg1BarrierTail: {
			delay0s: computeEventClusteredStats(leg1ByDelay[0] ?? []),
			delay60s: l1Stats60,
			delay300s: computeEventClusteredStats(leg1ByDelay[300] ?? []),
			grid: Object.fromEntries(
				leg1GridEdges.map((e) => [
					String(e),
					computeEventClusteredStats(leg1Grid[String(e)] ?? []),
				]),
			),
		},
		leg2Carry95_995: {
			delay0s: computeEventClusteredStats(leg2ByDelay[0] ?? []),
			delay60s: l2Stats60,
			delay300s: computeEventClusteredStats(leg2ByDelay[300] ?? []),
			byFamily: l2ByFam,
			grid: Object.fromEntries(
				leg2GridEdges.map((e) => [
					String(e),
					computeEventClusteredStats(leg2Grid[String(e)] ?? []),
				]),
			),
		},
		combined60s: combined60,
		verdict,
		sampleTradesTop10,
	};

	let json = JSON.stringify(out);
	for (const keep of [6, 3, 0]) {
		if (Buffer.byteLength(json, "utf8") <= MAX_RESULT_BYTES) break;
		out.sampleTradesTop10 =
			keep > 0 ? sampleTradesTop10.slice(0, keep) : undefined;
		json = JSON.stringify(out);
	}
	const outFile = process.env.POLY_RESEARCH_RESULT_FILE;
	if (outFile) {
		writeFileSync(outFile, json, "utf8");
		console.log(`[proto] wrote ${Buffer.byteLength(json, "utf8")} bytes`);
	} else {
		console.log(json);
	}
	console.log(
		`[proto] done verdict=${verdict.verdict} L1_60s=$${l1Stats60.netPnlUsd}(nEv=${l1Stats60.nEvents}) L2_60s=$${l2Stats60.netPnlUsd}(nEv=${l2Stats60.nEvents})`,
	);
}

const isMain =
	typeof process.argv[1] === "string" &&
	process.argv[1].length > 0 &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (process.env.POLY_RESEARCH_RESULT_FILE || isMain) {
	main().catch((err) => {
		console.error(
			"[proto] fatal:",
			err instanceof Error ? (err.stack ?? err.message) : String(err),
		);
		process.exit(1);
	});
}
