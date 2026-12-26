// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/kalshi/kalshi-matcher`
 * Purpose: Pure, deterministic, fail-closed matcher linking Polymarket
 *   volatility candidates to open Kalshi markets across supported sports and
 *   short-horizon 15m crypto series.
 * Scope: Zero I/O, zero env vars. Subpath export only.
 * Invariants:
 *   - BIDIRECTIONAL_UNIQUE: >1 Kalshi per Poly OR >1 Poly per Kalshi fails
 *     closed (`unmatched` / `no_confident_match`).
 *   - EXACT_TEAM_PAIR: sports matches require BOTH normalized teams to match
 *     distinctly (never token overlap with digits/shared city words).
 *   - CRYPTO_15M_ONLY: requires `marketType === "updown_15m"` and explicit
 *     unambiguous Up/Down polarity (never matches "up or down" ambiguously).
 *   - SAME_UTC_GAME_DATE: sports matches require matching UTC calendar date.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071344
 * @public
 */

import type { KalshiRawMarket } from "./kalshi.types.js";

export const KALSHI_SERIES_BY_SPORT: Readonly<
	Record<string, readonly string[]>
> = {
	nba: ["KXNBAGAME", "KXNBASPREAD", "KXNBATOTAL"],
	nfl: ["KXNFLGAME", "KXNFLSPREAD", "KXNFLTOTAL"],
	nhl: ["KXNHLGAME"],
};

export const KALSHI_SERIES_BY_CRYPTO: Readonly<Record<string, string>> = {
	btc: "KXBTC15M",
	eth: "KXETH15M",
	sol: "KXSOL15M",
};

export interface PolyMatchCandidate {
	readonly conditionId: string;
	readonly marketClass: "sports_esports" | "crypto_short";
	readonly sportOrAsset: string;
	readonly marketType: string;
	readonly question: string;
	readonly outcomes: readonly [string, string];
	readonly endDateMs: number | null;
}

export interface KalshiMarketMatch {
	readonly conditionId: string;
	readonly kalshiTicker: string;
	readonly seriesTicker: string;
	readonly invertedFromVenue: boolean;
	readonly matchConfidence: number;
	readonly matchKey: string;
	readonly rawMarket: KalshiRawMarket;
}

const CITY_AND_STOP_WORDS = new Set([
	"will",
	"the",
	"win",
	"beat",
	"game",
	"match",
	"to",
	"over",
	"under",
	"spread",
	"total",
	"points",
	"goals",
	"winner",
	"o",
	"u",
	"yes",
	"no",
	"up",
	"down",
	"or",
	"in",
	"by",
	"more",
	"than",
	"at",
	"least",
	"on",
	"for",
	"of",
	"and",
	"a",
	"an",
	"1h",
	"2h",
	"los",
	"angeles",
	"new",
	"york",
	"golden",
	"state",
	"san",
	"antonio",
	"francisco",
	"diego",
	"jose",
	"bay",
	"city",
	"oklahoma",
	"salt",
	"lake",
	"kansas",
	"tampa",
	"green",
	"st",
	"louis",
	"las",
	"vegas",
	"ft",
	"fort",
	"north",
	"south",
	"west",
	"east",
	"portland",
	"trail",
]);

function normalizeTeamTokens(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/\([^)]*\)/g, " ")
		.replace(/\d+(?:\.\d+)?/g, " ")
		.replace(/[^a-z\s]/g, " ")
		.split(/\s+/)
		.filter((tok) => tok.length >= 3 && !CITY_AND_STOP_WORDS.has(tok));
}

function parseTeamPair(rawTitle: string): [string[], string[]] | null {
	const beforeColon = rawTitle.split(":")[0] ?? rawTitle;
	const cleaned = beforeColon
		.replace(/\b(?:spread|total|o\/u|over\/under|moneyline|winner)\b.*$/i, "")
		.replace(/\?+$/, "")
		.trim();
	const parts = cleaned.split(/\s+(?:vs\.?|@|at)\s+/i);
	if (parts.length !== 2) return null;
	const left = normalizeTeamTokens(parts[0] ?? "");
	const right = normalizeTeamTokens(parts[1] ?? "");
	if (left.length === 0 || right.length === 0) return null;
	return [left, right];
}

