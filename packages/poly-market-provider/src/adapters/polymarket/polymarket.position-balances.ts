// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/position-balances`
 * Purpose: Read exact ERC-1155 balances from the ledger owning each position ID.
 * Scope: Read-only batching over an injected chain reader; no discovery or signing.
 * Invariants: LEDGER_FROM_ID_LAYOUT; input order and duplicates are preserved;
 * malformed or unavailable authority throws, never becomes zero.
 * Side-effects: At most one sequential batch per ledger through readBatch.
 * Links: https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption, bug.5081
 * @public
 */

import { ledgerAddressFromPositionId } from "./polymarket.protocol.js";

export async function readPolymarketPositionBalances(input: {
  tokenIds: readonly string[];
  readBatch: (
    ledger: `0x${string}`,
    tokenIds: readonly bigint[],
  ) => Promise<readonly bigint[]>;
}): Promise<readonly bigint[]> {
  const groups = new Map<`0x${string}`, { id: bigint; index: number }[]>();
  // Validate the whole request before making any RPC call.
  for (const [index, tokenId] of input.tokenIds.entries()) {
    const ledger = ledgerAddressFromPositionId(tokenId);
    if (ledger === null)
      throw new Error("Position balance token ID unavailable");
    const group = groups.get(ledger) ?? [];
    group.push({ id: BigInt(tokenId), index });
    groups.set(ledger, group);
  }
  const result: bigint[] = new Array(input.tokenIds.length);
  for (const [ledger, group] of groups) {
    const balances = await input.readBatch(
      ledger,
      group.map(({ id }) => id),
    );
    if (
      balances.length !== group.length ||
      balances.some((balance) => typeof balance !== "bigint" || balance < 0n)
    ) {
      throw new Error("Position balance authority vector malformed");
    }
    for (const [offset, { index }] of group.entries()) {
      const balance = balances[offset];
      if (balance === undefined)
        throw new Error("Position balance authority missing");
      result[index] = balance;
    }
  }
  return result;
}
