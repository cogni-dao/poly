// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/backtest-runs`
 * Purpose: Single writer and retention owner for `poly_backtest_runs`, the durable
 *   Postgres fact series read by `poly.backtest-health@1` (task.1791071317).
 * Scope: Bounded SQL helpers over a `postgres.js` service-role client (`serviceDb.$client`).
 *   No scheduling, no sandbox HTTP, no logging (callers own error logging and cadence).
 * Invariants:
 *   - SET_LOCAL_IN_TX: every statement runs inside `sql.begin(...)` after
 *     `SET LOCAL statement_timeout = '2s'` (same pattern as `twin-replay-orders.ts`).
 *   - TERMINAL_STATE_GUARD: `ON CONFLICT (environment, run_id) DO UPDATE` never regresses
 *     `done`, `failed`, or `stopped` back to `running`, and skips no-op writes with
 *     `IS DISTINCT FROM`.
 *   - STOP_PRESERVES_LINEAGE: `markBacktestRunStopped` updates only `status = 'running'`
 *     rows so stopping a run never clobbers `replay_engine`, `started_at`, or terminal rows.
 *   - BOUNDED_RETENTION: `pruneBacktestRuns` deletes rows where
 *     `COALESCE(completed_at, started_at) < cutoff` in `ctid LIMIT 500` batches.
 *   - NO_SECRETS_OR_STDERR: only typed counts, bounded error codes, and SHA digests.
 * Side-effects: short service-pool transactions on `poly_backtest_runs`.
 * Links: packages/db-schema/src/backtest-runs.ts,
 *   src/bootstrap/capabilities/backtest-health-reader.ts, work/items/task.1791071317
 * @public
 */

import type { Sql } from "postgres";
import type {
	BacktestReplayEngine,
	BacktestRunState,
	BacktestStartInput,
	BacktestStartResponse,
	BacktestStatusResponse,
} from "@/features/backtest/contract";

export const BACKTEST_RUN_RETENTION_DAYS = 90;
export const BACKTEST_RUN_RETENTION_BATCH_SIZE = 500;
const MAX_TEXT_LEN = 128;

export interface BacktestRunRowInput {
	readonly environment: string;
	readonly runId: string;
	readonly replayEngine: BacktestReplayEngine;
	/** False when neither summary nor manifest named the engine; preserves stored engine on conflict. */
	readonly replayEngineKnown?: boolean;
	readonly status: BacktestRunState;
	readonly startedAt: Date;
	readonly completedAt: Date | null;
	readonly durationSeconds: number | null;
	readonly totalMarkets: number | null;
	readonly settledMarkets: number | null;
	readonly armCount: number | null;
	readonly accountFaults: number | null;
	readonly readErrors: number | null;
	readonly tapeGaps: number | null;
	readonly stateLostEvents: number | null;
	readonly feedGapUnknownEvents: number | null;
	readonly errorCode: string | null;
	readonly commitSha: string | null;
	readonly manifestSha256: string | null;
	readonly patchSha256: string | null;
}

function parseDateOrNull(value: string | null | undefined): Date | null {
	if (!value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms) : null;
}

function nonNegIntOrNull(value: number | null | undefined): number | null {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		return null;
	}
	return value;
}

function boundedTextOrNull(value: string | null | undefined): string | null {
	if (typeof value !== "string" || value.length === 0) return null;
	return value.slice(0, MAX_TEXT_LEN);
}

/** Build an initial `running` row when `startRun` launches a fresh sandbox backtest. */
export function buildBacktestRunRowFromStart(params: {
	readonly environment: string;
	readonly input: BacktestStartInput;
	readonly response: BacktestStartResponse;
	readonly now?: Date;
}): BacktestRunRowInput {
	const now = params.now ?? new Date();
	return {
		environment: params.environment,
		runId: params.response.runId,
		replayEngine: params.input.replayEngine,
		replayEngineKnown: true,
		status: "running",
		startedAt: parseDateOrNull(params.response.startedAt) ?? now,
		completedAt: null,
		durationSeconds: null,
		totalMarkets: null,
		settledMarkets: null,
		armCount: null,
		accountFaults: null,
		readErrors: null,
		tapeGaps: null,
		stateLostEvents: null,
		feedGapUnknownEvents: null,
		errorCode: null,
		commitSha: boundedTextOrNull(params.response.commitSha),
		manifestSha256: boundedTextOrNull(params.response.manifestSha256),
		patchSha256: boundedTextOrNull(params.response.patchSha256),
	};
}

