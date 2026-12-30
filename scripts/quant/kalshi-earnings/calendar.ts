// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/calendar.ts
 * Purpose: Pure earnings-call calendar resolution, binary-only filtering, word normalization, topic-factor classification, and ethics screening for Kalshi earnings mention markets.
 * Scope: Pure helper module under scripts/quant/kalshi-earnings/; zero I/O, zero clocks, zero env reads.
 * Invariants:
 *   - BINARY_ONLY — scalar and unknown market_type contracts are excluded (GOOGL-25NOV04 defect).
 *   - VERIFIED_CLOCK — never uses raw min(close_time) as call start for historical or open markets; tags exact clockSource and isolates zombie past events.
 *   - CROSS_SECTOR_TOPICS — maps phrases to shared topic factors (tariff, china, inflation, ai, recession, layoff, crypto, guidance, macro, other).
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/edge3-spec-evaluation, https://poly.cognidao.org/knowledge/poly-category-edge-scorecard
 * @internal
 */

const MONTH_INDEX: Readonly<Record<string, number>> = Object.freeze({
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

const EVENT_TICKER_RE =
	/^KXEARNINGSMENTION([A-Z0-9]+)-(\d{2})([A-Z]{3})(\d{2})$/;

export const TOPIC_FACTORS = [
	"tariff",
	"china",
	"inflation",
	"ai",
	"recession",
	"layoff",
	"crypto",
	"guidance",
	"macro",
	"other",
] as const;

export type TopicFactor = (typeof TOPIC_FACTORS)[number];

export const CORRELATED_TOPIC_FACTORS = [
	"tariff",
	"china",
	"inflation",
	"ai",
	"recession",
	"layoff",
	"crypto",
	"guidance",
	"macro",
] as const;

export type CorrelatedTopicFactor = (typeof CORRELATED_TOPIC_FACTORS)[number];

const CORRELATED_TOPIC_SET: ReadonlySet<string> = new Set(
	CORRELATED_TOPIC_FACTORS,
);

export function isCorrelatedTopicFactor(
	factor: TopicFactor,
): factor is CorrelatedTopicFactor {
	return CORRELATED_TOPIC_SET.has(factor);
}

export type CallClockSource =
	| "sec_edgar_8k_release"
	| "kalshi_open_schedule"
	| "conservative_close_bound"
	| "zombie_past_event"
	| "unverified";

export interface ParsedMentionEventTicker {
	readonly eventTicker: string;
	readonly symbol: string;
	readonly year: number;
	readonly monthZeroBased: number;
	readonly day: number;
	readonly tickerDateUtcMs: number;
}

export interface MentionMarketTimingLike {
	readonly market_type?: string | null;
	readonly open_time?: string | null;
	readonly close_time?: string | null;
	readonly expected_expiration_time?: string | null;
	readonly occurrence_datetime?: string | null;
	readonly settlement_ts?: string | null;
}

export interface EdgarFilingStamp {
	readonly form: string;
	readonly acceptanceMs: number;
	readonly items: readonly string[];
	readonly accessionNumber?: string;
}

export interface ResolvedCallClock {
	readonly eventTicker: string;
	readonly symbol: string;
	readonly callStartMs: number | null;
	readonly tickerDateUtcMs: number | null;
	readonly edgarReleaseMs: number | null;
	readonly clockSource: CallClockSource;
	readonly isZombie: boolean;
	readonly minCloseMs: number | null;
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export function parseIsoMs(raw: string | null | undefined): number | null {
	if (typeof raw !== "string" || raw.trim().length === 0) return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : null;
}

const DAYS_PER_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isValidCalendarDate(
	year: number,
	monthZeroBased: number,
	day: number,
): boolean {
	if (monthZeroBased < 0 || monthZeroBased > 11 || day < 1) return false;
	const maxDay =
		monthZeroBased === 1 && isLeapYear(year)
			? 29
			: (DAYS_PER_MONTH[monthZeroBased] ?? 0);
	return day <= maxDay;
}

export function parseMentionEventTicker(
	eventTicker: string,
): ParsedMentionEventTicker | null {
	const cleaned = eventTicker.trim().toUpperCase();
	const match = EVENT_TICKER_RE.exec(cleaned);
	if (!match) return null;
	const symbol = match[1];
	const yearTwo = Number(match[2]);
	const monCode = match[3];
	const day = Number(match[4]);
	if (!symbol || !monCode || !Number.isInteger(yearTwo)) return null;
	const monthZeroBased = MONTH_INDEX[monCode];
	if (monthZeroBased === undefined) return null;
	const year = 2000 + yearTwo;
	if (!isValidCalendarDate(year, monthZeroBased, day)) return null;
	const tickerDateUtcMs = Date.UTC(year, monthZeroBased, day, 0, 0, 0);
	return {
		eventTicker: cleaned,
		symbol,
		year,
		monthZeroBased,
		day,
		tickerDateUtcMs,
	};
}

/** Strict binary market check — excludes scalar markets such as GOOGL-25NOV04. */
export function isBinaryMentionMarket(market: {
	readonly market_type?: string | null;
}): boolean {
	return market.market_type === "binary";
}

function findMatchingEarningsFiling(
	filings: readonly EdgarFilingStamp[] | undefined,
	anchorStartMs: number,
	anchorEndMs: number,
): EdgarFilingStamp | null {
	if (!filings || filings.length === 0) return null;
	const candidates = filings.filter((f) => {
		if (!Number.isFinite(f.acceptanceMs)) return false;
		if (f.acceptanceMs < anchorStartMs || f.acceptanceMs > anchorEndMs) {
			return false;
		}
		const form = f.form.toUpperCase();
		if (form === "6-K" || form === "6-K/A") return true;
		if (form !== "8-K" && form !== "8-K/A") return false;
		return f.items.some((item) => item.trim().startsWith("2.02"));
	});
	if (candidates.length === 0) return null;
	// Prefer exact Item 2.02 8-K, then earliest release inside the call window.
	candidates.sort((a, b) => {
		const aIs202 = a.items.some((i) => i.trim().startsWith("2.02")) ? 0 : 1;
		const bIs202 = b.items.some((i) => i.trim().startsWith("2.02")) ? 0 : 1;
		if (aIs202 !== bIs202) return aIs202 - bIs202;
		return a.acceptanceMs - b.acceptanceMs;
	});
	return candidates[0] ?? null;
}

/**
 * Resolve a strictly non-leaking call-start timestamp for either an open upcoming
 * event or a historical settled event. Never treats raw min(close_time) as an
 * unbiased historical call-start time.
 */
export function resolveVerifiedCallClock(args: {
	readonly eventTicker: string;
	readonly mode: "open" | "historical";
	readonly markets: readonly MentionMarketTimingLike[];
	readonly nowMs: number;
	readonly edgarFilings?: readonly EdgarFilingStamp[];
}): ResolvedCallClock {
	const parsed = parseMentionEventTicker(args.eventTicker);
	const closeTimes = args.markets
		.map((m) => parseIsoMs(m.close_time))
		.filter((v): v is number => v !== null);
	const expTimes = args.markets
		.map((m) => parseIsoMs(m.expected_expiration_time))
		.filter((v): v is number => v !== null);
	const occTimes = args.markets
		.map((m) => parseIsoMs(m.occurrence_datetime))
		.filter((v): v is number => v !== null);

	const minCloseMs = closeTimes.length > 0 ? Math.min(...closeTimes) : null;
	const minExpMs = expTimes.length > 0 ? Math.min(...expTimes) : null;
	const minOccMs = occTimes.length > 0 ? Math.min(...occTimes) : null;

	if (!parsed) {
		return {
			eventTicker: args.eventTicker.trim().toUpperCase(),
			symbol: "",
			callStartMs: null,
			tickerDateUtcMs: null,
			edgarReleaseMs: null,
			clockSource: "unverified",
			isZombie: false,
			minCloseMs,
		};
	}

	if (args.mode === "open") {
		const isZombie = parsed.tickerDateUtcMs + MS_PER_DAY < args.nowMs;
		if (isZombie) {
			return {
				eventTicker: parsed.eventTicker,
				symbol: parsed.symbol,
				callStartMs: null,
				tickerDateUtcMs: parsed.tickerDateUtcMs,
				edgarReleaseMs: null,
				clockSource: "zombie_past_event",
				isZombie: true,
				minCloseMs,
			};
		}

		// Kalshi sets open close_time to call_date + ~3 months carrying the scheduled UTC call time-of-day.
		let callTimeOfDayMs = 14 * MS_PER_HOUR;
		if (minCloseMs !== null) {
			const mod = minCloseMs % MS_PER_DAY;
			callTimeOfDayMs = mod < 0 ? mod + MS_PER_DAY : mod;
		}
		let scheduledMs = parsed.tickerDateUtcMs + callTimeOfDayMs;

		// If expected_expiration_time sits on the same UTC date as the ticker, keep callStart <= exp - 6h.
		if (minExpMs !== null) {
			const expSameDayDiff = Math.abs(minExpMs - parsed.tickerDateUtcMs);
			if (expSameDayDiff < MS_PER_DAY) {
				scheduledMs = Math.min(scheduledMs, minExpMs - 6 * MS_PER_HOUR);
			}
		}

		const edgarMatch = findMatchingEarningsFiling(
			args.edgarFilings,
			parsed.tickerDateUtcMs - 2 * MS_PER_DAY,
			args.nowMs,
		);

		return {
			eventTicker: parsed.eventTicker,
			symbol: parsed.symbol,
			callStartMs: scheduledMs,
			tickerDateUtcMs: parsed.tickerDateUtcMs,
			edgarReleaseMs: edgarMatch ? edgarMatch.acceptanceMs : null,
			clockSource: edgarMatch ? "sec_edgar_8k_release" : "kalshi_open_schedule",
			isZombie: false,
			minCloseMs,
		};
	}

	// Historical mode: anchor strictly to pre-call SEC EDGAR Item 2.02 8-K / 6-K release timestamp.
	const searchStartMs = parsed.tickerDateUtcMs - 10 * MS_PER_DAY;
	const searchEndMs =
		minCloseMs !== null
			? minCloseMs + MS_PER_DAY
			: parsed.tickerDateUtcMs + 14 * MS_PER_DAY;
	const edgarMatch = findMatchingEarningsFiling(
		args.edgarFilings,
		searchStartMs,
		searchEndMs,
	);
	if (edgarMatch !== null) {
		const releaseMs = edgarMatch.acceptanceMs;
		let callStartMs = releaseMs;
		if (minCloseMs !== null) {
			if (minCloseMs > releaseMs + 45 * 60_000) {
				callStartMs = Math.min(
					releaseMs + 90 * 60_000,
					minCloseMs - 30 * 60_000,
				);
			} else if (minCloseMs > releaseMs + 10 * 60_000) {
				callStartMs = Math.min(
					releaseMs + 30 * 60_000,
					minCloseMs - 5 * 60_000,
				);
			} else {
				callStartMs = Math.min(releaseMs, minCloseMs - 15 * 60_000);
			}
		}
		return {
			eventTicker: parsed.eventTicker,
			symbol: parsed.symbol,
			callStartMs,
			tickerDateUtcMs: parsed.tickerDateUtcMs,
			edgarReleaseMs: releaseMs,
			clockSource: "sec_edgar_8k_release",
			isZombie: false,
			minCloseMs,
		};
	}

	// Conservative pre-call cutoff when no verified 8-K/6-K match exists:
	// early-close YES prints happen mid-call, so subtract 4h from min(close_time)
	// and 2h from min(occurrence_datetime) (never raw min(close_time)).
	const bounds: number[] = [];
	if (minCloseMs !== null) bounds.push(minCloseMs - 4 * MS_PER_HOUR);
	if (minOccMs !== null && minOccMs <= (minCloseMs ?? minOccMs) + MS_PER_DAY) {
		bounds.push(minOccMs - 2 * MS_PER_HOUR);
	}
	if (bounds.length === 0) {
		return {
			eventTicker: parsed.eventTicker,
			symbol: parsed.symbol,
			callStartMs: null,
			tickerDateUtcMs: parsed.tickerDateUtcMs,
			edgarReleaseMs: null,
			clockSource: "unverified",
			isZombie: false,
			minCloseMs,
		};
	}
	return {
		eventTicker: parsed.eventTicker,
		symbol: parsed.symbol,
		callStartMs: Math.min(...bounds),
		tickerDateUtcMs: parsed.tickerDateUtcMs,
		edgarReleaseMs: null,
		clockSource: "conservative_close_bound",
		isZombie: false,
		minCloseMs,
	};
}

export function normalizeMentionWord(raw: string | null | undefined): string {
	if (typeof raw !== "string") return "";
	return raw
		.toLowerCase()
		.replace(/[’']/g, "")
		.replace(/[^a-z0-9+/&\s-]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function classifyTopicFactor(rawWord: string): TopicFactor {
	const w = normalizeMentionWord(rawWord);
	if (/\b(tariff|tariffs|duty|duties|trade war|section 301)\b/.test(w)) {
		return "tariff";
	}
	if (/\b(china|chinese|beijing|taiwan|export control)\b/.test(w)) {
		return "china";
	}
	if (/\b(inflation|cpi|stagflation|price hike|pricing power)\b/.test(w)) {
		return "inflation";
	}
	if (
		/\b(ai|artificial intelligence|agentic|copilot|llm|gpu|blackwell|rubin|inference|gemini|claude|openai)\b/.test(
			w,
		)
	) {
		return "ai";
	}
	if (/\b(recession|downturn|slowdown|hard landing|soft landing)\b/.test(w)) {
		return "recession";
	}
	if (
		/\b(layoff|layoffs|workforce reduction|restructur|severance|headcount)\b/.test(
			w,
		)
	) {
		return "layoff";
	}
	if (
		/\b(crypto|bitcoin|btc|blockchain|stablecoin|ethereum|tokeniz)\b/.test(w)
	) {
		return "crypto";
	}
	if (/\b(guidance|outlook|forecast|headwind|tailwind|margin)\b/.test(w)) {
		return "guidance";
	}
	if (
		/\b(fed|federal reserve|rate cut|interest rate|gdp|macro|geopolit|election|shutdown)\b/.test(
			w,
		)
	) {
		return "macro";
	}
	return "other";
}

const ETHICS_BLOCK_RE =
	/\b(war|invasion|assassination|missile|airstrike|terror|casualt|nuclear|sanction|hostage|coup)\b/i;

/** Screen ethics-blocked geopolitics/violence phrasing per poly-category-edge-scorecard. */
export function isEthicsBlockedMention(
	eventTitle: string,
	rulesPrimary: string,
	word: string,
): boolean {
	return (
		ETHICS_BLOCK_RE.test(word) ||
		ETHICS_BLOCK_RE.test(eventTitle) ||
		ETHICS_BLOCK_RE.test(rulesPrimary)
	);
}
