// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-test-wallet/policy`
 * Purpose: Pure rules for `copy_test_wallet`, the agent-run Polymarket wallet that
 *   candidate-a's flagship copy-targets so a placement change is proven in minutes
 *   (story.5037). It is a Privy server wallet in the local Privy app, never a Poly
 *   account: no user, no connection row, no grant, no ledger row.
 * Scope: Public wallet identity, the environment gate, and order validation with caps.
 *   No I/O; the signer lives in `bootstrap/capabilities/copy-test-wallet.ts`.
 * Invariants:
 *   - CANDIDATE_A_ONLY: any other DEPLOY_ENVIRONMENT (or unset) is refused.
 *   - FUNDS_STAY_IN_WALLET: the only action is a FOK market BUY or SELL for the wallet
 *     itself. Nothing transfers funds out, so a caller can cost spread and fees, never
 *     principal.
 *   - CAPPED: BUY spends at most MAX_BUY_USDC; at most MAX_ORDERS_PER_UTC_DAY per day.
 * Side-effects: none
 * Links: knowledge `copy-test-wallet` (poly hub), story.5037
 * @public
 */

import { z } from "zod";

/** Public identity. The Privy wallet id is not a credential: signing also needs the app secret. */
export const COPY_TEST_WALLET = {
  privyWalletId: "glj065e72k5qeztdp3y4y9vh",
  signerAddress: "0x2cF75a930C97Bd3641A9b211421BDc4341609a88",
  /** Polymarket Deposit Wallet of the signer: holds pUSD and positions; the copy target. */
  depositWalletAddress: "0x568ecd6140196b4711f7184dcb26133c428f7e8a",
} as const;

export const COPY_TEST_WALLET_ENVIRONMENTS: ReadonlySet<string> = new Set([
  "candidate-a",
]);

export const MAX_BUY_USDC = 2;
export const MAX_ORDERS_PER_UTC_DAY = 10;

export function copyTestWalletAllowed(
  deployEnvironment: string | undefined
): boolean {
  return COPY_TEST_WALLET_ENVIRONMENTS.has(deployEnvironment ?? "");
}

const tokenId = z.string().regex(/^\d{10,80}$/, "decimal CLOB token id");
const price = z.number().gt(0).lt(1);

export const copyTestOrderRequestSchema = z.discriminatedUnion("side", [
  z
    .object({
      side: z.literal("BUY"),
      token_id: tokenId,
      usdc: z.number().gte(1).lte(MAX_BUY_USDC),
      max_price: price,
    })
    .strict(),
  z
    .object({
      side: z.literal("SELL"),
      token_id: tokenId,
      shares: z.number().gt(0).lte(1000),
      min_price: price,
    })
    .strict(),
]);

export type CopyTestOrderRequest = z.infer<typeof copyTestOrderRequestSchema>;

/** Start of the current UTC day, in unix seconds, for the daily cap. */
export function utcDayStartSeconds(now: Date): number {
  return Math.floor(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000
  );
}

export function dailyCapReached(ordersToday: number): boolean {
  return ordersToday >= MAX_ORDERS_PER_UTC_DAY;
}
