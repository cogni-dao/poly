// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/kalshi-weather-feed`
 * Purpose: Unauthenticated public Kalshi REST v2 weather-ladder poller for
 *   `poly.weather-parity`. Fetches only actively subscribed exact-ICAO US
 *   series (all 30 D5b tickers incl. `KXHIGHT*`), enforces `<= 1.2 req/s`
 *   (`>= 850ms` global spacing), `429 Retry-After` exponential backoff,
 *   `<= 2 MiB` bounded response reads, strict `rules_primary` ICAO matching
 *   (zero fallback to series hint), `ask - bid <= 0.18` filtering, unique
 *   `(lo, hi)` brackets, and station-local date matching.
 * Scope: Adapter I/O only. Do NOT use RSA-authenticated `KalshiAdapter`.
 *   Zero planner/selector/algorithm-family imports.
 * Side-effects: outbound HTTP GET to public `api.elections.kalshi.com`.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077, work/items/subtask.5023
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { EVENT_NAMES } from "@/shared/observability/events";
import { getVerifiedIcaoTimezone } from "./metar-weather-parser";

export type KalshiWeatherTemperatureMode = "daily_high" | "daily_low";

export interface KalshiWeatherBracket {
	readonly lo: number | null;
	readonly hi: number | null;
	readonly mid: number;
	readonly halfSpread: number;
}

export interface KalshiWeatherLadderSnapshot {
	readonly stationIcao: string;
	readonly temperatureMode: KalshiWeatherTemperatureMode;
	readonly localDateIso: string;
	readonly unit: "F";
	readonly seriesTicker: string;
	readonly eventTicker: string;
	readonly brackets: readonly KalshiWeatherBracket[];
	readonly observedAtMs: number;
	readonly receiptAtMs: number;
}

export interface KalshiWeatherSubscriptionRequest {
	readonly stationIcao: string;
	readonly temperatureMode: KalshiWeatherTemperatureMode;
	readonly dayStartUtcMs: number;
}

export interface KalshiWeatherSubscription {
	readonly localDateIso: string | null;
	readonly seriesTicker: string | null;
	current(): KalshiWeatherLadderSnapshot | null;
	stop(): void;
}

export interface KalshiWeatherFeed {
	subscribe(
		req: KalshiWeatherSubscriptionRequest,
		onUpdate: (observedAtMs: number) => void,
	): KalshiWeatherSubscription;
	close(): void;
}

export interface KalshiWeatherSeriesPair {
	readonly daily_high: string;
	readonly daily_low: string;
}

/** Exact D5b 30-series US mapping (`run:fba48f44`), including all 10 `KXHIGHT*` tickers. */
export const KALSHI_US_WEATHER_SERIES_MAP: Readonly<
	Record<string, KalshiWeatherSeriesPair>
> = Object.freeze({
	KMIA: Object.freeze({ daily_high: "KXHIGHMIA", daily_low: "KXLOWTMIA" }),
	KLAX: Object.freeze({ daily_high: "KXHIGHLAX", daily_low: "KXLOWTLAX" }),
	KPHL: Object.freeze({ daily_high: "KXHIGHPHIL", daily_low: "KXLOWTPHIL" }),
	KDCA: Object.freeze({ daily_high: "KXHIGHTDC", daily_low: "KXLOWTDC" }),
	KDEN: Object.freeze({ daily_high: "KXHIGHDEN", daily_low: "KXLOWTDEN" }),
	KAUS: Object.freeze({ daily_high: "KXHIGHAUS", daily_low: "KXLOWTAUS" }),
	KATL: Object.freeze({ daily_high: "KXHIGHTATL", daily_low: "KXLOWTATL" }),
	KBOS: Object.freeze({ daily_high: "KXHIGHTBOS", daily_low: "KXLOWTBOS" }),
	KDFW: Object.freeze({ daily_high: "KXHIGHTDAL", daily_low: "KXLOWTDAL" }),
	KHOU: Object.freeze({ daily_high: "KXHIGHTHOU", daily_low: "KXLOWTHOU" }),
	KLAS: Object.freeze({ daily_high: "KXHIGHTLV", daily_low: "KXLOWTLV" }),
	KSEA: Object.freeze({ daily_high: "KXHIGHTSEA", daily_low: "KXLOWTSEA" }),
	KSFO: Object.freeze({ daily_high: "KXHIGHTSFO", daily_low: "KXLOWTSFO" }),
	KPHX: Object.freeze({ daily_high: "KXHIGHTPHX", daily_low: "KXLOWTPHX" }),
	KMSP: Object.freeze({ daily_high: "KXHIGHTMIN", daily_low: "KXLOWTMIN" }),
});

