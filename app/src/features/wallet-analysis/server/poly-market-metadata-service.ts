// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/poly-market-metadata-service`
 * Purpose: Refresh `poly_market_metadata` rows by projecting already-persisted
 *   `/positions` JSONB from `poly_trader_current_positions.raw` into typed
 *   columns. Owns the only writes to `poly_market_metadata`; readers JOIN on
 *   `condition_id`.
 * Scope: Pure server service. Caller owns DB + logger; this module runs a
 *   single SQL upsert per tick.
 * Invariants:
 *   - SINGLE_SOURCE_OF_TRUTH: one canonical typed row per `condition_id`.
 *   - NO_NEW_HTTP: the projection runs entirely off data we already polled
 *     via `/positions` — zero new Polymarket calls. The Gamma
 *     `/markets?condition_ids=…` endpoint silently ignores its filter and
 *     was removed; readers fall back via COALESCE to the position raw when
 *     metadata rows haven't materialized yet.
 *   - NONEMPTY_FIELD_WINS: when multiple traders hold the same market, the
 *     row sourced from the most recently observed position wins
 *     (DISTINCT ON + ORDER BY last_observed_at DESC). Market-level fields
 *     are stable across traders, so this is deterministic in practice.
 *   - WRITE_ONLY_ON_CHANGE: stable typed metadata is compared null-safely;
 *     unchanged rows do not rewrite `raw`/`fetched_at` every observation tick.
 * Side-effects: DB write (`poly_market_metadata`).
 * Links: nodes/poly/packages/db-schema/src/trader-activity.ts (table).
 * @internal
 */

import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

type Db =
  | NodePgDatabase<Record<string, unknown>>
  | PostgresJsDatabase<Record<string, unknown>>;

type LoggerPort = {
  info: (obj: Record<string, unknown>, msg?: string) => void;
  warn: (obj: Record<string, unknown>, msg?: string) => void;
  error: (obj: Record<string, unknown>, msg?: string) => void;
};

export type RefreshMarketMetadataResult = {
  /** Distinct condition_ids the projection covered. */
  scanned: number;
  /** Rows upserted into `poly_market_metadata`. */
  written: number;
};

const PLACEHOLDER_TITLE_RE = /^(Polymarket|UNKNOWN|Market 0x)/i;

export type GammaMarketMetadataInput = {
  readonly conditionId: string;
  readonly marketTitle?: string | null;
  readonly marketSlug?: string | null;
  readonly eventTitle?: string | null;
  readonly eventSlug?: string | null;
  readonly endDate?: string | null;
};

function cleanMetadataText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function cleanMetadataTitle(value: string | null | undefined): string | null {
  const trimmed = cleanMetadataText(value);
  return trimmed !== null && !PLACEHOLDER_TITLE_RE.test(trimmed) ? trimmed : null;
}

function cleanMetadataIsoDate(value: string | null | undefined): string | null {
  const trimmed = cleanMetadataText(value);
  if (trimmed === null) return null;
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null;
}

async function executeUpsertFromCandidates(
  db: Db,
  candidatesCte: ReturnType<typeof sql>
): Promise<RefreshMarketMetadataResult> {
  const result = await db.execute<{
    scanned: number | string;
    written: number | string;
  }>(sql`
    WITH ${candidatesCte},
    upserted AS (
      INSERT INTO poly_market_metadata (
        condition_id,
        market_title,
        market_slug,
        event_title,
        event_slug,
        end_date,
        raw,
        fetched_at
      )
      SELECT
        condition_id,
        market_title,
        market_slug,
        event_title,
        event_slug,
        end_date,
        raw,
        now()
      FROM candidates
      ON CONFLICT (condition_id) DO UPDATE SET
        market_title = COALESCE(EXCLUDED.market_title, poly_market_metadata.market_title),
        market_slug = COALESCE(EXCLUDED.market_slug, poly_market_metadata.market_slug),
        event_title = COALESCE(EXCLUDED.event_title, poly_market_metadata.event_title),
        event_slug = COALESCE(EXCLUDED.event_slug, poly_market_metadata.event_slug),
        end_date = COALESCE(EXCLUDED.end_date, poly_market_metadata.end_date),
        raw          = EXCLUDED.raw,
        fetched_at   = EXCLUDED.fetched_at
      WHERE ROW(
        poly_market_metadata.market_title,
        poly_market_metadata.market_slug,
        poly_market_metadata.event_title,
        poly_market_metadata.event_slug,
        poly_market_metadata.end_date
      ) IS DISTINCT FROM ROW(
        COALESCE(EXCLUDED.market_title, poly_market_metadata.market_title),
        COALESCE(EXCLUDED.market_slug, poly_market_metadata.market_slug),
        COALESCE(EXCLUDED.event_title, poly_market_metadata.event_title),
        COALESCE(EXCLUDED.event_slug, poly_market_metadata.event_slug),
        COALESCE(EXCLUDED.end_date, poly_market_metadata.end_date)
      )
      RETURNING 1
    )
    SELECT
      (SELECT COUNT(*)::int FROM candidates) AS scanned,
      (SELECT COUNT(*)::int FROM upserted) AS written
  `);
  return extractCounts(result);
}

