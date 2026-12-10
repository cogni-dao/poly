// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/position-gap-v3/batch-plan`
 * Purpose: One deterministic, BUY-only whole-book plan for
 *   `position-gap-v3/market-entry-v1` (story.5035).
 * Scope: Pure. No DB, clock, env, logger, metrics or network.
 * Invariants:
 *   - ENTRY_GATE — the planner alone decides entry. A market (event slug) enters
 *     whole or not at all: every leg clears `marketGateFloorMultiple × floor`
 *     on a fresh quote, the account holds nothing in it, and the catch-up fits
 *     the entry headroom. Candidates enter smallest catch-up first (more
 *     markets enter), ties by market key. A refused market yields zero intents.
 *   - RATIO_PINNED / CONFIGURED_RATIO — desired shares = market ratio × target
 *     gross shares. A new market uses the configured `ratio`; an entered market
 *     keeps the ratio it entered with. No ratio is derived from NAV or wealth.
 *   - GROSS_LEGS — both tokens of a condition are planned; neither holdings nor
 *     the target book are netted, and no BUY waits for the opposite token.
 *   - CASH_ONLY_CAP — allocation is capped by confirmed cash headroom, the
 *     grant's 24 h headroom, the per-order cap and the intent count only.
 *   - NEVER_ABOVE_TARGET / NEVER_ROUND_UP / BUY_ONLY — limits never exceed the
 *     cohort benchmark; a sub-floor gap is a named miss; no SELL exists.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/position-gap-market-entry,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @internal
 */

import { allocatePositionGapLots } from "./allocator";
import { entryLegClearsFloor, marketEntryCohortKey } from "./market-entry";
import type {
	PositionGapBookInputV1,
	PositionGapBookPlanV1,
	PositionGapBuyIntentV1,
	PositionGapCancelDirectiveV1,
	PositionGapCandidateV1,
	PositionGapHoldingV1,
	PositionGapLockedOverweightV1,
	PositionGapMarketDecisionV1,
	PositionGapMarketEntryV1,
	PositionGapMarketReasonV1,
	PositionGapOpenBuyOrderV1,
	PositionGapPriceCohortV1,
	PositionGapTargetLegV1,
	PositionGapTokenDecisionV1,
	PositionGapUnmanagedBuyExposureV1,
	PositionGapVenueConditionV1,
	PositionGapVenueQuoteV1,
} from "./model";
import {
	POSITION_GAP_ENTRY_QUOTE_MAX_AGE_MS,
	POSITION_GAP_EPSILON,
	POSITION_GAP_MAX_INTENTS_PER_PLAN,
	POSITION_GAP_MIN_BUY_NOTIONAL_USDC,
} from "./model";
import { strictBuyLimitPrice } from "./price-cohort";
import { grossTargetBook } from "./target-book";

type CandidateContext = Readonly<{
	desiredShares: number;
	heldShares: number;
	openShares: number;
	gapShares: number;
}>;

type PlanState = {
	cancellations: Map<string, PositionGapCancelDirectiveV1>;
	lockedOverweights: PositionGapLockedOverweightV1[];
	diagnostics: PositionGapTokenDecisionV1[];
	candidates: PositionGapCandidateV1[];
	candidateContexts: Map<string, CandidateContext>;
	minimumSleeves: number[];
};

type GateEvaluation = Readonly<{
	reason: PositionGapMarketReasonV1 | null;
	entryNeedUsdc: number | null;
	blockingTokenId: string | null;
}>;