/** Build a row from a polled `BacktestStatusResponse` (terminal or running). */
export function buildBacktestRunRowFromStatus(params: {
	readonly environment: string;
	readonly status: BacktestStatusResponse;
	readonly now?: Date;
}): BacktestRunRowInput {
	const now = params.now ?? new Date();
	const s = params.status;
	const summary = s.summary;
	const manifest = s.manifest ?? null;
	const explicitEngine = summary?.replayEngine ?? manifest?.replayEngine;
	const replayEngineKnown = explicitEngine !== undefined;
	const replayEngine: BacktestReplayEngine = explicitEngine ?? "legacy";
	const startedAt =
		parseDateOrNull(s.startedAt) ??
		parseDateOrNull(summary?.startedAt) ??
		parseDateOrNull(manifest?.createdAt) ??
		now;
	const completedAt =
		s.status === "done"
			? (parseDateOrNull(summary?.finishedAt) ??
				parseDateOrNull(s.updatedAt) ??
				now)
			: s.status === "failed" || s.status === "stopped"
				? (parseDateOrNull(s.updatedAt) ?? now)
				: null;
	// All catalog arms replay the same market cohort; arm 0 carries total/settled counts.
	const firstArm = summary?.catalogArms?.[0] ?? null;
	const health = summary?.catalogHealth ?? null;
	return {
		environment: params.environment,
		runId: s.runId,
		replayEngine,
		replayEngineKnown,
		status: s.status,
		startedAt,
		completedAt,
		durationSeconds: nonNegIntOrNull(summary?.durationSeconds),
		totalMarkets: nonNegIntOrNull(firstArm?.totalMarkets),
		settledMarkets: nonNegIntOrNull(firstArm?.settledMarkets),
		armCount: summary?.catalogArms ? summary.catalogArms.length : null,
		accountFaults: nonNegIntOrNull(health?.accountFaults),
		readErrors: nonNegIntOrNull(health?.readErrors),
		tapeGaps: nonNegIntOrNull(health?.tapeGaps),
		stateLostEvents: nonNegIntOrNull(health?.stateLostEvents),
		feedGapUnknownEvents: nonNegIntOrNull(health?.feedGapUnknownEvents),
		errorCode: boundedTextOrNull(s.errorCode),
		commitSha: boundedTextOrNull(s.commitSha),
		manifestSha256: boundedTextOrNull(manifest?.manifestSha256),
		patchSha256: boundedTextOrNull(
			summary?.patchSha256 ?? manifest?.patchSha256,
		),
	};
}

