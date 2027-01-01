// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/copy-trade-attempts-read`
 * Purpose: Capability 2 of task.1791070959 — the frozen, cursor-paginated,
 *   account-wide, cross-market tape of copy-trade mirror ATTEMPTS. One bounded
 *   keyset query whose spine is `poly_copy_trade_decisions`, correlated to the
 *   placement/fill evidence in `poly_copy_trade_fills`.
 * Scope: Two bounded reads (one freshness probe, one page) on the dispatcher's
 *   app-role tenant transaction. No authorization, no HTTP, no container.
 * Invariants:
 *   - THE_SPINE_IS_DECISIONS_NOT_FILLS — this is the whole point. The dashboard
 *     card reads the FILLS ledger, so every `outcome='skipped'` decision and
 *     its `reason` is invisible today, and skips are the MAJORITY of mirror
 *     activity. `poly_copy_trade_decisions` had no account-wide read path at
 *     all (story.5051 — "write-only"); the only existing read is the
 *     per-market investigation service. This is a new read, not a port.
 *   - INTENDED_VS_EXECUTED_NEVER_COALESCE — `intended` comes from the decision
 *     `intent` JSONB, `executed` from the LEFT-JOINed ledger row. A skip has no
 *     ledger row and reports `availability:"no_order_placed"`, which is an
 *     EXPECTED absence. A `placed` decision with no ledger row reports
 *     `availability:"ledger_row_missing"` — a genuine inconsistency, tagged
 *     distinctly so it can never be read as a skip.
 *   - KEYSET_CURSOR_IS_TOTAL — ordering is `(decided_at DESC, id DESC)`. `id`
 *     is the table's uuid PRIMARY KEY, so the sort is a total order and no row
 *     can be skipped or repeated across pages even when many decisions share a
 *     `decided_at`. The cursor carries exactly that tuple.
 *   - STABLE_CUTOFF — `captured_at` freezes membership. Omitted on page 1 (the
 *     server freezes `clock_timestamp()` and returns it); required thereafter.
 *     A future `captured_at` is rejected rather than silently clamped, because
 *     it would let a caller page over rows that do not exist yet.
 *   - EVERY_PREDICATE_IN_SQL — mode, outcome, target, and window filters are
 *     real SQL predicates. The route this supersedes filtered `status` in JS
 *     AFTER the LIMIT, which silently returned short pages.
 *   - HARD_PAGE_BOUND — `limit` is capped at 200 by the contract AND clamped
 *     here; the query fetches limit+1 to OBSERVE truncation rather than guess.
 *   - NO_EXHAUSTIVE_PER_MARKET_PAGING — one account-wide pass. The mark and
 *     resolution lookups are per-row `LIMIT 1` index probes bounded by the page
 *     size, never a scan per market.
 *   - NO_FABRICATED_VALUES — mark and outcome are discriminated unions tagged
 *     `unavailable` with a reason. An unpriced token is never price 0, and an
 *     unresolved market is never a loss.
 * Side-effects: IO (two bounded SELECTs).
 * Links: task.1791070959, story.5004, story.5051,
 *   https://poly.cognidao.org/knowledge/dashboard-parity-field-map §9.2
 * @public
 */

import {
  POLY_COPY_ATTEMPTS_MAX_LIMIT,
  type PolyAccountRecentAttemptsQuery,
  type PolyAccountRecentAttemptsResponse,
  PolyAlgorithmIdSchema,
  type PolyAttemptMark,
  type PolyAttemptMarkout60s,
  type PolyAttemptOutcomeResolution,
  type PolyAttemptQuoteLeg,
  type PolyCopyTradeAttempt,
} from "@cogni/poly-node-contracts";
import { type SQL, sql } from "drizzle-orm";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import {
	positionMetadataRequestKey,
	readPositionMetadata,
} from "./position-metadata-read";

const STATEMENT_TIMEOUT_MS = 10_000;

/**
 * Ledger market ids are stored with this prefix; `poly_market_outcomes` keys on
 * the bare Polymarket conditionId. Normalised in SQL for the resolution join.
 */
const POLYMARKET_LEDGER_PREFIX = "prediction-market:polymarket:";
/** Anchored prefix pattern for `regexp_replace`. Precomputed so the SQL
 * template below contains no nested template literal. */
const LEDGER_PREFIX_PATTERN = `^${POLYMARKET_LEDGER_PREFIX}`;

/**
 * A tape older than this is reported `stale`. Chosen to be a few mirror poll
 * cadences wide, so a single missed tick does not flap the status.
 */
const FRESHNESS_STALE_AFTER_SECONDS = 900;

/** Opaque to clients; `(decided_at, id)` is the keyset tuple. */
export type AttemptCursor = {
  decidedAt: string;
  attemptId: string;
};

export class InvalidAttemptCursorError extends Error {
  constructor() {
    super("invalid_cursor");
    this.name = "InvalidAttemptCursorError";
  }
}

export class InvalidAttemptCapturedAtError extends Error {
  constructor() {
    super("captured_at_must_not_be_in_the_future");
    this.name = "InvalidAttemptCapturedAtError";
  }
}

export function encodeAttemptCursor(cursor: AttemptCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeAttemptCursor(value: string): AttemptCursor {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    );
    if (!parsed || typeof parsed !== "object") throw new Error("invalid");
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.decidedAt !== "string" ||
      !Number.isFinite(Date.parse(record.decidedAt)) ||
      typeof record.attemptId !== "string" ||
      record.attemptId.length === 0
    ) {
      throw new Error("invalid");
    }
    return { decidedAt: record.decidedAt, attemptId: record.attemptId };
  } catch {
    throw new InvalidAttemptCursorError();
  }
}

type AttemptRow = {
  attempt_id: string;
  decided_at: Date | string;
  target_id: string;
  target_wallet: string | null;
  fill_id: string;
  market_id: string | null;
  market_title: string | null;
  outcome_label: string | null;
  mode: string;
  algorithm_id: string | null;
  algorithm_version_id: string | null;
  config_hash: string | null;
  input_snapshot_id: string | null;
  /** False when retention deleted the snapshot the decision still names. */
  input_snapshot_present: boolean | null;
  assignment_id: string | null;
  correlation_id: string | null;
  outcome: "placed" | "skipped" | "error";
  reason: string | null;
  intended_side: string | null;
  intended_token_id: string | null;
  intended_limit_price: string | number | null;
  intended_size_usdc: string | number | null;
  intended_detail?: string | null;
  intended_quotes?: unknown;
  intended_cancels?: unknown;
  position_branch: string | null;
  target_position_usdc: string | number | null;
  exec_status: string | null;
  exec_fill_count?: number | null;
  exec_order_id: string | null;
  exec_observed_at: Date | string | null;
  exec_position_lifecycle: string | null;
  exec_price: string | number | null;
  exec_shares: string | number | null;
  exec_fees_usdc: string | number | null;
  exec_filled_size_usdc: string | number | null;
  exec_position_gap_version: string | null;
  exec_realized_fill_source: string | null;
  exec_synced_at: Date | string | null;
  exec_terminal_reason: string | null;
  exec_side?: string | null;
  exec_token_id?: string | null;
  exec_fill_at?: Date | string | null;
  exec_filled_token_id?: string | null;
  exec_filled_token_count?: number | null;
  exec_filled_null_token_count?: number | null;
  exec_filled_side?: "BUY" | "SELL" | null;
  exec_filled_side_count?: number | null;
  exec_filled_null_side_count?: number | null;
  exec_filled_shares?: number | null;
  exec_filled_price?: number | null;
  exec_filled_at?: Date | string | null;
  mark_price: string | number | null;
  mark_observed_at: Date | string | null;
  resolution: string | null;
  resolution_payout: string | number | null;
  resolution_resolved_at: Date | string | null;
  hydrated_mark?: PolyAttemptMark;
  hydrated_resolution?: PolyAttemptOutcomeResolution;
  leg_marks?: ReadonlyMap<string, PolyAttemptMark>;
  leg_resolutions?: ReadonlyMap<string, PolyAttemptOutcomeResolution>;
  markout_60s?: PolyAttemptMarkout60s;
};

const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result)
    ? (result as T[])
    : (((result as { rows?: T[] }).rows ?? []) as T[]);

const nullableNumber = (value: string | number | null): number | null =>
  value === null || value === undefined ? null : Number(value);

const toIso = (value: Date | string | null): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const side = (value: string | null): "BUY" | "SELL" | null =>
  value === "BUY" || value === "SELL" ? value : null;

const mode = (value: string): "live" | "paper" =>
  value === "paper" ? "paper" : "live";

function modeFilter(value: PolyAccountRecentAttemptsQuery["mode"]): SQL {
  return value === "all" ? sql`TRUE` : sql`d.mode = ${value}`;
}

