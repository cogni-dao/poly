// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/market-ranker/versions`
 * Purpose: The frozen version registry of the `market-ranker` selector
 *   (task.1791071176). An account's policy names one version in
 *   `market.version`. Every shipped version stays in the build, so paired
 *   paper arms compare selectors on one build with the quoting algorithm
 *   unchanged.
 * Scope: Pure data plus a resolver. It sits outside the digested `rules/`, so
 *   adding a version leaves `MARKET_MAKER_PLANNER_DIGEST` unchanged.
 * Invariants:
 *   - FROZEN_VERSIONS — append-only. A test pins each version's config hash
 *     and its golden selection on the real snapshots in
 *     `app/tests/fixtures/market-selector/`, so an edit to a shipped version
 *     fails CI.
 *   - CONFIG_ONLY_VERSIONS — a version is an entry here; `rules/` and
 *     `planner_digest` stay unchanged. A new term needs a new design.
 *   - ABSENT_IS_PINNED — an absent `market.version` resolves to
 *     `MARKET_RANKER_ABSENT_VERSION` forever, never to the latest version.
 *     Resolution feeds selection, the rank line and the slate only; the stored
 *     policy, `policy_hash` and the entry-witness scope hash are unchanged.
 *   - UNKNOWN_IS_REFUSED — an id not listed here resolves to null; callers
 *     refuse the policy (`config_invalid`).
 *   - MARKET_TYPES_ARE_THE_VERSION'S (task.1791071235) — the Gamma market
 *     types a version ranks are one field per version, `MARKET_RANKER_MARKET_TYPES`,
 *     beside (not inside) the digested `MarketRankerConfig`. A version without
 *     an entry has no type filter at all: `filterMarketTypes` returns its input
 *     untouched, so v1, v1.1, v1.2 and an absent `market.version` see exactly
 *     the universe they saw before. A version with an entry keeps only rows of
 *     the listed types (lowercase Gamma `sportsMarketType`).
 * Side-effects: none
 * Links: https://poly.cognidao.org/work/items/task.1791071176,
 *   https://poly.cognidao.org/knowledge/market-selector-contract
 * @public
 */

import {
	MARKET_RANKER_CONFIG,
	type MarketRankerConfig,
	type MarketRankRequest,
	type MarketRankResult,
	rankMarkets,
} from "./rules/rank-markets";

/** task.1791071235: v1.2 ranking over moneylines and totals only (no spreads). */
export const MARKET_RANKER_V1_3 = "market-ranker/v1.3";
/** task.1791071266: Pass #2/#5 pairing-rate priors, non-penalizing tight-spread curve, 120m elapsed cutoff, and moneyline/spreads/totals market types. */
export const MARKET_RANKER_V1_4 = "market-ranker/v1.4";
/** task.1791071301: v1.4 plus sport-calibrated expectedGameMinutes (NFL/CFB/NHL/CBB) and opt-in maxMarketsPerEvent=1 falsifier for RN1-O3. */
export const MARKET_RANKER_V1_5 = "market-ranker/v1.5";
/** task.1791071305: v1.5 removing megaWall penalty (liquidityCapUsd=1M, megaWallPenaltyPerDecade=0), turnover vol/liq distortion (turnoverWeight=0), and 0.50 coin-flip centrality bias (oddsCentralityWeight=0). */
export const MARKET_RANKER_V1_6 = "market-ranker/v1.6";
/** task.1791071307: v1.6 market types restricted to moneyline and totals (drops spreads). */
export const MARKET_RANKER_V1_7 = "market-ranker/v1.7";
/** task.1791071315: v1.7 blocking soccer via existing blockedSports config field (moneyline + totals, maxMarketsPerEvent=1). */
export const MARKET_RANKER_V1_8 = "market-ranker/v1.8";
/** task.1791071325: v1.8 restricted to moneyline only (blockedSports: ["soccer"], maxMarketsPerEvent=1). */
export const MARKET_RANKER_V1_9 = "market-ranker/v1.9";

