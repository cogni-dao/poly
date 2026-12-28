// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/route`
 * Purpose: GET /api/v1/cognition — the node's session-start cognition substrate
 *   bundle. Composes a live governing index + domain pointers from the knowledge
 *   hub, plus a rendered markdown bundle a SessionStart hook echoes into agent
 *   context.
 * Scope: Single authed GET (any principal: cookie-session human OR bearer
 *   agent). Reads via container.knowledgeStorePort. Index-first for skills +
 *   domains — their full bodies stay behind the same authed read routes
 *   (KNOWLEDGE_READ_REQUIRES_PRINCIPAL); the current-node orientation entry is
 *   rendered IN FULL so the bootstrap IS the agent's operating map.
 *   The public bootstrap seam stays /api/v1/agent/register: register → key → cognition.
 * Invariants:
 *   - INDEX_FIRST: returns skill/domain pointers; the current-node orientation
 *     entry is the one full body (ORIENTATION_LOADED_IN_FULL).
 *   - PACKAGE_OWNS_READ_AND_HEADERS: hub inputs, time budgets, the ETag/304
 *     rule (never for a stale or degraded bundle) and Server-Timing come from
 *     `@cogni/knowledge-store` cognition-read (bug.0018). A cold caller that
 *     cannot be served in time gets a retryable 503.
 *   - NO_GOAL_PROGRESS: live goal KPI readings, strategy tables, roadmap phases,
 *     and queue lists are not bootstrap; agents read them live on demand
 *     (GET /api/v1/metrics/goals?history=none, MCP/API).
 *   - ONE_INVARIANT_LIST: legacy `_bundle.ts` rule text stays attached via
 *     `SESSION_BOOTSTRAP_INVARIANTS` until `subtask.5020` retires it per
 *     cognition-rule-text-retirement.
 *   - NO_INTERNAL_BIND_ADDR: origin derived from forwarded headers first.
 * Side-effects: IO (HTTP response, Doltgres reads via container port)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract, cognition-route-convergence, task.1791071388
 * @public
 */

