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

export const BINANCE_DERIBIT_SOURCE_ID = "binance_deribit:bs_iv";
export const BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID =
	"binance_deribit:rv_svi_total_var_ensemble";

export type BinanceDeribitPricingMode = "bs_iv" | "rv_svi_total_var_ensemble";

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
const DEFAULT_CLAMP_EPS = 1e-4;
const MAX_DERIBIT_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BINANCE_KLINES_RESPONSE_BYTES = 2 * 1024 * 1024;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const KLINE_5M_MS = 5 * 60_000;
const KLINE_WINDOW_MS = 1_000 * KLINE_5M_MS;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;
const MIN_SIGMA_ANN = 0.05;
const MAX_SIGMA_ANN = 5.0;
const INV_SQRT_2PI = 0.3989422804014327;

export type CryptoSpotSymbol = "BTCUSDT" | "ETHUSDT";
export type CryptoDeribitCurrency = "BTC" | "ETH";

export interface CryptoDigitalMarketSpec {
	readonly conditionId: string;
	readonly symbol: CryptoSpotSymbol;
	readonly currency: CryptoDeribitCurrency;
	readonly strike: number;
	readonly direction: "above" | "below";
	readonly inverted: boolean;
	readonly expiryAtMs: number;
}

export interface BinanceBookTicker {
	readonly symbol: CryptoSpotSymbol;
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly microPrice: number;
}

export interface DeribitStrikePoint {
	readonly strike: number;
	readonly iv: number;
}

export interface DeribitExpirySlice {
	readonly expiry: string;
	readonly expiryMs: number;
	readonly forward: number;
	readonly points: readonly DeribitStrikePoint[];
}

export interface DeribitOptionSurface {
	readonly currency: CryptoDeribitCurrency;
	readonly receiptAtMs: number;
	readonly slices: readonly DeribitExpirySlice[];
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

const EXCLUDED_NON_DIGITAL_RE =
	/\b(?:dip|hit|reach|touch|stay|drop|fall|crash|plunge|break|climb|rally|pump|ever|before|by|between|range|up[\s-]+or[\s-]+down|updown|outperform|gas\s+fees?|dominance|green\s+days?|red\s+days?|market\s+cap|fdv|etf|inflows?|outflows?|tvl|tps|transactions?|block|difficulty|halving|hashrate|volume|supply|holders?|addresses?|all[\s-]+time\s+high|ath)\b|\band\s+(?:below|under)\b|[%↑↓]/i;

const DAILY_DIGITAL_EXPIRY_RE =
	/^\s*will\s+(?:the\s+price\s+of\s+)?(bitcoin|btc|ethereum|eth)\s+(?:be|close|end)\s+(above|below|over|under)\s+\$(\d+(?:\.\d+)?)\s*(k)?(?:\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?(?:,?\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc))?)?\??\s*$/i;

const HOURLY_DIGITAL_EXPIRY_RE =
	/^\s*(bitcoin|btc|ethereum|eth)\s+(above|below|over|under)\s+\$(\d+(?:\.\d+)?)\s*(k)?\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?(?:,?\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc))?\??\s*$/i;

const DERIBIT_EXPIRY_RE = /^(\d{1,2})([A-Z]{3})(\d{2})$/;
const DERIBIT_MONTHS: Readonly<Record<string, number>> = Object.freeze({
	JAN: 0,
	FEB: 1,
	MAR: 2,
	APR: 3,
	MAY: 4,
	JUN: 5,
	JUL: 6,
	AUG: 7,
	SEP: 8,
	OCT: 9,
	NOV: 10,
	DEC: 11,
});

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

function normCdf(x: number): number {
	if (Number.isNaN(x)) return Number.NaN;
	if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
	const t = 1 / (1 + 0.2316419 * Math.abs(x));
	const d = INV_SQRT_2PI * Math.exp(-0.5 * x * x);
	const p =
		d *
		t *
		(0.31938153 +
			t *
				(-0.356563782 +
					t * (1.781477937 + t * (-1.821255978 + 1.330274429 * t))));
	return x >= 0 ? 1 - p : p;
}

function studentT3Cdf(z: number): number {
	if (Number.isNaN(z)) return Number.NaN;
	if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
	return 0.5 + (1 / Math.PI) * (z / (1 + z * z) + Math.atan(z));
}

