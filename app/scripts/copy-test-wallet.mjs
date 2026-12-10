#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * copy_test_wallet CLI (story.5037). A Privy server wallet in the agent's local
 * Privy app, with a Polymarket Deposit Wallet. It does not trade: the CLOB
 * geoblocks the agent's machine (US), and posting its orders from another
 * region would circumvent that geoblock (hub atom polymarket-two-geo-boundaries).
 * Skill: poly-test-expert. Atom: copy-test-wallet.
 *
 * Run from the repo root with the local Privy app env loaded:
 *   set -a; source .env.local; set +a
 *   node app/scripts/copy-test-wallet.mjs <command>
 *
 * Commands
 *   status                           addresses, balances, positions, last trades (reads only)
 *   busy-target                      fee-free public wallets trading most often in the last 30 min:
 *                                    the copy-target source for candidate placement proofs
 *   withdraw <asset> <amount> <to>   gasless ERC-20 transfer out of the Deposit Wallet
 *                                    (asset pUSD | USDC.e | USDC); a relayer transaction, not an order
 */

import { PrivyClient } from "@privy-io/node";
import { createViemAccount } from "@privy-io/node/viem";
import {
  createPublicClient,
  getAddress,
  createWalletClient,
  erc20Abi,
  formatUnits,
  http,
  parseUnits,
} from "viem";
import { polygon } from "viem/chains";

const WALLET = {
  privyWalletId: "glj065e72k5qeztdp3y4y9vh",
  signer: "0x2cF75a930C97Bd3641A9b211421BDc4341609a88",
  deposit: "0x568ecd6140196b4711f7184dcb26133c428f7e8a",
};
const TOKENS = {
  pUSD: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
  "USDC.e": "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
  USDC: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
};
const CANDIDATE = process.env.CANDIDATE_URL ?? "https://poly-test.cognidao.org";
const DATA_API = "https://data-api.polymarket.com";
const RPC = process.env.POLYGON_RPC_URL;

const need = (name) => {
  if (!process.env[name]) throw new Error(`missing env ${name}`);
  return process.env[name];
};
const publicClient = () =>
  createPublicClient({ chain: polygon, transport: http(RPC) });

async function balances(address) {
  const pc = publicClient();
  const out = { POL: formatUnits(await pc.getBalance({ address }), 18) };
  for (const [sym, token] of Object.entries(TOKENS)) {
    out[sym] = formatUnits(
      await pc.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [address],
      }),
      6
    );
  }
  return out;
}

async function status() {
  const [deposit, signer, positions, trades] = await Promise.all([
    balances(WALLET.deposit),
    balances(WALLET.signer),
    fetch(`${DATA_API}/v2/positions?user=${WALLET.deposit}`).then((r) =>
      r.json()
    ),
    fetch(`${DATA_API}/v2/trades?user=${WALLET.deposit}&limit=5`).then((r) =>
      r.json()
    ),
  ]);
  console.log(
    JSON.stringify(
      {
        wallet: WALLET,
        deposit_wallet_balances: deposit,
        signer_balances: signer,
        positions: (positions.data ?? []).map((p) => ({
          title: p.title,
          outcome: p.outcome,
          size: p.size,
          token_id: p.token_id ?? p.asset,
        })),
        last_trades: (trades.data ?? []).map((t) => ({
          side: t.side,
          size: t.size,
          price: t.price,
          title: t.title,
          timestamp: t.timestamp,
        })),
      },
      null,
      2
    )
  );
}

