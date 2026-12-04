// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/db/doltgres-work-item-artifacts-migration`
 * Purpose: Pins the Doltgres migration `@cogni/work-items` 0.17.0 needs on a status move (bug.5077): the `work_item_artifacts` table, `work_items.status_revision` and the `needs_merge` to `needs_closeout` rewrite.
 * Scope: Reads the checked-in migration, journal, snapshots and poly's drizzle tables. No database.
 * Invariants:
 *   - JOURNAL_CONTINUES: idx 7 follows 0006 with a strictly later `when` (a lower `when` silently no-ops on a deployed database).
 *   - SNAPSHOT_CHAIN: the 0007 snapshot chains from the 0006 one.
 *   - SCHEMA_MATCHES: the 0007 snapshot's `work_item_artifacts` and `work_items` equal the drizzle tables the released package reads and writes.
 *   - LEGACY_QUEUE_FOLLOWS_THE_LADDER: the migration sends `needs_merge` rows to `needs_closeout`, then backfills `status_revision` to `revision`; both are replay-safe (`status_revision = 0` only).
 * Side-effects: none (filesystem reads)
 * Links: .claude/skills/schema-update/SKILL.md, bug.5077
 * @internal
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { workItemArtifacts, workItems } from "@cogni/knowledge-base";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";

const DIR = path.resolve(
  __dirname,
  "../../../../../src/adapters/server/db/doltgres-migrations"
);
const read = (file: string) => readFileSync(path.join(DIR, file), "utf8");
const json = (file: string) => JSON.parse(read(file));

type Column = { name: string; type: string; notNull: boolean };
type Snapshot = {
  id: string;
  prevId: string;
  tables: Record<string, { columns: Record<string, Column> }>;
};

describe("poly work-item artifacts migration 0007", () => {
  it("continues the journal after 0006 with strictly increasing time", () => {
    const journal = json("meta/_journal.json") as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const tail = journal.entries.filter((e) => e.idx >= 6);
    expect(tail.map((e) => [e.idx, e.tag])).toEqual([
      [6, "0006_work_item_moves"],
      [7, "0007_work_item_artifacts"],
    ]);
    expect(tail[1]?.when).toBeGreaterThan(tail[0]?.when ?? Infinity);
    for (const e of tail) {
      expect(() => read(`${e.tag}.sql`)).not.toThrow();
      expect(() =>
        read(`meta/${String(e.idx).padStart(4, "0")}_snapshot.json`)
      ).not.toThrow();
    }
  });

  it("chains its snapshot from the 0006 id", () => {
    const prev = json("meta/0006_snapshot.json") as Snapshot;
    const next = json("meta/0007_snapshot.json") as Snapshot;
    expect(next.prevId).toBe(prev.id);
    expect(next.id).not.toBe(prev.id);
  });

  it("adds only the work_item_artifacts table and work_items.status_revision", () => {
    const prev = json("meta/0006_snapshot.json") as Snapshot;
    const next = json("meta/0007_snapshot.json") as Snapshot;
    expect(Object.keys(next.tables).filter((t) => !(t in prev.tables))).toEqual(
      ["public.work_item_artifacts"]
    );
    const { "public.work_item_artifacts": _added, ...rest } = next.tables;
    const { "public.work_items": nextItems, ...otherNext } = rest;
    const { "public.work_items": prevItems, ...otherPrev } = prev.tables;
    expect(otherNext).toEqual(otherPrev);
    const added = Object.keys(nextItems?.columns ?? {}).filter(
      (c) => !(c in (prevItems?.columns ?? {}))
    );
    expect(added).toEqual(["status_revision"]);
    expect(nextItems?.columns.status_revision).toMatchObject({
      type: "integer",
      notNull: true,
      default: 0,
    });
  });

  it("rewrites needs_merge before the backfill, and both only touch rows not yet backfilled", () => {
    const sql = read("0007_work_item_artifacts.sql");
    const rewrite = `UPDATE "work_items" SET "status" = 'needs_closeout' WHERE "status" = 'needs_merge' AND "status_revision" = 0`;
    const backfill =
      'UPDATE "work_items" SET "status_revision" = "revision" WHERE "status_revision" = 0';
    expect(sql).toContain(rewrite);
    expect(sql).toContain(backfill);
    expect(sql.indexOf(rewrite)).toBeLessThan(sql.indexOf(backfill));
  });

  it("matches the drizzle tables the released package uses", () => {
    const snapshot = json("meta/0007_snapshot.json") as Snapshot;
    const columnsOf = (table: Parameters<typeof getTableColumns>[0]) =>
      Object.values(getTableColumns(table))
        .map((c) => [c.name, c.getSQLType(), c.notNull])
        .sort();
    const snapshotColumns = (name: string) =>
      Object.values(snapshot.tables[name]?.columns ?? {})
        .map((c) => [c.name, c.type, c.notNull])
        .sort();
    expect(columnsOf(workItemArtifacts)).toEqual(
      snapshotColumns("public.work_item_artifacts")
    );
    expect(columnsOf(workItems)).toEqual(snapshotColumns("public.work_items"));
  });
});
