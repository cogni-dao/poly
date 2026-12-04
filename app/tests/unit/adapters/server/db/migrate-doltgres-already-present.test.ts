// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/db/migrate-doltgres-already-present`
 * Purpose: Pins the Doltgres migrator's skip-or-run decision for DDL a replayed ledger would collide with (bug.5077).
 * Scope: Calls `isAlreadyPresent` with a fake `sql.unsafe`; no database.
 * Invariants:
 *   - CREATE_TABLE_CREATE_INDEX_ADD_COLUMN_ARE_CHECKED: each is skipped only when its live catalog query returns a row.
 *   - OTHER_STATEMENTS_ALWAYS_RUN: UPDATE, DROP and other DDL never query the catalog and are never skipped.
 *   - EVERY_CHECKED_MIGRATION_STATEMENT_IS_RECOGNISED: each CREATE TABLE / CREATE INDEX in the checked-in migrations is matched.
 * Side-effects: none (filesystem reads)
 * Links: scripts/db/migrate-doltgres.mjs, .claude/skills/schema-update/SKILL.md
 * @internal
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain .mjs script with no type declarations
import { isAlreadyPresent } from "../../../../../../scripts/db/migrate-doltgres.mjs";

const fakeSql = (present: boolean) => {
  const queries: string[] = [];
  return {
    queries,
    unsafe: async (query: string) => {
      queries.push(query);
      return present ? [{ "?column?": 1 }] : [];
    },
  };
};

describe("migrate-doltgres isAlreadyPresent", () => {
  it("skips a CREATE TABLE only when the table exists", async () => {
    const stmt = 'CREATE TABLE "work_item_artifacts" (\n\t"id" text\n)';
    const live = fakeSql(true);
    expect(await isAlreadyPresent(live, stmt)).toBe(true);
    expect(live.queries[0]).toContain("information_schema.tables");
    expect(live.queries[0]).toContain("'work_item_artifacts'");
    expect(await isAlreadyPresent(fakeSql(false), stmt)).toBe(false);
  });

  it("skips a CREATE [UNIQUE] INDEX only when the index exists", async () => {
    for (const stmt of [
      'CREATE INDEX "idx_a" ON "t" USING btree ("c")',
      'CREATE UNIQUE INDEX "idx_a" ON "t" USING btree ("c")',
    ]) {
      const live = fakeSql(true);
      expect(await isAlreadyPresent(live, stmt)).toBe(true);
      expect(live.queries[0]).toContain("pg_indexes");
      expect(live.queries[0]).toContain("'idx_a'");
      expect(await isAlreadyPresent(fakeSql(false), stmt)).toBe(false);
    }
  });

  it("skips an ADD COLUMN only when the column exists, past leading comments", async () => {
    const stmt = '-- note\nALTER TABLE "work_items" ADD COLUMN "status_revision" integer';
    const live = fakeSql(true);
    expect(await isAlreadyPresent(live, stmt)).toBe(true);
    expect(live.queries[0]).toContain("information_schema.columns");
    expect(live.queries[0]).toContain("'status_revision'");
    expect(await isAlreadyPresent(fakeSql(false), stmt)).toBe(false);
  });

  it("never skips or queries for other statements", async () => {
    for (const stmt of [
      'UPDATE "work_items" SET "status_revision" = "revision"',
      'ALTER TABLE "t" DROP COLUMN "c"',
      'DROP INDEX "idx_a"',
    ]) {
      const live = fakeSql(true);
      expect(await isAlreadyPresent(live, stmt)).toBe(false);
      expect(live.queries).toEqual([]);
    }
  });

  it("recognises every CREATE TABLE and CREATE INDEX in the checked-in migrations", async () => {
    const dir = path.resolve(
      __dirname,
      "../../../../../src/adapters/server/db/doltgres-migrations"
    );
    let checked = 0;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql"))) {
      const chunks = readFileSync(path.join(dir, file), "utf8").split(
        "--> statement-breakpoint"
      );
      for (const chunk of chunks) {
        const stmt = chunk.trim();
        if (!/^(?:--[^\n]*\n\s*)*CREATE\s/i.test(stmt)) continue;
        checked += 1;
        expect(await isAlreadyPresent(fakeSql(true), stmt), stmt).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});
