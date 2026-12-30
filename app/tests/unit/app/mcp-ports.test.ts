// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { composeAgentRoutes } from "@cogni/agent-grants";
import {
	COGNITION_EXCLUDED_FIELDS,
	MCP_WRITE_TOOL_AUTHORITY,
	NODE_MCP_EVENTS,
	projectCognitionEnvelope,
} from "@cogni-dao/node-mcp";
import { NextResponse } from "next/server";
import { describe, expect, it } from "vitest";
import {
	KnowledgeSearchArgsSchema,
	narrowPolySkills,
	PolyAlgorithmsArgsSchema,
	PolyMakerStatusArgsSchema,
	PolyPortfolioSnapshotArgsSchema,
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
});
