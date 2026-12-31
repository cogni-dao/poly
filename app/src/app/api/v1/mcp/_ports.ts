// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/_ports`
 * Purpose: Poly's MCP ports: core reads delegate to existing GET routes, core writes delegate to existing handlers, and Poly extraTools expose 6 read-only extraTools (3 capability-plane views, 2 hosted research run reads, and `knowledge_contribution_status`).
 * Scope: Delegation only. No page cap, no body cut, no duplicate capability-plane authorization or DB queries.
 * Invariants:
 *   - BOUNDED_MCP_READS: route-backed reads call each route's own GET handler (`MCP_READ_ROUTES`); `knowledge_search` caps at 1..20 (default 20).
 *   - SAME_AUTHORITY_PLANE: core write ports run only after `@cogni-dao/node-mcp` calls `authorizeRoute`. Poly extraTools omit `authority` and delegate to capability-plane GET handlers (`account:read`, `accountFrom: "input"`).
 *   - DIRECT_CALLER_ATTRIBUTION: core write ports use `routeAttribution(caller.userId)`; a tool argument never names the actor.
 *   - KNOWLEDGE_ON_BRANCH: `knowledge_contribution_create` opens a contribution inbox via `handleCreate`; never a main write.
 *   - OUTER_AUTH_HEADERS: `resolveRequestIdentity()` reads outer `next/headers` `headers()`, not synthetic `NextRequest` headers; inner GETs carry `method: "GET"`, `innerHeaders`, and `signal: request.signal`.
 * Side-effects: IO (in-process route handler calls, Doltgres reads and writes via existing facades)
 * Links: https://poly.cognidao.org/knowledge/poly-mcp-adoption, https://poly.cognidao.org/knowledge/capability-plane-contract
 * @internal
 */

import {
	CONTRIBUTION_STATUS_MAX_IDS,
	workItemsCreateOperation,
	workItemsPatchOperation,
} from "@cogni/node-contracts";
import type { SessionUser } from "@cogni/node-shared";
import {
	POLY_MAKER_STATUS_DEFAULT_WINDOW_MINUTES,
	POLY_MAKER_STATUS_MAX_WINDOW_MINUTES,
} from "@cogni/poly-node-contracts";
import {
	artifactsNotConfigured,
	attributionFields,
	handleWorkItemCreate,
	handleWorkItemPatch,
	recordWorkItemArtifact,
} from "@cogni/work-items";
import {
	attachDidYouMean,
	createKnowledgeSearchPort,
	isSkillEntry,
	KnowledgeSearchArgsSchema,
	MCP_READ_ROUTES,
	type NodeMcpExtraTool,
	type NodeMcpReadPort,
	type NodeMcpToolResult,
	narrowToSkills,
	normalizeContributionAuthzError,
	normalizeKnowledgeId,
	projectCognitionEnvelope,
	type RouteBackedReadToolName,
	stripOuterMcpHeaders,
} from "@cogni-dao/node-mcp";
import { NextRequest, type NextResponse } from "next/server";
import { z } from "zod";
import {
	createWorkItem,
	patchWorkItem,
	WorkItemForbiddenError,
	WorkItemNotFoundError,
	WorkItemsBackendNotReadyError,
} from "@/app/_facades/work/items.server";
import { getContainer } from "@/bootstrap/container";
import type { NodeMcpPorts } from "@/mcp/server";
import {
	EVENT_NAMES,
	logEvent,
	type RequestContext,
} from "@/shared/observability";
import { GET as agentMe } from "../agent/me/route";
import { GET as citationsLinks } from "../citations/[id]/route";
import { GET as cognition } from "../cognition/route";
import { GET as knowledgeGet } from "../knowledge/[id]/route";
import {
	handleAppendCommit as appendContributionCommit,
	handleClose as closeContribution,
	handleCreate as createContribution,
	handleDiff as diffContribution,
	handleGetById as getContributionById,
	handleListCommits as listContributionCommits,
	handleMerge as mergeContribution,
} from "../knowledge/contributions/_handlers";
import { GET as contributionsList } from "../knowledge/contributions/route";
import { POST as contributionsStatusPost } from "../knowledge/contributions/status/route";
import { GET as knowledgeIndex } from "../knowledge/index/route";
import { GET as goals } from "../metrics/goals/route";
import { GET as polyAlgorithms } from "../poly/account/algorithms/route";
import { GET as polyMakerStatus } from "../poly/account/maker-status/route";
import { GET as polyPortfolioSnapshot } from "../poly/account/portfolio-snapshot/route";
import { GET as polyResearchRunRead } from "../poly/backtest/research/[runId]/route";
import { GET as polyResearchRunsList } from "../poly/backtest/research/route";
import { GET as workItemGet } from "../work/items/[id]/route";
import { GET as workSummaries } from "../work/summaries/route";

