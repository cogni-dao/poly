#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/crypto-fair-value-parity`
 * Purpose: Hosted `poly-sandbox` (Node 22 `--permission`) compatible parity and
 *   causal OOS verification script for `story.5074` Slice 6:
 *   - verifies exact (`< 1e-12`) parity between `createCryptoRvSviEnsembleEvaluator`
 *     (`evaluate` / `evaluateBarrier`) and direct pure fair-value library calls
 *     across baseline `rv_svi_total_var_ensemble`, PR #1004 forward `F(T)` + VRP
 *     shrinkage, funding-carry drift, and PR #1000 drifted SV-t3/BGK barriers;
 *   - measures chronological event-grouped OOS Brier/LogLoss deltas vs market mid
 *     and vs baseline, including the recorded non-lockbox `preview/` window
 *     (`preview/cba2c57e97e9`, `preview/2eff17b03dec`, `preview/f777ba93c757`)
 *     while strictly excluding lockbox `preview/cd7425ab858c`.
 * Scope: Read-only CLI under `scripts/quant/`; relative import of
 *   `../../app/src/features/fair-value` + safe Node builtins (`node:fs`, `node:path`,
 *   `node:url`) + global `fetch` only. Zero adapter/secret/write imports.
 * Links: work/items/story.5074, work/items/spike.5050
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	aggregateKlinesToHourlyRv,
	assignChronologicalEventSplits,
	bonferroniTThreshold,
	buildCausalDiurnalVarianceProfile,
	type CalibrationObservation,
	CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS,
	CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
	type CryptoBarrierRvSviEnsembleParams,
	type CryptoFittedSviExpirySlice,
	type CryptoForwardCarrySnapshot,
	type CryptoRvSviEnsembleParams,
	computeAnnualizedForwardCarry,
	computeBrierScore,
	computeCarryAnchoredForward,
	computeDiurnalVarianceFraction,
	computeDiurnalVarianceMultiplier,
	computeLogLoss,
	computeRealizedVolFromHourlyRv,
	createCryptoRvSviEnsembleEvaluator,
	cryptoDistributionFairValueModel,
	DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
	DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
	type DiurnalVarianceProfile,
	evaluateCryptoBarrierRvSviEnsemble,
	evaluateCryptoDistributionFairValue,
	evaluateCryptoRvSviTotalVarEnsemble,
	evaluateFairValueCalibration,
	evaluateNetOfFeeCalibration,
	fitRawSviSlice,
	type HourlyRealizedVarianceBar,
	type HourlyVarianceSample,
	type SviFitPoint,
	toExternalFairFact,
	type VenueFeeDescriptor,
} from "../../app/src/features/fair-value";

export const LOCKBOX_BOOT_ID = "cd7425ab858c" as const;
export const MAX_RESULT_BYTES = 11_800;
export const PREVIEW_NON_LOCKBOX_BOOTS = [
	"cba2c57e97e9",
	"2eff17b03dec",
	"f777ba93c757",
] as const;
export const PREVIEW_NON_LOCKBOX_START_MS = Date.parse("2026-12-25T00:00:00Z");
export const PREVIEW_NON_LOCKBOX_END_MS = Date.parse("2026-12-30T05:18:02Z");

const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const BINANCE_FAPI = "https://fapi.binance.com";
const DERIBIT_API = "https://www.deribit.com/api/v2/public";
const DERIBIT_HISTORY_API = "https://history.deribit.com/api/v2/public";

const BTC_DAILY_SERIES_ID = 45;
const ETH_DAILY_SERIES_ID = 42;
const BTC_BARRIER_DAILY_SERIES_ID = 10200;
const ETH_BARRIER_DAILY_SERIES_ID = 11297;
const BTC_BARRIER_WEEKLY_SERIES_ID = 10151;
const ETH_BARRIER_WEEKLY_SERIES_ID = 10152;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;

const DEFAULT_FEE_DESC: VenueFeeDescriptor = Object.freeze({
	rate: 0.01,
	exponent: 1,
	takerOnly: true,
});

const EXCLUDED_NON_DIGITAL_ABOVE_RE =
	/\b(?:dip|hit|reach|touch|stay|drop|fall|crash|plunge|break|climb|rally|pump|ever|before|by|between|outperform|gas\s+fees?|dominance|green\s+days?|red\s+days?|market\s+cap|fdv|etf|block|difficulty|halving|hashrate)\b|\band\s+(?:below|under)\b/i;

const DAILY_DIGITAL_EXPIRY_RE =
	/^\s*will\s+(?:the\s+price\s+of\s+)?(bitcoin|btc|ethereum|eth)\s+(?:be|close|end)\s+(above|below)\s+\$(\d+(?:\.\d+)?)\s*(k)?\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?\??\s*$/i;

const DAILY_SHORT_DIGITAL_EXPIRY_RE =
	/^\s*(bitcoin|btc|ethereum|eth)\s+(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?\??\s*$/i;

const HOURLY_DIGITAL_EXPIRY_RE =
	/^\s*(bitcoin|btc|ethereum|eth)\s+(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,\s*\d{4})?,?\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\s+et\??\s*$/i;

const EXCLUDED_NON_BARRIER_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|outperform|vs\.?|up\s+or\s+down|updown|5m|15m|5-minute|15-minute|between|dominance|market\s+cap|fdv|etf|gas\s+fees?|green\s+days?|red\s+days?)\b|%/i;

const BARRIER_TITLE_RE =
	/\b(reach|hit|touch|pump\s+to|climb\s+to|rally\s+to|dip\s+to|dip\s+below|drop\s+to|drop\s+below|fall\s+to|fall\s+below|crash\s+to|plunge\s+to)\s+\$?(\d+(?:\.\d+)?)\s*([km])?\b/i;

const BARRIER_GROUP_RE = /([↑↓])\s*\$?(\d+(?:\.\d+)?)\s*([km])?/i;

const BARRIER_CONTEXT_RE =
	/\b(?:what\s+price\s+will|hit|reach|dip|touch|drop|fall|crash|plunge)\b/i;

const DERIBIT_EXPIRY_RE = /^(\d{1,2})([A-Z]{3})(\d{2})$/;
const DERIBIT_MONTHS: Readonly<Record<string, number>> = Object.freeze({
	JAN: 0,
	FEB: 1,
	MAR: 2,
	APR: 3,
	MAY: 4,
	JUN: 5,
	JUL: 6,
	AUG: 7,
	SEP: 8,
	OCT: 9,
	NOV: 10,
	DEC: 11,
});

export type ParityCliMode = "fixture" | "full";

export interface ParsedParityArgs {
	readonly mode: ParityCliMode;
	readonly maxEvents: number;
	readonly maxBarrierEvents: number;
	readonly outFile: string | null;
}

export interface CompactVariantMetrics {
	readonly variant: string;
	readonly verdict: string;
	readonly overlap: number;
	readonly nHoldoutEv: number;
	readonly nHoldoutObs: number;
	readonly mBr: number | null;
	readonly mkBr: number | null;
	readonly brVsMkt: number | null;
	readonly brT: number | null;
	readonly mLL: number | null;
	readonly mkLL: number | null;
	readonly llVsMkt: number | null;
	readonly llT: number | null;
	readonly ece: number | null;
	readonly mkEce: number | null;
	readonly brVsBase: number | null;
	readonly llVsBase: number | null;
	readonly takerNet: number | null;
	readonly takerT: number | null;
	readonly makerRef: number | null;
}

interface KlineBar {
	readonly openMs: number;
	readonly closeMs: number;
	readonly high: number;
	readonly low: number;
	readonly close: number;
}

interface BinanceFundingRow {
	readonly tsMs: number;
	readonly rateAnn: number;
}

interface BinancePremiumBar {
	readonly closeMs: number;
	readonly close: number;
}

interface DeribitFundingRow {
	readonly tsMs: number;
	readonly indexPrice: number;
	readonly interest8h: number;
}

interface DeribitHourlyBar {
	readonly closeMs: number;
	readonly close: number;
}

interface FittedPitSviExpiry {
	readonly expiryMs: number;
	readonly tYears: number;
	readonly forward: number;
	readonly forwardCarry: number;
	readonly observedAtMs: number;
	readonly svi: CryptoFittedSviExpirySlice["svi"];
	readonly sviForward: CryptoFittedSviExpirySlice["svi"] | null;
}

function r4(v: number | null | undefined): number | null {
	if (typeof v !== "number" || !Number.isFinite(v)) return null;
	return Math.round(v * 10_000) / 10_000;
}

function clampDrift(val: number, maxAbs: number): number {
	if (!Number.isFinite(val)) return 0;
	return Math.max(-maxAbs, Math.min(maxAbs, val));
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

async function mapLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from(
		{ length: Math.max(1, Math.min(limit, items.length)) },
		async () => {
			while (next < items.length) {
				const idx = next;
				next += 1;
				out[idx] = await fn(items[idx] as T, idx);
			}
		},
	);
	await Promise.all(workers);
	return out;
}

