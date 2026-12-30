// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/reason-classes`
 * Purpose: Exhaustive decision reason class map for `poly.metar-lock`.
 * Scope: Pure metadata only. Lives outside `planner/` so label edits never
 *   change `METAR_LOCK_PLANNER_DIGEST`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5073
 * @public
 */

import type { AlgorithmReasonClass } from "../contract";
import type { MetarLockReason } from "./planner/plan";
import type { MetarDailyLowReason } from "./post-trough";

export const METAR_LOCK_REASON_CLASSES = Object.freeze({
	lock_quote_placed: "acting",
	rewarm_cancel: "acting",
	lock_expired_cancel: "acting",
	no_lock_signal: "expected_hold",
	price_below_crowd_floor: "expected_hold",
	price_banned_upper_tail: "expected_hold",
	lock_window_expired: "expected_hold",
	would_cross_book: "expected_hold",
	already_placed: "expected_hold",
	below_min_order: "expected_hold",
	stale_metar_fact: "failure",
	stale_book_fact: "failure",
	pending_dispute_review: "failure",
	invalid_input: "failure",
} as const satisfies Record<MetarLockReason, AlgorithmReasonClass>);

export const DAILY_LOW_REASON_CLASSES = Object.freeze({
	lock_quote_placed: "acting",
	recool_cancel: "acting",
	lock_expired_cancel: "acting",
	no_lock_signal: "expected_hold",
	price_below_crowd_floor: "expected_hold",
	price_banned_upper_tail: "expected_hold",
	lock_window_expired: "expected_hold",
	would_cross_book: "expected_hold",
	already_placed: "expected_hold",
	below_min_order: "expected_hold",
	stale_metar_fact: "failure",
	stale_book_fact: "failure",
	pending_dispute_review: "failure",
	invalid_input: "failure",
	contract_mode_mismatch: "failure",
} as const satisfies Record<MetarDailyLowReason, AlgorithmReasonClass>);

export const METAR_LOCK_ALL_REASON_CLASSES = Object.freeze({
	...METAR_LOCK_REASON_CLASSES,
	...DAILY_LOW_REASON_CLASSES,
} as const satisfies Record<
	MetarLockReason | MetarDailyLowReason,
	AlgorithmReasonClass
>);
