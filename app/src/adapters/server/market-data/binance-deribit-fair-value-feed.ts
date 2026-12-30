// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/binance-deribit-fair-value-feed`
 * Purpose: Keyless, default-off opt-in Binance spot `@bookTicker` WebSocket +
 *   Deribit public option-surface IV adapter implementing
 *   `MarketMakerExternalFairPort` for anchored crypto digital maker lanes.
 * Scope: Server-side adapter I/O + pure market/frame parsers and closed-form
 *   digital pricing helper only. Zero planner imports, zero config knobs,
 *   zero runtime imports from `@/features/**`, `@/app/**`, or `@/core/**`.
 * Invariants:
 *   - DEFAULT_OFF_OPT_IN: returns `disabled` (`disabled_by_config`) with zero
 *     WebSocket, REST, timer, or `resolveMarket` calls unless `enabled: true`.
 *   - LAZY_AND_EMPTY_CLOSED: opens Binance WS and polls Deribit REST only when
 *     >= 1 subscribed market matches a supported BTC/ETH digital expiry market;
 *     closes WS and clears timers immediately when active matches drop to 0.
 *   - UNKNOWN_REFUSES: fails closed to `null` on missing/stale/non-finite spot,
 *     missing/stale Deribit IV, market expiry, WS disconnect, or idle timeout.
 *   - TRANSPORT_LIVENESS_SEPARATION: `current()` returns `spot.lastLiveAtMs`
 *     updated strictly by valid same-epoch WS frames, never `Date.now()`.
 *   - ZERO_SECRET_LOGS: emits state, symbol_count, reconnect_attempt,
 *     error_code, currency, retry_after_ms, liveness_age_ms, and
 *     spot_change_age_ms only.
 * Side-effects: outbound keyless Binance Vision WS and Deribit public REST GET.
 * Links: work/items/story.5069
 * @public
 */

import type { LoggerPort, VenueStreamState } from "@cogni/poly-market-provider";
import type {
	MarketMakerExternalFairFact,
	MarketMakerExternalFairMarketInfo,
	MarketMakerExternalFairPort,
	MarketMakerExternalFairSubscription,
} from "@/features/algorithms/market-maker/runtime";
import { EVENT_NAMES } from "@/shared/observability/events";
import {
	BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
	BINANCE_DERIBIT_SOURCE_ID,
	type BinanceDeribitPricingMode,
	type CryptoDeribitCurrency,
	type CryptoDigitalMarketInfoLike,
	type CryptoDigitalMarketSpec,
	type CryptoSpotSymbol,
	computeCryptoDigitalProb,
	type DeribitExpirySlice,
	type DeribitOptionSurface,
	type DeribitStrikePoint,
	interpolateDeribitSurfaceIv,
	parseCryptoDigitalMarket,
	parseDeribitExpiryMs,
} from "./crypto-digital-market-parser";

export {
	BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
	BINANCE_DERIBIT_SOURCE_ID,
	type BinanceDeribitPricingMode,
	type CryptoDeribitCurrency,
	type CryptoDigitalMarketInfoLike,
	type CryptoDigitalMarketSpec,
	type CryptoSpotSymbol,
	computeCryptoDigitalProb,
	type DeribitExpirySlice,
	type DeribitOptionSurface,
	type DeribitStrikePoint,
	interpolateDeribitSurfaceIv,
	parseCryptoDigitalMarket,
	parseDeribitExpiryMs,
};

const DEFAULT_BINANCE_WS_BASE_URL = "wss://data-stream.binance.vision";
const DEFAULT_BINANCE_REST_BASE_URL = "https://data-api.binance.vision";
const DEFAULT_DERIBIT_BASE_URL = "https://www.deribit.com";
const DEFAULT_DERIBIT_POLL_MS = 30_000;
const MIN_DERIBIT_POLL_MS = 5_000;
const DEFAULT_DERIBIT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_IV_AGE_MS = 180_000;
const DEFAULT_BINANCE_KLINES_POLL_MS = 300_000;
const MIN_BINANCE_KLINES_POLL_MS = 10_000;
const DEFAULT_BINANCE_KLINES_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RV_AGE_MS = 1_800_000;
const DEFAULT_RV_LOOKBACK_DAYS = 30;
const DEFAULT_WS_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_REGISTER_COALESCE_MS = 50;
const DEFAULT_PSTAR_EPS = 5e-4;
const DEFAULT_BLEND_WEIGHT_T3 = 0.25;
const MAX_DERIBIT_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BINANCE_KLINES_RESPONSE_BYTES = 2 * 1024 * 1024;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_BAN_RETRY_AFTER_MS = 600_000;
const KLINE_5M_MS = 5 * 60_000;
const KLINE_WINDOW_MS = 1_000 * KLINE_5M_MS;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;
const MIN_SIGMA_ANN = 0.05;
const MAX_SIGMA_ANN = 5.0;

export interface BinanceBookTicker {
	readonly symbol: CryptoSpotSymbol;
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly microPrice: number;
}

export interface BinanceWsLike {
	readonly readyState?: number;
	close(): void;
	addEventListener?(
		type: "open" | "message" | "error" | "close",
		listener: (event: unknown) => void,
	): void;
	removeEventListener?(
		type: "open" | "message" | "error" | "close",
		listener: (event: unknown) => void,
	): void;
	onopen?: ((event: unknown) => void) | null;
	onmessage?: ((event: unknown) => void) | null;
	onerror?: ((event: unknown) => void) | null;
	onclose?: ((event: unknown) => void) | null;
}

export interface BinanceDeribitKlineBar {
	readonly openMs: number;
	readonly closeMs: number;
	readonly close: number;
}

export interface BinanceDeribitEnsembleSurfaceSlice {
	readonly expiryMs: number;
	readonly forward: number;
	readonly observedAtMs: number;
	readonly points: readonly DeribitStrikePoint[];
}

export interface BinanceDeribitEnsembleEvaluator<
	TSviCache = unknown,
	TRvCache = unknown,
> {
	prepareSurface(
		slices: readonly BinanceDeribitEnsembleSurfaceSlice[],
		receiptAtMs: number,
	): TSviCache | null;
	prepareRv(
		klines: readonly BinanceDeribitKlineBar[],
		asOfMs: number,
	): TRvCache | null;
	evaluate(args: {
		readonly strike: number;
		readonly direction: "above" | "below";
		readonly inverted: boolean;
		readonly expiryAtMs: number;
		readonly spot: number;
		readonly spotObservedAtMs: number;
		readonly rvCache: TRvCache;
		readonly rvObservedAtMs: number;
		readonly sviCache: TSviCache;
		readonly asOfMs: number;
		readonly maxSpotAgeMs: number;
		readonly maxRvAgeMs: number;
		readonly maxSviAgeMs: number;
	}): number | null;
}

export interface BinanceDeribitFairValueFeedConfig<
	TSviCache = unknown,
	TRvCache = unknown,
