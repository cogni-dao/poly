// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/wallet/privy-poly-trader-wallet.withdraw-usdc`
 * Purpose: Prove bug.5117: native Polygon USDC sent to a Poly trading wallet
 *   can be withdrawn by its owner as asset `usdc`.
 * Scope: Unit. viem clients are mocked, `resolve` (a DB + Privy read) is
 *   stubbed, and the Deposit Wallet relayer transfer is a spy. No network.
 * Invariants:
 *   - PINNED_TOKEN: `usdc` transfers exactly the native USDC constant; no
 *     caller-supplied token reaches the relayer
 *   - DELIVERS_USDC: the result reports asset and delivered asset `usdc`
 *   - BALANCE_GUARD: an amount above the on-chain balance is refused before
 *     any transfer
 *   - CONTRACT_ENUM: poly.wallet.withdraw.v1 accepts `usdc` and refuses an
 *     unknown asset
 * Side-effects: none
 * Links: src/adapters/server/wallet/privy-poly-trader-wallet.adapter.ts,
 *        packages/poly-node-contracts/src/poly.wallet.withdraw.v1.contract.ts
 * @internal
 */

import { polyWalletWithdrawOperation } from "@cogni/poly-node-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { fakePublicClient } = vi.hoisted(() => ({
  fakePublicClient: { readContract: vi.fn(), getBalance: vi.fn() },
}));

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => fakePublicClient),
    createWalletClient: vi.fn(() => ({ writeContract: vi.fn() })),
    http: vi.fn(() => ({ __fakeTransport: true })),
  };
});

import { PrivyPolyTraderWalletAdapter } from "@/adapters/server/wallet/privy-poly-trader-wallet.adapter";

const NATIVE_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const SIGNER = "0x1111111111111111111111111111111111111111";
const FUNDER = "0x8e03DA114ed3C57057466eC9DF9C248a59f5dA27";
const DESTINATION = "0x2222222222222222222222222222222222222222";
const BILLING_ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TX_HASH = `0x${"ab".repeat(32)}` as `0x${string}`;

function buildAdapter() {
  const leafLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  const transferDepositWalletToken = vi.fn(async () => TX_HASH);
  const adapter = new PrivyPolyTraderWalletAdapter({
    privyClient: {} as never,
    privySigningKey: "test-authorization-key",
    serviceDb: {} as never,
    encryptionKey: Buffer.alloc(32),
    encryptionKeyId: "test-key-id",
    clobCredsFactory: async () => {
      throw new Error("unused in withdraw tests");
    },
    transferDepositWalletToken,
    polygonRpcUrl: "https://polygon-rpc.example.test",
    logger: { ...leafLogger, child: vi.fn(() => leafLogger) } as never,
  });
  vi.spyOn(adapter, "resolve").mockResolvedValue({
    account: { address: SIGNER },
    funderAddress: FUNDER,
    connectionId: "conn-1",
    clobCreds: { key: "k", secret: "s", passphrase: "p" },
  } as never);
  return { adapter, transferDepositWalletToken };
}

describe("withdraw native USDC (bug.5117)", () => {
  beforeEach(() => {
    fakePublicClient.readContract.mockReset();
  });

  it("transfers the pinned native USDC token from the Deposit Wallet and delivers usdc", async () => {
    const { adapter, transferDepositWalletToken } = buildAdapter();
    fakePublicClient.readContract.mockResolvedValue(10_241_032n);

    const result = await adapter.withdraw({
      billingAccountId: BILLING_ACCOUNT,
      asset: "usdc",
      destination: DESTINATION,
      amountAtomic: 10_241_032n,
      requestedByUserId: "user-1",
    });

    expect(fakePublicClient.readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: NATIVE_USDC, args: [FUNDER] })
    );
    expect(transferDepositWalletToken).toHaveBeenCalledTimes(1);
    expect(transferDepositWalletToken).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        expectedFunderAddress: FUNDER,
        tokenAddress: NATIVE_USDC,
        recipientAddress: DESTINATION,
        amount: 10_241_032n,
      }
    );
    expect(result).toMatchObject({
      asset: "usdc",
      deliveredAsset: "usdc",
      sourceAddress: FUNDER,
      primaryTxHash: TX_HASH,
    });
  });

  it("refuses an amount above the native USDC balance before any transfer", async () => {
    const { adapter, transferDepositWalletToken } = buildAdapter();
    fakePublicClient.readContract.mockResolvedValue(10_241_032n);

    await expect(
      adapter.withdraw({
        billingAccountId: BILLING_ACCOUNT,
        asset: "usdc",
        destination: DESTINATION,
        amountAtomic: 10_241_033n,
        requestedByUserId: "user-1",
      })
    ).rejects.toMatchObject({ code: "insufficient_balance" });
    expect(transferDepositWalletToken).not.toHaveBeenCalled();
  });

  it("the withdraw contract accepts usdc and refuses an unknown asset", () => {
    const input = (asset: string) => ({
      asset,
      destination: DESTINATION,
      amount_atomic: "10241032",
      confirmation: {
        asset,
        destination: DESTINATION,
        amount_atomic: "10241032",
        irreversible: true,
      },
    });
    expect(
      polyWalletWithdrawOperation.input.safeParse(input("usdc")).success
    ).toBe(true);
    expect(
      polyWalletWithdrawOperation.input.safeParse(input("usdt")).success
    ).toBe(false);
  });
});
