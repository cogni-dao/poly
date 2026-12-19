// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/wallet/privy-poly-trader-wallet.balances`
 * Purpose: Prove the task.5010 balance-read hardening on
 *   `PrivyPolyTraderWalletAdapter.getBalances`: the Polygon PublicClient is
 *   built once per adapter (not per call), its HTTP transport carries a
 *   bounded timeout, and an RPC failure/timeout degrades to null legs plus a
 *   `polygon_rpc:` error (never a throw) — the overview route's
 *   PARTIAL_FAILURE_NEVER_THROWS warning path.
 * Scope: Unit — viem's `createPublicClient`/`http` are mocked; `getAddress`
 *   (a DB read) is stubbed. No Privy, no DB, no network.
 * Invariants:
 *   - SINGLETON_CLIENT: two `getBalances` calls construct one PublicClient
 *   - BOUNDED_TIMEOUT: transport is built with `timeout` (3s) + `retryCount: 1`
 *   - TIMEOUT_DEGRADES: a rejected RPC read yields nulls + `polygon_rpc:` error
 *   - PUSD_LEG_KEPT: a successful read returns BOTH usdcE and pusd legs
 *   - RPC_UNCONFIGURED: no `polygonRpcUrl` → nulls + `polygon_rpc_unconfigured`
 *   - NATIVE_USDC_LEG (bug.5117): native Polygon USDC is read from its pinned
 *     token and reported as `usdc`, separate from the USDC.e and pUSD cash legs
 * Side-effects: none
 * Links: src/adapters/server/wallet/privy-poly-trader-wallet.adapter.ts,
 *        src/app/api/v1/poly/wallet/overview/route.ts
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { createPublicClientMock, httpMock, fakeClient } = vi.hoisted(() => {
  const fakeClient = {
    readContract: vi.fn(),
    getBalance: vi.fn(),
  };
  return {
    fakeClient,
    createPublicClientMock: vi.fn(() => fakeClient),
    httpMock: vi.fn((url: string, config?: unknown) => ({
      __fakeTransport: true,
      url,
      config,
    })),
  };
});

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: createPublicClientMock,
    http: httpMock,
  };
});

import { PrivyPolyTraderWalletAdapter } from "@/adapters/server/wallet/privy-poly-trader-wallet.adapter";

const WALLET_ADDRESS =
  "0x1111111111111111111111111111111111111111" as `0x${string}`;
const RPC_URL = "https://polygon-rpc.example.test";
const BILLING_ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USDC_E = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const PUSD = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB";
const NATIVE_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";

function buildAdapter(polygonRpcUrl?: string): PrivyPolyTraderWalletAdapter {
  const leafLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  const logger = {
    ...leafLogger,
    child: vi.fn(() => leafLogger),
  };
  const adapter = new PrivyPolyTraderWalletAdapter({
    privyClient: {} as never,
    privySigningKey: "test-authorization-key",
    serviceDb: {} as never,
    encryptionKey: Buffer.alloc(32),
    encryptionKeyId: "test-key-id",
    clobCredsFactory: async () => {
      throw new Error("unused in balance tests");
    },
    polygonRpcUrl,
    logger: logger as never,
  });
  // getBalances resolves the wallet address via a DB read; stub it so the
  // test exercises only the RPC path.
  vi.spyOn(adapter, "getAddress").mockResolvedValue(WALLET_ADDRESS);
  return adapter;
}

describe("PrivyPolyTraderWalletAdapter balance reads (task.5010)", () => {
  beforeEach(() => {
    createPublicClientMock.mockClear();
    httpMock.mockClear();
    fakeClient.readContract.mockReset();
    fakeClient.getBalance.mockReset();
  });

  it("an RPC timeout degrades to null legs + a polygon_rpc error, never a throw", async () => {
    const adapter = buildAdapter(RPC_URL);
    fakeClient.readContract.mockRejectedValue(
      new Error("HTTP request timed out")
    );
    fakeClient.getBalance.mockRejectedValue(new Error("HTTP request timed out"));

    const balances = await adapter.getBalances(BILLING_ACCOUNT);

    expect(balances).not.toBeNull();
    expect(balances?.address).toBe(WALLET_ADDRESS);
    expect(balances?.usdcE).toBeNull();
    expect(balances?.pusd).toBeNull();
    expect(balances?.pol).toBeNull();
    expect(balances?.usdc).toBeNull();
    expect(balances?.errors).toHaveLength(4);
    expect(balances?.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^usdce_rpc: /),
        expect.stringMatching(/^pusd_rpc: /),
        expect.stringMatching(/^pol_rpc: /),
        expect.stringMatching(/^usdc_rpc: /),
      ])
    );
  });

  it("builds ONE PublicClient across repeated getBalances calls", async () => {
    const adapter = buildAdapter(RPC_URL);
    fakeClient.readContract.mockResolvedValue(1_500_000n); // 1.50 (6dp)
    fakeClient.getBalance.mockResolvedValue(420_000_000_000_000_000n); // 0.42 POL

    await adapter.getBalances(BILLING_ACCOUNT);
    await adapter.getBalances(BILLING_ACCOUNT);

    expect(createPublicClientMock).toHaveBeenCalledTimes(1);
    expect(httpMock).toHaveBeenCalledTimes(1);
  });

  it("transport is bounded: 3s timeout + single retry on the balance client", async () => {
    const adapter = buildAdapter(RPC_URL);
    fakeClient.readContract.mockResolvedValue(0n);
    fakeClient.getBalance.mockResolvedValue(0n);

    await adapter.getBalances(BILLING_ACCOUNT);

    expect(httpMock).toHaveBeenCalledWith(RPC_URL, {
      timeout: 3_000,
      retryCount: 1,
    });
  });

  it("a successful read keeps BOTH cash legs (USDC.e AND pUSD) plus POL", async () => {
    const adapter = buildAdapter(RPC_URL);
    const byToken: Record<string, bigint> = {
      [USDC_E.toLowerCase()]: 1_500_000n, // 1.5
      [PUSD.toLowerCase()]: 987_650_000n, // 987.65
      [NATIVE_USDC.toLowerCase()]: 10_241_032n, // 10.241032
    };
    fakeClient.readContract.mockImplementation(
      async ({ address }: { address: string }) => {
        const value = byToken[address.toLowerCase()];
        if (value === undefined) throw new Error(`unexpected token ${address}`);
        return value;
      }
    );
    fakeClient.getBalance.mockResolvedValue(420_000_000_000_000_000n); // 0.42

    const balances = await adapter.getBalances(BILLING_ACCOUNT);

    expect(balances?.usdcE).toBe(1.5);
    expect(balances?.pusd).toBe(987.65);
    expect(balances?.usdc).toBe(10.241032);
    expect(balances?.pol).toBe(0.42);
    expect(balances?.errors).toHaveLength(0);
  });

  it("no polygonRpcUrl → nulls + polygon_rpc_unconfigured, no client built", async () => {
    const adapter = buildAdapter(undefined);

    const balances = await adapter.getBalances(BILLING_ACCOUNT);

    expect(balances?.usdcE).toBeNull();
    expect(balances?.pusd).toBeNull();
    expect(balances?.pol).toBeNull();
    expect(balances?.usdc).toBeNull();
    expect(balances?.errors).toEqual(["polygon_rpc_unconfigured"]);
    expect(createPublicClientMock).not.toHaveBeenCalled();
  });
});
