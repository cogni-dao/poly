// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/wallet-analysis/position-balance-authority`
 * Purpose: Pin the exact-bigint terminal gate for omitted current positions.
 * Scope: Pure policy; no DB or Polygon IO.
 * Invariants:
 *   - ZERO_ONLY_DEACTIVATES: only a complete vector of exact `0n` balances
 *     permits publication; every nonzero value, including one atomic unit of
 *     dust, blocks publication.
 * Side-effects: none
 * Links: work item subtask.5000
 * @public
 */

import {
  POLYGON_POLYMARKET_POSITION_MANAGER,
  type PolymarketDataApiClient,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { encodeAbiParameters } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PositionObservationBudget, PositionObservationController } from "@/features/wallet-analysis/server/position-observation-control";
import { createPolygonPositionBalanceBatchReader } from "@/features/wallet-analysis/server/position-balance-authority";
import {
  classifyMissingPositionsWithBalances,
  createPositionLedgerSample,
  classifyMissingPositionBalances,
  fetchTraderPositionsPages,
  positionPageValueFloor,
  rereadOmittedPositions,
  type MissingCurrentPosition,
} from "@/features/wallet-analysis/server/trader-observation-service";

function missing(index: number): MissingCurrentPosition {
  return {
    conditionId: `condition-${index}`,
    tokenId: String(index + 1),
    shares: 1,
    currentValueUsdc: 1,
    lastObservedAt: new Date(0),
  };
}