function outcomeFilter(value: PolyAccountRecentAttemptsQuery["outcome"]): SQL {
  return value === "all" ? sql`TRUE` : sql`d.outcome = ${value}`;
}

function windowFilter(query: PolyAccountRecentAttemptsQuery): SQL {
  const lower = query.since
    ? sql`d.decided_at >= ${query.since}::timestamptz`
    : sql`TRUE`;
  const upper = query.until
    ? sql`d.decided_at < ${query.until}::timestamptz`
    : sql`TRUE`;
  return sql`${lower} AND ${upper}`;
}

/**
 * Keyset predicate. Strictly-less-than on the full `(decided_at, id)` tuple —
 * a row-value comparison, so Postgres can satisfy it from the composite index
 * added in migration 0076 instead of filtering after a sort.
 */
function cursorFilter(cursor: AttemptCursor | null): SQL {
  if (!cursor) return sql`TRUE`;
  return sql`(d.decided_at, d.id) < (${cursor.decidedAt}::timestamptz, ${cursor.attemptId}::uuid)`;
}

function targetFilter(targetId: string | undefined): SQL {
  return targetId === undefined
    ? sql`TRUE`
    : sql`d.target_id = ${targetId}::uuid`;
}

function algorithmFilter(
  algorithmId: PolyAccountRecentAttemptsQuery["algorithm_id"],
): SQL {
  return algorithmId === undefined
    ? sql`TRUE`
    : sql`d.algorithm_id = ${algorithmId}`;
}

/**
 * The exact production query, exported so a real-Postgres test can `EXPLAIN` it
 * and assert the keyset index is used rather than a sort over the account.
 */
export function copyTradeAttemptsSelect(
  query: PolyAccountRecentAttemptsQuery,
  capturedAt: string,
  cursor: AttemptCursor | null,
  limit: number,
): SQL {
  const resolvedIntendedToken = sql`COALESCE(
    NULLIF(d.intent->>'token_id', ''),
    CASE
      WHEN jsonb_typeof(d.intent->'plan'->'quotes') = 'array'
       AND jsonb_array_length(d.intent->'plan'->'quotes') = 1
      THEN NULLIF(d.intent->'plan'->'quotes'->0->>'tokenId', '')
      ELSE NULL
    END,
    CASE
      WHEN jsonb_typeof(d.intent->'orders') = 'array'
       AND jsonb_array_length(d.intent->'orders') = 1
      THEN NULLIF(d.intent->'orders'->0->>'token_id', '')
      ELSE NULL
    END,
    CASE
      WHEN jsonb_typeof(d.intent->'takes') = 'array'
       AND jsonb_array_length(d.intent->'takes') = 1
      THEN NULLIF(d.intent->'takes'->0->>'tokenId', '')
      ELSE NULL
    END
  )`;
  return sql`
    SELECT
      d.id::text                                        AS attempt_id,
      d.decided_at,
      d.target_id::text                                 AS target_id,
      COALESCE(
        NULLIF(lower(d.intent->>'target_wallet'), ''),
        NULLIF(lower(d.intent->'attributes'->>'target_wallet'), ''),
        NULLIF(lower(f.attributes->>'target_wallet'), ''),
        lower(t.target_wallet)
      )                                                 AS target_wallet,
      d.fill_id,
      COALESCE(NULLIF(d.intent->>'market_id', ''), f.market_id) AS market_id,
      COALESCE(NULLIF(d.intent->>'title', ''), NULLIF(d.intent->'attributes'->>'title', ''), NULLIF(f.attributes->>'title', '')) AS market_title,
      COALESCE(NULLIF(d.intent->>'outcome', ''), NULLIF(f.attributes->>'outcome', '')) AS outcome_label,
      d.mode,
      d.algorithm_id,
      d.algorithm_version_id,
      d.config_hash,
      d.input_snapshot_id,
      COALESCE(snap.present, FALSE)                        AS input_snapshot_present,
      d.assignment_id,
      d.correlation_id,
      d.outcome,
      d.reason,
      CASE WHEN d.intent->>'side' IN ('BUY','SELL')
           THEN d.intent->>'side' END                   AS intended_side,
      ${resolvedIntendedToken}                          AS intended_token_id,
      NULLIF(d.intent->>'limit_price', '')::numeric     AS intended_limit_price,
      NULLIF(d.intent->>'size_usdc', '')::numeric       AS intended_size_usdc,
      COALESCE(
        NULLIF(btrim(d.intent->'plan'->>'detail'), ''),
        NULLIF(btrim(d.intent->>'detail'), '')
      )                                                 AS intended_detail,
      COALESCE(
        CASE
          WHEN jsonb_typeof(d.intent->'plan'->'quotes') = 'array'
           AND jsonb_array_length(d.intent->'plan'->'quotes') > 0
          THEN d.intent->'plan'->'quotes'
          ELSE NULL
        END,
        CASE
          WHEN jsonb_typeof(d.intent->'orders') = 'array'
           AND jsonb_array_length(d.intent->'orders') > 0
          THEN d.intent->'orders'
          ELSE NULL
        END,
        CASE
          WHEN jsonb_typeof(d.intent->'takes') = 'array'
           AND jsonb_array_length(d.intent->'takes') > 0
          THEN d.intent->'takes'
          ELSE NULL
        END
      )                                                 AS intended_quotes,
      COALESCE(
        CASE
          WHEN jsonb_typeof(d.intent->'plan'->'cancels') = 'array'
           AND jsonb_array_length(d.intent->'plan'->'cancels') > 0
          THEN d.intent->'plan'->'cancels'
          ELSE NULL
        END,
        CASE
          WHEN jsonb_typeof(d.intent->'cancellations') = 'array'
           AND jsonb_array_length(d.intent->'cancellations') > 0
          THEN d.intent->'cancellations'
          ELSE NULL
        END
      )                                                 AS intended_cancels,
      COALESCE(
        NULLIF(d.intent->>'position_branch', ''),
        CASE
          WHEN jsonb_typeof(d.intent->'orders') = 'array'
           AND jsonb_array_length(d.intent->'orders') = 1
          THEN NULLIF(d.intent->'orders'->0->>'position_branch', '')
          ELSE NULL
        END
      )                                                 AS position_branch,
      NULLIF(d.intent->>'target_position_usdc', '')::numeric AS target_position_usdc,
      f.status                                          AS exec_status,
      f.order_id                                        AS exec_order_id,
      f.observed_at                                     AS exec_observed_at,
      f.position_lifecycle                              AS exec_position_lifecycle,
      f.price                                           AS exec_price,
      f.shares                                          AS exec_shares,
      f.fees_usdc                                       AS exec_fees_usdc,
      CASE WHEN COALESCE(f.attributes->>'filled_size_usdc', '') ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN (f.attributes->>'filled_size_usdc')::numeric END AS exec_filled_size_usdc,
      f.attributes->>'position_gap_version'             AS exec_position_gap_version,
      f.attributes->>'realized_fill_source'             AS exec_realized_fill_source,
      f.synced_at                                       AS exec_synced_at,
      CASE
        WHEN f.status = 'canceled' THEN NULLIF(f.attributes->>'reason', '')
        WHEN f.status = 'error' THEN NULLIF(f.attributes->>'error', '')
        ELSE NULL
      END                                               AS exec_terminal_reason,
      NULLIF(upper(f.attributes->>'side'), '')          AS exec_side,
      NULLIF(f.attributes->>'token_id', '')             AS exec_token_id,
      CASE
        WHEN COALESCE(f.attributes->>'last_fill_increase_ms', '') ~ '^[0-9]{1,15}$'
         AND to_timestamp((f.attributes->>'last_fill_increase_ms')::bigint / 1000.0) <= ${capturedAt}::timestamptz
          THEN to_timestamp((f.attributes->>'last_fill_increase_ms')::bigint / 1000.0)
        WHEN f.updated_at IS NOT NULL AND f.updated_at <= ${capturedAt}::timestamptz
          THEN f.updated_at
        ELSE f.observed_at
      END                                               AS exec_fill_at,
      mark.price                                        AS mark_price,
      mark.ts                                           AS mark_observed_at,
      o.outcome                                         AS resolution,
      o.payout                                          AS resolution_payout,
      o.resolved_at                                     AS resolution_resolved_at
    FROM poly_copy_trade_decisions d
    -- Target label. Same tenant on both sides so the join cannot widen the
    -- RLS-visible row set.
    LEFT JOIN LATERAL (
      SELECT target_wallet FROM poly_copy_trade_targets t
      WHERE t.billing_account_id = d.billing_account_id
        AND lower(t.target_wallet) = COALESCE(NULLIF(lower(d.intent->>'target_wallet'), ''), NULLIF(lower(d.intent->'attributes'->>'target_wallet'), ''))
      ORDER BY t.id LIMIT 1
    ) t ON TRUE
    -- THE CORRELATION: decision evidence -> placement/fill evidence, on the
    -- fills PRIMARY KEY (billing_account_id, target_id, fill_id). LEFT, because
    -- a skipped attempt legitimately has no ledger row.
    LEFT JOIN poly_copy_trade_fills f
      ON f.billing_account_id = d.billing_account_id
     AND f.target_id = d.target_id
     AND f.fill_id = d.fill_id
     AND f.observed_at <= ${capturedAt}::timestamptz
    LEFT JOIN LATERAL (
      SELECT TRUE AS present
      FROM poly_algorithm_input_snapshots snap
      WHERE d.input_snapshot_id IS NOT NULL
        AND snap.billing_account_id = ${query.billing_account_id}
        AND snap.input_snapshot_id = d.input_snapshot_id
      LIMIT 1
    ) snap ON TRUE
    -- Mark availability: newest price at or before the cutoff for the intended
    -- token. Seek (asset, fidelity, ts) PK per supported fidelity.
    LEFT JOIN LATERAL (
      SELECT mark_probe.price, mark_probe.ts
      FROM (
        (
          SELECT p.price, p.ts
          FROM poly_market_price_history p
          WHERE p.asset = ${resolvedIntendedToken}
            AND p.fidelity = '1h'
            AND p.ts <= ${capturedAt}::timestamptz
          ORDER BY p.ts DESC
          LIMIT 1
        )
        UNION ALL
        (
          SELECT p.price, p.ts
          FROM poly_market_price_history p
          WHERE p.asset = ${resolvedIntendedToken}
            AND p.fidelity = '1d'
            AND p.ts <= ${capturedAt}::timestamptz
          ORDER BY p.ts DESC
          LIMIT 1
        )
      ) mark_probe
      ORDER BY mark_probe.ts DESC
      LIMIT 1
    ) mark ON TRUE
    -- Resolution availability. Match poly_market_outcomes_condition_token_latest_lower_idx.
    LEFT JOIN LATERAL (
      SELECT o.outcome, o.payout, o.resolved_at
      FROM poly_market_outcomes o
      WHERE lower(o.condition_id) = lower(regexp_replace(
            COALESCE(NULLIF(d.intent->>'market_id', ''), f.market_id, ''),
            ${LEDGER_PREFIX_PATTERN}, ''
          ))
        AND o.token_id = ${resolvedIntendedToken}
        AND o.updated_at <= ${capturedAt}::timestamptz
      ORDER BY o.updated_at DESC, o.condition_id
      LIMIT 1
    ) o ON TRUE
    WHERE d.billing_account_id = ${query.billing_account_id}
      AND d.decided_at <= ${capturedAt}::timestamptz
      AND ${modeFilter(query.mode)}
      AND ${outcomeFilter(query.outcome)}
      AND ${targetFilter(query.target_id)}
      AND ${algorithmFilter(query.algorithm_id)}
      AND ${windowFilter(query)}
      AND ${cursorFilter(cursor)}
    ORDER BY d.decided_at DESC, d.id DESC
    LIMIT ${limit + 1}
  `;
}

