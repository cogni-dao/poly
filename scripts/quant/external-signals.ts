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
	BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
	BINANCE_DERIBIT_SOURCE_ID,
	type BinanceDeribitPricingMode,
	type CryptoDeribitCurrency,
	type CryptoDigitalMarketSpec,
	type CryptoSpotSymbol,
	computeCryptoDigitalProb,
	type DeribitExpirySlice,
	type DeribitOptionSurface,
	type DeribitStrikePoint,
	interpolateDeribitSurfaceIv,
	parseDeribitExpiryMs,
} from "../../app/src/adapters/server/market-data/crypto-digital-market-parser";
import {
	computeRoutineMetarHigh,
	detectFixedCadenceMinutes,
	parseMetarTempTenthsC,
	type RawMetarRecord,
	type WeatherFloorState,
	type WeatherMarketSpec,
} from "../../app/src/adapters/server/market-data/metar-weather-parser";
import {
	type CryptoRvSviRvCache,
	type CryptoRvSviSurfaceCache,
	createCryptoRvSviEnsembleEvaluator,
} from "../../app/src/features/fair-value/crypto-distribution-model";

export const AWC_METAR_STREAM_KEY = "awc_metar:metar_obs" as const;
export const KALSHI_ORDERBOOK_STREAM_KEY =
	"kalshi_orderbook:orderbook_delta" as const;
export const KALSHI_LIVENESS_ENTITY_KEY = "__ws_liveness__" as const;
export const BINANCE_SPOT_STREAM_KEY = "binance_spot:spot_ticker" as const;
export const DERIBIT_OPTIONS_STREAM_KEY =
	"deribit_options:option_surface" as const;

const KALSHI_MIN_PRICE = 0.0001;
const KALSHI_MAX_PRICE = 0.9999;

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
	/** Read-only peek of the next future event timestamp (`atMs > nowMs`), or null. */
	nextEventAtMs(): number | null;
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
		nextEventAtMs(): number | null {
			const next = events[cursor];
			return next ? next.atMs : null;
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
	/** Read-only peek of next unseen METAR event timestamp for this station, or null. */
	nextEventAtMs(spec: WeatherMarketSpec): number | null;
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
		nextEventAtMs(spec: WeatherMarketSpec): number | null {
			const state = byIcao.get(spec.icao);
			return state ? state.cursor.nextEventAtMs() : null;
		},
	};
}

const MAX_METAR_OBS_COUNT_BOUND = 96;
const SPECI_PREFIX_RE = /^\s*SPECI\b/i;

export interface MetarObsEntryLike {
	readonly obsAtMs: number;
	readonly tempC: number;
	readonly isSpeci: boolean;
}

export interface MetarObsSnapshot {
	readonly metarObs: readonly MetarObsEntryLike[];
	readonly metarReceiptAtMs: number | null;
	readonly unparseableTempCount?: number;
}

export type MetarObsTemperatureMode = "daily_high" | "daily_low";

export interface MetarObsSnapshotOptions {
	readonly temperatureMode?: MetarObsTemperatureMode | undefined;
}

export interface MetarObsTimeline {
	readonly streamKey: typeof AWC_METAR_STREAM_KEY;
	readonly hasEvents: boolean;
	snapshotAt(
		icao: string,
		dayStartUtcMs: number,
		dayEndUtcMs: number,
		nowMs: number,
		options?: MetarObsSnapshotOptions,
	): MetarObsSnapshot;
}

interface RawMetarObsEntry {
	readonly atMs: number;
	readonly obsAtMs: number;
	readonly tempC: number;
	readonly explicitSpeci: boolean;
	readonly rawRecord: RawMetarRecord;
}

interface MetarObsStationState {
	readonly cursor: ExternalSignalCursor<MetarPayload>;
	readonly entries: RawMetarObsEntry[];
	readonly unparseableObsTimes: number[];
}

function isExplicitSpeciRecord(rec: RawMetarRecord): boolean {
	if (rec.metarType?.trim().toUpperCase() === "SPECI") return true;
	const rawOb = rec.rawOb ?? "";
	return rawOb.length > 0 && SPECI_PREFIX_RE.test(rawOb);
}

function boundMetarObs(
	routineSorted: readonly MetarObsEntryLike[],
	speciSorted: readonly MetarObsEntryLike[],
): MetarObsEntryLike[] {
	const total = routineSorted.length + speciSorted.length;
	if (total <= MAX_METAR_OBS_COUNT_BOUND) {
		return [...routineSorted, ...speciSorted].sort(
			(a, b) => a.obsAtMs - b.obsAtMs || Number(a.isSpeci) - Number(b.isSpeci),
		);
	}

	const keepSpeci: MetarObsEntryLike[] = [];
	const keepRoutine: MetarObsEntryLike[] = [];

	if (routineSorted.length <= MAX_METAR_OBS_COUNT_BOUND) {
		keepRoutine.push(...routineSorted);
		const room = MAX_METAR_OBS_COUNT_BOUND - keepRoutine.length;
		if (room > 0 && speciSorted.length > 0) {
			keepSpeci.push(...speciSorted.slice(-room));
		}
	} else {
		// Reserve latest SPECI only if it is at least as new as the latest routine obs so latestObsIsSpeci stays honest.
		const latestRoutine = routineSorted[routineSorted.length - 1];
		const latestSpeci = speciSorted[speciSorted.length - 1];
		if (
			latestSpeci &&
			(!latestRoutine || latestSpeci.obsAtMs >= latestRoutine.obsAtMs)
		) {
			keepSpeci.push(latestSpeci);
		}
		const maxRoutine = MAX_METAR_OBS_COUNT_BOUND - keepSpeci.length;

		// Preserve BOTH observedHigh and observedLow plus each next confirmation obs (so >5.0C glitch filters keep confirmed jumps/drops).
		let peakIdx = 0;
		let troughIdx = 0;
		for (let i = 1; i < routineSorted.length; i += 1) {
			const cur = routineSorted[i] as MetarObsEntryLike;
			const bestHigh = routineSorted[peakIdx] as MetarObsEntryLike;
			const bestLow = routineSorted[troughIdx] as MetarObsEntryLike;
			if (cur.tempC > bestHigh.tempC) peakIdx = i;
			if (cur.tempC < bestLow.tempC) troughIdx = i;
		}
		const selected = new Set<number>([peakIdx, troughIdx]);
		if (peakIdx + 1 < routineSorted.length) {
			selected.add(peakIdx + 1);
		}
		if (troughIdx + 1 < routineSorted.length) {
			selected.add(troughIdx + 1);
		}
		for (
			let i = routineSorted.length - 1;
			i >= 0 && selected.size < maxRoutine;
			i -= 1
		) {
			selected.add(i);
		}
		for (const idx of [...selected].sort((a, b) => a - b)) {
			keepRoutine.push(routineSorted[idx] as MetarObsEntryLike);
		}
	}

	return [...keepRoutine, ...keepSpeci].sort(
		(a, b) => a.obsAtMs - b.obsAtMs || Number(a.isSpeci) - Number(b.isSpeci),
	);
}

