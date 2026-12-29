// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/research/[runId]`
 * Purpose: Poll status, `resultJson`, scrubbed `stdoutTail`/`stderrTail`, and optional
 *   `?include=output` for a hosted sandbox research script run (`GET`).
 * Scope: Thin HTTP adapter sharing `requireBacktestAccess` (`poly.backtest:run` or node admin).
 * Invariants: GRANT_OR_ADMIN_GATED, STRICT_RUN_ID, FAIL_CLOSED.
 * Links: app/src/bootstrap/capabilities/sandbox-research.ts, work/items/task.1791071425
 * @public
 */

import { NextResponse } from "next/server";
import { requireBacktestAccess } from "@/app/api/v1/poly/backtest/_auth";
import { getSharedSandboxResearchCapability } from "@/bootstrap/backtest-runtime";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestRunIdSchema,
	ResearchStatusResponseSchema,
} from "@/features/backtest/research-contract";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging<{
	params: Promise<{ runId: string }>;
}>(
	{ routeId: "poly.backtest.research.status", auth: { mode: "none" } },
	async (_ctx, request, _sessionUser, routeContext) => {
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

		const includes = new URL(request.url).searchParams
			.getAll("include")
			.flatMap((v) => v.split(","))
			.map((v) => v.trim())
			.filter(Boolean);
		for (const token of includes) {
			if (token !== "output") {
				return NextResponse.json(
					{
						error: "invalid_request",
						message: `unsupported include value: ${token}`,
					},
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
		}
		const includeOutput = includes.includes("output");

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
		});
		if (!status.ok) {
			return NextResponse.json(
				{ error: status.error, message: status.message },
				{ status: status.status, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(ResearchStatusResponseSchema.parse(status.data), {
			status: 200,
			headers: { "cache-control": "no-store" },
		});
	},
);
