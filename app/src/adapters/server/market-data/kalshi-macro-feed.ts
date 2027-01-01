// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/kalshi-macro-feed`
 * Purpose: Unauthenticated public Kalshi REST v2 macro survival-curve poller
 *   for `poly.macro-parity`. Fetches strictly the 7 whitelisted BLS/BEA series
 *   (`KXCPIYOY`, `KXCPI`, `KXCPICOREYOY`, `KXCPICORE`, `KXPAYROLLS`,
 *   `KXPCECORE`, `KXU3`), enforces `>= 300ms` global request spacing, host-level
 *   `429 Retry-After` cooldowns, `<= 2 MiB` bounded response reads, Trap #16
 *   dollar-string parsing (NEVER `/100`), and strict `greater` strike parsing
 *   (exact integer tenths `k10` for percent series, raw integer multiples of
 *   `1000` for `KXPAYROLLS`).
 * Scope: Adapter I/O only. Do NOT use RSA-authenticated `KalshiAdapter`.
 *   Zero planner/selector/algorithm-family imports.
 * Side-effects: outbound HTTP GET to public `api.elections.kalshi.com`.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078, work/items/subtask.5026
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { EVENT_NAMES } from "@/shared/observability/events";

export const KALSHI_MACRO_ALLOWED_SERIES = [
	"KXCPI",
	"KXCPICORE",
	"KXCPICOREYOY",
	"KXCPIYOY",
	"KXPAYROLLS",
	"KXPCECORE",
	"KXU3",
] as const;

export type KalshiMacroSeriesTicker =
	(typeof KALSHI_MACRO_ALLOWED_SERIES)[number];

const ALLOWED_SERIES_SET: ReadonlySet<string> = new Set(
	KALSHI_MACRO_ALLOWED_SERIES,
);

export const DEFAULT_KALSHI_MACRO_BASE_URL =
	"https://api.elections.kalshi.com/trade-api/v2";
export const KALSHI_MACRO_MIN_REQUEST_SPACING_MS = 300;
export const KALSHI_MACRO_REFRESH_TTL_MS = 60_000;
export const KALSHI_MACRO_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const KALSHI_MACRO_MAX_STRIKE_SPREAD = 0.25;
export const KALSHI_MACRO_MAX_STRIKES = 64;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_EVENTS_LIMIT = 50;
const EPS = 1e-9;
const NON_NEG_INT_RE = /^[0-9]+$/;
const DOLLAR_STRING_RE = /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/;
const NUMERIC_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const KALSHI_EVENT_YM_RE = /^[A-Z0-9]+-(\d{2})([A-Z]{3})(?:$|-)/;

const MONTH_ABBR: Readonly<Record<string, string>> = Object.freeze({
	JAN: "01",
	FEB: "02",
	MAR: "03",
	APR: "04",
	MAY: "05",
	JUN: "06",
	JUL: "07",
	AUG: "08",
	SEP: "09",
	OCT: "10",
	NOV: "11",
	DEC: "12",
});

export interface KalshiMacroStrikeQuote {
	readonly k10: number;
	readonly yesBid: number;
	readonly yesAsk: number;
}

export interface KalshiMacroCurveSnapshot {
	readonly seriesTicker: KalshiMacroSeriesTicker;
	readonly eventTicker: string;
	readonly ym: string;
	readonly pairKey: string;
	readonly kalshiCloseUtcMs: number;
	readonly strikes: readonly KalshiMacroStrikeQuote[];
	readonly observedAtMs: number;
	readonly receiptAtMs: number;
}

export interface KalshiMacroSubscriptionRequest {
	readonly seriesTicker: string;
	readonly eventTicker: string;
}

export interface KalshiMacroSubscription {
	readonly seriesTicker: string | null;
	readonly eventTicker: string;
	current(): KalshiMacroCurveSnapshot | null;
	stop(): void;
}

export interface KalshiMacroFeed {
	subscribe(
		req: KalshiMacroSubscriptionRequest,
		onUpdate: (observedAtMs: number) => void,
	): KalshiMacroSubscription;
	refreshSeries(
		seriesTickers?: readonly string[],
	): Promise<ReadonlyMap<string, KalshiMacroCurveSnapshot>>;
	getCachedEventsByPairKey(): ReadonlyMap<string, KalshiMacroCurveSnapshot>;
	close(): void;
}