> {
	readonly enabled?: boolean | undefined;
	readonly pricingMode?: BinanceDeribitPricingMode | undefined;
	readonly ensembleEvaluator?:
		| BinanceDeribitEnsembleEvaluator<TSviCache, TRvCache>
		| undefined;
	readonly logger: Pick<LoggerPort, "info" | "warn">;
	readonly stateEventName?: string;
	readonly binanceWsBaseUrl?: string;
	readonly binanceRestBaseUrl?: string | undefined;
	readonly deribitBaseUrl?: string;
	readonly webSocketFactory?: (url: string) => BinanceWsLike;
	readonly fetchImpl?: typeof fetch;
	readonly resolveMarket?: (
		conditionId: string,
	) => Promise<MarketMakerExternalFairMarketInfo | null>;
	readonly deribitPollMs?: number;
	readonly deribitTimeoutMs?: number;
	readonly maxIvAgeMs?: number;
	readonly binanceKlinesPollMs?: number | undefined;
	readonly binanceKlinesTimeoutMs?: number | undefined;
	readonly maxRvAgeMs?: number | undefined;
	readonly rvLookbackDays?: number | undefined;
	readonly wsIdleTimeoutMs?: number;
	readonly registerCoalesceMs?: number;
	readonly pStarEps?: number;
	readonly blendWeightT3?: number;
	readonly now?: () => number;
	readonly random?: () => number;
}

export interface BinanceDeribitFairValueFeed
	extends MarketMakerExternalFairPort {
	getState(): VenueStreamState;
	close(): void;
}

function parseFiniteNum(raw: unknown): number | null {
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

function parseRetryAfterMs(
	header: string | null,
	nowMs: number,
	maxMs: number = MAX_BACKOFF_MS,
): number | null {
	if (!header) return null;
	const trimmed = header.trim();
	if (trimmed.length === 0) return null;
	const asSeconds = Number(trimmed);
	if (Number.isFinite(asSeconds)) {
		if (asSeconds < 0) return INITIAL_BACKOFF_MS;
		return Math.min(
			maxMs,
			Math.max(INITIAL_BACKOFF_MS, Math.round(asSeconds * 1_000)),
		);
	}
	const asDateMs = Date.parse(trimmed);
	if (Number.isFinite(asDateMs)) {
		return Math.min(
			maxMs,
			Math.max(INITIAL_BACKOFF_MS, Math.round(asDateMs - nowMs)),
		);
	}
	return null;
}

/** Pure: parse a Binance `@bookTicker` frame (combined or direct) into Stoikov micro-price. */
export function parseBinanceBookTickerFrame(
	raw: string,
): BinanceBookTicker | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== "object") return null;
	const root = parsed as Record<string, unknown>;
	const payload =
		root.data !== null && typeof root.data === "object"
			? (root.data as Record<string, unknown>)
			: root;

	const rawSym =
		typeof payload.s === "string" ? payload.s.trim().toUpperCase() : "";
	if (rawSym !== "BTCUSDT" && rawSym !== "ETHUSDT") return null;

	const bestBid = parseFiniteNum(payload.b);
	const bestAsk = parseFiniteNum(payload.a);
	if (
		bestBid === null ||
		bestAsk === null ||
		bestBid <= 0 ||
		bestAsk <= 0 ||
		bestAsk < bestBid
	) {
		return null;
	}

	const bidQty = parseFiniteNum(payload.B);
	const askQty = parseFiniteNum(payload.A);
	if ((bidQty !== null && bidQty <= 0) || (askQty !== null && askQty <= 0)) {
		return null;
	}
	const microPrice =
		bidQty !== null && askQty !== null
			? (bestAsk * bidQty + bestBid * askQty) / (bidQty + askQty)
			: (bestBid + bestAsk) / 2;
	if (!Number.isFinite(microPrice) || microPrice <= 0) return null;

	return {
		symbol: rawSym,
		bestBid,
		bestAsk,
		microPrice,
	};
}

interface RawDeribitRow {
	readonly strike: number;
	readonly cp: "C" | "P";
	readonly iv: number;
	readonly forward: number;
	readonly creationMs: number;
}

/** Pure: parse Deribit `get_book_summary_by_currency` JSON into sorted OTM expiry slices. */
export function parseDeribitOptionSurface(
	raw: unknown,
	currency: CryptoDeribitCurrency,
	receiptAtMs: number,
): DeribitOptionSurface | null {
	if (
		raw === null ||
		typeof raw !== "object" ||
		!Number.isFinite(receiptAtMs)
	) {
		return null;
	}
	const rows = (raw as Record<string, unknown>).result;
	if (!Array.isArray(rows)) return null;

	const byExpiry = new Map<string, RawDeribitRow[]>();
	for (const item of rows) {
		if (item === null || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.instrument_name !== "string") continue;
		const parts = rec.instrument_name.split("-");
		if (parts.length !== 4) continue;
		if ((parts[0] ?? "").trim().toUpperCase() !== currency) continue;
		const expiry = (parts[1] ?? "").trim().toUpperCase();
		const cp = (parts[3] ?? "").trim().toUpperCase();
		if (cp !== "C" && cp !== "P") continue;

		const strike = parseFiniteNum(rec.strike) ?? parseFiniteNum(parts[2]);
		const forward = parseFiniteNum(rec.underlying_price);
		const markIvPct = parseFiniteNum(rec.mark_iv);
		if (
			strike === null ||
			strike <= 0 ||
			forward === null ||
			forward <= 0 ||
			markIvPct === null ||
			markIvPct <= 0
		) {
			continue;
		}
		const iv = markIvPct / 100;
		if (!Number.isFinite(iv) || iv < MIN_SIGMA_ANN || iv > MAX_SIGMA_ANN) {
			continue;
		}
		const creationRaw = parseFiniteNum(rec.creation_timestamp);
		const creationMs =
			creationRaw !== null && creationRaw > 0 ? creationRaw : 0;

		const list = byExpiry.get(expiry);
		const row: RawDeribitRow = { strike, cp, iv, forward, creationMs };
		if (list) list.push(row);
		else byExpiry.set(expiry, [row]);
	}

	const slices: DeribitExpirySlice[] = [];
	for (const [expiry, chain] of byExpiry.entries()) {
		const expiryMs = parseDeribitExpiryMs(expiry);
		if (expiryMs === null || expiryMs <= receiptAtMs) continue;
		let ref = chain[0];
		if (!ref) continue;
		for (const row of chain) {
			if (row.creationMs > ref.creationMs) ref = row;
		}
		const forward = ref.forward;

		const byStrike = new Map<
			number,
			{ C?: RawDeribitRow; P?: RawDeribitRow }
		>();
		for (const row of chain) {
			let pair = byStrike.get(row.strike);
			if (!pair) {
				pair = {};
				byStrike.set(row.strike, pair);
			}
			pair[row.cp] = row;
		}

		const points: DeribitStrikePoint[] = [];
		for (const [strike, pair] of byStrike.entries()) {
			const preferred = strike < forward ? pair.P : pair.C;
			const picked = preferred ?? pair.C ?? pair.P;
			if (picked) points.push({ strike, iv: picked.iv });
		}
		if (points.length === 0) continue;
		points.sort((a, b) => a.strike - b.strike);
		slices.push({ expiry, expiryMs, forward, points });
	}

	if (slices.length === 0) return null;
	slices.sort((a, b) =>
		a.expiryMs !== b.expiryMs
			? a.expiryMs - b.expiryMs
			: a.expiry < b.expiry
				? -1
				: a.expiry > b.expiry
					? 1
					: 0,
	);
	return { currency, receiptAtMs, slices };
}

function noopSubscription(): MarketMakerExternalFairSubscription {
	return {
		current: () => null,
		stop: () => {},
	};
}

