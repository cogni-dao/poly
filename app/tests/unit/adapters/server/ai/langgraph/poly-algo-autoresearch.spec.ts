// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/ai/langgraph/poly-algo-autoresearch`
 * Purpose: The algorithm autoresearch program runs on the shared in-process provider: the parent delegates to its researcher, the researcher runs on the flash model with read-only tools, and a scheduled tick without the write lock spends no model call.
 * Scope: Real composed catalog, real tool contracts, real package provider and harness; the model and the search backend are scripted fakes. Does NOT call an LLM or a network, and says nothing about real-model judgment.
 * Invariants:
 *   - PARENT_DELEGATES_CHILD_READS: one `task` call reaches the researcher, which searches and answers
 *   - CHILD_ON_FLASH_WITHOUT_WRITES: the researcher's model is the flash tier and it is never offered an EDO write or `task`
 *   - LOCKED_TICK_IS_FREE: an unattended run whose writes are all withheld ends before any model call
 * Side-effects: none
 * Links: task.1791071039, https://poly.cognidao.org/knowledge/graph-poly-algorithm-evaluation
 * @internal
 */

import type { AiEvent } from "@cogni/ai-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/shared/ai/model-catalog.server", () => ({
  isModelAllowed: async () => true,
}));

import { runInScope } from "@/adapters/server/ai/execution-scope";
import {
  type CompletionUnitAdapter,
  LangGraphInProcProvider,
} from "@/adapters/server/ai/langgraph/inproc.provider";
import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import {
  composeToolSources,
  createFailureBugToolSource,
  createLaneReadToolSource,
  createPrincipalToolSource,
  FAILURE_BUG_TOOL_BUNDLE,
  LANE_READ_TOOL_BUNDLE,
  PRINCIPAL_TOOL_BUNDLE,
} from "@/bootstrap/ai/principal-tool-source";
import { POLY_NODE_LANGGRAPH_CATALOG } from "@/bootstrap/ai/node-catalog";
import {
  budgetToolSource,
  createRunToolBudget,
} from "@/bootstrap/ai/run-tool-limit";
import { createToolBindings } from "@/bootstrap/ai/tool-bindings";
import { createBoundToolSource } from "@/bootstrap/ai/tool-source.factory";
import type { GraphRunRequest } from "@/ports";

const USER = "dfa8570f-d487-4239-b40a-2e39ee4513f9";
const GRAPH = "poly-algorithm-evaluation";
const SEARCH = "core__web_search";
const ACCOUNT_READ = "core__poly_account_read";
const LANE_READ = "core__poly_lane_read";
const KNOWLEDGE_READ = "core__knowledge_read";
const RUN_MODEL = "gpt-oss-120b";
const FLASH_MODEL = "deepseek-v4-flash";
// The failure-bug write (task.1791071150) is a write too: the researcher child is never offered it.
const FAILURE_BUG = "core__poly_failure_bug_file";
const WRITES = [
  "core__edo_hypothesize",
  "core__edo_record_outcome",
  FAILURE_BUG,
];

const SCOPE = {
  actorUserId: USER,
  subjectUserId: USER,
  billing: { billingAccountId: "account", virtualKeyId: "key" },
  usageSource: "litellm" as const,
  llmService: {},
} as never;

type Unit = { model?: string; tools?: { function: { name: string } }[] };

