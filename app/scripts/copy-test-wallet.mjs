#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * copy_test_wallet CLI (story.5037). Each developer's own Privy server wallet with
 * a Polymarket Deposit Wallet, plus the busy-target finder for candidate placement
 * proofs. It never places orders itself. Live local orders come from the owner's wallet
 * on the top-priority dev's stack only (hub atoms polymarket-two-geo-boundaries, poly-local-dev).
 * Skill: poly-test-expert. Hub atom: copy-test-wallet.
 *
 * Config lives in YOUR gitignored .env.cogni (repo root; process env wins):
 *   COPY_TEST_WALLET_PRIVY_APP_ID / _APP_SECRET   your local Privy app (falls back to
 *                                                 PRIVY_USER_WALLETS_* in .env.local)
 *   COPY_TEST_WALLET_PRIVY_WALLET_ID              printed by `init`
 *   COPY_TEST_WALLET_SIGNER                       printed by `init`
 *   COPY_TEST_WALLET_DEPOSIT                      printed by `init`
 *   POLYGON_RPC_URL                               Polygon RPC (.env.local works)
 *
 * The human sends POL to ONE address: COPY_TEST_WALLET_SIGNER. Everything else is `fund`.
 *
 * Commands (run from the repo root: node app/scripts/copy-test-wallet.mjs <cmd>)
 *   init                              create your wallet, deploy its Deposit Wallet with
 *                                     gasless approvals, print the env lines to save
 *   fund                              keep 1 POL at the signer for gas; send the rest through
 *                                     the Polymarket bridge, where it lands as pUSD in the
 *                                     Deposit Wallet
 *   status                            balances, positions, last trades (reads only)
 *   withdraw <asset> <amount> <to>    gasless transfer out of the Deposit Wallet;
 *                                     asset pUSD | USDC.e | USDC (native POL cannot leave)
 *   busy-target                       fee-free public wallets trading most often in the
 *                                     last 30 min: the copy target for placement proofs
 */

import { existsSync, readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { resolve } from "node:path";
import { PrivyClient } from "@privy-io/node";
import { createViemAccount } from "@privy-io/node/viem";
import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  maxUint256,
  parseUnits,
} from "viem";
import { polygon } from "viem/chains";

