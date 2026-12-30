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
 *     + Binance 5m RV & causal diurnal variance + historical PIT Deribit option
 *     trade SVI (variance-interpolated bracketing expiries) + Deribit DVOL
 *     diurnal SVI BL + DEV-calibrated RV+SVI log-odds/total-variance ensembles
 *     + adaptive Data API v2 causal lookup + net-of-fee cal.
 *   - `--mode crypto-barrier-oos`: paginated Gamma BTC/ETH one-touch barrier
 *     series (`10200`/`11297`/`10151`/`10152`) with causal Binance 5m high/low
 *     pre-touch exclusion + `one_touch_barrier` GBM+t3 / PIT Deribit SVI
 *     reflection / DEV-calibrated RV+SVI ensembles.
 *   - `--mode crypto-deribit-svi-live`: live Deribit bid/ask inverse Black-76
 *     raw SVI fit (bracketing variance interpolation + Binance USDT basis &
 *     diurnal seasonality) vs active Polymarket crypto digital-above mids.
 *   - `--mode weather-live-oos`: paginated Gamma weather daily-high events +
 *     IEM ASOS routine METAR + Open-Meteo causal `previous_day1` forecast (exact
 *     `issuedAtMs`) + adaptive Data API v2 causal price lookup.
 *   - `--mode sports-live-oos`: free 2026/27 football-data.co.uk 6-league
 *     European soccer Betfair/multi-book pre-closing & closing odds + HT score
 *     vs closed Gamma 3-way moneyline events (pregame & halftime checkpoints).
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
	aggregateKlinesToHourlyRv,
	applyBreedenLitzenbergerSkewAdjustment,
	assignChronologicalEventSplits,
	blendTotalVariance,
	bonferroniTThreshold,
	buildCausalDiurnalVarianceProfile,
	type CalibrationObservation,
	computeAnnualizedForwardCarry,
	computeCarryAnchoredForward,
	computeDiurnalVarianceFraction,
	computeDiurnalVarianceMultiplier,
	computeLogLoss,
	computeRealizedVolFromHourlyRv,
	cryptoDistributionFairValueModel,
	type DevLogOddsBlendFitResult,
	type DevScalarWeightFitResult,
	type DiurnalVarianceProfile,
	evaluateCryptoDistributionFairValue,
	evaluateFairValueCalibration,
	evaluateNegRiskParityFairValue,
	evaluateNetOfFeeCalibration,
	evaluateSportsGameStateFairValue,
	evaluateWeatherMetarDistributionFairValue,
	type FairValueCalibrationReport,
	fitDevLogOddsBlend,
	fitDevScalarWeightBlend,
	fitRawSviSlice,
	type HourlyRealizedVarianceBar,
	type HourlyVarianceSample,
	type NetOfFeeCalibrationReport,
	normCdf,
	oneTouchDriftedGbmProb,
	oneTouchStudentT3ScaleMixtureProb,
	type PairedEnsembleObservation,
	type SharpSportsBookQuote,
	type SviFitPoint,
	type SviSliceParams,
	sportsGameStateFairValueModel,
	studentT3Cdf,
	sviVertexMinVariance,
	type VenueFeeDescriptor,
	weatherMetarDistributionFairValueModel,
} from "../../app/src/features/fair-value";

export const MAX_RESULT_BYTES = 13_500;

const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const BINANCE_FAPI = "https://fapi.binance.com";
const DERIBIT_API = "https://www.deribit.com/api/v2/public";
const DERIBIT_HISTORY_API = "https://history.deribit.com/api/v2/public";
const FOOTBALL_DATA_BASE = "https://www.football-data.co.uk/mmz4281/2627";
const AWC_STATION_API = "https://aviationweather.gov/api/data/stationinfo";
const IEM_BASE = "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py";
const OPEN_METEO_PREV_RUNS_API =
	"https://previous-runs-api.open-meteo.com/v1/forecast";

const BTC_DAILY_SERIES_ID = 45;
const ETH_DAILY_SERIES_ID = 42;
const BTC_HOURLY_SERIES_ID = 11372;
const ETH_HOURLY_SERIES_ID = 11373;
const BTC_BARRIER_DAILY_SERIES_ID = 10200;
const ETH_BARRIER_DAILY_SERIES_ID = 11297;
const BTC_BARRIER_WEEKLY_SERIES_ID = 10151;
const ETH_BARRIER_WEEKLY_SERIES_ID = 10152;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const GLITCH_JUMP_TENTHS_C = 50;

const DEFAULT_FEE_DESC: VenueFeeDescriptor = Object.freeze({
	rate: 0.01,
	exponent: 1,
	takerOnly: true,
});

const DEFAULT_SPORTS_FEE_DESC: VenueFeeDescriptor = Object.freeze({
	rate: 0.05,
	exponent: 1,
	takerOnly: true,
});

export type EvaluateCliMode =
	| "fixture"
	| "crypto-live-oos"
	| "crypto-barrier-oos"
	| "crypto-deribit-svi-live"
	| "weather-live-oos"
	| "sports-live-oos";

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

interface CompactSplitSnapshot {
	readonly nEv: number;
	readonly nObs: number;
	readonly mBr: number | null;
	readonly mkBr: number | null;
	readonly brD: number | null;
	readonly mLL: number | null;
	readonly mkLL: number | null;
	readonly llD: number | null;
	readonly brT: number | null;
	readonly llT: number | null;
	readonly tNet: number | null;
	readonly mRef: number | null;
}