type RouteGet = (
	request: NextRequest,
	context?: { params: Promise<{ id: string }> },
) => Promise<NextResponse>;

type RoutePost = (request: NextRequest) => Promise<NextResponse>;

type RouteRunGet = (
	request: NextRequest,
	context?: { params: Promise<{ runId: string }> },
) => Promise<NextResponse>;

/** The GET route behind each core route-backed read tool (`MCP_READ_ROUTES`). */
const READ_ROUTE_HANDLERS: Readonly<Record<RouteBackedReadToolName, RouteGet>> =
	{
		node_whoami: agentMe as RouteGet,
		node_cognition_read: cognition as RouteGet,
		knowledge_index: knowledgeIndex as RouteGet,
		knowledge_read: knowledgeGet as RouteGet,
		knowledge_citations: citationsLinks as RouteGet,
		skill_list: cognition as RouteGet,
		skill_read: knowledgeGet as RouteGet,
		work_item_list: workSummaries as RouteGet,
		work_item_read: workItemGet as RouteGet,
		goal_list: goals as RouteGet,
		knowledge_contribution_list: contributionsList as RouteGet,
	};

async function readRoute(
	handler: RouteGet,
	pathAndQuery: string,
	request: Request,
	id?: string,
): Promise<NodeMcpToolResult> {
	const url = new URL(pathAndQuery, request.url);
	const headers = stripOuterMcpHeaders(request, "accept");
	const response = await handler(
		new NextRequest(url, { method: "GET", headers, signal: request.signal }),
		id === undefined ? undefined : { params: Promise.resolve({ id }) },
	);
	const body: unknown =
		response.status === 204 ? null : await response.json().catch(() => null);
	return { status: response.status, body };
}

async function readThroughRoute(
	name: RouteBackedReadToolName,
	args: Record<string, unknown>,
	request: Request,
): Promise<NodeMcpToolResult> {
	const isKnowledgeRead =
		name === "knowledge_read" ||
		name === "skill_read" ||
		name === "knowledge_citations";
	const id =
		typeof args.id === "string"
			? isKnowledgeRead
				? normalizeKnowledgeId(args.id)
				: args.id
			: undefined;
	const routePath =
		name === "knowledge_read"
			? `/api/v1/knowledge/${encodeURIComponent(id ?? "")}?include=links`
			: name === "skill_read"
				? `/api/v1/knowledge/${encodeURIComponent(id ?? "")}`
				: MCP_READ_ROUTES[name](args);
	return readRoute(READ_ROUTE_HANDLERS[name], routePath, request, id);
}

const viaRoute =
	(name: RouteBackedReadToolName): NodeMcpReadPort =>
	(args, { request }) =>
		readThroughRoute(name, args, request);

/**
 * Narrow a cognition bundle to skill rows. Poly's `/api/v1/cognition` emits `skillsIndex`
 * while upstream emits `governingIndex`; handle both without losing rows.
 */
export function narrowPolySkills(cognitionBody: unknown): { items: unknown[] } {
	if (
		typeof cognitionBody === "object" &&
		cognitionBody !== null &&
		!Array.isArray(cognitionBody)
	) {
		const record = cognitionBody as Record<string, unknown>;
		if (Array.isArray(record.governingIndex)) {
			return narrowToSkills(cognitionBody);
		}
		if (Array.isArray(record.skillsIndex)) {
			return {
				items: record.skillsIndex.filter(
					(row) =>
						typeof row === "object" &&
						row !== null &&
						(row as { entryType?: unknown }).entryType === "skill",
				),
			};
		}
	}
	return { items: [] };
}

export { KnowledgeSearchArgsSchema };

const getKnowledgeStore = () => getContainer().knowledgeStorePort;

function contributionPostRequest(
	request: Request,
	path: string,
	body: unknown,
): Request {
	return new Request(new URL(path, request.url), {
		method: "POST",
		headers: stripOuterMcpHeaders(request, "content-type"),
		body: JSON.stringify(body),
		signal: request.signal,
	});
}