function teamSidesMatch(a: readonly string[], b: readonly string[]): boolean {
	if (a.length === 0 || b.length === 0) return false;
	const setA = new Set(a);
	const setB = new Set(b);
	// Require exact mascot/club overlap (every distinctive token of the shorter side matches).
	const [smaller, larger] =
		setA.size <= setB.size ? [setA, setB] : [setB, setA];
	for (const tok of smaller) {
		if (!larger.has(tok)) return false;
	}
	return true;
}

function teamPairsEqual(
	p: readonly [string[], string[]],
	k: readonly [string[], string[]],
): boolean {
	return (
		(teamSidesMatch(p[0], k[0]) && teamSidesMatch(p[1], k[1])) ||
		(teamSidesMatch(p[0], k[1]) && teamSidesMatch(p[1], k[0]))
	);
}

function utcDateKey(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

function extractSportsKind(
	marketType: string,
	question: string,
): "moneyline" | "spread" | "total" | null {
	const lowerType = marketType.toLowerCase();
	const lowerQ = question.toLowerCase();
	if (lowerType.includes("spread") || lowerQ.includes("spread:")) {
		return "spread";
	}
	if (
		lowerType.includes("total") ||
		lowerQ.includes("o/u") ||
		lowerQ.includes("over/under")
	) {
		return "total";
	}
	if (
		lowerType.includes("moneyline") ||
		lowerType === "ml" ||
		lowerType === "game"
	) {
		return "moneyline";
	}
	return null;
}

function extractKalshiSportsKind(
	seriesTicker: string,
): "moneyline" | "spread" | "total" | null {
	const upper = seriesTicker.toUpperCase();
	if (upper.endsWith("GAME")) return "moneyline";
	if (upper.endsWith("SPREAD")) return "spread";
	if (upper.endsWith("TOTAL")) return "total";
	return null;
}

function extractLineNumber(text: string): number | null {
	const match = text.match(/([+-]?\d+(?:\.\d+)?)\s*(?:\)|$|\s)/);
	if (!match?.[1]) return null;
	const val = Number.parseFloat(match[1]);
	return Number.isFinite(val) ? val : null;
}

function extractPolyLine(
	kind: "spread" | "total",
	question: string,
): number | null {
	if (kind === "total") {
		const m = question.match(
			/(?:o\/u|over\/under|total)\s*[:\s]*(\d+(?:\.\d+)?)/i,
		);
		return m?.[1] ? Number.parseFloat(m[1]) : null;
	}
	const m = question.match(/\(([+-]?\d+(?:\.\d+)?)\)/);
	return m?.[1] ? Math.abs(Number.parseFloat(m[1])) : null;
}

function extractKalshiLine(
	kind: "spread" | "total",
	market: KalshiRawMarket,
): number | null {
	if (
		typeof market.floor_strike === "number" &&
		Number.isFinite(market.floor_strike)
	) {
		return kind === "spread"
			? Math.abs(market.floor_strike)
			: market.floor_strike;
	}
	const parsed = extractLineNumber(market.yes_sub_title ?? market.title);
	if (parsed === null) return null;
	return kind === "spread" ? Math.abs(parsed) : parsed;
}

function inferSeriesTicker(market: KalshiRawMarket): string {
	if (market.series_ticker && market.series_ticker.trim().length > 0) {
		return market.series_ticker.trim().toUpperCase();
	}
	const dash = market.ticker.indexOf("-");
	return (
		dash > 0 ? market.ticker.slice(0, dash) : market.ticker
	).toUpperCase();
}

function resolveCryptoSeries(sportOrAsset: string): string | null {
	const key = sportOrAsset.trim().toLowerCase();
	return Object.prototype.hasOwnProperty.call(KALSHI_SERIES_BY_CRYPTO, key)
		? (KALSHI_SERIES_BY_CRYPTO[key] ?? null)
		: null;
}

function resolveSportSeries(sportOrAsset: string): readonly string[] | null {
	const key = sportOrAsset.trim().toLowerCase();
	return Object.prototype.hasOwnProperty.call(KALSHI_SERIES_BY_SPORT, key)
		? (KALSHI_SERIES_BY_SPORT[key] ?? null)
		: null;
}

