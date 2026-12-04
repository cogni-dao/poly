// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/clob`
 * Purpose: Polymarket CLOB Run-phase adapter — place / cancel / status orders. Orders are signed by ONE signer, the official `@polymarket/client` unified SDK (`v2OrderClient`); `@polymarket/clob-client-v2` is used for reads only.
 * Scope: Trade-only adapter. Constructor injects a signer, L2 API creds, host,
 *   chainId, and active funder account. Does not list markets (use the Gamma
 *   `PolymarketAdapter` for reads). Does not load env or know about Privy.
 * Invariants:
 *   - PACKAGES_NO_ENV — all config via constructor.
 *   - ONE_ORDER_SIGNER (bug.5080) — there is no clob-client-v2 `tokenID` fallback signer (it signs EIP-712 domain "2" for a CTF exchange, wrong for Protocol V2). A placement without `v2OrderClient` throws; it is never re-routed.
 *   - EXCHANGE_FROM_FILL / EXCHANGE_FROM_MARKET — an order's protocol is `intent.attributes.protocol` (decided by the caller from the target fill, zero calls) or `protocolFromEmitter(intent.attributes.exchange)`; otherwise the injected `marketProtocolResolver` keyed by condition id (`intent.attributes.condition_id`, the `market_id` suffix, or the order book's `market`). An unresolvable protocol on a configured adapter fails closed with `protocol_unavailable`, except an exit whose lookup is merely unavailable (it takes the token-id layout); an adapter without a resolver (paper read source, tests) leaves the protocol unlabelled.
 *   - V2_BUY_PREFLIGHT_FROM_CLOB — a `pm_v2` BUY reads its ExchangeV3 allowance from the `getBalanceAllowance(COLLATERAL)` response the adapter already fetches, and never adds a chain read. A missing ExchangeV3 key means "not reported" (`allowanceAtomic: null`, log phase `allowance_unreported` with the response keys), never zero; the CLOB rejection at POST is then the allowance check.
 *   - V2_PLACEMENT_SWITCH — `v2PlacementEnabled === false` refuses a NEW `pm_v2` opening order (BUY) before dispatch with `protocol_v2_placement_disabled`. A SELL (close, exit, SELL-to-close) is never gated, so a held V2 position is never trapped.
 *   - ORDER_EXCHANGE_LOGGED — `poly.clob.place` carries `protocol`, `protocol_source` and `exchange` (the contract the order is signed for).
 *   - SIGNER_VIA_LOCAL_ACCOUNT — caller passes a viem `LocalAccount` wrapped in a `WalletClient`. No custom signer port.
 *   - V2_DEPOSIT_WALLET — production injects the official unified SDK client
 *     for POLY_1271 order signing (`v2OrderClient`, the only signer).
 *   - REALIZED_FROM_TRADES (bug.5011) — status polling resolves `associate_trades`
 *     and derives cumulative shares/notional/VWAP from execution prices. The
 *     order's limit price is never reported as realized cost.
 *   - REALIZED_FROM_AMOUNTS (bug.5018) — immediate placement receipts surface
 *     `fill_price` and `total_shares` from CLOB `makingAmount`/`takingAmount`.
 *     `fees_usdc` remains undefined when the venue does not report charged USDC.
 * Side-effects: IO (HTTPS to the Polymarket CLOB).
 * @public
 */

import {
  type ApiKeyCreds,
  AssetType,
  Chain,
  ClobClient,
  OrderType,
  SignatureTypeV2,
  type Trade,
  type TickSize,
} from "@polymarket/clob-client-v2";
import { z } from "zod";

type ClobSigner = NonNullable<
  ConstructorParameters<typeof ClobClient>[0]["signer"]
>;

import type {
  GetOrderResult,
  LimitPriceTickNormalization,
  OrderIntent,
  OrderReceipt,
} from "../../domain/order.js";
import { normalizeLimitPriceToTick } from "../../domain/order.js";
import type {
  ListMarketsParams,
  NormalizedMarket,
} from "../../domain/schemas.js";
import {
  BELOW_MARKET_MIN_CODE,
  type MarketConstraints,
  type MarketProviderPort,
} from "../../port/market-provider.port.js";
import {
  type LoggerPort,
  type MetricsPort,
  noopLogger,
  noopMetrics,
} from "../../port/observability.port.js";
import {
  buySpendersFor,
  type PolymarketMarketProtocolResolver,
  type PolymarketProtocol,
  ledgerFromPositionId,
  protocolFromEmitter,
} from "./polymarket.protocol.js";

const CONDITION_ID_66 = /^0x[0-9a-fA-F]{64}$/;
const POLYMARKET_MARKET_ID_PREFIX = "prediction-market:polymarket:";

/** Outcome of `resolveProtocol`; `protocol: null` only on an adapter without a resolver. */
interface ResolvedProtocol {
  protocol: PolymarketProtocol | null;
  source: "fill" | "market" | "token_layout" | "unconfigured";
}

/** Metric names emitted by this adapter. Stable — dashboards reference these. */
export const POLY_CLOB_METRICS = {
  placeTotal: "poly_clob_place_total",
  placeDurationMs: "poly_clob_place_duration_ms",
  cancelTotal: "poly_clob_cancel_total",
  cancelDurationMs: "poly_clob_cancel_duration_ms",
  getOrderTotal: "poly_clob_get_order_total",
  getOrderDurationMs: "poly_clob_get_order_duration_ms",
  listOpenOrdersTotal: "poly_clob_list_open_orders_total",
  listOpenOrdersDurationMs: "poly_clob_list_open_orders_duration_ms",
  listOpenOrdersUnavailableTotal:
    "poly_clob_list_open_orders_unavailable_total",
} as const;

const CLOB_REDACTED = "[REDACTED]";
const CLOB_SECRET_FIELD_PATTERN =
  /(["']?(?:POLY_SIGNATURE|POLY_API_KEY|POLY_PASSPHRASE|authorization|cookie|set-cookie|api[_-]?key|apiKey|passphrase|secret|token)["']?\s*[:=]\s*)(["'])?[^"',}\]]+(\2)?/gi;
const CLOB_SDK_DIAGNOSTIC_MARKERS = [
  "[CLOB Client]",
  "[CLOB Client-v2]",
] as const;

export function sanitizeClobDiagnosticText(text: string): string {
  return text.replace(
    CLOB_SECRET_FIELD_PATTERN,
    (_match, prefix: string) => `${prefix}${CLOB_REDACTED}`
  );
}

function isClobSdkDiagnosticValue(value: unknown): boolean {
  if (typeof value === "string") {
    return CLOB_SDK_DIAGNOSTIC_MARKERS.some((marker) =>
      value.includes(marker)
    );
  }
  if (Buffer.isBuffer(value)) {
    return CLOB_SDK_DIAGNOSTIC_MARKERS.some((marker) =>
      value.includes(marker)
    );
  }
  return false;
}

function isClobSdkDiagnostic(args: readonly unknown[]): boolean {
  return args.some(isClobSdkDiagnosticValue);
}

function invokeWriteCallback(args: readonly unknown[]): void {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const candidate = args[index];
    if (typeof candidate === "function") {
      candidate();
      return;
    }
  }
}

let consoleErrorTarget: typeof console.error = console.error;
let consoleWarnTarget: typeof console.warn = console.warn;
let consoleLogTarget: typeof console.log = console.log;
let stdoutWriteTarget: typeof process.stdout.write = process.stdout.write;
let stderrWriteTarget: typeof process.stderr.write = process.stderr.write;

const suppressedConsoleError = (...args: unknown[]) => {
  if (isClobSdkDiagnostic(args)) return;
  consoleErrorTarget(...args);
};
const suppressedConsoleWarn = (...args: unknown[]) => {
  if (isClobSdkDiagnostic(args)) return;
  consoleWarnTarget(...args);
};
const suppressedConsoleLog = (...args: unknown[]) => {
  if (isClobSdkDiagnostic(args)) return;
  consoleLogTarget(...args);
};
const suppressedStdoutWrite = ((...args: unknown[]) => {
  if (isClobSdkDiagnostic(args)) {
    invokeWriteCallback(args);
    return true;
  }
  return stdoutWriteTarget.apply(process.stdout, args as never) ?? true;
}) as typeof process.stdout.write;
const suppressedStderrWrite = ((...args: unknown[]) => {
  if (isClobSdkDiagnostic(args)) {
    invokeWriteCallback(args);
    return true;
  }
  return stderrWriteTarget.apply(process.stderr, args as never) ?? true;
}) as typeof process.stderr.write;

export function installClobSdkDiagnosticSuppression(): void {
  if (console.error !== suppressedConsoleError) {
    consoleErrorTarget = console.error;
    console.error = suppressedConsoleError;
  }
  if (console.warn !== suppressedConsoleWarn) {
    consoleWarnTarget = console.warn;
    console.warn = suppressedConsoleWarn;
  }
  if (console.log !== suppressedConsoleLog) {
    consoleLogTarget = console.log;
    console.log = suppressedConsoleLog;
  }
  if (process.stdout.write !== suppressedStdoutWrite) {
    stdoutWriteTarget = process.stdout.write;
    process.stdout.write = suppressedStdoutWrite;
  }
  if (process.stderr.write !== suppressedStderrWrite) {
    stderrWriteTarget = process.stderr.write;
    process.stderr.write = suppressedStderrWrite;
  }
}

export async function withSuppressedClobSdkDiagnostics<T>(
  fn: () => Promise<T>
): Promise<T> {
  installClobSdkDiagnosticSuppression();
  return await fn();
}

export const withSanitizedClobSdkConsoleErrors =
  withSuppressedClobSdkDiagnostics;

function makeBelowMarketMinError(message: string): Error {
  const err = new Error(message);
  // Discriminator for cross-package catch blocks — `err.code` is
  // bundler-stable where `instanceof` is not.
  (err as unknown as { code: string }).code = BELOW_MARKET_MIN_CODE;
  err.name = "BelowMarketMinError";
  return err;
}

const ClobListOpenOrdersErrorShapeSchema = z
  .object({
    error: z.unknown().optional(),
    message: z.unknown().optional(),
    reason: z.unknown().optional(),
    status: z.unknown().optional(),
    code: z.unknown().optional(),
  })
  .passthrough();

const ClobListOpenOrdersResponseSchema = z.union([
  z.array(z.unknown()),
  ClobListOpenOrdersErrorShapeSchema,
  z.null(),
]);

const CLOB_SERVICE_UNAVAILABLE_CODE = "CLOB_SERVICE_UNAVAILABLE" as const;