interface RawKalshiMacroMarket {
	readonly strike_type?: unknown;
	readonly floor_strike?: unknown;
	readonly yes_bid_dollars?: unknown;
	readonly yes_ask_dollars?: unknown;
	readonly close_time?: unknown;
	readonly expiration_time?: unknown;
}

interface RawKalshiMacroEvent {
	readonly event_ticker?: unknown;
	readonly series_ticker?: unknown;
	readonly strike_date?: unknown;
	readonly markets?: unknown;
}

export function isAllowedKalshiMacroSeries(
	raw: string,
): raw is KalshiMacroSeriesTicker {
	return ALLOWED_SERIES_SET.has(raw.trim().toUpperCase());
}

export function kalshiMacroPairKey(seriesTicker: string, ym: string): string {
	return `${seriesTicker.trim().toUpperCase()}|${ym.trim()}`;
}

function formatUtcYm(utcMs: number): string | null {
	if (!Number.isFinite(utcMs)) return null;
	const d = new Date(utcMs);
	const year = d.getUTCFullYear();
	const month = String(d.getUTCMonth() + 1).padStart(2, "0");
	if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
	return `${year}-${month}`;
}

export function parseKalshiMacroEventYm(args: {
	readonly eventTicker: string;
	readonly strikeDate?: string | null | undefined;
	readonly closeTimeMs?: number | null | undefined;
}): string | null {
	const match = KALSHI_EVENT_YM_RE.exec(args.eventTicker.trim().toUpperCase());
	if (match) {
		const yy = match[1];
		const mon = match[2];
		const mm = mon ? MONTH_ABBR[mon] : undefined;
		if (yy && mm) {
			return `20${yy}-${mm}`;
		}
	}
	if (typeof args.strikeDate === "string" && args.strikeDate.trim()) {
		const ms = Date.parse(args.strikeDate.trim());
		if (Number.isFinite(ms)) return formatUtcYm(ms);
	}
	if (
		typeof args.closeTimeMs === "number" &&
		Number.isFinite(args.closeTimeMs)
	) {
		return formatUtcYm(args.closeTimeMs);
	}
	return null;
}

function parseDollarValue(raw: unknown): number | null {
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!DOLLAR_STRING_RE.test(trimmed)) return null;
		const val = Number(trimmed);
		return Number.isFinite(val) && val >= 0 && val <= 1 ? val : null;
	}
	if (typeof raw === "number") {
		return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
	}
	return null;
}

/**
 * Trap #16 safe parser: reads strictly `yes_bid_dollars` / `yes_ask_dollars`
 * in `[0, 1]`. NEVER falls back to `yes_bid` / `yes_ask` or divides by 100.
 */
export function parseKalshiDollarQuote(market: RawKalshiMacroMarket): {
	readonly yesBid: number;
	readonly yesAsk: number;
} | null {
	const yesBid = parseDollarValue(market.yes_bid_dollars);
	const yesAsk = parseDollarValue(market.yes_ask_dollars);
	if (yesBid === null || yesAsk === null) return null;
	if (yesAsk < yesBid) return null;
	if (yesAsk - yesBid > KALSHI_MACRO_MAX_STRIKE_SPREAD + EPS) return null;
	return { yesBid, yesAsk };
}

/**
 * Strictly parses Kalshi `strike_type === "greater"` `floor_strike` values:
 * - Percent series (default): exact `0.1%` integer-tenths coordinates `k10`.
 *   Rejects all other strike types and non-tenth values (e.g. `2.35`).
 * - `KXPAYROLLS`: raw integer multiples of `1000` jobs (NEVER multiplied by `10`).
 *   Rejects all other strike types and non-1000 values (e.g. `25500`, `25000.5`).
 */