/**
 * Adapts raw `awc_metar:metar_obs` markers into strictly causal, bounded
 * `metarObs[]` snapshots (`<= 96`) for `poly.metar-lock`. Preserves explicit
 * `SPECI` records and tags off-cadence reports on fixed-cadence stations.
 */
export function createMetarObsTimeline(
	externalSignals: ExternalSignalMap | undefined | null,
): MetarObsTimeline {
	const stream = externalSignals?.[AWC_METAR_STREAM_KEY] as
		| Readonly<Record<string, readonly ExternalSignalEvent<MetarPayload>[]>>
		| undefined;
	const byIcao = new Map<string, MetarObsStationState>();

	if (stream) {
		for (const [rawIcao, events] of Object.entries(stream)) {
			if (!Array.isArray(events) || events.length === 0) continue;
			const icao = rawIcao.trim().toUpperCase();
			if (!icao) continue;
			const sorted = [...events].sort((a, b) => a.atMs - b.atMs);
			byIcao.set(icao, {
				cursor: createExternalSignalCursor(sorted),
				entries: [],
				unparseableObsTimes: [],
			});
		}
	}

	return {
		streamKey: AWC_METAR_STREAM_KEY,
		hasEvents: byIcao.size > 0,
		snapshotAt(
			icao: string,
			dayStartUtcMs: number,
			dayEndUtcMs: number,
			nowMs: number,
			options?: MetarObsSnapshotOptions,
		): MetarObsSnapshot {
			const temperatureMode: MetarObsTemperatureMode =
				options?.temperatureMode ?? "daily_high";
			const state = byIcao.get(icao.trim().toUpperCase());
			if (!state) return { metarObs: [], metarReceiptAtMs: null };

			const fresh = state.cursor.drainUntil(nowMs);
			for (const ev of fresh) {
				if (
					!Number.isFinite(ev.atMs) ||
					typeof ev.obsTimeMs !== "number" ||
					!Number.isFinite(ev.obsTimeMs) ||
					ev.obsTimeMs <= 0
				) {
					continue;
				}
				const rawRecord = toRawMetarRecord(ev);
				const tenthsC = parseMetarTempTenthsC(rawRecord);
				if (tenthsC === null) {
					state.unparseableObsTimes.push(ev.obsTimeMs);
					continue;
				}
				state.entries.push({
					atMs: ev.atMs,
					obsAtMs: ev.obsTimeMs,
					tempC: tenthsC / 10,
					explicitSpeci: isExplicitSpeciRecord(rawRecord),
					rawRecord,
				});
			}

			let unparseableTempCount = 0;
			for (const obsMs of state.unparseableObsTimes) {
				if (obsMs >= dayStartUtcMs && obsMs < dayEndUtcMs && obsMs <= nowMs) {
					unparseableTempCount += 1;
				}
			}
			const unparseableField =
				unparseableTempCount > 0 ? { unparseableTempCount } : {};

			if (state.entries.length === 0) {
				return {
					metarObs: [],
					metarReceiptAtMs: null,
					...unparseableField,
				};
			}

			// Run cadence detection over ALL causal records seen up to nowMs (incl. cold backfill), using epoch seconds.
			const cadenceMinutes = detectFixedCadenceMinutes(
				state.entries.map((e) => e.rawRecord),
			);

			const routineByObs = new Map<number, number>();
			const speciByObs = new Map<number, number>();
			let maxReceiptAtMs: number | null = null;

			for (const e of state.entries) {
				if (
					e.obsAtMs < dayStartUtcMs ||
					e.obsAtMs >= dayEndUtcMs ||
					e.obsAtMs > nowMs
				) {
					continue;
				}
				if (maxReceiptAtMs === null || e.atMs > maxReceiptAtMs) {
					maxReceiptAtMs = e.atMs;
				}
				const utcMin = ((Math.floor(e.obsAtMs / 60_000) % 60) + 60) % 60;
				const isSpeci =
					e.explicitSpeci ||
					(cadenceMinutes !== null && !cadenceMinutes.has(utcMin));
				if (isSpeci) {
					speciByObs.set(e.obsAtMs, e.tempC);
				} else {
					const prev = routineByObs.get(e.obsAtMs);
					const shouldReplace =
						prev === undefined ||
						(temperatureMode === "daily_low" ? e.tempC > prev : e.tempC < prev);
					if (shouldReplace) {
						routineByObs.set(e.obsAtMs, e.tempC);
					}
				}
			}

			if (routineByObs.size === 0 && speciByObs.size === 0) {
				return {
					metarObs: [],
					metarReceiptAtMs: null,
					...unparseableField,
				};
			}

			const routineSorted: MetarObsEntryLike[] = [...routineByObs.entries()]
				.sort(([a], [b]) => a - b)
				.map(([obsAtMs, tempC]) => ({ obsAtMs, tempC, isSpeci: false }));
			const speciSorted: MetarObsEntryLike[] = [...speciByObs.entries()]
				.sort(([a], [b]) => a - b)
				.map(([obsAtMs, tempC]) => ({ obsAtMs, tempC, isSpeci: true }));

			return {
				metarObs: boundMetarObs(routineSorted, speciSorted),
				metarReceiptAtMs: maxReceiptAtMs,
				...unparseableField,
			};
		},
	};
}

export interface KalshiOrderbookPayload {
	readonly kalshi_ticker?: string | null;
	readonly series_ticker?: string | null;
	readonly event_ticker?: string | null;
	readonly sport?: string | null;
	readonly market_type?: string | null;
	readonly inverted?: boolean | null;
	readonly event?: string | null;
	readonly best_bid?: number | null;
	readonly best_ask?: number | null;
	readonly best_bid_size?: number | null;
	readonly best_ask_size?: number | null;
	readonly mid?: number | null;
	readonly micro_price?: number | null;
	readonly spread_cents?: number | null;
	readonly seq?: number | null;
	readonly sid?: number | null;
	readonly epoch?: number | null;
	readonly ws_ms?: number | null;
	readonly connection_epoch?: number | null;
	readonly ws_opened_ms?: number | null;
	readonly active_cids?: readonly string[] | null;
	readonly reason?: string | null;
}

