#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/evaluate-fair-value-models`
 * Purpose: Hosted `poly-sandbox` (Node 22 `--permission`) compatible OOS
 *   Brier/log-loss and net-of-fee calibration CLI for `app/src/features/fair-value/`.
 *   - `--mode fixture`: deterministic 4-vertical (crypto, weather, NegRisk,
 *     pregame/halftime sports) synthetic benchmark proving disjoint splits,
 *     proper scoring, and compact `<= 11,800 B` JSON output.
 *   - `--mode crypto-live-oos`: paginated Gamma BTC/ETH daily series (`45`/`42`)
 *     + Binance 1h RV + Deribit historical DVOL + pre-registered SVI BL +
 *     adaptive Data API v2 causal price lookup + net-of-fee calibration.
 *   - `--mode crypto-deribit-svi-live`: live Deribit bid/ask inverse Black-76
 *     raw SVI fit vs active Polymarket crypto digital-above mids (diagnostic).
 *   - `--mode weather-live-oos`: paginated Gamma weather daily-high events +
 *     IEM ASOS routine METAR + Open-Meteo causal `previous_day1` forecast +
 *     adaptive Data API v2 causal price lookup + net-of-fee calibration.
 * Scope: Read-only CLI under `scripts/quant/`; relative import of
 *   `../../app/src/features/fair-value` + safe Node builtins (`node:fs`, `node:path`,
 *   `node:url`) + global `fetch` only. Zero wallet/secret/write access.
 * Invariants:
 *   - Strict causal lookups (`closeMs <= asOfMs`, `obsMs <= asOfMs`, `price.t <= asOfSec`).
 *   - Result payload strictly capped `<= 11,800 B` (bug.5369 Cloudflare frame budget).
 *   - Anti-false-kill verdicts scoped strictly to tested model and sample.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type CalibrationObservation,
	cryptoDistributionFairValueModel,
	evaluateCryptoDistributionFairValue,
	evaluateFairValueCalibration,
	evaluateNegRiskParityFairValue,
	evaluateNetOfFeeCalibration,
	evaluateSportsGameStateFairValue,
	evaluateWeatherMetarDistributionFairValue,
	type FairValueCalibrationReport,
	type NetOfFeeCalibrationReport,
	normCdf,
	type SviSliceParams,
	sportsGameStateFairValueModel,
	sviDurrlemanG,
	sviVertexMinVariance,
	type VenueFeeDescriptor,
	weatherMetarDistributionFairValueModel,
} from "../../app/src/features/fair-value";

export const MAX_RESULT_BYTES = 11_800;

const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const DERIBIT_API = "https://www.deribit.com/api/v2/public";
const AWC_STATION_API = "https://aviationweather.gov/api/data/stationinfo";
const IEM_BASE = "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py";
const OPEN_METEO_PREV_RUNS_API =
	"https://previous-runs-api.open-meteo.com/v1/forecast";

const BTC_DAILY_SERIES_ID = 45;
const ETH_DAILY_SERIES_ID = 42;
const BTC_HOURLY_SERIES_ID = 11372;
const ETH_HOURLY_SERIES_ID = 11373;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const GLITCH_JUMP_TENTHS_C = 50;

const DEFAULT_FEE_DESC: VenueFeeDescriptor = Object.freeze({
	rate: 0.01,
	exponent: 1,
	takerOnly: true,
});

export type EvaluateCliMode =
	| "fixture"
	| "crypto-live-oos"
	| "crypto-deribit-svi-live"
	| "weather-live-oos";

export interface EvaluateCliArgs {
	readonly mode: EvaluateCliMode;
	readonly maxEvents: number;
	readonly eventsPerVertical: number;
	readonly outFile: string | null;
}

interface CompactNetMetrics {
	readonly nTraded: number;
	readonly nEvents: number;
	readonly gross: number | null;
	readonly fee: number | null;
	readonly net: number | null;
	readonly totalNet: number;
	readonly tStat: number | null;
}

interface CompactCalibrationSummary {
	readonly modelId: string;
	readonly modelSemver: string;
	readonly variant?: string;
	readonly verdict: FairValueCalibrationReport["verdict"];
	readonly overlapCount: number;
	readonly trialCount: number;
	readonly tBonf: number;
	readonly nHoldoutEvents: number;
	readonly nHoldoutObs: number;
	readonly modelBrier: number | null;
	readonly marketBrier: number | null;
	readonly brierDelta: number | null;
	readonly brierSkillScore: number | null;
	readonly modelLogLoss: number | null;
	readonly marketLogLoss: number | null;
	readonly logLossDelta: number | null;
	readonly brierEventTStat: number | null;
	readonly logLossEventTStat: number | null;
	readonly eceModel: number | null;
	readonly eceMarket: number | null;
	readonly holdoutTaker?: CompactNetMetrics;
	readonly holdoutMakerRef?: CompactNetMetrics;
	readonly testedScope: string;
	readonly notTested: string;
}

interface PriceTierCounts {
	bucket300: number;
	nobucket24h: number;
	interval1m: number;
	empty: number;
}

const r4 = (v: number | null): number | null =>
	v === null || !Number.isFinite(v) ? null : Math.round(v * 10_000) / 10_000;

function compactNet(
	m: NetOfFeeCalibrationReport["splits"]["HOLDOUT"]["taker"],
): CompactNetMetrics {
	return {
		nTraded: m.nTradedMarkets,
		nEvents: m.nTradedEvents,
		gross: r4(m.meanGrossPnl),
		fee: r4(m.meanFee),
		net: r4(m.meanNetPnl),
		totalNet: Math.round(m.totalNetPnl * 1000) / 1000,
		tStat: r4(m.netPnlEventTStat),
	};
}

function compactReport(
	report: FairValueCalibrationReport,
	netReport?: NetOfFeeCalibrationReport,
	variant?: string,
): CompactCalibrationSummary {
	const h = report.splits.HOLDOUT;
	return {
		modelId: report.modelId,
		modelSemver: report.modelSemver,
		...(variant ? { variant } : {}),
		verdict: report.verdict,
		overlapCount: report.overlapCount,
		trialCount: report.trialCount,
		tBonf: Math.round(report.tBonf * 1000) / 1000,
		nHoldoutEvents: h.nEvents,
		nHoldoutObs: h.nObservations,
		modelBrier: r4(h.modelBrier),
		marketBrier: r4(h.marketBrier),
		brierDelta: r4(h.brierDelta),
		brierSkillScore: r4(h.brierSkillScore),
		modelLogLoss: r4(h.modelLogLoss),
		marketLogLoss: r4(h.marketLogLoss),
		logLossDelta: r4(h.logLossDelta),
		brierEventTStat: r4(h.brierEventTStat),
		logLossEventTStat: r4(h.logLossEventTStat),
		eceModel: r4(h.eceModel),
		eceMarket: r4(h.eceMarket),
		...(netReport
			? {
					holdoutTaker: compactNet(netReport.splits.HOLDOUT.taker),
					holdoutMakerRef: compactNet(
						netReport.splits.HOLDOUT.makerMidReference,
					),
				}
			: {}),
		testedScope: report.testedScope,
		notTested: report.notTested,
	};
}

/** Deterministic Mulberry32 PRNG strictly for reproducible fixture benchmarks. */
function makeSeededRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

function clampMid(p: number): number {
	return Math.min(0.99, Math.max(0.01, p));
}

function sleep(ms: number): Promise<void> {
	return new Promise((res) => setTimeout(res, ms));
}

async function mapLimit<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIdx = 0;
	const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (true) {
				const idx = nextIdx;
				nextIdx += 1;
				if (idx >= items.length) return;
				results[idx] = await fn(items[idx] as T, idx);
			}
		}),
	);
	return results;
}