function toolCall(name: string, args: unknown) {
  return {
    ok: true as const,
    content: "",
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: `call-${name}`,
        type: "function" as const,
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

type IndexEntry = {
  id: string;
  domain: string;
  entryType: string;
  useWhen: string;
};

async function run(options: {
  locked?: boolean;
  unattended?: boolean;
  governingIndex?: IndexEntry[];
  /** Give the run a tool-call fuse, wired as the app wires it. */
  toolBudget?: { max: number; grace: number };
}) {
  const live = !options.locked;
  const units: Unit[] = [];
  const searches: string[] = [];
  const completion = {
    executeCompletionUnit: vi.fn((unit: Unit) => {
      units.push(unit);
      const isChild = unit.model === FLASH_MODEL;
      const seen = units.filter((u) => (u.model === FLASH_MODEL) === isChild);
      const final = isChild
        ? seen.length === 1
          ? toolCall(SEARCH, { query: "queue position backtester" })
          : { ok: true as const, content: "hftbacktest", finishReason: "stop" }
        : seen.length === 1
          ? toolCall("task", {
              description: "Which open-source tool replays queue position?",
              subagent_type: "researcher",
            })
          : { ok: true as const, content: "done", finishReason: "stop" };
      return {
        stream: (async function* () {})() as AsyncIterable<AiEvent>,
        final: Promise.resolve(final),
      };
    }),
  } as unknown as CompletionUnitAdapter;
  const bindings = createToolBindings({
    webSearchCapability: {
      search: async (params: { query: string }) => {
        searches.push(params.query);
        return {
          results: [{ title: "t", url: "https://example.com", content: "c" }],
        };
      },
    },
  } as unknown as Parameters<typeof createToolBindings>[0]);
  // Composed exactly as the app composes a run: the principal-scoped account
  // read in front of the principal-free lane read (task.1791071166), in front of
  // the node's core tools.
  const tools = composeToolSources(
    createFailureBugToolSource({
      principalId: USER,
      resolveDb: () => ({}) as never,
      accountReadBindings: {} as never,
      workItems: () => ({}) as never,
      attribution: () => ({ actor: "node-ai" }),
      environment: () => "test",
      build: () => "test",
    }),
    composeToolSources(
      createPrincipalToolSource({
        principalId: USER,
        resolveDb: () => ({}) as never,
        accountReadBindings: {} as never,
      }),
      composeToolSources(
      createLaneReadToolSource({
        lanes: [{ lane: "preview", arms: ["reference-01"] }],
        fetchArmStamp: vi.fn(),
      }),
      createBoundToolSource(
        POLY_CORE_TOOL_BUNDLE.filter(
          (bound) =>
            bound.contract.name === SEARCH ||
            bound.contract.name === KNOWLEDGE_READ ||
            WRITES.includes(bound.contract.name)
        ),
        bindings
      )
      )
    )
  );
  const toolBundle = [
    ...POLY_CORE_TOOL_BUNDLE,
    ...PRINCIPAL_TOOL_BUNDLE,
    ...LANE_READ_TOOL_BUNDLE,
    ...FAILURE_BUG_TOOL_BUNDLE,
  ];
  const budget = options.toolBudget
    ? createRunToolBudget({ ...options.toolBudget, refusal: "stop" })
    : undefined;
  const provider = new LangGraphInProcProvider({
    catalog: POLY_NODE_LANGGRAPH_CATALOG,
    completion,
    tools,
    toolBundle,
    ...(budget
      ? {
          composeTools: () => ({
            tools: budgetToolSource(tools, budget),
            toolBundle,
            abortSignal: budget.signal,
          }),
        }
      : {}),
    sourceContext: async () => ({
      nodeId: "poly",
      origin: "https://poly.cognidao.org",
      mission: { content: "Poly", sourceRef: "fixture", buildSha: null },
      governingIndex: options.governingIndex ?? [],
    }),
    // `locked` is a fresh node: node-ai holds no edo:write row until an admin turns it on.
    authority: {
      resolvePrincipal: async (slug: string) => `${slug}-principal`,
      guardDeps: {
        withStore: async (fn: (store: unknown) => unknown) =>
          fn({
            liveScopes: async (_principal: string, scopes: readonly string[]) =>
              live ? [...scopes] : [],
            hasLiveRole: async () => live,
          }),
        adminCheck: async () => "denied" as const,
      },
    } as never,
  });
  const req = {
    runId: "run",
    graphId: `langgraph:${GRAPH}`,
    messages: [{ role: "user", content: "Scheduled autoresearch tick." }],
    modelRef: { providerKey: "platform", modelId: RUN_MODEL },
  } as unknown as GraphRunRequest;
  return runInScope(SCOPE, async () => {
    const result = provider.runGraph(req, {
      actorUserId: USER,
      ...(options.unattended ? { unattended: true as const } : {}),
    });
    for await (const _event of result.stream) {
      /* drain */
    }
    const offered = (unit: Unit | undefined) =>
      (unit?.tools ?? []).map((tool) => tool.function.name);
    return {
      final: await result.final,
      searches,
      // Everything the parent's first model call was given, as one string.
      parentFirstCall: JSON.stringify(
        units.find((u) => u.model !== FLASH_MODEL) ?? {}
      ),
      parent: units.filter((u) => u.model !== FLASH_MODEL).map(offered),
      child: units.filter((u) => u.model === FLASH_MODEL).map(offered),
    };
  });
}

describe("poly-algorithm-evaluation on the shared provider", () => {
  it("delegates one question to the flash researcher, which reads and answers", async () => {
    const result = await run({ unattended: true });
    expect(result.final.ok).toBe(true);
    expect(result.searches).toEqual(["queue position backtester"]);
    expect(result.parent).toHaveLength(2);
    expect(result.parent[0]).toEqual(
      expect.arrayContaining(["task", SEARCH, ACCOUNT_READ, LANE_READ, ...WRITES])
    );
    expect(result.child).toHaveLength(2);
    expect(result.child[0]).toContain(SEARCH);
    // The cheap reader gets the same saved-fact reads as the parent.
    expect(result.child[0]).toContain(ACCOUNT_READ);
    expect(result.child[0]).toContain(LANE_READ);
    for (const forbidden of [...WRITES, "task"])
      expect(result.child[0]).not.toContain(forbidden);
  });

  it("offers the playbook and its shelves as skills, and no other shelf", async () => {
    const result = await run({
      unattended: true,
      governingIndex: [
        {
          id: "poly-algo-autoresearch",
          domain: "build-algorithms",
          entryType: "skill",
          useWhen: "Running one algorithm autoresearch tick.",
        },
        {
          id: "a-strategy-guide",
          domain: "strategy",
          entryType: "guide",
          useWhen: "Ranking a strategy.",
        },
        {
          id: "a-wallet-guide",
          domain: "build-trading",
          entryType: "guide",
          useWhen: "Provisioning a wallet.",
        },
      ],
    });
    expect(result.final.ok).toBe(true);
    expect(result.parentFirstCall).toContain("poly-algo-autoresearch");
    expect(result.parentFirstCall).toContain(
      "Running one algorithm autoresearch tick."
    );
    expect(result.parentFirstCall).toContain("a-strategy-guide");
    expect(result.parentFirstCall).not.toContain("a-wallet-guide");
  });

  it("keeps reading for a waiting caller while the edo:write lock is off, with no write offered", async () => {
    const result = await run({ locked: true });
    expect(result.final.ok).toBe(true);
    expect(result.searches).toEqual(["queue position backtester"]);
    for (const write of WRITES) expect(result.parent[0]).not.toContain(write);
  });

  it("spends no model call on a scheduled tick while the lock is off", async () => {
    const result = await run({ locked: true, unattended: true });
    expect(result.final.ok).toBe(true);
    expect(result.parent).toHaveLength(0);
    expect(result.child).toHaveLength(0);
  });

  it("ends the run as aborted when it keeps calling tools past its fuse", async () => {
    // No call is allowed and no refusal is tolerated: the researcher's first search trips the fuse.
    const { final, searches } = await run({
      toolBudget: { max: 0, grace: 0 },
    });

    expect(searches).toEqual([]);
    expect(final).toMatchObject({ ok: false, error: "aborted" });
  });
});
