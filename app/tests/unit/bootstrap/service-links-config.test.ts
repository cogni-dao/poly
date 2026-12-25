// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadServiceLinksConfig, SERVICE_LINKS_FILE } from "@/bootstrap/service-links-config";

const REPO_ROOT = path.resolve(process.cwd(), "..");

function makeLog() {
  return { debug: vi.fn(), warn: vi.fn() };
}

describe("loadServiceLinksConfig", () => {
  it("loads committed trusted homes for candidate-a and production", () => {
    const content = readFileSync(path.join(REPO_ROOT, SERVICE_LINKS_FILE), "utf8");
    const read = () => content;

    const cand = loadServiceLinksConfig({
      environment: "candidate-a",
      repoRoot: "/repo",
      log: makeLog(),
      read,
    });
    expect(cand.trustedHomes).toEqual([
      {
        issuer: "https://test.cognidao.org",
        jwksUri: "https://test.cognidao.org/.well-known/jwks.json",
        services: ["git-review", "merge-gate"],
      },
    ]);

    const prod = loadServiceLinksConfig({
      environment: "production",
      repoRoot: "/repo",
      log: makeLog(),
      read,
    });
    expect(prod.trustedHomes).toEqual([
      {
        issuer: "https://cognidao.org",
        jwksUri: "https://cognidao.org/.well-known/jwks.json",
        services: ["git-review", "merge-gate"],
      },
    ]);
  });

  it("fails closed on missing env section, unreadable file, or malformed YAML", () => {
    const log = makeLog();
    expect(
      loadServiceLinksConfig({
        environment: "staging",
        repoRoot: "/repo",
        log,
        read: () => "production:\n  trusted_homes: []\n",
      }).trustedHomes
    ).toEqual([]);

    expect(
      loadServiceLinksConfig({
        environment: "production",
        repoRoot: "/repo",
        log,
        read: () => {
          throw new Error("ENOENT");
        },
      }).trustedHomes
    ).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "file_unreadable" }),
      "service_links.config"
    );

    expect(
      loadServiceLinksConfig({
        environment: "production",
        repoRoot: "/repo",
        log,
        read: () => "not: [valid",
      }).trustedHomes
    ).toEqual([]);
  });
});
