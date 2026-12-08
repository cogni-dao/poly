// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/position-gap-lineage-retention`
 * Purpose: Expire unreferenced Position-gap lineage after 48 hours. Position-gap hashes
 *   `nowMs` into `canonical_input`, so every 30s reconcile persists a new multi-MB
 *   `poly_algorithm_input_snapshots` row (bug.5540: 89.5 GB of a 105 GB database).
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
 *   - RUNS_BEFORE_SNAPSHOTS: deleting runs first releases their snapshots (runs -> snapshots
 *     is `ON DELETE RESTRICT`).
 *   - BOUNDED_TICK: at most 2,000 runs and 200 snapshots per tick, 500 runs / 50 snapshots per
 *     statement, each in its own short transaction under `SET LOCAL statement_timeout` of 5s;
 *     a tick stops at a 20s deadline and yields to the event loop between batches. Bounds the
 *     WAL a tick writes (about its deleted bytes) below the default 1 GB `max_wal_size`.
 *   - INDEXES_OR_NO_PROBE: the `NOT EXISTS` probes need four indexes built CONCURRENTLY by the
 *     hydration-index sidecar; a tick that finds one missing or invalid logs
 *     `poly.db_retention.skipped` and probes nothing.
 *   - MODE_IS_CODE: candidate-a, preview and production delete (production was approved from
 *     the measured `poly.db_retention.dry_run` numbers); every other environment runs `dry_run`
 *     and logs per-account eligible rows, estimated bytes (rows x mean stored size of a
 *     <=100-row sample), kept rows by reason and `max_wal_size`. Reverting this line is the
 *     stop path.
 *   - DELETE_RECHECKS_IN_STATEMENT: every delete statement re-checks the full NOT EXISTS
 *     predicate on the row it deletes, in the same statement as the candidate scan. That sees
 *     references committed before the statement began; a fill or decision committed during it
 *     can still lose an old snapshot (no FK), so the 48h age is the real guard (ids hash `nowMs`).
 *   - DRY_RUN_IS_WINDOWED: dry-run counts walk the aged rows in ~3,000-row windows, each its
 *     own 5s statement, under a 60s read-only deadline; `complete=false` marks partial totals.
 *   - NEVER_CRASH: a failed unit ends that unit with a stable `poly.db_retention.failed`
 *     event; other units and the next tick continue. FK violation `23503` skips the batch.
 * Side-effects: Postgres DELETE (delete mode) / SELECT (dry_run) through the injected service
 *   database; log events.
 * Links: task.1791071028, story.5034, bug.5540,
 *   https://poly.cognidao.org/knowledge/poly-storage-retention
 * @internal
 */

import type { Database } from "@cogni/db-client";
import type { LoggerPort } from "@cogni/poly-market-provider";
import { type SQL, sql } from "drizzle-orm";

import { EVENT_NAMES } from "@/shared/observability/events";

/** Unreferenced lineage younger than this is kept (a constant, not a switch). */
export const LINEAGE_RETENTION_HOURS = 48;
export const RUNS_PER_TICK = 2_000;
export const SNAPSHOTS_PER_TICK = 200;
/** Runs are small; snapshots are 0.8-2.3 MB each, so the snapshot batch is smaller. */
export const RUN_BATCH_LIMIT = 500;
export const SNAPSHOT_BATCH_LIMIT = 50;
/** Per-statement ceiling (SET LOCAL, transaction scoped; the shared pool never inherits it). */
export const RETENTION_STATEMENT_TIMEOUT_MS = 5_000;
/** Wall-clock ceiling for one tick across every batch. */
export const RETENTION_TICK_DEADLINE_MS = 20_000;
/** Dry-run byte estimate samples at most this many eligible snapshots. */
export const DRY_RUN_SAMPLE_ROWS = 100;
/**
 * Dry-run counts walk the aged rows in windows of about this many rows, each its own
 * statement under the 5s timeout, so the count cannot time out as the backlog grows.
 */
export const DRY_RUN_WINDOW_ROWS = 3_000;
/** A dry run is read-only and short-statement, so it may run longer than a delete tick. */
export const DRY_RUN_TICK_DEADLINE_MS = 60_000;
const BEGINNING = "-infinity";
const END = "infinity";

