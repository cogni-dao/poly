// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/lineage-retention/position-gap-lineage-retention`
 * Purpose: Expire unreferenced Position-gap lineage after 48 hours. Before contract
 *   `position-gap-book-input-v3` every 30s reconcile persisted a new multi-MB
 *   `poly_algorithm_input_snapshots` row (bug.5540: 89.5 GB of a 105 GB database).
 *   Since v3 the id hashes decision facts only, so an unchanged book reuses its row.
 * Scope: Bounded per-account SQL on the service pool plus the tick orchestrator that logs
 *   stable events. Does not schedule (the bootstrap job does), return bytes to the volume
 *   (`VACUUM FULL` is separate maintenance), or change what planners persist.
 * Invariants:
 *   - LEDGER_ROWS_NEVER_DELETED: a run survives while any `poly_position_gap_actions.run_id`
 *     or `poly_position_gap_cohorts.created_run_id` references it, while its status is
 *     `failed`, `halted` or `running`, or while it is the newest run of its (account, target)
 *     (the runtime reads it as live state). A snapshot survives while a kept run, any
 *     `poly_copy_trade_fills` row, or any `placed`/`error` `poly_copy_trade_decisions` row
 *     references the same (billing_account_id, input_snapshot_id).
 *   - AGE_PLUS_NOT_EXISTS: the eligible set is defined by age and `NOT EXISTS`, so no cursor
 *     is needed and a re-run is idempotent. Fills/decisions have no FK to snapshots; the 48h
 *     age is the guard against a fresh reference.
 *   - RUNS_WITH_THEIR_SNAPSHOTS: an hour batch deletes a deletable snapshot's expired runs first, in
 *     the same transaction (runs -> snapshots is `ON DELETE RESTRICT`); the null-snapshot run pass
 *     runs after the hour batches.
 *   - BOUNDED_TICK: at most 2,000 runs and 200 snapshots per tick, 500 runs / 50 snapshots per
 *     statement, each in its own short transaction under `SET LOCAL statement_timeout` of 5s;
 *     a tick stops at a 20s deadline and yields to the event loop between batches. Bounds the
 *     WAL a tick writes (about its deleted bytes) below the default 1 GB `max_wal_size`.
 *   - REPLAY_SAMPLE: the oldest snapshot of each (account, algorithm_id, target, UTC clock hour)
 *     stays until it is 90 days old (the target is the lowest `target_id` of its decisions, else
 *     of its runs, else none). Only the oldest run of a sample snapshot stays. Keys are resolved
 *     for the whole hour in one statement before the batch deletes runs and snapshots by id in
 *     one transaction, so a deleted run never changes a key.
 *   - STORED_HOUR_CURSOR: each account's hour cursor and its last reset time persist in
 *     `poly_retention_hour_cursors`, written in the same transaction as each hour batch
 *     (including a sample-only or skipped hour that only advances it). A restart or deploy
 *     resumes from the stored hour; the cursor resets once a day, measured from the stored
 *     reset time (task.1791071033, bug.5125).
 *   - INDEXES_OR_NO_PROBE: the `NOT EXISTS` probes need five indexes built CONCURRENTLY by the
 *     hydration-index sidecar; a tick that finds one missing or invalid logs
 *     `poly.db_retention.skipped` and probes nothing.
 *   - MODE_IS_CODE: candidate-a, preview and production delete (production approved by the CEO
 *     2026-12-09 on the measured dry-run numbers); every other environment runs `dry_run` and
 *     logs eligible rows and exact bytes by algorithm, kept rows by reason and `max_wal_size`.
 *     Reverting the production term is the stop path.
 *   - BYTES_FIRST: a delete tick lists accounts and runs the snapshot hour batches first (at most
 *     75% of the 20s deadline), then discovers run targets and runs the null-snapshot run pass
 *     with the time left, so a slow database cannot starve the snapshot deletes (bug.5107).
 *   - DELETE_RECHECKS_IN_STATEMENT: every delete statement re-checks the full NOT EXISTS
 *     predicate on the row it deletes, in the same statement as the candidate scan. That sees
 *     references committed before the statement began; a fill or decision committed during it
 *     can still lose an old snapshot (no FK), so the 48h age is the real guard. Since v3 a new
 *     reconcile can reuse an OLD snapshot id; a remaining run that references it keeps it, and
 *     the run insert retries once after a `23503` on `poly_position_gap_runs_input_snapshot_fk`
 *     (task.1791071031, `persistPlan`).
 *   - DRY_RUN_IS_A_RESUMABLE_WALK: `dry_run` walks the aged rows in windows of about 1,000 rows,
 *     each its own 5s statement, keeps its position across ticks (see
 *     `position-gap-lineage-dry-run`), logs one `complete=true` event per walk, and reports exact
 *     stored bytes by `algorithm_id` x `input_contract_version` (bug.5103).
 *   - WINDOW_CHECK_IS_A_WALK: deletes skip a failing hour and advance per account, so what they
 *     delete cannot prove what remains. When the job passes `windowWalk`, a delete tick does its
 *     delete work first, then advances that same resumable walk (snapshot units of every account,
 *     the same predicates as `dry_run`) with the rest of its deadline. The walk restarts at most
 *     once every 24 hours from its start. The tick reports `windowWalkCompletedAtMs` only on the
 *     tick the walk completes with every window counted; the job sets its gauges from that alone
 *     (task.1791071055).
 * Side-effects: Postgres DELETE and hour-cursor upsert (delete mode) / SELECT (dry_run)
 *   through the injected service database; log events.
 * Links: task.1791071028, task.1791071055, story.5034, bug.5540, bug.5125,
 *   https://poly.cognidao.org/knowledge/poly-storage-retention
 * @internal
 */

import type { Database } from "@cogni/db-client";
import type { LoggerPort } from "@cogni/poly-market-provider";
import { type SQL, sql } from "drizzle-orm";

import { EVENT_NAMES } from "@/shared/observability/events";
import {
	advanceDryRunWalk,
	DRY_RUN_REFRESH_MS,
	DRY_RUN_WINDOW_ROWS,
	type DryRunStore,
	type DryRunSummary,
	type DryRunWalk,
	isWalkDone,
	newDryRunWalk,
	type RunTarget,
	resetDryRunWalk,
	startDryRunWalk,
	summarizeDryRunWalk,
	WALK_BEGINNING,
	WALK_END,
} from "./position-gap-lineage-dry-run";

export type { DryRunSummary, DryRunWalk } from "./position-gap-lineage-dry-run";
export { newDryRunWalk } from "./position-gap-lineage-dry-run";

/** Unreferenced lineage younger than this is kept (a constant, not a switch). */
export const LINEAGE_RETENTION_HOURS = 48;
/** A replay sample stays until it is this many days old. */
export const SAMPLE_DAYS = 90;
export const RUNS_PER_TICK = 2_000;
export const SNAPSHOTS_PER_TICK = 200;
/** Runs are small; snapshots are 0.8-2.3 MB each, so the snapshot batch is smaller. */
export const RUN_BATCH_LIMIT = 500;
/** Hour batch: most runs one statement deletes; a full statement means the hour is not done. */
export const HOUR_RUNS_LIMIT = 2_000;
/** Hour batch: most pinned snapshots whose expired runs one statement may delete. */
export const PINNED_PER_HOUR = 500;
export const SNAPSHOT_BATCH_LIMIT = 50;
/** Per-statement ceiling (SET LOCAL, transaction scoped; the shared pool never inherits it). */
export const RETENTION_STATEMENT_TIMEOUT_MS = 5_000;
/** Wall-clock ceiling for one tick across every batch. */
export const RETENTION_TICK_DEADLINE_MS = 20_000;
/**
 * A dry-run tick takes windows until this deadline, then resumes next tick. The walk lives in
 * memory and a deploy restarts it, so it must finish in tens of minutes: 150s a tick is half the
 * 5-minute cadence, in short single-connection statements (a 166 GB table needs roughly 100
 * windows of about 3s).
 */
export const DRY_RUN_TICK_DEADLINE_MS = 150_000;
/** After a tick that finished no window, the next tick takes this short deadline. */
export const DRY_RUN_STALLED_TICK_DEADLINE_MS = 30_000;
/** An eligible snapshot older than this many days is backlog behind the retention window. */
export const BACKLOG_WINDOW_DAYS = 7;
/** The delete-mode window-check walk restarts at most once per this interval, from its start. */
export const WINDOW_WALK_REFRESH_MS = 24 * 60 * 60 * 1000;
/** Delete-mode window-check cap per tick (bug.5382): 2 windows / 4 s budget. */
export const WINDOW_WALK_MAX_WINDOWS_PER_TICK = 2;
export const WINDOW_WALK_BUDGET_MS = 4_000;
/** Default inter-statement pause wired by the scheduled retention job (bug.5382). */
export const RETENTION_JOB_INTER_STATEMENT_PAUSE_MS = 300;
const BEGINNING = WALK_BEGINNING;
const END = WALK_END;