/** Run deterministic 4-vertical fixture benchmark across chronological events. */
export function runFixtureBenchmark(eventsPerVertical = 600): {
	readonly mode: "fixture";
	readonly modelIds: readonly string[];
	readonly eventsPerVertical: number;
	readonly summaries: readonly CompactCalibrationSummary[];
} {
	const rng = makeSeededRng(5074);
	const baseMs = 1_760_000_000_000;
	const count = Math.max(40, Math.floor(eventsPerVertical));

	const cryptoObs: CalibrationObservation[] = [];
	const weatherObs: CalibrationObservation[] = [];
	const negriskObs: CalibrationObservation[] = [];
	const sportsObs: CalibrationObservation[] = [];

	for (let i = 0; i < count; i += 1) {
		const expiryAtMs = baseMs + (i + 1) * DAY_MS;
		const asOfMs = expiryAtMs - 12 * HOUR_MS;
		const spot = 90_000 + (rng() - 0.5) * 10_000;
		const strike = spot * (0.97 + rng() * 0.06);
		const sigma = 0.55;
		const cEst = evaluateCryptoDistributionFairValue({
			contractKind: "digital_above",
			direction: "above",
			strike,
			spot,
			spotObservedAtMs: asOfMs - 5_000,
			sigmaShortAnn: sigma,
			sigmaLongAnn: sigma,
			sigmaObservedAtMs: asOfMs - 60_000,
			expiryAtMs,
			asOfMs,
		});
		if (cEst.ok) {
			const outcome: 0 | 1 = rng() < cEst.pStar ? 1 : 0;
			const marketProb = clampMid(0.25 * cEst.pStar + 0.75 * 0.5);
			cryptoObs.push({
				eventId: `crypto-ev-${i}`,
				marketId: `crypto-mkt-${i}`,
				eventEndMs: expiryAtMs,
				modelProb: cEst.pStar,
				marketProb,
				outcome,
				feeDescriptor: DEFAULT_FEE_DESC,
			});
		}

		const observedHigh = 20 + Math.round((rng() - 0.5) * 6);
		const hoursBeforeEnd = i % 2 === 0 ? 12 : 6;
		const weatherAsOfMs = expiryAtMs - hoursBeforeEnd * HOUR_MS;
		const forecastHigh = observedHigh + (rng() < 0.5 ? 0.5 : 1.5);
		const wEst = evaluateWeatherMetarDistributionFairValue({
			unit: "C",
			bracketMinInclusive: observedHigh,
			bracketMaxInclusive: observedHigh + 1,
			stationUtcOffsetMin: 0,
			metarObs: [
				{
					obsAtMs: weatherAsOfMs - 2 * HOUR_MS,
					tempC: observedHigh,
					isSpeci: false,
				},
				{
					obsAtMs: weatherAsOfMs - 600_000,
					tempC: observedHigh - 1.2,
					isSpeci: false,
				},
			],
			metarReceiptAtMs: weatherAsOfMs - 300_000,
			forecast: {
				forecastHigh,
				forecastSigma: 1.4,
				issuedAtMs: weatherAsOfMs - HOUR_MS,
			},
			asOfMs: weatherAsOfMs,
		});
		if (wEst.ok) {
			const outcome: 0 | 1 = rng() < wEst.pStar ? 1 : 0;
			const marketProb = clampMid(0.25 * wEst.pStar + 0.75 * 0.5);
			weatherObs.push({
				eventId: `weather-ev-${i}`,
				marketId: `weather-mkt-${i}`,
				eventEndMs: expiryAtMs,
				modelProb: wEst.pStar,
				marketProb,
				outcome,
				feeDescriptor: DEFAULT_FEE_DESC,
			});
		}

		const pTrue0 = 0.45 + rng() * 0.2;
		const pTrue1 = (1 - pTrue0) * 0.55;
		const pTrue2 = 1 - pTrue0 - pTrue1;
		const vig = 1.45;
		const nEst = evaluateNegRiskParityFairValue({
			structure: "complete_partition_simplex",
			completePartition: true,
			targetLegId: "leg-0",
			asOfMs,
			legs: [
				{
					legId: "leg-0",
					bestBid: clampMid(pTrue0 * vig - 0.015),
					bestAsk: clampMid(pTrue0 * vig + 0.015),
					bidSize: 50,
					askSize: 50,
					observedAtMs: asOfMs - 2_000,
				},
				{
					legId: "leg-1",
					bestBid: clampMid(pTrue1 * vig - 0.015),
					bestAsk: clampMid(pTrue1 * vig + 0.015),
					bidSize: 50,
					askSize: 50,
					observedAtMs: asOfMs - 2_000,
				},
				{
					legId: "leg-2",
					bestBid: clampMid(pTrue2 * vig - 0.015),
					bestAsk: clampMid(pTrue2 * vig + 0.015),
					bidSize: 50,
					askSize: 50,
					observedAtMs: asOfMs - 2_000,
				},
			],
		});
		if (nEst.ok) {
			const outcome: 0 | 1 = rng() < pTrue0 ? 1 : 0;
			const biasedMarketMid = clampMid(pTrue0 * vig);
			negriskObs.push({
				eventId: `negrisk-ev-${i}`,
				marketId: `negrisk-mkt-${i}`,
				eventEndMs: expiryAtMs,
				modelProb: nEst.pStar,
				marketProb: biasedMarketMid,
				outcome,
				feeDescriptor: DEFAULT_FEE_DESC,
			});
		}

		const homeScore = 48 + Math.floor(rng() * 16);
		const awayScore = 48 + Math.floor(rng() * 16);
		const sEst = evaluateSportsGameStateFairValue({
			sport: "nba",
			checkpoint: "halftime",
			marketKind: "moneyline_home",
			sharpQuotes: [
				{
					bookId: "sharp-a",
					homeImpliedProb: 0.56,
					awayImpliedProb: 0.48,
					observedAtMs: asOfMs - 60_000,
				},
			],
			scoreClock: {
				homeScore,
				awayScore,
				remainingRegulationMin: 24,
				possession: rng() < 0.5 ? "home" : "away",
				observedAtMs: asOfMs - 5_000,
			},
			asOfMs,
		});
		if (sEst.ok) {
			const outcome: 0 | 1 = rng() < sEst.pStar ? 1 : 0;
			const marketProb = clampMid(0.25 * sEst.pStar + 0.75 * 0.5);
			sportsObs.push({
				eventId: `sports-ev-${i}`,
				marketId: `sports-mkt-${i}`,
				eventEndMs: expiryAtMs,
				modelProb: sEst.pStar,
				marketProb,
				outcome,
				feeDescriptor: { rate: 0.05, exponent: 1, takerOnly: true },
			});
		}
	}

	const minEvents = Math.min(100, Math.max(10, Math.floor(count * 0.25)));
	return {
		mode: "fixture",
		modelIds: [
			"crypto-distribution",
			"weather-metar-distribution",
			"negrisk-structural-parity",
			"sports-pregame-halftime-state",
		],
		eventsPerVertical: count,
		summaries: [
			compactReport(
				evaluateFairValueCalibration(cryptoObs, {
					modelId: cryptoDistributionFairValueModel.modelId,
					modelSemver: cryptoDistributionFairValueModel.modelSemver,
					testedScope: "synthetic digital_above vs stale flat prior",
					notTested: "live L2 books, SVI smiles, trade P&L",
					trialCount: 4,
					minEvents,
				}),
				evaluateNetOfFeeCalibration(cryptoObs),
			),
			compactReport(
				evaluateFairValueCalibration(weatherObs, {
					modelId: weatherMetarDistributionFairValueModel.modelId,
					modelSemver: weatherMetarDistributionFairValueModel.modelSemver,
					testedScope: "synthetic daily-max bracket vs stale prior",
					notTested: "live METAR feeds, NWP ensembles, trade P&L",
					trialCount: 4,
					minEvents,
				}),
				evaluateNetOfFeeCalibration(weatherObs),
			),
			compactReport(
				evaluateFairValueCalibration(negriskObs, {
					modelId: "negrisk-structural-parity",
					modelSemver: "1.0.0",
					testedScope: "synthetic 3-leg simplex vs biased mid",
					notTested: "augmented NegRisk clauses, live L2 skew",
					trialCount: 4,
					minEvents,
				}),
				evaluateNetOfFeeCalibration(negriskObs),
			),
			compactReport(
				evaluateFairValueCalibration(sportsObs, {
					modelId: sportsGameStateFairValueModel.modelId,
					modelSemver: sportsGameStateFairValueModel.modelSemver,
					testedScope: "synthetic NBA halftime vs stale flat prior",
					notTested: "live sharp book feeds, subsecond in-play",
					trialCount: 4,
					minEvents,
				}),
				evaluateNetOfFeeCalibration(sportsObs, {
					defaultFee: { rate: 0.05, exponent: 1, takerOnly: true },
				}),
			),
		],
	};
}

// ---------------------------------------------------------------------------
// Strict positive crypto digital-expiry title parser
// ---------------------------------------------------------------------------

const EXCLUDED_NON_DIGITAL_ABOVE_RE =
	/\b(?:dip|hit|reach|touch|stay|drop|fall|crash|plunge|break|climb|rally|pump|ever|before|by|between|outperform|gas\s+fees?|dominance|green\s+days?|red\s+days?|market\s+cap|fdv|etf|block|difficulty|halving|hashrate)\b|\band\s+(?:below|under)\b/i;

const DAILY_DIGITAL_EXPIRY_RE =
	/^\s*will\s+(?:the\s+price\s+of\s+)?(bitcoin|btc|ethereum|eth)\s+(?:be|close|end)\s+(above|below)\s+\$(\d+(?:\.\d+)?)\s*(k)?\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?\??\s*$/i;

const HOURLY_DIGITAL_EXPIRY_RE =
	/^\s*(bitcoin|btc|ethereum|eth)\s+(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,\s*\d{4})?,?\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\s+et\??\s*$/i;

export function parseCryptoAboveTitle(title: string): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly strike: number;
	readonly direction: "above" | "below";
} | null {
	if (EXCLUDED_NON_DIGITAL_ABOVE_RE.test(title)) return null;
	if (/%/.test(title)) return null;
	const clean = title.replace(/,/g, "");
	const match =
		DAILY_DIGITAL_EXPIRY_RE.exec(clean) ?? HOURLY_DIGITAL_EXPIRY_RE.exec(clean);
	if (!match) return null;
	const asset = (match[1] ?? "").toLowerCase();
	const verb = (match[2] ?? "").toLowerCase();
	const rawVal = Number(match[3]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
	const strike = match[4] ? rawVal * 1000 : rawVal;
	return {
		symbol: asset.startsWith("eth") ? "ETHUSDT" : "BTCUSDT",
		strike,
		direction: verb === "below" ? "below" : "above",
	};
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
			return {
				rate,
				exponent,
				takerOnly: rec.takerOnly !== false,
			};
		}
	}
	return DEFAULT_FEE_DESC;
}

function realizedVolFromCloses(
	closes: readonly number[],
	barsPerYear: number,
): number | null {
	if (closes.length < 12) return null;
	let sumSq = 0;
	let used = 0;
	for (let i = 1; i < closes.length; i += 1) {
		const prev = closes[i - 1] ?? 0;
		const cur = closes[i] ?? 0;
		if (prev <= 0 || cur <= 0) continue;
		const lr = Math.log(cur / prev);
		sumSq += lr * lr;
		used += 1;
	}
	if (used < 10) return null;
	const ann = Math.sqrt((sumSq / used) * barsPerYear);
	return Number.isFinite(ann) && ann > 0 ? ann : null;
}

// ---------------------------------------------------------------------------
// Resilient read-only HTTP & adaptive Data API v2 causal price lookup
// ---------------------------------------------------------------------------

interface DataApiPricePoint {
	readonly timestamp?: number;
	readonly price?: number;
}

async function fetchJsonWithRetry(
	url: string,
	fetchImpl: typeof fetch,
	onError: () => void,
	timeoutMs = 15_000,
): Promise<unknown> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const res = await fetchImpl(url, {
				headers: { "User-Agent": "CogniPoly-FairValueEval/1.0" },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.ok) return await res.json();
			if ((res.status === 429 || res.status >= 500) && attempt === 0) {
				await sleep(400);
				continue;
			}
			onError();
			return null;
		} catch {
			if (attempt === 0) {
				await sleep(400);
				continue;
			}
			onError();
			return null;
		}
	}
	onError();
	return null;
}

async function fetchTextWithRetry(
	url: string,
	fetchImpl: typeof fetch,
	onError: () => void,
	timeoutMs = 25_000,
	maxAttempts = 4,
): Promise<string | null> {
	const backoffs = [1_000, 2_500, 5_000];
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			const res = await fetchImpl(url, {
				headers: {
					"User-Agent": "CogniPoly-FairValueEval/1.0",
					Accept: "text/csv,text/plain,*/*",
				},
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.ok) return await res.text();
			if (
				(res.status === 429 || res.status >= 500) &&
				attempt < maxAttempts - 1
			) {
				await sleep(backoffs[attempt] ?? 5_000);
				continue;
			}
			onError();
			return null;
		} catch {
			if (attempt < maxAttempts - 1) {
				await sleep(backoffs[attempt] ?? 5_000);
				continue;
			}
			onError();
			return null;
		}
	}
	onError();
	return null;
}

function pickLatestCausalPoint(
	raw: unknown,
	minSec: number,
	asOfSec: number,
): { readonly timestamp: number; readonly price: number } | null {
	const data = (raw as { data?: unknown } | null)?.data;
	if (!Array.isArray(data)) return null;
	const points: Array<{ timestamp: number; price: number }> = [];
	for (const pt of data) {
		if (pt == null || typeof pt !== "object") continue;
		const row = pt as DataApiPricePoint;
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
			points.push({ timestamp: ts, price: row.price });
		}
	}
	if (points.length === 0) return null;
	points.sort((a, b) => a.timestamp - b.timestamp);
	return points[points.length - 1] ?? null;
}

