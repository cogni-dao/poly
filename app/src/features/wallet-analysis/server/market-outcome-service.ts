// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-outcome-service`
 * Purpose: Sibling tick to `runTraderObservationTick` that polls Polymarket CLOB
 *          `/markets/{conditionId}` for resolution outcomes, writes them into
 *          `poly_market_outcomes`, then moves held ledger fills to `winner` or
 *          `loser` from terminal outcome rows. It is the one outcome path for
 *          every protocol: the CLOB reports CTF and ExchangeV3 token ids alike.
 * Scope: Feature service. Caller injects DB/clobClient/logger/metrics; the
 *        bootstrap job owns scheduling.
 * Invariants:
 *   - HELD_FIRST: the held tier is the union of open-lifecycle ledger fills
 *     (live and paper) and active `cogni_wallet` current positions. It runs
 *     before research: live fills and wallet holdings first, then paper (a
 *     tenth of the slots is reserved for paper), each by never-polled then
 *     oldest.
 *   - HELD_REPOLLS_UNKNOWN: a held token with no terminal row whose newest row
 *     is missing or older than 5 minutes is polled again, so an `unknown` row
 *     written before a market closed does not stay `unknown`.
 *   - RESEARCH_TIER_IS_BOUNDED: research tokens (active positions and 30-day
 *     rollups) are read in their own transaction with a 1.5 s statement
 *     timeout. Its failure is logged and never fails the tick.
 *   - NO_TABLE_WIDE_AGGREGATE: each candidate reads its own outcome rows through
 *     `poly_market_outcomes_condition_token_latest_lower_idx`. No statement
 *     groups the outcome table. No backfill mode exists.
 *   - OUTCOME_DRIVES_LIFECYCLE: after the upsert, one UPDATE of at most 500
 *     fills (bounded at 500 per tick; order is not guaranteed, and the backlog drains
 *     because moved fills leave the open set) moves open fills to the terminal
 *     outcome of their token, whichever writer made it. It skips a token whose
 *     terminal rows disagree, never touches `winner`, `redeem_pending`,
 *     `redeemed`, `abandoned` or any terminal state, and has no protocol branch.
 *     `lifecycle_more` logs true when it hits the bound.
 *     `winner` is not settled: a winner keeps its position-gap reservation until
 *     the redeem pipeline reaches `redeemed`, and a paper winner keeps it for
 *     good (no redeem runs for paper). A zero-balance winner needs its own
 *     follow-up; this tick does not change that gap.
 *   - DEDUPE_BEFORE_UPSERT: rows are deduped by `(condition_id, token_id)` before
 *     `INSERT … ON CONFLICT DO UPDATE` to avoid Postgres "command cannot affect
 *     row a second time" failures (bug.5011).
 *   - PLIMIT_4_IS_SAFE: spike.5001 measured zero 429s up to 250 calls at
 *     `pLimit(4)` (~24 rps); higher concurrency hits a 37% 429 cliff.
 *   - BATCH_BOUNDED: each tier selects at most `batchSize` (default 100) tokens
 *     per tick, so one tick makes at most 200 CLOB calls. The rest roll over.
 *   - BACKOFF_ON_NOT_FOUND: a token CLOB cannot find gets an `unknown` row, so it
 *     rotates behind other held tokens for 5 minutes. A failed call writes nothing.
 *   - SIBLINGS_ARE_WRITTEN: one polled market writes every token it lists, so
 *     NO_LOSER_WITHOUT_WINNER can see the sibling winner row.
 *   - FINAL_IS_FINAL: complete terminal facts are never polled again. The
 *     monotone writer cannot change them; refreshing them only burns budget.
 *   - NO_RAW_FILL_SCAN: research discovery reads the compact daily rollup,
 *     never the multi-million-row raw fills table.
 *   - UNIQUE_WINNER_FINAL: the CLOB writer records winner/loser only when
 *     exactly one token has `winner === true` (`uniqueWinnerTokenId`). A
 *     50-50 (void) market and a closed-but-unresolved market are `unknown`
 *     with `resolved_at` NULL, so the first-terminal-wins upsert never freezes
 *     a $0 loser onto a void position (bug.5086). They are re-polled while
 *     active; `market-outcome-repair` resets rows an earlier build wrote.
 *   - TERMINAL_FACTS_ARE_MONOTONE: writers lowercase condition identity;
 *     unknown/conflicting refreshes cannot replace a saved terminal tuple,
 *     while a same-terminal refresh may fill only null payout/resolution time.
 *   - STAGE_TAGGED_ERRORS: a failure in `held_select`, `upsert` or `lifecycle`
 *     escapes as `MarketOutcomeTickError` carrying its `stage`.
 * Side-effects: IO via injected DB + injected CLOB client.
 * Links: work/items/bug.5098, work/items/task.5012, work/items/task.5016, work/items/spike.5001
 * @public
 */

