// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/wallet/privy-poly-trader-wallet.adapter`
 * Purpose: Privy-backed PolyTraderWalletPort implementation. Manages per-tenant
 *   Polymarket trading wallets by delegating custody to a DEDICATED user-wallets
 *   Privy app (SEPARATE_PRIVY_APP) — never the operator-wallet system app.
 * Scope: `provisionWithGrant` (atomic wallet + default-grant write under an
 *   advisory-lock, idempotent across retries), `resolve`, `getAddress`,
 *   `getBalances` (DB address + optional Polygon RPC via `POLYGON_RPC_URL`
 *   for USDC.e + pUSD + POL display; reads go through one shared
 *   PublicClient with a bounded per-attempt timeout — see
 *   `BALANCE_RPC_TIMEOUT_MS` — and degrade to null legs + a `polygon_rpc:`
 *   error on failure, task.5010), `authorizeIntent` (trading-
 *   readiness + scope + cap + active-grant checks; mints the branded
 *   `AuthorizedSigningContext`), `withdraw` (typed USDC.e / pUSD unwrap / POL
 *   withdrawals), `ensureTradingApprovals` (idempotent 6-step
 *   Polymarket onboarding: 3× USDC.e `approve` + 3× CTF `setApprovalForAll`
 *   signed by Privy HSM; stamps the `trading_approvals_ready_at` readiness
 *   column on success).
 *   `rotateClobCreds` remains stubbed until the CLOB-rotation item lands.
 * Invariants:
 *   - SEPARATE_PRIVY_APP: constructor takes a PrivyClient built from
 *     PRIVY_USER_WALLETS_* env. The operator-wallet triple is never read here.
 *   - TENANT_SCOPED: every method takes or derives `billingAccountId`.
 *   - KEY_NEVER_IN_APP: raw *EOA private keys* are never held in app memory —
 *     Privy HSM owns signing material. The Privy-app *authorization private key*
 *     (`privySigningKey`) is required in process to authenticate signing calls
 *     to Privy; this is a different key with a different threat model (losing
 *     it locks the app out of its own user-wallets app, it does not leak user
 *     EOAs). Do not confuse the two.
 *   - FAIL_CLOSED_ON_RESOLVE: returns null on any error.
 *   - TENANT_DEFENSE_IN_DEPTH: post-SELECT equality check on billing_account_id.
 *   - CREDS_ENCRYPTED_AT_REST: clobApiKeyCiphertext is AEAD(aes-256-gcm) with
 *     AAD bound to (billing_account_id, connection_id, provider).
 *   - PROVISION_IS_IDEMPOTENT: pg_advisory_xact_lock on hashtext(billing_account_id)
 *     serializes concurrent attempts; a deterministic `idempotencyKey` passed
 *     to Privy `wallets().create` makes retries converge on the same backend
 *     wallet so crash-mid-provision cannot create orphans (see PROVISION_NO_ORPHAN).
 *   - PROVISION_NO_ORPHAN: idempotency key formula
 *     `poly-wallet:${billing_account_id}:${generation}` where
 *     `generation = count(all rows for tenant) + 1` (includes revoked rows,
 *     so monotonic across revoke cycles). Retries converge; a new provision
 *     after revoke gets a fresh wallet by incrementing generation.
 *   - AUTHORIZED_SIGNING_ONLY: `authorizeIntent` is the ONLY producer of the
 *     branded `AuthorizedSigningContext`. `PolymarketClobAdapter.placeOrder`
 *     requires the brand — no cap/scope check can be bypassed by constructing
 *     a context elsewhere.
 *   `rotateClobCreds` deletes the current Polymarket L2 API key, creates a
 *   fresh one for the same tenant wallet, and updates only the encrypted
 *   credential envelope.
 *   `withdraw` is intentionally typed and limited to pinned Polygon assets.
 *   - APPROVALS_BEFORE_PLACE: `authorizeIntent` reads
 *     `trading_approvals_ready_at` AFTER the active-grant check and fails
 *     closed with `trading_not_ready` when null. Prevents silent CLOB
 *     empty-rejects on freshly-funded wallets that haven't run the 6
 *     Polymarket on-chain approvals yet. The stamp is only written by
 *     `ensureTradingApprovals` after every target reaches MaxUint256 /
 *     approved on-chain, verified at the submission block.
 *   - APPROVAL_TARGETS_PINNED: the 3 USDC.e spenders + 3 CTF operators are
 *     Polymarket mainnet addresses HARDCODED in this module. No env, no
 *     user input. Matches `scripts/experiments/approve-polymarket-allowances.ts`.
 * Side-effects: IO (Privy API, DB reads/writes, AEAD crypto).
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md,
 *        https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md
 * @internal
 */

import type { Database } from "@cogni/db-client";
import {
  type AeadAAD,
  aeadDecrypt,
  aeadEncrypt,
} from "@cogni/node-shared/crypto/aead";
import {
  polyCopyTradeFills,
  polyWalletConnections,
  polyWalletGrants,
} from "@cogni/poly-db-schema";
import type {
  AuthorizationFailure,
  AuthorizedSigningContext,
  AuthorizeIntentResult,
  CustodialConsent,
  EnableTradingPreflightError,
  OrderIntentSummary,
  PolyClobApiKeyCreds,
  PolyTraderSigningContext,
  PolyTraderWalletPort,
  PolyWalletDeliveredAsset,
  PolyWalletWithdrawalAsset,
  PolyWalletWithdrawalInput,
  PolyWalletWithdrawalResult,
  TradingApprovalStep,
  TradingApprovalsState,
  WrapIdleUsdcEResult,
} from "@cogni/poly-wallet";
import { getContractConfig as clobV2GetContractConfig } from "@polymarket/clob-client-v2";
import type { AuthorizationContext, PrivyClient } from "@privy-io/node";
import { createViemAccount } from "@privy-io/node/viem";
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  sql,
} from "drizzle-orm";
import type { Logger } from "pino";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  formatUnits,
  getAddress,
  type Hex,
  http,
  type LocalAccount,
  maxUint256,
  type PublicClient,
  parseAbi,
  type WalletClient,
} from "viem";
import { polygon } from "viem/chains";
import { EVENT_NAMES } from "@/shared/observability/events";
import { recordPlacementStage } from "@/shared/observability/placement-stage";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

/** Provider identifier pinned into the AEAD AAD envelope. */
const CREDENTIAL_PROVIDER = "polymarket_clob";

/** USDC.e on Polygon mainnet — Polymarket's quote token. Pinned here so the */
/* adapter never has to guess which stable it's reading. */
const USDC_E_POLYGON = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174" as Address;
/**
 * Native Polygon USDC (bug.5117). Pinned, withdraw-only: the CollateralOnramp
 * pauses it, so it never wraps (poly-collateral-pusd-wrap § Native USDC).
 */
const NATIVE_USDC_POLYGON =
  "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" as Address;
/** ERC-20 withdrawal assets and their pinned tokens; no env or caller override. */
const ERC20_WITHDRAWAL_TOKENS = {
  usdc_e: USDC_E_POLYGON,
  usdc: NATIVE_USDC_POLYGON,
} as const satisfies Record<string, Address>;
type Erc20WithdrawalAsset = keyof typeof ERC20_WITHDRAWAL_TOKENS;
const USDC_DECIMALS = 6;

/**
 * Per-attempt HTTP timeout for the dashboard balance reads (task.5010).
 * With `retryCount: 1` the worst case is ~2 attempts × 3s — a slow Polygon
 * RPC degrades the read to null legs + a `polygon_rpc:` error instead of
 * hanging the overview route's first paint.
 */
const BALANCE_RPC_TIMEOUT_MS = 3_000;
const POL_DECIMALS = 18;
const ERC20_BALANCEOF_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
]);

const POLYMARKET_CONTRACTS = clobV2GetContractConfig(polygon.id);
const CTF_POLYGON = POLYMARKET_CONTRACTS.conditionalTokens as Address;
const EXCHANGE_POLYMARKET = POLYMARKET_CONTRACTS.exchangeV2 as Address;
const NEG_RISK_EXCHANGE_POLYMARKET =
  POLYMARKET_CONTRACTS.negRiskExchangeV2 as Address;
const NEG_RISK_ADAPTER_POLYMARKET =
  POLYMARKET_CONTRACTS.negRiskAdapter as Address;
const PUSD_POLYGON = POLYMARKET_CONTRACTS.collateral as Address;
const COLLATERAL_ONRAMP_POLYGON =
  "0x93070a847efEf7F70739046A929D47a521F5B8ee" as Address;
const COLLATERAL_OFFRAMP_POLYGON =
  "0x2957922Eb93258b93368531d39fAcCA3B4dC5854" as Address;

const USDC_E_ONRAMP_SPENDER = {
  label: "USDC.e → Onramp",
  address: COLLATERAL_ONRAMP_POLYGON,
} as const satisfies { label: string; address: Address };

const USDC_E_SPENDERS: readonly { label: string; address: Address }[] = [
  USDC_E_ONRAMP_SPENDER,
];

const PUSD_SPENDERS: readonly { label: string; address: Address }[] = [
  { label: "pUSD → Exchange (V2)", address: EXCHANGE_POLYMARKET },
  {
    label: "pUSD → Neg-Risk Exchange (V2)",
    address: NEG_RISK_EXCHANGE_POLYMARKET,
  },
  { label: "pUSD → Neg-Risk Adapter", address: NEG_RISK_ADAPTER_POLYMARKET },
];

const PUSD_ALLOWANCE_STATE_KIND = "polymarket_pusd_buy_allowances_v1";

export interface VerifiedPusdAllowanceStateV1 {
  readonly kind: typeof PUSD_ALLOWANCE_STATE_KIND;
  readonly chainId: typeof polygon.id;
  readonly funderAddress: Address;
  readonly tokenAddress: Address;
  readonly verifiedAt: string;
  readonly spenders: readonly {
    readonly address: Address;
    readonly allowanceAtomic: string;
  }[];
}

function buildVerifiedPusdAllowanceState(
  funderAddress: Address,
  allowances: readonly bigint[],
  verifiedAt = new Date()
): VerifiedPusdAllowanceStateV1 {
  return {
    kind: PUSD_ALLOWANCE_STATE_KIND,
    chainId: polygon.id,
    funderAddress,
    tokenAddress: PUSD_POLYGON,
    verifiedAt: verifiedAt.toISOString(),
    spenders: PUSD_SPENDERS.map((spender, index) => ({
      address: spender.address,
      allowanceAtomic: (allowances[index] ?? 0n).toString(),
    })),
  };
}

export function isVerifiedPusdAllowanceState(
  value: unknown,
  funderAddress: Address
): value is VerifiedPusdAllowanceStateV1 {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<VerifiedPusdAllowanceStateV1>;
  if (
    candidate.kind !== PUSD_ALLOWANCE_STATE_KIND ||
    candidate.chainId !== polygon.id ||
    typeof candidate.funderAddress !== "string" ||
    candidate.funderAddress.toLowerCase() !== funderAddress.toLowerCase() ||
    typeof candidate.tokenAddress !== "string" ||
    candidate.tokenAddress.toLowerCase() !== PUSD_POLYGON.toLowerCase() ||
    !Array.isArray(candidate.spenders)
  ) {
    return false;
  }
  return PUSD_SPENDERS.every((required) => {
    const observed = candidate.spenders?.find(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.address === "string" &&
        entry.address.toLowerCase() === required.address.toLowerCase()
    );
    return (
      typeof observed?.allowanceAtomic === "string" &&
      observed.allowanceAtomic === maxUint256.toString()
    );
  });
}

const CTF_OPERATORS: readonly { label: string; address: Address }[] = [
  { label: "CTF → Exchange (V2)", address: EXCHANGE_POLYMARKET },
  {
    label: "CTF → Neg-Risk Exchange (V2)",
    address: NEG_RISK_EXCHANGE_POLYMARKET,
  },
  { label: "CTF → Neg-Risk Adapter", address: NEG_RISK_ADAPTER_POLYMARKET },
];

const COLLATERAL_ONRAMP_WRAP_ABI = parseAbi([
  "function wrap(address asset, address to, uint256 amount)",
]);
const COLLATERAL_OFFRAMP_UNWRAP_ABI = parseAbi([
  "function unwrap(address asset, address to, uint256 amount)",
]);

const CTF_SET_APPROVAL_ABI = parseAbi([
  "function isApprovedForAll(address account, address operator) view returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
]);

/**
 * SINGLE_TRADING_ADDRESS_RESOLUTION — the one place that turns a
 * `poly_wallet_connections` row into the address Polymarket holds positions
 * at. `funder_address` is the V2 deterministic trading wallet; `address` is
 * the Privy signer EOA, which only signs. Rows minted before the V2 split
 * (migration 0066, 2026-09-28) have a null `funder_address` and a signer that
 * WAS the funder, which is the only reason this coalesce exists — backfilling
 * the column and making it `NOT NULL` deletes it.
 *
 * Every consumer — `getAddress`, `listActiveTradingAddresses` — goes through
 * here. Re-deriving it anywhere else is how the observer and the executor
 * drifted onto two different wallets.
 *
 * Amendment 2: the trading identity is `funder_address` ALONE. Migration 0066
 * added the column nullable with no backfill, so a null funder marks a pre-V2
 * row — an era when the Privy signer traded directly and so WAS the funder.
 * Polymarket no longer honours that EOA-direct path, so such a row has no
 * usable identity until it is migrated to a V2 deposit wallet. The old
 * `?? row.address` fallback pointed the observer and the executor at a wallet
 * that cannot trade and reported it as if it could. Null here means
 * unprovisioned; every caller fails closed and says so.
 */
function resolveTradingAddress(row: {
  address: string;
  funderAddress: string | null;
}): `0x${string}` | null {
  return row.funderAddress ? getAddress(row.funderAddress) : null;
}

/**
 * One event for every fail-closed identity decision, so the live population of
 * unprovisioned connections is countable from logs on the first flight. This is
 * the number no local query can produce.
 */
const UNPROVISIONED_EVENT = "poly.wallet.identity_unprovisioned";

/**
 * Minimum POL balance required before we start submitting approval txs.
 * Empirically each tx is ~35k gas @ ~30 gwei ≈ 0.001 POL; 6 txs + headroom
 * for gas-price spikes ≈ 0.02 POL. We gate on 0.02 to keep the UX error
 * ("insufficient gas") fast and loud instead of letting a mid-sequence tx
 * fail and leave the wallet half-approved.
 */
const ENABLE_TRADING_MIN_POL = 0.02;

/**
 * Default scopes auto-issued alongside every new wallet. BUY + SELL so the
 * mirror pipeline's closePosition path can execute from day one. Today this
 * is an app-issued default for the tenant's active connection; user-managed
 * downscoping and delegated actor grants are future product work.
 */
