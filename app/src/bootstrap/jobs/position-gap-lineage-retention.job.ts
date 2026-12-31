// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/position-gap-lineage-retention.job`
 * Purpose: Process-local scheduler that expires unreferenced Position-gap lineage
 *   (`poly_position_gap_runs`, `poly_algorithm_input_snapshots`) after 48 hours.
 * Scope: Wiring + cadence only. The caller injects the service-pool database and logger;
 *   the feature service owns the batches, the deadline and the events.
 * Invariants:
 *   - LEADER_ONLY: started through `startBackgroundJobs`, so only the task.5016 job leader runs it.
 *   - FIRST_RUN_AFTER_SETTLE: the first tick waits a few minutes after leadership so boot-time
 *     reconciles and migrations settle; then every 5 minutes.
 *   - MODE_FROM_CODE: the caller passes `delete` or `dry_run` derived from DEPLOY_ENVIRONMENT
 *     (`retentionModeFor`); there is no env switch to flip it.
 *   - TICK_IS_SELF_HEALING: ticks never overlap and never throw; the service logs failures.
 *   - TIMERS_UNREFD: neither timer keeps the process alive.
 *   - WINDOW_CHECK_GAUGES: in delete mode the job keeps a window-check walk across ticks
 *     (restarted at most once every 24 hours). Only on the tick that walk completes with every
 *     window counted does it set `poly_db_retention_eligible_over_7d{database}` (the count) and
 *     `poly_db_retention_walk_completed_seconds{database}` (the finish time). An incomplete walk,
 *     a failed unit and every dry-run tick leave both unchanged, so nothing exports 0 before the
 *     first complete walk. The `database` label is `current_database()`, read once, like the
 *     storage gauges (task.1791071055).
 *   - STORED_HOUR_CURSOR: the delete mode's per-account hour cursors persist in
 *     `poly_retention_hour_cursors` with each hour batch; the first tick after a restart or
 *     deploy reads them and resumes from the stored hour (bug.5125).
 * Side-effects: starts timers; Postgres DELETEs and hour-cursor upserts through the injected
 *   service database; sets two process-local gauges.
 * Links: task.1791071028, task.1791071055, story.5034, bug.5125,
 *   src/features/lineage-retention/position-gap-lineage-retention.ts,
 *   https://poly.cognidao.org/knowledge/poly-storage-retention
 * @internal
 */

import type { Database } from "@cogni/db-client";
import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	createLineageRetentionStore,
	type LineageRetentionResult,
	type LineageRetentionStore,
	newDryRunWalk,
	newSampleCursors,
	RETENTION_JOB_INTER_STATEMENT_PAUSE_MS,
	type RetentionMode,
	retentionErrorCode,
	runPositionGapLineageRetentionTick,
	WINDOW_WALK_BUDGET_MS,
	WINDOW_WALK_MAX_WINDOWS_PER_TICK,
} from "@/features/lineage-retention";
import { EVENT_NAMES } from "@/shared/observability/events";
import {
	polyDbRetentionEligibleOver7d,
	polyDbRetentionWalkCompletedSeconds,
} from "@/shared/observability/server/metrics";

export const LINEAGE_RETENTION_POLL_MS = 5 * 60 * 1000;
export const LINEAGE_RETENTION_FIRST_RUN_DELAY_MS = 3 * 60 * 1000;
/** TTL for caching a verified `missingIndexes() === []` result (bug.5382). */
export const LINEAGE_RETENTION_INDEX_CACHE_TTL_MS = 60 * 60 * 1000;

export type PositionGapLineageRetentionJobStopFn = () => void;

/**
 * Set the window-check gauges from a tick result. Returns false, and leaves both gauges as they
 * were, unless this delete tick completed the walk with every window counted.
 */
export function publishRetentionWindowCheck(
	result: Pick<
		LineageRetentionResult,
		"mode" | "windowWalk" | "windowWalkCompletedAtMs"
	>,
	database: string,
): boolean {
	const walk = result.windowWalk;
	if (
		result.mode !== "delete" ||
		result.windowWalkCompletedAtMs === null ||
		walk === null ||
		!walk.complete ||
		walk.failedUnits > 0
	) {
		return false;
	}
	polyDbRetentionEligibleOver7d.labels({ database }).set(walk.eligibleOver7d);
	polyDbRetentionWalkCompletedSeconds
		.labels({ database })
		.set(result.windowWalkCompletedAtMs / 1000);
	return true;
}