const MARKET_RANKER_V1_4_CONFIG: MarketRankerConfig = Object.freeze({
	...MARKET_RANKER_CONFIG,
	leaguePriorCents: Object.freeze({
		"nba:moneyline": 5.0,
		"nba:spreads": 2.8,
		"nba:totals": 0.4,
		"soccer:moneyline": -0.25,
		"soccer:totals": -3.2,
		"soccer:spreads": -5.0,
	}),
	spreadCurveKnots: Object.freeze([
		Object.freeze([1, 1.5] as const),
		Object.freeze([2, 1.5] as const),
		Object.freeze([3, 1.25] as const),
		Object.freeze([4, 1.0] as const),
		Object.freeze([5, 0.75] as const),
		Object.freeze([6, 0.5] as const),
		Object.freeze([7, 0.25] as const),
		Object.freeze([8, 0] as const),
	]),
	maxElapsedMinutesForAdmission: 120,
});

const MARKET_RANKER_V1_5_CONFIG: MarketRankerConfig = Object.freeze({
	...MARKET_RANKER_V1_4_CONFIG,
	expectedGameMinutes: Object.freeze({
		soccer: 115,
		nba: 150,
		cbb: 135,
		nhl: 160,
		nfl: 200,
		cfb: 210,
		default: 150,
	}),
});

const MARKET_RANKER_V1_6_CONFIG: MarketRankerConfig = Object.freeze({
	...MARKET_RANKER_V1_5_CONFIG,
	liquidityCapUsd: 1_000_000,
	megaWallPenaltyPerDecade: 0,
	oddsCentralityWeight: 0,
	turnoverWeight: 0,
});

const MARKET_RANKER_V1_8_CONFIG: MarketRankerConfig = Object.freeze({
	...MARKET_RANKER_V1_6_CONFIG,
	blockedSports: Object.freeze(["soccer"]),
});

const MARKET_RANKER_V1_9_CONFIG: MarketRankerConfig = MARKET_RANKER_V1_8_CONFIG;

export const MARKET_RANKER_VERSIONS: Readonly<
	Record<string, MarketRankerConfig>
> = Object.freeze({
	/** task.1791071109..bug.5202: no market-type term (all types 0). */
	"market-ranker/v1": Object.freeze({
		...MARKET_RANKER_CONFIG,
		marketTypeScore: Object.freeze({ moneyline: 0, spreads: 0, totals: 0 }),
		unmeasuredMarketTypeScore: 0,
	}),
	/** task.1791071172 (PR #583): totals −2, spreads −1. */
	"market-ranker/v1.1": Object.freeze({
		...MARKET_RANKER_CONFIG,
		marketTypeScore: Object.freeze({ moneyline: 0, spreads: -1, totals: -2 }),
		unmeasuredMarketTypeScore: 0,
	}),
	/** task.1791071180 (PR #593): demotions withdrawn; orders as v1. */
	"market-ranker/v1.2": MARKET_RANKER_CONFIG,
	/** task.1791071235: the v1.2 ranking; its market types exclude spreads (`MARKET_RANKER_MARKET_TYPES`). */
	[MARKET_RANKER_V1_3]: MARKET_RANKER_CONFIG,
	/** task.1791071266: Pass #2/#5 pairing-rate priors, non-penalizing tight-spread curve, 120m elapsed cutoff, and moneyline/spreads/totals market types. */
	[MARKET_RANKER_V1_4]: MARKET_RANKER_V1_4_CONFIG,
	/** task.1791071301: v1.4 plus sport-calibrated expectedGameMinutes and maxMarketsPerEvent=1 (RN1-O3 falsifier). */
	[MARKET_RANKER_V1_5]: MARKET_RANKER_V1_5_CONFIG,
	/** task.1791071305: v1.5 without megaWall, turnover vol/liq distortion, or 0.50 coin-flip centrality bias (RN1-O1/O3 falsifier). */
	[MARKET_RANKER_V1_6]: MARKET_RANKER_V1_6_CONFIG,
	/** task.1791071307: v1.6 without spreads (moneyline and totals only). */
	[MARKET_RANKER_V1_7]: MARKET_RANKER_V1_6_CONFIG,
	/** task.1791071315: v1.7 blocking soccer (moneyline + totals, maxMarketsPerEvent=1). */
	[MARKET_RANKER_V1_8]: MARKET_RANKER_V1_8_CONFIG,
	/** task.1791071325: v1.8 restricted to moneyline only (blockedSports: ["soccer"], maxMarketsPerEvent=1). */
	[MARKET_RANKER_V1_9]: MARKET_RANKER_V1_9_CONFIG,
});