/**
 * Refresh `poly_market_metadata` by projecting position-raw JSONB into typed
 * columns. Single-statement upsert; unchanged metadata performs zero writes.
 */
export async function refreshMarketMetadata(deps: {
  db: Db;
  logger: LoggerPort;
}): Promise<RefreshMarketMetadataResult> {
  try {
    const counts = await executeUpsertFromCandidates(
      deps.db,
      sql`candidates AS MATERIALIZED (
        SELECT lower(condition_id) AS condition_id,
          (array_agg(CASE WHEN raw->>'title' !~* '^(Polymarket|UNKNOWN|Market 0x)' THEN NULLIF(raw->>'title', '') END ORDER BY last_observed_at DESC, trader_wallet_id) FILTER (WHERE CASE WHEN raw->>'title' !~* '^(Polymarket|UNKNOWN|Market 0x)' THEN NULLIF(raw->>'title', '') END IS NOT NULL))[1] AS market_title,
          (array_agg(NULLIF(raw->>'slug', '') ORDER BY last_observed_at DESC, trader_wallet_id) FILTER (WHERE NULLIF(raw->>'slug', '') IS NOT NULL))[1] AS market_slug,
          (array_agg(NULLIF(raw->>'eventTitle', '') ORDER BY last_observed_at DESC, trader_wallet_id) FILTER (WHERE NULLIF(raw->>'eventTitle', '') IS NOT NULL))[1] AS event_title,
          (array_agg(NULLIF(raw->>'eventSlug', '') ORDER BY last_observed_at DESC, trader_wallet_id) FILTER (WHERE NULLIF(raw->>'eventSlug', '') IS NOT NULL))[1] AS event_slug,
          (array_agg((NULLIF(raw->>'endDate', ''))::timestamptz ORDER BY last_observed_at DESC, trader_wallet_id) FILTER (WHERE (NULLIF(raw->>'endDate', ''))::timestamptz IS NOT NULL))[1] AS end_date,
          (array_agg(raw ORDER BY last_observed_at DESC, trader_wallet_id))[1] AS raw
        FROM poly_trader_current_positions
        WHERE active = true AND raw IS NOT NULL AND condition_id <> ''
        GROUP BY lower(condition_id)
      )`
    );
    deps.logger.info(
      {
        event: "poly.market_metadata.refresh",
        phase: "tick_ok",
        scanned: counts.scanned,
        written: counts.written,
      },
      "market metadata refresh complete"
    );
    return counts;
  } catch (err: unknown) {
    deps.logger.warn(
      {
        event: "poly.market_metadata.refresh",
        phase: "projection_error",
        err: err instanceof Error ? err.message : String(err),
      },
      "market metadata projection failed"
    );
    return { scanned: 0, written: 0 };
  }
}

/**
 * Upsert canonical Gamma market metadata into `poly_market_metadata` before any
 * positions/fills exist so makers and all dashboard readers share one source.
 */
