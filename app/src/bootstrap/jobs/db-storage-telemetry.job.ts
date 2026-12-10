// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/db-storage-telemetry.job`
 * Purpose: Leader-only scheduler that samples Poly's own database size and largest relations every 10 minutes and publishes them as gauges
 *   (`poly_db_database_bytes`, `poly_db_relation_bytes`, `poly_db_relation_dead_tuples`, plus heap and TOAST vacuum evidence, bug.5113), so a growing table is visible long before `ENOSPC` (bug.5540).
 *   Each successful sample also sets `poly_db_storage_sampled_seconds` (its unix time), the freshness proof `poly.db-runway@1` checks (task.1791071052).
 * Scope: Wiring + cadence only. The catalog SQL, the shaping and the gauge publication live in `@/adapters/server/db/storage-telemetry`.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started through the task.5016 jobs seam, so only the job-leader pod samples. During a blue/green overlap the old pod's elector
 *     stops this job on leadership loss; at most one pod samples at a time.
 *   - SERVICE_POOL_ONE_BRIEF_CONNECTION: one read-only catalog transaction on the service pool every 10 minutes, `statement_timeout` 5s. No tenant data is read.
 *   - TICK_NO_OVERLAP: a sample still running when the next interval fires is skipped.
 *   - FAILURE_NEVER_CRASHES: a failed sample logs `poly.db_storage.sample_failed` (error code only, never a message) and the interval continues.
 *     It does not advance `poly_db_storage_sampled_seconds`, so a run of failures ages out as stale instead of reading as unchanged bytes.
 *   - UNREF_TIMERS: the first-sample timeout and the interval are unref'd; this job never keeps the process alive.
 * Side-effects: starts timers (unref'd); one catalog transaction per tick; sets process-local gauges; logs.
 * Links: src/adapters/server/db/storage-telemetry.ts, https://poly.cognidao.org/knowledge/poly-storage-retention, work/items/task.1791071027
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	publishStorageGauges,
	type StorageDb,
	sampleDatabaseStorage,
	topRelationsForLog,
} from "@/adapters/server/db/storage-telemetry";
import { failureFields } from "@/shared/observability/db-error-fields";
import { EVENT_NAMES } from "@/shared/observability/events";

/** Sample cadence. */
export const DB_STORAGE_POLL_MS = 10 * 60 * 1000;
/** First sample shortly after leadership, after boot pressure settles. */
export const DB_STORAGE_FIRST_SAMPLE_DELAY_MS = 30 * 1000;

export type DbStorageTelemetryStopFn = () => void;

export interface DbStorageTelemetryDeps {
	/** Service-pool Drizzle db (node-postgres or postgres-js). */
	db: StorageDb;
	logger: LoggerPort;
	/** Test seam. */
	pollMs?: number;
	/** Test seam. */
	firstSampleDelayMs?: number;
}

export function startDbStorageTelemetryJob(
	deps: DbStorageTelemetryDeps,
): DbStorageTelemetryStopFn {
	const pollMs = deps.pollMs ?? DB_STORAGE_POLL_MS;
	const firstDelayMs =
		deps.firstSampleDelayMs ?? DB_STORAGE_FIRST_SAMPLE_DELAY_MS;
	const log = deps.logger.child({ component: "db-storage-telemetry-job" });
	let running = false;
	let stopped = false;

	log.info(
		{
			event: "poly.db_storage.job_start",
			poll_ms: pollMs,
			first_sample_delay_ms: firstDelayMs,
		},
		"db storage telemetry job starting",
	);

	async function tick(): Promise<void> {
		if (stopped || running) return;
		running = true;
		const startedAt = Date.now();
		try {
			const sample = await sampleDatabaseStorage(deps.db);
			publishStorageGauges(sample, Date.now());
			log.info(
				{
					event: EVENT_NAMES.POLY_DB_STORAGE_SAMPLED,
					database_bytes: sample.databaseBytes,
					top_relations: topRelationsForLog(sample),
					duration_ms: Date.now() - startedAt,
				},
				"db storage sampled",
			);
		} catch (err: unknown) {
			const fields = failureFields(err);
			log.warn(
				{
					event: EVENT_NAMES.POLY_DB_STORAGE_SAMPLE_FAILED,
					error_code: fields.errorCode ?? fields.errorName,
					duration_ms: Date.now() - startedAt,
				},
				"db storage sample failed; gauges keep their last values",
			);
		} finally {
			running = false;
		}
	}

	const first = setTimeout(() => {
		void tick();
	}, firstDelayMs);
	first.unref?.();
	const handle = setInterval(() => {
		void tick();
	}, pollMs);
	handle.unref?.();

	return function stop() {
		stopped = true;
		clearTimeout(first);
		clearInterval(handle);
		log.info(
			{ event: "poly.db_storage.job_stop" },
			"db storage telemetry job stopped",
		);
	};
}