async function fetchCausalMarketPrice(
	tokenId: string,
	asOfSec: number,
	nowSec: number,
	fetchImpl: typeof fetch,
	onError: () => void,
	tiers: PriceTierCounts,
): Promise<{ readonly timestamp: number; readonly price: number } | null> {
	const min24h = asOfSec - 86_400;
	const q1 = new URLSearchParams({
		token_id: tokenId,
		start: String(asOfSec - 14_400),
		end: String(asOfSec),
		bucket_seconds: "300",
	});
	const r1 = await fetchJsonWithRetry(
		`${DATA_API}/v2/prices-history?${q1.toString()}`,
		fetchImpl,
		onError,
	);
	const p1 = pickLatestCausalPoint(r1, asOfSec - 14_400, asOfSec);
	if (p1) {
		tiers.bucket300 += 1;
		return p1;
	}

	const q2 = new URLSearchParams({
		token_id: tokenId,
		start: String(min24h),
		end: String(asOfSec),
	});
	const r2 = await fetchJsonWithRetry(
		`${DATA_API}/v2/prices-history?${q2.toString()}`,
		fetchImpl,
		onError,
	);
	const p2 = pickLatestCausalPoint(r2, min24h, asOfSec);
	if (p2) {
		tiers.nobucket24h += 1;
		return p2;
	}

	if (asOfSec >= nowSec - 28 * 86_400) {
		const q3 = new URLSearchParams({
			token_id: tokenId,
			interval: "1m",
		});
		const r3 = await fetchJsonWithRetry(
			`${DATA_API}/v2/prices-history?${q3.toString()}`,
			fetchImpl,
			onError,
		);
		const p3 = pickLatestCausalPoint(r3, min24h, asOfSec);
		if (p3) {
			tiers.interval1m += 1;
			return p3;
		}
	}

	tiers.empty += 1;
	return null;
}

// ---------------------------------------------------------------------------
// Binance klines & Deribit historical DVOL loaders (chunked, strictly causal)
// ---------------------------------------------------------------------------

interface KlineBar {
	readonly closeMs: number;
	readonly close: number;
}

