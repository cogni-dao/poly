// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { readFileSync } from "node:fs";
import type {
  PolymarketActivityV2,
  PolymarketUserPositionV2,
} from "@cogni/poly-market-provider/adapters/polymarket";
import type { TransactionReceipt } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildEconomicObservations,
  createEconomicSettlementReader,
  recoverEconomicObservations,
  verifyEconomicSettlement,
} from "@/features/wallet-analysis/server/economic-observation-recovery";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../_fixtures/poly/economic-recovery-bcgame.json", import.meta.url),
    "utf8",
  ),
);
const positions = fixture.positions as PolymarketUserPositionV2[];
const activity = fixture.activity as PolymarketActivityV2[];
const wallet = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";
const conditionId = fixture.provenance.conditionId as string;
const winner = positions.find((row) => row.current_price === 1)!;
const receipt = {
  ...fixture.receipt,
  status: "success",
  blockNumber: BigInt(fixture.receipt.blockNumber),
  logs: fixture.receipt.logs.map((log: Record<string, unknown>) => ({
    ...log,
    logIndex: Number(log.logIndex),
    blockNumber: BigInt(String(log.blockNumber)),
  })),
} as TransactionReceipt;
const proofInput = {
  receipt,
  walletAddress: wallet,
  conditionId,
  tokenId: winner.token_id,
  expectedAtomic: 229280000n,
  canonicalBlockHash: receipt.blockHash,
  head: receipt.blockNumber + 5n,
  chainId: 137,
};
const proof = verifyEconomicSettlement(proofInput)!;
const loser = positions.find((row) => row.current_price === 0)!;
const source = {
  walletAddress: wallet,
  conditionId,
  positions,
  activity,
  fetchedAt: new Date("2026-10-16T07:00:00Z"),
  windowStart: new Date(0),
  settlements: [proof],
  resolvedOutcomes: new Map([
    [winner.token_id, "winner" as const],
    [loser.token_id, "loser" as const],
  ]),
  // Real CTF balanceOfBatch for both tokens (2026-12-18): both redeemed to 0.
  balances: new Map([
    [winner.token_id, 0n],
    [loser.token_id, 0n],
  ]),
};
const epoch = new Date(0);