/** The probe indexes, all built CONCURRENTLY by the `0107` sidecar manifest. */
export const REQUIRED_RETENTION_INDEXES = [
	"poly_position_gap_runs_input_snapshot_idx",
	"poly_position_gap_cohorts_created_run_idx",
	"poly_copy_trade_decisions_input_snapshot_idx",
	"poly_copy_trade_fills_input_snapshot_idx",
	"poly_copy_trade_decisions_snapshot_target_idx",
] as const;

export type RetentionMode = "delete" | "dry_run";

/** Candidate-a and preview delete; production and any unknown environment never delete. */
export function retentionModeFor(
	deployEnvironment: string | undefined,
): RetentionMode {
	return deployEnvironment === "candidate-a" ||
		deployEnvironment === "preview" ||
		deployEnvironment === "production"
		? "delete"
		: "dry_run";
}

// ---------------------------------------------------------------------------
// SQL (the exact statements; exported so the component test can EXPLAIN them)
// ---------------------------------------------------------------------------

const cutoff = sql`now() - make_interval(hours => ${LINEAGE_RETENTION_HOURS}::int)`;
const FINISHED = sql`('completed', 'skipped')`;

// Predicate fragments. Delete statements and the dry-run counts are built from the same
// fragments, so what dry_run reports is what delete removes.

/** An action or a cohort references the run (both foreign keys are RESTRICT). */
function runIsReferenced(alias: string): SQL {
	const r = sql.raw(alias);
	return sql`(
      EXISTS (SELECT 1 FROM poly_position_gap_actions a WHERE a.run_id = ${r}.id)
      OR EXISTS (SELECT 1 FROM poly_position_gap_cohorts c WHERE c.created_run_id = ${r}.id)
    )`;
}

/**
 * TRUE when the run is the newest of its (account, target); readers treat it as live state. Ties on
 * `started_at` all count as newest (nothing is strictly newer), so a tie never deletes the run the readers'
 * `ORDER BY started_at DESC LIMIT 1` might choose. Probe:
 * `poly_position_gap_runs_account_target_started_idx (billing_account_id, target_id, started_at DESC)`.
 */
function runIsNewest(alias: string): SQL {
	const r = sql.raw(alias);
	return sql`NOT EXISTS (
        SELECT 1 FROM poly_position_gap_runs newer
        WHERE newer.billing_account_id = ${r}.billing_account_id
          AND newer.target_id = ${r}.target_id
          AND newer.started_at > ${r}.started_at
      )`;
}

/**
 * A run no one needs: aged, a finished no-op status, no action, no cohort, and not the newest
 * run of its (account, target). Probes: actions `poly_position_gap_actions_run_idx (run_id, ...)`,
 * cohorts `poly_position_gap_cohorts_created_run_idx (created_run_id)`, newest above.
 */
export function runIsExpired(alias: string, at: SQL = cutoff): SQL {
	const r = sql.raw(alias);
	return sql`(
      ${r}.started_at < ${at}
      AND ${r}.status IN ${FINISHED}
      AND NOT ${runIsReferenced(alias)}
      AND NOT ${runIsNewest(alias)}
    )`;
}

/**
 * Pass 1, one (account, target), for runs with no snapshot (runs that reference a snapshot are
 * deleted with it, in the hour batch below). The age scan uses the account+target+started_at index, so
 * every statement is prefix-bounded. The outer DELETE re-checks the full predicate on the row
 * it deletes, in the same statement, so a reference committed before the statement started keeps it.
 */
export function pruneRunsStatement(
	billingAccountId: string,
	targetId: string,
	limit: number = RUN_BATCH_LIMIT,
): SQL {
	return sql`WITH deleted AS (
    DELETE FROM poly_position_gap_runs d
    WHERE d.billing_account_id = ${billingAccountId}
      AND d.target_id = ${targetId}::uuid
      AND d.id IN (
        SELECT r.id FROM poly_position_gap_runs r
        WHERE r.billing_account_id = ${billingAccountId}
          AND r.target_id = ${targetId}::uuid
          AND r.input_snapshot_id IS NULL
        AND ${runIsExpired("r")}
        ORDER BY r.started_at
        LIMIT ${limit}::int
      )
      AND d.input_snapshot_id IS NULL
      AND ${runIsExpired("d")}
    RETURNING 1
  )
  SELECT count(*)::int AS n FROM deleted`;
}

function snapshotHasFill(alias: string): SQL {
	const s = sql.raw(alias);
	return sql`EXISTS (
        SELECT 1 FROM poly_copy_trade_fills f
        WHERE f.billing_account_id = ${s}.billing_account_id
          AND f.input_snapshot_id = ${s}.input_snapshot_id
      )`;
}

function snapshotHasPlacedOrErrorDecision(alias: string): SQL {
	const s = sql.raw(alias);
	return sql`EXISTS (
        SELECT 1 FROM poly_copy_trade_decisions dc
        WHERE dc.billing_account_id = ${s}.billing_account_id
          AND dc.input_snapshot_id = ${s}.input_snapshot_id
          AND dc.outcome <> 'skipped'
      )`;
}

/**
 * A run that pins the snapshot. Delete mode: any run (runs -> snapshots is RESTRICT, so a run
 * still present blocks the delete). Dry run: only a run that would be kept, because expired
 * runs are still present while nothing deletes them.
 */
function snapshotHasPinningRun(
	alias: string,
	simulateRunDeletion: boolean,
	at: SQL = cutoff,
): SQL {
	const s = sql.raw(alias);
	return sql`EXISTS (
        SELECT 1 FROM poly_position_gap_runs k
        WHERE k.billing_account_id = ${s}.billing_account_id
          AND k.input_snapshot_id = ${s}.input_snapshot_id
          ${simulateRunDeletion ? sql`AND NOT ${runIsExpired("k", at)}` : sql``}
      )`;
}

/** Aged, and no kept run, fill or placed/error decision references it. */
export function snapshotIsUnreferenced(
	alias: string,
	simulateRunDeletion: boolean,
	at: SQL = cutoff,
): SQL {
	const s = sql.raw(alias);
	return sql`(
      ${s}.created_at < ${at}
      AND NOT ${snapshotHasPinningRun(alias, simulateRunDeletion, at)}
      AND NOT ${snapshotHasFill(alias)}
      AND NOT ${snapshotHasPlacedOrErrorDecision(alias)}
    )`;
}

/**
 * The replay-sample hour batch (task.1791071033). One account, one UTC clock hour.
 *
 * Sample key = (algorithm_id, target) per hour, where the target is the lowest `target_id`
 * among the decisions that reference the snapshot, else the lowest among the runs that
 * reference it, else none. The oldest snapshot of each key-hour (ties on `id`) is a replay
 * sample until it is 90 days old. Keys are resolved for the whole hour in one statement
 * BEFORE any run is deleted, so a deleted run never changes a key.
 */
const SAMPLE_CUTOFF = sql`now() - make_interval(days => ${SAMPLE_DAYS}::int)`;

/** The UTC hour of the oldest aged snapshot after `after` (timestamptz text), or no row. */
export function sampleHourEdgeStatement(
	billingAccountId: string,
	after: string,
): SQL {
	return sql`SELECT (date_trunc('hour', min(s.created_at) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::text AS hour_start
    FROM poly_algorithm_input_snapshots s
    WHERE s.billing_account_id = ${billingAccountId}
      AND s.created_at > ${after}::timestamptz
      AND s.created_at < ${cutoff}`;
}

export interface SampleHourEdgeInput {
	billingAccountId: string;
	after: string;
}

export interface SampleCursorUpsert {
	billingAccountId: string;
	hourCursor: string | null;
	resetAt: string;
}

/** Batch probe for the oldest aged snapshot hour per account after its cursor (bug.5382). */
export function sampleHourEdgesStatement(
	entries: ReadonlyArray<SampleHourEdgeInput>,
): SQL {
	const payload = JSON.stringify(
		entries.map((entry) => ({
			billing_account_id: entry.billingAccountId,
			after: entry.after,
		})),
	);
	return sql`SELECT v.billing_account_id AS account,
      (date_trunc('hour', e.min_created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::text AS hour_start
    FROM jsonb_to_recordset(${payload}::jsonb) AS v(billing_account_id text, after timestamptz)
    CROSS JOIN LATERAL (
      SELECT min(s.created_at) AS min_created_at
      FROM poly_algorithm_input_snapshots s
      WHERE s.billing_account_id = v.billing_account_id
        AND s.created_at > v.after
        AND s.created_at < ${cutoff}
    ) e`;
}

