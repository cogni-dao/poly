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

import type { MarketMakerConfig } from "./planner/plan";

/**
 * `live`: the lane may enter a game already in play (a paper-arm experiment;
 * production accounts leave it unset and keep the start-of-game entry).
 */
export type MarketMakerEntryPhase = "live";

export type MarketMakerEntryConfig = MarketMakerConfig & {
	readonly entryPhase?: MarketMakerEntryPhase | undefined;
};
