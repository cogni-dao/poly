// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/placement-hot-path.test`
 * Purpose: bug.5129 placement hot path, unit level:
 *   (1) every executor placeIntent emits ONE `poly.trade.executor.place_timing` line
 *       with authorize_ms / authorize_db_{wall,exec,wait}_ms / collateral_ms / venue_ms /
 *       ledger_insert_ms / event_loop_lag_max_ms / executor_total_ms;
 *   (2) `authorizeIntent` decides from ONE awaited statement on the hot-path pool
 *       (it used to be five on the shared service pool), with the old deny order;
 *   (3) the trading pool size is explicit per DEPLOY_ENVIRONMENT and fits the role.
 * Scope: Unit. Fake db and logger; no network, no Postgres.
 * Side-effects: none
 * Links: src/bootstrap/capabilities/poly-trade-executor.ts,
 *   src/adapters/server/wallet/privy-poly-trader-wallet.adapter.ts,
 *   src/adapters/server/db/service-role-budget.ts, work/items/bug.5129
 * @internal
 */

import { aeadEncrypt } from "@cogni/node-shared/crypto/aead";
import type { OrderIntent, OrderReceipt } from "@cogni/poly-market-provider";
import { describe, expect, it, vi } from "vitest";

import {
  resolveServiceRoleBudget,
  resolveTradingPoolRequest,
} from "@/adapters/server/db/service-role-budget";
import { PrivyPolyTraderWalletAdapter } from "@/adapters/server/wallet/privy-poly-trader-wallet.adapter";
import {
  PolyTradeExecutorError,
  runTimedPlacement,
} from "@/bootstrap/capabilities/poly-trade-executor";
import {
  noteLedgerInsertMs,
  noteLedgerReadAgeMs,
} from "@/features/trading/place-timing";
import { recordPlacementStage } from "@/shared/observability/placement-stage";

function intent(): OrderIntent {
  return {
    provider: "polymarket",
    market_id: "0xmarket",
    outcome: "YES",
    side: "BUY",
    size_usdc: 2,
    limit_price: 0.5,
    client_order_id: "coid-1",
    attributes: { token_id: "101", placement: "limit" },
  };
}

/** Clock that advances by the given steps on each read. */
function steppingClock(...readsMs: number[]) {
  let i = 0;
  return () => readsMs[Math.min(i++, readsMs.length - 1)] ?? 0;
}

