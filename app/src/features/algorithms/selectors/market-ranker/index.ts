// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/market-ranker`
 * Purpose: Pure barrel of the `market-ranker` market selector (story.5052):
 *   the account policy's `market.kind: "ranked_universe"` selects it.
 * Scope: Pure. Re-exports the frozen rule file; adds the selector id.
 * Invariants:
 *   - RULES_ARE_DIGESTED — `rules/` stays flat; each consuming family's
 *     planner digest covers its files by name (market-maker:
 *     `runtime/planner-digest.ts`).
 *   - FROZEN_VERSIONS — `versions.ts` (outside the digested `rules/`) holds
 *     every shipped version; an account names one in `market.version`
 *     (task.1791071176). `MARKET_RANKER_VERSION` is the rule file's own id,
 *     equal to `MARKET_RANKER_ABSENT_VERSION`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract
 * @public
 */

/** The selector id that `poly.market_maker.rank` lines carry. */
export const MARKET_RANKER_SELECTOR_ID = "market-ranker";

export {
	type HeldMarket,
	type HeldMarketVerdict,
	isMarketAdmissibleForV1,
	MARKET_RANKER_CONFIG,
	MARKET_RANKER_VERSION,
	type MarketAdmissionStage,
	type MarketRankerConfig,
	type MarketRankInput,
	type MarketRankRequest,
	type MarketRankResult,
	type RankedMarket,
	rankMarkets,
	scoreMarket,
} from "./rules/rank-markets";
export {
	countDroppedMarketTypes,
	filterMarketTypes,
	MARKET_RANKER_ABSENT_VERSION,
	MARKET_RANKER_MARKET_TYPES,
	MARKET_RANKER_MAX_MARKETS_PER_EVENT,
	MARKET_RANKER_V1_3,
	MARKET_RANKER_V1_5,
	MARKET_RANKER_V1_6,
	MARKET_RANKER_V1_7,
	MARKET_RANKER_V1_8,
	MARKET_RANKER_V1_9,
	MARKET_RANKER_VERSIONS,
	type MarketRankerVersion,
	rankMarketsAtVersion,
	resolveMarketRankerVersion,
} from "./versions";
