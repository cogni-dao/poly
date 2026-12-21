// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/market-outcome-held-lifecycle`
 * Purpose: Real-Postgres proofs that the CLOB outcome writer drives the ledger
 *   lifecycle for held fills of every protocol (bug.5098).
 * Scope: `runMarketOutcomeTick` against a real database with a fake CLOB client.
 * Invariants:
 *   - HELD_FIRST: live fills and cogni_wallet holdings precede paper fills.
 *   - HELD_REPOLLS_UNKNOWN: an old `unknown` row is polled again.
 *   - OUTCOME_DRIVES_LIFECYCLE: one protocol-blind UPDATE, CTF and V3 alike.
 *   - LIFECYCLE_UPDATE_IS_BOUNDED: 500 fills per tick, oldest first.
 *   - REDEEM_KEEPS_REDEEM: redeem-pipeline and terminal states never change.
 * Side-effects: IO (testcontainers Postgres)
 * Links: work/items/bug.5098
 * @internal
 */

import { randomUUID } from "node:crypto";
import type { MarketResolutionInput } from "@cogni/poly-market-provider/analysis";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { getAppDb } from "@/adapters/server/db/client";
import { eq, type SQL, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  heldTokensStatement,
  lifecycleMoveStatement,
  runMarketOutcomeTick,
} from "@/features/wallet-analysis/server/market-outcome-service";
import {
  billingAccounts,
  polyCopyTradeFills,
  polyMarketOutcomes,
  polyTraderCurrentPositions,
  polyTraderFillRollupsDaily,
  polyTraderWallets,
  users,
} from "@/shared/db/schema";

const db = getSeedDb();
const userId = randomUUID();
const billingAccountId = randomUUID();
const targetId = randomUUID();

// A V3 position id is a 75-digit integer; its condition id is a 66-character
// bytes31 id whose last byte is zero.
const V3_TOKEN = "1".repeat(75);
const V3_CONDITION = `0x${"ab".repeat(31)}00`;
const CTF_TOKEN =
  "52114319501245915516055106046884209969926127482827954674443846427813813222426";

const logs: Array<{ event?: string } & Record<string, unknown>> = [];
const logger = {
  child: () => logger,
  info: (fields: Record<string, unknown>) => void logs.push(fields),
  warn: (fields: Record<string, unknown>) => void logs.push(fields),
  error: (fields: Record<string, unknown>) => void logs.push(fields),
};

function cond(label: string): string {
  return `0x${Buffer.from(label).toString("hex").padEnd(64, "0")}`;
}

const resolutions = new Map<string, MarketResolutionInput>();
const getMarketResolution = vi.fn(
  async (conditionId: string) => resolutions.get(conditionId) ?? null
);

function closedMarket(
  winnerToken: string,
  loserToken: string
): MarketResolutionInput {
  return {
    closed: true,
    tokens: [
      { token_id: winnerToken, winner: true },
      { token_id: loserToken, winner: false },
    ],
  } as MarketResolutionInput;
}

async function tick(batchSize?: number) {
  logs.length = 0;
  getMarketResolution.mockClear();
  const result = await runMarketOutcomeTick({
    db: db as never,
    clobClient: { getMarketResolution },
    logger: logger as never,
    metrics: {} as never,
    ...(batchSize !== undefined ? { batchSize } : {}),
  });
  const ok = logs.find((l) => l.event === "poly.market-outcome.tick_ok");
  return { result, ok };
}

let fillSeq = 0;
function fillRow(input: {
  conditionId: string;
  tokenId: string;
  lifecycle?: string | null;
  status?: string;
  mode?: "live" | "paper";
  closedAt?: string;
  observedAt?: Date;
}) {
  fillSeq += 1;
  return {
    billingAccountId,
    createdByUserId: userId,
    targetId,
    fillId: `held:${fillSeq}:${randomUUID()}`,
    marketId: `prediction-market:polymarket:${input.conditionId}`,
    observedAt: input.observedAt ?? new Date("2026-12-01T00:00:00.000Z"),
    clientOrderId: `coid-${randomUUID()}`,
    orderId: `order-${randomUUID()}`,
    status: input.status ?? "filled",
    positionLifecycle: input.lifecycle ?? null,
    mode: input.mode ?? "live",
    attributes: {
      condition_id: input.conditionId,
      token_id: input.tokenId,
      filled_size_usdc: 5,
      ...(input.closedAt ? { closed_at: input.closedAt } : {}),
    },
  };
}