/** Build one deterministic, BUY-only whole-book reconciliation plan. */
export function planPositionGapBook(
	input: PositionGapBookInputV1,
): PositionGapBookPlanV1 {
	const existingReservedUsdc = finiteNonnegativeSum(
		input.openBuyOrders.map((order) => order.reservedUsdc),
	);
	if (!validInput(input)) {
		return blockedPlan(input, existingReservedUsdc, "invalid_input");
	}
	if (input.nowMs >= input.snapshot.expiresAtMs) {
		return blockedPlan(input, existingReservedUsdc, "stale_snapshot");
	}

	const venues = uniqueMap(input.venues, (venue) => venue.conditionId);
	if (venues === undefined) {
		return blockedPlan(input, existingReservedUsdc, "invalid_input");
	}
	const venueStatus = new Map(
		[...venues].map(([conditionId, venue]) => [conditionId, venue.status]),
	);
	const book = grossTargetBook(input.snapshot, venueStatus);
	if (book.ineligibleTargetPositions.length > 0) {
		return blockedPlan(input, existingReservedUsdc, "invalid_input");
	}
	const targetCashUsdc = input.targetCashPusdUsdc + input.targetCashUsdcEUsdc;
	const targetTotalWealthUsdc = book.grossPositionValueUsdc + targetCashUsdc;
	const notionalSleeveUsdc = input.ratio * targetTotalWealthUsdc;

	const holdings = sumHoldings(input.holdings);
	const openOrders = [...input.openBuyOrders].sort(orderIdentity);
	const unmanagedBuyExposure = sumUnmanagedBuyExposure(
		input.unmanagedBuyExposure,
	);
	const state: PlanState = {
		cancellations: new Map(),
		lockedOverweights: [],
		diagnostics: [],
		candidates: [],
		candidateContexts: new Map(),
		minimumSleeves: [],
	};

	for (const conditionId of book.closedConditionIds) {
		for (const order of openOrders.filter(
			(entry) => entry.conditionId === conditionId,
		)) {
			cancel(state.cancellations, order, "condition_closed");
		}
		for (const [holdingKey, heldShares] of holdings) {
			const [heldConditionId, tokenId] = splitKey(holdingKey);
			if (
				heldConditionId !== conditionId ||
				heldShares <= POSITION_GAP_EPSILON
			) {
				continue;
			}
			state.lockedOverweights.push({
				conditionId,
				tokenId,
				desiredShares: 0,
				heldShares,
				excessShares: heldShares,
				reason: "condition_closed",
			});
		}
	}

	const activeLegKeys = new Set(
		book.legs.map((leg) => key(leg.conditionId, leg.tokenId)),
	);
	const knownCohortKeys = new Set(
		input.cohorts.map((cohort) =>
			cohortKey(cohort.conditionId, cohort.tokenId, cohort.cohortId),
		),
	);
	const closedConditionIds = new Set(book.closedConditionIds);
	for (const order of openOrders) {
		if (closedConditionIds.has(order.conditionId)) continue;
		if (
			!activeLegKeys.has(key(order.conditionId, order.tokenId)) ||
			!knownCohortKeys.has(
				cohortKey(order.conditionId, order.tokenId, order.cohortId),
			)
		) {
			cancel(state.cancellations, order, "target_reduced");
		}
	}
	for (const [holdingKey, heldShares] of holdings) {
		const [conditionId, tokenId] = splitKey(holdingKey);
		if (
			heldShares <= POSITION_GAP_EPSILON ||
			closedConditionIds.has(conditionId) ||
			activeLegKeys.has(holdingKey)
		) {
			continue;
		}
		state.lockedOverweights.push({
			conditionId,
			tokenId,
			desiredShares: 0,
			heldShares,
			excessShares: heldShares,
			reason: "filled_above_desired",
		});
	}

	// Group gross legs into markets. A condition without an event slug is its
	// own refused group: it can never be entered.
	const marketLegs = new Map<string, PositionGapTargetLegV1[]>();
	const unknownEventLegs = new Map<string, PositionGapTargetLegV1[]>();
	for (const leg of book.legs) {
		const groups = leg.marketKey === null ? unknownEventLegs : marketLegs;
		const groupKey = leg.marketKey ?? leg.conditionId;
		const group = groups.get(groupKey);
		if (group) group.push(leg);
		else groups.set(groupKey, [leg]);
	}
	const exposedConditionIds = exposedConditions({
		holdings,
		openOrders,
		unmanagedBuyExposure,
	});
	const enteredRatios = new Map(
		input.enteredMarkets.map((market) => [market.marketKey, market.ratio]),
	);
	const markets: PositionGapMarketDecisionV1[] = [];
	const entries: PositionGapMarketEntryV1[] = [];
	const followed: Array<{
		legs: readonly PositionGapTargetLegV1[];
		ratio: number;
		entryCohorts: readonly PositionGapPriceCohortV1[];
	}> = [];

	for (const [conditionId, legs] of sortedEntries(unknownEventLegs)) {
		markets.push({
			marketKey: null,
			conditionIds: [conditionId],
			reason: "market_gate_unknown_event",
			ratio: input.ratio,
			legCount: legs.length,
			entryNeedUsdc: null,
			blockingTokenId: null,
		});
		refuseLegs(legs, holdings, openOrders, state);
	}

	const candidates: Array<{
		marketKey: string;
		legs: readonly PositionGapTargetLegV1[];
		gate: GateEvaluation;
	}> = [];
	for (const [marketKey, legs] of sortedEntries(marketLegs)) {
		const pinnedRatio = enteredRatios.get(marketKey);
		if (pinnedRatio !== undefined) {
			markets.push(
				marketDecision(marketKey, legs, "market_followed", pinnedRatio),
			);
			followed.push({ legs, ratio: pinnedRatio, entryCohorts: [] });
			continue;
		}
		candidates.push({
			marketKey,
			legs,
			gate: evaluateGate({
				legs,
				ratio: input.ratio,
				floorMultiple: input.marketGateFloorMultiple,
				nowMs: input.nowMs,
				venues,
				exposedConditionIds,
			}),
		});
	}

	// Smallest catch-up first, then market key: when cash cannot cover every
	// candidate, more markets enter. Each entry consumes headroom from the
	// markets after it in this plan. Markets with missing facts sort last.
	let entryHeadroomUsdc = Math.max(
		0,
		Math.min(
			input.confirmedBuyNotionalCashHeadroomUsdc,
			input.confirmedAccountCapHeadroomUsdc,
		),
	);
	candidates.sort(
		(left, right) =>
			(left.gate.entryNeedUsdc ?? Number.POSITIVE_INFINITY) -
				(right.gate.entryNeedUsdc ?? Number.POSITIVE_INFINITY) ||
			left.marketKey.localeCompare(right.marketKey),
	);
	for (const candidate of candidates) {
		const { marketKey, legs, gate } = candidate;
		let reason = gate.reason;
		if (
			reason === null &&
			gate.entryNeedUsdc !== null &&
			gate.entryNeedUsdc > entryHeadroomUsdc + POSITION_GAP_EPSILON
		) {
			reason = "market_gate_cash";
		}
		if (reason !== null || gate.entryNeedUsdc === null) {
			markets.push({
				...marketDecision(
					marketKey,
					legs,
					reason ?? "market_gate_pending",
					input.ratio,
				),
				entryNeedUsdc: gate.entryNeedUsdc,
				blockingTokenId: gate.blockingTokenId,
			});
			refuseLegs(legs, holdings, openOrders, state);
			continue;
		}
		entryHeadroomUsdc -= gate.entryNeedUsdc;
		const entryLegs = legs.map((leg) => ({
			cohortId: marketEntryCohortKey(marketKey, leg.conditionId, leg.tokenId),
			conditionId: leg.conditionId,
			tokenId: leg.tokenId,
			targetShares: leg.shares,
			allowedMirrorShares: input.ratio * leg.shares,
			benchmarkTargetVwap: leg.averagePrice,
		}));
		entries.push({
			marketKey,
			ratio: input.ratio,
			entryNeedUsdc: gate.entryNeedUsdc,
			legs: entryLegs,
		});
		markets.push({
			...marketDecision(marketKey, legs, "market_entered", input.ratio),
			entryNeedUsdc: gate.entryNeedUsdc,
		});
		followed.push({
			legs,
			ratio: input.ratio,
			entryCohorts: entryLegs.map((leg) => ({
				cohortId: leg.cohortId,
				conditionId: leg.conditionId,
				tokenId: leg.tokenId,
				kind: "market_entry",
				allowedMirrorShares: leg.allowedMirrorShares,
				acquiredMirrorShares: 0,
				availableNewBuyShares: leg.allowedMirrorShares,
				targetVwap: leg.benchmarkTargetVwap,
			})),
		});
	}

	for (const market of followed) {
		for (const leg of market.legs) {
			planLeg({
				leg,
				ratio: market.ratio,
				cohorts: [
					...market.entryCohorts.filter(
						(cohort) => cohort.tokenId === leg.tokenId,
					),
					...input.cohorts.filter(
						(cohort) =>
							cohort.conditionId === leg.conditionId &&
							cohort.tokenId === leg.tokenId,
					),
				].sort(cohortOrder),
				venue: venues.get(leg.conditionId),
				targetTotalWealthUsdc,
				notionalSleeveUsdc,
				perOrderCapUsdc: input.confirmedPerOrderCapUsdc,
				holdings,
				unmanagedBuyExposure,
				openOrders,
				state,
			});
		}
	}

	const confirmedAllocationHeadroomUsdc = Math.max(
		0,
		Math.min(
			input.confirmedBuyNotionalCashHeadroomUsdc,
			input.confirmedAccountCapHeadroomUsdc,
		),
	);
	const lots = allocatePositionGapLots(
		state.candidates,
		confirmedAllocationHeadroomUsdc,
		Math.min(
			input.maxIntents,
			input.confirmedRemainingIntentCount,
			POSITION_GAP_MAX_INTENTS_PER_PLAN,
		),
	);
	const allocatedIds = new Set(lots.map((lot) => lot.id));
	const intents: PositionGapBuyIntentV1[] = lots.map((lot) => {
		const context = state.candidateContexts.get(lot.id);
		if (context === undefined) {
			throw new Error(`missing candidate context: ${lot.id}`);
		}
		return {
			side: "BUY",
			conditionId: lot.conditionId,
			tokenId: lot.tokenId,
			cohortId: lot.cohortId,
			cohortKind: lot.cohortKind,
			limitPrice: lot.limitPrice,
			targetVwap: lot.targetVwap,
			shares: lot.shares,
			notionalUsdc: lot.notionalUsdc,
			floorNotionalUsdc: lot.floorNotionalUsdc,
			...context,
		};
	});

	const diagnostics = state.diagnostics;
	for (let index = 0; index < diagnostics.length; index += 1) {
		const decision = diagnostics[index];
		if (
			decision !== undefined &&
			decision.cohortId !== null &&
			allocatedIds.has(candidateId(decision.tokenId, decision.cohortId))
		) {
			diagnostics[index] = { ...decision, reason: "allocated" };
		}
	}

	const newReservedUsdc = intents.reduce(
		(sum, intent) => sum + intent.notionalUsdc,
		0,
	);
	const sortedCancellations = [...state.cancellations.values()].sort(
		orderIdentity,
	);
	const status =
		intents.length > 0 || sortedCancellations.length > 0 || entries.length > 0
			? "ready"
			: "no_feasible_position";

	return {
		version: 1,
		status,
		blockReason: null,
		snapshotId: input.snapshot.snapshotId,
		targetWallet: input.snapshot.targetWallet,
		eligibleNetNavUsdc: book.grossPositionValueUsdc,
		targetCompleteSetValueUsdc: book.completeSetShares,
		targetCashPusdUsdc: input.targetCashPusdUsdc,
		targetCashUsdcEUsdc: input.targetCashUsdcEUsdc,
		targetCashUsdc,
		targetTotalWealthUsdc,
		targetCashObservedBlock: input.targetCashObservedBlock,
		scale: input.ratio,
		sleeveBudgetUsdc: notionalSleeveUsdc,
		existingReservedUsdc,
		newReservedUsdc,
		actualWalletCashUsdc: input.actualWalletCashUsdc,
		confirmedBuyNotionalCashHeadroomUsdc:
			input.confirmedBuyNotionalCashHeadroomUsdc,
		confirmedAllocationHeadroomUsdc,
		remainingBuyNotionalCashHeadroomUsdc: Math.max(
			0,
			input.confirmedBuyNotionalCashHeadroomUsdc - newReservedUsdc,
		),
		intents,
		cancellations: sortedCancellations,
		lockedOverweights: state.lockedOverweights.sort(positionIdentity),
		diagnostics: diagnostics.sort(decisionIdentity),
		markets: markets.sort(marketIdentity),
		entries: entries.sort((left, right) =>
			left.marketKey.localeCompare(right.marketKey),
		),
		minimumFeasibleSleeveUsdc:
			state.minimumSleeves.length > 0
				? Math.min(...state.minimumSleeves)
				: null,
	};
}

