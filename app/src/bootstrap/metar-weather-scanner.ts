// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/metar-weather-scanner`
 * Purpose: Process-singleton cached scanner ranking Polymarket daily
 *   airport-METAR weather markets strictly via `@/features/algorithms/selectors`.
 * Scope: Bootstrap composition root only. Zero Postgres connections.
 * Side-effects: creates processSingletons (`globalThis` registry).
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5073
 * @public
 */

import {
	createMetarWeatherUniverseSource,
	type MetarWeatherUniverseItem,
	type MetarWeatherUniverseReadResult,
	type MetarWeatherUniverseSource,
} from "@/adapters/server/market-data/metar-weather-universe-source";
import {
	METAR_WEATHER_RANKER_ABSENT_VERSION,
	METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
	type MetarWeatherHeldMarket,
	rankMetarWeatherAtVersion,
	resolveMetarWeatherRankerVersion,
} from "@/features/algorithms/selectors";
import { processSingleton } from "@/shared/util/process-singleton";

export const POLY_METAR_WEATHER_UNIVERSE_SOURCE_KEY =
	"poly.market-data.metar-weather-universe-source";
export const POLY_METAR_WEATHER_UNIVERSE_CACHE_KEY =
	"poly.market-data.metar-weather-universe-cache";
export const POLY_METAR_WEATHER_SCANNER_SERVICE_KEY =
	"poly.metar-lock.scanner-service";

const DEFAULT_CACHE_TTL_MS = 60_000;

export type CachedMetarWeatherUniverseReader = {
	read(): Promise<MetarWeatherUniverseReadResult>;
};

export function createCachedMetarWeatherUniverseReader(args: {
	readonly source: MetarWeatherUniverseSource;
	readonly cacheTtlMs?: number;
	readonly now?: () => number;
}): CachedMetarWeatherUniverseReader {
	const cacheTtlMs = args.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const now = args.now ?? Date.now;
	let cached: MetarWeatherUniverseReadResult | null = null;
	let inFlight: Promise<MetarWeatherUniverseReadResult> | null = null;

	return {
		read: async () => {
			const ts = now();
			if (cached && ts - cached.readAtMs < cacheTtlMs) {
				return cached;
			}
			if (inFlight) return inFlight;
			inFlight = args.source
				.read()
				.then((res) => {
					const next: MetarWeatherUniverseReadResult = {
						items: res.items,
						scanComplete: res.scanComplete,
						readAtMs: res.readAtMs,
						warnings: res.warnings,
						...(res.pagesFetched !== undefined
							? { pagesFetched: res.pagesFetched }
							: {}),
						...(res.eventsScanned !== undefined
							? { eventsScanned: res.eventsScanned }
							: {}),
					};
					if (res.items.length > 0 || cached === null) {
						cached = next;
					}
					return next;
				})
				.finally(() => {
					inFlight = null;
				});
			return inFlight;
		},
	};
}

export function getSharedMetarWeatherUniverseReader(): CachedMetarWeatherUniverseReader {
	const source = processSingleton(POLY_METAR_WEATHER_UNIVERSE_SOURCE_KEY, () =>
		createMetarWeatherUniverseSource({ contractKind: "all" }),
	);
	return processSingleton(POLY_METAR_WEATHER_UNIVERSE_CACHE_KEY, () =>
		createCachedMetarWeatherUniverseReader({ source }),
	);
}

export interface MetarWeatherRankedCandidate {
	readonly rank: number;
	readonly score: number;
	readonly hoursToDayEnd: number | null;
	readonly held: boolean;
	readonly item: MetarWeatherUniverseItem;
}

export interface MetarWeatherScannerSnapshot {
	readonly selectorVersion: string;
	readonly scanComplete: boolean;
	readonly candidates: readonly MetarWeatherRankedCandidate[];
	readonly readAtMs: number;
	readonly warnings: readonly string[];
	readonly pagesFetched?: number | undefined;
	readonly eventsScanned?: number | undefined;
}

export interface MetarWeatherScannerService {
	getCandidates(args: {
		readonly version?: string | undefined;
		readonly held: readonly MetarWeatherHeldMarket[];
		readonly liveSlots: number;
		readonly limit: number;
	}): Promise<
		| { readonly ok: true; readonly snapshot: MetarWeatherScannerSnapshot }
		| { readonly ok: false; readonly reason: string }
	>;
}

