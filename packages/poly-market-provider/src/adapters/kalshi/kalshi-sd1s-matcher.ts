// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/kalshi/kalshi-sd1s-matcher`
 * Purpose: Pure, deterministic, fail-closed matcher linking Polymarket live
 *   `sd=1s` NFL/CFB/NHL markets to open Kalshi event markets (1:1 port of
 *   `sidecars/paper-trader/kalshi_orderbook.py:55-829`).
 * Scope: Zero I/O, zero env vars. Subpath export only.
 * Invariants:
 *   - SD1S_ONLY: allows strictly `nfl`, `cfb` (`ncaaf`), and `nhl`; explicitly
 *     excludes `sd=0s` `nba` and fails closed on sport disagreement.
 *   - BIDIRECTIONAL_UNIQUE: >1 Kalshi per Poly (except complementary `*GAME`
 *     moneyline pair) or >1 Poly per Kalshi fails closed.
 *   - STRICT_POLARITY: canonical 32-team NFL/NHL alias tables, exact CFB
 *     equality, spread underdog flip, unambiguous total over/under check,
 *     and `-YYMONDD` event-ticker calendar check (±1 UTC day).
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-sports-data-feeds,
 *   work/items/task.1791071406
 * @public
 */

import type { KalshiEventMarket } from "./kalshi.types.js";

export type Sd1sSport = "nfl" | "cfb" | "nhl";
export type Sd1sMarketType = "moneyline" | "spreads" | "totals";

export const ALLOWED_SD1S_SPORTS: ReadonlySet<string> = new Set<string>([
	"nfl",
	"cfb",
	"nhl",
]);
export const EXCLUDED_SD0S_SPORTS: ReadonlySet<string> = new Set<string>([
	"nba",
]);

export const KALSHI_SD1S_SERIES_BY_SPORT: Readonly<
	Record<Sd1sSport, Readonly<Record<Sd1sMarketType, string>>>
> = {
	nfl: {
		moneyline: "KXNFLGAME",
		spreads: "KXNFLSPREAD",
		totals: "KXNFLTOTAL",
	},
	cfb: {
		moneyline: "KXNCAAFGAME",
		spreads: "KXNCAAFSPREAD",
		totals: "KXNCAAFTOTAL",
	},
	nhl: {
		moneyline: "KXNHLGAME",
		spreads: "KXNHLSPREAD",
		totals: "KXNHLTOTAL",
	},
};

export const DEFAULT_SD1S_MAX_MARKETS = 25;

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const WINDOW_BEFORE_MS = 6 * MS_PER_HOUR;
const WINDOW_AFTER_MS = 18 * MS_PER_HOUR;

const MONTH_INDEX: Readonly<Record<string, number>> = {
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
};

const EVENT_TICKER_DATE_RE = /-(\d{2})([A-Z]{3})(\d{2})[A-Z0-9]/;
const POLY_SPREAD_RE =
	/(?:spread\s*:\s*)?(.+?)\s*\(\s*([+-]\d+(?:\.\d+)?)\s*\)/i;
const POLY_TOTAL_RE = /(?:o\/u|over\/under|total)\s*[:\s]*(\d+(?:\.\d+)?)/i;
const POLY_TOTAL_SLUG_RE = /-total-(\d+)(?:pt(\d+))?(?:$|-)/i;
const KALSHI_SPREAD_RE = /^(.+?)\s+wins\s+by\s+over\s+(\d+(?:\.\d+)?)\b/i;
const AMBIGUOUS_OU_RE = /\bover\s*[/&]\s*under\b|\bover\s+or\s+under\b/i;
const SPORT_PREFIX_RE =
	/^(nba|nfl|nhl|cfb|ncaaf|mlb|cbb|cwbb|wnba|mls|epl|ucl|ufc|atp|wta|itf|cs2|lol|dota|val)(?:[-_0-9]|$)/;

