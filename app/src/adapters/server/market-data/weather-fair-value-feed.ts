// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/weather-fair-value-feed`
 * Purpose: Process-singleton-safe live NWP ensemble (Open-Meteo) plus routine
 *   AWC METAR adapter implementing `MarketMakerExternalFairPort` for daily
 *   airport-METAR temperature bucket markets.
 * Scope: Server-side adapter I/O only. Zero planner imports, zero database
 *   writes, zero hardcoded city coordinate tables.
 * Invariants:
 *   - LICENSE_GATE_FAIL_CLOSED: ships `disabled_license_gate` with zero
 *     outbound HTTP calls unless either a non-empty commercial `apiKey` is
 *     provided or `apiKey === undefined && allowNonCommercialFreeTier === true
 *     && isProductionOrLive === false` (default `isProductionOrLive = true`).
 *     Blank/whitespace `apiKey` never falls back to the free tier.
 *   - LAZY_AND_EMPTY_CLOSED: starts timers and fetches only once >= 1 valid
 *     `aviationweather.gov` weather market registers; clears all timers and
 *     caches immediately when `subs.size === 0` or `close()` runs.
 *   - WALL_CLOCK_OBSERVED_AT: delegates exact `min(runAvailabilityTimeMs,
 *     latestMetarObsMs)` timestamping to `computeWeatherBucketFair`.
 *   - ZERO_SECRET_LOGS: emits structured codes and timestamps only; never logs
 *     API keys or full URLs containing `apikey=`.
 * Links: work/items/task.1791071409
 * @public
 */

import type { VenueStreamState } from "@cogni/poly-market-provider";
import type {
	MarketMakerExternalFairFact,
	MarketMakerExternalFairMarketInfo,
	MarketMakerExternalFairPort,
	MarketMakerExternalFairSubscription,
} from "@/features/algorithms/market-maker/runtime";
import { EVENT_NAMES } from "@/shared/observability/events";
import type { KalshiStreamLogger } from "./kalshi-volatility-stream";
import {
	computeRoutineMetarHighTenthsC,
	parseWeatherBucketMarketSpec,
	type RawMetarRecord,
	type WeatherBucketMarketSpec,
} from "./metar-weather-parser";
import {
	computeWeatherBucketFair,
	type WeatherEnsembleModelId,
	type WeatherEnsembleModelSeries,
} from "./weather-bucket-probability";

const DEFAULT_AWC_STATIONINFO_URL =
	"https://aviationweather.gov/api/data/stationinfo";
const DEFAULT_AWC_METAR_URL = "https://aviationweather.gov/api/data/metar";
const FREE_OPEN_METEO_ORIGIN = "https://ensemble-api.open-meteo.com";
const PAID_OPEN_METEO_ORIGIN = "https://customer-api.open-meteo.com";

const DEFAULT_MODELS: readonly WeatherEnsembleModelId[] = [
	"gfs_seamless",
	"ecmwf_ifs025",
];

const DEFAULT_METAR_POLL_MS = 60_000;
const DEFAULT_META_POLL_MS = 15 * 60_000;
const DEFAULT_REGISTER_COALESCE_MS = 50;
const DEFAULT_STATION_COORDS_TTL_MS = 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
const HOUR_MS = 3_600_000;
const ENSEMBLE_STATION_CHUNK_SIZE = 10;

const STATIONINFO_TIMEOUT_MS = 15_000;
const METAR_TIMEOUT_MS = 15_000;
const META_TIMEOUT_MS = 10_000;
const ENSEMBLE_TIMEOUT_MS = 15_000;

const STATIONINFO_MAX_BYTES = 1 * 1024 * 1024;
const METAR_MAX_BYTES = 2 * 1024 * 1024;
const META_MAX_BYTES = 256 * 1024;
const ENSEMBLE_MAX_BYTES = 4 * 1024 * 1024;

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 600_000;
const ISO_UTC_NO_ZONE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

interface OpenMeteoModelConfig {
	readonly modelId: WeatherEnsembleModelId;
	readonly jsonKeySuffix: string;
	readonly metaPath: string;
}

const MODEL_CONFIGS: Readonly<
	Record<WeatherEnsembleModelId, OpenMeteoModelConfig>
> = {
	gfs_seamless: {
		modelId: "gfs_seamless",
		jsonKeySuffix: "_ncep_gefs_seamless",
		metaPath: "data/ncep_gefs025/static/meta.json",
	},
	ecmwf_ifs025: {
		modelId: "ecmwf_ifs025",
		jsonKeySuffix: "_ecmwf_ifs025_ensemble",
		metaPath: "data/ecmwf_ifs025_ensemble/static/meta.json",
	},
	icon_seamless: {
		modelId: "icon_seamless",
		jsonKeySuffix: "_icon_seamless_eps",
		metaPath: "data/dwd_icon_eps/static/meta.json",
	},
};

export interface WeatherFairValueFeedConfig {
	readonly apiKey?: string | undefined;
	readonly allowNonCommercialFreeTier?: boolean | undefined;
	/** Defaults to `true` (fail-closed) when omitted by non-container callers. */
	readonly isProductionOrLive?: boolean | undefined;
	readonly models?: readonly WeatherEnsembleModelId[] | undefined;
	readonly logger: KalshiStreamLogger;
	readonly stateEventName?: string | undefined;
	readonly fetchFn?: typeof fetch | undefined;
	readonly stationInfoBaseUrl?: string | undefined;
	readonly metarBaseUrl?: string | undefined;
	readonly openMeteoOrigin?: string | undefined;
	readonly metarPollMs?: number | undefined;
	readonly metaPollMs?: number | undefined;
	readonly registerCoalesceMs?: number | undefined;
	readonly stationCoordsTtlMs?: number | undefined;
	readonly dressingSigmaC?: number | undefined;
	readonly stationBiasC?: number | undefined;
	readonly resolveMarket?: (
		conditionId: string,
	) => Promise<MarketMakerExternalFairMarketInfo | null>;
	readonly now?: (() => number) | undefined;
	readonly random?: (() => number) | undefined;
}