describe("independent native economic recovery oracle", () => {
  it("traces the routed payout and preserves colliding venue matches without changing fill IDs", () => {
    expect(proof).not.toBeNull();
    expect(proof).toMatchObject({
      atomicAmount: "229280000",
      recipient: wallet,
      tokenId: winner.token_id,
    });
    const observations = buildEconomicObservations(source);
    expect(observations).toHaveLength(2);
    expect(observations.every((row) => row.coverage === "complete")).toBe(true);
    const winning = observations.find((row) => row.tokenId === winner.token_id)!;
    expect(winning).toMatchObject({
      lifetimeBuyUsdc: 49.23874,
      lifetimeBuyShares: 229.28,
      redeemUsdc: 229.28,
      lifetimePnlUsdc: 180.04126,
    });
    expect(winning.constituents).toHaveLength(30);
    expect(
      new Set(
        winning.constituents.map(
          (row) => `${row.transaction_hash}:${row.token_id}:${row.side}:${row.timestamp}`,
        ),
      ).size,
    ).toBe(22);
    expect(observations.reduce((sum, row) => sum + row.redeemUsdc, 0)).toBe(229.28);
    expect(observations.reduce((sum, row) => sum + (row.lifetimePnlUsdc ?? 0), 0)).toBeCloseTo(
      178.19326,
      6,
    );
    expect(buildEconomicObservations(source)).toEqual(observations);
  });

  it("retains all 31 trades and hedge cash when CLOSED omits the losing token", () => {
    const result = buildEconomicObservations({
      ...source,
      positions: [winner],
    });
    expect(result).toHaveLength(2);
    expect(result.flatMap((row) => row.constituents)).toHaveLength(31);
    expect(
      result.reduce((sum, row) => sum + row.lifetimeBuyUsdc, 0),
    ).toBeCloseTo(51.08674, 6);
    expect(
      result.every(
        (row) => row.coverage === "partial" && row.lifetimePnlUsdc === null,
      ),
    ).toBe(true);
    expect(result.find((row) => row.tokenId !== winner.token_id)).toMatchObject(
      { closedPosition: null, lifetimeBuyUsdc: 1.848 },
    );
    const extra = {
      ...activity.find((row) => row.type === "TRADE")!,
      token_id: "987654321",
      id: "unrepresented-token",
    };
    const missing = buildEconomicObservations({
      ...source,
      activity: [...activity, extra],
    });
    expect(missing.flatMap((row) => row.constituents)).toHaveLength(32);
    expect(missing.every((row) => row.coverage === "partial")).toBe(true);
  });

  it("withholds the whole cohort when a TRADE has no exact token identity", () => {
    const nativeTrade = activity.find((row) => row.type === "TRADE");
    if (!nativeTrade) throw new Error("missing trade fixture");
    for (const token_id of [null, undefined, ""]) {
      const result = buildEconomicObservations({ ...source, activity: [...activity, { ...nativeTrade, token_id }] });
      expect(result).toHaveLength(2);
      expect(result.every((row) => row.coverage === "partial" && row.lifetimePnlUsdc === null)).toBe(true);
      expect(result.every((row) => row.reasons.includes("native_token_identity_missing"))).toBe(true);
    }
  });

  it("rejects unsupported collateral, unrelated mint, missing conversion and duplicate relevant logs", () => {
    const payoutIndex = receipt.logs.findIndex(
      (log) =>
        log.topics[0] ===
        "0x2682012a4a4f1973119f1c9b90745d1bd91fa2bab387344f044cb3586864d18d",
    );
    const payout = receipt.logs[payoutIndex]!;
    const mintIndex = receipt.logs.findIndex(
      (log) =>
        log.address.toLowerCase() ===
          "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb" &&
        log.topics[0]?.startsWith("0xddf252"),
    );
    const mint = receipt.logs[mintIndex]!;
    const replace = (index: number, log: typeof payout) =>
      receipt.logs.map((old, i) => (i === index ? log : old));
    for (const logs of [
      replace(payoutIndex, {
        ...payout,
        topics: [
          payout.topics[0]!,
          payout.topics[1]!,
          `0x${"ab".repeat(32)}`,
          payout.topics[3]!,
        ],
      }),
      replace(payoutIndex, {
        ...payout,
        topics: [
          payout.topics[0]!,
          payout.topics[1]!,
          payout.topics[2]!,
          `0x${"ab".repeat(32)}`,
        ],
      }),
      replace(mintIndex, {
        ...mint,
        topics: [mint.topics[0]!, `0x${"ab".repeat(32)}`, mint.topics[2]!],
      }),
      receipt.logs.filter((_, i) => i !== payoutIndex + 1),
      [...receipt.logs, payout],
      [...receipt.logs, { ...payout, logIndex: 9999 }],
      receipt.logs.filter((log) => log.logIndex !== 1822), // Wrapped
    ])
      expect(
        verifyEconomicSettlement({
          ...proofInput,
          receipt: { ...receipt, logs },
        }),
      ).toBeNull();
    expect(verifyEconomicSettlement({ ...proofInput, chainId: 1 })).toBeNull();
    // A decoded but unsupported partition must not establish this binary token's payout.
    const badPartition =
      `${payout.data.slice(0, -64)}${"3".padStart(64, "0")}` as `0x${string}`;
    expect(
      verifyEconomicSettlement({
        ...proofInput,
        receipt: {
          ...receipt,
          logs: replace(payoutIndex, { ...payout, data: badPartition }),
        },
      }),
    ).toBeNull();
  });

  it("withholds completeness for repeated anonymous records, missing fills or an incomplete window", () => {
    for (const bad of [
      { ...source, activity: [...activity, activity.find((row) => row.type === "TRADE")!] },
      {
        ...source,
        activity: activity.filter(
          (_, index) => index !== activity.findIndex((row) => row.type === "TRADE"),
        ),
      },
      { ...source, settlements: [] },
      { ...source, windowStart: new Date("2026-10-16T00:00:00Z") },
      { ...source, balances: null },
      // A burned CTF loser keeps the CLOSED-aggregate corroboration.
      { ...source, positions: positions.map((row) => (row === loser ? { ...row, total_size: 15.3 } : row)) },
    ]) {
      expect(buildEconomicObservations(bad).some((row) => row.coverage === "partial")).toBe(true);
    }
    expect(
      buildEconomicObservations({ ...source, settlements: [] }).every(
        (row) => row.lifetimePnlUsdc === null,
      ),
    ).toBe(true);
  });

  it("rejects wrong-token, wrong-wallet, wrong-condition, unfinalized and reorged payout evidence", () => {
    for (const bad of [
      { ...proofInput, tokenId: "1" },
      { ...proofInput, walletAddress: `0x${"ab".repeat(20)}` },
      { ...proofInput, conditionId: `0x${"ab".repeat(32)}` },
      { ...proofInput, head: receipt.blockNumber + 4n },
      { ...proofInput, canonicalBlockHash: `0x${"00".repeat(32)}` },
      { ...proofInput, expectedAtomic: 229280001n },
    ])
      expect(verifyEconomicSettlement(bad)).toBeNull();
  });

  it("certifies full SELL exits without settlements as complete (bug.5147)", () => {
    const exitCondition = `0x${"e1".repeat(32)}`;
    const tokenId = "5001";
    const exited = buildEconomicObservations({
      walletAddress: wallet,
      conditionId: exitCondition,
      fetchedAt: new Date("2026-10-16T07:00:00Z"),
      windowStart: epoch,
      settlements: [],
      balances: new Map([[tokenId, 0n]]),
      positions: [
        {
          condition_id: exitCondition,
          token_id: tokenId,
          current_price: 0.45,
          total_size: 20,
          current_size: 0,
          first_entry_at: Math.floor(Date.parse("2026-10-10T00:00:00Z") / 1000),
          last_event_at: Math.floor(Date.parse("2026-10-11T00:00:00Z") / 1000),
        } as unknown as PolymarketUserPositionV2,
      ],
      activity: [
        {
          type: "TRADE",
          id: "buy-1",
          token_id: tokenId,
          side: "BUY",
          size: 20,
          usdc_size: 8,
        } as unknown as PolymarketActivityV2,
        {
          type: "TRADE",
          id: "sell-1",
          token_id: tokenId,
          side: "SELL",
          size: 20,
          usdc_size: 11.5,
        } as unknown as PolymarketActivityV2,
      ],
    });
    expect(exited).toHaveLength(1);
    expect(exited[0]).toMatchObject({
      coverage: "complete",
      reasons: [],
      lifetimeBuyUsdc: 8,
      lifetimeSellUsdc: 11.5,
      redeemUsdc: 0,
      lifetimePnlUsdc: 3.5,
    });
  });

  it("certifies zero-redeem resolved losers only when saved poly_market_outcomes confirms loser (bug.5147)", () => {
    const loserCondition = `0x${"e2".repeat(32)}`;
    const tokenId = "5002";
    const baseInput = {
      walletAddress: wallet,
      conditionId: loserCondition,
      fetchedAt: new Date("2026-10-16T07:00:00Z"),
      windowStart: epoch,
      settlements: [],
      balances: new Map([[tokenId, 0n]]),
      positions: [
        {
          condition_id: loserCondition,
          token_id: tokenId,
          current_price: 0,
          total_size: 25,
          current_size: 0,
          first_entry_at: Math.floor(Date.parse("2026-10-10T00:00:00Z") / 1000),
          last_event_at: Math.floor(Date.parse("2026-10-12T00:00:00Z") / 1000),
        } as unknown as PolymarketUserPositionV2,
      ],
      activity: [
        {
          type: "TRADE",
          id: "buy-loser",
          token_id: tokenId,
          side: "BUY",
          size: 25,
          usdc_size: 10,
        } as unknown as PolymarketActivityV2,
      ],
    };

    // Data API current_price === 0 alone must fail closed.
    const uncorroborated = buildEconomicObservations(baseInput);
    expect(uncorroborated[0]).toMatchObject({
      coverage: "partial",
      lifetimePnlUsdc: null,
    });

    const corroborated = buildEconomicObservations({
      ...baseInput,
      resolvedOutcomes: new Map([[tokenId, "loser" as const]]),
    });
    expect(corroborated[0]).toMatchObject({
      coverage: "complete",
      reasons: [],
      lifetimeBuyUsdc: 10,
      lifetimeSellUsdc: 0,
      redeemUsdc: 0,
      lifetimePnlUsdc: -10,
    });
  });

  it("certifies a sold-out winner (current_price=1, current_size=0) alongside a held resolved loser without settlement proof (bug.5147)", () => {
    const cond = `0x${"e3".repeat(32)}`;
    const winTok = "5003";
    const loseTok = "5004";
    const rowsOut = buildEconomicObservations({
      walletAddress: wallet,
      conditionId: cond,
      fetchedAt: new Date("2026-10-16T07:00:00Z"),
      windowStart: epoch,
      settlements: [],
      balances: new Map([
        [winTok, 0n],
        [loseTok, 0n],
      ]),
      resolvedOutcomes: new Map([
        [winTok, "winner" as const],
        [loseTok, "loser" as const],
      ]),
      positions: [
        {
          condition_id: cond,
          token_id: winTok,
          current_price: 1,
          total_size: 20,
          current_size: 0,
          first_entry_at: Math.floor(Date.parse("2026-10-10T00:00:00Z") / 1000),
          last_event_at: Math.floor(Date.parse("2026-10-12T00:00:00Z") / 1000),
        } as unknown as PolymarketUserPositionV2,
        {
          condition_id: cond,
          token_id: loseTok,
          current_price: 0,
          total_size: 10,
          current_size: 0,
          first_entry_at: Math.floor(Date.parse("2026-10-10T00:00:00Z") / 1000),
          last_event_at: Math.floor(Date.parse("2026-10-12T00:00:00Z") / 1000),
        } as unknown as PolymarketUserPositionV2,
      ],
      activity: [
        { type: "TRADE", id: "b-w", token_id: winTok, side: "BUY", size: 20, usdc_size: 8 } as unknown as PolymarketActivityV2,
        { type: "TRADE", id: "s-w", token_id: winTok, side: "SELL", size: 20, usdc_size: 11 } as unknown as PolymarketActivityV2,
        { type: "TRADE", id: "b-l", token_id: loseTok, side: "BUY", size: 10, usdc_size: 4 } as unknown as PolymarketActivityV2,
      ],
    });
    expect(rowsOut).toHaveLength(2);
    expect(rowsOut.find((r) => r.tokenId === winTok)).toMatchObject({
      coverage: "complete",
      lifetimePnlUsdc: 3,
      redeemUsdc: 0,
    });
    expect(rowsOut.find((r) => r.tokenId === loseTok)).toMatchObject({
      coverage: "complete",
      lifetimePnlUsdc: -4,
      redeemUsdc: 0,
    });
  });
});