describe("poly.trade.executor.place_timing (one line per placeIntent)", () => {
  it("logs the stage split, the caller's ledger insert time and the total", async () => {
    const info = vi.fn();
    const placed = intent();
    noteLedgerInsertMs(placed, 41);
    noteLedgerReadAgeMs(placed, 1_250);
    const receipt = { order_id: "o-1" } as unknown as OrderReceipt;

    const out = await runTimedPlacement(
      { info } as never,
      { billing_account_id: "acct", execution_mode: "live" },
      placed,
      async (stage) => {
        stage.authorize_ms = 12;
        // Nested code (the authorize statement) reaches the same record via the seam.
        await Promise.resolve();
        recordPlacementStage("authorize_db_wall_ms", 10);
        recordPlacementStage("authorize_db_exec_ms", 2);
        stage.collateral_ms = 3;
        stage.venue_ms = 250;
        return receipt;
      },
      steppingClock(1_000, 1_270)
    );

    expect(out).toBe(receipt);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[0]).toMatchObject({
      event: "poly.trade.executor.place_timing",
      billing_account_id: "acct",
      execution_mode: "live",
      client_order_id: "coid-1",
      outcome: "placed",
      reason: null,
      authorize_ms: 12,
      authorize_db_wall_ms: 10,
      authorize_db_exec_ms: 2,
      authorize_db_wait_ms: 8,
      collateral_ms: 3,
      venue_ms: 250,
      ledger_insert_ms: 41,
      ledger_read_age_ms: 1_250,
      executor_total_ms: 270,
    });
    expect(typeof info.mock.calls[0]?.[0].event_loop_lag_max_ms).toBe("number");
    // Outside a placement, recording is a no-op.
    expect(() => recordPlacementStage("authorize_db_wall_ms", 1)).not.toThrow();
  });

  it("carries the read age to the line when the executor receives a copy of the intent, once (bug.5301)", async () => {
    const info = vi.fn();
    const planned = { ...intent(), client_order_id: "coid-copy" };
    noteLedgerReadAgeMs(planned, 900);
    // The maker's control runtime hands the executor a copy with new attributes.
    const copy = { ...planned, attributes: { ...planned.attributes, rev: 3 } };
    for (let n = 0; n < 2; n++) {
      await runTimedPlacement(
        { info } as never,
        { billing_account_id: "acct", execution_mode: "paper" },
        copy,
        async () => ({ order_id: "o-copy" }) as unknown as OrderReceipt,
        steppingClock(1_000, 1_010)
      );
    }
    expect(info.mock.calls[0]?.[0]).toMatchObject({ ledger_read_age_ms: 900 });
    // Read once: a repeated placement of the same id logs null.
    expect(info.mock.calls[1]?.[0]).toMatchObject({ ledger_read_age_ms: null });
  });

  it("logs a refusal as denied with its reason, null for stages that never ran, and rethrows", async () => {
    const info = vi.fn();
    const denial = new PolyTradeExecutorError(
      "not_authorized",
      "denied",
      "cap_exceeded_daily"
    );

    await expect(
      runTimedPlacement(
        { info } as never,
        { execution_mode: "paper" },
        intent(),
        async (stage) => {
          stage.authorize_ms = 9;
          throw denial;
        },
        steppingClock(0, 9)
      )
    ).rejects.toBe(denial);

    expect(info.mock.calls[0]?.[0]).toMatchObject({
      outcome: "denied",
      reason: "cap_exceeded_daily",
      authorize_ms: 9,
      authorize_db_wait_ms: null,
      collateral_ms: null,
      venue_ms: null,
      ledger_insert_ms: null,
      ledger_read_age_ms: null,
      executor_total_ms: 9,
    });
  });

  it("logs any other throw as error", async () => {
    const info = vi.fn();
    await expect(
      runTimedPlacement({ info } as never, {}, intent(), async () => {
        throw new Error("clob 500");
      })
    ).rejects.toThrow("clob 500");
    expect(info.mock.calls[0]?.[0]).toMatchObject({ outcome: "error" });
  });
});

// --- authorizeIntent: one statement --------------------------------------------------

const BILLING_ACCOUNT = "207795de-891c-4791-9f8b-aa0f0bcc4911";
const CONNECTION_ID = "49cfd0b4-1e6f-4832-8fe8-4579e6ae7bb5";
const FUNDER = "0x2222222222222222222222222222222222222222";
const KEY = Buffer.alloc(32, 7);
const MAX_UINT256 =
  "115792089237316195423570985008687907853269984665640564039457584007913129639935";

function connectionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: CONNECTION_ID,
    billingAccountId: BILLING_ACCOUNT,
    kind: "privy_live",
    address: "0x1111111111111111111111111111111111111111",
    funderAddress: FUNDER,
    privyWalletId: "privy-wallet-1",
    encryptionKeyId: "test-key-id",
    clobApiKeyCiphertext: aeadEncrypt(
      JSON.stringify({ key: "k", secret: "s", passphrase: "p" }),
      {
        billing_account_id: BILLING_ACCOUNT,
        connection_id: CONNECTION_ID,
        provider: "polymarket_clob",
      },
      KEY
    ),
    tradingApprovalsReadyAt: new Date("2026-12-01T00:00:00.000Z"),
    allowanceState: {
      kind: "polymarket_pusd_buy_allowances_v1",
      chainId: 137,
      funderAddress: FUNDER,
      tokenAddress: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
      verifiedAt: "2026-12-01T00:00:00.000Z",
      spenders: [
        "0xE111180000d2663C0091e4f400237545B87B996B",
        "0xe2222d279d744050d28e00520010520000310F59",
        "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296",
      ].map((address) => ({ address, allowanceAtomic: MAX_UINT256 })),
    },
    revokedAt: null,
    ...overrides,
  };
}

function grantRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "grant-1",
    billingAccountId: BILLING_ACCOUNT,
    walletConnectionId: CONNECTION_ID,
    scopes: ["poly:trade:buy", "poly:trade:sell"],
    perOrderUsdcCap: "5",
    dailyUsdcCap: "10",
    hourlyFillsCap: 3,
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  };
}