export function parseKalshiGreaterStrikeK10(
	market: RawKalshiMacroMarket,
	seriesTicker?: string,
): number | null {
	if (typeof market.strike_type !== "string") return null;
	if (market.strike_type.trim().toLowerCase() !== "greater") return null;
	let floor: number;
	if (typeof market.floor_strike === "number") {
		floor = market.floor_strike;
	} else if (typeof market.floor_strike === "string") {
		const trimmed = market.floor_strike.trim();
		if (!NUMERIC_DECIMAL_RE.test(trimmed)) return null;
		floor = Number(trimmed);
	} else {
		return null;
	}
	if (!Number.isFinite(floor)) return null;
	if (seriesTicker?.trim().toUpperCase() === "KXPAYROLLS") {
		if (!Number.isInteger(floor) || Math.abs(floor) % 1000 !== 0) {
			return null;
		}
		return floor === 0 ? 0 : floor;
	}
	const scaled = floor * 10;
	const rounded = Math.round(scaled);
	if (!Number.isFinite(rounded) || Math.abs(scaled - rounded) > 1e-6) {
		return null;
	}
	return rounded === 0 ? 0 : rounded;
}

function parseTimestampMs(raw: unknown): number | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	const ms = Date.parse(raw.trim());
	return Number.isFinite(ms) ? ms : null;
}

function resolveEventCloseMs(
	event: RawKalshiMacroEvent,
	validMarkets: readonly RawKalshiMacroMarket[],
): number | null {
	let minClose: number | null = null;
	for (const m of validMarkets) {
		const closeMs = parseTimestampMs(m.close_time);
		if (closeMs !== null && (minClose === null || closeMs < minClose)) {
			minClose = closeMs;
		}
	}
	if (minClose !== null) return minClose;

	let minExp: number | null = null;
	for (const m of validMarkets) {
		const expMs = parseTimestampMs(m.expiration_time);
		if (expMs !== null && (minExp === null || expMs < minExp)) {
			minExp = expMs;
		}
	}
	if (minExp !== null) return minExp;

	return parseTimestampMs(event.strike_date);
}

export interface ParsedKalshiMacroEventsResult {
	readonly curves: readonly KalshiMacroCurveSnapshot[];
	readonly matchedEvents: number;
	readonly rejectedCount: number;
	readonly ignoredNonGreaterCount: number;
}

export function parseKalshiMacroEventsResponse(args: {
	readonly body: unknown;
	readonly seriesTicker: string;
	readonly receiptAtMs: number;
}): ParsedKalshiMacroEventsResult {
	const normalizedSeries = args.seriesTicker.trim().toUpperCase();
	if (!isAllowedKalshiMacroSeries(normalizedSeries)) {
		return {
			curves: [],
			matchedEvents: 0,
			rejectedCount: 0,
			ignoredNonGreaterCount: 0,
		};
	}
	const events =
		args.body !== null &&
		typeof args.body === "object" &&
		!Array.isArray(args.body) &&
		Array.isArray((args.body as { events?: unknown }).events)
			? ((args.body as { events: unknown[] }).events as RawKalshiMacroEvent[])
			: [];
	const curves: KalshiMacroCurveSnapshot[] = [];
	let rejectedCount = 0;
	let ignoredNonGreaterCount = 0;

	for (const event of events) {
		if (!event || typeof event !== "object") continue;
		const eventTicker =
			typeof event.event_ticker === "string"
				? event.event_ticker.trim().toUpperCase()
				: "";
		if (!eventTicker) continue;

		if (
			typeof event.series_ticker === "string" &&
			event.series_ticker.trim().length > 0 &&
			event.series_ticker.trim().toUpperCase() !== normalizedSeries
		) {
			rejectedCount += 1;
			continue;
		}

		const rawMarkets = Array.isArray(event.markets)
			? (event.markets as RawKalshiMacroMarket[])
			: [];
		if (rawMarkets.length === 0) continue;

		const seenK10 = new Set<number>();
		const strikes: KalshiMacroStrikeQuote[] = [];
		const usableMarkets: RawKalshiMacroMarket[] = [];
		let duplicateStrike = false;

		for (const market of rawMarkets) {
			if (!market || typeof market !== "object") continue;
			const k10 = parseKalshiGreaterStrikeK10(market, normalizedSeries);
			if (k10 === null) {
				ignoredNonGreaterCount += 1;
				continue;
			}
			if (seenK10.has(k10)) {
				duplicateStrike = true;
				break;
			}
			seenK10.add(k10);
			const quote = parseKalshiDollarQuote(market);
			if (!quote) continue;
			usableMarkets.push(market);
			strikes.push({
				k10,
				yesBid: quote.yesBid,
				yesAsk: quote.yesAsk,
			});
		}

		if (duplicateStrike) {
			rejectedCount += 1;
			continue;
		}
		if (strikes.length < 2) {
			rejectedCount += 1;
			continue;
		}
		if (strikes.length > KALSHI_MACRO_MAX_STRIKES) {
			rejectedCount += 1;
			continue;
		}

		const kalshiCloseUtcMs = resolveEventCloseMs(event, usableMarkets);
		if (kalshiCloseUtcMs === null) {
			rejectedCount += 1;
			continue;
		}
		const ym = parseKalshiMacroEventYm({
			eventTicker,
			strikeDate:
				typeof event.strike_date === "string" ? event.strike_date : null,
			closeTimeMs: kalshiCloseUtcMs,
		});
		if (!ym) {
			rejectedCount += 1;
			continue;
		}

		strikes.sort((a, b) => a.k10 - b.k10);
		curves.push({
			seriesTicker: normalizedSeries,
			eventTicker,
			ym,
			pairKey: kalshiMacroPairKey(normalizedSeries, ym),
			kalshiCloseUtcMs,
			strikes,
			observedAtMs: args.receiptAtMs,
			receiptAtMs: args.receiptAtMs,
		});
	}

	return {
		curves,
		matchedEvents: curves.length,
		rejectedCount,
		ignoredNonGreaterCount,
	};
}

