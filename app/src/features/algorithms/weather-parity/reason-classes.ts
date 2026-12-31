// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/reason-classes`
 * Purpose: Exhaustive decision reason class map for `poly.weather-parity`.
 * Scope: Pure metadata only. Lives outside `planner/` so label edits never
 *   change `WEATHER_PARITY_PLANNER_DIGEST`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077
 * @public
 */

import type { AlgorithmReasonClass } from "../contract";
import type { WeatherParityReason } from "./planner/plan";

export const WEATHER_PARITY_REASON_CLASSES = Object.freeze({
	entry_quote_placed: "acting",
	exit_quote_placed: "acting",
	post_lock_window: "expected_hold",
	no_edge: "expected_hold",
	price_out_of_band: "expected_hold",
	insufficient_slot_capacity: "expected_hold",
	already_entered_holding: "expected_hold",
	exit_window_expired_hold: "expected_hold",
	book_one_sided: "expected_hold",
	invalid_input: "failure",
	pending_dispute_review: "failure",
	market_not_accepting: "failure",
	reference_feed_missing: "failure",
	reference_feed_stale: "failure",
	reference_cdf_invalid: "failure",
	book_stale: "failure",
} as const satisfies Record<WeatherParityReason, AlgorithmReasonClass>);