export class ClobServiceUnavailableError extends Error {
  readonly code = CLOB_SERVICE_UNAVAILABLE_CODE;
  constructor(readonly reason: string) {
    super(`Polymarket CLOB service unavailable: ${reason}`);
    this.name = "ClobServiceUnavailableError";
  }
}

/**
 * The venue reports matched shares, but the associated trade tape is not yet
 * complete enough to prove cumulative execution consideration. Callers must
 * retry this order; they must not substitute the order's limit price.
 */
export class FillAccountingPendingError extends Error {
  readonly code = "fill_accounting_pending" as const;

  constructor(
    readonly orderId: string,
    message: string
  ) {
    super(message);
    this.name = "FillAccountingPendingError";
  }
}

function listOpenOrdersUnavailableReason(value: unknown): string {
  if (value instanceof Error) return classifyClientError(value).error_code;
  if (value === null) return "null_response";
  if (value === undefined) return "undefined_response";
  if (typeof value !== "object") return `non_object:${typeof value}`;
  const r = value as Record<string, unknown>;
  for (const key of ["error", "message", "reason", "code", "status"]) {
    const candidate = r[key];
    if (typeof candidate === "string" && candidate.length > 0) {
      return classifyRejectionMessage(candidate);
    }
  }
  return "unexpected_shape";
}

function makeInvalidPriceOrTickError(
  price: number,
  tickSize: TickSize | undefined,
  normalization: LimitPriceTickNormalization
): ClobRejectionError {
  return new ClobRejectionError(
    `PolymarketClobAdapter.placeOrder: limit_price ${price} is not representable for tickSize=${tickSize}.`,
    {
      error_code: POLY_CLOB_ERROR_CODES.invalidPriceOrTick,
      response_keys: [],
      reason: normalization.ok
        ? "unexpected_valid_normalization"
        : normalization.reason,
    }
  );
}

/**
 * `/neg-risk` and tick-size helpers sometimes return `"0"`/`"1"` or numbers —
 * `createAndPostOrder` needs a real boolean or EIP-712 targets the wrong exchange (bug.0329).
 */
export function coerceNegRiskApiValue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === true) return true;
  if (value === 0 || value === "0" || value === false) return false;
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return Boolean(value);
}

/** Placement responses may use `orderID`, `orderId`, or `order_id`. */
export function extractClobPlacedOrderId(
  response: unknown
): string | undefined {
  if (!response || typeof response !== "object") return undefined;
  const r = response as Record<string, unknown>;
  const candidates = [r.orderID, r.orderId, r.order_id];
  for (const c of candidates) {
    if (typeof c === "string" && c.length > 0) return c;
  }
  return undefined;
}

/** Default Polymarket CLOB host. */
const DEFAULT_CLOB_HOST = "https://clob.polymarket.com";

/**
 * Order-placement strategy. Caller sets `intent.attributes.placement`;
 * absent or unrecognized falls back to `"market_fok"` (legacy default —
 * agent-tool path keeps FOK semantics without changes). task.5001.
 */
export type PolyPlacement = "limit" | "market_fok";

export function readPolyPlacement(intent: OrderIntent): PolyPlacement {
  const v = intent.attributes?.placement;
  if (v === "limit" || v === "market_fok") return v;
  return intent.attributes?.post_only === true ? "limit" : "market_fok";
}

export interface PolymarketClobAdapterConfig {
  /** viem `WalletClient` (or ethers v5 `Signer`) — controls the account. */
  signer: ClobSigner;
  /** L2 API creds from `createOrDeriveApiKey` (task.0315 CP2.5). */
  creds: ApiKeyCreds;
  /** Active funder: V2 Deposit Wallet in production, signer for legacy EOA. */
  funderAddress: `0x${string}`;
  /** Override CLOB host (default: https://clob.polymarket.com). */
  host?: string;
  /** Chain id — defaults to Polygon mainnet (137). */
  chainId?: Chain;
  /** Legacy-client signature type; production V2 uses POLY_1271. */
  signatureType?: SignatureTypeV2;
  /**
   * Official unified SDK client for V2 Deposit Wallet (POLY_1271) signing.
   * ONE_ORDER_SIGNER: every placement signs through this client. Without it a
   * placement throws; the clob-client-v2 `tokenID` fallback was removed
   * (bug.5080). clob-client-v2 remains only for reads.
   */
  v2OrderClient?: PolymarketV2OrderClient;
  /**
   * Per-condition market-protocol resolver (EXCHANGE_FROM_MARKET). Share ONE
   * instance process-wide so its cache spans tenants. Absent = the adapter
   * cannot resolve a protocol for an order that carries no fill emitter and
   * leaves it unlabelled (paper read source, unit tests).
   */
  marketProtocolResolver?: Pick<PolymarketMarketProtocolResolver, "resolve">;
  /**
   * V2_PLACEMENT_SWITCH — `false` refuses every Protocol V2 (`pm_v2`) order
   * before dispatch. Default (undefined) is enabled. The node app maps
   * `POLY_V2_PLACEMENT_ENABLED` onto this.
   */
  v2PlacementEnabled?: boolean;
  /**
   * Structured-log sink. Defaults to a no-op; the node-app bootstrap should
   * pass a pino child logger bound with `{component: "poly-clob-adapter"}`.
   * Every log line carries `provider`, `chain_id`, `funder`, and — where
   * applicable — `token_id`, `client_order_id`, `order_id`, `duration_ms`.
   * On `phase: rejected|error` the line additionally carries `error_code`
   * (from `POLY_CLOB_ERROR_CODES`), `http_status`, `response_keys`, `reason`,
   * and the preflight market context (`tick_size`, `neg_risk`, plus `protocol`, `protocol_source`, `exchange`).
   */
  logger?: LoggerPort;
  /**
   * Metrics sink. Defaults to a no-op. Emits:
   *   - `poly_clob_place_total{result, error_code}` (counter; result ∈ ok|rejected|error; error_code set on non-ok)
   *   - `poly_clob_place_duration_ms{result, error_code}` (duration observation)
   *   - analogous pairs for `cancel` and `get_order` (without error_code).
   * Dashboards reference the names in `POLY_CLOB_METRICS`.
   */
  metrics?: MetricsPort;
}

interface PolymarketV2AcceptedOrder {
  readonly ok: true;
  readonly orderId: string;
  readonly status: string;
  readonly makingAmount: string;
  readonly takingAmount: string;
}

interface PolymarketV2RejectedOrder {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

type PolymarketV2OrderResponse =
  | PolymarketV2AcceptedOrder
  | PolymarketV2RejectedOrder;

export interface PolymarketV2OrderClient {
  cancelOrder?(request: { orderId: string }): Promise<unknown>;
  placeLimitOrder(request: {
    assetId: string;
    postOnly?: boolean;
    price: number | string;
    side: "BUY" | "SELL";
    size: number | string;
  }): Promise<PolymarketV2OrderResponse>;
  placeMarketOrder(
    request:
      | {
          assetId: string;
          amount: number | string;
          maxPrice?: number | string;
          orderType?: "FAK" | "FOK";
          side: "BUY";
        }
      | {
          assetId: string;
          minPrice?: number | string;
          orderType?: "FAK" | "FOK";
          shares: number | string;
          side: "SELL";
        }
  ): Promise<PolymarketV2OrderResponse>;
}

function mapV2OrderResponse(response: PolymarketV2OrderResponse): unknown {
  if (!response.ok) {
    return { success: false, errorMsg: response.message, code: response.code };
  }
  return {
    success: true,
    orderID: response.orderId,
    status: response.status,
    makingAmount: response.makingAmount,
    takingAmount: response.takingAmount,
  };
}

export interface PolymarketMarketSellParams {
  /** ERC-1155 asset id being sold. */
  tokenId: string;
  /** Exact number of outcome shares to sell. */
  shares: number;
  /**
   * 66-char condition id of the market, when the caller knows it (Data API
   * position row). Absent: the order book's `market` is used. EXCHANGE_FROM_MARKET.
   */
  conditionId?: string;
  /** Protocol the caller already decided (a fill-driven close). Wins over any lookup. */
  protocol?: string;
  /** Caller correlation key echoed in the receipt. */
  client_order_id: string;
  /** Market order execution policy. */
  orderType?: OrderType.FOK | OrderType.FAK;
}

/**
 * Polymarket CLOB Run-phase adapter.
 *
 * Conversions:
 *   - OrderIntent.size_usdc (USDC dollars) → CLOB `size` (outcome shares): `size_usdc / limit_price`.
 *   - OrderIntent.attributes.token_id (Polymarket ERC-1155 asset id) → CLOB `tokenID`. Required.
 *   - Polymarket CLOB `OrderResponse.status` → canonical `OrderStatus` via small mapping.
 *
 * NOT wired:
 *   - `listMarkets` — throws; use the Gamma `PolymarketAdapter` for reads.
 *   - Server-side `client_order_id` dedupe — Polymarket's CLOB does not accept a
 *     caller-supplied idempotency key, so the receipt's `client_order_id` echoes
 *     the intent verbatim and the caller's PK (`poly_copy_trade_fills`) is the
 *     sole dedupe gate. See task.0315 `IDEMPOTENT_BY_CLIENT_ID`.
 */
export class PolymarketClobAdapter implements MarketProviderPort {
  readonly provider = "polymarket" as const;
  private readonly client: ClobClient;
  private readonly funderAddress: `0x${string}`;
  private readonly log: LoggerPort;
  private readonly metrics: MetricsPort;
  private readonly chainId: Chain;
  private readonly v2OrderClient: PolymarketV2OrderClient | undefined;
  private readonly marketProtocolResolver:
    | Pick<PolymarketMarketProtocolResolver, "resolve">
    | undefined;
  private readonly v2PlacementEnabled: boolean | undefined;

  constructor(config: PolymarketClobAdapterConfig) {
    installClobSdkDiagnosticSuppression();
    this.funderAddress = config.funderAddress;
    this.chainId = config.chainId ?? Chain.POLYGON;
    this.v2OrderClient = config.v2OrderClient;
    this.marketProtocolResolver = config.marketProtocolResolver;
    this.v2PlacementEnabled = config.v2PlacementEnabled;
    this.client = new ClobClient({
      host: config.host ?? DEFAULT_CLOB_HOST,
      chain: this.chainId,
      signer: config.signer,
      creds: config.creds,
      signatureType: config.signatureType ?? SignatureTypeV2.EOA,
      funderAddress: config.funderAddress,
    });
    const baseLog = config.logger ?? noopLogger;
    this.log = baseLog.child({
      component: "poly-clob-adapter",
      provider: this.provider,
      chain_id: this.chainId,
      funder: this.funderAddress,
    });
    this.metrics = config.metrics ?? noopMetrics;
  }

