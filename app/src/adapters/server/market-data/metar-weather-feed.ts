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
	computeRoutineMetarHigh,
	parseRoutineMetarTenthsC,
	parseWeatherLocalDayWindow,
	parseWeatherMarketSpec,
	type RawMetarRecord,
	roundTenthsToWhole,
	type WeatherFloorState,
	type WeatherLocalDayWindow,
	type WeatherMarketSpec,
	type WeatherTempUnit,
} from "./metar-weather-parser";

export {
	computeRoutineMetarHigh,
	parseRoutineMetarTenthsC,
	parseWeatherLocalDayWindow,
	parseWeatherMarketSpec,
	type RawMetarRecord,
	roundTenthsToWhole,
	type WeatherFloorState,
	type WeatherLocalDayWindow,
	type WeatherMarketSpec,
	type WeatherTempUnit,
};

const DEFAULT_AWC_BASE_URL = "https://aviationweather.gov/api/data/metar";
const DEFAULT_POLL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_REGISTER_COALESCE_MS = 50;

export interface MetarSlotSubscription {
	current(): WeatherFloorState | null;
	stop(): void;
}

export interface MetarWeatherFeed {
	register(
		spec: WeatherMarketSpec,
		onUpdate: (observedAtMs: number) => void,
	): MetarSlotSubscription;
	close(): void;
}

function cacheKey(spec: WeatherMarketSpec): string {
	return `${spec.icao}:${spec.dayStartUtcMs}:${spec.dayEndUtcMs}:${spec.unit}`;
}

export function createMetarWeatherFeed(args: {
	readonly logger: LoggerPort;
	readonly fetchFn?: typeof fetch;
	readonly baseUrl?: string;
	readonly pollMs?: number;
	readonly timeoutMs?: number;
	readonly registerCoalesceMs?: number;
	readonly now?: () => number;
}): MetarWeatherFeed {
	const fetchFn = args.fetchFn ?? fetch;
	const baseUrl = args.baseUrl ?? DEFAULT_AWC_BASE_URL;
	const pollMs = args.pollMs ?? DEFAULT_POLL_MS;
	const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const registerCoalesceMs =
		args.registerCoalesceMs ?? DEFAULT_REGISTER_COALESCE_MS;
	const now = args.now ?? Date.now;

	type SubEntry = {
		readonly spec: WeatherMarketSpec;
		readonly key: string;
		readonly onUpdate: (observedAtMs: number) => void;
	};

	const subs = new Set<SubEntry>();
	const monotonicHigh = new Map<string, number>();
	const lastObservedAtMs = new Map<string, number>();
	const knownIcaos = new Set<string>();
	const polledIcaos = new Set<string>();
	let closed = false;
	let polling = false;
	let pendingPoll = false;
	let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;

	const poll = async (): Promise<void> => {
		if (closed || polling || subs.size === 0) return;
		const icaos = [...new Set([...subs].map((s) => s.spec.icao))].sort();
		if (icaos.length === 0) return;
		polling = true;
		const startedAtMs = now();
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), timeoutMs);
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
			if (!res.ok) {
				args.logger.warn(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_failed",
						icaos,
						error_code: `http_${res.status}`,
					},
					"rewards-maker METAR poll failed",
				);
				return;
			}
			const json: unknown = await res.json();
			if (!Array.isArray(json)) {
				args.logger.warn(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_failed",
						icaos,
						error_code: "invalid_payload",
					},
					"rewards-maker METAR poll failed",
				);
				return;
			}
			const byIcao = new Map<string, RawMetarRecord[]>();
			for (const item of json) {
				if (!item || typeof item !== "object") continue;
				const rec = item as RawMetarRecord;
				const id = rec.icaoId?.trim().toUpperCase();
				if (!id) continue;
				const list = byIcao.get(id);
				if (list) list.push(rec);
				else byIcao.set(id, [rec]);
			}

			const atMs = now();
			const changedKeys = new Set<string>();
			const activeKeys = new Set([...subs].map((s) => s.key));

			for (const sub of subs) {
				const records = byIcao.get(sub.spec.icao) ?? [];
				const computed = computeRoutineMetarHigh({
					records,
					dayStartUtcMs: sub.spec.dayStartUtcMs,
					dayEndUtcMs: sub.spec.dayEndUtcMs,
					unit: sub.spec.unit,
				});
				lastObservedAtMs.set(sub.key, atMs);
				if (computed === null) continue;
				const prev = monotonicHigh.get(sub.key);
				if (prev === undefined || computed > prev) {
					monotonicHigh.set(sub.key, computed);
					changedKeys.add(sub.key);
				}
			}

			// Prune cache entries no longer referenced by any active subscription.
			for (const k of monotonicHigh.keys()) {
				if (!activeKeys.has(k)) monotonicHigh.delete(k);
			}
			for (const k of lastObservedAtMs.keys()) {
				if (!activeKeys.has(k)) lastObservedAtMs.delete(k);
			}

			const firstPollIcaos = icaos.filter((id) => !polledIcaos.has(id));
			for (const id of icaos) {
				polledIcaos.add(id);
			}
			if (!closed && (firstPollIcaos.length > 0 || changedKeys.size > 0)) {
				args.logger.info(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_ok",
						icaos,
						records_count: json.length,
						updated_keys: changedKeys.size,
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
		} catch (error) {
			if (!closed) {
				args.logger.warn(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_failed",
						icaos,
						error_code: error instanceof Error ? error.name : "unknown",
					},
					"rewards-maker METAR poll failed",
				);
			}
		} finally {
			clearTimeout(timeout);
			polling = false;
			if (!closed && pendingPoll && subs.size > 0) {
				pendingPoll = false;
				void poll();
			}
		}
	};

	const scheduleImmediatePoll = () => {
		if (closed || subs.size === 0) return;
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
			if (closed || subs.size === 0) return;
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
					return {
						unit: spec.unit,
						bracketMaxInclusive: spec.bracketMaxInclusive,
						observedHigh,
						observedAtMs: lastObservedAtMs.get(entry.key) ?? null,
					};
				},
				stop() {
					if (stopped) return;
					stopped = true;
					subs.delete(entry);
					const remainingIcaos = new Set([...subs].map((s) => s.spec.icao));
					for (const icao of [...knownIcaos]) {
						if (!remainingIcaos.has(icao)) {
							knownIcaos.delete(icao);
							polledIcaos.delete(icao);
						}
					}
					if (subs.size === 0) {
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
			knownIcaos.clear();
			polledIcaos.clear();
		},
	};
}
