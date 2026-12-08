// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Canonical condition identity and monotone terminal-outcome writer proofs. */
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { DrizzleMarketOutcomesAdapter } from "@/adapters/server/redeem/drizzle-market-outcomes.adapter";
import { runMarketOutcomeTick } from "@/features/wallet-analysis/server/market-outcome-service";

type WriteCapture = {
  values: Array<Record<string, unknown>>;
  set: Record<string, unknown>;
};

function captureWriteDb(
  executeRows: unknown[] = [],
  options: { researchError?: unknown } = {}
) {
  const capture: WriteCapture = { values: [], set: {} };
  const queries: unknown[] = [];
  const dialect = new PgDialect();
  const execute = async (query: unknown) => {
    queries.push(query);
    // The lifecycle UPDATE is the only statement that names the CTE `moved`.
    return dialect.sqlToQuery(query as never).sql.includes("moved AS")
      ? []
      : executeRows;
  };
  const db = {
    execute,
    // Research tier: its own transaction (`SET LOCAL statement_timeout` + select).
    transaction: async (fn: (tx: { execute: typeof execute }) => unknown) => {
      if (options.researchError) throw options.researchError;
      return fn({ execute: async () => [] });
    },
    insert: () => ({
      values: (
        values: Record<string, unknown> | Array<Record<string, unknown>>
      ) => ({
        onConflictDoUpdate: async (input: { set: Record<string, unknown> }) => {
          capture.values = Array.isArray(values) ? values : [values];
          capture.set = input.set;
        },
      }),
    }),
  };
  return { db, capture, queries };
}

function rendered(fragment: unknown): string {
  return new PgDialect().sqlToQuery(fragment as never).sql;
}

const logs: Array<Record<string, unknown>> = [];
const logger = {
  child: () => logger,
  info: (fields: Record<string, unknown>) => void logs.push(fields),
  warn: (fields: Record<string, unknown>) => void logs.push(fields),
  error: (fields: Record<string, unknown>) => void logs.push(fields),
};