/** @internal Exported for the public truth-gating contract test. */
export function toExecuted(row: AttemptRow): PolyCopyTradeAttempt["executed"] {
  const observedAt = toIso(row.exec_observed_at);
  if (row.exec_status !== null && observedAt !== null) {
    const positionGapV3 = row.exec_position_gap_version === "3";
    const sourceVerified =
      row.exec_realized_fill_source === "clob_associated_trades" ||
      row.exec_realized_fill_source === "data_api_activity_position";
    const rawPrice = nullableNumber(row.exec_price);
    const rawShares = nullableNumber(row.exec_shares);
    const rawNotional = nullableNumber(row.exec_filled_size_usdc);
    const verifiedPositionGapFill =
      positionGapV3 &&
      sourceVerified &&
      rawPrice !== null &&
      rawPrice >= 0 &&
      rawShares !== null &&
      rawShares > 0 &&
      rawNotional !== null &&
      rawNotional > 0;
    const price = positionGapV3 && !verifiedPositionGapFill ? null : rawPrice;
    const shares = positionGapV3 && !verifiedPositionGapFill ? null : rawShares;
    const fillAccounting = positionGapV3
      ? verifiedPositionGapFill
        ? {
            status: "verified" as const,
            source: row.exec_realized_fill_source as
              | "clob_associated_trades"
              | "data_api_activity_position",
            matched_order_count: 1,
            realized_shares: rawShares,
            realized_entry_notional_usdc: rawNotional,
          }
        : {
            status: "pending" as const,
            source: "clob_order_receipt" as const,
          }
      : null;
    return {
      availability: "observed",
      status: row.exec_status,
      ...(typeof row.exec_fill_count === "number" && row.exec_fill_count >= 1
        ? { fill_count: row.exec_fill_count }
        : {}),
      order_id: row.exec_order_id,
      observed_at: observedAt,
      position_lifecycle: row.exec_position_lifecycle,
      price,
      shares,
      fees_usdc:
        positionGapV3 && !verifiedPositionGapFill
          ? null
          : nullableNumber(row.exec_fees_usdc),
      // Executed notional is only knowable once realized fills land. For mixed-token
      // multi-fill maker rows, price is null while summed notional remains exact.
      filled_size_usdc: positionGapV3
        ? verifiedPositionGapFill
          ? rawNotional
          : null
        : (rawNotional ??
          (price !== null && shares !== null ? price * shares : null)),
      fill_accounting: fillAccounting,
      terminal_reason: row.exec_terminal_reason,
      synced_at: toIso(row.exec_synced_at),
    };
  }
  if (row.outcome === "placed") {
    // Decision says placed, ledger has nothing. A real inconsistency.
    return {
      availability: "ledger_row_missing",
      reason: "placed_decision_without_ledger_row",
    };
  }
  return {
    availability: "no_order_placed",
    reason: row.outcome === "error" ? "decision_errored" : "decision_skipped",
  };
}

function toMark(row: AttemptRow): PolyCopyTradeAttempt["mark"] {
  if (row.hydrated_mark) return row.hydrated_mark;
  if (row.intended_token_id === null) {
    return { availability: "unavailable", reason: "no_token_id_on_attempt" };
  }
  const price = nullableNumber(row.mark_price);
  const observedAt = toIso(row.mark_observed_at);
  if (price === null || observedAt === null) {
    return { availability: "unavailable", reason: "no_mark_on_file" };
  }
  return { availability: "available", price, observed_at: observedAt };
}

function toResolution(
  row: AttemptRow,
): PolyCopyTradeAttempt["outcome_resolution"] {
  if (row.hydrated_resolution) return row.hydrated_resolution;
  if (row.intended_token_id === null) {
    return { availability: "unavailable", reason: "no_token_id_on_attempt" };
  }
  if (row.resolution === null) {
    return { availability: "unavailable", reason: "market_unresolved" };
  }
  const resolution =
    row.resolution === "winner" || row.resolution === "loser"
      ? row.resolution
      : "unknown";
  return {
    availability: "resolved",
    resolution,
    payout: nullableNumber(row.resolution_payout),
    resolved_at: toIso(row.resolution_resolved_at),
  };
}

function parseFiniteNonNegative(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    return value === 0 ? 0 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return parsed === 0 ? 0 : parsed;
  }
  return null;
}

/** @internal Exported for unit tests. */
export function normalizeMakerQuotes(raw: unknown): PolyAttemptQuoteLeg[] {
  const parsed =
    typeof raw === "string"
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return null;
          }
        })()
      : raw;
  if (!Array.isArray(parsed)) return [];
  const legs: PolyAttemptQuoteLeg[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const isCanonicalOrder =
      "token_id" in record ||
      "limit_price" in record ||
      "size_usdc" in record;
    const rawTokenId = isCanonicalOrder ? record.token_id : record.tokenId;
    const tokenId = typeof rawTokenId === "string" ? rawTokenId.trim() : "";
    const limitPrice = parseFiniteNonNegative(
      isCanonicalOrder ? record.limit_price : record.limitPrice,
    );
    const shares = parseFiniteNonNegative(record.shares);
    if (tokenId.length === 0 || limitPrice === null || shares === null) {
      continue;
    }
    const rawSide = record.side;
    const quoteSide: "BUY" | "SELL" | null =
      rawSide === "BUY" || rawSide === "SELL"
        ? rawSide
        : !isCanonicalOrder && rawSide === undefined
          ? "BUY"
          : null;
    if (quoteSide === null) continue;
    const rawNotional = isCanonicalOrder ? record.size_usdc : record.sizeUsdc;
    const sizeUsdc =
      rawNotional === undefined
        ? Math.round(limitPrice * shares * 1_000_000) / 1_000_000
        : parseFiniteNonNegative(rawNotional);
    if (sizeUsdc === null) continue;
    const outcome =
      typeof record.outcome === "string" && record.outcome.trim().length > 0
        ? record.outcome.trim()
        : null;
    legs.push({
      token_id: tokenId,
      outcome,
      side: quoteSide,
      limit_price: limitPrice,
      shares,
      size_usdc: sizeUsdc,
    });
  }
  return legs;
}