/** Compatible with `informed-volatility-mm-design` §1 `FairValueSample`. */
export interface KalshiExternalFairSample {
	/** Stoikov micro-price in Polymarket `tokens[0]` polarity (already aligned by recorder). */
	readonly pStar: number;
	/** Optional model volatility pass-through; always `null` from raw Kalshi L2 (never fabricated). */
	readonly sigmaModel: number | null;
	/** Honest observation timestamp in ms: clamped `obsTimeMs <= atMs`, else `atMs`. */
	readonly observedAtMs: number;
	/** Replay arrival timestamp (`max(ceil(ts_ns/1e6), receipt_time_ms)`). */
	readonly receivedAtMs: number;
	readonly sourceId: typeof KALSHI_ORDERBOOK_STREAM_KEY;
	readonly kalshiTicker: string | null;
	readonly sport: string | null;
	readonly marketType: string | null;
	/** Provenance only — payload prices are ALREADY polarity-aligned by `kalshi_orderbook.py:1693`. */
	readonly inverted: boolean;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly bestBidSize: number | null;
	readonly bestAskSize: number | null;
	readonly mid: number | null;
	readonly spreadCents: number | null;
	readonly seq: number | null;
}

export interface KalshiOrderbookTimeline
	extends ExternalSignalAdapter<string, KalshiExternalFairSample | null> {
	readonly hasEvents: boolean;
	/** Read-only peek of next unseen event timestamp for this conditionId, or null. */
	nextEventAtMs(conditionId: string): number | null;
	/** Read-only peek of the last valid sample's `observedAtMs` without advancing cursor. */
	peekObservedAtMs(conditionId: string): number | null;
}

interface KalshiSessionMeta {
	readonly connectionEpoch: number | null;
	readonly wsOpenedMs: number | null;
	readonly sid: number | null;
}

interface KalshiEntityTimelineState {
	readonly cursor: ExternalSignalCursor<KalshiOrderbookPayload>;
	readonly livenessCursor: ExternalSignalCursor<KalshiOrderbookPayload> | null;
	resyncCursorIdx: number;
	lastValid: KalshiExternalFairSample | null;
	lastMeta: KalshiSessionMeta | null;
}

function strictPosSafeIntOrNull(raw: unknown): number | null {
	return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
		? raw
		: null;
}

function extractKalshiSessionMeta(
	p: KalshiOrderbookPayload | undefined | null,
): KalshiSessionMeta {
	if (!p || typeof p !== "object") {
		return { connectionEpoch: null, wsOpenedMs: null, sid: null };
	}
	return {
		connectionEpoch: strictPosSafeIntOrNull(p.epoch ?? p.connection_epoch),
		wsOpenedMs: strictPosSafeIntOrNull(p.ws_ms ?? p.ws_opened_ms),
		sid: strictPosSafeIntOrNull(p.sid),
	};
}

function sessionFieldCompatible(a: number | null, b: number | null): boolean {
	if (a === null && b === null) return true;
	if (a === null || b === null) return false;
	return a === b;
}

function sessionsCompatible(
	sampleMeta: KalshiSessionMeta | null,
	eventMeta: KalshiSessionMeta,
): boolean {
	if (sampleMeta === null) return false;
	return (
		sessionFieldCompatible(
			sampleMeta.connectionEpoch,
			eventMeta.connectionEpoch,
		) &&
		sessionFieldCompatible(sampleMeta.wsOpenedMs, eventMeta.wsOpenedMs) &&
		sessionFieldCompatible(sampleMeta.sid, eventMeta.sid)
	);
}

function applyKalshiEvent(
	state: KalshiEntityTimelineState,
	conditionKey: string,
	ev: ExternalSignalEvent<KalshiOrderbookPayload>,
	isConnectionLiveness: boolean,
): void {
	if (!Number.isFinite(ev.atMs)) return;
	const p = ev.payload;
	const kind = p && typeof p === "object" ? p.event : undefined;
	if (kind === "resync" || kind === "book_invalid") {
		state.lastValid = null;
		state.lastMeta = null;
		return;
	}
	if (kind === "heartbeat") {
		if (state.lastValid === null) return;
		const hbMeta = extractKalshiSessionMeta(p);
		if (!sessionsCompatible(state.lastMeta, hbMeta)) return;
		if (isConnectionLiveness) {
			const activeCids = p?.active_cids;
			if (!Array.isArray(activeCids)) return;
			let included = false;
			for (const rawCid of activeCids) {
				if (
					typeof rawCid === "string" &&
					rawCid.trim().toLowerCase() === conditionKey
				) {
					included = true;
					break;
				}
			}
			if (!included) {
				if (ev.atMs > state.lastValid.receivedAtMs) {
					state.lastValid = null;
					state.lastMeta = null;
				}
				return;
			}
		}
		if (
			ev.atMs > state.lastValid.observedAtMs &&
			ev.atMs > state.lastValid.receivedAtMs
		) {
			state.lastValid = { ...state.lastValid, observedAtMs: ev.atMs };
		}
		return;
	}
	if (isConnectionLiveness) return;
	const parsed = parseKalshiOrderbookEvent(ev);
	if (parsed !== null) {
		state.lastValid = parsed;
		state.lastMeta = extractKalshiSessionMeta(p);
	}
}

function shouldApplyBookBeforeSameMsLiveness(
	bookEv: ExternalSignalEvent<KalshiOrderbookPayload>,
	liveEv: ExternalSignalEvent<KalshiOrderbookPayload>,
): boolean {
	const liveKind =
		liveEv.payload && typeof liveEv.payload === "object"
			? liveEv.payload.event
			: undefined;
	const bookKind =
		bookEv.payload && typeof bookEv.payload === "object"
			? bookEv.payload.event
			: undefined;
	if (liveKind === "resync") {
		// Same-session resync runs after bookEv (fail closed); different-session resync runs before a new-session snapshot/delta.
		if (bookKind === "heartbeat" || bookKind === "book_invalid") return true;
		return sessionsCompatible(
			extractKalshiSessionMeta(bookEv.payload),
			extractKalshiSessionMeta(liveEv.payload),
		);
	}
	if (liveKind === "heartbeat") {
		// book_invalid runs after same-ms heartbeat (fail closed); snapshot/delta runs before same-ms heartbeat.
		return bookKind !== "book_invalid";
	}
	return true;
}

function isValidKalshiProb(x: unknown): x is number {
	return (
		typeof x === "number" &&
		Number.isFinite(x) &&
		x >= KALSHI_MIN_PRICE &&
		x <= KALSHI_MAX_PRICE
	);
}

function isNonNegativeFinite(x: unknown): x is number {
	return typeof x === "number" && Number.isFinite(x) && x >= 0;
}