/**
 * The `kind` value for a real Privy-custodied wallet (migration 0082).
 */
const LIVE_KIND = "privy_live";

/**
 * LIVE_ROWS_ONLY. Every path in this adapter speaks to Privy custody, AEAD
 * CLOB credentials, or on-chain approvals — none of which a `kind = 'paper'`
 * row has. Since 0082 a tenant may hold an active live row AND an active paper
 * row at the same time, and the per-tenant reads below are `.limit(1)` with no
 * ORDER BY, so without this predicate they would pick a row arbitrarily. Two
 * concrete failures it prevents:
 *
 *   * `decryptCreds(row.clobApiKeyCiphertext)` and
 *     `createViemAccount({ walletId: row.privyWalletId })` would receive NULL
 *     and throw, turning "this tenant also has a paper account" into a hard
 *     failure of the live signing path.
 *   * `authorizeIntent` would read `trading_approvals_ready_at` off whichever
 *     row it happened to get. A paper row has that stamped at creation (it
 *     needs no on-chain approvals), so a LIVE order could clear the
 *     APPROVALS_BEFORE_PLACE gate on a paper row's readiness.
 *
 * Paper placements do NOT route through this adapter; they get their own venue.
 */
function liveRow() {
  return eq(polyWalletConnections.kind, LIVE_KIND);
}

/**
 * Narrow `privy_wallet_id` for a row that is already known to be live.
 *
 * Since 0082 the column is nullable in the type system because paper rows
 * share the table, but the `live_requires_custody` CHECK plus the `liveRow()`
 * filter on every query in this adapter make NULL unreachable here. Throwing
 * rather than widening the Privy call signatures keeps that loud: a NULL at
 * this point means the CHECK was dropped or a query lost its kind filter, and
 * silently passing `null` into the Privy SDK would surface as an opaque
 * upstream error instead of the invariant breach it actually is.
 */
function requirePrivyWalletId(row: {
  id: string;
  privyWalletId: string | null;
}): string {
  if (row.privyWalletId === null) {
    throw new Error(
      `poly_wallet_connections ${row.id} is kind=privy_live with a NULL privy_wallet_id — LIVE_ROW_CUSTODY_COMPLETE violated`
    );
  }
  return row.privyWalletId;
}

const DEFAULT_GRANT_SCOPES = ["poly:trade:buy", "poly:trade:sell"] as const;

/**
 * Fills-per-hour rate limit baked into every default grant. Not surfaced in
 * the consent UI (the plan intentionally narrows the slider set to per-order
 * + daily USDC only, per `.cursor/plans/poly-per-tenant-trade-execution_92073c70.plan.md`).
 * Kept high for dev / stress testing; existing tenant rows keep their stored cap.
 */
const DEFAULT_GRANT_HOURLY_FILLS_CAP = 10_000;

/**
 * Fill statuses that commit (or already committed) USDC to the exchange. Used
 * by the authorize-intent daily / hourly cap windows so two concurrent pending
 * orders cannot race past the cap (the canonical bug that "count only filled"
 * exhibits). `canceled` + `error` are excluded — no USDC attached.
 */
const IN_FLIGHT_FILL_STATUSES = [
  "pending",
  "open",
  "filled",
  "partial",
] as const;

/**
 * Grant caps the consent UI collects. The HTTP contract validates bounds
 * (per-order 0.50..20, daily 2..200) before the route hands them here; the
 * DB CHECK enforces `daily >= per_order` as a backstop.
 */
export interface DefaultGrantInput {
  readonly perOrderUsdcCap: number;
  readonly dailyUsdcCap: number;
}

export interface PreparedPolyDepositWallet {
  readonly funderAddress: `0x${string}`;
  readonly allowanceState: VerifiedPusdAllowanceStateV1 | null;
}

export type PreparePolyDepositWallet = (
  signer: LocalAccount,
  clobCreds: PolyClobApiKeyCreds,
  options: {
    readonly transferExistingPusd: boolean;
    readonly setupTradingApprovals: boolean;
  }
) => Promise<PreparedPolyDepositWallet>;

export type TransferPolyDepositWalletToken = (
  signer: LocalAccount,
  clobCreds: PolyClobApiKeyCreds,
  input: {
    readonly expectedFunderAddress: `0x${string}`;
    readonly tokenAddress: Address;
    readonly recipientAddress: Address;
    readonly amount: bigint;
  }
) => Promise<Hex>;

export type TransferPolyDepositWalletNative = (
  signer: LocalAccount,
  clobCreds: PolyClobApiKeyCreds,
  input: {
    readonly expectedFunderAddress: `0x${string}`;
    readonly recipientAddress: Address;
    readonly amount: bigint;
  }
) => Promise<Hex>;

export type WrapPolyDepositWalletUsdcE = (
  signer: LocalAccount,
  clobCreds: PolyClobApiKeyCreds,
  input: {
    readonly expectedFunderAddress: `0x${string}`;
    readonly amount: bigint;
  }
) => Promise<Hex>;

export type UnwrapPolyDepositWalletPusd = (
  signer: LocalAccount,
  clobCreds: PolyClobApiKeyCreds,
  input: {
    readonly expectedFunderAddress: `0x${string}`;
    readonly recipientAddress: Address;
    readonly amount: bigint;
  }
) => Promise<Hex>;

/**
 * Drizzle's transaction handle is structurally the same as `Database` for
 * the CRUD surface we use (select / insert / update / execute) but omits
 * the postgres.js `$client` pool accessor. `Omit` the optional piece so
 * `provisionInsideTx` accepts both a top-level `Database` call and a
 * `.transaction((tx) => …)` handle.
 */
type TxOrDb = Omit<Database, "$client" | "transaction">;

type ResolveSigningContextFailureReason =
  | "no_connection"
  | "tenant_mismatch"
  | "clob_creds_invalid"
  | "wallet_account_unavailable"
  /** Amendment 2: the row has no `funder_address`, so there is no identity to sign as. */
  | "funder_unprovisioned"
  | "backend_unreachable";

type ResolveSigningContextResult =
  | { ok: true; context: PolyTraderSigningContext }
  | {
      ok: false;
      reason: ResolveSigningContextFailureReason;
      connectionId?: string;
      /**
       * Which step of credential decryption failed, when `reason` is
       * `clob_creds_invalid`. Three unrelated faults collapse into that one
       * code and each needs a DIFFERENT remedy, so the code alone is not
       * actionable — see `ClobCredsDecryptStage`.
       */
      detail?: string;
    };

/**
 * DECRYPT_FAILURE_IS_NOT_ONE_FAULT (bug.5304) — `clob_creds_invalid` is
 * reachable three ways, and the operator cannot pick a remedy without knowing
 * which:
 *
 * - `aead_decrypt`: wrong encryption key, rotated key, altered AAD
 *   (billing_account_id / connection_id / provider), or tampered ciphertext.
 *   Remedy: restore/rotate the key, or re-encrypt the row.
 * - `json_parse`: decrypted, but the plaintext is not JSON. Remedy: re-provision
 *   the connection; the stored blob is wrong, not the key.
 * - `missing_fields`: decrypted and parsed, but a required CLOB field is absent.
 *   Remedy: re-derive CLOB creds for the wallet.
 */
type ClobCredsDecryptStage = "aead_decrypt" | "json_parse" | "missing_fields";

/**
 * Amendment 2: raised where a trading identity is REQUIRED and the connection has
 * no `funder_address`. Callers that previously received the Privy signer EOA now
 * get a loud, typed failure instead of a confidently wrong wallet.
 */
export class PolyTraderWalletUnprovisionedError extends Error {
  readonly connectionId: string;
  constructor(connectionId: string) {
    super(
      `poly wallet connection ${connectionId} has no funder_address; its deposit wallet was never provisioned`
    );
    this.name = "PolyTraderWalletUnprovisionedError";
    this.connectionId = connectionId;
  }
}

class ClobCredsDecryptError extends Error {
  readonly stage: ClobCredsDecryptStage;
  /** Sanitized, NEVER derived from plaintext — see `describe`. */
  readonly detail: string;
  constructor(stage: ClobCredsDecryptStage, detail: string) {
    super(`CLOB creds decrypt failed at ${stage}: ${detail}`);
    this.name = "ClobCredsDecryptError";
    this.stage = stage;
    this.detail = detail;
  }
  static describe(err: unknown): string {
    if (err instanceof ClobCredsDecryptError) {
      return `${err.stage}: ${err.detail}`;
    }
    return "unknown_error";
  }
}

export interface PrivyPolyTraderWalletAdapterConfig {
  /**
   * Privy client bound to the USER-WALLETS app. MUST be constructed from
   * PRIVY_USER_WALLETS_APP_ID / _APP_SECRET — never the operator-wallet app.
   * Construction happens in the caller (bootstrap/container) so the adapter
   * stays env-free.
   */
  privyClient: PrivyClient;
  /** Signing key for the user-wallets Privy app (authorization_private_keys). */
  privySigningKey: string;
  /** BYPASSRLS service DB handle — this adapter does cross-tenant reads. */
  serviceDb: Database;
  /**
   * bug.5129 — pool for `authorizeIntent`'s single statement (the trading hot-path
   * pool). Absent = `serviceDb`, identical to before.
   */
  hotPathDb?: Database;
  /** AEAD envelope key + ring id, 32 bytes for AES-256-GCM. */
  encryptionKey: Buffer;
  encryptionKeyId: string;
  /**
   * Factory that derives Polymarket CLOB L2 creds for a given signer.
   * Injected so this package never imports @polymarket/clob-client directly.
   *
   * v0 placeholder: bootstrap may pass a stub that returns synthetic creds
   * (for plumbing verification on candidate-a). Real derivation swaps in
   * under a follow-up commit that wires @polymarket/clob-client.
   */
  clobCredsFactory: (signer: LocalAccount) => Promise<PolyClobApiKeyCreds>;
  /** Factory that deletes the active CLOB L2 API key and returns fresh creds. */
  clobCredsRotator?: (
    signer: LocalAccount,
    currentCreds: PolyClobApiKeyCreds
  ) => Promise<PolyClobApiKeyCreds>;
  /**
   * Official Polymarket V2 Deposit Wallet bootstrap. Production injects this;
   * tests may omit it to exercise the legacy direct-EOA mechanics in isolation.
   */
  prepareDepositWallet?: PreparePolyDepositWallet;
  /** Gasless ERC-20 transfer from an official V2 Deposit Wallet. */
  transferDepositWalletToken?: TransferPolyDepositWalletToken;
  /** Gasless native POL transfer from an official V2 Deposit Wallet. */
  transferDepositWalletNative?: TransferPolyDepositWalletNative;
  /** Gasless USDC.e → pUSD wrap from an official V2 Deposit Wallet. */
  wrapDepositWalletUsdcE?: WrapPolyDepositWalletUsdcE;
  /** Gasless pUSD → USDC.e withdrawal from an official V2 Deposit Wallet. */
  unwrapDepositWalletPusd?: UnwrapPolyDepositWalletPusd;
  /**
   * Polygon RPC URL used by `getBalances`. Optional: when absent, `getBalances`
   * returns the address with `null` USDC.e/POL and an RPC-unconfigured error
   * instead of failing hard — keeps the Money page legible on pods that
   * haven't wired Polygon RPC yet.
   */
  polygonRpcUrl?: string | undefined;
  logger: Logger;
}

export class PrivyPolyTraderWalletAdapter implements PolyTraderWalletPort {
  private readonly privyClient: PrivyClient;
  private readonly authorizationContext: AuthorizationContext;
  private readonly serviceDb: Database;
  private readonly hotPathDb: Database;
  private readonly encryptionKey: Buffer;
  private readonly encryptionKeyId: string;
  private readonly clobCredsFactory: (
    signer: LocalAccount
  ) => Promise<PolyClobApiKeyCreds>;
  private readonly clobCredsRotator: (
    signer: LocalAccount,
    currentCreds: PolyClobApiKeyCreds
  ) => Promise<PolyClobApiKeyCreds>;
  private readonly prepareDepositWallet: PreparePolyDepositWallet | undefined;
  private readonly transferDepositWalletToken:
    | TransferPolyDepositWalletToken
    | undefined;
  private readonly transferDepositWalletNative:
    | TransferPolyDepositWalletNative
    | undefined;
  private readonly wrapDepositWalletUsdcE:
    | WrapPolyDepositWalletUsdcE
    | undefined;
  private readonly unwrapDepositWalletPusd:
    | UnwrapPolyDepositWalletPusd
    | undefined;
  private readonly polygonRpcUrl: string | undefined;
  private readonly log: Logger;

  constructor(config: PrivyPolyTraderWalletAdapterConfig) {
    this.privyClient = config.privyClient;
    this.authorizationContext = {
      authorization_private_keys: [config.privySigningKey],
    };
    this.serviceDb = config.serviceDb;
    this.hotPathDb = config.hotPathDb ?? config.serviceDb;
    this.encryptionKey = config.encryptionKey;
    this.encryptionKeyId = config.encryptionKeyId;
    this.clobCredsFactory = config.clobCredsFactory;
    this.clobCredsRotator =
      config.clobCredsRotator ??
      (async () => {
        throw new Error("PrivyPolyTraderWalletAdapter: CLOB rotator missing");
      });
    this.prepareDepositWallet = config.prepareDepositWallet;
    this.transferDepositWalletToken = config.transferDepositWalletToken;
    this.transferDepositWalletNative = config.transferDepositWalletNative;
    this.wrapDepositWalletUsdcE = config.wrapDepositWalletUsdcE;
    this.unwrapDepositWalletPusd = config.unwrapDepositWalletPusd;
    this.polygonRpcUrl = config.polygonRpcUrl;
    this.log = config.logger.child({
      component: "PrivyPolyTraderWalletAdapter",
    });
  }

  async resolve(
    billingAccountId: string
  ): Promise<PolyTraderSigningContext | null> {
    const result = await this.resolveSigningContext(billingAccountId);
    if (result.ok) return result.context;
    this.logResolveFailure(billingAccountId, result);
    return null;
  }

  private async resolveSigningContext(
    billingAccountId: string
  ): Promise<ResolveSigningContextResult> {
    let rows: (typeof polyWalletConnections.$inferSelect)[];
    try {
      rows = await this.serviceDb
        .select()
        .from(polyWalletConnections)
        .where(
          and(
            eq(polyWalletConnections.billingAccountId, billingAccountId),
            liveRow(),
            isNull(polyWalletConnections.revokedAt)
          )
        )
        .limit(1);
    } catch {
      return { ok: false, reason: "backend_unreachable" };
    }

    const row = rows[0];
    if (!row) return { ok: false, reason: "no_connection" };
    return this.signingContextFromRow(billingAccountId, row);
  }