/**
 * The entry gate for one market not yet entered. Precedence when several
 * facts fail: prior holding, then a leg below the shared entry floor, then
 * missing or stale facts. Cash is checked by the caller, in entry order.
 */
function evaluateGate(params: {
	legs: readonly PositionGapTargetLegV1[];
	ratio: number;
	floorMultiple: number;
	nowMs: number;
	venues: ReadonlyMap<string, PositionGapVenueConditionV1>;
	exposedConditionIds: ReadonlySet<string>;
}): GateEvaluation {
	const { legs, ratio, floorMultiple, nowMs, venues, exposedConditionIds } =
		params;
	if (legs.some((leg) => exposedConditionIds.has(leg.conditionId))) {
		return {
			reason: "market_gate_prior_holding",
			entryNeedUsdc: null,
			blockingTokenId: null,
		};
	}
	let pendingTokenId: string | null = null;
	let belowFloorTokenId: string | null = null;
	let entryNeedUsdc = 0;
	for (const leg of legs) {
		const vwap = leg.averagePrice;
		if (!Number.isFinite(vwap) || vwap <= 0 || vwap >= 1) {
			pendingTokenId ??= leg.tokenId;
			continue;
		}
		const venue = venues.get(leg.conditionId);
		const quote = venue?.quotes.find((entry) => entry.tokenId === leg.tokenId);
		const usableQuote = quote !== undefined && validQuote(quote) ? quote : null;
		// The floor test needs no fresh quote: the universal floor is known, and
		// any valid quote (even a stale one) can only raise it. So a sub-floor
		// market is refused as such, not left pending on a quote never read.
		if (
			!entryLegClearsFloor({
				ratio,
				targetShares: leg.shares,
				vwap,
				floorMultiple,
				quote: usableQuote,
			})
		) {
			belowFloorTokenId ??= leg.tokenId;
		}
		if (
			venue?.status !== "accepting_orders" ||
			usableQuote === null ||
			usableQuote.observedAtMs > nowMs ||
			nowMs - usableQuote.observedAtMs > POSITION_GAP_ENTRY_QUOTE_MAX_AGE_MS
		) {
			pendingTokenId ??= leg.tokenId;
		}
		entryNeedUsdc += ratio * leg.shares * vwap;
	}
	if (belowFloorTokenId !== null) {
		return {
			reason: "market_gate_leg_below_floor",
			entryNeedUsdc: pendingTokenId === null ? entryNeedUsdc : null,
			blockingTokenId: belowFloorTokenId,
		};
	}
	if (pendingTokenId !== null) {
		return {
			reason: "market_gate_pending",
			entryNeedUsdc: null,
			blockingTokenId: pendingTokenId,
		};
	}
	return { reason: null, entryNeedUsdc, blockingTokenId: null };
}