function nonEmptyStrOrNull(x: unknown): string | null {
	return typeof x === "string" && x.length > 0 ? x : null;
}

function parseKalshiOrderbookEvent(
	ev: ExternalSignalEvent<KalshiOrderbookPayload>,
): KalshiExternalFairSample | null {
	if (!Number.isFinite(ev.atMs)) return null;
	const p = ev.payload;
	if (!p || typeof p !== "object") return null;

	const pStar = p.micro_price;
	if (!isValidKalshiProb(pStar)) return null;

	const hasBid = p.best_bid !== undefined && p.best_bid !== null;
	const hasAsk = p.best_ask !== undefined && p.best_ask !== null;
	if (hasBid && !isValidKalshiProb(p.best_bid)) return null;
	if (hasAsk && !isValidKalshiProb(p.best_ask)) return null;
	const bestBid = hasBid ? (p.best_bid as number) : null;
	const bestAsk = hasAsk ? (p.best_ask as number) : null;
	if (bestBid !== null && bestAsk !== null && bestBid >= bestAsk) return null;

	const hasBidSize = p.best_bid_size !== undefined && p.best_bid_size !== null;
	const hasAskSize = p.best_ask_size !== undefined && p.best_ask_size !== null;
	if (hasBidSize && !isNonNegativeFinite(p.best_bid_size)) return null;
	if (hasAskSize && !isNonNegativeFinite(p.best_ask_size)) return null;
	const bestBidSize = hasBidSize ? (p.best_bid_size as number) : null;
	const bestAskSize = hasAskSize ? (p.best_ask_size as number) : null;

	const mid = isValidKalshiProb(p.mid) ? p.mid : null;
	const spreadCents = isNonNegativeFinite(p.spread_cents)
		? p.spread_cents
		: null;
	const seq =
		typeof p.seq === "number" && Number.isSafeInteger(p.seq) && p.seq >= 0
			? p.seq
			: null;

	const observedAtMs =
		typeof ev.obsTimeMs === "number" &&
		Number.isFinite(ev.obsTimeMs) &&
		ev.obsTimeMs > 0
			? Math.min(ev.obsTimeMs, ev.atMs)
			: ev.atMs;

	// Never invert payload prices here: kalshi_orderbook.py:960-973,1693 already
	// aligns micro_price, mid, best_bid, and best_ask to Polymarket tokens[0].
	return {
		pStar,
		sigmaModel: null,
		observedAtMs,
		receivedAtMs: ev.atMs,
		sourceId: KALSHI_ORDERBOOK_STREAM_KEY,
		kalshiTicker: nonEmptyStrOrNull(p.kalshi_ticker),
		sport: nonEmptyStrOrNull(p.sport),
		marketType: nonEmptyStrOrNull(p.market_type),
		inverted: p.inverted === true,
		bestBid,
		bestAsk,
		bestBidSize,
		bestAskSize,
		mid,
		spreadCents,
		seq,
	};
}

/**
 * Adapts `kalshi_orderbook:orderbook_delta` markers into point-in-time
 * `KalshiExternalFairSample` snapshots keyed case-insensitively by `conditionId`.
 * Guarantees strict `atMs <= nowMs` monotonicity, never double-inverts prices,
 * and consumes bounded `__ws_liveness__` heartbeat/resync markers when present
 * (`ABSENT_IS_OLD` for legacy tapes lacking heartbeats).
 */
export function createKalshiOrderbookTimeline(
	externalSignals: ExternalSignalMap | undefined | null,
): KalshiOrderbookTimeline {
	const stream = externalSignals?.[KALSHI_ORDERBOOK_STREAM_KEY] as
		| Readonly<
				Record<string, readonly ExternalSignalEvent<KalshiOrderbookPayload>[]>
		  >
		| undefined;
	const buckets = new Map<
		string,
		ExternalSignalEvent<KalshiOrderbookPayload>[]
	>();
	const livenessEvents: ExternalSignalEvent<KalshiOrderbookPayload>[] = [];
	const livenessLower = KALSHI_LIVENESS_ENTITY_KEY.toLowerCase();

	if (stream) {
		for (const [rawConditionId, events] of Object.entries(stream)) {
			if (!Array.isArray(events) || events.length === 0) continue;
			const conditionKey = rawConditionId.trim().toLowerCase();
			if (!conditionKey) continue;
			if (conditionKey === livenessLower) {
				livenessEvents.push(...events);
				continue;
			}
			const existing = buckets.get(conditionKey);
			if (existing) {
				existing.push(...events);
			} else {
				buckets.set(conditionKey, [...events]);
			}
		}
	}

	sortEventsIfNeeded(livenessEvents);
	const resyncEventTimes: number[] = [];
	for (const ev of livenessEvents) {
		if (
			Number.isFinite(ev.atMs) &&
			ev.payload &&
			typeof ev.payload === "object" &&
			ev.payload.event === "resync"
		) {
			resyncEventTimes.push(ev.atMs);
		}
	}

	const byCondition = new Map<string, KalshiEntityTimelineState>();
	for (const [conditionKey, events] of buckets) {
		// Sort defensively only when duplicate differently-cased keys merged or out-of-order.
		sortEventsIfNeeded(events);
		byCondition.set(conditionKey, {
			cursor: createExternalSignalCursor(events),
			livenessCursor:
				livenessEvents.length > 0
					? createExternalSignalCursor(livenessEvents)
					: null,
			resyncCursorIdx: 0,
			lastValid: null,
			lastMeta: null,
		});
	}

	return {
		streamKey: KALSHI_ORDERBOOK_STREAM_KEY,
		hasEvents: byCondition.size > 0,
		at(conditionId: string, nowMs: number): KalshiExternalFairSample | null {
			if (typeof conditionId !== "string") return null;
			const conditionKey = conditionId.trim().toLowerCase();
			const state = byCondition.get(conditionKey);
			if (!state) return null;

			while (
				state.resyncCursorIdx < resyncEventTimes.length &&
				(resyncEventTimes[state.resyncCursorIdx] as number) <= nowMs
			) {
				state.resyncCursorIdx += 1;
			}

			const freshBook = state.cursor.drainUntil(nowMs);
			const freshLive = state.livenessCursor
				? state.livenessCursor.drainUntil(nowMs)
				: [];
			if (freshLive.length === 0) {
				for (const ev of freshBook) {
					applyKalshiEvent(state, conditionKey, ev, false);
				}
			} else {
				let bi = 0;
				let li = 0;
				while (bi < freshBook.length && li < freshLive.length) {
					const bookEv = freshBook[
						bi
					] as ExternalSignalEvent<KalshiOrderbookPayload>;
					const liveEv = freshLive[
						li
					] as ExternalSignalEvent<KalshiOrderbookPayload>;
					if (
						bookEv.atMs < liveEv.atMs ||
						(bookEv.atMs === liveEv.atMs &&
							shouldApplyBookBeforeSameMsLiveness(bookEv, liveEv))
					) {
						applyKalshiEvent(state, conditionKey, bookEv, false);
						bi += 1;
					} else {
						applyKalshiEvent(state, conditionKey, liveEv, true);
						li += 1;
					}
				}
				while (bi < freshBook.length) {
					applyKalshiEvent(
						state,
						conditionKey,
						freshBook[bi] as ExternalSignalEvent<KalshiOrderbookPayload>,
						false,
					);
					bi += 1;
				}
				while (li < freshLive.length) {
					applyKalshiEvent(
						state,
						conditionKey,
						freshLive[li] as ExternalSignalEvent<KalshiOrderbookPayload>,
						true,
					);
					li += 1;
				}
			}
			return state.lastValid;
		},
		nextEventAtMs(conditionId: string): number | null {
			if (typeof conditionId !== "string") return null;
			const state = byCondition.get(conditionId.trim().toLowerCase());
			if (!state) return null;
			const nextBook = state.cursor.nextEventAtMs();
			const nextResync =
				state.resyncCursorIdx < resyncEventTimes.length
					? (resyncEventTimes[state.resyncCursorIdx] as number)
					: null;
			if (nextBook === null) return nextResync;
			if (nextResync === null) return nextBook;
			return Math.min(nextBook, nextResync);
		},
		peekObservedAtMs(conditionId: string): number | null {
			if (typeof conditionId !== "string") return null;
			const state = byCondition.get(conditionId.trim().toLowerCase());
			return state?.lastValid?.observedAtMs ?? null;
		},
	};
}

