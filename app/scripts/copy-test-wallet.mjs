#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * copy_test_wallet CLI (story.5037). The agent-run Polymarket wallet that the
 * candidate-a flagship copy-targets. Skill: poly-test-expert. Atom: copy-test-wallet.
 *
 * Run from the repo root with the local Privy app env loaded:
 *   set -a; source .env.local; set +a
 *   node app/scripts/copy-test-wallet.mjs <command>
 *
 * Commands
 *   status              addresses, balances, positions, last trades (reads only)
 *   setup               idempotent: deploy Deposit Wallet + gasless trading approvals
 *   fund-address        Polymarket bridge address: any Polygon USDC/USDC.e/POL sent there lands as pUSD
 *   pick                one liquid, fee-free, open market token with an ask under 0.9
 *   busy-target         public wallets trading most often in the last 30 min (no-spend target source)
 *   buy <token> [usd]   FOK BUY (default $1) through candidate-a (the CLOB geoblocks this machine)
 *   sell <token> <sh>   FOK SELL of <sh> shares through candidate-a
 *   withdraw <asset> <amount> <to>   gasless ERC-20 transfer out of the Deposit Wallet
 *                       (asset pUSD | USDC.e | USDC). Runs locally: a relayer
 *                       transaction, not a CLOB order, so the geoblock does not apply.
 *
 * buy/sell need COGNI_NODE_API_KEY_CANDIDATE (from .env.cogni). This script never
 * posts an order itself: orders come from the candidate-a workload.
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
  maxUint256,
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

async function setup() {
  const dep = await depositClient();
  const handle = await dep.setupTradingApprovals();
  if (handle?.wait) await handle.wait();
  // @polymarket/client 0.11 omits the legacy NegRiskAdapter that some neg-risk
  // BUYs still spend through; same repair as app/src/bootstrap/poly-trader-wallet.ts.
  const { getContractConfig } = await import("@polymarket/clob-client-v2");
  const legacyAdapter = getContractConfig(137).negRiskAdapter;
  const allowance = await publicClient().readContract({
    address: TOKENS.pUSD,
    abi: erc20Abi,
    functionName: "allowance",
    args: [WALLET.deposit, legacyAdapter],
  });
  if (allowance !== maxUint256) {
    const approval = await dep.approveErc20({
      amount: "max",
      spenderAddress: legacyAdapter,
      tokenAddress: TOKENS.pUSD,
    });
    await approval.wait();
  }
  console.log(`setup ok: ${WALLET.deposit} approvals verified`);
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

async function fundAddress() {
  const res = await fetch("https://bridge.polymarket.com/deposit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: WALLET.deposit }),
  });
  const body = await res.json();
  console.log(
    JSON.stringify(
      {
        send_polygon_usdc_or_pol_to: body.address?.evm,
        lands_as_pusd_in: WALLET.deposit,
        or_send_pusd_or_usdce_directly_to: WALLET.deposit,
        bridge_minimum_usd: 2,
      },
      null,
      2
    )
  );
}

async function pick() {
  for (let offset = 0; offset < 500; offset += 100) {
    const markets = await fetch(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=100&offset=${offset}&order=volume24hr&ascending=false`
    ).then((r) => r.json());
    for (const m of markets) {
      // Gamma's feesEnabled=false marks the fee-free markets (geopolitics, most politics).
      if (!m.enableOrderBook || !m.clobTokenIds || m.feesEnabled !== false) continue;
      for (const token of JSON.parse(m.clobTokenIds)) {
        const book = await fetch(
          `https://clob.polymarket.com/book?token_id=${token}`
        ).then((r) => r.json());
        const best = (book.asks ?? [])
          .map((x) => ({ price: Number(x.price), size: Number(x.size) }))
          .reduce((min, x) => (x.price < min.price ? x : min), {
            price: 2,
            size: 0,
          });
        if (best.price >= 0.1 && best.price <= 0.9 && best.price * best.size >= 5) {
          console.log(
            JSON.stringify({
              question: m.question,
              token_id: token,
              best_ask: best.price,
              ask_usd: Number((best.price * best.size).toFixed(2)),
            })
          );
          return;
        }
      }
    }
  }
  throw new Error("no fee-free market with a usable ask found");
}

async function busyTarget() {
  // The no-spend default (deterministic-validation): copy a wallet that already
  // trades every minute or two. The flagship's copy is a post-only maker order,
  // so the market's taker fee does not apply to it.
  const since = Math.floor(Date.now() / 1000) - 1800;
  const markets = await fetch(
    "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=50&order=volume24hr&ascending=false"
  ).then((r) => r.json());
  const counts = new Map();
  for (const m of markets) {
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
    .filter(([, r]) => r.trades >= 10 && r.trades <= 120)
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

async function order(body) {
  const res = await fetch(`${CANDIDATE}/api/v1/poly/copy-test-wallet/orders`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${need("COGNI_NODE_API_KEY_CANDIDATE")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  console.log(res.status, await res.text());
  if (!res.ok) process.exitCode = 1;
}

async function bestAsk(token) {
  const book = await fetch(
    `https://clob.polymarket.com/book?token_id=${token}`
  ).then((r) => r.json());
  return Math.min(...(book.asks ?? []).map((a) => Number(a.price)));
}

const [cmd, a, b] = process.argv.slice(2);
const commands = {
  status,
  setup,
  "fund-address": fundAddress,
  pick,
  "busy-target": busyTarget,
  buy: async () => {
    const ask = await bestAsk(a);
    // Two ticks of slippage room above the best ask, capped below 1.
    const maxPrice = Math.min(0.99, Number((ask + 0.02).toFixed(2)));
    await order({ side: "BUY", token_id: a, usdc: Number(b ?? 1), max_price: maxPrice });
  },
  withdraw: () => withdraw(a, b, process.argv[5]),
  sell: () =>
    order({ side: "SELL", token_id: a, shares: Number(b), min_price: 0.01 }),
};
if (!commands[cmd]) {
  console.error("usage: copy-test-wallet.mjs status|setup|fund-address|pick|busy-target|buy <token> [usd]|sell <token> <shares>|withdraw <asset> <amount> <to>");
  process.exit(2);
}
await commands[cmd]();
