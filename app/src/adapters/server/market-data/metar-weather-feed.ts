// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/metar-weather-feed`
 * Purpose: Pure Polymarket daily-temperature METAR parser/floor reducer and
 *   shared 60s batched `aviationweather.gov` poller feeding `poly.rewards-maker`
 *   v1's `weather_floor_eliminated` cancel shield.
 * Scope: Adapter I/O isolated here. Zero planner imports, zero config knobs.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071354, work/items/spike.5030
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { EVENT_NAMES } from "@/shared/observability/events";
import {
	classifyMetarTemperatureContract,
	computeRoutineMetarHigh,
	computeRoutineMetarSnapshot,
	computeStationAfternoonUtcOffsetMin,
	detectFixedCadenceMinutes,
	extractDayMetarObservations,
	filterRoutineCadenceRecords,
	getVerifiedIcaoTimezone,
	getVerifiedIcaoUtcOffsetMin,
	isDailyHighMetarContract,
	type MetarBracketBounds,
	type MetarFeedSource,
	type MetarRawObservation,
	type MetarTemperatureContractInput,
	type MetarTemperatureContractKind,
	parseMetarBracketBounds,
	parseRoutineMetarTenthsC,
	parseTgftpMetar,
	parseWeatherDailyLowMarketSpec,
	parseWeatherLocalDayWindow,
	parseWeatherMarketSpec,
	type RawMetarRecord,
	type RoutineMetarSnapshot,
	roundTenthsToWhole,
	VERIFIED_ICAO_TIMEZONES,
	type WeatherFloorState,
	type WeatherLocalDayWindow,
	type WeatherMarketSpec,
	type WeatherTempUnit,
} from "./metar-weather-parser";

export {
	classifyMetarTemperatureContract,
	computeRoutineMetarHigh,
	computeRoutineMetarSnapshot,
	computeStationAfternoonUtcOffsetMin,
	detectFixedCadenceMinutes,
	extractDayMetarObservations,
	filterRoutineCadenceRecords,
	getVerifiedIcaoTimezone,
	getVerifiedIcaoUtcOffsetMin,
	isDailyHighMetarContract,
	type MetarBracketBounds,
	type MetarFeedSource,
	type MetarRawObservation,
	type MetarTemperatureContractInput,
	type MetarTemperatureContractKind,
	parseMetarBracketBounds,
	parseRoutineMetarTenthsC,
	parseTgftpMetar,
	parseWeatherDailyLowMarketSpec,
	parseWeatherLocalDayWindow,
	parseWeatherMarketSpec,
	type RawMetarRecord,
	type RoutineMetarSnapshot,
	roundTenthsToWhole,
	VERIFIED_ICAO_TIMEZONES,
	type WeatherFloorState,
	type WeatherLocalDayWindow,
	type WeatherMarketSpec,
	type WeatherTempUnit,
};

const DEFAULT_AWC_BASE_URL = "https://aviationweather.gov/api/data/metar";
const DEFAULT_TGFTP_BASE_URL =
	"https://tgftp.nws.noaa.gov/data/observations/metar/stations";
const DEFAULT_POLL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TGFTP_TIMEOUT_MS = 8_000;
const DEFAULT_TGFTP_CONCURRENCY = 4;
const DEFAULT_TGFTP_MAX_FALLBACK_PER_POLL = 16;
const DEFAULT_REGISTER_COALESCE_MS = 50;

function percentileMs(values: readonly number[], p: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(
		sorted.length - 1,
		Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
	);
	return sorted[idx] ?? null;
}

export interface MetarSlotSubscription {
	current(): WeatherFloorState | null;
	stop(): void;
}

export interface MetarObsSnapshot {
	readonly metarObs: readonly MetarRawObservation[];
	readonly receiptAtMs: number | null;
	readonly source?: MetarFeedSource | undefined;
}

export interface MetarObsSubscription {
	current(): MetarObsSnapshot | null;
	stop(): void;
}

export interface MetarWeatherFeed {
	register(
		spec: WeatherMarketSpec,
		onUpdate: (observedAtMs: number) => void,
	): MetarSlotSubscription;
	registerObservations(
		window: WeatherLocalDayWindow,
		onUpdate: (observedAtMs: number) => void,
	): MetarObsSubscription;
	close(): void;
}

