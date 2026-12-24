// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest`
 * Purpose: Launch a hosted market-tape backtest inside the isolated `poly-sandbox`
 *   worker (`POST`), replacing GitHub Actions dispatch once sandbox read keys are granted.
 * Scope: Thin HTTP adapter. Admin-gated (`requireAdminSession`, accepting SIWE same-origin
 *   sessions or admin-bound agent bearer keys — never unprivileged self-registered agents).
 * Invariants:
 *   - ADMIN_GATED: unauthorized -> 401, non-admin -> 403, authz outage -> 503, cookie CSRF checked.
 *   - NO_SECRETS_IN_REQUEST: credentials live only on the sandbox lease.
 *   - MAX_ONE_ACTIVE_RUN: concurrent launch returns 409 `backtest_already_running`.
 *   - FAIL_CLOSED: missing sandbox config or tape secrets return 503.
 * Links: scripts/quant/run-sandbox-backtest.sh, app/src/bootstrap/capabilities/sandbox-backtest.ts
 * @public
 */

import { NextResponse } from "next/server";
import { requireAdminSession } from "@/app/(admin)/_lib/admin-session";
import { createSandboxBacktestCapability } from "@/bootstrap/capabilities/sandbox-backtest";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestStartInputSchema,
	BacktestStartResponseSchema,
} from "@/features/backtest/contract";
import { serverEnv } from "@/shared/env/server-env";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Module-scoped instance preserves the in-process launch mutex across concurrent POSTs.
let cachedCapability: Exclude<
	ReturnType<typeof createSandboxBacktestCapability>,
	null
> | null = null;

function getBacktestCapability() {
	if (!cachedCapability) {
		cachedCapability = createSandboxBacktestCapability(serverEnv());
	}
	return cachedCapability;
}

export const POST = wrapRouteHandlerWithLogging(
	{ routeId: "poly.backtest.start", auth: { mode: "none" } },
	async (_ctx, request) => {
		const admin = await requireAdminSession(request, "poly.backtest.start");
		if (!admin.ok) return admin.response;

		let body: unknown = {};
		const raw = await request.text();
		if (raw.trim().length > 0) {
			try {
				body = JSON.parse(raw);
			} catch {
				return NextResponse.json(
					{ error: "invalid_json", message: "request body must be valid JSON" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
		}

		const parsed = BacktestStartInputSchema.safeParse(body);
		if (!parsed.success) {
			return NextResponse.json(
				{ error: "invalid_input", issues: parsed.error.issues },
				{ status: 400, headers: { "cache-control": "no-store" } },
			);
		}

		const capability = getBacktestCapability();
		if (!capability) {
			return NextResponse.json(
				{
					error: "sandbox_unavailable",
					message: "SANDBOX_EXECD_TOKEN or sandbox origin is not configured",
				},
				{ status: 503, headers: { "cache-control": "no-store" } },
			);
		}

		const started = await capability.startRun(parsed.data);
		if (!started.ok) {
			return NextResponse.json(
				{
					error: started.error,
					message: started.message,
					...(started.activeRunId !== undefined
						? { activeRunId: started.activeRunId }
						: {}),
				},
				{ status: started.status, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(BacktestStartResponseSchema.parse(started.data), {
			status: 202,
			headers: { "cache-control": "no-store" },
		});
	},
);