// Canonical 32-team dictionaries mapping canonical code -> lowercase aliases.
// Mirrored verbatim from sidecars/paper-trader/kalshi_orderbook.py:123-191.
const NFL_TEAMS: Readonly<Record<string, readonly string[]>> = {
	ARI: ["ari", "arizona", "cardinals", "arizona cardinals"],
	ATL: ["atl", "atlanta", "falcons", "atlanta falcons"],
	BAL: ["bal", "baltimore", "ravens", "baltimore ravens"],
	BUF: ["buf", "buffalo", "bills", "buffalo bills"],
	CAR: ["car", "carolina", "panthers", "carolina panthers"],
	CHI: ["chi", "chicago", "bears", "chicago bears"],
	CIN: ["cin", "cincinnati", "bengals", "cincinnati bengals"],
	CLE: ["cle", "cleveland", "browns", "cleveland browns"],
	DAL: ["dal", "dallas", "cowboys", "dallas cowboys"],
	DEN: ["den", "denver", "broncos", "denver broncos"],
	DET: ["det", "detroit", "lions", "detroit lions"],
	GB: ["gb", "gnb", "green bay", "packers", "green bay packers"],
	HOU: ["hou", "houston", "texans", "houston texans"],
	IND: ["ind", "indianapolis", "colts", "indianapolis colts"],
	JAX: ["jax", "jac", "jacksonville", "jaguars", "jacksonville jaguars"],
	KC: ["kc", "kan", "kansas city", "chiefs", "kansas city chiefs"],
	LV: ["lv", "lvr", "oak", "las vegas", "raiders", "las vegas raiders"],
	LAC: [
		"lac",
		"los angeles c",
		"la c",
		"chargers",
		"los angeles chargers",
		"la chargers",
	],
	LAR: ["lar", "los angeles r", "la r", "rams", "los angeles rams", "la rams"],
	MIA: ["mia", "miami", "dolphins", "miami dolphins"],
	MIN: ["min", "minnesota", "vikings", "minnesota vikings"],
	NE: ["ne", "nwe", "new england", "patriots", "new england patriots"],
	NO: ["no", "nor", "new orleans", "saints", "new orleans saints"],
	NYG: ["nyg", "new york g", "ny g", "giants", "new york giants", "ny giants"],
	NYJ: ["nyj", "new york j", "ny j", "jets", "new york jets", "ny jets"],
	PHI: ["phi", "philadelphia", "eagles", "philadelphia eagles"],
	PIT: ["pit", "pittsburgh", "steelers", "pittsburgh steelers"],
	SF: ["sf", "sfo", "san francisco", "49ers", "san francisco 49ers", "niners"],
	SEA: ["sea", "seattle", "seahawks", "seattle seahawks"],
	TB: ["tb", "tam", "tampa bay", "buccaneers", "tampa bay buccaneers", "bucs"],
	TEN: ["ten", "tennessee", "titans", "tennessee titans"],
	WAS: ["was", "wsh", "washington", "commanders", "washington commanders"],
};

const NHL_TEAMS: Readonly<Record<string, readonly string[]>> = {
	ANA: ["ana", "anaheim", "ducks", "anaheim ducks"],
	BOS: ["bos", "boston", "bruins", "boston bruins"],
	BUF: ["buf", "buffalo", "sabres", "buffalo sabres"],
	CAR: ["car", "carolina", "hurricanes", "carolina hurricanes"],
	CBJ: ["cbj", "columbus", "blue jackets", "columbus blue jackets"],
	CGY: ["cgy", "cal", "calgary", "flames", "calgary flames"],
	CHI: ["chi", "chicago", "blackhawks", "chicago blackhawks"],
	COL: ["col", "colorado", "avalanche", "colorado avalanche"],
	DAL: ["dal", "dallas", "stars", "dallas stars"],
	DET: ["det", "detroit", "red wings", "detroit red wings"],
	EDM: ["edm", "edmonton", "oilers", "edmonton oilers"],
	FLA: ["fla", "florida", "panthers", "florida panthers"],
	LA: ["la", "lak", "los angeles", "kings", "los angeles kings", "la kings"],
	MIN: ["min", "minnesota", "wild", "minnesota wild"],
	MTL: ["mtl", "mon", "montreal", "canadiens", "montreal canadiens"],
	NJ: ["nj", "njd", "new jersey", "devils", "new jersey devils"],
	NSH: ["nsh", "nas", "nashville", "predators", "nashville predators"],
	NYI: [
		"nyi",
		"new york i",
		"ny i",
		"islanders",
		"new york islanders",
		"ny islanders",
	],
	NYR: [
		"nyr",
		"new york r",
		"ny r",
		"rangers",
		"new york rangers",
		"ny rangers",
	],
	OTT: ["ott", "ottawa", "senators", "ottawa senators"],
	PHI: ["phi", "philadelphia", "flyers", "philadelphia flyers"],
	PIT: ["pit", "pittsburgh", "penguins", "pittsburgh penguins"],
	SEA: ["sea", "seattle", "kraken", "seattle kraken"],
	SJ: ["sj", "sjs", "san jose", "sharks", "san jose sharks"],
	STL: ["stl", "st louis", "saint louis", "blues", "st louis blues"],
	TB: ["tb", "tbl", "tampa bay", "lightning", "tampa bay lightning"],
	TOR: ["tor", "toronto", "maple leafs", "toronto maple leafs"],
	UTA: ["uta", "utah", "mammoth", "utah mammoth", "utah hockey club"],
	VAN: ["van", "vancouver", "canucks", "vancouver canucks"],
	VGK: ["vgk", "las vegas", "vegas", "golden knights", "vegas golden knights"],
	WPG: ["wpg", "win", "winnipeg", "jets", "winnipeg jets"],
	WSH: ["wsh", "was", "washington", "capitals", "washington capitals"],
};

