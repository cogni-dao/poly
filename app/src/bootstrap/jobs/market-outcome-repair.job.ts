// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-outcome-repair.job`
 * Purpose: Schedule the bug.5086 CLOB 50-50 repair around a job-leader takeover:
 *          one bounded pass before the market-outcome job starts, and one
 *          follow-up pass after the old leader's in-flight tick can no longer
 *          write (old lease retires ~10 minutes after takeover).
 * Scope: Wiring + timing only. The feature service owns the UPDATE.
 * Invariants:
 *   - FIRST_PASS_BOUNDED_WAIT: the awaited first pass never holds the outcome
 *     job for longer than `firstPassTimeoutMs`; a hung UPDATE is abandoned
 *     (logged) and the job starts.
 *   - FOLLOWUP_CATCHES_OLD_LEADER: the follow-up pass repairs a row the old
 *     leader's writer stored after the first pass; its `matched: 0` log is the
 *     evidence that nothing bad remains.
 *   - STOPS_WITH_LEADERSHIP: the follow-up is skipped when `isCurrent()` turns
 *     false and its timer is cleared by `stop()`.
 * Side-effects: one timer; IO through the injected DB.
 * Links: work/items/bug.5086
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { repairClobTiedOutcomes } from "@/features/wallet-analysis/server/market-outcome-repair";
import { EVENT_NAMES } from "@/shared/observability/events";

type Db =
  | NodePgDatabase<Record<string, unknown>>
  | PostgresJsDatabase<Record<string, unknown>>;

export const REPAIR_FIRST_PASS_TIMEOUT_MS = 60_000;
export const REPAIR_FOLLOWUP_DELAY_MS = 11 * 60_000;

export interface MarketOutcomeRepairJobDeps {
  db: Db;
  logger: LoggerPort;
  /** False once this leader's epoch ended; the follow-up pass is then skipped. */
  isCurrent: () => boolean;
  firstPassTimeoutMs?: number;
  followupDelayMs?: number;
}

export async function startMarketOutcomeRepairJob(
  deps: MarketOutcomeRepairJobDeps
): Promise<() => void> {
  const log = deps.logger.child({ component: "market-outcome-repair-job" });
  const timeoutMs = deps.firstPassTimeoutMs ?? REPAIR_FIRST_PASS_TIMEOUT_MS;
  const followupMs = deps.followupDelayMs ?? REPAIR_FOLLOWUP_DELAY_MS;

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timeoutHandle = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const first = await Promise.race([
    repairClobTiedOutcomes({ db: deps.db, logger: deps.logger, pass: "boot" }),
    timedOut,
  ]);
  clearTimeout(timeoutHandle);
  if (first === "timeout") {
    log.warn(
      {
        event: EVENT_NAMES.POLY_MARKET_OUTCOME_CLOB_REPAIR,
        phase: "timeout",
        pass: "boot",
        timeout_ms: timeoutMs,
      },
      "market outcome CLOB tie repair timed out — starting outcome job without waiting"
    );
  }

  const followup = setTimeout(() => {
    if (!deps.isCurrent()) return;
    void repairClobTiedOutcomes({
      db: deps.db,
      logger: deps.logger,
      pass: "followup",
    });
  }, followupMs);
  followup.unref?.();

  return function stop() {
    clearTimeout(followup);
  };
}
