// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/copy-test-wallet`
 * Purpose: Place one FOK market order for `copy_test_wallet` on Polymarket, from the
 *   candidate-a workload. The Polymarket CLOB refuses orders from restricted regions,
 *   so the agent's machine sets the wallet up and reads it, and this workload posts
 *   its orders, like every other Poly order (story.5037).
 * Scope: Privy signer from the local Privy app (COPY_TEST_WALLET_PRIVY_APP_*), CLOB
 *   credentials derived per call, the daily-cap read, one order. Rules live in
 *   `@features/copy-test-wallet/policy`.
 * Invariants:
 *   - NOT_A_TENANT: this wallet has no Poly account, so `authorizeIntent` does not
 *     apply; the policy's caps and FUNDS_STAY_IN_WALLET bound it instead.
 *   - SEPARATE_PRIVY_APP: never reads PRIVY_USER_WALLETS_* (tenant custody) or the
 *     operator-wallet Privy app.
 *   - KEY_NEVER_IN_APP: Privy holds the EOA key; only the app secret is in process.
 * Side-effects: IO (Privy API, Polymarket CLOB and Data API).
 * Links: knowledge `copy-test-wallet` (poly hub), story.5037
 * @internal
 */

import { PolymarketDataApiClient } from "@cogni/poly-market-provider/adapters/polymarket";
import {
  COPY_TEST_WALLET,
  type CopyTestOrderRequest,
  utcDayStartSeconds,
} from "@/features/copy-test-wallet/policy";
import { createOrDerivePolymarketApiKeyForSigner } from "./poly-clob-creds";

export interface CopyTestWalletConfig {
  readonly privyAppId: string;
  readonly privyAppSecret: string;
  readonly polygonRpcUrl: string;
}

export type CopyTestOrderResult =
  | {
      readonly ok: true;
      readonly orderId: string;
      readonly status: string;
      readonly makingAmount: string;
      readonly takingAmount: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** Distinct on-chain trades by the wallet since the start of the UTC day. */
export async function countCopyTestTradesToday(now: Date): Promise<number> {
  const trades = await new PolymarketDataApiClient().listUserTrades(
    COPY_TEST_WALLET.depositWalletAddress,
    { sinceTs: utcDayStartSeconds(now) - 1, limit: 100 }
  );
  return new Set(trades.map((trade: { transactionHash: string }) => trade.transactionHash)).size;
}

export async function placeCopyTestOrder(
  config: CopyTestWalletConfig,
  request: CopyTestOrderRequest
): Promise<CopyTestOrderResult> {
  const [
    { PrivyClient },
    { createViemAccount },
    { createWalletClient, http },
    { polygon },
    { createSecureClient, forkEnvironmentConfig, OrderSide, OrderType, production },
    { signerFrom },
  ] = await Promise.all([
    import("@privy-io/node"),
    import("@privy-io/node/viem"),
    import("viem"),
    import("viem/chains"),
    import("@polymarket/client"),
    import("@polymarket/client/viem"),
  ]);

  const privy = new PrivyClient({
    appId: config.privyAppId,
    appSecret: config.privyAppSecret,
  });
  const account = createViemAccount(privy, {
    walletId: COPY_TEST_WALLET.privyWalletId,
    address: COPY_TEST_WALLET.signerAddress,
  });
  // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
  const accountAny: any = account;
  const creds = await createOrDerivePolymarketApiKeyForSigner({
    signer: accountAny,
    polygonRpcUrl: config.polygonRpcUrl,
  });
  const walletClient = createWalletClient({
    account: accountAny,
    chain: polygon,
    transport: http(config.polygonRpcUrl),
  });
  const client = await createSecureClient({
    signer: signerFrom(walletClient),
    wallet: COPY_TEST_WALLET.depositWalletAddress,
    credentials: {
      key: creds.key,
      secret: creds.secret,
      passphrase: creds.passphrase,
    } as never,
    // The SDK default RPC rejects JSON-RPC batches above 10 calls (PR #377).
    environment: forkEnvironmentConfig(
      { name: "production", rpc: config.polygonRpcUrl },
      production
    ),
  });

  const response =
    request.side === "BUY"
      ? await client.placeMarketOrder({
          assetId: request.token_id,
          amount: request.usdc,
          maxPrice: String(request.max_price),
          orderType: OrderType.FOK,
          side: OrderSide.BUY,
        })
      : await client.placeMarketOrder({
          assetId: request.token_id,
          shares: request.shares,
          minPrice: String(request.min_price),
          orderType: OrderType.FOK,
          side: OrderSide.SELL,
        });

  if (!response.ok) {
    return {
      ok: false,
      code: String(response.code ?? "order_rejected"),
      message: String(response.message ?? ""),
    };
  }
  return {
    ok: true,
    orderId: response.orderId,
    status: String(response.status),
    makingAmount: String(response.makingAmount),
    takingAmount: String(response.takingAmount),
  };
}