export interface PositionGapLineageRetentionJobDeps {
	db: Database;
	logger: LoggerPort;
	mode: RetentionMode;
	pollMs?: number;
	firstRunDelayMs?: number;
	/** Test seam: injectable store (defaults to `createLineageRetentionStore(deps.db)`). */
	store?: LineageRetentionStore;
	/** Test seam: clock function (defaults to `Date.now`). */
	now?: () => number;
	/** Test seam: cache TTL for verified empty `missingIndexes()` results. */
	indexCacheTtlMs?: number;
	/** Test seam: inter-statement pause in ms (defaults to 300 ms). */
	interStatementPauseMs?: number;
	/** Test seam: injectable sleep function for pacing. */
	sleep?: (ms: number) => Promise<void>;
}

export function startPositionGapLineageRetentionJob(
	deps: PositionGapLineageRetentionJobDeps,
): PositionGapLineageRetentionJobStopFn {
	const pollMs = deps.pollMs ?? LINEAGE_RETENTION_POLL_MS;
	const firstRunDelayMs =
		deps.firstRunDelayMs ?? LINEAGE_RETENTION_FIRST_RUN_DELAY_MS;
	const now = deps.now ?? Date.now;
	const indexCacheTtlMs =
		deps.indexCacheTtlMs ?? LINEAGE_RETENTION_INDEX_CACHE_TTL_MS;
	const interStatementPauseMs =
		deps.interStatementPauseMs ?? RETENTION_JOB_INTER_STATEMENT_PAUSE_MS;
	const log = deps.logger.child({
		component: "position-gap-lineage-retention-job",
	});
	const baseStore = deps.store ?? createLineageRetentionStore(deps.db);
	// Cache only verified empty `missingIndexes()` results for 1 h; invalidate on any error (bug.5382).
	let indexesVerifiedAtMs: number | null = null;
	const store: LineageRetentionStore = {
		...baseStore,
		async missingIndexes() {
			if (
				indexesVerifiedAtMs !== null &&
				now() - indexesVerifiedAtMs < indexCacheTtlMs
			) {
				return [];
			}
			const missing = await baseStore.missingIndexes();
			indexesVerifiedAtMs = missing.length === 0 ? now() : null;
			return missing;
		},
	};
	// The production dry run is a walk that resumes across ticks (bug.5103).
	const dryRunWalk = newDryRunWalk();
	// The delete mode's per-account hour cursors. The first tick reads them from
	// `poly_retention_hour_cursors`, so a restart resumes; each resets daily (bug.5125).
	const sampleCursors = newSampleCursors();
	// The delete mode's window-check walk; it restarts at most once a day (task.1791071055).
	const windowWalk = newDryRunWalk();
	// The gauges' `database` label, read on the first completed window check.
	let database: string | null = null;
	let running = false;
	let interval: ReturnType<typeof setInterval> | undefined;

	log.info(
		{
			mode: deps.mode,
			poll_ms: pollMs,
			first_run_delay_ms: firstRunDelayMs,
		},
		"position-gap lineage retention job starting",
	);

	async function tick(): Promise<void> {
		if (running) return;
		running = true;
		try {
			const result = await runPositionGapLineageRetentionTick({
				store,
				mode: deps.mode,
				dryRunWalk,
				sampleCursors,
				windowWalk,
				windowWalkMaxWindows: WINDOW_WALK_MAX_WINDOWS_PER_TICK,
				windowWalkBudgetMs: WINDOW_WALK_BUDGET_MS,
				interStatementPauseMs,
				now,
				...(deps.sleep ? { sleep: deps.sleep } : {}),
				logger: log,
			});
			if (
				result.failures > 0 ||
				(result.windowWalk?.failedUnits ?? 0) > 0 ||
				(result.dryRun?.failedUnits ?? 0) > 0
			) {
				indexesVerifiedAtMs = null;
			}
			if (result.windowWalkCompletedAtMs !== null) {
				try {
					database ??= await store.currentDatabase();
					publishRetentionWindowCheck(result, database);
				} catch (err: unknown) {
					indexesVerifiedAtMs = null;
					// The walk stays complete; its gauges wait for the next complete walk.
					log.warn(
						{
							event: EVENT_NAMES.POLY_DB_RETENTION_FAILED,
							phase: "window_check_gauges",
							code: retentionErrorCode(err),
						},
						"position-gap lineage retention could not set the window-check gauges",
					);
				}
			}
		} catch (err: unknown) {
			indexesVerifiedAtMs = null;
			// The service never throws; this guard keeps the timer alive regardless.
			log.warn(
				{
					event: EVENT_NAMES.POLY_DB_RETENTION_FAILED,
					code: err instanceof Error ? err.name : "unknown_error",
				},
				"position-gap lineage retention tick escaped",
			);
		} finally {
			running = false;
		}
	}

	const first = setTimeout(() => {
		void tick();
		interval = setInterval(() => {
			void tick();
		}, pollMs);
		interval.unref?.();
	}, firstRunDelayMs);
	first.unref?.();

	return function stop() {
		clearTimeout(first);
		if (interval) clearInterval(interval);
		log.info({}, "position-gap lineage retention job stopped");
	};
}
