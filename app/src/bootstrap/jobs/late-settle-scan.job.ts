// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/late-settle-scan.job`
 * Purpose: Leader-only dry-run scan for `poly.late-settle` (task.1791071059).
 *   Every 60s: one bounded Gamma page of unresolved sports events whose endDate
 *   is in the last few hours, official-final facts + winner-token mapping, a
 *   bounded set of CLOB book reads, then the registry planner. Logs one
 *   `poly.late_settle.scan` tick line and one `poly.late_settle.decision` line
 *   per evaluated moneyline market.
 * Scope: Wiring + cadence + logging. Places NO orders: no wallet, no ledger, no
 *   DB writes, no CLOB writes.
 * Invariants:
 *   - DRY_RUN_ONLY — the decision's orders are logged, never dispatched.
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — evaluation goes through
 *     `evaluateAlgorithm(ALGORITHM_DEFINITIONS["poly.late-settle"])`.
 *   - BOUNDED_READS — ≤1 Gamma page (100 events) and ≤MAX_BOOK_READS books
 *     per tick, BOOK_CONCURRENCY at a time; ticks never overlap.
 *   - LANE_IN_CODE — lanes are plain config here, not a secret or env var.
 *   - TICK_IS_SELF_HEALING — escaped errors are logged; the interval continues.
 * Side-effects: one timer; public HTTP reads; logs.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-murmur-3a0837b4
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type {
  ClobBookTop,
  PolymarketSportsResultsClient,
  SportsMoneylineCandidate,
} from "@cogni/poly-market-provider/adapters/polymarket";
import pLimit from "p-limit";
import {
  ALGORITHM_DEFINITIONS,
  evaluateAlgorithm,
} from "@/features/copy-trade/algorithm-registry";
import {
  DEFAULT_LATE_SETTLE_CONFIG,
  type LateSettleCandidate,
  type LateSettleConfig,
  type LateSettlePlan,
} from "@/features/copy-trade/late-settle/plan";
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
export const LATE_SETTLE_LOOKBACK_MS = 12 * 60 * 60 * 1000;
export const MAX_BOOK_READS = 30;
const BOOK_CONCURRENCY = 6;
/** Dry-run sizing denominator only; no cash is read or reserved. */
export const DRY_RUN_ALLOCATED_CASH_USDC = 1000;

export interface LateSettleScanJobDeps {
  client: Pick<
    PolymarketSportsResultsClient,
    "listOfficialFinalMoneylines" | "getBookTop"
  >;
  logger: LoggerPort;
  implementationRevision: string;
  now?: () => number;
  pollMs?: number;
  config?: LateSettleConfig;
}

function toPlannerCandidate(
  c: SportsMoneylineCandidate,
  book: ClobBookTop | undefined
): LateSettleCandidate {
  return {
    conditionId: c.conditionId,
    slug: c.eventSlug,
    winningTokenId: c.winningTokenId,
    losingTokenId: c.losingTokenId,
    bestAsk: book?.bestAsk ?? null,
    opportunityDepthShares: book?.bestAskShares ?? null,
    tickSize: book?.tickSize ?? c.tickSize,
    minOrderShares: book?.minOrderShares ?? c.minOrderShares,
    makerFeePerShare: c.makerFeePerShare,
    bookObservedAtMs: book?.observedAtMs ?? null,
    resultFact: c.fact
      ? {
          sourceId: c.fact.sourceId,
          sourceUri: c.fact.sourceUri,
          eventId: c.fact.eventId,
          gameId: c.fact.gameId,
          winnerTokenId: c.fact.winnerTokenId,
          status: c.fact.status,
          pendingReview: c.fact.pendingReview,
          publishedAtMs: c.fact.publishedAtMs,
          observedAtMs: c.fact.observedAtMs,
        }
      : null,
  };
}

