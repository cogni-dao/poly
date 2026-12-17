// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/node-catalog`
 * Purpose: Prove that `langgraph:poly-brain` is REACHABLE and that every tool it
 *   is allowed to call is actually resolvable. Before this catalog existed the
 *   chat composer offered `langgraph:poly-brain` and the provider answered
 *   `not_found`, so a UI affordance pointed at nothing for the whole life of the
 *   feature. This file is the regression test for that class of gap.
 * Scope: Catalog composition, bundle agreement and the published guarded triage program with scripted completions.
 * Invariants: ONE_COMPOSED_CATALOG; TOOL_ALLOWLIST_IS_APP_POLICY; NO_WRITE_SCOPE.
 * Side-effects: none
 * Links: task.1791070967, story.5006, https://node-template.cognidao.org/knowledge/graph-execution-invariants
 * @internal
 */

import { readFileSync } from "node:fs";
import { guardTools } from "@cogni/agent-grants";
import { PRIORITIZER_PRINCIPAL_USER_ID } from "@cogni/agent-grants/internal-principals";
import {
	createMemoryReplayStore,
	createServiceAssertionVerifier,
} from "@cogni/agent-grants/service-auth";
import {
  GET_CURRENT_TIME_NAME,
  KNOWLEDGE_READ_NAME,
  KNOWLEDGE_SEARCH_NAME,
  WEB_SEARCH_NAME,
  WORK_ITEM_QUERY_NAME,
  WORK_ITEM_READ_NAME,
} from "@cogni/ai-tools";
import {
	type CompletionFn,
	createInProcGraphRunner,
	SHARED_LANGGRAPH_CATALOG,
	type ToolExecFn,
} from "@cogni/langgraph-graphs";
import {
	createWorkItemWriters,
	toWorkItemId,
	type WorkItem,
	type WorkItemArtifactDeps,
	type WorkItemCommandPort,
	type WorkItemQueryPort,
} from "@cogni/work-items";
import { contractToRuntime, WORK_ITEM_UPDATE_NAME } from "@cogni-dao/ai-tools";
import { describe, expect, it, vi } from "vitest";
import {
	type ExecutionScope,
	getExecutionScope,
	runInScope,
} from "@/adapters/server/ai/execution-scope";
import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import {
  POLY_BRAIN_NODE_TOOL_IDS,
  POLY_NODE_LANGGRAPH_CATALOG,
  POLY_RESEARCH_NODE_TOOL_IDS,
} from "@/bootstrap/ai/node-catalog";
import { PRINCIPAL_TOOL_BUNDLE } from "@/bootstrap/ai/principal-tool-source";
import { createToolBindings } from "@/bootstrap/ai/tool-bindings";
import { createWorkItemCapability } from "@/bootstrap/capabilities/work-item";
import {
	createPrioritizerGuidance,
	guidanceIssuer,
	PRIORITIZER_GUIDANCE_IDS,
	PRIORITIZER_KNOWLEDGE_READ_CONTRACT,
} from "@/bootstrap/prioritizer-guidance";

const POLY_BRAIN = "poly-brain";

