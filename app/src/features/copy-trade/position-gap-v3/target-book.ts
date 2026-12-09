// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/position-gap-v3/target-book`
 * Purpose: Read a validated target book as gross legs grouped by market.
 * Scope: Pure. No DB, clock, env, logger or network.
 * Invariants:
 *   - GROSS_LEGS (story.5035) — every token with target shares above zero is a
 *     leg. Complete sets are never netted: the return of a market divides by
 *     gross cost, so netting copies the payoff but not the return.
 *   - MARKET_IS_EVENT — a leg's market is its condition's event slug; a null
 *     slug yields `marketKey: null`, which the planner never enters.
 *   - CLOSED_LEAVES_THE_BOOK — only an authoritative `closed` venue state
 *     removes a condition.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/position-gap-market-entry
 * @internal
 */

import type { TargetBookSnapshotV1 } from "@cogni/poly-market-provider";

import type {
	PositionGapTargetBookV1,
	PositionGapTargetLegV1,
	PositionGapVenueStatusV1,
} from "./model";
import { POSITION_GAP_EPSILON } from "./model";

export function grossTargetBook(
	snapshot: TargetBookSnapshotV1,
	venueStatusByCondition: ReadonlyMap<string, PositionGapVenueStatusV1>,
): PositionGapTargetBookV1 {
	const legs: PositionGapTargetLegV1[] = [];
	const closedConditionIds: string[] = [];
	const ineligibleTargetPositions: PositionGapTargetBookV1["ineligibleTargetPositions"][number][] =
		[];
	let completeSetShares = 0;

	for (const condition of [...snapshot.conditions].sort((left, right) =>
		left.conditionId.localeCompare(right.conditionId),
	)) {
		const [left, right] = condition.tokens;
		completeSetShares += Math.min(left.shares, right.shares);
		if (venueStatusByCondition.get(condition.conditionId) === "closed") {
			closedConditionIds.push(condition.conditionId);
			continue;
		}
		const marketKey =
			typeof condition.eventSlug === "string" && condition.eventSlug.length > 0
				? condition.eventSlug
				: null;
		for (const token of [left, right].sort((a, b) =>
			a.tokenId.localeCompare(b.tokenId),
		)) {
			if (token.shares <= POSITION_GAP_EPSILON) continue;
			if (!Number.isFinite(token.markPrice) || token.markPrice <= 0) {
				ineligibleTargetPositions.push({
					conditionId: condition.conditionId,
					tokenId: token.tokenId,
					reason: "invalid_mark_price",
				});
				continue;
			}
			legs.push({
				conditionId: condition.conditionId,
				tokenId: token.tokenId,
				oppositeTokenId: token.oppositeTokenId,
				marketKey,
				shares: token.shares,
				markPrice: token.markPrice,
				averagePrice: token.averagePrice,
				negativeRisk: condition.negativeRisk,
			});
		}
	}

	legs.sort(
		(left, right) =>
			left.conditionId.localeCompare(right.conditionId) ||
			left.tokenId.localeCompare(right.tokenId),
	);
	return {
		legs,
		grossPositionValueUsdc: legs.reduce(
			(sum, leg) => sum + leg.shares * leg.markPrice,
			0,
		),
		completeSetShares,
		closedConditionIds,
		ineligibleTargetPositions,
	};
}
