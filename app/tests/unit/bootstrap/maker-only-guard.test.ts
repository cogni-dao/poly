// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/maker-only-guard`
 * Purpose: Keep every fee-paying (taker) Polymarket order behind one reviewed opt-in (maker-only-placement, task.1791071040).
 * Scope: Static scan of app and package source for `allow_taker: true` / `allowTaker: true`; no runtime IO beyond reading files.
 * Invariants: Only the owner's manual exit in poly-trade-executor.ts opts into a taker order. A new opt-in fails CI until it is reviewed and allowlisted here.
 * Side-effects: reads source files
 * Links: packages/poly-market-provider/src/adapters/polymarket/polymarket.clob.adapter.ts, https://poly.cognidao.org/knowledge/maker-only-placement
 * @internal
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = new URL("../../../../", import.meta.url).pathname;

/** The one reviewed taker path: the owner's manual exit. */
const ALLOWED_TAKER_OPT_INS = new Set([
  "app/src/bootstrap/capabilities/poly-trade-executor.ts",
]);

const TAKER_OPT_IN = /\b(?:allow_taker|allowTaker)\s*:\s*true\b/;

function findTakerOptIns(text: string): number {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"))
    .filter((line) => TAKER_OPT_IN.test(line)).length;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) {
      continue;
    }
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(?:ts|tsx|mts)$/.test(name)) out.push(path);
  }
  return out;
}

function scannedRoots(): string[] {
  const packages = join(REPO_ROOT, "packages");
  return [
    join(REPO_ROOT, "app/src"),
    ...readdirSync(packages)
      .map((name) => join(packages, name, "src"))
      .filter((path) => {
        try {
          return statSync(path).isDirectory();
        } catch {
          return false;
        }
      }),
  ];
}

describe("maker-only-placement guard", () => {
  it("detects a planted taker opt-in and ignores comments", () => {
    expect(findTakerOptIns("    attributes: { allow_taker: true },")).toBe(1);
    expect(findTakerOptIns("      allowTaker: true,")).toBe(1);
    expect(findTakerOptIns("   * Set allow_taker: true only for an exit.")).toBe(0);
    expect(findTakerOptIns("    allowTaker: false,")).toBe(0);
  });

  it("allows a taker order only in the owner's manual exit", () => {
    const offenders = scannedRoots()
      .flatMap(sourceFiles)
      .map((path) => relative(REPO_ROOT, path))
      .filter((path) => !ALLOWED_TAKER_OPT_INS.has(path))
      .filter((path) => findTakerOptIns(readFileSync(join(REPO_ROOT, path), "utf8")) > 0);

    expect(offenders).toEqual([]);
  });

  it("keeps the owner's manual exit as the single opt-in", () => {
    const executor = readFileSync(
      join(REPO_ROOT, "app/src/bootstrap/capabilities/poly-trade-executor.ts"),
      "utf8",
    );
    expect(findTakerOptIns(executor)).toBe(1);
  });
});
