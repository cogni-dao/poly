// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure contracts for the buy-only, whole-book position-gap planner.
 *
 * story.5035 (`position-gap-v3/market-entry-v1`): the planner copies gross
 * target legs at a configured ratio `k`. A market (one event slug) is entered
 * only when every target leg clears the entry gate; its ratio is then pinned
 * and every leg is followed to the close. Target-book truth stays separate
 * from venue truth: an unknown venue cannot create an order, and only an
 * authoritative `closed` state removes a condition from the book.
 * Design: https://poly.cognidao.org/knowledge/position-gap-market-entry
 */

import type { TargetBookSnapshotV1 } from "@cogni/poly-market-provider";

export type PositionGapVenueStatusV1 =
	| "accepting_orders"
	| "closed"
	| "unknown";

export type PositionGapVenueQuoteV1 = Readonly<{
	tokenId: string;
	/** `null` means a valid but empty ask book. */
	bestAsk: number | null;
	tickSize: number;
	minOrderShares: number;
	minOrderUsdc: number;
	/**
	 * Run fact: when the runtime read this quote. The planner, not the cache,
	 * applies the entry freshness rule (`POSITION_GAP_ENTRY_QUOTE_MAX_AGE_MS`).
	 */
	observedAtMs: number;
}>;

export type PositionGapVenueConditionV1 = Readonly<{
	conditionId: string;
	status: PositionGapVenueStatusV1;
	quotes: readonly PositionGapVenueQuoteV1[];
}>;

/**
 * Quantity and price provenance are frozen together. `allowedMirrorShares`
 * is an already-authorized mirror quantity: a denominator or mark change may
 * reduce it through current target state, but can never manufacture more.
 */
/**
 * `market_entry` = the catch-up entitlement written when a market is entered;
 * `forward` = growth from a target BUY after entry, at the pinned ratio.
 */
export type PositionGapCohortKindV1 = "market_entry" | "forward";

export type PositionGapPriceCohortV1 = Readonly<{
	cohortId: string;
	conditionId: string;
	tokenId: string;
	kind: PositionGapCohortKindV1;
	allowedMirrorShares: number;
	/** Durable fills attributed to this cohort; planner clamps to wallet truth. */
	acquiredMirrorShares: number;
	/** Durable entitlement not yet consumed by a fill or active BUY reservation. */
	availableNewBuyShares: number;
	targetVwap: number;
}>;

export type PositionGapHoldingV1 = Readonly<{
	conditionId: string;
	tokenId: string;
	shares: number;
}>;

/**
 * BUY exposure that already exists outside the PGv3-managed order set.
 * It offsets a gap, but PGv3 never cancels it because it does not own it.
 */
export type PositionGapUnmanagedBuyExposureV1 = Readonly<{
	conditionId: string;
	tokenId: string;
	remainingShares: number;
	source: "account_ledger" | "venue";
}>;

export type PositionGapOpenBuyOrderV1 = Readonly<{
	orderId: string;
	conditionId: string;
	tokenId: string;
	cohortId: string;
	remainingShares: number;
	reservedUsdc: number;
	limitPrice: number;
}>;

/** A durably entered market and its pinned ratio (from `market_entry` cohorts). */
export type PositionGapEnteredMarketV1 = Readonly<{
	/** Event slug of the market. */
	marketKey: string;
	/** Ratio `k` pinned when the market was entered. */
	ratio: number;
}>;

