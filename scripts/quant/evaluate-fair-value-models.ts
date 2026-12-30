#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/evaluate-fair-value-models`
 * Purpose: Hosted `poly-sandbox` (Node 22 `--permission`) compatible OOS
 *   Brier/log-loss evaluation CLI for `app/src/features/fair-value/`.
 *   - `--mode fixture`: deterministic multi-vertical (crypto, weather, NegRisk)
 *     synthetic benchmark proving disjoint chronological splits, proper scoring,
 *     and compact `< 11,800 B` JSON output.
 *   - `--mode crypto-live-oos`: read-only public Gamma + Binance klines +
 *     Polymarket prices-history evaluator scoring `cryptoDistributionFairValueModel`
 *     against market mid across resolved crypto digital-above markets.
 * Scope: Read-only CLI under `scripts/quant/`; relative import of
 *   `../../app/src/features/fair-value` + safe Node builtins (`node:fs`, `node:path`,
 *   `node:url`) + global `fetch` only. Zero wallet/secret/write access.
 * Invariants:
 *   - Strict causal lookups (`closeMs <= asOfMs`, `price.t <= asOfSec`).
 *   - Result payload strictly capped `<= 11,800 B` (bug.5369 Cloudflare frame budget).
 *   - Anti-false-kill verdicts scoped strictly to tested model and sample.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type CalibrationObservation,
	cryptoDistributionFairValueModel,
	evaluateCryptoDistributionFairValue,
	evaluateFairValueCalibration,
	evaluateNegRiskParityFairValue,
	evaluateWeatherMetarDistributionFairValue,
	type FairValueCalibrationReport,
	normCdf,
} from "../../app/src/features/fair-value";

export const MAX_RESULT_BYTES = 11_800;

const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";

export interface EvaluateCliArgs {
	readonly mode: "fixture" | "crypto-live-oos";
	readonly maxEvents: number;
	readonly eventsPerVertical: number;
	readonly outFile: string | null;
}

interface CompactCalibrationSummary {
	readonly modelId: string;
	readonly modelSemver: string;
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
	readonly testedScope: string;
	readonly notTested: string;
}

const r4 = (v: number | null): number | null =>
	v === null || !Number.isFinite(v) ? null : Math.round(v * 10_000) / 10_000;