function workItemErrors(e: unknown) {
	if (e instanceof WorkItemNotFoundError) {
		return { status: 404, errorCode: "not_found", body: { error: e.message } };
	}
	if (e instanceof WorkItemForbiddenError) {
		return { status: 403, errorCode: "forbidden", body: { error: e.message } };
	}
	if (e instanceof WorkItemsBackendNotReadyError) {
		return {
			status: 503,
			errorCode: "backend_unavailable",
			body: { error: e.message },
		};
	}
	return undefined;
}

/** Core MCP read/write ports bound to Poly's existing routes and facades. */
export function nodeMcpPorts(
	sessionUser: SessionUser,
	ctx: RequestContext,
): NodeMcpPorts {
	return {
		reads: {
			node_whoami: viaRoute("node_whoami"),
			node_cognition_read: async (args, { request }) => {
				const result = await readThroughRoute(
					"node_cognition_read",
					args,
					request,
				);
				return result.status === 200
					? { status: 200, body: projectCognitionEnvelope(result.body) }
					: result;
			},
			knowledge_index: viaRoute("knowledge_index"),
			knowledge_search: createKnowledgeSearchPort({
				getStore: getKnowledgeStore,
				log: ctx.log,
				reqId: ctx.reqId,
			}),
			knowledge_read: async (args, { request }) => {
				const result = await readThroughRoute("knowledge_read", args, request);
				return result.status === 404
					? attachDidYouMean(result, args.id, getKnowledgeStore)
					: result;
			},
			knowledge_citations: viaRoute("knowledge_citations"),
			skill_list: async (args, { request }) => {
				const result = await readThroughRoute("skill_list", args, request);
				return result.status === 200
					? { status: 200, body: narrowPolySkills(result.body) }
					: result;
			},
			skill_read: async (args, { request }) => {
				const normalizedId =
					typeof args.id === "string" ? normalizeKnowledgeId(args.id) : args.id;
				const result = await readThroughRoute("skill_read", args, request);
				if (result.status === 200 && !isSkillEntry(result.body)) {
					return {
						status: 404,
						body: {
							error: "not_a_skill",
							id: normalizedId,
							action: "List skills with skill_list.",
						},
					};
				}
				return result.status === 404
					? attachDidYouMean(result, args.id, getKnowledgeStore)
					: result;
			},
			work_item_list: viaRoute("work_item_list"),
			work_item_read: viaRoute("work_item_read"),
			goal_list: viaRoute("goal_list"),
			knowledge_contribution_list: viaRoute("knowledge_contribution_list"),
			knowledge_contribution_read: async (args) => {
				const contributionId = String(args.id ?? "");
				const include = Array.isArray(args.include) ? args.include : [];
				const baseRes = await getContributionById(contributionId, sessionUser);
				const baseBody = await baseRes.json().catch(() => null);
				if (baseRes.status !== 200) {
					return { status: baseRes.status, body: baseBody };
				}
				const out: Record<string, unknown> =
					baseBody && typeof baseBody === "object" && !Array.isArray(baseBody)
						? { ...(baseBody as Record<string, unknown>) }
						: { contribution: baseBody };
				if (include.includes("diff")) {
					const diffRes = await diffContribution(
						contributionId,
						sessionUser,
						ctx.log,
						ctx.reqId,
						"knowledge.contributions.diff",
					);
					const diffBody = await diffRes.json().catch(() => null);
					if (diffRes.status !== 200) {
						return { status: diffRes.status, body: diffBody };
					}
					out.diff = diffBody;
				}
				if (include.includes("commits")) {
					const commitsRes = await listContributionCommits(
						contributionId,
						sessionUser,
					);
					const commitsBody = await commitsRes.json().catch(() => null);
					if (commitsRes.status !== 200) {
						return { status: commitsRes.status, body: commitsBody };
					}
					out.commits = commitsBody;
				}
				return { status: 200, body: out };
			},
		},
		writes: {
			work_item_create: async (args, { attribution }) => {
				const result = await handleWorkItemCreate({
					readJson: async () => args,
					parse: (body) => workItemsCreateOperation.input.safeParse(body),
					write: (input) => createWorkItem(input, attribution),
					attribution,
					toBody: (created) => workItemsCreateOperation.output.parse(created),
					mapNodeError: workItemErrors,
				});
				ctx.log.info(result.event, result.event.event);
				return { status: result.status, body: result.body };
			},
			work_item_update: async ({ id, ...patch }, { attribution }) => {
				const result = await handleWorkItemPatch(String(id ?? ""), {
					readJson: async () => patch,
					parse: (body) => workItemsPatchOperation.input.safeParse(body),
					write: (input) => patchWorkItem(input, attribution),
					attribution,
					toBody: (patched) => workItemsPatchOperation.output.parse(patched),
					mapNodeError: workItemErrors,
				});
				ctx.log.info(result.event, result.event.event);
				return { status: result.status, body: result.body };
			},
			work_item_artifact_record: async ({ id, ...body }, { attribution }) => {
				const itemId = String(id ?? "");
				const deps = getContainer().workItemArtifacts;
				const startedAt = Date.now();
				const result = deps
					? await recordWorkItemArtifact(deps, itemId, attribution, body)
					: artifactsNotConfigured(itemId, "write");
				const { event, errorName, ...fields } = result.log;
				logEvent(
					ctx.log,
					event === "work.items.artifact_recorded"
						? EVENT_NAMES.WORK_ITEMS_ARTIFACT_RECORDED
						: EVENT_NAMES.WORK_ITEMS_ARTIFACT_REFUSED,
					{
						reqId: ctx.reqId,
						routeId: ctx.routeId,
						...fields,
						...attributionFields(attribution),
						...(errorName !== undefined ? { errorName } : {}),
						durationMs: Date.now() - startedAt,
					},
				);
				return { status: result.status, body: result.body };
			},
			knowledge_contribution_create: async (args, { request }) => {
				const response = await createContribution(
					contributionPostRequest(
						request,
						"/api/v1/knowledge/contributions",
						args,
					),
					sessionUser,
				);
				return {
					status: response.status,
					body: await response.json().catch(() => null),
				};
			},
			knowledge_contribution_commit: async ({ id, ...body }, { request }) => {
				const contributionId = String(id ?? "");
				const response = await appendContributionCommit(
					contributionPostRequest(
						request,
						`/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/commits`,
						body,
					),
					contributionId,
					sessionUser,
				);
				return {
					status: response.status,
					body: await response.json().catch(() => null),
				};
			},
			knowledge_contribution_close: async ({ id, ...body }, { request }) => {
				const contributionId = String(id ?? "");
				const response = await closeContribution(
					contributionPostRequest(
						request,
						`/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/close`,
						body,
					),
					contributionId,
					sessionUser,
				);
				return normalizeContributionAuthzError(
					response.status,
					await response.json().catch(() => null),
					"knowledge.contributions.close",
				);
			},
			knowledge_contribution_merge: async ({ id, ...body }, { request }) => {
				const contributionId = String(id ?? "");
				const response = await mergeContribution(
					contributionPostRequest(
						request,
						`/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/merge`,
						body,
					),
					contributionId,
					sessionUser,
				);
				return normalizeContributionAuthzError(
					response.status,
					await response.json().catch(() => null),
					"knowledge.contributions.merge",
				);
			},
		},
	};
}

