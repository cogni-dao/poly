// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/research`
 * Purpose: List (`GET`) and launch (`POST`) zero-CI TS/ESM research script runs on
 *   EU-placed `poly-sandbox` in 2 isolated concurrent slots.
 * Scope: Thin HTTP adapter sharing `requireBacktestAccess` (`poly.backtest:run` or node admin).
 * Invariants:
 *   - GRANT_OR_ADMIN_GATED: 401/403/503 fail closed; cookie POST enforces same-origin.
 *   - STRICT_INPUTS: validates JSON body with `ResearchStartInputSchema`.
 *   - FAIL_CLOSED: missing sandbox config returns 503; busy slots return 409.
 * Links: app/src/bootstrap/capabilities/sandbox-research.ts, work/items/task.1791071425
 * @public
 */

import { NextResponse } from "next/server";
import { requireBacktestAccess } from "@/app/api/v1/poly/backtest/_auth";
import { getSharedSandboxResearchCapability } from "@/bootstrap/backtest-runtime";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ResearchHistoryResponseSchema,
	ResearchStartInputSchema,
	ResearchStartResponseSchema,
} from "@/features/backtest/research-contract";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging(
	{ routeId: "poly.backtest.research.list", auth: { mode: "none" } },
	async (_ctx, request) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.research.list",
			"poly.backtest.research.list",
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

		const listed = await capability.listRuns(limit);
		if (!listed.ok) {
			return NextResponse.json(
				{ error: listed.error, message: listed.message },
				{ status: listed.status, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(ResearchHistoryResponseSchema.parse(listed.data), {
			status: 200,
			headers: { "cache-control": "no-store" },
		});
	},
);

const MAX_POST_BODY_BYTES = 128 * 1024;

export const POST = wrapRouteHandlerWithLogging(
	{ routeId: "poly.backtest.research.start", auth: { mode: "none" } },
	async (_ctx, request) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.research.start",
			"poly.backtest.research.start",
		);
		if (!access.ok) return access.response;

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

		const contentLength = request.headers.get("content-length");
		if (contentLength !== null && Number(contentLength) > MAX_POST_BODY_BYTES) {
			return NextResponse.json(
				{
					error: "payload_too_large",
					message: `request body exceeds ${MAX_POST_BODY_BYTES} bytes`,
				},
				{ status: 400, headers: { "cache-control": "no-store" } },
			);
		}

		let rawBody: unknown;
		try {
			const text = await request.text();
			if (Buffer.byteLength(text, "utf8") > MAX_POST_BODY_BYTES) {
				return NextResponse.json(
					{
						error: "payload_too_large",
						message: `request body exceeds ${MAX_POST_BODY_BYTES} bytes`,
					},
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			rawBody = text.length > 0 ? JSON.parse(text) : {};
		} catch {
			return NextResponse.json(
				{ error: "invalid_json", message: "request body must be valid JSON" },
				{ status: 400, headers: { "cache-control": "no-store" } },
			);
		}

		const parsed = ResearchStartInputSchema.safeParse(rawBody);
		if (!parsed.success) {
			const first = parsed.error.issues[0];
			return NextResponse.json(
				{
					error: "invalid_input",
					message: first
						? `${first.path.join(".") || "input"}: ${first.message}`
						: "invalid research request",
				},
				{ status: 400, headers: { "cache-control": "no-store" } },
			);
		}

		const started = await capability.startRun(parsed.data);
		if (!started.ok) {
			return NextResponse.json(
				{ error: started.error, message: started.message },
				{ status: started.status, headers: { "cache-control": "no-store" } },
			);
		}

		return NextResponse.json(ResearchStartResponseSchema.parse(started.data), {
			status: 202,
			headers: { "cache-control": "no-store" },
		});
	},
);