function foldIntended(row: AttemptRow): PolyCopyTradeAttempt["intended"] {
  const quotes = normalizeMakerQuotes(row.intended_quotes).map((leg) => {
    const legMark = row.leg_marks?.get(leg.token_id);
    const legResolution = row.leg_resolutions?.get(leg.token_id);
    if (!legMark && !legResolution) return leg;
    return {
      ...leg,
      ...(legMark ? { mark: legMark } : {}),
      ...(legResolution ? { outcome_resolution: legResolution } : {}),
    };
  });
  const cancelsParsed =
    typeof row.intended_cancels === "string"
      ? (() => {
          try {
            return JSON.parse(row.intended_cancels) as unknown;
          } catch {
            return null;
          }
        })()
      : row.intended_cancels;
  const cancelCount = Array.isArray(cancelsParsed)
    ? cancelsParsed.length
    : undefined;
  const detail =
    typeof row.intended_detail === "string" &&
    row.intended_detail.trim().length > 0
      ? row.intended_detail.trim().slice(0, 160)
      : undefined;

  let foldedSide = side(row.intended_side);
  let tokenId = row.intended_token_id;
  let limitPrice = nullableNumber(row.intended_limit_price);
  let sizeUsdc = nullableNumber(row.intended_size_usdc);

  const firstQuote = quotes[0];
  if (quotes.length === 1 && firstQuote) {
    foldedSide = foldedSide ?? firstQuote.side;
    tokenId = tokenId ?? firstQuote.token_id;
    limitPrice = limitPrice ?? firstQuote.limit_price;
    sizeUsdc = sizeUsdc ?? firstQuote.size_usdc;
  } else if (quotes.length >= 2) {
    const uniqueSides = new Set(quotes.map((q) => q.side));
    foldedSide =
      foldedSide ??
      (uniqueSides.size === 1 ? (firstQuote?.side ?? null) : null);
    sizeUsdc =
      sizeUsdc ??
      Math.round(quotes.reduce((sum, q) => sum + q.size_usdc, 0) * 1_000_000) /
        1_000_000;
  }

  return {
    side: foldedSide,
    token_id: tokenId,
    limit_price: limitPrice,
    size_usdc: sizeUsdc,
    position_branch: row.position_branch,
    target_position_usdc: nullableNumber(row.target_position_usdc),
    ...(detail !== undefined ? { detail } : {}),
    ...(cancelCount !== undefined ? { cancel_count: cancelCount } : {}),
    ...(quotes.length > 0 ? { quotes } : {}),
  };
}

const CONDITION_HEX_RE = /^0x[0-9a-f]{64}$/;
const PLACEHOLDER_TITLE_RE =
  /^(UNKNOWN|Polymarket|Market 0x[0-9a-f]+([.][.][.])?)$/i;

function isMissingOrPlaceholderTitle(
	title: string | null | undefined,
): boolean {
  const trimmed = title?.trim() ?? "";
  return trimmed.length === 0 || PLACEHOLDER_TITLE_RE.test(trimmed);
}

export function foldCorrelatedFillStatus(
  statuses: readonly string[],
  hasFilledShares: boolean,
): string {
  if (statuses.length > 0 && statuses.every((s) => s === "filled")) {
    return "filled";
  }
  if (
    statuses.includes("partial") ||
    hasFilledShares ||
    (statuses.includes("filled") && !statuses.includes("error"))
  ) {
    return "partial";
  }
  return (
    ["error", "open", "pending", "canceled"].find((candidate) =>
      statuses.includes(candidate),
    ) ??
    statuses[0] ??
    "error"
  );
}

type CorrelatedFillAggregateRow = {
  correlation_id: string;
  mode: string;
  fill_count: number | string;
  statuses: unknown;
  any_positive_filled_shares: boolean | null;
  order_id: string | null;
  observed_at: Date | string;
  synced_at: Date | string | null;
  position_lifecycle: string | null;
  shares: string | number | null;
  filled_size_usdc: string | number | null;
  fees_usdc: string | number | null;
  single_token_id: string | null;
  token_count: number | string;
  null_token_count: number | string;
  single_price: string | number | null;
  terminal_reason: string | null;
  filled_token_id?: string | null;
  filled_token_count?: number | string | null;
  filled_null_token_count?: number | string | null;
  filled_side?: string | null;
  filled_side_count?: number | string | null;
  filled_null_side_count?: number | string | null;
  filled_shares?: string | number | null;
  filled_notional_usdc?: string | number | null;
  filled_null_notional_count?: number | string | null;
  filled_at?: Date | string | null;
};

function parseStatuses(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return Array.isArray(parsed)
          ? parsed.filter(
              (v): v is string => typeof v === "string" && v.length > 0,
            )
          : [];
      } catch {
        return [];
      }
    }
    return trimmed
      .replace(/^\{|\}$/g, "")
      .split(",")
      .filter(Boolean);
  }
  return [];
}

async function hydrateMissingConditionTitles(
  tx: AgentGrantTransaction,
  page: AttemptRow[],
  capturedAt: string,
): Promise<void> {
  const missingCids = [
    ...new Set(
      page
        .filter((row) => isMissingOrPlaceholderTitle(row.market_title))
        .map((row) =>
          (row.market_id ?? "")
            .replace(/^prediction-market:polymarket:/, "")
            .trim()
            .toLowerCase(),
        )
        .filter((cid) => CONDITION_HEX_RE.test(cid)),
    ),
  ];
  if (missingCids.length === 0) return;

  const cidValues = sql.join(
    missingCids.map((cid) => sql`(${cid}::text)`),
    sql`, `,
  );
  const titleRows = rowsOf<{
    condition_id_lower: string;
    market_title: string | null;
  }>(
    await tx.execute(sql`
      SELECT k.cid AS condition_id_lower, meta.market_title
      FROM (VALUES ${cidValues}) AS k(cid)
      CROSS JOIN LATERAL (
        SELECT m.market_title
        FROM poly_market_metadata m
        WHERE lower(m.condition_id) = k.cid
          AND nullif(btrim(m.market_title), '') IS NOT NULL
          AND btrim(m.market_title) !~* '^(UNKNOWN|Polymarket|Market 0x[0-9a-f]+([.][.][.])?)$'
          AND m.fetched_at <= ${capturedAt}::timestamptz
        ORDER BY m.fetched_at DESC, m.condition_id
        LIMIT 1
      ) meta
    `),
  );
  const titleByCid = new Map<string, string>();
  for (const r of titleRows) {
    if (r.market_title && !isMissingOrPlaceholderTitle(r.market_title)) {
      titleByCid.set(r.condition_id_lower.toLowerCase(), r.market_title.trim());
    }
  }
  for (const row of page) {
    if (!isMissingOrPlaceholderTitle(row.market_title)) continue;
    const cid = (row.market_id ?? "")
      .replace(/^prediction-market:polymarket:/, "")
      .trim()
      .toLowerCase();
    const resolved = titleByCid.get(cid);
    if (resolved) row.market_title = resolved;
  }
}