function marketDecision(
	marketKey: string,
	legs: readonly PositionGapTargetLegV1[],
	reason: PositionGapMarketReasonV1,
	ratio: number,
): PositionGapMarketDecisionV1 {
	return {
		marketKey,
		conditionIds: [...new Set(legs.map((leg) => leg.conditionId))].sort(),
		reason,
		ratio,
		legCount: legs.length,
		entryNeedUsdc: null,
		blockingTokenId: null,
	};
}

/** A refused market: no BUY, its owned orders cancel, holdings are overweight. */
function refuseLegs(
	legs: readonly PositionGapTargetLegV1[],
	holdings: ReadonlyMap<string, number>,
	openOrders: readonly PositionGapOpenBuyOrderV1[],
	state: PlanState,
): void {
	for (const leg of legs) {
		const heldShares = holdings.get(key(leg.conditionId, leg.tokenId)) ?? 0;
		for (const order of openOrders.filter(
			(entry) =>
				entry.conditionId === leg.conditionId && entry.tokenId === leg.tokenId,
		)) {
			cancel(state.cancellations, order, "target_reduced");
		}
		if (heldShares > POSITION_GAP_EPSILON) {
			state.lockedOverweights.push({
				conditionId: leg.conditionId,
				tokenId: leg.tokenId,
				desiredShares: 0,
				heldShares,
				excessShares: heldShares,
				reason: "filled_above_desired",
			});
		}
		state.diagnostics.push(
			decision(leg, null, "market_not_entered", 0, heldShares, 0, 0),
		);
	}
}