export const UPSERT_BACKTEST_RUN_SQL = `
INSERT INTO poly_backtest_runs (
	environment,
	run_id,
	replay_engine,
	status,
	started_at,
	completed_at,
	updated_at,
	duration_seconds,
	total_markets,
	settled_markets,
	arm_count,
	account_faults,
	read_errors,
	tape_gaps,
	state_lost_events,
	feed_gap_unknown_events,
	error_code,
	commit_sha,
	manifest_sha256,
	patch_sha256
) VALUES (
	$1::text,
	$2::text,
	$3::text,
	$4::text,
	$5::timestamptz,
	$6::timestamptz,
	now(),
	$7::integer,
	$8::integer,
	$9::integer,
	$10::integer,
	$11::integer,
	$12::integer,
	$13::integer,
	$14::integer,
	$15::integer,
	$16::text,
	$17::text,
	$18::text,
	$19::text
)
ON CONFLICT (environment, run_id) DO UPDATE SET
	replay_engine = CASE WHEN $20::boolean THEN EXCLUDED.replay_engine ELSE poly_backtest_runs.replay_engine END,
	status = EXCLUDED.status,
	started_at = LEAST(poly_backtest_runs.started_at, EXCLUDED.started_at),
	completed_at = COALESCE(poly_backtest_runs.completed_at, EXCLUDED.completed_at),
	updated_at = now(),
	duration_seconds = COALESCE(EXCLUDED.duration_seconds, poly_backtest_runs.duration_seconds),
	total_markets = COALESCE(EXCLUDED.total_markets, poly_backtest_runs.total_markets),
	settled_markets = COALESCE(EXCLUDED.settled_markets, poly_backtest_runs.settled_markets),
	arm_count = COALESCE(EXCLUDED.arm_count, poly_backtest_runs.arm_count),
	account_faults = COALESCE(EXCLUDED.account_faults, poly_backtest_runs.account_faults),
	read_errors = COALESCE(EXCLUDED.read_errors, poly_backtest_runs.read_errors),
	tape_gaps = COALESCE(EXCLUDED.tape_gaps, poly_backtest_runs.tape_gaps),
	state_lost_events = COALESCE(EXCLUDED.state_lost_events, poly_backtest_runs.state_lost_events),
	feed_gap_unknown_events = COALESCE(EXCLUDED.feed_gap_unknown_events, poly_backtest_runs.feed_gap_unknown_events),
	error_code = COALESCE(EXCLUDED.error_code, poly_backtest_runs.error_code),
	commit_sha = COALESCE(EXCLUDED.commit_sha, poly_backtest_runs.commit_sha),
	manifest_sha256 = COALESCE(EXCLUDED.manifest_sha256, poly_backtest_runs.manifest_sha256),
	patch_sha256 = COALESCE(EXCLUDED.patch_sha256, poly_backtest_runs.patch_sha256)
WHERE (
	poly_backtest_runs.status = 'running'
	OR EXCLUDED.status = poly_backtest_runs.status
)
AND (
	poly_backtest_runs.replay_engine,
	poly_backtest_runs.status,
	poly_backtest_runs.completed_at,
	poly_backtest_runs.duration_seconds,
	poly_backtest_runs.total_markets,
	poly_backtest_runs.settled_markets,
	poly_backtest_runs.arm_count,
	poly_backtest_runs.account_faults,
	poly_backtest_runs.read_errors,
	poly_backtest_runs.tape_gaps,
	poly_backtest_runs.state_lost_events,
	poly_backtest_runs.feed_gap_unknown_events,
	poly_backtest_runs.error_code,
	poly_backtest_runs.commit_sha,
	poly_backtest_runs.manifest_sha256,
	poly_backtest_runs.patch_sha256
) IS DISTINCT FROM (
	CASE WHEN $20::boolean THEN EXCLUDED.replay_engine ELSE poly_backtest_runs.replay_engine END,
	EXCLUDED.status,
	COALESCE(poly_backtest_runs.completed_at, EXCLUDED.completed_at),
	COALESCE(EXCLUDED.duration_seconds, poly_backtest_runs.duration_seconds),
	COALESCE(EXCLUDED.total_markets, poly_backtest_runs.total_markets),
	COALESCE(EXCLUDED.settled_markets, poly_backtest_runs.settled_markets),
	COALESCE(EXCLUDED.arm_count, poly_backtest_runs.arm_count),
	COALESCE(EXCLUDED.account_faults, poly_backtest_runs.account_faults),
	COALESCE(EXCLUDED.read_errors, poly_backtest_runs.read_errors),
	COALESCE(EXCLUDED.tape_gaps, poly_backtest_runs.tape_gaps),
	COALESCE(EXCLUDED.state_lost_events, poly_backtest_runs.state_lost_events),
	COALESCE(EXCLUDED.feed_gap_unknown_events, poly_backtest_runs.feed_gap_unknown_events),
	COALESCE(EXCLUDED.error_code, poly_backtest_runs.error_code),
	COALESCE(EXCLUDED.commit_sha, poly_backtest_runs.commit_sha),
	COALESCE(EXCLUDED.manifest_sha256, poly_backtest_runs.manifest_sha256),
	COALESCE(EXCLUDED.patch_sha256, poly_backtest_runs.patch_sha256)
)
`;

export const MARK_BACKTEST_RUN_STOPPED_SQL = `
UPDATE poly_backtest_runs
SET
	status = 'stopped',
	completed_at = $3::timestamptz,
	updated_at = now()
WHERE environment = $1::text
  AND run_id = $2::text
  AND status = 'running'
`;

export const MARK_BACKTEST_RUN_LOST_SQL = `
UPDATE poly_backtest_runs
SET
	status = 'failed',
	error_code = 'process_lost',
	completed_at = COALESCE(completed_at, $3::timestamptz),
	updated_at = now()
WHERE environment = $1::text
  AND run_id = $2::text
  AND status = 'running'
`;

export const PRUNE_BACKTEST_RUNS_SQL = `
DELETE FROM poly_backtest_runs
WHERE ctid IN (
	SELECT ctid FROM poly_backtest_runs
	WHERE COALESCE(completed_at, started_at) < $1::timestamptz
	ORDER BY COALESCE(completed_at, started_at)
	LIMIT $2::integer
)
`;

