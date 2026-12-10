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
 *   - BACKLOG_AGE_GAUGE: after a delete tick that deleted a snapshot, sets
 *     `poly_db_retention_oldest_deleted_hour_seconds{database}` to now minus the start of the oldest
 *     UTC hour it deleted from (task.1791071055). A tick that deleted no snapshot, and every dry-run
 *     tick, leaves the gauge unchanged, so a pod that never deleted exports no series. The
 *     `database` label is `current_database()`, read once, like the storage gauges.
 * Side-effects: starts timers; Postgres DELETEs through the injected service database; sets one
 *   process-local gauge.
 * Links: task.1791071028, task.1791071055, story.5034,
 *   src/features/copy-trade/position-gap-lineage-retention.ts,
 *   https://poly.cognidao.org/knowledge/poly-storage-retention
 * @internal
 */

import type { Database } from "@cogni/db-client";
import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	createLineageRetentionStore,
	type LineageRetentionResult,
	newDryRunWalk,
	newSampleCursors,
	type RetentionMode,
	retentionErrorCode,
	runPositionGapLineageRetentionTick,
} from "@/features/copy-trade/position-gap-lineage-retention";
import { EVENT_NAMES } from "@/shared/observability/events";
import { polyDbRetentionOldestDeletedHourSeconds } from "@/shared/observability/server/metrics";

export const LINEAGE_RETENTION_POLL_MS = 5 * 60 * 1000;
export const LINEAGE_RETENTION_FIRST_RUN_DELAY_MS = 3 * 60 * 1000;

export type PositionGapLineageRetentionJobStopFn = () => void;

/**
 * Set the backlog-age gauge from a tick result: seconds from the oldest deleted hour's start to
 * `nowMs`. Returns false, and leaves the gauge as it was, for a dry run or a tick that deleted no
 * snapshot.
 */
export function publishRetentionBacklogAge(
	result: Pick<LineageRetentionResult, "mode" | "oldestDeletedHourStartMs">,
	database: string,
	nowMs: number,
): boolean {
	if (result.mode !== "delete" || result.oldestDeletedHourStartMs === null) {
		return false;
	}
	polyDbRetentionOldestDeletedHourSeconds
		.labels({ database })
		.set(Math.max(0, nowMs - result.oldestDeletedHourStartMs) / 1000);
	return true;
}

export interface PositionGapLineageRetentionJobDeps {
	db: Database;
	logger: LoggerPort;
	mode: RetentionMode;
	pollMs?: number;
	firstRunDelayMs?: number;
}

export function startPositionGapLineageRetentionJob(
	deps: PositionGapLineageRetentionJobDeps,
): PositionGapLineageRetentionJobStopFn {
	const pollMs = deps.pollMs ?? LINEAGE_RETENTION_POLL_MS;
	const firstRunDelayMs =
		deps.firstRunDelayMs ?? LINEAGE_RETENTION_FIRST_RUN_DELAY_MS;
	const log = deps.logger.child({
		component: "position-gap-lineage-retention-job",
	});
	const store = createLineageRetentionStore(deps.db);
	// The production dry run is a walk that resumes across ticks (bug.5103).
	const dryRunWalk = newDryRunWalk();
	// The delete mode's per-account hour cursors; they reset daily and at restart (task.1791071033).
	const sampleCursors = newSampleCursors(Date.now());
	// The gauge's `database` label, read on the first tick that has a value to set.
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
				logger: log,
			});
			if (
				result.mode === "delete" &&
				result.oldestDeletedHourStartMs !== null
			) {
				try {
					database ??= await store.currentDatabase();
					publishRetentionBacklogAge(result, database, Date.now());
				} catch (err: unknown) {
					// The deletes stand; only this tick's gauge update is lost.
					log.warn(
						{
							event: EVENT_NAMES.POLY_DB_RETENTION_FAILED,
							code: retentionErrorCode(err),
							phase: "backlog_age_gauge",
						},
						"position-gap lineage retention could not set the backlog-age gauge",
					);
				}
			}
		} catch (err: unknown) {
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