function planLeg(params: {
	leg: PositionGapTargetLegV1;
	ratio: number;
	cohorts: readonly PositionGapPriceCohortV1[];
	venue: PositionGapVenueConditionV1 | undefined;
	targetTotalWealthUsdc: number;
	notionalSleeveUsdc: number;
	perOrderCapUsdc: number;
	holdings: ReadonlyMap<string, number>;
	unmanagedBuyExposure: ReadonlyMap<string, number>;
	openOrders: readonly PositionGapOpenBuyOrderV1[];
	state: PlanState;
}): void {
	const {
		leg,
		ratio,
		cohorts,
		venue,
		targetTotalWealthUsdc,
		notionalSleeveUsdc,
		perOrderCapUsdc,
		holdings,
		unmanagedBuyExposure,
		openOrders,
		state,
	} = params;
	const tokenKey = key(leg.conditionId, leg.tokenId);
	const heldTotal = holdings.get(tokenKey) ?? 0;
	const unmanagedOpenShares = unmanagedBuyExposure.get(tokenKey) ?? 0;
	const targetScaledShares = leg.shares * ratio;

	if (cohorts.length === 0) {
		state.diagnostics.push(
			decision(leg, null, "missing_cohort", targetScaledShares, heldTotal),
		);
		if (heldTotal > POSITION_GAP_EPSILON) {
			state.lockedOverweights.push({
				conditionId: leg.conditionId,
				tokenId: leg.tokenId,
				desiredShares: 0,
				heldShares: heldTotal,
				excessShares: heldTotal,
				reason: "filled_above_desired",
			});
		}
		for (const order of openOrders.filter(
			(entry) =>
				entry.conditionId === leg.conditionId && entry.tokenId === leg.tokenId,
		)) {
			cancel(state.cancellations, order, "target_reduced");
		}
		return;
	}

	// A leg with no entry cohort opened after the market was entered.
	const lateLeg = !cohorts.some((cohort) => cohort.kind === "market_entry");
	let remainingTargetDesired = targetScaledShares;
	let totalCohortDesired = 0;
	const assignments: Array<{
		cohort: PositionGapPriceCohortV1;
		desiredShares: number;
		heldShares: number;
		unmanagedOpenShares: number;
	}> = [];
	for (const cohort of cohorts) {
		if (!validCohort(cohort)) {
			state.diagnostics.push(
				decision(leg, cohort.cohortId, "invalid_cohort", 0, 0),
			);
			for (const order of openOrders.filter(
				(entry) =>
					entry.conditionId === leg.conditionId &&
					entry.tokenId === leg.tokenId &&
					entry.cohortId === cohort.cohortId,
			)) {
				cancel(state.cancellations, order, "target_reduced");
			}
			continue;
		}
		const desiredShares = Math.max(
			0,
			Math.min(cohort.allowedMirrorShares, remainingTargetDesired),
		);
		remainingTargetDesired -= desiredShares;
		totalCohortDesired += desiredShares;
		assignments.push({
			cohort,
			desiredShares,
			heldShares: 0,
			unmanagedOpenShares: 0,
		});
	}

	// First honor durable cohort attribution, but never beyond wallet truth.
	let remainingHeld = heldTotal;
	for (const assignment of assignments) {
		const attributed = Math.min(
			assignment.cohort.acquiredMirrorShares,
			assignment.desiredShares,
			remainingHeld,
		);
		assignment.heldShares = attributed;
		remainingHeld -= attributed;
	}
	// Any wallet shares lacking durable provenance offset the strictest cohort
	// first. This is conservative and permutation-independent.
	for (const assignment of assignments) {
		const unattributed = Math.min(
			assignment.desiredShares - assignment.heldShares,
			remainingHeld,
		);
		assignment.heldShares += unattributed;
		remainingHeld -= unattributed;
	}
	// Account-wide ledger/venue BUY exposure has no PGv3 cohort provenance.
	// Offset the strictest cohorts first, exactly like unattributed holdings.
	let remainingUnmanagedOpen = unmanagedOpenShares;
	for (const assignment of assignments) {
		const assigned = Math.min(
			Math.max(0, assignment.desiredShares - assignment.heldShares),
			remainingUnmanagedOpen,
		);
		assignment.unmanagedOpenShares = assigned;
		remainingUnmanagedOpen -= assigned;
	}

	let candidateSelected = false;
	for (const assignment of assignments) {
		const selected = planCohort({
			leg,
			lateLeg,
			cohort: assignment.cohort,
			desiredShares: assignment.desiredShares,
			heldShares: assignment.heldShares,
			venue,
			notionalSleeveUsdc,
			targetTotalWealthUsdc,
			unmanagedOpenShares: assignment.unmanagedOpenShares,
			perOrderCapUsdc,
			candidateAllowed: !candidateSelected,
			openOrders,
			state,
		});
		candidateSelected ||= selected;
	}

	if (heldTotal > totalCohortDesired + POSITION_GAP_EPSILON) {
		state.lockedOverweights.push({
			conditionId: leg.conditionId,
			tokenId: leg.tokenId,
			desiredShares: totalCohortDesired,
			heldShares: heldTotal,
			excessShares: heldTotal - totalCohortDesired,
			reason: "filled_above_desired",
		});
	}
}