interface CompactDevFit {
	readonly wA: number;
	readonly temp?: number;
	readonly devEv: number;
	readonly devObs: number;
	readonly fbObs: number;
	readonly fb: boolean;
	readonly lA: number | null;
	readonly lB: number | null;
	readonly lBl: number | null;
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
	readonly val?: CompactSplitSnapshot;
	readonly devFit?: CompactDevFit;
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

const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const r4 = (v: number | null): number | null =>
	v === null || !Number.isFinite(v) ? null : Math.round(v * 10_000) / 10_000;

function compactLogOddsFit(fit: DevLogOddsBlendFitResult): CompactDevFit {
	return {
		wA: fit.weightA,
		temp: fit.temperature,
		devEv: fit.devEventsUsed,
		devObs: fit.devPairedObsUsed,
		fbObs: fit.fallbackObsCount,
		fb: fit.usedFallback,
		lA: r4(fit.devLossModelA),
		lB: r4(fit.devLossModelB),
		lBl: r4(fit.devLossBlended),
	};
}

function compactScalarFit(fit: DevScalarWeightFitResult): CompactDevFit {
	return {
		wA: fit.weightA,
		devEv: fit.devEventsUsed,
		devObs: fit.devPairedObsUsed,
		fbObs: fit.fallbackObsCount,
		fb: fit.usedFallback,
		lA: r4(fit.devLossWeight1),
		lB: r4(fit.devLossWeight0),
		lBl: r4(fit.devLossBlended),
	};
}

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
	extra?: { readonly includeVal?: boolean; readonly devFit?: CompactDevFit },
): CompactCalibrationSummary {
	const h = report.splits.HOLDOUT;
	const v = report.splits.VAL;
	return {
		modelId: report.modelId,
		modelSemver: report.modelSemver,
		...(variant ? { variant } : {}),
		verdict: report.verdict,
		overlapCount: report.overlapCount,
		trialCount: report.trialCount,
		tBonf: r3(report.tBonf),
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
		...(extra?.includeVal
			? {
					val: {
						nEv: v.nEvents,
						nObs: v.nObservations,
						mBr: r4(v.modelBrier),
						mkBr: r4(v.marketBrier),
						brD: r4(v.brierDelta),
						mLL: r4(v.modelLogLoss),
						mkLL: r4(v.marketLogLoss),
						llD: r4(v.logLossDelta),
						brT: r4(v.brierEventTStat),
						llT: r4(v.logLossEventTStat),
						tNet: netReport ? r4(netReport.splits.VAL.taker.meanNetPnl) : null,
						mRef: netReport
							? r4(netReport.splits.VAL.makerMidReference.meanNetPnl)
							: null,
					},
				}
			: {}),
		...(extra?.devFit ? { devFit: extra.devFit } : {}),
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

const DAILY_SHORT_DIGITAL_EXPIRY_RE =
	/^\s*(bitcoin|btc|ethereum|eth)\s+(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?\??\s*$/i;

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
		DAILY_DIGITAL_EXPIRY_RE.exec(clean) ??
		DAILY_SHORT_DIGITAL_EXPIRY_RE.exec(clean) ??
		HOURLY_DIGITAL_EXPIRY_RE.exec(clean);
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

const EXCLUDED_NON_BARRIER_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|outperform|vs\.?|up or down|updown|5m|15m|5-minute|15-minute|between|dominance|market\s+cap|fdv|etf|gas\s+fees?|green\s+days?|red\s+days?)\b|%/i;

const BARRIER_TITLE_RE =
	/\b(reach|hit|touch|pump\s+to|climb\s+to|rally\s+to|dip\s+to|dip\s+below|drop\s+to|drop\s+below|fall\s+to|fall\s+below|crash\s+to|plunge\s+to)\s+\$?(\d+(?:\.\d+)?)\s*([km])?\b/i;

const BARRIER_GROUP_RE = /([↑↓])\s*\$?(\d+(?:\.\d+)?)\s*([km])?/i;

const BARRIER_CONTEXT_RE =
	/\b(?:what\s+price\s+will|hit|reach|dip|touch|drop|fall|crash|plunge)\b/i;

export function parseCryptoBarrierTitle(
	title: string,
	groupItemTitle = "",
): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly barrier: number;
	readonly touchDir: "up" | "down";
} | null {
	const combined = `${title} ${groupItemTitle}`;
	if (EXCLUDED_NON_BARRIER_RE.test(combined)) return null;
	const cleanTitle = title.replace(/,/g, "");
	const cleanGroup = groupItemTitle.replace(/,/g, "");
	const hasBtc = /\b(?:bitcoin|btc)\b/i.test(cleanTitle);
	const hasEth = /\b(?:ethereum|eth)\b/i.test(cleanTitle);
	if (hasBtc === hasEth) return null;
	const symbol: "BTCUSDT" | "ETHUSDT" = hasEth ? "ETHUSDT" : "BTCUSDT";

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
	return { symbol, barrier, touchDir };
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

// ---------------------------------------------------------------------------
// Resilient read-only HTTP & adaptive Data API v2 causal price lookup
// ---------------------------------------------------------------------------

interface DataApiPricePoint {
	readonly timestamp?: number;
	readonly price?: number;
}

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
				headers: { "User-Agent": "CogniPoly-FairValueEval/1.0" },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.ok) return { status: res.status, body: await res.json() };
			if (res.status === 451 || res.status === 403) {
				onError();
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
	timeoutMs = 15_000,
	maxAttempts = 3,
): Promise<unknown> {
	const res = await fetchJsonWithStatus(
		url,
		fetchImpl,
		onError,
		timeoutMs,
		maxAttempts,
	);
	return res.body;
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

async function fetchCausalWindowPrice(
	tokenId: string,
	minSec: number,
	maxSec: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<{ readonly timestamp: number; readonly price: number } | null> {
	const q1 = new URLSearchParams({
		token_id: tokenId,
		start: String(minSec),
		end: String(maxSec),
		bucket_seconds: "60",
	});
	const r1 = await fetchJsonWithRetry(
		`${DATA_API}/v2/prices-history?${q1.toString()}`,
		fetchImpl,
		onError,
	);
	const p1 = pickLatestCausalPoint(r1, minSec, maxSec);
	if (p1) return p1;

	const q2 = new URLSearchParams({
		token_id: tokenId,
		start: String(minSec),
		end: String(maxSec),
	});
	const r2 = await fetchJsonWithRetry(
		`${DATA_API}/v2/prices-history?${q2.toString()}`,
		fetchImpl,
		onError,
	);
	return pickLatestCausalPoint(r2, minSec, maxSec);
}

// ---------------------------------------------------------------------------
// Binance 5m klines (hourly RV + diurnal profile) & Deribit DVOL/PIT trades
// ---------------------------------------------------------------------------

interface KlineBar {
	readonly openMs: number;
	readonly closeMs: number;
	readonly high: number;
	readonly low: number;
	readonly close: number;
}

async function fetchBinance5mKlinesRange(
	symbol: "BTCUSDT" | "ETHUSDT",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<KlineBar[]> {
	const stepMs = 1000 * 5 * 60_000;
	const start = Math.floor(startMs);
	const end = Math.floor(endMs);
	const windows: Array<{ s: number; e: number }> = [];
	for (let cur = start; cur < end && windows.length < 260; cur += stepMs) {
		windows.push({ s: cur, e: Math.min(end, cur + stepMs - 1) });
	}
	const byClose = new Map<number, KlineBar>();
	await mapLimit(windows, 6, async (win) => {
		const url =
			`${BINANCE_API}/api/v3/klines?symbol=${symbol}&interval=5m` +
			`&startTime=${win.s}&endTime=${win.e}&limit=1000`;
		const raw = await fetchJsonWithRetry(url, fetchImpl, onError);
		const rows = Array.isArray(raw) ? raw : [];
		for (const item of rows) {
			if (!Array.isArray(item)) continue;
			const openMs = Number(item[0]);
			const highRaw = Number(item[2]);
			const lowRaw = Number(item[3]);
			const closeMs = Number(item[6]);
			const close = Number(item[4]);
			if (
				Number.isFinite(closeMs) &&
				Number.isFinite(close) &&
				close > 0 &&
				closeMs <= end
			) {
				byClose.set(closeMs, {
					openMs: Number.isFinite(openMs) ? openMs : closeMs - 5 * 60_000,
					closeMs,
					high: Number.isFinite(highRaw) && highRaw > 0 ? highRaw : close,
					low: Number.isFinite(lowRaw) && lowRaw > 0 ? lowRaw : close,
					close,
				});
			}
		}
	});
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

interface BinanceFundingRow {
	readonly tsMs: number;
	readonly rate: number;
	readonly rateAnn: number;
	readonly markPrice: number;
}

interface BinancePremiumBar {
	readonly openMs: number;
	readonly closeMs: number;
	readonly close: number;
}

interface DeribitFundingRow {
	readonly tsMs: number;
	readonly indexPrice: number;
	readonly interest1h: number;
	readonly interest8h: number;
}

interface DeribitHourlyBar {
	readonly openMs: number;
	readonly closeMs: number;
	readonly close: number;
}

type BinanceFapiStatus = "ok" | "geo_blocked" | "error" | "empty";

export function listDeribitQuarterlyFutures(
	currency: "BTC" | "ETH",
	startMs: number,
	endMs: number,
): Array<{ readonly instrumentName: string; readonly expiryMs: number }> {
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
		return [];
	}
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
			const fridayOffset = (lastDow - 5 + 7) % 7;
			const fridayDay = lastDay - fridayOffset;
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

async function fetchBinanceFundingRateRange(
	symbol: "BTCUSDT" | "ETHUSDT",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<{
	readonly rows: BinanceFundingRow[];
	readonly status: BinanceFapiStatus;
}> {
	let cur = Math.floor(startMs);
	const end = Math.floor(endMs);
	const byTs = new Map<number, { rate: number; markPrice: number }>();
	let sawError = false;
	for (let page = 0; page < 10 && cur < end; page += 1) {
		const url =
			`${BINANCE_FAPI}/fapi/v1/fundingRate?symbol=${symbol}` +
			`&startTime=${cur}&endTime=${end}&limit=1000`;
		const res = await fetchJsonWithStatus(url, fetchImpl, () => {
			sawError = true;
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
			const markPrice = Number(rec.markPrice);
			if (
				!Number.isFinite(tsMs) ||
				!Number.isFinite(rate) ||
				tsMs > end ||
				tsMs < Math.floor(startMs)
			) {
				continue;
			}
			byTs.set(tsMs, {
				rate,
				markPrice: Number.isFinite(markPrice) && markPrice > 0 ? markPrice : 0,
			});
			if (tsMs > maxTs) maxTs = tsMs;
		}
		if (res.body.length < 1000 || maxTs <= cur) break;
		cur = maxTs + 1;
	}
	const sorted = [...byTs.entries()].sort((a, b) => a[0] - b[0]);
	const rows: BinanceFundingRow[] = [];
	for (let i = 0; i < sorted.length; i += 1) {
		const [tsMs, val] = sorted[i] as [
			number,
			{ rate: number; markPrice: number },
		];
		const prevTs =
			i > 0 ? (sorted[i - 1]?.[0] ?? tsMs - 8 * HOUR_MS) : tsMs - 8 * HOUR_MS;
		const dtHours = Math.max(1, Math.min(24, (tsMs - prevTs) / HOUR_MS));
		const rateAnn = clampDrift(val.rate * (24 / dtHours) * 365, 2.0);
		rows.push({ tsMs, rate: val.rate, rateAnn, markPrice: val.markPrice });
	}
	return {
		rows,
		status: rows.length > 0 ? "ok" : sawError ? "error" : "empty",
	};
}

async function fetchBinancePremiumIndexRange(
	symbol: "BTCUSDT" | "ETHUSDT",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<{
	readonly bars: BinancePremiumBar[];
	readonly status: BinanceFapiStatus;
}> {
	const stepMs = 1500 * HOUR_MS;
	const start = Math.floor(startMs);
	const end = Math.floor(endMs);
	const windows: Array<{ s: number; e: number }> = [];
	for (let cur = start; cur < end && windows.length < 20; cur += stepMs) {
		windows.push({ s: cur, e: Math.min(end, cur + stepMs - 1) });
	}
	let geoBlocked = false;
	let sawError = false;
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
					sawError = true;
					onError();
				});
				if (res.status === 451 || res.status === 403) {
					geoBlocked = true;
					return;
				}
				const rows = Array.isArray(res.body) ? res.body : [];
				for (const item of rows) {
					if (!Array.isArray(item)) continue;
					const openMs = Number(item[0]);
					const close = Number(item[4]);
					const closeMs = Number(item[6]);
					if (
						!Number.isFinite(closeMs) ||
						!Number.isFinite(close) ||
						closeMs > end
					) {
						continue;
					}
					byClose.set(closeMs, {
						openMs: Number.isFinite(openMs) ? openMs : closeMs - HOUR_MS,
						closeMs,
						close,
					});
				}
			}),
		);
	}
	if (geoBlocked && byClose.size === 0) {
		return { bars: [], status: "geo_blocked" };
	}
	const bars = [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
	return {
		bars,
		status: bars.length > 0 ? "ok" : sawError ? "error" : "empty",
	};
}

async function fetchDeribitFundingRange(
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
	for (let cur = start; cur < end && chunks.length < 40; cur += chunkMs) {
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
		const rows = Array.isArray(raw?.result) ? raw.result : [];
		for (const item of rows) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const tsMs = Number(rec.timestamp);
			const indexPrice = Number(rec.index_price);
			const interest1h = Number(rec.interest_1h);
			const interest8h = Number(rec.interest_8h);
			if (
				!Number.isFinite(tsMs) ||
				!Number.isFinite(indexPrice) ||
				indexPrice <= 0 ||
				!Number.isFinite(interest8h) ||
				tsMs > end ||
				tsMs < start
			) {
				continue;
			}
			byTs.set(tsMs, {
				tsMs,
				indexPrice,
				interest1h: Number.isFinite(interest1h) ? interest1h : 0,
				interest8h,
			});
		}
	});
	return [...byTs.values()].sort((a, b) => a.tsMs - b.tsMs);
}

async function fetchDeribitTvHourlyRange(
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
	for (let cur = start; cur < end && chunks.length < 12; cur += chunkMs) {
		chunks.push({ s: cur, e: Math.min(end, cur + chunkMs) });
	}
	const byClose = new Map<number, DeribitHourlyBar>();
	await mapLimit(chunks, 2, async (chunk, idx) => {
		if (idx > 0) await sleep(80);
		const url =
			`${DERIBIT_API}/get_tradingview_chart_data?instrument_name=${instrumentName}` +
			`&start_timestamp=${chunk.s}&end_timestamp=${chunk.e}&resolution=60`;
		const raw = (await fetchJsonWithRetry(url, fetchImpl, onError)) as {
			result?: {
				status?: string;
				ticks?: unknown[];
				close?: unknown[];
			};
		} | null;
		const res = raw?.result;
		if (!res || res.status === "no_data") return;
		const ticks = Array.isArray(res.ticks) ? res.ticks : [];
		const closes = Array.isArray(res.close) ? res.close : [];
		const n = Math.min(ticks.length, closes.length);
		for (let i = 0; i < n; i += 1) {
			const openMs = Number(ticks[i]);
			const close = Number(closes[i]);
			if (!Number.isFinite(openMs) || !Number.isFinite(close) || close <= 0) {
				continue;
			}
			// Deribit TradingView ticks mark bar OPEN time; closeMs = openMs + 1h prevents future leaks.
			const closeMs = openMs + HOUR_MS;
			if (closeMs > end || closeMs < start) continue;
			byClose.set(closeMs, { openMs, closeMs, close });
		}
	});
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

interface FittedPitSviExpiry {
	readonly expiryMs: number;
	readonly tYears: number;
	readonly forward: number;
	readonly forwardCarry: number;
	readonly observedAtMs: number;
	readonly strikeCount: number;
	readonly svi: SviSliceParams;
	readonly sviForward: SviSliceParams | null;
}

interface DeribitHistTrade {
	readonly instrument_name?: unknown;
	readonly timestamp?: unknown;
	readonly iv?: unknown;
	readonly index_price?: unknown;
}

function collectDeribitTradesIntoMap(
	trades: readonly unknown[],
	minTsMs: number,
	asOfMs: number,
	byExpStrike: Map<
		number,
		Map<
			number,
			{ tsMs: number; strike: number; k: number; w: number; indexPrice: number }
		>
	>,
): number {
	let minSeenTs = Number.POSITIVE_INFINITY;
	for (const rawTrade of trades) {
		if (!rawTrade || typeof rawTrade !== "object") continue;
		const row = rawTrade as DeribitHistTrade;
		const tsMs = Number(row.timestamp);
		if (!Number.isFinite(tsMs) || tsMs > asOfMs || tsMs < minTsMs) continue;
		if (tsMs < minSeenTs) minSeenTs = tsMs;
		const name = String(row.instrument_name ?? "");
		const parts = name.split("-");
		if (parts.length !== 4 || (parts[3] !== "C" && parts[3] !== "P")) continue;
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
		const tYears = (expiryMs - asOfMs) / (365 * DAY_MS);
		if (!Number.isFinite(tYears) || tYears <= 0) continue;
		const strikeMap =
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
		const prev = strikeMap.get(strike);
		if (!prev || tsMs > prev.tsMs) {
			strikeMap.set(strike, {
				tsMs,
				strike,
				k,
				w: iv * iv * tYears,
				indexPrice,
			});
		}
		byExpStrike.set(expiryMs, strikeMap);
	}
	return minSeenTs;
}

function hasBracketingDensity(
	byExpStrike: Map<
		number,
		Map<
			number,
			{ tsMs: number; strike: number; k: number; w: number; indexPrice: number }
		>
	>,
	targetEndMs: number,
	upperWindowMs = 48 * HOUR_MS,
): boolean {
	let hasLower = false;
	let hasUpper = false;
	for (const [expMs, strikeMap] of byExpStrike.entries()) {
		if (strikeMap.size < 5) continue;
		if (expMs <= targetEndMs) hasLower = true;
		if (expMs >= targetEndMs && expMs <= targetEndMs + upperWindowMs) {
			hasUpper = true;
		}
	}
	return hasLower && hasUpper;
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
		const minSeenTs = collectDeribitTradesIntoMap(
			trades,
			minTsMs,
			asOfMs,
			byExpStrike,
		);
		if (
			raw?.result?.has_more !== true ||
			!Number.isFinite(minSeenTs) ||
			minSeenTs <= minTsMs ||
			hasBracketingDensity(byExpStrike, targetEndMs, upperWindowMs)
		) {
			break;
		}
		curEndMs = Math.floor(minSeenTs) - 1;
	}

	const fitted: FittedPitSviExpiry[] = [];
	for (const [expiryMs, strikeMap] of byExpStrike.entries()) {
		if (strikeMap.size < 5) continue;
		const tYears = (expiryMs - asOfMs) / (365 * DAY_MS);
		const pts: SviFitPoint[] = [];
		const ptsFwd: SviFitPoint[] = [];
		let minObsMs = Number.POSITIVE_INFINITY;
		let forwardSum = 0;
		for (const entry of strikeMap.values()) {
			pts.push({ k: entry.k, w: entry.w });
			if (datedCarryAnn !== null && Number.isFinite(datedCarryAnn)) {
				const fwdTrade = computeCarryAnchoredForward(
					entry.indexPrice,
					datedCarryAnn,
					tYears,
				);
				if (fwdTrade !== null && fwdTrade > 0) {
					const kFwd = Math.log(entry.strike / fwdTrade);
					if (Number.isFinite(kFwd) && Math.abs(kFwd) <= 0.6) {
						ptsFwd.push({ k: kFwd, w: entry.w });
					}
				}
			}
			if (entry.tsMs < minObsMs) minObsMs = entry.tsMs;
			forwardSum += entry.indexPrice;
		}
		const fit = fitRawSviSlice(pts, tYears);
		if (!fit || !Number.isFinite(minObsMs)) continue;
		const fitFwd = ptsFwd.length >= 5 ? fitRawSviSlice(ptsFwd, tYears) : null;
		fitted.push({
			expiryMs,
			tYears,
			forward: forwardSum / pts.length,
			forwardCarry:
				datedCarryAnn !== null && Number.isFinite(datedCarryAnn)
					? datedCarryAnn
					: 0,
			observedAtMs: minObsMs,
			strikeCount: pts.length,
			svi: fit.params,
			sviForward: fitFwd ? fitFwd.params : null,
		});
	}
	return fitted.sort((a, b) => a.expiryMs - b.expiryMs);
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
	while (cur < end && guards < 40) {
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
	readonly diurnalProfile: DiurnalVarianceProfile;
	readonly diurnalMult: number;
	readonly datedCarryAnn: number | null;
	readonly deribitFundingAnn: number | null;
	readonly deribitPerpBasis: number | null;
	readonly binanceFundingAnn: number | null;
	readonly binancePerpBasis: number | null;
	readonly fundingBlendAnn: number | null;
	readonly rnCarryAnn: number;
	readonly perpBasis: number;
	readonly forwardRn: number;
	readonly usdtUsdBasisBps: number | null;
}

type Slice5CarrySignal =
	| "rn_blend"
	| "rn_dated"
	| "rn_funding"
	| "perp_basis"
	| "funding_minus_dated";

interface CarryCoverageCounts {
	dated: number;
	dbFund: number;
	bnFund: number;
	dbBasis: number;
	bnBasis: number;
	fwdSvi: number;
	bnFapi: BinanceFapiStatus;
}

interface ForwardDiagnosticsSummary {
	readonly medDatedBps: number | null;
	readonly medDbFundBps: number | null;
	readonly medBnFundBps: number | null;
	readonly medBasisBps: number | null;
	readonly medUsdtBps: number | null;
	readonly vrpRatioDev: number;
	readonly fitV7: {
		readonly w: number;
		readonly sc: number;
		readonly t3: number;
		readonly lDev: number | null;
	};
	readonly fitV8: {
		readonly sig: Slice5CarrySignal;
		readonly b: number;
		readonly sk: number;
		readonly sv: number;
		readonly ad: boolean;
		readonly lA: number | null;
		readonly lB: number | null;
		readonly lDev: number | null;
		readonly aA: number | null;
		readonly aB: number | null;
	};
}

function medianOf(values: readonly number[]): number | null {
	const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	if (finite.length === 0) return null;
	const mid = Math.floor(finite.length / 2);
	if (finite.length % 2 === 1) return finite[mid] ?? null;
	const lo = finite[mid - 1];
	const hi = finite[mid];
	return lo !== undefined && hi !== undefined ? 0.5 * (lo + hi) : null;
}

function meanOfNonNull(values: readonly (number | null)[]): number | null {
	let sum = 0;
	let count = 0;
	for (const v of values) {
		if (v !== null && Number.isFinite(v)) {
			sum += v;
			count += 1;
		}
	}
	return count > 0 ? sum / count : null;
}

function resolveSlice5CarrySignal(
	cand: CryptoCandidateMarket,
	signal: Slice5CarrySignal,
	rawTYears: number,
): number {
	switch (signal) {
		case "rn_blend":
			return cand.rnCarryAnn;
		case "rn_dated":
			return cand.datedCarryAnn ?? cand.rnCarryAnn;
		case "rn_funding":
			return cand.fundingBlendAnn ?? cand.rnCarryAnn;
		case "perp_basis":
			return rawTYears > 0 ? clampDrift(cand.perpBasis / rawTYears, 1.5) : 0;
		case "funding_minus_dated":
			return (cand.fundingBlendAnn ?? 0) - (cand.datedCarryAnn ?? 0);
	}
}

function evalFastDigitalProb(
	forwardAnchor: number,
	strike: number,
	direction: "above" | "below",
	wEff: number,
	blendT3: number,
): number {
	if (
		!Number.isFinite(forwardAnchor) ||
		!Number.isFinite(strike) ||
		!Number.isFinite(wEff) ||
		forwardAnchor <= 0 ||
		strike <= 0 ||
		wEff <= 0
	) {
		return 0.5;
	}
	const vt = Math.sqrt(wEff);
	const d2 = (Math.log(forwardAnchor / strike) - 0.5 * wEff) / vt;
	const pAbove = (1 - blendT3) * normCdf(d2) + blendT3 * studentT3Cdf(d2);
	return direction === "above" ? pAbove : 1 - pAbove;
}

interface PitSviCoverageCounts {
	totalMarkets: number;
	bracketedInterp: number;
	singleDiurnalScaled: number;
	fallbackUnavailable: number;
	calendarArbRejected: number;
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

interface TrialAccounting {
	readonly inRunVariants: number;
	readonly priorTrials: number;
	readonly cumulativeTrials: number;
	readonly tBonfCumulative: number;
	readonly ifRerunsCounted?: number;
	readonly tBonfIfReruns?: number;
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
	readonly errorsBySource: Readonly<Record<string, number>>;
	readonly priceTiers: PriceTierCounts;
	readonly pitSviCoverage: PitSviCoverageCounts;
	readonly carryCoverage: CarryCoverageCounts;
	readonly forwardDiagnostics: ForwardDiagnosticsSummary;
	readonly trialAccounting: TrialAccounting;
	readonly approximations: string;
	readonly summaries: readonly CompactCalibrationSummary[];
	readonly sanityNormalCheck: number;
}> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowMs = deps.nowMs ?? Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	let httpErrors = 0;
	const errorsBySource: Record<string, number> = {
		gamma: 0,
		binance: 0,
		binanceFapi: 0,
		dvol: 0,
		deribitFutures: 0,
		deribitHist: 0,
		dataApi: 0,
	};
	const recordErr = (src: keyof typeof errorsBySource) => () => {
		httpErrors += 1;
		errorsBySource[src] = (errorsBySource[src] ?? 0) + 1;
	};
	const priceTiers: PriceTierCounts = {
		bucket300: 0,
		nobucket24h: 0,
		interval1m: 0,
		empty: 0,
	};
	const pitSviCoverage: PitSviCoverageCounts = {
		totalMarkets: 0,
		bracketedInterp: 0,
		singleDiurnalScaled: 0,
		fallbackUnavailable: 0,
		calendarArbRejected: 0,
	};

	const targetPerSeries = Math.ceil(maxEvents / 2);
	const maxOffset = Math.max(1_200, targetPerSeries * 3);
	const rawBySeries = new Map<number, unknown[]>();
	for (const sid of [BTC_DAILY_SERIES_ID, ETH_DAILY_SERIES_ID]) {
		const collected: unknown[] = [];
		let offset = 0;
		while (collected.length < targetPerSeries && offset < maxOffset) {
			const pageLimit = Math.min(
				100,
				Math.max(10, targetPerSeries - collected.length),
			);
			const url =
				`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=${pageLimit}` +
				`&offset=${offset}&order=endDate&ascending=false`;
			const pageRaw = await fetchJsonWithRetry(
				url,
				fetchImpl,
				recordErr("gamma"),
			);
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
	const seenMarketIds = new Set<string>();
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
			if (!marketId || !tokens[0] || seenMarketIds.has(marketId)) continue;
			seenMarketIds.add(marketId);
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
	const hourlyRvBySym = new Map<
		"BTCUSDT" | "ETHUSDT",
		HourlyRealizedVarianceBar[]
	>();
	const dvolBySym = new Map<"BTCUSDT" | "ETHUSDT", DvolBar[]>();
	const bnFundingBySym = new Map<"BTCUSDT" | "ETHUSDT", BinanceFundingRow[]>();
	const bnPremiumBySym = new Map<"BTCUSDT" | "ETHUSDT", BinancePremiumBar[]>();
	const dbFundingBySym = new Map<"BTCUSDT" | "ETHUSDT", DeribitFundingRow[]>();
	const dbPerpBarsBySym = new Map<"BTCUSDT" | "ETHUSDT", DeribitHourlyBar[]>();
	const dbQuarterlyBySym = new Map<
		"BTCUSDT" | "ETHUSDT",
		Array<{
			readonly instrumentName: string;
			readonly expiryMs: number;
			readonly bars: DeribitHourlyBar[];
		}>
	>();
	let binanceFapiStatus: BinanceFapiStatus = "empty";

	if (rawMarkets.length > 0 && Number.isFinite(minEndMs)) {
		const rangeStart = minEndMs - 31 * DAY_MS;
		const carryStart = minEndMs - 3 * DAY_MS;
		const rangeEnd = maxEndMs;
		const syms = [...new Set(rawMarkets.map((r) => r.symbol))];
		const fapiStatuses: BinanceFapiStatus[] = [];
		await Promise.all(
			syms.map(async (sym) => {
				const ccy: "BTC" | "ETH" = sym === "BTCUSDT" ? "BTC" : "ETH";
				const quarterlySpecs = listDeribitQuarterlyFutures(
					ccy,
					carryStart,
					rangeEnd,
				);
				const [k, d, bnFund, bnPrem, dbFund, dbPerp] = await Promise.all([
					fetchBinance5mKlinesRange(
						sym,
						rangeStart,
						rangeEnd,
						fetchImpl,
						recordErr("binance"),
					),
					fetchDeribitDvolRange(
						ccy,
						minEndMs - 8 * DAY_MS,
						rangeEnd,
						fetchImpl,
						recordErr("dvol"),
					),
					fetchBinanceFundingRateRange(
						sym,
						carryStart,
						rangeEnd,
						fetchImpl,
						recordErr("binanceFapi"),
					),
					fetchBinancePremiumIndexRange(
						sym,
						carryStart,
						rangeEnd,
						fetchImpl,
						recordErr("binanceFapi"),
					),
					fetchDeribitFundingRange(
						ccy,
						carryStart,
						rangeEnd,
						fetchImpl,
						recordErr("deribitFutures"),
					),
					fetchDeribitTvHourlyRange(
						`${ccy}-PERPETUAL`,
						carryStart,
						rangeEnd,
						fetchImpl,
						recordErr("deribitFutures"),
					),
				]);
				const qFetched = await mapLimit(
					quarterlySpecs,
					2,
					async (spec, idx) => {
						if (idx > 0) await sleep(80);
						const qStart = Math.max(carryStart, spec.expiryMs - 210 * DAY_MS);
						const qEnd = Math.min(rangeEnd, spec.expiryMs);
						if (qStart >= qEnd) {
							return { ...spec, bars: [] as DeribitHourlyBar[] };
						}
						const bars = await fetchDeribitTvHourlyRange(
							spec.instrumentName,
							qStart,
							qEnd,
							fetchImpl,
							recordErr("deribitFutures"),
						);
						return { ...spec, bars };
					},
				);
				klinesBySym.set(sym, k);
				hourlyRvBySym.set(sym, aggregateKlinesToHourlyRv(k));
				dvolBySym.set(sym, d);
				bnFundingBySym.set(sym, bnFund.rows);
				bnPremiumBySym.set(sym, bnPrem.bars);
				dbFundingBySym.set(sym, dbFund);
				dbPerpBarsBySym.set(sym, dbPerp);
				dbQuarterlyBySym.set(sym, qFetched);
				fapiStatuses.push(bnFund.status, bnPrem.status);
			}),
		);
		if (fapiStatuses.includes("ok")) {
			binanceFapiStatus = "ok";
		} else if (fapiStatuses.includes("geo_blocked")) {
			binanceFapiStatus = "geo_blocked";
		} else if (fapiStatuses.includes("error")) {
			binanceFapiStatus = "error";
		}
	}

	const dbIndexBySymTs = new Map<"BTCUSDT" | "ETHUSDT", Map<number, number>>();
	for (const [sym, rows] of dbFundingBySym.entries()) {
		const m = new Map<number, number>();
		for (const row of rows) m.set(row.tsMs, row.indexPrice);
		dbIndexBySymTs.set(sym, m);
	}

	const profileCache = new Map<string, DiurnalVarianceProfile>();
	const getDiurnalProfile = (
		sym: "BTCUSDT" | "ETHUSDT",
		asOfMs: number,
		hourlyRv: readonly HourlyRealizedVarianceBar[],
		endIdx: number,
	): DiurnalVarianceProfile => {
		const key = `${sym}:${asOfMs}`;
		const cached = profileCache.get(key);
		if (cached) return cached;
		const windowStartMs = asOfMs - 30 * DAY_MS;
		const samples: HourlyVarianceSample[] = [];
		for (let i = Math.max(0, endIdx - 720); i <= endIdx; i += 1) {
			const h = hourlyRv[i];
			if (!h || h.hourStartMs < windowStartMs) continue;
			if (h.hourStartMs + HOUR_MS > asOfMs) continue;
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
		const prof = buildCausalDiurnalVarianceProfile(samples, asOfMs);
		profileCache.set(key, prof);
		return prof;
	};

	const candidatesByEvent = new Map<string, CryptoCandidateMarket[]>();
	for (const rm of rawMarkets) {
		const klines = klinesBySym.get(rm.symbol) ?? [];
		const spotIdx = causalLastIdx(klines, rm.asOfMs, (k) => k.closeMs);
		if (spotIdx < 0) continue;
		const spotBar = klines[spotIdx] as KlineBar;
		if (rm.asOfMs - spotBar.closeMs > 4 * HOUR_MS || spotBar.close <= 0) {
			continue;
		}
		const hourlyRv = hourlyRvBySym.get(rm.symbol) ?? [];
		const hIdx = causalLastIdx(
			hourlyRv,
			rm.asOfMs,
			(h) => h.hourStartMs + HOUR_MS,
		);
		if (hIdx < 12) continue;
		const slice7d = hourlyRv.slice(Math.max(0, hIdx - 167), hIdx + 1);
		const slice24h = slice7d.slice(-24);
		const sigma7d = computeRealizedVolFromHourlyRv(slice7d);
		const sigma24h = computeRealizedVolFromHourlyRv(slice24h);
		if (!sigma7d || !sigma24h) continue;
		const absLogMoneyness = Math.abs(Math.log(rm.strike / spotBar.close));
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

		const diurnalProfile = getDiurnalProfile(
			rm.symbol,
			rm.asOfMs,
			hourlyRv,
			hIdx,
		);
		const diurnalMult = computeDiurnalVarianceMultiplier(
			rm.asOfMs,
			rm.endMs,
			diurnalProfile,
		);

		const dbIndexMap =
			dbIndexBySymTs.get(rm.symbol) ?? new Map<number, number>();
		const dbFunding = dbFundingBySym.get(rm.symbol) ?? [];
		const dbPerpBars = dbPerpBarsBySym.get(rm.symbol) ?? [];
		const dbQuarterlies = dbQuarterlyBySym.get(rm.symbol) ?? [];
		const bnFunding = bnFundingBySym.get(rm.symbol) ?? [];
		const bnPremium = bnPremiumBySym.get(rm.symbol) ?? [];

		// Zero-skew dated futures carry: nearest quarterly >=7d out with EXACT same-timestamp index.
		let datedCarryAnn: number | null = null;
		for (const q of dbQuarterlies) {
			if (q.expiryMs - rm.asOfMs < 7 * DAY_MS) continue;
			const qIdx = causalLastIdx(q.bars, rm.asOfMs, (b) => b.closeMs);
			if (qIdx < 0) continue;
			const bar = q.bars[qIdx] as DeribitHourlyBar;
			if (rm.asOfMs - bar.closeMs > 4 * HOUR_MS) continue;
			const idxPrice = dbIndexMap.get(bar.closeMs);
			if (idxPrice === undefined || idxPrice <= 0) continue;
			const tFutYears = (q.expiryMs - bar.closeMs) / (365 * DAY_MS);
			const carry = computeAnnualizedForwardCarry(
				idxPrice,
				bar.close,
				tFutYears,
				1.5,
			);
			if (carry !== null) {
				datedCarryAnn = carry;
				break;
			}
		}

		// Deribit perpetual funding (24h trailing mean of interest_8h annualized; fallback <=6h).
		let deribitFundingAnn: number | null = null;
		const dfIdx = causalLastIdx(dbFunding, rm.asOfMs, (f) => f.tsMs);
		if (dfIdx >= 0) {
			let sum8h = 0;
			let cnt8h = 0;
			for (let j = dfIdx; j >= 0; j -= 1) {
				const row = dbFunding[j] as DeribitFundingRow;
				if (row.tsMs <= rm.asOfMs - 24 * HOUR_MS) break;
				sum8h += row.interest8h;
				cnt8h += 1;
			}
			if (cnt8h > 0) {
				deribitFundingAnn = clampDrift((sum8h / cnt8h) * 3 * 365, 2.0);
			} else {
				const latest = dbFunding[dfIdx] as DeribitFundingRow;
				if (rm.asOfMs - latest.tsMs <= 6 * HOUR_MS) {
					deribitFundingAnn = clampDrift(latest.interest8h * 3 * 365, 2.0);
				}
			}
		}

		// Zero-skew Deribit perpetual basis matched at EXACT bar.closeMs.
		let deribitPerpBasis: number | null = null;
		const dpIdx = causalLastIdx(dbPerpBars, rm.asOfMs, (b) => b.closeMs);
		if (dpIdx >= 0) {
			const bar = dbPerpBars[dpIdx] as DeribitHourlyBar;
			if (rm.asOfMs - bar.closeMs <= 4 * HOUR_MS) {
				const idxPrice = dbIndexMap.get(bar.closeMs);
				if (idxPrice !== undefined && idxPrice > 0 && bar.close > 0) {
					deribitPerpBasis = Math.max(
						-0.05,
						Math.min(0.05, Math.log(bar.close / idxPrice)),
					);
				}
			}
		}

		// Binance perpetual funding (24h trailing mean annualized; fallback <=16h).
		let binanceFundingAnn: number | null = null;
		const bfIdx = causalLastIdx(bnFunding, rm.asOfMs, (f) => f.tsMs);
		if (bfIdx >= 0) {
			let sumAnn = 0;
			let cntAnn = 0;
			for (let j = bfIdx; j >= 0; j -= 1) {
				const row = bnFunding[j] as BinanceFundingRow;
				if (row.tsMs <= rm.asOfMs - 24 * HOUR_MS) break;
				sumAnn += row.rateAnn;
				cntAnn += 1;
			}
			if (cntAnn > 0) {
				binanceFundingAnn = clampDrift(sumAnn / cntAnn, 2.0);
			} else {
				const latest = bnFunding[bfIdx] as BinanceFundingRow;
				if (rm.asOfMs - latest.tsMs <= 16 * HOUR_MS) {
					binanceFundingAnn = clampDrift(latest.rateAnn, 2.0);
				}
			}
		}

		// Binance perpetual premium index 1h close (<=4h stale cap).
		let binancePerpBasis: number | null = null;
		const bpIdx = causalLastIdx(bnPremium, rm.asOfMs, (b) => b.closeMs);
		if (bpIdx >= 0) {
			const bar = bnPremium[bpIdx] as BinancePremiumBar;
			if (rm.asOfMs - bar.closeMs <= 4 * HOUR_MS) {
				binancePerpBasis = Math.max(-0.05, Math.min(0.05, bar.close));
			}
		}

		const fundingBlendAnn = meanOfNonNull([
			binanceFundingAnn,
			deribitFundingAnn,
		]);
		const rnCarryAnn = meanOfNonNull([datedCarryAnn, fundingBlendAnn]) ?? 0;
		const perpBasis = meanOfNonNull([binancePerpBasis, deribitPerpBasis]) ?? 0;
		const rawTYearsCand = (rm.endMs - rm.asOfMs) / (365 * DAY_MS);
		const forwardRn =
			computeCarryAnchoredForward(spotBar.close, rnCarryAnn, rawTYearsCand) ??
			spotBar.close;

		let usdtUsdBasisBps: number | null = null;
		if (dfIdx >= 0) {
			const latestIdx = dbFunding[dfIdx] as DeribitFundingRow;
			if (
				Math.abs(spotBar.closeMs - latestIdx.tsMs) <= HOUR_MS &&
				latestIdx.indexPrice > 0
			) {
				usdtUsdBasisBps =
					Math.log(spotBar.close / latestIdx.indexPrice) * 10_000;
			}
		}

		const list = candidatesByEvent.get(rm.eventId) ?? [];
		list.push({
			...rm,
			absLogMoneyness,
			spot: spotBar.close,
			spotObsMs: spotBar.closeMs,
			sigma24h,
			sigma7d,
			dvolNow,
			dvol7d,
			dvolObsMs,
			diurnalProfile,
			diurnalMult,
			datedCarryAnn,
			deribitFundingAnn,
			deribitPerpBasis,
			binanceFundingAnn,
			binancePerpBasis,
			fundingBlendAnn,
			rnCarryAnn,
			perpBasis,
			forwardRn,
			usdtUsdBasisBps,
		});
		candidatesByEvent.set(rm.eventId, list);
	}

	// Keep the 3 strikes closest to spot per event (causally selected) to bound HTTP load.
	const selected: CryptoCandidateMarket[] = [];
	for (const list of candidatesByEvent.values()) {
		list.sort((a, b) => a.absLogMoneyness - b.absLogMoneyness);
		selected.push(...list.slice(0, 3));
	}

	// Deduplicate unique (currency, asOfMs) PIT Deribit option-trade snapshots.
	const uniqueSnapshots = new Map<
		string,
		{
			currency: "BTC" | "ETH";
			asOfMs: number;
			maxEndMs: number;
			datedCarryAnn: number | null;
		}
	>();
	for (const cand of selected) {
		const currency: "BTC" | "ETH" = cand.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const key = `${currency}:${cand.asOfMs}`;
		const prev = uniqueSnapshots.get(key);
		if (!prev) {
			uniqueSnapshots.set(key, {
				currency,
				asOfMs: cand.asOfMs,
				maxEndMs: cand.endMs,
				datedCarryAnn: cand.datedCarryAnn,
			});
		} else {
			if (cand.endMs > prev.maxEndMs) prev.maxEndMs = cand.endMs;
			if (prev.datedCarryAnn === null && cand.datedCarryAnn !== null) {
				prev.datedCarryAnn = cand.datedCarryAnn;
			}
		}
	}
	const pitSnapshots = new Map<string, FittedPitSviExpiry[]>();
	await mapLimit(
		[...uniqueSnapshots.entries()],
		3,
		async ([key, snap], idx) => {
			if (idx > 0) await sleep(50);
			const fitted = await fetchDeribitPitSviSnapshot(
				snap.currency,
				snap.asOfMs,
				snap.maxEndMs,
				fetchImpl,
				recordErr("deribitHist"),
				48 * HOUR_MS,
				snap.datedCarryAnn,
			);
			pitSnapshots.set(key, fitted);
		},
	);

	const priced = await mapLimit(selected, 8, async (cand) => {
		const asOfSec = Math.floor(cand.asOfMs / 1000);
		const pt = await fetchCausalMarketPrice(
			cand.yesTokenId,
			asOfSec,
			nowSec,
			fetchImpl,
			recordErr("dataApi"),
			priceTiers,
		);
		return { cand, pt };
	});

	interface CryptoPairedRecord {
		readonly cand: CryptoCandidateMarket;
		readonly marketPrice: number;
		readonly rvP: number;
		readonly rvW: number | null;
		readonly pitSviP: number | null;
		readonly pitSviW: number | null;
		readonly pitSviFwdP: number | null;
		readonly pitSviFwdW: number | null;
		readonly pitSviFwdSlopeWp: number | null;
	}

	const rvObs: CalibrationObservation[] = [];
	const dvolObs: CalibrationObservation[] = [];
	const pitSviObs: CalibrationObservation[] = [];
	const pitSviFwdObs: CalibrationObservation[] = [];
	const pairedRecords: CryptoPairedRecord[] = [];
	const matchedEventsSet = new Set<string>();
	const carryCoverage: CarryCoverageCounts = {
		dated: 0,
		dbFund: 0,
		bnFund: 0,
		dbBasis: 0,
		bnBasis: 0,
		fwdSvi: 0,
		bnFapi: binanceFapiStatus,
	};
	const datedBpsSamples: number[] = [];
	const dbFundBpsSamples: number[] = [];
	const bnFundBpsSamples: number[] = [];
	const basisBpsSamples: number[] = [];
	const usdtBpsSamples: number[] = [];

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
				diurnalVarianceMultiplier: cand.diurnalMult,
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
		const rvW =
			rvEst.sigmaLogit !== null &&
			Number.isFinite(rvEst.sigmaLogit) &&
			rvEst.sigmaLogit > 0
				? rvEst.sigmaLogit * rvEst.sigmaLogit
				: null;

		const rawTYears = (cand.endMs - cand.asOfMs) / (365 * DAY_MS);
		if (
			cand.dvolNow !== null &&
			cand.dvol7d !== null &&
			cand.dvolObsMs !== null
		) {
			const sviTemplate = buildDvolSviTemplate(cand.dvolNow, rawTYears);
			if (sviTemplate) {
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
						diurnalVarianceMultiplier: cand.diurnalMult,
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
			}
		}

		pitSviCoverage.totalMarkets += 1;
		const ccy: "BTC" | "ETH" = cand.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const fittedList = pitSnapshots.get(`${ccy}:${cand.asOfMs}`) ?? [];
		const lowers = fittedList.filter((f) => f.expiryMs <= cand.endMs);
		const uppers = fittedList.filter((f) => f.expiryMs >= cand.endMs);
		const lower = lowers[lowers.length - 1] ?? null;
		const upper = uppers[0] ?? null;
		let pitAccepted = false;
		let pitSviP: number | null = null;
		let pitSviW: number | null = null;

		if (lower && upper && lower.expiryMs < upper.expiryMs) {
			const alpha = computeDiurnalVarianceFraction(
				cand.asOfMs,
				lower.expiryMs,
				cand.endMs,
				upper.expiryMs,
				cand.diurnalProfile,
			);
			const bEst = evaluateCryptoDistributionFairValue(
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
			if (bEst.ok) {
				pitSviCoverage.bracketedInterp += 1;
				pitSviP = bEst.pStar;
				const rawW = bEst.diagnostics.totalVariance;
				pitSviW =
					typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0
						? rawW
						: bEst.sigmaLogit !== null && bEst.sigmaLogit > 0
							? bEst.sigmaLogit * bEst.sigmaLogit
							: null;
				pitSviObs.push({
					eventId: cand.eventId,
					marketId: cand.marketId,
					eventEndMs: cand.endMs,
					modelProb: bEst.pStar,
					marketProb: pt.price,
					outcome: cand.outcome,
					feeDescriptor: cand.feeDescriptor,
				});
				pitAccepted = true;
			} else if (bEst.detail === "svi_calendar_arbitrage_violation") {
				pitSviCoverage.calendarArbRejected += 1;
			}
		}

		if (!pitAccepted && upper) {
			const relDiurnal =
				computeDiurnalVarianceMultiplier(
					cand.asOfMs,
					cand.endMs,
					cand.diurnalProfile,
				) /
				Math.max(
					1e-6,
					computeDiurnalVarianceMultiplier(
						cand.asOfMs,
						upper.expiryMs,
						cand.diurnalProfile,
					),
				);
			const sEst = evaluateCryptoDistributionFairValue(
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
					diurnalVarianceMultiplier: relDiurnal,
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
			if (sEst.ok) {
				pitSviCoverage.singleDiurnalScaled += 1;
				pitSviP = sEst.pStar;
				const rawW = sEst.diagnostics.totalVariance;
				pitSviW =
					typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0
						? rawW
						: sEst.sigmaLogit !== null && sEst.sigmaLogit > 0
							? sEst.sigmaLogit * sEst.sigmaLogit
							: null;
				pitSviObs.push({
					eventId: cand.eventId,
					marketId: cand.marketId,
					eventEndMs: cand.endMs,
					modelProb: sEst.pStar,
					marketProb: pt.price,
					outcome: cand.outcome,
					feeDescriptor: cand.feeDescriptor,
				});
				pitAccepted = true;
			}
		}
		if (!pitAccepted) {
			pitSviCoverage.fallbackUnavailable += 1;
		}

		// Forward-anchored PIT Deribit SVI BL (Variant 6, zero extra option calls).
		let pitSviFwdAccepted = false;
		let pitSviFwdP: number | null = null;
		let pitSviFwdW: number | null = null;
		let pitSviFwdSlopeWp: number | null = null;

		if (cand.datedCarryAnn !== null) {
			carryCoverage.dated += 1;
			datedBpsSamples.push(cand.datedCarryAnn * 10_000);
		}
		if (cand.deribitFundingAnn !== null) {
			carryCoverage.dbFund += 1;
			dbFundBpsSamples.push(cand.deribitFundingAnn * 10_000);
		}
		if (cand.binanceFundingAnn !== null) {
			carryCoverage.bnFund += 1;
			bnFundBpsSamples.push(cand.binanceFundingAnn * 10_000);
		}
		if (cand.deribitPerpBasis !== null) carryCoverage.dbBasis += 1;
		if (cand.binancePerpBasis !== null) carryCoverage.bnBasis += 1;
		if (cand.deribitPerpBasis !== null || cand.binancePerpBasis !== null) {
			basisBpsSamples.push(cand.perpBasis * 10_000);
		}
		if (cand.usdtUsdBasisBps !== null) {
			usdtBpsSamples.push(cand.usdtUsdBasisBps);
		}

		if (lower && upper && lower.expiryMs < upper.expiryMs) {
			const alpha = computeDiurnalVarianceFraction(
				cand.asOfMs,
				lower.expiryMs,
				cand.endMs,
				upper.expiryMs,
				cand.diurnalProfile,
			);
			const lowerSlice = lower.sviForward ?? lower.svi;
			const upperSlice = upper.sviForward ?? upper.svi;
			const lowerFwd = lower.sviForward
				? (computeCarryAnchoredForward(
						lower.forward,
						lower.forwardCarry,
						lower.tYears,
					) ?? lower.forward)
				: lower.forward;
			const upperFwd = upper.sviForward
				? (computeCarryAnchoredForward(
						upper.forward,
						upper.forwardCarry,
						upper.tYears,
					) ?? upper.forward)
				: upper.forward;
			const bFwdEst = evaluateCryptoDistributionFairValue(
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
					sviBracketingSlices: {
						lower: {
							...lowerSlice,
							forward: lowerFwd,
							tYears: lower.tYears,
							observedAtMs: lower.observedAtMs,
						},
						upper: {
							...upperSlice,
							forward: upperFwd,
							tYears: upper.tYears,
							observedAtMs: upper.observedAtMs,
						},
						varianceFraction: alpha,
						targetForward: cand.forwardRn,
					},
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSpotAgeMs: 4 * HOUR_MS,
					maxSigmaAgeMs: 6 * HOUR_MS,
					maxSviAgeMs: 6 * HOUR_MS,
				},
			);
			if (bFwdEst.ok) {
				pitSviFwdP = bFwdEst.pStar;
				const rawW = bFwdEst.diagnostics.totalVariance;
				pitSviFwdW =
					typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0
						? rawW
						: bFwdEst.sigmaLogit !== null && bFwdEst.sigmaLogit > 0
							? bFwdEst.sigmaLogit * bFwdEst.sigmaLogit
							: null;
				const rawSlope = bFwdEst.diagnostics.sviSlopeWp;
				pitSviFwdSlopeWp =
					typeof rawSlope === "number" && Number.isFinite(rawSlope)
						? rawSlope
						: null;
				pitSviFwdObs.push({
					eventId: cand.eventId,
					marketId: cand.marketId,
					eventEndMs: cand.endMs,
					modelProb: bFwdEst.pStar,
					marketProb: pt.price,
					outcome: cand.outcome,
					feeDescriptor: cand.feeDescriptor,
				});
				pitSviFwdAccepted = true;
			}
		}

		if (!pitSviFwdAccepted && upper) {
			const relDiurnal =
				computeDiurnalVarianceMultiplier(
					cand.asOfMs,
					cand.endMs,
					cand.diurnalProfile,
				) /
				Math.max(
					1e-6,
					computeDiurnalVarianceMultiplier(
						cand.asOfMs,
						upper.expiryMs,
						cand.diurnalProfile,
					),
				);
			const upperSlice = upper.sviForward ?? upper.svi;
			const sFwdEst = evaluateCryptoDistributionFairValue(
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
					diurnalVarianceMultiplier: relDiurnal,
					sviSlice: {
						...upperSlice,
						forward: cand.forwardRn,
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
			if (sFwdEst.ok) {
				pitSviFwdP = sFwdEst.pStar;
				const rawW = sFwdEst.diagnostics.totalVariance;
				pitSviFwdW =
					typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0
						? rawW
						: sFwdEst.sigmaLogit !== null && sFwdEst.sigmaLogit > 0
							? sFwdEst.sigmaLogit * sFwdEst.sigmaLogit
							: null;
				const rawSlope = sFwdEst.diagnostics.sviSlopeWp;
				pitSviFwdSlopeWp =
					typeof rawSlope === "number" && Number.isFinite(rawSlope)
						? rawSlope
						: null;
				pitSviFwdObs.push({
					eventId: cand.eventId,
					marketId: cand.marketId,
					eventEndMs: cand.endMs,
					modelProb: sFwdEst.pStar,
					marketProb: pt.price,
					outcome: cand.outcome,
					feeDescriptor: cand.feeDescriptor,
				});
				pitSviFwdAccepted = true;
			}
		}
		if (pitSviFwdAccepted) carryCoverage.fwdSvi += 1;

		pairedRecords.push({
			cand,
			marketPrice: pt.price,
			rvP: rvEst.pStar,
			rvW,
			pitSviP,
			pitSviW,
			pitSviFwdP,
			pitSviFwdW,
			pitSviFwdSlopeWp,
		});
	}

	const logOddsInputs: PairedEnsembleObservation[] = pairedRecords.map(
		(rec) => ({
			eventId: rec.cand.eventId,
			marketId: rec.cand.marketId,
			eventEndMs: rec.cand.endMs,
			probA: rec.rvP,
			probB: rec.pitSviP,
			marketProb: rec.marketPrice,
			outcome: rec.cand.outcome,
			feeDescriptor: rec.cand.feeDescriptor,
		}),
	);
	const logOddsFit = fitDevLogOddsBlend(logOddsInputs, {
		objective: "log_loss",
		minDevEvents: 20,
	});

	const totalVarFit = fitDevScalarWeightBlend(
		pairedRecords.map((rec) => ({
			observation: rec,
			eventId: rec.cand.eventId,
			eventEndMs: rec.cand.endMs,
			hasSecondary: rec.rvW !== null && rec.pitSviW !== null,
			outcome: rec.cand.outcome,
		})),
		(rec, w) => {
			const rawTYears = (rec.cand.endMs - rec.cand.asOfMs) / (365 * DAY_MS);
			if (rawTYears <= 0 || rec.rvW === null) return null;
			const wBlend =
				rec.pitSviW !== null && w < 1
					? blendTotalVariance(rec.rvW, rec.pitSviW, w)
					: rec.rvW;
			if (wBlend === null || wBlend <= 0) return null;
			const sigmaBlend = Math.sqrt(wBlend / rawTYears);
			const est = evaluateCryptoDistributionFairValue(
				{
					contractKind: "digital_above",
					direction: rec.cand.direction,
					strike: rec.cand.strike,
					spot: rec.cand.spot,
					spotObservedAtMs: rec.cand.spotObsMs,
					sigmaShortAnn: sigmaBlend,
					sigmaLongAnn: sigmaBlend,
					sigmaObservedAtMs: rec.cand.spotObsMs,
					expiryAtMs: rec.cand.endMs,
					asOfMs: rec.cand.asOfMs,
					diurnalVarianceMultiplier: 1,
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSpotAgeMs: 4 * HOUR_MS,
					maxSigmaAgeMs: 4 * HOUR_MS,
				},
			);
			if (!est.ok) return null;
			return {
				eventId: rec.cand.eventId,
				marketId: rec.cand.marketId,
				eventEndMs: rec.cand.endMs,
				modelProb: est.pStar,
				marketProb: rec.marketPrice,
				outcome: rec.cand.outcome,
				feeDescriptor: rec.cand.feeDescriptor,
			};
		},
		{ objective: "log_loss", minDevEvents: 20 },
	);

	// Strictly assign chronological event-grouped DEV/VAL/HOLDOUT BEFORE Slice 5 DEV fitting.
	const { assigned: splitSeedRows } = assignChronologicalEventSplits(
		pairedRecords.map((rec) => ({
			eventId: rec.cand.eventId,
			marketId: rec.cand.marketId,
			eventEndMs: rec.cand.endMs,
			modelProb: rec.rvP,
			marketProb: rec.marketPrice,
			outcome: rec.cand.outcome,
		})),
	);
	const devIndices: number[] = [];
	const devEventMaxEnd = new Map<string, number>();
	for (let i = 0; i < splitSeedRows.length; i += 1) {
		const row = splitSeedRows[i];
		if (row?.split === "DEV") {
			devIndices.push(i);
			const prev = devEventMaxEnd.get(row.eventId);
			if (prev === undefined || row.eventEndMs > prev) {
				devEventMaxEnd.set(row.eventId, row.eventEndMs);
			}
		}
	}
	const devEventsOrdered = [...devEventMaxEnd.entries()].sort(
		(a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
	);
	const devHalf = Math.floor(devEventsOrdered.length / 2);
	const devAEventsSet = new Set(
		devEventsOrdered.slice(0, devHalf).map((x) => x[0]),
	);
	const devBEventsSet = new Set(
		devEventsOrdered.slice(devHalf).map((x) => x[0]),
	);
	const devAIndices: number[] = [];
	const devBIndices: number[] = [];
	for (const idx of devIndices) {
		const evId = (pairedRecords[idx] as CryptoPairedRecord).cand.eventId;
		if (devAEventsSet.has(evId)) devAIndices.push(idx);
		else devBIndices.push(idx);
	}

	// Empirical-Bayes VRP shrinkage ratio strictly on DEV paired records.
	const devVrpRatios: number[] = [];
	const devPairedEvents = new Set<string>();
	for (const idx of devIndices) {
		const rec = pairedRecords[idx] as CryptoPairedRecord;
		if (
			rec.rvW !== null &&
			rec.rvW > 0 &&
			rec.pitSviFwdW !== null &&
			rec.pitSviFwdW > 0
		) {
			devVrpRatios.push(rec.rvW / rec.pitSviFwdW);
			devPairedEvents.add(rec.cand.eventId);
		}
	}
	const rawVrpMedian =
		devPairedEvents.size >= 20 ? medianOf(devVrpRatios) : null;
	const sviVrpRatioDev =
		rawVrpMedian !== null ? Math.max(0.35, Math.min(1.25, rawVrpMedian)) : 1.0;

	// Variant 7: DEV-only fit over (wRv, varScale, blendWeightT3) using forward F(T) + VRP-shrunk SVI.
	const v7WGrid = [
		0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0,
	] as const;
	const v7ScaleGrid = [0.75, 0.85, 0.9, 0.95, 1.0, 1.05, 1.15] as const;
	const v7T3Grid = [0, 0.15, 0.25, 0.4, 0.6] as const;
	let bestV7 = { wRv: 0.38, varScale: 1.0, blendWeightT3: 0.25 };
	let bestV7DevLL = Number.POSITIVE_INFINITY;
	if (devEventsOrdered.length >= 20 && devIndices.length > 0) {
		for (const wRv of v7WGrid) {
			for (const varScale of v7ScaleGrid) {
				for (const blendWeightT3 of v7T3Grid) {
					let sumLoss = 0;
					let cnt = 0;
					for (const idx of devIndices) {
						const rec = pairedRecords[idx] as CryptoPairedRecord;
						if (rec.rvW === null || rec.rvW <= 0) continue;
						const baseW =
							rec.pitSviFwdW !== null && wRv < 1
								? wRv * rec.rvW + (1 - wRv) * (sviVrpRatioDev * rec.pitSviFwdW)
								: rec.rvW;
						const wEff = varScale * baseW;
						if (!Number.isFinite(wEff) || wEff <= 0) continue;
						const p = evalFastDigitalProb(
							rec.cand.forwardRn,
							rec.cand.strike,
							rec.cand.direction,
							wEff,
							blendWeightT3,
						);
						sumLoss += computeLogLoss(p, rec.cand.outcome);
						cnt += 1;
					}
					if (cnt === 0) continue;
					const avg = sumLoss / cnt;
					if (avg < bestV7DevLL - 1e-12) {
						bestV7DevLL = avg;
						bestV7 = { wRv, varScale, blendWeightT3 };
					}
				}
			}
		}
	}

	const v7Obs: CalibrationObservation[] = [];
	for (const rec of pairedRecords) {
		const rawTYears = (rec.cand.endMs - rec.cand.asOfMs) / (365 * DAY_MS);
		if (rawTYears <= 0 || rec.rvW === null || rec.rvW <= 0) continue;
		const baseW =
			rec.pitSviFwdW !== null && bestV7.wRv < 1
				? bestV7.wRv * rec.rvW +
					(1 - bestV7.wRv) * (sviVrpRatioDev * rec.pitSviFwdW)
				: rec.rvW;
		const wEff = bestV7.varScale * baseW;
		if (!Number.isFinite(wEff) || wEff <= 0) continue;
		const sigmaEff = Math.sqrt(wEff / rawTYears);
		const est = evaluateCryptoDistributionFairValue(
			{
				contractKind: "digital_above",
				direction: rec.cand.direction,
				strike: rec.cand.strike,
				spot: rec.cand.spot,
				forward: rec.cand.forwardRn,
				spotObservedAtMs: rec.cand.spotObsMs,
				sigmaShortAnn: sigmaEff,
				sigmaLongAnn: sigmaEff,
				sigmaObservedAtMs: rec.cand.spotObsMs,
				expiryAtMs: rec.cand.endMs,
				asOfMs: rec.cand.asOfMs,
				diurnalVarianceMultiplier: 1,
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				maxSpotAgeMs: 4 * HOUR_MS,
				maxSigmaAgeMs: 4 * HOUR_MS,
				blendWeightT3: bestV7.blendWeightT3,
			},
		);
		if (!est.ok) continue;
		v7Obs.push({
			eventId: rec.cand.eventId,
			marketId: rec.cand.marketId,
			eventEndMs: rec.cand.endMs,
			modelProb: est.pStar,
			marketProb: rec.marketPrice,
			outcome: rec.cand.outcome,
			feeDescriptor: rec.cand.feeDescriptor,
		});
	}

	// Variant 8: Fix Variant 7 variance/tail params; fit funding-carry & skew/VRP drift
	// strictly on DEV requiring improvement over RN anchor on BOTH chronological halves (DEV_A & DEV_B).
	const evalV8SplitLoss = (
		indices: readonly number[],
		cfg: {
			readonly sig: Slice5CarrySignal;
			readonly driftBeta: number;
			readonly skewWeight: number;
			readonly skewVrpBeta: number;
		},
	): number | null => {
		let sumLoss = 0;
		let cnt = 0;
		for (const idx of indices) {
			const rec = pairedRecords[idx] as CryptoPairedRecord;
			const rawTYears = (rec.cand.endMs - rec.cand.asOfMs) / (365 * DAY_MS);
			if (rawTYears <= 0 || rec.rvW === null || rec.rvW <= 0) continue;
			const baseW =
				rec.pitSviFwdW !== null && bestV7.wRv < 1
					? bestV7.wRv * rec.rvW +
						(1 - bestV7.wRv) * (sviVrpRatioDev * rec.pitSviFwdW)
					: rec.rvW;
			const wEff = bestV7.varScale * baseW;
			if (!Number.isFinite(wEff) || wEff <= 0) continue;
			const signalAnn = resolveSlice5CarrySignal(rec.cand, cfg.sig, rawTYears);
			const skewVrpDriftAnn =
				rec.pitSviFwdSlopeWp !== null && rec.pitSviFwdW !== null
					? clampDrift(
							(-rec.pitSviFwdSlopeWp *
								Math.max(
									0,
									Math.sqrt(rec.pitSviFwdW / rawTYears) -
										Math.sqrt(rec.rvW / rawTYears),
								)) /
								rawTYears,
							1.5,
						)
					: 0;
			const totalDriftAnn = clampDrift(
				cfg.driftBeta * signalAnn + cfg.skewVrpBeta * skewVrpDriftAnn,
				2.0,
			);
			const fwd =
				computeCarryAnchoredForward(rec.cand.spot, totalDriftAnn, rawTYears) ??
				rec.cand.spot;
			const baseP = evalFastDigitalProb(
				fwd,
				rec.cand.strike,
				rec.cand.direction,
				wEff,
				bestV7.blendWeightT3,
			);
			const p =
				cfg.skewWeight > 0 &&
				rec.pitSviFwdSlopeWp !== null &&
				rec.pitSviFwdW !== null
					? applyBreedenLitzenbergerSkewAdjustment(
							baseP,
							Math.log(rec.cand.strike / fwd),
							wEff,
							rec.pitSviFwdSlopeWp *
								(1 - bestV7.wRv) *
								sviVrpRatioDev *
								bestV7.varScale,
							rec.cand.direction,
							cfg.skewWeight,
						)
					: baseP;
			sumLoss += computeLogLoss(p, rec.cand.outcome);
			cnt += 1;
		}
		return cnt > 0 ? sumLoss / cnt : null;
	};

	const rnAnchor = {
		sig: "rn_blend" as Slice5CarrySignal,
		driftBeta: 1,
		skewWeight: 0,
		skewVrpBeta: 0,
	};
	const anchorLossA = evalV8SplitLoss(devAIndices, rnAnchor);
	const anchorLossB = evalV8SplitLoss(devBIndices, rnAnchor);
	const anchorLossFull = evalV8SplitLoss(devIndices, rnAnchor);
	let bestV8 = {
		...rnAnchor,
		adopted: false,
		lossA: anchorLossA,
		lossB: anchorLossB,
		lossFull: anchorLossFull,
	};
	const canRunDevStability =
		devAEventsSet.size >= 10 &&
		devBEventsSet.size >= 10 &&
		anchorLossA !== null &&
		anchorLossB !== null &&
		anchorLossFull !== null;
	if (canRunDevStability) {
		let bestFull = anchorLossFull;
		const signals: readonly Slice5CarrySignal[] = [
			"rn_blend",
			"rn_dated",
			"rn_funding",
			"perp_basis",
			"funding_minus_dated",
		];
		const betas = [-2, -1, 0, 1, 2] as const;
		const skewWeights = [0, 0.5, 1.0] as const;
		const skewVrpBetas = [-0.5, 0, 0.5, 1.0] as const;
		for (const sig of signals) {
			for (const driftBeta of betas) {
				for (const skewWeight of skewWeights) {
					for (const skewVrpBeta of skewVrpBetas) {
						const candCfg = { sig, driftBeta, skewWeight, skewVrpBeta };
						const lA = evalV8SplitLoss(devAIndices, candCfg);
						const lB = evalV8SplitLoss(devBIndices, candCfg);
						if (
							lA === null ||
							lB === null ||
							lA >= anchorLossA - 1e-6 ||
							lB >= anchorLossB - 1e-6
						) {
							continue;
						}
						const lFull = evalV8SplitLoss(devIndices, candCfg);
						if (lFull !== null && lFull < bestFull - 1e-12) {
							bestFull = lFull;
							bestV8 = {
								...candCfg,
								adopted: true,
								lossA: lA,
								lossB: lB,
								lossFull: lFull,
							};
						}
					}
				}
			}
		}
	}

	const v8Obs: CalibrationObservation[] = [];
	for (const rec of pairedRecords) {
		const rawTYears = (rec.cand.endMs - rec.cand.asOfMs) / (365 * DAY_MS);
		if (rawTYears <= 0 || rec.rvW === null || rec.rvW <= 0) continue;
		const baseW =
			rec.pitSviFwdW !== null && bestV7.wRv < 1
				? bestV7.wRv * rec.rvW +
					(1 - bestV7.wRv) * (sviVrpRatioDev * rec.pitSviFwdW)
				: rec.rvW;
		const wEff = bestV7.varScale * baseW;
		if (!Number.isFinite(wEff) || wEff <= 0) continue;
		const signalAnn = resolveSlice5CarrySignal(rec.cand, bestV8.sig, rawTYears);
		const skewVrpDriftAnn =
			rec.pitSviFwdSlopeWp !== null && rec.pitSviFwdW !== null
				? clampDrift(
						(-rec.pitSviFwdSlopeWp *
							Math.max(
								0,
								Math.sqrt(rec.pitSviFwdW / rawTYears) -
									Math.sqrt(rec.rvW / rawTYears),
							)) /
							rawTYears,
						1.5,
					)
				: 0;
		const totalDriftAnn = clampDrift(
			bestV8.driftBeta * signalAnn + bestV8.skewVrpBeta * skewVrpDriftAnn,
			2.0,
		);
		const fwd =
			computeCarryAnchoredForward(rec.cand.spot, totalDriftAnn, rawTYears) ??
			rec.cand.spot;
		const sigmaEff = Math.sqrt(wEff / rawTYears);
		const est = evaluateCryptoDistributionFairValue(
			{
				contractKind: "digital_above",
				direction: rec.cand.direction,
				strike: rec.cand.strike,
				spot: rec.cand.spot,
				forward: fwd,
				spotObservedAtMs: rec.cand.spotObsMs,
				sigmaShortAnn: sigmaEff,
				sigmaLongAnn: sigmaEff,
				sigmaObservedAtMs: rec.cand.spotObsMs,
				expiryAtMs: rec.cand.endMs,
				asOfMs: rec.cand.asOfMs,
				diurnalVarianceMultiplier: 1,
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				maxSpotAgeMs: 4 * HOUR_MS,
				maxSigmaAgeMs: 4 * HOUR_MS,
				blendWeightT3: bestV7.blendWeightT3,
			},
		);
		if (!est.ok) continue;
		const modelProb =
			bestV8.skewWeight > 0 &&
			rec.pitSviFwdSlopeWp !== null &&
			rec.pitSviFwdW !== null
				? applyBreedenLitzenbergerSkewAdjustment(
						est.pStar,
						Math.log(rec.cand.strike / fwd),
						wEff,
						rec.pitSviFwdSlopeWp *
							(1 - bestV7.wRv) *
							sviVrpRatioDev *
							bestV7.varScale,
						rec.cand.direction,
						bestV8.skewWeight,
					)
				: est.pStar;
		v8Obs.push({
			eventId: rec.cand.eventId,
			marketId: rec.cand.marketId,
			eventEndMs: rec.cand.endMs,
			modelProb,
			marketProb: rec.marketPrice,
			outcome: rec.cand.outcome,
			feeDescriptor: rec.cand.feeDescriptor,
		});
	}

	// Cumulative trials: 3 (S2) + 3 (S3a) + 2 (S3b) + 3 new Slice 5 variants = 11.
	const priorTrials = 8;
	const cumulativeTrials = 11;
	const ifRerunsCounted = 19;
	const notTested =
		"orderbook option quotes, live L2 queue fills, intraday <12h horizons";
	const summaries: CompactCalibrationSummary[] = [
		compactReport(
			evaluateFairValueCalibration(rvObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH T-12h Binance 5m RV+diurnal BS+t3",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(rvObs),
			"binance_rv_5m_diurnal_bs_t3",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(dvolObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH T-12h Deribit DVOL+diurnal SVI tpl BL",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(dvolObs),
			"deribit_dvol_diurnal_svi_bl",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(pitSviObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH T-12h PIT Deribit SVI interp BL",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(pitSviObs),
			"deribit_pit_svi_interp_bl",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(logOddsFit.observations, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH T-12h DEV RV+PIT-SVI log-odds",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(logOddsFit.observations),
			"rv_svi_log_odds_ensemble",
			{ includeVal: true, devFit: compactLogOddsFit(logOddsFit) },
		),
		compactReport(
			evaluateFairValueCalibration(totalVarFit.observations, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH T-12h DEV RV+PIT-SVI total-var BS+t3",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(totalVarFit.observations),
			"rv_svi_total_var_ensemble",
			{ includeVal: true, devFit: compactScalarFit(totalVarFit) },
		),
		compactReport(
			evaluateFairValueCalibration(pitSviFwdObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH T-12h fwd-anchored PIT SVI BL",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(pitSviFwdObs),
			"pit_svi_forward_carry_bl",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(v7Obs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH T-12h fwd F(T)+DEV VRP RV+SVI",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(v7Obs),
			"rv_svi_forward_vrp_ensemble",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(v8Obs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH T-12h fwd+funding/skew-VRP drift ens",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(v8Obs),
			"rv_svi_forward_funding_drift_vrp_ensemble",
			{ includeVal: true },
		),
	];

	const r1 = (v: number | null): number | null =>
		v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10;

	return {
		mode: "crypto-live-oos",
		scannedEvents,
		matchedEvents: matchedEventsSet.size,
		matchedMarkets: rvObs.length,
		httpErrors,
		errorsBySource,
		priceTiers,
		pitSviCoverage,
		carryCoverage,
		forwardDiagnostics: {
			medDatedBps: r1(medianOf(datedBpsSamples)),
			medDbFundBps: r1(medianOf(dbFundBpsSamples)),
			medBnFundBps: r1(medianOf(bnFundBpsSamples)),
			medBasisBps: r1(medianOf(basisBpsSamples)),
			medUsdtBps: r1(medianOf(usdtBpsSamples)),
			vrpRatioDev: Math.round(sviVrpRatioDev * 1000) / 1000,
			fitV7: {
				w: bestV7.wRv,
				sc: bestV7.varScale,
				t3: bestV7.blendWeightT3,
				lDev: Number.isFinite(bestV7DevLL) ? r4(bestV7DevLL) : null,
			},
			fitV8: {
				sig: bestV8.sig,
				b: bestV8.driftBeta,
				sk: bestV8.skewWeight,
				sv: bestV8.skewVrpBeta,
				ad: bestV8.adopted,
				lA: r4(bestV8.lossA),
				lB: r4(bestV8.lossB),
				lDev: r4(bestV8.lossFull),
				aA: r4(anchorLossA),
				aB: r4(anchorLossB),
			},
		},
		trialAccounting: {
			inRunVariants: 8,
			priorTrials,
			cumulativeTrials,
			tBonfCumulative: r3(bonferroniTThreshold(cumulativeTrials)),
			ifRerunsCounted,
			tBonfIfReruns: r3(bonferroniTThreshold(ifRerunsCounted)),
		},
		approximations: `Binance fapi=${binanceFapiStatus}; Deribit quarterly+perp TV bars use closeMs=openMs+1h matched at exact closeMs to get_funding_rate_history index_price; sticky-IV PIT SVI fitted spot & forward-anchored; calendar-time carry separated from diurnal variance; V7/V8 fit strictly on DEV (V8 requires beating RN anchor on both DEV_A & DEV_B).`,
		summaries,
		sanityNormalCheck: Math.round(normCdf(0) * 100) / 100,
	};
}

// ---------------------------------------------------------------------------
// Crypto one-touch barrier OOS runner (0xDB5 / go1000 reopen under story.5074)
// ---------------------------------------------------------------------------

interface CryptoBarrierCandidate {
	readonly eventId: string;
	readonly marketId: string;
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly isWeekly: boolean;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly windowStartMs: number;
	readonly defaultWindowStartMs: number;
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
	readonly sigmaHourly7d: number;
	readonly trailingDrift7dAnn: number;
	readonly diurnalProfile: DiurnalVarianceProfile;
	readonly diurnalMult: number;
}

interface BarrierCoverageCounts {
	totalParsedMarkets: number;
	excludedAlreadyTouched: number;
	excludedEarlyWindowStart: number;
	excludedSub5mPreTouch: number;
	updated1mSpot: number;
	excludedDistanceOutOfRange: number;
	selectedPreTouch: number;
	pricedPreTouch: number;
}

type BarrierDriftMode =
	| "zero"
	| "carry"
	| "shrunk_7d_pos05"
	| "shrunk_7d_neg05"
	| "shrunk_7d_pos15";

interface BarrierGridParams {
	readonly rvSource: "5m" | "1h";
	readonly wRvIv: number;
	readonly volScale: number;
	readonly blendT3: number;
	readonly driftMode: BarrierDriftMode;
	readonly stepMinutes: 1 | 5;
}

function hourlyCloseVolFromRvBars(
	hourlyRv: readonly HourlyRealizedVarianceBar[],
	endIdx: number,
): number | null {
	const start = Math.max(1, endIdx - 167);
	let sumSq = 0;
	let cnt = 0;
	for (let i = start; i <= endIdx; i += 1) {
		const prev = hourlyRv[i - 1];
		const cur = hourlyRv[i];
		if (!prev || !cur || prev.close <= 0 || cur.close <= 0) continue;
		const dtMs = cur.closeMs - prev.closeMs;
		if (dtMs <= 0 || dtMs > 2 * HOUR_MS) continue;
		const lr = Math.log(cur.close / prev.close);
		if (!Number.isFinite(lr)) continue;
		sumSq += lr * lr;
		cnt += 1;
	}
	if (cnt < 10) return null;
	const ann = Math.sqrt((sumSq / cnt) * 365 * 24);
	return Number.isFinite(ann) && ann > 0 ? ann : null;
}

function clampDrift(v: number, lim: number): number {
	if (!Number.isFinite(v)) return 0;
	return Math.max(-lim, Math.min(lim, v));
}

function resolveBarrierDrift(
	mode: BarrierDriftMode,
	trailing7d: number,
	carryDrift: number,
): number {
	switch (mode) {
		case "zero":
			return 0;
		case "carry":
			return carryDrift;
		case "shrunk_7d_pos05":
			return 0.05 * trailing7d;
		case "shrunk_7d_neg05":
			return -0.05 * trailing7d;
		case "shrunk_7d_pos15":
			return 0.15 * trailing7d;
	}
}

async function fetchBinance1mSlice(
	symbol: "BTCUSDT" | "ETHUSDT",
	startMs: number,
	endMs: number,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<KlineBar[]> {
	const url =
		`${BINANCE_API}/api/v3/klines?symbol=${symbol}&interval=1m` +
		`&startTime=${Math.floor(startMs)}&endTime=${Math.floor(endMs)}&limit=1000`;
	const raw = await fetchJsonWithRetry(url, fetchImpl, onError);
	const rows = Array.isArray(raw) ? raw : [];
	const out: KlineBar[] = [];
	for (const item of rows) {
		if (!Array.isArray(item) || item.length < 7) continue;
		const openMs = Number(item[0]);
		const highRaw = Number(item[2]);
		const lowRaw = Number(item[3]);
		const close = Number(item[4]);
		const closeMs = Number(item[6]);
		if (
			Number.isFinite(closeMs) &&
			Number.isFinite(close) &&
			close > 0 &&
			closeMs <= endMs
		) {
			out.push({
				openMs: Number.isFinite(openMs) ? openMs : closeMs - 60_000,
				closeMs,
				high: Number.isFinite(highRaw) && highRaw > 0 ? highRaw : close,
				low: Number.isFinite(lowRaw) && lowRaw > 0 ? lowRaw : close,
				close,
			});
		}
	}
	return out.sort((a, b) => a.closeMs - b.closeMs);
}

function findFirstBarAtOrAfter(
	bars: readonly KlineBar[],
	minOpenMs: number,
): number {
	let lo = 0;
	let hi = bars.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((bars[mid] as KlineBar).openMs < minOpenMs) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

export async function runCryptoBarrierOos(
	maxEvents: number,
	deps: { readonly fetchImpl?: typeof fetch; readonly nowMs?: number } = {},
): Promise<{
	readonly mode: "crypto-barrier-oos";
	readonly scannedEvents: number;
	readonly matchedEvents: number;
	readonly matchedMarkets: number;
	readonly horizonBreakdown: {
		readonly dailyEvents: number;
		readonly weeklyEvents: number;
	};
	readonly barrierCoverage: BarrierCoverageCounts;
	readonly pitSviCoverage: PitSviCoverageCounts;
	readonly priceTiers: PriceTierCounts;
	readonly httpErrors: number;
	readonly errorsBySource: Readonly<Record<string, number>>;
	readonly trialAccounting: TrialAccounting;
	readonly barrierDiagnostics: unknown;
	readonly approximations: string;
	readonly reopenContext: string;
	readonly summaries: readonly CompactCalibrationSummary[];
}> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowMs = deps.nowMs ?? Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	let httpErrors = 0;
	const errorsBySource: Record<string, number> = {
		gamma: 0,
		binance: 0,
		binance1m: 0,
		deribitHist: 0,
		dataApi: 0,
	};
	const recordErr = (src: keyof typeof errorsBySource) => () => {
		httpErrors += 1;
		errorsBySource[src] = (errorsBySource[src] ?? 0) + 1;
	};
	const priceTiers: PriceTierCounts = {
		bucket300: 0,
		nobucket24h: 0,
		interval1m: 0,
		empty: 0,
	};
	const pitSviCoverage: PitSviCoverageCounts = {
		totalMarkets: 0,
		bracketedInterp: 0,
		singleDiurnalScaled: 0,
		fallbackUnavailable: 0,
		calendarArbRejected: 0,
	};
	const barrierCoverage: BarrierCoverageCounts = {
		totalParsedMarkets: 0,
		excludedAlreadyTouched: 0,
		excludedEarlyWindowStart: 0,
		excludedSub5mPreTouch: 0,
		updated1mSpot: 0,
		excludedDistanceOutOfRange: 0,
		selectedPreTouch: 0,
		pricedPreTouch: 0,
	};

	const barrierSeries: ReadonlyArray<{ sid: number; isWeekly: boolean }> = [
		{ sid: BTC_BARRIER_DAILY_SERIES_ID, isWeekly: false },
		{ sid: ETH_BARRIER_DAILY_SERIES_ID, isWeekly: false },
		{ sid: BTC_BARRIER_WEEKLY_SERIES_ID, isWeekly: true },
		{ sid: ETH_BARRIER_WEEKLY_SERIES_ID, isWeekly: true },
	];
	const targetPerSeries = Math.ceil(maxEvents / 4);
	const maxOffset = Math.max(800, targetPerSeries * 3);
	const rawBySeries = new Map<
		number,
		Array<{ ev: unknown; isWeekly: boolean }>
	>();
	for (const { sid, isWeekly } of barrierSeries) {
		const collected: Array<{ ev: unknown; isWeekly: boolean }> = [];
		let offset = 0;
		while (collected.length < targetPerSeries && offset < maxOffset) {
			const pageLimit = Math.min(
				100,
				Math.max(10, targetPerSeries - collected.length),
			);
			const url =
				`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=${pageLimit}` +
				`&offset=${offset}&order=endDate&ascending=false`;
			const pageRaw = await fetchJsonWithRetry(
				url,
				fetchImpl,
				recordErr("gamma"),
			);
			const page = Array.isArray(pageRaw) ? pageRaw : [];
			if (page.length === 0) break;
			for (const ev of page) collected.push({ ev, isWeekly });
			if (page.length < pageLimit) break;
			offset += page.length;
		}
		rawBySeries.set(sid, collected);
	}

	const seriesArrays = barrierSeries.map(
		({ sid }) => rawBySeries.get(sid) ?? [],
	);
	const maxSeriesLen = seriesArrays.reduce(
		(mx, arr) => Math.max(mx, arr.length),
		0,
	);
	const events: Array<{ ev: unknown; isWeekly: boolean }> = [];
	for (let i = 0; i < maxSeriesLen && events.length < maxEvents; i += 1) {
		for (const arr of seriesArrays) {
			if (events.length >= maxEvents) break;
			const item = arr[i];
			if (item) events.push(item);
		}
	}

	interface RawBarrierMkt {
		eventId: string;
		marketId: string;
		symbol: "BTCUSDT" | "ETHUSDT";
		isWeekly: boolean;
		barrier: number;
		touchDir: "up" | "down";
		windowStartMs: number;
		defaultWindowStartMs: number;
		endMs: number;
		asOfMs: number;
		yesTokenId: string;
		outcome: 0 | 1;
		feeDescriptor: VenueFeeDescriptor;
	}

	const rawMarkets: RawBarrierMkt[] = [];
	const seenEvents = new Set<string>();
	const seenMarketIds = new Set<string>();
	let scannedEvents = 0;
	let minEndMs = Number.POSITIVE_INFINITY;
	let maxEndMs = Number.NEGATIVE_INFINITY;

	for (const { ev, isWeekly } of events) {
		const rec = ev as Record<string, unknown>;
		const eventId = String(rec.id ?? "");
		const markets = Array.isArray(rec.markets) ? rec.markets : [];
		if (!eventId || markets.length === 0 || seenEvents.has(eventId)) continue;
		seenEvents.add(eventId);
		scannedEvents += 1;

		for (const mkt of markets) {
			const m = mkt as Record<string, unknown>;
			const question = String(m.question ?? m.title ?? "");
			const gTitle = String(m.groupItemTitle ?? "");
			const spec = parseCryptoBarrierTitle(question, gTitle);
			if (!spec) continue;
			const endMs = Date.parse(String(m.endDate ?? rec.endDate ?? ""));
			if (!Number.isFinite(endMs) || endMs > nowMs - HOUR_MS) continue;
			const defaultWindowStartMs = isWeekly
				? endMs - 7 * DAY_MS
				: endMs - DAY_MS;
			const parsedStartMs = Date.parse(
				String(m.startDate ?? rec.startDate ?? m.createdAt ?? ""),
			);
			const minPlausibleStart = isWeekly
				? endMs - 14 * DAY_MS
				: endMs - 3 * DAY_MS;
			const windowStartMs =
				Number.isFinite(parsedStartMs) &&
				parsedStartMs >= minPlausibleStart &&
				parsedStartMs <= endMs - 2 * HOUR_MS
					? Math.min(parsedStartMs, defaultWindowStartMs)
					: defaultWindowStartMs;
			const asOfMs = isWeekly ? endMs - 72 * HOUR_MS : endMs - 12 * HOUR_MS;
			if (asOfMs < defaultWindowStartMs + 2 * HOUR_MS) continue;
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
			if (!marketId || !tokens[0] || seenMarketIds.has(marketId)) continue;
			seenMarketIds.add(marketId);
			barrierCoverage.totalParsedMarkets += 1;
			if (endMs < minEndMs) minEndMs = endMs;
			if (endMs > maxEndMs) maxEndMs = endMs;
			rawMarkets.push({
				eventId,
				marketId,
				symbol: spec.symbol,
				isWeekly,
				barrier: spec.barrier,
				touchDir: spec.touchDir,
				windowStartMs,
				defaultWindowStartMs,
				endMs,
				asOfMs,
				yesTokenId: tokens[0],
				outcome,
				feeDescriptor: parseFeeDescriptor(m.feeSchedule),
			});
		}
	}

	const klinesBySym = new Map<"BTCUSDT" | "ETHUSDT", KlineBar[]>();
	const hourlyRvBySym = new Map<
		"BTCUSDT" | "ETHUSDT",
		HourlyRealizedVarianceBar[]
	>();
	if (rawMarkets.length > 0 && Number.isFinite(minEndMs)) {
		const rangeStart = minEndMs - 38 * DAY_MS;
		const rangeEnd = maxEndMs;
		const syms = [...new Set(rawMarkets.map((r) => r.symbol))];
		await Promise.all(
			syms.map(async (sym) => {
				const k = await fetchBinance5mKlinesRange(
					sym,
					rangeStart,
					rangeEnd,
					fetchImpl,
					recordErr("binance"),
				);
				klinesBySym.set(sym, k);
				hourlyRvBySym.set(sym, aggregateKlinesToHourlyRv(k));
			}),
		);
	}

	const profileCache = new Map<string, DiurnalVarianceProfile>();
	const getDiurnalProfile = (
		sym: "BTCUSDT" | "ETHUSDT",
		asOfMs: number,
		hourlyRv: readonly HourlyRealizedVarianceBar[],
		endIdx: number,
	): DiurnalVarianceProfile => {
		const key = `${sym}:${asOfMs}`;
		const cached = profileCache.get(key);
		if (cached) return cached;
		const windowStartMs = asOfMs - 30 * DAY_MS;
		const samples: HourlyVarianceSample[] = [];
		for (let i = Math.max(0, endIdx - 720); i <= endIdx; i += 1) {
			const h = hourlyRv[i];
			if (!h || h.hourStartMs < windowStartMs) continue;
			if (h.hourStartMs + HOUR_MS > asOfMs) continue;
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
		const prof = buildCausalDiurnalVarianceProfile(samples, asOfMs);
		profileCache.set(key, prof);
		return prof;
	};

	const candidatesByEvent = new Map<string, CryptoBarrierCandidate[]>();
	for (const rm of rawMarkets) {
		const klines = klinesBySym.get(rm.symbol) ?? [];
		const spotIdx = causalLastIdx(klines, rm.asOfMs, (k) => k.closeMs);
		if (spotIdx < 0) continue;
		const spotBar = klines[spotIdx] as KlineBar;
		if (rm.asOfMs - spotBar.closeMs > 4 * HOUR_MS || spotBar.close <= 0) {
			continue;
		}
		const spot = spotBar.close;

		// Exact causal pre-touch scan over Binance 5m high/low in [windowStartMs, asOfMs].
		let touched =
			rm.touchDir === "up" ? spot >= rm.barrier : spot <= rm.barrier;
		let touchedEarlyOnly = false;
		if (!touched) {
			const startIdx = findFirstBarAtOrAfter(klines, rm.windowStartMs);
			let touchedEarly = false;
			let touchedDefault = false;
			for (let j = startIdx; j <= spotIdx; j += 1) {
				const bar = klines[j] as KlineBar;
				if (bar.closeMs > rm.asOfMs) break;
				const hit =
					rm.touchDir === "up" ? bar.high >= rm.barrier : bar.low <= rm.barrier;
				if (hit) {
					touched = true;
					if (bar.closeMs < rm.defaultWindowStartMs) touchedEarly = true;
					else touchedDefault = true;
				}
			}
			if (touchedEarly && !touchedDefault) touchedEarlyOnly = true;
		}
		if (touched) {
			barrierCoverage.excludedAlreadyTouched += 1;
			if (touchedEarlyOnly) barrierCoverage.excludedEarlyWindowStart += 1;
			continue;
		}

		const absLogMoneyness = Math.abs(Math.log(rm.barrier / spot));
		if (absLogMoneyness < 0.005 || absLogMoneyness > 0.3) {
			barrierCoverage.excludedDistanceOutOfRange += 1;
			continue;
		}

		const hourlyRv = hourlyRvBySym.get(rm.symbol) ?? [];
		const hIdx = causalLastIdx(
			hourlyRv,
			rm.asOfMs,
			(h) => h.hourStartMs + HOUR_MS,
		);
		if (hIdx < 12) continue;
		const slice7d = hourlyRv.slice(Math.max(0, hIdx - 167), hIdx + 1);
		const slice24h = slice7d.slice(-24);
		const sigma7d = computeRealizedVolFromHourlyRv(slice7d);
		const sigma24h = computeRealizedVolFromHourlyRv(slice24h);
		if (!sigma7d || !sigma24h) continue;
		const sigmaHourly7d = hourlyCloseVolFromRvBars(hourlyRv, hIdx) ?? sigma7d;
		const lag7Idx = causalLastIdx(
			hourlyRv,
			rm.asOfMs - 7 * DAY_MS,
			(h) => h.hourStartMs + HOUR_MS,
		);
		const lag7Bar = lag7Idx >= 0 ? hourlyRv[lag7Idx] : undefined;
		const trailingDrift7dAnn =
			lag7Bar && lag7Bar.close > 0 && rm.asOfMs - lag7Bar.closeMs > DAY_MS
				? clampDrift(
						Math.log(spot / lag7Bar.close) /
							((rm.asOfMs - lag7Bar.closeMs) / (365 * DAY_MS)),
						1.5,
					)
				: 0;

		const diurnalProfile = getDiurnalProfile(
			rm.symbol,
			rm.asOfMs,
			hourlyRv,
			hIdx,
		);
		const diurnalMult = computeDiurnalVarianceMultiplier(
			rm.asOfMs,
			rm.endMs,
			diurnalProfile,
		);
		const list = candidatesByEvent.get(rm.eventId) ?? [];
		list.push({
			...rm,
			absLogMoneyness,
			spot,
			spotObsMs: spotBar.closeMs,
			sigma24h,
			sigma7d,
			sigmaHourly7d,
			trailingDrift7dAnn,
			diurnalProfile,
			diurnalMult,
		});
		candidatesByEvent.set(rm.eventId, list);
	}

	// Causally select up to 3 pre-touch barriers per event: closest up, closest down, next closest.
	const selectedRaw: CryptoBarrierCandidate[] = [];
	for (const list of candidatesByEvent.values()) {
		list.sort((a, b) => a.absLogMoneyness - b.absLogMoneyness);
		const picked: CryptoBarrierCandidate[] = [];
		const usedIds = new Set<string>();
		const upFirst = list.find((c) => c.touchDir === "up");
		const downFirst = list.find((c) => c.touchDir === "down");
		if (upFirst) {
			picked.push(upFirst);
			usedIds.add(upFirst.marketId);
		}
		if (downFirst && !usedIds.has(downFirst.marketId)) {
			picked.push(downFirst);
			usedIds.add(downFirst.marketId);
		}
		for (const c of list) {
			if (picked.length >= 3) break;
			if (!usedIds.has(c.marketId)) {
				picked.push(c);
				usedIds.add(c.marketId);
			}
		}
		selectedRaw.push(...picked);
	}

	// Refine spot & sub-5m pre-touch exclusion with causal Binance 1m bars in [asOfMs - 10m, asOfMs].
	const unique1mKeys = new Map<
		string,
		{ symbol: "BTCUSDT" | "ETHUSDT"; asOfMs: number }
	>();
	for (const cand of selectedRaw) {
		const k = `${cand.symbol}:${cand.asOfMs}`;
		if (!unique1mKeys.has(k)) {
			unique1mKeys.set(k, { symbol: cand.symbol, asOfMs: cand.asOfMs });
		}
	}
	const bars1mByKey = new Map<string, KlineBar[]>();
	await mapLimit([...unique1mKeys.entries()], 6, async ([k, info]) => {
		const bars = await fetchBinance1mSlice(
			info.symbol,
			info.asOfMs - 10 * 60_000,
			info.asOfMs,
			fetchImpl,
			recordErr("binance1m"),
		);
		bars1mByKey.set(k, bars);
	});

	const selected: CryptoBarrierCandidate[] = [];
	for (const cand of selectedRaw) {
		const bars1m = bars1mByKey.get(`${cand.symbol}:${cand.asOfMs}`) ?? [];
		const sub5m = bars1m.filter(
			(b) => b.closeMs > cand.spotObsMs && b.closeMs <= cand.asOfMs,
		);
		let touchedSub5m = false;
		for (const b of sub5m) {
			if (
				cand.touchDir === "up" ? b.high >= cand.barrier : b.low <= cand.barrier
			) {
				touchedSub5m = true;
				break;
			}
		}
		if (touchedSub5m) {
			barrierCoverage.excludedSub5mPreTouch += 1;
			continue;
		}
		const latest1m = sub5m[sub5m.length - 1];
		if (latest1m && latest1m.close > 0) {
			barrierCoverage.updated1mSpot += 1;
			selected.push({
				...cand,
				spot: latest1m.close,
				spotObsMs: latest1m.closeMs,
				absLogMoneyness: Math.abs(Math.log(cand.barrier / latest1m.close)),
			});
		} else {
			selected.push(cand);
		}
	}
	barrierCoverage.selectedPreTouch = selected.length;

	const uniqueSnapshots = new Map<
		string,
		{
			currency: "BTC" | "ETH";
			asOfMs: number;
			maxEndMs: number;
			maxUpperWindowMs: number;
		}
	>();
	for (const cand of selected) {
		const currency: "BTC" | "ETH" = cand.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const key = `${currency}:${cand.asOfMs}`;
		const upperWindowMs = Math.max(
			48 * HOUR_MS,
			Math.min(10 * DAY_MS, (cand.endMs - cand.asOfMs) * 2),
		);
		const prev = uniqueSnapshots.get(key);
		if (!prev) {
			uniqueSnapshots.set(key, {
				currency,
				asOfMs: cand.asOfMs,
				maxEndMs: cand.endMs,
				maxUpperWindowMs: upperWindowMs,
			});
		} else {
			if (cand.endMs > prev.maxEndMs) prev.maxEndMs = cand.endMs;
			if (upperWindowMs > prev.maxUpperWindowMs) {
				prev.maxUpperWindowMs = upperWindowMs;
			}
		}
	}

	const pitSnapshots = new Map<string, FittedPitSviExpiry[]>();
	await mapLimit(
		[...uniqueSnapshots.entries()],
		3,
		async ([key, snap], idx) => {
			if (idx > 0) await sleep(50);
			const fitted = await fetchDeribitPitSviSnapshot(
				snap.currency,
				snap.asOfMs,
				snap.maxEndMs,
				fetchImpl,
				recordErr("deribitHist"),
				snap.maxUpperWindowMs,
			);
			pitSnapshots.set(key, fitted);
		},
	);

	const priced = await mapLimit(selected, 8, async (cand) => {
		const asOfSec = Math.floor(cand.asOfMs / 1000);
		const pt = await fetchCausalMarketPrice(
			cand.yesTokenId,
			asOfSec,
			nowSec,
			fetchImpl,
			recordErr("dataApi"),
			priceTiers,
		);
		return { cand, pt };
	});

	interface BarrierPairedRecord {
		readonly cand: CryptoBarrierCandidate;
		readonly marketPrice: number;
		readonly rvP: number;
		readonly rvW5m: number | null;
		readonly rvW1h: number;
		readonly pitSviP: number | null;
		readonly pitSviDriftedP: number | null;
		readonly pitSviW: number | null;
		readonly carryDriftAnn: number;
	}

	const rvObs: CalibrationObservation[] = [];
	const pitSviObs: CalibrationObservation[] = [];
	const sviDriftedObs: CalibrationObservation[] = [];
	const pairedRecords: BarrierPairedRecord[] = [];
	const matchedEventsSet = new Set<string>();
	const dailyEventsSet = new Set<string>();
	const weeklyEventsSet = new Set<string>();
	const step1mYears = 1 / (365 * 1440);

	for (const { cand, pt } of priced) {
		if (!pt) continue;
		const rvEst = evaluateCryptoDistributionFairValue(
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
				diurnalVarianceMultiplier: cand.diurnalMult,
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				maxSpotAgeMs: 4 * HOUR_MS,
				maxSigmaAgeMs: 4 * HOUR_MS,
			},
		);
		if (!rvEst.ok) continue;
		barrierCoverage.pricedPreTouch += 1;
		matchedEventsSet.add(cand.eventId);
		if (cand.isWeekly) weeklyEventsSet.add(cand.eventId);
		else dailyEventsSet.add(cand.eventId);
		rvObs.push({
			eventId: cand.eventId,
			marketId: cand.marketId,
			eventEndMs: cand.endMs,
			modelProb: rvEst.pStar,
			marketProb: pt.price,
			outcome: cand.outcome,
			feeDescriptor: cand.feeDescriptor,
		});
		const rvW5m =
			rvEst.sigmaLogit !== null &&
			Number.isFinite(rvEst.sigmaLogit) &&
			rvEst.sigmaLogit > 0
				? rvEst.sigmaLogit * rvEst.sigmaLogit
				: null;
		const rawTYears = (cand.endMs - cand.asOfMs) / (365 * DAY_MS);
		const tEffYears = rawTYears * cand.diurnalMult;
		const rvW1h = cand.sigmaHourly7d * cand.sigmaHourly7d * tEffYears;

		pitSviCoverage.totalMarkets += 1;
		const ccy: "BTC" | "ETH" = cand.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const fittedList = pitSnapshots.get(`${ccy}:${cand.asOfMs}`) ?? [];
		const lowers = fittedList.filter((f) => f.expiryMs <= cand.endMs);
		const uppers = fittedList.filter((f) => f.expiryMs >= cand.endMs);
		const lower = lowers[lowers.length - 1] ?? null;
		const upper = uppers[0] ?? null;
		let pitAccepted = false;
		let pitSviP: number | null = null;
		let pitSviDriftedP: number | null = null;
		let pitSviW: number | null = null;
		let carryDriftAnn = 0;

		if (lower && upper && lower.expiryMs < upper.expiryMs) {
			const alpha = computeDiurnalVarianceFraction(
				cand.asOfMs,
				lower.expiryMs,
				cand.endMs,
				upper.expiryMs,
				cand.diurnalProfile,
			);
			const bEst = evaluateCryptoDistributionFairValue(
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
			if (bEst.ok) {
				pitSviCoverage.bracketedInterp += 1;
				pitSviP = bEst.pStar;
				pitSviW =
					bEst.sigmaLogit !== null &&
					Number.isFinite(bEst.sigmaLogit) &&
					bEst.sigmaLogit > 0
						? bEst.sigmaLogit * bEst.sigmaLogit
						: null;
				const interpFwd =
					lower.forward > 0 && upper.forward > 0
						? lower.forward * (upper.forward / lower.forward) ** alpha
						: cand.spot;
				carryDriftAnn =
					rawTYears > 0 && interpFwd > 0
						? clampDrift(Math.log(interpFwd / cand.spot) / rawTYears, 0.5)
						: 0;
				pitSviObs.push({
					eventId: cand.eventId,
					marketId: cand.marketId,
					eventEndMs: cand.endMs,
					modelProb: bEst.pStar,
					marketProb: pt.price,
					outcome: cand.outcome,
					feeDescriptor: cand.feeDescriptor,
				});
				const bDrift = evaluateCryptoDistributionFairValue(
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
						driftAnn: 0,
						monitoringStepYears: step1mYears,
						barrierPricingMode: "drifted_sv_t3_bgk",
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
				if (bDrift.ok) {
					pitSviDriftedP = bDrift.pStar;
					sviDriftedObs.push({
						eventId: cand.eventId,
						marketId: cand.marketId,
						eventEndMs: cand.endMs,
						modelProb: bDrift.pStar,
						marketProb: pt.price,
						outcome: cand.outcome,
						feeDescriptor: cand.feeDescriptor,
					});
				}
				pitAccepted = true;
			} else if (bEst.detail === "svi_calendar_arbitrage_violation") {
				pitSviCoverage.calendarArbRejected += 1;
			}
		}

		if (!pitAccepted && upper) {
			const relDiurnal =
				computeDiurnalVarianceMultiplier(
					cand.asOfMs,
					cand.endMs,
					cand.diurnalProfile,
				) /
				Math.max(
					1e-6,
					computeDiurnalVarianceMultiplier(
						cand.asOfMs,
						upper.expiryMs,
						cand.diurnalProfile,
					),
				);
			const sEst = evaluateCryptoDistributionFairValue(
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
					diurnalVarianceMultiplier: relDiurnal,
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
			if (sEst.ok) {
				pitSviCoverage.singleDiurnalScaled += 1;
				pitSviP = sEst.pStar;
				pitSviW =
					sEst.sigmaLogit !== null &&
					Number.isFinite(sEst.sigmaLogit) &&
					sEst.sigmaLogit > 0
						? sEst.sigmaLogit * sEst.sigmaLogit
						: null;
				carryDriftAnn =
					upper.tYears > 0 && upper.forward > 0
						? clampDrift(
								Math.log(upper.forward / cand.spot) / upper.tYears,
								0.5,
							)
						: 0;
				pitSviObs.push({
					eventId: cand.eventId,
					marketId: cand.marketId,
					eventEndMs: cand.endMs,
					modelProb: sEst.pStar,
					marketProb: pt.price,
					outcome: cand.outcome,
					feeDescriptor: cand.feeDescriptor,
				});
				const sDrift = evaluateCryptoDistributionFairValue(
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
						diurnalVarianceMultiplier: relDiurnal,
						driftAnn: 0,
						monitoringStepYears: step1mYears,
						barrierPricingMode: "drifted_sv_t3_bgk",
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
				if (sDrift.ok) {
					pitSviDriftedP = sDrift.pStar;
					sviDriftedObs.push({
						eventId: cand.eventId,
						marketId: cand.marketId,
						eventEndMs: cand.endMs,
						modelProb: sDrift.pStar,
						marketProb: pt.price,
						outcome: cand.outcome,
						feeDescriptor: cand.feeDescriptor,
					});
				}
				pitAccepted = true;
			}
		}
		if (!pitAccepted) {
			pitSviCoverage.fallbackUnavailable += 1;
		}
		pairedRecords.push({
			cand,
			marketPrice: pt.price,
			rvP: rvEst.pStar,
			rvW5m,
			rvW1h,
			pitSviP,
			pitSviDriftedP,
			pitSviW,
			carryDriftAnn,
		});
	}

	// Strictly assign chronological event-grouped DEV/VAL/HOLDOUT BEFORE any grid fitting.
	const { assigned: splitSeedRows } = assignChronologicalEventSplits(
		pairedRecords.map((rec) => ({
			eventId: rec.cand.eventId,
			marketId: rec.cand.marketId,
			eventEndMs: rec.cand.endMs,
			modelProb: rec.rvP,
			marketProb: rec.marketPrice,
			outcome: rec.cand.outcome,
		})),
	);
	const devIndices: number[] = [];
	const holdoutIndices: number[] = [];
	for (let i = 0; i < splitSeedRows.length; i += 1) {
		const sp = splitSeedRows[i]?.split;
		if (sp === "DEV") devIndices.push(i);
		else if (sp === "HOLDOUT") holdoutIndices.push(i);
	}

	const evalBarrierGridProb = (
		rec: BarrierPairedRecord,
		cfg: Omit<BarrierGridParams, "blendT3">,
	): { readonly pGbm: number; readonly pSvT3: number } | null => {
		const rawTYears = (rec.cand.endMs - rec.cand.asOfMs) / (365 * DAY_MS);
		if (rawTYears <= 0) return null;
		const rvW = cfg.rvSource === "5m" ? rec.rvW5m : rec.rvW1h;
		if (rvW === null || !Number.isFinite(rvW) || rvW <= 0) return null;
		const wBlend =
			rec.pitSviW !== null && cfg.wRvIv < 1
				? blendTotalVariance(rvW, rec.pitSviW, cfg.wRvIv)
				: rvW;
		if (wBlend === null || wBlend <= 0) return null;
		const sigmaAdj = Math.sqrt(wBlend / rawTYears) * cfg.volScale;
		const driftAnn = resolveBarrierDrift(
			cfg.driftMode,
			rec.cand.trailingDrift7dAnn,
			rec.carryDriftAnn,
		);
		const stepYears = cfg.stepMinutes / (365 * 1440);
		return {
			pGbm: oneTouchDriftedGbmProb(
				rec.cand.spot,
				rec.cand.barrier,
				sigmaAdj,
				rawTYears,
				rec.cand.touchDir,
				driftAnn,
				stepYears,
			),
			pSvT3: oneTouchStudentT3ScaleMixtureProb(
				rec.cand.spot,
				rec.cand.barrier,
				sigmaAdj,
				rawTYears,
				rec.cand.touchDir,
				driftAnn,
				stepYears,
			),
		};
	};

	const fitBarrierGrid = (
		rvSources: readonly ("5m" | "1h")[],
		wGrid: readonly number[],
		scaleGrid: readonly number[],
		blendT3Grid: readonly number[],
		driftGrid: readonly BarrierDriftMode[],
		stepGrid: readonly (1 | 5)[],
	): { readonly params: BarrierGridParams; readonly devLL: number } => {
		let bestParams: BarrierGridParams = {
			rvSource: "5m",
			wRvIv: 0.5,
			volScale: 1,
			blendT3: 0.25,
			driftMode: "zero",
			stepMinutes: 1,
		};
		let bestLoss = Number.POSITIVE_INFINITY;
		if (devIndices.length === 0) {
			return { params: bestParams, devLL: Number.NaN };
		}
		for (const rvSource of rvSources) {
			for (const wRvIv of wGrid) {
				for (const volScale of scaleGrid) {
					for (const driftMode of driftGrid) {
						for (const stepMinutes of stepGrid) {
							const baseCfg = {
								rvSource,
								wRvIv,
								volScale,
								driftMode,
								stepMinutes,
							};
							const precomp: Array<{
								pGbm: number;
								pSvT3: number;
								outcome: 0 | 1;
							}> = [];
							for (const idx of devIndices) {
								const rec = pairedRecords[idx] as BarrierPairedRecord;
								const pair = evalBarrierGridProb(rec, baseCfg);
								if (pair) {
									precomp.push({
										pGbm: pair.pGbm,
										pSvT3: pair.pSvT3,
										outcome: rec.cand.outcome,
									});
								}
							}
							if (precomp.length === 0) continue;
							for (const blendT3 of blendT3Grid) {
								let sumLoss = 0;
								for (const row of precomp) {
									const p = (1 - blendT3) * row.pGbm + blendT3 * row.pSvT3;
									sumLoss += computeLogLoss(p, row.outcome);
								}
								const avgLoss = sumLoss / precomp.length;
								if (avgLoss < bestLoss) {
									bestLoss = avgLoss;
									bestParams = { ...baseCfg, blendT3 };
								}
							}
						}
					}
				}
			}
		}
		return { params: bestParams, devLL: bestLoss };
	};

	const vrpFit = fitBarrierGrid(
		["5m", "1h"],
		[0, 0.25, 0.5, 0.75, 1.0],
		[0.65, 0.75, 0.85, 0.95, 1.05],
		[0, 0.25, 0.5, 1.0],
		["zero"],
		[1],
	);
	const driftedVrpFit = fitBarrierGrid(
		["5m", "1h"],
		[0, 0.5, 1.0],
		[0.65, 0.75, 0.85, 0.95, 1.05],
		[0, 0.25, 0.5, 1.0],
		["zero", "carry", "shrunk_7d_pos05", "shrunk_7d_neg05", "shrunk_7d_pos15"],
		[1, 5],
	);

	const buildObsForGrid = (
		cfg: BarrierGridParams,
	): {
		readonly obs: CalibrationObservation[];
		readonly predByIdx: Map<number, number>;
	} => {
		const obs: CalibrationObservation[] = [];
		const predByIdx = new Map<number, number>();
		for (let i = 0; i < pairedRecords.length; i += 1) {
			const rec = pairedRecords[i] as BarrierPairedRecord;
			const rawTYears = (rec.cand.endMs - rec.cand.asOfMs) / (365 * DAY_MS);
			if (rawTYears <= 0) continue;
			const rvW = cfg.rvSource === "5m" ? rec.rvW5m : rec.rvW1h;
			if (rvW === null || rvW <= 0) continue;
			const wBlend =
				rec.pitSviW !== null && cfg.wRvIv < 1
					? blendTotalVariance(rvW, rec.pitSviW, cfg.wRvIv)
					: rvW;
			if (wBlend === null || wBlend <= 0) continue;
			const sigmaBlend = Math.sqrt(wBlend / rawTYears);
			const driftAnn = resolveBarrierDrift(
				cfg.driftMode,
				rec.cand.trailingDrift7dAnn,
				rec.carryDriftAnn,
			);
			const est = evaluateCryptoDistributionFairValue(
				{
					contractKind: "one_touch_barrier",
					touchDir: rec.cand.touchDir,
					barrier: rec.cand.barrier,
					alreadyTouched: false,
					spot: rec.cand.spot,
					spotObservedAtMs: rec.cand.spotObsMs,
					sigmaShortAnn: sigmaBlend,
					sigmaLongAnn: sigmaBlend,
					sigmaObservedAtMs: rec.cand.spotObsMs,
					expiryAtMs: rec.cand.endMs,
					asOfMs: rec.cand.asOfMs,
					diurnalVarianceMultiplier: 1,
					driftAnn,
					monitoringStepYears: cfg.stepMinutes / (365 * 1440),
					barrierPricingMode: "drifted_sv_t3_bgk",
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSpotAgeMs: 4 * HOUR_MS,
					maxSigmaAgeMs: 4 * HOUR_MS,
					blendWeightT3: cfg.blendT3,
					barrierVolScale: cfg.volScale,
				},
			);
			if (!est.ok) continue;
			predByIdx.set(i, est.pStar);
			obs.push({
				eventId: rec.cand.eventId,
				marketId: rec.cand.marketId,
				eventEndMs: rec.cand.endMs,
				modelProb: est.pStar,
				marketProb: rec.marketPrice,
				outcome: rec.cand.outcome,
				feeDescriptor: rec.cand.feeDescriptor,
			});
		}
		return { obs, predByIdx };
	};

	const vrpEval = buildObsForGrid(vrpFit.params);
	const driftedVrpEval = buildObsForGrid(driftedVrpFit.params);

	// Compact HOLDOUT diagnostics: signed bias, UP/DOWN & daily/weekly slices, vol ratios.
	const meanBias = (pairs: ReadonlyArray<{ p: number; y: 0 | 1 }>) =>
		pairs.length > 0
			? r4(pairs.reduce((s, x) => s + (x.p - x.y), 0) / pairs.length)
			: null;
	const meanBrier = (pairs: ReadonlyArray<{ p: number; y: 0 | 1 }>) =>
		pairs.length > 0
			? r4(pairs.reduce((s, x) => s + (x.p - x.y) ** 2, 0) / pairs.length)
			: null;
	const sliceStats = (idxs: readonly number[]) => {
		const mkt: Array<{ p: number; y: 0 | 1 }> = [];
		const naive: Array<{ p: number; y: 0 | 1 }> = [];
		const vrp: Array<{ p: number; y: 0 | 1 }> = [];
		for (const i of idxs) {
			const rec = pairedRecords[i] as BarrierPairedRecord;
			mkt.push({ p: rec.marketPrice, y: rec.cand.outcome });
			if (rec.pitSviP !== null) {
				naive.push({ p: rec.pitSviP, y: rec.cand.outcome });
			}
			const vp = vrpEval.predByIdx.get(i);
			if (vp !== undefined) vrp.push({ p: vp, y: rec.cand.outcome });
		}
		return {
			n: idxs.length,
			mktBr: meanBrier(mkt),
			mktBias: meanBias(mkt),
			naiveBias: meanBias(naive),
			vrpBr: meanBrier(vrp),
			vrpBias: meanBias(vrp),
		};
	};
	const holdoutUp = holdoutIndices.filter(
		(i) => (pairedRecords[i] as BarrierPairedRecord).cand.touchDir === "up",
	);
	const holdoutDown = holdoutIndices.filter(
		(i) => (pairedRecords[i] as BarrierPairedRecord).cand.touchDir === "down",
	);
	const holdoutDaily = holdoutIndices.filter(
		(i) => !(pairedRecords[i] as BarrierPairedRecord).cand.isWeekly,
	);
	const holdoutWeekly = holdoutIndices.filter(
		(i) => (pairedRecords[i] as BarrierPairedRecord).cand.isWeekly,
	);
	const ivOverRv5mVals: number[] = [];
	const rv5mOverRv1hVals: number[] = [];
	let mktGt95N = 0;
	for (const rec of pairedRecords) {
		if (rec.marketPrice >= 0.95) mktGt95N += 1;
		if (rec.rvW5m && rec.rvW5m > 0 && rec.pitSviW && rec.pitSviW > 0) {
			ivOverRv5mVals.push(Math.sqrt(rec.pitSviW / rec.rvW5m));
		}
		if (rec.rvW5m && rec.rvW5m > 0 && rec.rvW1h > 0) {
			rv5mOverRv1hVals.push(Math.sqrt(rec.rvW5m / rec.rvW1h));
		}
	}
	const barrierDiagnostics = {
		holdoutBias: {
			mkt: meanBias(
				holdoutIndices.map((i) => ({
					p: (pairedRecords[i] as BarrierPairedRecord).marketPrice,
					y: (pairedRecords[i] as BarrierPairedRecord).cand.outcome,
				})),
			),
			rv5m: meanBias(
				holdoutIndices.map((i) => ({
					p: (pairedRecords[i] as BarrierPairedRecord).rvP,
					y: (pairedRecords[i] as BarrierPairedRecord).cand.outcome,
				})),
			),
			naiveSvi: meanBias(
				holdoutIndices.flatMap((i) => {
					const rec = pairedRecords[i] as BarrierPairedRecord;
					return rec.pitSviP !== null
						? [{ p: rec.pitSviP, y: rec.cand.outcome }]
						: [];
				}),
			),
			sviDrifted: meanBias(
				holdoutIndices.flatMap((i) => {
					const rec = pairedRecords[i] as BarrierPairedRecord;
					return rec.pitSviDriftedP !== null
						? [{ p: rec.pitSviDriftedP, y: rec.cand.outcome }]
						: [];
				}),
			),
			vrp: meanBias(
				holdoutIndices.flatMap((i) => {
					const p = vrpEval.predByIdx.get(i);
					return p !== undefined
						? [{ p, y: (pairedRecords[i] as BarrierPairedRecord).cand.outcome }]
						: [];
				}),
			),
			driftedVrp: meanBias(
				holdoutIndices.flatMap((i) => {
					const p = driftedVrpEval.predByIdx.get(i);
					return p !== undefined
						? [{ p, y: (pairedRecords[i] as BarrierPairedRecord).cand.outcome }]
						: [];
				}),
			),
		},
		holdoutByDir: {
			up: sliceStats(holdoutUp),
			down: sliceStats(holdoutDown),
		},
		holdoutByHorizon: {
			daily: sliceStats(holdoutDaily),
			weekly: sliceStats(holdoutWeekly),
		},
		volRatios: {
			ivOverRv5m:
				ivOverRv5mVals.length > 0
					? r3(
							ivOverRv5mVals.reduce((a, b) => a + b, 0) / ivOverRv5mVals.length,
						)
					: null,
			rv5mOverRv1h:
				rv5mOverRv1hVals.length > 0
					? r3(
							rv5mOverRv1hVals.reduce((a, b) => a + b, 0) /
								rv5mOverRv1hVals.length,
						)
					: null,
			mktGt95N,
		},
		fitVrp: {
			rv: vrpFit.params.rvSource,
			w: vrpFit.params.wRvIv,
			sc: vrpFit.params.volScale,
			t3: vrpFit.params.blendT3,
			devLL: r4(vrpFit.devLL),
		},
		fitDriftedVrp: {
			rv: driftedVrpFit.params.rvSource,
			w: driftedVrpFit.params.wRvIv,
			sc: driftedVrpFit.params.volScale,
			t3: driftedVrpFit.params.blendT3,
			drift: driftedVrpFit.params.driftMode,
			stepM: driftedVrpFit.params.stepMinutes,
			devLL: r4(driftedVrpFit.devLL),
		},
	};

	// Cumulative barrier trials: 7 prior (spike.5050 + Slice 3b) + 3 new causal barrier variants = 10.
	const cumulativeTrials = 10;
	const notTested =
		"oracle-basis ticks, MERGE recycling, live L2 queue fills, SOL/XRP barriers";
	const summaries: CompactCalibrationSummary[] = [
		compactReport(
			evaluateFairValueCalibration(rvObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope:
					"BTC/ETH daily/weekly barrier Binance 5m RV+diurnal GBM+t3",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(rvObs),
			"barrier_binance_rv_5m_diurnal_gbm_t3",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(pitSviObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH daily/weekly barrier PIT Deribit SVI reflection",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(pitSviObs),
			"barrier_deribit_pit_svi_reflection",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(sviDriftedObs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH barrier PIT SVI IV drifted SV-t3 BGK-1m",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(sviDriftedObs),
			"barrier_svi_iv_drifted_t3_bgk",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(vrpEval.obs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH barrier DEV-fit RV+IV VRP SV-t3 BGK-1m",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(vrpEval.obs),
			"barrier_rv_iv_vrp_t3_bgk",
			{ includeVal: true },
		),
		compactReport(
			evaluateFairValueCalibration(driftedVrpEval.obs, {
				modelId: cryptoDistributionFairValueModel.modelId,
				modelSemver: cryptoDistributionFairValueModel.modelSemver,
				testedScope: "BTC/ETH barrier DEV-fit RV+IV VRP drifted SV-t3 BGK",
				notTested,
				trialCount: cumulativeTrials,
				minEvents: 100,
			}),
			evaluateNetOfFeeCalibration(driftedVrpEval.obs),
			"barrier_rv_iv_drifted_vrp_t3_bgk",
			{ includeVal: true },
		),
	];

	return {
		mode: "crypto-barrier-oos",
		scannedEvents,
		matchedEvents: matchedEventsSet.size,
		matchedMarkets: rvObs.length,
		horizonBreakdown: {
			dailyEvents: dailyEventsSet.size,
			weeklyEvents: weeklyEventsSet.size,
		},
		barrierCoverage,
		pitSviCoverage,
		priceTiers,
		httpErrors,
		errorsBySource,
		trialAccounting: {
			inRunVariants: 5,
			priorTrials: 7,
			cumulativeTrials,
			tBonfCumulative: r3(bonferroniTThreshold(cumulativeTrials)),
		},
		barrierDiagnostics,
		approximations:
			"Drifted SV-t3 uses Maxwell-Boltzmann scale mixture + BGK shift; Binance 1m refines spot & sub-5m pre-touch; PIT Deribit uses sticky-IV tYears.",
		reopenContext:
			"Reopens trader-0xdb5/0x6916cc00/0xf705fa04 & spike.5050 under anti-false-kill rail; live capital stays BLOCK RELEASE.",
		summaries,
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

export async function runCryptoDeribitSviLive(
	deps: { readonly fetchImpl?: typeof fetch; readonly nowMs?: number } = {},
): Promise<{
	readonly mode: "crypto-deribit-svi-live";
	readonly verdict: "UNPROVEN";
	readonly fittedExpiries: number;
	readonly matchedStrikes: number;
	readonly bracketedStrikes: number;
	readonly singleScaledStrikes: number;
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

	const spotByCcy = new Map<"BTC" | "ETH", { spot: number; obsMs: number }>();
	const profileByCcy = new Map<"BTC" | "ETH", DiurnalVarianceProfile>();
	await Promise.all(
		(["BTC", "ETH"] as const).map(async (ccy) => {
			const sym: "BTCUSDT" | "ETHUSDT" = ccy === "BTC" ? "BTCUSDT" : "ETHUSDT";
			const klines = await fetchBinance5mKlinesRange(
				sym,
				nowMs - 14 * DAY_MS,
				nowMs,
				fetchImpl,
				recordErr,
			);
			const last = klines[klines.length - 1];
			if (last && last.close > 0 && last.closeMs <= nowMs) {
				spotByCcy.set(ccy, { spot: last.close, obsMs: last.closeMs });
			}
			const hourly = aggregateKlinesToHourlyRv(klines);
			const samples: HourlyVarianceSample[] = hourly
				.filter((h) => h.hourStartMs + HOUR_MS <= nowMs)
				.map((h) => ({ hourStartMs: h.hourStartMs, variance: h.rvSumSq }));
			profileByCcy.set(ccy, buildCausalDiurnalVarianceProfile(samples, nowMs));
		}),
	);

	interface FittedExpiry {
		currency: "BTC" | "ETH";
		expiryMs: number;
		tYears: number;
		forward: number;
		indexPrice: number;
		observedAtMs: number;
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
		const byExp = new Map<
			number,
			{
				forward: number;
				indexPrice: number;
				minCreationMs: number;
				pts: SviFitPoint[];
			}
		>();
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
			const rawIndex = Number(row.estimated_delivery_price);
			const indexPrice =
				Number.isFinite(rawIndex) && rawIndex > 0 ? rawIndex : forward;
			const rawCreation = Number(row.creation_timestamp);
			const creationMs =
				Number.isFinite(rawCreation) && rawCreation > 0
					? Math.min(nowMs, rawCreation)
					: nowMs;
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
			const bucket = byExp.get(expiryMs) ?? {
				forward,
				indexPrice,
				minCreationMs: creationMs,
				pts: [],
			};
			if (creationMs < bucket.minCreationMs) bucket.minCreationMs = creationMs;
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
				indexPrice: data.indexPrice,
				observedAtMs: data.minCreationMs,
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
	let bracketedStrikes = 0;
	let singleScaledStrikes = 0;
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
				const ccyFitted = fitted
					.filter((f) => f.currency === ccy)
					.sort((a, b) => a.expiryMs - b.expiryMs);
				const lowers = ccyFitted.filter((f) => f.expiryMs <= endMs);
				const uppers = ccyFitted.filter((f) => f.expiryMs >= endMs);
				const lower = lowers[lowers.length - 1] ?? null;
				const upper = uppers[0] ?? null;
				const profile = profileByCcy.get(ccy) ?? {
					weekdayWeights: Array.from({ length: 24 }, () => 1),
					weekendWeights: Array.from({ length: 24 }, () => 1),
					weekendToWeekdayRatio: 1,
				};
				const liveSpot = spotByCcy.get(ccy);
				const tPoly = (endMs - nowMs) / (365 * DAY_MS);

				let est: ReturnType<typeof evaluateCryptoDistributionFairValue> | null =
					null;
				let usedBracket = false;
				if (lower && upper && lower.expiryMs < upper.expiryMs) {
					const alpha = computeDiurnalVarianceFraction(
						nowMs,
						lower.expiryMs,
						endMs,
						upper.expiryMs,
						profile,
					);
					const refIndex =
						lower.indexPrice * (upper.indexPrice / lower.indexPrice) ** alpha;
					const basis =
						liveSpot && refIndex > 0
							? Math.min(1.05, Math.max(0.95, liveSpot.spot / refIndex))
							: 1;
					const targetForward =
						lower.forward * (upper.forward / lower.forward) ** alpha * basis;
					const bEst = evaluateCryptoDistributionFairValue(
						{
							contractKind: "digital_above",
							direction: spec.direction,
							strike: spec.strike,
							spot: liveSpot?.spot ?? targetForward,
							spotObservedAtMs: liveSpot?.obsMs ?? nowMs,
							sigmaShortAnn: 0.5,
							sigmaObservedAtMs: liveSpot?.obsMs ?? nowMs,
							expiryAtMs: endMs,
							asOfMs: nowMs,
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
								targetForward,
							},
						},
						{
							...cryptoDistributionFairValueModel.defaultParams,
							maxSpotAgeMs: 600_000,
							maxSigmaAgeMs: 600_000,
							maxSviAgeMs: 300_000,
						},
					);
					if (bEst.ok) {
						est = bEst;
						usedBracket = true;
					}
				}

				if (!est) {
					const match = ccyFitted
						.filter((f) => {
							const ratio = f.tYears / tPoly;
							return ratio >= 1 / 3 && ratio <= 3;
						})
						.sort(
							(a, b) =>
								Math.abs(a.expiryMs - endMs) - Math.abs(b.expiryMs - endMs),
						)[0];
					if (!match) continue;
					const basis =
						liveSpot && match.indexPrice > 0
							? Math.min(1.05, Math.max(0.95, liveSpot.spot / match.indexPrice))
							: 1;
					const relDiurnal =
						computeDiurnalVarianceMultiplier(nowMs, endMs, profile) /
						Math.max(
							1e-6,
							computeDiurnalVarianceMultiplier(nowMs, match.expiryMs, profile),
						);
					const sEst = evaluateCryptoDistributionFairValue(
						{
							contractKind: "digital_above",
							direction: spec.direction,
							strike: spec.strike,
							spot: liveSpot?.spot ?? match.forward * basis,
							spotObservedAtMs: liveSpot?.obsMs ?? nowMs,
							sigmaShortAnn: 0.5,
							sigmaObservedAtMs: liveSpot?.obsMs ?? nowMs,
							expiryAtMs: endMs,
							asOfMs: nowMs,
							diurnalVarianceMultiplier: relDiurnal,
							sviSlice: {
								...match.svi,
								forward: match.forward * basis,
								tYears: match.tYears,
								observedAtMs: match.observedAtMs,
							},
						},
						{
							...cryptoDistributionFairValueModel.defaultParams,
							maxSpotAgeMs: 600_000,
							maxSigmaAgeMs: 600_000,
							maxSviAgeMs: 300_000,
							maxSviTimeRatio: 3,
						},
					);
					if (!sEst.ok) continue;
					est = sEst;
				}
				matchedStrikes += 1;
				if (usedBracket) bracketedStrikes += 1;
				else singleScaledStrikes += 1;
				sumAbsErr += Math.abs(est.pStar - polyMid);
			}
		}
	}

	return {
		mode: "crypto-deribit-svi-live",
		verdict: "UNPROVEN",
		fittedExpiries: fitted.length,
		matchedStrikes,
		bracketedStrikes,
		singleScaledStrikes,
		durrlemanPassRate: fitted.length > 0 ? r4(sumPass / fitted.length) : null,
		sviFitRmseVol: fitted.length > 0 ? r4(sumRmseVol / fitted.length) : null,
		maeVsPolyMid: matchedStrikes > 0 ? r4(sumAbsErr / matchedStrikes) : null,
		httpErrors,
		note: "Live cross-sectional Deribit bid/ask inverse Black-76 SVI diagnostic (bracketing variance interpolation + Binance USDT basis/diurnal); UNPROVEN for edge until settled event-clustered holdout.",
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
	const forecastDailyMaxC = new Map<
		string,
		Map<string, { maxTempC: number; maxTempHourIdx: number }>
	>();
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
		const byDate = new Map<
			string,
			{ maxTempC: number; maxTempHourIdx: number }
		>();
		for (let i = 0; i < Math.min(times.length, temps.length); i += 1) {
			const ts = String(times[i] ?? "");
			const dateKey = ts.slice(0, 10);
			const hourIdx = Number(ts.slice(11, 13));
			const rawTemp = temps[i];
			if (
				dateKey.length !== 10 ||
				!Number.isInteger(hourIdx) ||
				hourIdx < 0 ||
				hourIdx > 23 ||
				typeof rawTemp !== "number" ||
				!Number.isFinite(rawTemp)
			) {
				continue;
			}
			const prev = byDate.get(dateKey);
			if (!prev) {
				byDate.set(dateKey, { maxTempC: rawTemp, maxTempHourIdx: hourIdx });
			} else if (rawTemp > prev.maxTempC) {
				prev.maxTempC = rawTemp;
				prev.maxTempHourIdx = hourIdx;
			}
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
		forecastIssuedAtMs: number | null;
	}

	const selectedBrackets: SelectedWeatherBracket[] = [];
	for (const we of weatherEvents) {
		const stationObs = metarByIcao.get(we.icao);
		if (!stationObs || stationObs.length === 0) continue;
		const [yrStr, moStr, dyStr] = we.localDateStr.split("-");
		const yr = Number(yrStr);
		const mo = Number(moStr);
		const dy = Number(dyStr);
		const asOfMs =
			resolveLocalDateTimeUtcMs(yr, mo, dy, 15, 0, we.timeZone) ??
			we.dayStartUtcMs + 15 * HOUR_MS;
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

		const fcEntry =
			forecastDailyMaxC.get(we.icao)?.get(we.localDateStr) ?? null;
		const fcNative =
			fcEntry !== null
				? we.unit === "C"
					? fcEntry.maxTempC
					: (fcEntry.maxTempC * 9) / 5 + 32
				: null;
		const maxTempValidUtcMs =
			fcEntry !== null
				? (resolveLocalDateTimeUtcMs(
						yr,
						mo,
						dy,
						fcEntry.maxTempHourIdx,
						0,
						we.timeZone,
					) ?? we.dayStartUtcMs + fcEntry.maxTempHourIdx * HOUR_MS)
				: null;
		const fcIssuedAtMs =
			maxTempValidUtcMs !== null ? maxTempValidUtcMs - 24 * HOUR_MS : null;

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
				forecastIssuedAtMs: fcIssuedAtMs,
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

		if (item.forecastHighNative !== null && item.forecastIssuedAtMs !== null) {
			const mSyn = evaluateWeatherMetarDistributionFairValue(
				{
					...baseState,
					forecast: {
						forecastHigh: item.forecastHighNative,
						forecastSigma: item.event.unit === "C" ? 1.5 : 2.7,
						issuedAtMs: item.forecastIssuedAtMs,
					},
				},
				{
					...weatherMetarDistributionFairValueModel.defaultParams,
					maxForecastAgeMs: 41 * HOUR_MS,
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
// Priority 2 sports OOS runner (football-data.co.uk 2026/27 soccer 3-way)
// ---------------------------------------------------------------------------

interface SoccerLeagueSpec {
	readonly code: "E0" | "E1" | "SP1" | "D1" | "I1" | "F1";
	readonly tagId: number;
	readonly slugPrefix: string;
}

const SOCCER_LEAGUES: readonly SoccerLeagueSpec[] = [
	{ code: "E0", tagId: 82, slugPrefix: "epl" },
	{ code: "E1", tagId: 102643, slugPrefix: "elc" },
	{ code: "SP1", tagId: 780, slugPrefix: "lal" },
	{ code: "D1", tagId: 1494, slugPrefix: "bun" },
	{ code: "I1", tagId: 101962, slugPrefix: "sea" },
	{ code: "F1", tagId: 102070, slugPrefix: "fl1" },
];

const TEAM_ALIASES: Readonly<Record<string, string>> = {
	"man united": "manchester united",
	"man utd": "manchester united",
	"man city": "manchester city",
	"nott m forest": "nottingham forest",
	"nottm forest": "nottingham forest",
	wolves: "wolverhampton wanderers",
	spurs: "tottenham hotspur",
	tottenham: "tottenham hotspur",
	brighton: "brighton hove albion",
	newcastle: "newcastle united",
	leeds: "leeds united",
	leicester: "leicester city",
	"sheff utd": "sheffield united",
	"sheffield utd": "sheffield united",
	"sheff wed": "sheffield wednesday",
	"sheffield wed": "sheffield wednesday",
	qpr: "queens park rangers",
	"west ham": "west ham united",
	"west brom": "west bromwich albion",
	"ath madrid": "atletico madrid",
	atletico: "atletico madrid",
	"ath bilbao": "athletic club",
	"athletic bilbao": "athletic club",
	betis: "real betis",
	sociedad: "real sociedad",
	espanol: "espanyol",
	vallecano: "rayo vallecano",
	"ein frankfurt": "eintracht frankfurt",
	mgladbach: "borussia monchengladbach",
	monchengladbach: "borussia monchengladbach",
	leverkusen: "bayer leverkusen",
	dortmund: "borussia dortmund",
	"bayern munich": "bayern munchen",
	"bayern munchen": "bayern munchen",
	inter: "internazionale",
	"inter milan": "internazionale",
	"inter milano": "internazionale",
	"internazionale milano": "internazionale",
	milan: "milan",
	"ac milan": "milan",
	verona: "hellas verona",
	psg: "paris saint germain",
	"paris sg": "paris saint germain",
	"paris fc": "paris fc",
	"st etienne": "saint etienne",
	marseille: "olympique marseille",
	lyon: "olympique lyonnais",
	lyonnais: "olympique lyonnais",
	rennes: "stade rennais",
	brest: "stade brestois",
	reims: "stade de reims",
};

const TEAM_STOP_TOKENS = new Set([
	"fc",
	"afc",
	"cf",
	"sc",
	"ac",
	"sv",
	"fsv",
	"tsv",
	"vfb",
	"vfl",
	"ssc",
	"us",
	"ud",
	"cd",
	"rc",
	"rcd",
	"as",
	"ogc",
	"rb",
	"bsc",
	"fk",
	"sk",
	"ss",
	"calcio",
	"club",
	"de",
	"la",
	"el",
	"balompie",
	"04",
	"05",
	"07",
	"09",
	"29",
	"98",
	"1846",
	"1899",
	"1904",
	"1907",
	"1909",
	"1913",
]);

const NON_DISTINCTIVE_TOKENS = new Set([
	"manchester",
	"sheffield",
	"bristol",
	"real",
	"atletico",
	"athletic",
	"borussia",
	"west",
	"east",
	"north",
	"south",
	"saint",
	"san",
	"santa",
	"new",
	"stade",
	"olympique",
	"sporting",
	"racing",
	"inter",
	"milan",
	"united",
	"city",
	"town",
	"rovers",
	"wanderers",
	"albion",
	"hotspur",
	"county",
	"forest",
	"park",
	"rangers",
	"palace",
	"villa",
	"crystal",
	"union",
	"dynamo",
	"paris",
]);

function normalizeTeamName(raw: string): string {
	const ascii = raw
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/&/g, " and ")
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
	if (TEAM_ALIASES[ascii]) return TEAM_ALIASES[ascii] as string;
	const stripped = ascii
		.split(" ")
		.filter((t) => t.length > 0 && !TEAM_STOP_TOKENS.has(t))
		.join(" ");
	if (TEAM_ALIASES[stripped]) return TEAM_ALIASES[stripped] as string;
	return ascii;
}

function teamCoreTokens(raw: string): string[] {
	const norm = normalizeTeamName(raw);
	const toks = norm.split(" ").filter((t) => t.length > 0);
	const filtered = toks.filter((t) => !TEAM_STOP_TOKENS.has(t));
	return filtered.length > 0 ? filtered : toks;
}

export function teamsMatch(fdName: string, polyName: string): boolean {
	const nFd = normalizeTeamName(fdName);
	const nPoly = normalizeTeamName(polyName);
	if (!nFd || !nPoly) return false;
	if (nFd === nPoly) return true;
	const tFd = teamCoreTokens(fdName);
	const tPoly = teamCoreTokens(polyName);
	if (tFd.length === 0 || tPoly.length === 0) return false;
	const uFd = [...new Set(tFd)].sort();
	const uPoly = [...new Set(tPoly)].sort();
	if (uFd.length === uPoly.length && uFd.every((tok, i) => tok === uPoly[i])) {
		return true;
	}
	if (
		uFd.length === 1 &&
		!NON_DISTINCTIVE_TOKENS.has(uFd[0] as string) &&
		uPoly.includes(uFd[0] as string)
	) {
		return true;
	}
	if (
		uPoly.length === 1 &&
		!NON_DISTINCTIVE_TOKENS.has(uPoly[0] as string) &&
		uFd.includes(uPoly[0] as string)
	) {
		return true;
	}
	return false;
}

function resolveLocalDateTimeUtcMs(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timeZone: string,
): number | null {
	const midnight = resolveLocalMidnightUtcMs(year, month, day, timeZone);
	if (midnight === null) return null;
	const target = Date.UTC(year, month - 1, day, hour, minute, 0);
	let cand = midnight + hour * HOUR_MS + minute * 60_000;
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

interface ParsedSoccerCsvRow {
	readonly league: SoccerLeagueSpec["code"];
	readonly kickoffMs: number;
	readonly homeTeam: string;
	readonly awayTeam: string;
	readonly fthg: number;
	readonly ftag: number;
	readonly ftr: "H" | "D" | "A";
	readonly hthg: number;
	readonly htag: number;
	readonly preCloseQuotes: readonly SharpSportsBookQuote[];
	readonly closingQuotes: readonly SharpSportsBookQuote[];
}

function parseBookQuote(
	bookId: string,
	weight: number,
	oh: string | undefined,
	od: string | undefined,
	oa: string | undefined,
	observedAtMs: number,
): SharpSportsBookQuote | null {
	const h = Number(oh);
	const d = Number(od);
	const a = Number(oa);
	if (
		!Number.isFinite(h) ||
		!Number.isFinite(d) ||
		!Number.isFinite(a) ||
		h <= 1.01 ||
		d <= 1.01 ||
		a <= 1.01
	) {
		return null;
	}
	return {
		bookId,
		homeImpliedProb: 1 / h,
		drawImpliedProb: 1 / d,
		awayImpliedProb: 1 / a,
		weight,
		observedAtMs,
	};
}

function parseFootballDataCsv(
	csv: string,
	league: SoccerLeagueSpec["code"],
): ParsedSoccerCsvRow[] {
	const cleaned = csv.replace(/^\uFEFF/, "");
	const lines = cleaned.split(/\r?\n/);
	if (lines.length < 2) return [];
	const headers = (lines[0] ?? "").split(",").map((h) => h.trim());
	const col = (name: string): number => headers.indexOf(name);
	const iDate = col("Date");
	const iTime = col("Time");
	const iHome = col("HomeTeam");
	const iAway = col("AwayTeam");
	const iFthg = col("FTHG");
	const iFtag = col("FTAG");
	const iFtr = col("FTR");
	const iHthg = col("HTHG");
	const iHtag = col("HTAG");
	if (
		iDate < 0 ||
		iHome < 0 ||
		iAway < 0 ||
		iFthg < 0 ||
		iFtag < 0 ||
		iFtr < 0 ||
		iHthg < 0 ||
		iHtag < 0
	) {
		return [];
	}

	const preSpecs = [
		{ id: "bfe", w: 2, h: col("BFEH"), d: col("BFED"), a: col("BFEA") },
		{ id: "b365", w: 1, h: col("B365H"), d: col("B365D"), a: col("B365A") },
		{ id: "bv", w: 1, h: col("BVH"), d: col("BVD"), a: col("BVA") },
		{ id: "bw", w: 1, h: col("BWH"), d: col("BWD"), a: col("BWA") },
	];
	const closeSpecs = [
		{ id: "bfe", w: 2, h: col("BFECH"), d: col("BFECD"), a: col("BFECA") },
		{ id: "b365", w: 1, h: col("B365CH"), d: col("B365CD"), a: col("B365CA") },
		{ id: "bv", w: 1, h: col("BVCH"), d: col("BVCD"), a: col("BVCA") },
		{ id: "bw", w: 1, h: col("BWCH"), d: col("BWCD"), a: col("BWCA") },
	];

	const out: ParsedSoccerCsvRow[] = [];
	for (let r = 1; r < lines.length; r += 1) {
		const line = lines[r]?.trim();
		if (!line) continue;
		const cells = line.split(",");
		const dateRaw = cells[iDate]?.trim() ?? "";
		const dMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(dateRaw);
		if (!dMatch) continue;
		const day = Number(dMatch[1]);
		const mon = Number(dMatch[2]);
		const rawYr = Number(dMatch[3]);
		const year = rawYr < 100 ? 2000 + rawYr : rawYr;
		const timeRaw = (iTime >= 0 ? cells[iTime]?.trim() : "") || "15:00";
		const tMatch = /^(\d{1,2}):(\d{2})$/.exec(timeRaw);
		const hour = tMatch ? Number(tMatch[1]) : 15;
		const min = tMatch ? Number(tMatch[2]) : 0;
		const kickoffMs = resolveLocalDateTimeUtcMs(
			year,
			mon,
			day,
			hour,
			min,
			"Europe/London",
		);
		if (kickoffMs === null) continue;

		const homeTeam = cells[iHome]?.trim() ?? "";
		const awayTeam = cells[iAway]?.trim() ?? "";
		const fthg = Number(cells[iFthg]);
		const ftag = Number(cells[iFtag]);
		const hthg = Number(cells[iHthg]);
		const htag = Number(cells[iHtag]);
		const ftr = (cells[iFtr]?.trim() ?? "").toUpperCase();
		if (
			!homeTeam ||
			!awayTeam ||
			!Number.isInteger(fthg) ||
			!Number.isInteger(ftag) ||
			!Number.isInteger(hthg) ||
			!Number.isInteger(htag) ||
			fthg < 0 ||
			ftag < 0 ||
			hthg < 0 ||
			htag < 0 ||
			(ftr !== "H" && ftr !== "D" && ftr !== "A")
		) {
			continue;
		}

		const preCloseQuotes: SharpSportsBookQuote[] = [];
		for (const sp of preSpecs) {
			if (sp.h < 0 || sp.d < 0 || sp.a < 0) continue;
			const q = parseBookQuote(
				sp.id,
				sp.w,
				cells[sp.h],
				cells[sp.d],
				cells[sp.a],
				kickoffMs - 7 * HOUR_MS,
			);
			if (q) preCloseQuotes.push(q);
		}
		const closingQuotes: SharpSportsBookQuote[] = [];
		for (const sp of closeSpecs) {
			if (sp.h < 0 || sp.d < 0 || sp.a < 0) continue;
			const q = parseBookQuote(
				sp.id,
				sp.w,
				cells[sp.h],
				cells[sp.d],
				cells[sp.a],
				kickoffMs,
			);
			if (q) closingQuotes.push(q);
		}
		const hasBfePre = preCloseQuotes.some((q) => q.bookId === "bfe");
		const hasBfeClose = closingQuotes.some((q) => q.bookId === "bfe");
		if (!hasBfePre && !hasBfeClose) continue;

		out.push({
			league,
			kickoffMs,
			homeTeam,
			awayTeam,
			fthg,
			ftag,
			ftr,
			hthg,
			htag,
			preCloseQuotes,
			closingQuotes,
		});
	}
	return out;
}

interface GammaSoccerLeg {
	readonly marketId: string;
	readonly yesTokenId: string;
	readonly outcome: 0 | 1;
	readonly teamName: string | null;
	readonly isDraw: boolean;
	readonly feeDescriptor: VenueFeeDescriptor;
}

interface GammaSoccerEvent {
	readonly eventId: string;
	readonly league: SoccerLeagueSpec["code"];
	readonly kickoffMs: number;
	readonly homeLeg: GammaSoccerLeg;
	readonly drawLeg: GammaSoccerLeg;
	readonly awayLeg: GammaSoccerLeg;
	readonly polyResult: "H" | "D" | "A";
}

function parseGammaDateMs(raw: unknown): number {
	const s = String(raw ?? "").trim();
	if (!s) return Number.NaN;
	const norm = s.includes("T") ? s : s.replace(" ", "T").replace(/\+00$/, "Z");
	return Date.parse(norm);
}

export async function runSportsLiveOos(
	maxEvents: number,
	deps: { readonly fetchImpl?: typeof fetch; readonly nowMs?: number } = {},
): Promise<{
	readonly mode: "sports-live-oos";
	readonly scannedEvents: number;
	readonly matchedEvents: number;
	readonly footballDataCsvRows: number;
	readonly parityMismatches: number;
	readonly unmatchedGammaEvents: number;
	readonly httpErrors: number;
	readonly errorsBySource: Readonly<Record<string, number>>;
	readonly publicSourceCoverage: {
		readonly matchedByLeague: Readonly<Record<string, number>>;
		readonly pregameMatchedEvents: number;
		readonly halftimeMatchedEvents: number;
		readonly usSportsStatus: "UNPROVEN";
		readonly gaps: string;
	};
	readonly summaries: readonly CompactCalibrationSummary[];
}> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowMs = deps.nowMs ?? Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	let httpErrors = 0;
	const errorsBySource: Record<string, number> = {
		footballData: 0,
		gamma: 0,
		dataApi: 0,
	};
	const recordErr = (src: keyof typeof errorsBySource) => () => {
		httpErrors += 1;
		errorsBySource[src] = (errorsBySource[src] ?? 0) + 1;
	};

	const csvRowsByLeague = new Map<
		SoccerLeagueSpec["code"],
		ParsedSoccerCsvRow[]
	>();
	let footballDataCsvRows = 0;
	await mapLimit(SOCCER_LEAGUES, 3, async (lg) => {
		const csv = await fetchTextWithRetry(
			`${FOOTBALL_DATA_BASE}/${lg.code}.csv`,
			fetchImpl,
			recordErr("footballData"),
			20_000,
			3,
		);
		const rows = csv ? parseFootballDataCsv(csv, lg.code) : [];
		csvRowsByLeague.set(lg.code, rows);
		footballDataCsvRows += rows.length;
	});

	const matchedByLeague: Record<string, number> = {};
	const matchedPairs: Array<{
		readonly ev: GammaSoccerEvent;
		readonly fd: ParsedSoccerCsvRow;
	}> = [];
	let scannedEvents = 0;
	let parityMismatches = 0;
	let unmatchedGammaEvents = 0;

	const perLeagueLimit = Math.max(120, Math.ceil((maxEvents * 3) / 6));
	for (const lg of SOCCER_LEAGUES) {
		matchedByLeague[lg.code] = 0;
		const csvRows = csvRowsByLeague.get(lg.code) ?? [];
		if (csvRows.length === 0) continue;

		const grouped = new Map<
			string,
			{ kickoffMs: number; legsByMarketId: Map<string, GammaSoccerLeg> }
		>();
		for (let offset = 0; offset < 1200; offset += 100) {
			const url =
				`${GAMMA_API}/markets?closed=true&sports_market_types=moneyline` +
				`&tag_id=${lg.tagId}&limit=100&offset=${offset}&order=closedTime&ascending=false`;
			const raw = await fetchJsonWithRetry(url, fetchImpl, recordErr("gamma"));
			const markets = Array.isArray(raw) ? raw : [];
			if (markets.length === 0) break;
			for (const mkt of markets) {
				const m = mkt as Record<string, unknown>;
				const evs = Array.isArray(m.events) ? m.events : [];
				const evRec = (evs[0] ?? null) as Record<string, unknown> | null;
				const eventId = String(evRec?.id ?? "");
				const marketId = String(m.conditionId ?? m.id ?? "");
				if (!eventId || !marketId) continue;
				const kickoffMs = parseGammaDateMs(m.gameStartTime ?? evRec?.endDate);
				if (!Number.isFinite(kickoffMs) || kickoffMs > nowMs - 2 * HOUR_MS) {
					continue;
				}
				const outcomes = parseJsonStringArray(m.outcomes);
				const tokens = parseJsonStringArray(m.clobTokenIds);
				const prices = parseJsonStringArray(m.outcomePrices).map(Number);
				if (
					outcomes.length < 2 ||
					outcomes[0]?.trim().toLowerCase() !== "yes" ||
					tokens.length < 2 ||
					prices.length < 2 ||
					!tokens[0]
				) {
					continue;
				}
				const p0 = prices[0] ?? 0.5;
				const p1 = prices[1] ?? 0.5;
				if (!(p0 >= 0.99 && p1 <= 0.01) && !(p1 >= 0.99 && p0 <= 0.01)) {
					continue;
				}
				const outcome: 0 | 1 = p0 >= 0.99 ? 1 : 0;
				const q = String(m.question ?? "");
				const gTitle = String(m.groupItemTitle ?? "");
				const isDraw =
					/\bend in a draw\b/i.test(q) || /^draw\b/i.test(gTitle.trim());
				const winMatch = /^will\s+(.+?)\s+win\b/i.exec(q);
				const teamName = isDraw
					? null
					: winMatch?.[1]?.trim() || gTitle.trim() || null;
				if (!isDraw && !teamName) continue;

				const entry = grouped.get(eventId) ?? {
					kickoffMs,
					legsByMarketId: new Map<string, GammaSoccerLeg>(),
				};
				if (!entry.legsByMarketId.has(marketId)) {
					entry.legsByMarketId.set(marketId, {
						marketId,
						yesTokenId: tokens[0],
						outcome,
						teamName,
						isDraw,
						feeDescriptor: parseFeeDescriptor(
							m.feeSchedule ?? DEFAULT_SPORTS_FEE_DESC,
						),
					});
				}
				grouped.set(eventId, entry);
			}
			if (grouped.size >= perLeagueLimit || markets.length < 100) break;
		}

		for (const [eventId, entry] of grouped.entries()) {
			const legs = [...entry.legsByMarketId.values()];
			if (legs.length !== 3) continue;
			const drawLegs = legs.filter((l) => l.isDraw);
			const teamLegs = legs.filter((l) => !l.isDraw && l.teamName);
			const winners = legs.filter((l) => l.outcome === 1);
			if (
				drawLegs.length !== 1 ||
				teamLegs.length !== 2 ||
				winners.length !== 1
			) {
				continue;
			}
			scannedEvents += 1;
			const drawLeg = drawLegs[0] as GammaSoccerLeg;
			const t0 = teamLegs[0] as GammaSoccerLeg;
			const t1 = teamLegs[1] as GammaSoccerLeg;

			const matches = csvRows.filter((row) => {
				if (Math.abs(row.kickoffMs - entry.kickoffMs) > 20 * 60_000) {
					return false;
				}
				const direct =
					teamsMatch(row.homeTeam, t0.teamName ?? "") &&
					teamsMatch(row.awayTeam, t1.teamName ?? "");
				const swapped =
					teamsMatch(row.homeTeam, t1.teamName ?? "") &&
					teamsMatch(row.awayTeam, t0.teamName ?? "");
				return (direct || swapped) && !(direct && swapped);
			});
			if (matches.length !== 1) {
				unmatchedGammaEvents += 1;
				continue;
			}
			const fd = matches[0] as ParsedSoccerCsvRow;
			const t0IsHome =
				teamsMatch(fd.homeTeam, t0.teamName ?? "") &&
				teamsMatch(fd.awayTeam, t1.teamName ?? "");
			const homeLeg = t0IsHome ? t0 : t1;
			const awayLeg = t0IsHome ? t1 : t0;
			const polyResult: "H" | "D" | "A" =
				homeLeg.outcome === 1 ? "H" : drawLeg.outcome === 1 ? "D" : "A";
			if (polyResult !== fd.ftr) {
				parityMismatches += 1;
				continue;
			}
			matchedPairs.push({
				ev: {
					eventId,
					league: lg.code,
					kickoffMs: fd.kickoffMs,
					homeLeg,
					drawLeg,
					awayLeg,
					polyResult,
				},
				fd,
			});
		}
	}

	matchedPairs.sort((a, b) => b.fd.kickoffMs - a.fd.kickoffMs);
	const capped = matchedPairs.slice(0, maxEvents);
	for (const pair of capped) {
		matchedByLeague[pair.ev.league] =
			(matchedByLeague[pair.ev.league] ?? 0) + 1;
	}
	const priceTiers: PriceTierCounts = {
		bucket300: 0,
		nobucket24h: 0,
		interval1m: 0,
		empty: 0,
	};

	const preObs: CalibrationObservation[] = [];
	const htObs: CalibrationObservation[] = [];
	const preEvents = new Set<string>();
	const htEvents = new Set<string>();

	await mapLimit(capped, 6, async ({ ev, fd }) => {
		const legs = [
			{
				kind: "regulation_three_way_home" as const,
				leg: ev.homeLeg,
			},
			{
				kind: "regulation_three_way_draw" as const,
				leg: ev.drawLeg,
			},
			{
				kind: "regulation_three_way_away" as const,
				leg: ev.awayLeg,
			},
		];

		if (fd.preCloseQuotes.some((q) => q.bookId === "bfe")) {
			const asOfMs = fd.kickoffMs - HOUR_MS;
			const asOfSec = Math.floor(asOfMs / 1000);
			const prices = await Promise.all(
				legs.map((x) =>
					fetchCausalMarketPrice(
						x.leg.yesTokenId,
						asOfSec,
						nowSec,
						fetchImpl,
						recordErr("dataApi"),
						priceTiers,
					),
				),
			);
			const localObs: CalibrationObservation[] = [];
			for (let i = 0; i < 3; i += 1) {
				const pt = prices[i];
				const item = legs[i];
				if (!pt || !item) break;
				const est = evaluateSportsGameStateFairValue(
					{
						sport: "soccer",
						checkpoint: "pregame",
						marketKind: item.kind,
						sharpQuotes: fd.preCloseQuotes,
						asOfMs,
					},
					{
						...sportsGameStateFairValueModel.defaultParams,
						maxPriorAgeMs: 24 * HOUR_MS,
					},
				);
				if (!est.ok) break;
				localObs.push({
					eventId: ev.eventId,
					marketId: item.leg.marketId,
					eventEndMs: fd.kickoffMs + 2 * HOUR_MS,
					modelProb: est.pStar,
					marketProb: pt.price,
					outcome: item.leg.outcome,
					feeDescriptor: item.leg.feeDescriptor,
				});
			}
			if (localObs.length === 3) {
				preEvents.add(ev.eventId);
				preObs.push(...localObs);
			}
		}

		if (fd.closingQuotes.some((q) => q.bookId === "bfe")) {
			const asOfMs = fd.kickoffMs + 55 * 60_000;
			const minSec = Math.floor((fd.kickoffMs + 45 * 60_000) / 1000);
			const maxSec = Math.floor(asOfMs / 1000);
			const prices = await Promise.all(
				legs.map((x) =>
					fetchCausalWindowPrice(
						x.leg.yesTokenId,
						minSec,
						maxSec,
						fetchImpl,
						recordErr("dataApi"),
					),
				),
			);
			const localObs: CalibrationObservation[] = [];
			for (let i = 0; i < 3; i += 1) {
				const pt = prices[i];
				const item = legs[i];
				if (!pt || !item) break;
				const est = evaluateSportsGameStateFairValue(
					{
						sport: "soccer",
						checkpoint: "halftime",
						marketKind: item.kind,
						sharpQuotes: fd.closingQuotes,
						scoreClock: {
							homeScore: fd.hthg,
							awayScore: fd.htag,
							remainingRegulationMin: 45,
							observedAtMs: fd.kickoffMs + 50 * 60_000,
						},
						asOfMs,
					},
					{
						...sportsGameStateFairValueModel.defaultParams,
						maxPriorAgeMs: 2 * HOUR_MS,
						maxGameStateAgeMs: 15 * 60_000,
					},
				);
				if (!est.ok) break;
				localObs.push({
					eventId: ev.eventId,
					marketId: item.leg.marketId,
					eventEndMs: fd.kickoffMs + 2 * HOUR_MS,
					modelProb: est.pStar,
					marketProb: pt.price,
					outcome: item.leg.outcome,
					feeDescriptor: item.leg.feeDescriptor,
				});
			}
			if (localObs.length === 3) {
				htEvents.add(ev.eventId);
				htObs.push(...localObs);
			}
		}
	});

	const notTested =
		"US NBA/NHL/NFL historical multi-book sharp/halftime odds (paid feeds unavailable), exact per-row book scrape timestamps, live L2 queue fills";
	return {
		mode: "sports-live-oos",
		scannedEvents,
		matchedEvents: capped.length,
		footballDataCsvRows,
		parityMismatches,
		unmatchedGammaEvents,
		httpErrors,
		errorsBySource,
		publicSourceCoverage: {
			matchedByLeague,
			pregameMatchedEvents: preEvents.size,
			halftimeMatchedEvents: htEvents.size,
			usSportsStatus: "UNPROVEN",
			gaps: "football-data.co.uk lacks per-row pre-close scrape timestamps & HT whistle UTC (assumed KO+50m); US NBA/NHL/NFL multi-book historical sharp & halftime odds unavailable without paid feeds (zero spend).",
		},
		summaries: [
			compactReport(
				evaluateFairValueCalibration(preObs, {
					modelId: sportsGameStateFairValueModel.modelId,
					modelSemver: sportsGameStateFairValueModel.modelSemver,
					testedScope:
						"2026/27 EU soccer 6-league T-60m Betfair+multi-book Shin 3-way",
					notTested,
					trialCount: 2,
					minEvents: 100,
				}),
				evaluateNetOfFeeCalibration(preObs, {
					defaultFee: DEFAULT_SPORTS_FEE_DESC,
				}),
				"soccer_pregame_betfair_shin",
			),
			compactReport(
				evaluateFairValueCalibration(htObs, {
					modelId: sportsGameStateFairValueModel.modelId,
					modelSemver: sportsGameStateFairValueModel.modelSemver,
					testedScope:
						"2026/27 EU soccer 6-league halftime Skellam + closing Betfair+multi-book",
					notTested,
					trialCount: 2,
					minEvents: 100,
				}),
				evaluateNetOfFeeCalibration(htObs, {
					defaultFee: DEFAULT_SPORTS_FEE_DESC,
				}),
				"soccer_halftime_skellam_betfair",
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
				val !== "crypto-barrier-oos" &&
				val !== "crypto-deribit-svi-live" &&
				val !== "weather-live-oos" &&
				val !== "sports-live-oos"
			) {
				throw new Error(`invalid --mode: ${String(val)}`);
			}
			mode = val;
			i += 1;
		} else if (flag === "--max-events") {
			maxEvents = Math.max(5, Math.min(1_200, Number(argv[i + 1]) || 460));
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
				: args.mode === "crypto-barrier-oos"
					? await runCryptoBarrierOos(args.maxEvents)
					: args.mode === "crypto-deribit-svi-live"
						? await runCryptoDeribitSviLive()
						: args.mode === "sports-live-oos"
							? await runSportsLiveOos(args.maxEvents)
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
