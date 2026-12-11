// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/knowledge-contribution-metric-spec`
 * Purpose: a contribution that writes a metric row may carry `serves` and `band` beside the spec
 *   (story.0033) and must carry a `brief` (task.0125); a malformed or missing annex is a clear 4xx,
 *   never a 422 from the strict core spec.
 * Scope: the real handleCreate and handleAppendCommit with a mocked container and a real MetricRegistry holding a stub
 *   calculator and Poly's real `poly.db-storage@1` calculator. No Doltgres.
 * Invariants: ANNEX_NOT_CORE.
 * Side-effects: none
 * Links: src/app/api/v1/knowledge/contributions/_handlers.ts, story.0033, task.0125, task.1791071012 (poly port of node-template #380)
 * @internal
 */

import { MetricRegistry } from "@cogni-dao/metrics";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createDbStorageCalculator } from "@/bootstrap/capabilities/db-storage-calculator";

const create = vi.fn();
const appendCommit = vi.fn();
const warn = vi.fn();
const registry = new MetricRegistry();
registry.register({
  id: "work.count@1",
  unit: "items",
  paramsSchema: z.strictObject({ mode: z.enum(["open", "validated"]) }),
  budget: { timeoutMs: 1000, maxSourceCalls: 1, maxRows: 1, maxResponseBytes: 1000 },
  compute: async () => {
    throw new Error("not computed");
  },
});
// Poly's real node calculator behind the hub row poly-db-growth-24h; compute is never called here.
registry.register(createDbStorageCalculator({ node: "poly", environment: "test" }));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    knowledgeContributionService: { create, appendCommit },
    goalMetrics: { registry },
    log: { warn },
  }),
}));

import { handleAppendCommit, handleCreate } from "@/app/api/v1/knowledge/contributions/_handlers";

const session = { id: "user-1", walletAddress: "0x070075F1389Ae1182aBac722B36CA12285d0c949", displayName: null } as never;
const brief = {
  summary: "Counts open work items each hour from the node's work-item table.",
  justification: "Shows whether open scope grows faster than the node closes it.",
};
const spec = { calculatorId: "work.count@1", params: { mode: "open" }, maxAgeSeconds: 7200, brief };
const entry = (metricSpec: unknown, id = "open-work") => ({
  id,
  domain: "strategy",
  title: "Open work",
  content: "A metric.",
  entryType: "metric",
  metricSpec,
});
const post = (metricSpec: unknown, id?: string) =>
  handleCreate(
    new Request("http://x/api/v1/knowledge/contributions", {
      method: "POST",
      body: JSON.stringify({ message: "add metric", edits: [{ op: "insert", entry: entry(metricSpec, id) }] }),
    }),
    session
  );
const append = (metricSpec: unknown) =>
  handleAppendCommit(
    new Request("http://x/api/v1/knowledge/contributions/c1/commits", {
      method: "POST",
      body: JSON.stringify({ message: "update metric", edits: [{ op: "update", targetRowId: "open-work", entry: entry(metricSpec) }] }),
    }),
    "c1",
    session
  );

beforeEach(() => {
  create.mockReset();
  appendCommit.mockReset();
  warn.mockReset();
  create.mockResolvedValue({ contributionId: "c1" });
  appendCommit.mockResolvedValue({ commitHash: "abc" });
});