export interface WeatherFairValueFeed extends MarketMakerExternalFairPort {
	getState(): VenueStreamState;
	close(): void;
}

interface StationCoords {
	readonly lat: number;
	readonly lon: number;
	readonly elev: number;
	readonly fetchedAtMs: number;
}

interface ModelMeta {
	readonly runInitTimeMs: number;
	readonly runAvailabilityTimeMs: number;
	readonly fetchedAtMs: number;
}

interface CachedEnsembleSeries {
	readonly series: WeatherEnsembleModelSeries;
	readonly maxTimeMs: number;
	readonly fetchedAtMs: number;
}

interface UpstreamBackoff {
	backoffMs: number;
	retryAfterUntilMs: number;
}

interface SubEntry {
	readonly conditionId: string;
	spec: WeatherBucketMarketSpec | null;
	stopped: boolean;
	readonly onUpdate: (observedAtMs: number) => void;
}

function noopSubscription(): MarketMakerExternalFairSubscription {
	return {
		current: () => null,
		stop: () => {},
	};
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseRetryAfterMs(
	header: string | null,
	nowMs: number,
): number | null {
	if (!header) return null;
	const trimmed = header.trim();
	if (!trimmed) return null;
	const numericSeconds = Number(trimmed);
	if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
		return Math.min(MAX_BACKOFF_MS, Math.round(numericSeconds * 1_000));
	}
	const parsedDate = Date.parse(trimmed);
	if (Number.isFinite(parsedDate)) {
		return Math.min(MAX_BACKOFF_MS, Math.max(0, parsedDate - nowMs));
	}
	return null;
}

async function readJsonWithByteLimit(
	res: Response,
	maxBytes: number,
): Promise<unknown> {
	const contentLength = res.headers.get("content-length");
	if (contentLength !== null) {
		const declared = Number(contentLength);
		if (Number.isFinite(declared) && declared > maxBytes) {
			throw new Error("payload_too_large");
		}
	}
	if (res.body && typeof res.body.getReader === "function") {
		const reader = res.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel().catch(() => {});
					throw new Error("payload_too_large");
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		const text = new TextDecoder().decode(merged);
		return JSON.parse(text) as unknown;
	}
	const text = await res.text();
	if (new TextEncoder().encode(text).byteLength > maxBytes) {
		throw new Error("payload_too_large");
	}
	return JSON.parse(text) as unknown;
}

function parseOpenMeteoTimeMs(raw: unknown): number | null {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return raw > 1e11 ? raw : raw * 1_000;
	}
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const normalized = ISO_UTC_NO_ZONE_RE.test(trimmed) ? `${trimmed}Z` : trimmed;
	const ms = Date.parse(normalized);
	return Number.isFinite(ms) ? ms : null;
}

function extractModelMembers(
	hourly: Record<string, unknown>,
	modelCfg: OpenMeteoModelConfig,
	expectedLength: number,
	allowUnsuffixedSingleModel: boolean,
): (number | null)[][] {
	const escapedSuffix = escapeRegExp(modelCfg.jsonKeySuffix);
	const controlKey = `temperature_2m${modelCfg.jsonKeySuffix}`;
	const perturbedRe = new RegExp(`^temperature_2m_member\\d+${escapedSuffix}$`);

	const matchedKeys = Object.keys(hourly)
		.filter((k) => k === controlKey || perturbedRe.test(k))
		.sort((a, b) => {
			if (a === controlKey) return -1;
			if (b === controlKey) return 1;
			return a < b ? -1 : a > b ? 1 : 0;
		});

	const keysToUse =
		matchedKeys.length > 0 || !allowUnsuffixedSingleModel
			? matchedKeys
			: Object.keys(hourly)
					.filter((k) => /^temperature_2m(?:_member\d+)?$/.test(k))
					.sort((a, b) => {
						if (a === "temperature_2m") return -1;
						if (b === "temperature_2m") return 1;
						return a < b ? -1 : a > b ? 1 : 0;
					});

	const members: (number | null)[][] = [];
	for (const key of keysToUse) {
		const rawArr = hourly[key];
		if (!Array.isArray(rawArr) || rawArr.length !== expectedLength) continue;
		const parsed: (number | null)[] = rawArr.map((v) =>
			typeof v === "number" && Number.isFinite(v) ? v : null,
		);
		members.push(parsed);
	}
	return members;
}

function factsEqual(
	a: MarketMakerExternalFairFact | undefined,
	b: MarketMakerExternalFairFact,
): boolean {
	return (
		a !== undefined &&
		a.pStar === b.pStar &&
		a.sigmaModel === b.sigmaModel &&
		a.observedAtMs === b.observedAtMs &&
		a.sourceId === b.sourceId
	);
}