function normalizeConditionIdLower(marketId: string | null): string {
  return (marketId ?? "")
    .replace(/^prediction-market:polymarket:/, "")
    .trim()
    .toLowerCase();
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function resolveDirectRowSide(row: AttemptRow): "BUY" | "SELL" | null {
  const raw = row.exec_side?.trim().toUpperCase() ?? "";
  if (raw === "BUY" || raw === "SELL") return raw;
  if (raw.length === 0 && row.algorithm_id === "poly.market-maker.two-sided") {
    return "BUY";
  }
  return null;
}

async function hydrateCorrelatedMakerFills(
  tx: AgentGrantTransaction,
  accountId: string,
  page: AttemptRow[],
  capturedAt: string,
): Promise<void> {
  // Initialize direct-joined single-fill rows without touching intended_token_id.
  for (const row of page) {
    if (row.exec_status === null) continue;
    const directShares = nullableNumber(row.exec_shares);
    if (directShares === null || !(directShares > 0)) continue;
    const tokenId = row.exec_token_id?.trim() || null;
    const resolvedSide = resolveDirectRowSide(row);
    const notional = nullableNumber(row.exec_filled_size_usdc);
    const directPrice = nullableNumber(row.exec_price);
    row.exec_filled_token_id = tokenId;
    row.exec_filled_token_count = tokenId ? 1 : 0;
    row.exec_filled_null_token_count = tokenId ? 0 : 1;
    row.exec_filled_side = resolvedSide;
    row.exec_filled_side_count = resolvedSide ? 1 : 0;
    row.exec_filled_null_side_count = resolvedSide ? 0 : 1;
    row.exec_filled_shares = directShares;
    row.exec_filled_price =
      directPrice !== null && Number.isFinite(directPrice) && directPrice >= 0
        ? directPrice
        : notional !== null && directShares > 0
          ? round6(notional / directShares)
          : null;
    row.exec_filled_at = row.exec_fill_at ?? row.exec_observed_at;
  }

  const unmatched = page.filter(
    (row) =>
      row.outcome === "placed" &&
      row.exec_status === null &&
      Boolean(row.correlation_id),
  );
  const uniquePairs = new Map<string, { cid: string; mode: string }>();
  for (const r of unmatched) {
    if (!r.correlation_id) continue;
    const key = `${r.correlation_id}\u0000${r.mode}`;
    if (!uniquePairs.has(key)) {
      uniquePairs.set(key, { cid: r.correlation_id, mode: r.mode });
    }
  }
  if (uniquePairs.size === 0) return;

  const filledNotionalExpr = sql`CASE
    WHEN COALESCE(f.attributes->>'filled_size_usdc', '') ~ '^[0-9]+(\\.[0-9]+)?$'
      THEN (f.attributes->>'filled_size_usdc')::numeric
    WHEN f.price IS NOT NULL AND f.shares IS NOT NULL
      THEN f.price * f.shares
    ELSE NULL
  END`;
  const filledSideExpr = sql`CASE
    WHEN upper(f.attributes->>'side') IN ('BUY', 'SELL')
      THEN upper(f.attributes->>'side')
    WHEN f.algorithm_id = 'poly.market-maker.two-sided'
      AND NULLIF(btrim(f.attributes->>'side'), '') IS NULL
      THEN 'BUY'
    ELSE NULL
  END`;
  const fillAtExpr = sql`CASE
    WHEN COALESCE(f.attributes->>'last_fill_increase_ms', '') ~ '^[0-9]{1,15}$'
     AND to_timestamp((f.attributes->>'last_fill_increase_ms')::bigint / 1000.0) <= ${capturedAt}::timestamptz
      THEN to_timestamp((f.attributes->>'last_fill_increase_ms')::bigint / 1000.0)
    WHEN f.updated_at IS NOT NULL AND f.updated_at <= ${capturedAt}::timestamptz
      THEN f.updated_at
    ELSE f.observed_at
  END`;

  const pairValues = sql.join(
    [...uniquePairs.values()].map(
      (p) => sql`(${p.cid}::text, ${p.mode}::text)`,
    ),
    sql`, `,
  );
  const aggRows = rowsOf<CorrelatedFillAggregateRow>(
    await tx.execute(sql`
      SELECT
        k.cid AS correlation_id,
        k.mode AS mode,
        agg.fill_count,
        agg.statuses,
        agg.any_positive_filled_shares,
        agg.order_id,
        agg.observed_at,
        agg.synced_at,
        agg.position_lifecycle,
        agg.shares,
        agg.filled_size_usdc,
        agg.fees_usdc,
        agg.single_token_id,
        agg.token_count,
        agg.null_token_count,
        agg.single_price,
        agg.terminal_reason,
        agg.filled_token_id,
        agg.filled_token_count,
        agg.filled_null_token_count,
        agg.filled_side,
        agg.filled_side_count,
        agg.filled_null_side_count,
        agg.filled_shares,
        agg.filled_notional_usdc,
        agg.filled_null_notional_count,
        agg.filled_at
      FROM (VALUES ${pairValues}) AS k(cid, mode)
      CROSS JOIN LATERAL (
        SELECT
          count(*)::int AS fill_count,
          json_agg(DISTINCT f.status) AS statuses,
          bool_or(f.shares IS NOT NULL AND f.shares > 0) AS any_positive_filled_shares,
          CASE WHEN count(*) = 1 THEN min(f.order_id) ELSE NULL END AS order_id,
          max(f.observed_at) AS observed_at,
          max(f.synced_at) AS synced_at,
          CASE
            WHEN count(DISTINCT f.position_lifecycle) FILTER (WHERE f.position_lifecycle IS NOT NULL) = 1
            THEN min(f.position_lifecycle) FILTER (WHERE f.position_lifecycle IS NOT NULL)
            ELSE NULL
          END AS position_lifecycle,
          sum(f.shares) AS shares,
          sum(${filledNotionalExpr}) AS filled_size_usdc,
          sum(f.fees_usdc) AS fees_usdc,
          min(NULLIF(f.attributes->>'token_id', '')) AS single_token_id,
          count(DISTINCT NULLIF(f.attributes->>'token_id', ''))::int AS token_count,
          count(*) FILTER (WHERE NULLIF(f.attributes->>'token_id', '') IS NULL)::int AS null_token_count,
          CASE WHEN count(*) = 1 THEN min(f.price) ELSE NULL END AS single_price,
          (array_agg(
            CASE
              WHEN f.status = 'canceled' THEN NULLIF(f.attributes->>'reason', '')
              WHEN f.status = 'error' THEN NULLIF(f.attributes->>'error', '')
              ELSE NULL
            END
            ORDER BY
              CASE WHEN f.status = 'error' THEN 0 WHEN f.status = 'canceled' THEN 1 ELSE 2 END,
              f.observed_at DESC,
              f.fill_id DESC
          ))[1] AS terminal_reason,
          min(NULLIF(f.attributes->>'token_id', '')) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0) AS filled_token_id,
          count(DISTINCT NULLIF(f.attributes->>'token_id', '')) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0)::int AS filled_token_count,
          count(*) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0 AND NULLIF(f.attributes->>'token_id', '') IS NULL)::int AS filled_null_token_count,
          min(${filledSideExpr}) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0) AS filled_side,
          count(DISTINCT ${filledSideExpr}) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0)::int AS filled_side_count,
          count(*) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0 AND ${filledSideExpr} IS NULL)::int AS filled_null_side_count,
          sum(f.shares) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0) AS filled_shares,
          sum(${filledNotionalExpr}) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0) AS filled_notional_usdc,
          count(*) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0 AND ${filledNotionalExpr} IS NULL)::int AS filled_null_notional_count,
          max(${fillAtExpr}) FILTER (WHERE f.shares IS NOT NULL AND f.shares > 0) AS filled_at
        FROM poly_copy_trade_fills f
        WHERE f.billing_account_id = ${accountId}
          AND f.correlation_id = k.cid
          AND f.mode = k.mode
          AND f.observed_at <= ${capturedAt}::timestamptz
      ) agg
      WHERE agg.fill_count > 0
    `),
  );

  const byKey = new Map<string, CorrelatedFillAggregateRow>();
  for (const agg of aggRows) {
    byKey.set(`${agg.correlation_id}\u0000${agg.mode}`, agg);
  }

  for (const row of unmatched) {
    const agg = byKey.get(`${row.correlation_id}\u0000${row.mode}`);
    if (!agg) continue;

    const fillCount = Number(agg.fill_count);
    const statuses = parseStatuses(agg.statuses);
    const shares = nullableNumber(agg.shares);
    const notional = nullableNumber(agg.filled_size_usdc);
    const fees = nullableNumber(agg.fees_usdc);
    const tokenCount = Number(agg.token_count);
    const nullTokenCount = Number(agg.null_token_count);
    const hasFilledShares =
      agg.any_positive_filled_shares === true ||
      (shares !== null && shares > 0);

    row.exec_status = foldCorrelatedFillStatus(statuses, hasFilledShares);
    row.exec_fill_count = fillCount;
    row.exec_order_id = fillCount === 1 ? agg.order_id : null;
    row.exec_observed_at = agg.observed_at;
    row.exec_synced_at = agg.synced_at;
    row.exec_position_lifecycle = agg.position_lifecycle;
    row.exec_shares = shares;
    row.exec_filled_size_usdc = notional !== null ? round6(notional) : null;
    row.exec_fees_usdc = fees !== null ? round6(fees) : null;
    row.exec_price =
      tokenCount === 1 &&
      nullTokenCount === 0 &&
      shares !== null &&
      shares > 0 &&
      notional !== null
        ? round6(notional / shares)
        : fillCount === 1
          ? agg.single_price
          : null;
    row.exec_terminal_reason = agg.terminal_reason;

    if (agg.filled_token_count !== undefined && agg.filled_token_count !== null) {
      const filledTokenCount = Number(agg.filled_token_count);
      const filledNullTokenCount = Number(agg.filled_null_token_count ?? 0);
      const filledSideCount = Number(agg.filled_side_count ?? 0);
      const filledNullSideCount = Number(agg.filled_null_side_count ?? 0);
      const filledShares = nullableNumber(agg.filled_shares ?? null);
      const filledNotional = nullableNumber(agg.filled_notional_usdc ?? null);
      const filledNullNotionalCount = Number(agg.filled_null_notional_count ?? 0);
      row.exec_filled_token_id = agg.filled_token_id ?? null;
      row.exec_filled_token_count = filledTokenCount;
      row.exec_filled_null_token_count = filledNullTokenCount;
      row.exec_filled_side = side(agg.filled_side ?? null);
      row.exec_filled_side_count = filledSideCount;
      row.exec_filled_null_side_count = filledNullSideCount;
      row.exec_filled_shares = filledShares;
      row.exec_filled_price =
        filledTokenCount === 1 &&
        filledNullTokenCount === 0 &&
        filledNullNotionalCount === 0 &&
        filledShares !== null &&
        filledShares > 0 &&
        filledNotional !== null
          ? round6(filledNotional / filledShares)
          : null;
      row.exec_filled_at = agg.filled_at ?? null;
    }
  }
}

type LegMarkResolutionRow = {
  token_id: string;
  cid_lower: string;
  mark_price: string | number | null;
  mark_observed_at: Date | string | null;
  resolution: string | null;
  resolution_payout: string | number | null;
  resolution_resolved_at: Date | string | null;
};

async function hydrateLegMarksAndResolutions(
  tx: AgentGrantTransaction,
  page: AttemptRow[],
  capturedAt: string,
): Promise<void> {
  const pairMap = new Map<string, { tokenId: string; cidLower: string }>();
  const rowQuotes = new Map<AttemptRow, PolyAttemptQuoteLeg[]>();
  const registerPair = (tokenId: string, cidLower: string) => {
    if (!tokenId) return;
    const key = `${cidLower}\u0000${tokenId}`;
    if (!pairMap.has(key)) pairMap.set(key, { tokenId, cidLower });
  };

  for (const row of page) {
    const cidLower = normalizeConditionIdLower(row.market_id);
    const quotes = normalizeMakerQuotes(row.intended_quotes);
    if (quotes.length > 0) {
      rowQuotes.set(row, quotes);
      for (const leg of quotes) {
        if (quotes.length === 1 && leg.token_id === row.intended_token_id) {
          continue;
        }
        registerPair(leg.token_id, cidLower);
      }
    }
    if (
      row.intended_token_id === null &&
      row.exec_filled_token_count === 1 &&
      (row.exec_filled_null_token_count ?? 0) === 0 &&
      row.exec_filled_token_id
    ) {
      registerPair(row.exec_filled_token_id, cidLower);
    }
  }
  if (pairMap.size === 0) return;

  const pairValues = sql.join(
    [...pairMap.values()].map(
      (p) => sql`(${p.tokenId}::text, ${p.cidLower}::text)`,
    ),
    sql`, `,
  );
  const fetched = rowsOf<LegMarkResolutionRow>(
    await tx.execute(sql`
      SELECT
        k.token_id,
        k.cid_lower,
        mark.price AS mark_price,
        mark.ts AS mark_observed_at,
        o.outcome AS resolution,
        o.payout AS resolution_payout,
        o.resolved_at AS resolution_resolved_at
      FROM (VALUES ${pairValues}) AS k(token_id, cid_lower)
      LEFT JOIN LATERAL (
        SELECT mark_probe.price, mark_probe.ts
        FROM (
          (
            SELECT p.price, p.ts
            FROM poly_market_price_history p
            WHERE p.asset = k.token_id
              AND p.fidelity = '1h'
              AND p.ts <= ${capturedAt}::timestamptz
            ORDER BY p.ts DESC
            LIMIT 1
          )
          UNION ALL
          (
            SELECT p.price, p.ts
            FROM poly_market_price_history p
            WHERE p.asset = k.token_id
              AND p.fidelity = '1d'
              AND p.ts <= ${capturedAt}::timestamptz
            ORDER BY p.ts DESC
            LIMIT 1
          )
        ) mark_probe
        ORDER BY mark_probe.ts DESC
        LIMIT 1
      ) mark ON TRUE
      LEFT JOIN LATERAL (
        SELECT o.outcome, o.payout, o.resolved_at
        FROM poly_market_outcomes o
        WHERE lower(o.condition_id) = k.cid_lower
          AND o.token_id = k.token_id
          AND o.updated_at <= ${capturedAt}::timestamptz
        ORDER BY o.updated_at DESC, o.condition_id
        LIMIT 1
      ) o ON TRUE
    `),
  );

  const markByKey = new Map<string, PolyAttemptMark>();
  const resolutionByKey = new Map<string, PolyAttemptOutcomeResolution>();
  for (const r of fetched) {
    const key = `${r.cid_lower}\u0000${r.token_id}`;
    const price = nullableNumber(r.mark_price);
    const observedAt = toIso(r.mark_observed_at);
    markByKey.set(
      key,
      price !== null && observedAt !== null
        ? { availability: "available", price, observed_at: observedAt }
        : { availability: "unavailable", reason: "no_mark_on_file" },
    );
    if (r.resolution === null) {
      resolutionByKey.set(key, {
        availability: "unavailable",
        reason: "market_unresolved",
      });
    } else {
      const resolution =
        r.resolution === "winner" || r.resolution === "loser"
          ? r.resolution
          : "unknown";
      resolutionByKey.set(key, {
        availability: "resolved",
        resolution,
        payout: nullableNumber(r.resolution_payout),
        resolved_at: toIso(r.resolution_resolved_at),
      });
    }
  }

  for (const row of page) {
    const cidLower = normalizeConditionIdLower(row.market_id);
    const quotes = rowQuotes.get(row);
    if (quotes) {
      const marks = new Map<string, PolyAttemptMark>();
      const resolutions = new Map<string, PolyAttemptOutcomeResolution>();
      for (const leg of quotes) {
        if (quotes.length === 1 && leg.token_id === row.intended_token_id) {
          marks.set(leg.token_id, toMark(row));
          resolutions.set(leg.token_id, toResolution(row));
          continue;
        }
        const key = `${cidLower}\u0000${leg.token_id}`;
        marks.set(
          leg.token_id,
          markByKey.get(key) ?? {
            availability: "unavailable",
            reason: "no_mark_on_file",
          },
        );
        resolutions.set(
          leg.token_id,
          resolutionByKey.get(key) ?? {
            availability: "unavailable",
            reason: "market_unresolved",
          },
        );
      }
      row.leg_marks = marks;
      row.leg_resolutions = resolutions;
    }
    if (
      row.intended_token_id === null &&
      row.exec_filled_token_count === 1 &&
      (row.exec_filled_null_token_count ?? 0) === 0 &&
      row.exec_filled_token_id
    ) {
      const key = `${cidLower}\u0000${row.exec_filled_token_id}`;
      row.hydrated_mark = markByKey.get(key) ?? {
        availability: "unavailable",
        reason: "no_mark_on_file",
      };
      row.hydrated_resolution = resolutionByKey.get(key) ?? {
        availability: "unavailable",
        reason: "market_unresolved",
      };
    }
  }
}

/**
 * Pure helper: validate a two-sided book top (`0 < bestBid < bestAsk < 1`)
 * and return its mid `(bestBid + bestAsk) / 2`, or `null` otherwise.
 */
export function computeValidMid(
  rawBestBid: string | number | null | undefined,
  rawBestAsk: string | number | null | undefined,
): number | null {
  if (rawBestBid === null || rawBestBid === undefined) return null;
  if (rawBestAsk === null || rawBestAsk === undefined) return null;
  const bestBid = Number(rawBestBid);
  const bestAsk = Number(rawBestAsk);
  if (
    !Number.isFinite(bestBid) ||
    !Number.isFinite(bestAsk) ||
    bestBid <= 0 ||
    bestAsk >= 1 ||
    bestBid >= bestAsk
  ) {
    return null;
  }
  return (bestBid + bestAsk) / 2;
}

export interface Markout60sLookupCandidate {
  readonly attemptId: string;
  readonly algorithmId: string;
  readonly mode: "live" | "paper";
  readonly marketId: string;
  readonly tokenId: string;
  readonly side: "BUY" | "SELL";
  readonly fillPrice: number;
  readonly t60Iso: string;
  readonly t180Iso: string;
}

type Markout60sDbRow = {
  attempt_id: string;
  decided_at: Date | string;
  input_snapshot_id: string | null;
  snapshot_present: boolean | null;
  best_bid: string | number | null;
  best_ask: string | number | null;
};

const MARKOUT_60S_CANDIDATE_LIMIT = 25;

/**
 * Exact batched SQL for `m60` markout lookup, exported so
 * `copy-trade-attempts-query-plan.int.test.ts` can `EXPLAIN ANALYZE` it
 * under `appDb` + RLS. Projects only scalar `best_bid`/`best_ask` in SQL so
 * `bookHistory`/`bookHistoryFrames` never cross the wire into Node V8.
 */
export function markout60sLookupQuery(
  accountId: string,
  candidates: readonly Markout60sLookupCandidate[],
  capturedAt: string,
): SQL {
  if (candidates.length === 0) {
    throw new Error("markout60s_candidates_empty");
  }
  const valueRows = sql.join(
    candidates.map(
      (c) =>
        sql`(${c.attemptId}::text, ${c.algorithmId}::text, ${c.mode}::text, ${c.marketId}::text, ${c.tokenId}::text, ${c.t60Iso}::timestamptz, ${c.t180Iso}::timestamptz)`,
    ),
    sql`, `,
  );
  return sql`
    SELECT
      k.attempt_id,
      m.decided_at,
      m.input_snapshot_id,
      m.snapshot_present,
      m.best_bid,
      m.best_ask
    FROM (VALUES ${valueRows}) AS k(attempt_id, algorithm_id, mode, market_id, token_id, t60, t180)
    CROSS JOIN LATERAL (
      SELECT
        d2.id,
        d2.decided_at,
        d2.input_snapshot_id,
        (s.input_snapshot_id IS NOT NULL) AS snapshot_present,
        COALESCE(
          tok.best_bid,
          CASE
            WHEN s.canonical_input->>'yesTokenId' = k.token_id
             AND jsonb_typeof(d2.intent->'run_facts'->'yesBook'->'bestBid') = 'number'
              THEN (d2.intent->'run_facts'->'yesBook'->>'bestBid')::double precision
            WHEN s.canonical_input->>'noTokenId' = k.token_id
             AND jsonb_typeof(d2.intent->'run_facts'->'noBook'->'bestBid') = 'number'
              THEN (d2.intent->'run_facts'->'noBook'->>'bestBid')::double precision
            ELSE NULL
          END
        ) AS best_bid,
        COALESCE(
          tok.best_ask,
          CASE
            WHEN s.canonical_input->>'yesTokenId' = k.token_id
             AND jsonb_typeof(d2.intent->'run_facts'->'yesBook'->'bestAsk') = 'number'
              THEN (d2.intent->'run_facts'->'yesBook'->>'bestAsk')::double precision
            WHEN s.canonical_input->>'noTokenId' = k.token_id
             AND jsonb_typeof(d2.intent->'run_facts'->'noBook'->'bestAsk') = 'number'
              THEN (d2.intent->'run_facts'->'noBook'->>'bestAsk')::double precision
            ELSE NULL
          END
        ) AS best_ask
      FROM poly_copy_trade_decisions d2
      LEFT JOIN poly_algorithm_input_snapshots s
        ON s.billing_account_id = ${accountId}
       AND s.input_snapshot_id = d2.input_snapshot_id
      LEFT JOIN LATERAL (
        SELECT
          CASE
            WHEN jsonb_typeof(CASE WHEN jsonb_typeof(d2.intent->'run_facts'->'tokens') = 'array' THEN (d2.intent->'run_facts'->'tokens'->(t.ord::int - 1))->'rawBestBid' ELSE NULL END) = 'number'
              THEN ((d2.intent->'run_facts'->'tokens'->(t.ord::int - 1))->>'rawBestBid')::double precision
            WHEN jsonb_typeof((t.elem->'book')->'bestBid') = 'number'
              THEN ((t.elem->'book')->>'bestBid')::double precision
            ELSE NULL
          END AS best_bid,
          CASE
            WHEN jsonb_typeof(CASE WHEN jsonb_typeof(d2.intent->'run_facts'->'tokens') = 'array' THEN (d2.intent->'run_facts'->'tokens'->(t.ord::int - 1))->'rawBestAsk' ELSE NULL END) = 'number'
              THEN ((d2.intent->'run_facts'->'tokens'->(t.ord::int - 1))->>'rawBestAsk')::double precision
            WHEN jsonb_typeof((t.elem->'book')->'bestAsk') = 'number'
              THEN ((t.elem->'book')->>'bestAsk')::double precision
            ELSE NULL
          END AS best_ask
        FROM jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(s.canonical_input->'tokens') = 'array'
              THEN s.canonical_input->'tokens'
            ELSE '[]'::jsonb
          END
        ) WITH ORDINALITY AS t(elem, ord)
        WHERE t.elem->>'tokenId' = k.token_id
        LIMIT 1
      ) tok ON TRUE
      WHERE d2.billing_account_id = ${accountId}
        AND d2.algorithm_id = k.algorithm_id
        AND d2.algorithm_id IS NOT NULL
        AND d2.decided_at >= k.t60
        AND d2.decided_at <= LEAST(k.t180, ${capturedAt}::timestamptz)
        AND d2.mode = k.mode
        AND (d2.intent->>'market_id') = k.market_id
      ORDER BY d2.decided_at ASC, d2.id ASC
      LIMIT ${MARKOUT_60S_CANDIDATE_LIMIT}
    ) m
    ORDER BY k.attempt_id, m.decided_at ASC, m.id ASC
  `;
}

async function hydrateMarkout60s(
  tx: AgentGrantTransaction,
  accountId: string,
  page: AttemptRow[],
  capturedAt: string,
): Promise<void> {
  const capturedMs = Date.parse(capturedAt);
  const eligible: Markout60sLookupCandidate[] = [];
  const rowByAttemptId = new Map<string, AttemptRow>();

  for (const row of page) {
    if (
      row.exec_status === null ||
      typeof row.exec_filled_shares !== "number" ||
      !(row.exec_filled_shares > 0)
    ) {
      row.markout_60s = {
        availability: "unavailable",
        reason: "no_filled_leg",
      };
      continue;
    }
    if (
      row.exec_filled_token_count !== 1 ||
      (row.exec_filled_null_token_count ?? 0) > 0 ||
      !row.exec_filled_token_id ||
      row.exec_filled_side_count !== 1 ||
      (row.exec_filled_null_side_count ?? 0) > 0 ||
      !row.exec_filled_side ||
      typeof row.exec_filled_price !== "number" ||
      !Number.isFinite(row.exec_filled_price) ||
      row.exec_filled_price < 0
    ) {
      row.markout_60s = {
        availability: "unavailable",
        reason: "multi_token_fill_ambiguous",
      };
      continue;
    }
    const fillAtIso = toIso(row.exec_filled_at ?? null);
    const fillAtMs = fillAtIso !== null ? Date.parse(fillAtIso) : Number.NaN;
    if (!Number.isFinite(fillAtMs) || fillAtMs + 60_000 > capturedMs) {
      row.markout_60s = {
        availability: "unavailable",
        reason: "horizon_incomplete",
      };
      continue;
    }
    if (!row.market_id || !row.algorithm_id) {
      row.markout_60s = {
        availability: "unavailable",
        reason: "no_mid_at_60s",
      };
      continue;
    }
    const candidate: Markout60sLookupCandidate = {
      attemptId: row.attempt_id,
      algorithmId: row.algorithm_id,
      mode: mode(row.mode),
      marketId: row.market_id,
      tokenId: row.exec_filled_token_id,
      side: row.exec_filled_side,
      fillPrice: row.exec_filled_price,
      t60Iso: new Date(fillAtMs + 60_000).toISOString(),
      t180Iso: new Date(fillAtMs + 180_000).toISOString(),
    };
    eligible.push(candidate);
    rowByAttemptId.set(row.attempt_id, row);
  }
  if (eligible.length === 0) return;

  const dbRows = rowsOf<Markout60sDbRow>(
    await tx.execute(markout60sLookupQuery(accountId, eligible, capturedAt)),
  );
  const grouped = new Map<string, Markout60sDbRow[]>();
  for (const r of dbRows) {
    const list = grouped.get(r.attempt_id) ?? [];
    list.push(r);
    grouped.set(r.attempt_id, list);
  }

  for (const candidate of eligible) {
    const row = rowByAttemptId.get(candidate.attemptId);
    if (!row) continue;
    const rowsForAttempt = grouped.get(candidate.attemptId) ?? [];
    let resolved: PolyAttemptMarkout60s | null = null;
    let sawExpired = false;
    for (const r of rowsForAttempt) {
      if (r.input_snapshot_id !== null && r.snapshot_present === false) {
        sawExpired = true;
      }
      const mid60s = computeValidMid(r.best_bid, r.best_ask);
      if (mid60s === null) continue;
      const observedAt = toIso(r.decided_at);
      if (!observedAt) continue;
      const sign = candidate.side === "BUY" ? 1 : -1;
      const markoutCents =
        Math.round(sign * (mid60s - candidate.fillPrice) * 100 * 10_000) /
          10_000 || 0;
      resolved = {
        availability: "available",
        horizon_sec: 60,
        side: candidate.side,
        fill_price: candidate.fillPrice,
        mid_60s: mid60s,
        markout_cents: markoutCents,
        observed_at: observedAt,
        source: "decision_book_top",
      };
      break;
    }
    row.markout_60s = resolved ?? {
      availability: "unavailable",
      reason: sawExpired ? "snapshot_expired" : "no_mid_at_60s",
    };
  }
}

function toAttempt(row: AttemptRow, fallbackIso: string): PolyCopyTradeAttempt {
  const parsedAlgorithmId = PolyAlgorithmIdSchema.safeParse(row.algorithm_id);
  const algorithm =
    parsedAlgorithmId.success &&
    row.algorithm_version_id &&
    row.config_hash &&
    row.input_snapshot_id &&
    row.assignment_id &&
    row.correlation_id
      ? ({
          availability: "observed" as const,
          algorithm_id: parsedAlgorithmId.data,
          algorithm_version_id: row.algorithm_version_id,
          config_hash: row.config_hash,
          input_snapshot_id: row.input_snapshot_id,
          assignment_id: row.assignment_id,
          correlation_id: row.correlation_id,
        } as const)
      : ({
          availability: "unavailable" as const,
          reason: "legacy_attempt_without_lineage" as const,
        } as const);
  // Retention deletes unreferenced snapshots after 48h; a skipped decision can still name one.
  const expired =
    algorithm.availability === "observed" &&
    row.input_snapshot_present === false;
  return {
    attempt_id: row.attempt_id,
    decided_at: toIso(row.decided_at) ?? fallbackIso,
    target_id: row.target_id,
    target_wallet: row.target_wallet,
    fill_id: row.fill_id,
    market_id: row.market_id,
    market_title: row.market_title,
    outcome_label: row.outcome_label,
    mode: mode(row.mode),
    algorithm: expired
      ? ({
          availability: "unavailable" as const,
          reason: "input_snapshot_expired" as const,
        } as const)
      : algorithm,
    decision: { outcome: row.outcome, reason: row.reason },
    intended: foldIntended(row),
    executed: toExecuted(row),
    mark: toMark(row),
    outcome_resolution: toResolution(row),
    ...(row.markout_60s ? { markout_60s: row.markout_60s } : {}),
  };
}

/**
 * One frozen page of the account's mirror-attempt tape.
 *
 * Returns `null` only when the account has never attempted a mirror AND no
 * cursor was supplied — i.e. there is no tape here at all — which the executor
 * renders as a non-disclosing 404. An empty later page returns normally.
 */
export async function getRecentAttemptsForAccount(
  tx: AgentGrantTransaction,
  rawQuery: PolyAccountRecentAttemptsQuery,
  accountId: string,
): Promise<PolyAccountRecentAttemptsResponse | null> {
  // ACCOUNT_IS_EXPLICIT — the executor passes the authorized account explicitly. Overriding the
  // field here rather than threading a second parameter keeps the exported
  // `copyTradeAttemptsSelect` signature (and its EXPLAIN test) unchanged while
  // guaranteeing every predicate below is bound to the AUTHORIZED account.
  const query: PolyAccountRecentAttemptsQuery = {
    ...rawQuery,
    billing_account_id: accountId,
  };
  await tx.execute(
    sql.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`),
  );

  // Freeze the cutoff. Page 1 omits it; later pages MUST echo it back so tape
  // membership cannot shift underneath pagination.
  const clockRows = rowsOf<{ now: Date | string }>(
    await tx.execute(sql`SELECT clock_timestamp() AS now`),
  );
  const serverNowIso =
    toIso(clockRows[0]?.now ?? null) ?? new Date().toISOString();

  if (query.captured_at !== undefined) {
    // Reject rather than clamp: a future cutoff would page over rows that do
    // not exist yet, producing a tape that changes shape as time passes.
    if (Date.parse(query.captured_at) > Date.parse(serverNowIso)) {
      throw new InvalidAttemptCapturedAtError();
    }
  }
  const capturedAt = query.captured_at ?? serverNowIso;

  const cursor = query.cursor ? decodeAttemptCursor(query.cursor) : null;
  const limit = Math.min(query.limit, POLY_COPY_ATTEMPTS_MAX_LIMIT);

  // Freshness probe: single-row index seek on `poly_copy_trade_decisions_account_tape_idx`
  // (or `poly_copy_trade_decisions_account_algorithm_tape_idx` when `algorithm_id` is set).
  const freshnessRows = rowsOf<{ most_recent: Date | string | null }>(
    await tx.execute(sql`
      SELECT d.decided_at AS most_recent
      FROM poly_copy_trade_decisions d
      WHERE d.billing_account_id = ${query.billing_account_id}
        AND d.decided_at <= ${capturedAt}::timestamptz
        AND ${algorithmFilter(query.algorithm_id)}
      ORDER BY d.decided_at DESC, d.id DESC
      LIMIT 1
    `),
  );
  const mostRecentAttemptAt = toIso(freshnessRows[0]?.most_recent ?? null);

  // No tape at all and no cursor -> indistinguishable not-found (unless scoped
  // to an algorithm filter, which legitimately reports never_attempted).
  if (mostRecentAttemptAt === null && cursor === null && !query.algorithm_id) {
    return null;
  }

  const rawRows =
    mostRecentAttemptAt === null && cursor === null
      ? []
      : rowsOf<AttemptRow>(
          await tx.execute(
            copyTradeAttemptsSelect(query, capturedAt, cursor, limit),
          ),
        );

  // limit+1 was fetched, so truncation is OBSERVED rather than inferred.
  const truncated = rawRows.length > limit;
  const page = rawRows.slice(0, limit);
  const metadata = await readPositionMetadata({
    db: tx,
    keys: page.map((row) => ({
      conditionId: (row.market_id ?? "").replace(
        /^prediction-market:polymarket:/,
        "",
      ),
      tokenId: row.intended_token_id,
      walletAddress: row.target_wallet,
    })),
    capturedAt,
  });
  for (const row of page) {
    const saved = metadata.get(
      positionMetadataRequestKey({
        conditionId: (row.market_id ?? "").replace(
          /^prediction-market:polymarket:/,
          "",
        ),
        tokenId: row.intended_token_id,
        walletAddress: row.target_wallet,
      }) ?? "",
    );
    if (saved) {
      row.market_title = saved.marketTitle ?? row.market_title;
      row.outcome_label =
        saved.availability === "conflict"
          ? null
          : (saved.outcome ?? row.outcome_label);
    }
  }
  await hydrateCorrelatedMakerFills(
    tx,
    query.billing_account_id,
    page,
    capturedAt,
  );
  await Promise.all([
    hydrateMissingConditionTitles(tx, page, capturedAt),
    hydrateLegMarksAndResolutions(tx, page, capturedAt),
    hydrateMarkout60s(tx, query.billing_account_id, page, capturedAt),
  ]);
  const attempts = page.map((row) => toAttempt(row, capturedAt));
  const last = page.at(-1);

  const stalenessSeconds =
    mostRecentAttemptAt === null
      ? null
      : Math.max(
          0,
          Math.round(
            (Date.parse(capturedAt) - Date.parse(mostRecentAttemptAt)) / 1000,
          ),
        );

  const freshnessStatus =
    stalenessSeconds === null
      ? ("never_attempted" as const)
      : stalenessSeconds > FRESHNESS_STALE_AFTER_SECONDS
        ? ("stale" as const)
        : ("fresh" as const);

  const missingLedgerRow = attempts.filter(
    (attempt) => attempt.executed.availability === "ledger_row_missing",
  ).length;
  const missingMark = attempts.filter(
    (attempt) => attempt.mark.availability === "unavailable",
  ).length;

  return {
    billing_account_id: query.billing_account_id,
    mode: query.mode,
    outcome: query.outcome,
    target_id: query.target_id ?? null,
    since: query.since ?? null,
    until: query.until ?? null,
    captured_at: capturedAt,
    limit,
    attempts,
    next_cursor:
      truncated && last
        ? encodeAttemptCursor({
            decidedAt: toIso(last.decided_at) ?? capturedAt,
            attemptId: last.attempt_id,
          })
        : null,
    truncated,
    freshness: {
      most_recent_attempt_at: mostRecentAttemptAt,
      staleness_seconds: stalenessSeconds,
      status: freshnessStatus,
    },
    completeness: {
      complete: !truncated && missingLedgerRow === 0,
      truncated,
      attempts_missing_ledger_row: missingLedgerRow,
      attempts_missing_mark: missingMark,
      spine: "poly_copy_trade_decisions",
    },
  };
}
