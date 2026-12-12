// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/place-timing`
 * Purpose: bug.5129 — the stage split of one executor `placeIntent`, emitted as ONE
 *   `poly.trade.executor.place_timing` line for every algorithm and venue, so the
 *   owning stage of a slow placement is readable from Loki without per-algorithm
 *   instrumentation.
 * Scope: Pure field shaping plus a process-wide side channel for the caller's
 *   pending-insert duration. Does not log, read env or touch the database.
 * Invariants:
 *   - FIELD_NAMES_MATCH_LATE_SETTLE: `authorize_ms`, `collateral_ms`, `venue_ms`
 *     are the names PR #446 puts in late-settle `stage_ms`; a stage that did not
 *     run is `null`, never 0.
 *   - LEDGER_INSERT_IS_CALLER_TIMED: the pending insert runs BEFORE `placeIntent`
 *     (INSERT_BEFORE_PLACE), so the caller notes its duration against the same
 *     intent object; absent → `null`.
 *   - ONE_PER_PROCESS (bug.5066): the side channel lives in the process registry.
 * Side-effects: none
 * Links: work/items/bug.5129
 * @public
 */

import { EVENT_NAMES } from "@/shared/observability/events";
import { processSingleton } from "@/shared/util/process-singleton";

/** Stage durations the executor measures inside one `placeIntent`. */
export interface PlaceStageTimings {
  authorize_ms?: number;
  collateral_ms?: number;
  venue_ms?: number;
}

export type PlaceTimingOutcome = "placed" | "denied" | "error";

const ledgerInsertMsByIntent = processSingleton(
  "poly.trading.place-timing.ledger-insert-ms",
  () => new WeakMap<object, number>(),
  { persistent: true }
);

/** Record how long the caller's pending insert took for this intent object. */
export function noteLedgerInsertMs(intent: object, ms: number): void {
  if (Number.isFinite(ms) && ms >= 0) ledgerInsertMsByIntent.set(intent, ms);
}

/** The caller-noted pending-insert duration for this intent object, if any. */
export function ledgerInsertMsFor(intent: object): number | null {
  return ledgerInsertMsByIntent.get(intent) ?? null;
}

/** Fields of the `poly.trade.executor.place_timing` line. */
export function placeTimingFields(input: {
  intent: object;
  stage: PlaceStageTimings;
  startedAtMs: number;
  endedAtMs: number;
  outcome: PlaceTimingOutcome;
  reason?: string | undefined;
}): Record<string, unknown> {
  return {
    event: EVENT_NAMES.POLY_TRADE_EXECUTOR_PLACE_TIMING,
    outcome: input.outcome,
    reason: input.reason ?? null,
    authorize_ms: input.stage.authorize_ms ?? null,
    collateral_ms: input.stage.collateral_ms ?? null,
    venue_ms: input.stage.venue_ms ?? null,
    ledger_insert_ms: ledgerInsertMsFor(input.intent),
    total_ms: Math.max(0, input.endedAtMs - input.startedAtMs),
  };
}