/** The probe indexes, all built CONCURRENTLY by the `0101` sidecar manifest. */
export const REQUIRED_RETENTION_INDEXES = [
	"poly_position_gap_runs_input_snapshot_idx",
	"poly_position_gap_cohorts_created_run_idx",
	"poly_copy_trade_decisions_input_snapshot_idx",
	"poly_copy_trade_fills_input_snapshot_idx",
] as const;

export type RetentionMode = "delete" | "dry_run";

/** Candidate-a, preview and production delete; any unknown environment never deletes. */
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
export function runIsExpired(alias: string): SQL {
	const r = sql.raw(alias);
	return sql`(
      ${r}.started_at < ${cutoff}
      AND ${r}.status IN ${FINISHED}
      AND NOT ${runIsReferenced(alias)}
      AND NOT ${runIsNewest(alias)}
    )`;
}

/**
 * Pass 1, one (account, target). The age scan uses the account+target+started_at index, so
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
          AND ${runIsExpired("r")}
        ORDER BY r.started_at
        LIMIT ${limit}::int
      )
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
function snapshotHasPinningRun(alias: string, simulateRunDeletion: boolean): SQL {
	const s = sql.raw(alias);
	return sql`EXISTS (
        SELECT 1 FROM poly_position_gap_runs k
        WHERE k.billing_account_id = ${s}.billing_account_id
          AND k.input_snapshot_id = ${s}.input_snapshot_id
          ${simulateRunDeletion ? sql`AND NOT ${runIsExpired("k")}` : sql``}
      )`;
}

/** Aged, and no kept run, fill or placed/error decision references it. */
export function snapshotIsUnreferenced(
	alias: string,
	simulateRunDeletion: boolean,
): SQL {
	const s = sql.raw(alias);
	return sql`(
      ${s}.created_at < ${cutoff}
      AND NOT ${snapshotHasPinningRun(alias, simulateRunDeletion)}
      AND NOT ${snapshotHasFill(alias)}
      AND NOT ${snapshotHasPlacedOrErrorDecision(alias)}
    )`;
}

/**
 * Pass 2, one account. Age scan uses `poly_algorithm_input_snapshots_created_idx
 * (billing_account_id, created_at DESC)`; probes use the runs/fills/decisions
 * `(billing_account_id, input_snapshot_id)` indexes. The outer DELETE re-checks every
 * `NOT EXISTS` on the row it deletes, in the same statement. `pg_column_size` reports the stored (possibly
 * compressed or out-of-line) size of a value.
 */
export function pruneSnapshotsStatement(
	billingAccountId: string,
	limit: number = SNAPSHOT_BATCH_LIMIT,
): SQL {
	return sql`WITH deleted AS (
    DELETE FROM poly_algorithm_input_snapshots d
    WHERE d.billing_account_id = ${billingAccountId}
      AND (d.billing_account_id, d.input_snapshot_id) IN (
        SELECT s.billing_account_id, s.input_snapshot_id
        FROM poly_algorithm_input_snapshots s
        WHERE s.billing_account_id = ${billingAccountId}
          AND ${snapshotIsUnreferenced("s", false)}
        ORDER BY s.created_at
        LIMIT ${limit}::int
      )
      AND ${snapshotIsUnreferenced("d", false)}
    RETURNING pg_column_size(d.canonical_input) + pg_column_size(d.quality) AS bytes
  )
  SELECT count(*)::int AS n, COALESCE(sum(bytes), 0)::bigint AS bytes FROM deleted`;
}