/** Compact `[openMs, closeMs, close]` Binance 5m kline tuple. */
export type BinanceKlineTuple = readonly [number, number, number];

export interface CryptoExternalFairSample {
	readonly pStar: number;
	readonly sigmaModel: null;
	readonly observedAtMs: number;
	readonly receivedAtMs: number;
	readonly sourceId: string;
}

export interface CryptoFairTimelineOptions {
	readonly binanceKlines?: Readonly<
		Record<string, readonly BinanceKlineTuple[]>
	>;
	readonly maxSpotAgeMs?: number;
	readonly maxIvAgeMs?: number;
	readonly maxRvAgeMs?: number;
	readonly blendWeightT3?: number;
	readonly rvLookbackDays?: number;
}

export interface CryptoFairTimeline {
	readonly hasEvents: boolean;
	at(
		spec: CryptoDigitalMarketSpec,
		nowMs: number,
		mode: BinanceDeribitPricingMode,
	): CryptoExternalFairSample | null;
	nextEventAtMs(spec: CryptoDigitalMarketSpec): number | null;
	peekObservedAtMs(spec: CryptoDigitalMarketSpec): number | null;
}

interface BinanceSpotPayload {
	readonly bid_price?: unknown;
	readonly ask_price?: unknown;
	readonly mid_price?: unknown;
	readonly bid_qty?: unknown;
	readonly ask_qty?: unknown;
}

interface DeribitSurfacePayload {
	readonly currency?: unknown;
	readonly expiry?: unknown;
	readonly expiry_ms?: unknown;
	readonly underlying_price?: unknown;
	readonly strikes?: unknown;
}

interface StoredCryptoSpot {
	readonly price: number;
	readonly observedAtMs: number;
	readonly receivedAtMs: number;
}

interface StoredKlineBar {
	readonly openMs: number;
	readonly closeMs: number;
	readonly close: number;
}

interface StoredDeribitSlice extends DeribitExpirySlice {
	readonly receiptAtMs: number;
}

const CRYPTO_DEFAULT_MAX_SPOT_AGE_MS = 15_000;
const CRYPTO_DEFAULT_MAX_IV_AGE_MS = 180_000;
const CRYPTO_DEFAULT_MAX_RV_AGE_MS = 1_800_000;
const CRYPTO_DEFAULT_BLEND_WEIGHT_T3 = 0.25;
const CRYPTO_DEFAULT_RV_LOOKBACK_DAYS = 30;
const CRYPTO_KLINE_5M_MS = 5 * 60_000;
const CRYPTO_HOUR_MS = 3_600_000;
const CRYPTO_DAY_MS = 86_400_000;
const CRYPTO_MS_PER_YEAR = 365 * CRYPTO_DAY_MS;
const CRYPTO_MIN_SIGMA_ANN = 0.05;
const CRYPTO_MAX_SIGMA_ANN = 5.0;

function parseCryptoFiniteNum(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.length === 0) return null;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function parseBinanceSpotEvent(
	ev: ExternalSignalEvent<BinanceSpotPayload>,
): StoredCryptoSpot | null {
	if (!Number.isFinite(ev.atMs)) return null;
	const p = ev.payload;
	if (!p || typeof p !== "object") return null;

	const bestBid = parseCryptoFiniteNum(p.bid_price);
	const bestAsk = parseCryptoFiniteNum(p.ask_price);
	const bidQty = parseCryptoFiniteNum(p.bid_qty);
	const askQty = parseCryptoFiniteNum(p.ask_qty);
	const midPrice = parseCryptoFiniteNum(p.mid_price);

	let price: number | null = null;
	if (
		bestBid !== null &&
		bestAsk !== null &&
		bestBid > 0 &&
		bestAsk > 0 &&
		bestAsk >= bestBid
	) {
		if (
			bidQty !== null &&
			askQty !== null &&
			bidQty > 0 &&
			askQty > 0 &&
			Number.isFinite(bidQty + askQty)
		) {
			price = (bestAsk * bidQty + bestBid * askQty) / (bidQty + askQty);
		} else {
			price = (bestBid + bestAsk) / 2;
		}
	} else if (midPrice !== null && midPrice > 0) {
		price = midPrice;
	}
	if (price === null || !Number.isFinite(price) || price <= 0) return null;

	const observedAtMs =
		typeof ev.obsTimeMs === "number" &&
		Number.isFinite(ev.obsTimeMs) &&
		ev.obsTimeMs > 0
			? Math.min(ev.obsTimeMs, ev.atMs)
			: ev.atMs;

	return { price, observedAtMs, receivedAtMs: ev.atMs };
}