function planCohort(params: {
	leg: PositionGapTargetLegV1;
	lateLeg: boolean;
	cohort: PositionGapPriceCohortV1;
	desiredShares: number;
	heldShares: number;
	venue: PositionGapVenueConditionV1 | undefined;
	notionalSleeveUsdc: number;
	targetTotalWealthUsdc: number;
	unmanagedOpenShares: number;
	perOrderCapUsdc: number;
	candidateAllowed: boolean;
	openOrders: readonly PositionGapOpenBuyOrderV1[];
	state: PlanState;
}): boolean {
	const {
		leg,
		lateLeg,
		cohort,
		desiredShares,
		heldShares,
		venue,
		notionalSleeveUsdc,
		targetTotalWealthUsdc,
		unmanagedOpenShares,
		perOrderCapUsdc,
		candidateAllowed,
		openOrders,
		state,
	} = params;
	const { cancellations, diagnostics, candidates, candidateContexts } = state;
	const cohortOrders = openOrders.filter(
		(order) =>
			order.conditionId === leg.conditionId &&
			order.tokenId === leg.tokenId &&
			order.cohortId === cohort.cohortId,
	);
	const quote = venue?.quotes.find((entry) => entry.tokenId === leg.tokenId);
	// The benchmark is frozen on the cohort: the target's VWAP at entry for a
	// catch-up, the target fill price for a follow buy.
	const targetVwap = cohort.targetVwap;
	const strictCap =
		quote === undefined
			? undefined
			: strictBuyLimitPrice({
					targetVwap,
					bestAsk: null,
					tickSize: quote.tickSize,
				});

	for (const order of cohortOrders) {
		if (
			strictCap?.ok === true &&
			order.limitPrice > strictCap.price + POSITION_GAP_EPSILON
		) {
			cancel(cancellations, order, "price_cap_lowered");
		}
	}

	let retained = cohortOrders.filter(
		(order) => !cancellations.has(order.orderId),
	);
	const maxOpenShares = Math.max(
		0,
		desiredShares - heldShares - unmanagedOpenShares,
	);
	let retainedShares = sumShares(retained);
	for (const order of [...retained].sort(cancelPreference)) {
		if (retainedShares <= maxOpenShares + POSITION_GAP_EPSILON) break;
		cancel(cancellations, order, "target_reduced");
		retainedShares -= order.remainingShares;
	}
	retained = retained.filter((order) => !cancellations.has(order.orderId));
	const openShares = sumShares(retained) + unmanagedOpenShares;
	const gapShares = Math.min(
		Math.max(0, desiredShares - heldShares - openShares),
		cohort.availableNewBuyShares,
	);
	const targetWeight =
		targetTotalWealthUsdc > POSITION_GAP_EPSILON
			? (leg.shares * leg.markPrice) / targetTotalWealthUsdc
			: 0;
	const hadCancellation = cohortOrders.some((order) =>
		cancellations.has(order.orderId),
	);
	const row = (
		reason: PositionGapTokenDecisionV1["reason"],
	): PositionGapTokenDecisionV1 =>
		decision(
			leg,
			cohort.cohortId,
			reason,
			desiredShares,
			heldShares,
			openShares,
			gapShares,
			targetWeight,
		);

	if (gapShares <= POSITION_GAP_EPSILON || hadCancellation) {
		diagnostics.push({ ...row("no_gap"), targetVwap });
		return false;
	}
	if (venue?.status !== "accepting_orders") {
		diagnostics.push(
			row(venue?.status === "closed" ? "condition_closed" : "venue_unknown"),
		);
		return false;
	}
	if (quote === undefined || !validQuote(quote)) {
		diagnostics.push(row("invalid_quote"));
		return false;
	}
	const limit = strictBuyLimitPrice({
		targetVwap,
		bestAsk: quote.bestAsk,
		tickSize: quote.tickSize,
	});
	if (!limit.ok) {
		diagnostics.push(row("invalid_quote"));
		return false;
	}

	const floorNotionalUsdc = Math.max(
		POSITION_GAP_MIN_BUY_NOTIONAL_USDC,
		quote.minOrderUsdc,
		quote.minOrderShares * limit.price,
	);
	const floorShares = floorNotionalUsdc / limit.price;
	if (perOrderCapUsdc + POSITION_GAP_EPSILON < floorNotionalUsdc) {
		diagnostics.push({
			...row("per_order_cap"),
			limitPrice: limit.price,
			targetVwap,
			floorNotionalUsdc,
		});
		return false;
	}
	// The notional sleeve (`ratio × target total wealth`) at which this floor
	// would clear. Reported only when the ratio, not stale cohort provenance,
	// is what blocks the leg.
	const scaledFloorSleeveUsdc =
		((heldShares + openShares + floorShares) * targetTotalWealthUsdc) /
		leg.shares;
	const minimumSleeveUsdc =
		cohort.allowedMirrorShares + POSITION_GAP_EPSILON >=
			heldShares + openShares + floorShares ||
		scaledFloorSleeveUsdc > notionalSleeveUsdc + POSITION_GAP_EPSILON
			? scaledFloorSleeveUsdc
			: null;
	if (minimumSleeveUsdc !== null && Number.isFinite(minimumSleeveUsdc)) {
		state.minimumSleeves.push(minimumSleeveUsdc);
	}
	const priced = {
		limitPrice: limit.price,
		targetVwap,
		floorNotionalUsdc,
		minimumSleeveUsdc,
	};
	if (gapShares + POSITION_GAP_EPSILON < floorShares) {
		// Never rounded up: a named miss. A leg opened after entry is late.
		diagnostics.push({
			...row(lateLeg ? "late_leg_below_floor" : "below_market_floor"),
			...priced,
		});
		return false;
	}
	if (!candidateAllowed) {
		diagnostics.push({ ...row("cohort_waiting"), ...priced });
		return false;
	}

	const id = candidateId(leg.tokenId, cohort.cohortId);
	const maxNotionalUsdc = Math.min(gapShares * limit.price, perOrderCapUsdc);
	const maxShares = maxNotionalUsdc / limit.price;
	if (maxShares + POSITION_GAP_EPSILON < floorShares) {
		return false;
	}
	candidates.push({
		id,
		conditionId: leg.conditionId,
		tokenId: leg.tokenId,
		cohortId: cohort.cohortId,
		cohortKind: cohort.kind,
		targetWeight,
		limitPrice: limit.price,
		targetVwap,
		maxNotionalUsdc,
		maxShares,
		floorShares,
		floorNotionalUsdc,
	});
	candidateContexts.set(id, {
		desiredShares,
		heldShares,
		openShares,
		gapShares,
	});
	diagnostics.push({ ...row("allocation_headroom"), ...priced });
	return true;
}

function blockedPlan(
	input: PositionGapBookInputV1,
	existingReservedUsdc: number,
	blockReason: "invalid_input" | "stale_snapshot",
): PositionGapBookPlanV1 {
	return {
		version: 1,
		status: "blocked",
		blockReason,
		snapshotId: input.snapshot.snapshotId,
		targetWallet: input.snapshot.targetWallet,
		eligibleNetNavUsdc: 0,
		targetCompleteSetValueUsdc: 0,
		targetCashPusdUsdc: finiteOrZero(input.targetCashPusdUsdc),
		targetCashUsdcEUsdc: finiteOrZero(input.targetCashUsdcEUsdc),
		targetCashUsdc:
			finiteOrZero(input.targetCashPusdUsdc) +
			finiteOrZero(input.targetCashUsdcEUsdc),
		targetTotalWealthUsdc: 0,
		targetCashObservedBlock: Number.isSafeInteger(input.targetCashObservedBlock)
			? input.targetCashObservedBlock
			: 0,
		scale: finiteOrZero(input.ratio),
		sleeveBudgetUsdc: 0,
		existingReservedUsdc,
		newReservedUsdc: 0,
		actualWalletCashUsdc: finiteOrZero(input.actualWalletCashUsdc),
		confirmedBuyNotionalCashHeadroomUsdc: finiteOrZero(
			input.confirmedBuyNotionalCashHeadroomUsdc,
		),
		confirmedAllocationHeadroomUsdc: 0,
		remainingBuyNotionalCashHeadroomUsdc: finiteOrZero(
			input.confirmedBuyNotionalCashHeadroomUsdc,
		),
		intents: [],
		cancellations: [],
		lockedOverweights: [],
		diagnostics: [],
		markets: [],
		entries: [],
		minimumFeasibleSleeveUsdc: null,
	};
}