describe("bounded settlement transport", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses three network requests and rejects actual wrong-chain identity", async () => {
    for (const chainId of ["0x89", "0x1"]) {
      const calls: string[][] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: unknown, init: RequestInit) => {
          const payload = JSON.parse(String(init.body));
          const batch = Array.isArray(payload) ? payload : [payload];
          calls.push(batch.map((rpc: { method: string }) => rpc.method));
          const replies = batch.map((rpc: { id: number; method: string }) => ({
            jsonrpc: "2.0",
            id: rpc.id,
            result:
              rpc.method === "eth_getTransactionReceipt"
                ? fixture.receipt
                : rpc.method === "eth_getBlockByNumber"
                  ? {
                      hash: receipt.blockHash,
                      number: fixture.receipt.blockNumber,
                    }
                  : rpc.method === "eth_chainId"
                    ? chainId
                    : `0x${(receipt.blockNumber + 5n).toString(16)}`,
          }));
          return new Response(
            JSON.stringify(Array.isArray(payload) ? replies : replies[0]),
            { headers: { "content-type": "application/json" } },
          );
        }),
      );
      const reader = createEconomicSettlementReader({
        rpcUrl: "https://rpc.example.invalid",
      });
      const result = await reader.readSettlement({
        walletAddress: wallet,
        conditionId,
        tokenId: winner.token_id,
        txHash: receipt.transactionHash,
        expectedAtomic: 229280000n,
      });
      expect(result !== null).toBe(chainId === "0x89");
      expect(calls).toHaveLength(3);
      expect(calls[2]?.slice().sort()).toEqual([
        "eth_blockNumber",
        "eth_chainId",
      ]);
    }
  });
  it("does not request RPC after caller cancellation", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort(new Error("caller aborted"));
    await expect(
      createEconomicSettlementReader({ rpcUrl: "https://rpc.example.invalid" }).readSettlement(
        {
          walletAddress: wallet,
          conditionId,
          tokenId: winner.token_id,
          txHash: receipt.transactionHash,
          expectedAtomic: 229280000n,
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow("caller aborted");
    expect(fetch).not.toHaveBeenCalled();
  });
});

