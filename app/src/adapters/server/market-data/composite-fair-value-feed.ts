// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/composite-fair-value-feed`
 * Purpose: Pure router implementing `MarketMakerExternalFairPort` that sends
 *   Polymarket airport-METAR weather markets strictly to `weatherPort` and
 *   non-weather markets strictly to `kalshiPort` (or fails closed when
 *   `kalshiPort` is `null`).
 * Scope: Thin routing layer only. Zero network I/O of its own, zero planner
 *   imports, never closes injected singleton child ports.
 * Invariants:
 *   - SINGLE_PORT_PER_MARKET — each market registers on at most one port.
 *   - WEATHER_NEVER_LEAKS_TO_KALSHI — any `aviationweather.gov` METAR
 *     `resolutionSource` (even malformed) routes strictly to `weatherPort`.
 *   - FAIL_CLOSED_RECOVERY — when `market === null`, resolves metadata via
 *     `resolveMarket` before delegating; aborts cleanly if stopped or closed.
 * Links: work/items/task.1791071409
 * @public
 */

import type { VenueStreamState } from "@cogni/poly-market-provider";
import type {
	MarketMakerExternalFairMarketInfo,
	MarketMakerExternalFairPort,
	MarketMakerExternalFairSubscription,
} from "@/features/algorithms/market-maker/runtime";
import { EVENT_NAMES } from "@/shared/observability/events";
import type { KalshiStreamLogger } from "./kalshi-volatility-stream";
import { parseWeatherBucketMarketSpec } from "./metar-weather-parser";

export interface CompositeFairValuePort extends MarketMakerExternalFairPort {
	getState?(): VenueStreamState;
	close?(): void;
}

export interface CompositeFairValueFeedConfig {
	readonly kalshiPort: CompositeFairValuePort | null;
	readonly weatherPort: CompositeFairValuePort;
	readonly isWeatherMarket?: (
		market: MarketMakerExternalFairMarketInfo,
	) => boolean;
	readonly resolveMarket?: (
		conditionId: string,
	) => Promise<MarketMakerExternalFairMarketInfo | null>;
	readonly logger?: KalshiStreamLogger;
	readonly stateEventName?: string;
}

export interface CompositeFairValueFeed extends MarketMakerExternalFairPort {
	getState(): VenueStreamState;
	close(): void;
}

function noopSubscription(): MarketMakerExternalFairSubscription {
	return {
		current: () => null,
		stop: () => {},
	};
}

function isAviationWeatherMetarResolution(
	resolutionSource?: string | null | undefined,
): boolean {
	const raw = resolutionSource?.trim();
	if (!raw) return false;
	try {
		const url = new URL(raw);
		const host = url.hostname.toLowerCase();
		return (
			url.protocol === "https:" &&
			(host === "aviationweather.gov" || host === "www.aviationweather.gov") &&
			url.pathname === "/api/data/metar"
		);
	} catch {
		return false;
	}
}

function defaultIsWeatherMarket(
	market: MarketMakerExternalFairMarketInfo,
): boolean {
	if (isAviationWeatherMetarResolution(market.resolutionSource)) return true;
	return (
		parseWeatherBucketMarketSpec({
			resolutionSource: market.resolutionSource ?? null,
			groupItemTitle: market.groupItemTitle ?? null,
			question: market.question ?? market.marketTitle ?? null,
		}) !== null
	);
}

function combineStates(
	weatherState: VenueStreamState,
	kalshiState: VenueStreamState | null,
): VenueStreamState {
	const states =
		kalshiState === null ? [weatherState] : [weatherState, kalshiState];
	if (states.includes("live")) return "live";
	if (states.includes("reconnecting")) return "reconnecting";
	if (states.includes("connecting")) return "connecting";
	if (states.includes("error")) return "error";
	return "disabled";
}

export function createCompositeFairValueFeed(
	config: CompositeFairValueFeedConfig,
): CompositeFairValueFeed {
	const isWeatherMarket = config.isWeatherMarket ?? defaultIsWeatherMarket;
	const stateEventName =
		config.stateEventName ?? EVENT_NAMES.POLY_WEATHER_FAIR_VALUE_STATE;
	let closed = false;
	const activeHandles = new Set<() => void>();

	const selectTargetPort = (
		market: MarketMakerExternalFairMarketInfo,
	): MarketMakerExternalFairPort | null => {
		if (isWeatherMarket(market)) {
			return config.weatherPort;
		}
		if (config.kalshiPort !== null) {
			return config.kalshiPort;
		}
		config.logger?.warn(
			{
				event: stateEventName,
				state: "disabled",
				error_code: "non_weather_market",
			},
			stateEventName,
		);
		return null;
	};

	const trackDelegate = (
		delegate: MarketMakerExternalFairSubscription,
	): MarketMakerExternalFairSubscription => {
		let stopped = false;
		const cleanup = (): void => {
			if (stopped) return;
			stopped = true;
			activeHandles.delete(cleanup);
			delegate.stop();
		};
		activeHandles.add(cleanup);
		return {
			current: () => (closed || stopped ? null : delegate.current()),
			stop: cleanup,
		};
	};

	return {
		getState(): VenueStreamState {
			if (closed) return "disabled";
			return combineStates(
				config.weatherPort.getState?.() ?? "disabled",
				config.kalshiPort
					? (config.kalshiPort.getState?.() ?? "disabled")
					: null,
			);
		},
		register(rawConditionId, market, onUpdate) {
			if (closed) return noopSubscription();
			const conditionId = rawConditionId.trim().toLowerCase();
			if (!conditionId) return noopSubscription();

			if (market !== null) {
				const target = selectTargetPort(market);
				if (!target) return noopSubscription();
				return trackDelegate(target.register(conditionId, market, onUpdate));
			}

			if (!config.resolveMarket) return noopSubscription();

			let stopped = false;
			let delegate: MarketMakerExternalFairSubscription | null = null;
			const cleanup = (): void => {
				if (stopped) return;
				stopped = true;
				activeHandles.delete(cleanup);
				delegate?.stop();
				delegate = null;
			};
			activeHandles.add(cleanup);

			void config
				.resolveMarket(conditionId)
				.then((resolved) => {
					if (closed || stopped || !resolved) return;
					const target = selectTargetPort(resolved);
					if (!target || closed || stopped) return;
					delegate = target.register(conditionId, resolved, onUpdate);
				})
				.catch(() => {
					// Fail closed when cold-recovery metadata lookup fails.
				});

			return {
				current: () =>
					closed || stopped ? null : (delegate?.current() ?? null),
				stop: cleanup,
			};
		},
		close() {
			if (closed) return;
			closed = true;
			for (const stop of [...activeHandles]) {
				stop();
			}
			activeHandles.clear();
		},
	};
}