const READ_ONLY_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

export const PolyPortfolioSnapshotArgsSchema = z.object({
	billing_account_id: z.string().uuid(),
	interval: z.enum(["1D", "1W", "1M", "1Y", "YTD", "ALL"]).optional(),
});

export const PolyAlgorithmsArgsSchema = z.object({
	billing_account_id: z.string().min(1).max(128),
});

async function postRoute(
	handler: RoutePost,
	path: string,
	body: unknown,
	request: Request,
): Promise<NodeMcpToolResult> {
	const url = new URL(path, request.url);
	const headers = new Headers(stripOuterMcpHeaders(request, "content-type"));
	headers.set("content-type", "application/json");
	const response = await handler(
		new NextRequest(url, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: request.signal,
		}),
	);
	const parsedBody: unknown =
		response.status === 204 ? null : await response.json().catch(() => null);
	return { status: response.status, body: parsedBody };
}

export const PolyMakerStatusArgsSchema = z.object({
	billing_account_id: z.string().uuid(),
	window_minutes: z
		.number()
		.int()
		.min(1)
		.max(POLY_MAKER_STATUS_MAX_WINDOW_MINUTES)
		.optional(),
});

// Plain z.object (no .refine) so MCP JSON Schema serialization stays clean;
// handleBatchStatus enforces the ids-or-includeOpen invariant and returns 400.
export const KnowledgeContributionStatusArgsSchema = z.object({
	ids: z
		.array(z.string().trim().min(1).max(512))
		.max(CONTRIBUTION_STATUS_MAX_IDS)
		.optional(),
	includeOpen: z.boolean().optional(),
	checkMerge: z.boolean().optional(),
});

