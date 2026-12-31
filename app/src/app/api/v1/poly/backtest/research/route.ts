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
import {
	getSharedSandboxResearchCapability,
	listPersistedResearchRunsForEnv,
} from "@/bootstrap/backtest-runtime";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	parseResearchListQuery,
	type ResearchHistoryItem,
	ResearchHistoryResponseSchema,
	ResearchStartInputSchema,
	ResearchStartResponseSchema,
} from "@/features/backtest/research-contract";
import { failureFields } from "@/shared/observability/db-error-fields";
import { EVENT_NAMES } from "@/shared/observability/events";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function parseEpoch(iso: string | null): number {
	if (!iso) return Number.NEGATIVE_INFINITY;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function matchesFilters(
	item: ResearchHistoryItem,
	filters: {
		readonly label?: string | undefined;
		readonly workItemId?: string | undefined;
		readonly verdict?: string | undefined;
		readonly vertical?: string | undefined;
	},
): boolean {
	if (filters.label !== undefined && item.label !== filters.label) return false;
	if (
		filters.workItemId !== undefined &&
		item.workItemId !== filters.workItemId
	) {
		return false;
	}
	if (filters.verdict !== undefined && item.verdict !== filters.verdict) {
		return false;
	}
	if (filters.vertical !== undefined && item.vertical !== filters.vertical) {
		return false;
	}
	return true;
}

export const GET = wrapRouteHandlerWithLogging(
	{ routeId: "poly.backtest.research.list", auth: { mode: "none" } },
	async (ctx, request) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.research.list",
			"poly.backtest.research.list",
		);
		if (!access.ok) return access.response;

		const queryParsed = parseResearchListQuery(
			new URL(request.url).searchParams,
		);
		if (!queryParsed.ok) {
			return NextResponse.json(
				{ error: queryParsed.error, message: queryParsed.message },
				{ status: 400, headers: { "cache-control": "no-store" } },
			);
		}
		const { limit, label, workItemId, verdict, vertical } = queryParsed.query;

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

		// Always fetch up to 50 from sandbox (max 20 dirs retained on disk) so
		// mtime-vs-startedAt ordering and filtered queries never miss live runs.
		const listed = await capability.listRuns(50);
		if (!listed.ok) {
			return NextResponse.json(
				{ error: listed.error, message: listed.message },
				{ status: listed.status, headers: { "cache-control": "no-store" } },
			);
		}

		let persistedRows: Awaited<
			ReturnType<typeof listPersistedResearchRunsForEnv>
		> = [];
		try {
			persistedRows = await listPersistedResearchRunsForEnv({
				limit,
				...(label !== undefined ? { label } : {}),
				...(workItemId !== undefined ? { workItemId } : {}),
				...(verdict !== undefined ? { verdict } : {}),
				...(vertical !== undefined ? { vertical } : {}),
			});
		} catch (err) {
			const fields = failureFields(err);
			ctx.log.warn(
				{
					event: EVENT_NAMES.POLY_RESEARCH_PERSIST_FAILED,
					stage: "history_list",
					error_code: fields.errorCode ?? fields.errorName,
				},
				"falling back to sandbox-only research run list",
			);
		}

		const persistedById = new Map(persistedRows.map((r) => [r.runId, r]));
		const merged = new Map<string, ResearchHistoryItem>();

		for (const item of listed.data.runs) {
			const db = persistedById.get(item.runId);
			const enriched: ResearchHistoryItem = {
				...item,
				label: item.label ?? db?.label ?? null,
				workItemId: item.workItemId ?? db?.workItemId ?? null,
				vertical: item.vertical ?? db?.vertical ?? null,
				verdict: item.verdict ?? db?.verdict ?? null,
				resultBytes: db?.resultBytes ?? item.resultBytes ?? null,
				resultTruncated: db?.resultTruncated ?? item.resultTruncated,
				summaryJson: db?.summaryJson ?? null,
				persistedOnly: false,
			};
			if (matchesFilters(enriched, queryParsed.query)) {
				merged.set(item.runId, enriched);
			}
		}

		for (const db of persistedRows) {
			if (merged.has(db.runId)) continue;
			const evicted: ResearchHistoryItem = {
				runId: db.runId,
				status: db.status,
				phase: db.status === "done" ? "evicted_persisted" : db.status,
				mode: db.mode,
				scriptPath: db.scriptPath,
				scriptSha256: db.scriptSha256,
				commitSha: db.commitSha,
				label: db.label,
				workItemId: db.workItemId,
				vertical: db.vertical,
				verdict: db.verdict,
				slot: null,
				startedAt: db.startedAt,
				updatedAt: db.updatedAt,
				durationSeconds: db.durationSeconds,
				exitCode: db.exitCode,
				errorCode: db.errorCode,
				resultBytes: db.resultBytes,
				resultTruncated: db.resultTruncated,
				summaryJson: db.summaryJson,
				persistedOnly: true,
			};
			if (matchesFilters(evicted, queryParsed.query)) {
				merged.set(db.runId, evicted);
			}
		}

		const runs = [...merged.values()]
			.sort((a, b) => {
				const epochA = parseEpoch(a.startedAt);
				const epochB = parseEpoch(b.startedAt);
				if (epochB !== epochA) return epochB > epochA ? 1 : -1;
				if (b.runId === a.runId) return 0;
				return b.runId > a.runId ? 1 : -1;
			})
			.slice(0, limit);

		return NextResponse.json(
			ResearchHistoryResponseSchema.parse({ runs, note: listed.data.note }),
			{
				status: 200,
				headers: { "cache-control": "no-store" },
			},
		);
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