async function readResponseTextBounded(
	res: Response,
	maxBytes: number,
): Promise<string | null> {
	const contentLength = res.headers.get("content-length");
	if (contentLength !== null && NON_NEG_INT_RE.test(contentLength.trim())) {
		const declared = Number(contentLength.trim());
		if (Number.isFinite(declared) && declared > maxBytes) {
			await res.body?.cancel().catch(() => undefined);
			return null;
		}
	}
	if (!res.body) {
		const buf = await res.arrayBuffer();
		if (buf.byteLength > maxBytes) return null;
		return Buffer.from(buf).toString("utf8");
	}
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

function parseRetryAfterMs(
	header: string | null,
	nowMs: number,
	fallbackMs: number,
	maxBackoffMs: number,
	minBackoffMs: number,
): number {
	const floor = Math.min(maxBackoffMs, Math.max(0, minBackoffMs));
	if (header) {
		const trimmed = header.trim();
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
			const seconds = Number(trimmed);
			if (Number.isFinite(seconds) && seconds >= 0) {
				return Math.min(
					maxBackoffMs,
					Math.max(floor, Math.round(seconds * 1_000)),
				);
			}
		}
		const dateMs = Date.parse(trimmed);
		if (Number.isFinite(dateMs)) {
			return Math.min(maxBackoffMs, Math.max(floor, dateMs - nowMs));
		}
	}
	return Math.min(maxBackoffMs, Math.max(floor, fallbackMs));
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		(timer as { unref?: () => void }).unref?.();
	});
}

export interface CreateKalshiMacroFeedOptions {
	readonly logger: LoggerPort;
	readonly fetchFn?: typeof fetch;
	readonly baseUrl?: string;
	readonly minSpacingMs?: number;
	readonly refreshTtlMs?: number;
	readonly maxResponseBytes?: number;
	readonly timeoutMs?: number;
	readonly maxBackoffMs?: number;
	readonly now?: () => number;
	readonly sleepFn?: (ms: number) => Promise<void>;
}

interface SubEntry {
	readonly seriesTicker: KalshiMacroSeriesTicker;
	readonly eventTicker: string;
	readonly onUpdate: (observedAtMs: number) => void;
}

interface SeriesCacheEntry {
	readonly seriesTicker: KalshiMacroSeriesTicker;
	readonly curvesByEvent: Map<string, KalshiMacroCurveSnapshot>;
	lastFetchedAtMs: number | null;
	backoffUntilMs: number;
	consecutive429s: number;
	consecutiveErrors: number;
	subs: Set<SubEntry>;
}