// Plain z.object (no .refine) so MCP JSON Schema serialization stays clean;
// GET /api/v1/poly/backtest/research validates filter bounds and returns 400.
export const PolyResearchRunsListArgsSchema = z.object({
	limit: z.number().int().min(1).max(100).optional(),
	label: z.string().min(1).max(128).optional(),
	workItemId: z.string().min(1).max(72).optional(),
	verdict: z.string().min(1).max(64).optional(),
	vertical: z.string().min(1).max(64).optional(),
});

// Plain z.object (no .refine); GET /api/v1/poly/backtest/research/[runId] enforces
// UUID validation, mutual-exclusion rules, and canonical path segment checks.
export const PolyResearchRunReadArgsSchema = z.object({
	runId: z.string().uuid(),
	fields: z.enum(["meta"]).optional(),
	path: z.string().min(1).max(256).optional(),
	includeOutput: z.boolean().optional(),
});

async function readRunRoute(
	handler: RouteRunGet,
	pathAndQuery: string,
	request: Request,
	runId: string,
): Promise<NodeMcpToolResult> {
	const url = new URL(pathAndQuery, request.url);
	const headers = stripOuterMcpHeaders(request, "accept");
	const response = await handler(
		new NextRequest(url, { method: "GET", headers, signal: request.signal }),
		{ params: Promise.resolve({ runId }) },
	);
	const body: unknown =
		response.status === 204 ? null : await response.json().catch(() => null);
	return { status: response.status, body };
}

function buildQuery(params: Record<string, unknown>): string {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined && value !== null) {
			search.set(key, String(value));
		}
	}
	const qs = search.toString();
	return qs ? `?${qs}` : "";
}

/**
 * Poly's 6 read-only extraTools: 3 capability-plane GET delegates (`account:read`,
 * `accountFrom: "input"`, non-disclosing 404), 2 hosted research run GET delegates
 * (`poly.backtest:run` via `requireBacktestAccess`), plus `knowledge_contribution_status`
 * (temporary extraTool until promoted to core `@cogni-dao/node-mcp`).
 */