const V2_PAGINATION = {
  has_more: false,
  limit: 500,
  offset: 0,
  next_cursor: null,
};
const EMPTY_V2_PAGE = JSON.stringify({ data: [], pagination: V2_PAGINATION });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("omitted-position exact balance authority", () => {
  it("admits each physical ledger RPC against the final allowance", async () => {
    const budget = new PositionObservationBudget();
    budget.chunkCount = 49;
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id,
        result: encodeAbiParameters([{ type: "uint256[]" }], [[0n]]) }));
    });
    vi.stubGlobal("fetch", fetch);
    const result = await classifyMissingPositionsWithBalances({
      walletAddress: REREAD_WALLET,
      positions: [omittedRow(REREAD_CONDITION, "7"), omittedRow(REREAD_CONDITION, ((1n << 248n) | (2n << 104n) | 1n).toString())],
      budget,
      readPositionBalances: createPolygonPositionBalanceBatchReader({ rpcUrl: "https://polygon.invalid" }),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(budget.chunkCount).toBe(50);
    expect(result.reason).toBe("authority_unavailable");
  });

  it("keeps an omitted V2 position open when only PositionManager holds shares (bug.5081)", async () => {
    const tokenId = ((1n << 248n) | (2n << 104n) | 1n).toString();
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      const held =
        request.params[0].to.toLowerCase() ===
        POLYGON_POLYMARKET_POSITION_MANAGER.toLowerCase();
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: encodeAbiParameters(
            [{ type: "uint256[]" }],
            [[held ? 5_030_000n : 0n]],
          ),
        }),
      );
    });
    vi.stubGlobal("fetch", fetch);
    const result = await classifyMissingPositionsWithBalances({
      walletAddress: REREAD_WALLET,
      positions: [omittedRow(REREAD_CONDITION, tokenId)],
      readPositionBalances: createPolygonPositionBalanceBatchReader({
        rpcUrl: "https://polygon.invalid",
      }),
    });
    expect(result).toMatchObject({
      reason: "authority_nonzero",
      zeroCount: 0,
      nonzeroCount: 1,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });


  it("retries only the failed second ledger and charges all physical attempts", async () => {
    const budget = new PositionObservationBudget(new PositionObservationController({ wait: async () => {}, random: () => 0 }));
    let calls = 0;
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      calls += 1;
      if (calls === 2) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id,
        result: encodeAbiParameters([{ type: "uint256[]" }], [[0n]]) }));
    });
    vi.stubGlobal("fetch", fetch);
    const result = await classifyMissingPositionsWithBalances({
      walletAddress: REREAD_WALLET,
      positions: [omittedRow(REREAD_CONDITION, "7"), omittedRow(REREAD_CONDITION, ((1n << 248n) | (2n << 104n) | 1n).toString())],
      budget,
      readPositionBalances: createPolygonPositionBalanceBatchReader({ rpcUrl: "https://polygon.invalid" }),
    });
    expect(result.reason).toBe("all_zero");
    expect(budget.chunkCount).toBe(3);
    expect(budget.retryCount).toBe(1);
    const destinations = fetch.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).params[0].to);
    expect(destinations[1]).toBe(destinations[2]);
    expect(destinations[0]).not.toBe(destinations[1]);
  });

  it("samples once, caps distinct IDs at fifty, and logs mismatches without blocking", async () => {
    let resolve!: (rows: { tokenId: string; conditionId: string; module: string }[]) => void;
    const listTokenModulesV2 = vi.fn((_ids: readonly string[], _params?: { signal?: AbortSignal | undefined; priority?: "non_trading" }) => new Promise<{ tokenId: string; conditionId: string; module: string }[]>((done) => { resolve = done; }));
    const warn = vi.fn();
    const logger = { warn } as unknown as import("@cogni/poly-market-provider").LoggerPort;
    const budget = new PositionObservationBudget();
    const sample = createPositionLedgerSample({ client: { listTokenModulesV2 }, budget, logger });
    const positions = Array.from({ length: 100 }, (_, i) => ({ tokenId: String(i % 60) }));
    expect(sample(positions)).toBeUndefined();
    sample(positions);
    expect(listTokenModulesV2).toHaveBeenCalledTimes(1);
    expect(listTokenModulesV2.mock.calls[0]?.[0]).toHaveLength(50);
    expect(listTokenModulesV2).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ priority: "non_trading" }));
    expect(budget.dataApiCalls).toBe(1);
    resolve([{ tokenId: "7", conditionId: REREAD_CONDITION, module: "binary" }]);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "poly.market_protocol.protocol_mismatch" }), expect.any(String)));
  });

  it("never retries a failed verification sample or changes authority", async () => {
    const listTokenModulesV2 = vi.fn(async () => { throw new Error("sample unavailable"); });
    const budget = new PositionObservationBudget();
    const sample = createPositionLedgerSample({ client: { listTokenModulesV2 }, budget });
    sample([{ tokenId: "7" }]);
    await Promise.resolve();
    await Promise.resolve();
    sample([{ tokenId: "8" }]);
    expect(listTokenModulesV2).toHaveBeenCalledTimes(1);
    expect(budget.retryCount).toBe(0);
  });

  it("sends exactly one wire request on RPC failure instead of hidden transport retries", async () => {
    const fetch = vi.fn(
      async () => new Response("upstream unavailable", { status: 503 })
    );
    vi.stubGlobal("fetch", fetch);
    const read = createPolygonPositionBalanceBatchReader({
      rpcUrl: "https://polygon.invalid",
    });

    await expect(
      read({
        walletAddress: `0x${"a".repeat(40)}`,
        tokenIds: ["1", "2"],
        signal: new AbortController().signal,
      })
    ).rejects.toThrow();

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("accepts only a complete exact-zero bigint vector", () => {
    expect(classifyMissingPositionBalances([0n, 0n], 2)).toBe("all_zero");
  });

  it("treats one atomic unit of dust as nonzero and blocks publication", () => {
    expect(classifyMissingPositionBalances([0n, 1n], 2)).toBe(
      "authority_nonzero"
    );
  });

  it.each([
    { balances: [0n], expected: 2 },
    { balances: [0n, "0"], expected: 2 },
    { balances: [0n, -1n], expected: 2 },
  ])("rejects malformed authority vector %#", ({ balances, expected }) => {
    expect(classifyMissingPositionBalances(balances, expected)).toBe(
      "authority_malformed"
    );
  });

  it("reads the complete book for tenant wallets and floors only copy targets (bug.5062)", async () => {
    expect(positionPageValueFloor({ kind: "cogni_wallet" })).toEqual({});
    expect(positionPageValueFloor({ kind: "copy_target" })).toEqual({
      minValueUsdc: 0.000001,
    });
    const listUserPositions = vi.fn(async () => ({ rows: [], nextCursor: null }));
    const client = { listUserPositions } as unknown as PolymarketDataApiClient;
    const walletAddress = `0x${"a".repeat(40)}`;
    await fetchTraderPositionsPages({ client, walletAddress, maxPages: 1 });
    await fetchTraderPositionsPages({
      client,
      walletAddress,
      maxPages: 1,
      ...positionPageValueFloor({ kind: "copy_target" }),
    });
    expect(listUserPositions.mock.calls[0]?.[1]).toMatchObject({ sizeThreshold: 0 });
    expect(listUserPositions.mock.calls[0]?.[1]).not.toHaveProperty("minValueUsdc");
    expect(listUserPositions.mock.calls[1]?.[1]).toMatchObject({ minValueUsdc: 0.000001 });
    expect(listUserPositions.mock.calls[1]?.[1]).not.toHaveProperty("sizeThreshold");
  });

  it("marks a tenth 500-row Data API page that still has a cursor incomplete at 5,000 rows", async () => {
    const listUserPositions = vi.fn(async () => ({
      rows: Array.from({ length: 500 }, (_value, index) => ({
        conditionId: `condition-${index}`,
        asset: String(index),
      })),
      nextCursor: "more",
    }));
    const result = await fetchTraderPositionsPages({
      client: { listUserPositions } as unknown as PolymarketDataApiClient,
      walletAddress: `0x${"a".repeat(40)}`,
      maxPages: 99,
    });
    expect(listUserPositions).toHaveBeenCalledTimes(10);
    expect(result).toMatchObject({ complete: false, pages: 10 });
    expect(result.positions).toHaveLength(5_000);
  });

  it("runs at most 50 sequential chunks of at most 100 token ids", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const sizes: number[] = [];
    const result = await classifyMissingPositionsWithBalances({
      walletAddress: `0x${"b".repeat(40)}`,
      positions: Array.from({ length: 5_000 }, (_value, index) =>
        missing(index)
      ),
      readPositionBalances: async ({ tokenIds }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        sizes.push(tokenIds.length);
        await Promise.resolve();
        inFlight -= 1;
        return tokenIds.map(() => 0n);
      },
    });
    expect(result).toMatchObject({
      reason: "all_zero",
      classifiedCount: 5_000,
      zeroCount: 5_000,
      chunkCount: 50,
    });
    expect(maxInFlight).toBe(1);
    expect(sizes).toHaveLength(50);
    expect(Math.max(...sizes)).toBe(100);
  });

  it("shares the thirty-second deadline and fifty-chunk ceiling across cohorts and retries", async () => {
    const budget = { startedAt: Date.now(), chunkCount: 49 };
    const read = vi.fn(async ({ tokenIds }: { tokenIds: readonly string[] }) =>
      tokenIds.map(() => 0n)
    );
    const input = {
      walletAddress: `0x${"b".repeat(40)}`,
      budget,
      readPositionBalances: read,
    };
    expect(
      await classifyMissingPositionsWithBalances({
        ...input,
        positions: [missing(1)],
      })
    ).toMatchObject({ reason: "all_zero", chunkCount: 1 });
    expect(
      await classifyMissingPositionsWithBalances({
        ...input,
        positions: [missing(2)],
      })
    ).toMatchObject({ reason: "authority_unavailable", chunkCount: 0 });
    expect(read).toHaveBeenCalledTimes(1);
    budget.chunkCount = 0;
    budget.startedAt = Date.now() - 30_001;
    expect(
      await classifyMissingPositionsWithBalances({
        ...input,
        positions: [missing(3)],
      })
    ).toMatchObject({ reason: "authority_unavailable", chunkCount: 0 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("rejects a result-length mismatch without inventing decisions", async () => {
    const result = await classifyMissingPositionsWithBalances({
      walletAddress: `0x${"c".repeat(40)}`,
      positions: [missing(1), missing(2)],
      readPositionBalances: async () => [0n],
    });
    expect(result).toMatchObject({
      reason: "authority_malformed",
      classifiedCount: 0,
      zeroCount: 0,
      nonzeroCount: 0,
      chunkCount: 1,
    });
  });

  it("aborts the underlying chunk and returns unavailable at five seconds", async () => {
    vi.useFakeTimers();
    let chunkSignal: AbortSignal | undefined;
    const pending = classifyMissingPositionsWithBalances({
      walletAddress: `0x${"d".repeat(40)}`,
      positions: [missing(1)],
      readPositionBalances: async ({ signal }) => {
        chunkSignal = signal;
        return await new Promise<readonly bigint[]>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
    });
    await vi.advanceTimersByTimeAsync(5_001);
    await expect(pending).resolves.toMatchObject({
      reason: "authority_unavailable",
      chunkCount: 1,
    });
    expect(chunkSignal?.aborted).toBe(true);
  });

  it("bounds the whole sequential authority walk to thirty seconds", async () => {
    vi.useFakeTimers();
    const pending = classifyMissingPositionsWithBalances({
      walletAddress: `0x${"e".repeat(40)}`,
      positions: Array.from({ length: 700 }, (_value, index) => missing(index)),
      readPositionBalances: async ({ tokenIds, signal }) =>
        await new Promise<readonly bigint[]>((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(tokenIds.map(() => 0n)),
            4_999
          );
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true }
          );
        }),
    });
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(pending).resolves.toMatchObject({
      reason: "authority_unavailable",
      classifiedCount: 600,
      chunkCount: 7,
    });
  });
});

describe("bounded prompt position recovery", () => {
  it("retries only the failed page once and enumerates newly redeemable claims unfiltered", async () => {
    const { PolymarketDataApiClient } = await import(
      "@cogni/poly-market-provider/adapters/polymarket"
    );
    const { PositionObservationBudget, PositionObservationController } =
      await import(
        "@/features/wallet-analysis/server/position-observation-control"
      );
    const wait = vi.fn(async () => {});
    const budget = new PositionObservationBudget(
      new PositionObservationController({ random: () => 0.5, wait })
    );
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("bad", { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              {
                proxy_wallet: `0x${"a".repeat(40)}`,
                token_id: "1",
                condition_id: `0x${"c".repeat(64)}`,
                current_size: 21.14,
                avg_price: 0.4,
                entry_cost_usdc: 8,
                total_cost_usdc: 8,
                total_size: 21.14,
                current_value: 0,
                unrealized_pnl: -8,
                total_pnl: -8,
                percent_pnl: -100,
                realized_pnl: 0,
                percent_realized_pnl: 0,
                current_price: 0,
                outcome_index: 0,
                status: "REDEEMABLE",
                redeemable: true,
              },
            ],
            pagination: V2_PAGINATION,
          }),
          { status: 200 }
        )
      );
    const result = await fetchTraderPositionsPages({
      client: new PolymarketDataApiClient({ fetch }),
      walletAddress: `0x${"a".repeat(40)}`,
      maxPages: 10,
      budget,
    });
    expect(result).toMatchObject({
      complete: true,
      pages: 1,
      positions: [{ size: 21.14, redeemable: true }],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(1000, undefined);
    const urls = fetch.mock.calls.map(([url]) => new URL(url));
    expect(urls.every((url) => url.pathname === "/v2/positions")).toBe(true);
    expect(urls.every((url) => !url.searchParams.has("offset"))).toBe(true);
    expect(urls.every((url) => !url.searchParams.has("cursor"))).toBe(true);
    expect(urls.every((url) => !url.searchParams.has("redeemable"))).toBe(true);
    expect(budget.dataApiCalls).toBe(2);
  });

  it("stops blocking omissions at first nonzero chunk but continues the terminal cohort", async () => {
    const read = vi.fn(async ({ tokenIds }: { tokenIds: readonly string[] }) =>
      tokenIds.map((_, i) => (i === 0 ? 1n : 0n))
    );
    const input = {
      walletAddress: `0x${"b".repeat(40)}`,
      positions: Array.from({ length: 250 }, (_, i) => missing(i)),
      readPositionBalances: read,
    };
    expect(
      await classifyMissingPositionsWithBalances({
        ...input,
        stopOnNonzero: true,
      })
    ).toMatchObject({
      reason: "authority_nonzero",
      chunkCount: 1,
      classifiedCount: 100,
    });
    read.mockClear();
    expect(await classifyMissingPositionsWithBalances(input)).toMatchObject({
      chunkCount: 3,
      classifiedCount: 250,
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("cannot turn the fiftieth failed authority call into a fifty-first retry", async () => {
    const {
      PositionObservationBudget,
      PositionObservationController,
      PositionBalanceTransportError,
    } = await import(
      "@/features/wallet-analysis/server/position-observation-control"
    );
    const budget = new PositionObservationBudget(
      new PositionObservationController({ wait: vi.fn(async () => {}) })
    );
    budget.chunkCount = 49;
    const read = vi.fn(async () => {
      throw new PositionBalanceTransportError("503");
    });
    const result = await classifyMissingPositionsWithBalances({
      walletAddress: "w",
      positions: [missing(1)],
      readPositionBalances: read,
      budget,
    });
    expect(result.reason).toBe("authority_unavailable");
    expect(read).toHaveBeenCalledTimes(1);
    expect(budget.chunkCount).toBe(50);
  });

  it("does not retry across the remaining authority deadline", async () => {
    const {
      PositionObservationBudget,
      PositionObservationController,
      PositionBalanceTransportError,
    } = await import(
      "@/features/wallet-analysis/server/position-observation-control"
    );
    let now = 25_000;
    const wait = vi.fn(async (ms: number) => {
      now += ms;
    });
    const budget = new PositionObservationBudget(
      new PositionObservationController({
        now: () => now,
        random: () => 0.5,
        wait,
      })
    );
    budget.startedAt = 1_000; // 24 seconds already spent by the other cohort.
    const read = vi.fn(async () => {
      now += 5_000;
      throw new PositionBalanceTransportError("timeout");
    });
    await classifyMissingPositionsWithBalances({
      walletAddress: "w",
      positions: [missing(1)],
      readPositionBalances: read,
      budget,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
    expect(budget.budgetExhausted).toBe("authority");
  });
});

const REREAD_WALLET = `0x${"a".repeat(40)}`;
const REREAD_CONDITION = `0x${"f".repeat(64)}`;
// Live-shaped (prod 2026-11-11): fresh loser, REDEEMABLE, current_value 0.
const REDEEMABLE_LOSER_V2 = {
  proxy_wallet: REREAD_WALLET,
  token_id: "100001710342617329821148347814716585093995405628362909007867116106860854034138",
  condition_id: REREAD_CONDITION,
  current_size: 5.03,
  avg_price: 0.3899,
  entry_cost_usdc: 1.9616,
  entry_fees_usdc: 0.05983,
  total_cost_usdc: 2.02143,
  current_price: 0,
  current_value: 0,
  total_size: 5.03,
  realized_pnl: -0.0599,
  unrealized_pnl: -1.9616,
  total_pnl: -2.0215,
  percent_pnl: -99.995,
  percent_realized_pnl: -100,
  status: "REDEEMABLE",
  redeemable: true,
  mergeable: false,
  negative_risk: true,
  archived: false,
  outcome: "No",
  outcome_index: 1,
};

function omittedRow(
  conditionId: string,
  tokenId: string
): MissingCurrentPosition {
  return {
    conditionId,
    tokenId,
    shares: 5.03,
    currentValueUsdc: 1.5,
    lastObservedAt: new Date(0),
  };
}

describe("omitted-position unfiltered re-read (bug.5059)", () => {
  it("returns the REDEEMABLE zero-value row for an omitted key via an unfiltered condition-scoped read", async () => {
    const { PolymarketDataApiClient } = await import(
      "@cogni/poly-market-provider/adapters/polymarket"
    );
    const { PositionObservationBudget } = await import(
      "@/features/wallet-analysis/server/position-observation-control"
    );
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              REDEEMABLE_LOSER_V2,
              // Same condition, token we do not hold: must not be adopted.
              { ...REDEEMABLE_LOSER_V2, token_id: "999" },
            ],
            pagination: V2_PAGINATION,
          }),
          { status: 200 }
        )
    );
    const budget = new PositionObservationBudget();
    const found = await rereadOmittedPositions({
      client: new PolymarketDataApiClient({ fetch }),
      wallet: { walletAddress: REREAD_WALLET },
      omitted: [omittedRow(REREAD_CONDITION, REDEEMABLE_LOSER_V2.token_id)],
      budget,
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      conditionId: REREAD_CONDITION,
      asset: REDEEMABLE_LOSER_V2.token_id,
      size: 5.03,
      currentValue: 0,
      redeemable: true,
    });
    const url = new URL((fetch.mock.calls[0] as unknown as [string])[0]);
    expect(url.searchParams.get("condition")).toBe(REREAD_CONDITION);
    expect(url.searchParams.get("filter_type")).toBe("TOKENS");
    expect(url.searchParams.get("filter_amount")).toBe("0");
    expect(budget.dataApiCalls).toBe(1);
  });

  it("chunks distinct conditions at 20 per request and leaves absent rows omitted", async () => {
    const { PositionObservationBudget } = await import(
      "@/features/wallet-analysis/server/position-observation-control"
    );
    const listUserPositionsV2 = vi.fn(async () => []);
    const omitted = Array.from({ length: 41 }, (_v, i) =>
      omittedRow(`0x${i.toString(16).padStart(64, "0")}`, String(i))
    );
    const found = await rereadOmittedPositions({
      client: { listUserPositionsV2 } as unknown as PolymarketDataApiClient,
      wallet: { walletAddress: REREAD_WALLET },
      omitted,
      budget: new PositionObservationBudget(),
    });
    expect(found).toEqual([]);
    expect(
      listUserPositionsV2.mock.calls.map(
        ([, params]) => (params as { conditions: string[] }).conditions.length
      )
    ).toEqual([20, 20, 1]);
  });

  it("swallows a failed read so the caller falls back to chain authority", async () => {
    const { PositionObservationBudget } = await import(
      "@/features/wallet-analysis/server/position-observation-control"
    );
    const warn = vi.fn();
    const found = await rereadOmittedPositions({
      client: {
        listUserPositionsV2: vi.fn(async () => {
          throw new Error("upstream down");
        }),
      } as unknown as PolymarketDataApiClient,
      wallet: { walletAddress: REREAD_WALLET },
      omitted: [omittedRow(REREAD_CONDITION, "1")],
      budget: new PositionObservationBudget(),
      logger: { warn } as never,
    });
    expect(found).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "poly.trader.positions.omitted_reread_failed",
      }),
      expect.any(String)
    );
  });
});