function detectCryptoYesDirection(
	kalshi: KalshiRawMarket,
): "up" | "down" | null {
	const sub = (kalshi.yes_sub_title ?? "").trim().toLowerCase();
	const title = kalshi.title.trim().toLowerCase();
	// Never match ambiguous "up or down" phrasing.
	const inspect = (text: string): "up" | "down" | null => {
		if (!text || /\bup\s+or\s+down\b|\babove\s+or\s+below\b/.test(text)) {
			return null;
		}
		const hasUp = /\b(?:price\s+up|up\s+in|higher|above)\b/.test(text);
		const hasDown = /\b(?:price\s+down|down\s+in|lower|below)\b/.test(text);
		if (hasUp && !hasDown) return "up";
		if (hasDown && !hasUp) return "down";
		return null;
	};
	return inspect(sub) ?? inspect(title);
}

function detectTotalYesSide(kalshi: KalshiRawMarket): "over" | "under" | null {
	const inspect = (text: string): "over" | "under" | null => {
		const lower = text.trim().toLowerCase();
		if (!lower || /\bover\s*[/&]\s*under\b|\bover\s+or\s+under\b/.test(lower)) {
			return null;
		}
		const hasOver = /\bover\b/.test(lower);
		const hasUnder = /\bunder\b/.test(lower);
		if (hasOver && !hasUnder) return "over";
		if (hasUnder && !hasOver) return "under";
		return null;
	};
	return inspect(kalshi.yes_sub_title ?? "") ?? inspect(kalshi.title);
}

export function requiredKalshiSeriesForCandidates(
	candidates: readonly PolyMatchCandidate[],
): string[] {
	const needed = new Set<string>();
	for (const c of candidates) {
		if (c.marketClass === "crypto_short") {
			if (c.marketType !== "updown_15m") continue;
			const series = resolveCryptoSeries(c.sportOrAsset);
			if (series) needed.add(series);
		} else {
			const list = resolveSportSeries(c.sportOrAsset);
			if (!list) continue;
			const kind = extractSportsKind(c.marketType, c.question);
			if (!kind) continue;
			for (const s of list) {
				if (extractKalshiSportsKind(s) === kind) needed.add(s);
			}
		}
	}
	return [...needed].sort();
}