function parseDeribitSurfaceEvent(
	ev: ExternalSignalEvent<DeribitSurfacePayload>,
	fallbackCurrency: CryptoDeribitCurrency,
	fallbackExpiry: string,
): {
	readonly currency: CryptoDeribitCurrency;
	readonly slice: StoredDeribitSlice;
} | null {
	if (!Number.isFinite(ev.atMs)) return null;
	const p = ev.payload;
	if (!p || typeof p !== "object") return null;

	const rawCur =
		typeof p.currency === "string"
			? p.currency.trim().toUpperCase()
			: fallbackCurrency;
	if (rawCur !== "BTC" && rawCur !== "ETH") return null;
	const currency: CryptoDeribitCurrency = rawCur;

	const expiry =
		typeof p.expiry === "string" && p.expiry.trim().length > 0
			? p.expiry.trim().toUpperCase()
			: fallbackExpiry.trim().toUpperCase();
	if (!expiry) return null;

	const rawExpiryMs = parseCryptoFiniteNum(p.expiry_ms);
	const expiryMs =
		rawExpiryMs !== null && rawExpiryMs > 0
			? rawExpiryMs
			: parseDeribitExpiryMs(expiry);
	if (expiryMs === null || !Number.isFinite(expiryMs) || expiryMs <= ev.atMs) {
		return null;
	}

	const forward = parseCryptoFiniteNum(p.underlying_price);
	if (forward === null || !Number.isFinite(forward) || forward <= 0) {
		return null;
	}

	if (!Array.isArray(p.strikes) || p.strikes.length === 0) return null;
	const byStrike = new Map<number, number>();
	for (const row of p.strikes) {
		if (!Array.isArray(row) || row.length < 3) continue;
		const strike = parseCryptoFiniteNum(row[0]);
		const iv = parseCryptoFiniteNum(row[2]);
		if (
			strike === null ||
			iv === null ||
			strike <= 0 ||
			iv < CRYPTO_MIN_SIGMA_ANN ||
			iv > CRYPTO_MAX_SIGMA_ANN
		) {
			continue;
		}
		byStrike.set(strike, iv);
	}
	if (byStrike.size === 0) return null;
	const points: DeribitStrikePoint[] = [...byStrike.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([strike, iv]) => ({ strike, iv }));

	return {
		currency,
		slice: {
			expiry,
			expiryMs,
			forward,
			receiptAtMs: ev.atMs,
			points,
		},
	};
}

function sortEventsIfNeeded<T>(events: ExternalSignalEvent<T>[]): void {
	let sorted = true;
	for (let i = 1; i < events.length; i += 1) {
		if (
			(events[i] as ExternalSignalEvent<T>).atMs <
			(events[i - 1] as ExternalSignalEvent<T>).atMs
		) {
			sorted = false;
			break;
		}
	}
	if (!sorted) {
		events.sort((a, b) => a.atMs - b.atMs);
	}
}

interface CryptoSymbolState {
	readonly cursor: ExternalSignalCursor<BinanceSpotPayload>;
	readonly extKlines: readonly StoredKlineBar[];
	extKlineIdx: number;
	readonly extKlinesByClose: Map<number, StoredKlineBar>;
	readonly synthBarsByClose: Map<number, StoredKlineBar>;
	activeSynthBucket: StoredKlineBar | null;
	lastValid: StoredCryptoSpot | null;
	lastBarChangeSeq: number;
	cachedRvHourBucket: number;
	cachedRvBarSeq: number;
	cachedRv: CryptoRvSviRvCache | null;
	cachedRvObservedAtMs: number;
}

interface CryptoCurrencyState {
	readonly cursor: ExternalSignalCursor<{
		readonly fallbackExpiry: string;
		readonly payload: DeribitSurfacePayload;
	}>;
	readonly slicesByExpiry: Map<string, StoredDeribitSlice>;
	revision: number;
	cachedSviKey: string;
	cachedSvi: CryptoRvSviSurfaceCache | null;
}

