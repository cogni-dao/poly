// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/projection-plan-sampler.job`
 * Purpose: Leader-only scheduler for the production plan sampler (task.1791071032). It logs `EXPLAIN (ANALYZE, BUFFERS)` summaries of the
 *   portfolio snapshot's three heaviest statements, so the fix for a slow dashboard is chosen from production plans, not from guesses.
 * Scope: Wiring and cadence only. The statements and the plan shaping live in `@/features/wallet-analysis/server/projection-plan-sampler`.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started through the task.5016 jobs seam, so only the job-leader pod samples.
 *   - SERVICE_POOL_ONE_BRIEF_CONNECTION: one read-only transaction on the service pool: an account lookup and three EXPLAIN ANALYZE statements, each with a 20 s timeout (80 s worst case), once when a pod becomes the job leader and then every 6 hours.
 *   - TICK_NO_OVERLAP: a run still in flight when the next interval fires is skipped.
 *   - FAILURE_NEVER_CRASHES: a failed run logs `poly.projection_plan.sample_failed` (error code only) and the interval continues.
 *   - UNREF_TIMERS: the first-run timeout and the interval are unref'd.
 * Side-effects: timers (unref'd); one read-only transaction per run; logs.
 * Links: https://poly.cognidao.org/knowledge/poly-position-label-reads
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	type PlanDb,
	type PlanSummary,
	sampleProjectionPlans,
} from "@/features/wallet-analysis/server/projection-plan-sampler";
import { failureFields } from "@/shared/observability/db-error-fields";
import { EVENT_NAMES } from "@/shared/observability/events";

export const PLAN_SAMPLE_POLL_MS = 6 * 60 * 60 * 1000;
export const PLAN_SAMPLE_FIRST_DELAY_MS = 2 * 60 * 1000;

export interface ProjectionPlanSamplerDeps {
	/** Service-pool Drizzle db. */
	db: PlanDb;
	logger: LoggerPort;
	/** Test seam. */
	sample?: (db: PlanDb) => Promise<PlanSummary[] | null>;
	pollMs?: number;
	firstDelayMs?: number;
}

export function startProjectionPlanSamplerJob(
	deps: ProjectionPlanSamplerDeps,
): () => void {
	const pollMs = deps.pollMs ?? PLAN_SAMPLE_POLL_MS;
	const firstDelayMs = deps.firstDelayMs ?? PLAN_SAMPLE_FIRST_DELAY_MS;
	const sample = deps.sample ?? sampleProjectionPlans;
	const log = deps.logger.child({ component: "projection-plan-sampler-job" });
	let running = false;
	let stopped = false;

	async function tick(): Promise<void> {
		if (stopped || running) return;
		running = true;
		const startedAt = Date.now();
		try {
			const plans = await sample(deps.db);
			log.info(
				{
					event: EVENT_NAMES.POLY_PROJECTION_PLAN_SAMPLED,
					plans,
					duration_ms: Date.now() - startedAt,
				},
				plans ? "projection plans sampled" : "no account to sample",
			);
		} catch (err: unknown) {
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