describe("handleCreate metric spec with serves + band (story.0033)", () => {
  it("accepts a metric row carrying a brief, serves and band", async () => {
    const res = await post({
      ...spec,
      serves: { kpi: "deploy-first-try-7d", role: "diagnostic" },
      band: { comparator: "lte", target: { value: 10, unit: "items" }, breach: "failing" },
    });
    expect(res.status).toBe(201);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a malformed band", { band: { comparator: "gte", target: { value: "x", unit: "items" } } }],
    ["a band that names a metricId", { band: { comparator: "gte", target: { value: 1, unit: "items" }, metricId: "x" } }],
    ["a role outside the enum", { serves: { kpi: "k", role: "driver" } }],
    ["a brief over 25 words", { brief: { ...brief, summary: Array.from({ length: 26 }, () => "word").join(" ") } }],
    ["a brief on two lines", { brief: { ...brief, justification: "One line.\nTwo lines." } }],
    ["a brief with an unknown key", { brief: { ...brief, why: "x" } }],
  ])("rejects %s with a 400 naming the issue", async (_n, extra) => {
    const res = await post({ ...spec, ...extra });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("invalid metric definition");
    expect(body.issues.length).toBeGreaterThan(0);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects a metric row without a brief with a 400 naming it", async () => {
    const { brief: _brief, ...bare } = spec;
    const res = await post(bare);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("brief");
    expect(create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith({ metricId: "open-work", reason: "brief_missing" }, "knowledge.contributions.metric_spec_rejected");
  });

  it("rejects a band whose unit does not match the metric with a 422", async () => {
    const res = await post({ ...spec, band: { comparator: "gte", target: { value: 1, unit: "%" } } });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("unit");
  });

  it("still rejects an unknown calculator with a 422", async () => {
    const res = await post({ ...spec, calculatorId: "nope@1" });
    expect(res.status).toBe(422);
  });

  it("still rejects a display its unit cannot honour with a 422 (slo needs %)", async () => {
    const res = await post({ ...spec, display: "slo" });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("display");
  });
});

describe("real Poly calculator poly.db-storage@1 with serves + band + brief (task.1791071012)", () => {
  // The stored spec of hub row poly-db-growth-24h, plus the annex production refused with a 422 before this fix.
  const growth = {
    calculatorId: "poly.db-storage@1",
    params: { output: "growth_gb_24h" },
    maxAgeSeconds: 7200,
    cadenceSeconds: 3600,
    serves: { kpi: "flagship-pnl-7d", role: "guardrail" },
    band: { comparator: "lte", target: { value: 2, unit: "GB" }, breach: "failing" },
    brief: {
      summary: "How many GB Poly's database grew over the last 24 hours.",
      justification: "A full database stops trading, so growth must stay bounded by retention.",
    },
  };

  it("accepts the row on create and update: 201, no rejection logged", async () => {
    const created = await post(growth, "poly-db-growth-24h");
    expect(created.status).toBe(201);
    expect(create).toHaveBeenCalledTimes(1);
    const updated = await append(growth);
    expect(updated.status).toBe(201);
    expect(appendCommit).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("rejects a band in a unit the calculator does not emit: 422 band_unit_mismatch", async () => {
    const res = await post({ ...growth, band: { ...growth.band, target: { value: 2, unit: "days" } } }, "poly-db-growth-24h");
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("(GB)");
    expect(create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith({ metricId: "poly-db-growth-24h", reason: "band_unit_mismatch" }, "knowledge.contributions.metric_spec_rejected");
  });

  it("rejects the row without its brief: 400 brief_missing", async () => {
    const { brief: _brief, ...bare } = growth;
    const res = await post(bare, "poly-db-growth-24h");
    expect(res.status).toBe(400);
    expect(warn).toHaveBeenCalledWith({ metricId: "poly-db-growth-24h", reason: "brief_missing" }, "knowledge.contributions.metric_spec_rejected");
  });
});

describe("handleAppendCommit metric update (task.1791071012)", () => {
  it("accepts an update that resends the full row with a brief: 201 and appendCommit called", async () => {
    const res = await append(spec);
    expect(res.status).toBe(201);
    expect(appendCommit).toHaveBeenCalledTimes(1);
  });

  it("rejects an update without a brief: 400 brief_missing, appendCommit not called, no stored text logged", async () => {
    const { brief: _brief, ...bare } = spec;
    const res = await append(bare);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("brief");
    expect(appendCommit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith({ metricId: "open-work", reason: "brief_missing" }, "knowledge.contributions.metric_spec_rejected");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("A metric.");
  });
});
