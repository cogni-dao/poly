// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/wallet-analysis/trader-observation-tick`
 * Purpose: Prove `runTraderObservationTick` wiring for task.5015: the
 *          `tick_ok` log carries the new summary fields (wallets_processed,
 *          wallets_aborted, tick_ms), one wallet's upstream failure doesn't
 *          kill the tick, and an aborted signal skips the post-loop
 *          prunes/metadata maintenance so the tick settles fast.
 * Scope: Orchestration test with a thenable-chain fake db (resolves empty
 *        rows; no SQL is ever executed) and a fake Data-API client. DB
 *        *behavior* is proven in the component lane — this only exercises
 *        the loop/log wiring, which is why a fake is acceptable here.
 * Invariants:
 *   - TICK_SUMMARY_FIELDS: tick_ok emits wallets_processed/wallets_aborted/
 *     tick_ms alongside the existing counters.
 *   - ERROR_ISOLATION: an upstream error on one wallet bumps `errors` while
 *     sibling wallets still process.
 *   - ABORT_SKIPS_MAINTENANCE: with an aborted signal, no wallet work runs
 *     and `db.execute` (snapshot prune + metadata refresh) is never called.
 * Side-effects: none
 * Links: work/items/task.5015,
 *        src/features/wallet-analysis/server/trader-observation-service.ts
 * @public
 */