  listMarkets(_params?: ListMarketsParams): Promise<NormalizedMarket[]> {
    return Promise.reject(
      new Error(
        "PolymarketClobAdapter does not implement listMarkets — use the Gamma PolymarketAdapter for reads."
      )
    );
  }

  /**
   * Resolve the protocol an order is signed for (EXCHANGE_FROM_FILL, then
   * EXCHANGE_FROM_MARKET). `protocol: null` only on an adapter without a
   * resolver. A configured adapter that cannot resolve throws
   * `protocol_unavailable` (UNKNOWN_PROTOCOL_IS_UNAVAILABLE), before dispatch.
   */
  private async resolveProtocol(input: {
    /** `ctf` | `pm_v2` already decided by the caller from the target fill. */
    protocol?: string | undefined;
    exchange: string | undefined;
    conditionId: string | null;
    tokenId: string;
    method: string;
    /**
     * Exits only (SELL / `sellPositionAtMarket`): when the market lookup is
     * UNAVAILABLE (CLOB error, no condition id), take the protocol from the token-id
     * layout (`ledgerFromPositionId`, zero calls) so a held position can always be
     * sold and a CTF exit gains no new dependency. A market that DISAGREES with the
     * layout (`protocol_mismatch`) or reports an unknown version still fails closed.
     */
    layoutFallback?: boolean;
  }): Promise<ResolvedProtocol> {
    if (input.protocol === "ctf" || input.protocol === "pm_v2") {
      return { protocol: input.protocol, source: "fill" };
    }
    const fromFill = protocolFromEmitter(input.exchange);
    if (fromFill !== null) return { protocol: fromFill, source: "fill" };
    const resolver = this.marketProtocolResolver;
    if (!resolver) return { protocol: null, source: "unconfigured" };
    const fromLayout = (): ResolvedProtocol | null => {
      if (input.layoutFallback !== true) return null;
      const layout = ledgerFromPositionId(input.tokenId);
      return layout === null ? null : { protocol: layout, source: "token_layout" };
    };
    if (input.conditionId === null) {
      const fallback = fromLayout();
      if (fallback) return fallback;
      throw this.makePreDispatchRejection(
        input.method,
        POLY_CLOB_ERROR_CODES.protocolUnavailable,
        "missing_condition_id"
      );
    }
    const resolution = await resolver.resolve(input.conditionId, {
      tokenId: input.tokenId,
    });
    if (!resolution.ok) {
      if (resolution.reason === "lookup_failed") {
        const fallback = fromLayout();
        if (fallback) return fallback;
      }
      throw this.makePreDispatchRejection(
        input.method,
        POLY_CLOB_ERROR_CODES.protocolUnavailable,
        resolution.reason
      );
    }
    return { protocol: resolution.protocol, source: "market" };
  }

  /**
   * A refusal raised before any venue call. Same message shape as a CLOB
   * rejection so the executor buckets it as `rejected` and position-gap's
   * `recoverableHardClobRejectionCode` recognises it as "no order created".
   */
  private makePreDispatchRejection(
    method: string,
    code: PolyClobErrorCode,
    reason: string
  ): ClobRejectionError {
    return new ClobRejectionError(
      `PolymarketClobAdapter.${method}: CLOB rejected order (error_code=${code}, response_keys=[], reason="${code}", clob_error="${reason}")`,
      { error_code: code, response_keys: [], reason }
    );
  }

  /**
   * V2_PLACEMENT_SWITCH — refuse a NEW `pm_v2` opening order (BUY) before
   * dispatch. A SELL (close, exit, SELL-to-close) is never gated, so a held V2
   * position is never trapped.
   */
  private assertV2PlacementAllowed(
    protocol: PolymarketProtocol | null,
    side: "BUY" | "SELL",
    method: string
  ): void {
    if (
      protocol === "pm_v2" &&
      side === "BUY" &&
      this.v2PlacementEnabled === false
    ) {
      throw this.makePreDispatchRejection(
        method,
        POLY_CLOB_ERROR_CODES.protocolV2PlacementDisabled,
        "POLY_V2_PLACEMENT_ENABLED=false"
      );
    }
  }

  /** ONE_ORDER_SIGNER — the only signer; its absence is a hard error, never a re-route. */
  private requireV2OrderClient(method: string): PolymarketV2OrderClient {
    if (!this.v2OrderClient) {
      throw new Error(
        `PolymarketClobAdapter.${method}: no v2OrderClient configured; the clob-client-v2 fallback signer was removed (bug.5080) and orders are never re-routed to it.`
      );
    }
    return this.v2OrderClient;
  }

  /**
   * Authenticated CLOB view of currently spendable collateral. Unlike a raw
   * ERC-20 balance this reflects CLOB-side reservations from resting orders.
   * It is a read-only preflight; callers still treat POST /order as final
   * authority for races after this snapshot.
   *
   * `intent` (optional) names the order about to be placed so the BUY spender
   * follows its protocol: a `ctf` market checks the CTF exchange (+ neg-risk
   * adapter), a `pm_v2` market checks ExchangeV3. `allowanceAtomic: null` means
   * the venue did not report the applicable allowance (V2_BUY_PREFLIGHT_FROM_CLOB):
   * the caller proceeds on balance and the POST decides. It is never zero.
   */
  async getCollateralBalanceAllowance(
    tokenId: string,
    intent?: Pick<OrderIntent, "market_id" | "attributes">
  ): Promise<{
    balanceAtomic: bigint;
    allowanceAtomic: bigint | null;
    spender: string;
    protocol?: PolymarketProtocol;
  }> {
    const [response, rawNegRisk, resolved] =
      await withSuppressedClobSdkDiagnostics(() =>
        Promise.all([
          // Polymarket's account endpoint accepts token_id only for
          // CONDITIONAL assets. COLLATERAL is wallet-wide; including an outcome
          // token makes the SDK return an HTTP error object instead of balance.
          this.client.getBalanceAllowance({
            asset_type: AssetType.COLLATERAL,
          }),
          this.client.getNegRisk(tokenId),
          this.resolveProtocol({
            protocol: intent
              ? readStringAttribute(intent, "protocol")
              : undefined,
            exchange: intent
              ? readStringAttribute(intent, "exchange")
              : undefined,
            conditionId: intent ? conditionIdFromIntent(intent) : null,
            tokenId,
            // The BUY preflight is part of the placeOrder path: its pre-dispatch
            // refusal carries the placeOrder prefix position-gap recovers on.
            method: "placeOrder",
          }),
        ])
      );
    const negRisk = coerceNegRiskApiValue(rawNegRisk);
    const requiredSpenders = buySpendersFor(resolved.protocol ?? "ctf", negRisk);
    const raw =
      response !== null && typeof response === "object"
        ? (response as unknown as {
            balance?: unknown;
            allowance?: unknown;
            allowances?: Record<string, unknown>;
          })
        : {};
    if (typeof raw.balance !== "string" || !/^\d+$/.test(raw.balance)) {
      const upstream = classifyClobFailure(response);
      this.log.warn(
        {
          event: "poly.clob.collateral_preflight",
          phase: "unavailable",
          error_code:
            POLY_CLOB_ERROR_CODES.collateralPreflightUnavailable,
          response_keys: upstream.response_keys,
          http_status: upstream.http_status ?? null,
          reason: upstream.reason ?? "missing_or_invalid_balance",
        },
        "authenticated CLOB collateral preflight unavailable; refusing order"
      );
      throw new ClobRejectionError(
        "Polymarket CLOB collateral preflight returned no atomic balance",
        {
          ...upstream,
          error_code:
            POLY_CLOB_ERROR_CODES.collateralPreflightUnavailable,
          reason: upstream.reason ?? "missing_or_invalid_balance",
        }
      );
    }
    const balanceAtomic = BigInt(raw.balance);
    const mappedAllowances = raw.allowances
      ? requiredSpenders.map((spender) => ({
          spender,
          allowance: Object.entries(raw.allowances ?? {}).find(
            ([address]) => address.toLowerCase() === spender.toLowerCase()
          )?.[1],
        }))
      : [];

    if (resolved.protocol === "pm_v2") {
      // V2_BUY_PREFLIGHT_FROM_CLOB. A V2 BUY needs exactly one spender,
      // ExchangeV3. Read it from the map; never fall back to the singular
      // `allowance` (it does not name its spender) and never parse a missing
      // key as zero.
      const spender = requiredSpenders[0] ?? "";
      const entry = mappedAllowances[0]?.allowance;
      if (entry !== undefined) {
        // A reported value is authoritative. A malformed one fails closed
        // (zero): only a MISSING key is "not reported".
        return {
          balanceAtomic,
          allowanceAtomic:
            typeof entry === "string" && /^\d+$/.test(entry)
              ? BigInt(entry)
              : 0n,
          spender,
          protocol: "pm_v2",
        };
      }
      this.log.info(
        {
          event: "poly.clob.collateral_preflight",
          phase: "allowance_unreported",
          protocol: "pm_v2",
          exchange: spender,
          reason: raw.allowances
            ? "exchange_key_missing"
            : "allowances_map_missing",
          response_keys: Object.keys(raw),
          allowance_keys: Object.keys(raw.allowances ?? {}),
        },
        "V2 BUY preflight: venue did not report the ExchangeV3 allowance; proceeding on balance, the venue decides at POST"
      );
      return {
        balanceAtomic,
        allowanceAtomic: null,
        spender,
        protocol: "pm_v2",
      };
    }

    const parsedMappedAllowances = mappedAllowances.map((entry) => ({
      spender: entry.spender,
      allowanceAtomic:
        typeof entry.allowance === "string" && /^\d+$/.test(entry.allowance)
          ? BigInt(entry.allowance)
          : 0n,
    }));
    const limitingMappedAllowance = parsedMappedAllowances.reduce<
      (typeof parsedMappedAllowances)[number] | undefined
    >(
      (limiting, current) =>
        !limiting || current.allowanceAtomic < limiting.allowanceAtomic
          ? current
          : limiting,
      undefined
    );
    const singularAllowance =
      typeof raw.allowance === "string" && /^\d+$/.test(raw.allowance)
        ? BigInt(raw.allowance)
        : 0n;
    const applicable = limitingMappedAllowance ?? {
      // The production CLOB singular response did not identify its spender.
      // For neg-risk BUYs the rejecting contract was the legacy adapter, so
      // name that fail-closed requirement instead of the exchange alone.
      spender: requiredSpenders[requiredSpenders.length - 1] ?? "",
      allowanceAtomic: singularAllowance,
    };
    return {
      balanceAtomic,
      // A neg-risk BUY needs both the exchange and the legacy adapter. Return
      // the limiting requirement so any missing map entry fail-closes before
      // POST /order instead of relying on a venue rejection.
      allowanceAtomic: applicable.allowanceAtomic,
      spender: applicable.spender,
      ...(resolved.protocol ? { protocol: resolved.protocol } : {}),
    };
  }