for (const file of [".env.local", ".env.cogni"]) {
  const path = resolve(process.cwd(), file);
  if (!existsSync(path)) continue;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    const value = match?.[2].replace(/^["']|["']$/g, "");
    // Blank lines from .env.cogni.example must not mask a later or fallback value.
    if (match && value && !process.env[match[1]]) process.env[match[1]] = value;
  }
}

const TOKENS = {
  pUSD: { address: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB", decimals: 6 },
  "USDC.e": {
    address: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
    decimals: 6,
  },
  USDC: { address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6 },
};
const DATA_API = "https://data-api.polymarket.com";
const RPC = process.env.POLYGON_RPC_URL;
// busy-target needs no RPC; every chain command does. The SDK default RPC
// rejects JSON-RPC batches above 10 calls (PR #377), so never fall back to it.
if (!RPC && process.argv[2] !== "busy-target") {
  console.error("missing POLYGON_RPC_URL in .env.local or .env.cogni");
  process.exit(2);
}

const env = (name, fallback) => {
  const value = process.env[name] || (fallback && process.env[fallback]);
  if (!value) throw new Error(`missing ${name} in .env.cogni (run init first)`);
  return value;
};
const privy = () =>
  new PrivyClient({
    appId: env("COPY_TEST_WALLET_PRIVY_APP_ID", "PRIVY_USER_WALLETS_APP_ID"),
    appSecret: env(
      "COPY_TEST_WALLET_PRIVY_APP_SECRET",
      "PRIVY_USER_WALLETS_APP_SECRET"
    ),
  });
const publicClient = () =>
  createPublicClient({ chain: polygon, transport: http(RPC) });

async function balances(address) {
  const pc = publicClient();
  const out = { POL: formatUnits(await pc.getBalance({ address }), 18) };
  for (const [sym, token] of Object.entries(TOKENS)) {
    out[sym] = formatUnits(
      await pc.readContract({
        address: token.address,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [address],
      }),
      token.decimals
    );
  }
  return out;
}

/** Signed clients for the wallet: `dep` acts as the Deposit Wallet through the relayer. */
async function clients(walletId, signerAddress) {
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
  const account = createViemAccount(privy(), {
    walletId,
    address: signerAddress,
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
  // The SDK default RPC rejects JSON-RPC batches above 10 calls (PR #377).
  const environment = forkEnvironmentConfig(
    { name: "production", rpc: RPC },
    production
  );
  const signer = signerFrom(walletClient);
  const eoa = await createSecureClient({
    signer,
    wallet: signerAddress,
    credentials,
    environment,
  });
  const dep = await createSecureClient({
    signer,
    credentials,
    apiKey: builderApiKey(await createBuilderApiKey(eoa)),
    environment,
  });
  return { dep };
}

async function configuredClients() {
  const { dep } = await clients(
    env("COPY_TEST_WALLET_PRIVY_WALLET_ID"),
    env("COPY_TEST_WALLET_SIGNER")
  );
  if (
    dep.account.wallet.toLowerCase() !==
    env("COPY_TEST_WALLET_DEPOSIT").toLowerCase()
  ) {
    throw new Error(`Deposit Wallet drift: ${dep.account.wallet}`);
  }
  return { dep };
}

async function init() {
  // Reuse the configured wallet; create one only when none is set. Privy keeps an
  // idempotency key for 24 h only, so the key is not what makes this idempotent.
  const label = `${userInfo().username}@${hostname()}`;
  const existingId = process.env.COPY_TEST_WALLET_PRIVY_WALLET_ID;
  const wallet = existingId
    ? await privy().wallets().get(existingId)
    : await privy()
        .wallets()
        .create({
          chain_type: "ethereum",
          idempotency_key: `copy_test_wallet:${label}:${Date.now()}`,
        });
  if (!existingId) {
    // Save this before approvals run, so a failed setup never strands a wallet.
    console.log(`COPY_TEST_WALLET_PRIVY_WALLET_ID=${wallet.id}`);
  }
  const { dep } = await clients(wallet.id, wallet.address);
  const handle = await dep.setupTradingApprovals();
  if (handle?.wait) await handle.wait();
  // @polymarket/client 0.11 omits the legacy NegRiskAdapter that some neg-risk
  // BUYs still spend through; same repair as app/src/bootstrap/poly-trader-wallet.ts.
  const { getContractConfig } = await import("@polymarket/clob-client-v2");
  const legacyAdapter = getContractConfig(137).negRiskAdapter;
  const allowance = await publicClient().readContract({
    address: TOKENS.pUSD.address,
    abi: erc20Abi,
    functionName: "allowance",
    args: [dep.account.wallet, legacyAdapter],
  });
  if (allowance !== maxUint256) {
    const approval = await dep.approveErc20({
      amount: "max",
      spenderAddress: legacyAdapter,
      tokenAddress: TOKENS.pUSD.address,
    });
    await approval.wait();
  }
  console.log(`# copy_test_wallet for ${label}: add to your .env.cogni
COPY_TEST_WALLET_PRIVY_WALLET_ID=${wallet.id}
COPY_TEST_WALLET_SIGNER=${getAddress(wallet.address)}
COPY_TEST_WALLET_DEPOSIT=${getAddress(dep.account.wallet)}
# Fund: send POL on Polygon to COPY_TEST_WALLET_SIGNER only, then run fund.`);
}

const GAS_RESERVE_POL = 1;

async function fund() {
  const signerAddress = getAddress(env("COPY_TEST_WALLET_SIGNER"));
  // Prove COPY_TEST_WALLET_DEPOSIT is this signer's Deposit Wallet before an
  // irreversible send to its bridge address.
  const { dep } = await configuredClients();
  const deposit = getAddress(dep.account.wallet);
  const pc = publicClient();
  const balance = await pc.getBalance({ address: signerAddress });
  const reserve = parseUnits(String(GAS_RESERVE_POL), 18);
  const price = await fetch(
    "https://api.coingecko.com/api/v3/simple/price?ids=polygon-ecosystem-token&vs_currencies=usd"
  )
    .then((r) => r.json())
    .then((j) => Number(j["polygon-ecosystem-token"]?.usd));
  if (!(price > 0)) throw new Error("POL price unavailable; not sending");
  const sendable = balance > reserve ? balance - reserve : 0n;
  // The bridge minimum is $2; require $3 so price moves cannot strand a deposit.
  const usd = Number(formatUnits(sendable, 18)) * price;
  if (usd < 3) {
    console.log(
      `not sent: signer holds ${formatUnits(balance, 18)} POL (~$${(Number(formatUnits(balance, 18)) * price).toFixed(2)}); ask the human for at least $5 of POL to ${signerAddress}`
    );
    process.exitCode = 1;
    return;
  }
  const bridge = await fetch("https://bridge.polymarket.com/deposit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: deposit }),
  }).then((r) => r.json());
  const bridgeAddress = getAddress(bridge.address?.evm ?? "");
  const account = createViemAccount(privy(), {
    walletId: env("COPY_TEST_WALLET_PRIVY_WALLET_ID"),
    address: signerAddress,
  });
  const walletClient = createWalletClient({
    account,
    chain: polygon,
    transport: http(RPC),
  });
  const hash = await walletClient.sendTransaction({
    to: bridgeAddress,
    value: sendable,
  });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") process.exitCode = 1;
  console.log(
    JSON.stringify({
      sent_pol: formatUnits(sendable, 18),
      approx_usd: Number(usd.toFixed(2)),
      bridge_agent_only: bridgeAddress,
      lands_as_pusd_in: deposit,
      tx: hash,
      status: receipt.status,
      note: "the bridge credits pUSD within minutes; check with status",
    })
  );
}

async function status() {
  const deposit = getAddress(env("COPY_TEST_WALLET_DEPOSIT"));
  const [depositBalances, signerBalances, positions, trades] =
    await Promise.all([
      balances(deposit),
      balances(getAddress(env("COPY_TEST_WALLET_SIGNER"))),
      fetch(`${DATA_API}/v2/positions?user=${deposit}`).then((r) => r.json()),
      fetch(`${DATA_API}/v2/trades?user=${deposit}&limit=5`).then((r) =>
        r.json()
      ),
    ]);
  console.log(
    JSON.stringify(
      {
        deposit_wallet: deposit,
        deposit_wallet_balances: depositBalances,
        signer_balances: signerBalances,
        positions: (positions.data ?? []).map((p) => ({
          title: p.title,
          outcome: p.outcome,
          size: p.current_size ?? p.size,
        })),
        last_trades: (trades.data ?? []).map((t) => ({
          side: t.side,
          size: t.size,
          price: t.price,
          title: t.title,
        })),
      },
      null,
      2
    )
  );
}

async function withdraw(asset, amount, to) {
  if (asset === "POL") {
    // Verified 2026-12-10: the relayer allowlists call targets, so it refuses native
    // POL to any address and WPOL.deposit() ("calls to X are not allowed").
    throw new Error(
      "native POL cannot leave a Deposit Wallet; fund only by sending POL to COPY_TEST_WALLET_SIGNER, then run fund"
    );
  }
  const token = TOKENS[asset];
  if (!token) {
    throw new Error(`asset must be one of ${Object.keys(TOKENS).join(", ")}`);
  }
  const recipient = getAddress(to);
  const atomic = parseUnits(String(amount), token.decimals);
  if (atomic <= 0n) throw new Error("amount must be positive");
  const { dep } = await configuredClients();
  const handle = await dep.transferErc20({
    amount: atomic,
    recipientAddress: recipient,
    tokenAddress: token.address,
  });
  const txHash = (await handle.wait())?.transactionHash ?? null;
  console.log(JSON.stringify({ asset, amount, to: recipient, tx: txHash }));
}

async function busyTarget() {
  // Placement proofs copy a wallet that already trades often, in fee-free markets,
  // so a copy costs no taker fee even before maker-only placement.
  const since = Math.floor(Date.now() / 1000) - 1800;
  const markets = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const page = await fetch(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=100&offset=${offset}&order=volume24hr&ascending=false`
    );
    if (!page.ok) break;
    markets.push(...(await page.json()));
  }
  const counts = new Map();
  for (const m of markets.filter((x) => x.feesEnabled === false)) {
    const res = await fetch(
      `${DATA_API}/v2/trades?condition_id=${m.conditionId}&limit=200`
    );
    if (!res.ok) continue;
    const page = await res.json();
    for (const t of page.data ?? []) {
      if (t.timestamp < since) continue;
      const row = counts.get(t.proxy_wallet) ?? {
        trades: 0,
        last: 0,
        markets: new Set(),
      };
      row.trades += 1;
      row.last = Math.max(row.last, t.timestamp);
      row.markets.add(m.question);
      counts.set(t.proxy_wallet, row);
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const ranked = [...counts.entries()]
    .filter(([, r]) => r.trades >= 5 && r.trades <= 120)
    .sort((x, y) => y[1].trades - x[1].trades)
    .slice(0, 5)
    .map(([wallet, r]) => ({
      wallet,
      trades_30m: r.trades,
      last_s_ago: now - r.last,
      markets: [...r.markets].slice(0, 3),
    }));
  console.log(JSON.stringify(ranked, null, 2));
  if (ranked.length === 0) process.exitCode = 1;
}

const [cmd, a, b, c] = process.argv.slice(2);
const commands = {
  init,
  fund,
  status,
  withdraw: () => withdraw(a, b, c),
  "busy-target": busyTarget,
};
if (!commands[cmd]) {
  console.error(
    "usage: copy-test-wallet.mjs init|fund|status|withdraw <asset> <amount> <to>|busy-target"
  );
  process.exit(2);
}
await commands[cmd]();