/**
 * Per version, the Gamma market types it ranks (lowercase). Append-only. A
 * version absent here has no type filter. An entry names the types kept, so a
 * version removes a type by leaving it out.
 */
export const MARKET_RANKER_MARKET_TYPES: Readonly<
	Record<string, readonly string[]>
> = Object.freeze({
	[MARKET_RANKER_V1_3]: Object.freeze(["moneyline", "totals"]),
	[MARKET_RANKER_V1_4]: Object.freeze(["moneyline", "spreads", "totals"]),
	[MARKET_RANKER_V1_5]: Object.freeze(["moneyline", "spreads", "totals"]),
	[MARKET_RANKER_V1_6]: Object.freeze(["moneyline", "spreads", "totals"]),
	[MARKET_RANKER_V1_7]: Object.freeze(["moneyline", "totals"]),
	[MARKET_RANKER_V1_8]: Object.freeze(["moneyline", "totals"]),
	[MARKET_RANKER_V1_9]: Object.freeze(["moneyline"]),
});

/**
 * task.1791071301: per version, maximum non-held markets allowed per non-empty
 * normalized `eventSlug`. Held markets always stay in `keep`/`live` and count
 * toward their event's cap. Absent = uncapped.
 */
export const MARKET_RANKER_MAX_MARKETS_PER_EVENT: Readonly<
	Record<string, number>
> = Object.freeze({
	[MARKET_RANKER_V1_5]: 1,
	[MARKET_RANKER_V1_6]: 1,
	[MARKET_RANKER_V1_7]: 1,
	[MARKET_RANKER_V1_8]: 1,
	[MARKET_RANKER_V1_9]: 1,
});

/** The version an account without `market.version` runs. Frozen; a test pins it. */
export const MARKET_RANKER_ABSENT_VERSION = "market-ranker/v1.2";

export interface MarketRankerVersion {
	readonly id: string;
	readonly config: MarketRankerConfig;
	/** The Gamma market types this version keeps; undefined = no type filter. */
	readonly marketTypes?: readonly string[];
	/** Maximum non-held markets per non-empty normalized eventSlug; undefined = uncapped. */
	readonly maxMarketsPerEvent?: number;
}

/** The named version, the absent pin when `version` is undefined, or null when unknown. */
export function resolveMarketRankerVersion(
	version: string | undefined,
): MarketRankerVersion | null {
	const id = version ?? MARKET_RANKER_ABSENT_VERSION;
	const config = Object.hasOwn(MARKET_RANKER_VERSIONS, id)
		? MARKET_RANKER_VERSIONS[id]
		: undefined;
	const marketTypes = Object.hasOwn(MARKET_RANKER_MARKET_TYPES, id)
		? MARKET_RANKER_MARKET_TYPES[id]
		: undefined;
	const maxMarketsPerEvent = Object.hasOwn(
		MARKET_RANKER_MAX_MARKETS_PER_EVENT,
		id,
	)
		? MARKET_RANKER_MAX_MARKETS_PER_EVENT[id]
		: undefined;
	return config
		? {
				id,
				config,
				...(marketTypes === undefined ? {} : { marketTypes }),
				...(maxMarketsPerEvent === undefined ? {} : { maxMarketsPerEvent }),
			}
		: null;
}