const CFB_STOP_WORDS: ReadonlySet<string> = new Set([
	"the",
	"of",
	"university",
	"college",
	"wins",
	"win",
	"game",
	"match",
	"by",
	"over",
]);

function normText(raw: unknown): string {
	if (typeof raw !== "string") return "";
	return raw
		.toLowerCase()
		.replace(/&/g, " and ")
		.replace(/’/g, "'")
		.replace(/[^a-z0-9\s]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function buildAliasIndex(
	table: Readonly<Record<string, readonly string[]>>,
): ReadonlyMap<string, string> {
	const idx = new Map<string, string>();
	for (const [code, aliases] of Object.entries(table)) {
		idx.set(code.toLowerCase(), code);
		for (const alias of aliases) {
			const norm = normText(alias);
			if (norm) idx.set(norm, code);
		}
	}
	return idx;
}

const NFL_ALIAS_INDEX = buildAliasIndex(NFL_TEAMS);
const NHL_ALIAS_INDEX = buildAliasIndex(NHL_TEAMS);

function toFiniteNum(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function lastDashSegment(text: string): string {
	const idx = text.lastIndexOf("-");
	return idx >= 0 ? text.slice(idx + 1) : text;
}

export type Sd1sSportClassification =
	| { readonly sport: Sd1sSport; readonly reason: "ok" }
	| {
			readonly sport: null;
			readonly reason:
				| "excluded_sd0s_nba"
				| "ambiguous_sport"
				| "unsupported_sport";
	  };

export interface PolySd1sMetaInput {
	readonly seriesSlug?: string | null;
	readonly eventSlug?: string | null;
	readonly slug?: string | null;
}

export interface PolySd1sCandidate {
	readonly conditionId: string;
	readonly sport: Sd1sSport;
	readonly sportsMarketType: Sd1sMarketType;
	readonly slug: string;
	readonly eventSlug: string;
	readonly eventTitle: string;
	readonly question: string;
	readonly outcomes: readonly [string, string];
	readonly gameStartMs: number;
	readonly endDate?: string | null;
}

export interface PolySd1sRawInput extends PolySd1sMetaInput {
	readonly conditionId: string;
	readonly sportsMarketType?: string | null;
	readonly eventTitle?: string | null;
	readonly question?: string | null;
	readonly outcomes?: readonly [string, string] | null;
	readonly gameStartMs?: number | null;
	readonly endDate?: string | null;
}

export interface KalshiSd1sMatch {
	readonly conditionId: string;
	readonly kalshiTicker: string;
	readonly seriesTicker: string;
	readonly eventTicker: string;
	readonly sport: Sd1sSport;
	readonly marketType: Sd1sMarketType;
	readonly inverted: boolean;
}

function extractSportToken(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const norm = raw.trim().toLowerCase();
	if (!norm) return null;
	const m = SPORT_PREFIX_RE.exec(norm);
	if (!m) return null;
	const tok = m[1];
	if (!tok) return null;
	return tok === "ncaaf" ? "cfb" : tok;
}

/**
 * Return strict `sd=1s` sport classification. Allows `nfl`, `cfb` (`ncaaf`),
 * and `nhl`; explicitly excludes `sd=0s` `nba`; fails closed on disagreement.
 */
export function classifySd1sSport(
	meta: PolySd1sMetaInput,
): Sd1sSportClassification {
	const detected = new Set<string>();
	for (const raw of [meta.seriesSlug, meta.eventSlug, meta.slug]) {
		const tok = extractSportToken(raw);
		if (tok !== null) detected.add(tok);
	}
	if (detected.size === 0) {
		return { sport: null, reason: "unsupported_sport" };
	}
	if (detected.size > 1) {
		return { sport: null, reason: "ambiguous_sport" };
	}
	const sport = detected.values().next().value as string;
	if (EXCLUDED_SD0S_SPORTS.has(sport)) {
		return { sport: null, reason: "excluded_sd0s_nba" };
	}
	if (ALLOWED_SD1S_SPORTS.has(sport)) {
		return { sport: sport as Sd1sSport, reason: "ok" };
	}
	return { sport: null, reason: "unsupported_sport" };
}

function isSd1sMarketType(
	sport: Sd1sSport,
	raw: string | null | undefined,
): raw is Sd1sMarketType {
	if (typeof raw !== "string") return false;
	return raw in KALSHI_SD1S_SERIES_BY_SPORT[sport];
}

/** Validate and normalize one Polymarket market into an eligible `sd=1s` candidate. */
export function extractPolySd1sCandidate(
	input: PolySd1sRawInput,
):
	| { readonly candidate: PolySd1sCandidate; readonly reason: "ok" }
	| { readonly candidate: null; readonly reason: string } {
	const cid = input.conditionId.trim().toLowerCase();
	if (!cid.startsWith("0x")) {
		return { candidate: null, reason: "invalid_condition_id" };
	}
	const classification = classifySd1sSport(input);
	if (classification.sport === null) {
		return { candidate: null, reason: classification.reason };
	}
	const { sport } = classification;
	if (!isSd1sMarketType(sport, input.sportsMarketType)) {
		return { candidate: null, reason: "unsupported_market_type" };
	}
	const outcomes = input.outcomes;
	if (outcomes?.length !== 2 || !outcomes[0].trim() || !outcomes[1].trim()) {
		return { candidate: null, reason: "invalid_outcomes" };
	}
	if (
		typeof input.gameStartMs !== "number" ||
		!Number.isFinite(input.gameStartMs)
	) {
		return { candidate: null, reason: "missing_game_start" };
	}
	const slug = (input.slug ?? "").trim();
	const eventSlug = (input.eventSlug ?? "").trim() || slug;
	return {
		reason: "ok",
		candidate: {
			conditionId: cid,
			sport,
			sportsMarketType: input.sportsMarketType,
			slug,
			eventSlug,
			eventTitle: (input.eventTitle ?? "").trim(),
			question: (input.question ?? "").trim(),
			outcomes: [outcomes[0].trim(), outcomes[1].trim()],
			gameStartMs: input.gameStartMs,
			endDate: input.endDate ?? null,
		},
	};
}

/** Return sorted unique Kalshi event series tickers needed for the given candidates. */
export function requiredKalshiSd1sSeriesForCandidates(
	candidates: readonly PolySd1sCandidate[],
): string[] {
	const series = new Set<string>();
	for (const c of candidates) {
		const s = KALSHI_SD1S_SERIES_BY_SPORT[c.sport][c.sportsMarketType];
		if (s) series.add(s);
	}
	return [...series].sort();
}

function parseEventTickerDateMs(eventTicker: string): number | null {
	const m = EVENT_TICKER_DATE_RE.exec(eventTicker.toUpperCase());
	if (!m) return null;
	const yy = m[1];
	const mon = m[2];
	const dd = m[3];
	if (!yy || !mon || !dd) return null;
	const monthIdx = MONTH_INDEX[mon];
	if (monthIdx === undefined) return null;
	const year = 2000 + Number.parseInt(yy, 10);
	const day = Number.parseInt(dd, 10);
	const ms = Date.UTC(year, monthIdx, day);
	const dt = new Date(ms);
	if (
		dt.getUTCFullYear() !== year ||
		dt.getUTCMonth() !== monthIdx ||
		dt.getUTCDate() !== day
	) {
		return null;
	}
	return ms;
}

function resolveProTeam(sport: Sd1sSport, raw: string): string | null {
	const norm = normText(raw);
	if (!norm) return null;
	const idx = sport === "nfl" ? NFL_ALIAS_INDEX : NHL_ALIAS_INDEX;
	const direct = idx.get(norm);
	if (direct) return direct;
	// Remove trailing "wins" / "win" only (never drop city/mascot qualifiers).
	const trimmed = norm.replace(/\s+(?:wins|win)$/, "").trim();
	return idx.get(trimmed) ?? null;
}

function cfbNorm(raw: string): string {
	const norm = normText(raw);
	if (!norm) return "";
	return norm
		.split(" ")
		.filter((tok) => tok.length > 0 && !CFB_STOP_WORDS.has(tok))
		.join(" ");
}

function cfbTeamsMatch(a: string, b: string): boolean {
	const na = cfbNorm(a);
	const nb = cfbNorm(b);
	if (!na || !nb) return false;
	return na === nb;
}

function splitVsPair(text: string): readonly [string, string] | null {
	const colonIdx = text.indexOf(":");
	const beforeColon = colonIdx >= 0 ? text.slice(0, colonIdx) : text;
	const cleaned = beforeColon.replace(/\?+$/, "").trim();
	const parts = cleaned.split(/\s+(?:vs\.?|@|at)\s+/i);
	if (parts.length !== 2) return null;
	const left = parts[0]?.trim() ?? "";
	const right = parts[1]?.trim() ?? "";
	if (!left || !right) return null;
	return [left, right];
}

function slugTeamCodes(
	eventSlug: string,
	sport: Sd1sSport,
): readonly [string, string] | null {
	const parts = eventSlug.toLowerCase().split("-");
	if (parts.length < 3) return null;
	const rawPrefix = parts[0];
	const prefix = rawPrefix === "ncaaf" ? "cfb" : rawPrefix;
	if (prefix !== sport) return null;
	const c1 = parts[1];
	const c2 = parts[2];
	if (!c1 || !c2) return null;
	if (sport === "nfl" || sport === "nhl") {
		const t1 = resolveProTeam(sport, c1);
		const t2 = resolveProTeam(sport, c2);
		if (!t1 || !t2 || t1 === t2) return null;
		return [t1, t2];
	}
	return [c1.toUpperCase(), c2.toUpperCase()];
}

function sameUnorderedPair(
	a: readonly [string, string],
	b: readonly [string, string],
): boolean {
	return (a[0] === b[0] && a[1] === b[1]) || (a[0] === b[1] && a[1] === b[0]);
}

function resolvePolyPair(
	poly: PolySd1sCandidate,
): readonly [string, string] | null {
	if (poly.sport === "nfl" || poly.sport === "nhl") {
		const slugPair = slugTeamCodes(poly.eventSlug || poly.slug, poly.sport);
		const titleSrc =
			poly.eventTitle ||
			(poly.sportsMarketType === "moneyline" ? poly.question : "");
		const titleParts = titleSrc ? splitVsPair(titleSrc) : null;
		let titlePair: readonly [string, string] | null = null;
		if (titleParts !== null) {
			const t0 = resolveProTeam(poly.sport, titleParts[0]);
			const t1 = resolveProTeam(poly.sport, titleParts[1]);
			if (!t0 || !t1 || t0 === t1) return null;
			titlePair = [t0, t1];
		}
		if (slugPair !== null && titlePair !== null) {
			return sameUnorderedPair(slugPair, titlePair) ? slugPair : null;
		}
		if (slugPair !== null) return slugPair;
		if (titlePair !== null) return titlePair;
		return null;
	}

	// CFB: require explicit two-team title (or non-yes/no moneyline outcomes).
	const titleSrc =
		poly.eventTitle ||
		(poly.sportsMarketType === "moneyline" ? poly.question : "");
	const titleParts = titleSrc ? splitVsPair(titleSrc) : null;
	if (titleParts !== null) {
		const a = cfbNorm(titleParts[0]);
		const b = cfbNorm(titleParts[1]);
		return a && b ? [a, b] : null;
	}
	if (poly.sportsMarketType === "moneyline") {
		const a = cfbNorm(poly.outcomes[0]);
		const b = cfbNorm(poly.outcomes[1]);
		if (
			a &&
			b &&
			a !== b &&
			!((a === "yes" && b === "no") || (a === "no" && b === "yes"))
		) {
			return [a, b];
		}
	}
	return null;
}

function resolveKalshiPair(
	sport: Sd1sSport,
	k: KalshiEventMarket,
): readonly [string, string] | null {
	const parts = splitVsPair(k.eventTitle);
	if (parts === null) return null;
	if (sport === "nfl" || sport === "nhl") {
		const t0 = resolveProTeam(sport, parts[0]);
		const t1 = resolveProTeam(sport, parts[1]);
		if (!t0 || !t1 || t0 === t1) return null;
		return [t0, t1];
	}
	const a = cfbNorm(parts[0]);
	const b = cfbNorm(parts[1]);
	if (!a || !b || a === b) return null;
	return [a, b];
}

function pairMatches(
	sport: Sd1sSport,
	pPair: readonly [string, string],
	kPair: readonly [string, string],
): boolean {
	if (sport === "nfl" || sport === "nhl") {
		return sameUnorderedPair(pPair, kPair);
	}
	return (
		(cfbTeamsMatch(pPair[0], kPair[0]) && cfbTeamsMatch(pPair[1], kPair[1])) ||
		(cfbTeamsMatch(pPair[0], kPair[1]) && cfbTeamsMatch(pPair[1], kPair[0]))
	);
}

function timestampInWindow(
	poly: PolySd1sCandidate,
	k: KalshiEventMarket,
): boolean {
	const refMs = k.expectedExpirationMs ?? k.closeTimeMs;
	if (refMs === null) return false;
	if (
		refMs < poly.gameStartMs - WINDOW_BEFORE_MS ||
		refMs > poly.gameStartMs + WINDOW_AFTER_MS
	) {
		return false;
	}
	const tickerDayMs = parseEventTickerDateMs(k.eventTicker);
	if (tickerDayMs !== null) {
		const gameDt = new Date(poly.gameStartMs);
		const gameDayMs = Date.UTC(
			gameDt.getUTCFullYear(),
			gameDt.getUTCMonth(),
			gameDt.getUTCDate(),
		);
		const dayDiff = Math.abs((tickerDayMs - gameDayMs) / MS_PER_DAY);
		if (dayDiff > 1) return false;
	}
	return true;
}

function teamEq(sport: Sd1sSport, a: string, b: string): boolean {
	if (sport === "nfl" || sport === "nhl") {
		const ta = resolveProTeam(sport, a);
		const tb = resolveProTeam(sport, b);
		return ta !== null && ta === tb;
	}
	return cfbTeamsMatch(a, b);
}

function detectTotalYesSide(k: KalshiEventMarket): "over" | "under" | null {
	for (const text of [k.yesSubTitle, k.title]) {
		const lower = text.trim().toLowerCase();
		if (!lower || AMBIGUOUS_OU_RE.test(lower)) continue;
		const hasOver = /\bover\b/.test(lower);
		const hasUnder = /\bunder\b/.test(lower);
		if (hasOver && !hasUnder) return "over";
		if (hasUnder && !hasOver) return "under";
	}
	return null;
}

function extractPolyTotalLine(poly: PolySd1sCandidate): number | null {
	const m = POLY_TOTAL_RE.exec(poly.question);
	if (m?.[1]) return toFiniteNum(m[1]);
	const ms = POLY_TOTAL_SLUG_RE.exec(poly.slug);
	if (ms?.[1]) {
		return toFiniteNum(ms[2] ? `${ms[1]}.${ms[2]}` : ms[1]);
	}
	return null;
}

function extractPolySpread(
	poly: PolySd1sCandidate,
): readonly [string, number] | null {
	const m = POLY_SPREAD_RE.exec(poly.question);
	if (!m?.[1] || !m[2]) return null;
	const rawTeam = m[1].trim();
	const rawLine = toFiniteNum(m[2]);
	if (rawLine === null || rawLine === 0) return null;
	if (rawLine < 0) return [rawTeam, Math.abs(rawLine)];
	// Positive handicap on Polymarket means rawTeam is the underdog; favorite is the other outcome.
	if (teamEq(poly.sport, rawTeam, poly.outcomes[0])) {
		return [poly.outcomes[1], Math.abs(rawLine)];
	}
	if (teamEq(poly.sport, rawTeam, poly.outcomes[1])) {
		return [poly.outcomes[0], Math.abs(rawLine)];
	}
	return null;
}

function scorePair(
	poly: PolySd1sCandidate,
	k: KalshiEventMarket,
): KalshiSd1sMatch | null {
	if (!ALLOWED_SD1S_SPORTS.has(poly.sport)) return null;
	const expectedSeries =
		KALSHI_SD1S_SERIES_BY_SPORT[poly.sport][poly.sportsMarketType];
	if (
		!expectedSeries ||
		k.seriesTicker !== expectedSeries ||
		(k.status !== "active" && k.status !== "open")
	) {
		return null;
	}
	if (!timestampInWindow(poly, k)) return null;

	const pPair = resolvePolyPair(poly);
	const kPair = resolveKalshiPair(poly.sport, k);
	if (
		pPair === null ||
		kPair === null ||
		!pairMatches(poly.sport, pPair, kPair)
	) {
		return null;
	}

	const [o0, o1] = poly.outcomes;
	if (poly.sportsMarketType === "moneyline") {
		const suffix = lastDashSegment(k.ticker).trim();
		const yesSub = k.yesSubTitle;
		if (!suffix || !yesSub) return null;
		let yesTeam: string;
		if (poly.sport === "nfl" || poly.sport === "nhl") {
			const sCode = resolveProTeam(poly.sport, suffix);
			const yCode = resolveProTeam(poly.sport, yesSub);
			if (!sCode || !yCode || sCode !== yCode) return null;
			yesTeam = yCode;
		} else {
			// CFB tickers carry abbreviated suffixes (e.g. VT); match yes_sub_title strictly
			// against one of the two teams and ensure suffix aligns with event_ticker team pair.
			if (
				!cfbTeamsMatch(yesSub, kPair[0]) &&
				!cfbTeamsMatch(yesSub, kPair[1])
			) {
				return null;
			}
			const evTail = lastDashSegment(k.eventTicker).toUpperCase();
			if (!evTail.includes(suffix.toUpperCase())) return null;
			yesTeam = yesSub;
		}
		const hit0 = teamEq(poly.sport, yesTeam, o0);
		const hit1 = teamEq(poly.sport, yesTeam, o1);
		if (hit0 === hit1) return null;
		return {
			conditionId: poly.conditionId,
			kalshiTicker: k.ticker,
			seriesTicker: k.seriesTicker,
			eventTicker: k.eventTicker,
			sport: poly.sport,
			marketType: poly.sportsMarketType,
			inverted: hit1,
		};
	}

	if (poly.sportsMarketType === "spreads") {
		const polySpread = extractPolySpread(poly);
		if (polySpread === null) return null;
		const [favRaw, polyLine] = polySpread;
		const kMatch =
			KALSHI_SPREAD_RE.exec(k.yesSubTitle) ?? KALSHI_SPREAD_RE.exec(k.title);
		if (!kMatch?.[1] || !kMatch[2]) return null;
		const kFavRaw = kMatch[1].trim();
		const kLine = k.floorStrike ?? toFiniteNum(kMatch[2]);
		if (kLine === null || Math.abs(Math.abs(kLine) - polyLine) >= 0.01) {
			return null;
		}
		if (!teamEq(poly.sport, kFavRaw, favRaw)) return null;
		const hit0 = teamEq(poly.sport, favRaw, o0);
		const hit1 = teamEq(poly.sport, favRaw, o1);
		if (hit0 === hit1) return null;
		return {
			conditionId: poly.conditionId,
			kalshiTicker: k.ticker,
			seriesTicker: k.seriesTicker,
			eventTicker: k.eventTicker,
			sport: poly.sport,
			marketType: poly.sportsMarketType,
			inverted: hit1,
		};
	}

	if (poly.sportsMarketType === "totals") {
		const polyLine = extractPolyTotalLine(poly);
		if (
			polyLine === null ||
			k.floorStrike === null ||
			Math.abs(k.floorStrike - polyLine) >= 0.01
		) {
			return null;
		}
		const yesSide = detectTotalYesSide(k);
		if (yesSide === null) return null;
		const o0l = o0.toLowerCase();
		const o1l = o1.toLowerCase();
		let inverted: boolean;
		if (o0l.startsWith("over") && o1l.startsWith("under")) {
			inverted = yesSide !== "over";
		} else if (o0l.startsWith("under") && o1l.startsWith("over")) {
			inverted = yesSide !== "under";
		} else {
			return null;
		}
		return {
			conditionId: poly.conditionId,
			kalshiTicker: k.ticker,
			seriesTicker: k.seriesTicker,
			eventTicker: k.eventTicker,
			sport: poly.sport,
			marketType: poly.sportsMarketType,
			inverted,
		};
	}

	return null;
}

/**
 * Fail-closed bidirectional 1:1 matcher with sticky-first deterministic cap.
 * For `*GAME` moneylines, if exactly one Kalshi `eventTicker` yields the
 * complementary pair `(inverted=false, inverted=true)`, picks `inverted=false`.
 */
export function matchPolymarketToKalshiSd1s(
	polyCandidates: readonly PolySd1sCandidate[],
	kalshiMarkets: readonly KalshiEventMarket[],
	options?: {
		readonly maxMarkets?: number;
		readonly stickyConditionIds?: ReadonlySet<string>;
	},
): Map<string, KalshiSd1sMatch> {
	const maxMarkets = Math.max(
		0,
		options?.maxMarkets ?? DEFAULT_SD1S_MAX_MARKETS,
	);
	const sticky = options?.stickyConditionIds;

	const bySeries = new Map<string, KalshiEventMarket[]>();
	for (const k of kalshiMarkets) {
		const existing = bySeries.get(k.seriesTicker);
		if (existing) existing.push(k);
		else bySeries.set(k.seriesTicker, [k]);
	}

	const byPoly = new Map<string, KalshiSd1sMatch>();
	for (const poly of polyCandidates) {
		const expectedSeries =
			KALSHI_SD1S_SERIES_BY_SPORT[poly.sport][poly.sportsMarketType];
		const pool = bySeries.get(expectedSeries);
		if (!pool || pool.length === 0) continue;
		const hits: KalshiSd1sMatch[] = [];
		for (const k of pool) {
			const m = scorePair(poly, k);
			if (m !== null) hits.push(m);
		}
		if (hits.length === 0) continue;
		if (poly.sportsMarketType === "moneyline" && hits.length === 2) {
			const first = hits[0] as KalshiSd1sMatch;
			const second = hits[1] as KalshiSd1sMatch;
			if (
				first.eventTicker === second.eventTicker &&
				first.inverted !== second.inverted
			) {
				byPoly.set(poly.conditionId, first.inverted ? second : first);
				continue;
			}
		}
		if (hits.length === 1) {
			byPoly.set(poly.conditionId, hits[0] as KalshiSd1sMatch);
		}
	}

	// Enforce reverse uniqueness: each Kalshi ticker maps to at most one conditionId.
	const tickerCounts = new Map<string, number>();
	for (const match of byPoly.values()) {
		tickerCounts.set(
			match.kalshiTicker,
			(tickerCounts.get(match.kalshiTicker) ?? 0) + 1,
		);
	}

	const unique = new Map<string, KalshiSd1sMatch>();
	for (const [cid, match] of byPoly.entries()) {
		if (tickerCounts.get(match.kalshiTicker) === 1) {
			unique.set(cid, match);
		}
	}

	if (unique.size <= maxMarkets) {
		return unique;
	}

	const ordered = [...unique.keys()].sort((a, b) => {
		const sa = sticky?.has(a) ? 0 : 1;
		const sb = sticky?.has(b) ? 0 : 1;
		if (sa !== sb) return sa - sb;
		return a < b ? -1 : a > b ? 1 : 0;
	});
	const capped = new Map<string, KalshiSd1sMatch>();
	for (const cid of ordered.slice(0, maxMarkets)) {
		const match = unique.get(cid);
		if (match) capped.set(cid, match);
	}
	return capped;
}
