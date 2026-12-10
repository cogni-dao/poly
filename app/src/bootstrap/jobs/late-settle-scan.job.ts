// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/late-settle-scan.job`
 * Purpose: Leader-only 60s scheduler for the `poly.late-settle` dry-run scan
 *   (task.1791071059). The feature (`late-settle/scan.ts`) owns the tick body.
 * Scope: Wiring + cadence only. Places NO orders.
 * Invariants:
 *   - LANE_IN_CODE — lanes are plain config here, not a secret or env var.
 *   - NO_OVERLAP — an overlapping tick is skipped and logged at info.
 *   - TICK_IS_SELF_HEALING — escaped errors are logged; the interval continues.
 *   - STOPS_CLEANLY — after stop() no new tick starts.
 * Side-effects: one timer; IO through the injected client.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-murmur-3a0837b4
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
  type LateSettleScanClient,
  runLateSettleScanTick,
} from "@/features/copy-trade/late-settle/scan";
import { EVENT_NAMES } from "@/shared/observability/events";

/** Lanes whose leader runs the read-only scan. Plain config, not a secret. */
export const LATE_SETTLE_SCAN_LANES: ReadonlySet<string> = new Set([
  "candidate-a",
  "preview",
  "production",
]);

export function isLateSettleScanLane(
  deployEnvironment: string | undefined
): boolean {
  return (
    deployEnvironment !== undefined &&
    LATE_SETTLE_SCAN_LANES.has(deployEnvironment)
  );
}

export const LATE_SETTLE_SCAN_POLL_MS = 60_000;

export interface LateSettleScanJobDeps {
  client: LateSettleScanClient;
  logger: LoggerPort;
  implementationRevision: string;
  pollMs?: number;
}

export function startLateSettleScanJob(deps: LateSettleScanJobDeps): () => void {
  const pollMs = deps.pollMs ?? LATE_SETTLE_SCAN_POLL_MS;
  const log = deps.logger.child({ component: "late-settle-scan-job" });
  let running = false;
  let stopped = false;
  // RESOLUTION_ONCE_PER_PROCESS — closedTime high-water mark; lost on restart.
  let resolutionHighWaterMs: number | null = null;

  log.info(
    {
      event: EVENT_NAMES.POLY_LATE_SETTLE_SCAN,
      phase: "job_start",
      interval_ms: pollMs,
    },
    "late-settle scan job starting (dry run)"
  );

  async function tick(): Promise<void> {
    if (stopped) return;
    if (running) {
      log.info(
        {
          event: EVENT_NAMES.POLY_LATE_SETTLE_SCAN,
          phase: "skipped",
          reason: "previous_tick_running",
        },
        "late-settle scan tick skipped — previous tick still running"
      );
      return;
    }
    running = true;
    try {
      const result = await runLateSettleScanTick({
        client: deps.client,
        logger: deps.logger,
        implementationRevision: deps.implementationRevision,
        now: Date.now,
        resolutionHighWaterMs,
      });
      resolutionHighWaterMs = result.resolutionHighWaterMs;
    } catch (err: unknown) {
      log.error(
        {
          event: EVENT_NAMES.POLY_LATE_SETTLE_SCAN,
          phase: "tick_error",
          err: err instanceof Error ? err.message : String(err),
        },
        "late-settle scan tick escaped"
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
    stopped = true;
    clearInterval(handle);
    log.info(
      { event: EVENT_NAMES.POLY_LATE_SETTLE_SCAN, phase: "job_stop" },
      "late-settle scan job stopped"
    );
  };
}