export type PositionGapBookInputV1 = Readonly<{
	nowMs: number;
	snapshot: TargetBookSnapshotV1;
	/** Config `ratio`: the `k` used for markets this plan enters. Never derived. */
	ratio: number;
	/** Config `market_gate_floor_multiple`: each entry leg needs this many floors. */
	marketGateFloorMultiple: number;
	/** Markets entered earlier, each with its pinned ratio. */
	enteredMarkets: readonly PositionGapEnteredMarketV1[];
	/** pUSD held by the target custody address at the snapshot source block. */
	targetCashPusdUsdc: number;
	/** Legacy USDC.e held by the target custody address at the same block. */
	targetCashUsdcEUsdc: number;
	/** Block shared by both target cash reads and the Data API source proof. */
	targetCashObservedBlock: number;
	/** Human-visible raw wallet collateral, never used directly for allocation. */
	actualWalletCashUsdc: number;
	/**
	 * Confirmed BUY notional allowed by wallet collateral after executor buffer
	 * semantics (`requiredBuyCollateralAtomic`). Canceled cash is not added.
	 */
	confirmedBuyNotionalCashHeadroomUsdc: number;
	/** Confirmed remaining account/grant placement authority (24 h headroom). */
	confirmedAccountCapHeadroomUsdc: number;
	/** Defense-in-depth ceiling for each newly emitted order. */
	confirmedPerOrderCapUsdc: number;
	/** Confirmed hourly/intent-count capacity remaining for this account. */
	confirmedRemainingIntentCount: number;
	maxIntents: number;
	venues: readonly PositionGapVenueConditionV1[];
	cohorts: readonly PositionGapPriceCohortV1[];
	holdings: readonly PositionGapHoldingV1[];
	openBuyOrders: readonly PositionGapOpenBuyOrderV1[];
	unmanagedBuyExposure: readonly PositionGapUnmanagedBuyExposureV1[];
}>;

/** One gross target leg: a token the target holds, never netted against its opposite. */
export type PositionGapTargetLegV1 = Readonly<{
	conditionId: string;
	tokenId: string;
	oppositeTokenId: string;
	/** Event slug of the leg's market; null means the market is never entered. */
	marketKey: string | null;
	shares: number;
	markPrice: number;
	/** Target VWAP of the leg: the catch-up benchmark at market entry. */
	averagePrice: number;
	negativeRisk: boolean;
}>;

export type PositionGapTargetBookV1 = Readonly<{
	legs: readonly PositionGapTargetLegV1[];
	/** Marked value of every gross leg on an open condition. */
	grossPositionValueUsdc: number;
	/** Diagnostic only: matched YES+NO shares on open and closed conditions. */
	completeSetShares: number;
	closedConditionIds: readonly string[];
	ineligibleTargetPositions: readonly Readonly<{
		conditionId: string;
		tokenId: string;
		reason: "invalid_mark_price";
	}>[];
}>;

export type PositionGapCandidateV1 = Readonly<{
	id: string;
	conditionId: string;
	tokenId: string;
	cohortId: string;
	cohortKind: PositionGapCohortKindV1;
	targetWeight: number;
	limitPrice: number;
	targetVwap: number;
	maxNotionalUsdc: number;
	maxShares: number;
	floorShares: number;
	floorNotionalUsdc: number;
}>;

export type PositionGapAllocatedLotV1 = PositionGapCandidateV1 &
	Readonly<{
		shares: number;
		notionalUsdc: number;
	}>;

export type PositionGapBuyIntentV1 = Readonly<{
	side: "BUY";
	conditionId: string;
	tokenId: string;
	cohortId: string;
	cohortKind: PositionGapCohortKindV1;
	limitPrice: number;
	targetVwap: number;
	shares: number;
	notionalUsdc: number;
	floorNotionalUsdc: number;
	desiredShares: number;
	heldShares: number;
	openShares: number;
	gapShares: number;
}>;

export type PositionGapCancellationReasonV1 =
	| "condition_closed"
	| "price_cap_lowered"
	| "target_reduced";

export type PositionGapCancelDirectiveV1 = Readonly<{
	orderId: string;
	conditionId: string;
	tokenId: string;
	cohortId: string;
	reason: PositionGapCancellationReasonV1;
	reservedUsdc: number;
}>;

export type PositionGapLockedOverweightV1 = Readonly<{
	conditionId: string;
	tokenId: string;
	desiredShares: number;
	heldShares: number;
	excessShares: number;
	reason: "filled_above_desired" | "condition_closed";
}>;

export type PositionGapDecisionReasonV1 =
	| "allocated"
	| "allocation_headroom"
	| "below_market_floor"
	| "cohort_waiting"
	| "condition_closed"
	| "invalid_target_mark"
	| "invalid_cohort"
	| "invalid_quote"
	| "late_leg_below_floor"
	| "market_not_entered"
	| "missing_cohort"
	| "no_gap"
	| "per_order_cap"
	| "venue_unknown";

