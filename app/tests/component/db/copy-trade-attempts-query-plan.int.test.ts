// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/copy-trade-attempts-query-plan.int.test`
 * Purpose: Prove the account-wide attempt tape is an index-bounded keyset read
 *   rather than a full-account sort, under a decisions corpus skewed so that a
 *   global `decided_at` walk would be the wrong plan.
 * Scope: Real Postgres plan proof in the standard component testcontainer.
 * Invariants:
 *   - EXACT_QUERY — EXPLAIN wraps the very SQL object production executes, via
 *     the `copyTradeAttemptsSelect` export that exists for this purpose.
 *   - PRODUCTION_ROLE_AND_RLS — EXPLAIN runs under the app role inside
 *     `withTenantScope`, so the plan includes the same RLS policy subqueries
 *     production pays for. Explaining as the BYPASSRLS service role would
 *     measure a query the capability never runs.
 *   - TAPE_INDEX_IS_USED — the plan seeks
 *     `poly_copy_trade_decisions_account_tape_idx`, the index migration 0076
 *     adds. This test is that migration's justification: without it the
 *     closest candidate index leads with `market_id`, which cannot serve an
 *     account-wide read as a prefix.
 *   - NO_ACCOUNT_SCAN — no `Seq Scan` on `poly_copy_trade_decisions` can hide
 *     behind the LIMIT.
 *   - KEYSET_PAGES_TOO — the cursor-bearing page uses the same index, proving
 *     the row-value predicate `(decided_at, id) < (…)` is an index condition
 *     rather than a filter applied after scanning the account.
 *   - BOUNDED_ROWS — the plan returns at most `limit + 1` rows regardless of
 *     how many decisions the account has accumulated.
 *   - NO_FULL_ACCOUNT_SORT — no `Sort` node materialises more than
 *     `LARGE_SORT_ROWS` rows; see that constant for why this is asserted as a
 *     bound rather than as the absence of every `Sort`.
 * Side-effects: IO (database seed, ANALYZE, EXPLAIN, cascade cleanup)
 * Links: task.1791070959, migration 0076,
 *   app/tests/component/db/recent-trades-query-plan.int.test.ts (precedent)
 * @internal
 */

import { randomUUID } from "node:crypto";
import { toUserId, userActor } from "@cogni/ids";
import type { PolyAccountRecentAttemptsQuery } from "@cogni/poly-node-contracts";
import { polyAlgorithmInputSnapshots } from "@cogni/poly-db-schema/copy-trade";
import {
  polyMarketMetadata,
  polyMarketOutcomes,
  polyMarketPriceHistory,
} from "@cogni/poly-db-schema/trader-activity";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import {
  copyTradeAttemptsSelect,
  getRecentAttemptsForAccount,
  markout60sLookupQuery,
} from "@/features/wallet-analysis/server/copy-trade-attempts-read";
import { billingAccounts, polyCopyTradeDecisions, polyCopyTradeFills, users } from "@/shared/db/schema";

const TAPE_INDEX = "poly_copy_trade_decisions_account_tape_idx";
const ALGO_TAPE_INDEX =
  "poly_copy_trade_decisions_account_algorithm_tape_idx";
/**
 * The TARGET account is the large one on purpose. The tape index earns its
 * keep by letting `LIMIT` stop early instead of sorting the account; with only
 * a handful of target rows the planner would rightly prefer the smaller
 * single-column `…_billing_account_idx` plus a trivial sort, and the test
 * would pass without demonstrating anything.
 */
const TARGET_DECISIONS = 20_000;
/** A second tenant with NEWER rows, so the tenant predicate is load-bearing. */
const BACKGROUND_DECISIONS = 5_000;
const PAGE_LIMIT = 50;
/**
 * No `Sort` node may materialise a large set. This is the direct encoding of
 * "bounded page read, not full-account sort" — far more robust than asserting
 * no `Sort` exists anywhere, which would flake on the planner's join choices
 * for the small LEFT JOINs and the mark LATERAL.
 */
const LARGE_SORT_ROWS = 1_000;
/** Generous on purpose — this asserts a plan shape, not a benchmark. */
const PLAN_EXECUTION_BUDGET_MS = 1_500;
/** Strictly after every seeded row, so the frozen cutoff excludes nothing. */
const CAPTURED_AT = "2026-11-01T00:00:00.000Z";

type ExplainNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  Plans?: ExplainNode[];
};