function parseExtKlines(
	raw: readonly BinanceKlineTuple[] | undefined,
): StoredKlineBar[] {
	if (!Array.isArray(raw) || raw.length === 0) return [];
	const byClose = new Map<number, StoredKlineBar>();
	for (const row of raw) {
		if (!Array.isArray(row) || row.length !== 3) continue;
		const [openMs, closeMs, close] = row;
		if (
			typeof openMs !== "number" ||
			typeof closeMs !== "number" ||
			typeof close !== "number" ||
			!Number.isFinite(openMs) ||
			!Number.isFinite(closeMs) ||
			!Number.isFinite(close) ||
			openMs < 0 ||
			closeMs <= openMs ||
			close <= 0
		) {
			continue;
		}
		byClose.set(closeMs, { openMs, closeMs, close });
	}
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

/**
 * Adapts PR #986 recorded `binance_spot:spot_ticker` + `deribit_options:option_surface`
 * markers (plus optional causal `binanceKlines` warm-up tuples) into strictly causal
 * `MarketMakerExternalFairFact`-shaped snapshots for both `bs_iv` and
 * `rv_svi_total_var_ensemble` modes.
 */
export function createCryptoFairTimeline(
	externalSignals: ExternalSignalMap | undefined | null,
	opts: CryptoFairTimelineOptions = {},
): CryptoFairTimeline {
	const maxSpotAgeMs = Math.max(
		1_000,
		opts.maxSpotAgeMs ?? CRYPTO_DEFAULT_MAX_SPOT_AGE_MS,
	);
	const maxIvAgeMs = Math.max(
		1_000,
		opts.maxIvAgeMs ?? CRYPTO_DEFAULT_MAX_IV_AGE_MS,
	);
	const maxRvAgeMs = Math.max(
		1_000,
		opts.maxRvAgeMs ?? CRYPTO_DEFAULT_MAX_RV_AGE_MS,
	);
	const blendWeightT3 = opts.blendWeightT3 ?? CRYPTO_DEFAULT_BLEND_WEIGHT_T3;
	const rvLookbackDays = Math.min(
		30,
		Math.max(1, opts.rvLookbackDays ?? CRYPTO_DEFAULT_RV_LOOKBACK_DAYS),
	);
	const evaluator = createCryptoRvSviEnsembleEvaluator();

	const spotStream = externalSignals?.[BINANCE_SPOT_STREAM_KEY] as
		| Readonly<
				Record<string, readonly ExternalSignalEvent<BinanceSpotPayload>[]>
		  >
		| undefined;
	const spotBuckets = new Map<
		CryptoSpotSymbol,
		ExternalSignalEvent<BinanceSpotPayload>[]
	>();
	if (spotStream) {
		for (const [rawSym, events] of Object.entries(spotStream)) {
			if (!Array.isArray(events) || events.length === 0) continue;
			const sym = rawSym.trim().toUpperCase();
			if (sym !== "BTCUSDT" && sym !== "ETHUSDT") continue;
			const existing = spotBuckets.get(sym);
			if (existing) existing.push(...events);
			else spotBuckets.set(sym, [...events]);
		}
	}
	const bySymbol = new Map<CryptoSpotSymbol, CryptoSymbolState>();
	for (const sym of ["BTCUSDT", "ETHUSDT"] as const) {
		const events = spotBuckets.get(sym) ?? [];
		sortEventsIfNeeded(events);
		const extKlines = parseExtKlines(opts.binanceKlines?.[sym]);
		if (events.length === 0 && extKlines.length === 0) continue;
		bySymbol.set(sym, {
			cursor: createExternalSignalCursor(events),
			extKlines,
			extKlineIdx: 0,
			extKlinesByClose: new Map(),
			synthBarsByClose: new Map(),
			activeSynthBucket: null,
			lastValid: null,
			lastBarChangeSeq: 0,
			cachedRvHourBucket: -1,
			cachedRvBarSeq: -1,
			cachedRv: null,
			cachedRvObservedAtMs: 0,
		});
	}

	const surfaceStream = externalSignals?.[DERIBIT_OPTIONS_STREAM_KEY] as
		| Readonly<
				Record<string, readonly ExternalSignalEvent<DeribitSurfacePayload>[]>
		  >
		| undefined;
	const surfaceBuckets = new Map<
		CryptoDeribitCurrency,
		ExternalSignalEvent<{
			readonly fallbackExpiry: string;
			readonly payload: DeribitSurfacePayload;
		}>[]
	>();
	if (surfaceStream) {
		for (const [rawKey, events] of Object.entries(surfaceStream)) {
			if (!Array.isArray(events) || events.length === 0) continue;
			const sep = rawKey.indexOf(":");
			const keyCur = sep > 0 ? rawKey.slice(0, sep).trim().toUpperCase() : "";
			const keyExp =
				sep > 0
					? rawKey
							.slice(sep + 1)
							.trim()
							.toUpperCase()
					: "";
			for (const ev of events) {
				const p = ev.payload;
				const pCur =
					p && typeof p.currency === "string"
						? p.currency.trim().toUpperCase()
						: keyCur;
				if (pCur !== "BTC" && pCur !== "ETH") continue;
				const cur: CryptoDeribitCurrency = pCur;
				const wrapped = {
					atMs: ev.atMs,
					obsTimeMs: ev.obsTimeMs,
					payload: { fallbackExpiry: keyExp, payload: p },
				};
				const list = surfaceBuckets.get(cur);
				if (list) list.push(wrapped);
				else surfaceBuckets.set(cur, [wrapped]);
			}
		}
	}
	const byCurrency = new Map<CryptoDeribitCurrency, CryptoCurrencyState>();
	for (const cur of ["BTC", "ETH"] as const) {
		const events = surfaceBuckets.get(cur);
		if (!events || events.length === 0) continue;
		sortEventsIfNeeded(events);
		byCurrency.set(cur, {
			cursor: createExternalSignalCursor(events),
			slicesByExpiry: new Map(),
			revision: 0,
			cachedSviKey: "",
			cachedSvi: null,
		});
	}

	const hasEvents = spotBuckets.size > 0 && byCurrency.size > 0;

	function advanceSymbol(
		sym: CryptoSpotSymbol,
		nowMs: number,
	): CryptoSymbolState | null {
		const state = bySymbol.get(sym);
		if (!state) return null;
		const fresh = state.cursor.drainUntil(nowMs);
		for (const ev of fresh) {
			const parsed = parseBinanceSpotEvent(ev);
			if (!parsed) continue;
			state.lastValid = parsed;
			const bucketOpen =
				Math.floor(parsed.observedAtMs / CRYPTO_KLINE_5M_MS) *
				CRYPTO_KLINE_5M_MS;
			const bucketClose = bucketOpen + CRYPTO_KLINE_5M_MS - 1;
			if (
				state.activeSynthBucket !== null &&
				bucketOpen > state.activeSynthBucket.openMs
			) {
				state.synthBarsByClose.set(
					state.activeSynthBucket.closeMs,
					state.activeSynthBucket,
				);
				state.lastBarChangeSeq += 1;
				state.activeSynthBucket = {
					openMs: bucketOpen,
					closeMs: bucketClose,
					close: parsed.price,
				};
			} else if (
				state.activeSynthBucket === null ||
				bucketOpen === state.activeSynthBucket.openMs
			) {
				state.activeSynthBucket = {
					openMs: bucketOpen,
					closeMs: bucketClose,
					close: parsed.price,
				};
			}
		}
		if (
			state.activeSynthBucket !== null &&
			state.activeSynthBucket.closeMs <= nowMs
		) {
			state.synthBarsByClose.set(
				state.activeSynthBucket.closeMs,
				state.activeSynthBucket,
			);
			state.activeSynthBucket = null;
			state.lastBarChangeSeq += 1;
		}
		while (state.extKlineIdx < state.extKlines.length) {
			const bar = state.extKlines[state.extKlineIdx] as StoredKlineBar;
			if (bar.closeMs > nowMs) break;
			state.extKlinesByClose.set(bar.closeMs, bar);
			state.extKlineIdx += 1;
			state.lastBarChangeSeq += 1;
		}
		return state;
	}

	function advanceCurrency(
		cur: CryptoDeribitCurrency,
		nowMs: number,
	): CryptoCurrencyState | null {
		const state = byCurrency.get(cur);
		if (!state) return null;
		const fresh = state.cursor.drainUntil(nowMs);
		for (const ev of fresh) {
			const parsed = parseDeribitSurfaceEvent(
				{
					atMs: ev.atMs,
					obsTimeMs: ev.obsTimeMs,
					payload: ev.payload.payload,
				},
				cur,
				ev.payload.fallbackExpiry,
			);
			if (!parsed) continue;
			state.slicesByExpiry.set(parsed.slice.expiry, parsed.slice);
			state.revision += 1;
		}
		return state;
	}

	function getOrBuildRv(
		state: CryptoSymbolState,
		nowMs: number,
	): {
		readonly cache: CryptoRvSviRvCache;
		readonly observedAtMs: number;
	} | null {
		const hourBucket = Math.floor(nowMs / CRYPTO_HOUR_MS);
		if (
			state.cachedRvHourBucket !== hourBucket ||
			state.cachedRvBarSeq !== state.lastBarChangeSeq
		) {
			const trimBeforeMs =
				nowMs - rvLookbackDays * CRYPTO_DAY_MS - 2 * CRYPTO_HOUR_MS;
			for (const [k] of state.extKlinesByClose) {
				if (k < trimBeforeMs) state.extKlinesByClose.delete(k);
			}
			for (const [k] of state.synthBarsByClose) {
				if (k < trimBeforeMs) state.synthBarsByClose.delete(k);
			}
			const byClose = new Map<number, StoredKlineBar>();
			for (const [k, bar] of state.synthBarsByClose) {
				if (k >= trimBeforeMs && k <= nowMs) byClose.set(k, bar);
			}
			// Real Binance 5m kline takes precedence over synthesized spot-ticker bucket.
			for (const [k, bar] of state.extKlinesByClose) {
				if (k >= trimBeforeMs && k <= nowMs) byClose.set(k, bar);
			}
			const merged = [...byClose.values()].sort(
				(a, b) => a.closeMs - b.closeMs,
			);
			const lastMerged = merged[merged.length - 1];
			state.cachedRvHourBucket = hourBucket;
			state.cachedRvBarSeq = state.lastBarChangeSeq;
			if (!lastMerged || merged.length < 2) {
				state.cachedRv = null;
				state.cachedRvObservedAtMs = 0;
			} else {
				const rvCache = evaluator.prepareRv(merged, nowMs);
				state.cachedRv = rvCache;
				state.cachedRvObservedAtMs = rvCache
					? Math.min(lastMerged.closeMs, nowMs)
					: 0;
			}
		}
		if (!state.cachedRv) return null;
		const rvAgeMs = nowMs - state.cachedRvObservedAtMs;
		if (!Number.isFinite(rvAgeMs) || rvAgeMs < 0 || rvAgeMs > maxRvAgeMs) {
			return null;
		}
		return {
			cache: state.cachedRv,
			observedAtMs: state.cachedRvObservedAtMs,
		};
	}

	return {
		hasEvents,
		at(
			spec: CryptoDigitalMarketSpec,
			nowMs: number,
			mode: BinanceDeribitPricingMode,
		): CryptoExternalFairSample | null {
			if (!Number.isFinite(nowMs) || spec.expiryAtMs <= nowMs) return null;
			const symState = advanceSymbol(spec.symbol, nowMs);
			const curState = advanceCurrency(spec.currency, nowMs);
			const spot = symState?.lastValid ?? null;
			if (!spot || !symState || !curState) return null;
			const spotAgeMs = nowMs - spot.observedAtMs;
			if (
				!Number.isFinite(spotAgeMs) ||
				spotAgeMs < 0 ||
				spotAgeMs > maxSpotAgeMs
			) {
				return null;
			}
			const activeSlices: StoredDeribitSlice[] = [];
			for (const s of curState.slicesByExpiry.values()) {
				const ivAgeMs = nowMs - s.receiptAtMs;
				if (
					s.expiryMs > nowMs &&
					Number.isFinite(ivAgeMs) &&
					ivAgeMs >= 0 &&
					ivAgeMs <= maxIvAgeMs
				) {
					activeSlices.push(s);
				}
			}
			if (activeSlices.length === 0) return null;
			activeSlices.sort((a, b) =>
				a.expiryMs !== b.expiryMs
					? a.expiryMs - b.expiryMs
					: a.expiry < b.expiry
						? -1
						: a.expiry > b.expiry
							? 1
							: 0,
			);
			const minReceiptAtMs = activeSlices.reduce(
				(acc, s) => Math.min(acc, s.receiptAtMs),
				Number.POSITIVE_INFINITY,
			);

			if (mode === "rv_svi_total_var_ensemble") {
				const rv = getOrBuildRv(symState, nowMs);
				if (!rv) return null;
				const activeKey = `${curState.revision}:${activeSlices.map((s) => `${s.expiry}@${s.receiptAtMs}`).join(",")}`;
				if (curState.cachedSviKey !== activeKey) {
					curState.cachedSviKey = activeKey;
					curState.cachedSvi = evaluator.prepareSurface(
						activeSlices.map((s) => ({
							expiryMs: s.expiryMs,
							forward: s.forward,
							observedAtMs: s.receiptAtMs,
							points: s.points,
						})),
						minReceiptAtMs,
					);
				}
				if (!curState.cachedSvi) return null;
				const pStar = evaluator.evaluate({
					strike: spec.strike,
					direction: spec.direction,
					inverted: spec.inverted,
					expiryAtMs: spec.expiryAtMs,
					spot: spot.price,
					spotObservedAtMs: spot.observedAtMs,
					rvCache: rv.cache,
					rvObservedAtMs: rv.observedAtMs,
					sviCache: curState.cachedSvi,
					asOfMs: nowMs,
					maxSpotAgeMs,
					maxRvAgeMs,
					maxSviAgeMs: maxIvAgeMs,
				});
				if (
					pStar === null ||
					!Number.isFinite(pStar) ||
					pStar <= 0 ||
					pStar >= 1
				) {
					return null;
				}
				return {
					pStar,
					sigmaModel: null,
					observedAtMs: spot.observedAtMs,
					receivedAtMs: spot.receivedAtMs,
					sourceId: BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
				};
			}

			const surface: DeribitOptionSurface = {
				currency: spec.currency,
				receiptAtMs: minReceiptAtMs,
				slices: activeSlices,
			};
			const sigmaAnn = interpolateDeribitSurfaceIv(
				surface,
				spec.strike,
				spec.expiryAtMs,
				nowMs,
			);
			if (sigmaAnn === null) return null;
			const tYears = (spec.expiryAtMs - nowMs) / CRYPTO_MS_PER_YEAR;
			const pStar = computeCryptoDigitalProb({
				spot: spot.price,
				strike: spec.strike,
				sigmaAnn,
				tYears,
				direction: spec.direction,
				inverted: spec.inverted,
				blendWeightT3,
			});
			if (pStar === null) return null;
			return {
				pStar,
				sigmaModel: null,
				observedAtMs: spot.observedAtMs,
				receivedAtMs: spot.receivedAtMs,
				sourceId: BINANCE_DERIBIT_SOURCE_ID,
			};
		},
		nextEventAtMs(spec: CryptoDigitalMarketSpec): number | null {
			const tSpot = bySymbol.get(spec.symbol)?.cursor.nextEventAtMs() ?? null;
			const tIv = byCurrency.get(spec.currency)?.cursor.nextEventAtMs() ?? null;
			if (tSpot === null) return tIv;
			if (tIv === null) return tSpot;
			return Math.min(tSpot, tIv);
		},
		peekObservedAtMs(spec: CryptoDigitalMarketSpec): number | null {
			return bySymbol.get(spec.symbol)?.lastValid?.observedAtMs ?? null;
		},
	};
}
