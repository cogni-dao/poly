// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/decisions-retention-report.job`
 * Purpose: Leader-only hourly dry run for `poly_copy_trade_decisions` retention (task.1791071201): logs the last 24 hours by algorithm and outcome with
 *   stored bytes, and the maker `skipped` rows a delete would remove, so the human and the Outcome read real numbers before anything is deleted.
 * Scope: Wiring + cadence only. The SQL and shaping live in `@/adapters/server/db/decisions-retention-report`. It deletes nothing.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started through the task.5016 jobs seam, so only the job-leader pod reports.
 *   - HOURLY_NOT_PER_TICK: one bounded read-only transaction per hour on the service pool (a one-connection pool on candidate-a and preview,
 *     poly-runtime-budgets), `statement_timeout` 5s.
 *   - TICK_NO_OVERLAP: a report still running when the next interval fires is skipped.
 *   - FAILURE_NEVER_CRASHES: a failed report logs `poly.db_retention.failed` (error code only) and the interval continues.
 *   - UNREF_TIMERS: neither timer keeps the process alive.
 * Side-effects: starts timers (unref'd); one read-only transaction per tick; logs.
 * Links: src/adapters/server/db/decisions-retention-report.ts, https://poly.cognidao.org/knowledge/poly-storage-retention, work/items/task.1791071201
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	type DecisionsReportDb,
	sampleDecisionsRetentionReport,
} from "@/adapters/server/db/decisions-retention-report";
import { failureFields } from "@/shared/observability/db-error-fields";
import { EVENT_NAMES } from "@/shared/observability/events";

/** Report cadence. */
export const DECISIONS_REPORT_POLL_MS = 60 * 60 * 1000;
/** First report after leadership, after boot pressure and the first lineage tick settle. */
export const DECISIONS_REPORT_FIRST_RUN_DELAY_MS = 6 * 60 * 1000;

export type DecisionsRetentionReportStopFn = () => void;

export interface DecisionsRetentionReportDeps {
	/** Service-pool Drizzle db. */
	db: DecisionsReportDb;
	logger: LoggerPort;
	/** `DEPLOY_ENVIRONMENT`; every value is a dry run today. */
	deployEnvironment: string | undefined;
	/** Test seam. */
	pollMs?: number;
	/** Test seam. */
	firstRunDelayMs?: number;
}

export function startDecisionsRetentionReportJob(
	deps: DecisionsRetentionReportDeps,
): DecisionsRetentionReportStopFn {
	const pollMs = deps.pollMs ?? DECISIONS_REPORT_POLL_MS;
	const firstDelayMs =
		deps.firstRunDelayMs ?? DECISIONS_REPORT_FIRST_RUN_DELAY_MS;
	const log = deps.logger.child({
		component: "decisions-retention-report-job",
	});
	let running = false;
	let stopped = false;

	log.info(
		{ poll_ms: pollMs, first_run_delay_ms: firstDelayMs },
		"decisions retention report job starting",
	);

	async function tick(): Promise<void> {
		if (stopped || running) return;
		running = true;
		const startedAt = Date.now();
		try {
			const report = await sampleDecisionsRetentionReport(
				deps.db,
				deps.deployEnvironment,
			);
			if (!report.indexReady) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_DB_RETENTION_SKIPPED,
						index: "poly_copy_trade_decisions_maker_skipped_idx",
						duration_ms: Date.now() - startedAt,
					},
					"decisions retention report: the partial index is not ready, no eligible read",
				);
			}
			log.info(
				{
					event: EVENT_NAMES.POLY_DB_RETENTION_DECISIONS_REPORT,
					mode: report.mode,
					retention_days: report.retentionDays,
					composition_24h: report.composition24h,
					index_ready: report.indexReady,
					eligible: report.eligible,
					duration_ms: Date.now() - startedAt,
				},
				"decisions retention dry run",
			);
		} catch (err: unknown) {
			const fields = failureFields(err);
			log.warn(
				{
					event: EVENT_NAMES.POLY_DB_RETENTION_FAILED,
					phase: "decisions_report",
					code: fields.errorCode ?? fields.errorName,
					duration_ms: Date.now() - startedAt,
				},
				"decisions retention report failed; the next interval retries",
			);
		} finally {
			running = false;
		}
	}

	let interval: ReturnType<typeof setInterval> | undefined;
	const first = setTimeout(() => {
		void tick();
		interval = setInterval(() => {
			void tick();
		}, pollMs);
		interval.unref?.();
	}, firstDelayMs);
	first.unref?.();

	return function stop() {
		stopped = true;
		clearTimeout(first);
		if (interval) clearInterval(interval);
		log.info({}, "decisions retention report job stopped");
	};
}
