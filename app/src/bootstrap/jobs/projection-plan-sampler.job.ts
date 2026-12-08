// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/projection-plan-sampler.job`
 * Purpose: Leader-only scheduler for the production plan sampler (task.1791071032). Each run logs `EXPLAIN (ANALYZE, BUFFERS)` of ONE of the portfolio
 *   snapshot's three heaviest statements, in rotation, so the fix for a slow dashboard is chosen from production plans, not from guesses.
 * Scope: Wiring and cadence only. The statements and the plan shaping live in `@/features/wallet-analysis/server/projection-plan-sampler`.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started through the task.5016 jobs seam, so only the job-leader pod samples.
 *   - ONE_PLAN_PER_RUN: each run explains one statement in one read-only service-pool transaction (10 s timeout per statement, 30 s worst case).
 *     A pod that becomes the job leader runs after 2 minutes and then every 2 hours, so the three statements cycle in 6 hours.
 *   - SKIP_RULES: a run does nothing, and logs `poly.projection_plan.skipped` with its reason, when the database is over `DB_SIZE_GUARD_BYTES` (or its size cannot be read),
 *     when no account or wallet qualifies, or when the previous run failed or timed out.
 *   - POOL_STALL_AND_OVERLAP: on a lane without injected pool limits the service pool has one connection, so a run can delay other service work
 *     by up to 30 s. Only the job leader runs it, so a blue/green overlap adds no second run.
 *   - TICK_NO_OVERLAP: a run still in flight when the next interval fires is skipped.
 *   - FAILURE_NEVER_CRASHES: a failed run logs `poly.projection_plan.sample_failed` (error code only) and the interval continues.
 *   - UNREF_TIMERS: the first-run timeout and the interval are unref'd.
 * Side-effects: timers (unref'd); one read-only transaction per run; logs.
 * Links: https://poly.cognidao.org/knowledge/poly-position-label-reads
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	PLAN_STATEMENTS,
	type PlanDb,
	type PlanRun,
	type PlanStatement,
	sampleProjectionPlan,
} from "@/features/wallet-analysis/server/projection-plan-sampler";
import { failureFields } from "@/shared/observability/db-error-fields";
import { EVENT_NAMES } from "@/shared/observability/events";

export const PLAN_SAMPLE_POLL_MS = 2 * 60 * 60 * 1000;
export const PLAN_SAMPLE_FIRST_DELAY_MS = 2 * 60 * 1000;

export interface ProjectionPlanSamplerDeps {
	/** Service-pool Drizzle db. */
	db: PlanDb;
	logger: LoggerPort;
	/** Test seam. */
	sample?: (db: PlanDb, statement: PlanStatement) => Promise<PlanRun>;
	pollMs?: number;
	firstDelayMs?: number;
	/** Test seam. Default: a random index, so frequent leader starts do not always run the same statement. */
	startIndex?: number;
}

export function startProjectionPlanSamplerJob(
	deps: ProjectionPlanSamplerDeps,
): () => void {
	const pollMs = deps.pollMs ?? PLAN_SAMPLE_POLL_MS;
	const firstDelayMs = deps.firstDelayMs ?? PLAN_SAMPLE_FIRST_DELAY_MS;
	const sample = deps.sample ?? sampleProjectionPlan;
	const log = deps.logger.child({ component: "projection-plan-sampler-job" });
	let running = false;
	let stopped = false;
	let next =
		deps.startIndex ?? Math.floor(Math.random() * PLAN_STATEMENTS.length);
	let previousFailed = false;

	async function tick(): Promise<void> {
		if (stopped || running) return;
		running = true;
		const startedAt = Date.now();
		try {
			if (previousFailed) {
				previousFailed = false;
				log.info(
					{
						event: EVENT_NAMES.POLY_PROJECTION_PLAN_SKIPPED,
						reason: "previous_failure",
					},
					"projection plan run skipped",
				);
				return;
			}
			const statement = PLAN_STATEMENTS[next % PLAN_STATEMENTS.length];
			if (!statement) return;
			next += 1;
			const run = await sample(deps.db, statement);
			if (run.kind === "skipped") {
				log.info(
					{
						event: EVENT_NAMES.POLY_PROJECTION_PLAN_SKIPPED,
						statement,
						reason: run.reason,
					},
					"projection plan run skipped",
				);
				return;
			}
			log.info(
				{
					event: EVENT_NAMES.POLY_PROJECTION_PLAN_SAMPLED,
					statement,
					plan: run.plan,
					duration_ms: Date.now() - startedAt,
				},
				"projection plan sampled",
			);
		} catch (err: unknown) {
			previousFailed = true;
			const fields = failureFields(err);
			log.warn(
				{
					event: EVENT_NAMES.POLY_PROJECTION_PLAN_SAMPLE_FAILED,
					error_code: fields.errorCode ?? fields.errorName,
					duration_ms: Date.now() - startedAt,
				},
				"projection plan sample failed",
			);
		} finally {
			running = false;
		}
	}

	const first = setTimeout(() => void tick(), firstDelayMs);
	first.unref?.();
	const handle = setInterval(() => void tick(), pollMs);
	handle.unref?.();
	return function stop() {
		stopped = true;
		clearTimeout(first);
		clearInterval(handle);
	};
}
