// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/polymarket-position-balances`
 * Purpose: Prevent wrong-ledger zeros and partial authority from hiding holdings.
 * Scope: Injected read-only RPC; no network.
 * Invariants: LEDGER_FROM_ID_LAYOUT; unknown is unavailable, never zero.
 * Side-effects: none
 * Links: bug.5081, poly-protocol-v2-adoption
 * @internal
 */
import { describe, expect, it, vi } from "vitest";
import { readPolymarketPositionBalances } from "../src/adapters/polymarket/polymarket.position-balances.js";
import { POLYMARKET_PROTOCOLS } from "../src/adapters/polymarket/polymarket.protocol.js";

const V2 = (1n << 248n) | (2n << 104n) | 1n;

describe("position ledger balance authority (bug.5081)", () => {
  it("splits mixed ledgers once each and restores original order including duplicates", async () => {
    const readBatch = vi.fn(async (ledger: string, ids: readonly bigint[]) =>
      ids.map(() =>
        ledger === POLYMARKET_PROTOCOLS.pm_v2.ledger ? 5_030_000n : 7n,
      ),
    );
    const balances = await readPolymarketPositionBalances({
      tokenIds: [V2.toString(), "7", V2.toString(), "8"],
      readBatch,
    });
    expect(balances).toEqual([5_030_000n, 7n, 5_030_000n, 7n]);
    expect(readBatch.mock.calls).toEqual([
      [POLYMARKET_PROTOCOLS.pm_v2.ledger, [V2, V2]],
      [POLYMARKET_PROTOCOLS.ctf.ledger, [7n, 8n]],
    ]);
  });

  it.each([
    "-1",
    "garbage",
    (1n << 256n).toString(),
  ])("rejects invalid ID %s before any read", async (id) => {
    const readBatch = vi.fn(async () => [0n]);
    await expect(
      readPolymarketPositionBalances({ tokenIds: ["7", id], readBatch }),
    ).rejects.toThrow("unavailable");
    expect(readBatch).not.toHaveBeenCalled();
  });

  it.each([
    { balances: [] },
    { balances: [-1n] },
  ])("rejects malformed balance vectors %#", async ({ balances }) => {
    await expect(
      readPolymarketPositionBalances({
        tokenIds: [V2.toString()],
        readBatch: async () => balances,
      }),
    ).rejects.toThrow("malformed");
  });

  it("never publishes a partial vector when the second ledger fails", async () => {
    const readBatch = vi
      .fn()
      .mockResolvedValueOnce([0n])
      .mockRejectedValueOnce(new Error("RPC unavailable"));
    await expect(
      readPolymarketPositionBalances({
        tokenIds: ["7", V2.toString()],
        readBatch,
      }),
    ).rejects.toThrow("RPC unavailable");
  });

  it("does not call RPC for an empty cohort", async () => {
    const readBatch = vi.fn(async () => []);
    expect(
      await readPolymarketPositionBalances({ tokenIds: [], readBatch }),
    ).toEqual([]);
    expect(readBatch).not.toHaveBeenCalled();
  });
});
