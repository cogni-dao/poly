// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/reason-classes`
 * Purpose: Exhaustive decision reason class map for `poly.rewards-maker` v0.
 * Scope: Pure metadata only. Outside `planner/` so `planner/` stays minimal.
 * @public
 */

import type { AlgorithmReasonClass } from "../contract";
import type { RewardsMakerReason } from "./planner/plan";

export const REWARDS_MAKER_REASON_CLASSES = Object.freeze({
	quote_active: "acting",
	inventory_skew_single_side: "acting",
	quote_hold: "expected_hold",
	not_accepting_orders: "expected_hold",
	weather_floor_eliminated: "expected_hold",
	mid_out_of_boost_band: "expected_hold",
	spread_outside_rewards_band: "expected_hold",
	near_expiry: "expected_hold",
	market_cap_reached: "expected_hold",
	below_min_notional: "expected_hold",
	regime_freeze: "expected_hold",
	stale_facts: "failure",
	invalid_input: "failure",
} as const satisfies Record<RewardsMakerReason, AlgorithmReasonClass>);
