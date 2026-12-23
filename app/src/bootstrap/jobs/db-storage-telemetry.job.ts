// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/db-storage-telemetry.job`
 * Purpose: Leader-only scheduler that samples Poly's own database size and largest relations every 10 minutes and publishes them as gauges
 *   (`poly_db_database_bytes`, `poly_db_relation_bytes`, `poly_db_relation_dead_tuples`, plus heap and TOAST vacuum evidence, bug.5113), so a growing table is visible long before `ENOSPC` (bug.5540).
 *   Each successful sample also sets `poly_db_storage_sampled_seconds` (its unix time), the freshness proof `poly.db-runway@1` checks (task.1791071052),
 *   and is persisted as one row of `poly_db_storage_samples`, the source of `poly.db-runway@2` (bug.5326).
 * Scope: Wiring + cadence only. The read-only catalog SQL, the shaping and the gauge publication live in `@/adapters/server/db/storage-telemetry`;
 *   the row insert and retention delete live in `@/adapters/server/db/storage-samples`.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started through the task.5016 jobs seam, so only the job-leader pod samples. During a blue/green overlap the old pod's elector
 *     stops this job on leadership loss; at most one pod samples at a time.
 *   - SERVICE_POOL_ONE_BRIEF_CONNECTION: one read-only catalog transaction on the service pool every 10 minutes, `statement_timeout` 5s, then one short
 *     write transaction (`statement_timeout` 2s: insert one sample row, delete rows older than 14 days). No tenant data is read or written.
 *   - PERSIST_FAILURE_NEVER_CRASHES: a failed persist (a new pod before its migration, a rolled-back database) logs `poly.db_storage.sample_persist_failed`
 *     (error code only) and the tick still logs the sample; the gauges are already published.
 *   - TICK_NO_OVERLAP: a sample still running when the next interval fires is skipped.
 *   - FAILURE_NEVER_CRASHES: a failed sample logs `poly.db_storage.sample_failed` (error code only, never a message) and the interval continues.
 *     It does not advance `poly_db_storage_sampled_seconds`, so a run of failures ages out as stale instead of reading as unchanged bytes.
 *   - UNREF_TIMERS: the first-sample timeout and the interval are unref'd; this job never keeps the process alive.
 * Side-effects: starts timers (unref'd); one catalog read transaction and one sample-row write transaction per tick; sets process-local gauges; logs.
 * Links: src/adapters/server/db/storage-telemetry.ts, src/adapters/server/db/storage-samples.ts, https://poly.cognidao.org/knowledge/poly-storage-retention, work/items/task.1791071027
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { persistStorageSample } from "@/adapters/server/db/storage-samples";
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
			// One instant for the gauges and the persisted row.
			const sampledAtMs = Date.now();
			publishStorageGauges(sample, sampledAtMs);
			// bug.5326: the runway metric reads this row, not the gauges. Its failure never fails the sample.
			let persisted = false;
			try {
				await persistStorageSample(deps.db, sample, sampledAtMs);
				persisted = true;
			} catch (persistErr: unknown) {
				const persistFields = failureFields(persistErr);
				log.warn(
					{
						event: EVENT_NAMES.POLY_DB_STORAGE_SAMPLE_PERSIST_FAILED,
						error_code: persistFields.errorCode ?? persistFields.errorName,
						duration_ms: Date.now() - startedAt,
					},
					"db storage sample persist failed; gauges and logs continue",
				);
			}
			log.info(
				{
					event: EVENT_NAMES.POLY_DB_STORAGE_SAMPLED,
					database_bytes: sample.databaseBytes,
					persisted,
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
