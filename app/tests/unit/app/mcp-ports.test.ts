// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { composeAgentRoutes } from "@cogni/agent-grants";
import {
	COGNITION_EXCLUDED_FIELDS,
	createNodeMcpHandler,
	MCP_WRITE_TOOL_AUTHORITY,
	NODE_MCP_EVENTS,
	projectCognitionEnvelope,
} from "@cogni-dao/node-mcp";
import { NextResponse } from "next/server";
import { describe, expect, it } from "vitest";
import {
	KnowledgeContributionStatusArgsSchema,
	KnowledgeSearchArgsSchema,
	narrowPolySkills,
	PolyAlgorithmsArgsSchema,
	PolyMakerStatusArgsSchema,
	PolyPortfolioSnapshotArgsSchema,
	PolyResearchRunReadArgsSchema,
	PolyResearchRunsListArgsSchema,
	polyMcpExtraTools,
} from "@/app/api/v1/mcp/_ports";
import { authorityToolRecords } from "@/bootstrap/agent-authority";
import { nodeExtensions } from "@/node-extensions";
import { EVENT_NAMES } from "@/shared/observability";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";

describe("Poly MCP host ports & authority parity", () => {
	it("EVENT_NAMES repeats NODE_MCP_EVENTS verbatim (keeps server SDK out of shared events)", () => {
		expect(EVENT_NAMES.MCP_REQUEST).toBe(NODE_MCP_EVENTS.MCP_REQUEST);
		expect(EVENT_NAMES.MCP_TOOL_CALL).toBe(NODE_MCP_EVENTS.MCP_TOOL_CALL);
		expect(EVENT_NAMES.KNOWLEDGE_SEARCH).toBe(NODE_MCP_EVENTS.KNOWLEDGE_SEARCH);
	});

	it("every scope-gated MCP write tool resolves in composeAgentRoutes() and authorityToolRecords", () => {
		const composed = composeAgentRoutes(nodeExtensions.routes);
		const records = new Map(
			authorityToolRecords([]).map((record) => [record.id, record.requires]),
		);

		for (const [toolName, capabilityId] of Object.entries(
			MCP_WRITE_TOOL_AUTHORITY,
		)) {
			const fromSameDoor = composed.sameDoorRoutes[capabilityId];
			const fromRouteOnly = composed.routeOnlyCapabilities[capabilityId];
			expect(
				Boolean(fromSameDoor || fromRouteOnly),
				`${toolName} -> ${capabilityId} missing from composeAgentRoutes()`,
			).toBe(true);
			if (fromSameDoor) {
				expect(
					records.get(capabilityId),
					`${toolName} -> ${capabilityId} missing from authorityToolRecords`,
				).toBeDefined();
			}
		}
	});

	it("KnowledgeSearchArgsSchema defaults to 20 and rejects 0 or >20", () => {
		const def = KnowledgeSearchArgsSchema.safeParse({
			domain: "meta",
			query: "maker",
		});
		expect(def.success).toBe(true);
		if (def.success) expect(def.data.limit).toBe(20);
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				domain: "meta",
				query: "maker",
				limit: 21,
			}).success,
		).toBe(false);
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				domain: "meta",
				query: "maker",
				limit: 0,
			}).success,
		).toBe(false);
	});

	it("projectCognitionEnvelope drops duplicate index arrays and keeps additive keys", () => {
		const projected = projectCognitionEnvelope({
			node: "poly",
			markdown: "# bundle",
			domainPointers: [],
			skillsIndex: [{ id: "a" }],
			governingIndex: [{ id: "b" }],
			futureField: "kept",
		}) as Record<string, unknown>;
		for (const key of COGNITION_EXCLUDED_FIELDS) {
			expect(key in projected).toBe(false);
		}
		expect(projected).toMatchObject({
			node: "poly",
			markdown: "# bundle",
			futureField: "kept",
		});
	});

	it("narrowPolySkills handles both Poly skillsIndex and upstream governingIndex", () => {
		expect(
			narrowPolySkills({
				skillsIndex: [
					{ id: "s1", entryType: "skill" },
					{ id: "g1", entryType: "guide" },
				],
			}).items,
		).toEqual([{ id: "s1", entryType: "skill" }]);
		expect(
			narrowPolySkills({
				governingIndex: [
					{ id: "s2", entryType: "skill" },
					{ id: "d1", entryType: "design" },
				],
			}).items,
		).toEqual([{ id: "s2", entryType: "skill" }]);
	});

	it("Poly extraTools are read-only, require billing_account_id, and delegate via GET preserving 404", async () => {
		const seenUrls: string[] = [];
		const fakeGet =
			(status: number, payload: unknown) => async (req: Request) => {
				expect(req.method).toBe("GET");
				expect(req.headers.get("authorization")).toBe("Bearer tok");
				seenUrls.push(req.url);
				return NextResponse.json(payload, { status });
			};

		const tools = polyMcpExtraTools({
			portfolioSnapshot: fakeGet(404, { error: "not_found" }),
			algorithms: fakeGet(200, { algorithms: [] }),
			makerStatus: fakeGet(404, { error: "not_found" }),
		});

		expect(tools.map((t) => t.name)).toEqual([
			"poly_portfolio_snapshot",
			"poly_algorithms",
			"poly_maker_status",
			"poly_research_runs_list",
			"poly_research_run_read",
			"knowledge_contribution_status",
		]);
		for (const tool of tools) {
			expect(tool.authority).toBeUndefined();
			expect(tool.annotations?.readOnlyHint).toBe(true);
			expect(tool.annotations?.destructiveHint).toBe(false);
		}

		expect(PolyPortfolioSnapshotArgsSchema.safeParse({}).success).toBe(false);
		expect(PolyAlgorithmsArgsSchema.safeParse({}).success).toBe(false);
		expect(
			PolyMakerStatusArgsSchema.safeParse({
				billing_account_id: ACCOUNT_ID,
				window_minutes: 361,
			}).success,
		).toBe(false);

		const req = new Request("https://poly.example/api/v1/mcp", {
			method: "POST",
			headers: {
				authorization: "Bearer tok",
				"content-type": "application/json",
				"mcp-session-id": "drop-me",
			},
		});
		const ctx = {
			caller: { userId: "u1", via: "bearer" as const },
			request: req,
		};

		const r1 = await tools[0].run(
			{ billing_account_id: ACCOUNT_ID, interval: "1D" },
			ctx,
		);
		expect(r1).toEqual({ status: 404, body: { error: "not_found" } });

		const r2 = await tools[1].run({ billing_account_id: ACCOUNT_ID }, ctx);
		expect(r2).toEqual({ status: 200, body: { algorithms: [] } });

		const r3 = await tools[2].run(
			{ billing_account_id: ACCOUNT_ID, window_minutes: 60 },
			ctx,
		);
		expect(r3).toEqual({ status: 404, body: { error: "not_found" } });

		expect(seenUrls).toEqual([
			`https://poly.example/api/v1/poly/account/portfolio-snapshot?billing_account_id=${ACCOUNT_ID}&interval=1D`,
			`https://poly.example/api/v1/poly/account/algorithms?billing_account_id=${ACCOUNT_ID}`,
			`https://poly.example/api/v1/poly/account/maker-status?billing_account_id=${ACCOUNT_ID}&window_minutes=60`,
		]);
	});

	it("knowledge_contribution_status delegates via POST with JSON content-type and registers cleanly", async () => {
		let captured: {
			method: string;
			url: string;
			auth: string | null;
			contentType: string | null;
			sessionId: string | null;
			body: unknown;
		} | null = null;
		const tools = polyMcpExtraTools({
			contributionsStatus: async (req: Request) => {
				captured = {
					method: req.method,
					url: req.url,
					auth: req.headers.get("authorization"),
					contentType: req.headers.get("content-type"),
					sessionId: req.headers.get("mcp-session-id"),
					body: await req.json(),
				};
				return NextResponse.json({
					checkedAt: "2026-12-30T20:00:00.000Z",
					mainCommit: null,
					truncated: false,
					summary: {
						total: 1,
						openClean: 1,
						openConflicted: 0,
						openOther: 0,
						merged: 0,
						closed: 0,
						notFound: 0,
					},
					items: [],
				});
			},
		});

		const statusTool = tools.find(
			(t) => t.name === "knowledge_contribution_status",
		);
		expect(statusTool).toBeDefined();
		expect(statusTool?.authority).toBeUndefined();
		expect(statusTool?.annotations?.readOnlyHint).toBe(true);
		expect(
			KnowledgeContributionStatusArgsSchema.safeParse({
				ids: ["contrib-1"],
				includeOpen: false,
				checkMerge: true,
			}).success,
		).toBe(true);
		expect(
			KnowledgeContributionStatusArgsSchema.safeParse({
				ids: Array.from({ length: 51 }, (_, i) => `contrib-${i}`),
			}).success,
		).toBe(false);

		const res = await statusTool?.run(
			{ ids: ["contrib-1"], checkMerge: true },
			{
				caller: { userId: "u1", via: "bearer" as const },
				request: new Request("https://poly.example/api/v1/mcp", {
					method: "POST",
					headers: {
						authorization: "Bearer tok",
						"content-type": "application/json",
						"mcp-session-id": "drop-me",
					},
				}),
			},
		);
		expect(res?.status).toBe(200);
		expect(captured).toEqual({
			method: "POST",
			url: "https://poly.example/api/v1/knowledge/contributions/status",
			auth: "Bearer tok",
			contentType: "application/json",
			sessionId: null,
			body: { ids: ["contrib-1"], checkMerge: true },
		});

		expect(() =>
			createNodeMcpHandler({
				serverInfo: { name: "poly-mcp-test", version: "0.0.0" },
				reads: new Proxy({} as never, {
					get: () => async () => ({ status: 200, body: {} }),
				}),
				writes: new Proxy({} as never, {
					get: () => async () => ({ status: 200, body: {} }),
				}),
				extraTools: tools,
				authorizeRoute: async () => ({ decision: "allow" }),
				routeAttribution: (id) => ({ userId: id }),
				log: { info: () => undefined, warn: () => undefined },
			}),
		).not.toThrow();
	});

	it("research MCP tools delegate list and run read (with params.runId + projections) as read-only", async () => {
		const seen: Array<{ url: string; runId?: string }> = [];
		const tools = polyMcpExtraTools({
			researchRunsList: async (req) => {
				seen.push({ url: req.url });
				return NextResponse.json({ runs: [], note: "ok" }, { status: 200 });
			},
			researchRunRead: async (req, context) => {
				const resolved = await context?.params;
				seen.push({ url: req.url, runId: resolved?.runId });
				return NextResponse.json({ runId: resolved?.runId }, { status: 200 });
			},
		});

		const listTool = tools.find((t) => t.name === "poly_research_runs_list");
		const readTool = tools.find((t) => t.name === "poly_research_run_read");
		expect(listTool?.authority).toBeUndefined();
		expect(readTool?.authority).toBeUndefined();
		expect(listTool?.annotations?.readOnlyHint).toBe(true);
		expect(readTool?.annotations?.readOnlyHint).toBe(true);

		expect(
			PolyResearchRunsListArgsSchema.safeParse({
				limit: 100,
				workItemId: "task.1791071447",
			}).success,
		).toBe(true);
		expect(
			PolyResearchRunsListArgsSchema.safeParse({ limit: 101 }).success,
		).toBe(false);
		expect(
			PolyResearchRunReadArgsSchema.safeParse({ runId: "not-a-uuid" }).success,
		).toBe(false);
		expect(
			PolyResearchRunReadArgsSchema.safeParse({
				runId: ACCOUNT_ID,
				fields: "meta",
			}).success,
		).toBe(true);

		const ctx = {
			caller: { userId: "u1", via: "bearer" as const },
			request: new Request("https://poly.example/api/v1/mcp", {
				method: "POST",
				headers: {
					authorization: "Bearer tok",
					"content-type": "application/json",
				},
			}),
		};
		await listTool?.run(
			{ limit: 10, workItemId: "task.1791071447", label: "smoke" },
			ctx,
		);
		await readTool?.run(
			{ runId: ACCOUNT_ID, path: "nested.items.1", includeOutput: false },
			ctx,
		);
		await readTool?.run(
			{ runId: ACCOUNT_ID, fields: "meta", includeOutput: true },
			ctx,
		);

		expect(seen).toEqual([
			{
				url: "https://poly.example/api/v1/poly/backtest/research?limit=10&label=smoke&workItemId=task.1791071447",
			},
			{
				url: `https://poly.example/api/v1/poly/backtest/research/${ACCOUNT_ID}?path=nested.items.1`,
				runId: ACCOUNT_ID,
			},
			{
				url: `https://poly.example/api/v1/poly/backtest/research/${ACCOUNT_ID}?fields=meta&include=output`,
				runId: ACCOUNT_ID,
			},
		]);
	});
});
