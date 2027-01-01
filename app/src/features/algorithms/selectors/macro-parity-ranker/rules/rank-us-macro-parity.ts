// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/macro-parity-ranker/rules/rank-us-macro-parity`
 * Purpose: Pure, deterministic selector (`macro-parity-ranker/v1`) ordering
 *   complete Polymarket US macro bracket snapshots for `poly.macro-parity`.
 *   Admits strictly the 7 verified BLS/BEA series (`KXCPIYOY`, `KXCPI`,
 *   `KXCPICOREYOY`, `KXCPICORE`, `KXPAYROLLS`, `KXPCECORE`, `KXU3`) with exact
 *   `0.1%` integer-tenths brackets for percent series and exact integer-1000
 *   jobs brackets for `KXPAYROLLS`; hard-rejects `KXGDP`/GDP, `KXFED`/FOMC,
 *   foreign/non-NFP topics, ethics-banned keywords, unparseable brackets, and
 *   `closeDeltaHours` exceeding `maxCloseDeltaHours` (default `48h`).
 * Scope: Pure. Zero I/O, zero imports, zero clocks, zero randomness.
 * Invariants:
 *   - DETERMINISTIC — identical input yields identical output bytes in any
 *     input order (canonical dedup, tie-break `liquidityUsd DESC`, then
 *     `hoursToClose ASC`, then `conditionId ASC`).
 *   - COMPLETE_SCAN — incomplete snapshots (`scanComplete !== true`) admit zero
 *     new markets and emit empty `paper`, keeping held sessions only.
 *   - HELD_PRESERVATION — held markets bypass non-held admission gates, stay in
 *     `ranked` and `keep`, and count toward `maxMarketsPerEvent` when set.
 *   - UNKNOWN_REFUSES — missing/malformed required facts refuse non-held entry
 *     with an explicit named exclusion reason.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5078
 * @public
 */

export const MACRO_PARITY_RANKER_VERSION = "macro-parity-ranker/v1";

/** Sorted allowlist of the 7 verified BLS/BEA US macro series. */
export const DEFAULT_MACRO_PARITY_ALLOWED_SERIES: readonly string[] =
	Object.freeze([
		"KXCPI",
		"KXCPICORE",
		"KXCPICOREYOY",
		"KXCPIYOY",
		"KXPAYROLLS",
		"KXPCECORE",
		"KXU3",
	]);

/** Explicitly blocked macro series (`KXGDP` boundary flips, `KXFED`/FOMC). */
export const DEFAULT_MACRO_PARITY_BLOCKED_SERIES: readonly string[] =
	Object.freeze(["KXFED", "KXGDP"]);

export type MacroBracketOp = "eq" | "between" | "le" | "lt" | "ge" | "gt";

export interface ParsedMacroBracket {
	readonly op: MacroBracketOp;
	readonly lo10: number;
	readonly hi10: number | null;
	readonly neededK10: readonly number[];
	readonly unit?: "tenths" | "jobs" | undefined;
}

export type MacroParityExclusionReason =
	| "missing_field"
	| "closed"
	| "not_accepting_orders"
	| "uma_disputed"
	| "ethics_banned"
	| "blocked_series"
	| "unverified_series"
	| "unparseable_bracket"
	| "release_schedule_mismatch"
	| "inside_release_freeze"
	| "wide_spread"
	| "max_markets_per_event";

export type MacroParityExclusionCounts = Readonly<
	Record<MacroParityExclusionReason, number>
>;

export interface MacroParityCandidateInput {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly eventTitle?: string | null | undefined;
	readonly seriesTicker: string;
	readonly bracketLabel: string;
	readonly question?: string | null | undefined;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly closed: boolean | null;
	readonly acceptingOrders: boolean | null;
	readonly umaDisputed?: boolean | null | undefined;
	readonly pendingReview?: boolean | null | undefined;
	readonly polyCloseUtcMs: number;
	readonly kalshiCloseUtcMs: number | null;
	readonly liquidityUsd?: number | null | undefined;
	readonly spreadCents?: number | null | undefined;
}

export interface MacroParityHeldMarket {
	readonly conditionId: string;
}

export interface MacroParityRankerConfig {
	readonly allowedSeries: readonly string[];
	readonly blockedSeries: readonly string[];
	readonly maxCloseDeltaHours: number;
	readonly minLeadTimeSec: number;
	readonly maxSpreadCents: number;
	readonly maxMarketsPerEvent: number | null;
}

export const MACRO_PARITY_RANKER_CONFIG: MacroParityRankerConfig =
	Object.freeze({
		allowedSeries: DEFAULT_MACRO_PARITY_ALLOWED_SERIES,
		blockedSeries: DEFAULT_MACRO_PARITY_BLOCKED_SERIES,
		maxCloseDeltaHours: 48,
		minLeadTimeSec: 3_600,
		maxSpreadCents: 18,
		maxMarketsPerEvent: null,
	});