export function createMetarWeatherScannerService(args: {
	readonly source: MetarWeatherUniverseSource;
	readonly reader?: CachedMetarWeatherUniverseReader;
	readonly cacheTtlMs?: number;
	readonly now?: () => number;
}): MetarWeatherScannerService {
	const now = args.now ?? Date.now;
	const reader =
		args.reader ??
		createCachedMetarWeatherUniverseReader({
			source: args.source,
			...(args.cacheTtlMs !== undefined ? { cacheTtlMs: args.cacheTtlMs } : {}),
			now,
		});

	return {
		async getCandidates(req) {
			const resolved = resolveMetarWeatherRankerVersion(
				req.version ?? METAR_WEATHER_RANKER_ABSENT_VERSION,
			);
			if (!resolved) {
				return { ok: false, reason: "unknown_selector_version" };
			}
			const targetContractKind =
				resolved.id === METAR_WEATHER_RANKER_DAILY_LOW_VERSION
					? "daily_low"
					: "daily_high";
			const universe = await reader.read();
			const byId = new Map(
				universe.items.map((item) => [item.conditionId, item]),
			);
			const filteredItems = universe.items.filter(
				(item) =>
					item.contractKind === undefined ||
					item.contractKind === targetContractKind,
			);
			const ranked = rankMetarWeatherAtVersion(resolved, {
				markets: filteredItems.map((item) => ({
					conditionId: item.conditionId,
					eventId: item.eventId,
					eventSlug: item.eventSlug,
					...(item.eventTitle !== undefined
						? { eventTitle: item.eventTitle }
						: {}),
					...(item.marketSlug !== undefined
						? { marketSlug: item.marketSlug }
						: {}),
					question: item.question,
					stationIcao: item.stationIcao,
					bracketLabel: item.bracketLabel,
					unit: item.unit,
					bracketMinInclusive: item.bracketMinInclusive,
					bracketMaxInclusive: item.bracketMaxInclusive,
					yesTokenId: item.yesTokenId,
					noTokenId: item.noTokenId,
					tickSize: item.tickSize,
					minOrderShares: item.minOrderShares,
					closed: item.closed,
					acceptingOrders: item.acceptingOrders,
					umaDisputed: item.umaDisputed,
					pendingReview: item.pendingReview,
					dayEndUtcMs: item.dayEndUtcMs,
					liquidityUsd: item.liquidityUsd,
					spreadCents: item.spreadCents,
				})),
				held: req.held,
				nowMs: now(),
				scanComplete: universe.scanComplete,
				liveSlots: Math.max(0, Math.floor(req.liveSlots)),
				paperSlots: Math.max(0, Math.floor(req.limit)),
			});
			const candidates: MetarWeatherRankedCandidate[] = [];
			for (const entry of ranked.ranked.slice(0, Math.max(0, req.limit))) {
				const item = byId.get(entry.conditionId);
				if (!item) continue;
				candidates.push({
					rank: entry.rank,
					score: entry.score,
					hoursToDayEnd: entry.hoursToDayEnd,
					held: entry.held,
					item,
				});
			}
			return {
				ok: true,
				snapshot: {
					selectorVersion: ranked.version,
					scanComplete: ranked.scanComplete,
					candidates,
					readAtMs: universe.readAtMs,
					warnings: universe.warnings,
					...(universe.pagesFetched !== undefined
						? { pagesFetched: universe.pagesFetched }
						: {}),
					...(universe.eventsScanned !== undefined
						? { eventsScanned: universe.eventsScanned }
						: {}),
				},
			};
		},
	};
}

export function getMetarWeatherScannerService(): MetarWeatherScannerService {
	const source = processSingleton(POLY_METAR_WEATHER_UNIVERSE_SOURCE_KEY, () =>
		createMetarWeatherUniverseSource({ contractKind: "all" }),
	);
	const reader = getSharedMetarWeatherUniverseReader();
	return processSingleton(POLY_METAR_WEATHER_SCANNER_SERVICE_KEY, () =>
		createMetarWeatherScannerService({ source, reader }),
	);
}