function parseJsonStringArray(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map((v) => String(v));
	if (typeof raw === "string") {
		try {
			const parsed: unknown = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function parseFeeDescriptor(raw: unknown): VenueFeeDescriptor {
	if (raw && typeof raw === "object") {
		const rec = raw as Record<string, unknown>;
		const rate = rec.rate;
		const exponent = rec.exponent;
		if (
			typeof rate === "number" &&
			Number.isFinite(rate) &&
			rate >= 0 &&
			typeof exponent === "number" &&
			Number.isFinite(exponent) &&
			exponent >= 0
		) {
			return { rate, exponent, takerOnly: rec.takerOnly !== false };
		}
	}
	return DEFAULT_FEE_DESC;
}

function parseDeribitExpiryMs(expStr: string): number | null {
	const m = DERIBIT_EXPIRY_RE.exec(expStr.trim().toUpperCase());
	if (!m) return null;
	const day = Number(m[1]);
	const monthIdx = DERIBIT_MONTHS[m[2] ?? ""];
	const year = 2000 + Number(m[3]);
	if (monthIdx === undefined || !Number.isInteger(day) || day < 1 || day > 31) {
		return null;
	}
	const dt = new Date(Date.UTC(year, monthIdx, day, 8, 0, 0, 0));
	if (
		dt.getUTCFullYear() !== year ||
		dt.getUTCMonth() !== monthIdx ||
		dt.getUTCDate() !== day
	) {
		return null;
	}
	return dt.getTime();
}

function parseDigitalTitle(title: string): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly strike: number;
	readonly direction: "above" | "below";
} | null {
	if (EXCLUDED_NON_DIGITAL_ABOVE_RE.test(title) || /%/.test(title)) return null;
	const clean = title.replace(/,/g, "");
	const match =
		DAILY_DIGITAL_EXPIRY_RE.exec(clean) ??
		DAILY_SHORT_DIGITAL_EXPIRY_RE.exec(clean) ??
		HOURLY_DIGITAL_EXPIRY_RE.exec(clean);
	if (!match) return null;
	const asset = (match[1] ?? "").toLowerCase();
	const verb = (match[2] ?? "").toLowerCase();
	const rawVal = Number(match[3]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
	return {
		symbol: asset.startsWith("eth") ? "ETHUSDT" : "BTCUSDT",
		strike: match[4] ? rawVal * 1_000 : rawVal,
		direction: verb === "below" ? "below" : "above",
	};
}

function parseBarrierTitle(
	title: string,
	groupItemTitle = "",
): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly barrier: number;
	readonly touchDir: "up" | "down";
} | null {
	if (EXCLUDED_NON_BARRIER_RE.test(`${title} ${groupItemTitle}`)) return null;
	const cleanTitle = title.replace(/,/g, "");
	const cleanGroup = groupItemTitle.replace(/,/g, "");
	const hasBtc = /\b(?:bitcoin|btc)\b/i.test(cleanTitle);
	const hasEth = /\b(?:ethereum|eth)\b/i.test(cleanTitle);
	if (hasBtc === hasEth) return null;
	const tMatch = BARRIER_TITLE_RE.exec(cleanTitle);
	const gMatch =
		!tMatch && BARRIER_CONTEXT_RE.test(cleanTitle)
			? BARRIER_GROUP_RE.exec(cleanGroup)
			: null;
	const m = tMatch ?? gMatch;
	if (!m) return null;
	const verb = (m[1] ?? "").toLowerCase();
	const rawVal = Number(m[2]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
	const unit = (m[3] ?? "").toLowerCase();
	const barrier =
		unit === "k" ? rawVal * 1_000 : unit === "m" ? rawVal * 1_000_000 : rawVal;
	const touchDir: "up" | "down" =
		verb === "↓" ||
		verb.startsWith("dip") ||
		verb.startsWith("drop") ||
		verb.startsWith("fall") ||
		verb.startsWith("crash") ||
		verb.startsWith("plunge")
			? "down"
			: "up";
	return { symbol: hasEth ? "ETHUSDT" : "BTCUSDT", barrier, touchDir };
}

function assertLockboxExcluded(bootIds: readonly string[]): void {
	for (const id of bootIds) {
		if (id.trim().toLowerCase() === LOCKBOX_BOOT_ID) {
			throw new Error(`lockbox_boot_forbidden:${LOCKBOX_BOOT_ID}`);
		}
	}
}

function summarizeVariant(
	variant: string,
	obs: readonly CalibrationObservation[],
	baselineHoldout: ReadonlyMap<string, { brier: number; ll: number }> | null,
	trialCount: number,
	minEvents: number,
	testedScope: string,
): {
	readonly compact: CompactVariantMetrics;
	readonly holdoutLosses: Map<string, { brier: number; ll: number }>;
} {
	const cal = evaluateFairValueCalibration(obs, {
		modelId: cryptoDistributionFairValueModel.modelId,
		modelSemver: cryptoDistributionFairValueModel.modelSemver,
		testedScope,
		notTested: "live L2 queue fills, intraday <12h horizons",
		trialCount,
		minEvents,
	});
	const fee = evaluateNetOfFeeCalibration(obs);
	const h = cal.splits.HOLDOUT;
	const { assigned } = assignChronologicalEventSplits(obs);
	const holdoutLosses = new Map<string, { brier: number; ll: number }>();
	let brVsBaseSum = 0;
	let llVsBaseSum = 0;
	let matchedBase = 0;
	for (const row of assigned) {
		if (row.split !== "HOLDOUT") continue;
		const brier = computeBrierScore(row.modelProb, row.outcome);
		const ll = computeLogLoss(row.modelProb, row.outcome);
		holdoutLosses.set(row.marketId, { brier, ll });
		const base = baselineHoldout?.get(row.marketId);
		if (base) {
			brVsBaseSum += base.brier - brier;
			llVsBaseSum += base.ll - ll;
			matchedBase += 1;
		}
	}
	return {
		compact: {
			variant,
			verdict: cal.verdict,
			overlap: cal.overlapCount,
			nHoldoutEv: h.nEvents,
			nHoldoutObs: h.nObservations,
			mBr: r4(h.modelBrier),
			mkBr: r4(h.marketBrier),
			brVsMkt: r4(h.brierDelta),
			brT: r4(h.brierEventTStat),
			mLL: r4(h.modelLogLoss),
			mkLL: r4(h.marketLogLoss),
			llVsMkt: r4(h.logLossDelta),
			llT: r4(h.logLossEventTStat),
			ece: r4(h.eceModel),
			mkEce: r4(h.eceMarket),
			brVsBase: matchedBase > 0 ? r4(brVsBaseSum / matchedBase) : null,
			llVsBase: matchedBase > 0 ? r4(llVsBaseSum / matchedBase) : null,
			takerNet: r4(fee.splits.HOLDOUT.taker.meanNetPnl),
			takerT: r4(fee.splits.HOLDOUT.taker.netPnlEventTStat),
			makerRef: r4(fee.splits.HOLDOUT.makerMidReference.meanNetPnl),
		},
		holdoutLosses,
	};
}

function summarizeSliceDelta(
	obsBase: readonly CalibrationObservation[],
	obsCand: readonly CalibrationObservation[],
): {
	readonly nEv: number;
	readonly nObs: number;
	readonly mkBr: number | null;
	readonly baseBr: number | null;
	readonly candBr: number | null;
	readonly brVsMkt: number | null;
	readonly brVsBase: number | null;
	readonly mkLL: number | null;
	readonly baseLL: number | null;
	readonly candLL: number | null;
	readonly llVsMkt: number | null;
	readonly llVsBase: number | null;
} {
	const baseByMkt = new Map<string, CalibrationObservation>();
	for (const o of obsBase) baseByMkt.set(o.marketId, o);
	const evs = new Set<string>();
	let n = 0;
	let mkBr = 0;
	let baseBr = 0;
	let candBr = 0;
	let mkLL = 0;
	let baseLL = 0;
	let candLL = 0;
	for (const c of obsCand) {
		const b = baseByMkt.get(c.marketId);
		if (!b) continue;
		evs.add(c.eventId);
		n += 1;
		mkBr += computeBrierScore(c.marketProb, c.outcome);
		baseBr += computeBrierScore(b.modelProb, c.outcome);
		candBr += computeBrierScore(c.modelProb, c.outcome);
		mkLL += computeLogLoss(c.marketProb, c.outcome);
		baseLL += computeLogLoss(b.modelProb, c.outcome);
		candLL += computeLogLoss(c.modelProb, c.outcome);
	}
	if (n === 0) {
		return {
			nEv: 0,
			nObs: 0,
			mkBr: null,
			baseBr: null,
			candBr: null,
			brVsMkt: null,
			brVsBase: null,
			mkLL: null,
			baseLL: null,
			candLL: null,
			llVsMkt: null,
			llVsBase: null,
		};
	}
	return {
		nEv: evs.size,
		nObs: n,
		mkBr: r4(mkBr / n),
		baseBr: r4(baseBr / n),
		candBr: r4(candBr / n),
		brVsMkt: r4((mkBr - candBr) / n),
		brVsBase: r4((baseBr - candBr) / n),
		mkLL: r4(mkLL / n),
		baseLL: r4(baseLL / n),
		candLL: r4(candLL / n),
		llVsMkt: r4((mkLL - candLL) / n),
		llVsBase: r4((baseLL - candLL) / n),
	};
}

function causalLastIdx<T>(
	arr: readonly T[],
	asOfMs: number,
	getTs: (item: T) => number,
): number {
	let lo = 0;
	let hi = arr.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (getTs(arr[mid] as T) <= asOfMs) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return ans;
}

function buildSyntheticSviSlices(
	asOfMs: number,
	spot: number,
	baseIv: number,
): readonly CryptoFittedSviExpirySlice[] {
	const lowerExp = asOfMs + 6 * HOUR_MS;
	const upperExp = asOfMs + 72 * HOUR_MS;
	const makeFit = (expMs: number, iv: number) => {
		const tY = (expMs - asOfMs) / MS_PER_YEAR;
		const pts: SviFitPoint[] = [-0.15, -0.08, -0.03, 0, 0.03, 0.08, 0.15].map(
			(k) => ({
				k,
				w: (iv - 0.12 * k + 0.35 * k * k) ** 2 * tY,
			}),
		);
		const fit = fitRawSviSlice(pts, tY);
		if (!fit) throw new Error("synthetic_svi_fit_failed");
		return {
			expiryMs: expMs,
			forward: spot,
			observedAtMs: asOfMs - 1_000,
			tYears: tY,
			svi: fit.params,
		};
	};
	return [makeFit(lowerExp, baseIv), makeFit(upperExp, baseIv + 0.03)];
}

function deterministicUnit(seed: number): number {
	const x = Math.sin(seed * 12.9898 + 78.233) * 43_758.5453;
	return x - Math.floor(x);
}

/** Deterministic offline fixture proving evaluator/direct parity (< 1e-12) and causal refusals. */
export function runFixtureParity() {
	assertLockboxExcluded(PREVIEW_NON_LOCKBOX_BOOTS);
	const baseMs = Date.parse("2026-12-26T12:00:00Z");
	const barMs = 5 * 60_000;
	const klines = Array.from({ length: 48 * 12 }, (_, i) => {
		const openMs = baseMs - (48 * 12 - i) * barMs;
		const closeMs = openMs + barMs - 1;
		const wave = Math.sin(i * 0.45) * 140 + (i % 2 === 0 ? 90 : -85);
		return { openMs, closeMs, close: 90_000 + wave };
	});
	const hourlyRv = aggregateKlinesToHourlyRv(klines);
	const sviSlices = buildSyntheticSviSlices(baseMs, 90_000, 0.58);
	const baseEval = createCryptoRvSviEnsembleEvaluator();
	const fwdEval = createCryptoRvSviEnsembleEvaluator(
		CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
	);
	const fundEval = createCryptoRvSviEnsembleEvaluator(
		CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS,
	);
	const rvCache = baseEval.prepareRv(klines, baseMs);
	if (!rvCache) throw new Error("fixture_rv_cache_null");
	const sviCache = { receiptAtMs: baseMs - 1_000, slices: sviSlices };

	const carry: CryptoForwardCarrySnapshot = {
		observedAtMs: baseMs - 2_000,
		datedCarryAnn: 0.08,
		deribitFundingAnn: 0.04,
		binanceFundingAnn: 0.06,
		deribitPerpBasis: 0.0005,
		binancePerpBasis: 0.0003,
		indexPrice: 89_990,
	};

	const baseObs: CalibrationObservation[] = [];
	const fwdObs: CalibrationObservation[] = [];
	const fundObs: CalibrationObservation[] = [];
	const reflObs: CalibrationObservation[] = [];
	const barrierObs: CalibrationObservation[] = [];
	let maxDigitalBaseDiff = 0;
	let maxDigitalFwdDiff = 0;
	let maxDigitalFundDiff = 0;
	let maxBarrierDiff = 0;

	const lowerSvi = sviSlices[0];
	const upperSvi = sviSlices[1];
	if (!lowerSvi || !upperSvi) throw new Error("fixture_svi_slices_missing");
	const nEvents = 80;
	for (let i = 0; i < nEvents; i += 1) {
		const spot = 89_000 + (i % 11) * 200;
		const endMs = baseMs + (12 + (i % 2) * 12) * HOUR_MS + i * 1_000;
		const evId = `fix-dig-${i}`;
		for (const offset of [-1_500, 0, 1_500]) {
			const strike = spot + offset;
			const mktId = `${evId}:${strike}`;
			const pBaseEval = baseEval.evaluate({
				strike,
				direction: "above",
				inverted: false,
				expiryAtMs: endMs,
				spot,
				spotObservedAtMs: baseMs - 1_000,
				rvCache,
				rvObservedAtMs: baseMs - 1_000,
				sviCache,
				asOfMs: baseMs,
				maxSpotAgeMs: 60_000,
				maxRvAgeMs: 1_800_000,
				maxSviAgeMs: 180_000,
			});
			const rBaseDir = toExternalFairFact(
				evaluateCryptoRvSviTotalVarEnsemble(
					{
						direction: "above",
						strike,
						spot,
						spotObservedAtMs: baseMs - 1_000,
						hourlyRv: rvCache.hourlyRv,
						rvObservedAtMs: baseMs - 1_000,
						sviSlices,
						expiryAtMs: endMs,
						asOfMs: baseMs,
						diurnalProfile: rvCache.diurnalProfile,
						inverted: false,
					},
					DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
				),
			);
			const pFwdEval = fwdEval.evaluate({
				strike,
				direction: "above",
				inverted: false,
				expiryAtMs: endMs,
				spot,
				spotObservedAtMs: baseMs - 1_000,
				rvCache,
				rvObservedAtMs: baseMs - 1_000,
				sviCache,
				asOfMs: baseMs,
				maxSpotAgeMs: 60_000,
				maxRvAgeMs: 1_800_000,
				maxSviAgeMs: 180_000,
				carry,
				maxCarryAgeMs: 300_000,
			});
			const rFwdDir = toExternalFairFact(
				evaluateCryptoRvSviTotalVarEnsemble(
					{
						direction: "above",
						strike,
						spot,
						spotObservedAtMs: baseMs - 1_000,
						carry,
						hourlyRv: rvCache.hourlyRv,
						rvObservedAtMs: baseMs - 1_000,
						sviSlices,
						expiryAtMs: endMs,
						asOfMs: baseMs,
						diurnalProfile: rvCache.diurnalProfile,
						inverted: false,
					},
					CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
				),
			);
			const pFundEval = fundEval.evaluate({
				strike,
				direction: "above",
				inverted: false,
				expiryAtMs: endMs,
				spot,
				spotObservedAtMs: baseMs - 1_000,
				rvCache,
				rvObservedAtMs: baseMs - 1_000,
				sviCache,
				asOfMs: baseMs,
				maxSpotAgeMs: 60_000,
				maxRvAgeMs: 1_800_000,
				maxSviAgeMs: 180_000,
				carry,
				maxCarryAgeMs: 300_000,
			});
			const rFundDir = toExternalFairFact(
				evaluateCryptoRvSviTotalVarEnsemble(
					{
						direction: "above",
						strike,
						spot,
						spotObservedAtMs: baseMs - 1_000,
						carry,
						hourlyRv: rvCache.hourlyRv,
						rvObservedAtMs: baseMs - 1_000,
						sviSlices,
						expiryAtMs: endMs,
						asOfMs: baseMs,
						diurnalProfile: rvCache.diurnalProfile,
						inverted: false,
					},
					CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS,
				),
			);
			if (
				pBaseEval === null ||
				!rBaseDir ||
				pFwdEval === null ||
				!rFwdDir ||
				pFundEval === null ||
				!rFundDir
			) {
				throw new Error("fixture_digital_eval_null");
			}
			maxDigitalBaseDiff = Math.max(
				maxDigitalBaseDiff,
				Math.abs(pBaseEval - rBaseDir.pStar),
			);
			maxDigitalFwdDiff = Math.max(
				maxDigitalFwdDiff,
				Math.abs(pFwdEval - rFwdDir.pStar),
			);
			maxDigitalFundDiff = Math.max(
				maxDigitalFundDiff,
				Math.abs(pFundEval - rFundDir.pStar),
			);

			const outcome: 0 | 1 =
				deterministicUnit(i * 17 + offset) < pFwdEval ? 1 : 0;
			const marketProb = Math.min(0.98, Math.max(0.02, pBaseEval * 0.9 + 0.05));
			baseObs.push({
				eventId: evId,
				marketId: mktId,
				eventEndMs: endMs,
				modelProb: pBaseEval,
				marketProb,
				outcome,
				feeDescriptor: DEFAULT_FEE_DESC,
			});
			fwdObs.push({
				eventId: evId,
				marketId: mktId,
				eventEndMs: endMs,
				modelProb: pFwdEval,
				marketProb,
				outcome,
				feeDescriptor: DEFAULT_FEE_DESC,
			});
			fundObs.push({
				eventId: evId,
				marketId: mktId,
				eventEndMs: endMs,
				modelProb: pFundEval,
				marketProb,
				outcome,
				feeDescriptor: DEFAULT_FEE_DESC,
			});
		}

		const bEvId = `fix-bar-${i}`;
		for (const touchDir of ["up", "down"] as const) {
			const barrier = touchDir === "up" ? spot + 2_500 : spot - 2_500;
			const mktId = `${bEvId}:${touchDir}`;
			const pBarEval = baseEval.evaluateBarrier({
				barrier,
				touchDir,
				inverted: false,
				expiryAtMs: endMs,
				spot,
				spotObservedAtMs: baseMs - 1_000,
				rvCache,
				rvObservedAtMs: baseMs - 1_000,
				sviCache,
				asOfMs: baseMs,
				maxSpotAgeMs: 60_000,
				maxRvAgeMs: 1_800_000,
				maxSviAgeMs: 180_000,
				carry,
				maxCarryAgeMs: 300_000,
			});
			const rBarDir = toExternalFairFact(
				evaluateCryptoBarrierRvSviEnsemble(
					{
						touchDir,
						barrier,
						spot,
						spotObservedAtMs: baseMs - 1_000,
						hourlyRv: rvCache.hourlyRv,
						rvObservedAtMs: baseMs - 1_000,
						sviSlices,
						expiryAtMs: endMs,
						asOfMs: baseMs,
						diurnalProfile: rvCache.diurnalProfile,
						carry,
						inverted: false,
					},
					DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
				),
			);
			const rRefl = evaluateCryptoDistributionFairValue(
				{
					contractKind: "one_touch_barrier",
					touchDir,
					barrier,
					alreadyTouched: false,
					spot,
					spotObservedAtMs: baseMs - 1_000,
					sigmaShortAnn: 0.58,
					sigmaLongAnn: 0.58,
					sigmaObservedAtMs: baseMs - 1_000,
					expiryAtMs: endMs,
					asOfMs: baseMs,
					barrierPricingMode: "reflection",
					sviBracketingSlices: {
						lower: {
							...lowerSvi.svi,
							forward: lowerSvi.forward,
							tYears: lowerSvi.tYears,
							observedAtMs: lowerSvi.observedAtMs,
						},
						upper: {
							...upperSvi.svi,
							forward: upperSvi.forward,
							tYears: upperSvi.tYears,
							observedAtMs: upperSvi.observedAtMs,
						},
						targetForward: spot,
					},
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSpotAgeMs: 60_000,
					maxSigmaAgeMs: 1_800_000,
					maxSviAgeMs: 180_000,
				},
			);
			if (pBarEval === null || !rBarDir || !rRefl.ok) {
				throw new Error("fixture_barrier_eval_null");
			}
			maxBarrierDiff = Math.max(
				maxBarrierDiff,
				Math.abs(pBarEval - rBarDir.pStar),
			);
			const outcome: 0 | 1 =
				deterministicUnit(i * 31 + (touchDir === "up" ? 1 : 2)) < pBarEval
					? 1
					: 0;
			const marketProb = Math.min(0.98, Math.max(0.02, pBarEval * 0.85 + 0.08));
			reflObs.push({
				eventId: bEvId,
				marketId: mktId,
				eventEndMs: endMs,
				modelProb: rRefl.pStar,
				marketProb,
				outcome,
				feeDescriptor: DEFAULT_FEE_DESC,
			});
			barrierObs.push({
				eventId: bEvId,
				marketId: mktId,
				eventEndMs: endMs,
				modelProb: pBarEval,
				marketProb,
				outcome,
				feeDescriptor: DEFAULT_FEE_DESC,
			});
		}
	}

	// Causal refusal checks inside fixture.
	const futureCarryRefused = fwdEval.evaluate({
		strike: 90_000,
		direction: "above",
		inverted: false,
		expiryAtMs: baseMs + 24 * HOUR_MS,
		spot: 90_000,
		spotObservedAtMs: baseMs - 1_000,
		rvCache,
		rvObservedAtMs: baseMs - 1_000,
		sviCache,
		asOfMs: baseMs,
		maxSpotAgeMs: 60_000,
		maxRvAgeMs: 1_800_000,
		maxSviAgeMs: 180_000,
		carry: { ...carry, observedAtMs: baseMs + 10_000 },
		maxCarryAgeMs: 300_000,
	});
	const staleCarryRefused = fwdEval.evaluate({
		strike: 90_000,
		direction: "above",
		inverted: false,
		expiryAtMs: baseMs + 24 * HOUR_MS,
		spot: 90_000,
		spotObservedAtMs: baseMs - 1_000,
		rvCache,
		rvObservedAtMs: baseMs - 1_000,
		sviCache,
		asOfMs: baseMs,
		maxSpotAgeMs: 60_000,
		maxRvAgeMs: 1_800_000,
		maxSviAgeMs: 180_000,
		carry: { ...carry, observedAtMs: baseMs - 600_000 },
		maxCarryAgeMs: 300_000,
	});
	if (futureCarryRefused !== null || staleCarryRefused !== null) {
		throw new Error("fixture_causal_carry_guard_failed");
	}

	const bSum = summarizeVariant(
		"baseline_rv_svi_total_var_ensemble",
		baseObs,
		null,
		3,
		15,
		"fixture digital baseline",
	);
	const fSum = summarizeVariant(
		"slice6_rv_svi_forward_vrp_ensemble",
		fwdObs,
		bSum.holdoutLosses,
		3,
		15,
		"fixture digital fwd+VRP",
	);
	const fdSum = summarizeVariant(
		"slice6_rv_svi_forward_funding_vrp_ensemble",
		fundObs,
		bSum.holdoutLosses,
		3,
		15,
		"fixture digital funding+VRP",
	);
	const rSum = summarizeVariant(
		"barrier_baseline_reflection",
		reflObs,
		null,
		2,
		15,
		"fixture barrier reflection",
	);
	const drSum = summarizeVariant(
		"barrier_slice6_drifted_sv_t3_bgk",
		barrierObs,
		rSum.holdoutLosses,
		2,
		15,
		"fixture barrier drifted SV-t3/BGK",
	);

	return {
		mode: "fixture" as const,
		lockboxBootExcluded: LOCKBOX_BOOT_ID,
		previewNonLockboxBoots: PREVIEW_NON_LOCKBOX_BOOTS,
		httpErrors: 0,
		parity: {
			maxDigitalBaseDiff,
			maxDigitalFwdDiff,
			maxDigitalFundDiff,
			maxBarrierDiff,
			allUnder1e12:
				maxDigitalBaseDiff < 1e-12 &&
				maxDigitalFwdDiff < 1e-12 &&
				maxDigitalFundDiff < 1e-12 &&
				maxBarrierDiff < 1e-12,
			futureCarryRefused: futureCarryRefused === null,
			staleCarryRefused: staleCarryRefused === null,
			hourlyRvBars: hourlyRv.length,
		},
		digitalSummaries: [bSum.compact, fSum.compact, fdSum.compact],
		barrierSummaries: [rSum.compact, drSum.compact],
	};
}

// ---------------------------------------------------------------------------
// Hosted EU read-only HTTP helpers (`--mode full`)
// ---------------------------------------------------------------------------

async function fetchJsonWithStatus(
	url: string,
	fetchImpl: typeof fetch,
	onError: () => void,
	timeoutMs = 15_000,
	maxAttempts = 3,
): Promise<{ readonly status: number; readonly body: unknown }> {
	const backoffs = [400, 1_200, 2_500];
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			const res = await fetchImpl(url, {
				headers: { "User-Agent": "CogniPoly-FairValueParity/1.0" },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.ok) return { status: res.status, body: await res.json() };
			if (res.status === 451 || res.status === 403) {
				return { status: res.status, body: null };
			}
			if (
				(res.status === 429 || res.status >= 500) &&
				attempt < maxAttempts - 1
			) {
				await sleep(backoffs[attempt] ?? 1_200);
				continue;
			}
			onError();
			return { status: res.status, body: null };
		} catch {
			if (attempt < maxAttempts - 1) {
				await sleep(backoffs[attempt] ?? 1_200);
				continue;
			}
			onError();
			return { status: 0, body: null };
		}
	}
	onError();
	return { status: 0, body: null };
}

async function fetchJsonWithRetry(
	url: string,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<unknown> {
	return (await fetchJsonWithStatus(url, fetchImpl, onError)).body;
}

function pickLatestCausalPoint(
	raw: unknown,
	minSec: number,
	asOfSec: number,
): { readonly timestamp: number; readonly price: number } | null {
	const data = (raw as { data?: unknown } | null)?.data;
	if (!Array.isArray(data)) return null;
	const pts: Array<{ timestamp: number; price: number }> = [];
	for (const pt of data) {
		if (!pt || typeof pt !== "object") continue;
		const row = pt as { timestamp?: unknown; price?: unknown };
		if (
			typeof row.timestamp !== "number" ||
			!Number.isFinite(row.timestamp) ||
			typeof row.price !== "number" ||
			!Number.isFinite(row.price)
		) {
			continue;
		}
		const ts =
			row.timestamp > 1e12
				? Math.floor(row.timestamp / 1000)
				: Math.floor(row.timestamp);
		if (ts >= minSec && ts <= asOfSec && row.price > 0 && row.price < 1) {
			pts.push({ timestamp: ts, price: row.price });
		}
	}
	if (pts.length === 0) return null;
	pts.sort((a, b) => a.timestamp - b.timestamp);
	return pts[pts.length - 1] ?? null;
}

async function fetchCausalMarketPrice(
	tokenId: string,
	asOfSec: number,
	nowSec: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<{ readonly timestamp: number; readonly price: number } | null> {
	const min24h = asOfSec - 86_400;
	const q1 = new URLSearchParams({
		token_id: tokenId,
		start: String(asOfSec - 14_400),
		end: String(asOfSec),
		bucket_seconds: "300",
	});
	const p1 = pickLatestCausalPoint(
		await fetchJsonWithRetry(
			`${DATA_API}/v2/prices-history?${q1.toString()}`,
			fetchImpl,
			onError,
		),
		asOfSec - 14_400,
		asOfSec,
	);
	if (p1) return p1;

	const q2 = new URLSearchParams({
		token_id: tokenId,
		start: String(min24h),
		end: String(asOfSec),
	});
	const p2 = pickLatestCausalPoint(
		await fetchJsonWithRetry(
			`${DATA_API}/v2/prices-history?${q2.toString()}`,
			fetchImpl,
			onError,
		),
		min24h,
		asOfSec,
	);
	if (p2) return p2;

	if (asOfSec >= nowSec - 28 * 86_400) {
		const q3 = new URLSearchParams({ token_id: tokenId, interval: "1m" });
		return pickLatestCausalPoint(
			await fetchJsonWithRetry(
				`${DATA_API}/v2/prices-history?${q3.toString()}`,
				fetchImpl,
				onError,
			),
			min24h,
			asOfSec,
		);
	}
	return null;
}

function listDeribitQuarterlies(
	currency: "BTC" | "ETH",
	startMs: number,
	endMs: number,
): Array<{ readonly instrumentName: string; readonly expiryMs: number }> {
	const months = [
		{ monthIdx: 2, code: "MAR" },
		{ monthIdx: 5, code: "JUN" },
		{ monthIdx: 8, code: "SEP" },
		{ monthIdx: 11, code: "DEC" },
	] as const;
	const startYear = new Date(startMs).getUTCFullYear() - 1;
	const endYear = new Date(endMs).getUTCFullYear() + 1;
	const out: Array<{
		readonly instrumentName: string;
		readonly expiryMs: number;
	}> = [];
	for (let year = startYear; year <= endYear; year += 1) {
		for (const m of months) {
			const lastDay = new Date(Date.UTC(year, m.monthIdx + 1, 0)).getUTCDate();
			const lastDow = new Date(Date.UTC(year, m.monthIdx, lastDay)).getUTCDay();
			const fridayDay = lastDay - ((lastDow - 5 + 7) % 7);
			const expiryMs = Date.UTC(year, m.monthIdx, fridayDay, 8, 0, 0);
			if (
				expiryMs >= startMs + 7 * DAY_MS &&
				expiryMs <= endMs + 200 * DAY_MS
			) {
				out.push({
					instrumentName: `${currency}-${fridayDay}${m.code}${String(year).slice(-2)}`,
					expiryMs,
				});
			}
		}
	}
	return out.sort((a, b) => a.expiryMs - b.expiryMs);
}

async function fetchBinanceKlines(
	symbol: "BTCUSDT" | "ETHUSDT",
	interval: "5m" | "1m",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<KlineBar[]> {
	const barMs = interval === "1m" ? 60_000 : 5 * 60_000;
	const stepMs = 1000 * barMs;
	const start = Math.floor(startMs);
	const end = Math.floor(endMs);
	const windows: Array<{ s: number; e: number }> = [];
	for (let cur = start; cur < end && windows.length < 260; cur += stepMs) {
		windows.push({ s: cur, e: Math.min(end, cur + stepMs - 1) });
	}
	const byClose = new Map<number, KlineBar>();
	await mapLimit(windows, 6, async (win) => {
		const url =
			`${BINANCE_API}/api/v3/klines?symbol=${symbol}&interval=${interval}` +
			`&startTime=${win.s}&endTime=${win.e}&limit=1000`;
		const raw = await fetchJsonWithRetry(url, fetchImpl, onError);
		for (const item of Array.isArray(raw) ? raw : []) {
			if (!Array.isArray(item)) continue;
			const openMs = Number(item[0]);
			const high = Number(item[2]);
			const low = Number(item[3]);
			const close = Number(item[4]);
			const closeMs = Number(item[6]);
			if (
				Number.isFinite(closeMs) &&
				Number.isFinite(close) &&
				close > 0 &&
				closeMs <= end
			) {
				byClose.set(closeMs, {
					openMs: Number.isFinite(openMs) ? openMs : closeMs - barMs,
					closeMs,
					high: Number.isFinite(high) && high > 0 ? high : close,
					low: Number.isFinite(low) && low > 0 ? low : close,
					close,
				});
			}
		}
	});
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

async function fetchBinanceFunding(
	symbol: "BTCUSDT" | "ETHUSDT",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<{ rows: BinanceFundingRow[]; status: string }> {
	let cur = Math.floor(startMs);
	const end = Math.floor(endMs);
	const byTs = new Map<number, number>();
	let sawErr = false;
	for (let page = 0; page < 8 && cur < end; page += 1) {
		const url =
			`${BINANCE_FAPI}/fapi/v1/fundingRate?symbol=${symbol}` +
			`&startTime=${cur}&endTime=${end}&limit=1000`;
		const res = await fetchJsonWithStatus(url, fetchImpl, () => {
			sawErr = true;
			onError();
		});
		if (res.status === 451 || res.status === 403) {
			return { rows: [], status: "geo_blocked" };
		}
		if (!Array.isArray(res.body) || res.body.length === 0) break;
		let maxTs = cur;
		for (const item of res.body) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const tsMs = Number(rec.fundingTime);
			const rate = Number(rec.fundingRate);
			if (
				!Number.isFinite(tsMs) ||
				!Number.isFinite(rate) ||
				tsMs > end ||
				tsMs < Math.floor(startMs)
			) {
				continue;
			}
			byTs.set(tsMs, rate);
			if (tsMs > maxTs) maxTs = tsMs;
		}
		if (res.body.length < 1000 || maxTs <= cur) break;
		cur = maxTs + 1;
	}
	const sorted = [...byTs.entries()].sort((a, b) => a[0] - b[0]);
	const rows: BinanceFundingRow[] = sorted.map(([tsMs, rate], i) => {
		const prevEntry = i > 0 ? sorted[i - 1] : undefined;
		const prevTs = prevEntry ? prevEntry[0] : tsMs - 8 * HOUR_MS;
		const dtHours = Math.max(1, Math.min(24, (tsMs - prevTs) / HOUR_MS));
		return {
			tsMs,
			rateAnn: clampDrift(rate * (24 / dtHours) * 365, 2.0),
		};
	});
	return {
		rows,
		status: rows.length > 0 ? "ok" : sawErr ? "error" : "empty",
	};
}

async function fetchBinancePremium(
	symbol: "BTCUSDT" | "ETHUSDT",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<{ bars: BinancePremiumBar[]; status: string }> {
	const stepMs = 1500 * HOUR_MS;
	const start = Math.floor(startMs);
	const end = Math.floor(endMs);
	const windows: Array<{ s: number; e: number }> = [];
	for (let cur = start; cur < end && windows.length < 20; cur += stepMs) {
		windows.push({ s: cur, e: Math.min(end, cur + stepMs - 1) });
	}
	let geoBlocked = false;
	let sawErr = false;
	const byClose = new Map<number, BinancePremiumBar>();
	for (let i = 0; i < windows.length; i += 3) {
		if (geoBlocked) break;
		const batch = windows.slice(i, i + 3);
		await Promise.all(
			batch.map(async (win) => {
				if (geoBlocked) return;
				const url =
					`${BINANCE_FAPI}/fapi/v1/premiumIndexKlines?symbol=${symbol}` +
					`&interval=1h&startTime=${win.s}&endTime=${win.e}&limit=1500`;
				const res = await fetchJsonWithStatus(url, fetchImpl, () => {
					sawErr = true;
					onError();
				});
				if (res.status === 451 || res.status === 403) {
					geoBlocked = true;
					return;
				}
				for (const item of Array.isArray(res.body) ? res.body : []) {
					if (!Array.isArray(item)) continue;
					const close = Number(item[4]);
					const closeMs = Number(item[6]);
					if (
						Number.isFinite(closeMs) &&
						Number.isFinite(close) &&
						closeMs <= end &&
						closeMs >= start
					) {
						byClose.set(closeMs, { closeMs, close });
					}
				}
			}),
		);
	}
	const bars = [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
	return {
		bars,
		status: geoBlocked
			? "geo_blocked"
			: bars.length > 0
				? "ok"
				: sawErr
					? "error"
					: "empty",
	};
}

async function fetchDeribitFunding(
	currency: "BTC" | "ETH",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<DeribitFundingRow[]> {
	const chunkMs = 25 * DAY_MS;
	const start = Math.floor(startMs);
	const end = Math.floor(endMs);
	const chunks: Array<{ s: number; e: number }> = [];
	for (let cur = start; cur < end && chunks.length < 30; cur += chunkMs) {
		chunks.push({ s: cur, e: Math.min(end, cur + chunkMs) });
	}
	const byTs = new Map<number, DeribitFundingRow>();
	await mapLimit(chunks, 2, async (chunk, idx) => {
		if (idx > 0) await sleep(80);
		const url =
			`${DERIBIT_API}/get_funding_rate_history?instrument_name=${currency}-PERPETUAL` +
			`&start_timestamp=${chunk.s}&end_timestamp=${chunk.e}`;
		const raw = (await fetchJsonWithRetry(url, fetchImpl, onError)) as {
			result?: unknown[];
		} | null;
		for (const item of Array.isArray(raw?.result) ? raw.result : []) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const tsMs = Number(rec.timestamp);
			const indexPrice = Number(rec.index_price);
			const interest8h = Number(rec.interest_8h);
			if (
				Number.isFinite(tsMs) &&
				Number.isFinite(indexPrice) &&
				indexPrice > 0 &&
				Number.isFinite(interest8h) &&
				tsMs <= end &&
				tsMs >= start
			) {
				byTs.set(tsMs, { tsMs, indexPrice, interest8h });
			}
		}
	});
	return [...byTs.values()].sort((a, b) => a.tsMs - b.tsMs);
}

async function fetchDeribitTvHourly(
	instrumentName: string,
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<DeribitHourlyBar[]> {
	const chunkMs = 110 * DAY_MS;
	const start = Math.floor(startMs);
	const end = Math.floor(endMs);
	const chunks: Array<{ s: number; e: number }> = [];
	for (let cur = start; cur < end && chunks.length < 10; cur += chunkMs) {
		chunks.push({ s: cur, e: Math.min(end, cur + chunkMs) });
	}
	const byClose = new Map<number, DeribitHourlyBar>();
	await mapLimit(chunks, 2, async (chunk, idx) => {
		if (idx > 0) await sleep(80);
		const url =
			`${DERIBIT_API}/get_tradingview_chart_data?instrument_name=${instrumentName}` +
			`&start_timestamp=${chunk.s}&end_timestamp=${chunk.e}&resolution=60`;
		const raw = (await fetchJsonWithRetry(url, fetchImpl, onError)) as {
			result?: { status?: string; ticks?: unknown[]; close?: unknown[] };
		} | null;
		const res = raw?.result;
		if (!res || res.status === "no_data") return;
		const ticks = Array.isArray(res.ticks) ? res.ticks : [];
		const closes = Array.isArray(res.close) ? res.close : [];
		for (let i = 0; i < Math.min(ticks.length, closes.length); i += 1) {
			const openMs = Number(ticks[i]);
			const close = Number(closes[i]);
			if (!Number.isFinite(openMs) || !Number.isFinite(close) || close <= 0) {
				continue;
			}
			const closeMs = openMs + HOUR_MS;
			if (closeMs <= end && closeMs >= start) {
				byClose.set(closeMs, { closeMs, close });
			}
		}
	});
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

async function fetchDeribitPitSviSnapshot(
	currency: "BTC" | "ETH",
	asOfMs: number,
	targetEndMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
	upperWindowMs = 48 * HOUR_MS,
	datedCarryAnn: number | null = null,
): Promise<FittedPitSviExpiry[]> {
	const minTsMs = asOfMs - 6 * HOUR_MS;
	const byExpStrike = new Map<
		number,
		Map<
			number,
			{ tsMs: number; strike: number; k: number; w: number; indexPrice: number }
		>
	>();
	let curEndMs = Math.floor(asOfMs);
	for (let page = 0; page < 2; page += 1) {
		const url =
			`${DERIBIT_HISTORY_API}/get_last_trades_by_currency_and_time?currency=${currency}` +
			`&kind=option&start_timestamp=${Math.floor(minTsMs)}&end_timestamp=${curEndMs}` +
			`&count=1000&sorting=desc`;
		const raw = (await fetchJsonWithRetry(url, fetchImpl, onError)) as {
			result?: { has_more?: boolean; trades?: unknown[] };
		} | null;
		const trades = Array.isArray(raw?.result?.trades) ? raw.result.trades : [];
		if (trades.length === 0) break;
		let minSeenTs = Number.POSITIVE_INFINITY;
		for (const rawTrade of trades) {
			if (!rawTrade || typeof rawTrade !== "object") continue;
			const row = rawTrade as Record<string, unknown>;
			const tsMs = Number(row.timestamp);
			if (!Number.isFinite(tsMs) || tsMs > asOfMs || tsMs < minTsMs) continue;
			if (tsMs < minSeenTs) minSeenTs = tsMs;
			const parts = String(row.instrument_name ?? "").split("-");
			if (parts.length !== 4 || (parts[3] !== "C" && parts[3] !== "P")) {
				continue;
			}
			const expiryMs = parseDeribitExpiryMs(parts[1] ?? "");
			if (!expiryMs || expiryMs <= asOfMs + 30 * 60_000) continue;
			const strike = Number(parts[2]);
			const ivPct = Number(row.iv);
			const indexPrice = Number(row.index_price);
			if (
				!Number.isFinite(strike) ||
				strike <= 0 ||
				!Number.isFinite(ivPct) ||
				!Number.isFinite(indexPrice) ||
				indexPrice <= 0
			) {
				continue;
			}
			const iv = ivPct / 100;
			if (iv <= 0.05 || iv >= 3.5) continue;
			const k = Math.log(strike / indexPrice);
			if (Math.abs(k) > 0.6) continue;
			const tYears = (expiryMs - asOfMs) / MS_PER_YEAR;
			const sMap =
				byExpStrike.get(expiryMs) ??
				new Map<
					number,
					{
						tsMs: number;
						strike: number;
						k: number;
						w: number;
						indexPrice: number;
					}
				>();
			const prev = sMap.get(strike);
			if (!prev || tsMs > prev.tsMs) {
				sMap.set(strike, {
					tsMs,
					strike,
					k,
					w: iv * iv * tYears,
					indexPrice,
				});
			}
			byExpStrike.set(expiryMs, sMap);
		}
		let hasLower = false;
		let hasUpper = false;
		for (const [expMs, sMap] of byExpStrike.entries()) {
			if (sMap.size < 5) continue;
			if (expMs <= targetEndMs) hasLower = true;
			if (expMs >= targetEndMs && expMs <= targetEndMs + upperWindowMs) {
				hasUpper = true;
			}
		}
		if (
			raw?.result?.has_more !== true ||
			!Number.isFinite(minSeenTs) ||
			minSeenTs <= minTsMs ||
			(hasLower && hasUpper)
		) {
			break;
		}
		curEndMs = Math.floor(minSeenTs) - 1;
	}

	const fitted: FittedPitSviExpiry[] = [];
	for (const [expiryMs, sMap] of byExpStrike.entries()) {
		if (sMap.size < 5) continue;
		const tYears = (expiryMs - asOfMs) / MS_PER_YEAR;
		const pts: SviFitPoint[] = [];
		const ptsFwd: SviFitPoint[] = [];
		let minObsMs = Number.POSITIVE_INFINITY;
		let fwdSum = 0;
		for (const entry of sMap.values()) {
			pts.push({ k: entry.k, w: entry.w });
			if (datedCarryAnn !== null && Number.isFinite(datedCarryAnn)) {
				const fTrade = computeCarryAnchoredForward(
					entry.indexPrice,
					datedCarryAnn,
					tYears,
				);
				if (fTrade !== null && fTrade > 0) {
					const kFwd = Math.log(entry.strike / fTrade);
					if (Number.isFinite(kFwd) && Math.abs(kFwd) <= 0.6) {
						ptsFwd.push({ k: kFwd, w: entry.w });
					}
				}
			}
			if (entry.tsMs < minObsMs) minObsMs = entry.tsMs;
			fwdSum += entry.indexPrice;
		}
		const fit = fitRawSviSlice(pts, tYears);
		if (!fit || !Number.isFinite(minObsMs)) continue;
		const fitFwd = ptsFwd.length >= 5 ? fitRawSviSlice(ptsFwd, tYears) : null;
		fitted.push({
			expiryMs,
			tYears,
			forward: fwdSum / pts.length,
			forwardCarry:
				datedCarryAnn !== null && Number.isFinite(datedCarryAnn)
					? datedCarryAnn
					: 0,
			observedAtMs: minObsMs,
			svi: fit.params,
			sviForward: fitFwd ? fitFwd.params : null,
		});
	}
	return fitted.sort((a, b) => a.expiryMs - b.expiryMs);
}

function buildCarrySnapshot(args: {
	readonly asOfMs: number;
	readonly spotObsMs: number;
	readonly dbQuarterlies: ReadonlyArray<{
		readonly expiryMs: number;
		readonly bars: readonly DeribitHourlyBar[];
	}>;
	readonly dbFunding: readonly DeribitFundingRow[];
	readonly dbIndexMap: ReadonlyMap<number, number>;
	readonly dbPerpBars: readonly DeribitHourlyBar[];
	readonly bnFunding: readonly BinanceFundingRow[];
	readonly bnPremium: readonly BinancePremiumBar[];
}): {
	readonly snapshot: CryptoForwardCarrySnapshot;
	readonly datedCarryAnn: number | null;
} {
	const obsCandidates: number[] = [];
	let datedCarryAnn: number | null = null;
	for (const q of args.dbQuarterlies) {
		if (q.expiryMs - args.asOfMs < 7 * DAY_MS) continue;
		const qIdx = causalLastIdx(q.bars, args.asOfMs, (b) => b.closeMs);
		if (qIdx < 0) continue;
		const bar = q.bars[qIdx] as DeribitHourlyBar;
		if (args.asOfMs - bar.closeMs > 4 * HOUR_MS) continue;
		const idxPrice = args.dbIndexMap.get(bar.closeMs);
		if (idxPrice === undefined || idxPrice <= 0) continue;
		const tFutYears = (q.expiryMs - bar.closeMs) / MS_PER_YEAR;
		const c = computeAnnualizedForwardCarry(
			idxPrice,
			bar.close,
			tFutYears,
			1.5,
		);
		if (c !== null) {
			datedCarryAnn = c;
			obsCandidates.push(bar.closeMs);
			break;
		}
	}

	let deribitFundingAnn: number | null = null;
	const dfIdx = causalLastIdx(args.dbFunding, args.asOfMs, (f) => f.tsMs);
	const dfLatest = dfIdx >= 0 ? args.dbFunding[dfIdx] : undefined;
	if (dfLatest) {
		let sum = 0;
		let cnt = 0;
		for (let j = dfIdx; j >= 0; j -= 1) {
			const row = args.dbFunding[j];
			if (!row || row.tsMs <= args.asOfMs - 24 * HOUR_MS) break;
			sum += row.interest8h;
			cnt += 1;
		}
		if (cnt > 0) {
			deribitFundingAnn = clampDrift((sum / cnt) * 3 * 365, 2.0);
			obsCandidates.push(dfLatest.tsMs);
		} else if (args.asOfMs - dfLatest.tsMs <= 6 * HOUR_MS) {
			deribitFundingAnn = clampDrift(dfLatest.interest8h * 3 * 365, 2.0);
			obsCandidates.push(dfLatest.tsMs);
		}
	}

	let deribitPerpBasis: number | null = null;
	const dpIdx = causalLastIdx(args.dbPerpBars, args.asOfMs, (b) => b.closeMs);
	if (dpIdx >= 0) {
		const bar = args.dbPerpBars[dpIdx] as DeribitHourlyBar;
		if (args.asOfMs - bar.closeMs <= 4 * HOUR_MS) {
			const idxPrice = args.dbIndexMap.get(bar.closeMs);
			if (idxPrice !== undefined && idxPrice > 0 && bar.close > 0) {
				deribitPerpBasis = clampDrift(Math.log(bar.close / idxPrice), 0.05);
				obsCandidates.push(bar.closeMs);
			}
		}
	}

	let binanceFundingAnn: number | null = null;
	const bfIdx = causalLastIdx(args.bnFunding, args.asOfMs, (f) => f.tsMs);
	const bfLatest = bfIdx >= 0 ? args.bnFunding[bfIdx] : undefined;
	if (bfLatest) {
		let sum = 0;
		let cnt = 0;
		for (let j = bfIdx; j >= 0; j -= 1) {
			const row = args.bnFunding[j];
			if (!row || row.tsMs <= args.asOfMs - 24 * HOUR_MS) break;
			sum += row.rateAnn;
			cnt += 1;
		}
		if (cnt > 0) {
			binanceFundingAnn = clampDrift(sum / cnt, 2.0);
			obsCandidates.push(bfLatest.tsMs);
		} else if (args.asOfMs - bfLatest.tsMs <= 16 * HOUR_MS) {
			binanceFundingAnn = clampDrift(bfLatest.rateAnn, 2.0);
			obsCandidates.push(bfLatest.tsMs);
		}
	}

	let binancePerpBasis: number | null = null;
	const bpIdx = causalLastIdx(args.bnPremium, args.asOfMs, (b) => b.closeMs);
	if (bpIdx >= 0) {
		const bar = args.bnPremium[bpIdx] as BinancePremiumBar;
		if (args.asOfMs - bar.closeMs <= 4 * HOUR_MS) {
			binancePerpBasis = clampDrift(bar.close, 0.05);
			obsCandidates.push(bar.closeMs);
		}
	}

	const observedAtMs =
		obsCandidates.length > 0
			? Math.min(args.asOfMs, ...obsCandidates)
			: args.spotObsMs;
	return {
		snapshot: {
			observedAtMs,
			datedCarryAnn,
			deribitFundingAnn,
			binanceFundingAnn,
			deribitPerpBasis,
			binancePerpBasis,
		},
		datedCarryAnn,
	};
}

/** Full hosted EU `poly-sandbox` parity & OOS verification (`--mode full`). */
export async function runFullParity(
	maxEvents: number,
	maxBarrierEvents: number,
	deps: { readonly fetchImpl?: typeof fetch; readonly nowMs?: number } = {},
) {
	assertLockboxExcluded(PREVIEW_NON_LOCKBOX_BOOTS);
	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowMs = deps.nowMs ?? Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	let httpErrors = 0;
	const errorsBySource: Record<string, number> = {
		gamma: 0,
		binance: 0,
		binance1m: 0,
		binanceFapi: 0,
		deribitFutures: 0,
		deribitHist: 0,
		deribitLive: 0,
		dataApi: 0,
	};
	const recordErr = (src: keyof typeof errorsBySource) => () => {
		httpErrors += 1;
		errorsBySource[src] = (errorsBySource[src] ?? 0) + 1;
	};

	// --- Digital Gamma Pagination (BTC/ETH daily series 45/42) ---
	const targetDig = Math.ceil(maxEvents / 2);
	const digBySeries = new Map<number, unknown[]>();
	for (const sid of [BTC_DAILY_SERIES_ID, ETH_DAILY_SERIES_ID]) {
		const collected: unknown[] = [];
		let offset = 0;
		while (
			collected.length < targetDig &&
			offset < Math.max(1_000, targetDig * 3)
		) {
			const pageLimit = Math.min(
				100,
				Math.max(10, targetDig - collected.length),
			);
			const raw = await fetchJsonWithRetry(
				`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=${pageLimit}&offset=${offset}&order=endDate&ascending=false`,
				fetchImpl,
				recordErr("gamma"),
			);
			const page = Array.isArray(raw) ? raw : [];
			if (page.length === 0) break;
			collected.push(...page);
			if (page.length < pageLimit) break;
			offset += page.length;
		}
		digBySeries.set(sid, collected);
	}
	const digEvents: unknown[] = [];
	const btcDig = digBySeries.get(BTC_DAILY_SERIES_ID) ?? [];
	const ethDig = digBySeries.get(ETH_DAILY_SERIES_ID) ?? [];
	for (
		let i = 0;
		i < Math.max(btcDig.length, ethDig.length) && digEvents.length < maxEvents;
		i += 1
	) {
		if (i < btcDig.length) digEvents.push(btcDig[i]);
		if (digEvents.length < maxEvents && i < ethDig.length) {
			digEvents.push(ethDig[i]);
		}
	}

	interface RawDig {
		eventId: string;
		marketId: string;
		symbol: "BTCUSDT" | "ETHUSDT";
		strike: number;
		direction: "above" | "below";
		endMs: number;
		asOfMs: number;
		yesTokenId: string;
		outcome: 0 | 1;
		feeDescriptor: VenueFeeDescriptor;
	}
	const rawDig: RawDig[] = [];
	const seenDigEv = new Set<string>();
	const seenDigMkt = new Set<string>();
	let minEndMs = Number.POSITIVE_INFINITY;
	let maxEndMs = Number.NEGATIVE_INFINITY;
	for (const ev of digEvents) {
		const rec = ev as Record<string, unknown>;
		const eventId = String(rec.id ?? "");
		const markets = Array.isArray(rec.markets) ? rec.markets : [];
		if (!eventId || markets.length === 0 || seenDigEv.has(eventId)) continue;
		seenDigEv.add(eventId);
		for (const mkt of markets) {
			const m = mkt as Record<string, unknown>;
			const spec = parseDigitalTitle(String(m.question ?? m.title ?? ""));
			if (!spec) continue;
			const endMs = Date.parse(String(m.endDate ?? rec.endDate ?? ""));
			if (!Number.isFinite(endMs) || endMs > nowMs - HOUR_MS) continue;
			const outcomes = parseJsonStringArray(m.outcomes);
			if (outcomes.length < 2 || outcomes[0]?.trim().toLowerCase() !== "yes") {
				continue;
			}
			const tokens = parseJsonStringArray(m.clobTokenIds);
			const prices = parseJsonStringArray(m.outcomePrices).map(Number);
			if (tokens.length < 2 || prices.length < 2) continue;
			const p0 = prices[0] ?? 0.5;
			const p1 = prices[1] ?? 0.5;
			if (!(p0 >= 0.99 && p1 <= 0.01) && !(p1 >= 0.99 && p0 <= 0.01)) continue;
			const marketId = String(m.conditionId ?? m.id ?? "");
			if (!marketId || !tokens[0] || seenDigMkt.has(marketId)) continue;
			seenDigMkt.add(marketId);
			minEndMs = Math.min(minEndMs, endMs);
			maxEndMs = Math.max(maxEndMs, endMs);
			rawDig.push({
				eventId,
				marketId,
				symbol: spec.symbol,
				strike: spec.strike,
				direction: spec.direction,
				endMs,
				asOfMs: endMs - 12 * HOUR_MS,
				yesTokenId: tokens[0],
				outcome: p0 >= 0.99 ? 1 : 0,
				feeDescriptor: parseFeeDescriptor(m.feeSchedule),
			});
		}
	}

	// --- Barrier Gamma Pagination ---
	const barrierSeries: ReadonlyArray<{ sid: number; isWeekly: boolean }> = [
		{ sid: BTC_BARRIER_DAILY_SERIES_ID, isWeekly: false },
		{ sid: ETH_BARRIER_DAILY_SERIES_ID, isWeekly: false },
		{ sid: BTC_BARRIER_WEEKLY_SERIES_ID, isWeekly: true },
		{ sid: ETH_BARRIER_WEEKLY_SERIES_ID, isWeekly: true },
	];
	const targetBar = Math.ceil(maxBarrierEvents / 4);
	const barBySeries = new Map<
		number,
		Array<{ ev: unknown; isWeekly: boolean }>
	>();
	for (const { sid, isWeekly } of barrierSeries) {
		const collected: Array<{ ev: unknown; isWeekly: boolean }> = [];
		let offset = 0;
		while (
			collected.length < targetBar &&
			offset < Math.max(600, targetBar * 3)
		) {
			const pageLimit = Math.min(
				100,
				Math.max(10, targetBar - collected.length),
			);
			const raw = await fetchJsonWithRetry(
				`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=${pageLimit}&offset=${offset}&order=endDate&ascending=false`,
				fetchImpl,
				recordErr("gamma"),
			);
			const page = Array.isArray(raw) ? raw : [];
			if (page.length === 0) break;
			for (const ev of page) collected.push({ ev, isWeekly });
			if (page.length < pageLimit) break;
			offset += page.length;
		}
		barBySeries.set(sid, collected);
	}
	const barSeriesArr = barrierSeries.map(
		({ sid }) => barBySeries.get(sid) ?? [],
	);
	const barEvents: Array<{ ev: unknown; isWeekly: boolean }> = [];
	const maxBarLen = barSeriesArr.reduce((mx, a) => Math.max(mx, a.length), 0);
	for (
		let i = 0;
		i < maxBarLen && barEvents.length < maxBarrierEvents;
		i += 1
	) {
		for (const arr of barSeriesArr) {
			if (barEvents.length >= maxBarrierEvents) break;
			const item = arr[i];
			if (item) barEvents.push(item);
		}
	}

	interface RawBar {
		eventId: string;
		marketId: string;
		symbol: "BTCUSDT" | "ETHUSDT";
		barrier: number;
		touchDir: "up" | "down";
		windowStartMs: number;
		endMs: number;
		asOfMs: number;
		yesTokenId: string;
		outcome: 0 | 1;
		feeDescriptor: VenueFeeDescriptor;
	}
	const rawBar: RawBar[] = [];
	const seenBarEv = new Set<string>();
	const seenBarMkt = new Set<string>();
	for (const { ev, isWeekly } of barEvents) {
		const rec = ev as Record<string, unknown>;
		const eventId = String(rec.id ?? "");
		const markets = Array.isArray(rec.markets) ? rec.markets : [];
		if (!eventId || markets.length === 0 || seenBarEv.has(eventId)) continue;
		seenBarEv.add(eventId);
		for (const mkt of markets) {
			const m = mkt as Record<string, unknown>;
			const spec = parseBarrierTitle(
				String(m.question ?? m.title ?? ""),
				String(m.groupItemTitle ?? ""),
			);
			if (!spec) continue;
			const endMs = Date.parse(String(m.endDate ?? rec.endDate ?? ""));
			if (!Number.isFinite(endMs) || endMs > nowMs - HOUR_MS) continue;
			const defaultStart = isWeekly ? endMs - 7 * DAY_MS : endMs - DAY_MS;
			const asOfMs = isWeekly ? endMs - 72 * HOUR_MS : endMs - 12 * HOUR_MS;
			if (asOfMs < defaultStart + 2 * HOUR_MS) continue;
			const parsedStart = Date.parse(
				String(m.startDate ?? rec.startDate ?? m.createdAt ?? ""),
			);
			const minPlausible = isWeekly ? endMs - 14 * DAY_MS : endMs - 3 * DAY_MS;
			const windowStartMs =
				Number.isFinite(parsedStart) &&
				parsedStart >= minPlausible &&
				parsedStart <= endMs - 2 * HOUR_MS
					? Math.min(parsedStart, defaultStart)
					: defaultStart;
			const outcomes = parseJsonStringArray(m.outcomes);
			if (outcomes.length < 2 || outcomes[0]?.trim().toLowerCase() !== "yes") {
				continue;
			}
			const tokens = parseJsonStringArray(m.clobTokenIds);
			const prices = parseJsonStringArray(m.outcomePrices).map(Number);
			if (tokens.length < 2 || prices.length < 2) continue;
			const p0 = prices[0] ?? 0.5;
			const p1 = prices[1] ?? 0.5;
			if (!(p0 >= 0.99 && p1 <= 0.01) && !(p1 >= 0.99 && p0 <= 0.01)) continue;
			const marketId = String(m.conditionId ?? m.id ?? "");
			if (!marketId || !tokens[0] || seenBarMkt.has(marketId)) continue;
			seenBarMkt.add(marketId);
			minEndMs = Math.min(minEndMs, endMs);
			maxEndMs = Math.max(maxEndMs, endMs);
			rawBar.push({
				eventId,
				marketId,
				symbol: spec.symbol,
				barrier: spec.barrier,
				touchDir: spec.touchDir,
				windowStartMs,
				endMs,
				asOfMs,
				yesTokenId: tokens[0],
				outcome: p0 >= 0.99 ? 1 : 0,
				feeDescriptor: parseFeeDescriptor(m.feeSchedule),
			});
		}
	}

	// --- Shared Market History Fetches ---
	const klinesBySym = new Map<"BTCUSDT" | "ETHUSDT", KlineBar[]>();
	const hourlyRvBySym = new Map<
		"BTCUSDT" | "ETHUSDT",
		HourlyRealizedVarianceBar[]
	>();
	const bnFundingBySym = new Map<"BTCUSDT" | "ETHUSDT", BinanceFundingRow[]>();
	const bnPremiumBySym = new Map<"BTCUSDT" | "ETHUSDT", BinancePremiumBar[]>();
	const dbFundingBySym = new Map<"BTCUSDT" | "ETHUSDT", DeribitFundingRow[]>();
	const dbPerpBarsBySym = new Map<"BTCUSDT" | "ETHUSDT", DeribitHourlyBar[]>();
	const dbQuarterlyBySym = new Map<
		"BTCUSDT" | "ETHUSDT",
		Array<{ expiryMs: number; bars: DeribitHourlyBar[] }>
	>();
	const dbIndexBySym = new Map<"BTCUSDT" | "ETHUSDT", Map<number, number>>();
	let bnFapiStatus = "empty";

	if (Number.isFinite(minEndMs) && Number.isFinite(maxEndMs)) {
		const rangeStart = minEndMs - 38 * DAY_MS;
		const carryStart = minEndMs - 5 * DAY_MS;
		const fapiStatuses: string[] = [];
		await Promise.all(
			(["BTCUSDT", "ETHUSDT"] as const).map(async (sym) => {
				const ccy: "BTC" | "ETH" = sym === "BTCUSDT" ? "BTC" : "ETH";
				const qSpecs = listDeribitQuarterlies(ccy, carryStart, maxEndMs);
				const [k, bnF, bnP, dbF, dbPerp] = await Promise.all([
					fetchBinanceKlines(
						sym,
						"5m",
						rangeStart,
						maxEndMs,
						fetchImpl,
						recordErr("binance"),
					),
					fetchBinanceFunding(
						sym,
						carryStart,
						maxEndMs,
						fetchImpl,
						recordErr("binanceFapi"),
					),
					fetchBinancePremium(
						sym,
						carryStart,
						maxEndMs,
						fetchImpl,
						recordErr("binanceFapi"),
					),
					fetchDeribitFunding(
						ccy,
						carryStart,
						maxEndMs,
						fetchImpl,
						recordErr("deribitFutures"),
					),
					fetchDeribitTvHourly(
						`${ccy}-PERPETUAL`,
						carryStart,
						maxEndMs,
						fetchImpl,
						recordErr("deribitFutures"),
					),
				]);
				const qFetched = await mapLimit(qSpecs, 2, async (spec, idx) => {
					if (idx > 0) await sleep(60);
					const qS = Math.max(carryStart, spec.expiryMs - 210 * DAY_MS);
					const qE = Math.min(maxEndMs, spec.expiryMs);
					const bars =
						qS < qE
							? await fetchDeribitTvHourly(
									spec.instrumentName,
									qS,
									qE,
									fetchImpl,
									recordErr("deribitFutures"),
								)
							: [];
					return { expiryMs: spec.expiryMs, bars };
				});
				klinesBySym.set(sym, k);
				hourlyRvBySym.set(sym, aggregateKlinesToHourlyRv(k));
				bnFundingBySym.set(sym, bnF.rows);
				bnPremiumBySym.set(sym, bnP.bars);
				dbFundingBySym.set(sym, dbF);
				dbPerpBarsBySym.set(sym, dbPerp);
				dbQuarterlyBySym.set(sym, qFetched);
				const idxMap = new Map<number, number>();
				for (const r of dbF) idxMap.set(r.tsMs, r.indexPrice);
				dbIndexBySym.set(sym, idxMap);
				fapiStatuses.push(bnF.status, bnP.status);
			}),
		);
		bnFapiStatus = fapiStatuses.includes("ok")
			? "ok"
			: fapiStatuses.includes("geo_blocked")
				? "geo_blocked"
				: fapiStatuses.includes("error")
					? "error"
					: "empty";
	}

	const profileCache = new Map<string, DiurnalVarianceProfile>();
	const getDiurnalProfile = (
		sym: "BTCUSDT" | "ETHUSDT",
		asOfMs: number,
		hourlyRv: readonly HourlyRealizedVarianceBar[],
		hIdx: number,
	): DiurnalVarianceProfile => {
		const key = `${sym}:${asOfMs}`;
		const cached = profileCache.get(key);
		if (cached) return cached;
		const winStart = asOfMs - 30 * DAY_MS;
		const samples: HourlyVarianceSample[] = [];
		for (let i = Math.max(0, hIdx - 720); i <= hIdx; i += 1) {
			const h = hourlyRv[i];
			if (h && h.hourStartMs >= winStart && h.hourStartMs + HOUR_MS <= asOfMs) {
				samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
			}
		}
		const prof = buildCausalDiurnalVarianceProfile(samples, asOfMs);
		profileCache.set(key, prof);
		return prof;
	};

	const evalBaseParams: CryptoRvSviEnsembleParams = {
		...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
		maxSpotAgeMs: 4 * HOUR_MS,
		maxSigmaAgeMs: 6 * HOUR_MS,
		maxSviAgeMs: 6 * HOUR_MS,
	};
	const evalFwdParams: CryptoRvSviEnsembleParams = {
		...CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
		maxSpotAgeMs: 4 * HOUR_MS,
		maxSigmaAgeMs: 6 * HOUR_MS,
		maxSviAgeMs: 6 * HOUR_MS,
		maxCarryAgeMs: 16 * HOUR_MS,
	};
	const evalFundParams: CryptoRvSviEnsembleParams = {
		...CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS,
		maxSpotAgeMs: 4 * HOUR_MS,
		maxSigmaAgeMs: 6 * HOUR_MS,
		maxSviAgeMs: 6 * HOUR_MS,
		maxCarryAgeMs: 16 * HOUR_MS,
	};
	const evalBarrierParams: CryptoBarrierRvSviEnsembleParams = {
		...DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
		maxSpotAgeMs: 4 * HOUR_MS,
		maxSigmaAgeMs: 6 * HOUR_MS,
		maxSviAgeMs: 6 * HOUR_MS,
		maxCarryAgeMs: 16 * HOUR_MS,
	};

	const baseEval = createCryptoRvSviEnsembleEvaluator(
		evalBaseParams,
		evalBarrierParams,
	);
	const fwdEval = createCryptoRvSviEnsembleEvaluator(evalFwdParams);
	const fundEval = createCryptoRvSviEnsembleEvaluator(evalFundParams);

	// --- Section 1: Digital Parity + OOS ---
	const digByEv = new Map<
		string,
		Array<
			RawDig & {
				absLm: number;
				spot: number;
				spotObsMs: number;
				sigma24h: number;
				sigma7d: number;
				hourlySlice: HourlyRealizedVarianceBar[];
				diurnalProfile: DiurnalVarianceProfile;
				carry: CryptoForwardCarrySnapshot;
				datedCarryAnn: number | null;
			}
		>
	>();
	for (const rm of rawDig) {
		const klines = klinesBySym.get(rm.symbol) ?? [];
		const sIdx = causalLastIdx(klines, rm.asOfMs, (k) => k.closeMs);
		if (sIdx < 0) continue;
		const sb = klines[sIdx] as KlineBar;
		if (rm.asOfMs - sb.closeMs > 4 * HOUR_MS || sb.close <= 0) continue;
		const hRv = hourlyRvBySym.get(rm.symbol) ?? [];
		const hIdx = causalLastIdx(hRv, rm.asOfMs, (h) => h.hourStartMs + HOUR_MS);
		if (hIdx < 12) continue;
		const hourlySlice = hRv.slice(Math.max(0, hIdx - 720), hIdx + 1);
		const slice7d = hRv.slice(Math.max(0, hIdx - 167), hIdx + 1);
		const sigma7d = computeRealizedVolFromHourlyRv(slice7d);
		const sigma24h = computeRealizedVolFromHourlyRv(slice7d.slice(-24));
		if (!sigma7d || !sigma24h) continue;
		const absLm = Math.abs(Math.log(rm.strike / sb.close));
		if (absLm > 0.3) continue;
		const { snapshot: carry, datedCarryAnn } = buildCarrySnapshot({
			asOfMs: rm.asOfMs,
			spotObsMs: sb.closeMs,
			dbQuarterlies: dbQuarterlyBySym.get(rm.symbol) ?? [],
			dbFunding: dbFundingBySym.get(rm.symbol) ?? [],
			dbIndexMap: dbIndexBySym.get(rm.symbol) ?? new Map(),
			dbPerpBars: dbPerpBarsBySym.get(rm.symbol) ?? [],
			bnFunding: bnFundingBySym.get(rm.symbol) ?? [],
			bnPremium: bnPremiumBySym.get(rm.symbol) ?? [],
		});
		const list = digByEv.get(rm.eventId) ?? [];
		list.push({
			...rm,
			absLm,
			spot: sb.close,
			spotObsMs: sb.closeMs,
			sigma24h,
			sigma7d,
			hourlySlice,
			diurnalProfile: getDiurnalProfile(rm.symbol, rm.asOfMs, hRv, hIdx),
			carry,
			datedCarryAnn,
		});
		digByEv.set(rm.eventId, list);
	}
	const digSelected = [...digByEv.values()].flatMap((list) => {
		list.sort((a, b) => a.absLm - b.absLm);
		return list.slice(0, 3);
	});

	const digSnaps = new Map<
		string,
		{
			ccy: "BTC" | "ETH";
			asOfMs: number;
			maxEndMs: number;
			dated: number | null;
		}
	>();
	for (const c of digSelected) {
		const ccy: "BTC" | "ETH" = c.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const key = `${ccy}:${c.asOfMs}`;
		const prev = digSnaps.get(key);
		if (!prev) {
			digSnaps.set(key, {
				ccy,
				asOfMs: c.asOfMs,
				maxEndMs: c.endMs,
				dated: c.datedCarryAnn,
			});
		} else {
			if (c.endMs > prev.maxEndMs) prev.maxEndMs = c.endMs;
			if (prev.dated === null && c.datedCarryAnn !== null)
				prev.dated = c.datedCarryAnn;
		}
	}
	const pitDigMap = new Map<string, FittedPitSviExpiry[]>();
	await mapLimit([...digSnaps.entries()], 3, async ([key, snap], idx) => {
		if (idx > 0) await sleep(50);
		pitDigMap.set(
			key,
			await fetchDeribitPitSviSnapshot(
				snap.ccy,
				snap.asOfMs,
				snap.maxEndMs,
				fetchImpl,
				recordErr("deribitHist"),
				48 * HOUR_MS,
				snap.dated,
			),
		);
	});
	const digPriced = await mapLimit(digSelected, 8, async (cand) => ({
		cand,
		pt: await fetchCausalMarketPrice(
			cand.yesTokenId,
			Math.floor(cand.asOfMs / 1000),
			nowSec,
			fetchImpl,
			recordErr("dataApi"),
		),
	}));

	const bsObs: CalibrationObservation[] = [];
	const baseEnsObs: CalibrationObservation[] = [];
	const fwdEnsObs: CalibrationObservation[] = [];
	const fundEnsObs: CalibrationObservation[] = [];
	const prevBaseObs: CalibrationObservation[] = [];
	const prevFwdObs: CalibrationObservation[] = [];
	const prevFundObs: CalibrationObservation[] = [];
	let maxDigBaseDiff = 0;
	let maxDigFwdDiff = 0;
	let maxDigFundDiff = 0;

	for (const { cand, pt } of digPriced) {
		if (!pt) continue;
		const ccy: "BTC" | "ETH" = cand.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const rawSlices = pitDigMap.get(`${ccy}:${cand.asOfMs}`) ?? [];
		const spotSlices: CryptoFittedSviExpirySlice[] = rawSlices.map((s) => ({
			expiryMs: s.expiryMs,
			forward: s.forward,
			observedAtMs: s.observedAtMs,
			tYears: s.tYears,
			svi: s.svi,
		}));
		const fwdSlices: CryptoFittedSviExpirySlice[] = rawSlices.map((s) => ({
			expiryMs: s.expiryMs,
			forward: s.sviForward
				? (computeCarryAnchoredForward(s.forward, s.forwardCarry, s.tYears) ??
					s.forward)
				: s.forward,
			observedAtMs: s.observedAtMs,
			tYears: s.tYears,
			svi: s.sviForward ?? s.svi,
		}));
		const rvCache = {
			asOfMs: cand.asOfMs,
			hourlyRv: cand.hourlySlice,
			diurnalProfile: cand.diurnalProfile,
		};
		const dMult = computeDiurnalVarianceMultiplier(
			cand.asOfMs,
			cand.endMs,
			cand.diurnalProfile,
		);
		const bsEst = evaluateCryptoDistributionFairValue(
			{
				contractKind: "digital_above",
				direction: cand.direction,
				strike: cand.strike,
				spot: cand.spot,
				spotObservedAtMs: cand.spotObsMs,
				sigmaShortAnn: cand.sigma24h,
				sigmaLongAnn: cand.sigma7d,
				sigmaObservedAtMs: cand.spotObsMs,
				expiryAtMs: cand.endMs,
				asOfMs: cand.asOfMs,
				diurnalVarianceMultiplier: dMult,
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				maxSpotAgeMs: 4 * HOUR_MS,
				maxSigmaAgeMs: 6 * HOUR_MS,
			},
		);
		const pBaseEval = baseEval.evaluate({
			strike: cand.strike,
			direction: cand.direction,
			inverted: false,
			expiryAtMs: cand.endMs,
			spot: cand.spot,
			spotObservedAtMs: cand.spotObsMs,
			rvCache,
			rvObservedAtMs: cand.spotObsMs,
			sviCache: { receiptAtMs: cand.asOfMs, slices: spotSlices },
			asOfMs: cand.asOfMs,
			maxSpotAgeMs: 4 * HOUR_MS,
			maxRvAgeMs: 6 * HOUR_MS,
			maxSviAgeMs: 6 * HOUR_MS,
		});
		const rBaseDir = toExternalFairFact(
			evaluateCryptoRvSviTotalVarEnsemble(
				{
					direction: cand.direction,
					strike: cand.strike,
					spot: cand.spot,
					spotObservedAtMs: cand.spotObsMs,
					hourlyRv: cand.hourlySlice,
					rvObservedAtMs: cand.spotObsMs,
					sviSlices: spotSlices,
					expiryAtMs: cand.endMs,
					asOfMs: cand.asOfMs,
					diurnalProfile: cand.diurnalProfile,
					inverted: false,
				},
				evalBaseParams,
			),
		);
		const pFwdEval = fwdEval.evaluate({
			strike: cand.strike,
			direction: cand.direction,
			inverted: false,
			expiryAtMs: cand.endMs,
			spot: cand.spot,
			spotObservedAtMs: cand.spotObsMs,
			rvCache,
			rvObservedAtMs: cand.spotObsMs,
			sviCache: { receiptAtMs: cand.asOfMs, slices: fwdSlices },
			asOfMs: cand.asOfMs,
			maxSpotAgeMs: 4 * HOUR_MS,
			maxRvAgeMs: 6 * HOUR_MS,
			maxSviAgeMs: 6 * HOUR_MS,
			carry: cand.carry,
			maxCarryAgeMs: 16 * HOUR_MS,
		});
		const rFwdDir = toExternalFairFact(
			evaluateCryptoRvSviTotalVarEnsemble(
				{
					direction: cand.direction,
					strike: cand.strike,
					spot: cand.spot,
					spotObservedAtMs: cand.spotObsMs,
					carry: cand.carry,
					hourlyRv: cand.hourlySlice,
					rvObservedAtMs: cand.spotObsMs,
					sviSlices: fwdSlices,
					expiryAtMs: cand.endMs,
					asOfMs: cand.asOfMs,
					diurnalProfile: cand.diurnalProfile,
					inverted: false,
				},
				evalFwdParams,
			),
		);
		const pFundEval = fundEval.evaluate({
			strike: cand.strike,
			direction: cand.direction,
			inverted: false,
			expiryAtMs: cand.endMs,
			spot: cand.spot,
			spotObservedAtMs: cand.spotObsMs,
			rvCache,
			rvObservedAtMs: cand.spotObsMs,
			sviCache: { receiptAtMs: cand.asOfMs, slices: fwdSlices },
			asOfMs: cand.asOfMs,
			maxSpotAgeMs: 4 * HOUR_MS,
			maxRvAgeMs: 6 * HOUR_MS,
			maxSviAgeMs: 6 * HOUR_MS,
			carry: cand.carry,
			maxCarryAgeMs: 16 * HOUR_MS,
		});
		const rFundDir = toExternalFairFact(
			evaluateCryptoRvSviTotalVarEnsemble(
				{
					direction: cand.direction,
					strike: cand.strike,
					spot: cand.spot,
					spotObservedAtMs: cand.spotObsMs,
					carry: cand.carry,
					hourlyRv: cand.hourlySlice,
					rvObservedAtMs: cand.spotObsMs,
					sviSlices: fwdSlices,
					expiryAtMs: cand.endMs,
					asOfMs: cand.asOfMs,
					diurnalProfile: cand.diurnalProfile,
					inverted: false,
				},
				evalFundParams,
			),
		);

		if (bsEst.ok) {
			bsObs.push({
				eventId: cand.eventId,
				marketId: cand.marketId,
				eventEndMs: cand.endMs,
				modelProb: bsEst.pStar,
				marketProb: pt.price,
				outcome: cand.outcome,
				feeDescriptor: cand.feeDescriptor,
			});
		}
		const inPreview =
			cand.endMs >= PREVIEW_NON_LOCKBOX_START_MS &&
			cand.endMs <= PREVIEW_NON_LOCKBOX_END_MS;
		if (pBaseEval !== null && rBaseDir) {
			maxDigBaseDiff = Math.max(
				maxDigBaseDiff,
				Math.abs(pBaseEval - rBaseDir.pStar),
			);
			const row: CalibrationObservation = {
				eventId: cand.eventId,
				marketId: cand.marketId,
				eventEndMs: cand.endMs,
				modelProb: pBaseEval,
				marketProb: pt.price,
				outcome: cand.outcome,
				feeDescriptor: cand.feeDescriptor,
			};
			baseEnsObs.push(row);
			if (inPreview) prevBaseObs.push(row);
		}
		if (pFwdEval !== null && rFwdDir) {
			maxDigFwdDiff = Math.max(
				maxDigFwdDiff,
				Math.abs(pFwdEval - rFwdDir.pStar),
			);
			const row: CalibrationObservation = {
				eventId: cand.eventId,
				marketId: cand.marketId,
				eventEndMs: cand.endMs,
				modelProb: pFwdEval,
				marketProb: pt.price,
				outcome: cand.outcome,
				feeDescriptor: cand.feeDescriptor,
			};
			fwdEnsObs.push(row);
			if (inPreview) prevFwdObs.push(row);
		}
		if (pFundEval !== null && rFundDir) {
			maxDigFundDiff = Math.max(
				maxDigFundDiff,
				Math.abs(pFundEval - rFundDir.pStar),
			);
			const row: CalibrationObservation = {
				eventId: cand.eventId,
				marketId: cand.marketId,
				eventEndMs: cand.endMs,
				modelProb: pFundEval,
				marketProb: pt.price,
				outcome: cand.outcome,
				feeDescriptor: cand.feeDescriptor,
			};
			fundEnsObs.push(row);
			if (inPreview) prevFundObs.push(row);
		}
	}

	// --- Section 2: One-Touch Barrier Parity + OOS ---
	const barByEv = new Map<
		string,
		Array<
			RawBar & {
				absLm: number;
				spot: number;
				spotObsMs: number;
				sigma24h: number;
				sigma7d: number;
				hourlySlice: HourlyRealizedVarianceBar[];
				diurnalProfile: DiurnalVarianceProfile;
				carry: CryptoForwardCarrySnapshot;
				datedCarryAnn: number | null;
			}
		>
	>();
	for (const rm of rawBar) {
		const klines = klinesBySym.get(rm.symbol) ?? [];
		const sIdx = causalLastIdx(klines, rm.asOfMs, (k) => k.closeMs);
		if (sIdx < 0) continue;
		const sb = klines[sIdx] as KlineBar;
		if (rm.asOfMs - sb.closeMs > 4 * HOUR_MS || sb.close <= 0) continue;
		let touched =
			rm.touchDir === "up" ? sb.close >= rm.barrier : sb.close <= rm.barrier;
		if (!touched) {
			for (let j = 0; j <= sIdx; j += 1) {
				const b = klines[j] as KlineBar;
				if (b.openMs < rm.windowStartMs) continue;
				if (b.closeMs > rm.asOfMs) break;
				if (rm.touchDir === "up" ? b.high >= rm.barrier : b.low <= rm.barrier) {
					touched = true;
					break;
				}
			}
		}
		if (touched) continue;
		const absLm = Math.abs(Math.log(rm.barrier / sb.close));
		if (absLm < 0.005 || absLm > 0.3) continue;
		const hRv = hourlyRvBySym.get(rm.symbol) ?? [];
		const hIdx = causalLastIdx(hRv, rm.asOfMs, (h) => h.hourStartMs + HOUR_MS);
		if (hIdx < 12) continue;
		const hourlySlice = hRv.slice(Math.max(0, hIdx - 720), hIdx + 1);
		const slice7d = hRv.slice(Math.max(0, hIdx - 167), hIdx + 1);
		const sigma7d = computeRealizedVolFromHourlyRv(slice7d);
		const sigma24h = computeRealizedVolFromHourlyRv(slice7d.slice(-24));
		if (!sigma7d || !sigma24h) continue;
		const { snapshot: carry, datedCarryAnn } = buildCarrySnapshot({
			asOfMs: rm.asOfMs,
			spotObsMs: sb.closeMs,
			dbQuarterlies: dbQuarterlyBySym.get(rm.symbol) ?? [],
			dbFunding: dbFundingBySym.get(rm.symbol) ?? [],
			dbIndexMap: dbIndexBySym.get(rm.symbol) ?? new Map(),
			dbPerpBars: dbPerpBarsBySym.get(rm.symbol) ?? [],
			bnFunding: bnFundingBySym.get(rm.symbol) ?? [],
			bnPremium: bnPremiumBySym.get(rm.symbol) ?? [],
		});
		const list = barByEv.get(rm.eventId) ?? [];
		list.push({
			...rm,
			absLm,
			spot: sb.close,
			spotObsMs: sb.closeMs,
			sigma24h,
			sigma7d,
			hourlySlice,
			diurnalProfile: getDiurnalProfile(rm.symbol, rm.asOfMs, hRv, hIdx),
			carry,
			datedCarryAnn,
		});
		barByEv.set(rm.eventId, list);
	}
	const barRawSelected = [...barByEv.values()].flatMap((list) => {
		list.sort((a, b) => a.absLm - b.absLm);
		const picked: typeof list = [];
		const up = list.find((c) => c.touchDir === "up");
		const dn = list.find((c) => c.touchDir === "down");
		if (up) picked.push(up);
		if (dn && dn.marketId !== up?.marketId) picked.push(dn);
		for (const c of list) {
			if (picked.length >= 2) break;
			if (!picked.some((p) => p.marketId === c.marketId)) picked.push(c);
		}
		return picked;
	});

	// Refine sub-5m barrier pre-touch with causal 1m bars.
	const bar1mKeys = new Map<
		string,
		{ sym: "BTCUSDT" | "ETHUSDT"; asOfMs: number }
	>();
	for (const c of barRawSelected) {
		const k = `${c.symbol}:${c.asOfMs}`;
		if (!bar1mKeys.has(k))
			bar1mKeys.set(k, { sym: c.symbol, asOfMs: c.asOfMs });
	}
	const bar1mMap = new Map<string, KlineBar[]>();
	await mapLimit([...bar1mKeys.entries()], 6, async ([k, info]) => {
		bar1mMap.set(
			k,
			await fetchBinanceKlines(
				info.sym,
				"1m",
				info.asOfMs - 10 * 60_000,
				info.asOfMs,
				fetchImpl,
				recordErr("binance1m"),
			),
		);
	});
	const barSelected = barRawSelected.filter((cand) => {
		const sub = (bar1mMap.get(`${cand.symbol}:${cand.asOfMs}`) ?? []).filter(
			(b) => b.closeMs > cand.spotObsMs && b.closeMs <= cand.asOfMs,
		);
		return !sub.some((b) =>
			cand.touchDir === "up" ? b.high >= cand.barrier : b.low <= cand.barrier,
		);
	});

	const barSnaps = new Map<
		string,
		{
			ccy: "BTC" | "ETH";
			asOfMs: number;
			maxEndMs: number;
			upperWin: number;
			dated: number | null;
		}
	>();
	for (const c of barSelected) {
		const ccy: "BTC" | "ETH" = c.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const key = `${ccy}:${c.asOfMs}`;
		const upperWin = Math.max(
			48 * HOUR_MS,
			Math.min(10 * DAY_MS, (c.endMs - c.asOfMs) * 2),
		);
		const prev = barSnaps.get(key);
		if (!prev) {
			barSnaps.set(key, {
				ccy,
				asOfMs: c.asOfMs,
				maxEndMs: c.endMs,
				upperWin,
				dated: c.datedCarryAnn,
			});
		} else {
			if (c.endMs > prev.maxEndMs) prev.maxEndMs = c.endMs;
			if (upperWin > prev.upperWin) prev.upperWin = upperWin;
			if (prev.dated === null && c.datedCarryAnn !== null)
				prev.dated = c.datedCarryAnn;
		}
	}
	const pitBarMap = new Map<string, FittedPitSviExpiry[]>();
	await mapLimit([...barSnaps.entries()], 3, async ([key, snap], idx) => {
		if (idx > 0) await sleep(50);
		pitBarMap.set(
			key,
			await fetchDeribitPitSviSnapshot(
				snap.ccy,
				snap.asOfMs,
				snap.maxEndMs,
				fetchImpl,
				recordErr("deribitHist"),
				snap.upperWin,
				snap.dated,
			),
		);
	});
	const barPriced = await mapLimit(barSelected, 8, async (cand) => ({
		cand,
		pt: await fetchCausalMarketPrice(
			cand.yesTokenId,
			Math.floor(cand.asOfMs / 1000),
			nowSec,
			fetchImpl,
			recordErr("dataApi"),
		),
	}));

	const barReflObs: CalibrationObservation[] = [];
	const barDriftedObs: CalibrationObservation[] = [];
	const prevBarReflObs: CalibrationObservation[] = [];
	const prevBarDriftedObs: CalibrationObservation[] = [];
	let maxBarDiff = 0;
	for (const { cand, pt } of barPriced) {
		if (!pt) continue;
		const ccy: "BTC" | "ETH" = cand.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const rawSlices = pitBarMap.get(`${ccy}:${cand.asOfMs}`) ?? [];
		const slices: CryptoFittedSviExpirySlice[] = rawSlices.map((s) => ({
			expiryMs: s.expiryMs,
			forward: s.forward,
			observedAtMs: s.observedAtMs,
			tYears: s.tYears,
			svi: s.svi,
		}));
		const rvCache = {
			asOfMs: cand.asOfMs,
			hourlyRv: cand.hourlySlice,
			diurnalProfile: cand.diurnalProfile,
		};
		const lowers = slices.filter((s) => s.expiryMs <= cand.endMs);
		const uppers = slices.filter((s) => s.expiryMs >= cand.endMs);
		const lower = lowers[lowers.length - 1] ?? null;
		const upper = uppers[0] ?? null;
		let reflP: number | null = null;
		if (lower && upper && lower.expiryMs < upper.expiryMs) {
			const alpha = computeDiurnalVarianceFraction(
				cand.asOfMs,
				lower.expiryMs,
				cand.endMs,
				upper.expiryMs,
				cand.diurnalProfile,
			);
			const rEst = evaluateCryptoDistributionFairValue(
				{
					contractKind: "one_touch_barrier",
					touchDir: cand.touchDir,
					barrier: cand.barrier,
					alreadyTouched: false,
					spot: cand.spot,
					spotObservedAtMs: cand.spotObsMs,
					sigmaShortAnn: cand.sigma24h,
					sigmaLongAnn: cand.sigma7d,
					sigmaObservedAtMs: cand.spotObsMs,
					expiryAtMs: cand.endMs,
					asOfMs: cand.asOfMs,
					barrierPricingMode: "reflection",
					sviBracketingSlices: {
						lower: {
							...lower.svi,
							forward: lower.forward,
							tYears: lower.tYears,
							observedAtMs: lower.observedAtMs,
						},
						upper: {
							...upper.svi,
							forward: upper.forward,
							tYears: upper.tYears,
							observedAtMs: upper.observedAtMs,
						},
						varianceFraction: alpha,
						targetForward: cand.spot,
					},
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSpotAgeMs: 4 * HOUR_MS,
					maxSigmaAgeMs: 6 * HOUR_MS,
					maxSviAgeMs: 6 * HOUR_MS,
				},
			);
			if (rEst.ok) reflP = rEst.pStar;
		} else if (upper) {
			const rEst = evaluateCryptoDistributionFairValue(
				{
					contractKind: "one_touch_barrier",
					touchDir: cand.touchDir,
					barrier: cand.barrier,
					alreadyTouched: false,
					spot: cand.spot,
					spotObservedAtMs: cand.spotObsMs,
					sigmaShortAnn: cand.sigma24h,
					sigmaLongAnn: cand.sigma7d,
					sigmaObservedAtMs: cand.spotObsMs,
					expiryAtMs: cand.endMs,
					asOfMs: cand.asOfMs,
					barrierPricingMode: "reflection",
					sviSlice: {
						...upper.svi,
						forward: cand.spot,
						tYears: upper.tYears,
						observedAtMs: upper.observedAtMs,
					},
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSpotAgeMs: 4 * HOUR_MS,
					maxSigmaAgeMs: 6 * HOUR_MS,
					maxSviAgeMs: 6 * HOUR_MS,
					maxSviTimeRatio: 4.0,
				},
			);
			if (rEst.ok) reflP = rEst.pStar;
		}
		const pBarEval = baseEval.evaluateBarrier({
			barrier: cand.barrier,
			touchDir: cand.touchDir,
			inverted: false,
			expiryAtMs: cand.endMs,
			spot: cand.spot,
			spotObservedAtMs: cand.spotObsMs,
			rvCache,
			rvObservedAtMs: cand.spotObsMs,
			sviCache: { receiptAtMs: cand.asOfMs, slices },
			asOfMs: cand.asOfMs,
			maxSpotAgeMs: 4 * HOUR_MS,
			maxRvAgeMs: 6 * HOUR_MS,
			maxSviAgeMs: 6 * HOUR_MS,
			carry: cand.carry,
			maxCarryAgeMs: 16 * HOUR_MS,
		});
		const rBarDir = toExternalFairFact(
			evaluateCryptoBarrierRvSviEnsemble(
				{
					touchDir: cand.touchDir,
					barrier: cand.barrier,
					spot: cand.spot,
					spotObservedAtMs: cand.spotObsMs,
					hourlyRv: cand.hourlySlice,
					rvObservedAtMs: cand.spotObsMs,
					sviSlices: slices,
					expiryAtMs: cand.endMs,
					asOfMs: cand.asOfMs,
					diurnalProfile: cand.diurnalProfile,
					carry: cand.carry,
					inverted: false,
				},
				evalBarrierParams,
			),
		);
		if (pBarEval !== null && rBarDir) {
			const inPreview =
				cand.endMs >= PREVIEW_NON_LOCKBOX_START_MS &&
				cand.endMs <= PREVIEW_NON_LOCKBOX_END_MS;
			maxBarDiff = Math.max(maxBarDiff, Math.abs(pBarEval - rBarDir.pStar));
			const driftedRow: CalibrationObservation = {
				eventId: cand.eventId,
				marketId: cand.marketId,
				eventEndMs: cand.endMs,
				modelProb: pBarEval,
				marketProb: pt.price,
				outcome: cand.outcome,
				feeDescriptor: cand.feeDescriptor,
			};
			barDriftedObs.push(driftedRow);
			if (inPreview) prevBarDriftedObs.push(driftedRow);
			if (reflP !== null) {
				const reflRow: CalibrationObservation = {
					eventId: cand.eventId,
					marketId: cand.marketId,
					eventEndMs: cand.endMs,
					modelProb: reflP,
					marketProb: pt.price,
					outcome: cand.outcome,
					feeDescriptor: cand.feeDescriptor,
				};
				barReflObs.push(reflRow);
				if (inPreview) prevBarReflObs.push(reflRow);
			}
		}
	}

	// --- Section 3: Live EU Deribit Options + Futures + Binance fapi Smoke ---
	const liveProbe: Record<string, unknown> = {};
	for (const ccy of ["BTC", "ETH"] as const) {
		const sym: "BTCUSDT" | "ETHUSDT" = ccy === "ETH" ? "ETHUSDT" : "BTCUSDT";
		const [optRaw, futRaw, bnPrem] = await Promise.all([
			fetchJsonWithRetry(
				`${DERIBIT_API}/get_book_summary_by_currency?currency=${ccy}&kind=option`,
				fetchImpl,
				recordErr("deribitLive"),
			),
			fetchJsonWithRetry(
				`${DERIBIT_API}/get_book_summary_by_currency?currency=${ccy}&kind=future`,
				fetchImpl,
				recordErr("deribitLive"),
			),
			fetchJsonWithStatus(
				`${BINANCE_FAPI}/fapi/v1/premiumIndex?symbol=${sym}`,
				fetchImpl,
				recordErr("binanceFapi"),
			),
		]);
		const optCount = Array.isArray(
			(optRaw as { result?: unknown[] } | null)?.result,
		)
			? (optRaw as { result: unknown[] }).result.length
			: 0;
		const futCount = Array.isArray(
			(futRaw as { result?: unknown[] } | null)?.result,
		)
			? (futRaw as { result: unknown[] }).result.length
			: 0;
		liveProbe[ccy] = {
			optCount,
			futCount,
			bnFapiStatus: bnPrem.status,
		};
	}

	const cumulativeTrials = 14;
	const tBonf = r4(bonferroniTThreshold(cumulativeTrials));
	const baseSummary = summarizeVariant(
		"baseline_rv_svi_total_var_ensemble",
		baseEnsObs,
		null,
		cumulativeTrials,
		50,
		"BTC/ETH T-12h Slice 4 baseline",
	);
	const bsSummary = summarizeVariant(
		"baseline_bs_iv_rv_diurnal",
		bsObs,
		baseSummary.holdoutLosses,
		cumulativeTrials,
		50,
		"BTC/ETH T-12h BS+t3 RV diurnal baseline",
	);
	const fwdSummary = summarizeVariant(
		"slice6_rv_svi_forward_vrp_ensemble",
		fwdEnsObs,
		baseSummary.holdoutLosses,
		cumulativeTrials,
		50,
		"BTC/ETH T-12h dated futures F(T) + VRP",
	);
	const fundSummary = summarizeVariant(
		"slice6_rv_svi_forward_funding_vrp_ensemble",
		fundEnsObs,
		baseSummary.holdoutLosses,
		cumulativeTrials,
		50,
		"BTC/ETH T-12h funding carry + VRP",
	);
	const barReflSummary = summarizeVariant(
		"barrier_baseline_zero_drift_reflection",
		barReflObs,
		null,
		cumulativeTrials,
		20,
		"BTC/ETH barrier zero-drift SVI reflection",
	);
	const barDriftSummary = summarizeVariant(
		"barrier_slice6_drifted_sv_t3_bgk",
		barDriftedObs,
		barReflSummary.holdoutLosses,
		cumulativeTrials,
		20,
		"BTC/ETH barrier drifted SV-t3/BGK",
	);

	return {
		mode: "full" as const,
		lockboxBootExcluded: LOCKBOX_BOOT_ID,
		previewNonLockboxBoots: PREVIEW_NON_LOCKBOX_BOOTS,
		httpErrors,
		errorsBySource,
		bnFapiStatus,
		trialAccounting: {
			priorTrials: 11,
			cumulativeTrials,
			tBonf,
		},
		parity: {
			maxDigBaseDiff: maxDigBaseDiff,
			maxDigFwdDiff: maxDigFwdDiff,
			maxDigFundDiff: maxDigFundDiff,
			maxBarDiff: maxBarDiff,
			allUnder1e12:
				maxDigBaseDiff < 1e-12 &&
				maxDigFwdDiff < 1e-12 &&
				maxDigFundDiff < 1e-12 &&
				maxBarDiff < 1e-12,
		},
		coverage: {
			digMarketsBase: baseEnsObs.length,
			digMarketsFwd: fwdEnsObs.length,
			digMarketsFund: fundEnsObs.length,
			barMarketsRefl: barReflObs.length,
			barMarketsDrifted: barDriftedObs.length,
		},
		previewNonLockboxSlice: {
			windowStart: "2026-12-25T00:00:00Z",
			windowEnd: "2026-12-30T05:18:02Z",
			fwdVsBase: summarizeSliceDelta(prevBaseObs, prevFwdObs),
			fundVsBase: summarizeSliceDelta(prevBaseObs, prevFundObs),
			barrierVsRefl: summarizeSliceDelta(prevBarReflObs, prevBarDriftedObs),
		},
		digitalSummaries: [
			bsSummary.compact,
			baseSummary.compact,
			fwdSummary.compact,
			fundSummary.compact,
		],
		barrierSummaries: [barReflSummary.compact, barDriftSummary.compact],
		liveProbe,
	};
}

export function parseParityArgs(argv: readonly string[]): ParsedParityArgs {
	let mode: ParityCliMode = "fixture";
	let maxEvents = 460;
	let maxBarrierEvents = 240;
	let outFile: string | null = null;
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--mode") {
			const val = argv[i + 1];
			if (val !== "fixture" && val !== "full") {
				throw new Error(`invalid --mode: ${String(val)}`);
			}
			mode = val;
			i += 1;
		} else if (flag === "--max-events") {
			maxEvents = Math.max(20, Math.min(900, Number(argv[i + 1]) || 460));
			i += 1;
		} else if (flag === "--max-barrier-events") {
			maxBarrierEvents = Math.max(
				20,
				Math.min(520, Number(argv[i + 1]) || 240),
			);
			i += 1;
		} else if (flag === "--out") {
			outFile = argv[i + 1] ?? null;
			i += 1;
		}
	}
	return { mode, maxEvents, maxBarrierEvents, outFile };
}

function serializeCompact(payload: unknown): string {
	const json = JSON.stringify(payload);
	if (Buffer.byteLength(json, "utf8") <= MAX_RESULT_BYTES) return json;
	return JSON.stringify({
		truncated: true,
		originalBytes: Buffer.byteLength(json, "utf8"),
	});
}

async function main(): Promise<void> {
	const args = parseParityArgs(process.argv.slice(2));
	const payload =
		args.mode === "fixture"
			? runFixtureParity()
			: await runFullParity(args.maxEvents, args.maxBarrierEvents);
	const serialized = serializeCompact(payload);
	const target = args.outFile ?? process.env.POLY_RESEARCH_RESULT_FILE ?? null;
	if (target) {
		writeFileSync(resolve(target), serialized, "utf8");
	}
	process.stdout.write(`${serialized}\n`);
}

function isMainModule(): boolean {
	if (typeof process.argv[1] !== "string") return false;
	try {
		return (
			import.meta.url ===
			pathToFileURL(realpathSync(resolve(process.argv[1]))).href
		);
	} catch {
		return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
	}
}

if (isMainModule()) {
	main().catch((err) => {
		console.error(
			JSON.stringify({
				error: err instanceof Error ? err.message : String(err),
			}),
		);
		process.exit(1);
	});
}