export interface MacroParityRankRequest {
	readonly markets: readonly MacroParityCandidateInput[];
	readonly held: readonly MacroParityHeldMarket[];
	readonly nowMs: number;
	readonly scanComplete: boolean;
	readonly liveSlots: number;
	readonly paperSlots: number;
}

export interface MacroParityRankedMarket {
	readonly conditionId: string;
	readonly rank: number;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly seriesTicker: string;
	readonly bracketLabel: string;
	readonly parsedBracket: ParsedMacroBracket | null;
	readonly closeDeltaHours: number | null;
	readonly hoursToClose: number | null;
	readonly held: boolean;
}

export interface MacroParityKeepEntry {
	readonly conditionId: string;
	readonly rank: number | null;
}

export interface MacroParityRankResult {
	readonly version: string;
	readonly scanComplete: boolean;
	readonly ranked: readonly MacroParityRankedMarket[];
	readonly keep: readonly MacroParityKeepEntry[];
	readonly admit: readonly string[];
	readonly live: readonly string[];
	readonly paper: readonly string[];
	readonly excludedByReason: MacroParityExclusionCounts;
}

const EPS = 1e-9;

const BLOCKED_MACRO_TOPIC_RE =
	/\b(?:kxgdp|gdp|kxfed|fed|fomc|federal\s+reserve|rate\s+cuts?|rate\s+hikes?)\b/i;

const FOREIGN_OR_NON_NFP_TOPIC_RE =
	/\b(?:canada|canadian|uk|britain|british|euro|eurozone|europe|european|germany|german|france|french|italy|italian|spain|spanish|netherlands|dutch|switzerland|swiss|sweden|swedish|norway|norwegian|poland|polish|china|chinese|japan|japanese|south\s+korea|korea|korean|india|indian|indonesia|indonesian|australia|australian|new\s+zealand|argentina|argentinian|argentine|brazil|brazilian|mexico|mexican|south\s+africa|south\s+african|colombia|colombian|chile|chilean|peru|peruvian|turkey|turkish|russia|russian|saudi|uae|israel|israeli|nigeria|nigerian|egypt|egyptian|singapore|singaporean|taiwan|taiwanese|greece|greek|romania|romanian|denmark|danish|ireland|irish|hong\s+kong|vietnam|vietnamese|thailand|thai|philippines|philippine|filipino|malaysia|malaysian|pakistan|pakistani|ukraine|ukrainian|venezuela|venezuelan|jolts|recession|trump|up[\s/-]*down)\b|(?:^|[^a-z0-9])u\.k\.(?![a-z0-9])|(?:^|[^a-z0-9])(?:non|ex)[\s-]*(?:u\.?s\.?a?\.?|usa|united\s+states)(?![a-z0-9])/i;

const MOM_SERIES: ReadonlySet<string> = new Set([
	"KXCPI",
	"KXCPICORE",
	"KXPCECORE",
]);
const YOY_SERIES: ReadonlySet<string> = new Set(["KXCPIYOY", "KXCPICOREYOY"]);
const YOY_TOPIC_RE =
	/\b(?:yoy|y\/y|annual|year[\s-]+over[\s-]+year|12[\s-]+month)\b/i;
const MOM_TOPIC_RE =
	/\b(?:mom|m\/m|monthly|month[\s-]+over[\s-]+month|1[\s-]+month)\b/i;

const PAYROLLS_UNEMPLOYMENT_RE = /\bunemployment\b/i;

const ETHICS_BANNED_RE =
	/\b(?:war|military|strike|ceasefire|invasion|assassination|death|terrorism|nuclear|blockade|airspace|khamenei|conflict)\b|(?:regime[\s_-]+fall|regime[\s_-]+change|putin[\s_-]+out|xi[\s_-]+jinping)/i;

const RANGE_BETWEEN_RE =
	/between\s+\(?(-?\d+(?:\.\d+)?)(?:\s*%\s*\)?|\)?\s*%?)\s+and\s+\(?(-?\d+(?:\.\d+)?)(?:\s*%\s*\)?|\)?\s*%)/i;
const RANGE_TO_RE =
	/\(?(-?\d+(?:\.\d+)?)(?:\s*%\s*\)?|\)?\s*%?)\s*(?:to|\s-\s|-)\s*\(?(-?\d+(?:\.\d+)?)(?:\s*%\s*\)?|\)?\s*%)/i;

const LE_SYM_RE = /(?:<=|≤)\s*\(?(-?\d+(?:\.\d+)?)\)?\s*%/i;
const LE_WORD_RE =
	/\(?(-?\d+(?:\.\d+)?)\)?\s*%\s*(?:or less|or lower|or below)/i;
