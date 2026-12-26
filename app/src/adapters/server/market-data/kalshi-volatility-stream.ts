// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/kalshi-volatility-stream`
 * Purpose: Read-only Kalshi live quote bridge joining Polymarket volatility
 *   markets to matched Kalshi tickers, streaming updates through
 *   `volatility-redis-bus` and returning `poly.venue-quote.v1` envelopes.
 * Scope: Server-side adapter singleton wired from `app/src/bootstrap/volatility.ts`.
 * Invariants:
 *   - DISABLED_WITHOUT_KEYS: zero outbound calls when `KALSHI_API_KEY` or
 *     `KALSHI_API_SECRET` is absent (`status: "unavailable"`, `credentials_missing`).
 *   - ZERO_SECRET_LOGS: logs state transitions only — never keys, PEMs, or signatures.
 *   - UNKNOWN_IS_NULL: unmatched/unavailable Kalshi envelopes emit `null` prices
 *     and `https://kalshi.com` fallback.
 *   - BOUNDED_REFRESH: catalog refresh runs single-flight at most every 30s with
 *     a 6s deadline so slow Kalshi REST never stalls volatility scans.
 * Side-effects: outbound Kalshi REST/WS reads, Redis stream bus, structured logs.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   https://poly.cognidao.org/knowledge/kalshi-market-data-grant,
 *   work/items/task.1791071344
 * @public
 */

import {
	buildKalshiVenueEnvelope,
	buildPolymarketVenueEnvelope,
	type VenueStreamState,
	type VenueTickerUpdate,
} from "@cogni/poly-market-provider";
import {
	KalshiAdapter,
	type KalshiMarketMatch,
	KalshiWsClient,
	matchPolymarketToKalshi,
	type PolyMatchCandidate,
	requiredKalshiSeriesForCandidates,
} from "@cogni/poly-market-provider/adapters/kalshi";
import type {
	PolyVolatilityMarket,
	PredictionVenueQuoteEnvelope,
} from "@cogni/poly-node-contracts";
import type {
	VenueEnvelopeListener,
	VolatilityRedisBus,
} from "./volatility-redis-bus";

const CATALOG_REFRESH_TTL_MS = 30_000;
const CATALOG_DEADLINE_MS = 6_000;
const STALE_AFTER_MS = 60_000;
const MAX_MATCHED_CANDIDATES = 25;

