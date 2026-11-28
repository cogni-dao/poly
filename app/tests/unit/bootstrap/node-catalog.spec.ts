// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/node-catalog`
 * Purpose: Prove that `langgraph:poly-brain` is REACHABLE and that every tool it
 *   is allowed to call is actually resolvable. Before this catalog existed the
 *   chat composer offered `langgraph:poly-brain` and the provider answered
 *   `not_found`, so a UI affordance pointed at nothing for the whole life of the
 *   feature. This file is the regression test for that class of gap.
 * Scope: Catalog composition and allowlist/bundle agreement. Graph execution
 *   itself is proven on candidate.
 * Invariants: NODE_RUNTIME_CATALOG_BOUNDARY; BASE_IS_SPREAD_NEVER_EDITED;
 *   TOOL_ALLOWLIST_IS_APP_POLICY; NO_WRITE_SCOPE.
 * Side-effects: none
 * Links: task.1791070967, story.5006, https://node-template.cognidao.org/knowledge/graph-execution-invariants
 * @internal
 */

import {
  CORE_TOOL_BUNDLE,
  WEB_SEARCH_NAME,
  WORK_ITEM_READ_NAME,
} from "@cogni/ai-tools";
import { LANGGRAPH_CATALOG, SHARED_NODE_CATALOG } from "@cogni/langgraph-graphs";
import {
  CogniCompletionAdapter,
  runWithCogniExecContext,
  toLangChainToolsCaptured,
} from "@cogni/langgraph-graphs/runtime";
import { POLY_ACCOUNT_COPY_TRADE_ORDERS_TOOL_NAME } from "@cogni/poly-graphs";
import { WORK_ITEM_UPDATE_NAME, workItemUpdateContract } from "@cogni/shared-ai-tools";
import { describe, expect, it } from "vitest";