async function fetchBinanceKlinesRange(
	symbol: "BTCUSDT" | "ETHUSDT",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<KlineBar[]> {
	const byClose = new Map<number, number>();
	let cur = Math.floor(startMs);
	const end = Math.floor(endMs);
	let guards = 0;
	while (cur < end && guards < 12) {
		guards += 1;
		const url =
			`${BINANCE_API}/api/v3/klines?symbol=${symbol}&interval=1h` +
			`&startTime=${cur}&endTime=${end}&limit=1000`;
		const raw = await fetchJsonWithRetry(url, fetchImpl, onError);
		const rows = Array.isArray(raw) ? raw : [];
		if (rows.length === 0) break;
		let maxClose = cur;
		for (const item of rows) {
			if (!Array.isArray(item)) continue;
			const closeMs = Number(item[6]);
			const close = Number(item[4]);
			if (
				Number.isFinite(closeMs) &&
				Number.isFinite(close) &&
				close > 0 &&
				closeMs <= end
			) {
				byClose.set(closeMs, close);
				if (closeMs > maxClose) maxClose = closeMs;
			}
		}
		if (rows.length < 1000 || maxClose <= cur) break;
		cur = maxClose + 1;
	}
	return [...byClose.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([closeMs, close]) => ({ closeMs, close }));
}

interface DvolBar {
	readonly tsMs: number;
	readonly closeVol: number;
}

async function fetchDeribitDvolRange(
	currency: "BTC" | "ETH",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<DvolBar[]> {
	const byTs = new Map<number, number>();
	const chunkMs = 25 * DAY_MS;
	let cur = Math.floor(startMs);
	const end = Math.floor(endMs);
	let guards = 0;
	while (cur < end && guards < 16) {
		guards += 1;
		const segEnd = Math.min(end, cur + chunkMs);
		const url =
			`${DERIBIT_API}/get_volatility_index_data?currency=${currency}` +
			`&start_timestamp=${cur}&end_timestamp=${segEnd}&resolution=3600`;
		const raw = (await fetchJsonWithRetry(url, fetchImpl, onError)) as {
			result?: { data?: unknown[] };
		} | null;
		const rows = Array.isArray(raw?.result?.data) ? raw.result.data : [];
		for (const row of rows) {
			if (!Array.isArray(row) || row.length < 5) continue;
			const tsMs = Number(row[0]);
			const closePct = Number(row[4]);
			if (Number.isFinite(tsMs) && Number.isFinite(closePct) && closePct > 0) {
				byTs.set(tsMs, closePct / 100);
			}
		}
		cur = segEnd;
	}
	return [...byTs.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([tsMs, closeVol]) => ({ tsMs, closeVol }));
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

// ---------------------------------------------------------------------------
// Crypto OOS runner (Binance RV + Deribit DVOL + pre-registered SVI BL)
// ---------------------------------------------------------------------------

interface CryptoCandidateMarket {
	readonly eventId: string;
	readonly marketId: string;
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly strike: number;
	readonly direction: "above" | "below";
	readonly endMs: number;
	readonly asOfMs: number;
	readonly yesTokenId: string;
	readonly outcome: 0 | 1;
	readonly feeDescriptor: VenueFeeDescriptor;
	readonly absLogMoneyness: number;
	readonly spot: number;
	readonly spotObsMs: number;
	readonly sigma24h: number;
	readonly sigma7d: number;
	readonly dvolNow: number | null;
	readonly dvol7d: number | null;
	readonly dvolObsMs: number | null;
}

function buildDvolSviTemplate(
	dvolAnn: number,
	rawTYears: number,
): SviSliceParams | null {
	const wAtm = dvolAnn * dvolAnn * rawTYears;
	if (!Number.isFinite(wAtm) || wAtm <= 0) return null;
	const rho = -0.15;
	const sigma = 0.2;
	const b = Math.min(0.4 / (1 + Math.abs(rho)), wAtm / 0.4);
	const a = wAtm - b * sigma;
	const slice: SviSliceParams = { a, b, rho, m: 0, sigma };
	const wMin = sviVertexMinVariance(slice);
	if (!Number.isFinite(wMin) || wMin <= 0) return null;
	return slice;
}

export async function runCryptoLiveOos(
	maxEvents: number,
	deps: { readonly fetchImpl?: typeof fetch; readonly nowMs?: number } = {},
): Promise<{
	readonly mode: "crypto-live-oos";
	readonly scannedEvents: number;
	readonly matchedEvents: number;
	readonly matchedMarkets: number;
	readonly httpErrors: number;
	readonly priceTiers: PriceTierCounts;
	readonly summaries: readonly CompactCalibrationSummary[];
	readonly sanityNormalCheck: number;
}> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowMs = deps.nowMs ?? Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	let httpErrors = 0;
	const recordErr = () => {
		httpErrors += 1;
	};
	const priceTiers: PriceTierCounts = {
		bucket300: 0,
		nobucket24h: 0,
		interval1m: 0,
		empty: 0,
	};

	const targetPerSeries = Math.ceil(maxEvents / 2);
	const rawBySeries = new Map<number, unknown[]>();
	for (const sid of [BTC_DAILY_SERIES_ID, ETH_DAILY_SERIES_ID]) {
		const collected: unknown[] = [];
		let offset = 0;
		while (collected.length < targetPerSeries && offset < 600) {
			const pageLimit = Math.min(
				100,
				Math.max(10, targetPerSeries - collected.length),
			);
			const url =
				`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=${pageLimit}` +
				`&offset=${offset}&order=endDate&ascending=false`;
			const pageRaw = await fetchJsonWithRetry(url, fetchImpl, recordErr);
			const page = Array.isArray(pageRaw) ? pageRaw : [];
			if (page.length === 0) break;
			collected.push(...page);
			if (page.length < pageLimit) break;
			offset += page.length;
		}
		rawBySeries.set(sid, collected);
	}

	const events: unknown[] = [];
	const btcArr = rawBySeries.get(BTC_DAILY_SERIES_ID) ?? [];
	const ethArr = rawBySeries.get(ETH_DAILY_SERIES_ID) ?? [];
	const maxLen = Math.max(btcArr.length, ethArr.length);
	for (let i = 0; i < maxLen && events.length < maxEvents; i += 1) {
		if (i < btcArr.length) events.push(btcArr[i]);
		if (events.length < maxEvents && i < ethArr.length) events.push(ethArr[i]);
	}

	interface RawCryptoMkt {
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

	const rawMarkets: RawCryptoMkt[] = [];
	const seenEvents = new Set<string>();
	let scannedEvents = 0;
	let minEndMs = Number.POSITIVE_INFINITY;
	let maxEndMs = Number.NEGATIVE_INFINITY;

	for (const ev of events) {
		const rec = ev as Record<string, unknown>;
		const eventId = String(rec.id ?? "");
		const markets = Array.isArray(rec.markets) ? rec.markets : [];
		if (!eventId || markets.length === 0 || seenEvents.has(eventId)) continue;
		seenEvents.add(eventId);
		scannedEvents += 1;

		for (const mkt of markets) {
			const m = mkt as Record<string, unknown>;
			const question = String(m.question ?? m.title ?? "");
			const spec = parseCryptoAboveTitle(question);
			if (!spec) continue;
			const endMs = Date.parse(String(m.endDate ?? rec.endDate ?? ""));
			if (!Number.isFinite(endMs) || endMs > nowMs - 3_600_000) continue;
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
			const outcome: 0 | 1 = p0 >= 0.99 ? 1 : 0;
			const marketId = String(m.conditionId ?? m.id ?? "");
			if (!marketId || !tokens[0]) continue;
			const asOfMs = endMs - 12 * HOUR_MS;
			if (endMs < minEndMs) minEndMs = endMs;
			if (endMs > maxEndMs) maxEndMs = endMs;
			rawMarkets.push({
				eventId,
				marketId,
				symbol: spec.symbol,
				strike: spec.strike,
				direction: spec.direction,
				endMs,
				asOfMs,
				yesTokenId: tokens[0],
				outcome,
				feeDescriptor: parseFeeDescriptor(m.feeSchedule),
			});
		}
	}

	const klinesBySym = new Map<"BTCUSDT" | "ETHUSDT", KlineBar[]>();
	const dvolBySym = new Map<"BTCUSDT" | "ETHUSDT", DvolBar[]>();
	if (rawMarkets.length > 0 && Number.isFinite(minEndMs)) {
		const rangeStart = minEndMs - 8 * DAY_MS;
		const rangeEnd = maxEndMs;
		const syms = [...new Set(rawMarkets.map((r) => r.symbol))];
		await Promise.all(
			syms.map(async (sym) => {
				const ccy: "BTC" | "ETH" = sym === "BTCUSDT" ? "BTC" : "ETH";
				const [k, d] = await Promise.all([
					fetchBinanceKlinesRange(
						sym,
						rangeStart,
						rangeEnd,
						fetchImpl,
						recordErr,
					),
					fetchDeribitDvolRange(
						ccy,
						rangeStart,
						rangeEnd,
						fetchImpl,
						recordErr,
					),
				]);
				klinesBySym.set(sym, k);
				dvolBySym.set(sym, d);
			}),
		);
	}

	const candidatesByEvent = new Map<string, CryptoCandidateMarket[]>();
	for (const rm of rawMarkets) {
		const klines = klinesBySym.get(rm.symbol) ?? [];
		const lastIdx = causalLastIdx(klines, rm.asOfMs, (k) => k.closeMs);
		if (lastIdx < 23) continue;
		const lastBar = klines[lastIdx] as KlineBar;
		if (rm.asOfMs - lastBar.closeMs > 4 * HOUR_MS) continue;
		const closes7d = klines
			.slice(Math.max(0, lastIdx - 168), lastIdx + 1)
			.map((k) => k.close);
		const closes24h = closes7d.slice(-25);
		const sigma7d = realizedVolFromCloses(closes7d, 365 * 24);
		const sigma24h = realizedVolFromCloses(closes24h, 365 * 24);
		if (!sigma7d || !sigma24h || lastBar.close <= 0) continue;
		const absLogMoneyness = Math.abs(Math.log(rm.strike / lastBar.close));
		if (absLogMoneyness > 0.3) continue;

		const dvolBars = dvolBySym.get(rm.symbol) ?? [];
		const dIdx = causalLastIdx(dvolBars, rm.asOfMs, (d) => d.tsMs);
		let dvolNow: number | null = null;
		let dvol7d: number | null = null;
		let dvolObsMs: number | null = null;
		if (dIdx >= 0) {
			const db = dvolBars[dIdx] as DvolBar;
			if (rm.asOfMs - db.tsMs <= 6 * HOUR_MS) {
				dvolNow = db.closeVol;
				dvolObsMs = db.tsMs;
				const slice = dvolBars.slice(Math.max(0, dIdx - 168), dIdx + 1);
				const mean =
					slice.reduce((acc, x) => acc + x.closeVol, 0) / slice.length;
				dvol7d = Number.isFinite(mean) && mean > 0 ? mean : dvolNow;
			}
		}

		const list = candidatesByEvent.get(rm.eventId) ?? [];
		list.push({
			...rm,
			absLogMoneyness,
			spot: lastBar.close,
			spotObsMs: lastBar.closeMs,
			sigma24h,
			sigma7d,
			dvolNow,
			dvol7d,
			dvolObsMs,
		});
		candidatesByEvent.set(rm.eventId, list);
	}

	// Keep the 3 strikes closest to spot per event (causally selected) to bound HTTP load.
	const selected: CryptoCandidateMarket[] = [];
	for (const list of candidatesByEvent.values()) {
		list.sort((a, b) => a.absLogMoneyness - b.absLogMoneyness);
		selected.push(...list.slice(0, 3));
	}

	const priced = await mapLimit(selected, 8, async (cand) => {
		const asOfSec = Math.floor(cand.asOfMs / 1000);
		const pt = await fetchCausalMarketPrice(
			cand.yesTokenId,
			asOfSec,
			nowSec,
			fetchImpl,
			recordErr,
			priceTiers,
		);
		return { cand, pt };
	});

	const rvObs: CalibrationObservation[] = [];
	const dvolObs: CalibrationObservation[] = [];
	const sviObs: CalibrationObservation[] = [];
	const matchedEventsSet = new Set<string>();

	for (const { cand, pt } of priced) {
		if (!pt) continue;
		const rvEst = evaluateCryptoDistributionFairValue(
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
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				maxSpotAgeMs: 4 * HOUR_MS,
				maxSigmaAgeMs: 4 * HOUR_MS,
			},
		);
		if (!rvEst.ok) continue;
		matchedEventsSet.add(cand.eventId);
		rvObs.push({
			eventId: cand.eventId,
			marketId: cand.marketId,
			eventEndMs: cand.endMs,
			modelProb: rvEst.pStar,
			marketProb: pt.price,
			outcome: cand.outcome,
			feeDescriptor: cand.feeDescriptor,
		});

		if (
			cand.dvolNow !== null &&
			cand.dvol7d !== null &&
			cand.dvolObsMs !== null
		) {
			const dEst = evaluateCryptoDistributionFairValue(
				{
					contractKind: "digital_above",
					direction: cand.direction,
					strike: cand.strike,
					spot: cand.spot,
					spotObservedAtMs: cand.spotObsMs,
					sigmaShortAnn: cand.dvolNow,
					sigmaLongAnn: cand.dvol7d,
					sigmaObservedAtMs: cand.dvolObsMs,
					expiryAtMs: cand.endMs,
					asOfMs: cand.asOfMs,
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSpotAgeMs: 4 * HOUR_MS,
					maxSigmaAgeMs: 6 * HOUR_MS,
				},
			);
			if (dEst.ok) {
				dvolObs.push({
					eventId: cand.eventId,
					marketId: cand.marketId,
					eventEndMs: cand.endMs,
					modelProb: dEst.pStar,
					marketProb: pt.price,
					outcome: cand.outcome,
					feeDescriptor: cand.feeDescriptor,
				});
			}

			const rawTYears = (cand.endMs - cand.asOfMs) / (365 * DAY_MS);
			const sviTemplate = buildDvolSviTemplate(cand.dvolNow, rawTYears);
			if (sviTemplate) {
				const sEst = evaluateCryptoDistributionFairValue(
					{
						contractKind: "digital_above",
						direction: cand.direction,
						strike: cand.strike,
						spot: cand.spot,
						spotObservedAtMs: cand.spotObsMs,
						sigmaShortAnn: cand.dvolNow,
						sigmaLongAnn: cand.dvol7d,
						sigmaObservedAtMs: cand.dvolObsMs,
						expiryAtMs: cand.endMs,
						asOfMs: cand.asOfMs,
						diurnalVarianceMultiplier: 1,
						sviSlice: {
							...sviTemplate,
							forward: cand.spot,
							tYears: rawTYears,
							observedAtMs: cand.dvolObsMs,
						},
					},
					{
						...cryptoDistributionFairValueModel.defaultParams,
						maxSpotAgeMs: 4 * HOUR_MS,
						maxSigmaAgeMs: 6 * HOUR_MS,
						maxSviAgeMs: 6 * HOUR_MS,
					},
				);
				if (sEst.ok) {
					sviObs.push({
						eventId: cand.eventId,
						marketId: cand.marketId,
						eventEndMs: cand.endMs,
						modelProb: sEst.pStar,
						marketProb: pt.price,
						outcome: cand.outcome,
						feeDescriptor: cand.feeDescriptor,
					});
				}
			}
		}
	}

	const notTested =
		"full-smile live Deribit option surface, one-touch barriers, live L2 queue fills";
	const summaries: CompactCalibrationSummary[] = [
		compactReport(
			evaluateFairValueCalibration(rvObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "Gamma BTC/ETH daily T-12h Binance 24h/7d RV BS+t3",
				notTested,
				trialCount: 3,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(rvObs),
			"binance_rv_bs_t3",
		),
		compactReport(
			evaluateFairValueCalibration(dvolObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "Gamma BTC/ETH daily T-12h Deribit DVOL BS+t3",
				notTested,
				trialCount: 3,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(dvolObs),
			"deribit_dvol_bs_t3",
		),
		compactReport(
			evaluateFairValueCalibration(sviObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "Gamma BTC/ETH daily T-12h Deribit DVOL SVI template BL",
				notTested,
				trialCount: 3,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(sviObs),
			"deribit_dvol_svi_template_bl",
		),
	];

	return {
		mode: "crypto-live-oos",
		scannedEvents,
		matchedEvents: matchedEventsSet.size,
		matchedMarkets: rvObs.length,
		httpErrors,
		priceTiers,
		summaries,
		sanityNormalCheck: Math.round(normCdf(0) * 100) / 100,
	};
}

// ---------------------------------------------------------------------------
// Live Deribit full-smile SVI diagnostic vs active Polymarket crypto markets
// ---------------------------------------------------------------------------

const MONTHS_SHORT: Readonly<Record<string, number>> = {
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
};

function parseDeribitExpiryMs(code: string): number | null {
	const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(code.toUpperCase());
	if (!m) return null;
	const day = Number(m[1]);
	const mon = MONTHS_SHORT[m[2] ?? ""];
	const year = 2000 + Number(m[3]);
	if (!Number.isFinite(day) || mon === undefined || !Number.isFinite(year)) {
		return null;
	}
	return Date.UTC(year, mon, day, 8, 0, 0);
}

function black76CoinPrice(
	strike: number,
	forward: number,
	iv: number,
	tYears: number,
	isCall: boolean,
): number {
	const vt = iv * Math.sqrt(tYears);
	const d1 = (Math.log(forward / strike) + 0.5 * vt * vt) / vt;
	const d2 = d1 - vt;
	const kf = strike / forward;
	if (isCall) return normCdf(d1) - kf * normCdf(d2);
	return kf * normCdf(-d2) - normCdf(-d1);
}

function invertCoinBlack76Iv(
	coinMid: number,
	strike: number,
	forward: number,
	tYears: number,
	isCall: boolean,
): number | null {
	if (coinMid <= 0 || strike <= 0 || forward <= 0 || tYears <= 0) return null;
	const intrinsic = isCall
		? Math.max(0, 1 - strike / forward)
		: Math.max(0, strike / forward - 1);
	if (coinMid <= intrinsic + 1e-6) return null;
	let lo = 0.01;
	let hi = 5.0;
	if (black76CoinPrice(strike, forward, lo, tYears, isCall) > coinMid)
		return null;
	if (black76CoinPrice(strike, forward, hi, tYears, isCall) < coinMid)
		return null;
	for (let i = 0; i < 48; i += 1) {
		const mid = 0.5 * (lo + hi);
		const price = black76CoinPrice(strike, forward, mid, tYears, isCall);
		if (Math.abs(price - coinMid) <= 1e-8) return mid;
		if (price < coinMid) lo = mid;
		else hi = mid;
	}
	return 0.5 * (lo + hi);
}

interface SviFitPoint {
	readonly k: number;
	readonly w: number;
}

function fitRawSviSlice(
	points: readonly SviFitPoint[],
	tYears: number,
): {
	readonly params: SviSliceParams;
	readonly rmseW: number;
	readonly rmseVol: number;
	readonly durrlemanPassRate: number;
} | null {
	if (points.length < 5) return null;
	const meanW = points.reduce((acc, p) => acc + p.w, 0) / points.length;
	if (!Number.isFinite(meanW) || meanW <= 0) return null;

	const isValid = (p: SviSliceParams): boolean => {
		if (
			p.b < 0 ||
			Math.abs(p.rho) >= 0.99 ||
			p.sigma <= 0.005 ||
			p.b * (1 + Math.abs(p.rho)) > 2
		) {
			return false;
		}
		const wMin = sviVertexMinVariance(p);
		if (!Number.isFinite(wMin) || wMin <= 0) return false;
		return true;
	};

	const loss = (p: SviSliceParams): number => {
		if (!isValid(p)) return Number.POSITIVE_INFINITY;
		let sse = 0;
		for (const pt of points) {
			const dk = pt.k - p.m;
			const pred =
				p.a + p.b * (p.rho * dk + Math.sqrt(dk * dk + p.sigma * p.sigma));
			const err = pred - pt.w;
			sse += err * err;
			const g = sviDurrlemanG(pt.k, p);
			if (!Number.isFinite(g) || g < 0) sse += 0.01;
		}
		return sse / points.length;
	};

	const initSigma = 0.15;
	const initB = Math.min(0.5, meanW / 0.5);
	let best: SviSliceParams = {
		a: Math.max(1e-6, meanW - initB * initSigma),
		b: initB,
		rho: -0.1,
		m: 0,
		sigma: initSigma,
	};
	let bestLoss = loss(best);

	const starts: SviSliceParams[] = [
		best,
		{ a: 0.5 * meanW, b: Math.min(0.3, meanW), rho: -0.3, m: 0, sigma: 0.2 },
		{ a: 0.5 * meanW, b: Math.min(0.3, meanW), rho: 0.15, m: 0, sigma: 0.1 },
	];
	for (const s of starts) {
		const l = loss(s);
		if (l < bestLoss) {
			best = s;
			bestLoss = l;
		}
	}

	const steps = [
		{ a: 0.2 * meanW, b: 0.15, rho: 0.2, m: 0.1, sigma: 0.08 },
		{ a: 0.05 * meanW, b: 0.04, rho: 0.05, m: 0.03, sigma: 0.02 },
		{ a: 0.01 * meanW, b: 0.01, rho: 0.01, m: 0.008, sigma: 0.005 },
	];
	const keys = ["a", "b", "rho", "m", "sigma"] as const;
	for (const step of steps) {
		for (let iter = 0; iter < 8; iter += 1) {
			let improved = false;
			for (const key of keys) {
				const delta = step[key];
				for (const sign of [-1, 1]) {
					const cand: SviSliceParams = {
						...best,
						[key]: best[key] + sign * delta,
					};
					const l = loss(cand);
					if (l < bestLoss - 1e-14) {
						best = cand;
						bestLoss = l;
						improved = true;
					}
				}
			}
			if (!improved) break;
		}
	}
	if (!Number.isFinite(bestLoss)) return null;

	let passCount = 0;
	let sseClean = 0;
	let sseVol = 0;
	for (const pt of points) {
		const dk = pt.k - best.m;
		const pred =
			best.a +
			best.b * (best.rho * dk + Math.sqrt(dk * dk + best.sigma * best.sigma));
		sseClean += (pred - pt.w) ** 2;
		const obsIv = Math.sqrt(Math.max(0, pt.w) / Math.max(1e-9, tYears));
		const predIv = Math.sqrt(Math.max(0, pred) / Math.max(1e-9, tYears));
		sseVol += (predIv - obsIv) ** 2;
		const g = sviDurrlemanG(pt.k, best);
		if (Number.isFinite(g) && g >= 0) passCount += 1;
	}
	return {
		params: best,
		rmseW: Math.sqrt(sseClean / points.length),
		rmseVol: Math.sqrt(sseVol / points.length),
		durrlemanPassRate: passCount / points.length,
	};
}

export async function runCryptoDeribitSviLive(
	deps: { readonly fetchImpl?: typeof fetch; readonly nowMs?: number } = {},
): Promise<{
	readonly mode: "crypto-deribit-svi-live";
	readonly verdict: "UNPROVEN";
	readonly fittedExpiries: number;
	readonly matchedStrikes: number;
	readonly durrlemanPassRate: number | null;
	readonly sviFitRmseVol: number | null;
	readonly maeVsPolyMid: number | null;
	readonly httpErrors: number;
	readonly note: string;
}> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowMs = deps.nowMs ?? Date.now();
	let httpErrors = 0;
	const recordErr = () => {
		httpErrors += 1;
	};

	interface FittedExpiry {
		currency: "BTC" | "ETH";
		expiryMs: number;
		tYears: number;
		forward: number;
		svi: SviSliceParams;
		rmseW: number;
		rmseVol: number;
		durrlemanPassRate: number;
	}

	const fitted: FittedExpiry[] = [];
	for (const currency of ["BTC", "ETH"] as const) {
		const raw = (await fetchJsonWithRetry(
			`${DERIBIT_API}/get_book_summary_by_currency?currency=${currency}&kind=option`,
			fetchImpl,
			recordErr,
		)) as { result?: Array<Record<string, unknown>> } | null;
		const rows = Array.isArray(raw?.result) ? raw.result : [];
		const byExp = new Map<number, { forward: number; pts: SviFitPoint[] }>();
		for (const row of rows) {
			const name = String(row.instrument_name ?? "");
			const parts = name.split("-");
			if (parts.length !== 4) continue;
			const expiryMs = parseDeribitExpiryMs(parts[1] ?? "");
			if (!expiryMs || expiryMs <= nowMs + 6 * HOUR_MS) continue;
			const strike = Number(parts[2]);
			const isCall = parts[3] === "C";
			if (parts[3] !== "C" && parts[3] !== "P") continue;
			const bid = Number(row.bid_price);
			const ask = Number(row.ask_price);
			const forward = Number(row.underlying_price);
			if (
				!Number.isFinite(strike) ||
				strike <= 0 ||
				!Number.isFinite(bid) ||
				bid <= 0 ||
				!Number.isFinite(ask) ||
				ask <= bid ||
				!Number.isFinite(forward) ||
				forward <= 0
			) {
				continue;
			}
			const coinMid = 0.5 * (bid + ask);
			if ((ask - bid) / coinMid > 0.5) continue;
			const k = Math.log(strike / forward);
			if (Math.abs(k) > 0.6) continue;
			const tYears = (expiryMs - nowMs) / (365 * DAY_MS);
			const iv = invertCoinBlack76Iv(coinMid, strike, forward, tYears, isCall);
			if (!iv || iv <= 0.05 || iv >= 3.5) continue;
			const bucket = byExp.get(expiryMs) ?? { forward, pts: [] };
			bucket.pts.push({ k, w: iv * iv * tYears });
			byExp.set(expiryMs, bucket);
		}
		for (const [expiryMs, data] of byExp.entries()) {
			const tYears = (expiryMs - nowMs) / (365 * DAY_MS);
			const fit = fitRawSviSlice(data.pts, tYears);
			if (!fit) continue;
			fitted.push({
				currency,
				expiryMs,
				tYears,
				forward: data.forward,
				svi: fit.params,
				rmseW: fit.rmseW,
				rmseVol: fit.rmseVol,
				durrlemanPassRate: fit.durrlemanPassRate,
			});
		}
	}

	const seriesIds = [
		BTC_DAILY_SERIES_ID,
		ETH_DAILY_SERIES_ID,
		BTC_HOURLY_SERIES_ID,
		ETH_HOURLY_SERIES_ID,
	];
	let matchedStrikes = 0;
	let sumAbsErr = 0;
	let sumPass = 0;
	let sumRmseVol = 0;
	for (const f of fitted) {
		sumPass += f.durrlemanPassRate;
		sumRmseVol += f.rmseVol;
	}

	for (const sid of seriesIds) {
		const raw = await fetchJsonWithRetry(
			`${GAMMA_API}/events?active=true&closed=false&series_id=${sid}&limit=10`,
			fetchImpl,
			recordErr,
		);
		const evs = Array.isArray(raw) ? raw : [];
		for (const ev of evs) {
			const rec = ev as Record<string, unknown>;
			const markets = Array.isArray(rec.markets) ? rec.markets : [];
			for (const mkt of markets) {
				const m = mkt as Record<string, unknown>;
				const spec = parseCryptoAboveTitle(String(m.question ?? ""));
				if (!spec) continue;
				const endMs = Date.parse(String(m.endDate ?? rec.endDate ?? ""));
				if (!Number.isFinite(endMs) || endMs <= nowMs + 600_000) continue;
				const outcomes = parseJsonStringArray(m.outcomes);
				if (
					outcomes.length < 2 ||
					outcomes[0]?.trim().toLowerCase() !== "yes"
				) {
					continue;
				}
				const prices = parseJsonStringArray(m.outcomePrices).map(Number);
				const bestBid = Number(m.bestBid);
				const bestAsk = Number(m.bestAsk);
				const polyMid =
					Number.isFinite(bestBid) &&
					Number.isFinite(bestAsk) &&
					bestBid > 0 &&
					bestAsk < 1 &&
					bestAsk > bestBid
						? 0.5 * (bestBid + bestAsk)
						: (prices[0] ?? Number.NaN);
				if (!Number.isFinite(polyMid) || polyMid <= 0.01 || polyMid >= 0.99) {
					continue;
				}
				const ccy: "BTC" | "ETH" = spec.symbol === "BTCUSDT" ? "BTC" : "ETH";
				const tPoly = (endMs - nowMs) / (365 * DAY_MS);
				const candidates = fitted
					.filter((f) => {
						if (f.currency !== ccy) return false;
						const ratio = f.tYears / tPoly;
						return ratio >= 1 / 1.5 && ratio <= 1.5;
					})
					.sort(
						(a, b) =>
							Math.abs(a.expiryMs - endMs) - Math.abs(b.expiryMs - endMs),
					);
				const match = candidates[0];
				if (!match) continue;
				const est = evaluateCryptoDistributionFairValue(
					{
						contractKind: "digital_above",
						direction: spec.direction,
						strike: spec.strike,
						spot: match.forward,
						spotObservedAtMs: nowMs,
						sigmaShortAnn: 0.5,
						sigmaObservedAtMs: nowMs,
						expiryAtMs: endMs,
						asOfMs: nowMs,
						diurnalVarianceMultiplier: 1,
						sviSlice: {
							...match.svi,
							forward: match.forward,
							tYears: match.tYears,
							observedAtMs: nowMs,
						},
					},
					{
						...cryptoDistributionFairValueModel.defaultParams,
						maxSpotAgeMs: 60_000,
						maxSigmaAgeMs: 60_000,
						maxSviAgeMs: 60_000,
					},
				);
				if (!est.ok) continue;
				matchedStrikes += 1;
				sumAbsErr += Math.abs(est.pStar - polyMid);
			}
		}
	}

	return {
		mode: "crypto-deribit-svi-live",
		verdict: "UNPROVEN",
		fittedExpiries: fitted.length,
		matchedStrikes,
		durrlemanPassRate: fitted.length > 0 ? r4(sumPass / fitted.length) : null,
		sviFitRmseVol: fitted.length > 0 ? r4(sumRmseVol / fitted.length) : null,
		maeVsPolyMid: matchedStrikes > 0 ? r4(sumAbsErr / matchedStrikes) : null,
		httpErrors,
		note: "Live cross-sectional Deribit bid/ask inverse Black-76 SVI diagnostic only; UNPROVEN for edge until settled event-clustered holdout.",
	};
}

// ---------------------------------------------------------------------------
// Weather METAR + causal Open-Meteo previous_day1 OOS runner
// ---------------------------------------------------------------------------

const VERIFIED_ICAO_TIMEZONES: Readonly<Record<string, string>> = {
	CYYZ: "America/Toronto",
	EDDM: "Europe/Berlin",
	EFHK: "Europe/Helsinki",
	EGLC: "Europe/London",
	EGLL: "Europe/London",
	EHAM: "Europe/Amsterdam",
	EPWA: "Europe/Warsaw",
	FACT: "Africa/Johannesburg",
	KATL: "America/New_York",
	KAUS: "America/Chicago",
	KBOS: "America/New_York",
	KDAL: "America/Chicago",
	KDEN: "America/Denver",
	KDFW: "America/Chicago",
	KDTW: "America/Detroit",
	KHOU: "America/Chicago",
	KLAS: "America/Los_Angeles",
	KLAX: "America/Los_Angeles",
	KLGA: "America/New_York",
	KMCO: "America/New_York",
	KMEM: "America/Chicago",
	KMIA: "America/New_York",
	KMSP: "America/Chicago",
	KNYC: "America/New_York",
	KORD: "America/Chicago",
	KPHL: "America/New_York",
	KPHX: "America/Phoenix",
	KSEA: "America/Los_Angeles",
	KSFO: "America/Los_Angeles",
	KSLC: "America/Denver",
	LEMD: "Europe/Madrid",
	LFPB: "Europe/Paris",
	LIMC: "Europe/Rome",
	LLBG: "Asia/Jerusalem",
	LTAC: "Europe/Istanbul",
	LTFM: "Europe/Istanbul",
	MMMX: "America/Mexico_City",
	MPMG: "America/Panama",
	NZWN: "Pacific/Auckland",
	OEJN: "Asia/Riyadh",
	OPKC: "Asia/Karachi",
	RCSS: "Asia/Taipei",
	RJTT: "Asia/Tokyo",
	RKPK: "Asia/Seoul",
	RKSI: "Asia/Seoul",
	RPLL: "Asia/Manila",
	SAEZ: "America/Argentina/Buenos_Aires",
	SBGR: "America/Sao_Paulo",
	UUWW: "Europe/Moscow",
	VHHH: "Asia/Hong_Kong",
	VILK: "Asia/Kolkata",
	WMKK: "Asia/Kuala_Lumpur",
	WSSS: "Asia/Singapore",
	ZBAA: "Asia/Shanghai",
	ZGGG: "Asia/Shanghai",
	ZGSZ: "Asia/Shanghai",
	ZHHH: "Asia/Shanghai",
	ZSPD: "Asia/Shanghai",
	ZSQD: "Asia/Shanghai",
	ZUCK: "Asia/Shanghai",
	ZUUU: "Asia/Shanghai",
};

const TZ_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getLocalParts(
	utcMs: number,
	timeZone: string,
): {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
} | null {
	try {
		let fmt = TZ_FORMATTER_CACHE.get(timeZone);
		if (!fmt) {
			fmt = new Intl.DateTimeFormat("en-CA", {
				timeZone,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			});
			TZ_FORMATTER_CACHE.set(timeZone, fmt);
		}
		const values: Record<string, number> = {};
		for (const part of fmt.formatToParts(new Date(utcMs))) {
			if (part.type !== "literal") values[part.type] = Number(part.value);
		}
		const year = values.year;
		const month = values.month;
		const day = values.day;
		const hour = values.hour === 24 ? 0 : values.hour;
		const minute = values.minute;
		const second = values.second;
		if (
			year === undefined ||
			month === undefined ||
			day === undefined ||
			hour === undefined ||
			minute === undefined ||
			second === undefined
		) {
			return null;
		}
		return { year, month, day, hour, minute, second };
	} catch {
		return null;
	}
}

function getStationUtcOffsetMin(icao: string, utcMs: number): number | null {
	const tz = VERIFIED_ICAO_TIMEZONES[icao];
	if (!tz) return null;
	const secMs = Math.floor(utcMs / 1000) * 1000;
	const parts = getLocalParts(secMs, tz);
	if (!parts) return null;
	const asUtc = Date.UTC(
		parts.year,
		parts.month - 1,
		parts.day,
		parts.hour,
		parts.minute,
		parts.second,
	);
	const offset = Math.round((asUtc - secMs) / 60_000);
	if (!Number.isInteger(offset) || offset < -720 || offset > 840) return null;
	return offset === 0 ? 0 : offset;
}

function resolveLocalMidnightUtcMs(
	year: number,
	month: number,
	day: number,
	timeZone: string,
): number | null {
	const target = Date.UTC(year, month - 1, day, 0, 0, 0);
	let cand = target;
	for (let i = 0; i < 3; i += 1) {
		const p = getLocalParts(cand, timeZone);
		if (!p) return null;
		const asUtc = Date.UTC(
			p.year,
			p.month - 1,
			p.day,
			p.hour,
			p.minute,
			p.second,
		);
		const step = target - (asUtc - cand);
		if (step === cand) break;
		cand = step;
	}
	return cand;
}

function parseWeatherDayWindowFromUrl(resSrc: string): {
	readonly icao: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly localDateStr: string;
	readonly timeZone: string;
} | null {
	let parsed: URL;
	try {
		parsed = new URL(resSrc.trim());
	} catch {
		return null;
	}
	const host = parsed.hostname.toLowerCase();
	if (
		parsed.protocol !== "https:" ||
		(host !== "aviationweather.gov" && host !== "www.aviationweather.gov") ||
		parsed.pathname !== "/api/data/metar"
	) {
		return null;
	}
	const icao = (parsed.searchParams.get("ids") ?? "").trim().toUpperCase();
	const timeZone = VERIFIED_ICAO_TIMEZONES[icao];
	if (!timeZone) return null;
	const dateParam = parsed.searchParams.get("date") ?? "";
	const resDateMs = Date.parse(dateParam);
	if (!Number.isFinite(resDateMs)) return null;
	const dayEndUtcMs = resDateMs - 3 * HOUR_MS;
	const endParts = getLocalParts(dayEndUtcMs, timeZone);
	if (!endParts) return null;
	const prevCivil = new Date(
		Date.UTC(endParts.year, endParts.month - 1, endParts.day - 1),
	);
	const y = prevCivil.getUTCFullYear();
	const m = prevCivil.getUTCMonth() + 1;
	const d = prevCivil.getUTCDate();
	const dayStartUtcMs = resolveLocalMidnightUtcMs(y, m, d, timeZone);
	if (dayStartUtcMs === null) return null;
	const localDateStr = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
	return { icao, dayStartUtcMs, dayEndUtcMs, localDateStr, timeZone };
}

interface WeatherBracketBounds {
	readonly unit: "C" | "F";
	readonly minInclusive: number | null;
	readonly maxInclusive: number | null;
}

const W_BETWEEN_RE =
	/\bbetween\s+(-?\d+)(?:\s*°?\s*([CF]))?\s+and\s+(-?\d+)\s*°?\s*([CF])\b/i;
const W_TO_RANGE_RE =
	/(-?\d+)(?:\s*°?\s*([CF]))?\s*(?:to|-)\s*(-?\d+)\s*°?\s*([CF])\b/i;
const W_STRICT_BELOW_RE = /\b(?:below|under)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const W_INC_BELOW_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:below|less|lower))\b/i;
const W_STRICT_ABOVE_RE = /\b(?:above|over)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const W_INC_ABOVE_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:higher|above|more)|\+)/i;
const W_EXACT_RE =
	/^\s*(-?\d+)\s*°?\s*([CF])\s*$|(?:\bbe\s+)(-?\d+)\s*°?\s*([CF])\b/i;