export function polyMcpExtraTools(
	handlers: {
		readonly portfolioSnapshot?: RouteGet;
		readonly algorithms?: RouteGet;
		readonly makerStatus?: RouteGet;
		readonly researchRunsList?: RouteGet;
		readonly researchRunRead?: RouteRunGet;
		readonly contributionsStatus?: RoutePost;
	} = {},
): readonly NodeMcpExtraTool[] {
	const portfolioHandler =
		handlers.portfolioSnapshot ?? (polyPortfolioSnapshot as RouteGet);
	const algorithmsHandler = handlers.algorithms ?? (polyAlgorithms as RouteGet);
	const makerStatusHandler =
		handlers.makerStatus ?? (polyMakerStatus as RouteGet);
	const researchRunsListHandler =
		handlers.researchRunsList ?? (polyResearchRunsList as RouteGet);
	const researchRunReadHandler =
		handlers.researchRunRead ?? (polyResearchRunRead as RouteRunGet);
	const contributionsStatusHandler =
		handlers.contributionsStatus ?? (contributionsStatusPost as RoutePost);

	return [
		{
			name: "poly_portfolio_snapshot",
			title: "Poly Portfolio Snapshot",
			description:
				"Read one coherent saved-facts portfolio snapshot for a billing account via GET /api/v1/poly/account/portfolio-snapshot. Requires billing_account_id (UUID). interval defaults to '1W' (allowed: 1D, 1W, 1M, 1Y, YTD, ALL). Returns 404 not_found for ungranted or nonexistent accounts, and 400 invalid_query for malformed ids.",
			inputSchema: PolyPortfolioSnapshotArgsSchema,
			annotations: READ_ONLY_ANNOTATIONS,
			run: (args, { request }) =>
				readRoute(
					portfolioHandler,
					`/api/v1/poly/account/portfolio-snapshot${buildQuery({
						billing_account_id: args.billing_account_id,
						interval: args.interval,
					})}`,
					request,
				),
		},
		{
			name: "poly_algorithms",
			title: "Poly Account Algorithms",
			description:
				"Read algorithm assignments and effective config for a billing account via GET /api/v1/poly/account/algorithms. Requires billing_account_id (1..128 chars, explicit accountFrom: 'input'). Returns 404 not_found for ungranted or nonexistent accounts.",
			inputSchema: PolyAlgorithmsArgsSchema,
			annotations: READ_ONLY_ANNOTATIONS,
			run: (args, { request }) =>
				readRoute(
					algorithmsHandler,
					`/api/v1/poly/account/algorithms${buildQuery({
						billing_account_id: args.billing_account_id,
					})}`,
					request,
				),
		},
		{
			name: "poly_maker_status",
			title: "Poly Maker Status",
			description: `Read one maker account's saved-facts status via GET /api/v1/poly/account/maker-status. Requires billing_account_id (UUID). window_minutes defaults to ${POLY_MAKER_STATUS_DEFAULT_WINDOW_MINUTES} (range 1..${POLY_MAKER_STATUS_MAX_WINDOW_MINUTES}). Returns 404 not_found for ungranted or nonexistent accounts, and 400 invalid_query for malformed ids or out-of-range windows.`,
			inputSchema: PolyMakerStatusArgsSchema,
			annotations: READ_ONLY_ANNOTATIONS,
			run: (args, { request }) =>
				readRoute(
					makerStatusHandler,
					`/api/v1/poly/account/maker-status${buildQuery({
						billing_account_id: args.billing_account_id,
						window_minutes: args.window_minutes,
					})}`,
					request,
				),
		},
		{
			name: "poly_research_runs_list",
			title: "Poly Research Runs List",
			description:
				"List hosted research runs (merged live sandbox + 90-day persisted poly_research_runs rows, evicted rows marked persistedOnly: true) via GET /api/v1/poly/backtest/research. Optional filters: limit (1..100, default 20), label, workItemId, verdict, vertical. Requires poly.backtest:run grant or node admin. Never returns raw resultJson.",
			inputSchema: PolyResearchRunsListArgsSchema,
			annotations: READ_ONLY_ANNOTATIONS,
			run: (args, { request }) =>
				readRoute(
					researchRunsListHandler,
					`/api/v1/poly/backtest/research${buildQuery({
						limit: args.limit,
						label: args.label,
						workItemId: args.workItemId,
						verdict: args.verdict,
						vertical: args.vertical,
					})}`,
					request,
				),
		},
		{
			name: "poly_research_run_read",
			title: "Poly Research Run Read",
			description:
				"Read one hosted research run via GET /api/v1/poly/backtest/research/[runId], falling back to 90-day poly_research_runs (persistedOnly: true, phase: 'evicted_persisted') when evicted from sandbox disk. Supports fields: 'meta' (metadata + summaryJson only), path (dot-path projection via SQL #> on evicted rows), or includeOutput: true (live runs only). Requires poly.backtest:run grant or node admin.",
			inputSchema: PolyResearchRunReadArgsSchema,
			annotations: READ_ONLY_ANNOTATIONS,
			run: (args, { request }) => {
				const runId = String(args.runId ?? "");
				return readRunRoute(
					researchRunReadHandler,
					`/api/v1/poly/backtest/research/${encodeURIComponent(runId)}${buildQuery(
						{
							fields: args.fields,
							path: args.path,
							include: args.includeOutput ? "output" : undefined,
						},
					)}`,
					request,
					runId,
				);
			},
		},
		{
			name: "knowledge_contribution_status",
			title: "Knowledge Contribution Status",
			description: `Check open/merged/closed/not_found state and Dolt mergeability (clean/conflicted/changed/unavailable/skipped/not_applicable) for up to ${CONTRIBUTION_STATUS_MAX_IDS} knowledge contribution inboxes via POST /api/v1/knowledge/contributions/status. Accepts bare contribution ids or /knowledge/{inbox|contributions}/{id} URLs/paths in ids, plus optional includeOpen (default false) and checkMerge (default true). Provide at least one id or set includeOpen: true. Read-only; runs merge previews sequentially for open rows only.`,
			inputSchema: KnowledgeContributionStatusArgsSchema,
			annotations: READ_ONLY_ANNOTATIONS,
			run: (args, { request }) =>
				postRoute(
					contributionsStatusHandler,
					"/api/v1/knowledge/contributions/status",
					args,
					request,
				),
		},
	];
}