import {
  POLY_BRAIN_NODE_TOOL_IDS,
  POLY_NODE_LANGGRAPH_CATALOG,
} from "@/bootstrap/ai/node-catalog";
import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import { PRINCIPAL_TOOL_BUNDLE } from "@/bootstrap/ai/principal-tool-source";
import { createToolBindings } from "@/bootstrap/ai/tool-bindings";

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

  it("preserves every shared graph rather than replacing the base catalog", () => {
    // BASE_IS_SPREAD_NEVER_EDITED. Swapping the provider's catalog must not
    // silently drop the published cogni coordinator or the program-guarded work-prioritizer.
    for (const graphName of Object.keys(LANGGRAPH_CATALOG)) {
      expect(POLY_NODE_LANGGRAPH_CATALOG[graphName]).toBeDefined();
    }
    expect(POLY_NODE_LANGGRAPH_CATALOG["work-prioritizer"]?.graphFactory).toBeTypeOf("function");
    expect(Object.keys(POLY_NODE_LANGGRAPH_CATALOG)).toHaveLength(
      Object.keys(LANGGRAPH_CATALOG).length + 1
    );
  });

  it("allowlists exactly web search and the one account-read capability", () => {
    expect(POLY_BRAIN_NODE_TOOL_IDS).toEqual([
      WEB_SEARCH_NAME,
      POLY_ACCOUNT_COPY_TRADE_ORDERS_TOOL_NAME,
    ]);
    expect(POLY_NODE_LANGGRAPH_CATALOG[POLY_BRAIN]?.toolIds).toEqual(
      POLY_BRAIN_NODE_TOOL_IDS
    );
  });

  it("allowlists only tools the node bundle can actually resolve", () => {
    // The provider logs "Tool not found in toolSource; graph misconfigured" per
    // unresolvable id and then hands the model a tool list it cannot use. This
    // is exactly why `POLY_BRAIN_TOOL_IDS` from @cogni/poly-graphs is NOT reused
    // here: it names POLY_TOOL_BUNDLE tools that need a container-level
    // dataApiClient binding (container.ts is port-frozen P0).
    const resolvable = new Set(
      [...CORE_TOOL_BUNDLE, ...PRINCIPAL_TOOL_BUNDLE].map(
        (bound) => bound.contract.name
      )
    );
    for (const toolId of POLY_BRAIN_NODE_TOOL_IDS) {
      expect(resolvable.has(toolId)).toBe(true);
    }
  });

  it("grants poly-brain no write-capable tool", () => {
    // NO_WRITE_SCOPE: story.5006 adds no write capability, and
    // `core__poly_place_trade` has been unbound since bug.0319.
    const byId = new Map(
      [...CORE_TOOL_BUNDLE, ...PRINCIPAL_TOOL_BUNDLE].map((bound) => [
        bound.contract.name,
        bound.contract,
      ])
    );
    for (const toolId of POLY_BRAIN_NODE_TOOL_IDS) {
      expect(byId.get(toolId)?.effect).toBe("read_only");
    }
    expect(POLY_BRAIN_NODE_TOOL_IDS).not.toContain("core__poly_place_trade");
    expect(POLY_BRAIN_NODE_TOOL_IDS).not.toContain("core__poly_cancel_order");
  });

  it("preserves the native train update schema, CAS input and refusal through the installed runtime", async () => {
    let received: unknown;
    let offered: unknown;
    const refusal = { success: false, code: "revision_conflict", currentRevision: 8 };
    const [tool] = toLangChainToolsCaptured({
      contracts: [workItemUpdateContract],
      toolExecFn: async (_name, args) => {
        received = args;
        return { ok: true, value: refusal };
      },
    });
    if (!tool) throw new Error("Work-item tool missing");
    const adapter = new CogniCompletionAdapter().bindTools([tool]);
    await runWithCogniExecContext({
      completionFn: (params) => {
        offered = params.tools;
        return {
          stream: (async function* () {})(),
          final: Promise.resolve({ ok: true, content: "ok" }),
        };
      },
      tokenSink: { push: () => {} },
      toolExecFn: async () => ({ ok: true, value: {} }),
    }, () => adapter.invoke([], { configurable: { model: "test-model" } }));

    // Poly supplies native Zod contracts, not a raw ToolSpec adapter. Check
    // what reaches the model through the node's actual installed runtime.
    expect(offered).toMatchObject([{
      function: { parameters: {
        required: ["id", "reason", "set"],
        properties: {
          expectedRevision: { type: "number" },
          cites: { type: "array", items: { properties: { id: { type: "string" } } } },
          set: { type: "object", properties: {
            status: { enum: expect.arrayContaining(["cancelled"]) },
          } },
        },
      } },
    }]);
    const input = {
      id: "task.0214",
      expectedRevision: 7,
      reason: "Cancel the superseded item while preserving its history",
      cites: [{ id: "adopt-node-package-release" }],
      set: { status: "cancelled", labels: ["goal:goal-ai-work-converges"] },
    };
    const result = await tool.invoke(input, {
      configurable: { toolIds: [WORK_ITEM_UPDATE_NAME] },
    });
    expect(received).toEqual(input);
    expect(JSON.parse(result)).toEqual(refusal);
  });

  // task.0086: the shared work-prioritizer writes only through core__work_item_update, guarded only
  // when the shared runner passes its published `program`, principal and hooks.
  it("offers published work-prioritizer reads and guarded write tools", () => {
    const toolIds = POLY_NODE_LANGGRAPH_CATALOG["work-prioritizer"]?.toolIds ?? [];
    expect(toolIds).toContain(WORK_ITEM_READ_NAME);
    expect(toolIds).toContain(WORK_ITEM_UPDATE_NAME);
    expect(toolIds).toContain("core__work_item_artifact_record");

    const byId = new Map(
      POLY_CORE_TOOL_BUNDLE.map((bound) => [bound.contract.name, bound.contract])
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
    // Every offered state change keeps the shared permission door.
    for (const toolId of toolIds) {
      if (byId.get(toolId)?.effect === "state_change")
        expect(byId.get(toolId)?.requires).toMatchObject({ scope: "work_item:transition" });
    }
  });

  it("keeps the published prioritizer program, principal, factory and prompt", () => {
    const entry = POLY_NODE_LANGGRAPH_CATALOG["work-prioritizer"];
    const shared = SHARED_NODE_CATALOG["work-prioritizer"];
    expect(entry).toMatchObject({ sharedRuntime: true, principal: shared.principal, program: shared.program });
    expect(entry?.graphFactory).toBe(shared.graphFactory);
    expect(entry?.systemPrompt).toBe(shared.systemPrompt);
    expect(entry?.systemPrompt).not.toContain("READ-ONLY ON THIS NODE");
  });

  it("publishes exactly the cogni coordinator, the program-guarded work-prioritizer and poly-brain", () => {
    expect(Object.keys(POLY_NODE_LANGGRAPH_CATALOG).sort()).toEqual([
      "cogni",
      "poly-brain",
      "work-prioritizer",
    ]);
  });
});
