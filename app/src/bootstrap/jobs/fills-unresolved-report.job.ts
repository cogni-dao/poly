// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/fills-unresolved-report.job`
 * Purpose: Leader-only hourly read-only report of the order reconciler's unresolved-orders read (task.1791071195 stage 1): logs the `poly_copy_trade_fills` status mix and
 *   statistics, the plan of the exact reconciler statement, and the count of rows matching the exact unresolved predicate, one code per step, so the preview readout can
 *   name why the statement takes 6-7 s or times out.
 * Scope: Wiring + cadence only. The SQL and shaping live in `@/adapters/server/db/fills-unresolved-report`. It changes nothing and refuses nothing.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started through the task.5016 jobs seam, so only the job-leader pod reports.
 *   - FIRST_RUN_IN_A_PROOF_WINDOW: the first report runs 75 s after leadership (a 1-5 minute proof window), then hourly.
 *   - TICK_NO_OVERLAP: a report still running when the next interval fires is skipped.
 *   - FAILURE_NEVER_CRASHES: a failed step is a field of the report line (code only); the interval continues.
 *   - UNREF_TIMERS: neither timer keeps the process alive.
 * Side-effects: starts timers (unref'd); three read-only transactions per report on the service pool; logs.
 * Links: src/adapters/server/db/fills-unresolved-report.ts, https://poly.cognidao.org/knowledge/poly-runtime-budgets, work/items/task.1791071195
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	type FillsReportDb,
	sampleFillsUnresolvedReport,
} from "@/adapters/server/db/fills-unresolved-report";
import { failureFields } from "@/shared/observability/db-error-fields";
import { EVENT_NAMES } from "@/shared/observability/events";

/** Report cadence. */
export const FILLS_REPORT_POLL_MS = 60 * 60 * 1000;
/** First report after leadership: inside a 1-5 minute proof window. */
export const FILLS_REPORT_FIRST_RUN_DELAY_MS = 75 * 1000;

export type FillsUnresolvedReportStopFn = () => void;

export interface FillsUnresolvedReportDeps {
	/** Service-pool Drizzle db, wrapped for the report. */
	db: FillsReportDb;
	logger: LoggerPort;
	/** `DEPLOY_ENVIRONMENT`, tagged on every line. */
	deployEnvironment: string | undefined;
	/** Test seam. */
	pollMs?: number;
	/** Test seam. */
	firstRunDelayMs?: number;
}

export function startFillsUnresolvedReportJob(
	deps: FillsUnresolvedReportDeps,
): FillsUnresolvedReportStopFn {
	const pollMs = deps.pollMs ?? FILLS_REPORT_POLL_MS;
	const firstDelayMs = deps.firstRunDelayMs ?? FILLS_REPORT_FIRST_RUN_DELAY_MS;
	const log = deps.logger.child({
		component: "fills-unresolved-report-job",
		deploy_environment: deps.deployEnvironment ?? "unknown",
	});
	let running = false;
	let stopped = false;

	log.info(
		{ poll_ms: pollMs, first_run_delay_ms: firstDelayMs },
		"fills unresolved report job starting",
	);

	async function tick(): Promise<void> {
		if (stopped || running) return;
		running = true;
		const startedAt = Date.now();
		try {
			const report = await sampleFillsUnresolvedReport(deps.db);
			log.info(
				{
					event: EVENT_NAMES.POLY_FILLS_UNRESOLVED_REPORT,
					facts: report.facts,
					plan: report.plan,
					count: report.count,
					unidentified: report.unidentified,
					error_groups: report.errorGroups,
					duration_ms: Date.now() - startedAt,
				},
				"fills unresolved report",
			);
		} catch (err: unknown) {
			const fields = failureFields(err);
			log.warn(
				{
					event: EVENT_NAMES.POLY_FILLS_UNRESOLVED_REPORT,
					sqlstate: fields.causeCode ?? fields.errorCode ?? "unknown",
					errorName: fields.errorName,
					duration_ms: Date.now() - startedAt,
				},
				"fills unresolved report failed; the next interval retries",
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
		log.info({}, "fills unresolved report job stopped");
	};
}
