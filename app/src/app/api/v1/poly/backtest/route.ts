// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest`
 * Purpose: Launch a hosted market-tape backtest inside the isolated `poly-sandbox`
 *   worker (`POST`), replacing GitHub Actions dispatch once sandbox read keys are granted.
 * Scope: Thin HTTP adapter. Authorized via `requireBacktestAccess` (`agentAuthority`: node
 *   admin session/bearer OR bearer agent holding live `poly.backtest:run` grant; never
 *   unprivileged self-registered agents).
 * Invariants:
 *   - GRANT_OR_ADMIN_GATED: unauthorized -> 401, denied -> 403, authz outage -> 503, cookie CSRF checked.
 *   - NO_SECRETS_IN_REQUEST: credentials live only on the sandbox lease.
 *   - MAX_ONE_ACTIVE_RUN: concurrent launch returns 409 `backtest_already_running`.
 *   - FAIL_CLOSED: missing sandbox config or tape secrets return 503.
 * Links: scripts/quant/run-sandbox-backtest.sh, app/src/bootstrap/capabilities/sandbox-backtest.ts
 * @public
 */

import { NextResponse } from "next/server";
import { requireBacktestAccess } from "@/app/api/v1/poly/backtest/_auth";
import { getSharedSandboxBacktestCapability } from "@/bootstrap/backtest-runtime";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestHistoryResponseSchema,
	BacktestStartInputSchema,
	BacktestStartResponseSchema,
	validateCandidatePatch,
	validateLiveOrdersGzipB64,
} from "@/features/backtest/contract";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function getBacktestCapability() {
	return getSharedSandboxBacktestCapability();
}

export const GET = wrapRouteHandlerWithLogging(
	{ routeId: "poly.backtest.list", auth: { mode: "none" } },
	async (_ctx, request) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.list",
			"poly.backtest.list",
		);
		if (!access.ok) return access.response;

		const rawLimit = new URL(request.url).searchParams.get("limit");
		let limit = 20;
		if (rawLimit !== null && rawLimit !== "") {
			if (!/^[0-9]+$/.test(rawLimit)) {
				return NextResponse.json(
					{ error: "invalid_limit", message: "limit must be an integer 1..50" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			limit = Number(rawLimit);
			if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
				return NextResponse.json(
					{ error: "invalid_limit", message: "limit must be an integer 1..50" },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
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

		const listed = await capability.listRuns(limit);
		if (!listed.ok) {
			return NextResponse.json(
				{ error: listed.error, message: listed.message },
				{ status: listed.status, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(BacktestHistoryResponseSchema.parse(listed.data), {
			status: 200,
			headers: { "cache-control": "no-store" },
		});
	},
);

export const POST = wrapRouteHandlerWithLogging(
	{ routeId: "poly.backtest.start", auth: { mode: "none" } },
	async (_ctx, request) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.start",
			"poly.backtest.start",
		);
		if (!access.ok) return access.response;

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

		if (parsed.data.candidatePatch !== undefined) {
			const patchCheck = validateCandidatePatch(parsed.data.candidatePatch);
			if (!patchCheck.ok) {
				return NextResponse.json(
					{ error: patchCheck.error, message: patchCheck.message },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
		}

		if (parsed.data.liveOrdersReplay !== undefined) {
			const liveCheck = validateLiveOrdersGzipB64(
				parsed.data.liveOrdersReplay.liveOrdersGzipB64,
			);
			if (!liveCheck.ok) {
				return NextResponse.json(
					{ error: liveCheck.error, message: liveCheck.message },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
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

		const rawObj =
			body !== null && typeof body === "object" && !Array.isArray(body)
				? (body as Record<string, unknown>)
				: {};
		const hasExplicitEnvPrefix =
			Object.hasOwn(rawObj, "envPrefix") && rawObj.envPrefix !== undefined;
		const hasExplicitBootId =
			Object.hasOwn(rawObj, "bootId") && rawObj.bootId !== undefined;

		const started = await capability.startRun(
			parsed.data,
			parsed.data.datasetId !== undefined
				? { hasExplicitEnvPrefix, hasExplicitBootId }
				: undefined,
		);
		if (!started.ok) {
			return NextResponse.json(
				{
					error: started.error,
					message: started.message,
					...(started.activeRunId !== undefined
						? { activeRunId: started.activeRunId }
						: {}),
					...(started.existingRunId !== undefined
						? { existingRunId: started.existingRunId }
						: {}),
				},
				{ status: started.status, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(BacktestStartResponseSchema.parse(started.data), {
			status: started.data.deduplicated ? 200 : 202,
			headers: { "cache-control": "no-store" },
		});
	},
);