  /**
   * Build the signing context from a connection row the caller already read
   * (bug.5129: `authorizeIntent` reads the row once and builds from it, instead of
   * a second SELECT). Same checks, same failure reasons as before.
   */
  private signingContextFromRow(
    billingAccountId: string,
    row: typeof polyWalletConnections.$inferSelect
  ): ResolveSigningContextResult {
    // TENANT_DEFENSE_IN_DEPTH
    if (row.billingAccountId !== billingAccountId) {
      return { ok: false, reason: "tenant_mismatch", connectionId: row.id };
    }

    let clobCreds: PolyClobApiKeyCreds;
    try {
      clobCreds = this.decryptCreds(row.clobApiKeyCiphertext, {
        billing_account_id: row.billingAccountId,
        connection_id: row.id,
        provider: CREDENTIAL_PROVIDER,
      });
    } catch (err: unknown) {
      // KEY_ID_DECIDES_THE_REMEDY (bug.5304): the row records which key-ring id
      // encrypted it, so an AEAD failure is DECIDABLE rather than guessed — a
      // mismatch is a rotation/restore problem, a match points at the ciphertext
      // or the AAD instead. Key ids are identifiers, not secrets.
      // Appended for `aead_decrypt` ONLY: the later stages prove decryption
      // succeeded, so the key is known-good there and the note would be noise.
      const described = ClobCredsDecryptError.describe(err);
      const keyIdNote =
        err instanceof ClobCredsDecryptError && err.stage === "aead_decrypt"
          ? row.encryptionKeyId === this.encryptionKeyId
            ? " [key_id=current]"
            : ` [key_id=stale(row=${row.encryptionKeyId},current=${this.encryptionKeyId})]`
          : "";
      return {
        ok: false,
        reason: "clob_creds_invalid",
        connectionId: row.id,
        detail: `${described}${keyIdNote}`,
      };
    }

    let account: LocalAccount;
    try {
      const rawAccount = createViemAccount(this.privyClient, {
        walletId: requirePrivyWalletId(row),
        address: row.address as `0x${string}`,
        authorizationContext: this.authorizationContext,
      });
      // viem version drift between @privy-io/node/viem peerDep and this app's
      // viem forces a cast (runtime shape matches LocalAccount exactly — same
      // pattern as poly-trade.ts:696-700).
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      account = rawAccount as any;
    } catch {
      return {
        ok: false,
        reason: "wallet_account_unavailable",
        connectionId: row.id,
      };
    }

    const funderAddress = resolveTradingAddress(row);
    if (!funderAddress) {
      this.log.warn(
        { event: UNPROVISIONED_EVENT, connection_id: row.id, site: "signing" },
        "no funder address — refusing to sign with the signer EOA"
      );
      return {
        ok: false,
        reason: "funder_unprovisioned",
        connectionId: row.id,
      };
    }

    return {
      ok: true,
      context: {
        account,
        clobCreds,
        funderAddress,
        connectionId: row.id,
      },
    };
  }

