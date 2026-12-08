// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof of the bug.5086 provenance selector: only a CLOB-written
 * 50-50 `loser` resets to `unknown`; every other shape is left untouched, and a
 * second run matches 0.
 */
import { polyMarketOutcomes } from "@cogni/poly-db-schema/trader-activity";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repairClobTiedOutcomes } from "@/features/wallet-analysis/server/market-outcome-repair";

const CONDITION = "0xabcdef5086";
const RESOLVED = new Date("2026-10-10T10:00:00.000Z");
const logger = {
  child: () => logger,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const clobRaw = (winners: boolean[]) => ({
  closed: true,
  tokens: winners.map((winner, i) => ({ token_id: `t${i}`, winner })),
});

type Seed = {
  token: string;
  outcome: "winner" | "loser";
  payout: string | null;
  raw: unknown;
};

const SEEDS: Seed[] = [
  // The only row that must reset: CLOB-written 50-50 loser.
  { token: "508601", outcome: "loser", payout: null, raw: clobRaw([false, false]) },
  // CLOB loser from a one-winner market.
  { token: "508602", outcome: "loser", payout: null, raw: clobRaw([true, false]) },
  // Chain-written loser with a payout.
  { token: "508603", outcome: "loser", payout: "0", raw: { source: "chain" } },
  // Chain-written 0.5 winner.
  { token: "508604", outcome: "winner", payout: "0.5", raw: { source: "chain" } },
  // CLOB loser whose raw lists one token only.
  {
    token: "508605",
    outcome: "loser",
    payout: null,
    raw: { closed: true, tokens: [{ token_id: "t0", winner: false }] },
  },
  // raw NULL and a scalar raw.
  { token: "508606", outcome: "loser", payout: null, raw: null },
  { token: "508607", outcome: "loser", payout: null, raw: 5 },
];

describe("CLOB 50-50 outcome repair (bug.5086)", () => {
  const db = getSeedDb();

  beforeAll(async () => {
    await db.delete(polyMarketOutcomes).where(eq(polyMarketOutcomes.conditionId, CONDITION));
    for (const seed of SEEDS) {
      await db.insert(polyMarketOutcomes).values({
        conditionId: CONDITION,
        tokenId: seed.token,
        outcome: seed.outcome,
        payout: seed.payout,
        resolvedAt: RESOLVED,
        raw: seed.raw as never,
      });
    }
  });

  afterAll(async () => {
    await db.delete(polyMarketOutcomes).where(eq(polyMarketOutcomes.conditionId, CONDITION));
  });

  async function stored() {
    const rows = await db
      .select()
      .from(polyMarketOutcomes)
      .where(eq(polyMarketOutcomes.conditionId, CONDITION));
    return new Map(rows.map((row) => [row.tokenId, row]));
  }

  it("resets only the CLOB-written 50-50 loser and a second run matches 0", async () => {
    const first = await repairClobTiedOutcomes({ db: db as never, logger: logger as never });
    expect(first.ok).toBe(true);
    expect(first.matched).toBeGreaterThanOrEqual(1);
    expect(first.updated).toBe(first.matched);

    const rows = await stored();
    expect(rows.get("508601")).toMatchObject({
      outcome: "unknown",
      payout: null,
      resolvedAt: null,
    });
    for (const seed of SEEDS.slice(1)) {
      expect(rows.get(seed.token), seed.token).toMatchObject({
        outcome: seed.outcome,
        resolvedAt: RESOLVED,
      });
    }
    expect(rows.get("508603")?.payout).toBe("0.00000000");
    expect(rows.get("508604")?.payout).toBe("0.50000000");

    const second = await repairClobTiedOutcomes({
      db: db as never,
      logger: logger as never,
      pass: "followup",
    });
    expect(second).toMatchObject({ matched: 0, updated: 0, ok: true });
    expect((await stored()).get("508601")?.outcome).toBe("unknown");
  });
});
