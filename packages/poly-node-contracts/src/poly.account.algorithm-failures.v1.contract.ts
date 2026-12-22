// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.algorithm-failures.v1.contract`
 * Purpose: Wire contract for `poly.account.algorithm-failures.v1` (task.1791071228, hub
 *   `poly-algorithm-contract` §Reason classes): one account's saved decision rows of one
 *   algorithm in a bounded window, grouped by mode, outcome and reason, each with its class.
 *   Failures rank first, so a human or an agent reads the algorithm's top issues.
 * Scope: Pure Zod metadata only. No DB, no env, no handler.
 * Invariants:
 *   - BOUNDED_READ: `since` is required, the window is at most 7 days, the scan reads at most
 *     `scan_cap` newest rows; a capped scan sets `complete: false` and `scanned_since`.
 *   - CLASS_FROM_CODE: `class` comes from the family's reason map, never a model.
 *     `unclassified` means no map covers the reason; it ranks right after failures.
 *   - CLOSED_TIME_ONLY: time in state counts only closed intervals, whose both ends are
 *     saved rows of the same market and quote session. A market's last row in the scan is
 *     an open tail (`open_markets`), never time. Time before the first row in the window
 *     is not counted.
 *   - DECISIONS_ARE_CHANGES: a maker saves a row only when its plan signature (reason and
 *     detail) changes, so `decisions` counts saved changes, not occurrences.
 *   - SILENT_FAILURES_ARE_INVISIBLE: a throw or lane drop that writes no row does not
 *     appear here; an empty failure list is not proof of health.
 * Side-effects: none
 * Links: work/items/task.1791071228, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import { z } from "zod";

const IsoTimestampSchema = z.string().datetime({ offset: true });

export const POLY_ALGORITHM_FAILURES_MAX_WINDOW_DAYS = 7;
/**
 * Newest rows scanned per call. A 7-day failure read needs more history than the
 * dashboard's latest-row-per-market scan (5,000 rows); 20,000 scalar-key rows stay
 * inside the 5 s statement timeout on the tape index (proved by EXPLAIN at validation).
 */
export const POLY_ALGORITHM_FAILURES_SCAN_CAP = 20_000;
export const POLY_ALGORITHM_FAILURES_DEFAULT_LIMIT = 20;
export const POLY_ALGORITHM_FAILURES_MAX_LIMIT = 50;

/** Rank order: failures first, then unclassified, holds, acting. */
export const POLY_ALGORITHM_DECISION_CLASSES = [
	"failure",
	"unclassified",
	"expected_hold",
	"acting",
] as const;
export type PolyAlgorithmDecisionClass =
	(typeof POLY_ALGORITHM_DECISION_CLASSES)[number];

export const PolyAccountAlgorithmFailuresQuerySchema = z
	.object({
		billing_account_id: z.string().uuid(),
		/** A dotted algorithm family id, e.g. `poly.market-maker.two-sided`. */
		algorithm_id: z
			.string()
			.max(80)
			.regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/, "dotted algorithm family id"),
		since: IsoTimestampSchema,
		/** Defaults to now (capped at `since` plus the maximum window). */
		until: IsoTimestampSchema.optional(),
		/** Most reason rows returned, after ranking. */
		limit: z.coerce
			.number()
			.int()
			.min(1)
			.max(POLY_ALGORITHM_FAILURES_MAX_LIMIT)
			.default(POLY_ALGORITHM_FAILURES_DEFAULT_LIMIT),
	})
	.refine(
		(q) => q.until === undefined || Date.parse(q.since) < Date.parse(q.until),
		{ message: "`since` must be before `until`", path: ["since"] },
	)
	.refine(
		(q) =>
			q.until === undefined ||
			Date.parse(q.until) - Date.parse(q.since) <=
				POLY_ALGORITHM_FAILURES_MAX_WINDOW_DAYS * 86_400_000,
		{ message: "window longer than 7 days", path: ["until"] },
	);
export type PolyAccountAlgorithmFailuresQuery = z.infer<
	typeof PolyAccountAlgorithmFailuresQuerySchema
>;

const DecisionClassSchema = z.enum(POLY_ALGORITHM_DECISION_CLASSES);

export const PolyAlgorithmFailureReasonRowSchema = z.object({
	class: DecisionClassSchema,
	/** `live` or `paper`, as stamped on the decision row. */
	mode: z.string(),
	/** `placed`, `skipped` or `error`. */
	outcome: z.string(),
	/** Null only for a decision saved with no reason. */
	reason: z.string().nullable(),
	/** Saved decision changes; a maker saves one only when its plan signature changes. */
	decisions: z.number().int().nonnegative(),
	/** Distinct markets with at least one such row. */
	markets: z.number().int().nonnegative(),
	/** Seconds in this state over closed intervals (same market and session) inside the window. */
	seconds_in_state: z.number().nonnegative(),
	/** Markets whose last scanned row is this state: still in it, or stopped without a closing row. */
	open_markets: z.number().int().nonnegative(),
	first_at: z.string(),
	last_at: z.string(),
	/** Up to three condition ids that showed this state. */
	sample_condition_ids: z.array(z.string()),
});
export type PolyAlgorithmFailureReasonRow = z.infer<
	typeof PolyAlgorithmFailureReasonRowSchema
>;

export const PolyAlgorithmFailureClassTotalSchema = z.object({
	class: DecisionClassSchema,
	decisions: z.number().int().nonnegative(),
	seconds_in_state: z.number().nonnegative(),
	open_markets: z.number().int().nonnegative(),
});

export const PolyAccountAlgorithmFailuresResponseSchema = z.object({
	billing_account_id: z.string(),
	algorithm_id: z.string(),
	since: z.string(),
	until: z.string(),
	/** False when the scan hit `scan_cap`; then only `[scanned_since, until)` was read. */
	complete: z.boolean(),
	scanned_rows: z.number().int().nonnegative(),
	scan_cap: z.number().int().positive(),
	/** Oldest decision time read; null when the window held no rows. */
	scanned_since: z.string().nullable(),
	/** One row per class present, in rank order. */
	totals: z.array(PolyAlgorithmFailureClassTotalSchema),
	/** Ranked: class order, then closed time in state, open markets, markets. */
	reasons: z.array(PolyAlgorithmFailureReasonRowSchema),
	/** Reason rows left out by `limit`. */
	omitted_reasons: z.number().int().nonnegative(),
});
export type PolyAccountAlgorithmFailuresResponse = z.infer<
	typeof PolyAccountAlgorithmFailuresResponseSchema
>;

export const polyAccountAlgorithmFailuresOperation = {
	id: "poly.account.algorithm-failures.v1",
	summary:
		"One algorithm's decision reasons in a window (at most 7 days), each classed failure, hold or acting, failures ranked first",
	input: PolyAccountAlgorithmFailuresQuerySchema,
	output: PolyAccountAlgorithmFailuresResponseSchema,
} as const;
