// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/[runId]`
 * Purpose: Poll status, resource peaks, parity summary, and scrubbed log tail for
 *   a hosted sandbox backtest run (`GET`).
 * Scope: Thin HTTP adapter. Admin-gated (`requireAdminSession`).
 * Invariants:
 *   - ADMIN_GATED: unauthorized -> 401, non-admin -> 403, authz outage -> 503.
 *   - STRICT_RUN_ID: rejects non-UUID runIds with 400 before touching execd.
 *   - FAIL_CLOSED: missing sandbox config returns 503; unknown run returns 404.
 * Links: app/src/bootstrap/capabilities/sandbox-backtest.ts
 * @public
 */

import { NextResponse } from "next/server";
import { requireAdminSession } from "@/app/(admin)/_lib/admin-session";
import { createSandboxBacktestCapability } from "@/bootstrap/capabilities/sandbox-backtest";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestRunIdSchema,
	BacktestStatusResponseSchema,
} from "@/features/backtest/contract";
import { serverEnv } from "@/shared/env/server-env";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging<{
	params: Promise<{ runId: string }>;
}>(
	{ routeId: "poly.backtest.status", auth: { mode: "none" } },
	async (_ctx, request, _sessionUser, routeContext) => {
		const admin = await requireAdminSession(request, "poly.backtest.read");
		if (!admin.ok) return admin.response;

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

		const status = await capability.getRunStatus(runIdParsed.data);
		if (!status.ok) {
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