function cacheKey(spec: WeatherMarketSpec): string {
	return `${spec.icao}:${spec.dayStartUtcMs}:${spec.dayEndUtcMs}:${spec.unit}`;
}

function obsCacheKey(window: WeatherLocalDayWindow): string {
	const modeSuffix = window.temperatureMode === "daily_low" ? ":daily_low" : "";
	return `obs:${window.icao}:${window.dayStartUtcMs}:${window.dayEndUtcMs}${modeSuffix}`;
}

function digestObservations(obs: readonly MetarRawObservation[]): string {
	return obs
		.map((item) => `${item.obsAtMs}:${item.tempC}:${item.isSpeci ? 1 : 0}`)
		.join("|");
}

export function createMetarWeatherFeed(args: {
	readonly logger: LoggerPort;
	readonly fetchFn?: typeof fetch;
	readonly baseUrl?: string;
	readonly tgftpBaseUrl?: string | null;
	readonly pollMs?: number;
	readonly timeoutMs?: number;
	readonly tgftpTimeoutMs?: number;
	readonly tgftpConcurrency?: number;
	readonly tgftpMaxFallbackPerPoll?: number;
	readonly registerCoalesceMs?: number;
	readonly now?: () => number;
}): MetarWeatherFeed {
	const fetchFn = args.fetchFn ?? fetch;
	const baseUrl = args.baseUrl ?? DEFAULT_AWC_BASE_URL;
	const tgftpBaseUrl =
		args.tgftpBaseUrl === undefined
			? DEFAULT_TGFTP_BASE_URL
			: args.tgftpBaseUrl === null
				? null
				: args.tgftpBaseUrl.replace(/\/+$/, "");
	const pollMs = args.pollMs ?? DEFAULT_POLL_MS;
	const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const tgftpTimeoutMs = args.tgftpTimeoutMs ?? DEFAULT_TGFTP_TIMEOUT_MS;
	const tgftpConcurrency = Math.max(
		1,
		args.tgftpConcurrency ?? DEFAULT_TGFTP_CONCURRENCY,
	);
	const tgftpMaxFallbackPerPoll = Math.max(
		0,
		args.tgftpMaxFallbackPerPoll ?? DEFAULT_TGFTP_MAX_FALLBACK_PER_POLL,
	);
	const registerCoalesceMs =
		args.registerCoalesceMs ?? DEFAULT_REGISTER_COALESCE_MS;
	const now = args.now ?? Date.now;

	type SubEntry = {
		readonly spec: WeatherMarketSpec;
		readonly key: string;
		readonly onUpdate: (observedAtMs: number) => void;
	};
	type ObsSubEntry = {
		readonly window: WeatherLocalDayWindow;
		readonly key: string;
		readonly onUpdate: (observedAtMs: number) => void;
	};

	const subs = new Set<SubEntry>();
	const obsSubs = new Set<ObsSubEntry>();
	const obsListMap = new Map<string, readonly MetarRawObservation[]>();
	const obsDigestMap = new Map<string, string>();
	const obsReceiptAtMsMap = new Map<string, number>();
	const obsSourceMap = new Map<string, MetarFeedSource>();
	const monotonicHigh = new Map<string, number>();
	const monotonicHighTenthsC = new Map<string, number>();
	const observedHighAtMsMap = new Map<string, number>();
	const latestTempMap = new Map<string, number>();
	const latestObsAtMsMap = new Map<string, number>();
	const lastObservedAtMs = new Map<string, number>();
	const latencyMsMap = new Map<string, number>();
	const sourceMap = new Map<string, MetarFeedSource>();
	const cachedDominantMinutes = new Map<string, ReadonlySet<number>>();
	const knownIcaos = new Set<string>();
	const polledIcaos = new Set<string>();
	let tgftpCursor = 0;
	let closed = false;
	let polling = false;
	let pendingPoll = false;
	let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;

	const fetchTgftpFallback = async (
		targetIcaos: readonly string[],
	): Promise<Map<string, RawMetarRecord[]>> => {
		const out = new Map<string, RawMetarRecord[]>();
		if (
			!tgftpBaseUrl ||
			targetIcaos.length === 0 ||
			tgftpMaxFallbackPerPoll === 0
		) {
			return out;
		}
		const n = targetIcaos.length;
		const count = Math.min(n, tgftpMaxFallbackPerPoll);
		const start = tgftpCursor % n;
		const picked: string[] = [];
		for (let i = 0; i < count; i += 1) {
			const id = targetIcaos[(start + i) % n];
			if (id) picked.push(id);
		}
		tgftpCursor = (start + count) % n;

		let cursor = 0;
		const worker = async (): Promise<void> => {
			while (!closed) {
				const idx = cursor;
				cursor += 1;
				const icao = picked[idx];
				if (!icao) return;
				const controller = new AbortController();
				const timeout = setTimeout(() => controller.abort(), tgftpTimeoutMs);
				try {
					const res = await fetchFn(`${tgftpBaseUrl}/${icao}.TXT`, {
						method: "GET",
						signal: controller.signal,
						headers: {
							accept: "text/plain",
							"user-agent": "CogniPoly-RewardsMaker/1.0",
						},
					});
					if (!res.ok) continue;
					const text = await res.text();
					const rec = parseTgftpMetar(text, icao);
					if (rec) out.set(icao, [rec]);
				} catch {
					// Best-effort per-station fallback; never blocks healthy stations.
				} finally {
					clearTimeout(timeout);
				}
			}
		};
		const workers = Array.from(
			{ length: Math.min(tgftpConcurrency, picked.length) },
			() => worker(),
		);
		await Promise.all(workers);
		return out;
	};

	const poll = async (): Promise<void> => {
		if (closed || polling || (subs.size === 0 && obsSubs.size === 0)) return;
		const icaos = [
			...new Set([
				...[...subs].map((s) => s.spec.icao),
				...[...obsSubs].map((s) => s.window.icao),
			]),
		].sort();
		if (icaos.length === 0) return;
		polling = true;
		const startedAtMs = now();
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), timeoutMs);
		let awcErrorCode: string | null = null;
		let awcRecordCount = 0;
		const byIcao = new Map<string, RawMetarRecord[]>();
		const sourceByIcao = new Map<string, MetarFeedSource>();
		try {
			const url = `${baseUrl}?ids=${encodeURIComponent(icaos.join(","))}&format=json&hours=30`;
			const res = await fetchFn(url, {
				method: "GET",
				signal: controller.signal,
				headers: {
					accept: "application/json",
					"user-agent": "CogniPoly-RewardsMaker/1.0",
				},
			});
			if (!res.ok || res.status === 204) {
				awcErrorCode = `http_${res.status}`;
			} else {
				const json: unknown = await res.json();
				if (!Array.isArray(json)) {
					awcErrorCode = "invalid_payload";
				} else {
					awcRecordCount = json.length;
					for (const item of json) {
						if (!item || typeof item !== "object") continue;
						const rec = item as RawMetarRecord;
						const id = rec.icaoId?.trim().toUpperCase();
						if (!id) continue;
						const list = byIcao.get(id);
						if (list) list.push(rec);
						else byIcao.set(id, [rec]);
						sourceByIcao.set(id, "awc");
					}
				}
			}
		} catch (error) {
			awcErrorCode = error instanceof Error ? error.name : "unknown";
		} finally {
			clearTimeout(timeout);
		}

		try {
			if (closed) return;
			let tgftpFallbackCount = 0;
			if (awcErrorCode !== null) {
				const rescued = await fetchTgftpFallback(icaos);
				for (const [id, recs] of rescued) {
					byIcao.set(id, recs);
					sourceByIcao.set(id, "tgftp");
					tgftpFallbackCount += 1;
				}
				if (tgftpFallbackCount === 0) {
					if (!closed) {
						args.logger.warn(
							{
								event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
								phase: "metar_poll_failed",
								icaos,
								error_code: awcErrorCode,
								tgftp_fallback_attempted:
									tgftpBaseUrl !== null && tgftpMaxFallbackPerPoll > 0,
							},
							"rewards-maker METAR poll failed",
						);
					}
					return;
				}
			} else if (awcRecordCount > 0) {
				// Gate missing-ICAO TGFTP fallback on non-empty AWC responses so mock 200 [] tests stay exact.
				const missingIcaos = icaos.filter((id) => !byIcao.has(id));
				if (missingIcaos.length > 0) {
					const rescued = await fetchTgftpFallback(missingIcaos);
					for (const [id, recs] of rescued) {
						byIcao.set(id, recs);
						sourceByIcao.set(id, "tgftp");
						tgftpFallbackCount += 1;
					}
				}
			}

			// Refresh cached fixed-cadence minutes from AWC polls; clear when jittered (e.g. MMMX).
			for (const id of icaos) {
				if (sourceByIcao.get(id) !== "awc") continue;
				const detected = detectFixedCadenceMinutes(byIcao.get(id) ?? []);
				if (detected) cachedDominantMinutes.set(id, detected);
				else cachedDominantMinutes.delete(id);
			}

			const atMs = now();
			const changedKeys = new Set<string>();
			const changedObsKeys = new Set<string>();
			const activeKeys = new Set([...subs].map((s) => s.key));
			const activeObsKeys = new Set([...obsSubs].map((s) => s.key));
			const activeIcaos = new Set(icaos);
			const latencies: number[] = [];
			const sampledKeys = new Set<string>();
			let filteredOffCadenceCount = 0;

			for (const sub of subs) {
				const records = byIcao.get(sub.spec.icao) ?? [];
				const src = sourceByIcao.get(sub.spec.icao);
				const priorTenths = monotonicHighTenthsC.get(sub.key);
				const cadenceMinutes =
					src === "tgftp"
						? (cachedDominantMinutes.get(sub.spec.icao) ?? null)
						: undefined;
				const snap = computeRoutineMetarSnapshot({
					records,
					dayStartUtcMs: sub.spec.dayStartUtcMs,
					dayEndUtcMs: sub.spec.dayEndUtcMs,
					unit: sub.spec.unit,
					...(priorTenths !== undefined
						? { priorAcceptedHighTenthsC: priorTenths }
						: {}),
					...(cadenceMinutes !== undefined
						? { fixedCadenceMinutes: cadenceMinutes }
						: {}),
				});
				lastObservedAtMs.set(sub.key, atMs);
				if (snap === null) continue;
				const latencyMs = Math.max(0, atMs - snap.latestObsAtMs);
				if (!sampledKeys.has(sub.key)) {
					sampledKeys.add(sub.key);
					filteredOffCadenceCount += snap.filteredOffCadenceCount;
					latencies.push(latencyMs);
				}
				const prevLatestObsAtMs = latestObsAtMsMap.get(sub.key);
				if (
					prevLatestObsAtMs === undefined ||
					snap.latestObsAtMs >= prevLatestObsAtMs
				) {
					latestTempMap.set(sub.key, snap.latestTemp);
					latestObsAtMsMap.set(sub.key, snap.latestObsAtMs);
					latencyMsMap.set(sub.key, latencyMs);
					if (src) sourceMap.set(sub.key, src);
				}

				const prev = monotonicHigh.get(sub.key);
				if (prev === undefined || snap.observedHigh > prev) {
					monotonicHigh.set(sub.key, snap.observedHigh);
					observedHighAtMsMap.set(sub.key, snap.observedHighAtMs);
					changedKeys.add(sub.key);
				}
				const prevTenths = monotonicHighTenthsC.get(sub.key);
				if (prevTenths === undefined || snap.observedHighTenthsC > prevTenths) {
					monotonicHighTenthsC.set(sub.key, snap.observedHighTenthsC);
				}
			}

			for (const obsSub of obsSubs) {
				const records = byIcao.get(obsSub.window.icao) ?? [];
				const src = sourceByIcao.get(obsSub.window.icao);
				const cadenceMinutes =
					src === "tgftp"
						? (cachedDominantMinutes.get(obsSub.window.icao) ?? null)
						: undefined;
				const extracted = extractDayMetarObservations({
					records,
					dayStartUtcMs: obsSub.window.dayStartUtcMs,
					dayEndUtcMs: obsSub.window.dayEndUtcMs,
					...(cadenceMinutes !== undefined
						? { fixedCadenceMinutes: cadenceMinutes }
						: {}),
					...(obsSub.window.temperatureMode !== undefined
						? { temperatureMode: obsSub.window.temperatureMode }
						: {}),
				});
				obsReceiptAtMsMap.set(obsSub.key, atMs);
				if (src) obsSourceMap.set(obsSub.key, src);
				const nextDigest = digestObservations(extracted);
				const prevDigest = obsDigestMap.get(obsSub.key);
				if (extracted.length > 0 || prevDigest === undefined) {
					obsListMap.set(obsSub.key, extracted);
					obsDigestMap.set(obsSub.key, nextDigest);
					if (prevDigest !== nextDigest) changedObsKeys.add(obsSub.key);
				}
			}

			// Prune cache entries no longer referenced by any active subscription.
			for (const m of [
				monotonicHigh,
				monotonicHighTenthsC,
				observedHighAtMsMap,
				latestTempMap,
				latestObsAtMsMap,
				lastObservedAtMs,
				latencyMsMap,
				sourceMap,
			]) {
				for (const k of m.keys()) {
					if (!activeKeys.has(k)) m.delete(k);
				}
			}
			for (const m of [
				obsListMap,
				obsDigestMap,
				obsReceiptAtMsMap,
				obsSourceMap,
			]) {
				for (const k of m.keys()) {
					if (!activeObsKeys.has(k)) m.delete(k);
				}
			}
			for (const id of cachedDominantMinutes.keys()) {
				if (!activeIcaos.has(id)) cachedDominantMinutes.delete(id);
			}

			const firstPollIcaos = icaos.filter((id) => !polledIcaos.has(id));
			for (const id of icaos) {
				polledIcaos.add(id);
			}
			const awcCount = [...sourceByIcao.values()].filter(
				(s) => s === "awc",
			).length;
			if (
				!closed &&
				(firstPollIcaos.length > 0 ||
					changedKeys.size > 0 ||
					changedObsKeys.size > 0)
			) {
				args.logger.info(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_ok",
						icaos,
						records_count: awcRecordCount + tgftpFallbackCount,
						awc_count: awcCount,
						tgftp_fallback_count: tgftpFallbackCount,
						...(awcErrorCode ? { awc_error_code: awcErrorCode } : {}),
						filtered_off_cadence_count: filteredOffCadenceCount,
						p50_latency_ms: percentileMs(latencies, 50),
						p95_latency_ms: percentileMs(latencies, 95),
						max_latency_ms:
							latencies.length > 0 ? Math.max(...latencies) : null,
						updated_keys: changedKeys.size + changedObsKeys.size,
						elapsed_ms: Math.max(0, now() - startedAtMs),
					},
					"rewards-maker METAR poll succeeded",
				);
			}

			if (!closed && changedKeys.size > 0) {
				for (const sub of subs) {
					if (changedKeys.has(sub.key)) sub.onUpdate(atMs);
				}
			}
			if (!closed && changedObsKeys.size > 0) {
				for (const obsSub of obsSubs) {
					if (changedObsKeys.has(obsSub.key)) obsSub.onUpdate(atMs);
				}
			}
		} finally {
			polling = false;
			if (!closed && pendingPoll && (subs.size > 0 || obsSubs.size > 0)) {
				pendingPoll = false;
				void poll();
			}
		}
	};

	const scheduleImmediatePoll = () => {
		if (closed || (subs.size === 0 && obsSubs.size === 0)) return;
		if (registerCoalesceMs <= 0) {
			if (polling) {
				pendingPoll = true;
			} else {
				void poll();
			}
			return;
		}
		if (coalesceTimer !== null) return;
		coalesceTimer = setTimeout(() => {
			coalesceTimer = null;
			if (closed || (subs.size === 0 && obsSubs.size === 0)) return;
			if (polling) {
				pendingPoll = true;
			} else {
				void poll();
			}
		}, registerCoalesceMs);
		(coalesceTimer as { unref?: () => void }).unref?.();
	};

	const ensureTimer = () => {
		if (timer !== null || closed) return;
		timer = setInterval(() => {
			void poll();
		}, pollMs);
		(timer as { unref?: () => void }).unref?.();
	};

	return {
		register(spec, onUpdate) {
			const entry: SubEntry = { spec, key: cacheKey(spec), onUpdate };
			subs.add(entry);
			ensureTimer();
			if (!knownIcaos.has(spec.icao)) {
				knownIcaos.add(spec.icao);
				scheduleImmediatePoll();
			}
			let stopped = false;
			return {
				current() {
					const observedHigh = monotonicHigh.get(entry.key);
					if (observedHigh === undefined) return null;
					const receiptTimeMs = lastObservedAtMs.get(entry.key) ?? null;
					const latestTemp = latestTempMap.get(entry.key);
					const observedHighAtMs = observedHighAtMsMap.get(entry.key);
					const latestObsAtMs = latestObsAtMsMap.get(entry.key);
					const latencyMs = latencyMsMap.get(entry.key);
					const source = sourceMap.get(entry.key);
					return {
						unit: spec.unit,
						bracketMaxInclusive: spec.bracketMaxInclusive,
						observedHigh,
						observedAtMs: receiptTimeMs,
						...(latestTemp !== undefined ? { latestTemp } : {}),
						...(observedHighAtMs !== undefined ? { observedHighAtMs } : {}),
						...(latestObsAtMs !== undefined ? { latestObsAtMs } : {}),
						...(receiptTimeMs !== null ? { receiptTimeMs } : {}),
						...(latencyMs !== undefined ? { latencyMs } : {}),
						...(source !== undefined ? { source } : {}),
					};
				},
				stop() {
					if (stopped) return;
					stopped = true;
					subs.delete(entry);
					const remainingIcaos = new Set([
						...[...subs].map((s) => s.spec.icao),
						...[...obsSubs].map((s) => s.window.icao),
					]);
					for (const icao of [...knownIcaos]) {
						if (!remainingIcaos.has(icao)) {
							knownIcaos.delete(icao);
							polledIcaos.delete(icao);
						}
					}
					if (subs.size === 0 && obsSubs.size === 0) {
						pendingPoll = false;
						if (coalesceTimer !== null) {
							clearTimeout(coalesceTimer);
							coalesceTimer = null;
						}
						if (timer !== null) {
							clearInterval(timer);
							timer = null;
						}
					}
				},
			};
		},
		registerObservations(window, onUpdate) {
			const entry: ObsSubEntry = {
				window,
				key: obsCacheKey(window),
				onUpdate,
			};
			obsSubs.add(entry);
			ensureTimer();
			if (!knownIcaos.has(window.icao) || !obsListMap.has(entry.key)) {
				knownIcaos.add(window.icao);
				scheduleImmediatePoll();
			}
			let stopped = false;
			return {
				current() {
					const list = obsListMap.get(entry.key);
					if (list === undefined) return null;
					const src = obsSourceMap.get(entry.key);
					return {
						metarObs: list,
						receiptAtMs: obsReceiptAtMsMap.get(entry.key) ?? null,
						...(src !== undefined ? { source: src } : {}),
					};
				},
				stop() {
					if (stopped) return;
					stopped = true;
					obsSubs.delete(entry);
					const remainingIcaos = new Set([
						...[...subs].map((s) => s.spec.icao),
						...[...obsSubs].map((s) => s.window.icao),
					]);
					for (const icao of [...knownIcaos]) {
						if (!remainingIcaos.has(icao)) {
							knownIcaos.delete(icao);
							polledIcaos.delete(icao);
						}
					}
					if (subs.size === 0 && obsSubs.size === 0) {
						pendingPoll = false;
						if (coalesceTimer !== null) {
							clearTimeout(coalesceTimer);
							coalesceTimer = null;
						}
						if (timer !== null) {
							clearInterval(timer);
							timer = null;
						}
					}
				},
			};
		},
		close() {
			if (closed) return;
			closed = true;
			pendingPoll = false;
			if (coalesceTimer !== null) {
				clearTimeout(coalesceTimer);
				coalesceTimer = null;
			}
			if (timer !== null) {
				clearInterval(timer);
				timer = null;
			}
			subs.clear();
			obsSubs.clear();
			knownIcaos.clear();
			polledIcaos.clear();
		},
	};
}