export const LIST_RUNNING_BACKTEST_RUNS_SQL = `
SELECT run_id
FROM poly_backtest_runs
WHERE environment = $1::text
  AND status = 'running'
ORDER BY started_at ASC
LIMIT $2::integer
`;

export const HAS_BACKTEST_RUN_FOR_ENV_SQL = `
SELECT 1 AS present
FROM poly_backtest_runs
WHERE environment = $1::text
LIMIT 1
`;

function affectedCount(result: unknown): number {
	const count = result as {
		count?: number | null;
		rowCount?: number | null;
	} | null;
	if (typeof count?.count === "number") return count.count;
	if (typeof count?.rowCount === "number") return count.rowCount;
	return 0;
}

function rowsOf(result: unknown): Record<string, unknown>[] {
	const rows = Array.isArray(result)
		? result
		: (((result as { rows?: unknown[] } | null)?.rows ?? []) as unknown[]);
	return rows.filter(
		(r): r is Record<string, unknown> => r !== null && typeof r === "object",
	);
}

/** Idempotently insert or advance one backtest run row inside a 2 s bounded transaction. */
export async function upsertBacktestRun(
	sql: Sql,
	row: BacktestRunRowInput,
): Promise<number> {
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(UPSERT_BACKTEST_RUN_SQL, [
			row.environment,
			row.runId,
			row.replayEngine,
			row.status,
			row.startedAt.toISOString(),
			row.completedAt ? row.completedAt.toISOString() : null,
			row.durationSeconds,
			row.totalMarkets,
			row.settledMarkets,
			row.armCount,
			row.accountFaults,
			row.readErrors,
			row.tapeGaps,
			row.stateLostEvents,
			row.feedGapUnknownEvents,
			row.errorCode,
			row.commitSha,
			row.manifestSha256,
			row.patchSha256,
			row.replayEngineKnown ?? true,
		]);
		return affectedCount(res);
	});
}

/** Transition a `running` row whose sandbox dir vanished (404) to `failed` / `process_lost`. */
export async function markBacktestRunLost(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly runId: string;
		readonly completedAt?: Date;
	},
): Promise<number> {
	const completedAt = params.completedAt ?? new Date();
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(MARK_BACKTEST_RUN_LOST_SQL, [
			params.environment,
			params.runId,
			completedAt.toISOString(),
		]);
		return affectedCount(res);
	});
}

/** Transition a `running` row to `stopped` without altering lineage columns or terminal rows. */
export async function markBacktestRunStopped(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly runId: string;
		readonly completedAt?: Date;
	},
): Promise<number> {
	const completedAt = params.completedAt ?? new Date();
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(MARK_BACKTEST_RUN_STOPPED_SQL, [
			params.environment,
			params.runId,
			completedAt.toISOString(),
		]);
		return affectedCount(res);
	});
}

/** Delete at most `limit` rows older than `cutoffIso` using `COALESCE(completed_at, started_at)`. */
export async function pruneBacktestRuns(
	sql: Sql,
	cutoffIso: string,
	limit: number = BACKTEST_RUN_RETENTION_BATCH_SIZE,
): Promise<number> {
	const safeLimit = Number.isFinite(limit)
		? Math.max(
				1,
				Math.min(Math.trunc(limit), BACKTEST_RUN_RETENTION_BATCH_SIZE),
			)
		: BACKTEST_RUN_RETENTION_BATCH_SIZE;
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(PRUNE_BACKTEST_RUNS_SQL, [
			cutoffIso,
			safeLimit,
		]);
		return affectedCount(res);
	});
}

/** Return up to `limit` oldest `running` runIds for this environment (uses partial index). */
export async function listRunningBacktestRunIds(
	sql: Sql,
	environment: string,
	limit = 10,
): Promise<string[]> {
	const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 50));
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(LIST_RUNNING_BACKTEST_RUNS_SQL, [
			environment,
			safeLimit,
		]);
		return rowsOf(res)
			.map((r) => r.run_id)
			.filter((id): id is string => typeof id === "string" && id.length > 0);
	});
}

/** Return true when at least one row already exists for `environment`. */
export async function hasBacktestRunForEnv(
	sql: Sql,
	environment: string,
): Promise<boolean> {
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(HAS_BACKTEST_RUN_FOR_ENV_SQL, [environment]);
		return rowsOf(res).length > 0;
	});
}