export async function upsertGammaMarketMetadata(deps: {
  db: Db;
  logger: LoggerPort;
  markets: readonly GammaMarketMetadataInput[];
}): Promise<RefreshMarketMetadataResult> {
  const byCid = new Map<
    string,
    {
      condition_id: string;
      market_title: string | null;
      market_slug: string | null;
      event_title: string | null;
      event_slug: string | null;
      end_date: string | null;
      raw: Record<string, unknown>;
    }
  >();
  for (const m of deps.markets) {
    const cid = m.conditionId.trim().toLowerCase();
    if (!cid) continue;
    const marketTitle = cleanMetadataTitle(m.marketTitle);
    const marketSlug = cleanMetadataText(m.marketSlug);
    const eventTitle = cleanMetadataTitle(m.eventTitle);
    const eventSlug = cleanMetadataText(m.eventSlug);
    const endDate = cleanMetadataIsoDate(m.endDate);
    if (
      marketTitle === null &&
      marketSlug === null &&
      eventTitle === null &&
      eventSlug === null &&
      endDate === null
    ) {
      continue;
    }
    byCid.set(cid, {
      condition_id: cid,
      market_title: marketTitle,
      market_slug: marketSlug,
      event_title: eventTitle,
      event_slug: eventSlug,
      end_date: endDate,
      raw: {
        source: "gamma",
        conditionId: cid,
        ...(marketTitle ? { question: marketTitle } : {}),
        ...(marketSlug ? { slug: marketSlug } : {}),
        ...(eventTitle ? { eventTitle } : {}),
        ...(eventSlug ? { eventSlug } : {}),
        ...(endDate ? { endDate } : {}),
      },
    });
  }
  const rows = [...byCid.values()];
  if (rows.length === 0) return { scanned: 0, written: 0 };

  try {
    const payload = JSON.stringify(rows);
    return await executeUpsertFromCandidates(
      deps.db,
      sql`candidates AS MATERIALIZED (
        SELECT
          r.condition_id,
          NULLIF(r.market_title, '') AS market_title,
          NULLIF(r.market_slug, '') AS market_slug,
          NULLIF(r.event_title, '') AS event_title,
          NULLIF(r.event_slug, '') AS event_slug,
          CASE WHEN r.end_date IS NOT NULL THEN r.end_date::timestamptz ELSE NULL END AS end_date,
          r.raw
        FROM jsonb_to_recordset(${payload}::jsonb) AS r(
          condition_id text,
          market_title text,
          market_slug text,
          event_title text,
          event_slug text,
          end_date text,
          raw jsonb
        )
      )`
    );
  } catch (err: unknown) {
    deps.logger.warn(
      {
        event: "poly.market_metadata.refresh",
        phase: "gamma_upsert_error",
        err: err instanceof Error ? err.message : String(err),
      },
      "gamma market metadata upsert failed"
    );
    return { scanned: 0, written: 0 };
  }
}

/**
 * Bounded per-process deduplicator over `upsertGammaMarketMetadata` so repeated
 * game-state polls perform zero DB writes for unchanged conditions.
 */
export function createGammaMetadataRecorder(deps: {
  db: Db;
  logger: LoggerPort;
  maxEntries?: number;
}): {
  record: (
    markets: readonly GammaMarketMetadataInput[]
  ) => Promise<RefreshMarketMetadataResult>;
} {
  const maxEntries = Math.max(1, deps.maxEntries ?? 10_000);
  const seen = new Map<string, string>();
  return {
    async record(markets) {
      const pending: Array<{
        input: GammaMarketMetadataInput;
        cid: string;
        sig: string;
      }> = [];
      for (const m of markets) {
        const cid = m.conditionId.trim().toLowerCase();
        if (!cid) continue;
        const marketTitle = cleanMetadataTitle(m.marketTitle);
        const marketSlug = cleanMetadataText(m.marketSlug);
        const eventTitle = cleanMetadataTitle(m.eventTitle);
        const eventSlug = cleanMetadataText(m.eventSlug);
        const endDate = cleanMetadataIsoDate(m.endDate);
        if (
          marketTitle === null &&
          marketSlug === null &&
          eventTitle === null &&
          eventSlug === null &&
          endDate === null
        ) {
          continue;
        }
        const sig = JSON.stringify([
          marketTitle,
          marketSlug,
          eventTitle,
          eventSlug,
          endDate,
        ]);
        if (seen.get(cid) === sig) continue;
        pending.push({ input: m, cid, sig });
      }
      if (pending.length === 0) return { scanned: 0, written: 0 };
      const result = await upsertGammaMarketMetadata({
        db: deps.db,
        logger: deps.logger,
        markets: pending.map((entry) => entry.input),
      });
      if (result.scanned > 0) {
        for (const entry of pending) {
          if (seen.has(entry.cid)) seen.delete(entry.cid);
          seen.set(entry.cid, entry.sig);
          if (seen.size > maxEntries) {
            const oldest = seen.keys().next().value;
            if (oldest !== undefined) seen.delete(oldest);
          }
        }
      }
      return result;
    },
  };
}

/**
 * `db.execute` returns different shapes across the two drizzle drivers
 * (`postgres-js` returns an array-like; `node-postgres` returns a `QueryResult`
 * with `.rows`). Normalize the single aggregate row from either driver.
 */
function extractCounts(result: unknown): RefreshMarketMetadataResult {
  let rows: unknown[] = [];
  if (Array.isArray(result)) rows = result;
  if (result && typeof result === "object") {
    const resultRows = (result as { rows?: unknown }).rows;
    if (Array.isArray(resultRows)) rows = resultRows;
  }
  const first = rows[0] as
    | { scanned?: number | string; written?: number | string }
    | undefined;
  return {
    scanned: Number(first?.scanned ?? 0),
    written: Number(first?.written ?? 0),
  };
}
