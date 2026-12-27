// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/external-signals`
 * Purpose: Plug-and-play point-in-time external live-signal replay timelines
 *   consumed by `scripts/quant/catalog-replay-lib.ts` (task.1791071353).
 *   Weather METAR (`awc_metar:metar_obs`) is provider #1; future sports, macro,
 *   or news adapters implement `ExternalSignalAdapter<TContext, TOutput>` over
 *   the same cursor-indexed `atMs <= nowMs` contract with zero look-ahead.
 * Scope: Pure TypeScript. Imports only zero-import `metar-weather-parser.ts`
 *   (safe under `sandbox_bundle_candidate.mjs` and Node 22 `--permission`).
 * @public
 */

import {
	computeRoutineMetarHigh,
	type RawMetarRecord,
	type WeatherFloorState,
	type WeatherMarketSpec,
} from "../../app/src/adapters/server/market-data/metar-weather-parser";

export const AWC_METAR_STREAM_KEY = "awc_metar:metar_obs" as const;

export interface ExternalSignalEvent<
	TPayload = Readonly<Record<string, unknown>>,
> {
	readonly atMs: number;
	readonly obsTimeMs: number | null;
	readonly payload: TPayload;
}

/** Nested map: streamKey (`<provider>:<signal_type>`) -> entityKey -> sorted events. */
export type ExternalSignalMap = Readonly<
	Record<string, Readonly<Record<string, readonly ExternalSignalEvent[]>>>
>;

export interface ExternalSignalAdapter<TContext, TOutput> {
	readonly streamKey: string;
	at(context: TContext, nowMs: number): TOutput;
}

export interface ExternalSignalCursor<TPayload> {
	/** Advance monotonically and return all events with `atMs <= nowMs` seen so far. */
	seenAt(nowMs: number): readonly ExternalSignalEvent<TPayload>[];
	/** Advance monotonically and return only newly visible events since the previous call. */
	drainUntil(nowMs: number): readonly ExternalSignalEvent<TPayload>[];
	latestObservedAtMs(): number | null;
}

/**
 * Generic monotonic cursor-indexed timeline for one `(streamKey, entityKey)`.
 * Guarantees strict no-lookahead (`event.atMs <= nowMs`) in amortized O(1).
 */
export function createExternalSignalCursor<TPayload>(
	events: readonly ExternalSignalEvent<TPayload>[],
): ExternalSignalCursor<TPayload> {
	let cursor = 0;
	let lastAtMs: number | null = null;

	function advance(nowMs: number): number {
		const start = cursor;
		while (cursor < events.length) {
			const ev = events[cursor];
			if (!ev || ev.atMs > nowMs) break;
			lastAtMs = ev.atMs;
			cursor += 1;
		}
		return start;
	}

	return {
		seenAt(nowMs: number): readonly ExternalSignalEvent<TPayload>[] {
			advance(nowMs);
			return cursor === 0 ? [] : events.slice(0, cursor);
		},
		drainUntil(nowMs: number): readonly ExternalSignalEvent<TPayload>[] {
			const start = advance(nowMs);
			return start === cursor ? [] : events.slice(start, cursor);
		},
		latestObservedAtMs(): number | null {
			return lastAtMs;
		},
	};
}

interface MetarPayload {
	readonly icao_id?: string | null;
	readonly metar_type?: string | null;
	readonly temp_c?: number | null;
	readonly raw_ob?: string | null;
}

interface IcaoTimelineState {
	readonly cursor: ExternalSignalCursor<MetarPayload>;
	readonly records: RawMetarRecord[];
}

interface CachedMarketFloor {
	lastRecordCount: number;
	monotonicHigh: number | null;
	observedAtMs: number | null;
}

function toRawMetarRecord(
	ev: ExternalSignalEvent<MetarPayload>,
): RawMetarRecord {
	const p = ev.payload ?? {};
	return {
		icaoId: typeof p.icao_id === "string" ? p.icao_id : null,
		// RawMetarRecord.obsTime expects epoch seconds; marker envelope stores ms.
		obsTime:
			typeof ev.obsTimeMs === "number" &&
			Number.isFinite(ev.obsTimeMs) &&
			ev.obsTimeMs > 0
				? Math.floor(ev.obsTimeMs / 1_000)
				: null,
		temp:
			typeof p.temp_c === "number" && Number.isFinite(p.temp_c)
				? p.temp_c
				: null,
		metarType: typeof p.metar_type === "string" ? p.metar_type : null,
		rawOb: typeof p.raw_ob === "string" ? p.raw_ob : null,
	};
}

export interface MetarWeatherTimeline
	extends ExternalSignalAdapter<WeatherMarketSpec, WeatherFloorState | null> {
	readonly hasEvents: boolean;
}

/**
 * Adapts `awc_metar:metar_obs` events into point-in-time `WeatherFloorState`
 * using the exact shared `computeRoutineMetarHigh` reducer (zero duplication,
 * zero look-ahead, amortized O(1) per cycle).
 */
export function createMetarWeatherTimeline(
	externalSignals: ExternalSignalMap | undefined | null,
): MetarWeatherTimeline {
	const stream = externalSignals?.[AWC_METAR_STREAM_KEY] as
		| Readonly<Record<string, readonly ExternalSignalEvent<MetarPayload>[]>>
		| undefined;
	const byIcao = new Map<string, IcaoTimelineState>();
	const cache = new Map<string, CachedMarketFloor>();

	if (stream) {
		for (const [rawIcao, events] of Object.entries(stream)) {
			if (!Array.isArray(events) || events.length === 0) continue;
			const icao = rawIcao.trim().toUpperCase();
			if (!icao) continue;
			byIcao.set(icao, {
				cursor: createExternalSignalCursor(events),
				records: [],
			});
		}
	}

	return {
		streamKey: AWC_METAR_STREAM_KEY,
		hasEvents: byIcao.size > 0,
		at(spec: WeatherMarketSpec, nowMs: number): WeatherFloorState | null {
			const state = byIcao.get(spec.icao);
			if (!state) return null;

			const fresh = state.cursor.drainUntil(nowMs);
			for (const ev of fresh) {
				state.records.push(toRawMetarRecord(ev));
			}
			const count = state.records.length;
			if (count === 0) return null;

			const ckey = `${spec.icao}:${spec.dayStartUtcMs}:${spec.dayEndUtcMs}:${spec.unit}`;
			let cached = cache.get(ckey);
			if (!cached || cached.lastRecordCount !== count) {
				const computed = computeRoutineMetarHigh({
					records: state.records,
					dayStartUtcMs: spec.dayStartUtcMs,
					dayEndUtcMs: spec.dayEndUtcMs,
					unit: spec.unit,
				});
				let nextHigh = cached?.monotonicHigh ?? null;
				if (computed !== null && (nextHigh === null || computed > nextHigh)) {
					nextHigh = computed;
				}
				const latestAt = state.cursor.latestObservedAtMs();
				cached = {
					lastRecordCount: count,
					monotonicHigh: nextHigh,
					observedAtMs: nextHigh !== null ? latestAt : null,
				};
				cache.set(ckey, cached);
			}

			if (cached.monotonicHigh === null) return null;
			return {
				unit: spec.unit,
				bracketMaxInclusive: spec.bracketMaxInclusive,
				observedHigh: cached.monotonicHigh,
				observedAtMs: cached.observedAtMs,
			};
		},
	};
}