import {
	COGNITION_CACHE_CONTROL,
	type CognitionReadResult,
	CognitionUnavailableError,
	cognitionEtag,
	cognitionEtagMatches,
	cognitionServerTiming,
	type GoalsSection,
	readCognitionSnapshot,
} from "@cogni/knowledge-store";
import {
	CognitionBundleResponseSchema,
	type CognitionDomainPointer,
} from "@cogni/node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { getNodeMission, getNodeName } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import {
	hasAgentContract,
	type OrientationEntry,
	renderBundleMarkdown,
	SESSION_BOOTSTRAP_INVARIANTS,
} from "./_bundle";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** External origin this request reached us through (forwarded headers first). */
function publicOrigin(request: Request): string {
	const url = new URL(request.url);
	const host =
		request.headers.get("x-forwarded-host") ??
		request.headers.get("host") ??
		url.host;
	const proto =
		request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
	return `${proto}://${host}`;
}

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "cognition.bundle",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		if (!sessionUser) {
			return NextResponse.json({ error: "unauthorized" }, { status: 401 });
		}
		const started = performance.now();
		const container = getContainer();
		const origin = publicOrigin(request);
		const node = container.nodeId;
		const name = getNodeName();
		const mission = getNodeMission();
		const buildSha = serverEnv().APP_BUILD_SHA ?? "unknown";
		const generatedAt = new Date().toISOString();

		// Cognition is delivered live from the hub. A node-specific
		// `<name>-agent-orientation` wins over the generic
		// `cogni-agent-orientation` starter seed every node inherits. Goal KPI
		// readings are not bootstrap: agents read them live (GET /api/v1/metrics/goals?history=none).
		const port = container.knowledgeStorePort;
		// Authed but principal-agnostic (index-only, identical for every caller).
		// The package owns the time budgets, the ETag/304 rule and Server-Timing.
		const readStarted = performance.now();
		let read: CognitionReadResult | null = null;
		try {
			read = port
				? await readCognitionSnapshot(port, [
						`${name}-agent-orientation`,
						"cogni-agent-orientation",
					])
				: null;
		} catch (error) {
			if (!(error instanceof CognitionUnavailableError)) throw error;
			ctx.log.warn({ reason: error.reason }, "cognition.bundle_unavailable");
			return NextResponse.json(
				{ error: "cognition_unavailable", retryable: true },
				{
					status: 503,
					headers: { "Cache-Control": "no-store", "Retry-After": "1" },
				},
			);
		}
		const hubMs = performance.now() - readStarted;
		const serverTiming = () =>
			cognitionServerTiming(read, hubMs, performance.now() - started);
		const domainPointers: CognitionDomainPointer[] = [
			...(read?.snapshot.domains ?? []),
		];
		const governingIndex = read?.snapshot.governingIndex ?? [];
		const skillsIndex = governingIndex.map((r) => ({
			id: r.id,
			domain: r.domain,
			entryType: r.entryType,
			title: r.useWhen,
		}));
		const orientation: OrientationEntry | null =
			read?.snapshot.orientation ?? null;
		// A failure is rendered visibly in the bundle and logged, never silently omitted.
		const goals: GoalsSection = read?.snapshot.goals ?? {
			status: "unavailable",
			reason: "knowledge hub not configured",
		};
		if (goals.status === "unavailable") {
			ctx.log.warn({ reason: goals.reason }, "cognition.goals_unavailable");
		}
		const revision = read?.snapshot.revision ?? null;
		const etag = cognitionEtag(read, [buildSha, origin, name, mission ?? ""]);
		if (cognitionEtagMatches(request.headers.get("if-none-match"), etag)) {
			ctx.log.info(
				{ revision, notModified: true },
				"cognition.bundle_not_modified",
			);
			return new NextResponse(null, {
				status: 304,
				headers: {
					ETag: etag as string,
					"Cache-Control": COGNITION_CACHE_CONTROL,
					"Server-Timing": serverTiming(),
				},
			});
		}

		// Slice 1 keeps legacy `_bundle.ts` rule text per cognition-rule-text-retirement
		// until subtask.5020 retires it once `poly-agent-orientation` serves all duties.
		const toolingInvariants = [...SESSION_BOOTSTRAP_INVARIANTS];
		const recallProtocol =
			`Merged: GET ${origin}/api/v1/knowledge?domain=<domain>. ` +
			`Your open contribution branch: GET ${origin}/api/v1/knowledge/contributions/{id}/diff.`;

		const markdown = renderBundleMarkdown({
			node,
			name,
			mission,
			generatedAt,
			origin,
			buildSha,
			skillsIndex,
			governingIndex,
			domainPointers,
			orientation,
			goals,
		});
		const contractPresent = hasAgentContract(markdown);

		ctx.log.info(
			{
				node,
				name,
				skills: governingIndex.filter((r) => r.entryType === "skill").length,
				governing: governingIndex.length,
				markdownBytes: Buffer.byteLength(markdown),
				contractPresent,
				domains: domainPointers.length,
				orientation: orientation?.id ?? null,
				goalsStatus: goals.status,
				goals: goals.status === "ok" ? goals.goals.map((g) => g.id) : [],
				hub: Boolean(port),
				revision,
				memoHit: read?.memoHit ?? false,
				stale: read?.stale ?? false,
				...(read?.staleReason ? { staleReason: read.staleReason } : {}),
				...(read && !read.memoHit ? { readMs: read.snapshot.readMs } : {}),
			},
			"cognition.bundle_success",
		);

		const response = NextResponse.json(
			CognitionBundleResponseSchema.parse({
				node,
				name,
				mission,
				version: "v1",
				buildSha,
				generatedAt,
				toolingInvariants,
				skillsIndex,
				governingIndex,
				domainPointers,
				recallProtocol,
				markdown,
				contractPresent,
			}),
		);
		response.headers.set(
			"Cache-Control",
			etag ? COGNITION_CACHE_CONTROL : "no-store",
		);
		if (etag) response.headers.set("ETag", etag);
		response.headers.set("Server-Timing", serverTiming());
		return response;
	},
);