import { polyMarketOutcomes } from "@cogni/poly-db-schema";
import type { LoggerPort, MetricsPort } from "@cogni/poly-market-provider";
import type { PolymarketClobPublicClient } from "@cogni/poly-market-provider/adapters/polymarket";
import {
  type MarketResolutionInput,
  uniqueWinnerTokenId,
} from "@cogni/poly-market-provider/analysis";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import pLimit from "p-limit";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import { withResearchReadTimeout } from "./fill-rollup-service";
import { isStatementTimeoutError } from "./slice-failure";

type Db =
  | NodePgDatabase<Record<string, unknown>>
  | PostgresJsDatabase<Record<string, unknown>>;

const DEFAULT_BATCH_SIZE = 100;
const UPSTREAM_CONCURRENCY = 4;

// TODO(task.5014, PR #1245): replace inline dedupe with `dedupeByKey`
// from `./observation-helpers` once CP2 lands on main.
function dedupeByKey<T, K>(rows: readonly T[], keyFn: (row: T) => K): T[] {
  const map = new Map<K, T>();
  for (const row of rows) {
    map.set(keyFn(row), row);
  }
  return Array.from(map.values());
}

export interface MarketOutcomeTickDeps {
  db: Db;
  clobClient: Pick<PolymarketClobPublicClient, "getMarketResolution">;
  logger: LoggerPort;
  metrics: MetricsPort;
  /** Per-tier cap on tokens selected per tick. Default 100. */
  batchSize?: number;
}

export interface MarketOutcomeTickResult {
  conditions: number;
  polled: number;
  upserted: number;
  errors: number;
  /** Ledger fills moved to `winner` or `loser` this tick. */
  lifecycleMoved: number;
}

export type MarketOutcomeTickStage = "held_select" | "upsert" | "lifecycle";

/** A tick failure tagged with the stage that failed. `cause` keeps the SQLSTATE. */
export class MarketOutcomeTickError extends Error {
  constructor(
    readonly stage: MarketOutcomeTickStage,
    cause: unknown
  ) {
    super(`market outcome tick failed at ${stage}`, { cause });
    this.name = "MarketOutcomeTickError";
  }
}

interface ConditionTokenRow {
  condition_id: string;
  token_id: string;
  account_holding?: boolean;
  held_eligible?: number | string;
}

interface UpsertRow {
  conditionId: string;
  tokenId: string;
  outcome: "winner" | "loser" | "unknown";
  payout: string | null;
  resolvedAt: Date | null;
  raw: Record<string, unknown>;
}

/**
 * Fill-side condition identity. The expression equals the one in
 * `poly_copy_trade_fills_hydration_identity_idx`, but that index leads with the
 * tenant and cannot serve this cross-tenant scan; `OPEN_FILL` is served by
 * `poly_copy_trade_fills_open_lifecycle_idx` instead.
 */