function compactReport(
	report: FairValueCalibrationReport,
): CompactCalibrationSummary {
	const h = report.splits.HOLDOUT;
	return {
		modelId: report.modelId,
		modelSemver: report.modelSemver,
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

/** Run deterministic multi-vertical fixture benchmark across chronological events. */
export function runFixtureBenchmark(eventsPerVertical = 600): {
	readonly mode: "fixture";
	readonly modelIds: readonly string[];
	readonly eventsPerVertical: number;
	readonly summaries: readonly CompactCalibrationSummary[];
} {
	const rng = makeSeededRng(5074);
	const baseMs = 1_760_000_000_000;
	const dayMs = 86_400_000;
	const count = Math.max(40, Math.floor(eventsPerVertical));

	const cryptoObs: CalibrationObservation[] = [];
	const weatherObs: CalibrationObservation[] = [];
	const negriskObs: CalibrationObservation[] = [];

	for (let i = 0; i < count; i += 1) {
		const expiryAtMs = baseMs + (i + 1) * dayMs;
		const asOfMs = expiryAtMs - 12 * 3_600_000;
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
			// Stale flat prior baseline lagging spot moves toward 0.50.
			const marketProb = clampMid(0.25 * cEst.pStar + 0.75 * 0.5);
			cryptoObs.push({
				eventId: `crypto-ev-${i}`,
				marketId: `crypto-mkt-${i}`,
				eventEndMs: expiryAtMs,
				modelProb: cEst.pStar,
				marketProb,
				outcome,
			});
		}

		const observedHigh = 20 + Math.round((rng() - 0.5) * 6);
		const hoursBeforeEnd = i % 2 === 0 ? 12 : 6;
		const weatherAsOfMs = expiryAtMs - hoursBeforeEnd * 3_600_000;
		const forecastHigh = observedHigh + (rng() < 0.5 ? 0.5 : 1.5);
		const wEst = evaluateWeatherMetarDistributionFairValue({
			unit: "C",
			bracketMinInclusive: observedHigh,
			bracketMaxInclusive: observedHigh + 1,
			stationUtcOffsetMin: 0,
			metarObs: [
				{
					obsAtMs: weatherAsOfMs - 7_200_000,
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
				issuedAtMs: weatherAsOfMs - 3_600_000,
			},
			asOfMs: weatherAsOfMs,
		});
		if (wEst.ok) {
			const outcome: 0 | 1 = rng() < wEst.pStar ? 1 : 0;
			// Stale pre-METAR flat prior baseline lagging routine observation updates.
			const marketProb = clampMid(0.25 * wEst.pStar + 0.75 * 0.5);
			weatherObs.push({
				eventId: `weather-ev-${i}`,
				marketId: `weather-mkt-${i}`,
				eventEndMs: expiryAtMs,
				modelProb: wEst.pStar,
				marketProb,
				outcome,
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
		],
		eventsPerVertical: count,
		summaries: [
			compactReport(
				evaluateFairValueCalibration(cryptoObs, {
					modelId: cryptoDistributionFairValueModel.modelId,
					modelSemver: cryptoDistributionFairValueModel.modelSemver,
					testedScope: "synthetic fixture digital_above vs stale flat prior",
					notTested: "live Polymarket L2 books, SVI smiles, trade P&L",
					trialCount: 3,
					minEvents,
				}),
			),
			compactReport(
				evaluateFairValueCalibration(weatherObs, {
					modelId: "weather-metar-distribution",
					modelSemver: "1.0.0",
					testedScope:
						"synthetic fixture daily-max bracket vs stale pre-METAR prior",
					notTested: "live station METAR feeds, NWP ensembles, trade P&L",
					trialCount: 3,
					minEvents,
				}),
			),
			compactReport(
				evaluateFairValueCalibration(negriskObs, {
					modelId: "negrisk-structural-parity",
					modelSemver: "1.0.0",
					testedScope:
						"synthetic fixture 3-leg simplex power_devig vs biased mid",
					notTested: "augmented NegRisk clauses, live L2 skew, trade P&L",
					trialCount: 3,
					minEvents,
				}),
			),
		],
	};
}

const EXCLUDED_NON_DIGITAL_ABOVE_RE =
	/\b(?:dip|hit|reach|touch|stay|dominance|green\s+days?|red\s+days?|market\s+cap|fdv|etf|block|difficulty|halving|hashrate)\b/i;

export function parseCryptoAboveTitle(title: string): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly strike: number;
	readonly direction: "above" | "below";
} | null {
	if (EXCLUDED_NON_DIGITAL_ABOVE_RE.test(title)) return null;
	const clean = title.replace(/,/g, "");
	const match =
		/\b(bitcoin|btc|ethereum|eth)\b.*?\b(above|below|over|under)\s+\$(\d+(?:\.\d+)?)\s*(k)?\b(?!%)/i.exec(
			clean,
		);
	if (!match) return null;
	const asset = (match[1] ?? "").toLowerCase();
	const verb = (match[2] ?? "").toLowerCase();
	const rawVal = Number(match[3]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
	const strike = match[4] ? rawVal * 1000 : rawVal;
	return {
		symbol: asset.startsWith("eth") ? "ETHUSDT" : "BTCUSDT",
		strike,
		direction: verb === "below" || verb === "under" ? "below" : "above",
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

interface DataApiPricePoint {
	readonly timestamp: number;
	readonly price: number;
}

async function fetchJsonWithCount(
	url: string,
	fetchImpl: typeof fetch,
	onError: () => void,
): Promise<unknown> {
	try {
		const res = await fetchImpl(url, {
			headers: { "User-Agent": "CogniPoly-FairValueEval/1.0" },
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) {
			onError();
			return null;
		}
		return await res.json();
	} catch {
		onError();
		return null;
	}
}

export async function runCryptoLiveOos(
	maxEvents: number,
	deps: { readonly fetchImpl?: typeof fetch; readonly nowMs?: number } = {},
): Promise<{
	readonly mode: "crypto-live-oos";
	readonly scannedEvents: number;
	readonly matchedMarkets: number;
	readonly httpErrors: number;
	readonly summary: CompactCalibrationSummary;
	readonly sanityNormalCheck: number;
}> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowMs = deps.nowMs ?? Date.now();
	let httpErrors = 0;
	const recordErr = () => {
		httpErrors += 1;
	};
	const nowSec = Math.floor(nowMs / 1000);
	const minEnd = new Date((nowSec - 45 * 86_400) * 1000).toISOString();
	const maxEnd = new Date((nowSec - 3_600) * 1000).toISOString();
	const url =
		`${GAMMA_API}/events?closed=true&limit=${Math.min(100, Math.max(10, maxEvents * 3))}` +
		`&end_date_min=${encodeURIComponent(minEnd)}&end_date_max=${encodeURIComponent(maxEnd)}` +
		"&tag_slug=crypto";
	const rawEvents = await fetchJsonWithCount(url, fetchImpl, recordErr);
	const events = Array.isArray(rawEvents) ? rawEvents : [];

	const obs: CalibrationObservation[] = [];
	let scannedEvents = 0;

	for (const ev of events) {
		if (scannedEvents >= maxEvents) break;
		const rec = ev as Record<string, unknown>;
		const eventId = String(rec.id ?? "");
		const markets = Array.isArray(rec.markets) ? rec.markets : [];
		if (!eventId || markets.length === 0) continue;
		scannedEvents += 1;

		for (const mkt of markets) {
			if (obs.length >= maxEvents * 2) break;
			const m = mkt as Record<string, unknown>;
			const question = String(m.question ?? m.title ?? "");
			const spec = parseCryptoAboveTitle(question);
			if (!spec) continue;
			const endMs = Date.parse(String(m.endDate ?? rec.endDate ?? ""));
			if (!Number.isFinite(endMs) || endMs > nowMs) continue;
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

			const asOfMs = endMs - 12 * 3_600_000;
			const asOfSec = Math.floor(asOfMs / 1000);
			const histParams = new URLSearchParams({
				token_id: tokens[0] ?? "",
				start: String(asOfSec - 14_400),
				end: String(asOfSec),
				bucket_seconds: "60",
			});
			const histUrl = `${DATA_API}/v2/prices-history?${histParams.toString()}`;
			const histRaw = (await fetchJsonWithCount(
				histUrl,
				fetchImpl,
				recordErr,
			)) as {
				data?: DataApiPricePoint[];
			} | null;
			const history = (Array.isArray(histRaw?.data) ? histRaw.data : [])
				.filter(
					(pt) =>
						Number.isFinite(pt.timestamp) &&
						pt.timestamp <= asOfSec &&
						Number.isFinite(pt.price) &&
						pt.price > 0 &&
						pt.price < 1,
				)
				.sort((a, b) => a.timestamp - b.timestamp);
			const latestPt = history[history.length - 1];
			if (!latestPt) continue;

			const klineStartMs = asOfMs - 7 * 86_400_000;
			const klineUrl =
				`${BINANCE_API}/api/v3/klines?symbol=${spec.symbol}&interval=1h` +
				`&startTime=${klineStartMs}&endTime=${asOfMs}&limit=200`;
			const klineRaw = await fetchJsonWithCount(klineUrl, fetchImpl, recordErr);
			const klines = (Array.isArray(klineRaw) ? klineRaw : []).filter((k) => {
				const row = k as unknown[];
				return Number(row[6]) <= asOfMs;
			}) as unknown[][];
			const closes = klines.map((k) => Number(k[4]));
			const lastKline = klines[klines.length - 1];
			if (!lastKline || closes.length < 24) continue;
			const spot = Number(lastKline[4]);
			const spotObsMs = Number(lastKline[6]);
			const sigma7d = realizedVolFromCloses(closes, 365 * 24);
			const sigma24h = realizedVolFromCloses(closes.slice(-25), 365 * 24);
			if (!sigma7d || !sigma24h || !Number.isFinite(spot) || spot <= 0)
				continue;

			const est = evaluateCryptoDistributionFairValue(
				{
					contractKind: "digital_above",
					direction: spec.direction,
					strike: spec.strike,
					spot,
					spotObservedAtMs: spotObsMs,
					sigmaShortAnn: sigma24h,
					sigmaLongAnn: sigma7d,
					sigmaObservedAtMs: spotObsMs,
					expiryAtMs: endMs,
					asOfMs,
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSpotAgeMs: 4 * 3_600_000,
					maxSigmaAgeMs: 4 * 3_600_000,
				},
			);
			if (!est.ok) continue;

			obs.push({
				eventId,
				marketId: String(m.conditionId ?? m.id ?? ""),
				eventEndMs: endMs,
				modelProb: est.pStar,
				marketProb: latestPt.price,
				outcome,
			});
		}
	}

	const report = evaluateFairValueCalibration(obs, {
		modelId: cryptoDistributionFairValueModel.modelId,
		modelSemver: cryptoDistributionFairValueModel.modelSemver,
		testedScope:
			"public Gamma resolved crypto digital_above at T-12h (BS+t3 RV)",
		notTested: "Deribit full-smile SVI, one-touch barriers, L2 ask/bid fees",
		trialCount: 1,
		minEvents: 30,
	});
	return {
		mode: "crypto-live-oos",
		scannedEvents,
		matchedMarkets: obs.length,
		httpErrors,
		summary: compactReport(report),
		sanityNormalCheck: Math.round(normCdf(0) * 100) / 100,
	};
}

export function parseArgs(argv: readonly string[]): EvaluateCliArgs {
	let mode: EvaluateCliArgs["mode"] = "fixture";
	let maxEvents = 40;
	let eventsPerVertical = 600;
	let outFile: string | null = null;
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--mode") {
			const val = argv[i + 1];
			if (val !== "fixture" && val !== "crypto-live-oos") {
				throw new Error(`invalid --mode: ${String(val)}`);
			}
			mode = val;
			i += 1;
		} else if (flag === "--max-events") {
			maxEvents = Math.max(5, Math.min(200, Number(argv[i + 1]) || 40));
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
			: await runCryptoLiveOos(args.maxEvents);
	const serialized = serializeCompact(payload);
	const target = args.outFile ?? process.env.POLY_RESEARCH_RESULT_FILE ?? null;
	if (target) {
		writeFileSync(resolve(target), serialized, "utf8");
	}
	process.stdout.write(`${serialized}\n`);
}

if (
	typeof process.argv[1] === "string" &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	main().catch((err) => {
		console.error(
			JSON.stringify({
				error: err instanceof Error ? err.message : String(err),
			}),
		);
		process.exit(1);
	});
}
