// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/place-timing`
 * Purpose: bug.5129 — the stage split of one executor `placeIntent`, emitted as ONE
 *   `poly.trade.executor.place_timing` line for every algorithm and venue, so the
 *   owning stage of a slow placement is readable from Loki, and queueing can be told
 *   apart from a slow database or a blocked event loop.
 * Scope: Field shaping, a per-placement event-loop lag probe, and the side channel
 *   for the ledger's pending-insert duration. Does not log, read env or touch the DB.
 * Invariants:
 *   - FIELD_NAMES_MATCH_LATE_SETTLE: `authorize_ms`, `collateral_ms`, `venue_ms`,
 *     `executor_total_ms` are the names PR #446 puts in late-settle `stage_ms`.
 *   - NULL_IS_NOT_ZERO: a stage that did not run, or was not measured, is `null`.
 *   - WAIT_VS_STATEMENT: `authorize_db_wait_ms` = statement wall time − server
 *     execution time (pool acquire wait + network); `authorize_db_exec_ms` is the
 *     server's own time. A large wait with a small exec is queueing, not a slow DB.
 *   - LEDGER_INSERT_IS_NOTED_BY_THE_LEDGER: the tenant ledger notes its pending-insert
 *     duration against the intent object it was given (INSERT_BEFORE_PLACE). A caller
 *     that places a different object, or writes the row itself, logs `null`.
 *   - LEDGER_READ_AGE_IS_NOTED_BY_THE_CALLER (bug.5301): a quote session notes the age
 *     of the account read its plan used against the client order id; any other caller
 *     logs `null`.
 *   - ONE_PER_PROCESS (bug.5066): the side channel lives in the process registry.
 * Side-effects: a short unref'd interval timer per placement (the lag probe).
 * Links: work/items/bug.5129, src/shared/observability/placement-stage.ts
 * @public
 */

import { EVENT_NAMES } from "@/shared/observability/events";
import type { PlacementStageRecord } from "@/shared/observability/placement-stage";
import { processSingleton } from "@/shared/util/process-singleton";

/** Stage record of one `placeIntent` (the executor's own stages plus nested ones). */
export type PlaceStageTimings = PlacementStageRecord & {
  authorize_ms?: number;
  collateral_ms?: number;
  venue_ms?: number;
};

export type PlaceTimingOutcome = "placed" | "denied" | "error";

const ledgerInsertMsByIntent = processSingleton(
  "poly.trading.place-timing.ledger-insert-ms",
  () => new WeakMap<object, number>(),
  { persistent: true }
);

/** Record how long the pending insert took for this intent object. */
export function noteLedgerInsertMs(intent: object, ms: number): void {
  if (Number.isFinite(ms) && ms >= 0) ledgerInsertMsByIntent.set(intent, ms);
}

/** The noted pending-insert duration for this intent object, if any. */
export function ledgerInsertMsFor(intent: object): number | null {
  return ledgerInsertMsByIntent.get(intent) ?? null;
}

// bug.5301: keyed by client order id, not by intent object. The maker's
// controlRuntime.place hands the executor a copy of the intent, so an
// object-keyed note never reaches the place_timing line (the older
// ledger_insert_ms is lost the same way on that path).
const LEDGER_READ_AGE_NOTES_MAX = 512;
const ledgerReadAgeMsByOrder = processSingleton(
  "poly.trading.place-timing.ledger-read-age-ms",
  () => new Map<string, number>(),
  { persistent: true }
);

/**
 * Record the age of the ledger read the plan used (bug.5301): now minus the start
 * of the account read that landed, so it includes any wait behind the read gate.
 * The note is read once, by the place_timing line of the same client order id; a
 * placement that never reaches the executor leaves one entry, and the oldest goes
 * first past LEDGER_READ_AGE_NOTES_MAX.
 */
export function noteLedgerReadAgeMs(
  intent: { client_order_id: string },
  ms: number
): void {
  if (!(Number.isFinite(ms) && ms >= 0)) return;
  ledgerReadAgeMsByOrder.set(intent.client_order_id, ms);
  if (ledgerReadAgeMsByOrder.size > LEDGER_READ_AGE_NOTES_MAX) {
    const oldest = ledgerReadAgeMsByOrder.keys().next().value;
    if (oldest !== undefined) ledgerReadAgeMsByOrder.delete(oldest);
  }
}

/** The noted read age for this client order id, once (null: no plan noted it). */
export function ledgerReadAgeMsFor(intent: {
  client_order_id: string;
}): number | null {
  const ms = ledgerReadAgeMsByOrder.get(intent.client_order_id);
  ledgerReadAgeMsByOrder.delete(intent.client_order_id);
  return ms ?? null;
}

/**
 * Start a lag probe: an interval timer that records how late it fires. Its max over
 * the placement is the worst event-loop stall the placement sat through. `stop()`
 * returns that max in ms (0 when the placement ended before the first tick).
 */
export function startEventLoopLagProbe(
  intervalMs = 20,
  now: () => number = () => performance.now()
): { stop: () => number } {
  let expected = now() + intervalMs;
  let maxLagMs = 0;
  const timer = setInterval(() => {
    const t = now();
    maxLagMs = Math.max(maxLagMs, t - expected);
    expected = t + intervalMs;
  }, intervalMs);
  timer.unref?.();
  return {
    stop: () => {
      clearInterval(timer);
      // A stall still in progress at the end counts too.
      return Math.max(0, Math.round(Math.max(maxLagMs, now() - expected)));
    },
  };
}

const nullable = (value: number | undefined): number | null =>
  value === undefined ? null : value;

/** Fields of the `poly.trade.executor.place_timing` line. */
export function placeTimingFields(input: {
  intent: { client_order_id: string };
  stage: PlaceStageTimings;
  startedAtMs: number;
  endedAtMs: number;
  outcome: PlaceTimingOutcome;
  reason?: string | undefined;
  eventLoopLagMaxMs?: number | undefined;
}): Record<string, unknown> {
  const { stage } = input;
  const wall = stage.authorize_db_wall_ms;
  const exec = stage.authorize_db_exec_ms;
  return {
    ...stage,
    event: EVENT_NAMES.POLY_TRADE_EXECUTOR_PLACE_TIMING,
    outcome: input.outcome,
    reason: input.reason ?? null,
    authorize_ms: nullable(stage.authorize_ms),
    authorize_db_wall_ms: nullable(wall),
    authorize_db_exec_ms: nullable(exec),
    authorize_db_wait_ms:
      wall !== undefined && exec !== undefined
        ? Math.max(0, wall - exec)
        : null,
    collateral_ms: nullable(stage.collateral_ms),
    venue_ms: nullable(stage.venue_ms),
    ledger_insert_ms: ledgerInsertMsFor(input.intent),
    ledger_read_age_ms: ledgerReadAgeMsFor(input.intent),
    event_loop_lag_max_ms: nullable(input.eventLoopLagMaxMs),
    executor_total_ms: Math.max(0, input.endedAtMs - input.startedAtMs),
  };
}
