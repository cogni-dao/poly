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
