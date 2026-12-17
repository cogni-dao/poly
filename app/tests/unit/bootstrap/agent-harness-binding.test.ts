// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/agent-harness-binding`
 * Purpose: Prove the binding invariants of the shared Cogni harness over Poly's REAL catalog and tool bundles (no fake entries).
 * Scope: Which graph can hold the shell, what the guarded prioritizer may hold, which contracts must declare a lock, and what the
 *   coordinator prompt tells the model this node runs.
 * Invariants:
 *   - SHELL_ONLY_IN_COGNI: `core__sandbox_shell` is listed only by `cogni`.
 *   - PRIORITIZER_WRITES_ARE_SCOPED: only the two published work-item write twins change state; both require the transition grant.
 *   - EVERY_WRITE_DECLARES_REQUIRES: a contract whose effect is not `read_only` declares `requires` (the guard denies it otherwise).
 *   - PROMPT_MATCHES_NODE: the coordinator prompt names no workflow or write tool this node does not run.
 * Side-effects: none
 * Links: src/bootstrap/ai/node-catalog.ts, packages/langgraph-graphs/src/catalog.ts, story.0090
 * @internal
 */

import { SANDBOX_SHELL_NAME } from "@cogni/ai-tools";
import { describe, expect, it } from "vitest";

import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import { POLY_NODE_LANGGRAPH_CATALOG } from "@/bootstrap/ai/node-catalog";
import { PRINCIPAL_TOOL_BUNDLE } from "@/bootstrap/ai/principal-tool-source";

const bundle = [...POLY_CORE_TOOL_BUNDLE, ...PRINCIPAL_TOOL_BUNDLE];
const byId = new Map(bundle.map((tool) => [tool.contract.name, tool.contract]));

describe("shared Cogni harness binding (real catalog and bundles)", () => {
  it("lists the shell in the cogni coordinator only", () => {
    const holders = Object.entries(POLY_NODE_LANGGRAPH_CATALOG)
      .filter(([, entry]) => entry.toolIds.includes(SANDBOX_SHELL_NAME))
      .map(([name]) => name);
    expect(holders).toEqual(["cogni"]);
  });

  it("gives the work-prioritizer only its published guarded writers and bound reads", () => {
    const toolIds =
      POLY_NODE_LANGGRAPH_CATALOG["work-prioritizer"]?.toolIds ?? [];
    expect(toolIds.length).toBeGreaterThan(0);
    for (const id of toolIds) {
      const contract = byId.get(id);
      expect(contract, `${id} must resolve in the node bundle`).toBeDefined();
      if (["core__work_item_update", "core__work_item_artifact_record"].includes(id)) {
        expect(contract?.effect, `${id} effect`).toBe("state_change");
        expect(contract?.requires, `${id} lock`).toMatchObject({ scope: "work_item:transition", kind: "node", subject: "member" });
      } else {
        expect(contract?.effect, `${id} effect`).toBe("read_only");
      }
    }
  });

  it("gives poly-research only read_only tools, each resolvable in the node bundle (adoption audit)", () => {
    for (const graph of ["poly-research"]) {
      const toolIds = POLY_NODE_LANGGRAPH_CATALOG[graph]?.toolIds ?? [];
      expect(toolIds.length, `${graph} tools`).toBeGreaterThan(0);
      for (const id of toolIds) {
        expect(byId.get(id)?.effect, `${graph}: ${id} effect`).toBe("read_only");
        expect(byId.get(id)?.requires, `${graph}: ${id} requires`).toBeUndefined();
      }
    }
  });

  it("names a seeded internal principal only where a graph needs one", () => {
    const principals = Object.fromEntries(
      Object.entries(POLY_NODE_LANGGRAPH_CATALOG).map(([name, entry]) => [
        name,
        entry.principal,
      ])
    );
    // 0092 seeds node-ai and prioritizer. The guarded triage writes use prioritizer;
    // poly-brain uses node-ai for its EDO write. The maker evaluator has no model tools,
    // and uses node-ai only for the host's scoped account read. poly-research is read-only.
    expect(principals).toEqual({
      cogni: "node-ai",
      "work-prioritizer": "prioritizer",
      "poly-algorithm-evaluation": "node-ai",
      "poly-brain": "node-ai",
      "poly-research": undefined,
    });
  });

  it("declares requires on every non-read_only contract in the node bundles", () => {
    const missing = bundle
      .filter((tool) => tool.contract.effect !== "read_only")
      .filter((tool) => !tool.contract.requires)
      .map((tool) => tool.contract.name);
    expect(missing).toEqual([]);
    // The shell's own lock is the one the admin turns On.
    expect(byId.get(SANDBOX_SHELL_NAME)?.requires).toMatchObject({
      scope: "sandbox:exec",
      kind: "node",
    });
  });

  it("tells the cogni coordinator only about workflows this node runs", () => {
    const prompt = POLY_NODE_LANGGRAPH_CATALOG.cogni?.systemPrompt ?? "";
    expect(prompt).toContain("Host-owned registered workflows:");
    expect(prompt).not.toContain("work-closeout");
    expect(POLY_NODE_LANGGRAPH_CATALOG.cogni?.toolIds).not.toContain("core__work_item_update");
    expect(POLY_NODE_LANGGRAPH_CATALOG.cogni?.toolIds).not.toContain("core__work_item_artifact_record");
    expect(prompt).toContain("langgraph:work-prioritizer");
    expect(prompt).toContain("langgraph:poly-brain");
    expect(prompt).toContain("langgraph:poly-research");
    // The declared duty makes the review a workflow the coordinator can keep as a job.
    expect(prompt).toContain("langgraph:poly-algorithm-evaluation");
  });
});
