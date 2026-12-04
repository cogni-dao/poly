// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/knowledge-contributions-metric-brief`
 * Purpose: The defect (task.1791071012): validateMetricSpec stripped only `display`, so a stored spec carrying `brief`
 *   (or `serves` / `band`) reached the strict MetricSpecSchema and every write was a 422. A written spec now carries
 *   a brief (400 brief_missing), annex fields never reach the strict spec, band unit must equal the metric unit, display is still checked.
 * Scope: The REAL validateMetricSpec with the REAL StoredMetricSpecSchema and MetricRegistry; only the container is a fake.
 * Side-effects: none
 * Links: src/app/api/v1/knowledge/contributions/_handlers.ts
 */

import type { MetricCalculator } from "@cogni-dao/metrics";
import { MetricRegistry } from "@cogni-dao/metrics";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const fake = vi.hoisted(() => ({ container: undefined as unknown }));
vi.mock("@/bootstrap/container", () => ({ getContainer: () => fake.container }));

import { validateMetricSpec } from "@/app/api/v1/knowledge/contributions/_handlers";

const ratio: MetricCalculator = {
  id: "test.ratio@1",
  unit: "ratio",
  paramsSchema: z.object({}).strict(),
  budget: { timeoutMs: 1000, maxSourceCalls: 1, maxRows: 1, maxResponseBytes: 1000 },
  compute: async () => {
    throw new Error("not computed in this test");
  },
};
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };

const brief = { summary: "Share of target markets we copied within the threshold.", justification: "Fidelity gates whether copying is working." };
const base = { calculatorId: "test.ratio@1", params: {}, maxAgeSeconds: 3600 };
const check = (spec: unknown) => validateMetricSpec(spec, "m1", "Metric one");

beforeEach(() => {
  log.warn.mockClear();
  const registry = new MetricRegistry();
  registry.register(ratio);
  fake.container = { log, goalMetrics: { registry } };
});

describe("validateMetricSpec", () => {
  it("accepts a spec with a brief (null = write proceeds)", () => {
    expect(check({ ...base, brief })).toBeNull();
  });

  it("accepts brief with display, serves and band beside the spec; none reach the strict spec", () => {
    const serves = { kpi: "flagship-fidelity", role: "input" };
    const band = { comparator: "gte", target: { value: 0.5, unit: "ratio" } };
    expect(check({ ...base, display: "progress", serves, band, brief })).toBeNull();
  });

  it("rejects a written spec without a brief: 400 brief_missing", async () => {
    const res = check(base);
    expect(res?.status).toBe(400);
    expect(JSON.stringify(await res?.json())).toContain("needs a brief");
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ reason: "brief_missing" }), "knowledge.contributions.metric_spec_rejected");
  });

  it("rejects a malformed brief: 400 invalid_definition", () => {
    expect(check({ ...base, brief: { summary: "only a summary" } })?.status).toBe(400);
  });

  it("still rejects an unknown calculator: 422", () => {
    expect(check({ ...base, calculatorId: "nope@1", brief })?.status).toBe(422);
  });

  it("rejects a band whose unit differs from the metric unit: 422 band_unit_mismatch", async () => {
    const res = check({ ...base, brief, band: { comparator: "gte", target: { value: 50, unit: "%" } } });
    expect(res?.status).toBe(422);
    expect(JSON.stringify(await res?.json())).toContain("(ratio)");
  });

  it("still checks display against the unit: slo needs %", () => {
    expect(check({ ...base, brief, display: "slo" })?.status).toBe(422);
  });
});