/** Awaitable drizzle-chain fake; counts only statements that are actually awaited. */
function countingDb(rows: unknown[]) {
  let awaited = 0;
  // biome-ignore lint/suspicious/noExplicitAny: duck-typed drizzle chain
  const chain: any = {};
  for (const method of ["from", "where", "limit", "orderBy", "leftJoin"]) {
    chain[method] = () => chain;
  }
  // biome-ignore lint/suspicious/noThenProperty: fake drizzle builder must be awaitable
  chain.then = (
    onFulfilled?: (value: unknown) => unknown,
    onRejected?: (err: unknown) => unknown
  ) => {
    awaited += 1;
    return Promise.resolve(rows).then(onFulfilled, onRejected);
  };
  return {
    db: { select: () => chain } as never,
    awaitedStatements: () => awaited,
  };
}

function adapterWith(row: unknown) {
  const hot = countingDb(row === null ? [] : [row]);
  const shared = countingDb([]);
  const leaf = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const adapter = new PrivyPolyTraderWalletAdapter({
    privyClient: {} as never,
    privySigningKey: "test-authorization-key",
    serviceDb: shared.db,
    hotPathDb: hot.db,
    encryptionKey: KEY,
    encryptionKeyId: "test-key-id",
    clobCredsFactory: async () => {
      throw new Error("unused");
    },
    logger: { ...leaf, child: vi.fn(() => leaf) } as never,
  });
  return { adapter, hot, shared };
}

const BUY = {
  side: "BUY" as const,
  usdcAmount: 2,
  marketConditionId: "0xcondition",
};

describe("authorizeIntent decides from ONE statement on the hot-path pool (bug.5129)", () => {
  it.each([
    ["no_connection", null],
    [
      "trading_not_ready",
      { connection: connectionRow({ tradingApprovalsReadyAt: null }), grant: grantRow(), spent24h: "0", fillsLastHour: "0" },
    ],
    [
      "no_active_grant",
      { connection: connectionRow(), grant: null, spent24h: "0", fillsLastHour: "0" },
    ],
    [
      "cap_exceeded_per_order",
      { connection: connectionRow(), grant: grantRow({ perOrderUsdcCap: "1" }), spent24h: "0", fillsLastHour: "0" },
    ],
    [
      "cap_exceeded_daily",
      { connection: connectionRow(), grant: grantRow(), spent24h: "9", fillsLastHour: "0" },
    ],
    [
      "cap_exceeded_hourly_fills",
      { connection: connectionRow(), grant: grantRow(), spent24h: "0", fillsLastHour: "3" },
    ],
    [
      "backend_unreachable",
      // An unreadable cap aggregate is a read failure: fail closed.
      { connection: connectionRow(), grant: grantRow(), spent24h: null, fillsLastHour: "0" },
    ],
    [
      "backend_unreachable",
      { connection: connectionRow(), grant: grantRow(), spent24h: "0", fillsLastHour: "x" },
    ],
  ])("denies %s", async (reason, row) => {
    const { adapter, hot, shared } = adapterWith(row);

    await expect(adapter.authorizeIntent(BILLING_ACCOUNT, BUY)).resolves.toEqual({
      ok: false,
      reason,
    });
    expect(hot.awaitedStatements()).toBe(1);
    expect(shared.awaitedStatements()).toBe(0);
  });

  it("authorizes within caps and builds the signing context from the same row", async () => {
    const { adapter, hot, shared } = adapterWith({
      connection: connectionRow(),
      grant: grantRow(),
      spent24h: "7.5",
      fillsLastHour: "2",
    });

    const result = await adapter.authorizeIntent(BILLING_ACCOUNT, BUY);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.context.grantId).toBe("grant-1");
      expect(result.context.connectionId).toBe(CONNECTION_ID);
      expect(result.context.funderAddress).toBe(FUNDER);
    }
    // Was five serial statements (connection, grant, spend, count, resolve re-read).
    expect(hot.awaitedStatements()).toBe(1);
    expect(shared.awaitedStatements()).toBe(0);
  });
});

// --- trading pool sizing --------------------------------------------------------------