function parseWeatherBracket(raw: string): WeatherBracketBounds | null {
	const text = raw.replace(/[−–—]/g, "-").trim();
	if (!text) return null;
	const between = W_BETWEEN_RE.exec(text);
	if (between) {
		const lo = Number(between[1]);
		const hi = Number(between[3]);
		const u1 = between[2]?.toUpperCase();
		const u2 = between[4]?.toUpperCase() as "C" | "F";
		if (u1 && u1 !== u2) return null;
		return lo <= hi ? { unit: u2, minInclusive: lo, maxInclusive: hi } : null;
	}
	const range = W_TO_RANGE_RE.exec(text);
	if (range) {
		const lo = Number(range[1]);
		const hi = Number(range[3]);
		const u1 = range[2]?.toUpperCase();
		const u2 = range[4]?.toUpperCase() as "C" | "F";
		if (u1 && u1 !== u2) return null;
		return lo <= hi ? { unit: u2, minInclusive: lo, maxInclusive: hi } : null;
	}
	const sBelow = W_STRICT_BELOW_RE.exec(text);
	if (sBelow) {
		return {
			unit: sBelow[2]?.toUpperCase() as "C" | "F",
			minInclusive: null,
			maxInclusive: Number(sBelow[1]) - 1,
		};
	}
	const iBelow = W_INC_BELOW_RE.exec(text);
	if (iBelow) {
		return {
			unit: iBelow[2]?.toUpperCase() as "C" | "F",
			minInclusive: null,
			maxInclusive: Number(iBelow[1]),
		};
	}
	const iAbove = W_INC_ABOVE_RE.exec(text);
	if (iAbove) {
		return {
			unit: iAbove[2]?.toUpperCase() as "C" | "F",
			minInclusive: Number(iAbove[1]),
			maxInclusive: null,
		};
	}
	const sAbove = W_STRICT_ABOVE_RE.exec(text);
	if (sAbove) {
		return {
			unit: sAbove[2]?.toUpperCase() as "C" | "F",
			minInclusive: Number(sAbove[1]) + 1,
			maxInclusive: null,
		};
	}
	const exact = W_EXACT_RE.exec(text);
	if (exact) {
		const v = Number(exact[1] ?? exact[3]);
		const u = (exact[2] ?? exact[4])?.toUpperCase() as "C" | "F" | undefined;
		if (!Number.isFinite(v) || !u) return null;
		return { unit: u, minInclusive: v, maxInclusive: v };
	}
	return null;
}