/** Batch upsert for changed sample hour cursors; unchanged rows emit zero updates (bug.5382). */
export function upsertSampleCursorsStatement(
	entries: ReadonlyArray<SampleCursorUpsert>,
): SQL {
	const payload = JSON.stringify(
		entries.map((entry) => ({
			billing_account_id: entry.billingAccountId,
			hour_cursor: entry.hourCursor,
			reset_at: entry.resetAt,
		})),
	);
	return sql`INSERT INTO poly_retention_hour_cursors AS c
      (billing_account_id, hour_cursor, reset_at, updated_at)
    SELECT v.billing_account_id, v.hour_cursor, v.reset_at, now()
    FROM jsonb_to_recordset(${payload}::jsonb) AS v(billing_account_id text, hour_cursor timestamptz, reset_at timestamptz)
    ON CONFLICT (billing_account_id) DO UPDATE
    SET hour_cursor = EXCLUDED.hour_cursor, reset_at = EXCLUDED.reset_at, updated_at = now()
    WHERE (c.hour_cursor, c.reset_at) IS DISTINCT FROM (EXCLUDED.hour_cursor, EXCLUDED.reset_at)`;
}

/** Every stored per-account hour cursor (bug.5125); one small read when the job starts. */
export function loadSampleCursorsStatement(): SQL {
	return sql`SELECT billing_account_id AS account,
      hour_cursor::text AS hour_cursor,
      (extract(epoch FROM reset_at) * 1000)::float8 AS reset_at_ms
    FROM poly_retention_hour_cursors`;
}

/**
 * Store one account's hour cursor and its last reset time. Runs inside the hour batch's
 * transaction, so a rolled-back batch never moves the stored cursor. Writes only on change.
 * `hourCursor` null means the oldest hour.
 */
export function upsertSampleCursorStatement(
	billingAccountId: string,
	hourCursor: string | null,
	resetAt: string,
): SQL {
	return sql`INSERT INTO poly_retention_hour_cursors AS c
      (billing_account_id, hour_cursor, reset_at, updated_at)
    VALUES (${billingAccountId}, ${hourCursor}::timestamptz, ${resetAt}::timestamptz, now())
    ON CONFLICT (billing_account_id) DO UPDATE
    SET hour_cursor = EXCLUDED.hour_cursor, reset_at = EXCLUDED.reset_at, updated_at = now()
    WHERE (c.hour_cursor, c.reset_at) IS DISTINCT FROM (EXCLUDED.hour_cursor, EXCLUDED.reset_at)`;
}

/**
 * The plan for one hour: `sample` rows stay; `delete` rows (oldest first, at most `limit`)
 * are aged, not a sample, and pinned by no fill, no placed/error decision and no kept run.
 */
export function sampleHourPlanStatement(
	billingAccountId: string,
	hourStart: string,
	limit: number = SNAPSHOT_BATCH_LIMIT,
): SQL {
	return sql`WITH hs AS (
      SELECT s.input_snapshot_id AS id, s.billing_account_id, s.input_snapshot_id,
        s.algorithm_id, s.created_at,
        COALESCE(
          (SELECT dc.target_id::text FROM poly_copy_trade_decisions dc
            WHERE dc.billing_account_id = s.billing_account_id
              AND dc.input_snapshot_id = s.input_snapshot_id
            ORDER BY dc.target_id LIMIT 1),
          (SELECT k.target_id::text FROM poly_position_gap_runs k
            WHERE k.billing_account_id = s.billing_account_id
              AND k.input_snapshot_id = s.input_snapshot_id
            ORDER BY k.target_id LIMIT 1),
          ''
        ) AS target_key
      FROM poly_algorithm_input_snapshots s
      WHERE s.billing_account_id = ${billingAccountId}
        AND s.created_at >= ${hourStart}::timestamptz
        AND s.created_at < ${hourStart}::timestamptz + interval '1 hour'
    ),
    ranked AS (
      SELECT hs.*, row_number() OVER (
        PARTITION BY algorithm_id, target_key ORDER BY created_at, id
      ) AS hour_rank
      FROM hs
    ),
    flagged AS (
      SELECT r.id, r.created_at, (r.created_at < ${cutoff}) AS aged,
        (r.hour_rank = 1 AND r.created_at >= ${SAMPLE_CUTOFF}) AS is_sample,
        (r.created_at < ${cutoff}
          AND NOT ${snapshotHasFill("r")}
          AND NOT ${snapshotHasPlacedOrErrorDecision("r")}
          AND NOT EXISTS (
            SELECT 1 FROM poly_position_gap_runs kr
            WHERE kr.billing_account_id = ${billingAccountId}
              AND kr.input_snapshot_id = r.id
              AND NOT ${runIsExpired("kr")}
          )) AS unpinned
      FROM ranked r
    )
    (SELECT id, 'sample' AS kind FROM flagged WHERE is_sample)
    UNION ALL
    (SELECT id, 'delete' AS kind FROM flagged
      WHERE unpinned AND NOT is_sample ORDER BY created_at, id LIMIT ${limit}::int)
    UNION ALL
    (SELECT id, 'pinned' AS kind FROM flagged
      WHERE aged AND NOT unpinned AND NOT is_sample ORDER BY created_at, id
      LIMIT ${PINNED_PER_HOUR}::int)`;
}

/**
 * Runs of one hour batch. Deletes every expired run of a deletable snapshot, and every
 * expired run of a sample snapshot except its oldest. A run with a kept reason (action,
 * cohort, newest, status) is never touched; `runIsExpired` re-checks that on the row.
 */
