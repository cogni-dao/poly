// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/position-gap-v3/market-entry`
 * Purpose: Market-entry identities and entry venue-read ranking (story.5035).
 * Scope: Pure. Deterministic hashing only; no DB, clock, env, logger or network.
 * Invariants:
 *   - ONE_ENTRY_PER_MARKET_TOKEN — a market's entry cohort key depends only on
 *     the market and the leg, so an entered market can never be entered twice.
 *   - READS_ARE_BOUNDED — `selectEntryVenueReads` returns whole markets in rank
 *     order up to a token budget; the top market is always read whole.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/position-gap-market-entry
 * @internal
 */

import { createHash } from "node:crypto";

import type { TargetBookSnapshotV1 } from "@cogni/poly-market-provider";

import {
	POSITION_GAP_EPSILON,
	POSITION_GAP_MIN_BUY_NOTIONAL_USDC,
} from "./model";

/** Venue minimum assumed for ranking before any quote exists (5 shares, $1). */
const DEFAULT_MIN_ORDER_SHARES = 5;

/** Durable `market_entry` cohort key for one leg of an entered market. */
export function marketEntryCohortKey(
	marketKey: string,
	conditionId: string,
	tokenId: string,
): string {
	return createHash("sha256")
		.update(
			["position-gap-v3", "market_entry", marketKey, conditionId, tokenId].join(
				"\u0000",
			),
		)
		.digest("hex");
}

/**
 * Rank candidate markets for entry floor reads. A candidate is not entered,
 * has an event slug, holds no prior exposure, and passes the gate at the
 * floor (a known quote's floor, else 5 shares and $1). A market whose
 * catch-up cost exceeds the entry headroom is skipped: it cannot enter, so it
 * must not starve the read budget. Rank by catch-up cost
 * `ratio × Σ shares × VWAP` (smallest first, the planner's entry order), then
 * market key; take whole markets that fit `maxTokens` tokens, but always the
 * whole top market.
 */
export function selectEntryVenueReads(input: {
	snapshot: TargetBookSnapshotV1;
	ratio: number;
	marketGateFloorMultiple: number;
	enteredMarketKeys: ReadonlySet<string>;
	/** Condition ids where the account holds shares or any BUY exposure. */
	exposedConditionIds: ReadonlySet<string>;
	/** Venue minimums already observed, by token (e.g. from the quote cache). */
	knownFloors?: ReadonlyMap<
		string,
		Readonly<{ minOrderShares: number; minOrderUsdc: number }>
	>;
	/** `min(cash headroom, 24 h grant headroom)`; markets costing more are skipped. */
	entryHeadroomUsdc: number;
	maxTokens: number;
}): ReadonlySet<string> {
	if (!Number.isFinite(input.ratio) || input.ratio <= 0) return new Set();
	const markets = new Map<
		string,
		{ tokenIds: string[]; costUsdc: number; eligible: boolean }
	>();
	for (const condition of input.snapshot.conditions) {
		const marketKey =
			typeof condition.eventSlug === "string" && condition.eventSlug.length > 0
				? condition.eventSlug
				: null;
		if (marketKey === null || input.enteredMarketKeys.has(marketKey)) continue;
		const market = markets.get(marketKey) ?? {
			tokenIds: [],
			costUsdc: 0,
			eligible: true,
		};
		if (input.exposedConditionIds.has(condition.conditionId)) {
			market.eligible = false;
		}
		for (const token of condition.tokens) {
			if (token.shares <= POSITION_GAP_EPSILON) continue;
			const vwap = token.averagePrice;
			const mirrorShares = input.ratio * token.shares;
			const known = input.knownFloors?.get(token.tokenId);
			const floorShares =
				Number.isFinite(vwap) && vwap > 0 && vwap < 1
					? Math.max(
							known?.minOrderShares ?? DEFAULT_MIN_ORDER_SHARES,
							(known?.minOrderUsdc ?? 0) / vwap,
							POSITION_GAP_MIN_BUY_NOTIONAL_USDC / vwap,
						)
					: Number.POSITIVE_INFINITY;
			if (
				mirrorShares + POSITION_GAP_EPSILON <
				input.marketGateFloorMultiple * floorShares
			) {
				market.eligible = false;
			}
			market.tokenIds.push(token.tokenId);
			market.costUsdc += mirrorShares * (Number.isFinite(vwap) ? vwap : 0);
		}
		markets.set(marketKey, market);
	}
	const ranked = [...markets.entries()]
		.filter(
			([, market]) =>
				market.eligible &&
				market.tokenIds.length > 0 &&
				market.costUsdc <= input.entryHeadroomUsdc + POSITION_GAP_EPSILON,
		)
		.sort(
			([leftKey, left], [rightKey, right]) =>
				left.costUsdc - right.costUsdc || leftKey.localeCompare(rightKey),
		);
	const selected = new Set<string>();
	for (const [, market] of ranked) {
		if (
			selected.size > 0 &&
			selected.size + market.tokenIds.length > input.maxTokens
		) {
			continue;
		}
		for (const tokenId of market.tokenIds) selected.add(tokenId);
	}
	return selected;
}
