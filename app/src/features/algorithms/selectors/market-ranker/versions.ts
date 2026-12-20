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
 *   - REWEIGHT_IS_DATA — a version that re-weights existing terms is an entry
 *     here. A new term or fact is rule code: weight 0 in every shipped
 *     version, and the digest re-keys once.
 *   - ABSENT_IS_PINNED — an absent `market.version` resolves to
 *     `MARKET_RANKER_ABSENT_VERSION` forever, never to the latest version.
 *     Resolution feeds selection, the rank line and the slate only; the stored
 *     policy, `policy_hash` and the entry-witness scope hash are unchanged.
 *   - UNKNOWN_IS_REFUSED — an id not listed here resolves to null; callers
 *     refuse the policy (`config_invalid`).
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
});

/** The version an account without `market.version` runs. Frozen; a test pins it. */
export const MARKET_RANKER_ABSENT_VERSION = "market-ranker/v1.2";

export interface MarketRankerVersion {
	readonly id: string;
	readonly config: MarketRankerConfig;
}

/** The named version, the absent pin when `version` is undefined, or null when unknown. */
export function resolveMarketRankerVersion(
	version: string | undefined,
): MarketRankerVersion | null {
	const id = version ?? MARKET_RANKER_ABSENT_VERSION;
	const config = Object.hasOwn(MARKET_RANKER_VERSIONS, id)
		? MARKET_RANKER_VERSIONS[id]
		: undefined;
	return config ? { id, config } : null;
}

/** Rank one snapshot under a resolved version; the result names that version. */
export function rankMarketsAtVersion(
	version: MarketRankerVersion,
	request: MarketRankRequest,
): MarketRankResult {
	return { ...rankMarkets(request, version.config), version: version.id };
}
