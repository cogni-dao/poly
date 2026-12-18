// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/twin/skew`
 * Purpose: Fold the twin follower's state journal into hours of version skew over a
 *   half-open window (task.1791071152, metric `twin-version-skew-7d`).
 * Scope: Pure. Rows come in; hours come out.
 * Invariants:
 *   - UNKNOWN_COUNTS_AS_SKEW: `skew`, `unknown` and every uncovered instant count. Only `match`
 *     and `source_off` do not (paper-metric-set (d)).
 *   - ROW_COVERAGE_IS_BOUNDED: a row covers `[started_at, min(next started_at, last_seen_at +
 *     TWIN_ROW_GRACE_MS))`. A dead follower leaves a gap, never a silent extension.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @public
 */

export const TWIN_STATES = ["match", "skew", "unknown", "source_off"] as const;
export type TwinState = (typeof TWIN_STATES)[number];

export const TWIN_STATE_REASONS = [
	"planner",
	"config",
	"policy",
	"twin_off",
	"twin_unknown",
	"source_unknown",
] as const;
export type TwinStateReason = (typeof TWIN_STATE_REASONS)[number];

/** The follower refreshes `last_seen_at` at most this often while the state holds. */
export const TWIN_ROW_REFRESH_MS = 120_000;
/** A row covers this long past its last refresh: one refresh, one tick, 30 s slack. */
export const TWIN_ROW_GRACE_MS = 210_000;

export interface TwinStateRow {
	readonly startedAt: number;
	readonly lastSeenAt: number;
	readonly state: TwinState;
	readonly reason: string | null;
}

export interface TwinSkewFold {
	/** Counted time: `skew` + `unknown` + uncovered. */
	readonly skewMs: number;
	readonly matchMs: number;
	readonly sourceOffMs: number;
	/** Part of `skewMs` with no journal row at all (before the first row, or follower gaps). */
	readonly uncoveredMs: number;
	/** Counted time by reason; uncovered time is under `uncovered`. */
	readonly byReasonMs: Readonly<Record<string, number>>;
}

export function foldTwinSkew(
	rows: readonly TwinStateRow[],
	window: { readonly startMs: number; readonly endMs: number },
): TwinSkewFold {
	const sorted = [...rows].sort((a, b) => a.startedAt - b.startedAt);
	let skewMs = 0;
	let matchMs = 0;
	let sourceOffMs = 0;
	let coveredMs = 0;
	const byReasonMs: Record<string, number> = {};
	for (let i = 0; i < sorted.length; i++) {
		const row = sorted[i] as TwinStateRow;
		const next = sorted[i + 1];
		const coverEnd = Math.min(
			row.lastSeenAt + TWIN_ROW_GRACE_MS,
			next ? next.startedAt : Number.POSITIVE_INFINITY,
		);
		const from = Math.max(row.startedAt, window.startMs);
		const to = Math.min(coverEnd, window.endMs);
		if (to <= from) continue;
		const span = to - from;
		coveredMs += span;
		if (row.state === "match") matchMs += span;
		else if (row.state === "source_off") sourceOffMs += span;
		else {
			skewMs += span;
			const reason = row.reason ?? row.state;
			byReasonMs[reason] = (byReasonMs[reason] ?? 0) + span;
		}
	}
	const total = Math.max(0, window.endMs - window.startMs);
	const uncoveredMs = Math.max(0, total - coveredMs);
	if (uncoveredMs > 0) byReasonMs.uncovered = uncoveredMs;
	return {
		skewMs: skewMs + uncoveredMs,
		matchMs,
		sourceOffMs,
		uncoveredMs,
		byReasonMs,
	};
}
