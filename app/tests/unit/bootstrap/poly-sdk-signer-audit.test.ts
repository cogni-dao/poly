// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5080 — the `@polymarket/client` 0.11 auto-approval cannot be disabled, so
 * every approval it asks the Signer to make is logged, and signing is untouched.
 */

import { describe, expect, it, vi } from "vitest";

import { auditSdkSigner } from "@/bootstrap/capabilities/poly-sdk-signer-audit";

const SPENDER = "e3333700ca9d93003f00f0f71f8515005f6c00aa";
const MAX = "f".repeat(64);
const pad = (hex: string) => hex.padStart(64, "0");
const approveData = (amount: string) => `0x095ea7b3${pad(SPENDER)}${amount}`;

function setup() {
  const inner = {
    signTypedData: vi.fn(async () => "0xsig"),
    sendTransaction: vi.fn(async () => ({ hash: "0xtx" })),
  };
  const warn = vi.fn();
  const signer = auditSdkSigner(
    inner,
    { warn },
    { billing_account_id: "acct-1" }
  );
  return { inner, warn, signer };
}

describe("auditSdkSigner", () => {
  it("logs an unlimited ERC-20 approve sent from the wallet and returns the inner result", async () => {
    const { inner, warn, signer } = setup();
    const request = { to: "0xpusd", chainId: 137, data: approveData(MAX) };

    await expect(signer.sendTransaction(request as never)).resolves.toEqual({
      hash: "0xtx",
    });

    expect(inner.sendTransaction).toHaveBeenCalledWith(request);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "poly.clob.sdk_approval_signed",
        billing_account_id: "acct-1",
        kind: "erc20_approve",
        spender: `0x${SPENDER}`,
        unlimited: true,
        to: "0xpusd",
      }),
      expect.any(String)
    );
  });

  it("logs setApprovalForAll and any other transaction", async () => {
    const { warn, signer } = setup();
    await signer.sendTransaction({
      to: "0xpm",
      chainId: 137,
      data: `0xa22cb465${pad(SPENDER)}${pad("1")}`,
    } as never);
    await signer.sendTransaction({
      to: "0xany",
      chainId: 137,
      data: "0xdeadbeef",
    } as never);

    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      kind: "erc1155_set_approval_for_all",
      unlimited: true,
    });
    expect(warn.mock.calls[1]?.[0]).toMatchObject({
      kind: "other_transaction",
    });
  });

  it("stays quiet for Order and ClobAuth typed data, logs a deposit-wallet batch with its call selectors", async () => {
    const { inner, warn, signer } = setup();
    await signer.signTypedData({
      primaryType: "Order",
      domain: {},
      message: {},
      types: {},
    } as never);
    await signer.signTypedData({
      primaryType: "ClobAuth",
      domain: {},
      message: {},
      types: {},
    } as never);
    expect(warn).not.toHaveBeenCalled();

    const batch = {
      primaryType: "Batch",
      domain: { name: "DepositWallet" },
      types: {},
      message: { calls: [{ target: "0xpusd", data: approveData(MAX) }] },
    };
    await expect(signer.signTypedData(batch as never)).resolves.toBe("0xsig");
    expect(inner.signTypedData).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      kind: "non_order_typed_data",
      primary_type: "Batch",
      calls: [{ target: "0xpusd", kind: "erc20_approve", unlimited: true }],
    });
  });

  it("stays quiet for a real deposit-wallet (POLY_1271) order: TypedDataSign wrapping the Order", async () => {
    const { inner, warn, signer } = setup();
    // The shape `@polymarket/client` 0.11 signs for a POLY_1271 order (exchange `St`).
    const poly1271Order = {
      domain: {
        name: "Polymarket CTF Exchange",
        version: "3",
        chainId: 137,
        verifyingContract: `0x${SPENDER}`,
      },
      primaryType: "TypedDataSign",
      types: {
        EIP712Domain: [{ name: "name", type: "string" }],
        Order: [
          { name: "salt", type: "uint256" },
          { name: "maker", type: "address" },
          { name: "signer", type: "address" },
          { name: "tokenId", type: "uint256" },
          { name: "makerAmount", type: "uint256" },
          { name: "takerAmount", type: "uint256" },
          { name: "side", type: "uint8" },
          { name: "signatureType", type: "uint8" },
        ],
        TypedDataSign: [
          { name: "contents", type: "Order" },
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
          { name: "salt", type: "bytes32" },
        ],
      },
      message: {
        chainId: 137,
        contents: { salt: 1n, tokenId: 2n, makerAmount: 3n, signatureType: 3 },
        name: "DepositWallet",
        salt: `0x${"00".repeat(32)}`,
        verifyingContract: "0xwallet",
        version: "1",
      },
    };

    await expect(signer.signTypedData(poly1271Order as never)).resolves.toBe(
      "0xsig"
    );

    expect(inner.signTypedData).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  it("still logs a TypedDataSign that does not wrap an Order", async () => {
    const { warn, signer } = setup();

    await signer.signTypedData({
      primaryType: "TypedDataSign",
      domain: { name: "DepositWallet" },
      types: {
        TypedDataSign: [{ name: "contents", type: "Batch" }],
        Batch: [{ name: "calls", type: "Call[]" }],
      },
      message: { contents: { calls: [] } },
    } as never);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      kind: "non_order_typed_data",
      primary_type: "TypedDataSign",
    });
  });

  it("logs a Batch with approve(max): spender and unlimited:true", async () => {
    const { warn, signer } = setup();

    await signer.signTypedData({
      primaryType: "Batch",
      domain: { name: "DepositWallet" },
      types: { Batch: [{ name: "calls", type: "Call[]" }] },
      message: { calls: [{ target: "0xpusd", data: approveData(MAX) }] },
    } as never);

    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      event: "poly.clob.sdk_approval_signed",
      kind: "non_order_typed_data",
      primary_type: "Batch",
      calls: [
        {
          target: "0xpusd",
          kind: "erc20_approve",
          spender: `0x${SPENDER}`,
          unlimited: true,
        },
      ],
    });
  });

  it("never changes signing when logging throws", async () => {
    const inner = {
      signTypedData: vi.fn(),
      sendTransaction: vi.fn(async () => "ok"),
    };
    const signer = auditSdkSigner(
      inner,
      {
        warn: () => {
          throw new Error("log sink down");
        },
      },
      {}
    );
    await expect(
      signer.sendTransaction({ to: "0x1", data: "0x" } as never)
    ).resolves.toBe("ok");
  });
});