const LE_MOST_RE = /(?:at most)\s+\(?(-?\d+(?:\.\d+)?)\)?\s*%/i;

const LT_RE =
	/(?:<|less than|below|under|lower than)\s*\(?(-?\d+(?:\.\d+)?)\)?\s*%/i;

const GE_SYM_RE = /(?:>=|≥)\s*\(?(-?\d+(?:\.\d+)?)\)?\s*%/i;
const GE_WORD_RE =
	/\(?(-?\d+(?:\.\d+)?)\)?\s*%\s*(?:or more|or higher|or above|\+)/i;
const GE_LEAST_RE = /(?:at least)\s+\(?(-?\d+(?:\.\d+)?)\)?\s*%/i;

const GT_RE =
	/(?:>|more than|above|over|higher than|greater than)\s*\(?(-?\d+(?:\.\d+)?)\)?\s*%/i;

const EQ_EXACT_RE = /^(?:exactly\s+|=\s*)?(-?\d+(?:\.\d+)?)\s*%$/i;
const EQ_DEC_RE = /decrease\s+by\s+(\d+(?:\.\d+)?)\s*%/i;
const EQ_INC_RE = /(?:increase\s+by|be)\s+(-?\d+(?:\.\d+)?)\s*%/i;

// Strict KXPAYROLLS jobs-value token: explicit "k" suffix, bare >=4-digit
// integer, or exact 0. Rejects ambiguous 1..3-digit non-zero numbers like
// "100-125" and rejects percent-suffixed tokens.
const JOBS_NUM_SRC =
	"(?:[+-]?\\d+(?:\\.\\d+)?\\s*k|[-+]?\\d{4,}|[+-]?0)(?!\\d|\\.\\d|\\s*%|[a-z])";
const JOBS_LEFT = "(?:^|\\s)";
const JOBS_RIGHT = "(?=\\s|$|[?.!,])";
const JOBS_NO_TRAILING_BOUND = "(?!\\s+(?:or\\b))";
const PRECEDED_BY_RANGE_RE = /\b(?:to|and)\s*$/i;
const JOBS_RANGE_BETWEEN_RE = new RegExp(
	`${JOBS_LEFT}between\\s+\\(?(${JOBS_NUM_SRC})\\)?\\s+and\\s+\\(?(${JOBS_NUM_SRC})\\)?${JOBS_NO_TRAILING_BOUND}${JOBS_RIGHT}`,
	"i",
);
const JOBS_RANGE_TO_RE = new RegExp(
	`${JOBS_LEFT}\\(?(${JOBS_NUM_SRC})\\)?\\s*(?:to|\\s-\\s|-)\\s*\\(?(${JOBS_NUM_SRC})\\)?${JOBS_NO_TRAILING_BOUND}${JOBS_RIGHT}`,
	"i",
);
const JOBS_LE_SYM_RE = new RegExp(
	`${JOBS_LEFT}(?:<=|≤)\\s*\\(?(${JOBS_NUM_SRC})\\)?${JOBS_RIGHT}`,
	"i",
);
const JOBS_LE_WORD_RE = new RegExp(
	`${JOBS_LEFT}\\(?(${JOBS_NUM_SRC})\\)?\\s*(?:or less|or lower|or below|or fewer)${JOBS_RIGHT}`,
	"i",
);
const JOBS_LE_MOST_RE = new RegExp(
	`${JOBS_LEFT}at most\\s+\\(?(${JOBS_NUM_SRC})\\)?${JOBS_RIGHT}`,
	"i",
);
const JOBS_LT_RE = new RegExp(
	`${JOBS_LEFT}(?:<|less than|below|under|lower than)\\s*\\(?(${JOBS_NUM_SRC})\\)?${JOBS_RIGHT}`,
	"i",
);
const JOBS_GE_SYM_RE = new RegExp(
	`${JOBS_LEFT}(?:>=|≥)\\s*\\(?(${JOBS_NUM_SRC})\\)?${JOBS_RIGHT}`,
	"i",
);
const JOBS_GE_WORD_RE = new RegExp(
	`${JOBS_LEFT}\\(?(${JOBS_NUM_SRC})\\)?\\s*(?:or more|or higher|or above|\\+)${JOBS_RIGHT}`,
	"i",
);
const JOBS_GE_LEAST_RE = new RegExp(
	`${JOBS_LEFT}at least\\s+\\(?(${JOBS_NUM_SRC})\\)?${JOBS_RIGHT}`,
	"i",
);
const JOBS_GT_RE = new RegExp(
	`${JOBS_LEFT}(?:>|more than|above|over|higher than|greater than)\\s*\\(?(${JOBS_NUM_SRC})\\)?${JOBS_RIGHT}`,
	"i",
);

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function round4(value: number): number {
	if (!Number.isFinite(value)) return 0;
	const rounded = Math.round(value * 10_000) / 10_000;
	return rounded === 0 ? 0 : rounded;
}