import {
  polyTraderIngestionCursors,
  polyTraderWallets,
} from "@cogni/poly-db-schema/trader-activity";
import {
  PolyDataApiRateLimitedError,
  type PolymarketDataApiClient,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";
import {
  OBSERVATION_STATEMENT_TIMEOUT_MS,
  pruneOldPositionSnapshots,
  runTraderObservationTick,
} from "@/features/wallet-analysis/server/trader-observation-service";

const WALLET_A = `0x${"a".repeat(40)}`;
const WALLET_B = `0x${"b".repeat(40)}`;

const walletRow = (id: string, walletAddress: string, kind = "cogni_wallet") => ({
  id,
  walletAddress,
  kind,
  label: `wallet ${id}`,
  activeForResearch: true,
  disabledAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

/**
 * Thenable-chain fake db: every builder method returns the chain; awaiting it
 * resolves `[]` except a SELECT ... FROM poly_trader_wallets, which resolves
 * the provided wallet rows. `execute` is tracked so tests can assert the
 * abort path skips the prune/metadata statements.
 */
function createFakeDb(
  walletRows: unknown[],
  cursorRows: unknown[] = [],
  failActivityCursor = false,
  executeResult?: (query: unknown) => unknown
) {
  let cursorReads = 0;
  const executeCalls: unknown[] = [];
  const makeChain = (kind: "select" | "insert" | "update") => {
    let fromTable: unknown;
    // biome-ignore lint/suspicious/noExplicitAny: duck-typed drizzle chain
    const chain: any = {};
    for (const method of [
      "where",
      "orderBy",
      "limit",
      "values",
      "onConflictDoNothing",
      "onConflictDoUpdate",
      "set",
      "returning",
      "leftJoin",
    ]) {
      chain[method] = () => chain;
    }
    chain.from = (table: unknown) => {
      fromTable = table;
      return chain;
    };
    // biome-ignore lint/suspicious/noThenProperty: fake drizzle chain must be thenable to emulate awaitable query builders
    chain.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (err: unknown) => unknown
    ) => {
      if (kind === "select" && fromTable === polyTraderIngestionCursors) {
        cursorReads += 1;
        if (failActivityCursor && cursorReads === 2)
          return Promise.reject(new Error("activity cursor unavailable")).then(
            onFulfilled,
            onRejected
          );
      }
      const rows =
        kind !== "select"
          ? []
          : fromTable === polyTraderWallets
            ? walletRows
            : fromTable === polyTraderIngestionCursors
              ? cursorRows
              : [];
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    };
    return chain;
  };
  // `SET LOCAL statement_timeout` is bookkeeping, not maintenance work, so it
  // is recorded separately — otherwise it would leak into `executeCalls` and
  // silently defeat the ABORT_SKIPS_MAINTENANCE assertion, which proves the
  // prune/metadata statements are skipped by counting execute calls.
  const timeoutStatements: string[] = [];
  const describeQuery = (query: unknown): string => {
    try {
      return JSON.stringify(query) ?? "";
    } catch {
      return "";
    }
  };
  const db: Record<string, unknown> = {
    select: () => makeChain("select"),
    insert: () => makeChain("insert"),
    update: () => makeChain("update"),
    execute: async (query: unknown) => {
      const description = describeQuery(query);
      if (description.includes("statement_timeout")) {
        timeoutStatements.push(JSON.stringify(query));
        return { rowCount: 0 };
      }
      executeCalls.push(query);
      if (description.includes("clock_timestamp() AS at"))
        return [{ at: new Date() }];
      if (description.includes("clock_timestamp()::text AS captured_at")) {
        return [
          {
            captured_at: new Date().toISOString(),
            row_exists: false,
            cursor_xmin: null,
            last_success_at: null,
            cursor_status: "pending",
          },
        ];
      }
      return executeResult?.(query) ?? { rowCount: 0 };
    },
  };
  // withStatementTimeout runs its body inside a transaction; the fake hands
  // back the same chain so the body's queries behave identically.
  db.transaction = async (cb: (tx: unknown) => Promise<unknown>) =>
    await cb(db);
  return { db: db as never, executeCalls, timeoutStatements };
}

function makeLogger() {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

const metrics = { incr: vi.fn(), observeDurationMs: vi.fn() };

function tickOkCall(logger: ReturnType<typeof makeLogger>) {
  const calls = logger.info.mock.calls.filter((call) => {
    const payload = call[0] as { event?: string; phase?: string };
    return (
      payload.event === "poly.trader.observe" && payload.phase === "tick_ok"
    );
  });
  expect(calls).toHaveLength(1);
  return calls[0]?.[0] as Record<string, unknown>;
}

describe("runTraderObservationTick wiring (task.5015)", () => {
  it("publishes/counts positions before a failing activity cursor read", async () => {
    const { db } = createFakeDb([walletRow("a", WALLET_A)], [], true);
    const listUserPositions = vi.fn(async () => ({
      rows: [
        {
          conditionId: "c",
          asset: "1",
          size: 2,
          avgPrice: 0.5,
          initialValue: 1,
          currentValue: 1,
          redeemable: false,
        },
      ],
      nextCursor: null,
    }));
    const listUserTrades = vi.fn(async () => []);
    const logger = makeLogger();
    const result = await runTraderObservationTick({
      db,
      client: {
        listUserPositions,
        listUserTrades,
      } as unknown as PolymarketDataApiClient,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
      runRetentionPrune: false,
    });
    expect(listUserPositions).toHaveBeenCalledTimes(1);
    expect(listUserTrades).not.toHaveBeenCalled();
    expect(result).toMatchObject({ positions: 1, errors: 1 });
    expect(
      logger.info.mock.calls.some(
        ([payload]) =>
          payload.event === "poly.trader.positions.publish" &&
          payload.published === true
      )
    ).toBe(true);
  });

  it.each(["stale", "partial", "error"])(
    "does not repeat upstream/Polygon observation for a recent %s attempt, including after restart",
    async (status) => {
      const { db } = createFakeDb(
        [walletRow("wallet-a", WALLET_A)],
        [
          {
            status,
            lastSuccessAt: new Date(Date.now() - 3 * 86_400_000),
            updatedAt: new Date(Date.now() - 10_000),
          },
        ]
      );
      const logger = makeLogger();
      const readPositionBalances = vi.fn(async () => []);
      const client = {
        listUserTrades: vi.fn(async () => []),
        listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
      } as unknown as PolymarketDataApiClient;

      // Separate tick invocations retain no process-local scheduling state:
      // only the durable cursor tells a restarted observer to back off.
      for (let tick = 0; tick < 2; tick += 1) {
        await runTraderObservationTick({
          db,
          client,
          listActiveTradingAddresses: async () => [],
          readPositionBalances,
          logger: logger as never,
          metrics,
          runRetentionPrune: false,
        });
      }

      expect(client.listUserPositions).not.toHaveBeenCalled();
      expect(readPositionBalances).not.toHaveBeenCalled();
      const walletLogs = logger.info.mock.calls.filter(
        (call) => (call[0] as { phase?: string }).phase === "wallet_ok"
      );
      expect(walletLogs).toHaveLength(2);
      for (const [payload] of walletLogs) {
        expect(payload).toMatchObject({
          positions_skipped: true,
          positions_complete: false,
        });
      }
    }
  );

  it.each([
    ["stale", 31_000],
    ["pending", 0],
  ])(
    "retries a %s cursor when due without treating enrollment as an attempt",
    async (status, ageMs) => {
      const { db } = createFakeDb(
        [walletRow("wallet-a", WALLET_A)],
        [
          {
            status,
            lastSuccessAt: null,
            updatedAt: new Date(Date.now() - Number(ageMs)),
          },
        ]
      );
      const logger = makeLogger();
      const controller = new AbortController();
      const client = {
        listUserTrades: vi.fn(async () => []),
        // Stop after scheduling reaches upstream: publication/CAS behavior is
        // covered by the real-Postgres writer suite, not this fake database.
        listUserPositions: vi.fn(async () => {
          controller.abort();
          throw new Error("cancelled after scheduling");
        }),
      } as unknown as PolymarketDataApiClient;

      await runTraderObservationTick({
        db,
        client,
        listActiveTradingAddresses: async () => [],
        logger: logger as never,
        metrics,
        runRetentionPrune: false,
        signal: controller.signal,
      });

      expect(client.listUserPositions).toHaveBeenCalledTimes(1);
    }
  );

  it("keeps copy-target fill ingestion but leaves position publication to V2", async () => {
    const { db } = createFakeDb([
      walletRow("copy-target", WALLET_A, "copy_target"),
    ]);
    const logger = makeLogger();
    const client = {
      listUserTrades: vi.fn(async () => []),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    } as unknown as PolymarketDataApiClient;

    const result = await runTraderObservationTick({
      db,
      client,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
    });

    expect(result).toMatchObject({ walletsProcessed: 1, errors: 0 });
    expect(client.listUserTrades).toHaveBeenCalledWith(
      WALLET_A,
      expect.any(Object)
    );
    expect(client.listUserPositions).not.toHaveBeenCalled();
    const walletOk = logger.info.mock.calls.find(
      (call) => (call[0] as { phase?: string }).phase === "wallet_ok"
    );
    expect(walletOk?.[0]).toMatchObject({
      wallet: WALLET_A,
      kind: "copy_target",
      positions: 0,
      positions_complete: false,
      positions_skipped: true,
    });
  });

  it("emits tick_ok summary fields and isolates a failing wallet", async () => {
    const { db } = createFakeDb([
      walletRow("wallet-a", WALLET_A),
      walletRow("wallet-b", WALLET_B),
    ]);
    const logger = makeLogger();
    const client = {
      listUserTrades: vi.fn(async (wallet: string) => {
        if (wallet === WALLET_B) throw new Error("data-api 500");
        return [];
      }),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    } as unknown as PolymarketDataApiClient;

    const result = await runTraderObservationTick({
      db,
      client,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
    });

    expect(result).toMatchObject({
      wallets: 2,
      walletsProcessed: 2,
      walletsAborted: 0,
      errors: 1,
    });
    expect(tickOkCall(logger)).toMatchObject({
      event: "poly.trader.observe",
      phase: "tick_ok",
      wallets: 2,
      wallets_processed: 2,
      wallets_aborted: 0,
      tick_ms: expect.any(Number),
      errors: 1,
    });
    // The healthy wallet's per-wallet log carries its duration.
    const walletOk = logger.info.mock.calls.find(
      (call) => (call[0] as { phase?: string }).phase === "wallet_ok"
    );
    expect(walletOk?.[0]).toMatchObject({
      wallet: WALLET_A,
      duration_ms: expect.any(Number),
    });
    // The failing wallet was logged, not thrown.
    const walletError = logger.error.mock.calls.find(
      (call) => (call[0] as { phase?: string }).phase === "activity_error"
    );
    expect(walletError?.[0]).toMatchObject({ wallet: WALLET_B });
  });

  it("scrubs a database error out of the activity_error log: no SQL params, cause code kept (bug.5330)", async () => {
    const { db } = createFakeDb([walletRow("wallet-b", WALLET_B)]);
    const logger = makeLogger();
    const dbError = Object.assign(
      new Error(
        'Failed query: select "trader_wallet_id" from "poly_trader_ingestion_cursors" where ("trader_wallet_id" = $1 and "source" = $2)\nparams: SECRET-WALLET-ID,data-api-trades,1'
      ),
      { cause: Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }) }
    );
    const client = {
      listUserTrades: vi.fn(async () => {
        throw dbError;
      }),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    } as unknown as PolymarketDataApiClient;

    await runTraderObservationTick({
      db,
      client,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
    });

    const line = logger.error.mock.calls.find(
      (call) => (call[0] as { phase?: string }).phase === "activity_error"
    )?.[0] as Record<string, unknown>;
    expect(line).toMatchObject({
      wallet: WALLET_B,
      cause_code: "57014",
      err_class: "Error",
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("SECRET-WALLET-ID");
    expect(String(line.err)).toContain("Failed query");
  });

  it("logs a skipped call under the shared Data API cooldown as a warn deferral, not an error (bug.5330)", async () => {
    const { db } = createFakeDb([walletRow("wallet-b", WALLET_B)]);
    const logger = makeLogger();
    const client = {
      listUserTrades: vi.fn(async () => {
        throw new PolyDataApiRateLimitedError("/v2/trades", 107);
      }),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    } as unknown as PolymarketDataApiClient;

    const result = await runTraderObservationTick({
      db,
      client,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
    });

    expect(logger.error.mock.calls.filter((call) => (call[0] as { event?: string }).event === "poly.trader.observe")).toEqual([]);
    const warn = logger.warn.mock.calls.find(
      (call) => (call[0] as { phase?: string }).phase === "activity_rate_limited"
    )?.[0];
    expect(warn).toMatchObject({ wallet: WALLET_B, retry_after_ms: 107 });
    expect(result.errors).toBe(1); // the wallet's activity still counts as not observed this tick
  });

  it("bounds the pre-loop DB stages with a statement_timeout, since no signal can interrupt them (bug.5297)", async () => {
    // `sync_tenant_wallets` and `select_wallets` run BEFORE the bounded wallet
    // loop, and drizzle/postgres-js accept no AbortSignal — so an abort sets a
    // flag those two stages cannot observe. Only a server-side
    // `statement_timeout` bounds them; without it either can hold the tick past
    // its 120s budget, which is what `stage=select_wallets` on a hung tick
    // means.
    //
    // Asserted by ORDER, not by count: the post-loop prune/metadata stages have
    // been wrapped since bug.5297's first pass, so counting `SET LOCAL`s over
    // the whole tick passes with or without this fix. What only holds once the
    // PRE-loop stages are wrapped is that timeouts are already in place before
    // the first wallet touches upstream.
    const { db, timeoutStatements } = createFakeDb([
      walletRow("wallet-a", WALLET_A),
    ]);
    const logger = makeLogger();
    let timeoutsBeforeFirstWalletCall = -1;
    const client = {
      listUserTrades: vi.fn(async () => {
        if (timeoutsBeforeFirstWalletCall < 0) {
          timeoutsBeforeFirstWalletCall = timeoutStatements.length;
        }
        return [];
      }),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    } as unknown as PolymarketDataApiClient;

    const result = await runTraderObservationTick({
      db,
      client,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
    });

    expect(result).toMatchObject({ wallets: 1, walletsProcessed: 1 });
    // Both pre-loop stages bounded before any wallet work began.
    expect(timeoutsBeforeFirstWalletCall).toBeGreaterThanOrEqual(2);
    for (const statement of timeoutStatements) {
      expect(statement).toContain(String(OBSERVATION_STATEMENT_TIMEOUT_MS));
    }
  });

  it("reports every stage it enters, in order, so a hung tick is diagnosable (bug.5273)", async () => {
    // The job holds the latest stage in a plain variable OUTSIDE its
    // timeout/grace race, because a tick that never settles returns nothing
    // and its `wallets*` log fields are all null. Observed on prod 51bd530:
    // `settled_after_abort: false` with every field null — the stall could not
    // be localized. `sync_tenant_wallets` / `select_wallets` in that field is
    // the signal that the tick hung in a pre-loop DB call, which takes no
    // AbortSignal under drizzle/postgres-js.
    const { db } = createFakeDb([walletRow("wallet-a", WALLET_A)]);
    const logger = makeLogger();
    const client = {
      listUserTrades: vi.fn(async () => []),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    } as unknown as PolymarketDataApiClient;
    const stages: string[] = [];

    await runTraderObservationTick({
      db,
      client,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
      onStage: (stage) => {
        stages.push(stage);
      },
    });

    // The two pre-loop DB stages must be reported BEFORE the loop — that
    // ordering is the whole diagnostic value.
    expect(stages.slice(0, 3)).toEqual([
      "sync_tenant_wallets",
      "select_wallets",
      "wallet_loop",
    ]);
    expect(stages).toContain("prune_position_snapshots");
    expect(stages).toContain("refresh_market_metadata");
  });

  it("stops reporting stages at the wallet loop when the signal is already aborted (bug.5273)", async () => {
    // Abort must not advance past the loop into the prunes — otherwise a
    // hung-tick stage reading would point at maintenance work that never ran.
    const { db } = createFakeDb([walletRow("wallet-a", WALLET_A)]);
    const logger = makeLogger();
    const client = {
      listUserTrades: vi.fn(async () => []),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    } as unknown as PolymarketDataApiClient;
    const controller = new AbortController();
    controller.abort(new Error("tick timeout"));
    const stages: string[] = [];

    await runTraderObservationTick({
      db,
      client,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
      signal: controller.signal,
      onStage: (stage) => {
        stages.push(stage);
      },
    });

    expect(stages).toContain("wallet_loop");
    expect(stages).not.toContain("prune_position_snapshots");
    expect(stages).not.toContain("refresh_market_metadata");
  });

  it("propagates an abort inside recovery before empty-target hydration or maintenance", async () => {
    const controller = new AbortController();
    const { db, executeCalls } = createFakeDb([], [], false, (query) =>
      JSON.stringify(query).includes("WITH owned_wallets")
        ? [
            {
              wallet_id: "wallet-a",
              wallet_address: WALLET_A,
              condition_id: `0x${"01".repeat(32)}`,
              token_id: "1",
            },
          ]
        : [],
    );
    const stages: string[] = [];
    const client = {
      listUserPositionsV2Raw: vi.fn(async () => {
        controller.abort(new Error("tick timeout inside recovery"));
        controller.signal.throwIfAborted();
      }),
    } as unknown as PolymarketDataApiClient;
    await expect(
      runTraderObservationTick({
        db,
        client,
        listActiveTradingAddresses: async () => [],
        logger: makeLogger() as never,
        metrics,
        signal: controller.signal,
        readEconomicSettlement: async () => null,
        onStage: (stage) => {
          stages.push(stage);
        },
      }),
    ).rejects.toThrow("tick timeout inside recovery");
    expect(client.listUserPositionsV2Raw).toHaveBeenCalledTimes(1);
    expect(executeCalls).toHaveLength(2); // selection + bounded attempt, nothing after cancellation
    expect(stages).not.toContain("hydrate_copy_targets");
    expect(stages).not.toContain("prune_pnl_points");
    expect(stages).not.toContain("prune_position_snapshots");
    expect(stages).not.toContain("refresh_market_metadata");
  });

  it("counts all wallets aborted and skips prunes/metadata when the signal is aborted", async () => {
    const { db, executeCalls } = createFakeDb([
      walletRow("wallet-a", WALLET_A),
      walletRow("wallet-b", WALLET_B),
    ]);
    const logger = makeLogger();
    const client = {
      listUserTrades: vi.fn(async () => []),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    } as unknown as PolymarketDataApiClient;
    const controller = new AbortController();
    controller.abort(new Error("tick timeout"));

    const result = await runTraderObservationTick({
      db,
      client,
      listActiveTradingAddresses: async () => [],
      logger: logger as never,
      metrics,
      signal: controller.signal,
    });

    expect(result).toMatchObject({
      wallets: 2,
      walletsProcessed: 0,
      walletsAborted: 2,
      errors: 0,
      prunedPositionSnapshots: 0,
    });
    expect(client.listUserTrades).not.toHaveBeenCalled();
    // Snapshot prune + metadata refresh both go through db.execute — the
    // aborted tick must not run either (no orphan writers).
    expect(executeCalls).toHaveLength(0);
    expect(tickOkCall(logger)).toMatchObject({
      wallets_processed: 0,
      wallets_aborted: 2,
    });
  });
});

describe("pruneOldPositionSnapshots stage deadline (bug.5297)", () => {
  // The loop also exits when a batch deletes fewer rows than batchSize, so the
  // fakes must report a FULL batch (rowCount === batchSize) to keep it looping.
  const fullBatch = (batchSize: number) => ({ rowCount: batchSize });

  it("stops starting batches once the stage budget is spent", async () => {
    // bug.5297 capped each STATEMENT at 30s, which cannot bound a LOOP:
    // maxBatches(10) x 30s = 300s, still 2.5x the 120s tick budget, with every
    // statement legally under its ceiling. Prod confirmed it — tick timeouts
    // still at prune_position_snapshots with ZERO statement-timeout errors.
    // Clock is driven, not raced: the earlier version slept 12ms per batch
    // against a 10ms real deadline, which under full-suite load could expire
    // before the first batch and report `batches: 0`.
    let clock = 1_000;
    let batches = 0;
    const db = {
      execute: async () => {
        batches += 1;
        clock += 12;
        return fullBatch(5);
      },
    } as never;

    const result = await pruneOldPositionSnapshots(db, {
      batchSize: 5,
      maxBatches: 10,
      deadlineMs: 10,
      now: () => clock,
    });

    // Full batches every time, so ONLY the deadline can stop it — and it must,
    // well before maxBatches.
    expect(batches).toBe(1);
    expect(result.exhaustedBudget).toBe(true);
    expect(result.deleted).toBe(5);
  });

  it("without a deadline, batch count remains the only bound (unchanged)", async () => {
    let batches = 0;
    const db = {
      execute: async () => {
        batches += 1;
        return fullBatch(5);
      },
    } as never;
    const result = await pruneOldPositionSnapshots(db, {
      batchSize: 5,
      maxBatches: 4,
    });
    expect(batches).toBe(4);
    expect(result.exhaustedBudget).toBe(true);
  });

  it("a short batch still ends the prune before the deadline (pre-existing exit preserved)", async () => {
    let batches = 0;
    const db = {
      execute: async () => {
        batches += 1;
        return { rowCount: 1 };
      },
    } as never;
    const result = await pruneOldPositionSnapshots(db, {
      batchSize: 5,
      maxBatches: 10,
      deadlineMs: 60_000,
    });
    expect(batches).toBe(1);
    expect(result.exhaustedBudget).toBe(false);
  });
});

describe("runTraderObservationTick scope (bug.5083 ACCOUNT_FACTS_NEVER_GATED)", () => {
  const rows = () => [
    walletRow("tenant", WALLET_A, "cogni_wallet"),
    walletRow("target", WALLET_B, "copy_target"),
  ];
  const client = () =>
    ({
      listUserTrades: vi.fn(async () => []),
      listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
    }) as unknown as PolymarketDataApiClient;

  it("tenant_only observes the node's own tenant wallet and skips research wallets", async () => {
    const { db } = createFakeDb(rows());
    const logger = makeLogger();
    const result = await runTraderObservationTick({
      db,
      client: client(),
      listActiveTradingAddresses: async () => [WALLET_A],
      logger: logger as never,
      metrics,
      runRetentionPrune: false,
      scope: "tenant_only",
    });
    expect(result.wallets).toBe(1);
    expect(tickOkCall(logger)).toMatchObject({ scope: "tenant_only", wallets: 1 });
  });

  it("all (production default) still observes every enrolled wallet", async () => {
    const { db } = createFakeDb(rows());
    const logger = makeLogger();
    const result = await runTraderObservationTick({
      db,
      client: client(),
      listActiveTradingAddresses: async () => [WALLET_A],
      logger: logger as never,
      metrics,
      runRetentionPrune: false,
    });
    expect(result.wallets).toBe(2);
    expect(tickOkCall(logger)).toMatchObject({ scope: "all", wallets: 2 });
  });
});

describe("tenant enrollment (bug.5083 NO_READ_INSIDE_THE_SYNC_TX)", () => {
  it("resolves tenant addresses before the enrollment transaction opens", async () => {
    const { db } = createFakeDb([]);
    let inTransaction = false;
    const raw = db as unknown as {
      transaction: (cb: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
    };
    const original = raw.transaction;
    raw.transaction = async (cb) => {
      inTransaction = true;
      try {
        return await original(cb);
      } finally {
        inTransaction = false;
      }
    };
    const readInsideTransaction: boolean[] = [];
    await runTraderObservationTick({
      db,
      client: {
        listUserTrades: vi.fn(async () => []),
        listUserPositions: vi.fn(async () => ({ rows: [], nextCursor: null })),
      } as unknown as PolymarketDataApiClient,
      listActiveTradingAddresses: async () => {
        readInsideTransaction.push(inTransaction);
        return [WALLET_A];
      },
      logger: makeLogger() as never,
      metrics,
      runRetentionPrune: false,
      scope: "tenant_only",
    });
    expect(readInsideTransaction).toEqual([false]);
  });
});