export interface KalshiStreamLogger {
	info(obj: Record<string, unknown>, msg?: string): void;
	warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface KalshiVolatilityStreamConfig {
	readonly apiKey?: string | undefined;
	readonly apiSecret?: string | undefined;
	readonly bus: VolatilityRedisBus;
	readonly logger: KalshiStreamLogger;
	readonly stateEventName: string;
	readonly now?: () => number;
}

export interface KalshiVolatilityStream {
	getState(): VenueStreamState;
	resolveVenueEnvelopes(
		markets: readonly PolyVolatilityMarket[],
		nowMs: number,
	): Promise<ReadonlyMap<string, readonly PredictionVenueQuoteEnvelope[]>>;
	getSnapshotEnvelopes(
		conditionIds: readonly string[],
	): Promise<PredictionVenueQuoteEnvelope[]>;
	subscribeUpdates(listener: VenueEnvelopeListener): () => void;
	stop(): void;
}

function parseOptionalFloat(raw: string | null | undefined): number | null {
	if (!raw) return null;
	const n = Number.parseFloat(raw);
	return Number.isFinite(n) ? n : null;
}

function degradeIfStale(
	envelope: PredictionVenueQuoteEnvelope,
	nowMs: number,
): PredictionVenueQuoteEnvelope {
	if (
		envelope.venue === "kalshi" &&
		envelope.status === "live" &&
		(envelope.asOfMs === null || nowMs - envelope.asOfMs > STALE_AFTER_MS)
	) {
		return {
			...envelope,
			status: "stale",
			unavailabilityReason: "stale_quote",
		};
	}
	return envelope;
}

export function createKalshiVolatilityStream(
	config: KalshiVolatilityStreamConfig,
): KalshiVolatilityStream {
	const now = config.now ?? (() => Date.now());
	const apiKey = config.apiKey?.trim() ?? "";
	const apiSecret = config.apiSecret?.trim() ?? "";
	const hasCreds = Boolean(apiKey && apiSecret);

	let currentState: VenueStreamState = hasCreds ? "connecting" : "disabled";
	let lastCatalogRefreshMs = 0;
	let refreshInFlight: Promise<void> | null = null;
	let matchesByCondition = new Map<string, KalshiMarketMatch>();
	let conditionsByTicker = new Map<string, KalshiMarketMatch>();
	const outcomesByCondition = new Map<string, readonly [string, string]>();

	function logState(
		state: VenueStreamState,
		tickerCount: number,
		reconnectAttempt: number,
		errorCode: string | null,
	): void {
		currentState = state;
		config.logger.info(
			{
				event: config.stateEventName,
				state,
				ticker_count: tickerCount,
				reconnect_attempt: reconnectAttempt,
				...(errorCode ? { error_code: errorCode } : {}),
			},
			config.stateEventName,
		);
	}

	if (!hasCreds) {
		logState("disabled", 0, 0, "credentials_missing");
	}

	const adapter = hasCreds
		? new KalshiAdapter({
				credentials: { apiKey, apiSecret },
			})
		: null;

	const wsClient = hasCreds
		? new KalshiWsClient({
				apiKey,
				apiSecret,
				onStateChange: (ev) =>
					logState(ev.state, ev.tickerCount, ev.reconnectAttempt, ev.errorCode),
			})
		: null;

	if (wsClient) {
		wsClient.onUpdate((update: VenueTickerUpdate) => {
			const match = conditionsByTicker.get(update.venueMarketId);
			if (!match) return;
			const outcomes = outcomesByCondition.get(match.conditionId) ?? [
				"Yes",
				"No",
			];
			const env = buildKalshiVenueEnvelope({
				conditionId: match.conditionId,
				outcomes,
				status: "live",
				venueMarketId: match.kalshiTicker,
				seriesTicker: match.seriesTicker,
				bestBid: update.bestBid,
				bestAsk: update.bestAsk,
				lastPrice: update.lastPrice,
				volumeUsd: update.volumeUsd,
				liquidityUsd: update.liquidityUsd,
				asOfMs: update.asOfMs,
				invertedFromVenue: match.invertedFromVenue,
				matchConfidence: match.matchConfidence,
				matchKey: match.matchKey,
			}) as PredictionVenueQuoteEnvelope;
			void config.bus.publishQuote(match.conditionId, env);
		});
	}

	async function refreshCatalog(
		markets: readonly PolyVolatilityMarket[],
		nowMs: number,
	): Promise<void> {
		if (!adapter || !wsClient) return;
		const top = markets.slice(0, MAX_MATCHED_CANDIDATES);
		const candidates: PolyMatchCandidate[] = top.map((m) => {
			outcomesByCondition.set(m.conditionId, m.outcomes);
			const parsedEnd = m.endDateIso ? Date.parse(m.endDateIso) : Number.NaN;
			return {
				conditionId: m.conditionId,
				marketClass: m.marketClass,
				sportOrAsset: m.sportOrAsset,
				marketType: m.marketType,
				question: m.question,
				outcomes: m.outcomes,
				endDateMs: Number.isFinite(parsedEnd) ? parsedEnd : null,
			};
		});
		const activeIds = new Set(top.map((m) => m.conditionId));
		for (const cid of [...outcomesByCondition.keys()]) {
			if (!activeIds.has(cid)) outcomesByCondition.delete(cid);
		}

		const seriesTickers = requiredKalshiSeriesForCandidates(candidates);
		if (seriesTickers.length === 0) {
			matchesByCondition = new Map();
			conditionsByTicker = new Map();
			wsClient.subscribeTickers([]);
			await config.bus.pruneMissing(activeIds);
			return;
		}

		const rawMarkets = await adapter.listSeriesMarkets(seriesTickers, {
			limitPerSeries: 100,
			timeoutMs: 4_000,
		});
		const matched = matchPolymarketToKalshi(candidates, rawMarkets);
		const reverse = new Map<string, KalshiMarketMatch>();
		for (const m of matched.values()) {
			reverse.set(m.kalshiTicker, m);
		}
		matchesByCondition = matched;
		conditionsByTicker = reverse;

		const tickers = [...reverse.keys()];
		if (tickers.length > 0 && wsClient.getState() === "disabled") {
			wsClient.start();
		}
		wsClient.subscribeTickers(tickers);
		await config.bus.pruneMissing(activeIds);

		// Seed Redis/in-memory bus with REST quotes for newly matched markets.
		for (const match of matched.values()) {
			const raw = match.rawMarket;
			const outcomes = outcomesByCondition.get(match.conditionId) ?? [
				"Yes",
				"No",
			];
			const env = buildKalshiVenueEnvelope({
				conditionId: match.conditionId,
				outcomes,
				status: "live",
				venueMarketId: match.kalshiTicker,
				seriesTicker: match.seriesTicker,
				bestBid: parseOptionalFloat(raw.yes_bid_dollars),
				bestAsk: parseOptionalFloat(raw.yes_ask_dollars),
				volumeUsd: parseOptionalFloat(raw.volume_fp),
				liquidityUsd: parseOptionalFloat(raw.liquidity_dollars),
				asOfMs: nowMs,
				invertedFromVenue: match.invertedFromVenue,
				matchConfidence: match.matchConfidence,
				matchKey: match.matchKey,
			}) as PredictionVenueQuoteEnvelope;
			await config.bus.publishQuote(match.conditionId, env, {
				bypassThrottle: true,
			});
		}
		lastCatalogRefreshMs = nowMs;
	}

	async function maybeRefreshCatalog(
		markets: readonly PolyVolatilityMarket[],
		nowMs: number,
	): Promise<void> {
		if (!adapter || !wsClient) return;
		if (nowMs - lastCatalogRefreshMs < CATALOG_REFRESH_TTL_MS) return;
		if (!refreshInFlight) {
			lastCatalogRefreshMs = nowMs;
			refreshInFlight = refreshCatalog(markets, nowMs)
				.catch(() => {
					config.logger.warn(
						{
							event: config.stateEventName,
							state: "error",
							error_code: "catalog_refresh_failed",
						},
						"kalshi volatility catalog refresh failed",
					);
				})
				.finally(() => {
					refreshInFlight = null;
				});
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				refreshInFlight,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, CATALOG_DEADLINE_MS);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	function unavailableKalshi(
		conditionId: string,
		outcomes: readonly [string, string],
	): PredictionVenueQuoteEnvelope {
		return buildKalshiVenueEnvelope({
			conditionId,
			outcomes,
			status: "unavailable",
			unavailabilityReason: hasCreds
				? "stream_disconnected"
				: "credentials_missing",
		}) as PredictionVenueQuoteEnvelope;
	}

	async function resolveVenueEnvelopes(
		markets: readonly PolyVolatilityMarket[],
		nowMs: number,
	): Promise<ReadonlyMap<string, readonly PredictionVenueQuoteEnvelope[]>> {
		if (hasCreds && markets.length > 0) {
			await maybeRefreshCatalog(markets, nowMs);
		}
		const busQuotes = hasCreds
			? await config.bus.getQuotes(markets.map((m) => m.conditionId))
			: new Map<string, PredictionVenueQuoteEnvelope>();

		const out = new Map<string, readonly PredictionVenueQuoteEnvelope[]>();
		for (const market of markets) {
			const polyEnv = buildPolymarketVenueEnvelope({
				conditionId: market.conditionId,
				outcomes: market.outcomes,
				mid: market.mid,
				bestBid: market.bestBid,
				bestAsk: market.bestAsk,
				spreadCents: market.metrics.spreadCents,
				volumeUsd: market.volumeUsd,
				liquidityUsd: market.liquidityUsd,
				asOfMs: nowMs,
				polymarketUrl: market.polymarketUrl,
			}) as PredictionVenueQuoteEnvelope;

			let kalshiEnv: PredictionVenueQuoteEnvelope;
			if (!hasCreds) {
				kalshiEnv = unavailableKalshi(market.conditionId, market.outcomes);
			} else {
				const fromBus = busQuotes.get(market.conditionId);
				if (fromBus) {
					kalshiEnv = degradeIfStale(fromBus, nowMs);
				} else if (matchesByCondition.has(market.conditionId)) {
					kalshiEnv = unavailableKalshi(market.conditionId, market.outcomes);
				} else {
					kalshiEnv = buildKalshiVenueEnvelope({
						conditionId: market.conditionId,
						outcomes: market.outcomes,
						status: "unmatched",
						unavailabilityReason: "no_confident_match",
					}) as PredictionVenueQuoteEnvelope;
				}
			}
			out.set(market.conditionId, [polyEnv, kalshiEnv]);
		}
		return out;
	}

	async function getSnapshotEnvelopes(
		conditionIds: readonly string[],
	): Promise<PredictionVenueQuoteEnvelope[]> {
		const ts = now();
		if (!hasCreds) {
			return conditionIds.map((cid) =>
				unavailableKalshi(cid, outcomesByCondition.get(cid) ?? ["Yes", "No"]),
			);
		}
		const busQuotes = await config.bus.getQuotes(conditionIds);
		return conditionIds.map((cid) => {
			const found = busQuotes.get(cid);
			if (found) return degradeIfStale(found, ts);
			const outcomes = outcomesByCondition.get(cid) ?? ["Yes", "No"];
			if (matchesByCondition.has(cid)) {
				return unavailableKalshi(cid, outcomes);
			}
			return buildKalshiVenueEnvelope({
				conditionId: cid,
				outcomes,
				status: "unmatched",
				unavailabilityReason: "no_confident_match",
			}) as PredictionVenueQuoteEnvelope;
		});
	}

	return {
		getState: () => currentState,
		resolveVenueEnvelopes,
		getSnapshotEnvelopes,
		subscribeUpdates: (listener) => config.bus.subscribe(listener),
		stop: () => {
			wsClient?.stop();
			config.bus.close();
		},
	};
}