function finiteNonNegSlots(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function isValidTickSize(tickSize: number | null): boolean {
	if (
		typeof tickSize !== "number" ||
		!Number.isFinite(tickSize) ||
		tickSize <= 0 ||
		tickSize > 0.1
	) {
		return false;
	}
	const scale = Math.round(1 / tickSize);
	if (!Number.isInteger(scale) || scale <= 0) return false;
	return Math.abs(scale * tickSize - 1) <= 1e-6;
}

function toExactTenths(raw: string): number | null {
	const value = Number(raw);
	if (!Number.isFinite(value)) return null;
	const scaled = value * 10;
	const rounded = Math.round(scaled);
	if (!Number.isFinite(rounded) || Math.abs(scaled - rounded) > 1e-6) {
		return null;
	}
	return rounded === 0 ? 0 : rounded;
}

function cleanBracketText(raw: string): string {
	return raw
		.replace(/\u2212/g, "-")
		.replace(/[–—]/g, " to ")
		.replace(/\s+/g, " ")
		.trim();
}

function isValidRangeToMatch(match: RegExpExecArray | null): boolean {
	if (match?.[1] === undefined || match?.[2] === undefined) return false;
	const left = Number(match[1]);
	const right = Number(match[2]);
	if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
	if (left >= 1900 || right >= 1900) return false;
	if (Math.abs(left) > 100 || Math.abs(right) > 100) return false;
	return true;
}

function parseSingleBracketText(raw: string): ParsedMacroBracket | null {
	const text = cleanBracketText(raw);
	if (!text) return null;

	const rangeBetween = RANGE_BETWEEN_RE.exec(text);
	const rangeTo = RANGE_TO_RE.exec(text);
	const rangeMatch =
		rangeBetween ?? (isValidRangeToMatch(rangeTo) ? rangeTo : null);
	if (rangeMatch?.[1] !== undefined && rangeMatch[2] !== undefined) {
		const rawLo = Number(rangeMatch[1]);
		const rawHi = Number(rangeMatch[2]);
		if (
			!Number.isFinite(rawLo) ||
			!Number.isFinite(rawHi) ||
			rawLo >= 1900 ||
			rawHi >= 1900 ||
			Math.abs(rawLo) > 100 ||
			Math.abs(rawHi) > 100
		) {
			return null;
		}
		let lo = toExactTenths(rangeMatch[1]);
		let hi = toExactTenths(rangeMatch[2]);
		if (lo === null || hi === null || lo === hi) return null;
		if (lo > hi) {
			const tmp = lo;
			lo = hi;
			hi = tmp;
		}
		return { op: "between", lo10: lo, hi10: hi, neededK10: [lo - 1, hi] };
	}

	const leMatch =
		LE_SYM_RE.exec(text) ?? LE_WORD_RE.exec(text) ?? LE_MOST_RE.exec(text);
	if (leMatch?.[1] !== undefined) {
		const a = toExactTenths(leMatch[1]);
		return a === null
			? null
			: { op: "le", lo10: a, hi10: null, neededK10: [a] };
	}

	const ltMatch = LT_RE.exec(text);
	if (ltMatch?.[1] !== undefined) {
		const a = toExactTenths(ltMatch[1]);
		return a === null
			? null
			: { op: "lt", lo10: a, hi10: null, neededK10: [a - 1] };
	}

	const geMatch =
		GE_SYM_RE.exec(text) ?? GE_WORD_RE.exec(text) ?? GE_LEAST_RE.exec(text);
	if (geMatch?.[1] !== undefined) {
		const a = toExactTenths(geMatch[1]);
		return a === null
			? null
			: { op: "ge", lo10: a, hi10: null, neededK10: [a - 1] };
	}

	const gtMatch = GT_RE.exec(text);
	if (gtMatch?.[1] !== undefined) {
		const a = toExactTenths(gtMatch[1]);
		return a === null
			? null
			: { op: "gt", lo10: a, hi10: null, neededK10: [a] };
	}

	const eqExactMatch = EQ_EXACT_RE.exec(text);
	if (eqExactMatch?.[1] !== undefined) {
		const a = toExactTenths(eqExactMatch[1]);
		return a === null
			? null
			: { op: "eq", lo10: a, hi10: a, neededK10: [a - 1, a] };
	}

	const eqDecMatch = EQ_DEC_RE.exec(text);
	if (eqDecMatch?.[1] !== undefined) {
		const a = toExactTenths(`-${eqDecMatch[1]}`);
		return a === null
			? null
			: { op: "eq", lo10: a, hi10: a, neededK10: [a - 1, a] };
	}

	const eqIncMatch = EQ_INC_RE.exec(text);
	if (eqIncMatch?.[1] !== undefined) {
		const a = toExactTenths(eqIncMatch[1]);
		return a === null
			? null
			: { op: "eq", lo10: a, hi10: a, neededK10: [a - 1, a] };
	}

	return null;
}

function toExactJobs(raw: string): number | null {
	const cleaned = raw.trim().toLowerCase().replace(/\s+/g, "");
	let value: number;
	if (cleaned.endsWith("k")) {
		const numStr = cleaned.slice(0, -1);
		if (!/^[+-]?\d+(?:\.\d+)?$/.test(numStr)) return null;
		const num = Number(numStr);
		if (!Number.isFinite(num)) return null;
		const scaled = num * 1000;
		const rounded = Math.round(scaled);
		if (!Number.isFinite(rounded) || Math.abs(scaled - rounded) > 1e-6) {
			return null;
		}
		value = rounded;
	} else {
		if (!/^[+-]?(?:0|\d{4,})$/.test(cleaned)) return null;
		value = Number(cleaned);
	}
	if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
	if (Math.abs(value) % 1000 !== 0) return null;
	return value === 0 ? 0 : value;
}

/**
 * Strictly parses a `KXPAYROLLS` bracket label into exact integer-1000 jobs
 * coordinates (`unit: "jobs"`). Rejects `op === "eq"`, ambiguous bare numbers
 * (e.g. `"100-125"`), non-1000 multiples, and `hi <= lo`.
 */
function parseJobsBracket(raw: string): ParsedMacroBracket | null {
	const text = cleanBracketText(raw.replace(/,/g, ""));
	if (!text) return null;

	const rangeMatch =
		JOBS_RANGE_BETWEEN_RE.exec(text) ?? JOBS_RANGE_TO_RE.exec(text);
	if (rangeMatch?.[1] !== undefined && rangeMatch?.[2] !== undefined) {
		const lo = toExactJobs(rangeMatch[1]);
		const hi = toExactJobs(rangeMatch[2]);
		if (lo === null || hi === null || !(hi > lo)) return null;
		return {
			op: "between",
			lo10: lo,
			hi10: hi,
			unit: "jobs",
			neededK10: [lo, hi],
		};
	}

	const leMatch =
		JOBS_LE_SYM_RE.exec(text) ??
		JOBS_LE_WORD_RE.exec(text) ??
		JOBS_LE_MOST_RE.exec(text);
	if (leMatch?.[1] !== undefined) {
		if (PRECEDED_BY_RANGE_RE.test(text.slice(0, leMatch.index))) return null;
		const a = toExactJobs(leMatch[1]);
		return a === null
			? null
			: { op: "le", lo10: a, hi10: null, unit: "jobs", neededK10: [a] };
	}

	const ltMatch = JOBS_LT_RE.exec(text);
	if (ltMatch?.[1] !== undefined) {
		if (PRECEDED_BY_RANGE_RE.test(text.slice(0, ltMatch.index))) return null;
		const a = toExactJobs(ltMatch[1]);
		return a === null
			? null
			: { op: "lt", lo10: a, hi10: null, unit: "jobs", neededK10: [a] };
	}

	const geMatch =
		JOBS_GE_SYM_RE.exec(text) ??
		JOBS_GE_WORD_RE.exec(text) ??
		JOBS_GE_LEAST_RE.exec(text);
	if (geMatch?.[1] !== undefined) {
		if (PRECEDED_BY_RANGE_RE.test(text.slice(0, geMatch.index))) return null;
		const a = toExactJobs(geMatch[1]);
		return a === null
			? null
			: { op: "ge", lo10: a, hi10: null, unit: "jobs", neededK10: [a] };
	}

	const gtMatch = JOBS_GT_RE.exec(text);
	if (gtMatch?.[1] !== undefined) {
		if (PRECEDED_BY_RANGE_RE.test(text.slice(0, gtMatch.index))) return null;
		const a = toExactJobs(gtMatch[1]);
		return a === null
			? null
			: { op: "gt", lo10: a, hi10: null, unit: "jobs", neededK10: [a] };
	}

	return null;
}

/**
 * Parses a Polymarket US macro bracket label/question into exact survival-grid
 * coordinates:
 * - Percent series (default): `0.1%` integer-tenths matching `S(k10) = P(val > k10/10)`.
 * - `KXPAYROLLS`: exact integer-1000 jobs coordinates (`unit: "jobs"`, no `eq`,
 *   requires explicit `"k"` suffix, bare >=4-digit integer, or `0`).
 * Refuses non-tenth / non-1000 values and unparseable labels as `null`.
 */
export function parseMacroBracketOp(
	bracketLabel: string,
	question?: string | null,
	seriesTicker?: string | null,
): ParsedMacroBracket | null {
	const isJobs = seriesTicker?.trim().toUpperCase() === "KXPAYROLLS";
	const parser = isJobs ? parseJobsBracket : parseSingleBracketText;
	if (bracketLabel.trim().length > 0) {
		return parser(bracketLabel);
	}
	return question ? parser(question) : null;
}

/** Returns true when text triggers any Poly ethics-ban keyword or phrase. */
export function isMacroEthicsBanned(text: string): boolean {
	return ETHICS_BANNED_RE.test(text);
}

function emptyExclusionCounts(): Record<MacroParityExclusionReason, number> {
	return {
		missing_field: 0,
		closed: 0,
		not_accepting_orders: 0,
		uma_disputed: 0,
		ethics_banned: 0,
		blocked_series: 0,
		unverified_series: 0,
		unparseable_bracket: 0,
		release_schedule_mismatch: 0,
		inside_release_freeze: 0,
		wide_spread: 0,
		max_markets_per_event: 0,
	};
}

function isMissingRequiredField(
	candidate: MacroParityCandidateInput,
	nowMsValid: boolean,
): boolean {
	if (!nowMsValid) return true;
	if (
		!candidate.conditionId.trim() ||
		!candidate.eventId.trim() ||
		!candidate.eventSlug.trim() ||
		!candidate.seriesTicker.trim() ||
		!candidate.bracketLabel.trim() ||
		!candidate.yesTokenId.trim() ||
		!candidate.noTokenId.trim()
	) {
		return true;
	}
	if (candidate.yesTokenId === candidate.noTokenId) return true;
	if (!isValidTickSize(candidate.tickSize)) return true;
	if (
		candidate.minOrderShares === null ||
		!Number.isFinite(candidate.minOrderShares) ||
		candidate.minOrderShares <= 0
	) {
		return true;
	}
	if (
		!Number.isFinite(candidate.polyCloseUtcMs) ||
		candidate.kalshiCloseUtcMs === null ||
		!Number.isFinite(candidate.kalshiCloseUtcMs)
	) {
		return true;
	}
	if (candidate.closed === null || candidate.acceptingOrders === null) {
		return true;
	}
	return false;
}

function canonicalSerialize(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "undefined";
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalSerialize(item)).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort(compareStrings);
	const pairs: string[] = [];
	for (const key of keys) {
		const v = record[key];
		if (v === undefined) continue;
		pairs.push(`${JSON.stringify(key)}:${canonicalSerialize(v)}`);
	}
	return `{${pairs.join(",")}}`;
}