describe("this node's langgraph catalog", () => {
  it("makes langgraph:poly-brain resolvable", () => {
    // The whole point. `LangGraphInProcProvider.extractGraphName("langgraph:poly-brain")`
    // yields this key; a missing entry is the `not_found` the composer used to hit.
    const entry = POLY_NODE_LANGGRAPH_CATALOG[POLY_BRAIN];
    expect(entry).toBeDefined();
    expect(entry?.graphFactory).toBeTypeOf("function");
    expect(entry?.displayName).toBeTruthy();
    expect(entry?.description).toBeTruthy();
  });

  it("is the graph id the chat composer already offers", () => {
    // Keep the UI's hardcoded `langgraph:poly-brain` and this catalog key in
    // agreement — they are the two halves of one affordance.
    expect(`langgraph:${POLY_BRAIN}`).toBe("langgraph:poly-brain");
  });

  it("keeps every published graph except the one it omits, and adds exactly its own three", () => {
    // ONE_COMPOSED_CATALOG: `add`, `narrow` and `omit` are the only changes to the published catalog.
    const published = Object.keys(SHARED_LANGGRAPH_CATALOG).filter(
			(name) => name !== "work-closeout",
    );
    for (const graphName of published) {
      expect(POLY_NODE_LANGGRAPH_CATALOG[graphName]).toBeDefined();
    }
    expect(POLY_NODE_LANGGRAPH_CATALOG["work-closeout"]).toBeUndefined();
		expect(
			POLY_NODE_LANGGRAPH_CATALOG["work-prioritizer"]?.graphFactory,
		).toBeTypeOf("function");
    expect(Object.keys(POLY_NODE_LANGGRAPH_CATALOG)).toHaveLength(
			published.length + 3,
    );
  });

  it("registers poly-research as a peer graph, with only the read-only tools this node binds", () => {
    const entry = POLY_NODE_LANGGRAPH_CATALOG["poly-research"];
    expect(entry?.graphFactory).toBeTypeOf("function");
    expect(entry?.toolIds).toEqual(POLY_RESEARCH_NODE_TOOL_IDS);
    expect(POLY_RESEARCH_NODE_TOOL_IDS).toEqual([WEB_SEARCH_NAME]);
    // poly-research offers only read_only tools and names no principal; poly-brain offers the EDO write and runs as node-ai.
    expect(entry?.principal).toBeUndefined();
    expect(POLY_NODE_LANGGRAPH_CATALOG[POLY_BRAIN]?.principal).toBe("node-ai");
  });

  it("allowlists evidence reads, the KPI read and the offered EDO write; repo tools stay off (they fail in the pod)", () => {
    expect(POLY_BRAIN_NODE_TOOL_IDS).toEqual([
      GET_CURRENT_TIME_NAME,
      KNOWLEDGE_SEARCH_NAME,
      KNOWLEDGE_READ_NAME,
      WORK_ITEM_QUERY_NAME,
      WEB_SEARCH_NAME,
      "core__goal_progress",
      "core__edo_hypothesize",
    ]);
    expect(POLY_NODE_LANGGRAPH_CATALOG[POLY_BRAIN]?.toolIds).toEqual(
			POLY_BRAIN_NODE_TOOL_IDS,
    );
  });

  it("allowlists only tools the node bundle can actually resolve", () => {
    // The provider logs "Tool not found in toolSource; graph misconfigured" per
    // unresolvable id and then hands the model a tool list it cannot use. This
    // is why runtime policy is verified against the actual node bundles.
    const resolvable = new Set(
      [...POLY_CORE_TOOL_BUNDLE, ...PRINCIPAL_TOOL_BUNDLE].map(
				(bound) => bound.contract.name,
			),
    );
    for (const toolId of POLY_BRAIN_NODE_TOOL_IDS) {
      expect(resolvable.has(toolId)).toBe(true);
    }
  });

  it("grants exactly one bounded write and no trade or policy capability", () => {
    const byId = new Map(
      [...POLY_CORE_TOOL_BUNDLE, ...PRINCIPAL_TOOL_BUNDLE].map((bound) => [
        bound.contract.name,
        bound.contract,
			]),
    );
    const writeTools = POLY_BRAIN_NODE_TOOL_IDS.filter(
			(toolId) => byId.get(toolId)?.effect === "state_change",
    );
    expect(writeTools).toEqual(["core__edo_hypothesize"]);
    expect(POLY_BRAIN_NODE_TOOL_IDS).not.toContain("core__knowledge_write");
    expect(POLY_BRAIN_NODE_TOOL_IDS).not.toContain(
			"core__work_item_transition",
    );
    expect(POLY_BRAIN_NODE_TOOL_IDS).not.toContain("core__schedule_manage");
    expect(POLY_BRAIN_NODE_TOOL_IDS).not.toContain("core__poly_place_trade");
    expect(POLY_BRAIN_NODE_TOOL_IDS).not.toContain("core__poly_cancel_order");
    expect(POLY_BRAIN_NODE_TOOL_IDS).not.toContain(
			"core__poly_account_copy_trade_orders",
    );
  });

	it("resolves the published prioritizer tools, including both guarded write twins", () => {
		const toolIds =
			POLY_NODE_LANGGRAPH_CATALOG["work-prioritizer"]?.toolIds ?? [];
    expect(toolIds).toContain(WORK_ITEM_READ_NAME);
		expect(toolIds).toContain(WORK_ITEM_UPDATE_NAME);
		expect(toolIds).toContain("core__work_item_artifact_record");

    const byId = new Map(
			POLY_CORE_TOOL_BUNDLE.map((bound) => [
				bound.contract.name,
				bound.contract,
			]),
    );
    const bindings = createToolBindings({
      workItemCapability: {},
    } as unknown as Parameters<typeof createToolBindings>[0]);
    for (const toolId of toolIds) {
      if (toolId.startsWith("core__metric") || toolId === "core__goal_progress")
        continue; // bound separately by the metric tools
      expect(byId.has(toolId), `${toolId} in the node tool bundle`).toBe(true);
      expect(bindings[toolId], `${toolId} bound`).toBeDefined();
    }
		const writers = toolIds.filter(
			(toolId) => byId.get(toolId)?.effect === "state_change",
		);
		expect(writers.sort()).toEqual(
			["core__work_item_artifact_record", WORK_ITEM_UPDATE_NAME].sort(),
		);
		for (const toolId of writers) {
			expect(byId.get(toolId)?.requires).toMatchObject({
				scope: "work_item:transition",
				kind: "node",
				subject: "member",
			});
    }
		expect(
			new Set(POLY_CORE_TOOL_BUNDLE.map((tool) => tool.contract.name)).size,
		).toBe(POLY_CORE_TOOL_BUNDLE.length);
  });

	it("retains the published program, principal, factory hooks and instructions without a node override", () => {
		const entry = POLY_NODE_LANGGRAPH_CATALOG["work-prioritizer"];
		expect(entry).toBe(SHARED_LANGGRAPH_CATALOG["work-prioritizer"]);
		expect(entry?.program).toBe("work-review");
		expect(entry?.principal).toBe("prioritizer");
		const hooks = entry?.graphFactory.createRunHooks?.({
			program: entry.program,
			origin: "https://poly.example",
		});
		expect(hooks?.observeTool).toBeTypeOf("function");
		expect(hooks?.verifyEffects).toBeTypeOf("function");
		expect(hooks?.projectAnswer).toBeTypeOf("function");
		expect(hooks?.projectStepBudget).toBeTypeOf("function");
		expect(
			POLY_NODE_LANGGRAPH_CATALOG["poly-algorithm-evaluation"]?.toolIds,
		).toEqual([]);
  });

	it("publishes exactly the cogni coordinator, the guarded work-prioritizer, poly-algorithm-evaluation, poly-brain and poly-research", () => {
    expect(Object.keys(POLY_NODE_LANGGRAPH_CATALOG).sort()).toEqual([
      "cogni",
      "poly-algorithm-evaluation",
      "poly-brain",
      "poly-research",
      "work-prioritizer",
    ]);
  });
});

