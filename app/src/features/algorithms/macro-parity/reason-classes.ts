// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/reason-classes`
 * Purpose: Exhaustive decision reason class map for `poly.macro-parity`.
 * Scope: Pure metadata only. Lives outside `planner/` so label edits never
 *   change `MACRO_PARITY_PLANNER_DIGEST`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078
 * @public
 */

import type { AlgorithmReasonClass } from "../contract";
import type { MacroParityReason } from "./planner/plan";

export const MACRO_PARITY_REASON_CLASSES = Object.freeze({
	entry_quote_placed: "acting",
	cross_order_placed: "acting",
	cancel_open_orders: "acting",
	exit_quote_placed: "acting",
	no_edge: "expected_hold",
	price_out_of_band: "expected_hold",
	book_one_sided: "expected_hold",
	book_spread_too_wide: "expected_hold",
	already_entered_holding: "expected_hold",
	insufficient_slot_capacity: "expected_hold",
	insufficient_top_book: "expected_hold",
	inside_release_freeze: "expected_hold",
	invalid_input: "failure",
	pending_dispute_review: "failure",
	market_not_accepting: "failure",
	reference_feed_missing: "failure",
	reference_feed_stale: "failure",
	reference_curve_invalid: "failure",
	kalshi_spread_too_wide: "failure",
	release_schedule_mismatch: "failure",
	fee_rate_exceeded: "failure",
	book_stale: "failure",
} as const satisfies Record<MacroParityReason, AlgorithmReasonClass>);