export const DEFAULT_KALSHI_PUBLIC_BASE_URL =
	"https://api.elections.kalshi.com/trade-api/v2";
export const KALSHI_WEATHER_MIN_REQUEST_SPACING_MS = 850;
export const KALSHI_WEATHER_REFRESH_TTL_MS = 60_000;
export const KALSHI_WEATHER_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const KALSHI_WEATHER_MAX_BRACKET_SPREAD = 0.18;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_EVENTS_LIMIT = 50;
const EPS = 1e-9;
const NON_NEG_INT_RE = /^[0-9]+$/;

/**
 * Station recognition regexes matching D4/D5b `rules_primary` text (plus common
 * mismatch airports so ambiguous or non-matching climate stations fail closed).
 */
const STATION_RULE_PATTERNS: ReadonlyArray<
	readonly [icao: string, pattern: RegExp]
> = [
	["KMIA", /\b(?:KMIA|CLIMIA|miami\s+international(?:\s+airport)?)\b/i],
	["KLAX", /\b(?:KLAX|CLILAX|los\s+angeles\s+international(?:\s+airport)?)\b/i],
	[
		"KPHL",
		/\b(?:KPHL|CLIPHL|philadelphia\s+international(?:\s+airport)?)\b/i,
	],
	[
		"KDCA",
		/\b(?:KDCA|CLIDCA|reagan\s+national|washington\s+national(?:\s+airport)?)\b/i,
	],
	["KDEN", /\b(?:KDEN|CLIDEN|denver\s+international(?:\s+airport)?)\b/i],
	[
		"KAUS",
		/\b(?:KAUS|CLIAUS|austin[- ]bergstrom(?:\s+international)?(?:\s+airport)?)\b/i,
	],
	[
		"KATL",
		/\b(?:KATL|CLIATL|hartsfield[- ]jackson|atlanta\s+international(?:\s+airport)?)\b/i,
	],
	[
		"KBOS",
		/\b(?:KBOS|CLIBOS|boston\s+logan(?:\s+international)?(?:\s+airport)?|logan\s+international(?:\s+airport)?)\b/i,
	],
	[
		"KDFW",
		/\b(?:KDFW|CLIDFW|dallas[/\s-]*(?:fort|ft\.?)\s+worth(?:\s+international)?(?:\s+airport)?|dfw\s+(?:international\s+)?airport)\b/i,
	],
	[
		"KDAL",
		/\b(?:KDAL|CLIDAL|dallas\s+love\s+field(?:\s+airport)?|love\s+field)\b/i,
	],
	[
		"KHOU",
		/\b(?:KHOU|CLIHOU|william\s+p\.?\s+hobby(?:\s+airport)?|houston\s+hobby(?:\s+airport)?|hobby\s+airport)\b/i,
	],
	[
		"KIAH",
		/\b(?:KIAH|CLIIAH|george\s+bush\s+intercontinental(?:\s+airport)?|bush\s+intercontinental)\b/i,
	],
	[
		"KLAS",
		/\b(?:KLAS|CLILAS|harry\s+reid(?:\s+international)?(?:\s+airport)?|mccarran(?:\s+international)?(?:\s+airport)?|las\s+vegas\s+international)\b/i,
	],
	[
		"KSEA",
		/\b(?:KSEA|CLISEA|seattle[- ]tacoma(?:\s+international)?(?:\s+airport)?|sea[- ]tac)\b/i,
	],
	[
		"KSFO",
		/\b(?:KSFO|CLISFO|san\s+francisco\s+international(?:\s+airport)?)\b/i,
	],
	[
		"KPHX",
		/\b(?:KPHX|CLIPHX|phoenix\s+sky\s+harbor(?:\s+international)?(?:\s+airport)?|sky\s+harbor)\b/i,
	],
	[
		"KMSP",
		/\b(?:KMSP|CLIMSP|minneapolis[- ]?(?:st\.?|saint)\s+paul(?:\s+international)?(?:\s+airport)?)\b/i,
	],
	["KNYC", /\b(?:KNYC|CLINYC|central\s+park)\b/i],
	["KLGA", /\b(?:KLGA|CLILGA|laguardia(?:\s+airport)?)\b/i],
	["KORD", /\b(?:KORD|CLIORD|o'?hare(?:\s+international)?(?:\s+airport)?)\b/i],
	["KMDW", /\b(?:KMDW|CLIMDW|midway(?:\s+international)?(?:\s+airport)?)\b/i],
	[
		"KBWI",
		/\b(?:KBWI|CLIBWI|baltimore[-/\s]*washington(?:\s+international)?)\b/i,
	],
	[
		"KIAD",
		/\b(?:KIAD|CLIIAD|dulles(?:\s+international)?(?:\s+airport)?)\b/i,
	],
	[
		"KEWR",
		/\b(?:KEWR|CLIEWR|newark(?:\s+liberty)?(?:\s+international)?)\b/i,
	],
	[
		"KJFK",
		/\b(?:KJFK|CLIJFK|john\s+f\.?\s+kennedy|jfk\s+international)\b/i,
	],
];

// Match explicit station-context 4-letter US ICAOs (avoids English words like KEEP/KING/KNOW).
const CONTEXTUAL_US_ICAO_RE =
	/(?:\(|station\s+|airport\s+|code\s+|site\s+|location\s+|report\s+for\s+|at\s+)\s*(K[A-Z]{3})(?=\)|\b)/g;

// Match NWS Climate Report parenthesized codes (e.g. "(CLIMIA)" -> "KMIA") so
// unlisted mismatch stations also fail closed instead of matching city text alone.
const CONTEXTUAL_CLI_CODE_RE = /\(\s*CLI([A-Z]{3})\s*\)/g;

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

const KALSHI_EVENT_DATE_RE = /-(\d{2})([A-Z]{3})(\d{2})(?:$|-)/;

const SUBTITLE_BETWEEN_RE =
	/(?:^|\b)(-?\d+)\s*°?\s*F?\s*(?:to|–|—|-)\s*(-?\d+)\s*°?\s*F?\b/i;
const SUBTITLE_BELOW_INCL_RE =
	/(-?\d+)\s*°?\s*F?\s*(?:or\s+(?:below|less|lower))\b/i;
const SUBTITLE_BELOW_STRICT_RE = /\b(?:below|under)\s+(-?\d+)\s*°?\s*F?\b/i;
const SUBTITLE_ABOVE_INCL_RE =
	/(-?\d+)\s*°?\s*F?\s*(?:or\s+(?:higher|above|more)|\+)/i;
const SUBTITLE_ABOVE_STRICT_RE = /\b(?:above|over)\s+(-?\d+)\s*°?\s*F?\b/i;

export function resolveKalshiSeriesTicker(
	stationIcao: string,
	temperatureMode: KalshiWeatherTemperatureMode,
): string | null {
	const key = stationIcao.trim().toUpperCase();
	if (!Object.hasOwn(KALSHI_US_WEATHER_SERIES_MAP, key)) return null;
	const pair = KALSHI_US_WEATHER_SERIES_MAP[key];
	if (!pair) return null;
	return temperatureMode === "daily_high" ? pair.daily_high : pair.daily_low;
}

/**
 * Extracts the unique airport ICAO referenced by Kalshi `rules_primary`.
 * Zero fallback to any series/station hint: missing or ambiguous rules return `null`.
 */
export function extractKalshiRulesPrimaryIcao(
	rulesPrimary: string | null | undefined,
): string | null {
	if (typeof rulesPrimary !== "string") return null;
	const text = rulesPrimary.trim();
	if (!text) return null;

	const matches = new Set<string>();
	for (const [icao, pattern] of STATION_RULE_PATTERNS) {
		if (pattern.test(text)) {
			matches.add(icao);
		}
	}
	for (const match of text.matchAll(CONTEXTUAL_US_ICAO_RE)) {
		const code = match[1];
		if (code && code !== "KCLI") {
			matches.add(code);
		}
	}
	for (const match of text.matchAll(CONTEXTUAL_CLI_CODE_RE)) {
		const iata = match[1];
		if (iata) {
			matches.add(`K${iata}`);
		}
	}
	if (matches.size !== 1) return null;
	return [...matches][0] ?? null;
}

export function formatStationLocalDateIso(
	utcMs: number,
	stationIcao: string,
): string | null {
	if (!Number.isFinite(utcMs)) return null;
	const timeZone = getVerifiedIcaoTimezone(stationIcao);
	if (!timeZone) return null;
	try {
		const fmt = new Intl.DateTimeFormat("en-CA", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		});
		const parts: Record<string, string> = {};
		for (const part of fmt.formatToParts(new Date(utcMs))) {
			if (part.type !== "literal") parts[part.type] = part.value;
		}
		if (!parts.year || !parts.month || !parts.day) return null;
		return `${parts.year}-${parts.month}-${parts.day}`;
	} catch {
		return null;
	}
}

export function parseKalshiEventLocalDateIso(args: {
	readonly eventTicker: string;
	readonly strikeDate?: string | null | undefined;
	readonly stationIcao: string;
}): string | null {
	const tickerMatch = KALSHI_EVENT_DATE_RE.exec(
		args.eventTicker.trim().toUpperCase(),
	);
	if (tickerMatch) {
		const yy = tickerMatch[1];
		const mon = tickerMatch[2];
		const dd = tickerMatch[3];
		const mm = mon ? MONTH_ABBR[mon] : undefined;
		if (yy && mm && dd) {
			return `20${yy}-${mm}-${dd}`;
		}
	}
	if (typeof args.strikeDate === "string" && args.strikeDate.trim()) {
		const ms = Date.parse(args.strikeDate.trim());
		if (Number.isFinite(ms)) {
			return formatStationLocalDateIso(ms, args.stationIcao);
		}
	}
	return null;
}

function parseFiniteNumber(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === "string" && raw.trim().length > 0) {
		const n = Number(raw.trim());
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

interface RawKalshiMarket {
	readonly rules_primary?: unknown;
	readonly strike_type?: unknown;
	readonly floor_strike?: unknown;
	readonly cap_strike?: unknown;
	readonly yes_bid_dollars?: unknown;
	readonly yes_ask_dollars?: unknown;
	readonly yes_bid?: unknown;
	readonly yes_ask?: unknown;
	readonly yes_sub_title?: unknown;
	readonly subtitle?: unknown;
	readonly title?: unknown;
}

interface RawKalshiEvent {
	readonly event_ticker?: unknown;
	readonly series_ticker?: unknown;
	readonly strike_date?: unknown;
	readonly rules_primary?: unknown;
	readonly markets?: unknown;
}

function parseKalshiMarketQuote(market: RawKalshiMarket): {
	readonly bid: number;
	readonly ask: number;
} | null {
	let bid = parseFiniteNumber(market.yes_bid_dollars);
	let ask = parseFiniteNumber(market.yes_ask_dollars);
	if (bid === null || ask === null) {
		const bidCents = parseFiniteNumber(market.yes_bid);
		const askCents = parseFiniteNumber(market.yes_ask);
		if (bidCents !== null && askCents !== null) {
			bid = bidCents / 100;
			ask = askCents / 100;
		}
	}
	if (bid === null || ask === null) return null;
	if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null;
	if (bid < 0 || ask > 1 || ask < bid) return null;
	if (ask - bid > KALSHI_WEATHER_MAX_BRACKET_SPREAD + EPS) return null;
	return { bid, ask };
}

function parseSubtitleBoundsF(rawText: string): {
	readonly lo: number | null;
	readonly hi: number | null;
} | null {
	const text = rawText.replace(/[−–—]/g, "-").trim();
	if (!text) return null;
	if (/°\s*C\b/i.test(text) && !/°\s*F\b/i.test(text)) return null;

	const between = SUBTITLE_BETWEEN_RE.exec(text);
	if (between) {
		const lo = Number(between[1]);
		const hi = Number(between[2]);
		if (Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi) {
			return { lo, hi };
		}
		return null;
	}
	const belowIncl = SUBTITLE_BELOW_INCL_RE.exec(text);
	if (belowIncl) {
		const hi = Number(belowIncl[1]);
		return Number.isFinite(hi) ? { lo: null, hi } : null;
	}
	const belowStrict = SUBTITLE_BELOW_STRICT_RE.exec(text);
	if (belowStrict) {
		const val = Number(belowStrict[1]);
		return Number.isFinite(val) ? { lo: null, hi: val - 1 } : null;
	}
	const aboveIncl = SUBTITLE_ABOVE_INCL_RE.exec(text);
	if (aboveIncl) {
		const lo = Number(aboveIncl[1]);
		return Number.isFinite(lo) ? { lo, hi: null } : null;
	}
	const aboveStrict = SUBTITLE_ABOVE_STRICT_RE.exec(text);
	if (aboveStrict) {
		const val = Number(aboveStrict[1]);
		return Number.isFinite(val) ? { lo: val + 1, hi: null } : null;
	}
	return null;
}

export function parseKalshiBracketBoundsF(market: RawKalshiMarket): {
	readonly lo: number | null;
	readonly hi: number | null;
} | null {
	const strikeType =
		typeof market.strike_type === "string"
			? market.strike_type.trim().toLowerCase()
			: "";
	const floor = parseFiniteNumber(market.floor_strike);
	const cap = parseFiniteNumber(market.cap_strike);

	if (
		strikeType === "between" &&
		floor !== null &&
		cap !== null &&
		cap >= floor
	) {
		return { lo: floor, hi: cap };
	}
	if (strikeType === "greater" && floor !== null) {
		return { lo: floor + 1, hi: null };
	}
	if (strikeType === "greater_or_equal" && floor !== null) {
		return { lo: floor, hi: null };
	}
	if (strikeType === "less" && cap !== null) {
		return { lo: null, hi: cap - 1 };
	}
	if (strikeType === "less_or_equal" && cap !== null) {
		return { lo: null, hi: cap };
	}

	const subtitleCandidates = [
		market.yes_sub_title,
		market.subtitle,
		market.title,
	];
	for (const candidate of subtitleCandidates) {
		if (typeof candidate !== "string") continue;
		const parsed = parseSubtitleBoundsF(candidate);
		if (parsed) return parsed;
	}
	return null;
}

function bracketKey(lo: number | null, hi: number | null): string {
	return `${lo === null ? "null" : lo}:${hi === null ? "null" : hi}`;
}

export interface ParsedKalshiEventsResult {
	readonly ladders: readonly KalshiWeatherLadderSnapshot[];
	readonly matchedEvents: number;
	readonly rejectedMismatchCount: number;
}

export function parseKalshiWeatherEventsResponse(args: {
	readonly body: unknown;
	readonly seriesTicker: string;
	readonly stationIcao: string;
	readonly temperatureMode: KalshiWeatherTemperatureMode;
	readonly receiptAtMs: number;
}): ParsedKalshiEventsResult {
	const expectedIcao = args.stationIcao.trim().toUpperCase();
	const events =
		args.body !== null &&
		typeof args.body === "object" &&
		Array.isArray((args.body as { events?: unknown }).events)
			? ((args.body as { events: unknown[] }).events as RawKalshiEvent[])
			: [];
	const ladders: KalshiWeatherLadderSnapshot[] = [];
	let rejectedMismatchCount = 0;

	for (const event of events) {
		if (!event || typeof event !== "object") continue;
		const eventTicker =
			typeof event.event_ticker === "string" ? event.event_ticker.trim() : "";
		if (!eventTicker) continue;

		const rawMarkets = Array.isArray(event.markets)
			? (event.markets as RawKalshiMarket[])
			: [];
		if (rawMarkets.length === 0) continue;

		const eventRulesPrimary =
			typeof event.rules_primary === "string" && event.rules_primary.trim()
				? event.rules_primary.trim()
				: null;
		if (eventRulesPrimary !== null) {
			const eventIcao = extractKalshiRulesPrimaryIcao(eventRulesPrimary);
			if (eventIcao === null || eventIcao !== expectedIcao) {
				rejectedMismatchCount += 1;
				continue;
			}
		}
		const firstMarketRules = rawMarkets.find(
			(m) => typeof m?.rules_primary === "string" && m.rules_primary.trim(),
		)?.rules_primary as string | undefined;
		const rulesText = firstMarketRules ?? eventRulesPrimary;
		const kIcao = extractKalshiRulesPrimaryIcao(rulesText);
		if (kIcao === null || kIcao !== expectedIcao) {
			rejectedMismatchCount += 1;
			continue;
		}

		// Verify individual markets with explicit rules_primary also agree.
		let marketRuleConflict = false;
		for (const market of rawMarkets) {
			if (
				market &&
				typeof market.rules_primary === "string" &&
				market.rules_primary.trim().length > 0
			) {
				const marketIcao = extractKalshiRulesPrimaryIcao(market.rules_primary);
				if (marketIcao === null || marketIcao !== expectedIcao) {
					marketRuleConflict = true;
					break;
				}
			}
		}
		if (marketRuleConflict) {
			rejectedMismatchCount += 1;
			continue;
		}

		const localDateIso = parseKalshiEventLocalDateIso({
			eventTicker,
			strikeDate:
				typeof event.strike_date === "string" ? event.strike_date : null,
			stationIcao: expectedIcao,
		});
		if (!localDateIso) {
			rejectedMismatchCount += 1;
			continue;
		}

		const seenBounds = new Set<string>();
		const brackets: KalshiWeatherBracket[] = [];
		let hasDuplicateBracket = false;
		for (const market of rawMarkets) {
			if (!market || typeof market !== "object") continue;
			const quote = parseKalshiMarketQuote(market);
			if (!quote) continue;
			const bounds = parseKalshiBracketBoundsF(market);
			if (!bounds) continue;
			const key = bracketKey(bounds.lo, bounds.hi);
			if (seenBounds.has(key)) {
				hasDuplicateBracket = true;
				break;
			}
			seenBounds.add(key);
			brackets.push({
				lo: bounds.lo,
				hi: bounds.hi,
				mid: (quote.bid + quote.ask) / 2,
				halfSpread: (quote.ask - quote.bid) / 2,
			});
		}

		if (hasDuplicateBracket) {
			rejectedMismatchCount += 1;
			continue;
		}
		if (brackets.length === 0) continue;
		brackets.sort((a, b) => {
			const aLo = a.lo ?? Number.NEGATIVE_INFINITY;
			const bLo = b.lo ?? Number.NEGATIVE_INFINITY;
			if (aLo !== bLo) return aLo - bLo;
			const aHi = a.hi ?? Number.POSITIVE_INFINITY;
			const bHi = b.hi ?? Number.POSITIVE_INFINITY;
			return aHi - bHi;
		});

		ladders.push({
			stationIcao: expectedIcao,
			temperatureMode: args.temperatureMode,
			localDateIso,
			unit: "F",
			seriesTicker: args.seriesTicker,
			eventTicker,
			brackets,
			observedAtMs: args.receiptAtMs,
			receiptAtMs: args.receiptAtMs,
		});
	}

	return {
		ladders,
		matchedEvents: ladders.length,
		rejectedMismatchCount,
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

export interface CreateKalshiWeatherFeedOptions {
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
	readonly stationIcao: string;
	readonly temperatureMode: KalshiWeatherTemperatureMode;
	readonly seriesTicker: string;
	readonly localDateIso: string;
	readonly onUpdate: (observedAtMs: number) => void;
}

interface SeriesCacheEntry {
	readonly stationIcao: string;
	readonly temperatureMode: KalshiWeatherTemperatureMode;
	readonly seriesTicker: string;
	readonly laddersByDate: Map<string, KalshiWeatherLadderSnapshot>;
	lastFetchedAtMs: number | null;
	backoffUntilMs: number;
	consecutive429s: number;
	consecutiveErrors: number;
	subs: Set<SubEntry>;
}

export function createKalshiWeatherFeed(
	opts: CreateKalshiWeatherFeedOptions,
): KalshiWeatherFeed {
	const fetchFn = opts.fetchFn ?? fetch;
	const baseUrl = (opts.baseUrl ?? DEFAULT_KALSHI_PUBLIC_BASE_URL).replace(
		/\/+$/,
		"",
	);
	const minSpacingMs = Math.max(
		KALSHI_WEATHER_MIN_REQUEST_SPACING_MS,
		opts.minSpacingMs ?? KALSHI_WEATHER_MIN_REQUEST_SPACING_MS,
	);
	const refreshTtlMs = opts.refreshTtlMs ?? KALSHI_WEATHER_REFRESH_TTL_MS;
	const maxResponseBytes = Math.min(
		KALSHI_WEATHER_MAX_RESPONSE_BYTES,
		Math.max(1, opts.maxResponseBytes ?? KALSHI_WEATHER_MAX_RESPONSE_BYTES),
	);
	const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
	const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
	const now = opts.now ?? Date.now;
	const sleepFn = opts.sleepFn ?? defaultSleep;

	const seriesMap = new Map<string, SeriesCacheEntry>();
	let closed = false;
	let loopTimer: ReturnType<typeof setTimeout> | null = null;
	let loopInFlight = false;
	let lastRequestStartMs: number | null = null;
	let hostBackoffUntilMs = 0;
	let rrCursor = 0;

	const clearScheduled = () => {
		if (loopTimer !== null) {
			clearTimeout(loopTimer);
			loopTimer = null;
		}
	};

	const scheduleNext = (delayMs: number) => {
		if (closed || seriesMap.size === 0) return;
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
		let rejectedMismatchCount = 0;

		try {
			const res = await fetchFn(url, {
				method: "GET",
				signal: controller.signal,
				headers: {
					accept: "application/json",
					"user-agent": "cogni-poly-weather-parity/1.0",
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
			const parsed = parseKalshiWeatherEventsResponse({
				body: parsedBody,
				seriesTicker: entry.seriesTicker,
				stationIcao: entry.stationIcao,
				temperatureMode: entry.temperatureMode,
				receiptAtMs,
			});
			matchedEvents = parsed.matchedEvents;
			rejectedMismatchCount = parsed.rejectedMismatchCount;
			entry.consecutive429s = 0;
			entry.consecutiveErrors = 0;
			entry.backoffUntilMs = 0;
			entry.lastFetchedAtMs = receiptAtMs;
			entry.laddersByDate.clear();
			for (const ladder of parsed.ladders) {
				entry.laddersByDate.set(ladder.localDateIso, ladder);
			}
			for (const sub of entry.subs) {
				if (entry.laddersByDate.has(sub.localDateIso)) {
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
				event: EVENT_NAMES.POLY_KALSHI_WEATHER_FEED,
				series_ticker: entry.seriesTicker,
				series_count: seriesMap.size,
				http_status: httpStatus,
				error_code: errorCode,
				r429,
				matched_events: matchedEvents,
				rejected_mismatch_count: rejectedMismatchCount,
				local_dates: [...entry.laddersByDate.keys()],
			};
			if (errorCode !== null) {
				opts.logger.warn(logFields, "kalshi weather public feed fetch failed");
			} else {
				opts.logger.info(logFields, "kalshi weather public feed refreshed");
			}
		}
	};

	const runLoop = async (): Promise<void> => {
		if (closed || loopInFlight || seriesMap.size === 0) return;
		loopInFlight = true;
		try {
			while (!closed && seriesMap.size > 0) {
				const entries = [...seriesMap.values()];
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

				if (lastRequestStartMs !== null) {
					const elapsed = now() - lastRequestStartMs;
					if (elapsed < minSpacingMs) {
						await sleepFn(minSpacingMs - elapsed);
						if (closed || seriesMap.size === 0) return;
					}
				}

				if (!seriesMap.has(target.seriesTicker) || target.subs.size === 0) {
					continue;
				}
				await fetchSeries(target);
			}
		} finally {
			loopInFlight = false;
			if (!closed && seriesMap.size > 0 && loopTimer === null) {
				scheduleNext(minSpacingMs);
			}
		}
	};

	return {
		subscribe(req, onUpdate) {
			const stationIcao = req.stationIcao.trim().toUpperCase();
			const seriesTicker = resolveKalshiSeriesTicker(
				stationIcao,
				req.temperatureMode,
			);
			const localDateIso = formatStationLocalDateIso(
				req.dayStartUtcMs + 6 * 3_600_000,
				stationIcao,
			);
			if (closed || !seriesTicker || !localDateIso) {
				if (!closed) {
					opts.logger.warn(
						{
							event: EVENT_NAMES.POLY_KALSHI_WEATHER_FEED,
							phase: "subscribe_rejected",
							station_icao: stationIcao,
							temperature_mode: req.temperatureMode,
							series_ticker: seriesTicker,
							local_date_iso: localDateIso,
						},
						"kalshi weather feed subscription skipped",
					);
				}
				return {
					localDateIso,
					seriesTicker,
					current: () => null,
					stop: () => {},
				};
			}

			let entry = seriesMap.get(seriesTicker);
			if (!entry) {
				entry = {
					stationIcao,
					temperatureMode: req.temperatureMode,
					seriesTicker,
					laddersByDate: new Map(),
					lastFetchedAtMs: null,
					backoffUntilMs: 0,
					consecutive429s: 0,
					consecutiveErrors: 0,
					subs: new Set(),
				};
				seriesMap.set(seriesTicker, entry);
			}

			const sub: SubEntry = {
				stationIcao,
				temperatureMode: req.temperatureMode,
				seriesTicker,
				localDateIso,
				onUpdate,
			};
			entry.subs.add(sub);
			if (!loopInFlight && loopTimer === null) {
				scheduleNext(0);
			}

			let subStopped = false;
			return {
				localDateIso,
				seriesTicker,
				current(): KalshiWeatherLadderSnapshot | null {
					if (subStopped || closed) return null;
					return entry?.laddersByDate.get(localDateIso) ?? null;
				},
				stop() {
					if (subStopped) return;
					subStopped = true;
					entry?.subs.delete(sub);
					if (entry && entry.subs.size === 0) {
						seriesMap.delete(seriesTicker);
						if (seriesMap.size === 0) {
							clearScheduled();
						}
					}
				},
			};
		},
		close() {
			if (closed) return;
			closed = true;
			clearScheduled();
			seriesMap.clear();
		},
	};
}