function validInput(input: PositionGapBookInputV1): boolean {
	const finiteNonnegative = [
		input.nowMs,
		input.targetCashPusdUsdc,
		input.targetCashUsdcEUsdc,
		input.actualWalletCashUsdc,
		input.confirmedBuyNotionalCashHeadroomUsdc,
		input.confirmedAccountCapHeadroomUsdc,
		input.confirmedPerOrderCapUsdc,
	];
	return (
		input.snapshot.version === 1 &&
		Number.isFinite(input.ratio) &&
		input.ratio > 0 &&
		Number.isFinite(input.marketGateFloorMultiple) &&
		input.marketGateFloorMultiple >= 1 &&
		Array.isArray(input.enteredMarkets) &&
		validEnteredMarkets(input.enteredMarkets) &&
		input.snapshot.complete === true &&
		finiteNonnegative.every((value) => Number.isFinite(value) && value >= 0) &&
		Number.isInteger(input.maxIntents) &&
		input.maxIntents >= 0 &&
		Number.isInteger(input.confirmedRemainingIntentCount) &&
		input.confirmedRemainingIntentCount >= 0 &&
		input.holdings.every(validHolding) &&
		input.unmanagedBuyExposure.every(validUnmanagedBuyExposure) &&
		Number.isSafeInteger(input.targetCashObservedBlock) &&
		input.targetCashObservedBlock > 0 &&
		input.targetCashObservedBlock ===
			input.snapshot.refreshStats.sourceMaxSyncedBlock &&
		input.openBuyOrders.every(validOpenOrder) &&
		uniqueCohortIds(input.cohorts)
	);
}

function validEnteredMarkets(
	markets: PositionGapBookInputV1["enteredMarkets"],
): boolean {
	const seen = new Set<string>();
	for (const market of markets) {
		if (
			typeof market.marketKey !== "string" ||
			market.marketKey.length === 0 ||
			seen.has(market.marketKey) ||
			!Number.isFinite(market.ratio) ||
			market.ratio <= 0
		) {
			return false;
		}
		seen.add(market.marketKey);
	}
	return true;
}

function validUnmanagedBuyExposure(
	exposure: PositionGapUnmanagedBuyExposureV1,
): boolean {
	return (
		exposure.conditionId.length > 0 &&
		exposure.tokenId.length > 0 &&
		Number.isFinite(exposure.remainingShares) &&
		exposure.remainingShares >= 0 &&
		(exposure.source === "account_ledger" || exposure.source === "venue")
	);
}

function validHolding(holding: PositionGapHoldingV1): boolean {
	return (
		holding.conditionId.length > 0 &&
		holding.tokenId.length > 0 &&
		Number.isFinite(holding.shares) &&
		holding.shares >= 0
	);
}

function validOpenOrder(order: PositionGapOpenBuyOrderV1): boolean {
	return (
		order.orderId.length > 0 &&
		order.conditionId.length > 0 &&
		order.tokenId.length > 0 &&
		order.cohortId.length > 0 &&
		Number.isFinite(order.remainingShares) &&
		order.remainingShares >= 0 &&
		Number.isFinite(order.reservedUsdc) &&
		order.reservedUsdc >= 0 &&
		Number.isFinite(order.limitPrice) &&
		order.limitPrice > 0 &&
		order.limitPrice < 1
	);
}

function validCohort(cohort: PositionGapPriceCohortV1): boolean {
	return (
		cohort.cohortId.length > 0 &&
		cohort.conditionId.length > 0 &&
		cohort.tokenId.length > 0 &&
		(cohort.kind === "market_entry" || cohort.kind === "forward") &&
		Number.isFinite(cohort.allowedMirrorShares) &&
		cohort.allowedMirrorShares >= 0 &&
		Number.isFinite(cohort.acquiredMirrorShares) &&
		cohort.acquiredMirrorShares >= 0 &&
		Number.isFinite(cohort.availableNewBuyShares) &&
		cohort.availableNewBuyShares >= 0 &&
		Number.isFinite(cohort.targetVwap) &&
		cohort.targetVwap > 0 &&
		cohort.targetVwap < 1
	);
}

function validQuote(quote: PositionGapVenueQuoteV1): boolean {
	return (
		Number.isFinite(quote.tickSize) &&
		quote.tickSize > 0 &&
		Number.isFinite(quote.minOrderShares) &&
		quote.minOrderShares > 0 &&
		Number.isFinite(quote.minOrderUsdc) &&
		quote.minOrderUsdc >= 0 &&
		Number.isFinite(quote.observedAtMs) &&
		quote.observedAtMs >= 0 &&
		(quote.bestAsk === null ||
			(Number.isFinite(quote.bestAsk) &&
				quote.bestAsk > 0 &&
				quote.bestAsk < 1))
	);
}

/** Gross holdings per (condition, token). Never netted across a condition. */
function sumHoldings(
	holdings: readonly PositionGapHoldingV1[],
): ReadonlyMap<string, number> {
	const result = new Map<string, number>();
	for (const holding of holdings) {
		const holdingKey = key(holding.conditionId, holding.tokenId);
		result.set(holdingKey, (result.get(holdingKey) ?? 0) + holding.shares);
	}
	return result;
}

function sumUnmanagedBuyExposure(
	exposure: readonly PositionGapUnmanagedBuyExposureV1[],
): ReadonlyMap<string, number> {
	const result = new Map<string, number>();
	for (const entry of exposure) {
		const entryKey = key(entry.conditionId, entry.tokenId);
		result.set(entryKey, (result.get(entryKey) ?? 0) + entry.remainingShares);
	}
	return result;
}