  async placeOrder(intent: OrderIntent): Promise<OrderReceipt> {
    const start = Date.now();
    const tokenId = readStringAttribute(intent, "token_id");
    const postOnly = intent.attributes?.post_only === true;
    const placement = postOnly ? "limit" : readPolyPlacement(intent);
    const baseFields = {
      event: "poly.clob.place",
      market_id: intent.market_id,
      outcome: intent.outcome,
      side: intent.side,
      size_usdc: intent.size_usdc,
      limit_price: intent.limit_price,
      client_order_id: intent.client_order_id,
      token_id: tokenId,
      placement,
    };
    this.log.info({ ...baseFields, phase: "start" }, "placeOrder: start");

    if (!tokenId) {
      const duration_ms = Date.now() - start;
      this.metrics.incr(POLY_CLOB_METRICS.placeTotal, {
        result: "error",
        placement,
      });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.placeDurationMs,
        duration_ms,
        { result: "error", placement }
      );
      this.log.error(
        {
          ...baseFields,
          phase: "error",
          duration_ms,
          reason: "missing_token_id",
        },
        "placeOrder: missing token_id"
      );
      throw new Error(
        "PolymarketClobAdapter.placeOrder requires intent.attributes.token_id (ERC-1155 asset id)."
      );
    }

    // Hoisted so the error path can include market context (bug.0335 — a
    // tick-size/fee-rate mismatch previously only appeared on the success log).
    let tickSize: TickSize | undefined;
    let negRisk: boolean | undefined;
    let orderTypeUsed: OrderType | undefined;
    let resolvedProtocol: ResolvedProtocol | null = null;

