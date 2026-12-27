// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/backtest-reconciler.job`
 * Purpose: Lightweight leader-only job that closes unpolled finished backtest runs in
 *   `poly_backtest_runs`, runs a one-time boot seed from `listRuns(50)` when this
 *   environment has zero rows, and prunes rows older than 90 days in bounded batches
 *   (task.1791071317).
 * Scope: Wiring and cadence only. `adapters/server/db/backtest-runs.ts` owns SQL;
 *   `SandboxBacktestCapability` owns execd HTTP calls.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started only on the job-leader pod; stops on leadership loss.
 *   - ONE_RUNNING_POLL_PER_TICK: reconciles at most 1 `running` row per 5-minute tick
 *     (matches `MAX_ONE_ACTIVE_RUN`), never N+1 storms.
 *   - NON_FATAL_BOOT_SEED: missing sandbox config or execd error logs and retries next
 *     tick instead of crashing the leader.
 *   - UNREF_TIMERS: first delay and interval are unref'd.
 * Side-effects: periodic execd polls when running rows exist or env table is empty;
 *   bounded service-pool upserts and retention deletes.
 * Links: src/adapters/server/db/backtest-runs.ts, src/bootstrap/backtest-runtime.ts,
 *   work/items/task.1791071317
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { Sql } from "postgres";
import {
	BACKTEST_CALIBRATION_RETENTION_DAYS,
	pruneBacktestCalibrations,
} from "@/adapters/server/db/backtest-calibrations";
import {
	BACKTEST_RUN_RETENTION_DAYS,
	buildBacktestRunRowFromStatus,
	hasBacktestRunForEnv,
	listRunningBacktestRunIds,
	markBacktestRunLost,
	pruneBacktestRuns,
	upsertBacktestRun,
} from "@/adapters/server/db/backtest-runs";
import type { SandboxBacktestCapability } from "@/bootstrap/capabilities/sandbox-backtest";
import { failureFields } from "@/shared/observability/db-error-fields";
import { EVENT_NAMES } from "@/shared/observability/events";

export const BACKTEST_RECONCILE_POLL_MS = 5 * 60 * 1000;
export const BACKTEST_RECONCILE_FIRST_DELAY_MS = 45 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BacktestReconcilerDeps {
	readonly sql: Sql;
	readonly environment: string;
	readonly capability: () => SandboxBacktestCapability | null;
	/** True when `capability().getRunStatus` already persists terminal runs via a recorder. */
	readonly capabilityPersistsStatus?: boolean;
	readonly logger: LoggerPort;
	readonly pollMs?: number;
	readonly firstDelayMs?: number;
}

export function startBacktestReconcilerJob(
	deps: BacktestReconcilerDeps,
): () => void {
	const pollMs = deps.pollMs ?? BACKTEST_RECONCILE_POLL_MS;
	const firstDelayMs = deps.firstDelayMs ?? BACKTEST_RECONCILE_FIRST_DELAY_MS;
	const log = deps.logger.child({ component: "backtest-reconciler-job" });
	let running = false;
	let stopped = false;
	let seeded = false;
	const seededIds = new Set<string>();

	async function tick(): Promise<void> {
		if (stopped || running) return;
		running = true;
		try {
			const cap = deps.capability();
			if (cap) {
				try {
					if (!seeded) {
						const hasAny = await hasBacktestRunForEnv(
							deps.sql,
							deps.environment,
						);
						if (hasAny && seededIds.size === 0) {
							seeded = true;
						} else {
							const listed = await cap.listRuns(50);
							if (listed.ok) {
								let allSucceeded = true;
								for (const item of listed.data.runs) {
									if (stopped) return;
									if (seededIds.has(item.runId)) continue;
									const status = await cap.getRunStatus(item.runId, {
										includeMarkets: false,
										includeFills: false,
									});
									if (status.ok) {
										if (
											!deps.capabilityPersistsStatus ||
											status.data.status === "running"
										) {
											await upsertBacktestRun(
												deps.sql,
												buildBacktestRunRowFromStatus({
													environment: deps.environment,
													status: status.data,
												}),
											);
										}
										seededIds.add(item.runId);
									} else if (status.error === "not_found") {
										seededIds.add(item.runId);
									} else {
										allSucceeded = false;
									}
								}
								if (allSucceeded) seeded = true;
							}
						}
					}

					const runningIds = await listRunningBacktestRunIds(
						deps.sql,
						deps.environment,
						1,
					);
					const nextRunId = runningIds[0];
					if (nextRunId && !stopped) {
						const status = await cap.getRunStatus(nextRunId, {
							includeMarkets: false,
							includeFills: false,
						});
						if (status.ok && status.data.status !== "running") {
							if (!deps.capabilityPersistsStatus) {
								await upsertBacktestRun(
									deps.sql,
									buildBacktestRunRowFromStatus({
										environment: deps.environment,
										status: status.data,
									}),
								);
							}
						} else if (!status.ok && status.error === "not_found") {
							await markBacktestRunLost(deps.sql, {
								environment: deps.environment,
								runId: nextRunId,
							});
						}
					}

					const cutoffIso = new Date(
						Date.now() - BACKTEST_RUN_RETENTION_DAYS * DAY_MS,
					).toISOString();
					await pruneBacktestRuns(deps.sql, cutoffIso);
				} catch (err: unknown) {
					const fields = failureFields(err);
					log.warn(
						{
							event: EVENT_NAMES.POLY_BACKTEST_PERSIST_FAILED,
							error_code: fields.errorCode ?? fields.errorName,
						},
						"backtest reconciler tick failed; will retry",
					);
				}
			}

			if (!stopped) {
				try {
					const calCutoffIso = new Date(
						Date.now() - BACKTEST_CALIBRATION_RETENTION_DAYS * DAY_MS,
					).toISOString();
					const pruned = await pruneBacktestCalibrations(
						deps.sql,
						calCutoffIso,
					);
					if (pruned > 0) {
						log.info(
							{
								event: "poly.backtest_calibrations.pruned",
								deleted: pruned,
								cutoffIso: calCutoffIso,
							},
							"pruned expired backtest calibration rows",
						);
					}
				} catch (err: unknown) {
					const fields = failureFields(err);
					log.warn(
						{
							event: EVENT_NAMES.POLY_BACKTEST_PERSIST_FAILED,
							error_code: fields.errorCode ?? fields.errorName,
							table: "poly_backtest_calibrations",
						},
						"backtest calibration retention prune failed; will retry",
					);
				}
			}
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
	};
}