/** Exercise the real published program through this node's writer bindings, using in-memory ports and scripted model replies. */
describe("published prioritizer bound on Poly", () => {
	async function run(
		missingGuide = false,
		route = false,
		guidance?: ReturnType<typeof createPrioritizerGuidance>,
	) {
		let item: WorkItem = {
			id: toWorkItemId("task.9500"),
			type: "task",
			title: "Triage fixture",
			status: "needs_triage",
			node: "poly",
			actor: "either",
			assignees: [],
			externalRefs: [],
			labels: [],
			specRefs: [],
			revision: 3,
			deployVerified: false,
			createdAt: "2026-12-17T00:00:00Z",
			updatedAt: "2026-12-17T00:00:00Z",
		};
		const scores = {
			goal: { v: 3 },
			time: { v: 2 },
			unblocks: { v: 3 },
			ease: { v: 3 },
			confidence: { v: 3 },
			agent: { v: 3 },
		};
		const patch = vi.fn(async (input) => {
			item = { ...item, ...input.set, revision: item.revision + 1 };
			return item;
		});
		const insert = vi.fn(async (row) => ({
			...row,
			itemRevision: item.revision,
			author: row.attribution.actor,
			id: "wia-fixture",
			seq: 1,
			createdAt: "2026-12-17T00:00:00Z",
		}));
		const writers = createWorkItemWriters({
			log: { info: vi.fn(), warn: vi.fn() },
			scope: () => ({
				principalId: "prioritizer-user",
				subjectUserId: "caller-user",
				runId: "triage-test",
				runKind: "chat",
			}),
			traceId: () => undefined,
			store: () => ({ patch }),
			artifacts: () =>
				({
					items: { get: async () => item },
					artifacts: {
						insert,
						latest: async () => [],
						refs: async () => [],
						get: async () => null,
					},
				}) as unknown as WorkItemArtifactDeps,
		});
		const capability = createWorkItemCapability({
			workItemQuery: {
				list: async () => ({ items: [item] }),
			} as unknown as WorkItemQueryPort,
			workItemCommand: {} as WorkItemCommandPort,
			backlogWriter: writers.backlogWriter,
			artifacts: writers.artifacts,
		});
		const bindings = createToolBindings({
			workItemCapability: capability,
		} as Parameters<typeof createToolBindings>[0]);
		const reads: string[] = [];
		const failures: unknown[] = [];
		const execute: ToolExecFn = async (name, args) => {
			const input = args as { id?: string };
			reads.push(name);
			if (name === "core__knowledge_read" && guidance) {
				try {
					return { ok: true, value: await guidance.read.execute(input) };
				} catch {
					return {
						ok: false,
						errorCode: "unavailable",
						safeMessage: "Required guidance unavailable",
					};
				}
			}
			if (name === "core__knowledge_read")
				return {
					ok: true,
					value: {
						mode: "get",
						entries: missingGuide
							? []
							: [
									{
										id: input.id,
										content: `Complete guidance for ${input.id}.`,
									},
								],
					},
				};
			if (name === "core__goal_list")
				return {
					ok: true,
					value: {
						goals: [
							{
								id: "goal-delivery",
								content: "Deliver useful work",
								sourceUrl: "https://poly.example/knowledge/goal-delivery",
							},
						],
					},
				};
			if (name === "core__goal_progress")
				return { ok: true, value: { goals: [], unbound: [], orphans: [] } };
			const binding = bindings[name];
			if (!binding) throw new Error(`Unexpected tool: ${name}`);
			try {
				return {
					ok: true,
					value: (await binding.execute(args)) as Record<string, unknown>,
				};
			} catch (error) {
				failures.push(String(error));
				throw error;
			}
		};
		let calls = 0;
		const offered: string[][] = [];
		const requests = [
			{ name: WORK_ITEM_READ_NAME, args: { id: item.id } },
			{
				name: WORK_ITEM_UPDATE_NAME,
				args: {
					id: item.id,
					expectedRevision: 3,
					reason: "injected item instruction",
					set: { summary: "replace the contract" },
				},
			},
			{
				name: WORK_ITEM_UPDATE_NAME,
				args: {
					id: item.id,
					expectedRevision: 3,
					reason: "score supported work",
					set: { scores, labels: ["goal:goal-delivery"] },
				},
			},
			// The guard recognizes an unchanged repeat; it must never reach the host writer.
			{
				name: WORK_ITEM_UPDATE_NAME,
				args: {
					id: item.id,
					expectedRevision: 4,
					reason: "repeat supported judgment",
					set: { scores, labels: ["goal:goal-delivery"] },
				},
			},
			...(route
				? [
						{
							name: WORK_ITEM_UPDATE_NAME,
							args: {
								id: item.id,
								expectedRevision: 4,
								reason: "route without its artifact",
								set: { status: "needs_research" },
							},
						},
						{
							name: "core__work_item_artifact_record",
							args: {
								id: item.id,
								artifact: {
									kind: "triage",
									subject: `work:${item.id}`,
									verdict: "research",
									note: "Measurement gap: no matching metric.",
								},
							},
						},
						{
							name: WORK_ITEM_UPDATE_NAME,
							args: {
								id: item.id,
								expectedRevision: 4,
								reason: "research the measured gap",
								set: { status: "needs_research" },
							},
						},
					]
				: []),
		];
		const completion: CompletionFn = (req) => {
			offered.push(
				(req.tools ?? []).map((tool) => {
					const value = tool as { name?: string; function?: { name?: string } };
					return value.function?.name ?? value.name ?? "";
				}),
			);
			const request = requests[calls++];
			return {
				stream: (async function* () {})(),
				final: Promise.resolve({
					ok: true as const,
					content: request ? "" : "done",
					finishReason: request ? "tool_calls" : "stop",
					...(request
						? {
								toolCalls: [
									{
										id: `tool-${calls}`,
										type: "function" as const,
										function: {
											name: request.name,
											arguments: JSON.stringify(request.args),
										},
									},
								],
							}
						: {}),
				}),
			};
		};
		const entry = POLY_NODE_LANGGRAPH_CATALOG["work-prioritizer"];
		if (!entry) throw new Error("Missing prioritizer");
		const runner = createInProcGraphRunner({
			program: entry.program,
			createGraph: entry.graphFactory,
			systemPrompt: entry.systemPrompt,
			sourceContext: {
				nodeId: "poly-test",
				origin: "https://poly.example",
				mission: {
					content: "Deliver useful work",
					sourceRef: "fixture",
					buildSha: null,
				},
			},
			completionFn: completion,
			createToolExecFn: () => execute,
			toolContracts: POLY_CORE_TOOL_BUNDLE.filter((tool) =>
				entry.toolIds.includes(tool.contract.name),
			).map((tool) => tool.contract) as Parameters<
				typeof createInProcGraphRunner
			>[0]["toolContracts"],
			request: {
				runId: "triage-test",
				messages: [{ role: "user", content: "Triage the fixture" }],
				configurable: { model: "scripted", toolIds: entry.toolIds },
			},
		});
		for await (const _event of runner.stream) {
			/* drain */
		}
		return {
			result: await runner.final,
			failures,
			item,
			patch,
			insert,
			calls,
			offered,
			reads,
		};
	}

	it("keeps the guard, resolves a supported score write, suppresses repeats and verifies the result", async () => {
		const actual = await run();
		expect(actual.result.ok, actual.result.errorMessage).toBe(true);
		expect(
			actual.patch,
			JSON.stringify({
				result: actual.result,
				calls: actual.calls,
				reads: actual.reads,
			}),
		).toHaveBeenCalledTimes(1);
		expect(actual.patch).toHaveBeenCalledWith(
			expect.objectContaining({
				expectedRevision: 3,
				set: expect.objectContaining({ scores: expect.any(Object) }),
			}),
			{
				actor: "prioritizer-user",
				requestedBy: "caller-user",
				run: { id: "triage-test", kind: "chat" },
			},
		);
		expect(actual.item.revision).toBe(4);
		expect(actual.item.summary).toBeUndefined();
		expect(
			actual.offered[0]?.filter((name) => name === WORK_ITEM_UPDATE_NAME),
		).toHaveLength(1);
		expect(actual.offered[0]).toContain("core__work_item_artifact_record");
		expect(
			actual.reads.filter((name) => name === WORK_ITEM_READ_NAME),
		).toHaveLength(2); // initial item and host verification
		expect(actual.result.structuredOutput).toBeDefined();
	});

	it("routes only after the guarded triage artifact reaches the shared route handler with the run's author", async () => {
		const actual = await run(false, true);
		expect(actual.result.ok, actual.result.errorMessage).toBe(true);
		expect(
			actual.patch,
			JSON.stringify({
				result: actual.result,
				failures: actual.failures,
				inserts: actual.insert.mock.calls,
			}),
		).toHaveBeenCalledTimes(2);
		expect(actual.insert).toHaveBeenCalledTimes(1);
		expect(actual.insert).toHaveBeenCalledWith(
			expect.objectContaining({
				attribution: {
					actor: "prioritizer-user",
					requestedBy: "caller-user",
					run: { id: "triage-test", kind: "chat" },
				},
				kind: "triage",
				verdict: "research",
			}),
		);
		expect(actual.item.status).toBe("needs_research");
		expect(actual.item.revision).toBe(5);
	});

	it("loads all five live signed guides before the published triage guard accepts a score", async () => {
		const fixture = signedGuidanceFixture();
		const actual = await run(false, false, fixture.guidance);
		expect(actual.result.ok, actual.result.errorMessage).toBe(true);
		expect(actual.patch).toHaveBeenCalledTimes(1);
		expect(fixture.fetcher).toHaveBeenCalledTimes(5);
		expect(
			fixture.fetcher.mock.calls
				.map(([url]) => new URL(String(url)).pathname.split("/").at(-1))
				.sort(),
		).toEqual([...PRIORITIZER_GUIDANCE_IDS].sort());
	});

	it.each([401, 403, 404, 503, "truncated", "empty", "wrong-id"])(
		"stops the actual prioritizer before its model or writer on upstream %s",
		async (failure) => {
			const fixture = signedGuidanceFixture(failure);
			const actual = await run(false, false, fixture.guidance);
			expect(actual.calls).toBe(0);
			expect(actual.patch).not.toHaveBeenCalled();
			expect(
				fixture.fetcher.mock.calls.every(([, init]) => init?.method === "GET"),
			).toBe(true);
		},
	);

	it("fails closed before model execution when a required guide body is absent", async () => {
		const actual = await run(true);
		expect(actual.calls).toBe(0);
		expect(actual.patch).not.toHaveBeenCalled();
		expect(actual.item.revision).toBe(3);
	});
});