const FILL_CONDITION = sql`lower(COALESCE(NULLIF(f.attributes->>'condition_id', ''), NULLIF(regexp_replace(f.market_id, '^prediction-market:polymarket:', ''), '')))`;
const FILL_TOKEN = sql`NULLIF(f.attributes->>'token_id', '')`;

/**
 * An open-lifecycle ledger fill: NULL lifecycle with execution evidence, or
 * `unresolved`, `open`, `closing`, `resolving`; never one with `closed_at`.
 * `winner`, `redeem_pending`, `redeemed`, `abandoned`, `loser`, `dust` and
 * `closed` are not open here, so the redeem pipeline's states are never touched.
 * READ_IS_BOUNDED_BY_OPEN_SET: this predicate is the partial-index predicate of
 * `poly_copy_trade_fills_open_lifecycle_idx` (keep them textually in step), so
 * a scan touches only open rows, never the closed ledger history.
 */
const OPEN_FILL = sql`(
  (f.position_lifecycle IS NULL AND (
    f.status IN ('filled', 'partial')
    OR CASE
      WHEN f.attributes->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN (f.attributes->>'filled_size_usdc')::numeric
      ELSE 0
    END > 0
  ))
  OR f.position_lifecycle IN ('unresolved', 'open', 'closing', 'resolving')
) AND f.attributes->>'closed_at' IS NULL`;

/** Newest outcome row and terminal flag of one token, read through the lower() index. */
function outcomeFreshness(condition: string, token: string) {
  return sql`CROSS JOIN LATERAL (
    SELECT max(o.updated_at) AS updated_at,
      COALESCE(bool_or(o.outcome IN ('winner', 'loser') AND o.resolved_at IS NOT NULL), false) AS terminal
    FROM poly_market_outcomes o
    WHERE lower(o.condition_id) = ${sql.raw(condition)} AND o.token_id = ${sql.raw(token)}
  ) m`;
}

const STALE_OR_MISSING = sql`NOT m.terminal
  AND (m.updated_at IS NULL OR m.updated_at < now() - INTERVAL '5 minutes')`;

const RESEARCH_STATEMENT_TIMEOUT_MS = 1_500;
const LIFECYCLE_BATCH = 500;

/**
 * PAPER_SHARE_IS_RESERVED: live fills and cogni_wallet holdings rank first, but
 * one tenth of the held slots (10 of 100) go to paper-only tokens, oldest
 * first, so paper fills are never fully starved by a large live population.
 * Unused paper slots go back to live tokens.
 */
export function paperReserve(limit: number): number {
  return Math.floor(limit / 10);
}

/**
 * Held-tier selection. Its input set is the open-lifecycle fills (partial
 * index) plus cogni_wallet holdings, so the work follows the held population.
 * The ordering needs one outcome probe per held token; `count(*) OVER ()` reuses
 * those same rows and adds no further reads.
 */