// Real Protocol V2 market (bug.5195): Guanzate Gulin won; AutoRedeemer paid 30
// pUSD for 30 winner shares, and 18.888889 loser shares are still held.
const gulin = JSON.parse(
  readFileSync(new URL("./fixtures/economic-recovery-gulin-v2.json", import.meta.url), "utf8"),
);
const v2Wallet = gulin.provenance.wallet as string;
const v2Condition = gulin.provenance.conditionId as string;
const v2Winner = gulin.provenance.winnerTokenId as string;
const v2Loser = gulin.provenance.loserTokenId as string;
const v2Receipt = {
  ...gulin.receipt,
  status: "success",
  blockNumber: BigInt(gulin.receipt.blockNumber),
  logs: gulin.receipt.logs.map((log: Record<string, unknown>) => ({
    ...log,
    logIndex: Number(log.logIndex),
    blockNumber: BigInt(String(log.blockNumber)),
  })),
} as TransactionReceipt;
const v2ProofInput = {
  receipt: v2Receipt,
  walletAddress: v2Wallet,
  conditionId: v2Condition,
  tokenId: v2Winner,
  expectedAtomic: 30_000_000n,
  canonicalBlockHash: v2Receipt.blockHash,
  head: BigInt(gulin.provenance.head),
  chainId: 137,
};
const v2Activity = gulin.activity as PolymarketActivityV2[];
const v2Source = {
  walletAddress: v2Wallet,
  conditionId: v2Condition,
  positions: gulin.closedPositions as PolymarketUserPositionV2[],
  activity: v2Activity,
  fetchedAt: new Date(gulin.provenance.fetchedAt),
  windowStart: new Date(0),
  resolvedOutcomes: new Map([
    [v2Winner, "winner" as const],
    [v2Loser, "loser" as const],
  ]),
  balances: new Map(
    Object.entries(gulin.balances as Record<string, string>).map(([id, atoms]) => [id, BigInt(atoms)]),
  ),
};
const AUTO_REDEEMER_TOPIC = "0xeebddedd";
const PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb";

