// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-maker-facts-feed`
 * Purpose: The one adapter seam between the market-data facts of slice 1a
 *   (task.1791071064: BookTop per token from `book` / `price_change` frames,
 *   token metadata, `SportsEventState` game state) and the market-maker
 *   planner's own snapshot types (`MarketMakerFactsFeed`).
 * Scope: Wiring. Returns `null` while no provider stream exists, so the quote
 *   session never starts on guessed facts; the container logs
 *   `facts_feed_unavailable`.
 * Invariants:
 *   - PLANNER_OWNS_ITS_TYPES — provider types stop here; the planner and the
 *     session see only `MarketMakerMarketFacts`.
 *   - UNKNOWN_IS_UNAVAILABLE — a token without a frame maps to `book: null`, a
 *     token without metadata to `metadata: null`, an unknown game to `null`.
 * Side-effects: none today.
 * Links: task.1791071064, task.1791071054
 * @internal
 */

import type {
	MarketMakerAssignment,
	MarketMakerFactsFeed,
} from "@/features/copy-trade/market-maker-runtime";

/**
 * Build the facts feed for one assignment. Finished when task.1791071064
 * merges: subscribe its market-channel stream to the assignment's two tokens
 * and map each BookTop, metadata and game-state fact into the planner types.
 */
export function createMarketMakerFactsFeed(
	_assignment: MarketMakerAssignment,
): MarketMakerFactsFeed | null {
	return null;
}