export function heldTokensStatement(limit: number) {
  const reserve = paperReserve(limit);
  return sql`
    WITH open_fills AS (
      SELECT ${FILL_CONDITION} AS condition_id,
        ${FILL_TOKEN} AS token_id,
        (f.mode = 'live') AS priority
      FROM poly_copy_trade_fills f
      WHERE ${OPEN_FILL}
    ), wallet_holdings AS (
      SELECT DISTINCT lower(p.condition_id) AS condition_id, p.token_id
      FROM poly_trader_current_positions p
      JOIN poly_trader_wallets w ON w.id = p.trader_wallet_id
      WHERE p.active = true
        AND w.kind = 'cogni_wallet'
        AND w.active_for_research = true
        AND w.disabled_at IS NULL
    ), held AS (
      SELECT condition_id, token_id,
        bool_or(priority) AS priority,
        bool_or(account_holding) AS account_holding
      FROM (
        SELECT condition_id, token_id, priority, false AS account_holding
        FROM open_fills
        WHERE condition_id IS NOT NULL AND token_id IS NOT NULL
        UNION ALL
        SELECT condition_id, token_id, true AS priority, true AS account_holding
        FROM wallet_holdings
      ) u
      GROUP BY condition_id, token_id
    ), eligible AS (
      SELECT h.condition_id, h.token_id, h.priority, h.account_holding,
        m.updated_at AS outcome_updated_at
      FROM held h
      ${outcomeFreshness("h.condition_id", "h.token_id")}
      WHERE ${STALE_OR_MISSING}
    ), ranked AS (
      SELECT e.*, row_number() OVER (
        PARTITION BY e.priority
        ORDER BY e.outcome_updated_at ASC NULLS FIRST, e.condition_id, e.token_id
      ) AS rk
      FROM eligible e
    )
    SELECT condition_id, token_id, account_holding,
      (count(*) OVER ())::int AS held_eligible
    FROM ranked
    ORDER BY CASE
        WHEN priority AND rk <= ${limit - reserve} THEN 0
        WHEN NOT priority AND rk <= ${reserve} THEN 1
        WHEN priority THEN 2
        ELSE 3
      END, rk
    LIMIT ${limit}
  `;
}

async function selectHeldTokens(
  db: Db,
  limit: number
): Promise<ConditionTokenRow[]> {
  return (await db.execute(
    heldTokensStatement(limit)
  )) as unknown as ConditionTokenRow[];
}

async function selectResearchTokens(
  db: Db,
  limit: number
): Promise<ConditionTokenRow[]> {
  return await withResearchReadTimeout(
    db,
    async (tx) =>
      (await tx.execute(sql`
        WITH active_conditions AS (
          SELECT lower(condition_id) AS condition_id, token_id
          FROM poly_trader_current_positions
          WHERE active = true
          UNION
          SELECT lower(condition_id) AS condition_id, token_id
          FROM poly_trader_fill_rollups_daily
          WHERE last_observed_at > now() - INTERVAL '30 days'
        )
        SELECT a.condition_id, a.token_id, false AS account_holding
        FROM active_conditions a
        ${outcomeFreshness("a.condition_id", "a.token_id")}
        WHERE ${STALE_OR_MISSING}
        ORDER BY m.updated_at ASC NULLS FIRST, a.condition_id, a.token_id
        LIMIT ${limit}
      `)) as unknown as ConditionTokenRow[],
    RESEARCH_STATEMENT_TIMEOUT_MS
  );
}

interface LifecycleMoveResult {
  winner: number;
  loser: number;
  more: boolean;
}

/**
 * One bounded UPDATE: open fills move to the unique terminal outcome of their
 * token. The scan walks only the open set (partial index) and stops at 500
 * matches; moved fills leave the open set, so the next tick continues.
 * LOSER_NEEDS_PROOF: a `loser` row counts only with proof, because
 * `notPositionTerminal` cannot undo a ledger `loser`. The proof is any of:
 * the row itself is a chain loser (`raw.payout_denominator` > 0 and numerator
 * 0); its CLOB `raw` lists exactly one `winner: true` token and it is not this
 * one; or a sibling token of the same condition is a terminal `winner`. A
 * void or 50-50 market (every token a `loser` from an earlier build, bug.5086)
 * has none of these and stays open.
 */
