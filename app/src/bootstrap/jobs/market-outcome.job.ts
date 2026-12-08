// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-outcome.job`
 * Purpose: Process-local scheduler for the condition-iterating market outcome
 *          tick. Sibling to `trader-observation.job` — wallet-iterating tick
 *          writes fills/positions, this tick writes resolutions.
 * Scope: Wiring + cadence only. Caller injects DB/clobClient/logger/metrics; the
 *        feature service owns the tick body.
 * Invariants:
 *   - TICK_IS_SELF_HEALING: escaped errors are logged and the interval continues.
 *   - DEFAULT_5_MIN_CADENCE: spike.5001 confirmed `pLimit(4)` at 24 rps is safe;
 *     200–500 active conditions @ 5-min interval = ~100 calls/min, well below
 *     the 7,200/min ceiling.
 *   - NO_BACKFILL_MODE: every tick runs the same bounded held-first selection
 *     (bug.5098). The old process-local backfill flag, which read the whole
 *     rollup table on every production tick and timed out at ~2 s, is gone.
 *   - STAGE_TAGGED_ERRORS: an escaped tick error logs the `stage` that failed
 *     (`held_select`, `upsert` or `lifecycle`) next to the SQLSTATE.
 * Side-effects: starts a timer, performs IO through injected deps.
 * Links: work/items/bug.5098, work/items/task.5012, work/items/task.5016, work/items/spike.5001
 * @internal
 */

import type { LoggerPort, MetricsPort } from "@cogni/poly-market-provider";
import type { PolymarketClobPublicClient } from "@cogni/poly-market-provider/adapters/polymarket";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  MarketOutcomeTickError,
  runMarketOutcomeTick,
} from "@/features/wallet-analysis/server/market-outcome-service";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

type Db =
  | NodePgDatabase<Record<string, unknown>>
  | PostgresJsDatabase<Record<string, unknown>>;

const MARKET_OUTCOME_POLL_MS = 5 * 60 * 1000;

export type MarketOutcomeJobStopFn = () => void;

export interface MarketOutcomeJobDeps {
  db: Db;
  clobClient: Pick<PolymarketClobPublicClient, "getMarketResolution">;
  logger: LoggerPort;
  metrics: MetricsPort;
  pollMs?: number;
  batchSize?: number;
}

export function startMarketOutcomeJob(
  deps: MarketOutcomeJobDeps
): MarketOutcomeJobStopFn {
  const pollMs = deps.pollMs ?? MARKET_OUTCOME_POLL_MS;
  const log = deps.logger.child({ component: "trader-market-outcome-job" });
  let running = false;

  log.info(
    {
      event: "poly.market-outcome.job_start",
      phase: "job_start",
      poll_ms: pollMs,
    },
    "market outcome job starting"
  );

  async function tick(): Promise<void> {
    if (running) {
      log.warn(
        { event: "poly.market-outcome.tick_skipped_running" },
        "market outcome tick skipped; previous tick still running"
      );
      return;
    }
    running = true;
    try {
      await runMarketOutcomeTick({
        db: deps.db,
        clobClient: deps.clobClient,
        logger: deps.logger,
        metrics: deps.metrics,
        ...(deps.batchSize !== undefined ? { batchSize: deps.batchSize } : {}),
      });
    } catch (err: unknown) {
      const { err_class, err_code, cause_class, cause_code } =
        safeErrorDimensions(err);
      log.error(
        {
          event: "poly.market-outcome.tick_error",
          phase: "tick_error",
          stage: err instanceof MarketOutcomeTickError ? err.stage : "unknown",
          err_class,
          err_code,
          cause_class,
          cause_code,
        },
        "market outcome tick escaped"
      );
    } finally {
      running = false;
    }
  }

  void tick();
  const handle = setInterval(() => {
    void tick();
  }, pollMs);
  handle.unref?.();

  return function stop() {
    clearInterval(handle);
    log.info(
      { event: "poly.market-outcome.job_stop", phase: "job_stop" },
      "market outcome job stopped"
    );
  };
}