async function lifecycleOf(fillId: string): Promise<string | null | undefined> {
  const rows = await db
    .select({ lifecycle: polyCopyTradeFills.positionLifecycle })
    .from(polyCopyTradeFills)
    .where(eq(polyCopyTradeFills.fillId, fillId));
  return rows[0]?.lifecycle;
}

class Rollback extends Error {}

/** EXPLAIN (ANALYZE) a statement, then roll back so an UPDATE leaves no trace. */
async function explain(statement: SQL): Promise<PlanNode> {
  let plan: PlanNode | undefined;
  try {
    await db.transaction(async (tx) => {
      // ANALYZE alone cannot pin the plan; with seqscan off a Seq Scan appears only when no index path exists (bug.5241).
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const rows = (await tx.execute(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`
      )) as unknown as Array<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>;
      plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  if (!plan) throw new Error("no plan returned");
  return plan;
}

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
}

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

/** Rows produced by scans of the fills table (all loops). */
function fillRowsScanned(plan: PlanNode): number {
  return planNodes(plan)
    .filter(
      (n) =>
        n["Relation Name"] === "poly_copy_trade_fills" &&
        n["Node Type"].includes("Scan")
    )
    .reduce(
      (sum, n) => sum + (n["Actual Rows"] ?? 0) * (n["Actual Loops"] ?? 1),
      0
    );
}

function fillScanKinds(plan: PlanNode): string[] {
  return planNodes(plan)
    .filter((n) => n["Relation Name"] === "poly_copy_trade_fills")
    .map((n) => n["Node Type"]);
}

function indexNames(plan: PlanNode): string[] {
  return planNodes(plan).flatMap((n) =>
    n["Index Name"] ? [n["Index Name"]] : []
  );
}

// Safe on the shared component database only because vitest runs files one at
// a time (`fileParallelism: false`); every table cleared here is rebuilt by the
// file that needs it.
/**
 * Leave no dead rows or stale stats for the next file: only the table owner
 * may VACUUM or ANALYZE, and the service role skips both silently.
 */
async function reclaimFills() {
  await getAppDb().execute(sql`VACUUM (ANALYZE) poly_copy_trade_fills`);
}

async function wipe() {
  await db.delete(polyTraderFillRollupsDaily);
  await db.delete(polyCopyTradeFills);
  await db.delete(polyMarketOutcomes);
  await db.delete(polyTraderCurrentPositions);
}

describe("market outcome writer drives the ledger lifecycle (bug.5098)", () => {
  beforeAll(async () => {
    await db.insert(users).values({
      id: userId,
      name: "bug5098",
      walletAddress: `0x${randomUUID().replace(/-/g, "")}${"0".repeat(8)}`,
    });
    await db.insert(billingAccounts).values({
      id: billingAccountId,
      ownerUserId: userId,
      balanceCredits: 0n,
    });
  });

  afterAll(async () => {
    await wipe();
    await reclaimFills();
    await db
      .delete(polyTraderWallets)
      .where(eq(polyTraderWallets.label, "bug5098-wallet"));
    await db
      .delete(billingAccounts)
      .where(eq(billingAccounts.id, billingAccountId));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("moves CTF and V3 fills, live and paper, through the same path", async () => {
    await wipe();
    const ctfCondition = cond("ctf-1");
    const ctfLoserToken = "7001";
    resolutions.set(ctfCondition, closedMarket(CTF_TOKEN, ctfLoserToken));
    resolutions.set(V3_CONDITION, closedMarket("2".repeat(75), V3_TOKEN));
    const rows = [
      fillRow({ conditionId: ctfCondition, tokenId: CTF_TOKEN }),
      fillRow({
        conditionId: ctfCondition,
        tokenId: ctfLoserToken,
        lifecycle: "open",
      }),
      fillRow({ conditionId: V3_CONDITION, tokenId: V3_TOKEN }),
      fillRow({
        conditionId: V3_CONDITION,
        tokenId: V3_TOKEN,
        mode: "paper",
        lifecycle: "unresolved",
      }),
    ];
    await db.insert(polyCopyTradeFills).values(rows);

    const { result, ok } = await tick();

    expect(result.upserted).toBe(4);
    expect(await lifecycleOf(rows[0]!.fillId)).toBe("winner");
    expect(await lifecycleOf(rows[1]!.fillId)).toBe("loser");
    // The 75-digit V3 token resolves exactly like a CTF token, live and paper.
    expect(await lifecycleOf(rows[2]!.fillId)).toBe("loser");
    expect(await lifecycleOf(rows[3]!.fillId)).toBe("loser");
    expect(ok).toMatchObject({
      held_tokens: 3,
      lifecycle_winner: 1,
      lifecycle_loser: 3,
      lifecycle_more: false,
    });
  });

  it("re-polls an old unknown row for a held token, and leaves a fresh one alone", async () => {
    await wipe();
    const stale = cond("unknown-stale");
    const fresh = cond("unknown-fresh");
    resolutions.set(stale, closedMarket("8001", "8002"));
    resolutions.set(fresh, closedMarket("8101", "8102"));
    const staleFill = fillRow({ conditionId: stale, tokenId: "8001" });
    const freshFill = fillRow({ conditionId: fresh, tokenId: "8101" });
    await db.insert(polyCopyTradeFills).values([staleFill, freshFill]);
    await db.insert(polyMarketOutcomes).values([
      {
        conditionId: stale,
        tokenId: "8001",
        outcome: "unknown",
        resolvedAt: null,
        updatedAt: new Date(Date.now() - 10 * 60 * 1000),
      },
      {
        conditionId: fresh,
        tokenId: "8101",
        outcome: "unknown",
        resolvedAt: null,
        updatedAt: new Date(Date.now() - 60 * 1000),
      },
    ]);

    await tick();

    expect(getMarketResolution).toHaveBeenCalledTimes(1);
    expect(getMarketResolution).toHaveBeenCalledWith(stale);
    expect(await lifecycleOf(staleFill.fillId)).toBe("winner");
    expect(await lifecycleOf(freshFill.fillId)).toBeNull();
  });

  it("moves a held fill from a terminal row written by another writer, with no CLOB call", async () => {
    await wipe();
    const chainCondition = cond("chain-writer");
    const fill = fillRow({ conditionId: chainCondition, tokenId: "9001" });
    await db.insert(polyCopyTradeFills).values(fill);
    await db.insert(polyMarketOutcomes).values({
      conditionId: chainCondition,
      tokenId: "9001",
      outcome: "winner",
      payout: "1",
      resolvedAt: new Date("2026-12-02T00:00:00.000Z"),
    });

    await tick();

    expect(getMarketResolution).not.toHaveBeenCalled();
    expect(await lifecycleOf(fill.fillId)).toBe("winner");
  });

  it("never overwrites redeem-pipeline or terminal states, nor a closed_at row", async () => {
    await wipe();
    const protectedCondition = cond("protected");
    const states = [
      "winner",
      "redeem_pending",
      "redeemed",
      "abandoned",
      "loser",
      "dust",
      "closed",
    ] as const;
    const rows = states.map((lifecycle, index) =>
      fillRow({
        conditionId: protectedCondition,
        tokenId: `95${index}`,
        lifecycle,
      })
    );
    const closedAtRow = fillRow({
      conditionId: protectedCondition,
      tokenId: "9599",
      closedAt: "2026-11-30T00:00:00.000Z",
    });
    await db.insert(polyCopyTradeFills).values([...rows, closedAtRow]);
    // Every token carries a terminal row that disagrees with its lifecycle.
    await db.insert(polyMarketOutcomes).values(
      [...rows, closedAtRow].map((row, index) => ({
        conditionId: protectedCondition,
        tokenId: String((row.attributes as { token_id: string }).token_id),
        outcome: index % 2 === 0 ? "loser" : "winner",
        resolvedAt: new Date("2026-12-02T00:00:00.000Z"),
      }))
    );

    await tick();

    for (const [index, row] of rows.entries()) {
      expect(await lifecycleOf(row.fillId)).toBe(states[index]);
    }
    expect(await lifecycleOf(closedAtRow.fillId)).toBeNull();
  });

  it("skips a token whose terminal rows disagree", async () => {
    await wipe();
    const upper = `0xAB${"cd".repeat(31)}`;
    const fill = fillRow({ conditionId: upper.toLowerCase(), tokenId: "9701" });
    await db.insert(polyCopyTradeFills).values(fill);
    await db.insert(polyMarketOutcomes).values([
      {
        conditionId: upper,
        tokenId: "9701",
        outcome: "winner",
        resolvedAt: new Date("2026-12-02T00:00:00.000Z"),
      },
      {
        conditionId: upper.toLowerCase(),
        tokenId: "9701",
        outcome: "loser",
        resolvedAt: new Date("2026-12-02T00:00:00.000Z"),
      },
    ]);

    await tick();

    expect(await lifecycleOf(fill.fillId)).toBeNull();
  });

  it("drains 501 resolved fills in two ticks: 500, then 1", async () => {
    await wipe();
    const total = 501;
    const fills = Array.from({ length: total }, (_, index) =>
      fillRow({
        conditionId: cond(`drain-${index}`),
        tokenId: `${10_000 + index}`,
      })
    );
    await db.insert(polyCopyTradeFills).values(fills);
    await db.insert(polyMarketOutcomes).values(
      fills.map((fill, index) => ({
        conditionId: (fill.attributes as { condition_id: string }).condition_id,
        tokenId: (fill.attributes as { token_id: string }).token_id,
        outcome: "winner",
        resolvedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + index * 1000),
      }))
    );

    const first = await tick();
    expect(first.ok).toMatchObject({
      lifecycle_winner: 500,
      lifecycle_more: true,
    });
    const counts = await db
      .select({
        lifecycle: polyCopyTradeFills.positionLifecycle,
        n: sql<number>`count(*)::int`,
      })
      .from(polyCopyTradeFills)
      .groupBy(polyCopyTradeFills.positionLifecycle);
    expect(counts).toEqual(
      expect.arrayContaining([
        { lifecycle: "winner", n: 500 },
        { lifecycle: null, n: 1 },
      ])
    );
    const second = await tick();
    expect(second.ok).toMatchObject({
      lifecycle_winner: 1,
      lifecycle_more: false,
    });
    expect(await lifecycleOf(fills[total - 1]!.fillId)).toBe("winner");
  });

  it("polls live fills and cogni_wallet holdings before paper, and logs the waiting count", async () => {
    await wipe();
    const live = cond("order-live");
    const holding = cond("order-holding");
    const paperA = cond("order-paper-a");
    const paperB = cond("order-paper-b");
    for (const c of [live, holding, paperA, paperB]) {
      resolutions.set(c, closedMarket("6001", "6002"));
    }
    await db.insert(polyCopyTradeFills).values([
      // Paper rows are inserted first so insertion order cannot explain the result.
      fillRow({ conditionId: paperA, tokenId: "6001", mode: "paper" }),
      fillRow({ conditionId: paperB, tokenId: "6001", mode: "paper" }),
      fillRow({ conditionId: live, tokenId: "6001" }),
    ]);
    const [wallet] = await db
      .insert(polyTraderWallets)
      .values({
        walletAddress: `0x${randomUUID().replace(/-/g, "")}${"0".repeat(8)}`,
        kind: "cogni_wallet",
        label: "bug5098-wallet",
      })
      .returning();
    await db.insert(polyTraderCurrentPositions).values({
      traderWalletId: wallet!.id,
      conditionId: holding,
      tokenId: "6001",
      shares: "1",
      costBasisUsdc: "1",
      currentValueUsdc: "1",
      avgPrice: "1",
      contentHash: "bug5098",
    });

    const { ok } = await tick(2);

    const polled = getMarketResolution.mock.calls.map(([c]) => c).sort();
    expect(polled).toEqual([holding, live].sort());
    expect(ok).toMatchObject({
      held_tokens: 2,
      held_eligible: 4,
      held_waiting: 2,
    });
  });
  describe("a ledger loser needs proof (LOSER_NEEDS_PROOF)", () => {
    const resolvedAt = new Date("2026-12-02T00:00:00.000Z");

    it("moves a legacy chain-writer loser with no sibling row", async () => {
      await wipe();
      const condition = cond("chain-loser");
      const fill = fillRow({ conditionId: condition, tokenId: "5601" });
      await db.insert(polyCopyTradeFills).values(fill);
      // The redeem chain writer stores only the funder's own token.
      await db.insert(polyMarketOutcomes).values({
        conditionId: condition,
        tokenId: "5601",
        outcome: "loser",
        payout: "0",
        resolvedAt,
        raw: {
          outcome_index: 1,
          negative_risk: false,
          payout_numerator: "0",
          payout_denominator: "1",
        },
      });

      await tick();

      expect(await lifecycleOf(fill.fillId)).toBe("loser");
    });

    it("moves a legacy CLOB loser whose own raw shows one other winner", async () => {
      await wipe();
      const condition = cond("clob-loser");
      const fill = fillRow({ conditionId: condition, tokenId: "5701" });
      await db.insert(polyCopyTradeFills).values(fill);
      // An earlier build wrote only the held token's row; its raw is the
      // whole market response.
      await db.insert(polyMarketOutcomes).values({
        conditionId: condition,
        tokenId: "5701",
        outcome: "loser",
        resolvedAt,
        raw: {
          closed: true,
          tokens: [
            { token_id: "5701", winner: false },
            { token_id: "5702", winner: true },
          ],
        },
      });

      await tick();

      expect(await lifecycleOf(fill.fillId)).toBe("loser");
    });

    it("moves a loser when a sibling token is a terminal winner", async () => {
      await wipe();
      const condition = cond("sibling-winner");
      const fill = fillRow({ conditionId: condition, tokenId: "5801" });
      await db.insert(polyCopyTradeFills).values(fill);
      await db.insert(polyMarketOutcomes).values([
        {
          conditionId: condition,
          tokenId: "5801",
          outcome: "loser",
          resolvedAt,
        },
        {
          conditionId: condition,
          tokenId: "5802",
          outcome: "winner",
          resolvedAt,
        },
      ]);

      await tick();

      expect(await lifecycleOf(fill.fillId)).toBe("loser");
    });

    it("blocks a no-winner loser (void or 50-50 written by an earlier build)", async () => {
      await wipe();
      const condition = cond("void-market");
      const blocked = [
        // CLOB raw with zero winners, on every token.
        fillRow({ conditionId: condition, tokenId: "5501" }),
        // CLOB raw with two winners.
        fillRow({ conditionId: condition, tokenId: "5503" }),
        // Raw with no evidence at all.
        fillRow({ conditionId: condition, tokenId: "5504" }),
      ];
      await db.insert(polyCopyTradeFills).values(blocked);
      const noWinners = {
        closed: true,
        tokens: [
          { token_id: "5501", winner: false },
          { token_id: "5502", winner: false },
        ],
      };
      await db.insert(polyMarketOutcomes).values([
        {
          conditionId: condition,
          tokenId: "5501",
          outcome: "loser",
          resolvedAt,
          raw: noWinners,
        },
        {
          conditionId: condition,
          tokenId: "5502",
          outcome: "loser",
          resolvedAt,
          raw: noWinners,
        },
        {
          conditionId: condition,
          tokenId: "5503",
          outcome: "loser",
          resolvedAt,
          raw: {
            closed: true,
            tokens: [
              { token_id: "5503", winner: false },
              { token_id: "5505", winner: true },
              { token_id: "5506", winner: true },
            ],
          },
        },
        {
          conditionId: condition,
          tokenId: "5504",
          outcome: "loser",
          resolvedAt,
          raw: {},
        },
      ]);
      // The market itself is `unknown` on CLOB (bug.5086), so no later poll
      // can supply a winner.
      resolutions.set(condition, noWinners as MarketResolutionInput);

      await tick();
      await tick();

      for (const fill of blocked) {
        expect(await lifecycleOf(fill.fillId)).toBeNull();
      }
    });
  });

  it("reserves a tenth of the held slots for paper tokens", async () => {
    await wipe();
    const liveConditions = Array.from({ length: 15 }, (_, i) =>
      cond(`rsv-live-${i}`)
    );
    const paperCondition = cond("rsv-paper");
    for (const c of [...liveConditions, paperCondition]) {
      resolutions.set(c, closedMarket("7001", "7002"));
    }
    await db.insert(polyCopyTradeFills).values([
      ...liveConditions.map((c) =>
        fillRow({ conditionId: c, tokenId: "7001" })
      ),
      fillRow({
        conditionId: paperCondition,
        tokenId: "7001",
        mode: "paper",
      }),
    ]);

    // 10 slots: 9 live, 1 reserved for paper, though 15 live tokens wait.
    await tick(10);

    const polled = getMarketResolution.mock.calls.map(([c]) => c);
    expect(polled).toContain(paperCondition);
    expect(polled.filter((c) => c !== paperCondition)).toHaveLength(9);
  });

  it("backs off a held token that CLOB does not list instead of pinning the queue front", async () => {
    await wipe();
    const missing = cond("clob-null");
    const healthy = cond("clob-ok");
    resolutions.delete(missing);
    resolutions.set(healthy, closedMarket("4401", "4402"));
    await db
      .insert(polyCopyTradeFills)
      .values([
        fillRow({ conditionId: missing, tokenId: "4301" }),
        fillRow({ conditionId: healthy, tokenId: "4401" }),
      ]);

    await tick(1);
    // The unknown row's fresh updated_at moves it behind the other token.
    const second = await tick(1);

    expect(getMarketResolution).toHaveBeenCalledTimes(1);
    expect(getMarketResolution).toHaveBeenCalledWith(healthy);
    expect(second.ok).toMatchObject({ held_tokens: 1 });
  });

  it("a research-tier timeout on a locked rollup table fails nothing and the held fill still moves", async () => {
    await wipe();
    const lockedCondition = cond("research-lock");
    resolutions.set(lockedCondition, closedMarket("3301", "3302"));
    const fill = fillRow({ conditionId: lockedCondition, tokenId: "3301" });
    await db.insert(polyCopyTradeFills).values(fill);

    // A second connection holds ACCESS EXCLUSIVE on the table the research
    // tier reads, so its statement waits until the 1.5 s timeout cancels it.
    const locker = postgres(process.env.DATABASE_SERVICE_URL as string, {
      max: 1,
    });
    let observed: Awaited<ReturnType<typeof tick>> | undefined;
    try {
      await locker.begin(async (tx) => {
        await tx`LOCK TABLE poly_trader_fill_rollups_daily IN ACCESS EXCLUSIVE MODE`;
        observed = await tick();
      });
    } finally {
      await locker.end();
    }

    expect(observed?.ok).toMatchObject({ research_phase: "timeout" });
    expect(Number(observed?.ok?.research_selection_ms)).toBeGreaterThanOrEqual(
      1400
    );
    expect(Number(observed?.ok?.research_selection_ms)).toBeLessThan(5000);
    expect(await lifecycleOf(fill.fillId)).toBe("winner");
    expect(logs.some((l) => l.event === "poly.market-outcome.tick_error")).toBe(
      false
    );
  });

  it("reads only the open set: both statements skip a 6,000-row closed ledger", async () => {
    await wipe();
    const closedCount = 6_000;
    const openCount = 500;
    const closedRows = Array.from({ length: closedCount }, (_, index) =>
      fillRow({
        conditionId: cond(`hist-${index}`),
        tokenId: `${200_000 + index}`,
        lifecycle: index % 2 === 0 ? "closed" : "redeemed",
      })
    );
    const openRows = Array.from({ length: openCount }, (_, index) =>
      fillRow({
        conditionId: cond(`open-${index}`),
        tokenId: `${300_000 + index}`,
      })
    );
    try {
      for (let at = 0; at < closedRows.length; at += 2_000) {
        await db
          .insert(polyCopyTradeFills)
          .values(closedRows.slice(at, at + 2_000));
      }
      await db.insert(polyCopyTradeFills).values(openRows);
      // Only the table owner may ANALYZE; the service role skips it silently.
      await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);

      for (const plan of [
        await explain(heldTokensStatement(100)),
        await explain(lifecycleMoveStatement()),
      ]) {
        expect(indexNames(plan), JSON.stringify(plan).slice(0, 2500)).toContain(
          "poly_copy_trade_fills_open_lifecycle_idx"
        );
        expect(fillScanKinds(plan)).not.toContain("Seq Scan");
        // Rows read from the ledger follow the open population (a statement may
        // visit each open row twice), never the 6,000-row closed history.
        expect(fillRowsScanned(plan)).toBeLessThanOrEqual(2 * openCount);
      }
    } finally {
      await wipe();
      await reclaimFills();
    }
  });
});