export function createWeatherFairValueFeed(
	config: WeatherFairValueFeedConfig,
): WeatherFairValueFeed {
	const now = config.now ?? Date.now;
	const random = config.random ?? Math.random;
	const fetchFn = config.fetchFn ?? fetch;
	const stateEventName =
		config.stateEventName ?? EVENT_NAMES.POLY_WEATHER_FAIR_VALUE_STATE;
	const stationInfoBaseUrl =
		config.stationInfoBaseUrl ?? DEFAULT_AWC_STATIONINFO_URL;
	const metarBaseUrl = config.metarBaseUrl ?? DEFAULT_AWC_METAR_URL;
	const metarPollMs = Math.max(
		1_000,
		config.metarPollMs ?? DEFAULT_METAR_POLL_MS,
	);
	const metaPollMs = Math.max(1_000, config.metaPollMs ?? DEFAULT_META_POLL_MS);
	const registerCoalesceMs = Math.max(
		0,
		config.registerCoalesceMs ?? DEFAULT_REGISTER_COALESCE_MS,
	);
	const stationCoordsTtlMs = Math.max(
		1_000,
		config.stationCoordsTtlMs ?? DEFAULT_STATION_COORDS_TTL_MS,
	);
	const models = [
		...new Set(
			(config.models ?? DEFAULT_MODELS).filter(
				(m): m is WeatherEnsembleModelId => Object.hasOwn(MODEL_CONFIGS, m),
			),
		),
	];

	// Fail closed unless an explicit non-empty commercial key is supplied, OR
	// apiKey is strictly omitted with free-tier opt-in outside prod/live.
	const isProductionOrLive = config.isProductionOrLive ?? true;
	let apiKey: string | null = null;
	let useFreeTier = false;
	if (config.apiKey !== undefined) {
		const trimmed = config.apiKey.trim();
		if (trimmed.length > 0) {
			apiKey = trimmed;
		}
	} else if (
		config.allowNonCommercialFreeTier === true &&
		!isProductionOrLive
	) {
		useFreeTier = true;
	}
	const licenseEnabled = (apiKey !== null || useFreeTier) && models.length > 0;
	const openMeteoOrigin =
		config.openMeteoOrigin ??
		(apiKey !== null ? PAID_OPEN_METEO_ORIGIN : FREE_OPEN_METEO_ORIGIN);

	let currentState: VenueStreamState = "disabled";
	let closed = false;

	const emitState = (params: {
		readonly state: VenueStreamState;
		readonly stationCount: number;
		readonly activeModels: readonly string[];
		readonly errorCode?: string | null;
		readonly nwpInitTimeMs?: number | null;
		readonly nwpAvailabilityMs?: number | null;
		readonly nwpFetchedAtMs?: number | null;
		readonly metarObsTimeMs?: number | null;
		readonly metarPolledAtMs?: number | null;
		readonly elapsedMs?: number | null;
	}): void => {
		currentState = params.state;
		const payload: Record<string, unknown> = {
			event: stateEventName,
			state: params.state,
			station_count: params.stationCount,
			active_models: params.activeModels,
			error_code: params.errorCode ?? null,
			nwp_init_time_ms: params.nwpInitTimeMs ?? null,
			nwp_availability_ms: params.nwpAvailabilityMs ?? null,
			...(params.nwpFetchedAtMs !== undefined
				? { nwp_fetched_at_ms: params.nwpFetchedAtMs }
				: {}),
			metar_obs_time_ms: params.metarObsTimeMs ?? null,
			...(params.metarPolledAtMs !== undefined
				? { metar_polled_at_ms: params.metarPolledAtMs }
				: {}),
			elapsed_ms: params.elapsedMs ?? null,
		};
		if (params.errorCode) {
			config.logger.warn(payload, stateEventName);
		} else {
			config.logger.info(payload, stateEventName);
		}
	};

	if (!licenseEnabled) {
		emitState({
			state: "disabled",
			stationCount: 0,
			activeModels: [],
			errorCode: "disabled_license_gate",
		});
		return {
			getState: () => "disabled",
			register: () => noopSubscription(),
			close: () => {
				closed = true;
			},
		};
	}

	const subs = new Set<SubEntry>();
	const stationCoords = new Map<string, StationCoords>();
	const metarRecordsByIcao = new Map<string, readonly RawMetarRecord[]>();
	const metarPolledAtByIcao = new Map<string, number>();
	const modelMetaById = new Map<WeatherEnsembleModelId, ModelMeta>();
	const ensembleByKey = new Map<string, CachedEnsembleSeries>();
	const latestFactsByCid = new Map<string, MarketMakerExternalFairFact>();
	const knownIcaos = new Set<string>();

	const metarBackoff: UpstreamBackoff = { backoffMs: 0, retryAfterUntilMs: 0 };
	const nwpBackoff: UpstreamBackoff = { backoffMs: 0, retryAfterUntilMs: 0 };

	let metarPolling = false;
	let metarPending = false;
	let nwpPolling = false;
	let nwpPending = false;
	let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
	let metarTimer: ReturnType<typeof setTimeout> | null = null;
	let nwpTimer: ReturnType<typeof setTimeout> | null = null;

	const seriesCacheKey = (
		icao: string,
		modelId: WeatherEnsembleModelId,
	): string => `${icao}:${modelId}`;

	const activeIcaos = (): string[] => {
		const out = new Set<string>();
		for (const sub of subs) {
			if (!sub.stopped && sub.spec) out.add(sub.spec.icao);
		}
		return [...out].sort();
	};

	const clearTimers = (): void => {
		if (coalesceTimer !== null) {
			clearTimeout(coalesceTimer);
			coalesceTimer = null;
		}
		if (metarTimer !== null) {
			clearTimeout(metarTimer);
			metarTimer = null;
		}
		if (nwpTimer !== null) {
			clearTimeout(nwpTimer);
			nwpTimer = null;
		}
	};

	const clearCaches = (): void => {
		stationCoords.clear();
		metarRecordsByIcao.clear();
		metarPolledAtByIcao.clear();
		modelMetaById.clear();
		ensembleByKey.clear();
		latestFactsByCid.clear();
		knownIcaos.clear();
		metarBackoff.backoffMs = 0;
		metarBackoff.retryAfterUntilMs = 0;
		nwpBackoff.backoffMs = 0;
		nwpBackoff.retryAfterUntilMs = 0;
		metarPending = false;
		nwpPending = false;
	};

	const recordFailureBackoff = (
		upstream: UpstreamBackoff,
		retryAfterMs: number | null,
	): number => {
		const base =
			upstream.backoffMs <= 0
				? INITIAL_BACKOFF_MS
				: Math.min(MAX_BACKOFF_MS, upstream.backoffMs * 2);
		upstream.backoffMs = Math.min(
			MAX_BACKOFF_MS,
			retryAfterMs !== null ? Math.max(base, retryAfterMs) : base,
		);
		const jitter = Math.round(upstream.backoffMs * 0.2 * random());
		const delayMs = Math.min(MAX_BACKOFF_MS, upstream.backoffMs + jitter);
		upstream.retryAfterUntilMs = now() + delayMs;
		return delayMs;
	};

	const resetBackoff = (upstream: UpstreamBackoff): void => {
		upstream.backoffMs = 0;
		upstream.retryAfterUntilMs = 0;
	};

	const scheduleMetarPoll = (delayMs: number): void => {
		if (closed || subs.size === 0) return;
		if (metarTimer !== null) clearTimeout(metarTimer);
		metarTimer = setTimeout(() => {
			metarTimer = null;
			void pollMetar();
		}, delayMs);
		(metarTimer as { unref?: () => void }).unref?.();
	};

	const scheduleNwpPoll = (delayMs: number): void => {
		if (closed || subs.size === 0) return;
		if (nwpTimer !== null) clearTimeout(nwpTimer);
		nwpTimer = setTimeout(() => {
			nwpTimer = null;
			void pollNwp();
		}, delayMs);
		(nwpTimer as { unref?: () => void }).unref?.();
	};

	const notifyCondition = (conditionId: string, observedAtMs: number): void => {
		for (const sub of subs) {
			if (sub.stopped || sub.conditionId !== conditionId) continue;
			try {
				sub.onUpdate(observedAtMs);
			} catch {
				// Isolate listener errors.
			}
		}
	};

	const recomputeAll = (): {
		readonly activeModels: string[];
		readonly latestNwpInitMs: number | null;
		readonly minNwpAvailabilityMs: number | null;
		readonly latestNwpFetchedAtMs: number | null;
		readonly latestMetarObsMs: number | null;
		readonly latestMetarPolledAtMs: number | null;
	} => {
		const atMs = now();
		const seenActiveModels = new Set<string>();
		let latestNwpInitMs: number | null = null;
		let minNwpAvailabilityMs: number | null = null;
		let latestNwpFetchedAtMs: number | null = null;
		let latestMetarObsMs: number | null = null;
		let latestMetarPolledAtMs: number | null = null;
		const seenCids = new Set<string>();

		for (const sub of subs) {
			if (sub.stopped || !sub.spec || seenCids.has(sub.conditionId)) continue;
			seenCids.add(sub.conditionId);
			const { spec } = sub;

			const records = metarRecordsByIcao.get(spec.icao) ?? [];
			const { acceptedHighTenthsC, latestRoutineObsMs } =
				computeRoutineMetarHighTenthsC({
					records,
					dayStartUtcMs: spec.dayStartUtcMs,
					dayEndUtcMs: spec.dayEndUtcMs,
				});
			const polledAt = metarPolledAtByIcao.get(spec.icao);
			if (
				polledAt !== undefined &&
				(latestMetarPolledAtMs === null || polledAt > latestMetarPolledAtMs)
			) {
				latestMetarPolledAtMs = polledAt;
			}
			if (
				latestRoutineObsMs !== null &&
				(latestMetarObsMs === null || latestRoutineObsMs > latestMetarObsMs)
			) {
				latestMetarObsMs = latestRoutineObsMs;
			}

			const modelSeries: WeatherEnsembleModelSeries[] = [];
			for (const modelId of models) {
				const cached = ensembleByKey.get(seriesCacheKey(spec.icao, modelId));
				if (!cached) continue;
				modelSeries.push(cached.series);
				if (
					latestNwpInitMs === null ||
					cached.series.runInitTimeMs > latestNwpInitMs
				) {
					latestNwpInitMs = cached.series.runInitTimeMs;
				}
				if (
					minNwpAvailabilityMs === null ||
					cached.series.runAvailabilityTimeMs < minNwpAvailabilityMs
				) {
					minNwpAvailabilityMs = cached.series.runAvailabilityTimeMs;
				}
				if (
					latestNwpFetchedAtMs === null ||
					cached.fetchedAtMs > latestNwpFetchedAtMs
				) {
					latestNwpFetchedAtMs = cached.fetchedAtMs;
				}
			}

			const estimate = computeWeatherBucketFair({
				spec,
				models: modelSeries,
				observedHighTenthsC: acceptedHighTenthsC,
				latestMetarObsMs: latestRoutineObsMs,
				...(config.stationBiasC !== undefined
					? { stationBiasC: config.stationBiasC }
					: {}),
				...(config.dressingSigmaC !== undefined
					? { dressingSigmaC: config.dressingSigmaC }
					: {}),
			});

			if (estimate === null) {
				if (latestFactsByCid.delete(sub.conditionId)) {
					notifyCondition(sub.conditionId, atMs);
				}
				continue;
			}

			for (const modelName of estimate.activeModels) {
				seenActiveModels.add(modelName);
			}
			const nextFact: MarketMakerExternalFairFact = {
				pStar: estimate.pStar,
				sigmaModel: estimate.sigmaModel,
				observedAtMs: estimate.observedAtMs,
				sourceId: estimate.sourceId,
			};
			const prevFact = latestFactsByCid.get(sub.conditionId);
			if (!factsEqual(prevFact, nextFact)) {
				latestFactsByCid.set(sub.conditionId, nextFact);
				notifyCondition(sub.conditionId, estimate.observedAtMs);
			}
		}

		return {
			activeModels: [...seenActiveModels].sort(),
			latestNwpInitMs,
			minNwpAvailabilityMs,
			latestNwpFetchedAtMs,
			latestMetarObsMs,
			latestMetarPolledAtMs,
		};
	};

	const fetchWithTimeout = async (
		url: string,
		timeoutMs: number,
		maxBytes: number,
	): Promise<
		| { readonly ok: true; readonly json: unknown }
		| {
				readonly ok: false;
				readonly status: number | null;
				readonly retryAfterMs: number | null;
				readonly invalidPayload?: boolean;
		  }
	> => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const res = await fetchFn(url, {
				method: "GET",
				redirect: "follow",
				signal: controller.signal,
				headers: {
					accept: "application/json",
					"user-agent": "CogniPoly-WeatherFairValue/1.0",
				},
			});
			if (!res.ok) {
				return {
					ok: false,
					status: res.status,
					retryAfterMs: parseRetryAfterMs(
						res.headers.get("retry-after"),
						now(),
					),
				};
			}
			try {
				const json = await readJsonWithByteLimit(res, maxBytes);
				return { ok: true, json };
			} catch {
				return {
					ok: false,
					status: res.status,
					retryAfterMs: null,
					invalidPayload: true,
				};
			}
		} catch {
			return { ok: false, status: null, retryAfterMs: null };
		} finally {
			clearTimeout(timeout);
		}
	};

	const ensureStationCoords = async (
		icaos: readonly string[],
	): Promise<void> => {
		const currentMs = now();
		const missing = icaos.filter((icao) => {
			const cached = stationCoords.get(icao);
			return !cached || currentMs - cached.fetchedAtMs >= stationCoordsTtlMs;
		});
		if (missing.length === 0) return;

		const url = `${stationInfoBaseUrl}?ids=${encodeURIComponent(missing.join(","))}&format=json`;
		const startedAtMs = now();
		const result = await fetchWithTimeout(
			url,
			STATIONINFO_TIMEOUT_MS,
			STATIONINFO_MAX_BYTES,
		);
		if (closed || subs.size === 0) return;

		if (!result.ok) {
			emitState({
				state: currentState === "live" ? "reconnecting" : "error",
				stationCount: icaos.length,
				activeModels: [],
				errorCode: result.invalidPayload
					? "invalid_payload"
					: "stationinfo_failed",
				elapsedMs: Math.max(0, now() - startedAtMs),
			});
			return;
		}
		if (!Array.isArray(result.json)) {
			emitState({
				state: currentState === "live" ? "reconnecting" : "error",
				stationCount: icaos.length,
				activeModels: [],
				errorCode: "invalid_payload",
				elapsedMs: Math.max(0, now() - startedAtMs),
			});
			return;
		}
		const fetchedAtMs = now();
		for (const item of result.json) {
			if (!item || typeof item !== "object") continue;
			const row = item as Record<string, unknown>;
			const id =
				typeof row.icaoId === "string" ? row.icaoId.trim().toUpperCase() : "";
			const lat = row.lat;
			const lon = row.lon;
			const elev = row.elev;
			if (
				!id ||
				typeof lat !== "number" ||
				!Number.isFinite(lat) ||
				typeof lon !== "number" ||
				!Number.isFinite(lon) ||
				typeof elev !== "number" ||
				!Number.isFinite(elev)
			) {
				continue;
			}
			stationCoords.set(id, { lat, lon, elev, fetchedAtMs });
		}
		for (const icao of missing) {
			if (!stationCoords.has(icao)) {
				emitState({
					state: currentState === "live" ? "reconnecting" : "error",
					stationCount: icaos.length,
					activeModels: [],
					errorCode: "missing_station_coords",
					elapsedMs: Math.max(0, now() - startedAtMs),
				});
			}
		}
	};

	const pollMetar = async (): Promise<void> => {
		if (closed || subs.size === 0) return;
		if (now() < metarBackoff.retryAfterUntilMs) {
			scheduleMetarPoll(Math.max(100, metarBackoff.retryAfterUntilMs - now()));
			return;
		}
		if (metarPolling) {
			metarPending = true;
			return;
		}
		const icaos = activeIcaos();
		if (icaos.length === 0) return;

		metarPolling = true;
		const startedAtMs = now();
		let nextDelayMs = metarPollMs;
		try {
			const url = `${metarBaseUrl}?ids=${encodeURIComponent(icaos.join(","))}&format=json&hours=30`;
			const result = await fetchWithTimeout(
				url,
				METAR_TIMEOUT_MS,
				METAR_MAX_BYTES,
			);
			if (closed || subs.size === 0) return;
			if (!result.ok) {
				if (
					result.status === 429 ||
					(result.status !== null && result.status >= 500) ||
					result.status === null
				) {
					nextDelayMs = recordFailureBackoff(metarBackoff, result.retryAfterMs);
				}
				emitState({
					state: latestFactsByCid.size > 0 ? "reconnecting" : "error",
					stationCount: icaos.length,
					activeModels: [],
					errorCode: result.invalidPayload
						? "invalid_payload"
						: "metar_poll_failed",
					elapsedMs: Math.max(0, now() - startedAtMs),
				});
				return;
			}
			if (!Array.isArray(result.json)) {
				emitState({
					state: latestFactsByCid.size > 0 ? "reconnecting" : "error",
					stationCount: icaos.length,
					activeModels: [],
					errorCode: "invalid_payload",
					elapsedMs: Math.max(0, now() - startedAtMs),
				});
				return;
			}

			resetBackoff(metarBackoff);
			const byIcao = new Map<string, RawMetarRecord[]>();
			for (const item of result.json) {
				if (!item || typeof item !== "object") continue;
				const rec = item as RawMetarRecord;
				const id = rec.icaoId?.trim().toUpperCase();
				if (!id) continue;
				const list = byIcao.get(id);
				if (list) list.push(rec);
				else byIcao.set(id, [rec]);
			}
			const polledAtMs = now();
			for (const icao of icaos) {
				metarRecordsByIcao.set(icao, byIcao.get(icao) ?? []);
				metarPolledAtByIcao.set(icao, polledAtMs);
			}
			const summary = recomputeAll();
			emitState({
				state: summary.activeModels.length > 0 ? "live" : "connecting",
				stationCount: icaos.length,
				activeModels: summary.activeModels,
				nwpInitTimeMs: summary.latestNwpInitMs,
				nwpAvailabilityMs: summary.minNwpAvailabilityMs,
				nwpFetchedAtMs: summary.latestNwpFetchedAtMs,
				metarObsTimeMs: summary.latestMetarObsMs,
				metarPolledAtMs: summary.latestMetarPolledAtMs,
				elapsedMs: Math.max(0, now() - startedAtMs),
			});
		} finally {
			metarPolling = false;
			if (!closed && subs.size > 0) {
				if (metarPending && now() >= metarBackoff.retryAfterUntilMs) {
					metarPending = false;
					void pollMetar();
				} else {
					metarPending = false;
					scheduleMetarPoll(nextDelayMs);
				}
			} else {
				metarPending = false;
			}
		}
	};

	const pollNwp = async (): Promise<void> => {
		if (closed || subs.size === 0) return;
		if (now() < nwpBackoff.retryAfterUntilMs) {
			scheduleNwpPoll(Math.max(100, nwpBackoff.retryAfterUntilMs - now()));
			return;
		}
		if (nwpPolling) {
			nwpPending = true;
			return;
		}
		const icaos = activeIcaos();
		if (icaos.length === 0) return;

		nwpPolling = true;
		const startedAtMs = now();
		let nextDelayMs = metaPollMs;
		let rateLimitedRetryAfterMs: number | null = null;
		let sawRateLimit = false;
		let sawError = false;
		let sawAnySuccess = false;

		try {
			await ensureStationCoords(icaos);
			if (closed || subs.size === 0) return;

			const maxDayEndByIcao = new Map<string, number>();
			for (const sub of subs) {
				if (sub.stopped || !sub.spec) continue;
				const prev = maxDayEndByIcao.get(sub.spec.icao) ?? 0;
				if (sub.spec.dayEndUtcMs > prev) {
					maxDayEndByIcao.set(sub.spec.icao, sub.spec.dayEndUtcMs);
				}
			}

			for (const modelId of models) {
				if (closed || subs.size === 0) return;
				const modelCfg = MODEL_CONFIGS[modelId];
				const metaUrl =
					apiKey !== null
						? `${openMeteoOrigin}/${modelCfg.metaPath}?apikey=${encodeURIComponent(apiKey)}`
						: `${openMeteoOrigin}/${modelCfg.metaPath}`;
				const metaRes = await fetchWithTimeout(
					metaUrl,
					META_TIMEOUT_MS,
					META_MAX_BYTES,
				);
				if (closed || subs.size === 0) return;

				if (!metaRes.ok) {
					sawError = true;
					if (metaRes.status === 429) {
						sawRateLimit = true;
						if (metaRes.retryAfterMs !== null) {
							rateLimitedRetryAfterMs =
								rateLimitedRetryAfterMs === null
									? metaRes.retryAfterMs
									: Math.max(rateLimitedRetryAfterMs, metaRes.retryAfterMs);
						}
					}
					emitState({
						state: latestFactsByCid.size > 0 ? "reconnecting" : "error",
						stationCount: icaos.length,
						activeModels: [...modelMetaById.keys()].sort(),
						errorCode: metaRes.invalidPayload
							? "invalid_payload"
							: metaRes.status === 429
								? "ensemble_rate_limited"
								: "ensemble_poll_failed",
						elapsedMs: Math.max(0, now() - startedAtMs),
					});
					continue;
				}
				const metaObj =
					metaRes.json && typeof metaRes.json === "object"
						? (metaRes.json as Record<string, unknown>)
						: null;
				const initSec = metaObj?.last_run_initialisation_time;
				const availSec = metaObj?.last_run_availability_time;
				if (
					typeof initSec !== "number" ||
					!Number.isFinite(initSec) ||
					initSec <= 0 ||
					typeof availSec !== "number" ||
					!Number.isFinite(availSec) ||
					availSec <= 0
				) {
					sawError = true;
					emitState({
						state: latestFactsByCid.size > 0 ? "reconnecting" : "error",
						stationCount: icaos.length,
						activeModels: [...modelMetaById.keys()].sort(),
						errorCode: "invalid_payload",
						elapsedMs: Math.max(0, now() - startedAtMs),
					});
					continue;
				}
				const meta: ModelMeta = {
					runInitTimeMs: initSec * 1_000,
					runAvailabilityTimeMs: availSec * 1_000,
					fetchedAtMs: now(),
				};
				modelMetaById.set(modelId, meta);
				sawAnySuccess = true;

				const needingIcaos = icaos.filter((icao) => {
					if (!stationCoords.has(icao)) return false;
					const cached = ensembleByKey.get(seriesCacheKey(icao, modelId));
					if (!cached) return true;
					if (cached.series.runInitTimeMs < meta.runInitTimeMs) return true;
					const requiredEnd = maxDayEndByIcao.get(icao) ?? 0;
					return cached.maxTimeMs < requiredEnd - HOUR_MS;
				});
				if (needingIcaos.length === 0) continue;

				const currentDate = new Date(now());
				const utcDayStartMs = Date.UTC(
					currentDate.getUTCFullYear(),
					currentDate.getUTCMonth(),
					currentDate.getUTCDate(),
				);
				for (
					let offset = 0;
					offset < needingIcaos.length;
					offset += ENSEMBLE_STATION_CHUNK_SIZE
				) {
					if (closed || subs.size === 0) return;
					const chunk = needingIcaos.slice(
						offset,
						offset + ENSEMBLE_STATION_CHUNK_SIZE,
					);
					const lats: number[] = [];
					const lons: number[] = [];
					const elevs: number[] = [];
					let maxEnd = 0;
					for (const icao of chunk) {
						const c = stationCoords.get(icao) as StationCoords;
						lats.push(c.lat);
						lons.push(c.lon);
						elevs.push(c.elev);
						const end = maxDayEndByIcao.get(icao) ?? 0;
						if (end > maxEnd) maxEnd = end;
					}
					const forecastDays = Math.min(
						4,
						Math.max(2, Math.ceil((maxEnd - utcDayStartMs) / DAY_MS)),
					);
					const params = new URLSearchParams({
						latitude: lats.join(","),
						longitude: lons.join(","),
						elevation: elevs.join(","),
						hourly: "temperature_2m",
						models: modelId,
						timezone: "GMT",
						temperature_unit: "celsius",
						forecast_days: String(forecastDays),
						format: "json",
					});
					if (apiKey !== null) {
						params.set("apikey", apiKey);
					}
					const ensUrl = `${openMeteoOrigin}/v1/ensemble?${params.toString()}`;
					const ensRes = await fetchWithTimeout(
						ensUrl,
						ENSEMBLE_TIMEOUT_MS,
						ENSEMBLE_MAX_BYTES,
					);
					if (closed || subs.size === 0) return;
					if (!ensRes.ok) {
						sawError = true;
						if (ensRes.status === 429) {
							sawRateLimit = true;
							if (ensRes.retryAfterMs !== null) {
								rateLimitedRetryAfterMs =
									rateLimitedRetryAfterMs === null
										? ensRes.retryAfterMs
										: Math.max(rateLimitedRetryAfterMs, ensRes.retryAfterMs);
							}
						}
						emitState({
							state: latestFactsByCid.size > 0 ? "reconnecting" : "error",
							stationCount: icaos.length,
							activeModels: [...modelMetaById.keys()].sort(),
							errorCode: ensRes.invalidPayload
								? "invalid_payload"
								: ensRes.status === 429
									? "ensemble_rate_limited"
									: "ensemble_poll_failed",
							elapsedMs: Math.max(0, now() - startedAtMs),
						});
						continue;
					}

					const rows = Array.isArray(ensRes.json)
						? ensRes.json
						: chunk.length === 1 &&
								ensRes.json &&
								typeof ensRes.json === "object"
							? [ensRes.json]
							: null;
					if (!rows || rows.length !== chunk.length) {
						sawError = true;
						emitState({
							state: latestFactsByCid.size > 0 ? "reconnecting" : "error",
							stationCount: icaos.length,
							activeModels: [...modelMetaById.keys()].sort(),
							errorCode: "invalid_payload",
							elapsedMs: Math.max(0, now() - startedAtMs),
						});
						continue;
					}

					const fetchedAtMs = now();
					for (let i = 0; i < chunk.length; i += 1) {
						const icao = chunk[i] as string;
						const row = rows[i];
						if (!row || typeof row !== "object") continue;
						const hourly = (row as Record<string, unknown>).hourly;
						if (!hourly || typeof hourly !== "object") continue;
						const hourlyObj = hourly as Record<string, unknown>;
						const rawTimes = hourlyObj.time;
						if (!Array.isArray(rawTimes) || rawTimes.length === 0) continue;
						const hourlyTimesMs: number[] = [];
						let timesValid = true;
						let maxTimeMs = Number.NEGATIVE_INFINITY;
						for (const rawTime of rawTimes) {
							const t = parseOpenMeteoTimeMs(rawTime);
							if (t === null) {
								timesValid = false;
								break;
							}
							hourlyTimesMs.push(t);
							if (t > maxTimeMs) maxTimeMs = t;
						}
						if (!timesValid) continue;
						const membersC = extractModelMembers(
							hourlyObj,
							modelCfg,
							hourlyTimesMs.length,
							true,
						);
						if (membersC.length === 0) continue;
						ensembleByKey.set(seriesCacheKey(icao, modelId), {
							series: {
								modelId,
								runInitTimeMs: meta.runInitTimeMs,
								runAvailabilityTimeMs: meta.runAvailabilityTimeMs,
								hourlyTimesMs,
								membersC,
							},
							maxTimeMs,
							fetchedAtMs,
						});
					}
				}
			}

			if (sawRateLimit || (sawError && !sawAnySuccess)) {
				nextDelayMs = recordFailureBackoff(nwpBackoff, rateLimitedRetryAfterMs);
			} else {
				resetBackoff(nwpBackoff);
			}

			const summary = recomputeAll();
			if (summary.activeModels.length > 0 || !sawError) {
				emitState({
					state:
						summary.activeModels.length > 0 && summary.latestMetarObsMs !== null
							? "live"
							: "connecting",
					stationCount: icaos.length,
					activeModels: summary.activeModels,
					nwpInitTimeMs: summary.latestNwpInitMs,
					nwpAvailabilityMs: summary.minNwpAvailabilityMs,
					nwpFetchedAtMs: summary.latestNwpFetchedAtMs,
					metarObsTimeMs: summary.latestMetarObsMs,
					metarPolledAtMs: summary.latestMetarPolledAtMs,
					elapsedMs: Math.max(0, now() - startedAtMs),
				});
			}
		} finally {
			nwpPolling = false;
			if (!closed && subs.size > 0) {
				if (nwpPending && now() >= nwpBackoff.retryAfterUntilMs) {
					nwpPending = false;
					void pollNwp();
				} else {
					nwpPending = false;
					scheduleNwpPoll(nextDelayMs);
				}
			} else {
				nwpPending = false;
			}
		}
	};

	const scheduleCoalescedRefresh = (): void => {
		if (closed || subs.size === 0) return;
		const run = (): void => {
			if (closed || subs.size === 0) return;
			if (currentState === "disabled") {
				currentState = "connecting";
			}
			void pollMetar();
			void pollNwp();
		};
		if (registerCoalesceMs <= 0) {
			run();
			return;
		}
		if (coalesceTimer !== null) return;
		coalesceTimer = setTimeout(() => {
			coalesceTimer = null;
			run();
		}, registerCoalesceMs);
		(coalesceTimer as { unref?: () => void }).unref?.();
	};

	const attachSpec = (entry: SubEntry, spec: WeatherBucketMarketSpec): void => {
		entry.spec = spec;
		recomputeAll();
		if (!knownIcaos.has(spec.icao)) {
			knownIcaos.add(spec.icao);
			scheduleCoalescedRefresh();
		} else {
			// Ensure a newly registered tomorrow market checks NWP horizon coverage.
			const needsHorizon = models.some((modelId) => {
				const cached = ensembleByKey.get(seriesCacheKey(spec.icao, modelId));
				return !cached || cached.maxTimeMs < spec.dayEndUtcMs - HOUR_MS;
			});
			if (needsHorizon) {
				scheduleCoalescedRefresh();
			}
		}
	};

	return {
		getState: () => currentState,
		register(rawConditionId, market, onUpdate) {
			if (closed) return noopSubscription();
			const conditionId = rawConditionId.trim().toLowerCase();
			if (!conditionId) return noopSubscription();

			if (market !== null) {
				const spec = parseWeatherBucketMarketSpec({
					resolutionSource: market.resolutionSource ?? null,
					groupItemTitle: market.groupItemTitle ?? null,
					question: market.question ?? market.marketTitle ?? null,
				});
				if (!spec) return noopSubscription();

				const entry: SubEntry = {
					conditionId,
					spec,
					stopped: false,
					onUpdate,
				};
				subs.add(entry);
				attachSpec(entry, spec);
				return makeSubscriptionHandle(entry);
			}

			if (!config.resolveMarket) return noopSubscription();
			const entry: SubEntry = {
				conditionId,
				spec: null,
				stopped: false,
				onUpdate,
			};
			subs.add(entry);
			void config
				.resolveMarket(conditionId)
				.then((resolved) => {
					if (closed || entry.stopped || !resolved) {
						subs.delete(entry);
						if (subs.size === 0) {
							clearTimers();
							clearCaches();
							currentState = "disabled";
						}
						return;
					}
					const spec = parseWeatherBucketMarketSpec({
						resolutionSource: resolved.resolutionSource ?? null,
						groupItemTitle: resolved.groupItemTitle ?? null,
						question: resolved.question ?? resolved.marketTitle ?? null,
					});
					if (!spec) {
						subs.delete(entry);
						if (subs.size === 0) {
							clearTimers();
							clearCaches();
							currentState = "disabled";
						}
						return;
					}
					attachSpec(entry, spec);
				})
				.catch(() => {
					subs.delete(entry);
					if (subs.size === 0) {
						clearTimers();
						clearCaches();
						currentState = "disabled";
					}
				});
			return makeSubscriptionHandle(entry);
		},
		close() {
			if (closed) return;
			closed = true;
			clearTimers();
			subs.clear();
			clearCaches();
			currentState = "disabled";
		},
	};

	function makeSubscriptionHandle(
		entry: SubEntry,
	): MarketMakerExternalFairSubscription {
		return {
			current() {
				if (closed || entry.stopped || !entry.spec) return null;
				return latestFactsByCid.get(entry.conditionId) ?? null;
			},
			stop() {
				if (entry.stopped) return;
				entry.stopped = true;
				subs.delete(entry);
				if (subs.size === 0) {
					clearTimers();
					clearCaches();
					currentState = "disabled";
					return;
				}
				const remainingCids = new Set<string>();
				const remainingIcaos = new Set<string>();
				for (const other of subs) {
					if (other.stopped) continue;
					remainingCids.add(other.conditionId);
					if (other.spec) remainingIcaos.add(other.spec.icao);
				}
				if (!remainingCids.has(entry.conditionId)) {
					latestFactsByCid.delete(entry.conditionId);
				}
				for (const icao of [...knownIcaos]) {
					if (!remainingIcaos.has(icao)) {
						knownIcaos.delete(icao);
						metarRecordsByIcao.delete(icao);
						metarPolledAtByIcao.delete(icao);
						for (const modelId of models) {
							ensembleByKey.delete(seriesCacheKey(icao, modelId));
						}
					}
				}
			},
		};
	}
}