/** One scan tick. Exported for tests. */
export async function runLateSettleScanTick(
  deps: LateSettleScanJobDeps
): Promise<LateSettlePlan | null> {
  const now = deps.now ?? Date.now;
  const log = deps.logger.child({ component: "late-settle-scan-job" });
  const started = now();
  const candidates = await deps.client.listOfficialFinalMoneylines({
    endDateMin: new Date(started - LATE_SETTLE_LOOKBACK_MS),
    endDateMax: new Date(started),
    limit: 100,
    observedAtMs: now,
  });

  // Facted markets first, then fact-less ones (refusal evidence), bounded.
  const ordered = [...candidates].sort(
    (a, b) =>
      Number(b.fact !== null) - Number(a.fact !== null) ||
      (a.conditionId < b.conditionId ? -1 : 1)
  );
  const bookTargets = ordered.slice(0, MAX_BOOK_READS);
  const limit = pLimit(BOOK_CONCURRENCY);
  const books = new Map<string, ClobBookTop>();
  let bookErrors = 0;
  await Promise.all(
    bookTargets.map((c) =>
      limit(async () => {
        try {
          books.set(
            c.conditionId,
            await deps.client.getBookTop(c.winningTokenId, now)
          );
        } catch {
          bookErrors += 1;
        }
      })
    )
  );

  const config: LateSettleConfig = deps.config ?? {
    ...DEFAULT_LATE_SETTLE_CONFIG,
    allocatedCashUsdc: DRY_RUN_ALLOCATED_CASH_USDC,
  };
  const nowMs = now();
  const plannerInput = {
    nowMs,
    candidates: ordered.map((c) =>
      toPlannerCandidate(c, books.get(c.conditionId))
    ),
  };
  const evaluation = evaluateAlgorithm({
    definition: ALGORITHM_DEFINITIONS["poly.late-settle"],
    input: plannerInput,
    config,
    implementationRevision: deps.implementationRevision,
    assignmentId: "late-settle-dry-run",
    correlationId: `late-settle-scan:${nowMs}`,
  });
  const plan = (evaluation.decision.diagnostics.source_plan ??
    null) as LateSettlePlan | null;
  if (!plan) {
    log.warn(
      {
        event: EVENT_NAMES.POLY_LATE_SETTLE_SCAN,
        phase: "blocked",
        reason: evaluation.decision.reason,
        evaluated: candidates.length,
      },
      "late-settle scan blocked before planning"
    );
    return null;
  }

  const byCondition = new Map(candidates.map((c) => [c.conditionId, c]));
  for (const row of plan.rows) {
    const source = byCondition.get(row.conditionId);
    const fact = row.resultFact;
    log.info(
      {
        event: EVENT_NAMES.POLY_LATE_SETTLE_DECISION,
        dry_run: true,
        condition_id: row.conditionId,
        slug: row.slug,
        question: source?.question ?? null,
        token_id: row.tokenId,
        reason: row.reason,
        detail:
          row.reason === "not_eligible" &&
          row.detail === "no_official_final" &&
          source?.refusal
            ? `no_official_final:${source.refusal}`
            : row.detail,
        ask: row.ask,
        book_read: books.has(row.conditionId),
        limit: row.limit,
        size_shares:
          row.allocation?.shares ?? row.wouldAllocate?.shares ?? null,
        would_allocate_usdc: row.wouldAllocate?.notionalUsdc ?? null,
        allocated_usdc: row.allocation?.notionalUsdc ?? null,
        score_usdc_per_hour: row.score?.usdcPerLockedHour ?? null,
        net_per_share: row.score?.netPerShare ?? null,
        planned_shares: row.score?.plannedShares ?? null,
        maker_fee_per_share: source?.makerFeePerShare ?? null,
        uma_resolution_status: source?.umaResolutionStatus ?? null,
        result_source: fact?.sourceId ?? null,
        result_source_uri: fact?.sourceUri ?? null,
        result_game_id: fact?.gameId ?? null,
        result_winner: source?.fact?.winnerName ?? null,
        result_score: source?.fact?.score ?? null,
        result_published_at: fact ? new Date(fact.publishedAtMs).toISOString() : null,
        result_age_sec: row.resultAgeSec,
        final_age_sec: fact ? (nowMs - fact.publishedAtMs) / 1000 : null,
      },
      "late-settle decision (dry run)"
    );
  }
  log.info(
    {
      event: EVENT_NAMES.POLY_LATE_SETTLE_SCAN,
      phase: "tick",
      dry_run: true,
      evaluated: plan.rows.length,
      official_final: candidates.filter((c) => c.fact !== null).length,
      eligible: plan.reasonCounts.tail_stop + plan.reasonCounts.allocated,
      would_allocate_count: plan.rows.filter((r) => r.wouldAllocate !== null)
        .length,
      would_allocate_usdc: plan.wouldAllocateUsdc,
      allocated_usdc: plan.allocatedUsdc,
      reasons: plan.reasonCounts,
      book_reads: books.size,
      book_errors: bookErrors,
      decision_status: evaluation.decision.status,
      decision_reason: evaluation.decision.reason,
      algorithm_version_id: evaluation.lineage.algorithm_version_id,
      duration_ms: now() - started,
    },
    "late-settle scan tick (dry run)"
  );
  return plan;
}

export function startLateSettleScanJob(deps: LateSettleScanJobDeps): () => void {
  const pollMs = deps.pollMs ?? LATE_SETTLE_SCAN_POLL_MS;
  const log = deps.logger.child({ component: "late-settle-scan-job" });
  let running = false;

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      await runLateSettleScanTick(deps);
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
    clearInterval(handle);
  };
}
