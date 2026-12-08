// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/component/setup/testcontainers-postgres.global`
 * Purpose: Vitest global setup for testcontainers-based PostgreSQL component tests.
 * Scope: Manages PostgreSQL container lifecycle with proper role separation via provision.sh. Does not run application code or tests directly.
 * Invariants:
 *   - Runs provision.sh inside the container (psql available there, not on host)
 *   - DATABASE_URL → app_user (RLS-enforced, DB owner)
 *   - DATABASE_SERVICE_URL → app_service (BYPASSRLS)
 *   - Migrations run as app_user (DB owner, same as production)
 * Side-effects: IO (Docker containers, process.env, file system)
 * Notes: Used by vitest.component.config.mts as globalSetup; sets APP_ENV=test for fake adapters.
 * Links: vitest component config, infra/compose/runtime/postgres-init/provision.sh
 * @internal
 */

import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { PullPolicy } from "testcontainers";

import { CORE_TEST_ENV } from "../../_fixtures/env/base-env";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Resolve provision.sh layout-agnostically by walking up to the repo root that
// holds it. The operator monorepo nests this test under nodes/<node>/app/...
// (6 levels up); flat forks (node-at-root) nest under app/... (4 levels up).
// A hard-coded hop count is correct for exactly one layout and silently ENOENTs
// on the other — the gap that left the component lane false-green on every fork
// (beacon #14). Walking up makes one byte-identical file work in both.
const PROVISION_REL = "infra/compose/runtime/postgres-init/provision.sh";
function resolveProvisionSh(): string {
  let dir = __dirname;
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, PROVISION_REL);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `Could not locate ${PROVISION_REL} walking up from ${__dirname}. ` +
      `Forks must ship it at the repo root (mirror node-template).`
  );
}
const PROVISION_SH = resolveProvisionSh();

// Per-node model: provision.sh computes app_<node>/service_<node> from the DB name
// (cogni_<node>) and ignores APP_DB_USER. The harness connects as those same
// computed roles to prove FORCE-RLS + per-node ownership on a live cluster.
const APP_DB_NAME = "cogni_apptest";
const NODE = APP_DB_NAME.replace(/^cogni_/, "");
const APP_DB_USER = `app_${NODE}`;
const APP_DB_PASSWORD = "app_user_pass";
const APP_DB_SERVICE_USER = `service_${NODE}`;
const APP_DB_SERVICE_PASSWORD = "service_pass";

