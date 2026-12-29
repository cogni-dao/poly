// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/reason-classes`
 * Purpose: Class of every maker reason code (poly-algorithm-contract §Reason classes,
 *   task.1791071228): which reasons act, which wait by rule, which are failures.
 * Scope: Pure table. Outside `planner/`, so `MARKET_MAKER_PLANNER_DIGEST` and every
 *   version identity stay unchanged.
 * Invariants:
 *   - EXHAUSTIVE: `satisfies Record<MarketMakerReason, ...>` refuses a reason with no class.
 *   - FAILURE_IS_NOT_A_CHOICE: a failure means the maker could not decide on good facts,
 *     or Poly is too slow to act. A rule that waits on good facts is `expected_hold`.
 * Side-effects: none
 * Links: work/items/task.1791071228, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import type { AlgorithmReasonClass } from "../contract";
import {
	LOGIT_OSCILLATOR_CYCLE_REASON_CLASSES,
	type LogitOscillatorCycleReason,
} from "./logit-oscillator-cycle-maker";
import type { MarketMakerReason } from "./planner/plan";
import {
	MARKET_MAKER_REWARDS_REASON_CLASSES,
	type MarketMakerRewardsReason,
} from "./rewards-overlay";
import {
	MARKET_MAKER_V3_REASON_CLASSES,
	type MarketMakerV3Reason,
} from "./v3-intelligent";

export const MARKET_MAKER_REASON_CLASSES = Object.freeze({
	// Quote reasons: the plan quotes or manages inventory by its rules.
	quoted: "acting",
	inventory_cap: "acting",
	filled_leg_pause: "acting",
	light_leg_take: "acting",
	// Refusals on good facts: the maker waits by its own rule.
	spread_too_wide: "expected_hold",
	pair_too_dear: "expected_hold",
	would_cross: "expected_hold",
	below_floor: "expected_hold",
	market_cap: "expected_hold",
	game_over: "expected_hold",
	pre_game: "expected_hold",
	other_algorithm_position: "expected_hold",
	price_velocity_pause: "expected_hold",
	extreme_odds: "expected_hold",
	post_score_pause: "expected_hold",
	depth_collapse_pause: "expected_hold",
	// A book with one empty side is a market state, not a Poly defect.
	one_sided_book: "expected_hold",
	// Poly is too slow to quote safely: an infrastructure failure.
	latency_too_slow: "failure",
	// Blocked on bad or absent facts.
	invalid_input: "failure",
	missing_facts: "failure",
	stale_facts: "failure",
	crossed_book: "failure",
	// Opt-in rewards/weather overlay reasons (task.1791071363; outside planner/).
	...MARKET_MAKER_REWARDS_REASON_CLASSES,
	// Opt-in v3 intelligent MM reasons (task.1791071405; outside planner/).
	...MARKET_MAKER_V3_REASON_CLASSES,
	// Opt-in logit oscillator cycle reasons (outside planner/).
	...LOGIT_OSCILLATOR_CYCLE_REASON_CLASSES,
} as const satisfies Record<
	| MarketMakerReason
	| MarketMakerRewardsReason
	| MarketMakerV3Reason
	| LogitOscillatorCycleReason,
	AlgorithmReasonClass
>);