describe("Protocol V2 AutoRedeemer settlement (bug.5195, real Gulin facts)", () => {
  const v2Proof = verifyEconomicSettlement(v2ProofInput)!;

  it("proves the wallet's Redemption among 20 batched holders and closes the held loser at 0", () => {
    expect(v2Proof).toMatchObject({
      atomicAmount: "30000000",
      sharesAtomic: "30000000",
      recipient: v2Wallet,
      tokenId: v2Winner,
      collateral: PUSD,
      logIndex: 187,
    });
    const rows = buildEconomicObservations({ ...v2Source, settlements: [v2Proof] });
    expect(rows.map((row) => [row.tokenId, row.coverage, row.reasons])).toEqual([
      [v2Winner, "complete", []],
      [v2Loser, "complete", []],
    ]);
    expect(rows.find((row) => row.tokenId === v2Winner)).toMatchObject({
      redeemUsdc: 30, lifetimeBuyShares: 30, lifetimePnlUsdc: 17.75,
    });
    // Held loser has no CLOSED row; the Data API lists it REDEEMABLE.
    expect(rows.find((row) => row.tokenId === v2Loser)).toMatchObject({
      closedPosition: null, redeemUsdc: 0, lifetimeBuyShares: 18.888889, lifetimePnlUsdc: -7.588889,
    });
    expect(rows.reduce((sum, row) => sum + (row.lifetimePnlUsdc ?? 0), 0)).toBeCloseTo(30 - 19.838889, 6);
  });

  it("refuses a second redeem, a 4-decimal balance and a missing winner consensus", () => {
    const redeem = v2Activity.find((row) => row.type === "REDEEM")!;
    const cases = [
      [{ activity: [...v2Activity, { ...redeem, transaction_hash: `0x${"ab".repeat(32)}` }] }, v2Winner, "settlement_unverified"],
      // Data API total_size 18.8888 is not the chain quantity 18.888889.
      [{ balances: new Map([...v2Source.balances, [v2Loser, 18_888_800n]]) }, v2Loser, "native_quantity_conflict"],
      [{ resolvedOutcomes: new Map([[v2Loser, "loser" as const]]) }, v2Winner, "settlement_unverified"],
    ] as const;
    for (const [bad, tokenId, reason] of cases) {
      const rows = buildEconomicObservations({ ...v2Source, settlements: [v2Proof], ...bad });
      expect(rows.every((row) => row.coverage === "partial" && row.lifetimePnlUsdc === null)).toBe(true);
      expect(rows.find((row) => row.tokenId === tokenId)?.reasons).toContain(reason);
    }
  });

  it("refuses any other V2 redeem path or a leg from the wrong emitter", () => {
    const logs = v2Receipt.logs;
    const at = (index: number) => logs.findIndex((log) => log.logIndex === index);
    const redemption = at(188);
    const exit = at(183);
    const credit = at(187);
    expect(logs[redemption]?.topics[0]?.startsWith(AUTO_REDEEMER_TOPIC)).toBe(true);
    const replace = (index: number, patch: Record<string, unknown>) =>
      logs.map((log, i) => (i === index ? { ...log, ...patch } : log));
    const router = `0x${"0".repeat(24)}12121212006e4cd160d18e3f00711da5c3372600`;
    for (const bad of [
      logs.filter((_, i) => i !== redemption),
      logs.filter((_, i) => i !== credit),
      // Router redeem (operator is not AutoRedeemer): unspecified V2 path.
      replace(exit, { topics: [logs[exit]!.topics[0], router, ...logs[exit]!.topics.slice(2)] }),
      replace(credit, { address: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174" }),
      [...logs, { ...logs[redemption]!, logIndex: 9999 }],
    ])
      expect(verifyEconomicSettlement({ ...v2ProofInput, receipt: { ...v2Receipt, logs: bad } as TransactionReceipt })).toBeNull();
    expect(verifyEconomicSettlement({ ...v2ProofInput, expectedAtomic: 29_999_999n })).toBeNull();
    expect(verifyEconomicSettlement({ ...v2ProofInput, walletAddress: `0x${"ab".repeat(20)}` })).toBeNull();
    expect(verifyEconomicSettlement({ ...v2ProofInput, tokenId: v2Loser })).toBeNull();
  });

  afterEach(() => vi.unstubAllGlobals());
  it("reads balances with one PositionManager balanceOfBatch and refuses mixed ledgers", async () => {
    const calls: { to: string; method: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
      const payload = JSON.parse(String(init.body));
      const batch = Array.isArray(payload) ? payload : [payload];
      const words = ["20", "2", "0", "12038b9"].map((word) => word.padStart(64, "0"));
      const replies = batch.map((rpc: { id: number; method: string; params: { to: string }[] }) => {
        calls.push({ to: rpc.params[0]!.to.toLowerCase(), method: rpc.method });
        return { jsonrpc: "2.0", id: rpc.id, result: `0x${words.join("")}` };
      });
      return new Response(JSON.stringify(Array.isArray(payload) ? replies : replies[0]),
        { headers: { "content-type": "application/json" } });
    }));
    const reader = createEconomicSettlementReader({ rpcUrl: "https://rpc.example.invalid" });
    const balances = await reader.readBalances({ walletAddress: v2Wallet, tokenIds: [v2Winner, v2Loser] });
    expect(balances).toEqual(v2Source.balances);
    expect(calls).toEqual([{ to: "0x006f54f7f9a22e0000cc2ab60031000000ae9fef", method: "eth_call" }]);
    expect(await reader.readBalances({ walletAddress: v2Wallet, tokenIds: [v2Winner, winner.token_id] })).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

// Real candidate-a flagship market: a 64-log ERC-4337 AutoRedeemer bundle that
// redeems the SAME winner position for 10 holders; only our legs may count.
const flagship = JSON.parse(
  readFileSync(new URL("./fixtures/economic-recovery-flagship-v2.json", import.meta.url), "utf8"),
);

describe("batched AutoRedeemer receipt for one position (candidate flagship)", () => {
  const p = flagship.provenance;
  const flagReceipt = {
    ...flagship.receipt,
    status: "success",
    blockNumber: BigInt(flagship.receipt.blockNumber),
    logs: flagship.receipt.logs.map((log: Record<string, unknown>) => ({
      ...log, logIndex: Number(log.logIndex), blockNumber: BigInt(String(log.blockNumber)),
    })),
  } as TransactionReceipt;
  const input = {
    receipt: flagReceipt, walletAddress: p.wallet, conditionId: p.conditionId, tokenId: p.winnerTokenId,
    expectedAtomic: 9_440_000n, canonicalBlockHash: flagReceipt.blockHash, head: BigInt(p.head), chainId: 137,
  };

  it("matches only our wallet's legs among 10 holders and completes at +2.31", () => {
    const sameposition = flagReceipt.logs.filter((log) =>
      log.topics[0]?.startsWith(AUTO_REDEEMER_TOPIC) && BigInt(log.topics[2] ?? 0) === BigInt(p.winnerTokenId));
    expect(sameposition.length).toBeGreaterThanOrEqual(10);
    const flagProof = verifyEconomicSettlement(input)!;
    expect(flagProof).toMatchObject({ atomicAmount: "9440000", sharesAtomic: "9440000", recipient: p.wallet, logIndex: 723 });
    const rows = buildEconomicObservations({
      walletAddress: p.wallet, conditionId: p.conditionId,
      positions: flagship.closedPositions as PolymarketUserPositionV2[],
      activity: flagship.activity as PolymarketActivityV2[],
      fetchedAt: new Date(p.fetchedAt), windowStart: new Date(0), settlements: [flagProof],
      // CLOB writer rows (payout null) reach this map through the consensus read.
      resolvedOutcomes: new Map([[p.winnerTokenId, "winner" as const], [p.loserTokenId, "loser" as const]]),
      balances: new Map([[p.winnerTokenId, 0n], [p.loserTokenId, 0n]]),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ coverage: "complete", reasons: [], redeemUsdc: 9.44, lifetimeBuyUsdc: 7.13 });
    expect(rows[0]?.lifetimePnlUsdc).toBeCloseTo(9.44 - (3.8 + 3.33), 6);
  });

  it("refuses another holder's amount for our wallet", () => {
    expect(verifyEconomicSettlement({ ...input, expectedAtomic: 3_940_000n })).toBeNull();
  });
});

describe("recovery attempt with no history", () => {
  const candidate = { wallet_id: "00000000-0000-4000-8000-000000000001", wallet_address: v2Wallet,
    condition_id: v2Condition, token_id: v2Winner };
  // The real Gulin consensus, as the outcome read returns it.
  const outcomes = [[v2Winner, "winner"], [v2Loser, "loser"]].map(([token_id, terminal_outcome]) => ({
    token_id, terminal_outcome, terminal_variants: 1, payout_variants: 1, payout_consistent: true,
    resolved_at: "2026-12-18T19:00:00Z",
  }));
  const run = (client: Record<string, unknown>) => {
    // Candidate select, attempt insert, outcome read; a fourth call would be the publish.
    const execute = vi.fn().mockResolvedValueOnce([candidate]).mockResolvedValueOnce([]).mockResolvedValueOnce(outcomes);
    const info = vi.fn();
    const chain = { readSettlement: vi.fn(), readBalances: vi.fn().mockResolvedValue(v2Source.balances) };
    const done = recoverEconomicObservations({
      db: { execute }, client: client as never, readSettlement: chain, logger: { info } as never,
      now: new Date(gulin.provenance.fetchedAt),
    });
    return { done, execute, info, chain };
  };

  it("records the attempt, logs no_history and publishes nothing for a resolved market with no rows", async () => {
    const { done, execute, info, chain } = run({
      listUserPositionsV2Raw: vi.fn().mockResolvedValue({ positions: [], requestCount: 1 }),
      listConditionActivityV2: vi.fn().mockResolvedValue({ activity: [], requestCount: 1 }),
    });
    await done;
    expect(execute).toHaveBeenCalledTimes(3);
    expect(chain.readBalances).toHaveBeenCalledTimes(1);
    expect(chain.readSettlement).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "poly.economic_observation.recovery", tokens: 0, reasons: ["no_history"] }),
      expect.any(String),
    );
  });

  it("names the condition and error code when an attempt fails", async () => {
    const failure = Object.assign(new Error("activity request budget exhausted"), { reason: "request_budget" });
    const { done } = run({
      listUserPositionsV2Raw: vi.fn().mockResolvedValue({ positions: [], requestCount: 1 }),
      listConditionActivityV2: vi.fn().mockRejectedValue(failure),
    });
    await expect(done).rejects.toMatchObject({
      name: "EconomicRecoveryDeferredError", conditionId: v2Condition, wallet: v2Wallet, errorCode: "request_budget",
    });
  });
});
