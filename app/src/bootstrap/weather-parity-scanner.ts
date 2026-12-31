// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/weather-parity-scanner`
 * Purpose: Process-singleton cached scanner ranking Polymarket daily US
 *   weather markets strictly via `@/features/algorithms/selectors`
 *   (`rankWeatherParityAtVersion`), sharing `POLY_METAR_WEATHER_UNIVERSE_SOURCE_KEY`
 *   and its 60s cached reader with `metar-weather-scanner` so Gamma is never
 *   polled twice.
 * Scope: Bootstrap composition root only. Zero Postgres connections.
 * Side-effects: creates processSingleton (`globalThis` registry).
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5077, work/items/subtask.5023
 * @public
 */

import type {
	MetarWeatherUniverseItem,
	MetarWeatherUniverseSource,
} from "@/adapters/server/market-data/metar-weather-universe-source";
import {
	rankWeatherParityAtVersion,
	resolveWeatherParityRankerVersion,
	WEATHER_PARITY_RANKER_ABSENT_VERSION,
	type WeatherParityHeldMarket,
} from "@/features/algorithms/selectors";
import { processSingleton } from "@/shared/util/process-singleton";
import {
	type CachedMetarWeatherUniverseReader,
	createCachedMetarWeatherUniverseReader,
	getSharedMetarWeatherUniverseReader,
} from "./metar-weather-scanner";

export const POLY_WEATHER_PARITY_SCANNER_SERVICE_KEY =
	"poly.weather-parity.scanner-service";

export interface WeatherParityRankedCandidate {
	readonly rank: number;
	readonly hoursToDayEnd: number | null;
	readonly held: boolean;
	readonly item: MetarWeatherUniverseItem;
}

export interface WeatherParityScannerSnapshot {
	readonly selectorVersion: string;
	readonly scanComplete: boolean;
	readonly candidates: readonly WeatherParityRankedCandidate[];
	readonly readAtMs: number;
	readonly warnings: readonly string[];
	readonly pagesFetched?: number | undefined;
	readonly eventsScanned?: number | undefined;
}

export interface WeatherParityScannerService {
	getCandidates(args: {
		readonly version?: string | undefined;
		readonly held: readonly WeatherParityHeldMarket[];
		readonly liveSlots: number;
		readonly limit: number;
	}): Promise<
		| { readonly ok: true; readonly snapshot: WeatherParityScannerSnapshot }
		| { readonly ok: false; readonly reason: string }
	>;
}

export function createWeatherParityScannerService(args: {
	readonly source?: MetarWeatherUniverseSource;
	readonly reader?: CachedMetarWeatherUniverseReader;
	readonly cacheTtlMs?: number;
	readonly now?: () => number;
}): WeatherParityScannerService {
	const now = args.now ?? Date.now;
	const reader =
		args.reader ??
		(args.source
			? createCachedMetarWeatherUniverseReader({
					source: args.source,
					...(args.cacheTtlMs !== undefined
						? { cacheTtlMs: args.cacheTtlMs }
						: {}),
					now,
				})
			: null);
	if (!reader) {
		throw new Error("weather_parity_scanner_source_required");
	}

	return {
		async getCandidates(req) {
			const resolved = resolveWeatherParityRankerVersion(
				req.version ?? WEATHER_PARITY_RANKER_ABSENT_VERSION,
			);
			if (!resolved) {
				return { ok: false, reason: "unknown_selector_version" };
			}
			const universe = await reader.read();
			const byId = new Map(
				universe.items.map((item) => [item.conditionId, item]),
			);
			const ranked = rankWeatherParityAtVersion(resolved, {
				markets: universe.items.map((item) => ({
					conditionId: item.conditionId,
					eventId: item.eventId,
					eventSlug: item.eventSlug,
					stationIcao: item.stationIcao,
					temperatureMode: item.contractKind ?? "unknown",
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
			const candidates: WeatherParityRankedCandidate[] = [];
			for (const entry of ranked.ranked.slice(0, Math.max(0, req.limit))) {
				const item = byId.get(entry.conditionId);
				if (!item) continue;
				candidates.push({
					rank: entry.rank,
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

export function getWeatherParityScannerService(): WeatherParityScannerService {
	const reader = getSharedMetarWeatherUniverseReader();
	return processSingleton(POLY_WEATHER_PARITY_SCANNER_SERVICE_KEY, () =>
		createWeatherParityScannerService({ reader }),
	);
}
