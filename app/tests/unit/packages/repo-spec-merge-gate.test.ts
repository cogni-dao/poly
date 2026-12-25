// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mergeGateSpecSchema, parseRepoSpec } from "@cogni/repo-spec";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

describe("mergeGateSpecSchema", () => {
  it("defaults to strict mode when empty object is provided", () => {
    expect(mergeGateSpecSchema.parse({})).toEqual({
      mode: "strict",
      require_candidate_release: true,
      allow_owner_waiver: true,
    });
  });

  it("rejects unknown keys and invalid modes", () => {
    expect(() => mergeGateSpecSchema.parse({ mode: "bogus" })).toThrow();
    expect(() => mergeGateSpecSchema.parse({ mode: "advisory", extra: true })).toThrow();
  });

  it("parses committed .cogni/repo-spec.yaml with advisory mode", () => {
    const specText = readFileSync(resolve(REPO_ROOT, ".cogni/repo-spec.yaml"), "utf8");
    const parsed = parseRepoSpec(specText);
    expect(parsed.merge_gate).toEqual({
      mode: "advisory",
      require_candidate_release: true,
      allow_owner_waiver: true,
    });
  });
});
