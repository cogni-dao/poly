// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `vitest.component.config.mts`
 * Purpose: Vitest configuration for component tests using isolated docker testcontainers.
 * Scope: Configures component test environment for tests that use testcontainers. Does not handle unit tests.
 * Invariants: Uses tsconfigPaths plugin for clean `@/core` resolution; loads .env.test for DB connection; anchored at repo root.
 * Side-effects: process.env (.env.test injection), database connections
 * Notes: Plugin-only approach eliminates manual alias conflicts; explicit tsconfig.base.json reference ensures path accuracy.
 * Links: tsconfig.base.json paths, component test files
 * @public
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { expand } from "dotenv-expand";
import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig } from "vitest/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env.test for component tests with variable expansion
const env = config({ path: ".env.test" });
expand(env);

// Repo access: tests/setup.ts provides fallback for COGNI_REPO_PATH

export default defineConfig({
  root: __dirname,
  plugins: [tsconfigPaths({ projects: ["./tsconfig.test.json"] })],
  test: {
    include: ["tests/component/**/*.int.test.ts"],
    // The sandbox `docker/` component tests require the cogni-sandbox-runtime image,
    // whose build script + `services/sandbox-runtime` source are NOT carried by the
    // node-template scaffold (only the consuming adapter is). Until that runtime is
    // ported into the template, this lane cannot gate them — exclude rather than
    // ship a job that can never go green. Forks that adopt the sandbox runtime
    // re-include this dir alongside the image build. (ripgrep tests DO run — their
    // adapter ships and CI installs the binary.)
    exclude: [
      "tests/component/docker/**",
      "tests/component/db/doltgres-*.int.test.ts",
    ],
    environment: "node",
    // Real Postgres round trips on a shared CI runner: Vitest's 5 s default
    // fails slow-but-correct cases on unrelated PRs (bug.5225). Same budget as
    // the unit lane; a case that needs more sets its own timeout.
    testTimeout: 30_000,
    setupFiles: ["./tests/setup.ts"],
    globalSetup: ["./tests/component/setup/testcontainers-postgres.global.ts"],
    // Files share the global-setup PostgreSQL database. Table-wide lock fixtures
    // otherwise block foreign RLS/cleanup tests; sequence alone is per-file.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
  resolve: {
    alias: {
      "@tests": path.resolve(__dirname, "./tests"),
    },
  },
});