function symbolToCurrency(symbol: CryptoSpotSymbol): CryptoDeribitCurrency {
	return symbol === "ETHUSDT" ? "ETH" : "BTC";
}

function parseRetryAfterMs(
	header: string | null,
	nowMs: number,
): number | null {
	if (!header) return null;
	const trimmed = header.trim();
	if (trimmed.length === 0) return null;
	const asSeconds = Number(trimmed);
	if (Number.isFinite(asSeconds)) {
		if (asSeconds < 0) return INITIAL_BACKOFF_MS;
		return Math.min(
			MAX_BACKOFF_MS,
			Math.max(INITIAL_BACKOFF_MS, Math.round(asSeconds * 1_000)),
		);
	}
	const asDateMs = Date.parse(trimmed);
	if (Number.isFinite(asDateMs)) {
		return Math.min(
			MAX_BACKOFF_MS,
			Math.max(INITIAL_BACKOFF_MS, Math.round(asDateMs - nowMs)),
		);
	}
	return null;
}

/** Pure: parse a Polymarket BTC/ETH digital expiry market into its canonical spec, or `null`. */
export function parseCryptoDigitalMarket(
	market: MarketMakerExternalFairMarketInfo,
): CryptoDigitalMarketSpec | null {
	if (
		market.sportsMarketType !== null &&
		market.sportsMarketType.trim().length > 0
	) {
		return null;
	}
	const expiryAtMs =
		typeof market.endDate === "string" && market.endDate.trim().length > 0
			? Date.parse(market.endDate)
			: Number.NaN;
	if (!Number.isFinite(expiryAtMs)) return null;

	const o0 = market.outcomes[0].trim().toLowerCase();
	const o1 = market.outcomes[1].trim().toLowerCase();
	let inverted: boolean;
	if (o0 === "yes" && o1 === "no") inverted = false;
	else if (o0 === "no" && o1 === "yes") inverted = true;
	else return null;

	const title = market.marketTitle?.trim() || market.eventTitle?.trim() || "";
	if (title.length === 0) return null;

	const haystack = `${market.marketTitle ?? ""} ${market.eventTitle ?? ""} ${market.marketSlug ?? ""} ${market.eventSlug ?? ""}`;
	if (EXCLUDED_NON_DIGITAL_RE.test(haystack)) return null;

	const cleanTitle = title.replace(/,/g, "");
	const match =
		DAILY_DIGITAL_EXPIRY_RE.exec(cleanTitle) ??
		HOURLY_DIGITAL_EXPIRY_RE.exec(cleanTitle);
	if (!match) return null;

	const assetToken = (match[1] ?? "").toLowerCase();
	const dirToken = (match[2] ?? "").toLowerCase();
	const rawVal = Number(match[3]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;

	const strike = match[4] ? rawVal * 1_000 : rawVal;
	if (!Number.isFinite(strike) || strike <= 0) return null;

	const symbol: CryptoSpotSymbol = assetToken.startsWith("eth")
		? "ETHUSDT"
		: "BTCUSDT";
	const direction: "above" | "below" =
		dirToken === "below" || dirToken === "under" ? "below" : "above";

	return {
		conditionId: market.conditionId.trim().toLowerCase(),
		symbol,
		currency: symbolToCurrency(symbol),
		strike,
		direction,
		inverted,
		expiryAtMs,
	};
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

/** Pure: parse Deribit expiry token (`DDMMMYY`) to `08:00:00Z` UTC ms with calendar check. */
export function parseDeribitExpiryMs(expStr: string): number | null {
	const match = DERIBIT_EXPIRY_RE.exec(expStr.trim().toUpperCase());
	if (!match) return null;
	const day = Number(match[1]);
	const monthIdx = DERIBIT_MONTHS[match[2] ?? ""];
	const year = 2000 + Number(match[3]);
	if (monthIdx === undefined || !Number.isInteger(day) || day < 1 || day > 31) {
		return null;
	}
	const dt = new Date(Date.UTC(year, monthIdx, day, 8, 0, 0, 0));
	if (
		dt.getUTCFullYear() !== year ||
		dt.getUTCMonth() !== monthIdx ||
		dt.getUTCDate() !== day
	) {
		return null;
	}
	return dt.getTime();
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

function sliceTotalVarianceAtStrike(
	slice: DeribitExpirySlice,
	strike: number,
	asOfMs: number,
): { readonly tYears: number; readonly w: number; readonly iv: number } | null {
	const tYears = (slice.expiryMs - asOfMs) / MS_PER_YEAR;
	if (!Number.isFinite(tYears) || tYears <= 0 || slice.points.length === 0) {
		return null;
	}
	const kTarget = Math.log(strike / slice.forward);
	const first = slice.points[0];
	const last = slice.points[slice.points.length - 1];
	if (!first || !last) return null;

	const kFirst = Math.log(first.strike / slice.forward);
	const kLast = Math.log(last.strike / slice.forward);
	let iv: number;
	if (kTarget <= kFirst) {
		iv = first.iv;
	} else if (kTarget >= kLast) {
		iv = last.iv;
	} else {
		let lo = first;
		let hi = last;
		for (let i = 1; i < slice.points.length; i++) {
			const cur = slice.points[i];
			const prev = slice.points[i - 1];
			if (!cur || !prev) continue;
			const kCur = Math.log(cur.strike / slice.forward);
			if (kTarget <= kCur) {
				lo = prev;
				hi = cur;
				break;
			}
		}
		const kLo = Math.log(lo.strike / slice.forward);
		const kHi = Math.log(hi.strike / slice.forward);
		const wLo = lo.iv * lo.iv * tYears;
		const wHi = hi.iv * hi.iv * tYears;
		const frac = kHi === kLo ? 0 : (kTarget - kLo) / (kHi - kLo);
		const wInterp = wLo + (wHi - wLo) * frac;
		if (!Number.isFinite(wInterp) || wInterp <= 0) return null;
		iv = Math.sqrt(wInterp / tYears);
	}
	if (!Number.isFinite(iv) || iv < MIN_SIGMA_ANN || iv > MAX_SIGMA_ANN) {
		return null;
	}
	return { tYears, w: iv * iv * tYears, iv };
}

/** Pure: interpolate annualized Deribit IV in `(log-moneyness, total-variance)` space. */
export function interpolateDeribitSurfaceIv(
	surface: DeribitOptionSurface,
	strike: number,
	expiryAtMs: number,
	asOfMs: number,
): number | null {
	if (
		!Number.isFinite(strike) ||
		strike <= 0 ||
		!Number.isFinite(expiryAtMs) ||
		!Number.isFinite(asOfMs) ||
		expiryAtMs <= asOfMs
	) {
		return null;
	}
	const futureSlices = surface.slices.filter((s) => s.expiryMs > asOfMs);
	if (futureSlices.length === 0) return null;

	const first = futureSlices[0];
	const last = futureSlices[futureSlices.length - 1];
	if (!first || !last) return null;

	let sigmaAnn: number | null = null;
	if (expiryAtMs <= first.expiryMs) {
		sigmaAnn = sliceTotalVarianceAtStrike(first, strike, asOfMs)?.iv ?? null;
	} else if (expiryAtMs >= last.expiryMs) {
		sigmaAnn = sliceTotalVarianceAtStrike(last, strike, asOfMs)?.iv ?? null;
	} else {
		let s1 = first;
		let s2 = last;
		for (let i = 1; i < futureSlices.length; i++) {
			const cur = futureSlices[i];
			const prev = futureSlices[i - 1];
			if (!cur || !prev) continue;
			if (expiryAtMs <= cur.expiryMs) {
				s1 = prev;
				s2 = cur;
				break;
			}
		}
		const v1 = sliceTotalVarianceAtStrike(s1, strike, asOfMs);
		const v2 = sliceTotalVarianceAtStrike(s2, strike, asOfMs);
		if (!v1 || !v2) return null;
		const tTarget = (expiryAtMs - asOfMs) / MS_PER_YEAR;
		if (v2.tYears === v1.tYears) {
			sigmaAnn = v1.iv;
		} else if (v2.w >= v1.w) {
			const frac = (tTarget - v1.tYears) / (v2.tYears - v1.tYears);
			const wTarget = v1.w + (v2.w - v1.w) * frac;
			sigmaAnn = wTarget > 0 ? Math.sqrt(wTarget / tTarget) : null;
		} else {
			// Calendar variance inversion: fall back to nearest expiry flat IV.
			sigmaAnn =
				Math.abs(expiryAtMs - s1.expiryMs) <= Math.abs(s2.expiryMs - expiryAtMs)
					? v1.iv
					: v2.iv;
		}
	}

	if (
		sigmaAnn === null ||
		!Number.isFinite(sigmaAnn) ||
		sigmaAnn < MIN_SIGMA_ANN ||
		sigmaAnn > MAX_SIGMA_ANN
	) {
		return null;
	}
	return sigmaAnn;
}

/** Pure: closed-form Black-Scholes + unit-variance Student-t3 digital probability. */
export function computeCryptoDigitalProb(args: {
	readonly spot: number;
	readonly strike: number;
	readonly sigmaAnn: number;
	readonly tYears: number;
	readonly direction: "above" | "below";
	readonly inverted: boolean;
	readonly blendWeightT3?: number;
	readonly clampEps?: number;
}): number | null {
	const wT3 = args.blendWeightT3 ?? DEFAULT_BLEND_WEIGHT_T3;
	const clampEps = args.clampEps ?? DEFAULT_CLAMP_EPS;
	if (
		!Number.isFinite(args.spot) ||
		args.spot <= 0 ||
		!Number.isFinite(args.strike) ||
		args.strike <= 0 ||
		!Number.isFinite(args.sigmaAnn) ||
		args.sigmaAnn <= 0 ||
		!Number.isFinite(args.tYears) ||
		args.tYears <= 0 ||
		!Number.isFinite(wT3) ||
		wT3 < 0 ||
		wT3 > 1 ||
		!Number.isFinite(clampEps) ||
		clampEps <= 0 ||
		clampEps >= 0.5
	) {
		return null;
	}
	const vt = args.sigmaAnn * Math.sqrt(args.tYears);
	if (!Number.isFinite(vt) || vt <= 0) return null;
	const d2 =
		(Math.log(args.spot / args.strike) -
			0.5 * args.sigmaAnn * args.sigmaAnn * args.tYears) /
		vt;
	if (!Number.isFinite(d2)) return null;
	const pAbove = (1 - wT3) * normCdf(d2) + wT3 * studentT3Cdf(d2);
	if (!Number.isFinite(pAbove)) return null;
	const pEvent = args.direction === "below" ? 1 - pAbove : pAbove;
	const oriented = args.inverted ? 1 - pEvent : pEvent;
	if (!Number.isFinite(oriented)) return null;
	return Math.min(1 - clampEps, Math.max(clampEps, oriented));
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
		let rateLimited = false;
		let retryAfterMs: number | null = null;
		const currencies = [...activeCurrencies];
		try {
			for (const currency of currencies) {
				if (closed || !activeCurrencies.includes(currency)) continue;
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
					if (closed || !activeCurrencies.includes(currency)) continue;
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
			if (!closed && activeCurrencies.length > 0) {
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
		let rateLimited = false;
		let retryAfterMs: number | null = null;
		const symbols = [...activeSymbols];
		try {
			for (const symbol of symbols) {
				if (closed || !activeSymbols.includes(symbol)) continue;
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
					if (closed || !activeSymbols.includes(symbol)) {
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
						if (response.status === 429 || response.status === 418) {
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
									pricing_mode: pricingMode,
									error_code: "binance_klines_429",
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
						if (closed || !activeSymbols.includes(symbol)) {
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
				if (symbolFailed || closed || !activeSymbols.includes(symbol)) continue;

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
			if (
				!closed &&
				pricingMode === "rv_svi_total_var_ensemble" &&
				activeSymbols.length > 0
			) {
				if (rateLimited) {
					klinesPending = false;
					const base =
						klinesBackoffMs <= 0
							? INITIAL_BACKOFF_MS
							: Math.min(MAX_BACKOFF_MS, klinesBackoffMs * 2);
					klinesBackoffMs = Math.min(
						MAX_BACKOFF_MS,
						retryAfterMs !== null ? Math.max(base, retryAfterMs) : base,
					);
					const jitter = Math.round(klinesBackoffMs * 0.2 * random());
					const delayMs = Math.min(MAX_BACKOFF_MS, klinesBackoffMs + jitter);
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