export function lifecycleMoveStatement() {
  return sql`
    WITH open_fills AS (
      SELECT f.billing_account_id, f.target_id, f.fill_id,
        ${FILL_CONDITION} AS condition_id,
        ${FILL_TOKEN} AS token_id
      FROM poly_copy_trade_fills f
      WHERE ${OPEN_FILL}
    ), resolved AS (
      SELECT h.billing_account_id, h.target_id, h.fill_id, t.outcome
      FROM open_fills h
      CROSS JOIN LATERAL (
        SELECT min(o.outcome) AS outcome
        FROM poly_market_outcomes o
        WHERE lower(o.condition_id) = h.condition_id
          AND o.token_id = h.token_id
          AND o.outcome IN ('winner', 'loser')
          AND o.resolved_at IS NOT NULL
        HAVING count(DISTINCT o.outcome) = 1
          AND (min(o.outcome) = 'winner'
            OR bool_or(
              o.raw->>'payout_denominator' ~ '^[0-9]+$'
              AND o.raw->>'payout_denominator' <> '0'
              AND o.raw->>'payout_numerator' = '0')
            OR bool_or(
              jsonb_typeof(o.raw->'tokens') = 'array'
              AND jsonb_array_length(
                jsonb_path_query_array(o.raw, '$.tokens[*] ? (@.winner == true)')) = 1
              AND NOT jsonb_path_exists(
                o.raw,
                '$.tokens[*] ? (@.token_id == $t && @.winner == true)',
                jsonb_build_object('t', o.token_id)))
            OR EXISTS (
              SELECT 1 FROM poly_market_outcomes w
              WHERE lower(w.condition_id) = h.condition_id
                AND w.outcome = 'winner'
                AND w.resolved_at IS NOT NULL
            ))
      ) t
      LIMIT ${LIFECYCLE_BATCH}
    ), moved AS (
      UPDATE poly_copy_trade_fills f
      SET position_lifecycle = r.outcome, updated_at = now()
      FROM resolved r
      WHERE f.billing_account_id = r.billing_account_id
        AND f.target_id = r.target_id
        AND f.fill_id = r.fill_id
        AND ${OPEN_FILL}
      RETURNING f.position_lifecycle AS lifecycle
    )
    SELECT lifecycle, count(*)::int AS moved FROM moved GROUP BY lifecycle
  `;
}

async function moveHeldFillsToOutcome(db: Db): Promise<LifecycleMoveResult> {
  const rows = (await db.execute(
    lifecycleMoveStatement()
  )) as unknown as Array<{ lifecycle: string; moved: number | string }>;
  let winner = 0;
  let loser = 0;
  for (const row of rows) {
    if (row.lifecycle === "winner") winner += Number(row.moved);
    if (row.lifecycle === "loser") loser += Number(row.moved);
  }
  return { winner, loser, more: winner + loser >= LIFECYCLE_BATCH };
}

async function inStage<T>(
  stage: MarketOutcomeTickStage,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (err: unknown) {
    throw new MarketOutcomeTickError(stage, err);
  }
}

function tokenKey(row: { condition_id: string; token_id: string }): string {
  return `${row.condition_id}:${row.token_id}`;
}

