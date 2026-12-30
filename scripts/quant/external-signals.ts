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
	detectFixedCadenceMinutes,
	parseMetarTempTenthsC,
	type RawMetarRecord,
	type WeatherFloorState,
	type WeatherMarketSpec,
} from "../../app/src/adapters/server/market-data/metar-weather-parser";

export const AWC_METAR_STREAM_KEY = "awc_metar:metar_obs" as const;
export const KALSHI_ORDERBOOK_STREAM_KEY =
	"kalshi_orderbook:orderbook_delta" as const;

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

export interface MetarObsTimeline {
	readonly streamKey: typeof AWC_METAR_STREAM_KEY;
	readonly hasEvents: boolean;
	snapshotAt(
		icao: string,
		dayStartUtcMs: number,
		dayEndUtcMs: number,
		nowMs: number,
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

		// Preserve observedHigh and its next confirmation obs (so >5.0C glitch filter in plan.ts keeps confirmed jumps).
		let peakIdx = 0;
		for (let i = 1; i < routineSorted.length; i += 1) {
			const cur = routineSorted[i] as MetarObsEntryLike;
			const best = routineSorted[peakIdx] as MetarObsEntryLike;
			if (cur.tempC > best.tempC) peakIdx = i;
		}
		const selected = new Set<number>([peakIdx]);
		if (peakIdx + 1 < routineSorted.length) {
			selected.add(peakIdx + 1);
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
		): MetarObsSnapshot {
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
					if (prev === undefined || e.tempC < prev) {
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

interface KalshiEntityTimelineState {
	readonly cursor: ExternalSignalCursor<KalshiOrderbookPayload>;
	lastValid: KalshiExternalFairSample | null;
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
 * Guarantees strict `atMs <= nowMs` monotonicity and never double-inverts prices.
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

	if (stream) {
		for (const [rawConditionId, events] of Object.entries(stream)) {
			if (!Array.isArray(events) || events.length === 0) continue;
			const conditionKey = rawConditionId.trim().toLowerCase();
			if (!conditionKey) continue;
			const existing = buckets.get(conditionKey);
			if (existing) {
				existing.push(...events);
			} else {
				buckets.set(conditionKey, [...events]);
			}
		}
	}

	const byCondition = new Map<string, KalshiEntityTimelineState>();
	for (const [conditionKey, events] of buckets) {
		// Sort defensively only when duplicate differently-cased keys merged or out-of-order.
		let sorted = true;
		for (let i = 1; i < events.length; i += 1) {
			if (
				(events[i] as ExternalSignalEvent<KalshiOrderbookPayload>).atMs <
				(events[i - 1] as ExternalSignalEvent<KalshiOrderbookPayload>).atMs
			) {
				sorted = false;
				break;
			}
		}
		if (!sorted) {
			events.sort((a, b) => a.atMs - b.atMs);
		}
		byCondition.set(conditionKey, {
			cursor: createExternalSignalCursor(events),
			lastValid: null,
		});
	}

	return {
		streamKey: KALSHI_ORDERBOOK_STREAM_KEY,
		hasEvents: byCondition.size > 0,
		at(conditionId: string, nowMs: number): KalshiExternalFairSample | null {
			if (typeof conditionId !== "string") return null;
			const state = byCondition.get(conditionId.trim().toLowerCase());
			if (!state) return null;

			const fresh = state.cursor.drainUntil(nowMs);
			for (const ev of fresh) {
				const parsed = parseKalshiOrderbookEvent(ev);
				if (parsed !== null) {
					state.lastValid = parsed;
				}
			}
			return state.lastValid;
		},
		nextEventAtMs(conditionId: string): number | null {
			if (typeof conditionId !== "string") return null;
			const state = byCondition.get(conditionId.trim().toLowerCase());
			return state ? state.cursor.nextEventAtMs() : null;
		},
		peekObservedAtMs(conditionId: string): number | null {
			if (typeof conditionId !== "string") return null;
			const state = byCondition.get(conditionId.trim().toLowerCase());
			return state?.lastValid?.observedAtMs ?? null;
		},
	};
}