interface ParsedMetarObs {
	readonly obsAtMs: number;
	readonly tempC: number;
	readonly isSpeci: boolean;
}

function parseIemCsvRows(csv: string): ParsedMetarObs[] {
	const lines = csv.split(/\r?\n/);
	const out: ParsedMetarObs[] = [];
	for (let i = 1; i < lines.length; i += 1) {
		const line = lines[i]?.trim();
		if (!line || line.startsWith("#")) continue;
		const c1 = line.indexOf(",");
		const c2 = c1 < 0 ? -1 : line.indexOf(",", c1 + 1);
		const c3 = c2 < 0 ? -1 : line.indexOf(",", c2 + 1);
		if (c1 < 0 || c2 < 0 || c3 < 0) continue;
		const validStr = line.slice(c1 + 1, c2).trim();
		const tmpcStr = line.slice(c2 + 1, c3).trim();
		const rawOb = line.slice(c3 + 1).trim();
		const obsAtMs = Date.parse(`${validStr.replace(" ", "T")}Z`);
		const tempC = Number(tmpcStr);
		if (
			!Number.isFinite(obsAtMs) ||
			obsAtMs <= 0 ||
			!tmpcStr ||
			tmpcStr === "M" ||
			!Number.isFinite(tempC)
		) {
			continue;
		}
		const isSpeci = /^\s*SPECI\b/i.test(rawOb);
		out.push({ obsAtMs, tempC, isSpeci });
	}
	return out;
}

