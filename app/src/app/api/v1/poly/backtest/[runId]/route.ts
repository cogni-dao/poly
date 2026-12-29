// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/[runId]`
 * Purpose: Poll status, resource peaks, parity summary, and scrubbed log tail for
 *   a hosted sandbox backtest run (`GET`).
 * Scope: Thin HTTP adapter. Authorized via `requireBacktestAccess` (`agentAuthority`: node
 *   admin session/bearer OR bearer agent holding live `poly.backtest:run` grant).
 * Invariants:
 *   - GRANT_OR_ADMIN_GATED: unauthorized -> 401, denied -> 403, authz outage -> 503.
 *   - STRICT_RUN_ID: rejects non-UUID runIds with 400 before touching execd.
 *   - FAIL_CLOSED: missing sandbox config returns 503; unknown run returns 404.
 * Links: app/src/bootstrap/capabilities/sandbox-backtest.ts
 * @public
 */

import { NextResponse } from "next/server";
import { requireBacktestAccess } from "@/app/api/v1/poly/backtest/_auth";
import {
	getPersistedBacktestRunForEnv,
	getSharedSandboxBacktestCapability,
} from "@/bootstrap/backtest-runtime";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestRunIdSchema,
	BacktestStatusResponseSchema,
	parseBacktestIncludeParam,
} from "@/features/backtest/contract";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging<{
	params: Promise<{ runId: string }>;
}>(
	{ routeId: "poly.backtest.status", auth: { mode: "none" } },
	async (ctx, request, _sessionUser, routeContext) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.read",
			"poly.backtest.status",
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

		const url = new URL(request.url);
		const includeParsed = parseBacktestIncludeParam(
			url.searchParams.getAll("include"),
		);
		if (!includeParsed.ok) {
			return NextResponse.json(
				{ error: "invalid_request", message: includeParsed.message },
				{ status: 400, headers: { "cache-control": "no-store" } },
			);
		}

		const capability = getSharedSandboxBacktestCapability();
		if (!capability) {
			return NextResponse.json(
				{
					error: "sandbox_unavailable",
					message: "SANDBOX_EXECD_TOKEN or sandbox origin is not configured",
				},
				{ status: 503, headers: { "cache-control": "no-store" } },
			);
		}

		const status =
			includeParsed.includeMarkets &&
			!includeParsed.includeFills &&
			!includeParsed.includeLiveReplay
				? await capability.getRunStatus(runIdParsed.data)
				: await capability.getRunStatus(runIdParsed.data, {
						includeMarkets: includeParsed.includeMarkets,
						includeFills: includeParsed.includeFills,
						...(includeParsed.includeLiveReplay
							? { includeLiveReplay: true }
							: {}),
					});
		if (!status.ok) {
			if (status.error === "not_found") {
				try {
					const persisted = await getPersistedBacktestRunForEnv(
						runIdParsed.data,
					);
					if (persisted) {
						return NextResponse.json(
							BacktestStatusResponseSchema.parse({
								runId: persisted.runId,
								status: persisted.status,
								phase:
									persisted.status === "done"
										? "evicted_persisted"
										: persisted.status,
								commitSha: persisted.commitSha,
								envPrefix: persisted.envPrefix,
								bootId: persisted.bootId,
								sinceHours: null,
								startedAt: persisted.startedAt,
								updatedAt: persisted.updatedAt,
								errorCode: persisted.errorCode,
								message: null,
								summary: null,
								manifest: null,
								logTail: null,
								note: "Run directory was evicted from the 10-run sandbox disk cap; returning compact 90-day persisted summary from poly_backtest_runs.",
								persistedOnly: true,
								hypothesis: persisted.hypothesis,
								bestSettledNetUsdc: persisted.bestSettledNetUsdc,
								bestM60Cents: persisted.bestM60Cents,
								armsSummary: persisted.armsSummary,
							}),
							{ status: 200, headers: { "cache-control": "no-store" } },
						);
					}
				} catch (err) {
					ctx.log.warn(
						{
							event: "poly.backtest.evicted_db_unavailable",
							runId: runIdParsed.data,
							error: err instanceof Error ? err.message : String(err),
						},
						"Persisted backtest lookup unavailable; falling back to sandbox 404",
					);
				}
			}
			return NextResponse.json(
				{ error: status.error, message: status.message },
				{ status: status.status, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(BacktestStatusResponseSchema.parse(status.data), {
			status: 200,
			headers: { "cache-control": "no-store" },
		});
	},
);