export function sampleHourRunsStatement(
	billingAccountId: string,
	deleteIds: string[],
	sampleIds: string[],
	pinnedIds: string[] = [],
): SQL {
	const list = (ids: string[]) =>
		ids.length > 0
			? sql`ARRAY[${sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `,
				)}]::text[]`
			: sql`ARRAY[]::text[]`;
	// Runs of a deletable or pinned (non-sample) snapshot all expire; a sample keeps its oldest run.
	return sql`WITH deleted AS (
    DELETE FROM poly_position_gap_runs d
    WHERE d.id IN (
      SELECT r.id FROM poly_position_gap_runs r
      WHERE r.billing_account_id = ${billingAccountId}
        AND ${runIsExpired("r")}
        AND (
          r.input_snapshot_id = ANY(${list(deleteIds)})
          OR r.input_snapshot_id = ANY(${list(pinnedIds)})
          OR (
            r.input_snapshot_id = ANY(${list(sampleIds)})
            AND EXISTS (
              SELECT 1 FROM poly_position_gap_runs o
              WHERE o.billing_account_id = r.billing_account_id
                AND o.input_snapshot_id = r.input_snapshot_id
                AND (o.started_at, o.id) < (r.started_at, r.id)
            )
          )
        )
      ORDER BY r.started_at, r.id
      LIMIT ${HOUR_RUNS_LIMIT}::int
    )
    AND ${runIsExpired("d")}
    RETURNING 1
  )
  SELECT count(*)::int AS n FROM deleted`;
}

/** Snapshots of one hour batch, by id, each re-checked in the statement. */
export function sampleHourSnapshotsStatement(
	billingAccountId: string,
	deleteIds: string[],
): SQL {
	const ids =
		deleteIds.length > 0
			? sql`ARRAY[${sql.join(
					deleteIds.map((id) => sql`${id}`),
					sql`, `,
				)}]::text[]`
			: sql`ARRAY[]::text[]`;
	return sql`WITH deleted AS (
    DELETE FROM poly_algorithm_input_snapshots d
    WHERE d.billing_account_id = ${billingAccountId}
      AND d.input_snapshot_id = ANY(${ids})
      AND d.created_at < ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM poly_position_gap_runs k
        WHERE k.billing_account_id = d.billing_account_id
          AND k.input_snapshot_id = d.input_snapshot_id
      )
      AND NOT ${snapshotHasFill("d")}
      AND NOT ${snapshotHasPlacedOrErrorDecision("d")}
    RETURNING pg_column_size(d.canonical_input) + pg_column_size(d.quality) AS bytes
  )
  SELECT count(*)::int AS n, COALESCE(sum(bytes), 0)::bigint AS bytes FROM deleted`;
}

/** The walk's frozen cutoff as SQL; without one the statement uses `now()` (tests, EXPLAIN). */
function frozenCutoff(cutoffAt: string | null | undefined): SQL {
	return cutoffAt ? sql`${cutoffAt}::timestamptz` : cutoff;
}

export function dryRunRunsStatement(
	billingAccountId: string,
	targetId: string,
	after: string = BEGINNING,
	upTo: string = END,
	cutoffAt?: string | null,
): SQL {
	const at = frozenCutoff(cutoffAt);
	return sql`WITH aged AS (
      SELECT r.status IN ${FINISHED} AS finished,
        ${runIsReferenced("r")} AS referenced,
        ${runIsNewest("r")} AS newest
      FROM poly_position_gap_runs r
      WHERE r.billing_account_id = ${billingAccountId}
        AND r.target_id = ${targetId}::uuid
        AND r.started_at < ${at}
        AND r.started_at > ${after}::timestamptz
        AND r.started_at <= ${upTo}::timestamptz
    )
    SELECT
      count(*) FILTER (WHERE finished AND NOT referenced AND NOT newest)::int AS eligible,
      count(*) FILTER (WHERE NOT finished)::int AS kept_status,
      count(*) FILTER (WHERE finished AND referenced)::int AS kept_referenced,
      count(*) FILTER (WHERE finished AND NOT referenced AND newest)::int AS kept_newest
    FROM aged`;
}

/**
 * Upper edge of the next dry-run window: the `started_at` of the row `rows` places after
 * `after` among aged runs of one target, as text so microseconds survive. Null when fewer
 * rows remain, so the caller counts the rest in one last window.
 */
export function runWindowBoundaryStatement(
	billingAccountId: string,
	targetId: string,
	after: string,
	rows: number = DRY_RUN_WINDOW_ROWS,
	cutoffAt?: string | null,
): SQL {
	const at = frozenCutoff(cutoffAt);
	return sql`SELECT r.started_at::text AS boundary FROM poly_position_gap_runs r
    WHERE r.billing_account_id = ${billingAccountId}
      AND r.target_id = ${targetId}::uuid
      AND r.started_at < ${at}
      AND r.started_at > ${after}::timestamptz
    ORDER BY r.started_at
    OFFSET ${rows - 1}::int LIMIT 1`;
}

/**
 * Dry run, one account window `(after, upTo]` of ALL snapshots by `created_at`: per
 * `algorithm_id` x `input_contract_version`, total and eligible rows and exact stored bytes
 * (`pg_column_size` reads the TOAST pointer, no detoast), the distinct clock-hour buckets of
 * the eligible rows, and why aged snapshots stay (exclusive, in priority order: fill,
 * non-skipped decision, kept run). Probes run only for aged rows (`CASE` is lazy).
 */
export function dryRunSnapshotsStatement(
	billingAccountId: string,
	after: string = BEGINNING,
	upTo: string = END,
	cutoffAt?: string | null,
): SQL {
	const at = frozenCutoff(cutoffAt);
	return sql`WITH win AS (
      SELECT s.algorithm_id, s.input_contract_version,
        (pg_column_size(s.canonical_input) + pg_column_size(s.quality))::bigint AS bytes,
        date_trunc('hour', s.created_at AT TIME ZONE 'UTC') AS hour,
        s.created_at AS created_at,
        s.input_snapshot_id AS snapshot_id,
        COALESCE(
          (SELECT dc.target_id::text FROM poly_copy_trade_decisions dc
            WHERE dc.billing_account_id = s.billing_account_id
              AND dc.input_snapshot_id = s.input_snapshot_id
            ORDER BY dc.target_id LIMIT 1),
          (SELECT k.target_id::text FROM poly_position_gap_runs k
            WHERE k.billing_account_id = s.billing_account_id
              AND k.input_snapshot_id = s.input_snapshot_id
            ORDER BY k.target_id LIMIT 1),
          ''
        ) AS target_key,
        s.created_at < ${at} AS aged,
        CASE WHEN s.created_at < ${at} THEN ${snapshotHasFill("s")} ELSE false END AS has_fill,
        CASE WHEN s.created_at < ${at} THEN ${snapshotHasPlacedOrErrorDecision("s")} ELSE false END AS has_decision,
        CASE WHEN s.created_at < ${at} THEN ${snapshotHasPinningRun("s", true, at)} ELSE false END AS has_kept_run
      FROM poly_algorithm_input_snapshots s
      WHERE s.billing_account_id = ${billingAccountId}
        AND s.created_at > ${after}::timestamptz
        AND s.created_at <= ${upTo}::timestamptz
    ),
    flagged AS (
      SELECT *, (aged AND NOT has_fill AND NOT has_decision AND NOT has_kept_run) AS eligible
      FROM win
    ),
    ranked AS (
      -- The oldest snapshot of each (algorithm, target, UTC hour) is the replay sample, whatever
      -- else keeps it. Windows hold whole hours, so ranks are exact.
      SELECT *, row_number() OVER (
        PARTITION BY algorithm_id, target_key, hour ORDER BY created_at, snapshot_id
      ) AS hour_rank
      FROM flagged
    )
    SELECT algorithm_id, input_contract_version,
      count(*)::int AS total_rows,
      COALESCE(sum(bytes), 0)::bigint AS total_bytes,
      count(*) FILTER (WHERE eligible)::int AS eligible_rows,
      COALESCE(sum(bytes) FILTER (WHERE eligible), 0)::bigint AS eligible_bytes,
      count(*) FILTER (WHERE eligible AND hour_rank = 1 AND created_at >= ${at} - make_interval(days => ${SAMPLE_DAYS - LINEAGE_RETENTION_HOURS / 24}::int))::int AS sample_rows,
      COALESCE(sum(bytes) FILTER (WHERE eligible AND hour_rank = 1 AND created_at >= ${at} - make_interval(days => ${SAMPLE_DAYS - LINEAGE_RETENTION_HOURS / 24}::int)), 0)::bigint AS sample_bytes,
      count(*) FILTER (WHERE eligible
        AND NOT (hour_rank = 1 AND created_at >= ${at} - make_interval(days => ${SAMPLE_DAYS - LINEAGE_RETENTION_HOURS / 24}::int))
        AND created_at < ${at} - make_interval(hours => ${BACKLOG_WINDOW_DAYS * 24 - LINEAGE_RETENTION_HOURS}::int))::int AS eligible_over_7d,
      count(*) FILTER (WHERE aged AND has_fill)::int AS kept_fill,
      count(*) FILTER (WHERE aged AND NOT has_fill AND has_decision)::int AS kept_decision,
      count(*) FILTER (WHERE aged AND NOT has_fill AND NOT has_decision AND has_kept_run)::int AS kept_run
    FROM ranked
    GROUP BY algorithm_id, input_contract_version`;
}

/**
 * Upper edge of the next snapshot dry-run window: the end of the clock hour that holds the
 * row `rows` places after `after` (as text, microsecond-exact), so every window holds whole
 * hours and distinct hour buckets add exactly across windows. Null when fewer rows remain.
 */
export function snapshotWindowBoundaryStatement(
	billingAccountId: string,
	after: string,
	rows: number = DRY_RUN_WINDOW_ROWS,
): SQL {
	return sql`SELECT ((date_trunc('hour', edge.created_at AT TIME ZONE 'UTC') + interval '1 hour' - interval '1 microsecond') AT TIME ZONE 'UTC')::text AS boundary
    FROM (
      SELECT s.created_at FROM poly_algorithm_input_snapshots s
      WHERE s.billing_account_id = ${billingAccountId}
        AND s.created_at > ${after}::timestamptz
      ORDER BY s.created_at
      OFFSET ${rows - 1}::int LIMIT 1
    ) edge`;
}

/** The cutoff a walk freezes at its start, as microsecond-exact text. */
export function walkCutoffStatement(): SQL {
	return sql`SELECT (${cutoff})::text AS cutoff`;
}

export function maxWalSizeStatement(): SQL {
	return sql`SHOW max_wal_size`;
}

/** Valid, ready, live probe indexes among the required five. */
export function retentionIndexesStatement(): SQL {
	return sql`SELECT c.relname AS name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_index i ON i.indexrelid = c.oid
    WHERE n.nspname = 'public'
      AND i.indisvalid AND i.indisready AND i.indislive
      AND c.relname IN (${sql.join(
				REQUIRED_RETENTION_INDEXES.map((name) => sql`${name}`),
				sql`, `,
			)})`;
}

/** Accounts holding snapshots: a loose index scan over the primary key's first column. */
export function snapshotAccountsStatement(): SQL {
	return sql`WITH RECURSIVE a AS (
    (SELECT billing_account_id FROM poly_algorithm_input_snapshots
     ORDER BY billing_account_id LIMIT 1)
    UNION ALL
    SELECT (SELECT s.billing_account_id FROM poly_algorithm_input_snapshots s
            WHERE s.billing_account_id > a.billing_account_id
            ORDER BY s.billing_account_id LIMIT 1)
    FROM a WHERE a.billing_account_id IS NOT NULL
  )
  SELECT billing_account_id AS account FROM a WHERE billing_account_id IS NOT NULL`;
}

/** (account, target) pairs holding runs: a loose index scan over the account+target index. */
export function runTargetsStatement(): SQL {
	return sql`WITH RECURSIVE t AS (
    (SELECT billing_account_id, target_id FROM poly_position_gap_runs
     ORDER BY billing_account_id, target_id LIMIT 1)
    UNION ALL
    SELECT n.billing_account_id, n.target_id
    FROM t
    CROSS JOIN LATERAL (
      SELECT r.billing_account_id, r.target_id FROM poly_position_gap_runs r
      WHERE (r.billing_account_id, r.target_id) > (t.billing_account_id, t.target_id)
      ORDER BY r.billing_account_id, r.target_id LIMIT 1
    ) n
  )
  SELECT billing_account_id AS account, target_id::text AS target FROM t`;
}

// ---------------------------------------------------------------------------
// Store: every statement in its own short transaction under SET LOCAL statement_timeout
// ---------------------------------------------------------------------------

export type { RunTarget } from "./position-gap-lineage-dry-run";

export interface SampleHourStep {
	/** Null when the account has no aged snapshot after the cursor. */
	hourStart: string | null;
	/** Snapshots deleted in this batch. */
	snapshots: number;
	snapshotBytes: number;
	/** Runs deleted in this batch. */
	runs: number;
	/** Replay samples seen in the hour. */
	samples: number;
	/** The hour has no deletable snapshot left. */
	done: boolean;
	/** The cursor to use next: the end of the hour when `done`, else unchanged. */
	nextAfter: string;
}

/** One account's stored hour cursor (`poly_retention_hour_cursors`, bug.5125). */
export interface StoredSampleCursor {
	billingAccountId: string;
	/** Timestamptz text; `-infinity` (the oldest hour) when the stored cursor is null. */
	hourCursor: string;
	resetAtMs: number;
}

export interface LineageRetentionStore extends DryRunStore {
	missingIndexes(): Promise<string[]>;
	snapshotAccounts(): Promise<string[]>;
	runTargets(): Promise<RunTarget[]>;
	pruneRuns(target: RunTarget, limit: number): Promise<number>;
	/** Every stored per-account hour cursor, read once when the delete job starts. */
	loadSampleCursors(): Promise<StoredSampleCursor[]>;
	/** Batch-probe each account's oldest aged snapshot hour after its cursor (bug.5382). */
	sampleHourEdges(
		entries: ReadonlyArray<SampleHourEdgeInput>,
	): Promise<Map<string, string | null>>;
	/** Batch-upsert changed sample hour cursors (empty-account daily resets, bug.5382). */
	upsertSampleCursors(
		entries: ReadonlyArray<SampleCursorUpsert>,
	): Promise<void>;
	/**
	 * One replay-sample hour batch for an account: the UTC hour of the oldest aged snapshot
	 * after `after`, its runs and its deletable snapshots, in one transaction. `done` means
	 * the hour held no more deletable snapshots, so the cursor may move past it. With
	 * `resetAt` (ISO time) the same transaction stores `nextAfter` and `resetAt` as the
	 * account's cursor; the tick always passes it.
	 */
	pruneSampleHour(
		billingAccountId: string,
		after: string,
		limit: number,
		/** Only move the cursor past the hour, deleting nothing (a hour that keeps failing). */
		skipHour?: boolean,
		resetAt?: string,
	): Promise<SampleHourStep>;
	/** `SHOW max_wal_size`: the WAL bound a tick's deletes must stay under. */
	maxWalSize(): Promise<string>;
	/** `current_database()`: the `database` label of the window-check gauges. */
	currentDatabase(): Promise<string>;
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
	const rows = Array.isArray(result)
		? result
		: ((result as { rows?: unknown[] } | null)?.rows ?? []);
	return rows as Array<Record<string, unknown>>;
}

export function createLineageRetentionStore(
	db: Database,
	statementTimeoutMs: number = RETENTION_STATEMENT_TIMEOUT_MS,
): LineageRetentionStore {
	async function run(statement: SQL): Promise<Array<Record<string, unknown>>> {
		return await db.transaction(async (tx) => {
			await tx.execute(
				sql.raw(
					`SET LOCAL statement_timeout = ${Math.trunc(statementTimeoutMs)}`,
				),
			);
			return rowsOf(await tx.execute(statement));
		});
	}
	const count = (rows: Array<Record<string, unknown>>) =>
		Number(rows[0]?.n ?? 0);
	const sized = (rows: Array<Record<string, unknown>>) => ({
		rows: Number(rows[0]?.n ?? 0),
		bytes: Number(rows[0]?.bytes ?? 0),
	});
	return {
		async missingIndexes() {
			const present = new Set(
				(await run(retentionIndexesStatement())).map((r) => String(r.name)),
			);
			return REQUIRED_RETENTION_INDEXES.filter((name) => !present.has(name));
		},
		async snapshotAccounts() {
			return (await run(snapshotAccountsStatement())).map((r) =>
				String(r.account),
			);
		},
		async runTargets() {
			return (await run(runTargetsStatement())).map((r) => ({
				billingAccountId: String(r.account),
				targetId: String(r.target),
			}));
		},
		async pruneRuns(target, limit) {
			return count(
				await run(
					pruneRunsStatement(target.billingAccountId, target.targetId, limit),
				),
			);
		},
		async loadSampleCursors() {
			return (await run(loadSampleCursorsStatement())).map((r) => ({
				billingAccountId: String(r.account),
				hourCursor:
					r.hour_cursor === null || r.hour_cursor === undefined
						? BEGINNING
						: String(r.hour_cursor),
				resetAtMs: Number(r.reset_at_ms),
			}));
		},
		async sampleHourEdges(entries) {
			const edges = new Map<string, string | null>();
			if (entries.length === 0) return edges;
			const rows = await run(sampleHourEdgesStatement(entries));
			for (const r of rows) {
				edges.set(
					String(r.account),
					r.hour_start === null || r.hour_start === undefined
						? null
						: String(r.hour_start),
				);
			}
			return edges;
		},
		async upsertSampleCursors(entries) {
			if (entries.length === 0) return;
			await run(upsertSampleCursorsStatement(entries));
		},
		async pruneSampleHour(
			billingAccountId,
			after,
			limit,
			skipHour = false,
			resetAt,
		) {
			return await db.transaction(async (tx) => {
				await tx.execute(
					sql.raw(
						`SET LOCAL statement_timeout = ${Math.trunc(statementTimeoutMs)}`,
					),
				);
				// The cursor commits with the batch, so a restart resumes where the batch left off.
				const persist = async (nextAfter: string) => {
					if (resetAt === undefined) return;
					await tx.execute(
						upsertSampleCursorStatement(
							billingAccountId,
							nextAfter === BEGINNING ? null : nextAfter,
							resetAt,
						),
					);
				};
				const [edge] = rowsOf(
					await tx.execute(sampleHourEdgeStatement(billingAccountId, after)),
				);
				const hourStart = edge?.hour_start ? String(edge.hour_start) : null;
				if (hourStart === null) {
					await persist(after);
					return {
						hourStart: null,
						snapshots: 0,
						snapshotBytes: 0,
						runs: 0,
						samples: 0,
						done: true,
						nextAfter: after,
					};
				}
				const plan = skipHour
					? []
					: rowsOf(
							await tx.execute(
								sampleHourPlanStatement(billingAccountId, hourStart, limit),
							),
						);
				const idsOf = (kind: string) =>
					plan.filter((r) => r.kind === kind).map((r) => String(r.id));
				const deleteIds = idsOf("delete");
				const sampleIds = idsOf("sample");
				const pinnedIds = idsOf("pinned");
				const runs =
					deleteIds.length + sampleIds.length + pinnedIds.length > 0
						? count(
								rowsOf(
									await tx.execute(
										sampleHourRunsStatement(
											billingAccountId,
											deleteIds,
											sampleIds,
											pinnedIds,
										),
									),
								),
							)
						: 0;
				const snaps =
					deleteIds.length > 0
						? sized(
								rowsOf(
									await tx.execute(
										sampleHourSnapshotsStatement(billingAccountId, deleteIds),
									),
								),
							)
						: { rows: 0, bytes: 0 };
				// Done when neither snapshots nor runs hit their per-batch limits.
				const done = deleteIds.length < limit && runs < HOUR_RUNS_LIMIT;
				// The cursor never passes the cutoff: the unaged tail of the cutoff hour is read again.
				const hourEnd = rowsOf(
					await tx.execute(
						sql`SELECT LEAST(${hourStart}::timestamptz + interval '1 hour' - interval '1 microsecond', ${cutoff})::text AS edge`,
					),
				)[0]?.edge;
				const nextAfter = done ? String(hourEnd) : after;
				await persist(nextAfter);
				return {
					hourStart,
					snapshots: snaps.rows,
					snapshotBytes: snaps.bytes,
					runs,
					samples: sampleIds.length,
					done,
					nextAfter,
				};
			});
		},
		async walkCutoff() {
			const [row] = await run(walkCutoffStatement());
			return String(row?.cutoff);
		},
		async runWindowBoundary(target, after, rows, cutoffAt) {
			const [row] = await run(
				runWindowBoundaryStatement(
					target.billingAccountId,
					target.targetId,
					after,
					rows,
					cutoffAt,
				),
			);
			return row?.boundary === undefined ? null : String(row.boundary);
		},
		async dryRunRuns(target, after, upTo, cutoffAt) {
			const [row] = await run(
				dryRunRunsStatement(
					target.billingAccountId,
					target.targetId,
					after,
					upTo,
					cutoffAt,
				),
			);
			return {
				eligible: Number(row?.eligible ?? 0),
				keptStatus: Number(row?.kept_status ?? 0),
				keptReferenced: Number(row?.kept_referenced ?? 0),
				keptNewest: Number(row?.kept_newest ?? 0),
			};
		},
		async snapshotWindowBoundary(billingAccountId, after, rows, _cutoffAt) {
			const [row] = await run(
				snapshotWindowBoundaryStatement(billingAccountId, after, rows),
			);
			return row?.boundary === undefined ? null : String(row.boundary);
		},
		async dryRunSnapshots(billingAccountId, after, upTo, cutoffAt) {
			const rows = await run(
				dryRunSnapshotsStatement(billingAccountId, after, upTo, cutoffAt),
			);
			return {
				groups: rows.map((r) => ({
					algorithmId: String(r.algorithm_id),
					contractVersion: String(r.input_contract_version),
					totalRows: Number(r.total_rows ?? 0),
					totalBytes: Number(r.total_bytes ?? 0),
					eligibleRows: Number(r.eligible_rows ?? 0),
					eligibleBytes: Number(r.eligible_bytes ?? 0),
					sampleRows: Number(r.sample_rows ?? 0),
					sampleBytes: Number(r.sample_bytes ?? 0),
				})),
				keptFill: rows.reduce((n, r) => n + Number(r.kept_fill ?? 0), 0),
				keptDecision: rows.reduce(
					(n, r) => n + Number(r.kept_decision ?? 0),
					0,
				),
				keptRun: rows.reduce((n, r) => n + Number(r.kept_run ?? 0), 0),
				eligibleOver7d: rows.reduce(
					(n, r) => n + Number(r.eligible_over_7d ?? 0),
					0,
				),
			};
		},
		async maxWalSize() {
			const [row] = await run(maxWalSizeStatement());
			return String(row?.max_wal_size ?? "unknown");
		},
		async currentDatabase() {
			const [row] = await run(sql`SELECT current_database()::text AS database`);
			const database = row?.database;
			if (typeof database !== "string" || database.length === 0) {
				throw new Error("current_database missing");
			}
			return database;
		},
	};
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface LineageRetentionResult {
	mode: RetentionMode;
	/** Set when the tick probed nothing because a required index is missing or invalid. */
	skippedMissingIndexes: string[] | null;
	runsDeleted: number;
	snapshotsDeleted: number;
	snapshotBytesDeleted: number;
	/** Statements that deleted at least one row. */
	batches: number;
	/** Replay samples kept in the hours this tick walked. */
	samplesSeen: number;
	/** Hours skipped after three failures in a row. */
	sampleHoursSkipped: number;
	/** Dry run only: the walk's totals so far (complete when `dryRun.complete`). */
	dryRun: DryRunSummary | null;
	/** Dry run only: `SHOW max_wal_size`. */
	maxWalSize: string | null;
	/** Dry run only: a finished walk is still fresh, so this tick did nothing. */
	dryRunFresh: boolean;
	/**
	 * Delete mode with `windowWalk` only: the window-check walk after this tick's windows; null
	 * when the tick took no window (the last complete walk is under 24 hours old, or no time).
	 */
	windowWalk: DryRunSummary | null;
	/** Set only on the tick whose windows completed the window-check walk: its finish time. */
	windowWalkCompletedAtMs: number | null;
	/** Batches skipped on FK violation 23503. */
	fkSkips: number;
	/** Units (target or account) that failed and were dropped for this tick. */
	failures: number;
	/** First failure's stable error code. */
	failedCode: string | null;
	durationMs: number;
	/** Where the tick's time went, for diagnosing slow statements. */
	phaseMs: { discovery: number; runs: number; snapshots: number };
	targetsSeen: number;
	accountsSeen: number;
	runStatements: number;
	snapshotStatements: number;
	hitDeadline: boolean;
}

/**
 * Per-account cursor over UTC hours. The cursor and its last reset time persist in
 * `poly_retention_hour_cursors` with each hour batch, so a restart resumes from the stored
 * hour (bug.5125); each account's cursor resets once a day, measured from its stored reset time.
 */
export interface SampleCursors {
	positions: Map<string, string>;
	/** Consecutive failures of the hour at an account's cursor; three skip that hour. In memory. */
	failures: Map<string, number>;
	/** When each account's cursor last reset (`reset_at`). */
	resetAtMs: Map<string, number>;
	/** Last persisted `(hourCursor, resetAtIso)` per account to avoid redundant cursor writes (bug.5382). */
	persisted: Map<string, { hourCursor: string; resetAtIso: string }>;
	/** False until the stored cursors are read; the first delete tick reads them once. */
	loaded: boolean;
}
export const SAMPLE_HOUR_FAILURES = 3;
/** The hour batches take at most this share of the delete tick; the run pass gets the rest. */
export const HOUR_PHASE_SHARE = 0.75;
export const SAMPLE_CURSOR_RESET_MS = 24 * 60 * 60 * 1000;
export function newSampleCursors(): SampleCursors {
	return {
		positions: new Map(),
		failures: new Map(),
		resetAtMs: new Map(),
		persisted: new Map(),
		loaded: false,
	};
}

export interface LineageRetentionDeps {
	store: LineageRetentionStore;
	mode: RetentionMode;
	/** Injectable for tests. */
	now?: () => number;
	/** Injectable for tests; the default yields one macrotask. */
	yieldToEventLoop?: () => Promise<void>;
	/** Injectable timer seam for inter-statement pacing (tests). */
	sleep?: (ms: number) => Promise<void>;
	/** Inter-statement pause in ms between consecutive DB statements (default 0 in core). */
	interStatementPauseMs?: number;
	deadlineMs?: number;
	/** Delete mode only: per-account hour cursors the job keeps across ticks. */
	sampleCursors?: SampleCursors;
	/** Dry run only: the walk the job keeps across ticks; a fresh one per tick when absent. */
	dryRunWalk?: DryRunWalk;
	/**
	 * Delete mode only: the window-check walk the job keeps across ticks. Absent means the tick
	 * runs no window check.
	 */
	windowWalk?: DryRunWalk;
	/** Delete mode only: max window-check windows per tick (default 2). */
	windowWalkMaxWindows?: number;
	/** Delete mode only: max wall-clock ms for window-check per tick (default 4_000). */
	windowWalkBudgetMs?: number;
	runsPerTick?: number;
	snapshotsPerTick?: number;
}

function defaultYield(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

/** Postgres error code when present (drizzle wraps the driver error in `cause`), else the error name. */
export function retentionErrorCode(err: unknown): string {
	const read = (e: unknown): string | undefined => {
		if (typeof e !== "object" || e === null) return undefined;
		const code = (e as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	};
	const cause =
		typeof err === "object" && err !== null
			? (err as { cause?: unknown }).cause
			: undefined;
	return (
		read(err) ??
		read(cause) ??
		(err instanceof Error ? err.name : "unknown_error")
	);
}

/**
 * One tick. Delete mode drains runs (round-robin across targets) then snapshots (round-robin
 * across accounts) up to the per-tick caps; dry run counts instead. Never throws.
 */
export async function pruneUnreferencedPositionGapLineage(
	deps: LineageRetentionDeps,
): Promise<LineageRetentionResult> {
	const now = deps.now ?? Date.now;
	const yieldToEventLoop = deps.yieldToEventLoop ?? defaultYield;
	const pauseMs = deps.interStatementPauseMs ?? 0;
	const sleep = deps.sleep ?? defaultSleep;
	const deadlineMs =
		deps.deadlineMs ??
		(deps.mode === "dry_run"
			? deps.dryRunWalk?.stalled
				? DRY_RUN_STALLED_TICK_DEADLINE_MS
				: DRY_RUN_TICK_DEADLINE_MS
			: RETENTION_TICK_DEADLINE_MS);
	const startedAt = now();
	const result: LineageRetentionResult = {
		mode: deps.mode,
		skippedMissingIndexes: null,
		runsDeleted: 0,
		snapshotsDeleted: 0,
		snapshotBytesDeleted: 0,
		batches: 0,
		samplesSeen: 0,
		sampleHoursSkipped: 0,
		dryRun: null,
		maxWalSize: null,
		dryRunFresh: false,
		windowWalk: null,
		windowWalkCompletedAtMs: null,
		fkSkips: 0,
		failures: 0,
		failedCode: null,
		durationMs: 0,
		phaseMs: { discovery: 0, runs: 0, snapshots: 0 },
		targetsSeen: 0,
		accountsSeen: 0,
		runStatements: 0,
		snapshotStatements: 0,
		hitDeadline: false,
	};
	const pastDeadline = () => {
		if (now() - startedAt < deadlineMs) return false;
		result.hitDeadline = true;
		return true;
	};
	let ranStatement = false;
	const pauseBeforeNext = async (stopped: () => boolean): Promise<boolean> => {
		if (ranStatement && pauseMs > 0) {
			await sleep(pauseMs);
			if (stopped()) return false;
		}
		ranStatement = true;
		return true;
	};
	/** Run one unit; false means the unit must be dropped for this tick. */
	async function unit<T>(
		work: () => Promise<T>,
		onValue: (value: T) => void,
	): Promise<boolean> {
		try {
			onValue(await work());
			return true;
		} catch (err: unknown) {
			const code = retentionErrorCode(err);
			if (code === "23503") {
				result.fkSkips += 1;
			} else {
				result.failures += 1;
				result.failedCode ??= code;
			}
			return false;
		}
	}

	try {
		const discoveryStart = now();
		const walk =
			deps.mode === "dry_run" ? (deps.dryRunWalk ?? newDryRunWalk()) : null;
		if (walk && walk.completedAtMs !== null) {
			if (now() - walk.completedAtMs < DRY_RUN_REFRESH_MS) {
				result.dryRunFresh = true;
				return result;
			}
			resetDryRunWalk(walk);
		}
		const missing = await deps.store.missingIndexes();
		ranStatement = true;
		if (missing.length > 0) {
			result.skippedMissingIndexes = missing;
			return result;
		}

		if (walk) {
			// A resumable walk: discovery only when it starts, windows until the tick's deadline.
			if (walk.units === null) {
				const targets = await deps.store.runTargets();
				const accounts = await deps.store.snapshotAccounts();
				const frozen = await deps.store.walkCutoff();
				startDryRunWalk(walk, targets, accounts, now(), frozen);
				result.targetsSeen = targets.length;
				result.accountsSeen = accounts.length;
			}
			result.phaseMs.discovery = now() - discoveryStart;
			const windowsBefore = walk.windows;
			await advanceDryRunWalk(deps.store, walk, pastDeadline, {
				interStatementPauseMs: pauseMs,
				sleep,
			});
			// A tick that finished no window (and the walk is not done) falls back to the short deadline.
			walk.stalled = walk.windows === windowsBefore && !isWalkDone(walk);
			await unit(
				() => deps.store.maxWalSize(),
				(v) => {
					result.maxWalSize = v;
				},
			);
			if (isWalkDone(walk)) walk.completedAtMs = now();
			result.dryRun = summarizeDryRunWalk(walk);
			return result;
		}

		// Byte-heavy work first (bug.5107): the hour batches need only the account list, so a slow
		// database cannot spend the tick on target discovery and the null-snapshot run pass before
		// any snapshot is deleted. The hour phase stops at 75% of the deadline and leaves the rest
		// for the run pass, so neither starves the other.
		const accounts = await deps.store.snapshotAccounts();
		result.phaseMs.discovery = now() - discoveryStart;
		result.accountsSeen = accounts.length;
		const hourPhaseOver = () =>
			now() - startedAt >= deadlineMs * HOUR_PHASE_SHARE;

		// Replay-sample hour batches. Each account walks UTC hours oldest first from a stored
		// cursor that skips kept rows (bug.5125); the cursor resets daily, measured from its stored
		// reset time, so a sample that reaches 90 days is seen.
		const cursors = deps.sampleCursors ?? newSampleCursors();
		if (!cursors.loaded) {
			// A failed read skips the hour batches this tick rather than rewind the stored cursors.
			await unit(
				() => deps.store.loadSampleCursors(),
				(stored) => {
					for (const c of stored) {
						const resetAtIso = new Date(c.resetAtMs).toISOString();
						if (c.hourCursor !== BEGINNING) {
							cursors.positions.set(c.billingAccountId, c.hourCursor);
						}
						cursors.resetAtMs.set(c.billingAccountId, c.resetAtMs);
						cursors.persisted.set(c.billingAccountId, {
							hourCursor: c.hourCursor,
							resetAtIso,
						});
					}
					cursors.loaded = true;
				},
			);
		}
		for (const account of cursors.loaded ? accounts : []) {
			const resetAt = cursors.resetAtMs.get(account);
			if (resetAt !== undefined && now() - resetAt < SAMPLE_CURSOR_RESET_MS) {
				continue;
			}
			cursors.positions.delete(account);
			cursors.failures.delete(account);
			cursors.resetAtMs.set(account, now());
		}
		let snapshotsLeft = deps.snapshotsPerTick ?? SNAPSHOTS_PER_TICK;
		let activeAccounts: string[] = [];
		if (
			cursors.loaded &&
			accounts.length > 0 &&
			!hourPhaseOver() &&
			!pastDeadline()
		) {
			if (await pauseBeforeNext(() => hourPhaseOver() || pastDeadline())) {
				const probeEntries: SampleHourEdgeInput[] = accounts.map((account) => ({
					billingAccountId: account,
					after: cursors.positions.get(account) ?? BEGINNING,
				}));
				let edges: Map<string, string | null> | null = null;
				const probeStart = now();
				const probed = await unit(
					() => deps.store.sampleHourEdges(probeEntries),
					(value) => {
						edges = value;
					},
				);
				result.phaseMs.snapshots += now() - probeStart;
				result.snapshotStatements += 1;
				if (probed && edges !== null) {
					const foundEdges = edges as Map<string, string | null>;
					const cursorsToUpsert: SampleCursorUpsert[] = [];
					for (const account of accounts) {
						const hourStart = foundEdges.get(account) ?? null;
						if (hourStart !== null) {
							activeAccounts.push(account);
							continue;
						}
						const desiredCursor = cursors.positions.get(account) ?? BEGINNING;
						const desiredResetAtIso = new Date(
							cursors.resetAtMs.get(account) ?? now(),
						).toISOString();
						const prev = cursors.persisted.get(account);
						if (
							!prev ||
							prev.hourCursor !== desiredCursor ||
							prev.resetAtIso !== desiredResetAtIso
						) {
							cursorsToUpsert.push({
								billingAccountId: account,
								hourCursor: desiredCursor === BEGINNING ? null : desiredCursor,
								resetAt: desiredResetAtIso,
							});
						}
					}
					if (
						cursorsToUpsert.length > 0 &&
						!hourPhaseOver() &&
						!pastDeadline() &&
						(await pauseBeforeNext(() => hourPhaseOver() || pastDeadline()))
					) {
						const upsertStart = now();
						const upserted = await unit(
							() => deps.store.upsertSampleCursors(cursorsToUpsert),
							() => undefined,
						);
						result.phaseMs.snapshots += now() - upsertStart;
						result.snapshotStatements += 1;
						if (upserted) {
							for (const entry of cursorsToUpsert) {
								cursors.persisted.set(entry.billingAccountId, {
									hourCursor: entry.hourCursor ?? BEGINNING,
									resetAtIso: entry.resetAt,
								});
							}
						}
					}
				}
			}
		}
		while (
			snapshotsLeft > 0 &&
			activeAccounts.length > 0 &&
			!hourPhaseOver() &&
			!pastDeadline()
		) {
			const next: string[] = [];
			for (const account of activeAccounts) {
				if (snapshotsLeft <= 0 || hourPhaseOver() || pastDeadline()) break;
				if (!(await pauseBeforeNext(() => hourPhaseOver() || pastDeadline()))) {
					break;
				}
				const limit = Math.min(SNAPSHOT_BATCH_LIMIT, snapshotsLeft);
				const after = cursors.positions.get(account) ?? BEGINNING;
				// An hour that failed three times in a row is skipped, so it cannot starve the account.
				const skipHour =
					(cursors.failures.get(account) ?? 0) >= SAMPLE_HOUR_FAILURES;
				let step: SampleHourStep | null = null;
				const stmtStart = now();
				const resetAt = new Date(
					cursors.resetAtMs.get(account) ?? now(),
				).toISOString();
				const ok = await unit(
					() =>
						deps.store.pruneSampleHour(
							account,
							after,
							limit,
							skipHour,
							resetAt,
						),
					(v) => {
						step = v;
					},
				);
				result.phaseMs.snapshots += now() - stmtStart;
				result.snapshotStatements += 1;
				const got = step as SampleHourStep | null;
				if (!ok) {
					cursors.failures.set(
						account,
						(cursors.failures.get(account) ?? 0) + 1,
					);
					continue;
				}
				cursors.persisted.set(account, {
					hourCursor: got === null ? after : got.nextAfter,
					resetAtIso: resetAt,
				});
				cursors.failures.delete(account);
				if (skipHour) result.sampleHoursSkipped += 1;
				if (got === null || got.hourStart === null) continue;
				result.samplesSeen += got.samples;
				if (got.snapshots > 0 || got.runs > 0) {
					result.snapshotsDeleted += got.snapshots;
					result.snapshotBytesDeleted += got.snapshotBytes;
					result.runsDeleted += got.runs;
					result.batches += 1;
					snapshotsLeft -= got.snapshots;
					await yieldToEventLoop();
				}
				cursors.positions.set(account, got.nextAfter);
				// An hour with more to delete, or more hours after it, keeps the account active.
				// A batch that could not delete what it planned drops the account for this tick.
				if (got.done || got.snapshots > 0) next.push(account);
			}
			activeAccounts = next;
		}
		// Runs with no snapshot: the small leftover pass, with whatever time is left.
		const targetStart = now();
		const targets =
			!pastDeadline() && (await pauseBeforeNext(pastDeadline))
				? await deps.store.runTargets()
				: [];
		result.phaseMs.discovery += now() - targetStart;
		result.targetsSeen = targets.length;

		let runsLeft = deps.runsPerTick ?? RUNS_PER_TICK;
		let activeTargets = targets;
		while (runsLeft > 0 && activeTargets.length > 0 && !pastDeadline()) {
			const next: RunTarget[] = [];
			for (const target of activeTargets) {
				if (runsLeft <= 0 || pastDeadline()) break;
				if (!(await pauseBeforeNext(pastDeadline))) break;
				const limit = Math.min(RUN_BATCH_LIMIT, runsLeft);
				let deleted = 0;
				const stmtStart = now();
				const ok = await unit(
					() => deps.store.pruneRuns(target, limit),
					(n) => {
						deleted = n;
					},
				);
				result.phaseMs.runs += now() - stmtStart;
				result.runStatements += 1;
				if (deleted > 0) {
					result.runsDeleted += deleted;
					result.batches += 1;
					runsLeft -= deleted;
					await yieldToEventLoop();
				}
				// A full batch means more may remain for this target.
				if (ok && deleted >= limit) next.push(target);
			}
			activeTargets = next;
		}

		// Window check (task.1791071055): the rest of the deadline advances a resumable walk over
		// every account's snapshots, capped per tick in delete mode (bug.5382). It never sets
		// `hitDeadline`, which reports the delete work.
		const walkMaxWindows =
			deps.windowWalkMaxWindows ?? WINDOW_WALK_MAX_WINDOWS_PER_TICK;
		const walkBudgetMs = deps.windowWalkBudgetMs ?? WINDOW_WALK_BUDGET_MS;
		const walkStartedAt = now();
		const walkOver = () =>
			now() - startedAt >= deadlineMs || now() - walkStartedAt >= walkBudgetMs;
		const ww = deps.windowWalk;
		if (ww && !walkOver()) {
			if (
				ww.completedAtMs !== null &&
				ww.startedAtMs !== null &&
				now() - ww.startedAtMs >= WINDOW_WALK_REFRESH_MS
			) {
				resetDryRunWalk(ww);
			}
			if (ww.completedAtMs === null) {
				let ready = true;
				if (ww.units === null) {
					if (await pauseBeforeNext(walkOver)) {
						// Snapshot units only: the backlog count needs no run windows.
						const frozen = await deps.store.walkCutoff();
						startDryRunWalk(ww, [], accounts, now(), frozen);
					} else {
						ready = false;
					}
				}
				if (ready && !walkOver() && (await pauseBeforeNext(walkOver))) {
					await advanceDryRunWalk(deps.store, ww, walkOver, {
						maxWindows: walkMaxWindows,
						interStatementPauseMs: pauseMs,
						sleep,
					});
				}
				if (isWalkDone(ww)) {
					ww.completedAtMs = now();
					result.windowWalkCompletedAtMs = ww.completedAtMs;
				}
				result.windowWalk = summarizeDryRunWalk(ww);
			}
		}
	} catch (err: unknown) {
		// A discovery statement (indexes, accounts or run targets) failed; earlier deletes stand.
		result.failures += 1;
		result.failedCode ??= retentionErrorCode(err);
	} finally {
		result.durationMs = now() - startedAt;
	}
	return result;
}

/** The window-check fields of `poly.db_retention.pruned`; null when the tick took no window. */
function windowWalkFields(result: LineageRetentionResult) {
	const w = result.windowWalk;
	if (w === null) return null;
	return {
		complete: w.complete,
		completed_this_tick: result.windowWalkCompletedAtMs !== null,
		units_done: w.unitsDone,
		units_total: w.unitsTotal,
		windows: w.windows,
		failed_units: w.failedUnits,
		cutoff: w.cutoff,
		// A partial count is not the backlog; only a complete walk reports it.
		eligible_over_7d: w.complete ? w.eligibleOver7d : null,
	};
}

export interface LineageRetentionTickDeps extends LineageRetentionDeps {
	logger: LoggerPort;
}

/**
 * One scheduled tick: prune (or count), then log `poly.db_retention.pruned` / `.dry_run` /
 * `.skipped`, plus `.failed` when any unit failed. Never throws.
 */
export async function runPositionGapLineageRetentionTick(
	deps: LineageRetentionTickDeps,
): Promise<LineageRetentionResult> {
	const result = await pruneUnreferencedPositionGapLineage(deps);
	const common = {
		mode: result.mode,
		duration_ms: result.durationMs,
		hit_deadline: result.hitDeadline,
	};
	if (result.skippedMissingIndexes !== null) {
		deps.logger.warn(
			{
				event: EVENT_NAMES.POLY_DB_RETENTION_SKIPPED,
				...common,
				reason: "missing_indexes",
				missing_indexes: result.skippedMissingIndexes,
			},
			"position-gap lineage retention skipped: probe indexes are missing or invalid",
		);
	} else if (result.mode === "dry_run") {
		const d = result.dryRun;
		if (result.dryRunFresh || d === null) return result;
		deps.logger.info(
			{
				event: EVENT_NAMES.POLY_DB_RETENTION_DRY_RUN,
				...common,
				complete: d.complete,
				failed_units: d.failedUnits,
				cutoff: d.cutoff,
				units_done: d.unitsDone,
				units_total: d.unitsTotal,
				windows: d.windows,
				eligible_runs: d.eligibleRuns,
				eligible_snapshots: d.eligibleSnapshots,
				eligible_snapshot_bytes: d.eligibleSnapshotBytes,
				eligible_snapshots_before_sample: d.eligibleSnapshotsBeforeSample,
				eligible_snapshot_bytes_before_sample:
					d.eligibleSnapshotBytesBeforeSample,
				total_snapshots: d.totalSnapshots,
				total_snapshot_bytes: d.totalSnapshotBytes,
				sample_rows: d.sampleRows,
				sample_bytes: d.sampleBytes,
				kept_runs_status: d.keptRunsStatus,
				kept_runs_referenced_by_action_or_cohort: d.keptRunsReferenced,
				kept_runs_newest: d.keptRunsNewest,
				kept_snapshots_fill: d.keptSnapshotsFill,
				kept_snapshots_placed_or_error_decision: d.keptSnapshotsDecision,
				kept_snapshots_kept_run: d.keptSnapshotsRun,
				max_wal_size: result.maxWalSize,
				per_account: d.perAccount.map((a) => ({
					billing_account_id: a.billingAccountId,
					eligible_rows_before_sample: a.eligibleSnapshots,
					eligible_bytes_before_sample: a.eligibleBytes,
				})),
				groups_total: d.groups.length,
				by_algorithm: d.groups.slice(0, 20).map((g) => ({
					algorithm_id: g.algorithmId,
					input_contract_version: g.contractVersion,
					total_rows: g.totalRows,
					total_bytes: g.totalBytes,
					eligible_rows: g.eligibleRows,
					eligible_bytes: g.eligibleBytes,
					sample_rows: g.sampleRows,
				})),
			},
			"position-gap lineage retention dry run: rows and bytes a delete would remove",
		);
		if (d.failedUnits > 0) {
			deps.logger.warn(
				{
					event: EVENT_NAMES.POLY_DB_RETENTION_FAILED,
					...common,
					code: d.failedCode,
					failures: d.failedUnits,
				},
				"position-gap lineage retention dry-run unit failed; the next tick retries it",
			);
		}
	} else {
		deps.logger.info(
			{
				event: EVENT_NAMES.POLY_DB_RETENTION_PRUNED,
				...common,
				runs_deleted: result.runsDeleted,
				snapshots_deleted: result.snapshotsDeleted,
				snapshot_bytes_deleted: result.snapshotBytesDeleted,
				samples_seen: result.samplesSeen,
				hours_skipped: result.sampleHoursSkipped,
				batches: result.batches,
				fk_skips: result.fkSkips,
				discovery_ms: result.phaseMs.discovery,
				runs_ms: result.phaseMs.runs,
				snapshots_ms: result.phaseMs.snapshots,
				targets: result.targetsSeen,
				accounts: result.accountsSeen,
				run_statements: result.runStatements,
				snapshot_statements: result.snapshotStatements,
				window_walk: windowWalkFields(result),
			},
			"position-gap lineage retention tick complete",
		);
		const w = result.windowWalk;
		if (w && w.failedUnits > 0) {
			deps.logger.warn(
				{
					event: EVENT_NAMES.POLY_DB_RETENTION_FAILED,
					...common,
					phase: "window_walk",
					code: w.failedCode,
					failures: w.failedUnits,
				},
				"position-gap lineage retention window-check unit failed; the next tick retries it",
			);
		}
	}
	if (result.failures > 0) {
		deps.logger.warn(
			{
				event: EVENT_NAMES.POLY_DB_RETENTION_FAILED,
				...common,
				code: result.failedCode,
				failures: result.failures,
			},
			"position-gap lineage retention unit failed; next tick resumes",
		);
	}
	return result;
}