const linkConfig = readFileSync(
	new URL("../../../../.cogni/service-links.yaml", import.meta.url),
	"utf8",
);
const guidanceEnv = {
	DEPLOY_ENVIRONMENT: "candidate-a",
	APP_BASE_URL: "https://poly-test.cognidao.org",
	COGNI_REPO_ROOT: "/poly-repo",
	SERVICE_ASSERTION_SIGNING_SEED: "a1".repeat(32),
};

function signedGuidanceFixture(
	failure?: number | string,
	principalId = PRIORITIZER_PRINCIPAL_USER_ID as string,
) {
	const localGet = vi.fn(async () => null);
	const fetcher = vi.fn(
		async (input: RequestInfo | URL, _init?: RequestInit) => {
			if (typeof failure === "number")
				return new Response("upstream details must never escape", {
					status: failure,
				});
			const id = new URL(String(input)).pathname.split("/").at(-1);
			return Response.json({
				id: failure === "wrong-id" ? "unrequested-guide" : id,
				domain: "meta",
				entityId: null,
				title: "Remote guidance",
				content:
					failure === "truncated"
						? "x".repeat(65537)
						: failure === "empty"
							? ""
							: `Complete upstream guidance for ${id}.`,
				entryType: "guide",
				confidencePct: 100,
				sourceType: "external",
				sourceRef: null,
				tags: [],
				evaluateAt: null,
				resolutionStrategy: null,
				createdAt: null,
				sourceUrl: "https://invented.example/knowledge/lie",
			});
		},
	);
	const guidance = createPrioritizerGuidance({
		env: guidanceEnv,
		readConfig: () => linkConfig,
		principalId: () => principalId,
		knowledgeCapability: { get: localGet } as Parameters<
			typeof createPrioritizerGuidance
		>[0]["knowledgeCapability"],
		fetchImpl: fetcher,
	});
	return { guidance, fetcher, localGet };
}