export function createKalshiMacroFeed(
	opts: CreateKalshiMacroFeedOptions,
): KalshiMacroFeed {
	const fetchFn = opts.fetchFn ?? fetch;
	const baseUrl = (opts.baseUrl ?? DEFAULT_KALSHI_MACRO_BASE_URL).replace(
		/\/+$/,
		"",
	);
	const minSpacingMs = Math.max(
		KALSHI_MACRO_MIN_REQUEST_SPACING_MS,
		opts.minSpacingMs ?? KALSHI_MACRO_MIN_REQUEST_SPACING_MS,
	);
	const refreshTtlMs = opts.refreshTtlMs ?? KALSHI_MACRO_REFRESH_TTL_MS;
	const maxResponseBytes = Math.min(
		KALSHI_MACRO_MAX_RESPONSE_BYTES,
		Math.max(1, opts.maxResponseBytes ?? KALSHI_MACRO_MAX_RESPONSE_BYTES),
	);
	const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
	const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
	const now = opts.now ?? Date.now;
	const sleepFn = opts.sleepFn ?? defaultSleep;

	const seriesMap = new Map<KalshiMacroSeriesTicker, SeriesCacheEntry>();
	let closed = false;
	let loopTimer: ReturnType<typeof setTimeout> | null = null;
	let loopInFlight = false;
	let lastRequestStartMs: number | null = null;
	let hostBackoffUntilMs = 0;
	let rrCursor = 0;
	let fetchChain: Promise<void> = Promise.resolve();

	const runSerializedFetch = (
		entry: SeriesCacheEntry,
		shouldProceed: () => boolean,
	): Promise<boolean> => {
		const task = async (): Promise<boolean> => {
			for (;;) {
				if (closed || !shouldProceed()) return false;
				const ts = now();
				if (ts < hostBackoffUntilMs) return false;
				if (ts < entry.backoffUntilMs) return false;
				if (
					entry.lastFetchedAtMs !== null &&
					ts - entry.lastFetchedAtMs < refreshTtlMs
				) {
					return false;
				}
				if (lastRequestStartMs !== null) {
					const elapsed = ts - lastRequestStartMs;
					if (elapsed < minSpacingMs) {
						await sleepFn(minSpacingMs - elapsed);
						continue;
					}
				}
				await fetchSeries(entry);
				return true;
			}
		};
		const result = fetchChain.then(task, task);
		fetchChain = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	};

	const getOrCreateEntry = (
		seriesTicker: KalshiMacroSeriesTicker,
	): SeriesCacheEntry => {
		let entry = seriesMap.get(seriesTicker);
		if (!entry) {
			entry = {
				seriesTicker,
				curvesByEvent: new Map(),
				lastFetchedAtMs: null,
				backoffUntilMs: 0,
				consecutive429s: 0,
				consecutiveErrors: 0,
				subs: new Set(),
			};
			seriesMap.set(seriesTicker, entry);
		}
		return entry;
	};

	const hasActiveSubs = (): boolean => {
		for (const entry of seriesMap.values()) {
			if (entry.subs.size > 0) return true;
		}
		return false;
	};

	const clearScheduled = () => {
		if (loopTimer !== null) {
			clearTimeout(loopTimer);
			loopTimer = null;
		}
	};

	const scheduleNext = (delayMs: number) => {
		if (closed || !hasActiveSubs()) return;
		clearScheduled();
		const bounded = Math.max(0, Math.round(delayMs));
		loopTimer = setTimeout(() => {
			loopTimer = null;
			void runLoop();
		}, bounded);
		(loopTimer as { unref?: () => void }).unref?.();
	};

	const applyErrorBackoff = (entry: SeriesCacheEntry, headerMs?: number) => {
		entry.consecutiveErrors += 1;
		const fallbackBackoff = Math.min(
			maxBackoffMs,
			1_000 * 2 ** Math.min(entry.consecutiveErrors, 5),
		);
		const waitMs =
			headerMs !== undefined
				? Math.min(maxBackoffMs, Math.max(0, headerMs))
				: fallbackBackoff;
		entry.backoffUntilMs = now() + waitMs;
	};

	const fetchSeries = async (entry: SeriesCacheEntry): Promise<void> => {
		const startMs = now();
		lastRequestStartMs = startMs;
		const url = `${baseUrl}/events?status=open&with_nested_markets=true&series_ticker=${encodeURIComponent(entry.seriesTicker)}&limit=${DEFAULT_EVENTS_LIMIT}`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		let httpStatus: number | null = null;
		let r429 = 0;
		let errorCode: string | null = null;
		let matchedEvents = 0;
		let rejectedCount = 0;
		let ignoredNonGreaterCount = 0;

		try {
			const res = await fetchFn(url, {
				method: "GET",
				signal: controller.signal,
				headers: {
					accept: "application/json",
					"user-agent": "cogni-poly-macro-parity/1.0",
				},
			});
			httpStatus = res.status;
			if (res.status === 429) {
				r429 = 1;
				errorCode = "rate_limited";
				entry.consecutive429s += 1;
				const fallbackBackoff = Math.min(
					maxBackoffMs,
					1_000 * 2 ** Math.min(entry.consecutive429s, 5),
				);
				const waitMs = parseRetryAfterMs(
					res.headers.get("retry-after"),
					now(),
					fallbackBackoff,
					maxBackoffMs,
					minSpacingMs,
				);
				hostBackoffUntilMs = Math.max(hostBackoffUntilMs, now() + waitMs);
				applyErrorBackoff(entry, waitMs);
				await res.body?.cancel().catch(() => undefined);
				return;
			}
			if (!res.ok) {
				errorCode = `http_${res.status}`;
				applyErrorBackoff(entry);
				await res.body?.cancel().catch(() => undefined);
				return;
			}
			const bodyText = await readResponseTextBounded(res, maxResponseBytes);
			if (bodyText === null) {
				errorCode = "response_too_large";
				applyErrorBackoff(entry);
				return;
			}
			let parsedBody: unknown;
			try {
				parsedBody = JSON.parse(bodyText);
			} catch {
				errorCode = "invalid_json";
				applyErrorBackoff(entry);
				return;
			}
			const receiptAtMs = now();
			const parsed = parseKalshiMacroEventsResponse({
				body: parsedBody,
				seriesTicker: entry.seriesTicker,
				receiptAtMs,
			});
			matchedEvents = parsed.matchedEvents;
			rejectedCount = parsed.rejectedCount;
			ignoredNonGreaterCount = parsed.ignoredNonGreaterCount;
			entry.consecutive429s = 0;
			entry.consecutiveErrors = 0;
			entry.backoffUntilMs = 0;
			entry.lastFetchedAtMs = receiptAtMs;
			entry.curvesByEvent.clear();
			for (const curve of parsed.curves) {
				entry.curvesByEvent.set(curve.eventTicker, curve);
			}
			for (const sub of entry.subs) {
				if (entry.curvesByEvent.has(sub.eventTicker)) {
					try {
						sub.onUpdate(receiptAtMs);
					} catch {
						// Observer errors must not stop feed polling.
					}
				}
			}
		} catch (error) {
			errorCode = error instanceof Error ? error.name : "fetch_error";
			applyErrorBackoff(entry);
		} finally {
			clearTimeout(timer);
			const logFields = {
				event: EVENT_NAMES.POLY_KALSHI_MACRO_FEED,
				series_ticker: entry.seriesTicker,
				series_count: seriesMap.size,
				http_status: httpStatus,
				error_code: errorCode,
				r429,
				matched_events: matchedEvents,
				rejected_count: rejectedCount,
				ignored_non_greater_count: ignoredNonGreaterCount,
				event_tickers: [...entry.curvesByEvent.keys()],
			};
			if (errorCode !== null) {
				opts.logger.warn(logFields, "kalshi macro public feed fetch failed");
			} else {
				opts.logger.info(logFields, "kalshi macro public feed refreshed");
			}
		}
	};

	const runLoop = async (): Promise<void> => {
		if (closed || loopInFlight || !hasActiveSubs()) return;
		loopInFlight = true;
		try {
			while (!closed && hasActiveSubs()) {
				const entries = [...seriesMap.values()].filter((e) => e.subs.size > 0);
				if (entries.length === 0) return;
				const ts = now();
				if (ts < hostBackoffUntilMs) {
					scheduleNext(Math.max(10, hostBackoffUntilMs - ts));
					return;
				}
				let target: SeriesCacheEntry | null = null;
				let earliestWakeMs = Number.POSITIVE_INFINITY;

				for (let offset = 0; offset < entries.length; offset += 1) {
					const idx = (rrCursor + offset) % entries.length;
					const candidate = entries[idx];
					if (!candidate || candidate.subs.size === 0) continue;
					const ttlDueMs =
						candidate.lastFetchedAtMs === null
							? ts
							: candidate.lastFetchedAtMs + refreshTtlMs;
					const dueMs = Math.max(ttlDueMs, candidate.backoffUntilMs);
					if (dueMs <= ts) {
						target = candidate;
						rrCursor = (idx + 1) % entries.length;
						break;
					}
					if (dueMs < earliestWakeMs) {
						earliestWakeMs = dueMs;
					}
				}

				if (!target) {
					if (Number.isFinite(earliestWakeMs)) {
						scheduleNext(Math.max(10, earliestWakeMs - ts));
					}
					return;
				}

				if (target.subs.size === 0) continue;
				await runSerializedFetch(target, () => target.subs.size > 0);
			}
		} finally {
			loopInFlight = false;
			if (!closed && hasActiveSubs() && loopTimer === null) {
				scheduleNext(minSpacingMs);
			}
		}
	};

	const getCachedEventsByPairKey = (): ReadonlyMap<
		string,
		KalshiMacroCurveSnapshot
	> => {
		const out = new Map<string, KalshiMacroCurveSnapshot>();
		const ambiguous = new Set<string>();
		for (const entry of seriesMap.values()) {
			for (const curve of entry.curvesByEvent.values()) {
				if (ambiguous.has(curve.pairKey)) continue;
				if (out.has(curve.pairKey)) {
					// Ambiguous duplicate open events for the same series|ym fail closed.
					out.delete(curve.pairKey);
					ambiguous.add(curve.pairKey);
					continue;
				}
				out.set(curve.pairKey, curve);
			}
		}
		return out;
	};

	return {
		subscribe(req, onUpdate) {
			const normalizedSeries = req.seriesTicker.trim().toUpperCase();
			const eventTicker = req.eventTicker.trim().toUpperCase();
			if (
				closed ||
				!isAllowedKalshiMacroSeries(normalizedSeries) ||
				!eventTicker
			) {
				if (!closed) {
					opts.logger.warn(
						{
							event: EVENT_NAMES.POLY_KALSHI_MACRO_FEED,
							phase: "subscribe_rejected",
							series_ticker: normalizedSeries,
							event_ticker: eventTicker,
						},
						"kalshi macro feed subscription skipped",
					);
				}
				return {
					seriesTicker: null,
					eventTicker,
					current: () => null,
					stop: () => {},
				};
			}

			const entry = getOrCreateEntry(normalizedSeries);
			const sub: SubEntry = {
				seriesTicker: normalizedSeries,
				eventTicker,
				onUpdate,
			};
			entry.subs.add(sub);
			if (!loopInFlight && loopTimer === null) {
				scheduleNext(0);
			}

			let subStopped = false;
			return {
				seriesTicker: normalizedSeries,
				eventTicker,
				current(): KalshiMacroCurveSnapshot | null {
					if (subStopped || closed) return null;
					return entry.curvesByEvent.get(eventTicker) ?? null;
				},
				stop() {
					if (subStopped) return;
					subStopped = true;
					entry.subs.delete(sub);
					if (entry.subs.size === 0 && !hasActiveSubs()) {
						clearScheduled();
					}
				},
			};
		},

		async refreshSeries(seriesTickers) {
			if (closed) return new Map();
			const requested =
				seriesTickers !== undefined
					? seriesTickers
							.map((s) => s.trim().toUpperCase())
							.filter((s): s is KalshiMacroSeriesTicker =>
								isAllowedKalshiMacroSeries(s),
							)
					: [...KALSHI_MACRO_ALLOWED_SERIES];
			const unique = [...new Set(requested)];
			for (const ticker of unique) {
				if (closed) break;
				const entry = getOrCreateEntry(ticker);
				await runSerializedFetch(entry, () => true);
				if (now() < hostBackoffUntilMs) break;
			}
			return getCachedEventsByPairKey();
		},

		getCachedEventsByPairKey,

		close() {
			if (closed) return;
			closed = true;
			clearScheduled();
			seriesMap.clear();
		},
	};
}