    try {
      // B1 — fetch the per-market tickSize (markets use 0.01 / 0.001 / 0.0001 grids;
      // a stale hardcode produces a CLOB reject). The unified SDK signer reads the
      // market's own neg-risk flag and fee rate when it signs, so the adapter no
      // longer fetches them: `neg_risk` for the logs rides the order book below.
      //
      // `orderBook.min_order_size` joins the parallel fetch for bug.0342:
      // Polymarket rejects sub-min orders with an empty `{}` body — the adapter
      // MUST pre-check before signing. The share-space guard below runs
      // regardless of whether the coordinator already scaled the intent.
      const preflight = await withSuppressedClobSdkDiagnostics(() =>
        Promise.all([
          this.client.getTickSize(tokenId),
          this.client.getOrderBook(tokenId),
        ])
      );
      tickSize = preflight[0];
      const orderBook = preflight[1];
      negRisk = negRiskFromOrderBook(orderBook);
      const normalizedPrice = normalizeLimitPriceToTick(
        intent.limit_price,
        Number(tickSize)
      );
      if (!normalizedPrice.ok) {
        throw makeInvalidPriceOrTickError(
          intent.limit_price,
          tickSize,
          normalizedPrice
        );
      }
      const limitPrice = normalizedPrice.price;
      const shareSize = intent.size_usdc / limitPrice;

      // EXCHANGE_FROM_FILL / EXCHANGE_FROM_MARKET, then the V2 kill switch.
      // Both run before anything is signed or posted.
      const orderBookMarket = (orderBook as { market?: unknown }).market;
      resolvedProtocol = await this.resolveProtocol({
        protocol: readStringAttribute(intent, "protocol"),
        exchange: readStringAttribute(intent, "exchange"),
        conditionId:
          conditionIdFromIntent(intent) ??
          (typeof orderBookMarket === "string" &&
          CONDITION_ID_66.test(orderBookMarket)
            ? orderBookMarket
            : null),
        tokenId,
        method: "placeOrder",
        layoutFallback: intent.side === "SELL",
      });
      this.assertV2PlacementAllowed(
        resolvedProtocol.protocol,
        intent.side,
        "placeOrder"
      );

      const minShares = Number(orderBook.min_order_size);
      const effectiveUsdc = shareSize * limitPrice;
      // Polymarket marketable-BUY $1 USDC notional floor is platform-level,
      // not exposed per-market. Hardcoded here; kept in lock-step with
      // getMarketConstraints.minUsdcNotional. bug.0342.
      const POLY_MARKETABLE_BUY_MIN_USDC = 1;
      // `shareSize = size_usdc / price` and `effectiveUsdc = shareSize * price`
      // is a lossy float round-trip (e.g. `1/0.09 * 0.09 = 0.9999999999999999`).
      // Compare with a 1µ-unit tolerance so intents that clear the floor by
      // design don't get bounced by precision noise. bug.0342.
      const FLOOR_EPSILON = 1e-6;
      const belowShareMin =
        Number.isFinite(minShares) && shareSize < minShares - FLOOR_EPSILON;
      // Marketable-BUY USDC floor only applies when we're crossing the spread
      // (FOK takes liquidity). A resting `mirror_limit` BUY at the target's
      // price posts as a maker — Polymarket doesn't enforce the marketable-BUY
      // $1 floor on rest-only orders.
      const belowUsdcMin =
        intent.side === "BUY" &&
        placement === "market_fok" &&
        effectiveUsdc < POLY_MARKETABLE_BUY_MIN_USDC - FLOOR_EPSILON;
      if (belowShareMin || belowUsdcMin) {
        throw makeBelowMarketMinError(
          `PolymarketClobAdapter.placeOrder: intent below market floor (gotShares=${shareSize}, minShares=${minShares}, gotUsdc=${effectiveUsdc}, minUsdc=${POLY_MARKETABLE_BUY_MIN_USDC}, tokenId=${tokenId}). Coordinator should have scaled or skipped. bug.0342.`
        );
      }

      // ONE_ORDER_SIGNER: the unified SDK signs for the market's own exchange.
      const orderClient = this.requireV2OrderClient("placeOrder");
      let response: unknown;
      if (placement === "limit") {
        orderTypeUsed = OrderType.GTC;
        response = mapV2OrderResponse(
          await orderClient.placeLimitOrder({
            assetId: tokenId,
            price: limitPrice,
            size: shareSize,
            side: intent.side,
            postOnly,
          })
        );
      } else {
        orderTypeUsed = OrderType.FOK;
        const marketAmount = intent.side === "BUY" ? effectiveUsdc : shareSize;
        response = mapV2OrderResponse(
          intent.side === "BUY"
            ? await orderClient.placeMarketOrder({
                assetId: tokenId,
                amount: marketAmount,
                maxPrice: limitPrice,
                orderType: "FOK",
                side: "BUY",
              })
            : await orderClient.placeMarketOrder({
                assetId: tokenId,
                minPrice: limitPrice,
                orderType: "FOK",
                shares: marketAmount,
                side: "SELL",
              })
        );
      }

      const receipt = mapOrderResponseToReceipt(response, intent);
      // FOK success-with-0-fill is semantically a no-match — CLOB returns
      // `{success: true, orderID, makingAmount: "0"}` when no liquidity matched
      // the FOK price cap. Without this throw, mirror pipeline records
      // `outcome=placed` for a fill that acquired zero shares, masking
      // bug.0405's documented divergence-vs-dust trade-off in dashboards.
      if (orderTypeUsed === OrderType.FOK && receipt.filled_size_usdc === 0) {
        throw new ClobRejectionError(
          "PolymarketClobAdapter.placeOrder: FOK matched zero shares (no liquidity at limit_price).",
          {
            error_code: POLY_CLOB_ERROR_CODES.fokNoMatch,
              response_keys:
                response && typeof response === "object"
                  ? Object.keys(response)
                  : [],
            reason: "fok_zero_fill",
          }
        );
      }
      const duration_ms = Date.now() - start;
      this.metrics.incr(POLY_CLOB_METRICS.placeTotal, {
        result: "ok",
        placement,
      });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.placeDurationMs,
        duration_ms,
        { result: "ok", placement }
      );
      this.log.info(
        {
          ...baseFields,
          phase: "ok",
          duration_ms,
          order_id: receipt.order_id,
          status: receipt.status,
          filled_size_usdc: receipt.filled_size_usdc,
          tick_size: tickSize,
          neg_risk: negRisk,
          normalized_limit_price: limitPrice,
          ...protocolLogFields(resolvedProtocol, negRisk),
        },
        "placeOrder: ok"
      );
      return receipt;
    } catch (err) {
      const duration_ms = Date.now() - start;
      // Rejections from mapOrderResponseToReceipt throw ClobRejectionError; other
      // thrown errors (axios non-2xx, network, etc.) come via classifyClientError.
      const details =
        err instanceof ClobRejectionError
          ? err.details
          : classifyClientError(err);
      if (
        orderTypeUsed === OrderType.FOK &&
        details.error_code === POLY_CLOB_ERROR_CODES.emptyResponse
      ) {
        details.error_code = POLY_CLOB_ERROR_CODES.fokNoMatch;
      }
      const result = err instanceof ClobRejectionError ? "rejected" : "error";
      this.metrics.incr(POLY_CLOB_METRICS.placeTotal, {
        result,
        error_code: details.error_code,
        placement,
      });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.placeDurationMs,
        duration_ms,
        { result, error_code: details.error_code, placement }
      );
      this.log.error(
        {
          ...baseFields,
          phase: result,
          duration_ms,
          tick_size: tickSize,
          neg_risk: negRisk,
          ...protocolLogFields(resolvedProtocol, negRisk),
          error_code: details.error_code,
          http_status: details.http_status,
          response_keys: details.response_keys,
          reason: details.reason,
          error_text: details.error_text,
          error_class: details.error_class,
          stack_top: details.stack_top,
        },
        `placeOrder: ${result}`
      );
      attachDetailsIfMissing(err, details);
      throw err;
    }
  }

  async sellPositionAtMarket(
    params: PolymarketMarketSellParams
  ): Promise<OrderReceipt> {
    const start = Date.now();
    const baseFields = {
      event: "poly.clob.place",
      side: "SELL" as const,
      token_id: params.tokenId,
      client_order_id: params.client_order_id,
      shares: params.shares,
      order_mode: "market",
    };
    this.log.info(
      { ...baseFields, phase: "start" },
      "sellPositionAtMarket: start"
    );

    let tickSize: TickSize | undefined;
    let negRisk: boolean | undefined;
    let resolvedProtocol: ResolvedProtocol | null = null;

    try {
      const preflight = await withSuppressedClobSdkDiagnostics(() =>
        Promise.all([
          this.client.getTickSize(params.tokenId),
          this.client.getOrderBook(params.tokenId),
        ])
      );
      tickSize = preflight[0];
      const orderBook = preflight[1];
      negRisk = negRiskFromOrderBook(orderBook);
      const minShares = Number(orderBook.min_order_size);
      if (Number.isFinite(minShares) && params.shares < minShares) {
        throw makeBelowMarketMinError(
          `PolymarketClobAdapter.sellPositionAtMarket: share balance below market floor (gotShares=${params.shares}, minShares=${minShares}, tokenId=${params.tokenId}).`
        );
      }

      // EXCHANGE_FROM_MARKET: an exit has no target fill. The condition id is
      // the caller's, else the order book's `market` (already fetched).
      const orderBookMarket = (orderBook as { market?: unknown }).market;
      resolvedProtocol = await this.resolveProtocol({
        protocol: params.protocol,
        exchange: undefined,
        conditionId:
          params.conditionId !== undefined &&
          CONDITION_ID_66.test(params.conditionId)
            ? params.conditionId
            : typeof orderBookMarket === "string" &&
                CONDITION_ID_66.test(orderBookMarket)
              ? orderBookMarket
              : null,
        tokenId: params.tokenId,
        method: "sellPositionAtMarket",
        layoutFallback: true,
      });
      // V2_PLACEMENT_SWITCH gates NEW opening orders only: an exit is never
      // gated, so a held V2 position can always be sold.

      const orderClient = this.requireV2OrderClient("sellPositionAtMarket");
      const response: unknown = mapV2OrderResponse(
        await orderClient.placeMarketOrder({
          assetId: params.tokenId,
          shares: params.shares,
          side: "SELL",
          orderType:
            (params.orderType ?? OrderType.FAK) === OrderType.FOK
              ? "FOK"
              : "FAK",
        })
      );

      const receipt = mapOrderResponseToReceipt(response, {
        provider: "polymarket",
        market_id: `prediction-market:polymarket:${params.tokenId}`,
        outcome: "EXIT",
        side: "SELL",
        size_usdc: params.shares,
        limit_price: 1,
        client_order_id: params.client_order_id,
        attributes: { token_id: params.tokenId, order_mode: "market" },
      });
      const duration_ms = Date.now() - start;
      this.metrics.incr(POLY_CLOB_METRICS.placeTotal, { result: "ok" });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.placeDurationMs,
        duration_ms,
        { result: "ok" }
      );
      this.log.info(
        {
          ...baseFields,
          phase: "ok",
          duration_ms,
          order_id: receipt.order_id,
          status: receipt.status,
          filled_size_usdc: receipt.filled_size_usdc,
          tick_size: tickSize,
          neg_risk: negRisk,
          ...protocolLogFields(resolvedProtocol, negRisk),
        },
        "sellPositionAtMarket: ok"
      );
      return receipt;
    } catch (err) {
      const duration_ms = Date.now() - start;
      const details =
        err instanceof ClobRejectionError
          ? err.details
          : classifyClientError(err);
      const result = err instanceof ClobRejectionError ? "rejected" : "error";
      this.metrics.incr(POLY_CLOB_METRICS.placeTotal, {
        result,
        error_code: details.error_code,
      });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.placeDurationMs,
        duration_ms,
        { result, error_code: details.error_code }
      );
      this.log.error(
        {
          ...baseFields,
          phase: result,
          duration_ms,
          tick_size: tickSize,
          neg_risk: negRisk,
          ...protocolLogFields(resolvedProtocol, negRisk),
          error_code: details.error_code,
          http_status: details.http_status,
          response_keys: details.response_keys,
          reason: details.reason,
          error_text: details.error_text,
        },
        `sellPositionAtMarket: ${result}`
      );
      attachDetailsIfMissing(err, details);
      throw err;
    }
  }

  async cancelOrder(orderId: string): Promise<void> {
    const start = Date.now();
    this.log.info(
      { event: "poly.clob.cancel", phase: "start", order_id: orderId },
      "cancelOrder: start"
    );
    try {
      if (this.v2OrderClient?.cancelOrder) {
        await this.v2OrderClient.cancelOrder({ orderId });
      } else {
        await withSuppressedClobSdkDiagnostics(() =>
          this.client.cancelOrder({ orderID: orderId })
        );
      }
      const duration_ms = Date.now() - start;
      this.metrics.incr(POLY_CLOB_METRICS.cancelTotal, { result: "ok" });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.cancelDurationMs,
        duration_ms,
        { result: "ok" }
      );
      this.log.info(
        {
          event: "poly.clob.cancel",
          phase: "ok",
          duration_ms,
          order_id: orderId,
        },
        "cancelOrder: ok"
      );
    } catch (err) {
      const duration_ms = Date.now() - start;
      // CLOB 404 → already canceled (or never live); idempotent success.
      // Mirrors the existing `getOrder` 404 handling. task.5001.
      const errMsg =
        err instanceof Error ? err.message.toLowerCase() : String(err);
      if (
        errMsg.includes("not found") ||
        errMsg.includes("404") ||
        errMsg.includes("order does not exist")
      ) {
        this.metrics.incr(POLY_CLOB_METRICS.cancelTotal, {
          result: "not_found",
        });
        this.metrics.observeDurationMs(
          POLY_CLOB_METRICS.cancelDurationMs,
          duration_ms,
          { result: "not_found" }
        );
        this.log.info(
          {
            event: "poly.clob.cancel",
            phase: "not_found",
            duration_ms,
            order_id: orderId,
            error_code: "not_found",
          },
          "cancelOrder: not_found (idempotent)"
        );
        return;
      }
      this.metrics.incr(POLY_CLOB_METRICS.cancelTotal, { result: "error" });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.cancelDurationMs,
        duration_ms,
        { result: "error" }
      );
      this.log.error(
        {
          event: "poly.clob.cancel",
          phase: "error",
          duration_ms,
          order_id: orderId,
          error_code: classifyClientError(err).error_code,
        },
        "cancelOrder: error"
      );
      throw err;
    }
  }

  async getOrder(orderId: string): Promise<GetOrderResult> {
    const start = Date.now();
    this.log.debug(
      { event: "poly.clob.get_order", phase: "start", order_id: orderId },
      "getOrder: start"
    );
    try {
      const open = await withSuppressedClobSdkDiagnostics(() =>
        this.client.getOrder(orderId)
      );
      // GETORDER_NEVER_NULL (task.0328 CP1): a null / empty body from the CLOB
      // means the order is not found — return the discriminant rather than null.
      // bug.5060 — the SDK returns HTTP failures (401/400/429/5xx) as an
      // `{ error, status }` object instead of throwing. Only a genuine 404 /
      // "not found" is absence; any other error object is an unavailable read
      // and must surface loudly, not masquerade as `not_found` (which the
      // reconciler logs at debug and silently skips forever).
      if (open && !open.id) {
        const errObj = open as unknown as { error?: unknown; status?: unknown };
        if (errObj.error !== undefined || typeof errObj.status === "number") {
          const text = String(
            typeof errObj.error === "string"
              ? errObj.error
              : JSON.stringify(errObj.error ?? "")
          ).toLowerCase();
          const httpStatus =
            typeof errObj.status === "number" ? errObj.status : undefined;
          if (
            httpStatus !== 404 &&
            !text.includes("not found") &&
            !text.includes("does not exist")
          ) {
            throw new Error(
              `PolymarketClobAdapter.getOrder: CLOB read failed (http_status=${httpStatus ?? "unknown"})`
            );
          }
        }
      }
      if (!open || !open.id) {
        const duration_ms = Date.now() - start;
        this.metrics.incr(POLY_CLOB_METRICS.getOrderTotal, {
          result: "not_found",
        });
        this.metrics.observeDurationMs(
          POLY_CLOB_METRICS.getOrderDurationMs,
          duration_ms,
          { result: "not_found" }
        );
        this.log.debug(
          {
            event: "poly.clob.get_order",
            phase: "not_found",
            duration_ms,
            order_id: orderId,
          },
          "getOrder: not_found"
        );
        return { status: "not_found" };
      }
      const receipt = await this.mapOrderWithRealizedTrades(open);
      const duration_ms = Date.now() - start;
      this.metrics.incr(POLY_CLOB_METRICS.getOrderTotal, { result: "ok" });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.getOrderDurationMs,
        duration_ms,
        { result: "ok" }
      );
      this.log.debug(
        {
          event: "poly.clob.get_order",
          phase: "ok",
          duration_ms,
          order_id: orderId,
          status: receipt.status,
          filled_size_usdc: receipt.filled_size_usdc,
          realized_fill_source: receipt.attributes?.realizedFillSource,
          realized_shares: receipt.total_shares,
          gross_execution_notional_usdc: receipt.filled_size_usdc,
        },
        "getOrder: ok"
      );
      return { found: receipt };
    } catch (err) {
      if (err instanceof FillAccountingPendingError) {
        const duration_ms = Date.now() - start;
        this.metrics.incr(POLY_CLOB_METRICS.getOrderTotal, {
          result: "fill_accounting_pending",
        });
        this.metrics.observeDurationMs(
          POLY_CLOB_METRICS.getOrderDurationMs,
          duration_ms,
          { result: "fill_accounting_pending" }
        );
        this.log.warn(
          {
            event: "poly.clob.get_order",
            phase: "fill_accounting_pending",
            duration_ms,
            order_id: orderId,
            error_code: err.code,
            reason: err.message,
          },
          "getOrder: fill accounting pending"
        );
        throw err;
      }
      // 404-style errors from the CLOB client surface as thrown errors with
      // messages like "Order not found" or HTTP 404. Treat those as not_found
      // rather than hard errors — the order may have been purged from CLOB.
      const errMsg =
        err instanceof Error ? err.message.toLowerCase() : String(err);
      if (
        errMsg.includes("not found") ||
        errMsg.includes("404") ||
        errMsg.includes("order does not exist")
      ) {
        const duration_ms = Date.now() - start;
        this.metrics.incr(POLY_CLOB_METRICS.getOrderTotal, {
          result: "not_found",
        });
        this.metrics.observeDurationMs(
          POLY_CLOB_METRICS.getOrderDurationMs,
          duration_ms,
          { result: "not_found" }
        );
        this.log.debug(
          {
            event: "poly.clob.get_order",
            phase: "not_found",
            duration_ms,
            order_id: orderId,
            error_code: "not_found",
          },
          "getOrder: not_found (CLOB 404)"
        );
        return { status: "not_found" };
      }
      const duration_ms = Date.now() - start;
      this.metrics.incr(POLY_CLOB_METRICS.getOrderTotal, { result: "error" });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.getOrderDurationMs,
        duration_ms,
        { result: "error" }
      );
      this.log.error(
        {
          event: "poly.clob.get_order",
          phase: "error",
          duration_ms,
          order_id: orderId,
          error_code: classifyClientError(err).error_code,
        },
        "getOrder: error"
      );
      throw err;
    }
  }

  private async mapOrderWithRealizedTrades(
    open: ClobOpenOrderLike
  ): Promise<OrderReceipt> {
    const matchedShares = Number(open.size_matched);
    if (!Number.isFinite(matchedShares) || matchedShares < 0) {
      throw new FillAccountingPendingError(
        open.id,
        `PolymarketClobAdapter.getOrder: invalid matched shares for ${open.id}`
      );
    }
    if (matchedShares === 0) return mapOpenOrderToReceipt(open);

    const tradeIds = [
      ...new Set(
        (open.associate_trades ?? []).filter(
          (tradeId): tradeId is string =>
            typeof tradeId === "string" && tradeId.length > 0
        )
      ),
    ];
    if (tradeIds.length === 0) {
      throw new FillAccountingPendingError(
        open.id,
        `PolymarketClobAdapter.getOrder: matched order ${open.id} has no associated trades`
      );
    }

    const pages: Trade[][] = [];
    const maxConcurrentTradeReads = 4;
    for (let offset = 0; offset < tradeIds.length; offset += maxConcurrentTradeReads) {
      pages.push(
        ...(await Promise.all(
          tradeIds.slice(offset, offset + maxConcurrentTradeReads).map((tradeId) =>
            withSuppressedClobSdkDiagnostics(() =>
              this.client.getTrades({ id: tradeId }, true)
            )
          )
        ))
      );
    }
    const requested = new Set(tradeIds);
    const tradesById = new Map<string, Trade>();
    for (const trade of pages.flat()) {
      if (!requested.has(trade.id)) continue;
      if (tradesById.has(trade.id)) {
        throw new FillAccountingPendingError(
          open.id,
          `PolymarketClobAdapter.getOrder: duplicate associated trade ${trade.id} for ${open.id}`
        );
      }
      tradesById.set(trade.id, trade);
    }
    if (tradesById.size !== tradeIds.length) {
      throw new FillAccountingPendingError(
        open.id,
        `PolymarketClobAdapter.getOrder: incomplete associated trade IDs for ${open.id} (expected=${tradeIds.length}, observed=${tradesById.size})`
      );
    }
    const trades = tradeIds.map((tradeId) => tradesById.get(tradeId) as Trade);
    const realized = aggregateRealizedFillForOrder(open.id, trades);
    if (
      !realized ||
      Math.abs(realized.totalShares - matchedShares) >
        Math.max(1e-6, matchedShares * 1e-9)
    ) {
      throw new FillAccountingPendingError(
        open.id,
        `PolymarketClobAdapter.getOrder: incomplete realized trades for ${open.id} (matched=${matchedShares}, observed=${realized?.totalShares ?? 0})`
      );
    }
    return mapOpenOrderToReceipt(open, realized);
  }

  async listOpenOrders(params?: {
    tokenId?: string;
    market?: string;
  }): Promise<OrderReceipt[]> {
    const start = Date.now();
    const apiParams: { asset_id?: string; market?: string } = {};
    if (params?.tokenId) apiParams.asset_id = params.tokenId;
    if (params?.market) apiParams.market = params.market;
    this.log.debug(
      {
        event: "poly.clob.list_open_orders",
        phase: "start",
        token_id: params?.tokenId,
        market: params?.market,
      },
      "listOpenOrders: start"
    );
    try {
      const open = await withSuppressedClobSdkDiagnostics(() =>
        this.client.getOpenOrders(apiParams)
      );
      const parsed = ClobListOpenOrdersResponseSchema.safeParse(open);
      if (!parsed.success || !Array.isArray(parsed.data)) {
        return this.handleListOpenOrdersUnavailable(start, {
          source: "response",
          reason: listOpenOrdersUnavailableReason(open),
          response_keys:
            open && typeof open === "object" ? Object.keys(open) : [],
        });
      }
      const rows: OrderReceipt[] = parsed.data.map((order) =>
        mapOpenOrderToReceipt(order as ClobOpenOrderLike)
      );
      const duration_ms = Date.now() - start;
      this.metrics.incr(POLY_CLOB_METRICS.listOpenOrdersTotal, {
        result: "ok",
      });
      this.metrics.observeDurationMs(
        POLY_CLOB_METRICS.listOpenOrdersDurationMs,
        duration_ms,
        { result: "ok" }
      );
      this.log.debug(
        {
          event: "poly.clob.list_open_orders",
          phase: "ok",
          duration_ms,
          count: rows.length,
        },
        "listOpenOrders: ok"
      );
      return rows;
    } catch (err) {
      return this.handleListOpenOrdersUnavailable(start, {
        source: "throw",
          reason: listOpenOrdersUnavailableReason(err),
        error_class:
          err && typeof err === "object" && err.constructor?.name
            ? err.constructor.name
            : undefined,
      });
    }
  }

  private handleListOpenOrdersUnavailable(
    start: number,
    details: {
      source: "response" | "throw";
      reason: string;
      response_keys?: string[];
      error_class?: string;
    }
  ): OrderReceipt[] {
    const duration_ms = Date.now() - start;
    this.metrics.incr(POLY_CLOB_METRICS.listOpenOrdersTotal, {
      result: "degraded",
    });
    this.metrics.incr(POLY_CLOB_METRICS.listOpenOrdersUnavailableTotal, {
      reason: details.reason,
    });
    this.metrics.observeDurationMs(
      POLY_CLOB_METRICS.listOpenOrdersDurationMs,
      duration_ms,
      { result: "degraded" }
    );
    this.log.warn(
      {
        event: "poly.clob.list_open_orders",
        phase: "unavailable",
        degraded: true,
        duration_ms,
        reason: details.reason,
        source: details.source,
        response_keys: details.response_keys ?? [],
        ...(details.error_class ? { error_class: details.error_class } : {}),
      },
      "listOpenOrders: unavailable"
    );
    return [];
  }

  /**
   * Fetch `min_order_size` from the token's order book. Polymarket exposes
   * market-min on `OrderBookSummary.min_order_size` (string; verified on SDK
   * 5.8.1 `types.d.ts`). bug.0342.
   */
  async getMarketConstraints(
    tokenId: string,
    placement: "market_fok" | "limit" = "market_fok"
  ): Promise<MarketConstraints> {
    const start = Date.now();
    try {
      const [book, rawTickSize] = await withSuppressedClobSdkDiagnostics(() =>
        Promise.all([
          this.client.getOrderBook(tokenId),
          this.client.getTickSize(tokenId),
        ])
      );
      const minShares = Number(book.min_order_size);
      const tickSize = Number(rawTickSize);
      if (!Number.isFinite(minShares) || minShares <= 0) {
        throw new Error(
          `PolymarketClobAdapter.getMarketConstraints: unexpected min_order_size=${book.min_order_size} for token ${tokenId}`
        );
      }
      if (!Number.isFinite(tickSize) || tickSize <= 0 || tickSize >= 1) {
        throw new Error(
          `PolymarketClobAdapter.getMarketConstraints: unexpected tickSize=${rawTickSize} for token ${tokenId}`
        );
      }
      // Polymarket platform rule: market-FOK BUY orders must be ≥ $1 USDC
      // notional. Limit-GTC orders use the book's share minimum instead. This
      // is a platform constant (not a per-market field exposed by the SDK),
      // hardcoded here so callers can pre-scale the matching order form.
      // Observed live on candidate-a 2026-04-21: "invalid amount for a
      // marketable BUY order ($0.9996), min size: $1".
      const POLY_MARKETABLE_BUY_MIN_USDC = 1;
      const minUsdcNotional =
        placement === "market_fok" ? POLY_MARKETABLE_BUY_MIN_USDC : undefined;
      const duration_ms = Date.now() - start;
      this.log.debug(
        {
          event: "poly.clob.get_market_constraints",
          phase: "ok",
          duration_ms,
          token_id: tokenId,
          min_shares: minShares,
          tick_size: tickSize,
          placement,
          ...(minUsdcNotional === undefined
            ? {}
            : { min_usdc_notional: minUsdcNotional }),
        },
        "getMarketConstraints: ok"
      );
      return {
        minShares,
        tickSize,
        ...(minUsdcNotional === undefined ? {} : { minUsdcNotional }),
      };
    } catch (err) {
      const duration_ms = Date.now() - start;
      this.log.error(
        {
          event: "poly.clob.get_market_constraints",
          phase: "error",
          duration_ms,
          token_id: tokenId,
          error_code: classifyClientError(err).error_code,
        },
        "getMarketConstraints: error"
      );
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Mapping helpers (exported for unit tests)
// ---------------------------------------------------------------------------

function readStringAttribute(
  intent: Pick<OrderIntent, "attributes">,
  key: string
): string | undefined {
  const value = intent.attributes?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The 66-char condition id an intent trades: `attributes.condition_id`, else the
 * `market_id` suffix. `null` when neither is a condition id (the caller may
 * still have the order book's `market`).
 */
export function conditionIdFromIntent(
  intent: Pick<OrderIntent, "market_id" | "attributes">
): string | null {
  const fromAttribute = readStringAttribute(intent, "condition_id");
  if (fromAttribute && CONDITION_ID_66.test(fromAttribute)) {
    return fromAttribute;
  }
  const suffix = intent.market_id.startsWith(POLYMARKET_MARKET_ID_PREFIX)
    ? intent.market_id.slice(POLYMARKET_MARKET_ID_PREFIX.length)
    : intent.market_id;
  return CONDITION_ID_66.test(suffix) ? suffix : null;
}

/** The order book's own neg-risk flag (no extra call); `undefined` when the book omits it. */
function negRiskFromOrderBook(orderBook: unknown): boolean | undefined {
  const raw = (orderBook as { neg_risk?: unknown } | null)?.neg_risk;
  return raw === undefined || raw === null
    ? undefined
    : coerceNegRiskApiValue(raw);
}

/** `protocol` + `exchange` (the contract the order is signed for) for `poly.clob.place`. */
function protocolLogFields(
  resolved: ResolvedProtocol | null,
  negRisk: boolean | undefined
): Record<string, unknown> {
  if (resolved === null) return {};
  return {
    protocol: resolved.protocol ?? "unknown",
    protocol_source: resolved.source,
    // A `ctf` order's exchange depends on the neg-risk flag; unknown flag = null.
    exchange:
      resolved.protocol === null ||
      (resolved.protocol === "ctf" && negRisk === undefined)
        ? null
        : (buySpendersFor(resolved.protocol, negRisk === true)[0] ?? null),
  };
}

/**
 * Normalize a Polymarket CLOB status string to the canonical `OrderStatus`.
 * Polymarket's live statuses include: `live`, `unmatched`, `matched`, `canceled`,
 * `error`, etc. Unknown values collapse to `pending`; the raw string is preserved
 * on the receipt under `attributes.rawStatus` for debugging.
 */
export function normalizePolymarketStatus(raw: string): OrderReceipt["status"] {
  const lowered = raw.toLowerCase();
  if (lowered === "filled" || lowered === "matched") return "filled";
  if (lowered === "live" || lowered === "placed" || lowered === "unmatched")
    return "open";
  if (lowered === "canceled" || lowered === "cancelled") return "canceled";
  if (lowered === "error" || lowered === "failed") return "error";
  if (lowered.includes("partial")) return "partial";
  return "pending";
}

interface ClobOrderResponseLike {
  orderID?: string;
  orderId?: string;
  order_id?: string;
  status?: string;
  success?: boolean;
  errorMsg?: string;
  /**
   * Rejection payloads observed live on candidate-a 2026-04-21 carry `{error, status}`
   * rather than the documented `{success, errorMsg, orderID}` shape. `classifyClobFailure`
   * reads `errorMsg` then falls back to `error` / `message`. Keep both typed so new call
   * paths don't regress on the discovered shape.
   */
  error?: string;
  message?: string;
  makingAmount?: string;
  takingAmount?: string;
  /**
   * Realized fee in USDC (bug.5018). Prod Polymarket OrderResponse does NOT
   * surface this today — it's a settlement-time concept, often 0 on prod.
   * Typed optional so the adapter passes it through if the upstream ever
   * surfaces it (and so the equivalence-test stub can populate it). The
   * adapter does NOT default this to 0 — undefined means "not surfaced",
   * distinct from "zero fee".
   */
  fee?: string | number;
  transactionsHashes?: string[];
}

/**
 * Enum of known CLOB rejection classes. Logged as `error_code` on the adapter
 * error event and as a metric label. Expand the switch in `classifyClobFailure`
 * when a new signature shows up in Loki and we decide it's worth alerting on.
 */
export const POLY_CLOB_ERROR_CODES = {
  insufficientBalance: "insufficient_balance",
  insufficientAllowance: "insufficient_allowance",
  staleApiKey: "stale_api_key",
  invalidSignature: "invalid_signature",
  invalidPriceOrTick: "invalid_price_or_tick",
  /**
   * Order size below the market's minimum (per-market, dynamic). CLOB returns
   * messages like `"Size (1.58) lower than the minimum: 5"` or `"invalid
   * amount for a marketable BUY order ($0.9996), min size: $1"`. Pair with
   * bug.0342 (dynamic scale-up-to-min).
   */
  belowMinOrderSize: "below_min_order_size",
  /**
   * FOK (Fill-Or-Kill) order could not be fully matched at submission. The
   * order was rejected atomically — nothing settled. This is a CLEAN SKIP:
   * the coordinator should mark the fill as `placement_failed` with no retry
   * (next signal from the target re-enters the pipeline). Distinct from
   * `belowMinOrderSize` (intent-shape problem) and `emptyResponse` (which
   * could mean a CLOB-internal error). bug.0405 FILL_NEVER_BELOW_FLOOR.
   */
  fokNoMatch: "fok_no_match",
  emptyResponse: "empty_response",
  httpError: "http_error",
  collateralPreflightUnavailable: "collateral_preflight_unavailable",
  /**
   * bug.5080 — pre-dispatch refusals raised by the adapter itself. No order
   * reached the venue, so a position-gap ambiguity carrying either code is a
   * known rejection (`recoverableHardClobRejectionCode`).
   */
  protocolV2PlacementDisabled: "protocol_v2_placement_disabled",
  protocolUnavailable: "protocol_unavailable",
  unknown: "unknown",
} as const;
export type PolyClobErrorCode =
  (typeof POLY_CLOB_ERROR_CODES)[keyof typeof POLY_CLOB_ERROR_CODES];

export interface ClobFailureDetails {
  error_code: PolyClobErrorCode;
  /** Keys present on the response body — useful when CLOB returns an unexpected shape. */
  response_keys: string[];
  /** HTTP status if the underlying client threw an axios-like error. */
  http_status?: number;
  /** Short operator-facing reason text, truncated. Never contains user content. */
  reason?: string;
  /**
   * JS error constructor name when an Error was thrown (`TypeError`, `AxiosError`,
   * `ZodError`, `ClobRejectionError`, etc.). Always set when `classifyClientError`
   * was the source — distinguishes "thrown JS error inside the SDK" from "CLOB
   * returned a structured rejection body" without relying on `error_code`.
   */
  error_class?: string;
  /**
   * First stack frame of a thrown Error, truncated. Surfaces "where the throw
   * happened" so operators can tell e.g. an SDK-internal `TypeError` from an
   * adapter-side classification miss.
   */
  stack_top?: string;
  /**
   * RAW_REJECTION_TEXT_IS_LOG_ONLY (bug.5256) — the CLOB's own error text,
   * truncated to `MAX_ERROR_TEXT_LEN`. `clob-client-v2` swallows non-2xx
   * responses into `{error, status}` (see `errorHandling` in its
   * `http-helpers`), so `error_code: "unknown"` used to be a dead end: the one
   * string that says WHY was classified and then dropped. Emitted on the
   * `poly.clob.place` error log so `unknown` rejections are diagnosable from
   * Loki alone. NOT persisted to the `poly_copy_trade_decisions` receipt —
   * https://cognidao.org/knowledge/node-observability-finish-pass keeps raw SDK text out of durable rows.
   */
  error_text?: string;
}

export class ClobRejectionError extends Error {
  readonly details: ClobFailureDetails;
  constructor(message: string, details: ClobFailureDetails) {
    super(message);
    this.name = "ClobRejectionError";
    this.details = details;
  }
}

function classifyRejectionMessage(msg: string): PolyClobErrorCode {
  const lowered = msg.toLowerCase();
  // Polymarket prefixes both failure variants with the same
  // "not enough balance / allowance" text. Classify the specific clause
  // first or every allowance failure is swallowed by "not enough balance".
  if (
    lowered.includes("allowance is not enough") ||
    lowered.includes("insufficient allowance") ||
    /allowance:\s*0(?:\D|$)/.test(lowered)
  )
    return POLY_CLOB_ERROR_CODES.insufficientAllowance;
  if (
    lowered.includes("balance is not enough") ||
    lowered.includes("not enough balance") ||
    lowered.includes("insufficient funds")
  )
    return POLY_CLOB_ERROR_CODES.insufficientBalance;
  if (lowered.includes("allowance"))
    return POLY_CLOB_ERROR_CODES.insufficientAllowance;
  if (
    lowered.includes("invalid api key") ||
    lowered.includes("api key") ||
    lowered.includes("unauthorized") ||
    lowered.includes("forbidden")
  )
    return POLY_CLOB_ERROR_CODES.staleApiKey;
  if (lowered.includes("signature"))
    return POLY_CLOB_ERROR_CODES.invalidSignature;
  // Min-order-size signatures observed live on candidate-a (bug.0342):
  //   "Size (1.58) lower than the minimum: 5"
  //   "invalid amount for a marketable BUY order ($0.9996), min size: $1"
  if (
    lowered.includes("minimum") ||
    lowered.includes("min size") ||
    lowered.includes("invalid amount")
  )
    return POLY_CLOB_ERROR_CODES.belowMinOrderSize;
  if (lowered.includes("tick") || lowered.includes("price"))
    return POLY_CLOB_ERROR_CODES.invalidPriceOrTick;
  return POLY_CLOB_ERROR_CODES.unknown;
}

/**
 * Extract a structured failure summary from whatever CLOB returned. Used to
 * replace the ad-hoc `(success=undefined, orderID=<missing>, errorMsg="")`
 * string — that format dropped the HTTP status, response shape, and any
 * fields outside the 4-prop `ClobOrderResponseLike` interface, which made
 * silent rejects (bug.0335) indistinguishable in Loki.
 *
 * `response_keys` captures the top-level field names so we can tell a bare
 * `{}` from a `{error, code}` shape without dumping payload contents.
 */
export function classifyClobFailure(response: unknown): ClobFailureDetails {
  if (response == null || typeof response !== "object") {
    return {
      error_code: POLY_CLOB_ERROR_CODES.emptyResponse,
      response_keys: [],
      reason:
        response == null ? "null_response" : `non_object:${typeof response}`,
    };
  }
  const r = response as Record<string, unknown>;
  const response_keys = Object.keys(r);
  const errorText = readClobErrorText(r);
  if (response_keys.length === 0) {
    return {
      error_code: POLY_CLOB_ERROR_CODES.emptyResponse,
      response_keys,
    };
  }
  const error_code = errorText
    ? classifyRejectionMessage(errorText)
    : POLY_CLOB_ERROR_CODES.emptyResponse;
  const reason = errorText
    ? error_code
    : `empty_error_fields:[${response_keys.join(",")}]`;
  // `clob-client-v2` stuffs the HTTP status of a swallowed axios error onto
  // `status` alongside `error`. Surface it so an edge/geo/auth block (403)
  // is distinguishable from a CLOB-side validation reject (400).
  const http_status = typeof r.status === "number" ? r.status : undefined;
  return {
    error_code,
    response_keys,
    reason,
    ...(http_status !== undefined ? { http_status } : {}),
    ...(errorText !== "" ? { error_text: errorText } : {}),
  };
}

/** Cap on `error_text` — enough for a CLOB message or an edge-block body prefix. */
const MAX_ERROR_TEXT_LEN = 300;

/**
 * Pull the CLOB's error text out of a rejection body, whatever shape it took.
 * Polymarket's own rejects are `{errorMsg}`; `clob-client-v2` wraps non-2xx
 * responses as `{error, status}` where `error` is either the raw string body
 * (plain-text / HTML edge blocks) or the upstream JSON object. The object case
 * is JSON-stringified rather than dropped — dropping it is what made
 * `reason: "unknown"` undiagnosable.
 */
function readClobErrorText(r: Record<string, unknown>): string {
  for (const candidate of [r.errorMsg, r.error, r.message]) {
    if (typeof candidate === "string" && candidate !== "") {
      return candidate.slice(0, MAX_ERROR_TEXT_LEN);
    }
    if (candidate !== null && typeof candidate === "object") {
      try {
        return JSON.stringify(candidate).slice(0, MAX_ERROR_TEXT_LEN);
      } catch {
        return "unserializable_error_object";
      }
    }
  }
  return "";
}

/**
 * Build a `ClobFailureDetails` from a thrown error (pre-`mapOrderResponseToReceipt`
 * — e.g. an axios error from `createAndPostOrder`). Looks for axios shape
 * (`err.response.{status,data}`) and falls back to message-classification.
 */
export function classifyClientError(err: unknown): ClobFailureDetails {
  const anyErr = err as {
    response?: { status?: unknown; data?: unknown };
    message?: unknown;
    stack?: unknown;
  } | null;
  const http_status =
    typeof anyErr?.response?.status === "number"
      ? anyErr.response.status
      : undefined;
  const message =
    typeof anyErr?.message === "string" ? anyErr.message : String(err);
  const error_class =
    err && typeof err === "object" && err.constructor?.name
      ? err.constructor.name
      : undefined;
  const stack_top =
    typeof anyErr?.stack === "string"
      ? (anyErr.stack.split("\n")[1] ?? "").trim().slice(0, 200) || undefined
      : undefined;
  const enrich = <T extends ClobFailureDetails>(d: T): T => ({
    ...d,
    ...(error_class !== undefined ? { error_class } : {}),
    ...(stack_top !== undefined ? { stack_top } : {}),
  });

  if (http_status === 401 || http_status === 403) {
    return enrich({
      error_code: POLY_CLOB_ERROR_CODES.staleApiKey,
      response_keys: [],
      ...(http_status !== undefined ? { http_status } : {}),
      reason: "unauthorized_or_forbidden",
    });
  }

  const data = anyErr?.response?.data;
  if (data && typeof data === "object" && Object.keys(data).length > 0) {
    const fromBody = classifyClobFailure(data);
    return enrich({
      ...fromBody,
      ...(http_status !== undefined ? { http_status } : {}),
    });
  }

  const error_code = http_status
    ? POLY_CLOB_ERROR_CODES.httpError
    : classifyRejectionMessage(message);
  return enrich({
    error_code,
    response_keys: [],
    ...(http_status !== undefined ? { http_status } : {}),
    reason: error_code,
  });
}

/**
 * Stamp `classifyClientError`'s structured details onto a thrown err so
 * upstream callers (mirror-pipeline `placement_failed` receipt) can read
 * what the adapter already classified. ClobRejectionError already carries
 * `.details`; this is for the axios / network / generic Error branch where
 * the adapter would otherwise log the details and throw the raw err.
 * No-op on non-objects and frozen errors.
 */
function attachDetailsIfMissing(err: unknown, details: ClobFailureDetails) {
  if (
    err == null ||
    typeof err !== "object" ||
    err instanceof ClobRejectionError ||
    "details" in err
  ) {
    return;
  }
  try {
    (err as { details?: ClobFailureDetails }).details = details;
  } catch {
    // frozen / sealed err — nothing to do, log line already carried details
  }
}

export function mapOrderResponseToReceipt(
  response: unknown,
  intent: OrderIntent
): OrderReceipt {
  const r = response as ClobOrderResponseLike;
  const placedOrderId = extractClobPlacedOrderId(response);
  // B2 — Polymarket returns `{success: false, errorMsg, orderID: "..."}` for
  // rejections (orderID can be populated even when the order was not accepted).
  // Treat an explicit `success === false` as a hard failure regardless of orderID.
  if (r.success === false || !placedOrderId) {
    const details = classifyClobFailure(response);
    throw new ClobRejectionError(
      // RAW_TEXT_RIDES_THE_MESSAGE (bug.5256) — `error_text` is appended to the
      // message, not just carried on `details`, because the message is what
      // reaches the two surfaces an operator actually reads: the pipeline's
      // `poly.mirror.decision` `errorMessage` field (bug.5060) and the durable
      // `poly_copy_trade_fills.error` column via `markError`. Without it, the
      // CLOB's own words live only on the sibling `poly.clob.place` line and
      // never reach the ledger row a dashboard could render.
      `PolymarketClobAdapter.placeOrder: CLOB rejected order (error_code=${details.error_code}, response_keys=[${details.response_keys.join(",")}], reason="${details.reason ?? ""}", clob_error="${details.error_text ?? ""}")`,
      details
    );
  }

  const rawStatus = r.status ?? "pending";
  const status = normalizePolymarketStatus(rawStatus);

  // B6 — Polymarket CLOB OrderResponse returns makingAmount/takingAmount as
  // DECIMAL USDC strings (e.g. "4.98473"), not atomic 1e6 units. An earlier
  // revision divided by 1,000,000 and produced filled_size_usdc off by a
  // factor of ~1M (observed live on 2026-04-17 fill 0x61f7ae0d…b58a).
  // For BUY, makingAmount is USDC paid; takingAmount is shares received.
  // For SELL, makingAmount is shares given; takingAmount is USDC received.
  const usdcRaw = intent.side === "BUY" ? r.makingAmount : r.takingAmount;
  const sharesRaw = intent.side === "BUY" ? r.takingAmount : r.makingAmount;
  const filled_size_usdc = usdcRaw ? Number(usdcRaw) : 0;

  // bug.5018 — surface realized fill data on the wire (was: dropped).
  // fill_price is VWAP (USDC / shares); only populated when a real match
  // occurred. Otherwise (status pending / no fill yet) leave undefined.
  const sharesNum = sharesRaw ? Number(sharesRaw) : 0;
  const isRealizedFill =
    filled_size_usdc > 0 &&
    Number.isFinite(sharesNum) &&
    sharesNum > 0;
  const fill_price = isRealizedFill ? filled_size_usdc / sharesNum : undefined;
  const total_shares = isRealizedFill ? sharesNum : undefined;
  // Prod CLOB OrderResponse does not surface fees today — undefined when
  // absent. Stub fixtures (adapter-equivalence test) may inject `fee`.
  const fees_usdc =
    r.fee != null && Number.isFinite(Number(r.fee))
      ? Number(r.fee)
      : undefined;

  return {
    order_id: placedOrderId,
    client_order_id: intent.client_order_id,
    status,
    filled_size_usdc,
    ...(fill_price !== undefined ? { fill_price } : {}),
    ...(total_shares !== undefined ? { total_shares } : {}),
    ...(fees_usdc !== undefined ? { fees_usdc } : {}),
    submitted_at: new Date().toISOString(),
    attributes: {
      rawStatus,
      success: r.success,
      transactionsHashes: r.transactionsHashes ?? [],
    },
  };
}

interface ClobOpenOrderLike {
  id: string;
  status: string;
  side: string;
  original_size: string;
  size_matched: string;
  price: string;
  associate_trades?: string[];
  /** conditionId. Present on `getOpenOrders` rows, absent on `getOrder`. */
  market?: string;
  /** ERC-1155 asset id. Present on `getOpenOrders` rows. */
  asset_id?: string;
  /** Human outcome label. Present on `getOpenOrders` rows. */
  outcome?: string;
  /** Unix seconds. Present on `getOpenOrders` rows. */
  created_at?: number;
}

interface ClobRealizedFill {
  filledSizeUsdc: number;
  totalShares: number;
  fillPrice: number;
  tradeIds: string[];
}

/**
 * Aggregate the authenticated CLOB trade receipts attributable to one order.
 * The order can be either the taker or one of several makers in a trade.
 * Failed settlement attempts are excluded; duplicate trade rows are counted once.
 */
export function aggregateRealizedFillForOrder(
  orderId: string,
  trades: readonly Trade[]
): ClobRealizedFill | null {
  let totalShares = 0;
  let filledSizeUsdc = 0;
  const tradeIds: string[] = [];
  const seen = new Set<string>();

  for (const trade of trades) {
    const normalizedStatus = trade.status.trim().toUpperCase();
    if (
      seen.has(trade.id) ||
      normalizedStatus === "FAILED" ||
      normalizedStatus.endsWith("_FAILED")
    )
      return null;
    seen.add(trade.id);

    let matched = false;
    if (trade.taker_order_id === orderId) {
      const shares = finitePositive(trade.size);
      const price = finitePositive(trade.price);
      if (shares === null || price === null) return null;
      totalShares += shares;
      filledSizeUsdc += shares * price;
      matched = true;
    } else {
      let makerMatches = 0;
      for (const maker of trade.maker_orders) {
        if (maker.order_id !== orderId) continue;
        makerMatches += 1;
        const shares = finitePositive(maker.matched_amount);
        const price = finitePositive(maker.price);
        if (shares === null || price === null) return null;
        totalShares += shares;
        filledSizeUsdc += shares * price;
        matched = true;
      }
      if (makerMatches > 1) return null;
    }
    if (!matched) return null;
    tradeIds.push(trade.id);
  }

  if (totalShares <= 0 || filledSizeUsdc <= 0) return null;
  return {
    filledSizeUsdc,
    totalShares,
    fillPrice: filledSizeUsdc / totalShares,
    tradeIds,
  };
}

function finitePositive(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function mapOpenOrderToReceipt(
  open: ClobOpenOrderLike,
  realized?: ClobRealizedFill
): OrderReceipt {
  const status = normalizePolymarketStatus(open.status);
  // The order's `price` is its limit, not its execution VWAP. Only an
  // aggregate of associated authenticated trade receipts is realized truth.
  const filled_size_usdc = realized?.filledSizeUsdc ?? 0;
  const fill_price = realized?.fillPrice;
  const total_shares = realized?.totalShares;

  const submitted_at =
    typeof open.created_at === "number" && open.created_at > 0
      ? new Date(open.created_at * 1000).toISOString()
      : new Date().toISOString();

  return {
    order_id: open.id,
    client_order_id: open.id, // no separate client_order_id on the platform receipt
    status,
    filled_size_usdc,
    ...(fill_price !== undefined ? { fill_price } : {}),
    ...(total_shares !== undefined ? { total_shares } : {}),
    submitted_at,
    attributes: {
      rawStatus: open.status,
      side: open.side,
      originalSize: open.original_size,
      sizeMatched: open.size_matched,
      price: open.price,
      realizedFillSource: realized
        ? "clob_associated_trades"
        : "unavailable",
      ...(realized ? { realizedTradeIds: realized.tradeIds } : {}),
      ...(open.market ? { market: open.market } : {}),
      ...(open.asset_id ? { tokenId: open.asset_id } : {}),
      ...(open.outcome ? { outcome: open.outcome } : {}),
      ...(typeof open.created_at === "number"
        ? { createdAt: open.created_at }
        : {}),
    },
  };
}
