// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/entry-config`
 * Purpose: The maker config the runtime lane reads: the planner config plus the
 *   lane-only entry fields. Lives outside `planner/` on purpose: a field added
 *   to `planner/plan.ts` re-keys `MARKET_MAKER_PLANNER_DIGEST`.
 * Scope: Types only. Zero I/O.
 * Invariants:
 *   - ABSENT_IS_OLD: no `entryPhase` means today's start-of-game entry, and the
 *     field is never defaulted (a default would change every stored `config_hash`).
 *   - LANE_ONLY: the planner never reads `entryPhase`.
 * Side-effects: none
 * Links: task.1791071225, https://poly.cognidao.org/knowledge/market-maker-entry-policy
 * @public
 */

import type { MarketMakerV3Config } from "./v3-intelligent";

/**
 * `live`: the lane may enter a game already in play (an arm experiment;
 * an account that leaves it unset keeps the start-of-game entry).
 * `always_open_until_expiry`: non-sports expiry pools (task.1791071363) skip
 * sports pre-start/period gating and quote until `minHoursToExpiry`.
 */
export type MarketMakerEntryPhase = "live" | "always_open_until_expiry";

export type MarketMakerEntryConfig = MarketMakerV3Config & {
	readonly entryPhase?: MarketMakerEntryPhase | undefined;
	/** bug.5275: 1 keeps the last good game read across one failed poll; absent or 0 = today. */
	readonly gameMissedPollsHeld?: 0 | 1 | undefined;
};