/**
 * Pure selector ranking one complete Polymarket US macro universe snapshot for
 * Kalshi cumulative-survival parity. Output bytes are invariant to input order.
 */
export function rankUsMacroParityMarkets(
	request: MacroParityRankRequest,
	config: MacroParityRankerConfig = MACRO_PARITY_RANKER_CONFIG,
): MacroParityRankResult {
	const excluded = emptyExclusionCounts();
	const allowedSet = new Set(
		config.allowedSeries.map((s) => s.trim().toUpperCase()),
	);
	const blockedSet = new Set(
		config.blockedSeries.map((s) => s.trim().toUpperCase()),
	);
	const heldIds = new Set(
		request.held.map((h) => h.conditionId).filter((id) => id.trim().length > 0),
	);
	const nowMsValid = Number.isFinite(request.nowMs);

	const canonical = request.markets
		.map((market) => ({ market, key: canonicalSerialize(market) }))
		.sort(
			(a, b) =>
				compareStrings(a.market.conditionId, b.market.conditionId) ||
				compareStrings(a.key, b.key),
		);
	const deduped: MacroParityCandidateInput[] = [];
	const seenConditions = new Set<string>();
	for (const { market } of canonical) {
		if (seenConditions.has(market.conditionId)) continue;
		seenConditions.add(market.conditionId);
		deduped.push(market);
	}

	const surviving: Array<{
		readonly conditionId: string;
		readonly eventId: string;
		readonly eventSlug: string;
		readonly seriesTicker: string;
		readonly bracketLabel: string;
		readonly parsedBracket: ParsedMacroBracket | null;
		readonly closeDeltaHours: number | null;
		readonly hoursToClose: number | null;
		readonly sortLiquidity: number;
		readonly sortHours: number;
		readonly held: boolean;
	}> = [];

	for (const candidate of deduped) {
		const isHeld = heldIds.has(candidate.conditionId);
		const seriesTicker = candidate.seriesTicker.trim().toUpperCase();
		const parsedBracket = parseMacroBracketOp(
			candidate.bracketLabel,
			candidate.question,
			seriesTicker,
		);
		const rawDeltaHrs =
			Number.isFinite(candidate.polyCloseUtcMs) &&
			candidate.kalshiCloseUtcMs !== null &&
			Number.isFinite(candidate.kalshiCloseUtcMs)
				? Math.abs(candidate.polyCloseUtcMs - candidate.kalshiCloseUtcMs) /
					3_600_000
				: Number.NaN;
		const closeDeltaHours = Number.isFinite(rawDeltaHrs)
			? round4(rawDeltaHrs)
			: null;
		const minCloseMs =
			Number.isFinite(candidate.polyCloseUtcMs) &&
			candidate.kalshiCloseUtcMs !== null &&
			Number.isFinite(candidate.kalshiCloseUtcMs)
				? Math.min(candidate.polyCloseUtcMs, candidate.kalshiCloseUtcMs)
				: Number.NaN;
		const rawHoursToClose =
			nowMsValid && Number.isFinite(minCloseMs)
				? (minCloseMs - request.nowMs) / 3_600_000
				: Number.NaN;
		const hoursToClose = Number.isFinite(rawHoursToClose)
			? round4(rawHoursToClose)
			: null;

		if (!isHeld) {
			if (isMissingRequiredField(candidate, nowMsValid)) {
				excluded.missing_field += 1;
				continue;
			}
			if (candidate.closed === true) {
				excluded.closed += 1;
				continue;
			}
			if (candidate.acceptingOrders !== true) {
				excluded.not_accepting_orders += 1;
				continue;
			}
			if (candidate.umaDisputed === true || candidate.pendingReview === true) {
				excluded.uma_disputed += 1;
				continue;
			}
			const combinedText = [
				seriesTicker,
				candidate.eventSlug,
				candidate.eventTitle ?? "",
				candidate.bracketLabel,
				candidate.question ?? "",
			].join(" ");
			if (isMacroEthicsBanned(combinedText)) {
				excluded.ethics_banned += 1;
				continue;
			}
			const topicText = [
				seriesTicker,
				candidate.eventSlug,
				candidate.eventTitle ?? "",
				candidate.question ?? "",
			]
				.join(" ")
				.replace(/[-_]+/g, " ");
			const hasPeriodMismatch =
				(MOM_SERIES.has(seriesTicker) && YOY_TOPIC_RE.test(topicText)) ||
				(YOY_SERIES.has(seriesTicker) && MOM_TOPIC_RE.test(topicText)) ||
				(seriesTicker === "KXPCECORE" && !MOM_TOPIC_RE.test(topicText));
			if (
				blockedSet.has(seriesTicker) ||
				BLOCKED_MACRO_TOPIC_RE.test(topicText) ||
				FOREIGN_OR_NON_NFP_TOPIC_RE.test(topicText) ||
				(seriesTicker === "KXPAYROLLS" &&
					PAYROLLS_UNEMPLOYMENT_RE.test(topicText)) ||
				hasPeriodMismatch
			) {
				excluded.blocked_series += 1;
				continue;
			}
			if (!allowedSet.has(seriesTicker)) {
				excluded.unverified_series += 1;
				continue;
			}
			if (parsedBracket === null) {
				excluded.unparseable_bracket += 1;
				continue;
			}
			if (
				!Number.isFinite(rawDeltaHrs) ||
				rawDeltaHrs > config.maxCloseDeltaHours + EPS
			) {
				excluded.release_schedule_mismatch += 1;
				continue;
			}
			const leadTimeSec = rawHoursToClose * 3_600;
			if (
				!Number.isFinite(leadTimeSec) ||
				leadTimeSec < config.minLeadTimeSec - EPS
			) {
				excluded.inside_release_freeze += 1;
				continue;
			}
			if (
				typeof candidate.spreadCents === "number" &&
				Number.isFinite(candidate.spreadCents) &&
				candidate.spreadCents > config.maxSpreadCents + EPS
			) {
				excluded.wide_spread += 1;
				continue;
			}
		}

		const sortLiquidity =
			typeof candidate.liquidityUsd === "number" &&
			Number.isFinite(candidate.liquidityUsd) &&
			candidate.liquidityUsd >= 0
				? candidate.liquidityUsd
				: Number.NEGATIVE_INFINITY;
		surviving.push({
			conditionId: candidate.conditionId,
			eventId: candidate.eventId,
			eventSlug: candidate.eventSlug,
			seriesTicker,
			bracketLabel: candidate.bracketLabel,
			parsedBracket,
			closeDeltaHours,
			hoursToClose,
			sortLiquidity,
			sortHours: Number.isFinite(rawHoursToClose)
				? rawHoursToClose
				: Number.POSITIVE_INFINITY,
			held: isHeld,
		});
	}

	type SurvivingRow = (typeof surviving)[number];
	const compareRows = (a: SurvivingRow, b: SurvivingRow): number => {
		if (a.sortLiquidity !== b.sortLiquidity) {
			return b.sortLiquidity - a.sortLiquidity;
		}
		if (a.sortHours !== b.sortHours) return a.sortHours - b.sortHours;
		return compareStrings(a.conditionId, b.conditionId);
	};

	const safeCap =
		config.maxMarketsPerEvent !== null &&
		Number.isFinite(config.maxMarketsPerEvent) &&
		config.maxMarketsPerEvent >= 0
			? Math.floor(config.maxMarketsPerEvent)
			: null;

	const grouped = new Map<string, SurvivingRow[]>();
	for (const row of surviving) {
		const eventKey =
			row.eventId.trim().toLowerCase() ||
			row.eventSlug.trim().toLowerCase() ||
			row.conditionId.trim().toLowerCase();
		const bucket = grouped.get(eventKey);
		if (bucket) {
			bucket.push(row);
		} else {
			grouped.set(eventKey, [row]);
		}
	}

	const eventGroups: Array<{
		readonly eventKey: string;
		readonly rows: SurvivingRow[];
	}> = [];
	for (const [eventKey, groupRows] of grouped) {
		groupRows.sort(compareRows);
		let count = 0;
		if (safeCap !== null) {
			for (const row of groupRows) {
				if (row.held) count += 1;
			}
		}
		const admittedRows: SurvivingRow[] = [];
		for (const row of groupRows) {
			if (!row.held && safeCap !== null) {
				if (count >= safeCap) {
					excluded.max_markets_per_event += 1;
					continue;
				}
				count += 1;
			}
			admittedRows.push(row);
		}
		if (admittedRows.length > 0) {
			eventGroups.push({ eventKey, rows: admittedRows });
		}
	}

	eventGroups.sort((a, b) => {
		const topA = a.rows[0] as SurvivingRow;
		const topB = b.rows[0] as SurvivingRow;
		if (topA.sortLiquidity !== topB.sortLiquidity) {
			return topB.sortLiquidity - topA.sortLiquidity;
		}
		if (topA.sortHours !== topB.sortHours)
			return topA.sortHours - topB.sortHours;
		return compareStrings(a.eventKey, b.eventKey);
	});

	let maxGroupLen = 0;
	for (const group of eventGroups) {
		if (group.rows.length > maxGroupLen) maxGroupLen = group.rows.length;
	}

	const ranked: MacroParityRankedMarket[] = [];
	for (let round = 0; round < maxGroupLen; round += 1) {
		for (const group of eventGroups) {
			const row = group.rows[round];
			if (!row) continue;
			ranked.push({
				conditionId: row.conditionId,
				rank: ranked.length + 1,
				eventId: row.eventId,
				eventSlug: row.eventSlug,
				seriesTicker: row.seriesTicker,
				bracketLabel: row.bracketLabel,
				parsedBracket: row.parsedBracket,
				closeDeltaHours: row.closeDeltaHours,
				hoursToClose: row.hoursToClose,
				held: row.held,
			});
		}
	}

	const rankOf = new Map(
		ranked.map((entry) => [entry.conditionId, entry.rank]),
	);
	const keep: MacroParityKeepEntry[] = [...heldIds]
		.map((conditionId) => ({
			conditionId,
			rank: rankOf.get(conditionId) ?? null,
		}))
		.sort(
			(a, b) =>
				(a.rank ?? Number.POSITIVE_INFINITY) -
					(b.rank ?? Number.POSITIVE_INFINITY) ||
				compareStrings(a.conditionId, b.conditionId),
		);

	const scanComplete = request.scanComplete === true;
	const liveSlots = finiteNonNegSlots(request.liveSlots);
	const paperSlots = finiteNonNegSlots(request.paperSlots);
	if (!scanComplete) {
		return {
			version: MACRO_PARITY_RANKER_VERSION,
			scanComplete: false,
			ranked,
			keep,
			admit: [],
			live: keep.map((entry) => entry.conditionId),
			paper: [],
			excludedByReason: excluded,
		};
	}

	const admit = ranked
		.filter(
			(entry) => entry.rank <= liveSlots && !heldIds.has(entry.conditionId),
		)
		.map((entry) => entry.conditionId);
	const free = Math.max(0, liveSlots - keep.length);
	const live = [
		...keep.map((entry) => entry.conditionId),
		...admit.slice(0, free),
	];
	const liveSet = new Set(live);
	const paper = ranked
		.filter(
			(entry) =>
				!liveSet.has(entry.conditionId) && !heldIds.has(entry.conditionId),
		)
		.slice(0, paperSlots)
		.map((entry) => entry.conditionId);

	return {
		version: MACRO_PARITY_RANKER_VERSION,
		scanComplete: true,
		ranked,
		keep,
		admit,
		live,
		paper,
		excludedByReason: excluded,
	};
}
