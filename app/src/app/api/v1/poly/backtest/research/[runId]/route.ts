// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/research/[runId]`
 * Purpose: Poll status, `resultJson` (or `?fields=meta` / `?path=<dot.path>` projection),
 *   scrubbed `stdoutTail`/`stderrTail`, and optional `?include=output` for a hosted sandbox
 *   research script run (`GET`), falling back to 90-day `poly_research_runs` when evicted.
 * Scope: Thin HTTP adapter sharing `requireBacktestAccess` (`poly.backtest:run` or node admin).
 * Invariants: GRANT_OR_ADMIN_GATED, STRICT_RUN_ID, FAIL_CLOSED, EVICTED_FALLBACK.
 * Links: app/src/bootstrap/capabilities/sandbox-research.ts,
 *   app/src/adapters/server/db/research-runs.ts, work/items/task.1791071447
 * @public
 */

import { NextResponse } from "next/server";
import { requireBacktestAccess } from "@/app/api/v1/poly/backtest/_auth";
import {
	getPersistedResearchRunForEnv,
	getSharedSandboxResearchCapability,
} from "@/bootstrap/backtest-runtime";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestRunIdSchema,
	parseResearchReadQuery,
	projectResearchResultPath,
	ResearchStatusResponseSchema,
} from "@/features/backtest/research-contract";
import { failureFields } from "@/shared/observability/db-error-fields";
import { EVENT_NAMES } from "@/shared/observability/events";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const EVICTED_RESEARCH_NOTE =
	"Run directory was evicted from the 20-run sandbox disk cap; returning 90-day persisted record from poly_research_runs (raw logs are not stored).";

export const GET = wrapRouteHandlerWithLogging<{
	params: Promise<{ runId: string }>;
}>(
	{ routeId: "poly.backtest.research.status", auth: { mode: "none" } },
	async (ctx, request, _sessionUser, routeContext) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.research.status",
			"poly.backtest.research.status",
		);
		if (!access.ok) return access.response;

		const resolvedParams = await routeContext?.params;
		const runIdParsed = BacktestRunIdSchema.safeParse(resolvedParams?.runId);
		if (!runIdParsed.success) {
			return NextResponse.json(
				{ error: "invalid_run_id", message: "runId must be a UUID" },
				{ status: 400, headers: { "cache-control": "no-store" } },
			);
		}

		const queryParsed = parseResearchReadQuery(
			new URL(request.url).searchParams,
		);
		if (!queryParsed.ok) {
			return NextResponse.json(
				{ error: "invalid_request", message: queryParsed.message },
				{ status: 400, headers: { "cache-control": "no-store" } },
			);
		}
		const { includeOutput, fields, path, pathSegments } = queryParsed.query;

		const capability = getSharedSandboxResearchCapability();
		if (!capability) {
			return NextResponse.json(
				{
					error: "sandbox_unavailable",
					message: "SANDBOX_EXECD_TOKEN or sandbox origin is not configured",
				},
				{ status: 503, headers: { "cache-control": "no-store" } },
			);
		}

		const status = await capability.getRunStatus(runIdParsed.data, {
			includeOutput,
			...(fields === "meta" ? { includeResult: false } : {}),
		});
		if (!status.ok) {
			if (status.error === "not_found" || status.error === "result_pruned") {
				try {
					const persisted = await getPersistedResearchRunForEnv(
						runIdParsed.data,
						{ fields, pathSegments },
					);
					if (persisted) {
						return NextResponse.json(
							ResearchStatusResponseSchema.parse({
								runId: persisted.runId,
								status: persisted.status,
								phase:
									persisted.status === "done"
										? "evicted_persisted"
										: persisted.status,
								mode: persisted.mode,
								scriptPath: persisted.scriptPath,
								scriptSha256: persisted.scriptSha256,
								commitSha: persisted.commitSha,
								args: persisted.args,
								label: persisted.label,
								workItemId: persisted.workItemId,
								vertical: persisted.vertical,
								verdict: persisted.verdict,
								slot: null,
								startedAt: persisted.startedAt,
								updatedAt: persisted.updatedAt,
								finishedAt: persisted.completedAt,
								durationSeconds: persisted.durationSeconds,
								exitCode: persisted.exitCode,
								peakRssMb: persisted.peakRssMb,
								errorCode: persisted.errorCode,
								message: persisted.message,
								resultJson: fields === "meta" ? null : persisted.resultJson,
								summaryJson: persisted.summaryJson,
								...(persisted.resultBytes !== null
									? { resultBytes: persisted.resultBytes }
									: {}),
								resultTruncated: persisted.resultTruncated,
								persistedOnly: true,
								...(path !== null
									? {
											projectedPath: path,
											projectedFound: persisted.projectedFound === true,
										}
									: {}),
								stdoutTail: null,
								stderrTail: null,
								...(includeOutput ? { outputFull: null } : {}),
								note: EVICTED_RESEARCH_NOTE,
							}),
							{ status: 200, headers: { "cache-control": "no-store" } },
						);
					}
				} catch (err) {
					const fields = failureFields(err);
					ctx.log.warn(
						{
							event: EVENT_NAMES.POLY_RESEARCH_PERSIST_FAILED,
							stage: "evicted_read",
							runId: runIdParsed.data,
							error_code: fields.errorCode ?? fields.errorName,
						},
						"Persisted research lookup unavailable; falling back to sandbox 404",
					);
				}
			}
			return NextResponse.json(
				{ error: status.error, message: status.message },
				{ status: status.status, headers: { "cache-control": "no-store" } },
			);
		}

		let metaOverlay: Awaited<ReturnType<typeof getPersistedResearchRunForEnv>> =
			null;
		if (fields === "meta") {
			try {
				metaOverlay = await getPersistedResearchRunForEnv(runIdParsed.data, {
					fields: "meta",
				});
			} catch {
				metaOverlay = null;
			}
		}

		if (path !== null && pathSegments !== null) {
			const projected = projectResearchResultPath(
				status.data.resultJson,
				pathSegments,
			);
			return NextResponse.json(
				ResearchStatusResponseSchema.parse({
					...status.data,
					resultJson: projected.value,
					projectedPath: path,
					projectedFound: projected.found,
					persistedOnly: false,
				}),
				{ status: 200, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(
			ResearchStatusResponseSchema.parse({
				...status.data,
				...(metaOverlay
					? {
							workItemId: status.data.workItemId ?? metaOverlay.workItemId,
							vertical: status.data.vertical ?? metaOverlay.vertical,
							verdict: status.data.verdict ?? metaOverlay.verdict,
							summaryJson: metaOverlay.summaryJson,
						}
					: {}),
				...(fields === "meta" ? { resultJson: null } : {}),
				persistedOnly: false,
			}),
			{
				status: 200,
				headers: { "cache-control": "no-store" },
			},
		);
	},
);