describe("transport timeout recovery and settlement", () => {
  it.each([
    { oversleep: 0, attempts: 2, reason: "all_zero", retries: 1 },
    { oversleep: 1, attempts: 1, reason: "authority_unavailable", retries: 0 },
  ])("rechecks admission after backoff with $oversleep ms timer delay", async ({ oversleep, attempts, reason, retries }) => {
    const { PositionObservationBudget, PositionObservationController, PositionBalanceTransportError } =
      await import("@/features/wallet-analysis/server/position-observation-control");
    let clock = 1000;
    const budget = new PositionObservationBudget(new PositionObservationController({
      now: () => clock,
      random: () => 0,
      wait: async (ms) => { clock += ms + oversleep; },
    }));
    let calls = 0;
    const read = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        clock += 4249;
        throw new PositionBalanceTransportError();
      }
      return [0n];
    });
    const result = await classifyMissingPositionsWithBalances({
      walletAddress: `0x${"a".repeat(40)}`,
      positions: [omittedRow(REREAD_CONDITION, "7")],
      readPositionBalances: read,
      budget,
    });
    expect(result.reason).toBe(reason);
    expect(read).toHaveBeenCalledTimes(attempts);
    expect(budget.chunkCount).toBe(attempts);
    expect(budget.retryCount).toBe(retries);
  });

  it.each([5000, 4500, 4250])(
    "does not wait or charge a retry when failure at %ims leaves no room for backoff",
    async (failureAt) => {
      const { PositionObservationBudget, PositionObservationController, PositionBalanceTransportError } =
        await import("@/features/wallet-analysis/server/position-observation-control");
      let clock = 1000;
      const wait = vi.fn(async (ms: number) => { clock += ms; });
      const budget = new PositionObservationBudget(new PositionObservationController({
        now: () => clock, wait, random: () => 0,
      }));
      const read = vi.fn(async () => {
        clock += failureAt;
        throw new PositionBalanceTransportError();
      });
      const result = await classifyMissingPositionsWithBalances({
        walletAddress: `0x${"a".repeat(40)}`,
        positions: [omittedRow(REREAD_CONDITION, "7")],
        readPositionBalances: read,
        budget,
      });
      expect(result.reason).toBe("authority_unavailable");
      expect(clock).toBe(1000 + failureAt);
      expect(wait).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(1);
      expect(budget.chunkCount).toBe(1);
      expect(budget.retryCount).toBe(0);
    }
  );

  it("waits for the timed-out HTTP call to settle, then gives its one retry a fresh five-second signal", async () => {
    vi.useFakeTimers();
    const { PolymarketDataApiClient } = await import(
      "@cogni/poly-market-provider/adapters/polymarket"
    );
    const { PositionObservationBudget, PositionObservationController } =
      await import(
        "@/features/wallet-analysis/server/position-observation-control"
      );
    const signals: AbortSignal[] = [];
    const fetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal;
        signals.push(signal);
        if (signals.length === 1)
          return await new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => setTimeout(() => reject(signal.reason), 200),
              { once: true }
            );
          });
        expect(signal.aborted).toBe(false);
        return new Response(EMPTY_V2_PAGE, { status: 200 });
      }
    );
    const budget = new PositionObservationBudget(
      new PositionObservationController({ random: () => 0.5 })
    );
    const pending = fetchTraderPositionsPages({
      client: new PolymarketDataApiClient({ fetch }),
      walletAddress: `0x${"a".repeat(40)}`,
      maxPages: 10,
      budget,
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(signals[0]?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1199);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ complete: true, pages: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(signals[1]).not.toBe(signals[0]);
  });
});

describe("CTF wire cancellation", () => {
  it("forwards its deadline to actual HTTP and waits for delayed transport settlement", async () => {
    vi.useFakeTimers();
    let wireSignal: AbortSignal | undefined;
    let settled = false;
    const fetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        wireSignal = init?.signal as AbortSignal;
        return new Promise<Response>((_resolve, reject) =>
          wireSignal?.addEventListener(
            "abort",
            () => {
              setTimeout(() => {
                settled = true;
                reject(wireSignal?.reason);
              }, 200);
            },
            { once: true }
          )
        );
      }
    );
    vi.stubGlobal("fetch", fetch);
    const read = createPolygonPositionBalanceBatchReader({
      rpcUrl: "https://polygon.invalid",
    });
    const pending = read({
      walletAddress: `0x${"a".repeat(40)}`,
      tokenIds: ["1"],
      signal: new AbortController().signal,
    });
    const assertion = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(5000);
    expect(wireSignal?.aborted).toBe(true);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await assertion;
    expect(settled).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
