// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/db-storage-telemetry.job`
 * Purpose: Leader-only scheduler that samples Poly's own database size and largest relations every 10 minutes and publishes them as gauges
 *   (`poly_db_database_bytes`, `poly_db_relation_bytes`, `poly_db_relation_dead_tuples`), so a growing table is visible long before `ENOSPC` (bug.5540).
 * Scope: Wiring + cadence only. It also runs the injected one-shot label-key census (task.1791071032), which samples about 0.1 percent of three
 *   saved-payload tables and logs key counts only. The catalog SQL, the shaping and the gauge publication live in `@/adapters/server/db/storage-telemetry`.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started through the task.5016 jobs seam, so only the job-leader pod samples. During a blue/green overlap the old pod's elector
 *     stops this job on leadership loss; at most one pod samples at a time.
 *   - SERVICE_POOL_ONE_BRIEF_CONNECTION: one read-only catalog transaction on the service pool every 10 minutes, `statement_timeout` 5s. The gauge sample reads no tenant data; the census reads a page sample of three saved-payload tables and keeps key counts only.
 *   - TICK_NO_OVERLAP: a sample still running when the next interval fires is skipped.
 *   - FAILURE_NEVER_CRASHES: a failed sample logs `poly.db_storage.sample_failed` (error code only, never a message) and the interval continues.
 *   - UNREF_TIMERS: the first-sample timeout and the interval are unref'd; this job never keeps the process alive.
 * Side-effects: starts timers (unref'd); one catalog transaction per tick; sets process-local gauges; logs.
 * Links: src/adapters/server/db/storage-telemetry.ts, https://poly.cognidao.org/knowledge/poly-storage-retention, work/items/task.1791071027
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { LabelKeyCensusRow } from "@/adapters/server/db/label-key-census";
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
	/**
	 * Optional one-shot census of saved label keys (task.1791071032): sampled,
	 * 5 s timeout, key counts only. Runs once per leadership after the first
	 * catalog sample. Absent in tests that only cover the catalog sampler.
	 */
	labelKeyCensus?: (db: StorageDb) => Promise<LabelKeyCensusRow[]>;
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
	let censusDone = false;

	async function runCensusOnce(): Promise<void> {
		if (censusDone || !deps.labelKeyCensus) return;
		censusDone = true;
		const startedAt = Date.now();
		try {
			const rows = await deps.labelKeyCensus(deps.db);
			log.info(
				{
					event: EVENT_NAMES.POLY_DB_LABEL_KEY_CENSUS,
					rows,
					duration_ms: Date.now() - startedAt,
				},
				"label key census sampled",
			);
		} catch (err: unknown) {
			const fields = failureFields(err);
			log.warn(
				{
					event: EVENT_NAMES.POLY_DB_LABEL_KEY_CENSUS_FAILED,
					error_code: fields.errorCode ?? fields.errorName,
					duration_ms: Date.now() - startedAt,
				},
				"label key census failed",
			);
		}
	}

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
			publishStorageGauges(sample);
			log.info(
				{
					event: EVENT_NAMES.POLY_DB_STORAGE_SAMPLED,
					database_bytes: sample.databaseBytes,
					top_relations: topRelationsForLog(sample),
					duration_ms: Date.now() - startedAt,
				},
				"db storage sampled",
			);
			await runCensusOnce();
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
