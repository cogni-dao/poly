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
import {
	getSharedSandboxBacktestCapability,
	listPersistedBacktestRunsForEnv,
} from "@/bootstrap/backtest-runtime";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	type BacktestHistoryItem,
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
	async (ctx, request) => {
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
					{
						error: "invalid_limit",
						message: "limit must be an integer 1..100",
					},
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			limit = Number(rawLimit);
			if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
				return NextResponse.json(
					{
						error: "invalid_limit",
						message: "limit must be an integer 1..100",
					},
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

		const listed = await capability.listRuns(Math.min(limit, 50));
		if (!listed.ok) {
			return NextResponse.json(
				{ error: listed.error, message: listed.message },
				{ status: listed.status, headers: { "cache-control": "no-store" } },
			);
		}

		let persistedRows: Awaited<
			ReturnType<typeof listPersistedBacktestRunsForEnv>
		> = [];
		try {
			persistedRows = await listPersistedBacktestRunsForEnv(limit);
		} catch (err) {
			ctx.log.warn(
				{
					event: "poly.backtest.history_db_unavailable",
					error: err instanceof Error ? err.message : "unknown_error",
				},
				"falling back to sandbox-only backtest run list",
			);
		}

		const persistedById = new Map(persistedRows.map((r) => [r.runId, r]));
		const merged = new Map<string, BacktestHistoryItem>();

		for (const item of listed.data.runs) {
			const db = persistedById.get(item.runId);
			merged.set(item.runId, {
				...item,
				hypothesis: item.hypothesis ?? db?.hypothesis ?? null,
				bootId: db?.bootId ?? null,
				envPrefix: db?.envPrefix ?? null,
				bestSettledNetUsdc: db?.bestSettledNetUsdc ?? null,
				bestM60Cents: db?.bestM60Cents ?? null,
				armsSummary: db?.armsSummary ?? null,
				persistedOnly: false,
			});
		}

		for (const db of persistedRows) {
			if (merged.has(db.runId)) continue;
			merged.set(db.runId, {
				runId: db.runId,
				status: db.status,
				phase: db.status === "done" ? "evicted_persisted" : db.status,
				startedAt: db.startedAt,
				updatedAt: db.updatedAt,
				commitSha: db.commitSha,
				patchSha256: db.patchSha256,
				manifestSha256: db.manifestSha256,
				parentTrialId: null,
				hypothesis: db.hypothesis,
				lossTerm: null,
				changedComponent: null,
				bootId: db.bootId,
				envPrefix: db.envPrefix,
				bestSettledNetUsdc: db.bestSettledNetUsdc,
				bestM60Cents: db.bestM60Cents,
				armsSummary: db.armsSummary,
				persistedOnly: true,
			});
		}

		const parseEpoch = (iso: string | null): number => {
			if (!iso) return Number.NEGATIVE_INFINITY;
			const ms = Date.parse(iso);
			return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
		};
		const runs = [...merged.values()]
			.sort((a, b) => {
				const epochA = parseEpoch(a.startedAt);
				const epochB = parseEpoch(b.startedAt);
				if (epochB !== epochA) return epochB > epochA ? 1 : -1;
				if (b.runId === a.runId) return 0;
				return b.runId > a.runId ? 1 : -1;
			})
			.slice(0, limit);

		return NextResponse.json(BacktestHistoryResponseSchema.parse({ runs }), {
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
