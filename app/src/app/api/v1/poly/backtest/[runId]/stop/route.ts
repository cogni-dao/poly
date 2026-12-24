// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/[runId]/stop`
 * Purpose: Idempotently stop a running hosted sandbox backtest (`POST`).
 * Scope: Thin HTTP adapter sharing `requireBacktestAccess` (`poly.backtest:run` or node admin).
 * Invariants: GRANT_OR_ADMIN_GATED, STRICT_RUN_ID, IDEMPOTENT_TERMINAL, LOCK_OWNER_CHECK.
 * Links: app/src/bootstrap/capabilities/sandbox-backtest.ts
 * @public
 */

import { NextResponse } from "next/server";
import { requireBacktestAccess } from "@/app/api/v1/poly/backtest/_auth";
import { createSandboxBacktestCapability } from "@/bootstrap/capabilities/sandbox-backtest";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestRunIdSchema,
	BacktestStopResponseSchema,
} from "@/features/backtest/contract";
import { serverEnv } from "@/shared/env/server-env";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging<{
	params: Promise<{ runId: string }>;
}>(
	{ routeId: "poly.backtest.stop", auth: { mode: "none" } },
	async (_ctx, request, _sessionUser, routeContext) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.stop",
			"poly.backtest.stop",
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

		const capability = createSandboxBacktestCapability(serverEnv());
		if (!capability) {
			return NextResponse.json(
				{
					error: "sandbox_unavailable",
					message: "SANDBOX_EXECD_TOKEN or sandbox origin is not configured",
				},
				{ status: 503, headers: { "cache-control": "no-store" } },
			);
		}

		const stopped = await capability.stopRun(runIdParsed.data);
		if (!stopped.ok) {
			return NextResponse.json(
				{ error: stopped.error, message: stopped.message },
				{ status: stopped.status, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(BacktestStopResponseSchema.parse(stopped.data), {
			status: 200,
			headers: { "cache-control": "no-store" },
		});
	},
);