export type PositionGapTokenDecisionV1 = Readonly<{
	conditionId: string;
	tokenId: string;
	cohortId: string | null;
	reason: PositionGapDecisionReasonV1;
	desiredShares: number;
	heldShares: number;
	openShares: number;
	gapShares: number;
	targetWeight: number;
	limitPrice: number | null;
	targetVwap: number | null;
	floorNotionalUsdc: number | null;
	/** Notional sleeve (`ratio × target total wealth`) at which the floor clears. */
	minimumSleeveUsdc: number | null;
}>;

/** Why a market was entered, followed, or refused this plan. */
export type PositionGapMarketReasonV1 =
	| "market_entered"
	| "market_followed"
	| "market_gate_cash"
	| "market_gate_leg_below_floor"
	| "market_gate_pending"
	| "market_gate_prior_holding"
	| "market_gate_unknown_event";

export type PositionGapMarketDecisionV1 = Readonly<{
	/** Event slug; null for a condition without one (refused alone). */
	marketKey: string | null;
	conditionIds: readonly string[];
	reason: PositionGapMarketReasonV1;
	/** Pinned ratio for an entered market, else the configured ratio. */
	ratio: number;
	legCount: number;
	/** `Σ ratio × shares × VWAP` over the legs, when every leg had valid facts. */
	entryNeedUsdc: number | null;
	/** The first leg that failed the floor or freshness test, if any. */
	blockingTokenId: string | null;
}>;

export type PositionGapMarketEntryLegV1 = Readonly<{
	/** Deterministic `market_entry` cohort key the runtime persists verbatim. */
	cohortId: string;
	conditionId: string;
	tokenId: string;
	targetShares: number;
	allowedMirrorShares: number;
	benchmarkTargetVwap: number;
}>;

/** One market this plan enters; the runtime writes its cohorts before placing. */
export type PositionGapMarketEntryV1 = Readonly<{
	marketKey: string;
	ratio: number;
	entryNeedUsdc: number;
	legs: readonly PositionGapMarketEntryLegV1[];
}>;

export type PositionGapPlanBlockReasonV1 = "invalid_input" | "stale_snapshot";

export type PositionGapBookPlanV1 = Readonly<{
	version: 1;
	status: "ready" | "no_feasible_position" | "blocked";
	blockReason: PositionGapPlanBlockReasonV1 | null;
	snapshotId: string;
	targetWallet: string;
	/** Gross marked target position value (complete sets are no longer netted). */
	eligibleNetNavUsdc: number;
	/** Diagnostic: matched YES+NO target shares valued at $1 per set. */
	targetCompleteSetValueUsdc: number;
	targetCashPusdUsdc: number;
	targetCashUsdcEUsdc: number;
	targetCashUsdc: number;
	targetTotalWealthUsdc: number;
	targetCashObservedBlock: number;
	/** The configured ratio `k` for markets entered by this plan. */
	scale: number;
	/** Diagnostic notional sleeve: `ratio × target total wealth`. Never a cap. */
	sleeveBudgetUsdc: number;
	existingReservedUsdc: number;
	newReservedUsdc: number;
	actualWalletCashUsdc: number;
	confirmedBuyNotionalCashHeadroomUsdc: number;
	confirmedAllocationHeadroomUsdc: number;
	remainingBuyNotionalCashHeadroomUsdc: number;
	intents: readonly PositionGapBuyIntentV1[];
	cancellations: readonly PositionGapCancelDirectiveV1[];
	lockedOverweights: readonly PositionGapLockedOverweightV1[];
	diagnostics: readonly PositionGapTokenDecisionV1[];
	markets: readonly PositionGapMarketDecisionV1[];
	entries: readonly PositionGapMarketEntryV1[];
	minimumFeasibleSleeveUsdc: number | null;
}>;

export const POSITION_GAP_MAX_INTENTS_PER_PLAN = 8;
export const POSITION_GAP_EPSILON = 1e-9;
/** An entry leg's floor quote must be at most this old at `nowMs`. */
export const POSITION_GAP_ENTRY_QUOTE_MAX_AGE_MS = 10 * 60_000;
/** Polymarket's effective minimum marketable GTC notional. */
export const POSITION_GAP_MIN_BUY_NOTIONAL_USDC = 1;