function filterRoutineCadence(
	obs: readonly ParsedMetarObs[],
): ParsedMetarObs[] {
	const nonSpeci = obs.filter((o) => !o.isSpeci);
	if (nonSpeci.length < 10) return nonSpeci;
	const minCounts = new Map<number, number>();
	for (const o of nonSpeci) {
		const m = new Date(o.obsAtMs).getUTCMinutes();
		minCounts.set(m, (minCounts.get(m) ?? 0) + 1);
	}
	const routineMins = new Set<number>();
	for (const [m, c] of minCounts) {
		if (c / nonSpeci.length >= 0.1) routineMins.add(m);
	}
	if (routineMins.size === 0) return nonSpeci;
	return nonSpeci.filter((o) =>
		routineMins.has(new Date(o.obsAtMs).getUTCMinutes()),
	);
}

function causalObservedHighWhole(
	obsList: readonly ParsedMetarObs[],
	unit: "C" | "F",
): number | null {
	const byTs = new Map<number, number>();
	for (const o of obsList) {
		if (o.isSpeci) continue;
		const t = Math.round(o.tempC * 10);
		const prev = byTs.get(o.obsAtMs);
		if (prev === undefined || t < prev) byTs.set(o.obsAtMs, t);
	}
	const sorted = [...byTs.entries()].sort((a, b) => a[0] - b[0]);
	if (sorted.length === 0) return null;
	let hasAccepted = false;
	let high = 0;
	let pending: number | null = null;
	for (const [, t] of sorted) {
		if (pending !== null) {
			if (t >= pending - GLITCH_JUMP_TENTHS_C) {
				if (!hasAccepted || pending > high) high = pending;
				hasAccepted = true;
			}
			pending = null;
		}
		if (!hasAccepted || t <= high + GLITCH_JUMP_TENTHS_C) {
			if (!hasAccepted || t > high) high = t;
			hasAccepted = true;
		} else {
			pending = t;
		}
	}
	if (!hasAccepted) return null;
	return unit === "C"
		? Math.floor((high + 5) / 10)
		: Math.floor((high * 9 + 1600 + 25) / 50);
}

function bracketDistanceToTemp(b: WeatherBracketBounds, temp: number): number {
	if (
		(b.minInclusive === null || temp >= b.minInclusive) &&
		(b.maxInclusive === null || temp <= b.maxInclusive)
	) {
		return 0;
	}
	if (b.minInclusive !== null && temp < b.minInclusive) {
		return b.minInclusive - temp;
	}
	if (b.maxInclusive !== null && temp > b.maxInclusive) {
		return temp - b.maxInclusive;
	}
	return 999;
}