/** Conditions where the account holds shares or any BUY exposure. */
function exposedConditions(params: {
	holdings: ReadonlyMap<string, number>;
	openOrders: readonly PositionGapOpenBuyOrderV1[];
	unmanagedBuyExposure: ReadonlyMap<string, number>;
}): ReadonlySet<string> {
	const result = new Set<string>();
	for (const [holdingKey, shares] of params.holdings) {
		if (shares > POSITION_GAP_EPSILON) result.add(splitKey(holdingKey)[0]);
	}
	for (const order of params.openOrders) result.add(order.conditionId);
	for (const [exposureKey, shares] of params.unmanagedBuyExposure) {
		if (shares > POSITION_GAP_EPSILON) result.add(splitKey(exposureKey)[0]);
	}
	return result;
}

function cancel(
	cancellations: Map<string, PositionGapCancelDirectiveV1>,
	order: PositionGapOpenBuyOrderV1,
	reason: PositionGapCancelDirectiveV1["reason"],
): void {
	if (cancellations.has(order.orderId)) return;
	cancellations.set(order.orderId, {
		orderId: order.orderId,
		conditionId: order.conditionId,
		tokenId: order.tokenId,
		cohortId: order.cohortId,
		reason,
		reservedUsdc: order.reservedUsdc,
	});
}

function decision(
	position: PositionGapTargetLegV1,
	cohortId: string | null,
	reason: PositionGapTokenDecisionV1["reason"],
	desiredShares: number,
	heldShares: number,
	openShares = 0,
	gapShares = Math.max(0, desiredShares - heldShares - openShares),
	targetWeight = 0,
): PositionGapTokenDecisionV1 {
	return {
		conditionId: position.conditionId,
		tokenId: position.tokenId,
		cohortId,
		reason,
		desiredShares,
		heldShares,
		openShares,
		gapShares,
		targetWeight,
		limitPrice: null,
		targetVwap: null,
		floorNotionalUsdc: null,
		minimumSleeveUsdc: null,
	};
}

function candidateId(tokenId: string, cohortId: string): string {
	return `${tokenId}\u0000${cohortId}`;
}

function key(conditionId: string, tokenId: string): string {
	return `${conditionId}\u0000${tokenId}`;
}

function cohortKey(
	conditionId: string,
	tokenId: string,
	cohortId: string,
): string {
	return `${conditionId}\u0000${tokenId}\u0000${cohortId}`;
}

function splitKey(value: string): readonly [string, string] {
	const separator = value.indexOf("\u0000");
	return [value.slice(0, separator), value.slice(separator + 1)];
}

function sortedEntries<T>(map: ReadonlyMap<string, T>): Array<[string, T]> {
	return [...map.entries()].sort(([left], [right]) =>
		left.localeCompare(right),
	);
}

function uniqueMap<T>(
	values: readonly T[],
	getKey: (value: T) => string,
): Map<string, T> | undefined {
	const result = new Map<string, T>();
	for (const value of values) {
		const valueKey = getKey(value);
		if (result.has(valueKey)) return undefined;
		result.set(valueKey, value);
	}
	return result;
}

function finiteNonnegativeSum(values: readonly number[]): number {
	if (values.some((value) => !Number.isFinite(value) || value < 0)) return 0;
	return values.reduce((sum, value) => sum + value, 0);
}

function finiteOrZero(value: number): number {
	return Number.isFinite(value) && value >= 0 ? value : 0;
}

function sumShares(orders: readonly PositionGapOpenBuyOrderV1[]): number {
	return orders.reduce((sum, order) => sum + order.remainingShares, 0);
}

function orderIdentity(
	left: PositionGapOpenBuyOrderV1 | PositionGapCancelDirectiveV1,
	right: PositionGapOpenBuyOrderV1 | PositionGapCancelDirectiveV1,
): number {
	return (
		left.conditionId.localeCompare(right.conditionId) ||
		left.tokenId.localeCompare(right.tokenId) ||
		left.cohortId.localeCompare(right.cohortId) ||
		left.orderId.localeCompare(right.orderId)
	);
}

function cancelPreference(
	left: PositionGapOpenBuyOrderV1,
	right: PositionGapOpenBuyOrderV1,
): number {
	return (
		right.limitPrice - left.limitPrice ||
		left.orderId.localeCompare(right.orderId)
	);
}

function cohortOrder(
	left: PositionGapPriceCohortV1,
	right: PositionGapPriceCohortV1,
): number {
	return (
		left.targetVwap - right.targetVwap ||
		left.cohortId.localeCompare(right.cohortId)
	);
}

function uniqueCohortIds(
	cohorts: readonly PositionGapPriceCohortV1[],
): boolean {
	const seen = new Set<string>();
	for (const cohort of cohorts) {
		const cohortKey = key(cohort.tokenId, cohort.cohortId);
		if (seen.has(cohortKey)) return false;
		seen.add(cohortKey);
	}
	return true;
}

function positionIdentity(
	left: PositionGapLockedOverweightV1,
	right: PositionGapLockedOverweightV1,
): number {
	return (
		left.conditionId.localeCompare(right.conditionId) ||
		left.tokenId.localeCompare(right.tokenId)
	);
}

function marketIdentity(
	left: PositionGapMarketDecisionV1,
	right: PositionGapMarketDecisionV1,
): number {
	return (
		(left.marketKey ?? "").localeCompare(right.marketKey ?? "") ||
		(left.conditionIds[0] ?? "").localeCompare(right.conditionIds[0] ?? "")
	);
}

function decisionIdentity(
	left: PositionGapTokenDecisionV1,
	right: PositionGapTokenDecisionV1,
): number {
	return (
		left.conditionId.localeCompare(right.conditionId) ||
		left.tokenId.localeCompare(right.tokenId) ||
		(left.cohortId ?? "").localeCompare(right.cohortId ?? "")
	);
}
