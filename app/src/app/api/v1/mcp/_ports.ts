// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/_ports`
 * Purpose: Poly's MCP ports: core reads delegate to existing GET routes, core writes delegate to existing handlers, and Poly extraTools expose 3 read-only capability-plane views.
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
	KnowledgeIndexQuerySchema,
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
	isSkillEntry,
	MCP_READ_ROUTES,
	type NodeMcpExtraTool,
	type NodeMcpReadPort,
	type NodeMcpToolResult,
	narrowToSkills,
	projectCognitionEnvelope,
	type RouteBackedReadToolName,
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
import { GET as cognition } from "../cognition/route";
import { GET as knowledgeGet } from "../knowledge/[id]/route";
import { handleCreate as createContribution } from "../knowledge/contributions/_handlers";
import { GET as knowledgeIndex } from "../knowledge/index/route";
import { GET as goals } from "../metrics/goals/route";
import { GET as polyAlgorithms } from "../poly/account/algorithms/route";
import { GET as polyMakerStatus } from "../poly/account/maker-status/route";
import { GET as polyPortfolioSnapshot } from "../poly/account/portfolio-snapshot/route";
import { GET as workItemGet } from "../work/items/[id]/route";
import { GET as workSummaries } from "../work/summaries/route";

type RouteGet = (
	request: NextRequest,
	context?: { params: Promise<{ id: string }> },
) => Promise<NextResponse>;

/** The GET route behind each core route-backed read tool (`MCP_READ_ROUTES`). */
const READ_ROUTE_HANDLERS: Readonly<Record<RouteBackedReadToolName, RouteGet>> =
	{
		node_whoami: agentMe as RouteGet,
		node_cognition_read: cognition as RouteGet,
		knowledge_index: knowledgeIndex as RouteGet,
		knowledge_read: knowledgeGet as RouteGet,
		skill_list: cognition as RouteGet,
		skill_read: knowledgeGet as RouteGet,
		work_item_list: workSummaries as RouteGet,
		work_item_read: workItemGet as RouteGet,
		goal_list: goals as RouteGet,
	};

/** Headers that belong to the outer MCP POST, not to an inner GET. Auth headers stay. */
const OUTER_ONLY_HEADERS = [
	"content-type",
	"content-length",
	"content-encoding",
	"transfer-encoding",
	"if-none-match",
	"if-modified-since",
	"mcp-protocol-version",
	"mcp-session-id",
];

function innerHeaders(
	request: Request,
	json: "accept" | "content-type",
): Headers {
	const headers = new Headers(request.headers);
	for (const header of OUTER_ONLY_HEADERS) headers.delete(header);
	headers.set(json, "application/json");
	return headers;
}

async function readRoute(
	handler: RouteGet,
	pathAndQuery: string,
	request: Request,
	id?: string,
): Promise<NodeMcpToolResult> {
	const url = new URL(pathAndQuery, request.url);
	const headers = innerHeaders(request, "accept");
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
	const id = typeof args.id === "string" ? args.id : undefined;
	return readRoute(
		READ_ROUTE_HANDLERS[name],
		MCP_READ_ROUTES[name](args),
		request,
		id,
	);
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

/**
 * `knowledge_search`: bounded store search over one domain (`1..20`, default `20`),
 * matching `core__knowledge_search`. Reads one row past `limit` so `hasMore` is exact.
 */
export const KnowledgeSearchArgsSchema = z.object({
	domain: KnowledgeIndexQuerySchema.shape.domain.unwrap(),
	query: z.string().min(1).max(320),
	limit: z.number().int().min(1).max(20).optional().default(20),
});

const knowledgeSearch: NodeMcpReadPort = async (args) => {
	const parsed = KnowledgeSearchArgsSchema.safeParse({
		domain: args.domain,
		query: args.query,
		limit: args.limit,
	});
	if (!parsed.success) {
		return {
			status: 400,
			body: { error: "invalid query", issues: parsed.error.issues },
		};
	}
	const port = getContainer().knowledgeStorePort;
	if (!port) {
		return {
			status: 503,
			body: { error: "knowledge store not configured", retryable: true },
		};
	}
	const { domain, query, limit } = parsed.data;
	const rows = await port.searchKnowledge(domain, query, { limit: limit + 1 });
	const items = rows.slice(0, limit).map((r) => ({
		id: r.id,
		domain: r.domain,
		entryType: r.entryType ?? "finding",
		title: r.title,
		useWhen: r.useWhen ?? null,
	}));
	return { status: 200, body: { items, hasMore: rows.length > limit } };
};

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
			knowledge_search: knowledgeSearch,
			knowledge_read: viaRoute("knowledge_read"),
			skill_list: async (args, { request }) => {
				const result = await readThroughRoute("skill_list", args, request);
				return result.status === 200
					? { status: 200, body: narrowPolySkills(result.body) }
					: result;
			},
			skill_read: async (args, { request }) => {
				const result = await readThroughRoute("skill_read", args, request);
				return result.status === 200 && !isSkillEntry(result.body)
					? {
							status: 404,
							body: {
								error: "not_a_skill",
								id: args.id,
								action: "List skills with skill_list.",
							},
						}
					: result;
			},
			work_item_list: viaRoute("work_item_list"),
			work_item_read: viaRoute("work_item_read"),
			goal_list: viaRoute("goal_list"),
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
				const headers = innerHeaders(request, "content-type");
				const inner = new Request(
					new URL("/api/v1/knowledge/contributions", request.url),
					{
						method: "POST",
						headers,
						body: JSON.stringify(args),
						signal: request.signal,
					},
				);
				const response = await createContribution(inner, sessionUser);
				return {
					status: response.status,
					body: await response.json().catch(() => null),
				};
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

export const PolyMakerStatusArgsSchema = z.object({
	billing_account_id: z.string().uuid(),
	window_minutes: z
		.number()
		.int()
		.min(1)
		.max(POLY_MAKER_STATUS_MAX_WINDOW_MINUTES)
		.optional(),
});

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
 * Poly's 3 read-only capability-plane extraTools. Each omits `authority` and delegates
 * directly to its existing GET handler so `authorize(tx, { account:read })`, RLS, and
 * non-disclosing 404 hold structurally (`NO_PRIVILEGED_TRANSPORT`).
 */
export function polyMcpExtraTools(
	handlers: {
		readonly portfolioSnapshot?: RouteGet;
		readonly algorithms?: RouteGet;
		readonly makerStatus?: RouteGet;
	} = {},
): readonly NodeMcpExtraTool[] {
	const portfolioHandler =
		handlers.portfolioSnapshot ?? (polyPortfolioSnapshot as RouteGet);
	const algorithmsHandler =
		handlers.algorithms ?? (polyAlgorithms as RouteGet);
	const makerStatusHandler =
		handlers.makerStatus ?? (polyMakerStatus as RouteGet);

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
			description:
				`Read one maker account's saved-facts status via GET /api/v1/poly/account/maker-status. Requires billing_account_id (UUID). window_minutes defaults to ${POLY_MAKER_STATUS_DEFAULT_WINDOW_MINUTES} (range 1..${POLY_MAKER_STATUS_MAX_WINDOW_MINUTES}). Returns 404 not_found for ungranted or nonexistent accounts, and 400 invalid_query for malformed ids or out-of-range windows.`,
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
	];
}