export function dryRunRunsStatement(
	billingAccountId: string,
	targetId: string,
	after: string = BEGINNING,
	upTo: string = END,
): SQL {
	return sql`WITH aged AS (
      SELECT r.status IN ${FINISHED} AS finished,
        ${runIsReferenced("r")} AS referenced,
        ${runIsNewest("r")} AS newest
      FROM poly_position_gap_runs r
      WHERE r.billing_account_id = ${billingAccountId}
        AND r.target_id = ${targetId}::uuid
        AND r.started_at < ${cutoff}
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
): SQL {
	return sql`SELECT r.started_at::text AS boundary FROM poly_position_gap_runs r
    WHERE r.billing_account_id = ${billingAccountId}
      AND r.target_id = ${targetId}::uuid
      AND r.started_at < ${cutoff}
      AND r.started_at > ${after}::timestamptz
    ORDER BY r.started_at
    OFFSET ${rows - 1}::int LIMIT 1`;
}

/**
 * Dry run, one account window: how many aged snapshots in `(after, upTo]` delete mode would
 * remove, and why the other aged snapshots stay (exclusive, in priority order: fill,
 * placed/error decision, kept run).
 */
export function dryRunSnapshotsStatement(
	billingAccountId: string,
	after: string = BEGINNING,
	upTo: string = END,
): SQL {
	return sql`WITH aged AS (
      SELECT ${snapshotHasFill("s")} AS has_fill,
        ${snapshotHasPlacedOrErrorDecision("s")} AS has_decision,
        ${snapshotHasPinningRun("s", true)} AS has_kept_run
      FROM poly_algorithm_input_snapshots s
      WHERE s.billing_account_id = ${billingAccountId}
        AND s.created_at < ${cutoff}
        AND s.created_at > ${after}::timestamptz
        AND s.created_at <= ${upTo}::timestamptz
    )
    SELECT
      count(*) FILTER (WHERE NOT has_fill AND NOT has_decision AND NOT has_kept_run)::int AS eligible,
      count(*) FILTER (WHERE has_fill)::int AS kept_fill,
      count(*) FILTER (WHERE NOT has_fill AND has_decision)::int AS kept_decision,
      count(*) FILTER (WHERE NOT has_fill AND NOT has_decision AND has_kept_run)::int AS kept_run
    FROM aged`;
}

/** Upper edge of the next snapshot dry-run window; see `runWindowBoundaryStatement`. */
export function snapshotWindowBoundaryStatement(
	billingAccountId: string,
	after: string,
	rows: number = DRY_RUN_WINDOW_ROWS,
): SQL {
	return sql`SELECT s.created_at::text AS boundary FROM poly_algorithm_input_snapshots s
    WHERE s.billing_account_id = ${billingAccountId}
      AND s.created_at < ${cutoff}
      AND s.created_at > ${after}::timestamptz
    ORDER BY s.created_at
    OFFSET ${rows - 1}::int LIMIT 1`;
}

/** Mean stored size of `canonical_input` over at most 100 eligible snapshots (bytes are an estimate). */
export function dryRunSnapshotSampleStatement(billingAccountId: string): SQL {
	return sql`SELECT COALESCE(avg(pg_column_size(sample.canonical_input)), 0)::float8 AS mean_bytes
    FROM (
      SELECT s.canonical_input FROM poly_algorithm_input_snapshots s
      WHERE s.billing_account_id = ${billingAccountId}
        AND ${snapshotIsUnreferenced("s", true)}
      ORDER BY s.created_at
      LIMIT ${DRY_RUN_SAMPLE_ROWS}::int
    ) sample`;
}

export function maxWalSizeStatement(): SQL {
	return sql`SHOW max_wal_size`;
}

/** Valid, ready, live probe indexes among the required four. */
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

export interface RunTarget {
	billingAccountId: string;
	targetId: string;
}

export interface LineageRetentionStore {
	missingIndexes(): Promise<string[]>;
	snapshotAccounts(): Promise<string[]>;
	runTargets(): Promise<RunTarget[]>;
	pruneRuns(target: RunTarget, limit: number): Promise<number>;
	pruneSnapshots(
		billingAccountId: string,
		limit: number,
	): Promise<{ rows: number; bytes: number }>;
	/** Window edges are timestamptz text (microsecond-exact); `after` exclusive, `upTo` inclusive. */
	runWindowBoundary(
		target: RunTarget,
		after: string,
		rows: number,
	): Promise<string | null>;
	dryRunRuns(target: RunTarget, after: string, upTo: string): Promise<DryRunRuns>;
	snapshotWindowBoundary(
		billingAccountId: string,
		after: string,
		rows: number,
	): Promise<string | null>;
	dryRunSnapshots(
		billingAccountId: string,
		after: string,
		upTo: string,
	): Promise<DryRunSnapshots>;
	/** Mean stored `canonical_input` bytes over <=100 eligible snapshots. */
	sampleSnapshotMeanBytes(billingAccountId: string): Promise<number>;
	/** `SHOW max_wal_size`: the WAL bound a tick's deletes must stay under. */
	maxWalSize(): Promise<string>;
}

export interface DryRunRuns {
	/** Aged runs delete mode would remove. */
	eligible: number;
	/** Aged runs kept because status is failed, halted or running. */
	keptStatus: number;
	/** Aged finished runs kept because an action or cohort references them. */
	keptReferenced: number;
	/** Aged finished, unreferenced runs kept as the newest of their target. */
	keptNewest: number;
}

export interface DryRunSnapshots {
	/** Aged snapshots delete mode would remove. */
	eligible: number;
	/** Aged snapshots kept because a fill references them. */
	keptFill: number;
	/** Aged snapshots kept because a placed/error decision references them. */
	keptDecision: number;
	/** Aged snapshots kept because a kept run references them. */
	keptRun: number;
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
	const count = (rows: Array<Record<string, unknown>>) => Number(rows[0]?.n ?? 0);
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
		async pruneSnapshots(billingAccountId, limit) {
			return sized(await run(pruneSnapshotsStatement(billingAccountId, limit)));
		},
		async runWindowBoundary(target, after, rows) {
			const [row] = await run(
				runWindowBoundaryStatement(
					target.billingAccountId,
					target.targetId,
					after,
					rows,
				),
			);
			return row?.boundary === undefined ? null : String(row.boundary);
		},
		async dryRunRuns(target, after, upTo) {
			const [row] = await run(
				dryRunRunsStatement(
					target.billingAccountId,
					target.targetId,
					after,
					upTo,
				),
			);
			return {
				eligible: Number(row?.eligible ?? 0),
				keptStatus: Number(row?.kept_status ?? 0),
				keptReferenced: Number(row?.kept_referenced ?? 0),
				keptNewest: Number(row?.kept_newest ?? 0),
			};
		},
		async snapshotWindowBoundary(billingAccountId, after, rows) {
			const [row] = await run(
				snapshotWindowBoundaryStatement(billingAccountId, after, rows),
			);
			return row?.boundary === undefined ? null : String(row.boundary);
		},
		async dryRunSnapshots(billingAccountId, after, upTo) {
			const [row] = await run(
				dryRunSnapshotsStatement(billingAccountId, after, upTo),
			);
			return {
				eligible: Number(row?.eligible ?? 0),
				keptFill: Number(row?.kept_fill ?? 0),
				keptDecision: Number(row?.kept_decision ?? 0),
				keptRun: Number(row?.kept_run ?? 0),
			};
		},
		async sampleSnapshotMeanBytes(billingAccountId) {
			const [row] = await run(dryRunSnapshotSampleStatement(billingAccountId));
			return Number(row?.mean_bytes ?? 0);
		},
		async maxWalSize() {
			const [row] = await run(maxWalSizeStatement());
			return String(row?.max_wal_size ?? "unknown");
		},
	};
}

// ---------------------------------------------------------------------------
// Windowed dry-run counts
// ---------------------------------------------------------------------------

/**
 * Count one target's aged runs window by window, so no statement scans the whole backlog.
 * `complete` is false when `shouldStop` cut the walk short.
 */
export async function countEligibleRuns(
	store: LineageRetentionStore,
	target: RunTarget,
	shouldStop: () => boolean,
	windowRows: number = DRY_RUN_WINDOW_ROWS,
): Promise<{ counts: DryRunRuns; complete: boolean }> {
	const counts: DryRunRuns = {
		eligible: 0,
		keptStatus: 0,
		keptReferenced: 0,
		keptNewest: 0,
	};
	let after = BEGINNING;
	for (;;) {
		if (shouldStop()) return { counts, complete: false };
		const boundary = await store.runWindowBoundary(target, after, windowRows);
		const window = await store.dryRunRuns(target, after, boundary ?? END);
		counts.eligible += window.eligible;
		counts.keptStatus += window.keptStatus;
		counts.keptReferenced += window.keptReferenced;
		counts.keptNewest += window.keptNewest;
		if (boundary === null) return { counts, complete: true };
		after = boundary;
	}
}

/** Count one account's aged snapshots window by window, then estimate bytes from a sample. */
export async function countEligibleSnapshots(
	store: LineageRetentionStore,
	billingAccountId: string,
	shouldStop: () => boolean,
	windowRows: number = DRY_RUN_WINDOW_ROWS,
): Promise<{
	counts: DryRunSnapshots;
	estimatedBytes: number;
	complete: boolean;
}> {
	const counts: DryRunSnapshots = {
		eligible: 0,
		keptFill: 0,
		keptDecision: 0,
		keptRun: 0,
	};
	let after = BEGINNING;
	let complete = false;
	for (;;) {
		if (shouldStop()) break;
		const boundary = await store.snapshotWindowBoundary(
			billingAccountId,
			after,
			windowRows,
		);
		const window = await store.dryRunSnapshots(
			billingAccountId,
			after,
			boundary ?? END,
		);
		counts.eligible += window.eligible;
		counts.keptFill += window.keptFill;
		counts.keptDecision += window.keptDecision;
		counts.keptRun += window.keptRun;
		if (boundary === null) {
			complete = true;
			break;
		}
		after = boundary;
	}
	const mean =
		counts.eligible > 0
			? await store.sampleSnapshotMeanBytes(billingAccountId)
			: 0;
	return {
		counts,
		estimatedBytes: Math.round(counts.eligible * mean),
		complete,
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
	/** Dry run only: what the delete mode would remove. */
	eligibleRuns: number;
	eligibleSnapshots: number;
	/** Estimate: eligible snapshots x mean stored `canonical_input` size of a <=100-row sample. */
	eligibleSnapshotBytes: number;
	/** Dry run only: false when the deadline or a failed unit left the counts partial. */
	dryRunComplete: boolean;
	/** Dry run only: aged rows kept, by reason (exclusive, priority order). */
	keptRunsStatus: number;
	keptRunsReferenced: number;
	keptRunsNewest: number;
	keptSnapshotsFill: number;
	keptSnapshotsDecision: number;
	keptSnapshotsRun: number;
	/** Dry run only: eligible snapshots and estimated bytes per account. */
	perAccount: Array<{
		billingAccountId: string;
		eligibleSnapshots: number;
		estimatedBytes: number;
	}>;
	/** Dry run only: `SHOW max_wal_size`. */
	maxWalSize: string | null;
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

export interface LineageRetentionDeps {
	store: LineageRetentionStore;
	mode: RetentionMode;
	/** Injectable for tests. */
	now?: () => number;
	/** Injectable for tests; the default yields one macrotask. */
	yieldToEventLoop?: () => Promise<void>;
	deadlineMs?: number;
	runsPerTick?: number;
	snapshotsPerTick?: number;
}

function defaultYield(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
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
	const deadlineMs =
		deps.deadlineMs ??
		(deps.mode === "dry_run"
			? DRY_RUN_TICK_DEADLINE_MS
			: RETENTION_TICK_DEADLINE_MS);
	const startedAt = now();
	const result: LineageRetentionResult = {
		mode: deps.mode,
		skippedMissingIndexes: null,
		runsDeleted: 0,
		snapshotsDeleted: 0,
		snapshotBytesDeleted: 0,
		batches: 0,
		eligibleRuns: 0,
		eligibleSnapshots: 0,
		eligibleSnapshotBytes: 0,
		dryRunComplete: true,
		keptRunsStatus: 0,
		keptRunsReferenced: 0,
		keptRunsNewest: 0,
		keptSnapshotsFill: 0,
		keptSnapshotsDecision: 0,
		keptSnapshotsRun: 0,
		perAccount: [],
		maxWalSize: null,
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
		const missing = await deps.store.missingIndexes();
		if (missing.length > 0) {
			result.skippedMissingIndexes = missing;
			return result;
		}
		const targets = await deps.store.runTargets();
		const accounts = await deps.store.snapshotAccounts();
		result.phaseMs.discovery = now() - discoveryStart;
		result.targetsSeen = targets.length;
		result.accountsSeen = accounts.length;

		if (deps.mode === "dry_run") {
			const stop = () => pastDeadline();
			for (const target of targets) {
				if (pastDeadline()) break;
				await unit(
					() => countEligibleRuns(deps.store, target, stop),
					(v) => {
						result.eligibleRuns += v.counts.eligible;
						result.keptRunsStatus += v.counts.keptStatus;
						result.keptRunsReferenced += v.counts.keptReferenced;
						result.keptRunsNewest += v.counts.keptNewest;
						if (!v.complete) result.dryRunComplete = false;
					},
				);
			}
			for (const account of accounts) {
				if (pastDeadline()) break;
				await unit(
					() => countEligibleSnapshots(deps.store, account, stop),
					(v) => {
						result.eligibleSnapshots += v.counts.eligible;
						result.eligibleSnapshotBytes += v.estimatedBytes;
						result.keptSnapshotsFill += v.counts.keptFill;
						result.keptSnapshotsDecision += v.counts.keptDecision;
						result.keptSnapshotsRun += v.counts.keptRun;
						result.perAccount.push({
							billingAccountId: account,
							eligibleSnapshots: v.counts.eligible,
							estimatedBytes: v.estimatedBytes,
						});
						if (!v.complete) result.dryRunComplete = false;
					},
				);
			}
			await unit(
				() => deps.store.maxWalSize(),
				(v) => {
					result.maxWalSize = v;
				},
			);
			return result;
		}

		let runsLeft = deps.runsPerTick ?? RUNS_PER_TICK;
		let activeTargets = targets;
		while (runsLeft > 0 && activeTargets.length > 0 && !pastDeadline()) {
			const next: RunTarget[] = [];
			for (const target of activeTargets) {
				if (runsLeft <= 0 || pastDeadline()) break;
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

		let snapshotsLeft = deps.snapshotsPerTick ?? SNAPSHOTS_PER_TICK;
		let activeAccounts = accounts;
		while (snapshotsLeft > 0 && activeAccounts.length > 0 && !pastDeadline()) {
			const next: string[] = [];
			for (const account of activeAccounts) {
				if (snapshotsLeft <= 0 || pastDeadline()) break;
				const limit = Math.min(SNAPSHOT_BATCH_LIMIT, snapshotsLeft);
				let deleted = { rows: 0, bytes: 0 };
				const stmtStart = now();
				const ok = await unit(
					() => deps.store.pruneSnapshots(account, limit),
					(v) => {
						deleted = v;
					},
				);
				result.phaseMs.snapshots += now() - stmtStart;
				result.snapshotStatements += 1;
				if (deleted.rows > 0) {
					result.snapshotsDeleted += deleted.rows;
					result.snapshotBytesDeleted += deleted.bytes;
					result.batches += 1;
					snapshotsLeft -= deleted.rows;
					await yieldToEventLoop();
				}
				if (ok && deleted.rows >= limit) next.push(account);
			}
			activeAccounts = next;
		}
	} catch (err: unknown) {
		// The discovery statements (indexes, targets, accounts) failed; nothing was deleted.
		result.failures += 1;
		result.failedCode ??= retentionErrorCode(err);
	} finally {
		result.durationMs = now() - startedAt;
	}
	return result;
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
		deps.logger.info(
			{
				event: EVENT_NAMES.POLY_DB_RETENTION_DRY_RUN,
				...common,
				complete:
					result.dryRunComplete &&
					result.failures === 0 &&
					!result.hitDeadline,
				eligible_runs: result.eligibleRuns,
				eligible_snapshots: result.eligibleSnapshots,
				eligible_snapshot_bytes_estimate: result.eligibleSnapshotBytes,
				kept_runs_status: result.keptRunsStatus,
				kept_runs_referenced_by_action_or_cohort: result.keptRunsReferenced,
				kept_runs_newest: result.keptRunsNewest,
				kept_snapshots_fill: result.keptSnapshotsFill,
				kept_snapshots_placed_or_error_decision: result.keptSnapshotsDecision,
				kept_snapshots_kept_run: result.keptSnapshotsRun,
				max_wal_size: result.maxWalSize,
				per_account: result.perAccount,
			},
			"position-gap lineage retention dry run: rows and bytes a delete would remove",
		);
	} else {
		deps.logger.info(
			{
				event: EVENT_NAMES.POLY_DB_RETENTION_PRUNED,
				...common,
				runs_deleted: result.runsDeleted,
				snapshots_deleted: result.snapshotsDeleted,
				snapshot_bytes_deleted: result.snapshotBytesDeleted,
				batches: result.batches,
				fk_skips: result.fkSkips,
				discovery_ms: result.phaseMs.discovery,
				runs_ms: result.phaseMs.runs,
				snapshots_ms: result.phaseMs.snapshots,
				targets: result.targetsSeen,
				accounts: result.accountsSeen,
				run_statements: result.runStatements,
				snapshot_statements: result.snapshotStatements,
			},
			"position-gap lineage retention tick complete",
		);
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