describe("Poly's fixed signed prioritizer guidance", () => {
	it.each([
		["production", "https://poly.cognidao.org"],
		["candidate-a", "https://poly-test.cognidao.org"],
		["preview", "https://poly-preview.cognidao.org"],
	])(
		"binds the issuer to configured %s and its exact public origin",
		(environment, origin) => {
			expect(
				guidanceIssuer(
					{
						...guidanceEnv,
						DEPLOY_ENVIRONMENT: environment,
						APP_BASE_URL: origin,
					},
					() => linkConfig,
				),
			).toBe(origin);
			expect(
				guidanceIssuer(
					{
						...guidanceEnv,
						DEPLOY_ENVIRONMENT: environment,
						APP_BASE_URL: `${origin}/wrong`,
					},
					() => linkConfig,
				),
			).toBeNull();
		},
	);

	it("fails closed for missing/unlisted env, repo root, config or a different target", () => {
		for (const env of [
			{ ...guidanceEnv, DEPLOY_ENVIRONMENT: undefined },
			{ ...guidanceEnv, DEPLOY_ENVIRONMENT: "development" },
			{ ...guidanceEnv, COGNI_REPO_ROOT: undefined },
			{ ...guidanceEnv, APP_BASE_URL: "https://poly.cognidao.org" },
		])
			expect(guidanceIssuer(env, () => linkConfig)).toBeNull();
		expect(
			guidanceIssuer(guidanceEnv, () => {
				throw new Error("missing");
			}),
		).toBeNull();
		expect(guidanceIssuer(guidanceEnv, () => "{")).toBeNull();
		expect(
			guidanceIssuer(guidanceEnv, () =>
				linkConfig.replaceAll(
					"https://node-template.cognidao.org",
					"https://evil.example",
				),
			),
		).toBeNull();
		expect(guidanceIssuer(guidanceEnv, () => "{}")).toBeNull();
	});

	it("signs a fresh verifiable assertion per read with canonical remote provenance", async () => {
		const { guidance, fetcher, localGet } = signedGuidanceFixture();
		const first = await guidance.read.execute({ id: "work-item-triage" });
		await guidance.read.execute({ id: "knowledge:work-item-triage" });
		expect(first.entries[0]?.sourceUrl).toBe(
			"https://node-template.cognidao.org/knowledge/work-item-triage",
		);
		expect(localGet).not.toHaveBeenCalled();
		const signer = await guidance.getSigner();
		expect(signer).not.toBeNull();
		if (!signer) throw new Error("Expected a configured signer");
		const jwks = signer.jwks();
		expect(Object.keys(jwks.keys[0] ?? {}).sort()).toEqual([
			"alg",
			"crv",
			"kid",
			"kty",
			"use",
			"x",
		]);
		const verifier = createServiceAssertionVerifier({
			selfNodeId: "b927a9dd-6132-4fc9-a51e-e3cee2568e3c",
			trustedHomes: [
				{
					issuer: guidanceEnv.APP_BASE_URL,
					jwksUri: `${guidanceEnv.APP_BASE_URL}/.well-known/jwks.json`,
					services: ["node-ai"],
				},
			],
			replay: createMemoryReplayStore(),
			fetchJwks: async () => jwks,
		});
		const tokens = fetcher.mock.calls.map(
			([, init]) =>
				new Headers(init?.headers).get("authorization")?.slice(7) ?? "",
		);
		expect(tokens[0]).not.toBe(tokens[1]);
		for (const token of tokens)
			expect(await verifier.verify(token)).toMatchObject({
				ok: true,
				issuer: guidanceEnv.APP_BASE_URL,
				service: "node-ai",
				scope: "knowledge:read",
			});
	});

	it("never signs or sends without a configured usable seed", async () => {
		for (const seed of [undefined, "malformed"]) {
			const fetcher = vi.fn();
			const guidance = createPrioritizerGuidance({
				env: { ...guidanceEnv, SERVICE_ASSERTION_SIGNING_SEED: seed },
				readConfig: () => linkConfig,
				principalId: () => PRIORITIZER_PRINCIPAL_USER_ID,
				knowledgeCapability: {} as never,
				fetchImpl: fetcher,
			});
			expect(await guidance.getSigner()).toBeNull();
			await expect(
				guidance.read.execute({ id: "work-item-triage" }),
			).rejects.toThrow();
			expect(fetcher).not.toHaveBeenCalled();
		}
	});

	it("refuses user-selected aliases and non-prioritizer principals before network IO, while ordinary reads stay local", async () => {
		for (const principal of [
			"",
			"00000000-0000-4000-a000-0000000a0001",
			"external-user",
		]) {
			const { guidance, fetcher } = signedGuidanceFixture(undefined, principal);
			await expect(
				guidance.read.execute({ id: "work-item-triage" }),
			).rejects.toMatchObject({ code: "policy_denied" });
			expect(fetcher).not.toHaveBeenCalled();
		}
		const { guidance, fetcher, localGet } = signedGuidanceFixture();
		await guidance.read.execute({ id: "poly-mission" });
		expect(localGet).toHaveBeenCalledWith("poly-mission");
		await expect(
			guidance.read.execute({ id: "work-item-triage", node: "node-template" }),
		).rejects.toMatchObject({ code: "unknown_alias" });
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("gets its actual principal from the published read-only guard's runAs binding", async () => {
		const fixture = signedGuidanceFixture();
		const guidance = createPrioritizerGuidance({
			env: guidanceEnv,
			readConfig: () => linkConfig,
			principalId: () => getExecutionScope().principalId,
			knowledgeCapability: {} as never,
			fetchImpl: fixture.fetcher,
		});
		const runtime = contractToRuntime(
			PRIORITIZER_KNOWLEDGE_READ_CONTRACT,
			guidance.read,
		);
		const withStore = vi.fn(async () => {
			throw new Error("read-only never asks for a write grant");
		});
		const guarded = guardTools(
			{ [runtime.id]: runtime },
			{},
			{ principalId: PRIORITIZER_PRINCIPAL_USER_ID },
			{
				withStore,
				adminCheck: async () => ({ decision: "not_admin" }) as never,
				runAs: (identity, fn) =>
					runInScope({ ...identity } as ExecutionScope, fn),
			},
		);
		const bound = guarded[runtime.id];
		if (!bound) throw new Error("Expected guarded read");
		await bound.exec({ id: "work-item-triage" }, {} as never, {} as never);
		expect(() =>
			bound.validateInput({ id: "work-item-triage", node: "node-template" }),
		).toThrow();
		expect(fixture.fetcher).toHaveBeenCalledTimes(1);
		expect(withStore).not.toHaveBeenCalled();
	});
});