  /**
   * REPAIR_ONLY_WHAT_IS_BROKEN (bug.5305) — re-derive CLOB API creds for an
   * EXISTING connection whose stored ciphertext can no longer be decrypted.
   *
   * Prod signature this exists for: `aead_decrypt ... [key_id=current]` — the
   * row names the key id in use, yet the bytes behind that id no longer
   * authenticate it, so there is no known-good key to restore. Without this,
   * the only path back was `provision`, which mints a NEW Privy wallet and
   * strands the funded one.
   *
   * Safe because a Polymarket L2 API key is derived from a wallet SIGNATURE:
   * `clobCredsFactory` needs the signer only, never the old creds. The wallet,
   * its address and its balances are untouched; only the credential blob is
   * rewritten. (`rotateClobCreds` cannot do this — it decrypts the current
   * creds first, so it is blocked by the very fault it would repair.)
   *
   * REFUSES to run when the existing creds still decrypt, so it can never be
   * used to churn working credentials.
   */
  async repairClobCreds(
    billingAccountId: string
  ): Promise<
    | { ok: true; connectionId: string }
    | { ok: false; reason: "no_connection" | "creds_already_valid" }
  > {
    const rows = await this.serviceDb
      .select()
      .from(polyWalletConnections)
      .where(
        and(
          eq(polyWalletConnections.billingAccountId, billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      )
      .limit(1);
    const row = rows[0];
    if (!row) return { ok: false, reason: "no_connection" };

    const aad: AeadAAD = {
      billing_account_id: row.billingAccountId,
      connection_id: row.id,
      provider: CREDENTIAL_PROVIDER,
    };
    try {
      this.decryptCreds(row.clobApiKeyCiphertext, aad);
      // Readable creds are working creds — replacing them would invalidate a
      // live Polymarket API key for no reason.
      return { ok: false, reason: "creds_already_valid" };
    } catch {
      // Expected: this is the fault we are here to repair.
    }

    const rawAccount = createViemAccount(this.privyClient, {
      walletId: requirePrivyWalletId(row),
      address: row.address as `0x${string}`,
      authorizationContext: this.authorizationContext,
    });
    // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
    const account: any = rawAccount;
    const clobCreds = await this.clobCredsFactory(account);

    await this.serviceDb
      .update(polyWalletConnections)
      .set({
        clobApiKeyCiphertext: aeadEncrypt(
          JSON.stringify(clobCreds),
          aad,
          this.encryptionKey
        ),
        // Stamp the key actually used, so a future mismatch is attributable.
        encryptionKeyId: this.encryptionKeyId,
      })
      // Self-guarding, like every sibling mutation in this adapter. `row.id`
      // already came off the `liveRow()`-filtered select above, so these
      // predicates are satisfied by provenance today — but this was the only
      // `poly_wallet_connections` write whose correctness DEPENDED on its
      // caller. Broadening that select (to repair paper rows, say) would
      // otherwise silently stamp live CLOB ciphertext onto a non-live row.
      .where(
        and(
          eq(polyWalletConnections.id, row.id),
          eq(polyWalletConnections.billingAccountId, billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      );

    // Re-arm the MIRROR_FLOOD_GUARD throttle for this connection: the creds are
    // readable again, so a future decrypt fault on it should warn afresh.
    this.loggedPermanentCredsFaults.delete(row.id);

    this.log.warn(
      {
        event: EVENT_NAMES.ADAPTER_POLY_WALLET_RESOLVE_ERROR,
        dep: "poly_wallet_connections",
        billing_account_id: billingAccountId,
        connection_id: row.id,
        reasonCode: "clob_creds_repaired",
        detail: `re-derived under key_id=${this.encryptionKeyId}`,
      },
      "poly wallet: re-derived unreadable CLOB creds for existing connection"
    );
    return { ok: true, connectionId: row.id };
  }

  /**
   * MIRROR_FLOOD_GUARD — connections already logged this process for the
   * permanent, operator-fixable `clob_creds_invalid` fault (stale/rotated AEAD
   * key, malformed ciphertext, or missing creds fields). The mirror
   * re-resolves every tenant on every poll, so a connection whose stored CLOB
   * creds can no longer be decrypted would otherwise emit one ERROR per minute
   * forever (prod: tenant 207795de, `aead_decrypt ... [key_id=current]`). Such
   * a connection cannot recover on retry — only `repairClobCreds` or a
   * re-provision clears it — so re-logging it at ERROR every tick is pure
   * noise. We emit it ONCE per connection per process at WARN and suppress the
   * rest. Transient faults (`backend_unreachable`) are never throttled.
   */
  private readonly loggedPermanentCredsFaults = new Set<string>();

  private logResolveFailure(
    billingAccountId: string,
    result: Exclude<ResolveSigningContextResult, { ok: true }>
  ): void {
    if (result.reason === "no_connection") return;

    // `clob_creds_invalid` is a PERMANENT condition (wrong/rotated key, bad
    // ciphertext, or malformed creds) — it cannot clear on retry, so the
    // mirror's per-poll re-resolve turns it into a per-minute ERROR flood. Skip
    // the connection cleanly (the caller already treats a null resolve as a
    // deny) and log at WARN at most once per connection per process rather than
    // ERROR every tick. The operator still gets the stage-level `detail`
    // (bug.5304) once, which is all that is actionable.
    if (result.reason === "clob_creds_invalid") {
      const throttleKey = result.connectionId ?? billingAccountId;
      if (this.loggedPermanentCredsFaults.has(throttleKey)) return;
      this.loggedPermanentCredsFaults.add(throttleKey);
      this.log.warn(
        {
          event: EVENT_NAMES.ADAPTER_POLY_WALLET_RESOLVE_ERROR,
          dep: "poly_wallet_connections",
          billing_account_id: billingAccountId,
          connection_id: result.connectionId ?? null,
          reasonCode: result.reason,
          // Names the failing decrypt step so the remedy is selectable from the
          // log line alone (bug.5304).
          detail: result.detail ?? null,
          // Logged once per connection per process to stop the flood; a reset
          // (`repairClobCreds`) re-arms the warning for this connection.
          throttled: true,
        },
        "poly wallet: CLOB creds un-decryptable — connection needs repair/reset; skipping (logged once per connection per process)"
      );
      return;
    }

    this.log.error(
      {
        event: EVENT_NAMES.ADAPTER_POLY_WALLET_RESOLVE_ERROR,
        dep: "poly_wallet_connections",
        billing_account_id: billingAccountId,
        connection_id: result.connectionId ?? null,
        reasonCode: result.reason,
        detail: result.detail ?? null,
      },
      EVENT_NAMES.ADAPTER_POLY_WALLET_RESOLVE_ERROR
    );
  }

  private errorForResolveFailure(
    result: Exclude<ResolveSigningContextResult, { ok: true }>
  ): Error & {
    code: EnableTradingPreflightError;
    connectionId?: string;
  } {
    if (result.reason === "no_connection") {
      return Object.assign(
        new Error(
          "ensureTradingApprovals: no active connection for tenant — provision first"
        ),
        { code: "no_connection" as const }
      );
    }
    const error = Object.assign(
      new Error(`ensureTradingApprovals preflight failed: ${result.reason}`),
      { code: result.reason as EnableTradingPreflightError }
    );
    if (result.connectionId) {
      return Object.assign(error, { connectionId: result.connectionId });
    }
    return error;
  }

  async getAddress(billingAccountId: string): Promise<`0x${string}` | null> {
    const rows = await this.serviceDb
      .select({
        id: polyWalletConnections.id,
        billingAccountId: polyWalletConnections.billingAccountId,
        address: polyWalletConnections.address,
        funderAddress: polyWalletConnections.funderAddress,
      })
      .from(polyWalletConnections)
      .where(
        and(
          eq(polyWalletConnections.billingAccountId, billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      )
      .limit(1);

    const row = rows[0];
    if (!row) return null;
    if (row.billingAccountId !== billingAccountId) {
      this.log.warn(
        { billing_account_id: billingAccountId, connection_id: row.id },
        "tenant mismatch on getAddress — refusing"
      );
      return null;
    }
    return resolveTradingAddress(row);
  }

  async listActiveTradingAddresses(): Promise<readonly string[]> {
    return [
      ...new Set(
        (await this.listActiveTradingWallets()).map((wallet) =>
          wallet.address.toLowerCase()
        )
      ),
    ];
  }

  async listActiveTradingWallets(): Promise<
    readonly { billingAccountId: string; address: `0x${string}` }[]
  > {
    const rows = await this.serviceDb
      .select({
        billingAccountId: polyWalletConnections.billingAccountId,
        address: polyWalletConnections.address,
        funderAddress: polyWalletConnections.funderAddress,
      })
      .from(polyWalletConnections)
      .where(and(liveRow(), isNull(polyWalletConnections.revokedAt)));
    return rows.flatMap((row) => {
      const address = resolveTradingAddress(row);
      if (!address) {
        this.log.warn(
          { event: UNPROVISIONED_EVENT, billing_account_id: row.billingAccountId, site: "observer" },
          "no funder address — excluding tenant from the observed wallet set"
        );
        return [];
      }
      return [{ billingAccountId: row.billingAccountId, address }];
    });
  }

  async getConnectionSummary(billingAccountId: string): Promise<{
    connectionId: string;
    funderAddress: `0x${string}`;
    tradingApprovalsReadyAt: Date | null;
    autoWrapConsentAt: Date | null;
    autoWrapFloorUsdceAtomic: bigint;
  } | null> {
    const rows = await this.serviceDb
      .select({
        id: polyWalletConnections.id,
        billingAccountId: polyWalletConnections.billingAccountId,
        address: polyWalletConnections.address,
        funderAddress: polyWalletConnections.funderAddress,
        allowanceState: polyWalletConnections.allowanceState,
        tradingApprovalsReadyAt: polyWalletConnections.tradingApprovalsReadyAt,
        autoWrapConsentAt: polyWalletConnections.autoWrapConsentAt,
        autoWrapRevokedAt: polyWalletConnections.autoWrapRevokedAt,
        autoWrapFloorUsdceE6dp: polyWalletConnections.autoWrapFloorUsdceE6dp,
      })
      .from(polyWalletConnections)
      .where(
        and(
          eq(polyWalletConnections.billingAccountId, billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    if (row.billingAccountId !== billingAccountId) {
      this.log.warn(
        { billing_account_id: billingAccountId, connection_id: row.id },
        "tenant mismatch on getConnectionSummary — refusing"
      );
      return null;
    }
    const summaryFunder = resolveTradingAddress(row);
    if (!summaryFunder) {
      this.log.warn(
        { event: UNPROVISIONED_EVENT, connection_id: row.id, site: "summary" },
        "no funder address — reporting no connection rather than the signer EOA"
      );
      return null;
    }
    return {
      connectionId: row.id,
      funderAddress: summaryFunder,
      tradingApprovalsReadyAt:
        row.tradingApprovalsReadyAt &&
        isVerifiedPusdAllowanceState(row.allowanceState, summaryFunder)
          ? row.tradingApprovalsReadyAt
          : null,
      autoWrapConsentAt:
        row.autoWrapRevokedAt === null ? row.autoWrapConsentAt : null,
      autoWrapFloorUsdceAtomic: row.autoWrapFloorUsdceE6dp,
    };
  }

  async getBalances(billingAccountId: string): Promise<{
    address: `0x${string}`;
    usdcE: number | null;
    pusd: number | null;
    usdc: number | null;
    pol: number | null;
    errors: readonly string[];
  } | null> {
    const address = await this.getAddress(billingAccountId);
    if (!address) return null;

    const errors: string[] = [];
    const [usdcE, pusd, pol, usdc] = await this.readPolygonBalances(
      address,
      errors
    );
    return { address, usdcE, pusd, usdc, pol, errors };
  }

  /**
   * Lazily-built, adapter-scoped viem PublicClient for balance reads. The
   * adapter itself is memoized in bootstrap, so this is one client per
   * process instead of one per `getBalances` call. Transport is bounded by
   * `BALANCE_RPC_TIMEOUT_MS` per attempt with a single retry, so a slow
   * Polygon RPC can never hang the dashboard route — the read throws,
   * `readPolygonBalances` catches, and the caller degrades to null legs +
   * a `polygon_rpc:` error (PARTIAL_FAILURE_NEVER_THROWS upstream).
   */
  private balancePublicClient: PublicClient | null = null;

  private getBalancePublicClient(rpcUrl: string): PublicClient {
    if (!this.balancePublicClient) {
      this.balancePublicClient = createPublicClient({
        chain: polygon,
        transport: http(rpcUrl, {
          timeout: BALANCE_RPC_TIMEOUT_MS,
          retryCount: 1,
        }),
      });
    }
    return this.balancePublicClient;
  }

  private async readPolygonBalances(
    addr: `0x${string}`,
    errors: string[]
  ): Promise<[number | null, number | null, number | null, number | null]> {
    if (!this.polygonRpcUrl) {
      errors.push("polygon_rpc_unconfigured");
      return [null, null, null, null];
    }
    const client = this.getBalancePublicClient(this.polygonRpcUrl);
    const [usdcEResult, pusdResult, polResult, usdcResult] =
      await Promise.allSettled([
        client.readContract({
          address: USDC_E_POLYGON,
          abi: ERC20_BALANCEOF_ABI,
          functionName: "balanceOf",
          args: [addr],
        }),
        client.readContract({
          address: PUSD_POLYGON,
          abi: ERC20_BALANCEOF_ABI,
          functionName: "balanceOf",
          args: [addr],
        }),
        client.getBalance({ address: addr }),
        client.readContract({
          address: NATIVE_USDC_POLYGON,
          abi: ERC20_BALANCEOF_ABI,
          functionName: "balanceOf",
          args: [addr],
        }),
      ]);
    const readLeg = <T>(
      name: string,
      result: PromiseSettledResult<T>,
      decimals: number
    ): number | null => {
      if (result.status === "fulfilled") {
        return Number(formatUnits(result.value as bigint, decimals));
      }
      errors.push(
        `${name}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
      );
      return null;
    };
    return [
      readLeg("usdce_rpc", usdcEResult, USDC_DECIMALS),
      readLeg("pusd_rpc", pusdResult, USDC_DECIMALS),
      readLeg("pol_rpc", polResult, POL_DECIMALS),
      readLeg("usdc_rpc", usdcResult, USDC_DECIMALS),
    ];
  }

  async provision(input: {
    billingAccountId: string;
    createdByUserId: string;
    custodialConsent: CustodialConsent;
  }): Promise<PolyTraderSigningContext> {
    return this.serviceDb.transaction(async (tx) => {
      // PROVISION_IS_IDEMPOTENT: tenant-scoped advisory lock for the whole txn.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${input.billingAccountId}))`
      );
      const result = await this.provisionInsideTx(tx, input);
      return result.signingContext;
    });
  }

  /**
   * Provision + atomic default-grant issuance. The /connect route calls this
   * (not `provision`) so a freshly-provisioned wallet is never without a
   * grant — `authorizeIntent` is fail-closed on missing grants, so handing
   * back a wallet without one would produce a soft-brick.
   *
   * Consent + grant + connection all land inside one transaction; the tenant
   * advisory lock serializes concurrent attempts exactly the way `provision`
   * already does.
   */
  async provisionWithGrant(input: {
    billingAccountId: string;
    createdByUserId: string;
    custodialConsent: CustodialConsent;
    defaultGrant: DefaultGrantInput;
  }): Promise<PolyTraderSigningContext> {
    return this.serviceDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${input.billingAccountId}))`
      );
      const result = await this.provisionInsideTx(tx, {
        billingAccountId: input.billingAccountId,
        createdByUserId: input.createdByUserId,
        custodialConsent: input.custodialConsent,
      });

      // Idempotent re-hit on an already-provisioned tenant must still have an
      // active grant. If a grant already exists we keep it (caller's earlier
      // slider choice wins); if not, we issue one using the current request's
      // caps so a crash between provision and grant-insert is self-healing.
      const activeGrant = await tx
        .select({ id: polyWalletGrants.id })
        .from(polyWalletGrants)
        .where(
          and(
            eq(
              polyWalletGrants.walletConnectionId,
              result.signingContext.connectionId
            ),
            isNull(polyWalletGrants.revokedAt)
          )
        )
        .limit(1);

      if (!activeGrant[0]) {
        const [inserted] = await tx
          .insert(polyWalletGrants)
          .values({
            billingAccountId: input.billingAccountId,
            walletConnectionId: result.signingContext.connectionId,
            createdByUserId: input.createdByUserId,
            scopes: [...DEFAULT_GRANT_SCOPES],
            perOrderUsdcCap: input.defaultGrant.perOrderUsdcCap.toFixed(2),
            dailyUsdcCap: input.defaultGrant.dailyUsdcCap.toFixed(2),
            hourlyFillsCap: DEFAULT_GRANT_HOURLY_FILLS_CAP,
            expiresAt: null,
          })
          .returning({ id: polyWalletGrants.id });

        this.log.info(
          {
            billing_account_id: input.billingAccountId,
            grant_id: inserted?.id,
            connection_id: result.signingContext.connectionId,
            per_order_cap: input.defaultGrant.perOrderUsdcCap,
            daily_cap: input.defaultGrant.dailyUsdcCap,
            hourly_fills_cap: DEFAULT_GRANT_HOURLY_FILLS_CAP,
          },
          "poly.wallet.grant.issue — auto-issued default grant"
        );
      }

      return result.signingContext;
    });
  }

  /**
   * Shared provision body. Lives inside a caller-owned transaction so
   * `provisionWithGrant` can insert the grant row in the same atomic unit
   * without duplicating the advisory lock / idempotency logic.
   */
  private async provisionInsideTx(
    tx: TxOrDb,
    input: {
      billingAccountId: string;
      createdByUserId: string;
      custodialConsent: CustodialConsent;
    }
  ): Promise<{
    signingContext: PolyTraderSigningContext;
    isIdempotentHit: boolean;
  }> {
    const consent = input.custodialConsent;

    const existing = await tx
      .select()
      .from(polyWalletConnections)
      .where(
        and(
          eq(polyWalletConnections.billingAccountId, input.billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      )
      .limit(1);

    if (existing[0]) {
      const row = existing[0];
      if (row.billingAccountId !== input.billingAccountId) {
        throw new Error(
          "tenant mismatch on provision idempotency check — aborting"
        );
      }
      const clobCreds = this.decryptCreds(row.clobApiKeyCiphertext, {
        billing_account_id: row.billingAccountId,
        connection_id: row.id,
        provider: CREDENTIAL_PROVIDER,
      });
      const rawIdemAccount = createViemAccount(this.privyClient, {
        walletId: requirePrivyWalletId(row),
        address: row.address as `0x${string}`,
        authorizationContext: this.authorizationContext,
      });
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      const account: any = rawIdemAccount;
      const idemFunder = resolveTradingAddress(row);
      if (!idemFunder) {
        this.log.warn(
          { event: UNPROVISIONED_EVENT, connection_id: row.id, site: "provision_idempotent" },
          "no funder address on idempotent hit — refusing the signer EOA"
        );
        throw new PolyTraderWalletUnprovisionedError(row.id);
      }
      return {
        signingContext: {
          account,
          clobCreds,
          funderAddress: idemFunder,
          connectionId: row.id,
        },
        isIdempotentHit: true,
      };
    }

    // PROVISION_NO_ORPHAN: derive a deterministic generation counter from
    // the tenant's full row history (active + revoked). Under the advisory
    // lock this is race-free; on retry after crash the count is unchanged
    // so the idempotency key resolves to the same Privy wallet.
    const [generationRow] = await tx
      .select({ c: count() })
      .from(polyWalletConnections)
      .where(
        and(
          eq(polyWalletConnections.billingAccountId, input.billingAccountId),
          liveRow()
        )
      );
    const generation = Number(generationRow?.c ?? 0) + 1;
    const idempotencyKey = `poly-wallet:${input.billingAccountId}:${generation}`;

    const privyWallet = await this.privyClient
      .wallets()
      .create({ chain_type: "ethereum", idempotency_key: idempotencyKey });

    const rawFreshAccount = createViemAccount(this.privyClient, {
      walletId: privyWallet.id,
      address: privyWallet.address as `0x${string}`,
      authorizationContext: this.authorizationContext,
    });
    // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
    const account: any = rawFreshAccount;

    const clobCreds = await this.clobCredsFactory(account);
    const preparedDepositWallet = this.prepareDepositWallet
      ? await this.prepareDepositWallet(account, clobCreds, {
          transferExistingPusd: false,
          setupTradingApprovals: false,
        })
      : { funderAddress: getAddress(privyWallet.address) };

    const [{ gen_id }] = (await tx.execute<{ gen_id: string }>(
      sql`SELECT gen_random_uuid()::text AS gen_id`
    )) as unknown as [{ gen_id: string }];

    const aad: AeadAAD = {
      billing_account_id: input.billingAccountId,
      connection_id: gen_id,
      provider: CREDENTIAL_PROVIDER,
    };
    const ciphertext = aeadEncrypt(
      JSON.stringify(clobCreds),
      aad,
      this.encryptionKey
    );

    await tx.insert(polyWalletConnections).values({
      id: gen_id,
      billingAccountId: input.billingAccountId,
      createdByUserId: input.createdByUserId,
      kind: LIVE_KIND,
      privyWalletId: privyWallet.id,
      address: getAddress(privyWallet.address),
      funderAddress: preparedDepositWallet.funderAddress,
      chainId: 137,
      clobApiKeyCiphertext: ciphertext,
      encryptionKeyId: this.encryptionKeyId,
      allowanceState: null,
      // bug.5311: wallet creation and custody approval are separate user
      // actions. The explicit /enable-trading ceremony is the only writer of
      // this readiness stamp, including for V2 Deposit Wallets.
      tradingApprovalsReadyAt: null,
      custodialConsentAcceptedAt: consent.acceptedAt,
      custodialConsentActorKind: consent.actorKind,
      custodialConsentActorId: consent.actorId,
    });

    this.log.info(
      {
        billing_account_id: input.billingAccountId,
        connection_id: gen_id,
        funder_address: preparedDepositWallet.funderAddress,
        generation,
      },
      "poly.wallet.provision — created per-tenant Privy trading wallet"
    );

    return {
      signingContext: {
        account,
        clobCreds,
        funderAddress: preparedDepositWallet.funderAddress,
        connectionId: gen_id,
      },
      isIdempotentHit: false,
    };
  }

  /**
   * Resolve + grant-check in one call. Only mint site for
   * `AuthorizedSigningContext`; `PolymarketClobAdapter.placeOrder` takes the
   * branded type, so a tenant without an active grant simply cannot place
   * orders. Fails closed — any DB error returns `backend_unreachable`.
   *
   * Reads connection + grant fresh on every call so a cached per-tenant
   * executor cannot bypass a revoke that landed after the executor was
   * constructed.
   *
   * Cap windows count any fill status that currently commits or has
   * committed USDC (pending / open / filled / partial). Counting only
   * `filled` would let two concurrent pending orders race past the cap.
   *
   * ONE_STATEMENT (bug.5129): the active live connection, its latest
   * non-revoked grant and both cap windows come back from ONE statement on the
   * hot-path pool, and the signing context is built from that same connection
   * row. It used to be five serial round trips (connection, grant, 24 h spend,
   * 1 h count, then `resolve()` re-reading the connection), each queued behind
   * job traffic on the shared service pool. The decision order and every deny
   * reason are unchanged; any error still fails closed as `backend_unreachable`.
   */
  async authorizeIntent(
    billingAccountId: string,
    intent: OrderIntentSummary
  ): Promise<AuthorizeIntentResult> {
    try {
      // Cap windows — include every status that has USDC attached (pending /
      // open / filled / partial). CAPS_COUNT_INTENTS: filter by createdAt
      // (intent insertion time) NOT observedAt (upstream fill time) so
      // historical target activity doesn't artificially backdate caps.
      //
      // CAPS_COUNT_ONLY_THEIR_OWN_MODE (migration 0082): this is the LIVE
      // authorizer — `liveRow()` below guarantees a `privy_live` connection —
      // so it counts only `mode = 'live'` intents. A tenant may hold a live AND
      // a paper connection against the same `billing_account_id`; without this
      // predicate simulated fills would consume the real daily USDC and
      // hourly-fill caps. The paper authorizer in
      // `@features/paper-accounts/server/paper-venue` applies the mirror-image
      // filter (`mode = 'paper'`), so the two budgets are disjoint.
      const capWindow = (interval: "24 hours" | "1 hour") =>
        and(
          eq(polyCopyTradeFills.billingAccountId, billingAccountId),
          eq(polyCopyTradeFills.mode, "live"),
          gte(
            polyCopyTradeFills.createdAt,
            sql`now() - ${sql.raw(`interval '${interval}'`)}`
          ),
          inArray(polyCopyTradeFills.status, [...IN_FLIGHT_FILL_STATUSES])
        );
      const spent24hQuery = this.hotPathDb
        .select({
          spent: sql`COALESCE(SUM(COALESCE((${polyCopyTradeFills.attributes}->>'size_usdc')::numeric, 0)), 0)`,
        })
        .from(polyCopyTradeFills)
        .where(capWindow("24 hours"));
      const fillsLastHourQuery = this.hotPathDb
        .select({ n: sql`COUNT(*)` })
        .from(polyCopyTradeFills)
        .where(capWindow("1 hour"));

      const statementStartedAt = performance.now();
      const [row] = await this.hotPathDb
        .select({
          connection: polyWalletConnections,
          grant: polyWalletGrants,
          spent24h: sql<string | number | null>`(${spent24hQuery})`,
          fillsLastHour: sql<string | number | null>`(${fillsLastHourQuery})`,
          // Server-side execution time, evaluated last in the select list
          // (approximate: excludes parse and result transfer).
          dbExecMs: sql<
            string | number | null
          >`extract(epoch from (clock_timestamp() - statement_timestamp())) * 1000`,
        })
        .from(polyWalletConnections)
        .leftJoin(
          polyWalletGrants,
          and(
            eq(polyWalletGrants.billingAccountId, billingAccountId),
            eq(polyWalletGrants.walletConnectionId, polyWalletConnections.id),
            isNull(polyWalletGrants.revokedAt)
          )
        )
        .where(
          and(
            eq(polyWalletConnections.billingAccountId, billingAccountId),
            liveRow(),
            isNull(polyWalletConnections.revokedAt)
          )
        )
        // Latest non-revoked grant of the one active connection
        // (ONE_ACTIVE_WALLET_PER_TENANT), same as the old `ORDER BY created_at DESC LIMIT 1`.
        .orderBy(desc(polyWalletGrants.createdAt))
        .limit(1);
      // bug.5129 wait-vs-statement split on the placement's place_timing line:
      // wall = pool acquire wait + network + execution; exec = execution only.
      const dbWallMs = performance.now() - statementStartedAt;
      recordPlacementStage("authorize_db_wall_ms", Math.round(dbWallMs));
      const dbExecMs = Number(row?.dbExecMs ?? Number.NaN);
      if (Number.isFinite(dbExecMs)) {
        recordPlacementStage("authorize_db_exec_ms", Math.round(dbExecMs));
      }

      // APPROVALS_BEFORE_PLACE — `no_connection` (never provisioned) and
      // `trading_not_ready` (provisioned but hasn't run the 6 approvals) are
      // decided BEFORE any grant or cap decision, exactly as before.
      const connection = row?.connection;
      if (!connection) {
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "no_connection"
        );
      }
      if (connection.billingAccountId !== billingAccountId) {
        this.log.warn(
          {
            billing_account_id: billingAccountId,
            connection_id: connection.id,
          },
          "tenant mismatch on poly_wallet_connections SELECT — refusing to authorize"
        );
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "backend_unreachable"
        );
      }
      const connectionFunder = resolveTradingAddress(connection);
      if (
        !connection.tradingApprovalsReadyAt ||
        !connectionFunder ||
        !isVerifiedPusdAllowanceState(
          connection.allowanceState,
          connectionFunder
        )
      ) {
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "trading_not_ready"
        );
      }

      const grant = row.grant;
      if (!grant) {
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "no_active_grant"
        );
      }
      // TENANT_DEFENSE_IN_DEPTH.
      if (grant.billingAccountId !== billingAccountId) {
        this.log.warn(
          {
            billing_account_id: billingAccountId,
            grant_id: grant.id,
          },
          "tenant mismatch on poly_wallet_grants SELECT — refusing to authorize"
        );
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "backend_unreachable"
        );
      }

      if (grant.expiresAt && grant.expiresAt.getTime() <= Date.now()) {
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "grant_expired",
          grant.id
        );
      }

      const requiredScope =
        intent.side === "BUY" ? "poly:trade:buy" : "poly:trade:sell";
      if (!grant.scopes.includes(requiredScope)) {
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "scope_missing",
          grant.id
        );
      }

      const perOrderCap = Number(grant.perOrderUsdcCap);
      if (intent.usdcAmount > perOrderCap) {
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "cap_exceeded_per_order",
          grant.id
        );
      }

      // An unreadable cap aggregate is a read failure, not a cap decision: fail
      // closed as `backend_unreachable` before either cap is judged.
      const spent24h = Number(row.spent24h ?? Number.NaN);
      const fillsLastHour = Number(row.fillsLastHour ?? Number.NaN);
      if (!Number.isFinite(spent24h) || !Number.isFinite(fillsLastHour)) {
        this.log.warn(
          { billing_account_id: billingAccountId, grant_id: grant.id },
          "unreadable cap aggregate on authorize — refusing to authorize"
        );
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "backend_unreachable",
          grant.id
        );
      }
      const dailyCap = Number(grant.dailyUsdcCap);
      if (spent24h + intent.usdcAmount > dailyCap) {
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "cap_exceeded_daily",
          grant.id
        );
      }

      if (fillsLastHour >= grant.hourlyFillsCap) {
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "cap_exceeded_hourly_fills",
          grant.id
        );
      }

      // All checks passed; build the signing context from the SAME connection
      // row (decrypt + viem-account wrap). A failure here is `no_connection`, so
      // callers see the same failure class `resolve()` returning null gave.
      const resolved = this.signingContextFromRow(billingAccountId, connection);
      if (!resolved.ok) {
        this.logResolveFailure(billingAccountId, resolved);
        return this.denyAuthorization(
          billingAccountId,
          intent,
          "no_connection",
          grant.id
        );
      }
      const signingContext = resolved.context;

      const authorized = {
        ...signingContext,
        grantId: grant.id,
        authorizedIntent: intent,
      } as AuthorizedSigningContext;

      this.log.info(
        {
          billing_account_id: billingAccountId,
          grant_id: grant.id,
          intent_side: intent.side,
          intent_usdc: intent.usdcAmount,
          ok: true,
        },
        "poly.authorize.outcome"
      );

      return { ok: true, context: authorized };
    } catch (err) {
      this.log.warn(
        {
          billing_account_id: billingAccountId,
          intent_side: intent.side,
          intent_usdc: intent.usdcAmount,
          op: "authorize_intent",
          reason: "backend_unreachable",
          ...safeErrorDimensions(err),
        },
        "poly.authorize.outcome — backend unreachable"
      );
      return {
        ok: false,
        reason: "backend_unreachable",
      };
    }
  }

  private denyAuthorization(
    billingAccountId: string,
    intent: OrderIntentSummary,
    reason: AuthorizationFailure,
    grantId?: string
  ): AuthorizeIntentResult {
    this.log.info(
      {
        billing_account_id: billingAccountId,
        grant_id: grantId,
        intent_side: intent.side,
        intent_usdc: intent.usdcAmount,
        ok: false,
        reason,
      },
      "poly.authorize.outcome"
    );
    return { ok: false, reason };
  }

  /**
   * Idempotent 6-step Polymarket approvals ceremony for a single tenant.
   * See APPROVALS_BEFORE_PLACE + APPROVAL_TARGETS_PINNED invariants on the
   * module header. Logic mirrors
   * `scripts/experiments/approve-polymarket-allowances.ts` — pinned
   * addresses, read-current-state-first, sequential writes, post-verify at
   * the receipt block — lifted into a tenant-scoped, Privy-signed, DB-aware
   * adapter method.
   */
  async ensureTradingApprovals(
    billingAccountId: string
  ): Promise<TradingApprovalsState> {
    const resolveResult = await this.resolveSigningContext(billingAccountId);
    if (!resolveResult.ok) {
      throw this.errorForResolveFailure(resolveResult);
    }
    const signingContext = resolveResult.context;
    if (!this.polygonRpcUrl) {
      throw Object.assign(
        new Error(
          "ensureTradingApprovals: POLYGON_RPC_URL is not configured on this pod"
        ),
        { code: "polygon_rpc_unconfigured" as EnableTradingPreflightError }
      );
    }

    if (this.prepareDepositWallet) {
      const signerAddress = getAddress(signingContext.account.address);
      const transferExistingPusd =
        signingContext.funderAddress.toLowerCase() ===
        signerAddress.toLowerCase();
      const prepared = await this.prepareDepositWallet(
        signingContext.account,
        signingContext.clobCreds,
        { transferExistingPusd, setupTradingApprovals: true }
      );
      if (
        !isVerifiedPusdAllowanceState(
          prepared.allowanceState,
          prepared.funderAddress
        )
      ) {
        throw new Error(
          "ensureTradingApprovals: Deposit Wallet factory returned no verified pUSD allowance state"
        );
      }
      const readyAt = new Date();
      await this.serviceDb
        .update(polyWalletConnections)
        .set({
          funderAddress: prepared.funderAddress,
          allowanceState: prepared.allowanceState,
          tradingApprovalsReadyAt: readyAt,
        })
        .where(
          and(
            eq(polyWalletConnections.id, signingContext.connectionId),
            eq(polyWalletConnections.billingAccountId, billingAccountId),
            liveRow(),
            isNull(polyWalletConnections.revokedAt)
          )
        );

      const publicClient = createPublicClient({
        chain: polygon,
        transport: http(this.polygonRpcUrl),
      });
      const polRaw = await publicClient.getBalance({ address: signerAddress });
      const polBalance = Number(formatUnits(polRaw, POL_DECIMALS));
      const steps: TradingApprovalStep[] = [
        ...USDC_E_SPENDERS.map((sp) => ({
          kind: "erc20_approve" as const,
          label: sp.label,
          tokenContract: USDC_E_POLYGON,
          operator: sp.address,
          state: "satisfied" as const,
          txHash: null,
          error: null,
        })),
        {
          kind: "collateral_wrap" as const,
          label: "Move existing pUSD into Deposit Wallet",
          tokenContract: PUSD_POLYGON,
          operator: prepared.funderAddress,
          state: "satisfied" as const,
          txHash: null,
          error: null,
        },
        ...PUSD_SPENDERS.map((sp) => ({
          kind: "erc20_approve" as const,
          label: sp.label,
          tokenContract: PUSD_POLYGON,
          operator: sp.address,
          // The official SDK and our legacy-adapter supplement have both
          // settled; this state comes from the factory's post-read, not from
          // assuming setupTradingApprovals covered the contract.
          state: "satisfied" as const,
          txHash: null,
          error: null,
        })),
        ...CTF_OPERATORS.map((op) => ({
          kind: "ctf_set_approval_for_all" as const,
          label: op.label,
          tokenContract: CTF_POLYGON,
          operator: op.address,
          state: "satisfied" as const,
          txHash: null,
          error: null,
        })),
      ];
      this.log.info(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          signer_address: signerAddress,
          funder_address: prepared.funderAddress,
          migrated_from_eoa: transferExistingPusd,
        },
        "poly.wallet.enable_trading.deposit_wallet_ready"
      );
      return {
        ready: true,
        address: prepared.funderAddress,
        polBalance,
        steps,
        readyAt,
      };
    }

    const address = signingContext.funderAddress;
    const publicClient = createPublicClient({
      chain: polygon,
      transport: http(this.polygonRpcUrl),
    });
    // Cross-peerDep viem drift (same pattern as `resolve`): the viem account
    // returned by @privy-io/node/viem conforms to LocalAccount at runtime
    // but carries type-incompatibilities from a different viem minor.
    const walletClient: WalletClient = createWalletClient({
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      account: signingContext.account as any,
      chain: polygon,
      transport: http(this.polygonRpcUrl),
    });

    const [
      polRaw,
      usdcEAllowances,
      pusdAllowances,
      ctfApprovals,
      usdcEBalanceRaw,
    ] = await Promise.all([
      publicClient.getBalance({ address }),
      Promise.all(
        USDC_E_SPENDERS.map((sp) =>
          publicClient.readContract({
            address: USDC_E_POLYGON,
            abi: erc20Abi,
            functionName: "allowance",
            args: [address, sp.address],
          })
        )
      ),
      Promise.all(
        PUSD_SPENDERS.map((sp) =>
          publicClient.readContract({
            address: PUSD_POLYGON,
            abi: erc20Abi,
            functionName: "allowance",
            args: [address, sp.address],
          })
        )
      ),
      Promise.all(
        CTF_OPERATORS.map((op) =>
          publicClient.readContract({
            address: CTF_POLYGON,
            abi: CTF_SET_APPROVAL_ABI,
            functionName: "isApprovedForAll",
            args: [address, op.address],
          })
        )
      ),
      publicClient.readContract({
        address: USDC_E_POLYGON,
        abi: ERC20_BALANCEOF_ABI,
        functionName: "balanceOf",
        args: [address],
      }),
    ]);

    const polBalance = Number(formatUnits(polRaw, POL_DECIMALS));
    const usdcEBalance = usdcEBalanceRaw;

    this.log.info(
      {
        billing_account_id: billingAccountId,
        connection_id: signingContext.connectionId,
        funder_address: address,
        pol_balance: polBalance,
        usdc_e_allowances: usdcEAllowances.map((a) => a === maxUint256),
        pusd_allowances: pusdAllowances.map((a) => a === maxUint256),
        ctf_approvals: ctfApprovals,
        usdc_e_balance_raw: usdcEBalance.toString(),
      },
      "poly.wallet.enable_trading.start"
    );

    const needsUsdcE = usdcEAllowances.map((a) => a !== maxUint256);
    const needsPusd = pusdAllowances.map((a) => a !== maxUint256);
    const needsCtf = ctfApprovals.map((b) => !b);
    const needsWrap = usdcEBalance > 0n;
    const workCount =
      needsUsdcE.filter(Boolean).length +
      (needsWrap ? 1 : 0) +
      needsPusd.filter(Boolean).length +
      needsCtf.filter(Boolean).length;

    const buildSatisfiedSteps = (): TradingApprovalStep[] => {
      const out: TradingApprovalStep[] = [];
      for (const sp of USDC_E_SPENDERS) {
        out.push({
          kind: "erc20_approve",
          label: sp.label,
          tokenContract: USDC_E_POLYGON,
          operator: sp.address,
          state: "satisfied",
          txHash: null,
          error: null,
        });
      }
      out.push({
        kind: "collateral_wrap",
        label: "Wrap USDC.e → pUSD",
        tokenContract: COLLATERAL_ONRAMP_POLYGON,
        operator: COLLATERAL_ONRAMP_POLYGON,
        state: "satisfied",
        txHash: null,
        error: null,
      });
      for (const sp of PUSD_SPENDERS) {
        out.push({
          kind: "erc20_approve",
          label: sp.label,
          tokenContract: PUSD_POLYGON,
          operator: sp.address,
          state: "satisfied",
          txHash: null,
          error: null,
        });
      }
      for (const op of CTF_OPERATORS) {
        out.push({
          kind: "ctf_set_approval_for_all",
          label: op.label,
          tokenContract: CTF_POLYGON,
          operator: op.address,
          state: "satisfied",
          txHash: null,
          error: null,
        });
      }
      return out;
    };

    const steps: TradingApprovalStep[] = [];

    if (workCount === 0) {
      steps.push(...buildSatisfiedSteps());
      const readyAt = await this.stampTradingReady(
        signingContext.connectionId,
        billingAccountId,
        buildVerifiedPusdAllowanceState(address, pusdAllowances)
      );
      this.log.info(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          funder_address: address,
        },
        "poly.wallet.enable_trading.already_ready"
      );
      return { ready: true, address, polBalance, steps, readyAt };
    }

    if (polBalance < ENABLE_TRADING_MIN_POL) {
      USDC_E_SPENDERS.forEach((sp, i) => {
        steps.push({
          kind: "erc20_approve",
          label: sp.label,
          tokenContract: USDC_E_POLYGON,
          operator: sp.address,
          state: usdcEAllowances[i] === maxUint256 ? "satisfied" : "skipped",
          txHash: null,
          error:
            usdcEAllowances[i] === maxUint256 ? null : "insufficient_pol_gas",
        });
      });
      steps.push({
        kind: "collateral_wrap",
        label: "Wrap USDC.e → pUSD",
        tokenContract: COLLATERAL_ONRAMP_POLYGON,
        operator: COLLATERAL_ONRAMP_POLYGON,
        state: needsWrap ? "skipped" : "satisfied",
        txHash: null,
        error: needsWrap ? "insufficient_pol_gas" : null,
      });
      PUSD_SPENDERS.forEach((sp, i) => {
        steps.push({
          kind: "erc20_approve",
          label: sp.label,
          tokenContract: PUSD_POLYGON,
          operator: sp.address,
          state: pusdAllowances[i] === maxUint256 ? "satisfied" : "skipped",
          txHash: null,
          error:
            pusdAllowances[i] === maxUint256 ? null : "insufficient_pol_gas",
        });
      });
      CTF_OPERATORS.forEach((op, i) => {
        steps.push({
          kind: "ctf_set_approval_for_all",
          label: op.label,
          tokenContract: CTF_POLYGON,
          operator: op.address,
          state: ctfApprovals[i] ? "satisfied" : "skipped",
          txHash: null,
          error: ctfApprovals[i] ? null : "insufficient_pol_gas",
        });
      });
      this.log.warn(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          funder_address: address,
          pol_balance: polBalance,
          pol_required: ENABLE_TRADING_MIN_POL,
        },
        "poly.wallet.enable_trading.insufficient_pol_gas"
      );
      return { ready: false, address, polBalance, steps, readyAt: null };
    }

    let allOk = true;
    for (let i = 0; i < USDC_E_SPENDERS.length && allOk; i++) {
      const sp = USDC_E_SPENDERS[i];
      if (!sp) continue;
      if (!needsUsdcE[i]) {
        steps.push({
          kind: "erc20_approve",
          label: sp.label,
          tokenContract: USDC_E_POLYGON,
          operator: sp.address,
          state: "satisfied",
          txHash: null,
          error: null,
        });
        continue;
      }
      const step = await this.submitErc20Approve(
        publicClient,
        walletClient,
        signingContext,
        billingAccountId,
        USDC_E_POLYGON,
        sp
      );
      steps.push(step);
      if (step.state !== "set") allOk = false;
    }

    if (allOk) {
      if (!needsWrap) {
        steps.push({
          kind: "collateral_wrap",
          label: "Wrap USDC.e → pUSD",
          tokenContract: COLLATERAL_ONRAMP_POLYGON,
          operator: COLLATERAL_ONRAMP_POLYGON,
          state: "satisfied",
          txHash: null,
          error: null,
        });
      } else {
        const step = await this.submitCollateralWrap(
          publicClient,
          walletClient,
          signingContext,
          billingAccountId,
          usdcEBalance
        );
        steps.push(step);
        if (step.state !== "set") allOk = false;
        if (allOk) {
          // Wrapping consumes the USDC.e Onramp allowance; restore max so the
          // readiness check remains true after the wallet's first wrap.
          const restoreStep = await this.submitErc20Approve(
            publicClient,
            walletClient,
            signingContext,
            billingAccountId,
            USDC_E_POLYGON,
            USDC_E_ONRAMP_SPENDER
          );
          steps[0] = restoreStep;
          if (restoreStep.state !== "set") allOk = false;
        }
      }
    }

    if (allOk) {
      for (let i = 0; i < PUSD_SPENDERS.length && allOk; i++) {
        const sp = PUSD_SPENDERS[i];
        if (!sp) continue;
        if (!needsPusd[i]) {
          steps.push({
            kind: "erc20_approve",
            label: sp.label,
            tokenContract: PUSD_POLYGON,
            operator: sp.address,
            state: "satisfied",
            txHash: null,
            error: null,
          });
          continue;
        }
        const step = await this.submitErc20Approve(
          publicClient,
          walletClient,
          signingContext,
          billingAccountId,
          PUSD_POLYGON,
          sp
        );
        steps.push(step);
        if (step.state !== "set") allOk = false;
      }
    }

    if (allOk) {
      for (let i = 0; i < CTF_OPERATORS.length && allOk; i++) {
        const op = CTF_OPERATORS[i];
        if (!op) continue;
        if (!needsCtf[i]) {
          steps.push({
            kind: "ctf_set_approval_for_all",
            label: op.label,
            tokenContract: CTF_POLYGON,
            operator: op.address,
            state: "satisfied",
            txHash: null,
            error: null,
          });
          continue;
        }
        const step = await this.submitCtfSetApproval(
          publicClient,
          walletClient,
          signingContext,
          billingAccountId,
          op
        );
        steps.push(step);
        if (step.state !== "set") allOk = false;
      }
    }

    const totalSteps =
      USDC_E_SPENDERS.length + 1 + PUSD_SPENDERS.length + CTF_OPERATORS.length;
    while (steps.length < totalSteps) {
      const idx = steps.length;
      const usdcEEnd = USDC_E_SPENDERS.length;
      const wrapEnd = usdcEEnd + 1;
      const pusdEnd = wrapEnd + PUSD_SPENDERS.length;
      if (idx < usdcEEnd) {
        const sp = USDC_E_SPENDERS[idx];
        if (!sp) break;
        steps.push({
          kind: "erc20_approve",
          label: sp.label,
          tokenContract: USDC_E_POLYGON,
          operator: sp.address,
          state: "skipped",
          txHash: null,
          error: "aborted_after_prior_failure",
        });
      } else if (idx < wrapEnd) {
        steps.push({
          kind: "collateral_wrap",
          label: "Wrap USDC.e → pUSD",
          tokenContract: COLLATERAL_ONRAMP_POLYGON,
          operator: COLLATERAL_ONRAMP_POLYGON,
          state: "skipped",
          txHash: null,
          error: "aborted_after_prior_failure",
        });
      } else if (idx < pusdEnd) {
        const sp = PUSD_SPENDERS[idx - wrapEnd];
        if (!sp) break;
        steps.push({
          kind: "erc20_approve",
          label: sp.label,
          tokenContract: PUSD_POLYGON,
          operator: sp.address,
          state: "skipped",
          txHash: null,
          error: "aborted_after_prior_failure",
        });
      } else {
        const op = CTF_OPERATORS[idx - pusdEnd];
        if (!op) break;
        steps.push({
          kind: "ctf_set_approval_for_all",
          label: op.label,
          tokenContract: CTF_POLYGON,
          operator: op.address,
          state: "skipped",
          txHash: null,
          error: "aborted_after_prior_failure",
        });
      }
    }

    if (!allOk) {
      this.log.warn(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          funder_address: address,
          step_states: steps.map((s) => s.state),
        },
        "poly.wallet.enable_trading.tx.reverted"
      );
      return { ready: false, address, polBalance, steps, readyAt: null };
    }

    const verifiedPusdAllowances = await Promise.all(
      PUSD_SPENDERS.map((spender) =>
        publicClient.readContract({
          address: PUSD_POLYGON,
          abi: erc20Abi,
          functionName: "allowance",
          args: [address, spender.address],
        })
      )
    );
    if (verifiedPusdAllowances.some((allowance) => allowance !== maxUint256)) {
      this.log.warn(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          funder_address: address,
          pusd_allowances: verifiedPusdAllowances.map(
            (allowance) => allowance === maxUint256
          ),
        },
        "poly.wallet.enable_trading.post_verify_failed"
      );
      return { ready: false, address, polBalance, steps, readyAt: null };
    }
    const readyAt = await this.stampTradingReady(
      signingContext.connectionId,
      billingAccountId,
      buildVerifiedPusdAllowanceState(address, verifiedPusdAllowances)
    );
    this.log.info(
      {
        billing_account_id: billingAccountId,
        connection_id: signingContext.connectionId,
        funder_address: address,
        work_count: workCount,
      },
      "poly.wallet.enable_trading.ok"
    );
    return { ready: true, address, polBalance, steps, readyAt };
  }

  private async submitErc20Approve(
    publicClient: PublicClient,
    walletClient: WalletClient,
    signingContext: PolyTraderSigningContext,
    billingAccountId: string,
    token: Address,
    target: { label: string; address: Address }
  ): Promise<TradingApprovalStep> {
    try {
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      const hash: Hex = await (walletClient.writeContract as any)({
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [target.address, maxUint256],
      });
      this.log.info(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          token_contract: token,
          operator: target.address,
          tx_hash: hash,
        },
        "poly.wallet.enable_trading.tx.submitted"
      );
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        confirmations: 1,
      });
      if (receipt.status !== "success") {
        return {
          kind: "erc20_approve",
          label: target.label,
          tokenContract: token,
          operator: target.address,
          state: "failed",
          txHash: hash,
          error: "tx_reverted",
        };
      }
      const after = await publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [signingContext.funderAddress, target.address],
        blockNumber: receipt.blockNumber,
      });
      if (after !== maxUint256) {
        return {
          kind: "erc20_approve",
          label: target.label,
          tokenContract: token,
          operator: target.address,
          state: "failed",
          txHash: hash,
          error: "post_verify_mismatch",
        };
      }
      this.log.info(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          token_contract: token,
          operator: target.address,
          tx_hash: hash,
          block_number: Number(receipt.blockNumber),
        },
        "poly.wallet.enable_trading.tx.confirmed"
      );
      return {
        kind: "erc20_approve",
        label: target.label,
        tokenContract: token,
        operator: target.address,
        state: "set",
        txHash: hash,
        error: null,
      };
    } catch (err) {
      return {
        kind: "erc20_approve",
        label: target.label,
        tokenContract: token,
        operator: target.address,
        state: "failed",
        txHash: null,
        error:
          err instanceof Error ? err.message.slice(0, 128) : "submit_failed",
      };
    }
  }

  private async submitCollateralWrap(
    publicClient: PublicClient,
    walletClient: WalletClient,
    signingContext: PolyTraderSigningContext,
    billingAccountId: string,
    amount: bigint
  ): Promise<TradingApprovalStep> {
    const baseStep: Omit<TradingApprovalStep, "state" | "txHash" | "error"> = {
      kind: "collateral_wrap",
      label: "Wrap USDC.e → pUSD",
      tokenContract: COLLATERAL_ONRAMP_POLYGON,
      operator: COLLATERAL_ONRAMP_POLYGON,
    };
    try {
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      const hash: Hex = await (walletClient.writeContract as any)({
        address: COLLATERAL_ONRAMP_POLYGON,
        abi: COLLATERAL_ONRAMP_WRAP_ABI,
        functionName: "wrap",
        args: [USDC_E_POLYGON, signingContext.funderAddress, amount],
      });
      this.log.info(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          amount: amount.toString(),
          tx_hash: hash,
        },
        "poly.wallet.enable_trading.wrap.submitted"
      );
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        confirmations: 1,
      });
      if (receipt.status !== "success") {
        return {
          ...baseStep,
          state: "failed",
          txHash: hash,
          error: "tx_reverted",
        };
      }
      const remaining = await publicClient.readContract({
        address: USDC_E_POLYGON,
        abi: ERC20_BALANCEOF_ABI,
        functionName: "balanceOf",
        args: [signingContext.funderAddress],
        blockNumber: receipt.blockNumber,
      });
      if (remaining > 0n) {
        return {
          ...baseStep,
          state: "failed",
          txHash: hash,
          error: "post_verify_residual_usdc_e",
        };
      }
      this.log.info(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          amount: amount.toString(),
          tx_hash: hash,
          block_number: Number(receipt.blockNumber),
        },
        "poly.wallet.enable_trading.wrap.confirmed"
      );
      return { ...baseStep, state: "set", txHash: hash, error: null };
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message.slice(0, 128) : "submit_failed";
      const errorClass =
        err && typeof err === "object" && err.constructor?.name
          ? err.constructor.name
          : undefined;
      this.log.error(
        {
          event: "poly.wallet.enable_trading.wrap.error",
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          amount: amount.toString(),
          err: errMsg,
          error_class: errorClass,
        },
        "wrap: failed"
      );
      return { ...baseStep, state: "failed", txHash: null, error: errMsg };
    }
  }

  private async submitCtfSetApproval(
    publicClient: PublicClient,
    walletClient: WalletClient,
    signingContext: PolyTraderSigningContext,
    billingAccountId: string,
    target: { label: string; address: Address }
  ): Promise<TradingApprovalStep> {
    try {
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      const hash: Hex = await (walletClient.writeContract as any)({
        address: CTF_POLYGON,
        abi: CTF_SET_APPROVAL_ABI,
        functionName: "setApprovalForAll",
        args: [target.address, true],
      });
      this.log.info(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          operator: target.address,
          tx_hash: hash,
        },
        "poly.wallet.enable_trading.tx.submitted"
      );
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        confirmations: 1,
      });
      if (receipt.status !== "success") {
        return {
          kind: "ctf_set_approval_for_all",
          label: target.label,
          tokenContract: CTF_POLYGON,
          operator: target.address,
          state: "failed",
          txHash: hash,
          error: "tx_reverted",
        };
      }
      const after = await publicClient.readContract({
        address: CTF_POLYGON,
        abi: CTF_SET_APPROVAL_ABI,
        functionName: "isApprovedForAll",
        args: [signingContext.funderAddress, target.address],
        blockNumber: receipt.blockNumber,
      });
      if (!after) {
        return {
          kind: "ctf_set_approval_for_all",
          label: target.label,
          tokenContract: CTF_POLYGON,
          operator: target.address,
          state: "failed",
          txHash: hash,
          error: "post_verify_mismatch",
        };
      }
      this.log.info(
        {
          billing_account_id: billingAccountId,
          connection_id: signingContext.connectionId,
          operator: target.address,
          tx_hash: hash,
          block_number: Number(receipt.blockNumber),
        },
        "poly.wallet.enable_trading.tx.confirmed"
      );
      return {
        kind: "ctf_set_approval_for_all",
        label: target.label,
        tokenContract: CTF_POLYGON,
        operator: target.address,
        state: "set",
        txHash: hash,
        error: null,
      };
    } catch (err) {
      return {
        kind: "ctf_set_approval_for_all",
        label: target.label,
        tokenContract: CTF_POLYGON,
        operator: target.address,
        state: "failed",
        txHash: null,
        error:
          err instanceof Error ? err.message.slice(0, 128) : "submit_failed",
      };
    }
  }

  private async stampTradingReady(
    connectionId: string,
    billingAccountId: string,
    allowanceState: VerifiedPusdAllowanceStateV1
  ): Promise<Date> {
    const readyAt = new Date();
    await this.serviceDb
      .update(polyWalletConnections)
      .set({ allowanceState, tradingApprovalsReadyAt: readyAt })
      .where(
        and(
          eq(polyWalletConnections.id, connectionId),
          eq(polyWalletConnections.billingAccountId, billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      );
    return readyAt;
  }

  // ────────────────────────────────────────────────────────────────────────
  // Typed withdrawal surface.
  // ────────────────────────────────────────────────────────────────────────

  async withdraw(
    input: PolyWalletWithdrawalInput
  ): Promise<PolyWalletWithdrawalResult> {
    const signingContext = await this.resolve(input.billingAccountId);
    if (!signingContext) {
      throw Object.assign(
        new Error("withdraw: no active connection for tenant"),
        { code: "no_connection" }
      );
    }
    if (!this.polygonRpcUrl) {
      throw Object.assign(
        new Error("withdraw: POLYGON_RPC_URL is not configured on this pod"),
        { code: "polygon_rpc_unconfigured" }
      );
    }

    const destination = getAddress(input.destination) as Address;
    const publicClient = createPublicClient({
      chain: polygon,
      transport: http(this.polygonRpcUrl),
    });
    const walletClient: WalletClient = createWalletClient({
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      account: signingContext.account as any,
      chain: polygon,
      transport: http(this.polygonRpcUrl),
    });
    const signerAddress = getAddress(signingContext.account.address);
    const usesDepositWallet =
      signerAddress.toLowerCase() !==
      signingContext.funderAddress.toLowerCase();

    if (input.asset === "usdc_e" || input.asset === "usdc") {
      const asset: Erc20WithdrawalAsset = input.asset;
      const token = ERC20_WITHDRAWAL_TOKENS[asset];
      if (usesDepositWallet) {
        return this.withdrawDepositWalletErc20({
          publicClient,
          signingContext,
          billingAccountId: input.billingAccountId,
          requestedByUserId: input.requestedByUserId,
          token,
          asset,
          deliveredAsset: asset,
          destination,
          amountAtomic: input.amountAtomic,
        });
      }
      return this.withdrawErc20({
        publicClient,
        walletClient,
        signingContext,
        billingAccountId: input.billingAccountId,
        requestedByUserId: input.requestedByUserId,
        token,
        asset,
        deliveredAsset: asset,
        destination,
        amountAtomic: input.amountAtomic,
      });
    }

    if (input.asset === "pusd") {
      if (usesDepositWallet) {
        return this.withdrawDepositWalletPusd({
          publicClient,
          signingContext,
          billingAccountId: input.billingAccountId,
          requestedByUserId: input.requestedByUserId,
          destination,
          amountAtomic: input.amountAtomic,
        });
      }
      return this.withdrawPusdViaOfframp({
        publicClient,
        walletClient,
        signingContext,
        billingAccountId: input.billingAccountId,
        requestedByUserId: input.requestedByUserId,
        destination,
        amountAtomic: input.amountAtomic,
        sourceAddress: signingContext.funderAddress,
        offrampSourceAddress: signingContext.funderAddress,
        priorTxHashes: [],
      });
    }

    if (usesDepositWallet) {
      return this.withdrawDepositWalletNative({
        publicClient,
        signingContext,
        billingAccountId: input.billingAccountId,
        requestedByUserId: input.requestedByUserId,
        destination,
        amountAtomic: input.amountAtomic,
        sweepNative: input.sweepNative ?? false,
      });
    }
    return this.withdrawNativePol({
      publicClient,
      walletClient,
      signingContext,
      billingAccountId: input.billingAccountId,
      requestedByUserId: input.requestedByUserId,
      destination,
      amountAtomic: input.amountAtomic,
      sourceAddress: signerAddress,
      sweepNative: input.sweepNative ?? false,
    });
  }

  private async withdrawDepositWalletErc20(input: {
    publicClient: PublicClient;
    signingContext: PolyTraderSigningContext;
    billingAccountId: string;
    requestedByUserId: string;
    token: Address;
    asset: Erc20WithdrawalAsset;
    deliveredAsset: Erc20WithdrawalAsset;
    destination: Address;
    amountAtomic: bigint;
  }): Promise<PolyWalletWithdrawalResult> {
    const txHash = await this.transferFromDepositWallet({
      publicClient: input.publicClient,
      signingContext: input.signingContext,
      token: input.token,
      recipient: input.destination,
      amountAtomic: input.amountAtomic,
    });
    this.logWithdrawal({
      billingAccountId: input.billingAccountId,
      connectionId: input.signingContext.connectionId,
      requestedByUserId: input.requestedByUserId,
      asset: input.asset,
      deliveredAsset: input.deliveredAsset,
      sourceAddress: input.signingContext.funderAddress,
      destination: input.destination,
      amountAtomic: input.amountAtomic,
      txHashes: [txHash],
    });
    return {
      asset: input.asset,
      deliveredAsset: input.deliveredAsset,
      sourceAddress: input.signingContext.funderAddress,
      destination: input.destination,
      amountAtomic: input.amountAtomic,
      primaryTxHash: txHash,
      txHashes: [txHash],
    };
  }

  private async withdrawDepositWalletPusd(input: {
    publicClient: PublicClient;
    signingContext: PolyTraderSigningContext;
    billingAccountId: string;
    requestedByUserId: string;
    destination: Address;
    amountAtomic: bigint;
  }): Promise<PolyWalletWithdrawalResult> {
    if (!this.unwrapDepositWalletPusd) {
      throw Object.assign(
        new Error("withdraw: Deposit Wallet pUSD offramp is unavailable"),
        { code: "deposit_wallet_action_unconfigured" }
      );
    }
    const balance = await input.publicClient.readContract({
      address: PUSD_POLYGON,
      abi: ERC20_BALANCEOF_ABI,
      functionName: "balanceOf",
      args: [input.signingContext.funderAddress],
    });
    if (balance < input.amountAtomic) {
      throw Object.assign(new Error("withdraw: insufficient pUSD balance"), {
        code: "insufficient_balance",
      });
    }
    const txHash = await this.unwrapDepositWalletPusd(
      input.signingContext.account,
      input.signingContext.clobCreds,
      {
        expectedFunderAddress: input.signingContext.funderAddress,
        recipientAddress: input.destination,
        amount: input.amountAtomic,
      }
    );
    this.logWithdrawal({
      billingAccountId: input.billingAccountId,
      connectionId: input.signingContext.connectionId,
      requestedByUserId: input.requestedByUserId,
      asset: "pusd",
      deliveredAsset: "usdc_e",
      sourceAddress: input.signingContext.funderAddress,
      destination: input.destination,
      amountAtomic: input.amountAtomic,
      txHashes: [txHash],
    });
    return {
      asset: "pusd",
      deliveredAsset: "usdc_e",
      sourceAddress: input.signingContext.funderAddress,
      destination: input.destination,
      amountAtomic: input.amountAtomic,
      primaryTxHash: txHash,
      txHashes: [txHash],
    };
  }

  private async transferFromDepositWallet(input: {
    publicClient: PublicClient;
    signingContext: PolyTraderSigningContext;
    token: Address;
    recipient: Address;
    amountAtomic: bigint;
  }): Promise<Hex> {
    if (!this.transferDepositWalletToken) {
      throw Object.assign(
        new Error("withdraw: Deposit Wallet transfer action is unavailable"),
        { code: "deposit_wallet_action_unconfigured" }
      );
    }
    const balance = await input.publicClient.readContract({
      address: input.token,
      abi: ERC20_BALANCEOF_ABI,
      functionName: "balanceOf",
      args: [input.signingContext.funderAddress],
    });
    if (balance < input.amountAtomic) {
      throw Object.assign(new Error("withdraw: insufficient token balance"), {
        code: "insufficient_balance",
      });
    }
    return this.transferDepositWalletToken(
      input.signingContext.account,
      input.signingContext.clobCreds,
      {
        expectedFunderAddress: input.signingContext.funderAddress,
        tokenAddress: input.token,
        recipientAddress: input.recipient,
        amount: input.amountAtomic,
      }
    );
  }

  private async withdrawErc20(input: {
    publicClient: PublicClient;
    walletClient: WalletClient;
    signingContext: PolyTraderSigningContext;
    billingAccountId: string;
    requestedByUserId: string;
    token: Address;
    asset: Erc20WithdrawalAsset;
    deliveredAsset: Erc20WithdrawalAsset;
    destination: Address;
    amountAtomic: bigint;
  }): Promise<PolyWalletWithdrawalResult> {
    const balance = await input.publicClient.readContract({
      address: input.token,
      abi: ERC20_BALANCEOF_ABI,
      functionName: "balanceOf",
      args: [input.signingContext.funderAddress],
    });
    if (balance < input.amountAtomic) {
      throw Object.assign(new Error("withdraw: insufficient token balance"), {
        code: "insufficient_balance",
      });
    }

    // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
    const txHash: Hex = await (input.walletClient.writeContract as any)({
      address: input.token,
      abi: erc20Abi,
      functionName: "transfer",
      args: [input.destination, input.amountAtomic],
    });
    await this.confirmWithdrawalTx(input.publicClient, txHash);
    this.logWithdrawal({
      billingAccountId: input.billingAccountId,
      connectionId: input.signingContext.connectionId,
      requestedByUserId: input.requestedByUserId,
      asset: input.asset,
      deliveredAsset: input.deliveredAsset,
      sourceAddress: input.signingContext.funderAddress,
      destination: input.destination,
      amountAtomic: input.amountAtomic,
      txHashes: [txHash],
    });
    return {
      asset: input.asset,
      deliveredAsset: input.deliveredAsset,
      sourceAddress: input.signingContext.funderAddress,
      destination: input.destination,
      amountAtomic: input.amountAtomic,
      primaryTxHash: txHash,
      txHashes: [txHash],
    };
  }

  private async withdrawPusdViaOfframp(input: {
    publicClient: PublicClient;
    walletClient: WalletClient;
    signingContext: PolyTraderSigningContext;
    billingAccountId: string;
    requestedByUserId: string;
    destination: Address;
    amountAtomic: bigint;
    sourceAddress: Address;
    offrampSourceAddress: Address;
    priorTxHashes: readonly Hex[];
  }): Promise<PolyWalletWithdrawalResult> {
    const [balance, allowance] = await Promise.all([
      input.publicClient.readContract({
        address: PUSD_POLYGON,
        abi: ERC20_BALANCEOF_ABI,
        functionName: "balanceOf",
        args: [input.offrampSourceAddress],
      }),
      input.publicClient.readContract({
        address: PUSD_POLYGON,
        abi: erc20Abi,
        functionName: "allowance",
        args: [input.offrampSourceAddress, COLLATERAL_OFFRAMP_POLYGON],
      }),
    ]);
    if (balance < input.amountAtomic) {
      throw Object.assign(new Error("withdraw: insufficient pUSD balance"), {
        code: "insufficient_balance",
      });
    }

    const txHashes: `0x${string}`[] = [...input.priorTxHashes];
    if (allowance < input.amountAtomic) {
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      const approveHash: Hex = await (input.walletClient.writeContract as any)({
        address: PUSD_POLYGON,
        abi: erc20Abi,
        functionName: "approve",
        args: [COLLATERAL_OFFRAMP_POLYGON, input.amountAtomic],
      });
      await this.confirmWithdrawalTx(input.publicClient, approveHash);
      txHashes.push(approveHash);
    }

    // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
    const unwrapHash: Hex = await (input.walletClient.writeContract as any)({
      address: COLLATERAL_OFFRAMP_POLYGON,
      abi: COLLATERAL_OFFRAMP_UNWRAP_ABI,
      functionName: "unwrap",
      args: [USDC_E_POLYGON, input.destination, input.amountAtomic],
    });
    await this.confirmWithdrawalTx(input.publicClient, unwrapHash);
    txHashes.push(unwrapHash);

    this.logWithdrawal({
      billingAccountId: input.billingAccountId,
      connectionId: input.signingContext.connectionId,
      requestedByUserId: input.requestedByUserId,
      asset: "pusd",
      deliveredAsset: "usdc_e",
      sourceAddress: input.sourceAddress,
      destination: input.destination,
      amountAtomic: input.amountAtomic,
      txHashes,
    });
    return {
      asset: "pusd",
      deliveredAsset: "usdc_e",
      sourceAddress: input.sourceAddress,
      destination: input.destination,
      amountAtomic: input.amountAtomic,
      primaryTxHash: unwrapHash,
      txHashes,
    };
  }

  private async withdrawNativePol(input: {
    publicClient: PublicClient;
    walletClient: WalletClient;
    signingContext: PolyTraderSigningContext;
    billingAccountId: string;
    requestedByUserId: string;
    destination: Address;
    amountAtomic: bigint;
    sourceAddress: Address;
    sweepNative: boolean;
  }): Promise<PolyWalletWithdrawalResult> {
    const balance = await input.publicClient.getBalance({
      address: input.sourceAddress,
    });
    const [gas, gasPrice] = await Promise.all([
      input.publicClient.estimateGas({
        account: input.sourceAddress,
        to: input.destination,
        value: input.sweepNative ? 1n : input.amountAtomic,
      }),
      input.publicClient.getGasPrice(),
    ]);
    const gasCost = gas * gasPrice;
    const amountAtomic = input.sweepNative
      ? balance > gasCost
        ? balance - gasCost
        : 0n
      : input.amountAtomic;
    const required = amountAtomic + gasCost;
    if (amountAtomic <= 0n) {
      throw Object.assign(new Error("withdraw: no POL remains after gas"), {
        code: "insufficient_balance",
      });
    }
    if (balance < required) {
      throw Object.assign(
        new Error("withdraw: insufficient POL for value plus gas"),
        {
          code: "insufficient_balance",
        }
      );
    }

    // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
    const txHash: Hex = await (input.walletClient.sendTransaction as any)({
      to: input.destination,
      value: amountAtomic,
      ...(input.sweepNative ? { gas, gasPrice } : {}),
    });
    await this.confirmWithdrawalTx(input.publicClient, txHash);
    this.logWithdrawal({
      billingAccountId: input.billingAccountId,
      connectionId: input.signingContext.connectionId,
      requestedByUserId: input.requestedByUserId,
      asset: "pol",
      deliveredAsset: "pol",
      sourceAddress: input.sourceAddress,
      destination: input.destination,
      amountAtomic,
      txHashes: [txHash],
    });
    return {
      asset: "pol",
      deliveredAsset: "pol",
      sourceAddress: input.sourceAddress,
      destination: input.destination,
      amountAtomic,
      primaryTxHash: txHash,
      txHashes: [txHash],
    };
  }

  private async withdrawDepositWalletNative(input: {
    publicClient: PublicClient;
    signingContext: PolyTraderSigningContext;
    billingAccountId: string;
    requestedByUserId: string;
    destination: Address;
    amountAtomic: bigint;
    sweepNative: boolean;
  }): Promise<PolyWalletWithdrawalResult> {
    if (!this.transferDepositWalletNative) {
      throw Object.assign(
        new Error("withdraw: Deposit Wallet native transfer is unavailable"),
        { code: "deposit_wallet_action_unconfigured" }
      );
    }
    const balance = await input.publicClient.getBalance({
      address: input.signingContext.funderAddress,
    });
    const amountAtomic = input.sweepNative ? balance : input.amountAtomic;
    if (amountAtomic <= 0n || balance < amountAtomic) {
      throw Object.assign(new Error("withdraw: insufficient POL balance"), {
        code: "insufficient_balance",
      });
    }
    const txHash = await this.transferDepositWalletNative(
      input.signingContext.account,
      input.signingContext.clobCreds,
      {
        expectedFunderAddress: input.signingContext.funderAddress,
        recipientAddress: input.destination,
        amount: amountAtomic,
      }
    );
    this.logWithdrawal({
      billingAccountId: input.billingAccountId,
      connectionId: input.signingContext.connectionId,
      requestedByUserId: input.requestedByUserId,
      asset: "pol",
      deliveredAsset: "pol",
      sourceAddress: input.signingContext.funderAddress,
      destination: input.destination,
      amountAtomic,
      txHashes: [txHash],
    });
    return {
      asset: "pol",
      deliveredAsset: "pol",
      sourceAddress: input.signingContext.funderAddress,
      destination: input.destination,
      amountAtomic,
      primaryTxHash: txHash,
      txHashes: [txHash],
    };
  }

  private async confirmWithdrawalTx(
    publicClient: PublicClient,
    txHash: Hex
  ): Promise<void> {
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash,
      confirmations: 1,
    });
    if (receipt.status !== "success") {
      throw Object.assign(new Error(`withdraw: tx reverted ${txHash}`), {
        code: "tx_reverted",
      });
    }
  }

  private logWithdrawal(input: {
    billingAccountId: string;
    connectionId: string;
    requestedByUserId: string;
    asset: PolyWalletWithdrawalAsset;
    deliveredAsset: PolyWalletDeliveredAsset;
    sourceAddress: `0x${string}`;
    destination: `0x${string}`;
    amountAtomic: bigint;
    txHashes: readonly `0x${string}`[];
  }): void {
    this.log.info(
      {
        billing_account_id: input.billingAccountId,
        connection_id: input.connectionId,
        requested_by_user_id: input.requestedByUserId,
        asset: input.asset,
        delivered_asset: input.deliveredAsset,
        source_address: input.sourceAddress,
        destination: input.destination,
        amount_atomic: input.amountAtomic.toString(),
        primary_tx_hash: input.txHashes[input.txHashes.length - 1] ?? null,
        tx_hashes: input.txHashes,
      },
      "poly.wallet.withdraw.confirmed"
    );
  }

  // ────────────────────────────────────────────────────────────────────────
  // Deferred methods — follow-up ops slices.
  // ────────────────────────────────────────────────────────────────────────

  async rotateClobCreds(input: {
    billingAccountId: string;
  }): Promise<PolyTraderSigningContext> {
    return this.serviceDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${input.billingAccountId}))`
      );

      const rows = await tx
        .select()
        .from(polyWalletConnections)
        .where(
          and(
            eq(polyWalletConnections.billingAccountId, input.billingAccountId),
            liveRow(),
            isNull(polyWalletConnections.revokedAt)
          )
        )
        .limit(1);

      const row = rows[0];
      if (!row) {
        throw Object.assign(
          new Error("rotateClobCreds: no active connection for tenant"),
          { code: "no_connection" as EnableTradingPreflightError }
        );
      }
      if (row.billingAccountId !== input.billingAccountId) {
        throw new Error(
          "tenant mismatch on rotateClobCreds connection SELECT — aborting"
        );
      }

      const aad: AeadAAD = {
        billing_account_id: row.billingAccountId,
        connection_id: row.id,
        provider: CREDENTIAL_PROVIDER,
      };
      const currentCreds = this.decryptCreds(row.clobApiKeyCiphertext, aad);
      const rawAccount = createViemAccount(this.privyClient, {
        walletId: requirePrivyWalletId(row),
        address: row.address as `0x${string}`,
        authorizationContext: this.authorizationContext,
      });
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      const account: any = rawAccount;

      const clobCreds = await this.clobCredsRotator(account, currentCreds);
      const ciphertext = aeadEncrypt(
        JSON.stringify(clobCreds),
        aad,
        this.encryptionKey
      );

      await tx
        .update(polyWalletConnections)
        .set({
          clobApiKeyCiphertext: ciphertext,
          encryptionKeyId: this.encryptionKeyId,
        })
        .where(
          and(
            eq(polyWalletConnections.id, row.id),
            eq(polyWalletConnections.billingAccountId, input.billingAccountId),
            liveRow(),
            isNull(polyWalletConnections.revokedAt)
          )
        );

      const repairFunder = resolveTradingAddress(row);
      if (!repairFunder) {
        this.log.warn(
          { event: UNPROVISIONED_EVENT, connection_id: row.id, site: "creds_repair" },
          "no funder address — refusing to repair onto the signer EOA"
        );
        throw new PolyTraderWalletUnprovisionedError(row.id);
      }
      return {
        account,
        clobCreds,
        funderAddress: repairFunder,
        connectionId: row.id,
      };
    });
  }

  // ────────────────────────────────────────────────────────────────────────
  // task.0429 — auto-wrap consent loop
  // ────────────────────────────────────────────────────────────────────────

  async wrapIdleUsdcE(billingAccountId: string): Promise<WrapIdleUsdcEResult> {
    const rows = await this.serviceDb
      .select({
        id: polyWalletConnections.id,
        billingAccountId: polyWalletConnections.billingAccountId,
        autoWrapConsentAt: polyWalletConnections.autoWrapConsentAt,
        autoWrapRevokedAt: polyWalletConnections.autoWrapRevokedAt,
        autoWrapFloorUsdceE6dp: polyWalletConnections.autoWrapFloorUsdceE6dp,
      })
      .from(polyWalletConnections)
      .where(
        and(
          eq(polyWalletConnections.billingAccountId, billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      )
      .limit(1);
    const row = rows[0];
    if (!row) {
      return {
        outcome: "skipped",
        reason: "not_provisioned",
        observedBalanceAtomic: null,
      };
    }
    if (row.billingAccountId !== billingAccountId) {
      this.log.warn(
        { billing_account_id: billingAccountId, connection_id: row.id },
        "tenant mismatch on wrapIdleUsdcE — refusing"
      );
      return {
        outcome: "skipped",
        reason: "not_provisioned",
        observedBalanceAtomic: null,
      };
    }
    if (row.autoWrapConsentAt === null || row.autoWrapRevokedAt !== null) {
      return {
        outcome: "skipped",
        reason: "no_consent",
        observedBalanceAtomic: null,
      };
    }

    const signingContext = await this.resolve(billingAccountId);
    if (!signingContext) {
      return {
        outcome: "skipped",
        reason: "not_provisioned",
        observedBalanceAtomic: null,
      };
    }
    if (!this.polygonRpcUrl) {
      throw Object.assign(
        new Error(
          "wrapIdleUsdcE: POLYGON_RPC_URL is not configured on this pod"
        ),
        { code: "polygon_rpc_unconfigured" }
      );
    }

    const publicClient = createPublicClient({
      chain: polygon,
      transport: http(this.polygonRpcUrl),
    });
    const balanceAtomic = await publicClient.readContract({
      address: USDC_E_POLYGON,
      abi: ERC20_BALANCEOF_ABI,
      functionName: "balanceOf",
      args: [signingContext.funderAddress],
    });

    if (balanceAtomic === 0n) {
      return {
        outcome: "skipped",
        reason: "no_balance",
        observedBalanceAtomic: balanceAtomic,
      };
    }
    if (balanceAtomic < row.autoWrapFloorUsdceE6dp) {
      return {
        outcome: "skipped",
        reason: "below_floor",
        observedBalanceAtomic: balanceAtomic,
      };
    }

    const signerAddress = getAddress(signingContext.account.address);
    const usesDepositWallet =
      signerAddress.toLowerCase() !==
      signingContext.funderAddress.toLowerCase();
    let txHash: Hex;
    if (usesDepositWallet) {
      if (!this.wrapDepositWalletUsdcE) {
        throw new Error(
          "wrapIdleUsdcE: Deposit Wallet gasless wrapper is not configured"
        );
      }
      // bug.5310: the USDC.e and user-funded POL live at the Deposit Wallet,
      // not at the hidden Privy signer EOA. Submit through the official
      // relayer-backed POLY_1271 workflow so the Deposit Wallet is the caller.
      txHash = await this.wrapDepositWalletUsdcE(
        signingContext.account,
        signingContext.clobCreds,
        {
          expectedFunderAddress: signingContext.funderAddress,
          amount: balanceAtomic,
        }
      );
    } else {
      const walletClient: WalletClient = createWalletClient({
        // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
        account: signingContext.account as any,
        chain: polygon,
        transport: http(this.polygonRpcUrl),
      });
      // Legacy direct-EOA connections still own their balance and gas at the
      // signer address, so their pinned direct call remains correct.
      // biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
      txHash = await (walletClient.writeContract as any)({
        address: COLLATERAL_ONRAMP_POLYGON,
        abi: COLLATERAL_ONRAMP_WRAP_ABI,
        functionName: "wrap",
        args: [USDC_E_POLYGON, signingContext.funderAddress, balanceAtomic],
      });
    }
    this.log.info(
      {
        billing_account_id: billingAccountId,
        connection_id: signingContext.connectionId,
        amount_atomic: balanceAtomic.toString(),
        tx_hash: txHash,
      },
      "poly.auto_wrap.tx.submitted"
    );
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash,
      confirmations: 1,
    });
    if (receipt.status !== "success") {
      throw new Error(`poly.auto_wrap.tx.reverted ${txHash}`);
    }
    this.log.info(
      {
        billing_account_id: billingAccountId,
        connection_id: signingContext.connectionId,
        amount_atomic: balanceAtomic.toString(),
        tx_hash: txHash,
        block_number: Number(receipt.blockNumber),
      },
      "poly.auto_wrap.tx.confirmed"
    );
    return {
      outcome: "wrapped",
      txHash,
      amountAtomic: balanceAtomic,
    };
  }

  async setAutoWrapConsent(input: {
    billingAccountId: string;
    actorKind: "user" | "agent";
    actorId: string;
    floorUsdceAtomic?: bigint;
  }): Promise<void> {
    const now = new Date();
    const result = await this.serviceDb
      .update(polyWalletConnections)
      .set({
        autoWrapConsentAt: now,
        autoWrapConsentActorKind: input.actorKind,
        autoWrapConsentActorId: input.actorId,
        autoWrapRevokedAt: null,
        ...(input.floorUsdceAtomic !== undefined
          ? { autoWrapFloorUsdceE6dp: input.floorUsdceAtomic }
          : {}),
      })
      .where(
        and(
          eq(polyWalletConnections.billingAccountId, input.billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      )
      .returning({ id: polyWalletConnections.id });
    if (result.length === 0) {
      throw Object.assign(
        new Error(
          "setAutoWrapConsent: no active connection for tenant — provision first"
        ),
        { code: "no_connection" }
      );
    }
    this.log.info(
      {
        billing_account_id: input.billingAccountId,
        connection_id: result[0]?.id,
        actor_kind: input.actorKind,
        actor_id: input.actorId,
        floor_atomic: input.floorUsdceAtomic?.toString() ?? null,
      },
      "poly.auto_wrap.consent.granted"
    );
  }

  async revokeAutoWrapConsent(input: {
    billingAccountId: string;
    actorKind: "user" | "agent";
    actorId: string;
  }): Promise<void> {
    const now = new Date();
    const result = await this.serviceDb
      .update(polyWalletConnections)
      .set({ autoWrapRevokedAt: now })
      .where(
        and(
          eq(polyWalletConnections.billingAccountId, input.billingAccountId),
          liveRow(),
          isNull(polyWalletConnections.revokedAt)
        )
      )
      .returning({ id: polyWalletConnections.id });
    this.log.info(
      {
        billing_account_id: input.billingAccountId,
        connection_id: result[0]?.id ?? null,
        actor_kind: input.actorKind,
        actor_id: input.actorId,
      },
      "poly.auto_wrap.consent.revoked"
    );
  }

  // ────────────────────────────────────────────────────────────────────────
  // Private
  // ────────────────────────────────────────────────────────────────────────

  /**
   * @param ciphertext - Nullable since 0082 (paper rows carry none). Every
   *   caller reads it off a `liveRow()`-filtered row, where the
   *   `live_requires_custody` CHECK guarantees non-null, so a NULL here is an
   *   invariant breach rather than an expected state — see
   *   `requirePrivyWalletId` for the same reasoning.
   */
  private decryptCreds(
    ciphertext: Buffer | null,
    aad: AeadAAD
  ): PolyClobApiKeyCreds {
    if (ciphertext === null) {
      throw new Error(
        `poly_wallet_connections ${aad.connection_id} is kind=privy_live with a NULL clob_api_key_ciphertext — LIVE_ROW_CUSTODY_COMPLETE violated`
      );
    }
    let plaintext: string;
    try {
      plaintext = aeadDecrypt(ciphertext, aad, this.encryptionKey);
    } catch (err: unknown) {
      // Node's AEAD failure messages ("Unsupported state or unable to
      // authenticate data") describe the cipher state, never the plaintext, so
      // they are safe to surface and are the most diagnostic signal we have.
      throw new ClobCredsDecryptError(
        "aead_decrypt",
        err instanceof Error ? err.message : "non-error thrown"
      );
    }
    let parsed: PolyClobApiKeyCreds;
    try {
      parsed = JSON.parse(plaintext) as PolyClobApiKeyCreds;
    } catch {
      // Deliberately NO message: `JSON.parse` quotes the offending input, which
      // here is decrypted credential material. The stage alone is enough to
      // pick the remedy, and leaking a secret into logs is not worth more.
      throw new ClobCredsDecryptError("json_parse", "plaintext is not JSON");
    }
    const missing = (["key", "secret", "passphrase"] as const).filter(
      (field) => !parsed[field]
    );
    if (missing.length > 0) {
      // Field NAMES only — never their values.
      throw new ClobCredsDecryptError(
        "missing_fields",
        `absent: ${missing.join(",")}`
      );
    }
    return parsed;
  }
}