async function depositClient() {
  const [
    { createSecureClient, forkEnvironmentConfig, production },
    { createBuilderApiKey },
    { builderApiKey },
    { signerFrom },
    { ClobClient },
  ] = await Promise.all([
    import("@polymarket/client"),
    import("@polymarket/client/actions"),
    import("@polymarket/client/node"),
    import("@polymarket/client/viem"),
    import("@polymarket/clob-client"),
  ]);
  const privy = new PrivyClient({
    appId: need("PRIVY_USER_WALLETS_APP_ID"),
    appSecret: need("PRIVY_USER_WALLETS_APP_SECRET"),
  });
  const account = createViemAccount(privy, {
    walletId: WALLET.privyWalletId,
    address: WALLET.signer,
  });
  const walletClient = createWalletClient({
    account,
    chain: polygon,
    transport: http(RPC),
  });
  const clob = new ClobClient(
    "https://clob.polymarket.com",
    137,
    walletClient,
    undefined,
    undefined,
    undefined,
    undefined,
    true
  );
  const c = await clob.createOrDeriveApiKey();
  const credentials = { key: c.key, secret: c.secret, passphrase: c.passphrase };
  const environment = forkEnvironmentConfig(
    { name: "production", rpc: RPC },
    production
  );
  const signer = signerFrom(walletClient);
  const eoa = await createSecureClient({
    signer,
    wallet: WALLET.signer,
    credentials,
    environment,
  });
  const dep = await createSecureClient({
    signer,
    credentials,
    apiKey: builderApiKey(await createBuilderApiKey(eoa)),
    environment,
  });
  if (dep.account.wallet.toLowerCase() !== WALLET.deposit.toLowerCase()) {
    throw new Error(`deposit wallet drift: ${dep.account.wallet}`);
  }
  return dep;
}

async function withdraw(asset, amount, to) {
  const token = TOKENS[asset];
  if (!token) {
    throw new Error(`asset must be one of ${Object.keys(TOKENS).join(", ")}`);
  }
  const recipient = getAddress(to);
  const atomic = parseUnits(String(amount), 6);
  if (atomic <= 0n) throw new Error("amount must be positive");
  const dep = await depositClient();
  const handle = await dep.transferErc20({
    amount: atomic,
    recipientAddress: recipient,
    tokenAddress: token,
  });
  const outcome = await handle.wait();
  console.log(
    JSON.stringify({
      asset,
      amount,
      to: recipient,
      tx: outcome?.transactionHash ?? null,
    })
  );
}

async function busyTarget() {
  // The no-spend default (deterministic-validation): copy a wallet that already
  // trades often, in fee-free markets only, so a taker-style copy pays no fee either.
  const since = Math.floor(Date.now() / 1000) - 1800;
  const markets = await fetch(
    "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=100&order=volume24hr&ascending=false"
  ).then((r) => r.json());
  const counts = new Map();
  for (const m of markets.filter((x) => x.feesEnabled === false)) {
    const page = await fetch(
      `${DATA_API}/v2/trades?condition_id=${m.conditionId}&limit=200`
    ).then((r) => r.json());
    for (const t of page.data ?? []) {
      if (t.timestamp < since) continue;
      const row = counts.get(t.proxy_wallet) ?? { trades: 0, last: 0, markets: new Set() };
      row.trades += 1;
      row.last = Math.max(row.last, t.timestamp);
      row.markets.add(m.question);
      counts.set(t.proxy_wallet, row);
    }
  }
  const ranked = [...counts.entries()]
    .filter(([, r]) => r.trades >= 5 && r.trades <= 120)
    .sort((x, y) => y[1].trades - x[1].trades)
    .slice(0, 5)
    .map(([wallet, r]) => ({
      wallet,
      trades_30m: r.trades,
      last_s_ago: Math.floor(Date.now() / 1000) - r.last,
      markets: [...r.markets].slice(0, 3),
    }));
  console.log(JSON.stringify(ranked, null, 2));
}

const [cmd, a, b] = process.argv.slice(2);
const commands = {
  status,
  "busy-target": busyTarget,
  withdraw: () => withdraw(a, b, process.argv[5]),
};
if (!commands[cmd]) {
  console.error("usage: copy-test-wallet.mjs status|busy-target|withdraw <asset> <amount> <to>");
  process.exit(2);
}
await commands[cmd]();
