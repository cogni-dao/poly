// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/volatility`
 * Purpose: Process-singleton wiring for Maximum Volatility Radar
 *   (`story.5066`, `task.1791071329`). Shares `GAMMA_LIVE_GAME_CLIENT_KEY` and
 *   `SPORTS_UNIVERSE_SOURCE_KEY` with maker lanes so the job-leader pod incurs
 *   zero extra Gamma requests when maker lanes read the same `[now-4h, now+12h]`
 *   bucket, and injects the pure `@/features/algorithms/selectors` barrel.
 * Scope: Bootstrap composition root only. Zero Postgres connections.
 * Side-effects: creates processSingletons (`globalThis` registry).
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   https://poly.cognidao.org/knowledge/poly-sports-universe-source
 * @public
 */

import { GammaLiveGameClient } from "@/adapters/server/market-data/gamma-live-game";
import {
	createKalshiVolatilityStream,
	type KalshiVolatilityStream,
} from "@/adapters/server/market-data/kalshi-volatility-stream";
import {
	createShortHorizonCryptoSource,
	type ShortHorizonCryptoSource,
} from "@/adapters/server/market-data/short-horizon-crypto-source";
import {
	createSportsUniverseSource,
	type SportsUniverseSource,
	type SportsUniverseSourceLogger,
} from "@/adapters/server/market-data/sports-universe-source";
import {
	createVolatilityRedisBus,
	type VolatilityRedisBus,
} from "@/adapters/server/market-data/volatility-redis-bus";
import {
	GAMMA_LIVE_GAME_CLIENT_KEY,
	SPORTS_UNIVERSE_SOURCE_KEY,
} from "@/bootstrap/container";
import {
	computeVolatilityTrackPriority,
	rankVolatilityAtVersion,
	resolveVolatilityHero,
	resolveVolatilityRankerVersion,
	VOLATILITY_RANKER_LATEST_VERSION,
	type VolatilityRankerConfig,
	type VolatilityRankerVersion,
} from "@/features/algorithms/selectors";
import {
	createVolatilityScannerService,
	type VolatilityCandidatePort,
	type VolatilityScannerService,
} from "@/features/volatility/server/volatility-scanner-service";
import { serverEnv } from "@/shared/env/server-env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";
import { processSingleton } from "@/shared/util/process-singleton";

export const POLY_SHORT_HORIZON_CRYPTO_SOURCE_KEY =
	"poly.market-data.short-horizon-crypto-source";
export const POLY_KALSHI_VOLATILITY_STREAM_KEY =
	"poly.market-data.kalshi-volatility-stream";
export const POLY_VOLATILITY_REDIS_BUS_KEY =
	"poly.market-data.volatility-redis-bus";
export const POLY_VOLATILITY_SERVICE_KEY = "poly.volatility.scanner-service";

function getVolatilityRedisBus(): VolatilityRedisBus {
	return processSingleton(POLY_VOLATILITY_REDIS_BUS_KEY, () =>
		createVolatilityRedisBus({ redisUrl: serverEnv().REDIS_URL }),
	);
}

export function getKalshiVolatilityStream(): KalshiVolatilityStream {
	const log = makeLogger({ component: "kalshi-volatility-stream" });
	return processSingleton(POLY_KALSHI_VOLATILITY_STREAM_KEY, () => {
		const env = serverEnv();
		const bus = getVolatilityRedisBus();
		return createKalshiVolatilityStream({
			apiKey: env.KALSHI_API_KEY,
			apiSecret: env.KALSHI_API_SECRET,
			bus,
			logger: log,
			stateEventName: EVENT_NAMES.POLY_KALSHI_STREAM_STATE,
		});
	});
}

export function getVolatilityService(): VolatilityScannerService {
	const log = makeLogger({ component: "volatility-radar" });
	const gamma = processSingleton(
		GAMMA_LIVE_GAME_CLIENT_KEY,
		() =>
			new GammaLiveGameClient({
				onLifecycleFeedProbeError: ({
					seriesSlug,
					reason,
					status,
					errorCount,
				}) => {
					log.warn(
						{
							component: "gamma-live-game",
							series_slug: seriesSlug,
							reason,
							status,
							error_count: errorCount,
						},
						"gamma lifecycle feed probe failed",
					);
				},
			}),
	);
	const sportsUniverse: SportsUniverseSource = processSingleton(
		SPORTS_UNIVERSE_SOURCE_KEY,
		() =>
			createSportsUniverseSource({
				client: gamma,
				logger: log as unknown as SportsUniverseSourceLogger,
			}),
	);
	const cryptoSource: ShortHorizonCryptoSource = processSingleton(
		POLY_SHORT_HORIZON_CRYPTO_SOURCE_KEY,
		() => createShortHorizonCryptoSource(),
	);
	const bus = getVolatilityRedisBus();
	const kalshiStream = getKalshiVolatilityStream();

	return processSingleton(POLY_VOLATILITY_SERVICE_KEY, () =>
		createVolatilityScannerService({
			readSportsUniverse: (window) => sportsUniverse.read(window),
			readCryptoUniverse: () => cryptoSource.read(),
			resolveVenueEnvelopes: (markets, nowMs) =>
				kalshiStream.resolveVenueEnvelopes(markets, nowMs),
			readCachedSnapshot: (versionId) => bus.getCachedSnapshot(versionId),
			writeCachedSnapshot: (versionId, snapshot) =>
				bus.setCachedSnapshot(versionId, snapshot),
			resolveVersion: (version) => resolveVolatilityRankerVersion(version),
			defaultVersionId: VOLATILITY_RANKER_LATEST_VERSION,
			rankMarkets: (version, request) =>
				rankVolatilityAtVersion(version as VolatilityRankerVersion, {
					markets: request.markets as unknown as Parameters<
						typeof rankVolatilityAtVersion
					>[1]["markets"],
					nowMs: request.nowMs,
					prevState: request.prevState,
				}),
			resolveHero: (ranked, prevState, nowMs, version) =>
				resolveVolatilityHero(
					ranked as unknown as Parameters<typeof resolveVolatilityHero>[0],
					prevState,
					nowMs,
					(version as VolatilityRankerVersion).config as VolatilityRankerConfig,
				),
			computeTrackPriority: (candidate, nowMs, version) =>
				computeVolatilityTrackPriority(
					candidate as unknown as VolatilityCandidatePort &
						Parameters<typeof computeVolatilityTrackPriority>[0],
					nowMs,
					(version as VolatilityRankerVersion).config as VolatilityRankerConfig,
				),
			logger: log,
			scanEventName: EVENT_NAMES.POLY_VOLATILITY_SCAN,
		}),
	);
}