describe("market outcome writers", () => {
  it.each([
    [100_000, 100],
    [Number.POSITIVE_INFINITY, 100],
    [Number.NaN, 100],
    [-10, 1],
    [2.9, 2],
  ])(
    "caps the work queue for requested batch %s at %s",
    async (batchSize, expectedLimit) => {
      const { db, queries } = captureWriteDb();
      const getMarketResolution = vi.fn(async () => null);
      await runMarketOutcomeTick({
        db: db as never,
        clobClient: { getMarketResolution },
        logger: logger as never,
        metrics: {} as never,
        batchSize,
      });
      const query = new PgDialect().sqlToQuery(queries[0] as never);
      expect(query.params.at(-1)).toBe(expectedLimit);
      expect(getMarketResolution).not.toHaveBeenCalled();
    }
  );

  it("deduplicates token siblings into one market read and never exceeds four concurrent reads", async () => {
    const { db, capture } = captureWriteDb(
      Array.from({ length: 20 }, (_, index) => ({
        condition_id: `condition-${Math.floor(index / 2)}`,
        token_id: String(index),
        account_holding: true,
      }))
    );
    let active = 0;
    let maximum = 0;
    const getMarketResolution = vi.fn(async (condition: string) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      active -= 1;
      const firstToken = Number(condition.slice("condition-".length)) * 2;
      return {
        closed: true,
        tokens: [
          { token_id: String(firstToken), winner: true },
          { token_id: String(firstToken + 1), winner: false },
        ],
      };
    });

    const result = await runMarketOutcomeTick({
      db: db as never,
      clobClient: { getMarketResolution },
      logger: logger as never,
      metrics: {} as never,
    });

    expect(getMarketResolution).toHaveBeenCalledTimes(10);
    expect(maximum).toBe(4);
    expect(result).toMatchObject({ conditions: 20, polled: 10, upserted: 20 });
    expect(
      capture.values.filter((row) => row.outcome === "winner")
    ).toHaveLength(10);
    expect(
      capture.values.filter((row) => row.outcome === "loser")
    ).toHaveLength(10);
  });

  it("CLOB writer lowercases identity, timestamps terminal facts, and cannot regress them", async () => {
    const { db, capture } = captureWriteDb([
      { condition_id: "0xABCDEF", token_id: "101" },
    ]);

    await runMarketOutcomeTick({
      db: db as never,
      clobClient: {
        getMarketResolution: async () => ({
          closed: true,
          tokens: [{ token_id: "101", winner: true }],
        }),
      },
      logger: logger as never,
      metrics: {} as never,
    });

    expect(capture.values[0]).toMatchObject({
      conditionId: "0xabcdef",
      tokenId: "101",
      outcome: "winner",
    });
    expect(capture.values[0]?.resolvedAt).toBeInstanceOf(Date);
    expect(rendered(capture.set.outcome)).toContain("IN ('winner', 'loser')");
    expect(rendered(capture.set.resolvedAt)).toContain("COALESCE");
    expect(rendered(capture.set.resolvedAt)).toContain("<> EXCLUDED.outcome");
    expect(rendered(capture.set.payout)).toContain("<> EXCLUDED.outcome");
  });

  describe("CLOB writer final outcome needs exactly one winner (bug.5086)", () => {
    async function writeFor(
      resolution: { closed: boolean; tokens: unknown[] },
      tokenIds: string[]
    ) {
      const { db, capture } = captureWriteDb(
        tokenIds.map((token_id) => ({ condition_id: "0xcond", token_id }))
      );
      await runMarketOutcomeTick({
        db: db as never,
        clobClient: { getMarketResolution: async () => resolution as never },
        logger: logger as never,
        metrics: {} as never,
      });
      return capture.values;
    }

    it("50-50 market (closed, both tokens winner:false) stays unknown with no resolution time", async () => {
      const rows = await writeFor(
        {
          closed: true,
          tokens: [
            { token_id: "1", winner: false },
            { token_id: "2", winner: false },
          ],
        },
        ["1", "2"]
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.outcome).toBe("unknown");
        expect(row.resolvedAt).toBeNull();
      }
    });

    it("closed-but-unresolved market (a single known token, no winner yet) stays unknown", async () => {
      const rows = await writeFor(
        { closed: true, tokens: [{ token_id: "1", winner: false }] },
        ["1"]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: "unknown", resolvedAt: null });
    });

    it("contradictory evidence (two winners) stays unknown", async () => {
      const rows = await writeFor(
        {
          closed: true,
          tokens: [
            { token_id: "1", winner: true },
            { token_id: "2", winner: true },
          ],
        },
        ["1", "2"]
      );
      expect(rows.map((row) => row.outcome)).toEqual(["unknown", "unknown"]);
    });

    it("unique-winner market still writes winner and loser with a resolution time", async () => {
      const rows = await writeFor(
        {
          closed: true,
          tokens: [
            { token_id: "1", winner: false },
            { token_id: "2", winner: true },
          ],
        },
        ["1", "2"]
      );
      expect(rows.map((row) => [row.tokenId, row.outcome])).toEqual([
        ["1", "loser"],
        ["2", "winner"],
      ]);
      for (const row of rows) expect(row.resolvedAt).toBeInstanceOf(Date);
    });

    it("open market stays unknown even when a token claims winner", async () => {
      const rows = await writeFor(
        { closed: false, tokens: [{ token_id: "1", winner: true }] },
        ["1"]
      );
      expect(rows[0]).toMatchObject({ outcome: "unknown", resolvedAt: null });
    });
  });

  it("chain writer lowercases identity, supplies missing resolution time, and preserves terminal consensus", async () => {
    const { db, capture } = captureWriteDb();
    const adapter = new DrizzleMarketOutcomesAdapter(db as never);

    await adapter.upsert({
      conditionId: "0xABCDEF",
      tokenId: "202",
      outcome: "loser",
      payout: "0",
      resolvedAt: null,
      raw: { source: "chain" },
    });

    expect(capture.values[0]).toMatchObject({
      conditionId: "0xabcdef",
      tokenId: "202",
      outcome: "loser",
    });
    expect(capture.values[0]?.resolvedAt).toBeInstanceOf(Date);
    expect(rendered(capture.set.outcome)).toContain("IN ('winner', 'loser')");
    expect(rendered(capture.set.payout)).toContain("EXCLUDED.outcome");
    expect(rendered(capture.set.resolvedAt)).toContain("<> EXCLUDED.outcome");
    expect(rendered(capture.set.raw)).toContain("poly_market_outcomes");
  });
  it("a research-tier timeout does not fail the tick, and held tokens still resolve", async () => {
    logs.length = 0;
    const { db, capture } = captureWriteDb(
      [{ condition_id: "0xheld", token_id: "301", account_holding: false }],
      {
        researchError: Object.assign(new Error("canceling statement"), {
          code: "57014",
        }),
      }
    );
    const getMarketResolution = vi.fn(async () => ({
      closed: true,
      tokens: [{ token_id: "301", winner: true }],
    }));

    const result = await runMarketOutcomeTick({
      db: db as never,
      clobClient: { getMarketResolution },
      logger: logger as never,
      metrics: {} as never,
    });

    expect(result).toMatchObject({ conditions: 1, polled: 1, upserted: 1 });
    expect(capture.values[0]).toMatchObject({
      tokenId: "301",
      outcome: "winner",
    });
    expect(
      logs.find((l) => l.event === "poly.market-outcome.tick_ok")
    ).toMatchObject({
      research_phase: "timeout",
      held_tokens: 1,
    });
    expect(logs.some((l) => l.event === "poly.market-outcome.tick_error")).toBe(
      false
    );
  });

  it("fails the tick with its stage when the held selection fails", async () => {
    const { db } = captureWriteDb();
    db.execute = async () => {
      throw Object.assign(new Error("canceling statement"), { code: "57014" });
    };

    await expect(
      runMarketOutcomeTick({
        db: db as never,
        clobClient: { getMarketResolution: async () => null },
        logger: logger as never,
        metrics: {} as never,
      })
    ).rejects.toMatchObject({
      name: "MarketOutcomeTickError",
      stage: "held_select",
    });
  });

  it("logs held tokens waiting behind the per-tick bound", async () => {
    logs.length = 0;
    const { db } = captureWriteDb([
      { condition_id: "0xa", token_id: "1", held_eligible: 7 },
      { condition_id: "0xb", token_id: "2", held_eligible: 7 },
    ]);

    await runMarketOutcomeTick({
      db: db as never,
      clobClient: { getMarketResolution: async () => null },
      logger: logger as never,
      metrics: {} as never,
      batchSize: 2,
    });

    expect(
      logs.find((l) => l.event === "poly.market-outcome.tick_ok")
    ).toMatchObject({
      held_tokens: 2,
      held_eligible: 7,
      held_waiting: 5,
    });
  });
});