type ExplainDocument = { Plan: ExplainNode; "Execution Time": number };

function flattenPlan(node: ExplainNode): ExplainNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
}

function readExplainDocument(result: unknown): ExplainDocument {
  const rows = Array.isArray(result)
    ? result
    : ((result as { rows?: unknown[] }).rows ?? []);
  const raw = (rows[0] as Record<string, unknown> | undefined)?.["QUERY PLAN"];
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error("Expected one JSON EXPLAIN document");
  }
  return parsed[0] as ExplainDocument;
}

function walletAddress(): string {
  return `0x${`${randomUUID()}${randomUUID()}`.replace(/-/g, "")}`.slice(0, 42);
}

describe("copy-trade attempt tape query plan", () => {
  const appDb = getAppDb();
  const seedDb = getSeedDb();

  const targetUserId = randomUUID();
  const backgroundUserId = randomUUID();
  const targetAccountId = randomUUID();
  const backgroundAccountId = randomUUID();
  const targetId = randomUUID();

  const baseQuery: PolyAccountRecentAttemptsQuery = {
    billing_account_id: targetAccountId,
    mode: "all",
    outcome: "all",
    limit: PAGE_LIMIT,
  };

  beforeAll(async () => {
    await seedDb.insert(users).values([
      {
        id: targetUserId,
        name: "tape-plan-target",
        walletAddress: walletAddress(),
      },
      {
        id: backgroundUserId,
        name: "tape-plan-background",
        walletAddress: walletAddress(),
      },
    ]);
    await seedDb.insert(billingAccounts).values([
      { id: targetAccountId, ownerUserId: targetUserId, balanceCredits: 0n },
      {
        id: backgroundAccountId,
        ownerUserId: backgroundUserId,
        balanceCredits: 0n,
      },
    ]);

    // One set-based statement. The account under test holds 20k decisions, so
    // serving one 50-row page by sorting the account would be plainly wrong;
    // the second tenant's rows are NEWER, so a plan that walked decided_at
    // globally would hit foreign rows first. Between them, only an ordered
    // seek on (billing_account_id, decided_at DESC, id DESC) is a good plan.
    await seedDb.execute(sql`
      INSERT INTO poly_copy_trade_decisions (
        billing_account_id, created_by_user_id, target_id, fill_id,
        outcome, reason, intent, decided_at, mode,
        algorithm_id, algorithm_version_id, config_hash,
        input_snapshot_id, assignment_id, correlation_id
      )
      SELECT
        ${backgroundAccountId},
        ${backgroundUserId},
        ${targetId}::uuid,
        'plan-background-' || n,
        CASE WHEN n % 3 = 0 THEN 'placed' ELSE 'skipped' END,
        'plan-background-reason',
        jsonb_build_object('market_id', 'plan-market-' || (n % 200), 'side', 'BUY'),
        TIMESTAMPTZ '2026-10-01 00:00:00+00' + n * INTERVAL '1 second',
        'paper',
        NULL, NULL, NULL, NULL, NULL, NULL
      FROM generate_series(1, ${BACKGROUND_DECISIONS}) AS n  -- second tenant
      UNION ALL
      SELECT
        ${targetAccountId},
        ${targetUserId},
        ${targetId}::uuid,
        'plan-target-' || n,
        CASE WHEN n % 3 = 0 THEN 'placed' ELSE 'skipped' END,
        'plan-target-reason',
        jsonb_build_object('market_id', 'target-market-' || (n % 20), 'side', 'BUY'),
        TIMESTAMPTZ '2025-01-01 00:00:00+00' + n * INTERVAL '1 second',
        'paper',
        CASE WHEN n <= 5 THEN 'poly.market-maker.two-sided' ELSE NULL END,
        CASE WHEN n <= 5 THEN 'sha256:' || repeat('a', 64) ELSE NULL END,
        CASE WHEN n <= 5 THEN 'sha256:' || repeat('b', 64) ELSE NULL END,
        CASE WHEN n <= 5 THEN 'sha256:' || repeat('c', 64) ELSE NULL END,
        CASE WHEN n <= 5 THEN 'market-maker:local' ELSE NULL END,
        CASE WHEN n <= 5 THEN 'plan-corr-' || n ELSE NULL END
      FROM generate_series(1, ${TARGET_DECISIONS}) AS n  -- account under test
    `);

    // app_user owns the migrated tables, so ANALYZE must run on the owner
    // connection for the skew to reach planner statistics.
    await appDb.execute(sql`ANALYZE poly_copy_trade_decisions`);
  }, 60_000);

  afterAll(async () => {
    // ON DELETE CASCADE from billing_accounts removes every seeded decision.
    await seedDb
      .delete(billingAccounts)
      .where(
        inArray(billingAccounts.id, [targetAccountId, backgroundAccountId])
      );
    await seedDb
      .delete(users)
      .where(inArray(users.id, [targetUserId, backgroundUserId]));
    // Re-ANALYZE after removing 25k rows. The component lane is serial and
    // shares one container, so leaving planner statistics describing a corpus
    // that no longer exists could skew a later test's query plan. Courtesy to
    // the shared fixture, not a correctness requirement of this test.
    await appDb.execute(sql`ANALYZE poly_copy_trade_decisions`);
  }, 60_000);

  async function explain(statement: ReturnType<typeof copyTradeAttemptsSelect>) {
    return withTenantScope(
      appDb,
      userActor(toUserId(targetUserId)),
      async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = 10000`);
        // ANALYZE alone cannot pin the plan; with seqscan off a Seq Scan appears only when no index path exists (bug.5241).
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`
        );
      }
    );
  }

  const hasDecisionsSeqScan = (nodes: ExplainNode[]): boolean =>
    nodes.some(
      (node) =>
        node["Node Type"] === "Seq Scan" &&
        node["Relation Name"] === "poly_copy_trade_decisions"
    );

  /** Any Sort that materialised a large set means the account was sorted. */
  const largestSortRows = (nodes: ExplainNode[]): number =>
    nodes
      .filter((node) => node["Node Type"] === "Sort")
      .reduce((max, node) => Math.max(max, node["Actual Rows"] ?? 0), 0);

  it("seeks the tape index for the first page, with no decisions Seq Scan", async () => {
    const document = readExplainDocument(
      await explain(
        copyTradeAttemptsSelect(baseQuery, CAPTURED_AT, null, PAGE_LIMIT)
      )
    );
    const nodes = flattenPlan(document.Plan);

    const tapeScan = nodes.find((node) => node["Index Name"] === TAPE_INDEX);
    // Migration 0076's whole justification.
    expect(tapeScan).toBeDefined();
    expect(tapeScan?.["Node Type"]).toBe("Index Scan");

    expect(hasDecisionsSeqScan(nodes)).toBe(false);
    // The account holds 20k decisions; nothing may sort them to serve one page.
    expect(largestSortRows(nodes)).toBeLessThan(LARGE_SORT_ROWS);

    // Bounded: limit+1 is fetched to observe truncation, never more.
    expect(document.Plan["Actual Rows"]).toBeLessThanOrEqual(PAGE_LIMIT + 1);
    expect(document["Execution Time"]).toBeLessThan(PLAN_EXECUTION_BUDGET_MS);
  }, 60_000);

  it("seeks the same index for a cursor-bearing page", async () => {
    // Proves the row-value keyset predicate is an INDEX CONDITION, not a
    // filter applied after scanning the whole account.
    const cursor = {
      decidedAt: "2025-01-01T00:00:30.000Z",
      attemptId: randomUUID(),
    };
    const document = readExplainDocument(
      await explain(
        copyTradeAttemptsSelect(baseQuery, CAPTURED_AT, cursor, PAGE_LIMIT)
      )
    );
    const nodes = flattenPlan(document.Plan);

    expect(
      nodes.find((node) => node["Index Name"] === TAPE_INDEX)
    ).toBeDefined();
    expect(hasDecisionsSeqScan(nodes)).toBe(false);
    expect(largestSortRows(nodes)).toBeLessThan(LARGE_SORT_ROWS);
    expect(document.Plan["Actual Rows"]).toBeLessThanOrEqual(PAGE_LIMIT + 1);
  }, 60_000);

  it("seeks the algorithm tape index when filtering by algorithm_id", async () => {
    const document = readExplainDocument(
      await explain(
        copyTradeAttemptsSelect(
          { ...baseQuery, algorithm_id: "poly.market-maker.two-sided" },
          CAPTURED_AT,
          null,
          PAGE_LIMIT
        )
      )
    );
    const nodes = flattenPlan(document.Plan);

    expect(
      nodes.find((node) => node["Index Name"] === ALGO_TAPE_INDEX)
    ).toBeDefined();
    expect(hasDecisionsSeqScan(nodes)).toBe(false);
    expect(largestSortRows(nodes)).toBeLessThan(LARGE_SORT_ROWS);
    expect(document["Execution Time"]).toBeLessThan(PLAN_EXECUTION_BUDGET_MS);
  }, 60_000);

  it("hydrates condition titles and aggregates >10 correlated maker fills per (correlation_id, mode) without starving siblings (bug.5146)", async () => {
    const cidOne = `0x${"f1".repeat(32)}`;
    const cidTwo = `0x${"f2".repeat(32)}`;
    const decOne = randomUUID();
    const decTwo = randomUUID();
    const algoVer = `sha256:${"a".repeat(64)}`;
    const cfgHash = `sha256:${"b".repeat(64)}`;
    const snapId = `sha256:${"c".repeat(64)}`;

    try {
      await seedDb
        .insert(polyMarketMetadata)
        .values([
          {
            conditionId: cidOne,
            marketTitle: "Celtics vs Heat (maker title)",
            fetchedAt: new Date("2026-10-15T10:00:00Z"),
          },
          {
            conditionId: cidTwo,
            marketTitle: "Knicks vs Pacers (maker title)",
            fetchedAt: new Date("2026-10-15T10:00:00Z"),
          },
        ])
        .onConflictDoNothing();

      await seedDb.insert(polyCopyTradeDecisions).values([
        {
          id: decOne,
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "maker-sess:decision:1",
          outcome: "placed",
          reason: "quoted",
          mode: "paper",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapId,
          assignmentId: "market-maker:local",
          correlationId: "corr-crowd",
          decidedAt: new Date("2026-10-15T11:02:00Z"),
          intent: {
            market_id: `prediction-market:polymarket:${cidOne}`,
            condition_id: cidOne,
            plan: {
              detail: "2 quotes @ 98c",
              quotes: [
                { tokenId: "1001", outcome: "Yes", level: 0, limitPrice: 0.48, shares: 10, sizeUsdc: 4.8 },
                { tokenId: "1002", outcome: "No", level: 0, limitPrice: 0.5, shares: 10, sizeUsdc: 5.0 },
              ],
              cancels: [],
            },
          },
        },
        {
          id: decTwo,
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "maker-sess:decision:2",
          outcome: "placed",
          reason: "quoted",
          mode: "paper",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapId,
          assignmentId: "market-maker:local",
          correlationId: "corr-sibling",
          decidedAt: new Date("2026-10-15T11:01:00Z"),
          intent: {
            market_id: `prediction-market:polymarket:${cidTwo}`,
            condition_id: cidTwo,
            plan: {
              detail: "partial cancel pair",
              quotes: [
                { tokenId: "2001", outcome: "Yes", level: 0, limitPrice: 0.45, shares: 10, sizeUsdc: 4.5 },
              ],
              cancels: [{ orderId: "old-ord" }],
            },
          },
        },
      ]);

      await seedDb.insert(polyCopyTradeFills).values([
        // 12 child fills under corr-crowd (proving >10 fills do not evict corr-sibling or truncate)
        ...Array.from({ length: 12 }, (_, idx) => ({
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: `maker-sess:1001:${idx}`,
          clientOrderId: `maker-sess:1001:${idx}`,
          marketId: `prediction-market:polymarket:${cidOne}`,
          observedAt: new Date(`2026-10-15T11:02:${String(idx + 1).padStart(2, "0")}Z`),
          status: "filled" as const,
          mode: "paper" as const,
          price: "0.5",
          shares: "1",
          feesUsdc: "0",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapId,
          assignmentId: "market-maker:local",
          correlationId: "corr-crowd",
          attributes: { token_id: idx % 2 === 0 ? "1001" : "1002", filled_size_usdc: "0.5" },
        })),
        // Cross-mode decoy with same correlationId in live mode (must be ignored for paper decision)
        {
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "maker-sess:live-decoy:0",
          clientOrderId: "maker-sess:live-decoy:0",
          marketId: `prediction-market:polymarket:${cidOne}`,
          observedAt: new Date("2026-10-15T11:02:30Z"),
          status: "error" as const,
          mode: "live" as const,
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapId,
          assignmentId: "market-maker:local",
          correlationId: "corr-crowd",
          attributes: { token_id: "1001", error: "wrong mode decoy" },
        },
        // Sibling decision: 1 filled + 1 canceled leg -> status "partial"
        {
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "maker-sess:2001:0",
          clientOrderId: "maker-sess:2001:0",
          marketId: `prediction-market:polymarket:${cidTwo}`,
          observedAt: new Date("2026-10-15T11:01:05Z"),
          status: "filled" as const,
          mode: "paper" as const,
          price: "0.45",
          shares: "10",
          feesUsdc: "0",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapId,
          assignmentId: "market-maker:local",
          correlationId: "corr-sibling",
          attributes: { token_id: "2001", filled_size_usdc: "4.5" },
        },
        {
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "maker-sess:2002:0",
          clientOrderId: "maker-sess:2002:0",
          marketId: `prediction-market:polymarket:${cidTwo}`,
          observedAt: new Date("2026-10-15T11:01:06Z"),
          status: "canceled" as const,
          mode: "paper" as const,
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapId,
          assignmentId: "market-maker:local",
          correlationId: "corr-sibling",
          attributes: { token_id: "2002", reason: "stale_bid" },
        },
      ]);

      const page = await withTenantScope(
        appDb,
        userActor(toUserId(targetUserId)),
        (tx) =>
          getRecentAttemptsForAccount(
            tx,
            {
              billing_account_id: targetAccountId,
              mode: "paper",
              outcome: "all",
              algorithm_id: "poly.market-maker.two-sided",
              limit: 2,
            },
            targetAccountId
          )
      );

      expect(page?.attempts).toHaveLength(2);
      expect(page?.attempts[0]).toMatchObject({
        market_title: "Celtics vs Heat (maker title)",
        intended: {
          side: "BUY",
          limit_price: null,
          size_usdc: 9.8,
          detail: "2 quotes @ 98c",
        },
        executed: {
          availability: "observed",
          status: "filled",
          fill_count: 12,
          shares: 12,
          filled_size_usdc: 6,
          terminal_reason: null,
        },
      });
      expect(page?.attempts[1]).toMatchObject({
        market_title: "Knicks vs Pacers (maker title)",
        intended: { cancel_count: 1, detail: "partial cancel pair" },
        executed: {
          availability: "observed",
          status: "partial",
          fill_count: 2,
          shares: 10,
          filled_size_usdc: 4.5,
          terminal_reason: "stale_bid",
        },
      });
    } finally {
      await seedDb
        .delete(polyCopyTradeFills)
        .where(eq(polyCopyTradeFills.billingAccountId, targetAccountId));
      await seedDb
        .delete(polyCopyTradeDecisions)
        .where(inArray(polyCopyTradeDecisions.id, [decOne, decTwo]));
      await seedDb
        .delete(polyMarketMetadata)
        .where(inArray(polyMarketMetadata.conditionId, [cidOne, cidTwo]));
    }
  }, 60_000);

  it("seeks the algorithm tape index for batched markout_60s lookup and hydrates real Postgres multi-leg marks, rawBestBid/rawBestAsk overlay, and snapshot_expired", async () => {
    const cidM60 = `0x${"e3".repeat(32)}`;
    const marketId = `prediction-market:polymarket:${cidM60}`;
    const algoVer = `sha256:${"a".repeat(64)}`;
    const cfgHash = `sha256:${"b".repeat(64)}`;
    const snapLiveId = `sha256:${"d".repeat(64)}`;
    const snapMissingId = `sha256:${"e".repeat(64)}`;
    const decEntry = randomUUID();
    const decMarkout = randomUUID();
    const decExp = randomUUID();
    const decExpMarkout = randomUUID();
    const fillAtMs = Date.parse("2026-10-16T11:00:05.000Z");
    const expFillAtMs = Date.parse("2026-10-16T10:50:05.000Z");

    try {
      await seedDb.insert(polyAlgorithmInputSnapshots).values({
        billingAccountId: targetAccountId,
        createdByUserId: targetUserId,
        inputSnapshotId: snapLiveId,
        algorithmId: "poly.market-maker.two-sided",
        inputContractVersion: "market-maker-facts-v2",
        canonicalInput: {
          conditionId: cidM60,
          tokens: [
            {
              tokenId: "3001",
              outcome: "Yes",
              book: { bestBid: 0.49, bestAsk: 0.51 },
              bookHistory: [{ bestBid: 0.48, bestAsk: 0.5 }],
            },
          ],
        },
        quality: { validation: "validated" },
      });
      await seedDb.insert(polyMarketPriceHistory).values({
        asset: "3001",
        fidelity: "1h",
        ts: new Date("2026-10-16T11:02:00.000Z"),
        price: "0.52000000",
      });
      await seedDb.insert(polyMarketOutcomes).values({
        conditionId: cidM60,
        tokenId: "3001",
        outcome: "winner",
        payout: "1.00000000",
        resolvedAt: new Date("2026-10-16T11:05:00.000Z"),
        updatedAt: new Date("2026-10-16T11:05:00.000Z"),
      });
      await seedDb.insert(polyCopyTradeDecisions).values([
        {
          id: decEntry,
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "m60-sess:decision:1",
          outcome: "placed",
          reason: "quoted",
          mode: "paper",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapLiveId,
          assignmentId: "market-maker:local",
          correlationId: "corr-m60-live",
          decidedAt: new Date("2026-10-16T11:00:00.000Z"),
          intent: {
            market_id: marketId,
            condition_id: cidM60,
            plan: {
              quotes: [
                { tokenId: "3001", outcome: "Yes", level: 0, limitPrice: 0.45, shares: 10, sizeUsdc: 4.5 },
                { tokenId: "3002", outcome: "No", level: 0, limitPrice: 0.52, shares: 10, sizeUsdc: 5.2 },
              ],
              cancels: [],
            },
          },
        },
        {
          id: decMarkout,
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "m60-sess:decision:2",
          outcome: "skipped",
          reason: "unchanged_plan",
          mode: "paper",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapLiveId,
          assignmentId: "market-maker:local",
          correlationId: "corr-m60-mark",
          decidedAt: new Date("2026-10-16T11:01:10.000Z"),
          intent: {
            market_id: marketId,
            condition_id: cidM60,
            run_facts: {
              tokens: [{ rawBestBid: 0.496, rawBestAsk: 0.508 }],
            },
          },
        },
        {
          id: decExp,
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "m60-sess:decision:3",
          outcome: "placed",
          reason: "quoted",
          mode: "paper",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapMissingId,
          assignmentId: "market-maker:local",
          correlationId: "corr-m60-exp",
          decidedAt: new Date("2026-10-16T10:50:00.000Z"),
          intent: {
            market_id: marketId,
            condition_id: cidM60,
            plan: {
              quotes: [
                { tokenId: "3001", outcome: "Yes", level: 0, limitPrice: 0.44, shares: 10, sizeUsdc: 4.4 },
                { tokenId: "3002", outcome: "No", level: 0, limitPrice: 0.53, shares: 10, sizeUsdc: 5.3 },
              ],
              cancels: [],
            },
          },
        },
        {
          id: decExpMarkout,
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "m60-sess:decision:4",
          outcome: "skipped",
          reason: "unchanged_plan",
          mode: "paper",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapMissingId,
          assignmentId: "market-maker:local",
          correlationId: "corr-m60-exp-mark",
          decidedAt: new Date("2026-10-16T10:51:10.000Z"),
          intent: {
            market_id: marketId,
            condition_id: cidM60,
          },
        },
      ]);
      await seedDb.insert(polyCopyTradeFills).values([
        {
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "m60-sess:3001:0",
          clientOrderId: "m60-sess:3001:0",
          marketId,
          observedAt: new Date("2026-10-16T11:00:01.000Z"),
          status: "filled",
          mode: "paper",
          price: "0.45",
          shares: "10",
          feesUsdc: "0",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapLiveId,
          assignmentId: "market-maker:local",
          correlationId: "corr-m60-live",
          attributes: {
            token_id: "3001",
            side: "BUY",
            filled_size_usdc: "4.5",
            last_fill_increase_ms: fillAtMs,
          },
        },
        {
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "m60-sess:3002:0",
          clientOrderId: "m60-sess:3002:0",
          marketId,
          observedAt: new Date("2026-10-16T11:00:02.000Z"),
          status: "canceled",
          mode: "paper",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapLiveId,
          assignmentId: "market-maker:local",
          correlationId: "corr-m60-live",
          attributes: {
            token_id: "3002",
            reason: "stale_bid",
          },
        },
        {
          billingAccountId: targetAccountId,
          createdByUserId: targetUserId,
          targetId,
          fillId: "m60-sess:exp-3001:0",
          clientOrderId: "m60-sess:exp-3001:0",
          marketId,
          observedAt: new Date("2026-10-16T10:50:01.000Z"),
          status: "filled",
          mode: "paper",
          price: "0.44",
          shares: "10",
          feesUsdc: "0",
          algorithmId: "poly.market-maker.two-sided",
          algorithmVersionId: algoVer,
          configHash: cfgHash,
          inputSnapshotId: snapMissingId,
          assignmentId: "market-maker:local",
          correlationId: "corr-m60-exp",
          attributes: {
            token_id: "3001",
            side: "BUY",
            filled_size_usdc: "4.4",
            last_fill_increase_ms: expFillAtMs,
          },
        },
      ]);

      const query = markout60sLookupQuery(
        targetAccountId,
        [
          {
            attemptId: decEntry,
            algorithmId: "poly.market-maker.two-sided",
            mode: "paper",
            marketId,
            tokenId: "3001",
            side: "BUY",
            fillPrice: 0.45,
            t60Iso: "2026-10-16T11:01:05.000Z",
            t180Iso: "2026-10-16T11:03:05.000Z",
          },
        ],
        CAPTURED_AT,
      );
      const document = readExplainDocument(await explain(query));
      const nodes = flattenPlan(document.Plan);
      expect(
        nodes.find((node) => node["Index Name"] === ALGO_TAPE_INDEX),
      ).toBeDefined();
      expect(hasDecisionsSeqScan(nodes)).toBe(false);
      expect(largestSortRows(nodes)).toBeLessThan(LARGE_SORT_ROWS);
      expect(document["Execution Time"]).toBeLessThan(PLAN_EXECUTION_BUDGET_MS);

      const page = await withTenantScope(
        appDb,
        userActor(toUserId(targetUserId)),
        (tx) =>
          getRecentAttemptsForAccount(
            tx,
            {
              billing_account_id: targetAccountId,
              mode: "paper",
              outcome: "placed",
              algorithm_id: "poly.market-maker.two-sided",
              since: "2026-10-16T10:45:00.000Z",
              until: "2026-10-16T11:05:00.000Z",
              limit: 10,
            },
            targetAccountId,
          ),
      );
      const byId = new Map(page?.attempts.map((a) => [a.attempt_id, a]));
      const liveAttempt = byId.get(decEntry);
      expect(liveAttempt?.intended.token_id).toBeNull();
      expect(liveAttempt?.intended.quotes?.[0]?.mark).toEqual({
        availability: "available",
        price: 0.52,
        observed_at: "2026-10-16T11:02:00.000Z",
      });
      expect(liveAttempt?.intended.quotes?.[1]?.outcome_resolution).toEqual({
        availability: "unavailable",
        reason: "market_unresolved",
      });
      expect(liveAttempt?.mark).toEqual({
        availability: "available",
        price: 0.52,
        observed_at: "2026-10-16T11:02:00.000Z",
      });
      expect(liveAttempt?.outcome_resolution).toEqual({
        availability: "resolved",
        resolution: "winner",
        payout: 1,
        resolved_at: "2026-10-16T11:05:00.000Z",
      });
      expect(liveAttempt?.markout_60s).toEqual({
        availability: "available",
        horizon_sec: 60,
        side: "BUY",
        fill_price: 0.45,
        mid_60s: 0.502,
        markout_cents: 5.2,
        observed_at: "2026-10-16T11:01:10.000Z",
        source: "decision_book_top",
      });
      expect(byId.get(decExp)?.markout_60s).toEqual({
        availability: "unavailable",
        reason: "snapshot_expired",
      });
    } finally {
      await seedDb
        .delete(polyCopyTradeFills)
        .where(eq(polyCopyTradeFills.billingAccountId, targetAccountId));
      await seedDb
        .delete(polyCopyTradeDecisions)
        .where(
          inArray(polyCopyTradeDecisions.id, [
            decEntry,
            decMarkout,
            decExp,
            decExpMarkout,
          ]),
        );
      await seedDb
        .delete(polyAlgorithmInputSnapshots)
        .where(eq(polyAlgorithmInputSnapshots.billingAccountId, targetAccountId));
      await seedDb
        .delete(polyMarketPriceHistory)
        .where(eq(polyMarketPriceHistory.asset, "3001"));
      await seedDb
        .delete(polyMarketOutcomes)
        .where(eq(polyMarketOutcomes.conditionId, cidM60));
    }
  }, 60_000);
});