export async function runWeatherLiveOos(
	maxEvents: number,
	deps: { readonly fetchImpl?: typeof fetch; readonly nowMs?: number } = {},
): Promise<{
	readonly mode: "weather-live-oos";
	readonly scannedEvents: number;
	readonly matchedEvents: number;
	readonly matchedMarkets: number;
	readonly uniqueStations: number;
	readonly httpErrors: number;
	readonly errorsBySource: Readonly<Record<string, number>>;
	readonly priceTiers: PriceTierCounts;
	readonly summaries: readonly CompactCalibrationSummary[];
}> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowMs = deps.nowMs ?? Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	const errorsBySource: Record<string, number> = {
		gamma: 0,
		awc: 0,
		iem: 0,
		openMeteo: 0,
		dataApi: 0,
	};
	let httpErrors = 0;
	const recordSourceErr = (src: keyof typeof errorsBySource) => () => {
		httpErrors += 1;
		errorsBySource[src] = (errorsBySource[src] ?? 0) + 1;
	};
	const priceTiers: PriceTierCounts = {
		bucket300: 0,
		nobucket24h: 0,
		interval1m: 0,
		empty: 0,
	};

	interface ParsedWeatherEvent {
		readonly eventId: string;
		readonly icao: string;
		readonly timeZone: string;
		readonly localDateStr: string;
		readonly dayStartUtcMs: number;
		readonly dayEndUtcMs: number;
		readonly unit: "C" | "F";
		readonly brackets: Array<{
			readonly marketId: string;
			readonly yesTokenId: string;
			readonly bounds: WeatherBracketBounds;
			readonly outcome: 0 | 1;
			readonly feeDescriptor: VenueFeeDescriptor;
		}>;
	}

	const weatherEvents: ParsedWeatherEvent[] = [];
	const seenEventIds = new Set<string>();
	let scannedEvents = 0;
	for (let page = 0; page < 35 && weatherEvents.length < maxEvents; page += 1) {
		const offset = page * 50;
		const url =
			`${GAMMA_API}/events?closed=true&tag_slug=weather&limit=50` +
			`&offset=${offset}&order=closedTime&ascending=false`;
		const raw = await fetchJsonWithRetry(
			url,
			fetchImpl,
			recordSourceErr("gamma"),
		);
		const arr = Array.isArray(raw) ? raw : [];
		if (arr.length === 0) break;
		for (const item of arr) {
			if (weatherEvents.length >= maxEvents) break;
			const ev = item as Record<string, unknown>;
			const eventId = String(ev.id ?? "");
			const title = String(ev.title ?? "");
			if (
				!eventId ||
				seenEventIds.has(eventId) ||
				!/highest temperature/i.test(title)
			) {
				continue;
			}
			seenEventIds.add(eventId);
			scannedEvents += 1;
			const markets = Array.isArray(ev.markets) ? ev.markets : [];
			if (markets.length < 5) continue;
			const resSrc =
				String(ev.resolutionSource ?? "").trim() ||
				String(
					markets
						.map((m) => (m as Record<string, unknown>).resolutionSource)
						.find((v) => typeof v === "string" && v.trim().length > 0) ?? "",
				).trim();
			const dayWin = parseWeatherDayWindowFromUrl(resSrc);
			if (!dayWin) continue;
			if (dayWin.dayEndUtcMs > nowMs - 3_600_000) continue;

			const brackets: ParsedWeatherEvent["brackets"] = [];
			let unit: "C" | "F" | null = null;
			let valid = true;
			let winners = 0;
			for (const mkt of markets) {
				const m = mkt as Record<string, unknown>;
				const marketId = String(m.conditionId ?? m.id ?? "");
				const bTitle = String(m.groupItemTitle ?? m.question ?? "");
				const bounds = parseWeatherBracket(bTitle);
				const outcomes = parseJsonStringArray(m.outcomes);
				const tokens = parseJsonStringArray(m.clobTokenIds);
				const prices = parseJsonStringArray(m.outcomePrices).map(Number);
				if (
					!marketId ||
					!bounds ||
					tokens.length !== 2 ||
					prices.length !== 2 ||
					outcomes.length < 2 ||
					outcomes[0]?.trim().toLowerCase() !== "yes"
				) {
					valid = false;
					break;
				}
				const p0 = prices[0] ?? 0.5;
				const p1 = prices[1] ?? 0.5;
				if (!(p0 >= 0.99 && p1 <= 0.01) && !(p1 >= 0.99 && p0 <= 0.01)) {
					valid = false;
					break;
				}
				const outcome: 0 | 1 = p0 >= 0.99 ? 1 : 0;
				if (outcome === 1) winners += 1;
				if (unit === null) unit = bounds.unit;
				else if (unit !== bounds.unit) {
					valid = false;
					break;
				}
				brackets.push({
					marketId,
					yesTokenId: tokens[0] as string,
					bounds,
					outcome,
					feeDescriptor: parseFeeDescriptor(m.feeSchedule),
				});
			}
			if (!valid || !unit || winners !== 1) continue;
			weatherEvents.push({
				eventId,
				icao: dayWin.icao,
				timeZone: dayWin.timeZone,
				localDateStr: dayWin.localDateStr,
				dayStartUtcMs: dayWin.dayStartUtcMs,
				dayEndUtcMs: dayWin.dayEndUtcMs,
				unit,
				brackets,
			});
		}
		if (arr.length < 50) break;
	}

	const stationRanges = new Map<
		string,
		{
			minMs: number;
			maxMs: number;
			timeZone: string;
			startDate: string;
			endDate: string;
		}
	>();
	for (const we of weatherEvents) {
		const prev = stationRanges.get(we.icao);
		if (!prev) {
			stationRanges.set(we.icao, {
				minMs: we.dayStartUtcMs,
				maxMs: we.dayEndUtcMs,
				timeZone: we.timeZone,
				startDate: we.localDateStr,
				endDate: we.localDateStr,
			});
		} else {
			if (we.dayStartUtcMs < prev.minMs) prev.minMs = we.dayStartUtcMs;
			if (we.dayEndUtcMs > prev.maxMs) prev.maxMs = we.dayEndUtcMs;
			if (we.localDateStr < prev.startDate) prev.startDate = we.localDateStr;
			if (we.localDateStr > prev.endDate) prev.endDate = we.localDateStr;
		}
	}
	const uniqueIcaos = [...stationRanges.keys()].sort();

	// Fetch station lat/lon from AWC stationinfo in chunks of 30.
	const coords = new Map<string, { lat: number; lon: number }>();
	for (let i = 0; i < uniqueIcaos.length; i += 30) {
		const chunk = uniqueIcaos.slice(i, i + 30);
		const raw = await fetchJsonWithRetry(
			`${AWC_STATION_API}?ids=${encodeURIComponent(chunk.join(","))}&format=json`,
			fetchImpl,
			recordSourceErr("awc"),
		);
		const list = Array.isArray(raw) ? raw : [];
		for (const row of list) {
			const rec = row as Record<string, unknown>;
			const id = String(rec.icaoId ?? rec.id ?? "").toUpperCase();
			const lat = Number(rec.lat);
			const lon = Number(rec.lon);
			if (id && Number.isFinite(lat) && Number.isFinite(lon)) {
				coords.set(id, { lat, lon });
			}
		}
	}

	// Fetch IEM ASOS METAR histories sequentially with pacing/backoff to avoid resets;
	// fallback to aviationweather.gov JSON METAR (~15d history) if IEM fails.
	const metarByIcao = new Map<string, ParsedMetarObs[]>();
	await mapLimit(uniqueIcaos, 1, async (icao, idx) => {
		const range = stationRanges.get(icao);
		if (!range) return;
		if (idx > 0) await sleep(350);
		const isUs = /^K[A-Z]{3}$/.test(icao);
		const stn = isUs ? icao.slice(1) : icao;
		const start = new Date(range.minMs - DAY_MS);
		const end = new Date(range.maxMs + 2 * DAY_MS);
		const reportTypes = isUs
			? "&report_type=3"
			: "&report_type=3&report_type=4";
		const url =
			`${IEM_BASE}?station=${encodeURIComponent(stn)}&data=tmpc,metar` +
			`&year1=${start.getUTCFullYear()}&month1=${start.getUTCMonth() + 1}&day1=${start.getUTCDate()}` +
			`&year2=${end.getUTCFullYear()}&month2=${end.getUTCMonth() + 1}&day2=${end.getUTCDate()}` +
			`&tz=Etc%2FUTC&format=onlycomma&latlon=no&elev=no&missing=M&trace=T&direct=no${reportTypes}`;
		const csv = await fetchTextWithRetry(
			url,
			fetchImpl,
			recordSourceErr("iem"),
			25_000,
			3,
		);
		if (csv) {
			const parsed = parseIemCsvRows(csv);
			if (parsed.length > 0) {
				metarByIcao.set(icao, isUs ? parsed : filterRoutineCadence(parsed));
				return;
			}
		}
		const hours = Math.min(
			360,
			Math.max(48, Math.ceil((nowMs - range.minMs) / HOUR_MS) + 24),
		);
		const awcRaw = await fetchJsonWithRetry(
			`https://aviationweather.gov/api/data/metar?ids=${encodeURIComponent(icao)}&format=json&hours=${hours}`,
			fetchImpl,
			recordSourceErr("awc"),
			20_000,
		);
		if (Array.isArray(awcRaw)) {
			const fb: ParsedMetarObs[] = [];
			for (const row of awcRaw) {
				if (!row || typeof row !== "object") continue;
				const rec = row as Record<string, unknown>;
				const obsTime = rec.obsTime;
				const temp = rec.temp;
				const rawOb = String(rec.rawOb ?? "");
				const metarType = String(rec.metarType ?? "");
				if (
					typeof obsTime !== "number" ||
					!Number.isFinite(obsTime) ||
					typeof temp !== "number" ||
					!Number.isFinite(temp)
				) {
					continue;
				}
				const isSpeci =
					metarType.trim().toUpperCase() === "SPECI" ||
					/^\s*SPECI\b/i.test(rawOb);
				fb.push({ obsAtMs: obsTime * 1000, tempC: temp, isSpeci });
			}
			if (fb.length > 0) {
				metarByIcao.set(icao, isUs ? fb : filterRoutineCadence(fb));
			}
		}
	});

	// Fetch Open-Meteo strictly causal previous_day1 hourly forecasts (concurrency 2, paced).
	const forecastDailyMaxC = new Map<string, Map<string, number>>();
	await mapLimit(uniqueIcaos, 2, async (icao) => {
		const range = stationRanges.get(icao);
		const ll = coords.get(icao);
		if (!range || !ll) return;
		await sleep(200);
		const url =
			`${OPEN_METEO_PREV_RUNS_API}?latitude=${ll.lat}&longitude=${ll.lon}` +
			`&start_date=${range.startDate}&end_date=${range.endDate}` +
			`&hourly=temperature_2m_previous_day1&timezone=${encodeURIComponent(range.timeZone)}`;
		const raw = (await fetchJsonWithRetry(
			url,
			fetchImpl,
			recordSourceErr("openMeteo"),
		)) as {
			hourly?: { time?: unknown[]; temperature_2m_previous_day1?: unknown[] };
		} | null;
		const times = Array.isArray(raw?.hourly?.time) ? raw.hourly.time : [];
		const temps = Array.isArray(raw?.hourly?.temperature_2m_previous_day1)
			? raw.hourly.temperature_2m_previous_day1
			: [];
		const byDate = new Map<string, number>();
		for (let i = 0; i < Math.min(times.length, temps.length); i += 1) {
			const ts = String(times[i] ?? "");
			const dateKey = ts.slice(0, 10);
			const rawTemp = temps[i];
			if (
				dateKey.length !== 10 ||
				typeof rawTemp !== "number" ||
				!Number.isFinite(rawTemp)
			) {
				continue;
			}
			const prev = byDate.get(dateKey);
			if (prev === undefined || rawTemp > prev) byDate.set(dateKey, rawTemp);
		}
		forecastDailyMaxC.set(icao, byDate);
	});

	interface SelectedWeatherBracket {
		event: ParsedWeatherEvent;
		bracket: ParsedWeatherEvent["brackets"][number];
		asOfMs: number;
		offsetMin: number;
		obsWindow: ParsedMetarObs[];
		metarReceiptAtMs: number;
		forecastHighNative: number | null;
	}

	const selectedBrackets: SelectedWeatherBracket[] = [];
	for (const we of weatherEvents) {
		const stationObs = metarByIcao.get(we.icao);
		if (!stationObs || stationObs.length === 0) continue;
		const asOfMs = we.dayStartUtcMs + 15 * HOUR_MS;
		const offsetMin = getStationUtcOffsetMin(we.icao, asOfMs);
		if (offsetMin === null) continue;
		const cutoffMs = asOfMs - 5 * 60_000;
		const obsWindow = stationObs.filter(
			(o) => o.obsAtMs >= we.dayStartUtcMs && o.obsAtMs <= cutoffMs,
		);
		if (obsWindow.length === 0) continue;
		const lastObs = obsWindow.reduce(
			(mx, o) => (o.obsAtMs > mx ? o.obsAtMs : mx),
			0,
		);
		if (asOfMs - lastObs > 4_200_000) continue;
		const highWhole = causalObservedHighWhole(obsWindow, we.unit);
		if (highWhole === null) continue;

		const fcC = forecastDailyMaxC.get(we.icao)?.get(we.localDateStr) ?? null;
		const fcNative =
			fcC !== null ? (we.unit === "C" ? fcC : (fcC * 9) / 5 + 32) : null;

		const sorted = [...we.brackets].sort(
			(a, b) =>
				bracketDistanceToTemp(a.bounds, highWhole) -
				bracketDistanceToTemp(b.bounds, highWhole),
		);
		for (const bracket of sorted.slice(0, 3)) {
			selectedBrackets.push({
				event: we,
				bracket,
				asOfMs,
				offsetMin,
				obsWindow,
				metarReceiptAtMs: lastObs + 180_000,
				forecastHighNative: fcNative,
			});
		}
	}

	const priced = await mapLimit(selectedBrackets, 8, async (item) => {
		const asOfSec = Math.floor(item.asOfMs / 1000);
		const pt = await fetchCausalMarketPrice(
			item.bracket.yesTokenId,
			asOfSec,
			nowSec,
			fetchImpl,
			recordSourceErr("dataApi"),
			priceTiers,
		);
		return { item, pt };
	});

	const metarOnlyObs: CalibrationObservation[] = [];
	const metarSynopticObs: CalibrationObservation[] = [];
	const matchedEventsSet = new Set<string>();

	for (const { item, pt } of priced) {
		if (!pt) continue;
		const baseState = {
			unit: item.event.unit,
			bracketMinInclusive: item.bracket.bounds.minInclusive,
			bracketMaxInclusive: item.bracket.bounds.maxInclusive,
			stationUtcOffsetMin: item.offsetMin,
			metarObs: item.obsWindow,
			metarReceiptAtMs: Math.min(item.asOfMs, item.metarReceiptAtMs),
			asOfMs: item.asOfMs,
		};
		const mOnly = evaluateWeatherMetarDistributionFairValue({
			...baseState,
			forecast: null,
		});
		if (!mOnly.ok) continue;
		matchedEventsSet.add(item.event.eventId);
		metarOnlyObs.push({
			eventId: item.event.eventId,
			marketId: item.bracket.marketId,
			eventEndMs: item.event.dayEndUtcMs,
			modelProb: mOnly.pStar,
			marketProb: pt.price,
			outcome: item.bracket.outcome,
			feeDescriptor: item.bracket.feeDescriptor,
		});

		if (item.forecastHighNative !== null) {
			const mSyn = evaluateWeatherMetarDistributionFairValue(
				{
					...baseState,
					forecast: {
						forecastHigh: item.forecastHighNative,
						forecastSigma: item.event.unit === "C" ? 1.5 : 2.7,
						issuedAtMs: item.event.dayStartUtcMs - 6 * HOUR_MS,
					},
				},
				{
					...weatherMetarDistributionFairValueModel.defaultParams,
					maxForecastAgeMs: 24 * HOUR_MS,
				},
			);
			if (mSyn.ok) {
				metarSynopticObs.push({
					eventId: item.event.eventId,
					marketId: item.bracket.marketId,
					eventEndMs: item.event.dayEndUtcMs,
					modelProb: mSyn.pStar,
					marketProb: pt.price,
					outcome: item.bracket.outcome,
					feeDescriptor: item.bracket.feeDescriptor,
				});
			}
		}
	}

	const notTested =
		"pre-morning entries, NWP ensemble spread, live L2 queue fills, SPECI timing";
	return {
		mode: "weather-live-oos",
		scannedEvents,
		matchedEvents: matchedEventsSet.size,
		matchedMarkets: metarOnlyObs.length,
		uniqueStations: uniqueIcaos.length,
		httpErrors,
		errorsBySource,
		priceTiers,
		summaries: [
			compactReport(
				evaluateFairValueCalibration(metarOnlyObs, {
					modelId: weatherMetarDistributionFairValueModel.modelId,
					modelSemver: weatherMetarDistributionFairValueModel.modelSemver,
					testedScope: "Gamma weather 15:00 local IEM METAR-only mixture",
					notTested,
					trialCount: 2,
					minEvents: 100,
				}),
				evaluateNetOfFeeCalibration(metarOnlyObs),
				"metar_only",
			),
			compactReport(
				evaluateFairValueCalibration(metarSynopticObs, {
					modelId: weatherMetarDistributionFairValueModel.modelId,
					modelSemver: weatherMetarDistributionFairValueModel.modelSemver,
					testedScope:
						"Gamma weather 15:00 local IEM METAR + Open-Meteo prev_day1",
					notTested,
					trialCount: 2,
					minEvents: 100,
				}),
				evaluateNetOfFeeCalibration(metarSynopticObs),
				"metar_synoptic_prev_day1",
			),
		],
	};
}

// ---------------------------------------------------------------------------
// CLI argument parsing & entrypoint
// ---------------------------------------------------------------------------

export function parseArgs(argv: readonly string[]): EvaluateCliArgs {
	let mode: EvaluateCliMode = "fixture";
	let maxEvents = 460;
	let eventsPerVertical = 600;
	let outFile: string | null = null;
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--mode") {
			const val = argv[i + 1];
			if (
				val !== "fixture" &&
				val !== "crypto-live-oos" &&
				val !== "crypto-deribit-svi-live" &&
				val !== "weather-live-oos"
			) {
				throw new Error(`invalid --mode: ${String(val)}`);
			}
			mode = val;
			i += 1;
		} else if (flag === "--max-events") {
			maxEvents = Math.max(5, Math.min(600, Number(argv[i + 1]) || 460));
			i += 1;
		} else if (flag === "--events-per-vertical") {
			eventsPerVertical = Math.max(
				40,
				Math.min(800, Number(argv[i + 1]) || 600),
			);
			i += 1;
		} else if (flag === "--out") {
			outFile = argv[i + 1] ?? null;
			i += 1;
		}
	}
	return { mode, maxEvents, eventsPerVertical, outFile };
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
	const args = parseArgs(process.argv.slice(2));
	const payload =
		args.mode === "fixture"
			? runFixtureBenchmark(args.eventsPerVertical)
			: args.mode === "crypto-live-oos"
				? await runCryptoLiveOos(args.maxEvents)
				: args.mode === "crypto-deribit-svi-live"
					? await runCryptoDeribitSviLive()
					: await runWeatherLiveOos(args.maxEvents);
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
