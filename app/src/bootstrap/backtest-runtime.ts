// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/backtest-runtime`
 * Purpose: Process-wide singleton composition for hosted sandbox backtest and research
 *   execution plus durable `poly_backtest_runs` (task.1791071317) and `poly_research_runs`
 *   (task.1791071447) recording.
 * Scope: Wires `createSandboxBacktestCapability` and `createSandboxResearchCapability`
 *   to `getServiceDb().$client` via `processSingleton` so concurrent Next.js bundle graphs
 *   share launch locks and recorders. Keeps `drizzle.service-client` out of route handlers.
 * Invariants:
 *   - ONE_PER_PROCESS: held via `processSingleton("poly.sandbox-backtest", ...)` and
 *     `processSingleton("poly.sandbox-research", ...)`.
 *   - FAIL_SOFT_RECORDER: persistence errors log `poly.backtest.persist_failed` or
 *     `poly.research.persist_failed` and never fail backtest/research HTTP endpoints.
 *   - SERVICE_POOL_ONLY: `poly_backtest_runs` and `poly_research_runs` are RLS-forced service-only.
 * Side-effects: lazy service DB access on record; singleton registry entry.
 * Links: src/adapters/server/db/backtest-runs.ts, src/adapters/server/db/research-runs.ts,
 *   src/bootstrap/capabilities/sandbox-backtest.ts, src/bootstrap/capabilities/sandbox-research.ts,
 *   work/items/task.1791071317, work/items/task.1791071447
 * @public
 */

import {
	buildBacktestRunRowFromStart,
	buildBacktestRunRowFromStatus,
	getPersistedBacktestRun,
	listPersistedBacktestRuns,
	markBacktestRunStopped,
	type PersistedBacktestRunRow,
	upsertBacktestRun,
} from "@/adapters/server/db/backtest-runs";
import { getServiceDb } from "@/adapters/server/db/drizzle.service-client";
import {
	buildResearchRunRowFromStart,
	buildResearchRunRowFromStatus,
	getPersistedResearchRun,
	listPersistedResearchRuns,
	markResearchRunStopped,
	type PersistedResearchRunRow,
	type ResearchRunGetOptions,
	type ResearchRunListFilters,
	upsertResearchRun,
} from "@/adapters/server/db/research-runs";
import {
	type BacktestRunRecorder,
	createSandboxBacktestCapability,
	type SandboxBacktestCapability,
} from "@/bootstrap/capabilities/sandbox-backtest";
import {
	createSandboxResearchCapability,
	type ResearchRunRecorder,
	type SandboxResearchCapability,
} from "@/bootstrap/capabilities/sandbox-research";
import { resolveSandboxWorkspaceOrigin } from "@/bootstrap/capabilities/sandbox-workspace";
import { getNodeName } from "@/shared/config";
import { serverEnv } from "@/shared/env/server-env";
import { processSingleton } from "@/shared/util/process-singleton";

const SINGLETON_KEY = "poly.sandbox-backtest";
const RESEARCH_SINGLETON_KEY = "poly.sandbox-research";

export function createServiceBacktestRunRecorder(
	environment: string,
): BacktestRunRecorder {
	return {
		async onStart({ input, response }) {
			const row = buildBacktestRunRowFromStart({
				environment,
				input,
				response,
			});
			await upsertBacktestRun(getServiceDb().$client, row);
		},
		async onStatus({ status }) {
			const row = buildBacktestRunRowFromStatus({ environment, status });
			await upsertBacktestRun(getServiceDb().$client, row);
		},
		async onStop({ runId }) {
			await markBacktestRunStopped(getServiceDb().$client, {
				environment,
				runId,
			});
		},
	};
}

/**
 * Return the process-wide `SandboxBacktestCapability` (or null when sandbox env is absent).
 * Only caches non-null instances so tests or late env setup are not frozen at null.
 */
export function getSharedSandboxBacktestCapability(): SandboxBacktestCapability | null {
	const env = serverEnv();
	if (!env.SANDBOX_EXECD_TOKEN) return null;
	if (!resolveSandboxWorkspaceOrigin(env, getNodeName())) return null;
	return processSingleton(SINGLETON_KEY, () =>
		createSandboxBacktestCapability(env, {
			recorder: createServiceBacktestRunRecorder(
				env.DEPLOY_ENVIRONMENT ?? "unknown",
			),
		}),
	);
}

/** Read up to `limit` newest persisted backtest run summaries for this environment. */
export async function listPersistedBacktestRunsForEnv(
	limit: number,
): Promise<PersistedBacktestRunRow[]> {
	const environment = serverEnv().DEPLOY_ENVIRONMENT ?? "unknown";
	return listPersistedBacktestRuns(getServiceDb().$client, {
		environment,
		limit,
	});
}

/** Read one persisted backtest run summary (fallback for evicted sandbox dirs). */
export async function getPersistedBacktestRunForEnv(
	runId: string,
): Promise<PersistedBacktestRunRow | null> {
	const environment = serverEnv().DEPLOY_ENVIRONMENT ?? "unknown";
	return getPersistedBacktestRun(getServiceDb().$client, {
		environment,
		runId,
	});
}

export function createServiceResearchRunRecorder(
	environment: string,
): ResearchRunRecorder {
	return {
		async onStart({ input, response }) {
			const row = buildResearchRunRowFromStart({
				environment,
				input,
				response,
			});
			await upsertResearchRun(getServiceDb().$client, row);
		},
		async onStatus({ status }) {
			const row = buildResearchRunRowFromStatus({ environment, status });
			await upsertResearchRun(getServiceDb().$client, row);
		},
		async onStop({ runId }) {
			await markResearchRunStopped(getServiceDb().$client, {
				environment,
				runId,
			});
		},
	};
}

/**
 * Return the process-wide `SandboxResearchCapability` (or null when sandbox env is absent).
 * Only caches non-null instances so tests or late env setup are not frozen at null.
 */
export function getSharedSandboxResearchCapability(): SandboxResearchCapability | null {
	const env = serverEnv();
	if (!env.SANDBOX_EXECD_TOKEN) return null;
	if (!resolveSandboxWorkspaceOrigin(env, getNodeName())) return null;
	return processSingleton(RESEARCH_SINGLETON_KEY, () =>
		createSandboxResearchCapability(env, {
			recorder: createServiceResearchRunRecorder(
				env.DEPLOY_ENVIRONMENT ?? "unknown",
			),
		}),
	);
}

/** Read up to `limit` newest persisted research runs for this environment (metadata + summary). */
export async function listPersistedResearchRunsForEnv(
	filters: Omit<ResearchRunListFilters, "environment">,
): Promise<PersistedResearchRunRow[]> {
	const environment = serverEnv().DEPLOY_ENVIRONMENT ?? "unknown";
	return listPersistedResearchRuns(getServiceDb().$client, {
		...filters,
		environment,
	});
}

/** Read one persisted research run (full, metadata-only, or SQL `#>` projection). */
export async function getPersistedResearchRunForEnv(
	runId: string,
	opts?: Omit<ResearchRunGetOptions, "environment" | "runId">,
): Promise<PersistedResearchRunRow | null> {
	const environment = serverEnv().DEPLOY_ENVIRONMENT ?? "unknown";
	return getPersistedResearchRun(getServiceDb().$client, {
		environment,
		runId,
		...(opts ?? {}),
	});
}