export async function runMarketOutcomeTick(
  deps: MarketOutcomeTickDeps
): Promise<MarketOutcomeTickResult> {
  const log = deps.logger.child({ component: "trader-market-outcome" });
  const startedAt = Date.now();
  const requestedBatchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
  const batchSize = Number.isFinite(requestedBatchSize)
    ? Math.max(1, Math.min(DEFAULT_BATCH_SIZE, Math.floor(requestedBatchSize)))
    : DEFAULT_BATCH_SIZE;

  const heldRows = await inStage("held_select", () =>
    selectHeldTokens(deps.db, batchSize)
  );
  const heldSelectionMs = Date.now() - startedAt;
  const heldEligible =
    heldRows.length > 0
      ? Number(heldRows[0]?.held_eligible ?? heldRows.length)
      : 0;
  const heldWaiting = Math.max(0, heldEligible - heldRows.length);

  // RESEARCH_TIER_IS_BOUNDED: research failure is evidence, never a tick failure.
  const researchStartedAt = Date.now();
  let researchRows: ConditionTokenRow[] = [];
  let researchPhase: "ok" | "timeout" | "error" = "ok";
  try {
    researchRows = await selectResearchTokens(deps.db, batchSize);
  } catch (err: unknown) {
    researchPhase = isStatementTimeoutError(err) ? "timeout" : "error";
    log.warn(
      {
        event: EVENT_NAMES.POLY_MARKET_OUTCOME_RESEARCH_SELECT_FAILED,
        phase: "research_select",
        research_phase: researchPhase,
        ...safeErrorDimensions(err),
      },
      "market outcome research selection failed; continuing with held tokens"
    );
  }
  const researchSelectionMs = Date.now() - researchStartedAt;

  const heldKeys = new Set(heldRows.map(tokenKey));
  const researchOnly = researchRows.filter(
    (row) => !heldKeys.has(tokenKey(row))
  );
  const candidates = [...heldRows, ...researchOnly];
  const totalConditions = candidates.length;

  const upstreamLimit = pLimit(UPSTREAM_CONCURRENCY);
  let polled = 0;
  let errors = 0;
  const erroredConditions = new Set<string>();
  const distinctConditions = Array.from(
    new Set(candidates.map((row) => row.condition_id))
  );

  const resolutionsByCondition = new Map<
    string,
    MarketResolutionInput | null
  >();

  await Promise.all(
    distinctConditions.map((conditionId) =>
      upstreamLimit(async () => {
        const startedAt = Date.now();
        let statusCode: "ok" | "null" | "error" = "ok";
        let resolution: MarketResolutionInput | null = null;
        try {
          resolution = await deps.clobClient.getMarketResolution(conditionId);
          statusCode = resolution === null ? "null" : "ok";
          polled += 1;
        } catch (err: unknown) {
          statusCode = "error";
          errors += 1;
          erroredConditions.add(conditionId);
          log.error(
            {
              event: "poly.market-outcome.outbound",
              phase: "error",
              conditionId,
              status_code: "error",
              latency_ms: Date.now() - startedAt,
              err: err instanceof Error ? err.message : String(err),
            },
            "market outcome upstream call failed"
          );
        }
        resolutionsByCondition.set(conditionId, resolution);
        if (statusCode !== "error") {
          log.info(
            {
              event: "poly.market-outcome.outbound",
              phase: "ok",
              conditionId,
              status_code: statusCode,
              latency_ms: Date.now() - startedAt,
            },
            "market outcome upstream call"
          );
        }
      })
    )
  );

  // Every token the market lists is written, not only the held one: the
  // lifecycle UPDATE needs the sibling winner row before it may mark a loser.
  const upsertRows: UpsertRow[] = [];
  for (const [conditionId, resolution] of resolutionsByCondition) {
    if (!resolution || erroredConditions.has(conditionId)) continue;
    // UNIQUE_WINNER_FINAL (bug.5086): a terminal row needs exactly one winner.
    const winnerTokenId = resolution.closed
      ? uniqueWinnerTokenId(resolution)
      : null;
    for (const token of resolution.tokens) {
      const outcome: UpsertRow["outcome"] =
        winnerTokenId === null
          ? "unknown"
          : winnerTokenId === token.token_id
            ? "winner"
            : "loser";
      upsertRows.push({
        conditionId: conditionId.toLowerCase(),
        tokenId: token.token_id,
        outcome,
        payout: null,
        resolvedAt: outcome === "unknown" ? null : new Date(),
        raw: resolution as unknown as Record<string, unknown>,
      });
    }
  }
  // BACKOFF_ON_NOT_FOUND: CLOB answered without this held token (null market or
  // unlisted token id). Record `unknown` so its row age moves it behind other
  // held tokens for 5 minutes instead of pinning the queue front. A failed call
  // is transient and writes nothing.
  for (const row of candidates) {
    if (erroredConditions.has(row.condition_id)) continue;
    const listed = resolutionsByCondition
      .get(row.condition_id)
      ?.tokens.some((token) => token.token_id === row.token_id);
    if (listed) continue;
    upsertRows.push({
      conditionId: row.condition_id.toLowerCase(),
      tokenId: row.token_id,
      outcome: "unknown",
      payout: null,
      resolvedAt: null,
      raw: {
        clob: resolutionsByCondition.get(row.condition_id)
          ? "token_not_listed"
          : "market_not_found",
      },
    });
  }

  const deduped = dedupeByKey(
    upsertRows,
    (r) => `${r.conditionId}:${r.tokenId}`
  );

  let upserted = 0;
  if (deduped.length > 0) {
    await inStage("upsert", () =>
      deps.db
        .insert(polyMarketOutcomes)
        .values(
          deduped.map((row) => ({
            conditionId: row.conditionId,
            tokenId: row.tokenId,
            outcome: row.outcome,
            payout: row.payout,
            resolvedAt: row.resolvedAt,
            raw: row.raw,
          }))
        )
        .onConflictDoUpdate({
          target: [polyMarketOutcomes.conditionId, polyMarketOutcomes.tokenId],
          set: {
            outcome: sql`CASE
              WHEN ${polyMarketOutcomes.outcome} IN ('winner', 'loser')
                THEN ${polyMarketOutcomes.outcome}
              ELSE EXCLUDED.outcome
            END`,
            payout: sql`CASE
              WHEN ${polyMarketOutcomes.outcome} IN ('winner', 'loser')
                AND ${polyMarketOutcomes.outcome} <> EXCLUDED.outcome
                THEN ${polyMarketOutcomes.payout}
              ELSE COALESCE(${polyMarketOutcomes.payout}, EXCLUDED.payout)
            END`,
            resolvedAt: sql`CASE
              WHEN ${polyMarketOutcomes.outcome} IN ('winner', 'loser')
                AND ${polyMarketOutcomes.outcome} <> EXCLUDED.outcome
                THEN ${polyMarketOutcomes.resolvedAt}
              WHEN ${polyMarketOutcomes.outcome} IN ('winner', 'loser')
                THEN COALESCE(${polyMarketOutcomes.resolvedAt}, EXCLUDED.resolved_at, now())
              WHEN EXCLUDED.outcome IN ('winner', 'loser')
                THEN COALESCE(EXCLUDED.resolved_at, now())
              ELSE ${polyMarketOutcomes.resolvedAt}
            END`,
            raw: sql`CASE
              WHEN ${polyMarketOutcomes.outcome} IN ('winner', 'loser')
                THEN ${polyMarketOutcomes.raw}
              ELSE EXCLUDED.raw
            END`,
            updatedAt: sql`now()`,
          },
        })
    );
    upserted = deduped.length;
  }

  // Runs on every tick, including one with no candidates: terminal rows from
  // either writer may already be waiting on open fills.
  const lifecycle = await inStage("lifecycle", () =>
    moveHeldFillsToOutcome(deps.db)
  );

  log.info(
    {
      event: "poly.market-outcome.tick_ok",
      phase: "ok",
      conditions: totalConditions,
      polled,
      upserted,
      errors,
      held_tokens: heldRows.length,
      held_eligible: heldEligible,
      held_waiting: heldWaiting,
      research_tokens: researchOnly.length,
      research_phase: researchPhase,
      account_holding_tokens: heldRows.filter((row) => row.account_holding)
        .length,
      lifecycle_winner: lifecycle.winner,
      lifecycle_loser: lifecycle.loser,
      lifecycle_more: lifecycle.more,
      upstream_request_limit: batchSize,
      upstream_concurrency_limit: UPSTREAM_CONCURRENCY,
      held_selection_ms: heldSelectionMs,
      research_selection_ms: researchSelectionMs,
      duration_ms: Date.now() - startedAt,
    },
    totalConditions === 0
      ? "market outcome tick — no stale conditions"
      : "market outcome tick complete"
  );

  return {
    conditions: totalConditions,
    polled,
    upserted,
    errors,
    lifecycleMoved: lifecycle.winner + lifecycle.loser,
  };
}