describe("trading pool is explicit per DEPLOY_ENVIRONMENT and fits service_poly", () => {
  const budgetFor = (
    env: { DEPLOY_ENVIRONMENT?: string; DB_TRADING_POOL_MAX?: number },
    injected?: { service: number; read: number }
  ) => {
    const trading = resolveTradingPoolRequest({ ...env, DB_SERVICE_ROLE_BUDGET: 3 });
    return resolveServiceRoleBudget({
      requestedService: injected?.service ?? 1,
      requestedRead: injected?.read ?? 1,
      injected: injected !== undefined,
      leaderConnections: 1,
      podBudget: 3 + trading.podBudgetBonus,
      requestedTrading: trading.requestedTrading,
    });
  };
  const today = { serviceMax: 1, readMax: 1, tradingMax: 0, podTotal: 3, podBudget: 3 };

  it("candidate-a and preview, knob unset: the pool is ON and takes the spare (1 + 1 + 1 + 1 = 4)", () => {
    for (const DEPLOY_ENVIRONMENT of ["candidate-a", "preview"]) {
      expect(budgetFor({ DEPLOY_ENVIRONMENT })).toMatchObject({
        serviceMax: 1,
        readMax: 1,
        tradingMax: 1,
        podTotal: 4,
        tradingClamped: false,
      });
    }
  });

  it("production (story.5039, task.1791071294): the pool is ON at 2, carved from the injected service pool (still 7 of 8)", () => {
    expect(
      budgetFor({ DEPLOY_ENVIRONMENT: "production" }, { service: 4, read: 2 })
    ).toMatchObject({
      serviceMax: 2,
      readMax: 2,
      tradingMax: 2,
      podTotal: 7,
      tradingClamped: false,
    });
    expect(
      budgetFor({ DEPLOY_ENVIRONMENT: "production", DB_TRADING_POOL_MAX: 1 }, { service: 4, read: 2 })
    ).toMatchObject({ serviceMax: 3, readMax: 2, tradingMax: 1, podTotal: 7, tradingClamped: false });
    expect(
      budgetFor({ DEPLOY_ENVIRONMENT: "production", DB_TRADING_POOL_MAX: 0 }, { service: 4, read: 2 })
    ).toMatchObject({ serviceMax: 4, readMax: 2, tradingMax: 0, podTotal: 7 });
  });

  it("an unlisted environment or DB_TRADING_POOL_MAX=0 keeps today's pools exactly", () => {
    expect(budgetFor({})).toMatchObject(today);
    expect(budgetFor({ DEPLOY_ENVIRONMENT: "local" })).toMatchObject(today);
    expect(
      budgetFor({ DEPLOY_ENVIRONMENT: "candidate-a", DB_TRADING_POOL_MAX: 0 })
    ).toMatchObject(today);
  });

  it("never lets DB_TRADING_POOL_MAX push a shared-tier pod past the role limit of 4", () => {
    for (const DB_TRADING_POOL_MAX of [2, 5, 50]) {
      const b = budgetFor({ DEPLOY_ENVIRONMENT: "candidate-a", DB_TRADING_POOL_MAX });
      expect(b).toMatchObject({ tradingMax: 1, podTotal: 4, tradingClamped: true });
    }
    // An unlisted lane at the default budget 3 has room for 1 under the role limit.
    expect(budgetFor({ DB_TRADING_POOL_MAX: 3 })).toMatchObject({
      tradingMax: 1,
      podTotal: 4,
      tradingClamped: true,
    });
    // An operator-raised budget gets no extra slot from the trading knob.
    const raised = resolveTradingPoolRequest({ DB_TRADING_POOL_MAX: 2, DB_SERVICE_ROLE_BUDGET: 4 });
    expect(raised).toEqual({ requestedTrading: 2, podBudgetBonus: 0 });
  });

  it("an injected pod only carves from its declared service pool, keeping service >= 1", () => {
    expect(
      budgetFor({ DEPLOY_ENVIRONMENT: "production", DB_TRADING_POOL_MAX: 1 }, { service: 4, read: 2 })
    ).toMatchObject({ serviceMax: 3, readMax: 2, tradingMax: 1, podTotal: 7 });
    expect(
      budgetFor({ DB_TRADING_POOL_MAX: 9 }, { service: 4, read: 2 })
    ).toMatchObject({ serviceMax: 1, tradingMax: 3, podTotal: 7, tradingClamped: true });
    expect(
      budgetFor({ DB_TRADING_POOL_MAX: 1 }, { service: 1, read: 1 })
    ).toMatchObject({ serviceMax: 1, tradingMax: 0, tradingClamped: true });
  });
});