function compareRankIds(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeEventSlug(slug: string): string {
	return slug.trim().toLowerCase();
}

function finiteNonNegSlots(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function applyMaxMarketsPerEvent(
	base: MarketRankResult,
	request: MarketRankRequest,
	cap: number,
): MarketRankResult {
	if (cap === Number.POSITIVE_INFINITY) return base;
	const safeCap = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
	const heldIds = new Set(request.held.map((held) => held.conditionId));
	const eventCounts = new Map<string, number>();
	const seenHeld = new Set<string>();

	for (const entry of base.ranked) {
		if (!heldIds.has(entry.conditionId) || seenHeld.has(entry.conditionId)) {
			continue;
		}
		seenHeld.add(entry.conditionId);
		const slug = normalizeEventSlug(entry.eventSlug);
		if (slug.length > 0) {
			eventCounts.set(slug, (eventCounts.get(slug) ?? 0) + 1);
		}
	}

	// Canonicalize request.markets identically to rules/rank-markets.ts so
	// duplicate conflicting rows for an unranked held conditionId are deterministic.
	const canonical = [...request.markets]
		.map((market) => ({ market, key: JSON.stringify(market) }))
		.sort(
			(a, b) =>
				compareRankIds(a.market.conditionId, b.market.conditionId) ||
				compareRankIds(a.key, b.key),
		);
	for (const { market } of canonical) {
		if (!heldIds.has(market.conditionId) || seenHeld.has(market.conditionId)) {
			continue;
		}
		seenHeld.add(market.conditionId);
		const slug = normalizeEventSlug(market.eventSlug);
		if (slug.length > 0) {
			eventCounts.set(slug, (eventCounts.get(slug) ?? 0) + 1);
		}
	}

	const keptRanked: MarketRankResult["ranked"][number][] = [];
	for (const entry of base.ranked) {
		if (heldIds.has(entry.conditionId)) {
			keptRanked.push(entry);
			continue;
		}
		const slug = normalizeEventSlug(entry.eventSlug);
		if (slug.length > 0) {
			const count = eventCounts.get(slug) ?? 0;
			if (count >= safeCap) continue;
			eventCounts.set(slug, count + 1);
		}
		keptRanked.push(entry);
	}

	const ranked = keptRanked.map((entry, idx) => ({ ...entry, rank: idx + 1 }));
	const rankOf = new Map(
		ranked.map((entry) => [entry.conditionId, entry.rank]),
	);
	const keep = [...heldIds]
		.map((conditionId) => ({
			conditionId,
			rank: rankOf.get(conditionId) ?? null,
		}))
		.sort(
			(a, b) =>
				(a.rank ?? Number.POSITIVE_INFINITY) -
					(b.rank ?? Number.POSITIVE_INFINITY) ||
				compareRankIds(a.conditionId, b.conditionId),
		);
	const liveSlots = finiteNonNegSlots(request.liveSlots);
	const paperSlots = finiteNonNegSlots(request.paperSlots);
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
	return { ...base, ranked, keep, admit, live, paper };
}

/** Rank one snapshot under a resolved version; the result names that version. */
export function rankMarketsAtVersion(
	version: MarketRankerVersion,
	request: MarketRankRequest,
): MarketRankResult {
	// A version with a type set ranks only its types, so replaying a stored
	// snapshot at that version gives the lane's bytes. The lane filters first
	// (the universe, `candidates` and the rank line count the same rows), so
	// here the filter changes nothing (idempotent). No set: the request as is.
	const kept = version.marketTypes;
	const typed =
		kept === undefined
			? request
			: {
					...request,
					markets: request.markets.filter((market) =>
						kept.includes(market.marketType.trim().toLowerCase()),
					),
				};
	const base = { ...rankMarkets(typed, version.config), version: version.id };
	return version.maxMarketsPerEvent === undefined
		? base
		: applyMaxMarketsPerEvent(base, request, version.maxMarketsPerEvent);
}

/**
 * Pure: the rows a version ranks. A version without a type set gets its input
 * back untouched (the same array); one with a set keeps the rows whose
 * lowercase `sportsMarketType` it lists.
 */
export function filterMarketTypes<
	T extends { readonly sportsMarketType: string | null },
>(version: MarketRankerVersion, markets: readonly T[]): readonly T[] {
	const kept = version.marketTypes;
	if (kept === undefined) return markets;
	return markets.filter((market) =>
		kept.includes((market.sportsMarketType ?? "").trim().toLowerCase()),
	);
}

/**
 * Pure: how many rows a version's market types drop, by lowercase type (a row
 * with no type counts under ""). Undefined for a version without a type set.
 */
export function countDroppedMarketTypes(
	version: MarketRankerVersion,
	markets: readonly { readonly sportsMarketType: string | null }[],
): Readonly<Record<string, number>> | undefined {
	const kept = version.marketTypes;
	if (kept === undefined) return undefined;
	const dropped: Record<string, number> = {};
	for (const market of markets) {
		const type = (market.sportsMarketType ?? "").trim().toLowerCase();
		if (!kept.includes(type)) dropped[type] = (dropped[type] ?? 0) + 1;
	}
	return dropped;
}