export async function setup() {
  // A caller may supply an explicitly isolated native Postgres cluster for the
  // authority migration test (story.0090; same hunk as red#88). It owns its own
  // roles and databases, so the container, provision.sh and the shared-database
  // preflights are skipped. Never a default or shared port.
  const nativeUrl = process.env.TEST_POSTGRES_ADMIN_URL;
  if (nativeUrl) {
    const url = new URL(nativeUrl);
    if (
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      !url.port ||
      url.port === "5432"
    ) {
      throw new Error(
        "Native component Postgres must use an explicit nondefault loopback port"
      );
    }
    Object.assign(process.env, CORE_TEST_ENV, { APP_ENV: "test" });
    return;
  }
  // Start Postgres with provision.sh copied into the container
  const c = await new PostgreSqlContainer("postgres:15-alpine")
    .withPullPolicy(PullPolicy.alwaysPull())
    .withCopyFilesToContainer([
      { source: PROVISION_SH, target: "/tmp/provision.sh" },
    ])
    .start();

  // The authority migration test creates its own isolated roles and databases from this admin URL.
  process.env.TEST_POSTGRES_ADMIN_URL = c.getConnectionUri();

  const superuser = c.getUsername();
  const superpass = c.getPassword();

  // Run provision.sh inside the container (where psql is available).
  // Creates app_user (DB owner, RLS enforced) + app_service (BYPASSRLS),
  // creates APP_DB_NAME database, grants DML to both roles.
  // Install bash in alpine container (postgres:15-alpine ships only ash)
  await c.exec(["sh", "-c", "apk add --no-cache bash > /dev/null 2>&1"]);

  const result = await c.exec([
    "bash",
    "-c",
    [
      `DB_HOST=localhost`,
      `DB_PORT=5432`,
      `POSTGRES_ROOT_USER=${superuser}`,
      `POSTGRES_ROOT_PASSWORD=${superpass}`,
      `COGNI_NODE_DBS=${APP_DB_NAME}`,
      `LITELLM_DB_NAME=litellm_test`,
      `APP_DB_NAME=${APP_DB_NAME}`,
      `APP_DB_USER=${APP_DB_USER}`,
      `APP_DB_PASSWORD=${APP_DB_PASSWORD}`,
      `APP_DB_SERVICE_USER=${APP_DB_SERVICE_USER}`,
      `APP_DB_SERVICE_PASSWORD=${APP_DB_SERVICE_PASSWORD}`,
      `bash /tmp/provision.sh`,
    ].join(" "),
  ]);

  if (result.exitCode !== 0) {
    throw new Error(
      `provision.sh failed (exit ${result.exitCode}):\n${result.output}`
    );
  }

  // Build role-separated connection URIs against the provisioned database
  const host = c.getHost();
  const port = c.getMappedPort(5432);
  const appUserUri = `postgresql://${APP_DB_USER}:${APP_DB_PASSWORD}@${host}:${port}/${APP_DB_NAME}`;
  const serviceUserUri = `postgresql://${APP_DB_SERVICE_USER}:${APP_DB_SERVICE_PASSWORD}@${host}:${port}/${APP_DB_NAME}`;

  Object.assign(process.env, {
    ...CORE_TEST_ENV,
    DATABASE_URL: appUserUri,
    DATABASE_SERVICE_URL: serviceUserUri,
    APP_ENV: "test",
  });

  // Run migrations as app_user (DB owner, same as production)
  execSync("pnpm -w db:migrate:direct", { stdio: "inherit" });

  // ── Preflight: verify service role can connect (BYPASSRLS) ─────────────
  const serviceCheck = await c.exec([
    "bash",
    "-c",
    `PGPASSWORD='${APP_DB_SERVICE_PASSWORD}' psql -h localhost -p 5432 -U ${APP_DB_SERVICE_USER} -d ${APP_DB_NAME} -tAc "SELECT current_user"`,
  ]);
  const serviceUser = serviceCheck.output.trim();
  if (serviceCheck.exitCode !== 0 || serviceUser !== APP_DB_SERVICE_USER) {
    throw new Error(
      `Preflight failed: cannot connect as ${APP_DB_SERVICE_USER}. ` +
        `provision.sh may not have created the service role.\n${serviceCheck.output}`
    );
  }

  // ── Preflight: every table with ENABLE RLS must also have FORCE RLS ───
  // Derived from pg_class — no hardcoded list; catches drift automatically.
  // If a table has relrowsecurity but NOT relforcerowsecurity, the DB owner
  // (app_user) would bypass RLS, causing false-green tests.
  const rlsCheck = await c.exec([
    "bash",
    "-c",
    `PGPASSWORD='${APP_DB_PASSWORD}' psql -h localhost -p 5432 -U ${APP_DB_USER} -d ${APP_DB_NAME} -tAc "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity AND NOT c.relforcerowsecurity"`,
  ]);
  const missingForceRls = rlsCheck.output
    .trim()
    .split("\n")
    .map((r) => r.trim())
    .filter(Boolean);
  if (missingForceRls.length > 0) {
    throw new Error(
      `Preflight failed: tables have ENABLE RLS but missing FORCE RLS: ${missingForceRls.join(", ")}. ` +
        `The DB owner (${APP_DB_USER}) will bypass RLS without FORCE.`
    );
  }

  // ── Preflight: every table with a FK to users must have RLS enabled ──────
  // Catalog-derived (no hardcoded list): any public base table with a foreign
  // key referencing `users` is tenant-scoped and MUST have row-level security.
  // Combined with the FORCE check above: FK→users => ENABLE => FORCE. This is the
  // floor that prevents the 0010_shallow_paibok class of leak (user-FK table
  // shipped with no RLS at all) from recurring as new nodes/tables are added.
  // deny-all (ENABLE+FORCE, no policy) is an accepted state for service-role-only
  // tables — a policy is NOT required, only that RLS is enabled. FK-based (not a
  // `%user_id` column match) so external identifiers like ingestion_receipts.
  // platform_user_id are correctly ignored. Transitive tenancy (FK to
  // billing_accounts, not users) is covered by hand-written policies, not here.
  // See https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/database-rls.md RLS_COVERAGE.
  const coverageCheck = await c.exec([
    "bash",
    "-c",
    `PGPASSWORD='${APP_DB_PASSWORD}' psql -h localhost -p 5432 -U ${APP_DB_USER} -d ${APP_DB_NAME} -tAc "SELECT DISTINCT c.relname FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_class ref ON ref.oid = con.confrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE con.contype = 'f' AND ref.relname = 'users' AND n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity"`,
  ]);
  const uncoveredUserTables = coverageCheck.output
    .trim()
    .split("\n")
    .map((r) => r.trim())
    .filter(Boolean);
  if (uncoveredUserTables.length > 0) {
    throw new Error(
      `Preflight failed: tables with a FK to users lack RLS: ${uncoveredUserTables.join(", ")}. ` +
        `Every tenant-scoped table (a foreign key to users) must ENABLE + FORCE row-level security. ` +
        `Add an owner-scoped policy, or ENABLE+FORCE with no policy (deny-all) if the table is ` +
        `service-role-only. See https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/database-rls.md (RLS_COVERAGE).`
    );
  }

  // Sanity: at least one table should have RLS enabled (catch missing migration)
  const rlsCountCheck = await c.exec([
    "bash",
    "-c",
    `PGPASSWORD='${APP_DB_PASSWORD}' psql -h localhost -p 5432 -U ${APP_DB_USER} -d ${APP_DB_NAME} -tAc "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity"`,
  ]);
  const rlsTableCount = parseInt(rlsCountCheck.output.trim(), 10);
  if (!rlsTableCount || rlsTableCount === 0) {
    throw new Error(
      "Preflight failed: no tables have RLS enabled. Migration 0004_enable_rls.sql may not have run."
    );
  }

  return async () => {
    await c.stop();
  };
}