function scoreSinglePair(
	poly: PolyMatchCandidate,
	kalshi: KalshiRawMarket,
): {
	readonly inverted: boolean;
	readonly confidence: number;
	readonly key: string;
} | null {
	const series = inferSeriesTicker(kalshi);
	const kalshiEndRaw = kalshi.close_time ?? kalshi.expiration_time ?? "";
	const kalshiEndMs = Date.parse(kalshiEndRaw);
	if (
		poly.endDateMs === null ||
		!Number.isFinite(poly.endDateMs) ||
		!Number.isFinite(kalshiEndMs)
	) {
		return null;
	}

	if (poly.marketClass === "crypto_short") {
		if (poly.marketType !== "updown_15m") return null;
		const expectedSeries = resolveCryptoSeries(poly.sportOrAsset);
		if (!expectedSeries || series !== expectedSeries) return null;
		if (Math.abs(poly.endDateMs - kalshiEndMs) > 120_000) return null;

		const yesDir = detectCryptoYesDirection(kalshi);
		if (!yesDir) return null;

		const outcomeA = poly.outcomes[0].trim().toLowerCase();
		const outcomeB = poly.outcomes[1].trim().toLowerCase();
		const aDir =
			outcomeA === "up" || outcomeA === "yes"
				? "up"
				: outcomeA === "down" || outcomeA === "no"
					? "down"
					: null;
		const bDir =
			outcomeB === "up" || outcomeB === "yes"
				? "up"
				: outcomeB === "down" || outcomeB === "no"
					? "down"
					: null;
		if (!aDir || !bDir || aDir === bDir) return null;

		return {
			inverted: aDir !== yesDir,
			confidence: 0.95,
			key: `crypto15m:${series}:${utcDateKey(kalshiEndMs)}:${Math.round(kalshiEndMs / 60_000)}`,
		};
	}

	const allowedSeries = resolveSportSeries(poly.sportOrAsset);
	if (!allowedSeries?.includes(series)) return null;

	const polyKind = extractSportsKind(poly.marketType, poly.question);
	const kalshiKind = extractKalshiSportsKind(series);
	if (!polyKind || polyKind !== kalshiKind) return null;

	if (utcDateKey(poly.endDateMs) !== utcDateKey(kalshiEndMs)) return null;

	const polyTeams = parseTeamPair(poly.question);
	const kalshiTeams = parseTeamPair(kalshi.title);
	if (!polyTeams || !kalshiTeams || !teamPairsEqual(polyTeams, kalshiTeams)) {
		return null;
	}

	if (polyKind === "spread" || polyKind === "total") {
		const polyLine = extractPolyLine(polyKind, poly.question);
		const kalshiLine = extractKalshiLine(polyKind, kalshi);
		if (polyLine === null || kalshiLine === null) return null;
		if (Math.abs(polyLine - kalshiLine) >= 0.01) return null;
	}

	const outcomeA = poly.outcomes[0].trim().toLowerCase();
	const outcomeB = poly.outcomes[1].trim().toLowerCase();

	let inverted: boolean | null = null;
	if (polyKind === "total") {
		const yesSide = detectTotalYesSide(kalshi);
		if (!yesSide) return null;
		if (outcomeA.startsWith("over")) inverted = yesSide !== "over";
		else if (outcomeA.startsWith("under")) inverted = yesSide !== "under";
		else if (outcomeB.startsWith("over")) inverted = yesSide === "over";
		else if (outcomeB.startsWith("under")) inverted = yesSide === "under";
	} else {
		const yesSide = (kalshi.yes_sub_title ?? kalshi.title).toLowerCase();
		const aTokens = normalizeTeamTokens(outcomeA);
		const bTokens = normalizeTeamTokens(outcomeB);
		const yesTokens = normalizeTeamTokens(yesSide);
		const aHits = aTokens.length > 0 && teamSidesMatch(aTokens, yesTokens);
		const bHits = bTokens.length > 0 && teamSidesMatch(bTokens, yesTokens);
		if (aHits && !bHits) inverted = false;
		else if (bHits && !aHits) inverted = true;
	}
	if (inverted === null) return null;

	return {
		inverted,
		confidence: 0.9,
		key: `sports:${series}:${utcDateKey(kalshiEndMs)}:${kalshi.event_ticker}`,
	};
}

/**
 * Bidirectionally unique fail-closed matching across candidate lists.
 * Returns a map keyed by Polymarket `conditionId` containing ONLY unambiguous
 * 1:1 matches.
 */
export function matchPolymarketToKalshi(
	polyCandidates: readonly PolyMatchCandidate[],
	kalshiMarkets: readonly KalshiRawMarket[],
): Map<string, KalshiMarketMatch> {
	const byPoly = new Map<string, KalshiMarketMatch[]>();
	const byKalshi = new Map<string, KalshiMarketMatch[]>();

	for (const poly of polyCandidates) {
		for (const kalshi of kalshiMarkets) {
			if (kalshi.status !== "active" && kalshi.status !== "open") continue;
			const scored = scoreSinglePair(poly, kalshi);
			if (!scored) continue;
			const match: KalshiMarketMatch = {
				conditionId: poly.conditionId,
				kalshiTicker: kalshi.ticker,
				seriesTicker: inferSeriesTicker(kalshi),
				invertedFromVenue: scored.inverted,
				matchConfidence: scored.confidence,
				matchKey: scored.key,
				rawMarket: kalshi,
			};
			const polyList = byPoly.get(poly.conditionId) ?? [];
			polyList.push(match);
			byPoly.set(poly.conditionId, polyList);

			const kalshiList = byKalshi.get(kalshi.ticker) ?? [];
			kalshiList.push(match);
			byKalshi.set(kalshi.ticker, kalshiList);
		}
	}

	const resolved = new Map<string, KalshiMarketMatch>();
	for (const [conditionId, matches] of byPoly.entries()) {
		if (matches.length !== 1) continue;
		const candidate = matches[0];
		if (!candidate) continue;
		const reverse = byKalshi.get(candidate.kalshiTicker) ?? [];
		if (reverse.length !== 1) continue;
		resolved.set(conditionId, candidate);
	}
	return resolved;
}