/** Pure zero-policy multiplexer: returns the first non-null `current()` fact in port order. */
export function composeExternalFairPorts(
	ports: readonly MarketMakerExternalFairPort[],
): MarketMakerExternalFairPort {
	return {
		register(conditionId, market, onUpdate) {
			if (ports.length === 0) return noopSubscription();
			let stopped = false;
			const subs: MarketMakerExternalFairSubscription[] = [];
			for (const port of ports) {
				subs.push(
					port.register(conditionId, market, (observedAtMs) => {
						if (stopped) return;
						try {
							onUpdate(observedAtMs);
						} catch {
							// Isolate listener failures across composed ports.
						}
					}),
				);
			}
			return {
				current() {
					if (stopped) return null;
					for (const sub of subs) {
						const fact = sub.current();
						if (fact !== null) return fact;
					}
					return null;
				},
				stop() {
					if (stopped) return;
					stopped = true;
					for (const sub of subs) {
						try {
							sub.stop();
						} catch {
							// Ensure every underlying subscription stops.
						}
					}
				},
			};
		},
	};
}

/** Pure: parse Binance `/api/v3/klines` 5m bars up to `maxCloseMs`, deduplicated and sorted ascending. */
export function parseBinance5mKlinesResponse(
	raw: unknown,
	maxCloseMs: number,
): BinanceDeribitKlineBar[] | null {
	if (!Array.isArray(raw) || !Number.isFinite(maxCloseMs)) return null;
	const byClose = new Map<number, BinanceDeribitKlineBar>();
	for (const item of raw) {
		if (!Array.isArray(item) || item.length < 7) continue;
		const openMs = parseFiniteNum(item[0]);
		const close = parseFiniteNum(item[4]);
		const closeMs = parseFiniteNum(item[6]);
		if (
			openMs === null ||
			close === null ||
			closeMs === null ||
			openMs < 0 ||
			close <= 0 ||
			closeMs <= openMs ||
			closeMs > maxCloseMs
		) {
			continue;
		}
		byClose.set(closeMs, { openMs, closeMs, close });
	}
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

async function readJsonBounded(
	response: Response,
	maxBytes: number,
	tooLargeErrorCode = "deribit_response_too_large",
): Promise<unknown> {
	const contentLengthRaw = response.headers.get("content-length");
	if (contentLengthRaw !== null) {
		const contentLength = Number(contentLengthRaw);
		if (Number.isFinite(contentLength) && contentLength > maxBytes) {
			await response.body?.cancel?.().catch(() => {});
			throw new Error(tooLargeErrorCode);
		}
	}
	if (response.body && typeof response.body.getReader === "function") {
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel().catch(() => {});
					throw new Error(tooLargeErrorCode);
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return JSON.parse(new TextDecoder().decode(merged)) as unknown;
	}
	const buf = await response.arrayBuffer();
	if (buf.byteLength > maxBytes) {
		throw new Error(tooLargeErrorCode);
	}
	return JSON.parse(new TextDecoder().decode(buf)) as unknown;
}

interface SubEntry {
	readonly conditionId: string;
	market: MarketMakerExternalFairMarketInfo | null;
	spec: CryptoDigitalMarketSpec | null;
	stopped: boolean;
	readonly onUpdate: (observedAtMs: number) => void;
}

interface StoredSpot {
	readonly price: number;
	readonly lastSpotChangeAtMs: number;
	readonly lastLiveAtMs: number;
	readonly connectionEpoch: number;
}

interface StoredFairFact {
	readonly pStar: number;
	readonly lastSpotChangeAtMs: number;
	readonly connectionEpoch: number;
}

export function createBinanceDeribitFairValueFeed<
	TSviCache = unknown,
	TRvCache = unknown,
>(
	config: BinanceDeribitFairValueFeedConfig<TSviCache, TRvCache>,
): BinanceDeribitFairValueFeed {
	const now = config.now ?? Date.now;
	const random = config.random ?? Math.random;
	const pricingMode: BinanceDeribitPricingMode = config.pricingMode ?? "bs_iv";
	const ensembleEvaluator = config.ensembleEvaluator;
	const stateEventName =
		config.stateEventName ?? EVENT_NAMES.POLY_CRYPTO_FAIR_FEED_STATE;
	const binanceWsBaseUrl = (
		config.binanceWsBaseUrl ?? DEFAULT_BINANCE_WS_BASE_URL
	).replace(/\/+$/, "");
	const binanceRestBaseUrl = (
		config.binanceRestBaseUrl ?? DEFAULT_BINANCE_REST_BASE_URL
	).replace(/\/+$/, "");
	const deribitBaseUrl = (
		config.deribitBaseUrl ?? DEFAULT_DERIBIT_BASE_URL
	).replace(/\/+$/, "");
	const webSocketFactory =
		config.webSocketFactory ??
		((url: string) => new WebSocket(url) as unknown as BinanceWsLike);
	const fetchImpl = config.fetchImpl ?? fetch;
	const deribitPollMs = Math.max(
		MIN_DERIBIT_POLL_MS,
		config.deribitPollMs ?? DEFAULT_DERIBIT_POLL_MS,
	);
	const deribitTimeoutMs = Math.max(
		500,
		config.deribitTimeoutMs ?? DEFAULT_DERIBIT_TIMEOUT_MS,
	);
	const maxIvAgeMs = Math.max(
		1_000,
		config.maxIvAgeMs ?? DEFAULT_MAX_IV_AGE_MS,
	);
	const binanceKlinesPollMs = Math.max(
		MIN_BINANCE_KLINES_POLL_MS,
		config.binanceKlinesPollMs ?? DEFAULT_BINANCE_KLINES_POLL_MS,
	);
	const binanceKlinesTimeoutMs = Math.max(
		500,
		config.binanceKlinesTimeoutMs ?? DEFAULT_BINANCE_KLINES_TIMEOUT_MS,
	);
	const maxRvAgeMs = Math.max(
		1_000,
		config.maxRvAgeMs ?? DEFAULT_MAX_RV_AGE_MS,
	);
	const rvLookbackDays = Math.min(
		30,
		Math.max(1, config.rvLookbackDays ?? DEFAULT_RV_LOOKBACK_DAYS),
	);
	const wsIdleTimeoutMs = Math.max(
		1_000,
		config.wsIdleTimeoutMs ?? DEFAULT_WS_IDLE_TIMEOUT_MS,
	);
	const registerCoalesceMs = Math.max(
		0,
		config.registerCoalesceMs ?? DEFAULT_REGISTER_COALESCE_MS,
	);
	const pStarEps = Math.max(0, config.pStarEps ?? DEFAULT_PSTAR_EPS);
	const blendWeightT3 = config.blendWeightT3 ?? DEFAULT_BLEND_WEIGHT_T3;

	let currentState: VenueStreamState = "disabled";
	let closed = false;
	let connectionEpoch = 0;
	let transportGeneration = 0;
	let activeWs: BinanceWsLike | null = null;
	let activeWsDetach: (() => void) | null = null;
	let activeSymbolsKey = "";
	let activeCurrenciesKey = "";
	let activeSymbols: readonly CryptoSpotSymbol[] = [];
	let activeCurrencies: readonly CryptoDeribitCurrency[] = [];

	let wsBackoffMs = 0;
	let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let wsIdleTimer: ReturnType<typeof setTimeout> | null = null;
	let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
	let deribitTimer: ReturnType<typeof setTimeout> | null = null;
	let deribitInFlight = false;
	let deribitPending = false;
	let deribitBackoffMs = 0;
	let deribitRateLimitedUntilMs = 0;
	let deribitAbort: AbortController | null = null;
	let klinesTimer: ReturnType<typeof setTimeout> | null = null;
	let klinesInFlight = false;
	let klinesPending = false;
	let klinesBackoffMs = 0;
	let klinesRateLimitedUntilMs = 0;
	let klinesAbort: AbortController | null = null;

	const subs = new Set<SubEntry>();
	const specsByCid = new Map<string, CryptoDigitalMarketSpec>();
	const spotBySymbol = new Map<CryptoSpotSymbol, StoredSpot>();
	const surfaceByCurrency = new Map<
		CryptoDeribitCurrency,
		DeribitOptionSurface
	>();
	const sviByCurrency = new Map<
		CryptoDeribitCurrency,
		{ readonly cache: TSviCache; readonly receiptAtMs: number }
	>();
	const klinesBySymbol = new Map<CryptoSpotSymbol, BinanceDeribitKlineBar[]>();
	const rvBySymbol = new Map<
		CryptoSpotSymbol,
		{
			readonly cache: TRvCache;
			readonly observedAtMs: number;
			readonly receiptAtMs: number;
		}
	>();
	const latestFactsByCid = new Map<string, StoredFairFact>();

	function ageDiagnostics(): {
		readonly liveness_age_ms: number | null;
		readonly spot_change_age_ms: number | null;
	} {
		const atMs = now();
		let minLive: number | null = null;
		let minChange: number | null = null;
		for (const spot of spotBySymbol.values()) {
			const liveAge = Math.max(0, atMs - spot.lastLiveAtMs);
			const changeAge = Math.max(0, atMs - spot.lastSpotChangeAtMs);
			if (minLive === null || liveAge < minLive) minLive = liveAge;
			if (minChange === null || changeAge < minChange) minChange = changeAge;
		}
		return {
			liveness_age_ms: minLive,
			spot_change_age_ms: minChange,
		};
	}

	function logState(
		state: VenueStreamState,
		opts?: {
			readonly errorCode?: string;
			readonly reconnectAttempt?: number;
			readonly currency?: CryptoDeribitCurrency;
			readonly retryAfterMs?: number | null;
		},
	): void {
		currentState = state;
		const ages = activeSymbols.length > 0 ? ageDiagnostics() : null;
		config.logger.info(
			{
				event: stateEventName,
				state,
				symbol_count: activeSymbols.length,
				reconnect_attempt: opts?.reconnectAttempt ?? 0,
				...(pricingMode !== "bs_iv" ? { pricing_mode: pricingMode } : {}),
				...(opts?.errorCode ? { error_code: opts.errorCode } : {}),
				...(opts?.currency ? { currency: opts.currency } : {}),
				...(opts?.retryAfterMs !== undefined && opts.retryAfterMs !== null
					? { retry_after_ms: opts.retryAfterMs }
					: {}),
				...(ages !== null ? ages : {}),
			},
			stateEventName,
		);
	}

	if (config.enabled !== true) {
		logState("disabled", { errorCode: "disabled_by_config" });
		return {
			getState: () => "disabled",
			register: () => noopSubscription(),
			close: () => {
				closed = true;
			},
		};
	}

	if (pricingMode === "rv_svi_total_var_ensemble" && !ensembleEvaluator) {
		logState("disabled", { errorCode: "missing_ensemble_evaluator" });
		return {
			getState: () => "disabled",
			register: () => noopSubscription(),
			close: () => {
				closed = true;
			},
		};
	}

	let reconnectAttempt = 0;

	function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
		if (timer !== null) clearTimeout(timer);
		return null;
	}

	function notifyCondition(conditionId: string, observedAtMs: number): void {
		for (const sub of subs) {
			if (sub.stopped || sub.conditionId !== conditionId) continue;
			try {
				sub.onUpdate(observedAtMs);
			} catch {
				// Isolate listener failures.
			}
		}
	}

	function clearFactsForSymbols(symbols?: ReadonlySet<CryptoSpotSymbol>): void {
		const invalidated: string[] = [];
		for (const [cid, spec] of specsByCid.entries()) {
			if (symbols && !symbols.has(spec.symbol)) continue;
			if (latestFactsByCid.delete(cid)) {
				invalidated.push(cid);
			}
		}
		if (invalidated.length === 0) return;
		const atMs = now();
		for (const cid of invalidated) {
			notifyCondition(cid, atMs);
		}
	}

	function closeSocket(): void {
		wsIdleTimer = clearTimer(wsIdleTimer);
		const detach = activeWsDetach;
		const ws = activeWs;
		activeWsDetach = null;
		activeWs = null;
		if (detach) detach();
		if (ws) {
			try {
				ws.close();
			} catch {
				// Best-effort socket shutdown.
			}
		}
	}

	function stopAllTransport(): void {
		transportGeneration += 1;
		coalesceTimer = clearTimer(coalesceTimer);
		wsReconnectTimer = clearTimer(wsReconnectTimer);
		deribitTimer = clearTimer(deribitTimer);
		klinesTimer = clearTimer(klinesTimer);
		deribitPending = false;
		deribitBackoffMs = 0;
		deribitRateLimitedUntilMs = 0;
		klinesPending = false;
		klinesBackoffMs = 0;
		klinesRateLimitedUntilMs = 0;
		wsBackoffMs = 0;
		reconnectAttempt = 0;
		if (deribitAbort) {
			deribitAbort.abort();
			deribitAbort = null;
		}
		if (klinesAbort) {
			klinesAbort.abort();
			klinesAbort = null;
		}
		closeSocket();
		activeSymbolsKey = "";
		activeCurrenciesKey = "";
		activeSymbols = [];
		activeCurrencies = [];
		spotBySymbol.clear();
		surfaceByCurrency.clear();
		sviByCurrency.clear();
		klinesBySymbol.clear();
		rvBySymbol.clear();
		clearFactsForSymbols();
		if (currentState !== "disabled") {
			logState("disabled");
		}
	}

	function computeFactForSpec(
		spec: CryptoDigitalMarketSpec,
		atMs: number,
	): {
		readonly pStar: number;
		readonly spot: StoredSpot;
		readonly sourceId: string;
	} | null {
		if (!Number.isFinite(atMs) || spec.expiryAtMs <= atMs) return null;
		const spot = spotBySymbol.get(spec.symbol);
		if (!spot || spot.connectionEpoch !== connectionEpoch) return null;
		if (pricingMode === "rv_svi_total_var_ensemble") {
			if (!ensembleEvaluator) return null;
			const sviEntry = sviByCurrency.get(spec.currency);
			if (!sviEntry) return null;
			const sviAgeMs = atMs - sviEntry.receiptAtMs;
			if (!Number.isFinite(sviAgeMs) || sviAgeMs < 0 || sviAgeMs > maxIvAgeMs) {
				return null;
			}
			const rvEntry = rvBySymbol.get(spec.symbol);
			if (!rvEntry) return null;
			const rvAgeMs = atMs - rvEntry.receiptAtMs;
			if (!Number.isFinite(rvAgeMs) || rvAgeMs < 0 || rvAgeMs > maxRvAgeMs) {
				return null;
			}
			const pStar = ensembleEvaluator.evaluate({
				strike: spec.strike,
				direction: spec.direction,
				inverted: spec.inverted,
				expiryAtMs: spec.expiryAtMs,
				spot: spot.price,
				spotObservedAtMs: spot.lastLiveAtMs,
				rvCache: rvEntry.cache,
				rvObservedAtMs: rvEntry.observedAtMs,
				sviCache: sviEntry.cache,
				asOfMs: atMs,
				maxSpotAgeMs: wsIdleTimeoutMs,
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
				spot,
				sourceId: BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
			};
		}
		const surface = surfaceByCurrency.get(spec.currency);
		if (!surface) return null;
		const ivAgeMs = atMs - surface.receiptAtMs;
		if (!Number.isFinite(ivAgeMs) || ivAgeMs < 0 || ivAgeMs > maxIvAgeMs) {
			return null;
		}
		const sigmaAnn = interpolateDeribitSurfaceIv(
			surface,
			spec.strike,
			spec.expiryAtMs,
			atMs,
		);
		if (sigmaAnn === null) return null;
		const tYears = (spec.expiryAtMs - atMs) / MS_PER_YEAR;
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
		return { pStar, spot, sourceId: BINANCE_DERIBIT_SOURCE_ID };
	}

	function recomputeCondition(conditionId: string, atMs: number): void {
		const spec = specsByCid.get(conditionId);
		if (!spec) {
			if (latestFactsByCid.delete(conditionId)) {
				notifyCondition(conditionId, atMs);
			}
			return;
		}
		const computed = computeFactForSpec(spec, atMs);
		if (!computed) {
			if (latestFactsByCid.delete(conditionId)) {
				notifyCondition(conditionId, atMs);
			}
			return;
		}
		const prev = latestFactsByCid.get(conditionId);
		const epochChanged =
			prev !== undefined &&
			prev.connectionEpoch !== computed.spot.connectionEpoch;
		const moved =
			prev === undefined ||
			epochChanged ||
			Math.abs(computed.pStar - prev.pStar) >= pStarEps;
		if (!moved) return;

		latestFactsByCid.set(conditionId, {
			pStar: computed.pStar,
			lastSpotChangeAtMs: computed.spot.lastSpotChangeAtMs,
			connectionEpoch: computed.spot.connectionEpoch,
		});
		notifyCondition(conditionId, atMs);
	}

	function recomputeForSymbol(symbol: CryptoSpotSymbol, atMs: number): void {
		for (const [cid, spec] of specsByCid.entries()) {
			if (spec.symbol === symbol) {
				recomputeCondition(cid, atMs);
			}
		}
	}

	function recomputeForCurrency(
		currency: CryptoDeribitCurrency,
		atMs: number,
	): void {
		for (const [cid, spec] of specsByCid.entries()) {
			if (spec.currency === currency) {
				recomputeCondition(cid, atMs);
			}
		}
	}

	function scheduleWsReconnect(errorCode: string): void {
		if (closed || activeSymbols.length === 0) return;
		closeSocket();
		spotBySymbol.clear();
		clearFactsForSymbols();
		reconnectAttempt += 1;
		wsBackoffMs =
			wsBackoffMs <= 0
				? INITIAL_BACKOFF_MS
				: Math.min(MAX_BACKOFF_MS, wsBackoffMs * 2);
		const jitter = Math.round(wsBackoffMs * 0.2 * random());
		const delayMs = Math.min(MAX_BACKOFF_MS, wsBackoffMs + jitter);
		logState("reconnecting", { errorCode, reconnectAttempt });
		wsReconnectTimer = clearTimer(wsReconnectTimer);
		wsReconnectTimer = setTimeout(() => {
			wsReconnectTimer = null;
			if (!closed && activeSymbols.length > 0) {
				openWs();
			}
		}, delayMs);
		(wsReconnectTimer as { unref?: () => void }).unref?.();
	}

	function resetWsIdleWatchdog(): void {
		wsIdleTimer = clearTimer(wsIdleTimer);
		if (closed || !activeWs) return;
		wsIdleTimer = setTimeout(() => {
			wsIdleTimer = null;
			if (!closed && activeSymbols.length > 0) {
				scheduleWsReconnect("ws_idle_timeout");
			}
		}, wsIdleTimeoutMs);
		(wsIdleTimer as { unref?: () => void }).unref?.();
	}

	function openWs(): void {
		if (closed || activeSymbols.length === 0) return;
		wsReconnectTimer = clearTimer(wsReconnectTimer);
		closeSocket();
		connectionEpoch += 1;
		const socketEpoch = connectionEpoch;
		spotBySymbol.clear();
		clearFactsForSymbols();

		const streams = activeSymbols
			.map((sym) => `${sym.toLowerCase()}@bookTicker`)
			.join("/");
		const url = `${binanceWsBaseUrl}/stream?streams=${streams}`;
		logState("connecting", { reconnectAttempt });

		let ws: BinanceWsLike;
		try {
			ws = webSocketFactory(url);
		} catch {
			scheduleWsReconnect("ws_connect_failed");
			return;
		}
		activeWs = ws;

		const onOpen = () => {
			if (closed || ws !== activeWs || socketEpoch !== connectionEpoch) return;
			wsBackoffMs = 0;
			reconnectAttempt = 0;
			resetWsIdleWatchdog();
			logState("live");
		};
		const onMessage = (event: unknown) => {
			if (closed || ws !== activeWs || socketEpoch !== connectionEpoch) return;
			const rawData =
				event !== null && typeof event === "object" && "data" in event
					? (event as { data?: unknown }).data
					: event;
			if (typeof rawData !== "string") return;
			const tick = parseBinanceBookTickerFrame(rawData);
			if (!tick || !activeSymbols.includes(tick.symbol)) return;
			const atMs = now();
			resetWsIdleWatchdog();
			const prevSpot = spotBySymbol.get(tick.symbol);
			const lastSpotChangeAtMs =
				prevSpot !== undefined &&
				prevSpot.connectionEpoch === socketEpoch &&
				prevSpot.price === tick.microPrice
					? prevSpot.lastSpotChangeAtMs
					: atMs;
			spotBySymbol.set(tick.symbol, {
				price: tick.microPrice,
				lastSpotChangeAtMs,
				lastLiveAtMs: atMs,
				connectionEpoch: socketEpoch,
			});
			recomputeForSymbol(tick.symbol, atMs);
		};
		const onError = () => {
			if (closed || ws !== activeWs || socketEpoch !== connectionEpoch) return;
			scheduleWsReconnect("ws_error");
		};
		const onClose = () => {
			if (closed || ws !== activeWs || socketEpoch !== connectionEpoch) return;
			scheduleWsReconnect("ws_closed");
		};

		if (
			typeof ws.addEventListener === "function" &&
			typeof ws.removeEventListener === "function"
		) {
			ws.addEventListener("open", onOpen);
			ws.addEventListener("message", onMessage);
			ws.addEventListener("error", onError);
			ws.addEventListener("close", onClose);
			activeWsDetach = () => {
				ws.removeEventListener?.("open", onOpen);
				ws.removeEventListener?.("message", onMessage);
				ws.removeEventListener?.("error", onError);
				ws.removeEventListener?.("close", onClose);
			};
		} else {
			ws.onopen = onOpen;
			ws.onmessage = onMessage;
			ws.onerror = onError;
			ws.onclose = onClose;
			activeWsDetach = () => {
				ws.onopen = null;
				ws.onmessage = null;
				ws.onerror = null;
				ws.onclose = null;
			};
		}
		// Arm handshake watchdog so a stalled CONNECTING socket reconnects cleanly.
		resetWsIdleWatchdog();
	}

	function scheduleNextDeribitPoll(delayMs: number): void {
		deribitTimer = clearTimer(deribitTimer);
		if (closed || activeCurrencies.length === 0) return;
		deribitTimer = setTimeout(() => {
			deribitTimer = null;
			void pollDeribitOnce();
		}, delayMs);
		(deribitTimer as { unref?: () => void }).unref?.();
	}

	async function pollDeribitOnce(): Promise<void> {
		if (closed || activeCurrencies.length === 0) return;
		if (deribitInFlight) {
			deribitPending = true;
			return;
		}
		if (now() < deribitRateLimitedUntilMs) {
			scheduleNextDeribitPoll(Math.max(0, deribitRateLimitedUntilMs - now()));
			return;
		}

		deribitInFlight = true;
		const pollGen = transportGeneration;
		let rateLimited = false;
		let retryAfterMs: number | null = null;
		const currencies = [...activeCurrencies];
		try {
			for (const currency of currencies) {
				if (
					closed ||
					pollGen !== transportGeneration ||
					!activeCurrencies.includes(currency)
				) {
					break;
				}
				const controller = new AbortController();
				deribitAbort = controller;
				let timedOut = false;
				const timer = setTimeout(() => {
					timedOut = true;
					controller.abort();
				}, deribitTimeoutMs);
				(timer as { unref?: () => void }).unref?.();
				try {
					const url = `${deribitBaseUrl}/api/v2/public/get_book_summary_by_currency?currency=${currency}&kind=option`;
					const response = await fetchImpl(url, {
						signal: controller.signal,
						headers: { accept: "application/json" },
					});
					if (
						closed ||
						pollGen !== transportGeneration ||
						!activeCurrencies.includes(currency)
					) {
						await response.body?.cancel?.().catch(() => {});
						continue;
					}
					if (response.status === 429) {
						rateLimited = true;
						retryAfterMs = parseRetryAfterMs(
							response.headers.get("retry-after"),
							now(),
						);
						await response.body?.cancel?.().catch(() => {});
						config.logger.warn(
							{
								event: stateEventName,
								state: currentState,
								symbol_count: activeSymbols.length,
								currency,
								error_code: "deribit_429",
								...(retryAfterMs !== null
									? { retry_after_ms: retryAfterMs }
									: {}),
							},
							"deribit option surface rate limited; backing off",
						);
						break;
					}
					if (!response.ok) {
						await response.body?.cancel?.().catch(() => {});
						config.logger.warn(
							{
								event: stateEventName,
								state: currentState,
								symbol_count: activeSymbols.length,
								currency,
								error_code: `deribit_http_${response.status}`,
							},
							"deribit option surface fetch failed",
						);
						continue;
					}
					const body = await readJsonBounded(
						response,
						MAX_DERIBIT_RESPONSE_BYTES,
					);
					if (
						closed ||
						pollGen !== transportGeneration ||
						!activeCurrencies.includes(currency)
					) {
						continue;
					}
					const receiptAtMs = now();
					const surface = parseDeribitOptionSurface(
						body,
						currency,
						receiptAtMs,
					);
					if (!surface) {
						config.logger.warn(
							{
								event: stateEventName,
								state: currentState,
								symbol_count: activeSymbols.length,
								currency,
								error_code: "deribit_invalid_payload",
							},
							"deribit option surface payload invalid",
						);
						continue;
					}
					surfaceByCurrency.set(currency, surface);
					if (
						pricingMode === "rv_svi_total_var_ensemble" &&
						ensembleEvaluator
					) {
						const fitted = ensembleEvaluator.prepareSurface(
							surface.slices.map((s) => ({
								expiryMs: s.expiryMs,
								forward: s.forward,
								observedAtMs: surface.receiptAtMs,
								points: s.points,
							})),
							receiptAtMs,
						);
						if (!fitted) {
							sviByCurrency.delete(currency);
							config.logger.warn(
								{
									event: stateEventName,
									state: currentState,
									symbol_count: activeSymbols.length,
									currency,
									pricing_mode: pricingMode,
									error_code: "deribit_svi_fit_unavailable",
								},
								"deribit SVI surface fit unavailable",
							);
						} else {
							sviByCurrency.set(currency, { cache: fitted, receiptAtMs });
						}
					}
					recomputeForCurrency(currency, receiptAtMs);
				} catch (err) {
					if (
						!closed &&
						pollGen === transportGeneration &&
						!(err instanceof Error && err.name === "AbortError" && !timedOut)
					) {
						const code =
							err instanceof Error &&
							err.message === "deribit_response_too_large"
								? "deribit_response_too_large"
								: timedOut
									? "deribit_timeout"
									: "deribit_fetch_error";
						config.logger.warn(
							{
								event: stateEventName,
								state: currentState,
								symbol_count: activeSymbols.length,
								currency,
								error_code: code,
							},
							"deribit option surface fetch error",
						);
					}
				} finally {
					clearTimeout(timer);
					if (deribitAbort === controller) deribitAbort = null;
				}
			}
		} finally {
			deribitInFlight = false;
			if (pollGen !== transportGeneration) {
				if (
					!closed &&
					activeCurrencies.length > 0 &&
					(deribitPending || deribitTimer === null)
				) {
					deribitPending = false;
					void pollDeribitOnce();
				}
			} else if (!closed && activeCurrencies.length > 0) {
				if (rateLimited) {
					deribitPending = false;
					const base =
						deribitBackoffMs <= 0
							? INITIAL_BACKOFF_MS
							: Math.min(MAX_BACKOFF_MS, deribitBackoffMs * 2);
					deribitBackoffMs = Math.min(
						MAX_BACKOFF_MS,
						retryAfterMs !== null ? Math.max(base, retryAfterMs) : base,
					);
					const jitter = Math.round(deribitBackoffMs * 0.2 * random());
					const delayMs = Math.min(MAX_BACKOFF_MS, deribitBackoffMs + jitter);
					deribitRateLimitedUntilMs = now() + delayMs;
					scheduleNextDeribitPoll(delayMs);
				} else {
					deribitBackoffMs = 0;
					deribitRateLimitedUntilMs = 0;
					if (deribitPending) {
						deribitPending = false;
						void pollDeribitOnce();
					} else {
						scheduleNextDeribitPoll(deribitPollMs);
					}
				}
			} else {
				deribitPending = false;
			}
		}
	}

	function scheduleNextKlinesPoll(delayMs: number): void {
		klinesTimer = clearTimer(klinesTimer);
		if (
			closed ||
			pricingMode !== "rv_svi_total_var_ensemble" ||
			activeSymbols.length === 0
		) {
			return;
		}
		klinesTimer = setTimeout(() => {
			klinesTimer = null;
			void pollBinanceKlinesOnce();
		}, delayMs);
		(klinesTimer as { unref?: () => void }).unref?.();
	}

	async function pollBinanceKlinesOnce(): Promise<void> {
		if (
			closed ||
			pricingMode !== "rv_svi_total_var_ensemble" ||
			!ensembleEvaluator ||
			activeSymbols.length === 0
		) {
			return;
		}
		if (klinesInFlight) {
			klinesPending = true;
			return;
		}
		if (now() < klinesRateLimitedUntilMs) {
			scheduleNextKlinesPoll(Math.max(0, klinesRateLimitedUntilMs - now()));
			return;
		}

		klinesInFlight = true;
		const pollGen = transportGeneration;
		let rateLimited = false;
		let rateLimitedBan = false;
		let retryAfterMs: number | null = null;
		const symbols = [...activeSymbols];
		try {
			for (const symbol of symbols) {
				if (
					closed ||
					pollGen !== transportGeneration ||
					!activeSymbols.includes(symbol)
				) {
					break;
				}
				const startNowMs = now();
				const minStartMs = Math.max(0, startNowMs - rvLookbackDays * DAY_MS);
				const existing = klinesBySymbol.get(symbol) ?? [];
				const lastExisting = existing[existing.length - 1];
				const fetchStartMs =
					lastExisting !== undefined && lastExisting.closeMs > minStartMs
						? Math.max(minStartMs, lastExisting.closeMs - 2 * KLINE_5M_MS)
						: minStartMs;
				const windows: Array<{ readonly s: number; readonly e: number }> = [];
				for (
					let cur = Math.floor(fetchStartMs);
					cur < startNowMs && windows.length < 12;
					cur += KLINE_WINDOW_MS
				) {
					windows.push({
						s: cur,
						e: Math.min(startNowMs, cur + KLINE_WINDOW_MS - 1),
					});
				}
				const fetched: BinanceDeribitKlineBar[] = [];
				let symbolFailed = false;
				for (const win of windows) {
					if (
						closed ||
						pollGen !== transportGeneration ||
						!activeSymbols.includes(symbol)
					) {
						symbolFailed = true;
						break;
					}
					const controller = new AbortController();
					klinesAbort = controller;
					let timedOut = false;
					const timer = setTimeout(() => {
						timedOut = true;
						controller.abort();
					}, binanceKlinesTimeoutMs);
					(timer as { unref?: () => void }).unref?.();
					try {
						const url =
							`${binanceRestBaseUrl}/api/v3/klines?symbol=${symbol}&interval=5m` +
							`&startTime=${win.s}&endTime=${win.e}&limit=1000`;
						const response = await fetchImpl(url, {
							signal: controller.signal,
							headers: { accept: "application/json" },
						});
						if (
							closed ||
							pollGen !== transportGeneration ||
							!activeSymbols.includes(symbol)
						) {
							await response.body?.cancel?.().catch(() => {});
							symbolFailed = true;
							break;
						}
						if (response.status === 429 || response.status === 418) {
							rateLimited = true;
							if (response.status === 418) rateLimitedBan = true;
							retryAfterMs = parseRetryAfterMs(
								response.headers.get("retry-after"),
								now(),
								rateLimitedBan ? MAX_BAN_RETRY_AFTER_MS : MAX_BACKOFF_MS,
							);
							await response.body?.cancel?.().catch(() => {});
							config.logger.warn(
								{
									event: stateEventName,
									state: currentState,
									symbol_count: activeSymbols.length,
									pricing_mode: pricingMode,
									error_code:
										response.status === 418
											? "binance_klines_418"
											: "binance_klines_429",
									...(retryAfterMs !== null
										? { retry_after_ms: retryAfterMs }
										: {}),
								},
								"binance klines rate limited; backing off",
							);
							symbolFailed = true;
							break;
						}
						if (!response.ok) {
							await response.body?.cancel?.().catch(() => {});
							config.logger.warn(
								{
									event: stateEventName,
									state: currentState,
									symbol_count: activeSymbols.length,
									pricing_mode: pricingMode,
									error_code: `binance_klines_http_${response.status}`,
								},
								"binance klines fetch failed",
							);
							symbolFailed = true;
							break;
						}
						const body = await readJsonBounded(
							response,
							MAX_BINANCE_KLINES_RESPONSE_BYTES,
							"binance_klines_response_too_large",
						);
						if (
							closed ||
							pollGen !== transportGeneration ||
							!activeSymbols.includes(symbol)
						) {
							symbolFailed = true;
							break;
						}
						const bars = parseBinance5mKlinesResponse(body, now());
						if (!bars) {
							config.logger.warn(
								{
									event: stateEventName,
									state: currentState,
									symbol_count: activeSymbols.length,
									pricing_mode: pricingMode,
									error_code: "binance_klines_invalid_payload",
								},
								"binance klines payload invalid",
							);
							symbolFailed = true;
							break;
						}
						fetched.push(...bars);
					} catch (err) {
						symbolFailed = true;
						if (
							!closed &&
							pollGen === transportGeneration &&
							!(err instanceof Error && err.name === "AbortError" && !timedOut)
						) {
							const code =
								err instanceof Error &&
								err.message === "binance_klines_response_too_large"
									? "binance_klines_response_too_large"
									: timedOut
										? "binance_klines_timeout"
										: "binance_klines_fetch_error";
							config.logger.warn(
								{
									event: stateEventName,
									state: currentState,
									symbol_count: activeSymbols.length,
									pricing_mode: pricingMode,
									error_code: code,
								},
								"binance klines fetch error",
							);
						}
						break;
					} finally {
						clearTimeout(timer);
						if (klinesAbort === controller) klinesAbort = null;
					}
				}
				if (rateLimited) break;
				if (
					symbolFailed ||
					closed ||
					pollGen !== transportGeneration ||
					!activeSymbols.includes(symbol)
				) {
					continue;
				}

				const receiptAtMs = now();
				const trimBeforeMs =
					receiptAtMs - rvLookbackDays * DAY_MS - 2 * HOUR_MS;
				const byClose = new Map<number, BinanceDeribitKlineBar>();
				for (const bar of existing) {
					if (bar.closeMs >= trimBeforeMs && bar.closeMs <= receiptAtMs) {
						byClose.set(bar.closeMs, bar);
					}
				}
				for (const bar of fetched) {
					if (bar.closeMs >= trimBeforeMs && bar.closeMs <= receiptAtMs) {
						byClose.set(bar.closeMs, bar);
					}
				}
				const merged = [...byClose.values()].sort(
					(a, b) => a.closeMs - b.closeMs,
				);
				klinesBySymbol.set(symbol, merged);
				const lastMerged = merged[merged.length - 1];
				const rvCache =
					merged.length >= 2
						? ensembleEvaluator.prepareRv(merged, receiptAtMs)
						: null;
				if (!rvCache || !lastMerged) {
					rvBySymbol.delete(symbol);
				} else {
					rvBySymbol.set(symbol, {
						cache: rvCache,
						observedAtMs: Math.min(lastMerged.closeMs, receiptAtMs),
						receiptAtMs,
					});
				}
				recomputeForSymbol(symbol, receiptAtMs);
			}
		} finally {
			klinesInFlight = false;
			if (pollGen !== transportGeneration) {
				if (
					!closed &&
					pricingMode === "rv_svi_total_var_ensemble" &&
					activeSymbols.length > 0 &&
					(klinesPending || klinesTimer === null)
				) {
					klinesPending = false;
					void pollBinanceKlinesOnce();
				}
			} else if (
				!closed &&
				pricingMode === "rv_svi_total_var_ensemble" &&
				activeSymbols.length > 0
			) {
				if (rateLimited) {
					klinesPending = false;
					const capMs = rateLimitedBan
						? MAX_BAN_RETRY_AFTER_MS
						: MAX_BACKOFF_MS;
					const base =
						klinesBackoffMs <= 0
							? INITIAL_BACKOFF_MS
							: Math.min(capMs, klinesBackoffMs * 2);
					klinesBackoffMs = Math.min(
						capMs,
						retryAfterMs !== null ? Math.max(base, retryAfterMs) : base,
					);
					const jitter = Math.round(klinesBackoffMs * 0.2 * random());
					const delayMs = Math.min(capMs, klinesBackoffMs + jitter);
					klinesRateLimitedUntilMs = now() + delayMs;
					scheduleNextKlinesPoll(delayMs);
				} else {
					klinesBackoffMs = 0;
					klinesRateLimitedUntilMs = 0;
					if (klinesPending) {
						klinesPending = false;
						void pollBinanceKlinesOnce();
					} else {
						scheduleNextKlinesPoll(binanceKlinesPollMs);
					}
				}
			} else {
				klinesPending = false;
			}
		}
	}

	function reconcileSubscriptions(): void {
		if (closed) return;
		const nextSpecs = new Map<string, CryptoDigitalMarketSpec>();
		const nextSymbolsSet = new Set<CryptoSpotSymbol>();
		const nextCurrenciesSet = new Set<CryptoDeribitCurrency>();
		for (const sub of subs) {
			if (sub.stopped || !sub.spec) continue;
			nextSpecs.set(sub.conditionId, sub.spec);
			nextSymbolsSet.add(sub.spec.symbol);
			nextCurrenciesSet.add(sub.spec.currency);
		}

		for (const cid of [...specsByCid.keys()]) {
			if (!nextSpecs.has(cid)) {
				specsByCid.delete(cid);
				if (latestFactsByCid.delete(cid)) {
					notifyCondition(cid, now());
				}
			}
		}
		for (const [cid, spec] of nextSpecs.entries()) {
			specsByCid.set(cid, spec);
		}

		const nextSymbols = [...nextSymbolsSet].sort();
		const nextCurrencies = [...nextCurrenciesSet].sort();
		const nextKey = nextSymbols.join(",");

		if (nextSymbols.length === 0) {
			stopAllTransport();
			return;
		}

		for (const cur of [...surfaceByCurrency.keys()]) {
			if (!nextCurrenciesSet.has(cur)) surfaceByCurrency.delete(cur);
		}
		for (const cur of [...sviByCurrency.keys()]) {
			if (!nextCurrenciesSet.has(cur)) sviByCurrency.delete(cur);
		}
		for (const sym of [...klinesBySymbol.keys()]) {
			if (!nextSymbolsSet.has(sym)) klinesBySymbol.delete(sym);
		}
		for (const sym of [...rvBySymbol.keys()]) {
			if (!nextSymbolsSet.has(sym)) rvBySymbol.delete(sym);
		}

		const symbolsChanged = nextKey !== activeSymbolsKey;
		const nextCurrenciesKey = nextCurrencies.join(",");
		const currenciesChanged = nextCurrenciesKey !== activeCurrenciesKey;
		activeSymbolsKey = nextKey;
		activeCurrenciesKey = nextCurrenciesKey;
		activeSymbols = nextSymbols;
		activeCurrencies = nextCurrencies;

		if (symbolsChanged || (activeWs === null && wsReconnectTimer === null)) {
			openWs();
		}

		const missingCurrencySurface = nextCurrencies.some((cur) =>
			pricingMode === "rv_svi_total_var_ensemble"
				? !sviByCurrency.has(cur)
				: !surfaceByCurrency.has(cur),
		);
		if (
			(currenciesChanged ||
				(!deribitInFlight &&
					(missingCurrencySurface ||
						symbolsChanged ||
						deribitTimer === null))) &&
			now() >= deribitRateLimitedUntilMs
		) {
			void pollDeribitOnce();
		}

		if (pricingMode === "rv_svi_total_var_ensemble") {
			const missingSymbolRv = nextSymbols.some((sym) => !rvBySymbol.has(sym));
			if (
				(symbolsChanged ||
					(!klinesInFlight && (missingSymbolRv || klinesTimer === null))) &&
				now() >= klinesRateLimitedUntilMs
			) {
				void pollBinanceKlinesOnce();
			}
		}
	}

	function scheduleCoalescedReconcile(): void {
		if (closed) return;
		if (registerCoalesceMs <= 0) {
			reconcileSubscriptions();
			return;
		}
		if (coalesceTimer !== null) return;
		coalesceTimer = setTimeout(() => {
			coalesceTimer = null;
			reconcileSubscriptions();
		}, registerCoalesceMs);
		(coalesceTimer as { unref?: () => void }).unref?.();
	}

	return {
		getState: () => currentState,
		register(rawConditionId, market, onUpdate) {
			if (closed) return noopSubscription();
			const conditionId = rawConditionId.trim().toLowerCase();
			if (!conditionId) return noopSubscription();
			const spec = market !== null ? parseCryptoDigitalMarket(market) : null;
			const entry: SubEntry = {
				conditionId,
				market,
				spec,
				stopped: false,
				onUpdate,
			};
			subs.add(entry);

			if (market === null && config.resolveMarket) {
				void config
					.resolveMarket(conditionId)
					.then((resolved) => {
						if (closed || entry.stopped || !resolved) return;
						entry.market = resolved;
						entry.spec = parseCryptoDigitalMarket(resolved);
						if (entry.spec !== null) {
							scheduleCoalescedReconcile();
						}
					})
					.catch(() => {
						// Fail closed on recovery metadata failure.
					});
			} else if (spec !== null) {
				scheduleCoalescedReconcile();
			}

			return {
				current(): MarketMakerExternalFairFact | null {
					if (entry.stopped || closed) return null;
					const activeSpec = entry.spec ?? specsByCid.get(conditionId);
					if (!activeSpec) return null;
					const atMs = now();
					const computed = computeFactForSpec(activeSpec, atMs);
					if (!computed) return null;
					return {
						pStar: computed.pStar,
						sigmaModel: null,
						observedAtMs: computed.spot.lastLiveAtMs,
						sourceId: computed.sourceId,
					};
				},
				stop() {
					if (entry.stopped) return;
					entry.stopped = true;
					subs.delete(entry);
					if (subs.size === 0) {
						specsByCid.clear();
						stopAllTransport();
						return;
					}
					let stillHeld = false;
					for (const other of subs) {
						if (other.conditionId === conditionId) {
							stillHeld = true;
							break;
						}
					}
					if (!stillHeld && specsByCid.has(conditionId)) {
						reconcileSubscriptions();
					}
				},
			};
		},
		close() {
			if (closed) return;
			closed = true;
			subs.clear();
			specsByCid.clear();
			surfaceByCurrency.clear();
			sviByCurrency.clear();
			klinesBySymbol.clear();
			rvBySymbol.clear();
			stopAllTransport();
		},
	};
}
