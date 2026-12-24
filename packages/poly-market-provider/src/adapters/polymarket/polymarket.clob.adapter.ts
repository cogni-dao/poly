// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/clob`
 * Purpose: Polymarket CLOB Run-phase adapter — place / cancel / status orders via `@polymarket/clob-client`.
 * Scope: Trade-only adapter. Constructor injects a signer, L2 API creds, host,
 *   chainId, and active funder account. Does not list markets (use the Gamma
 *   `PolymarketAdapter` for reads). Does not load env or know about Privy.
 * Invariants:
 *   - PACKAGES_NO_ENV — all config via constructor.
 *   - SIGNER_VIA_LOCAL_ACCOUNT — caller passes a viem `LocalAccount` wrapped in a `WalletClient`. No custom signer port.
 *   - V2_DEPOSIT_WALLET — production injects the official unified SDK client
 *     for POLY_1271 order signing; direct EOA remains a compatibility fallback.
 *   - REALIZED_FROM_TRADES (bug.5011) — status polling resolves `associate_trades`
 *     and derives cumulative shares/notional/VWAP from execution prices. The
 *     order's limit price is never reported as realized cost.
 *   - REALIZED_FROM_AMOUNTS (bug.5018) — immediate placement receipts surface
 *     `fill_price` and `total_shares` from CLOB `makingAmount`/`takingAmount`.
 *     `fees_usdc` remains undefined when the venue does not report charged USDC.
 * Side-effects: IO (HTTPS to the Polymarket CLOB).
 * @public
 */

import { isPostOnlyIntent } from "../post-only.js";
import { readVenueOpenOrders } from "./venue-open-orders.js";

export { isPostOnlyIntent } from "../post-only.js";

import { createHmac } from "node:crypto";

import {
	type ApiKeyCreds,
	AssetType,
	Chain,
	ClobClient,
	OrderType,
	Side,
	SignatureTypeV2,
	type TickSize,
	type Trade,
} from "@polymarket/clob-client-v2";
import { z } from "zod";

type ClobSigner = NonNullable<
	ConstructorParameters<typeof ClobClient>[0]["signer"]
>;

import type {
	BatchOrderTradeFillsResult,
	CancelOrderOutcome,
	GetOrderResult,
	LimitPriceTickNormalization,
	OrderIntent,
	OrderReceipt,
	OrderTradeFills,
	OrderTradeFillsQuery,
	OwnOrderTrade,
	VenueFillRole,
} from "../../domain/order.js";
import {
	cancelOutcomeFromResponse,
	normalizeLimitPriceToTick,
} from "../../domain/order.js";
import type {
	ListMarketsParams,
	NormalizedMarket,
} from "../../domain/schemas.js";
import {
	BELOW_MARKET_MIN_CODE,
	type MarketConstraints,
	type MarketProviderPort,
	type TopOfBook,
} from "../../port/market-provider.port.js";
import {
	type LoggerPort,
	type MetricsPort,
	noopLogger,
	noopMetrics,
} from "../../port/observability.port.js";
import {
	POLYGON_POLYMARKET_EXCHANGE_V2,
	POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
} from "./polymarket.exchange.js";
import { POLYGON_NEG_RISK_ADAPTER } from "./polymarket.neg-risk-adapter.js";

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
		(_match, prefix: string) => `${prefix}${CLOB_REDACTED}`,
	);
}

function isClobSdkDiagnosticValue(value: unknown): boolean {
	if (typeof value === "string") {
		return CLOB_SDK_DIAGNOSTIC_MARKERS.some((marker) => value.includes(marker));
	}
	if (Buffer.isBuffer(value)) {
		return CLOB_SDK_DIAGNOSTIC_MARKERS.some((marker) => value.includes(marker));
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

// A process singleton survives Next module reloads. A framework wrapper may
// call an older filter, so re-entry must use the original sink, not the wrapper.
const suppressionKey = Symbol.for("cogni.clob.diagnostic-suppression");
type SuppressionState = { install: () => void };
const suppressionGlobal = globalThis as typeof globalThis & {
	[suppressionKey]?: SuppressionState;
};

function createSuppressionState(): SuppressionState {
	function consoleFilter(key: "error" | "warn" | "log") {
		const original = console[key];
		let target = original;
		let active = false;
		const filter = (...args: unknown[]) => {
			if (isClobSdkDiagnostic(args)) return;
			if (active) return original.apply(console, args);
			active = true;
			try {
				target.apply(console, args);
			} finally {
				active = false;
			}
		};
		return () => {
			if (console[key] !== filter) {
				target = console[key];
				console[key] = filter;
			}
		};
	}
	function writeFilter(stream: NodeJS.WriteStream) {
		const original = stream.write;
		let target = original;
		let active = false;
		const filter = ((...args: unknown[]) => {
			if (isClobSdkDiagnostic(args)) {
				invokeWriteCallback(args);
				return true;
			}
			if (active) return original.apply(stream, args as never) ?? true;
			active = true;
			try {
				return target.apply(stream, args as never) ?? true;
			} finally {
				active = false;
			}
		}) as typeof stream.write;
		return () => {
			if (stream.write !== filter) {
				target = stream.write;
				stream.write = filter;
			}
		};
	}
	const installers = [
		consoleFilter("error"),
		consoleFilter("warn"),
		consoleFilter("log"),
		writeFilter(process.stdout),
		writeFilter(process.stderr),
	];
	return {
		install: () => {
			for (const install of installers) install();
		},
	};
}

export function installClobSdkDiagnosticSuppression(): void {
	const state = suppressionGlobal[suppressionKey] ?? createSuppressionState();
	suppressionGlobal[suppressionKey] = state;
	state.install();
}

export async function withSuppressedClobSdkDiagnostics<T>(
	fn: () => Promise<T>,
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

/** bug.5135 — bound on one order's trade-history read; past it the read is incomplete. */
export const ORDER_TRADES_MAX_PAGES = 10;
/**
 * Seconds before an order's `created_at` that its tape read starts, the same
 * lower bound the quote session's trade-history settlement uses.
 */
const ORDER_TAPE_PLACEMENT_SLACK_SEC = 300;
/** CLOB pagination sentinel for the last page (clob-client `END_CURSOR`). */
const ORDER_TRADES_END_CURSOR = "LTE=";

/**
 * The venue reports matched shares, but the associated trade tape is not yet
 * complete enough to prove cumulative execution consideration. Callers must
 * retry this order; they must not substitute the order's limit price.
 */
export class FillAccountingPendingError extends Error {
	readonly code = "fill_accounting_pending" as const;

	/**
	 * bug.5167 — venue-reported cumulative matched shares for this exact order,
	 * present only after the quantity validated finite and positive. A floor on
	 * exposure, never settlement: consideration still needs authenticated trades.
	 */
	readonly matchedShares?: number;
	/** bug.5167 — the order's own validated limit price (BUY cost bound). */
	readonly limitPrice?: number;

	constructor(
		readonly orderId: string,
		message: string,
		hints?: { matchedShares?: number; limitPrice?: number },
	) {
		super(message);
		if (hints?.matchedShares !== undefined)
			this.matchedShares = hints.matchedShares;
		if (hints?.limitPrice !== undefined) this.limitPrice = hints.limitPrice;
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
	normalization: LimitPriceTickNormalization,
): ClobRejectionError {
	return new ClobRejectionError(
		`PolymarketClobAdapter.placeOrder: limit_price ${price} is not representable for tickSize=${tickSize}.`,
		{
			error_code: POLY_CLOB_ERROR_CODES.invalidPriceOrTick,
			response_keys: [],
			reason: normalization.ok
				? "unexpected_valid_normalization"
				: normalization.reason,
		},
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
	response: unknown,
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
 * absent or unrecognized falls back to `"market_fok"`. task.5001.
 *
 * maker-only-placement: `market_fok` takes liquidity and pays the taker fee,
 * so `placeOrder` refuses it unless the intent carries `allow_taker: true`.
 * A `limit` order is always post-only unless `allow_taker: true`.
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
	 * When present, order creation/posting uses this client; the transitional
	 * clob-client-v2 remains only for reads and legacy EOA compatibility.
	 */
	v2OrderClient?: PolymarketV2OrderClient;
	/** Native signed-order dispatch transport; injected for offline proof. */
	fetchImpl?: typeof fetch;
	/**
	 * Structured-log sink. Defaults to a no-op; the node-app bootstrap should
	 * pass a pino child logger bound with `{component: "poly-clob-adapter"}`.
	 * Every log line carries `provider`, `chain_id`, `funder`, and — where
	 * applicable — `token_id`, `client_order_id`, `order_id`, `duration_ms`.
	 * On `phase: rejected|error` the line additionally carries `error_code`
	 * (from `POLY_CLOB_ERROR_CODES`), `http_status`, `response_keys`, `reason`,
	 * and the preflight market context (`tick_size`, `neg_risk`, `fee_rate_bps`).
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

interface PolymarketSignedOrder {
	builder: string;
	expiration: number | string;
	maker: string;
	makerAmount: string;
	metadata: string;
	salt: string;
	side: "BUY" | "SELL";
	signature: string;
	signatureType: number;
	signer: string;
	takerAmount: string;
	timestamp: string;
	tokenId: string;
	orderType: string;
	postOnly?: boolean;
}

export interface PolymarketV2OrderClient {
	readonly account?: { readonly signer: string };
	createLimitOrder?(
		request: Parameters<PolymarketV2OrderClient["placeLimitOrder"]>[0],
	): Promise<PolymarketSignedOrder>;
	createMarketOrder?(
		request: Parameters<PolymarketV2OrderClient["placeMarketOrder"]>[0],
	): Promise<PolymarketSignedOrder>;
	cancelOrder?(request: { orderId: string }): Promise<unknown>;
	cancelOrders?(request: { orderIds: string[] }): Promise<unknown>;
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
			  },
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
	/** Caller correlation key echoed in the receipt. */
	client_order_id: string;
	/** Market order execution policy. */
	orderType?: OrderType.FOK | OrderType.FAK;
	/**
	 * maker-only-placement: a market sell takes liquidity and pays the taker
	 * fee. The adapter refuses it unless this is `true`. Only the owner's
	 * manual exit sets it.
	 */
	allowTaker?: boolean;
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
/** bug.5129 metadata cache TTLs. Tick can change as price crosses a band. */
const META_TICK_TTL_MS = 60_000;
const META_MIN_SIZE_TTL_MS = 5 * 60_000;
const META_STATIC_TTL_MS = 6 * 60 * 60_000;

export class PolymarketClobAdapter implements MarketProviderPort {
	readonly provider = "polymarket" as const;
	private readonly client: ClobClient;
	/**
	 * bug.5129 — per-token market metadata (tick, neg-risk, fee, min size) is
	 * cached with short TTLs so a placement right after a final does not pay
	 * four cold GETs. Account collateral is always read fresh.
	 * Only valid values are cached; an invalid-tick rejection drops the token.
	 */
	private metaCacheStore?: Map<string, { value: unknown; expiresAt: number }>;
	/** Lazy: some callers build the adapter without running field initializers. */
	private get metaCache(): Map<string, { value: unknown; expiresAt: number }> {
		if (!this.metaCacheStore) this.metaCacheStore = new Map();
		return this.metaCacheStore;
	}

	private async cachedMeta<T>(
		key: string,
		ttlMs: number,
		load: () => Promise<T>,
		valid: (value: T) => boolean,
	): Promise<{ value: T; hit: boolean }> {
		const now = Date.now();
		const entry = this.metaCache.get(key);
		if (entry && entry.expiresAt > now) {
			return { value: entry.value as T, hit: true };
		}
		const value = await load();
		if (valid(value)) {
			this.metaCache.set(key, { value, expiresAt: now + ttlMs });
		}
		return { value, hit: false };
	}

	private dropTokenMeta(tokenId: string): void {
		for (const kind of ["tick", "negrisk", "fee", "minsize"]) {
			this.metaCache.delete(`${kind}:${tokenId}`);
		}
	}

	/** Placement metadata for one token, through the cache. */
	private async placementMetadata(tokenId: string): Promise<{
		tickSize: TickSize;
		negRisk: unknown;
		feeRateBps: number;
		minOrderSize: unknown;
		hits: number;
	}> {
		const [tick, neg, fee, min] = await withSuppressedClobSdkDiagnostics(() =>
			Promise.all([
				this.cachedMeta(
					`tick:${tokenId}`,
					META_TICK_TTL_MS,
					() => this.client.getTickSize(tokenId),
					(v) => Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < 1,
				),
				this.cachedMeta(
					`negrisk:${tokenId}`,
					META_STATIC_TTL_MS,
					() => this.client.getNegRisk(tokenId),
					(v) => typeof v === "boolean" || v === "true" || v === "false",
				),
				this.cachedMeta(
					`fee:${tokenId}`,
					META_STATIC_TTL_MS,
					() => this.client.getFeeRateBps(tokenId),
					(v) => Number.isFinite(Number(v)) && Number(v) >= 0,
				),
				this.cachedMeta(
					`minsize:${tokenId}`,
					META_MIN_SIZE_TTL_MS,
					async () => (await this.client.getOrderBook(tokenId)).min_order_size,
					(v) => Number.isFinite(Number(v)) && Number(v) > 0,
				),
			]),
		);
		return {
			tickSize: tick.value,
			negRisk: neg.value,
			feeRateBps: fee.value,
			minOrderSize: min.value,
			hits: [tick, neg, fee, min].filter((x) => x.hit).length,
		};
	}

	/**
	 * bug.5129 pre-warm: fill the token's placement metadata cache before an
	 * order needs it. Never throws.
	 */
	async warmMarketMetadata(tokenId: string): Promise<void> {
		await this.placementMetadata(tokenId).catch(() => undefined);
	}
	private readonly venueSigner: ClobSigner;
	private readonly venueSignatureType: SignatureTypeV2 | undefined;
	private readonly funderAddress: `0x${string}`;
	private readonly log: LoggerPort;
	private readonly metrics: MetricsPort;
	private readonly chainId: Chain;
	private readonly v2OrderClient: PolymarketV2OrderClient | undefined;
	private readonly dispatchConfig: Pick<
		PolymarketClobAdapterConfig,
		"creds" | "host" | "fetchImpl"
	>;

	constructor(config: PolymarketClobAdapterConfig) {
		installClobSdkDiagnosticSuppression();
		this.venueSigner = config.signer;
		this.venueSignatureType = config.signatureType;
		this.funderAddress = config.funderAddress;
		this.chainId = config.chainId ?? Chain.POLYGON;
		this.v2OrderClient = config.v2OrderClient;
		this.dispatchConfig = {
			creds: config.creds,
			...(config.host !== undefined ? { host: config.host } : {}),
			...(config.fetchImpl !== undefined
				? { fetchImpl: config.fetchImpl }
				: {}),
		};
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

	/** Strict complete authenticated account observation; throws on uncertainty. */
	async readVenueOpenOrders() {
		return readVenueOpenOrders({
			signer: this.venueSigner,
			signatureType: this.venueSignatureType,
			creds: this.dispatchConfig.creds,
			funderAddress: this.funderAddress,
			host: this.dispatchConfig.host ?? DEFAULT_CLOB_HOST,
			fetchImpl: this.dispatchConfig.fetchImpl ?? fetch,
		});
	}

	private assertDispatchEligible(intent: OrderIntent): void {
		const fence = (intent as OrderIntent & { dispatch_fence?: () => boolean })
			.dispatch_fence;
		if (fence && !fence()) throw new ClobDispatchFenceError();
		const code = intent.dispatch_signal?.aborted
			? "dispatch_aborted"
			: intent.dispatch_deadline_at_ms !== undefined &&
					(!Number.isFinite(intent.dispatch_deadline_at_ms) ||
						Date.now() >= intent.dispatch_deadline_at_ms)
				? "dispatch_deadline_exceeded"
				: null;
		if (code) {
			throw new ClobRejectionError(`Order was not dispatched: ${code}`, {
				error_code: code,
				response_keys: [],
				reason: code,
			});
		}
	}

	/** SDK signs; this transport fences the POST after all signing/auth awaits.
	 * Payload and L2 auth match the pinned official SDK orders/post.ts contract.
	 * No allowance recovery/retry: after dispatch, failures remain ambiguous.
	 */
	private async postGuardedOrder(
		intent: OrderIntent,
		order: PolymarketSignedOrder,
	): Promise<unknown> {
		const config = this.dispatchConfig;
		const signer = this.v2OrderClient?.account?.signer;
		if (!signer)
			throw new ClobRejectionError("Dispatch guard unavailable", {
				error_code: "dispatch_guard_unavailable",
				response_keys: [],
			});
		let salt: bigint;
		try {
			salt = BigInt(order.salt);
		} catch {
			throw new ClobRejectionError("Unsupported signed order salt", {
				error_code: "dispatch_guard_unavailable",
				response_keys: [],
			});
		}
		const expectedType =
			intent.attributes?.post_only === true ||
			readPolyPlacement(intent) === "limit"
				? "GTC"
				: "FOK";
		const expectedPostOnly = isPostOnlyIntent(intent);
		if (
			salt < 0n ||
			salt > BigInt(Number.MAX_SAFE_INTEGER) ||
			order.orderType !== expectedType ||
			(order.postOnly === true) !== expectedPostOnly
		) {
			throw new ClobRejectionError("Unsupported signed order", {
				error_code: "dispatch_guard_unavailable",
				response_keys: [],
			});
		}
		const body = JSON.stringify({
			deferExec: false,
			order: {
				builder: order.builder,
				expiration: `${order.expiration}`,
				maker: order.maker,
				makerAmount: order.makerAmount,
				metadata: order.metadata,
				salt: Number(salt),
				side: order.side,
				signature: order.signature,
				signatureType: order.signatureType,
				signer: order.signer,
				takerAmount: order.takerAmount,
				timestamp: order.timestamp,
				tokenId: order.tokenId,
			},
			orderType: order.orderType,
			owner: config.creds.key,
			...(order.postOnly === true ? { postOnly: true } : {}),
		});
		const timestamp = Math.floor(Date.now() / 1000);
		const signature = createHmac(
			"sha256",
			Buffer.from(config.creds.secret, "base64"),
		)
			.update(`${timestamp}POST/order${body}`)
			.digest("base64")
			.replace(/\+/g, "-")
			.replace(/\//g, "_");
		const request: RequestInit = {
			method: "POST",
			body,
			redirect: "error",
			headers: {
				"content-type": "application/json",
				POLY_ADDRESS: signer,
				POLY_API_KEY: config.creds.key,
				POLY_PASSPHRASE: config.creds.passphrase,
				POLY_SIGNATURE: signature,
				POLY_TIMESTAMP: `${timestamp}`,
			},
			...(intent.dispatch_signal ? { signal: intent.dispatch_signal } : {}),
		};
		const dispatch = config.fetchImpl ?? fetch;
		const url = `${(config.host ?? DEFAULT_CLOB_HOST).replace(/\/$/, "")}/order`;
		this.assertDispatchEligible(intent);
		const response = await dispatch(url, request);
		let result: unknown;
		try {
			result = await response.json();
		} catch (cause) {
			// A non-2xx with a non-JSON body (an edge block page) still carries its
			// status; a 2xx with a bad body stays the bare ambiguous parse error.
			if (response.ok) throw cause;
			throw new ClobHttpFailureError(response.status, {
				error_code: POLY_CLOB_ERROR_CODES.httpError,
				response_keys: [],
				http_status: response.status,
				reason: "unparseable_body",
			});
		}
		// Receipt translation owns structured venue rejection; network/body errors
		// must keep their ambiguous classification after a POST was attempted.
		// bug.5246: the venue's code, status and text ride on the thrown error and
		// reach the `poly.clob.place` log through classifyClientError.
		if (!response.ok) {
			throw new ClobHttpFailureError(response.status, {
				...classifyClobFailure(result),
				http_status: response.status,
			});
		}
		return result;
	}

	listMarkets(_params?: ListMarketsParams): Promise<NormalizedMarket[]> {
		return Promise.reject(
			new Error(
				"PolymarketClobAdapter does not implement listMarkets — use the Gamma PolymarketAdapter for reads.",
			),
		);
	}

	/**
	 * Authenticated CLOB view of currently spendable collateral. Unlike a raw
	 * ERC-20 balance this reflects CLOB-side reservations from resting orders.
	 * It is a read-only preflight; callers still treat POST /order as final
	 * authority for races after this snapshot.
	 */
	async getCollateralBalanceAllowance(tokenId: string): Promise<{
		balanceAtomic: bigint;
		allowanceAtomic: bigint;
		spender: string;
	}> {
		const [response, { value: rawNegRisk }] =
			await withSuppressedClobSdkDiagnostics(() =>
				Promise.all([
					// Polymarket's account endpoint accepts token_id only for
					// CONDITIONAL assets. COLLATERAL is wallet-wide; including an outcome
					// token makes the SDK return an HTTP error object instead of balance.
					this.client.getBalanceAllowance({
						asset_type: AssetType.COLLATERAL,
					}),
					this.cachedMeta(
						`negrisk:${tokenId}`,
						META_STATIC_TTL_MS,
						() => this.client.getNegRisk(tokenId),
						(v) => typeof v === "boolean" || v === "true" || v === "false",
					),
				]),
			);
		const negRisk = coerceNegRiskApiValue(rawNegRisk);
		const requiredSpenders = negRisk
			? [POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2, POLYGON_NEG_RISK_ADAPTER]
			: [POLYGON_POLYMARKET_EXCHANGE_V2];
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
					error_code: POLY_CLOB_ERROR_CODES.collateralPreflightUnavailable,
					response_keys: upstream.response_keys,
					http_status: upstream.http_status ?? null,
					reason: upstream.reason ?? "missing_or_invalid_balance",
				},
				"authenticated CLOB collateral preflight unavailable; refusing order",
			);
			throw new ClobRejectionError(
				"Polymarket CLOB collateral preflight returned no atomic balance",
				{
					...upstream,
					error_code: POLY_CLOB_ERROR_CODES.collateralPreflightUnavailable,
					reason: upstream.reason ?? "missing_or_invalid_balance",
				},
			);
		}
		const mappedAllowances = raw.allowances
			? requiredSpenders.map((spender) => ({
					spender,
					allowance: Object.entries(raw.allowances ?? {}).find(
						([address]) => address.toLowerCase() === spender.toLowerCase(),
					)?.[1],
				}))
			: [];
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
			undefined,
		);
		const singularAllowance =
			typeof raw.allowance === "string" && /^\d+$/.test(raw.allowance)
				? BigInt(raw.allowance)
				: 0n;
		const applicable = limitingMappedAllowance ?? {
			// The production CLOB singular response did not identify its spender.
			// For neg-risk BUYs the rejecting contract was the legacy adapter, so
			// name that fail-closed requirement instead of the exchange alone.
			spender: negRisk
				? POLYGON_NEG_RISK_ADAPTER
				: POLYGON_POLYMARKET_EXCHANGE_V2,
			allowanceAtomic: singularAllowance,
		};
		return {
			balanceAtomic: BigInt(raw.balance),
			// A neg-risk BUY needs both the exchange and the legacy adapter. Return
			// the limiting requirement so any missing map entry fail-closes before
			// POST /order instead of relying on a venue rejection.
			allowanceAtomic: applicable.allowanceAtomic,
			spender: applicable.spender,
		};
	}

	async placeOrder(intent: OrderIntent): Promise<OrderReceipt> {
		const start = Date.now();
		const tokenId = readStringAttribute(intent, "token_id");
		// maker-only-placement: a taker order needs an explicit, greppable opt-in.
		// Without `allow_taker: true`, a limit order is post-only and a market
		// order is refused before any venue call, so no fee can be paid.
		const allowTaker = intent.attributes?.allow_taker === true;
		const placement =
			intent.attributes?.post_only === true
				? "limit"
				: readPolyPlacement(intent);
		const postOnly = isPostOnlyIntent(intent);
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
				{ result: "error", placement },
			);
			this.log.error(
				{
					...baseFields,
					phase: "error",
					duration_ms,
					reason: "missing_token_id",
				},
				"placeOrder: missing token_id",
			);
			throw new Error(
				"PolymarketClobAdapter.placeOrder requires intent.attributes.token_id (ERC-1155 asset id).",
			);
		}

		if (placement === "market_fok" && !allowTaker) {
			const duration_ms = Date.now() - start;
			this.metrics.incr(POLY_CLOB_METRICS.placeTotal, {
				result: "rejected",
				error_code: POLY_CLOB_ERROR_CODES.takerRefused,
				placement,
			});
			this.log.info(
				{
					...baseFields,
					phase: "rejected",
					duration_ms,
					error_code: POLY_CLOB_ERROR_CODES.takerRefused,
					reason: "market_order_without_allow_taker",
				},
				"placeOrder: taker order refused (maker-only-placement)",
			);
			throw new ClobRejectionError(
				"PolymarketClobAdapter.placeOrder: market order refused; Poly places maker orders only (maker-only-placement). Set allow_taker only for an owner-approved exit.",
				{
					error_code: POLY_CLOB_ERROR_CODES.takerRefused,
					response_keys: [],
					reason: "market_order_without_allow_taker",
				},
			);
		}

		const side = intent.side === "BUY" ? Side.BUY : Side.SELL;

		// Hoisted so the error path can include market context (bug.0335 — a
		// tick-size/fee-rate mismatch previously only appeared on the success log).
		let tickSize: TickSize | undefined;
		let negRisk: boolean | undefined;
		let feeRateBps: number | undefined;
		let orderTypeUsed: OrderType | undefined;
		// bug.5129 — per-stage timing returned on the receipt.
		const stageMs: Record<string, number> = {};

		try {
			// B1 — fetch per-market tickSize + negRisk + feeRateBps rather than hardcoding.
			// Polymarket has markets with 0.001 / 0.0001 tick sizes, neg-risk markets route
			// through a different Exchange contract, and live markets today reject
			// feeRateBps=0 with "fee rate for the market must be 1000". A stale hardcode
			// either rejects at the CLOB or produces a bad EIP-712 signature.
			//
			// `orderBook.min_order_size` joins the parallel fetch for bug.0342:
			// Polymarket rejects sub-min orders with an empty `{}` body — the adapter
			// MUST pre-check before signing. The share-space guard below runs
			// regardless of whether the coordinator already scaled the intent.
			const metadataStarted = Date.now();
			this.assertDispatchEligible(intent);
			const meta = await this.placementMetadata(tokenId);
			this.assertDispatchEligible(intent);
			stageMs.metadata_ms = Date.now() - metadataStarted;
			stageMs.metadata_cache_hits = meta.hits;
			tickSize = meta.tickSize;
			feeRateBps = meta.feeRateBps;
			negRisk = coerceNegRiskApiValue(meta.negRisk as never);
			const orderBook = { min_order_size: meta.minOrderSize };
			const normalizedPrice = normalizeLimitPriceToTick(
				intent.limit_price,
				Number(tickSize),
			);
			if (!normalizedPrice.ok) {
				throw makeInvalidPriceOrTickError(
					intent.limit_price,
					tickSize,
					normalizedPrice,
				);
			}
			const limitPrice = normalizedPrice.price;
			const shareSize = intent.size_usdc / limitPrice;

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
					`PolymarketClobAdapter.placeOrder: intent below market floor (gotShares=${shareSize}, minShares=${minShares}, gotUsdc=${effectiveUsdc}, minUsdc=${POLY_MARKETABLE_BUY_MIN_USDC}, tokenId=${tokenId}). Coordinator should have scaled or skipped. bug.0342.`,
				);
			}

			let response: unknown;
			const sdkStarted = Date.now();
			const guarded =
				intent.dispatch_deadline_at_ms !== undefined ||
				intent.dispatch_signal !== undefined ||
				(intent as OrderIntent & { dispatch_fence?: () => boolean })
					.dispatch_fence !== undefined;
			if (guarded) {
				const client = this.v2OrderClient;
				if (
					!client?.account?.signer ||
					(placement === "limit"
						? !client.createLimitOrder
						: !client.createMarketOrder)
				) {
					throw new ClobRejectionError("Dispatch guard unavailable", {
						error_code: "dispatch_guard_unavailable",
						response_keys: [],
					});
				}
				orderTypeUsed = placement === "limit" ? OrderType.GTC : OrderType.FOK;
				const signed =
					placement === "limit" && client.createLimitOrder
						? await client.createLimitOrder({
								assetId: tokenId,
								price: limitPrice,
								size: shareSize,
								side: intent.side,
								postOnly,
							})
						: client.createMarketOrder
							? await client.createMarketOrder(
									intent.side === "BUY"
										? {
												assetId: tokenId,
												amount: effectiveUsdc,
												maxPrice: limitPrice,
												orderType: "FOK",
												side: "BUY",
											}
										: {
												assetId: tokenId,
												shares: shareSize,
												minPrice: limitPrice,
												orderType: "FOK",
												side: "SELL",
											},
								)
							: null;
				if (!signed)
					throw new ClobRejectionError("Dispatch guard unavailable", {
						error_code: "dispatch_guard_unavailable",
						response_keys: [],
					});
				response = await this.postGuardedOrder(intent, signed);
			} else if (placement === "limit") {
				orderTypeUsed = OrderType.GTC;
				response = this.v2OrderClient
					? mapV2OrderResponse(
							await this.v2OrderClient.placeLimitOrder({
								assetId: tokenId,
								price: limitPrice,
								size: shareSize,
								side: intent.side,
								postOnly,
							}),
						)
					: await withSuppressedClobSdkDiagnostics(() =>
							this.client.createAndPostOrder(
								{
									tokenID: tokenId,
									price: limitPrice,
									size: shareSize,
									side,
									feeRateBps,
								},
								{
									...(tickSize !== undefined ? { tickSize } : {}),
									...(negRisk !== undefined ? { negRisk } : {}),
								},
								OrderType.GTC,
								postOnly,
								false,
							),
						);
			} else {
				orderTypeUsed = OrderType.FOK;
				const marketAmount = intent.side === "BUY" ? effectiveUsdc : shareSize;
				response = this.v2OrderClient
					? mapV2OrderResponse(
							intent.side === "BUY"
								? await this.v2OrderClient.placeMarketOrder({
										assetId: tokenId,
										amount: marketAmount,
										maxPrice: limitPrice,
										orderType: "FOK",
										side: "BUY",
									})
								: await this.v2OrderClient.placeMarketOrder({
										assetId: tokenId,
										minPrice: limitPrice,
										orderType: "FOK",
										shares: marketAmount,
										side: "SELL",
									}),
						)
					: await withSuppressedClobSdkDiagnostics(() =>
							this.client.createAndPostMarketOrder(
								{
									tokenID: tokenId,
									price: limitPrice,
									amount: marketAmount,
									side,
									feeRateBps,
								},
								{
									...(tickSize !== undefined ? { tickSize } : {}),
									...(negRisk !== undefined ? { negRisk } : {}),
								},
								OrderType.FOK,
							),
						);
			}

			stageMs.sdk_ms = Date.now() - sdkStarted;
			const mapped = mapOrderResponseToReceipt(response, intent);
			const receipt: OrderReceipt = {
				...mapped,
				attributes: {
					...(mapped.attributes ?? {}),
					stage_ms: { ...stageMs },
					// task.1791071044 — the post-only flag this venue order carried; the
					// order ledger stores it as the row's maker evidence.
					post_only: postOnly,
				},
			};
			// FOK success-with-0-fill is semantically a no-match — CLOB returns
			// `{success: true, orderID, makingAmount: "0"}` when no liquidity matched
			// the FOK price cap. Without this throw, mirror pipeline records
			// `outcome=placed` for a fill that acquired zero shares, masking
			// bug.0405's documented divergence-vs-dust trade-off in dashboards.
			if (
				orderTypeUsed === OrderType.FOK &&
				receipt.filled_size_usdc === 0 &&
				!receipt.attributes?.fillAccountingPending
			) {
				throw new ClobRejectionError(
					"PolymarketClobAdapter.placeOrder: FOK matched zero shares (no liquidity at limit_price).",
					{
						error_code: POLY_CLOB_ERROR_CODES.fokNoMatch,
						response_keys:
							response && typeof response === "object"
								? Object.keys(response)
								: [],
						reason: "fok_zero_fill",
					},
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
				{ result: "ok", placement },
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
					fee_rate_bps: feeRateBps,
					normalized_limit_price: limitPrice,
				},
				"placeOrder: ok",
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
			// maker-only-placement: a post-only cross refusal can arrive as a thrown
			// HTTP error instead of a rejection body. It is still a known
			// no-order: surface it as a `ClobRejectionError` so callers (e.g.
			// Position-gap's `knownNoOrder`) skip cleanly instead of halting.
			// bug.5246: a guarded HTTP failure is LOGGED with the venue's code, but
			// every decision below stays what it was before (ambiguous error, no
			// conversion, no cache drop, no FOK relabel); bug.5170 owns slot release.
			const guardedHttp = err instanceof ClobHttpFailureError;
			const takerRefused =
				!guardedHttp &&
				details.error_code === POLY_CLOB_ERROR_CODES.takerRefused &&
				details.http_status !== undefined &&
				details.http_status >= 400 &&
				details.http_status < 500;
			// bug.5129: a tick/price rejection may mean the cached tick moved.
			if (
				!guardedHttp &&
				details.error_code === POLY_CLOB_ERROR_CODES.invalidPriceOrTick
			) {
				this.dropTokenMeta(tokenId);
			}
			if (
				!guardedHttp &&
				orderTypeUsed === OrderType.FOK &&
				details.error_code === POLY_CLOB_ERROR_CODES.emptyResponse
			) {
				details.error_code = POLY_CLOB_ERROR_CODES.fokNoMatch;
			}
			const result =
				err instanceof ClobRejectionError || takerRefused
					? "rejected"
					: "error";
			this.metrics.incr(POLY_CLOB_METRICS.placeTotal, {
				result,
				error_code: details.error_code,
				placement,
			});
			this.metrics.observeDurationMs(
				POLY_CLOB_METRICS.placeDurationMs,
				duration_ms,
				{ result, error_code: details.error_code, placement },
			);
			this.log.error(
				{
					...baseFields,
					phase: result,
					duration_ms,
					tick_size: tickSize,
					neg_risk: negRisk,
					fee_rate_bps: feeRateBps,
					error_code: details.error_code,
					http_status: details.http_status,
					response_keys: details.response_keys,
					reason: details.reason,
					error_text: details.error_text,
					error_class: details.error_class,
					stack_top: details.stack_top,
				},
				`placeOrder: ${result}`,
			);
			if (takerRefused && !(err instanceof ClobRejectionError)) {
				throw new ClobRejectionError(
					`PolymarketClobAdapter.placeOrder: post-only order refused because it would cross the book (maker-only-placement). ${details.error_text ?? ""}`.trim(),
					details,
				);
			}
			attachDetailsIfMissing(err, details);
			throw err;
		}
	}

	async sellPositionAtMarket(
		params: PolymarketMarketSellParams,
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
			"sellPositionAtMarket: start",
		);
		if (params.allowTaker !== true) {
			this.metrics.incr(POLY_CLOB_METRICS.placeTotal, {
				result: "rejected",
				error_code: POLY_CLOB_ERROR_CODES.takerRefused,
			});
			this.log.info(
				{
					...baseFields,
					phase: "rejected",
					duration_ms: Date.now() - start,
					error_code: POLY_CLOB_ERROR_CODES.takerRefused,
					reason: "market_sell_without_allow_taker",
				},
				"sellPositionAtMarket: taker order refused (maker-only-placement)",
			);
			throw new ClobRejectionError(
				"PolymarketClobAdapter.sellPositionAtMarket: market sell refused; Poly places maker orders only (maker-only-placement). Only the owner's manual exit sets allowTaker.",
				{
					error_code: POLY_CLOB_ERROR_CODES.takerRefused,
					response_keys: [],
					reason: "market_sell_without_allow_taker",
				},
			);
		}

		let tickSize: TickSize | undefined;
		let negRisk: boolean | undefined;
		let feeRateBps: number | undefined;

		try {
			const preflight = await withSuppressedClobSdkDiagnostics(() =>
				Promise.all([
					this.client.getTickSize(params.tokenId),
					this.client.getNegRisk(params.tokenId),
					this.client.getFeeRateBps(params.tokenId),
					this.client.getOrderBook(params.tokenId),
				]),
			);
			[tickSize, negRisk, feeRateBps] = preflight;
			negRisk = coerceNegRiskApiValue(negRisk);
			const orderBook = preflight[3];
			const minShares = Number(orderBook.min_order_size);
			if (Number.isFinite(minShares) && params.shares < minShares) {
				throw makeBelowMarketMinError(
					`PolymarketClobAdapter.sellPositionAtMarket: share balance below market floor (gotShares=${params.shares}, minShares=${minShares}, tokenId=${params.tokenId}).`,
				);
			}

			const response: unknown = this.v2OrderClient
				? mapV2OrderResponse(
						await this.v2OrderClient.placeMarketOrder({
							assetId: params.tokenId,
							shares: params.shares,
							side: "SELL",
							orderType:
								(params.orderType ?? OrderType.FAK) === OrderType.FOK
									? "FOK"
									: "FAK",
						}),
					)
				: await withSuppressedClobSdkDiagnostics(() =>
						this.client.createAndPostMarketOrder(
							{
								tokenID: params.tokenId,
								amount: params.shares,
								side: Side.SELL,
								feeRateBps,
							},
							{
								...(tickSize !== undefined ? { tickSize } : {}),
								...(negRisk !== undefined ? { negRisk } : {}),
							},
							params.orderType ?? OrderType.FAK,
						),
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
				{ result: "ok" },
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
					fee_rate_bps: feeRateBps,
				},
				"sellPositionAtMarket: ok",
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
				{ result, error_code: details.error_code },
			);
			this.log.error(
				{
					...baseFields,
					phase: result,
					duration_ms,
					tick_size: tickSize,
					neg_risk: negRisk,
					fee_rate_bps: feeRateBps,
					error_code: details.error_code,
					http_status: details.http_status,
					response_keys: details.response_keys,
					reason: details.reason,
					error_text: details.error_text,
				},
				`sellPositionAtMarket: ${result}`,
			);
			attachDetailsIfMissing(err, details);
			throw err;
		}
	}

	async cancelOrder(orderId: string): Promise<void> {
		await this.cancelOrderWithOutcome(orderId);
	}

	/**
	 * Cancel one order and return the venue's answer (task.1791071054). A
	 * matched order comes back in `not_canceled`; the `poly.clob.cancel` line
	 * then reads `phase: "not_canceled"` with the venue reason, never `ok`.
	 * Callers that write a terminal ledger status read the order on anything
	 * other than an affirmative `canceled` outcome.
	 */
	async cancelOrderWithOutcome(orderId: string): Promise<CancelOrderOutcome> {
		const start = Date.now();
		this.log.info(
			{ event: "poly.clob.cancel", phase: "start", order_id: orderId },
			"cancelOrder: start",
		);
		try {
			const response: unknown = this.v2OrderClient?.cancelOrder
				? await this.v2OrderClient.cancelOrder({ orderId })
				: await withSuppressedClobSdkDiagnostics(() =>
						this.client.cancelOrder({ orderID: orderId }),
					);
			if (
				response &&
				typeof response === "object" &&
				!Array.isArray(response)
			) {
				const resObj = response as {
					canceled?: unknown;
					not_canceled?: unknown;
					notCanceled?: unknown;
					error?: unknown;
					status?: unknown;
				};
				if (
					!Array.isArray(resObj.canceled) &&
					resObj.not_canceled === undefined &&
					resObj.notCanceled === undefined &&
					(resObj.error !== undefined || typeof resObj.status === "number")
				) {
					const text =
						typeof resObj.error === "string"
							? resObj.error
							: resObj.error instanceof Error
								? resObj.error.message
								: resObj.error && typeof resObj.error === "object"
									? JSON.stringify(resObj.error)
									: String(resObj.error ?? "");
					const httpStatus =
						typeof resObj.status === "number" ? resObj.status : undefined;
					const lower = text.toLowerCase();
					if (
						httpStatus === 404 ||
						(httpStatus === undefined &&
							(lower.includes("not found") ||
								lower.includes("404") ||
								lower.includes("order does not exist")))
					) {
						throw Object.assign(new Error(text || "order not found"), {
							status: 404,
						});
					}
					throw Object.assign(
						new Error(
							`PolymarketClobAdapter.cancelOrder: CLOB cancel failed (http_status=${httpStatus ?? "unknown"})${text ? `: ${text}` : ""}`,
						),
						httpStatus !== undefined ? { status: httpStatus } : {},
					);
				}
			}
			const outcome = cancelOutcomeFromResponse(response, orderId);
			const result = outcome.status === "not_canceled" ? "not_canceled" : "ok";
			const duration_ms = Date.now() - start;
			this.metrics.incr(POLY_CLOB_METRICS.cancelTotal, { result });
			this.metrics.observeDurationMs(
				POLY_CLOB_METRICS.cancelDurationMs,
				duration_ms,
				{ result },
			);
			this.log.info(
				{
					event: "poly.clob.cancel",
					phase: result,
					duration_ms,
					order_id: orderId,
					venue_outcome: outcome.status,
					...(outcome.status === "not_canceled"
						? { not_canceled_reason: outcome.reason }
						: {}),
				},
				`cancelOrder: ${outcome.status}`,
			);
			return outcome;
		} catch (err) {
			const duration_ms = Date.now() - start;
			// CLOB 404 → already canceled (or never live); idempotent success.
			// Mirrors the existing `getOrder` 404 handling. task.5001.
			const errMsg =
				err instanceof Error ? err.message.toLowerCase() : String(err);
			const errObj =
				typeof err === "object" && err !== null
					? (err as { status?: unknown; response?: { status?: unknown } })
					: undefined;
			const errStatus =
				typeof errObj?.status === "number"
					? errObj.status
					: typeof errObj?.response?.status === "number"
						? errObj.response.status
						: undefined;
			if (
				errStatus === 404 ||
				(errStatus === undefined &&
					(errMsg.includes("not found") ||
						errMsg.includes("404") ||
						errMsg.includes("order does not exist")))
			) {
				this.metrics.incr(POLY_CLOB_METRICS.cancelTotal, {
					result: "not_found",
				});
				this.metrics.observeDurationMs(
					POLY_CLOB_METRICS.cancelDurationMs,
					duration_ms,
					{ result: "not_found" },
				);
				this.log.info(
					{
						event: "poly.clob.cancel",
						phase: "not_found",
						duration_ms,
						order_id: orderId,
						error_code: "not_found",
						venue_outcome: "not_found",
					},
					"cancelOrder: not_found (idempotent)",
				);
				return { status: "not_found" };
			}
			this.metrics.incr(POLY_CLOB_METRICS.cancelTotal, { result: "error" });
			this.metrics.observeDurationMs(
				POLY_CLOB_METRICS.cancelDurationMs,
				duration_ms,
				{ result: "error" },
			);
			this.log.error(
				{
					event: "poly.clob.cancel",
					phase: "error",
					duration_ms,
					order_id: orderId,
					error_code: classifyClientError(err).error_code,
				},
				"cancelOrder: error",
			);
			throw err;
		}
	}

	/**
	 * Cancel multiple orders via `DELETE /orders` (task.1791071295).
	 * Deduplicates preserving input order; length 0 returns an empty map and
	 * length 1 delegates to `cancelOrderWithOutcome` (preserving single-order
	 * 404 -> `not_found`). Batch calls chunk at 3000 IDs (`@polymarket/client`
	 * `CancelOrdersRequestSchema`) and fail closed on batch-level error objects
	 * including HTTP 404.
	 */
	async cancelOrdersWithOutcome(
		orderIds: readonly string[],
	): Promise<ReadonlyMap<string, CancelOrderOutcome>> {
		const MAX_CANCEL_ORDERS_BATCH = 3000;
		const unique: string[] = [];
		const seen = new Set<string>();
		for (const id of orderIds) {
			if (seen.has(id)) continue;
			seen.add(id);
			unique.push(id);
		}
		if (unique.length === 0) return new Map();
		if (unique.length === 1) {
			const id = unique[0] as string;
			const outcome = await this.cancelOrderWithOutcome(id);
			return new Map([[id, outcome]]);
		}
		if (
			this.v2OrderClient &&
			typeof this.v2OrderClient.cancelOrders !== "function"
		) {
			const settled = await Promise.allSettled(
				unique.map((id) => this.cancelOrderWithOutcome(id)),
			);
			const firstRejected = settled.find(
				(entry): entry is PromiseRejectedResult => entry.status === "rejected",
			);
			if (firstRejected) throw firstRejected.reason;
			const outcomes = new Map<string, CancelOrderOutcome>();
			for (let i = 0; i < unique.length; i += 1) {
				const id = unique[i] as string;
				const entry = settled[i] as PromiseFulfilledResult<CancelOrderOutcome>;
				outcomes.set(id, entry.value);
			}
			return outcomes;
		}

		const outcomes = new Map<string, CancelOrderOutcome>();
		for (
			let offset = 0;
			offset < unique.length;
			offset += MAX_CANCEL_ORDERS_BATCH
		) {
			const chunk = unique.slice(offset, offset + MAX_CANCEL_ORDERS_BATCH);
			const start = Date.now();
			for (const id of chunk) {
				this.log.info(
					{
						event: "poly.clob.cancel",
						phase: "start",
						order_id: id,
						batch_size: chunk.length,
					},
					"cancelOrders: start",
				);
			}
			try {
				const response: unknown = this.v2OrderClient?.cancelOrders
					? await this.v2OrderClient.cancelOrders({ orderIds: chunk })
					: await withSuppressedClobSdkDiagnostics(() =>
							this.client.cancelOrders(chunk),
						);
				if (
					response &&
					typeof response === "object" &&
					!Array.isArray(response)
				) {
					const resObj = response as {
						canceled?: unknown;
						not_canceled?: unknown;
						notCanceled?: unknown;
						error?: unknown;
						status?: unknown;
					};
					if (
						!Array.isArray(resObj.canceled) &&
						resObj.not_canceled === undefined &&
						resObj.notCanceled === undefined &&
						(resObj.error !== undefined || typeof resObj.status === "number")
					) {
						const text =
							typeof resObj.error === "string"
								? resObj.error
								: resObj.error instanceof Error
									? resObj.error.message
									: resObj.error && typeof resObj.error === "object"
										? JSON.stringify(resObj.error)
										: String(resObj.error ?? "");
						const httpStatus =
							typeof resObj.status === "number" ? resObj.status : undefined;
						// Fail closed on batch-level 404 and all other error objects.
						throw Object.assign(
							new Error(
								`PolymarketClobAdapter.cancelOrders: CLOB batch cancel failed (http_status=${httpStatus ?? "unknown"})${text ? `: ${text}` : ""}`,
							),
							httpStatus !== undefined ? { status: httpStatus } : {},
						);
					}
				}
				const duration_ms = Date.now() - start;
				for (const id of chunk) {
					const outcome = cancelOutcomeFromResponse(response, id);
					const result =
						outcome.status === "not_canceled" ? "not_canceled" : "ok";
					outcomes.set(id, outcome);
					this.metrics.incr(POLY_CLOB_METRICS.cancelTotal, { result });
					this.metrics.observeDurationMs(
						POLY_CLOB_METRICS.cancelDurationMs,
						duration_ms,
						{ result },
					);
					this.log.info(
						{
							event: "poly.clob.cancel",
							phase: result,
							duration_ms,
							order_id: id,
							batch_size: chunk.length,
							venue_outcome: outcome.status,
							...(outcome.status === "not_canceled"
								? { not_canceled_reason: outcome.reason }
								: {}),
						},
						`cancelOrders: ${outcome.status}`,
					);
				}
			} catch (err) {
				const duration_ms = Date.now() - start;
				const error_code = classifyClientError(err).error_code;
				for (const id of chunk) {
					this.metrics.incr(POLY_CLOB_METRICS.cancelTotal, { result: "error" });
					this.metrics.observeDurationMs(
						POLY_CLOB_METRICS.cancelDurationMs,
						duration_ms,
						{ result: "error" },
					);
					this.log.error(
						{
							event: "poly.clob.cancel",
							phase: "error",
							duration_ms,
							order_id: id,
							batch_size: chunk.length,
							error_code,
						},
						"cancelOrders: error",
					);
				}
				throw err;
			}
		}
		return outcomes;
	}

	async getOrder(orderId: string): Promise<GetOrderResult> {
		const start = Date.now();
		this.log.debug(
			{ event: "poly.clob.get_order", phase: "start", order_id: orderId },
			"getOrder: start",
		);
		try {
			const open = await withSuppressedClobSdkDiagnostics(() =>
				this.client.getOrder(orderId),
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
							: JSON.stringify(errObj.error ?? ""),
					).toLowerCase();
					const httpStatus =
						typeof errObj.status === "number" ? errObj.status : undefined;
					if (
						httpStatus !== 404 &&
						!text.includes("not found") &&
						!text.includes("does not exist")
					) {
						throw new Error(
							`PolymarketClobAdapter.getOrder: CLOB read failed (http_status=${httpStatus ?? "unknown"})`,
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
					{ result: "not_found" },
				);
				this.log.debug(
					{
						event: "poly.clob.get_order",
						phase: "not_found",
						duration_ms,
						order_id: orderId,
					},
					"getOrder: not_found",
				);
				return { status: "not_found" };
			}
			if (open.id !== orderId)
				throw new FillAccountingPendingError(
					orderId,
					"getOrder identity mismatch",
				);
			const receipt = await this.mapOrderWithRealizedTrades(open);
			const duration_ms = Date.now() - start;
			this.metrics.incr(POLY_CLOB_METRICS.getOrderTotal, { result: "ok" });
			this.metrics.observeDurationMs(
				POLY_CLOB_METRICS.getOrderDurationMs,
				duration_ms,
				{ result: "ok" },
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
				"getOrder: ok",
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
					{ result: "fill_accounting_pending" },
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
					"getOrder: fill accounting pending",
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
					{ result: "not_found" },
				);
				this.log.debug(
					{
						event: "poly.clob.get_order",
						phase: "not_found",
						duration_ms,
						order_id: orderId,
						error_code: "not_found",
					},
					"getOrder: not_found (CLOB 404)",
				);
				return { status: "not_found" };
			}
			const duration_ms = Date.now() - start;
			this.metrics.incr(POLY_CLOB_METRICS.getOrderTotal, { result: "error" });
			this.metrics.observeDurationMs(
				POLY_CLOB_METRICS.getOrderDurationMs,
				duration_ms,
				{ result: "error" },
			);
			this.log.error(
				{
					event: "poly.clob.get_order",
					phase: "error",
					duration_ms,
					order_id: orderId,
					error_code: classifyClientError(err).error_code,
				},
				"getOrder: error",
			);
			throw err;
		}
	}

	/**
	 * bug.5135 — one order's executions from the authenticated CLOB trade
	 * history, for an order the venue no longer reports (`getOrder` not_found).
	 * Pages `/data/trades` for the order's whole market (never one token) since its
	 * placement and keeps only trades that name this exact order id as taker or
	 * maker (`aggregateRealizedFillForOrder`). A complete read with no such trade
	 * answers zero. An incomplete read (page cap, malformed page, failed or
	 * unattributable trade) throws: absence is never inferred from a partial read.
	 */
	/**
	 * bug.5162 — one or more orders' executions read from the authenticated
	 * CLOB trade history in a single market pagination pass. Page-level errors
	 * fail closed by throwing; per-order malformed or self-cross trades isolate
	 * as `unattributable`.
	 */
	async getOrdersFillsFromTrades(
		orderIds: readonly string[],
		query: OrderTradeFillsQuery,
	): Promise<ReadonlyMap<string, BatchOrderTradeFillsResult>> {
		const uniqueOrderIds = [
			...new Set(orderIds.filter((id) => id.trim().length > 0)),
		];
		const results = new Map<string, BatchOrderTradeFillsResult>();
		if (uniqueOrderIds.length === 0) return results;

		const start = Date.now();
		const singleOrderId =
			uniqueOrderIds.length === 1 ? uniqueOrderIds[0] : undefined;
		const contextLabel = singleOrderId ?? `batch(${uniqueOrderIds.length})`;
		// Market only, never asset_id: a cross-outcome (mint/merge) match lists
		// our maker order under a trade whose top-level asset is the other token.
		const params: { market: string; after?: string } = {
			market: query.market,
		};
		if (query.afterSec !== undefined)
			params.after = String(Math.max(0, Math.floor(query.afterSec)));

		try {
			const buckets = new Map<string, Trade[]>(
				uniqueOrderIds.map((id) => [id, []]),
			);
			let cursor: string | undefined;
			let pages = 0;
			for (;;) {
				if (pages >= ORDER_TRADES_MAX_PAGES)
					throw new FillAccountingPendingError(
						contextLabel,
						`PolymarketClobAdapter.getOrderFillsFromTrades: page cap ${ORDER_TRADES_MAX_PAGES} reached for ${contextLabel}`,
					);
				const page: unknown = await withSuppressedClobSdkDiagnostics(() =>
					this.client.getTradesPaginated(params, cursor),
				);
				pages += 1;
				const body = page as {
					trades?: unknown;
					next_cursor?: unknown;
					count?: unknown;
				};
				// The SDK maps a missing `data` to `[]`; a positive `count` on an
				// empty page is that malformed body. (`count` is not compared to the
				// page length, so a total-count reading cannot stall a long history.)
				if (
					!body ||
					!Array.isArray(body.trades) ||
					typeof body.next_cursor !== "string" ||
					(body.trades.length === 0 &&
						typeof body.count === "number" &&
						body.count > 0)
				)
					throw new FillAccountingPendingError(
						contextLabel,
						`PolymarketClobAdapter.getOrderFillsFromTrades: malformed trades page for ${contextLabel}`,
					);
				for (const trade of body.trades as Trade[]) {
					const matchedIds = new Set<string>();
					if (
						typeof trade?.taker_order_id === "string" &&
						buckets.has(trade.taker_order_id)
					) {
						matchedIds.add(trade.taker_order_id);
					}
					if (Array.isArray(trade?.maker_orders)) {
						for (const maker of trade.maker_orders) {
							if (
								typeof maker?.order_id === "string" &&
								buckets.has(maker.order_id)
							) {
								matchedIds.add(maker.order_id);
							}
						}
					}
					for (const matchedId of matchedIds) {
						buckets.get(matchedId)?.push(trade);
					}
				}
				if (body.next_cursor === ORDER_TRADES_END_CURSOR) break;
				if (body.next_cursor === cursor || body.next_cursor === "")
					throw new FillAccountingPendingError(
						contextLabel,
						`PolymarketClobAdapter.getOrderFillsFromTrades: cursor did not advance for ${contextLabel}`,
					);
				cursor = body.next_cursor;
			}

			let attributedTrades = 0;
			for (const orderId of uniqueOrderIds) {
				const attributed = buckets.get(orderId) ?? [];
				if (attributed.length === 0) {
					results.set(orderId, {
						status: "ok",
						fills: {
							orderId,
							filledShares: 0,
							filledUsdc: 0,
							fillPrice: null,
							tradeIds: [],
							trades: [],
							executionRole: null,
						},
					});
					continue;
				}
				const realized = aggregateRealizedFillForOrder(orderId, attributed);
				if (!realized) {
					results.set(orderId, { status: "unattributable", orderId });
					continue;
				}
				attributedTrades += realized.tradeIds.length;
				results.set(orderId, {
					status: "ok",
					fills: {
						orderId,
						filledShares: realized.totalShares,
						filledUsdc: realized.filledSizeUsdc,
						fillPrice: realized.fillPrice,
						tradeIds: realized.tradeIds,
						trades: realized.trades,
						executionRole: realized.executionRole,
					},
				});
			}

			const singleEntry = singleOrderId
				? results.get(singleOrderId)
				: undefined;
			if (singleOrderId && singleEntry?.status === "unattributable") {
				throw new FillAccountingPendingError(
					singleOrderId,
					`PolymarketClobAdapter.getOrderFillsFromTrades: unattributable or failed trades for ${singleOrderId}`,
				);
			}

			this.log.info(
				{
					event: "poly.clob.order_trades",
					phase: "ok",
					duration_ms: Date.now() - start,
					...(singleOrderId ? { order_id: singleOrderId } : {}),
					orders_count: uniqueOrderIds.length,
					pages,
					trade_count:
						singleEntry?.status === "ok"
							? singleEntry.fills.tradeIds.length
							: attributedTrades,
					...(singleEntry?.status === "ok"
						? {
								filled_shares: singleEntry.fills.filledShares,
								filled_usdc: singleEntry.fills.filledUsdc,
								execution_role: singleEntry.fills.executionRole ?? null,
							}
						: {}),
				},
				"getOrderFillsFromTrades: ok",
			);
			return results;
		} catch (err) {
			this.log.warn(
				{
					event: "poly.clob.order_trades",
					phase: "error",
					duration_ms: Date.now() - start,
					...(singleOrderId ? { order_id: singleOrderId } : {}),
					orders_count: uniqueOrderIds.length,
					error_code:
						err instanceof FillAccountingPendingError
							? err.code
							: classifyClientError(err).error_code,
					reason:
						err instanceof Error ? err.message.slice(0, 200) : String(err),
				},
				"getOrderFillsFromTrades: unavailable",
			);
			throw err;
		}
	}

	/**
	 * bug.5135 — one order's executions from the authenticated CLOB trade
	 * history, for an order the venue no longer reports (`getOrder` not_found).
	 * Pages `/data/trades` for the order's whole market (never one token) since its
	 * placement and keeps only trades that name this exact order id as taker or
	 * maker (`aggregateRealizedFillForOrder`). A complete read with no such trade
	 * answers zero. An incomplete read (page cap, malformed page, failed or
	 * unattributable trade) throws: absence is never inferred from a partial read.
	 */
	async getOrderFillsFromTrades(
		orderId: string,
		query: OrderTradeFillsQuery,
	): Promise<OrderTradeFills> {
		const map = await this.getOrdersFillsFromTrades([orderId], query);
		const entry = map.get(orderId);
		if (entry?.status !== "ok") {
			throw new FillAccountingPendingError(
				orderId,
				`PolymarketClobAdapter.getOrderFillsFromTrades: unattributable or failed trades for ${orderId}`,
			);
		}
		return entry.fills;
	}

	private async mapOrderWithRealizedTrades(
		open: ClobOpenOrderLike,
	): Promise<OrderReceipt> {
		const matchedShares = Number(open.size_matched);
		if (
			(typeof open.size_matched !== "number" &&
				typeof open.size_matched !== "string") ||
			(typeof open.size_matched === "string" &&
				!/^[0-9]+(?:\.[0-9]+)?$/.test(open.size_matched)) ||
			!Number.isFinite(matchedShares) ||
			matchedShares < 0
		) {
			throw new FillAccountingPendingError(
				open.id,
				`PolymarketClobAdapter.getOrder: invalid matched shares for ${open.id}`,
			);
		}
		if (matchedShares === 0) {
			if (
				normalizePolymarketStatus(open.status) === "filled" ||
				normalizePolymarketStatus(open.status) === "partial"
			)
				throw new FillAccountingPendingError(
					open.id,
					"executed status without matched quantity",
				);
			return mapOpenOrderToReceipt(open);
		}

		const limit = Number(open.price);
		const hints = {
			matchedShares,
			...(Number.isFinite(limit) && limit > 0 && limit < 1
				? { limitPrice: limit }
				: {}),
		};
		const tradeIds = [
			...new Set(
				(open.associate_trades ?? []).filter(
					(tradeId): tradeId is string =>
						typeof tradeId === "string" && tradeId.length > 0,
				),
			),
		];
		if (tradeIds.length === 0) {
			const tape = await this.realizedFromMarketTape(open, matchedShares);
			if (tape) return mapOpenOrderToReceipt(open, tape);
			throw new FillAccountingPendingError(
				open.id,
				`PolymarketClobAdapter.getOrder: matched order ${open.id} has no associated trades`,
				hints,
			);
		}

		const pages: Trade[][] = [];
		const maxConcurrentTradeReads = 4;
		for (
			let offset = 0;
			offset < tradeIds.length;
			offset += maxConcurrentTradeReads
		) {
			pages.push(
				...(await Promise.all(
					tradeIds
						.slice(offset, offset + maxConcurrentTradeReads)
						.map((tradeId) =>
							withSuppressedClobSdkDiagnostics(() =>
								this.client.getTrades({ id: tradeId }, true),
							),
						),
				)),
			);
		}
		const requested = new Set(tradeIds);
		const tradesById = new Map<string, Trade>();
		for (const trade of pages.flat()) {
			if (!requested.has(trade.id)) continue;
			if (tradesById.has(trade.id)) {
				throw new FillAccountingPendingError(
					open.id,
					`PolymarketClobAdapter.getOrder: duplicate associated trade ${trade.id} for ${open.id}`,
				);
			}
			tradesById.set(trade.id, trade);
		}
		if (tradesById.size !== tradeIds.length) {
			const tape = await this.realizedFromMarketTape(open, matchedShares);
			if (tape) return mapOpenOrderToReceipt(open, tape);
			throw new FillAccountingPendingError(
				open.id,
				`PolymarketClobAdapter.getOrder: incomplete associated trade IDs for ${open.id} (expected=${tradeIds.length}, observed=${tradesById.size})`,
				hints,
			);
		}
		const trades = tradeIds.map((tradeId) => tradesById.get(tradeId) as Trade);
		const realized = aggregateRealizedFillForOrder(open.id, trades);
		if (
			!realized ||
			Math.abs(realized.totalShares - matchedShares) >
				Math.max(1e-6, matchedShares * 1e-9)
		) {
			const tape = await this.realizedFromMarketTape(open, matchedShares);
			if (tape) return mapOpenOrderToReceipt(open, tape);
			throw new FillAccountingPendingError(
				open.id,
				`PolymarketClobAdapter.getOrder: incomplete realized trades for ${open.id} (matched=${matchedShares}, observed=${realized?.totalShares ?? 0})`,
				hints,
			);
		}
		return mapOpenOrderToReceipt(open, realized);
	}

	/**
	 * bug.5319 — Polymarket can report `size_matched` on our maker order while
	 * `associate_trades` stays empty or short until the order is purged (prod,
	 * 20 to 45 minutes). Read the authenticated market trade tape by exact
	 * order id, the read the not_found path already settles from, and accept it
	 * only when it accounts for every matched share. Anything else, including a
	 * failed or partial tape read, returns null so the caller still raises
	 * fill accounting pending with its hints.
	 */
	private async realizedFromMarketTape(
		open: ClobOpenOrderLike,
		matchedShares: number,
	): Promise<ClobRealizedFill | null> {
		const market = typeof open.market === "string" ? open.market.trim() : "";
		if (market.length === 0) return null;
		try {
			const fills = await this.getOrderFillsFromTrades(open.id, {
				market,
				...(typeof open.created_at === "number" &&
				Number.isFinite(open.created_at) &&
				open.created_at > 0
					? {
							afterSec:
								Math.floor(open.created_at) - ORDER_TAPE_PLACEMENT_SLACK_SEC,
						}
					: {}),
			});
			if (
				fills.orderId !== open.id ||
				fills.fillPrice === null ||
				!fills.executionRole ||
				Math.abs(fills.filledShares - matchedShares) >
					Math.max(1e-6, matchedShares * 1e-9)
			)
				return null;
			return {
				filledSizeUsdc: fills.filledUsdc,
				totalShares: fills.filledShares,
				fillPrice: fills.fillPrice,
				tradeIds: [...fills.tradeIds],
				trades: [...(fills.trades ?? [])],
				executionRole: fills.executionRole,
			};
		} catch {
			return null;
		}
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
			"listOpenOrders: start",
		);
		try {
			const open = await withSuppressedClobSdkDiagnostics(() =>
				this.client.getOpenOrders(apiParams),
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
				mapOpenOrderToReceipt(order as ClobOpenOrderLike),
			);
			const duration_ms = Date.now() - start;
			this.metrics.incr(POLY_CLOB_METRICS.listOpenOrdersTotal, {
				result: "ok",
			});
			this.metrics.observeDurationMs(
				POLY_CLOB_METRICS.listOpenOrdersDurationMs,
				duration_ms,
				{ result: "ok" },
			);
			this.log.debug(
				{
					event: "poly.clob.list_open_orders",
					phase: "ok",
					duration_ms,
					count: rows.length,
				},
				"listOpenOrders: ok",
			);
			return rows;
		} catch (err) {
			return this.handleListOpenOrdersUnavailable(start, {
				source: "throw",
				reason: listOpenOrdersUnavailableReason(err),
				...(err && typeof err === "object" && err.constructor?.name
					? { error_class: err.constructor.name }
					: {}),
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
		},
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
			{ result: "degraded" },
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
			"listOpenOrders: unavailable",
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
		placement: "market_fok" | "limit" = "market_fok",
	): Promise<MarketConstraints> {
		const start = Date.now();
		try {
			const [book, rawTickSize] = await withSuppressedClobSdkDiagnostics(() =>
				Promise.all([
					this.client.getOrderBook(tokenId),
					this.client.getTickSize(tokenId),
				]),
			);
			const minShares = Number(book.min_order_size);
			const tickSize = Number(rawTickSize);
			if (!Number.isFinite(minShares) || minShares <= 0) {
				throw new Error(
					`PolymarketClobAdapter.getMarketConstraints: unexpected min_order_size=${book.min_order_size} for token ${tokenId}`,
				);
			}
			if (!Number.isFinite(tickSize) || tickSize <= 0 || tickSize >= 1) {
				throw new Error(
					`PolymarketClobAdapter.getMarketConstraints: unexpected tickSize=${rawTickSize} for token ${tokenId}`,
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
				"getMarketConstraints: ok",
			);
			return {
				minShares,
				tickSize,
				...(minUsdcNotional === undefined ? {} : { minUsdcNotional }),
				// maker-only-placement: same book read, no extra request.
				topOfBook: readTopOfBook(book),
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
				"getMarketConstraints: error",
			);
			throw err;
		}
	}
}

/**
 * Best bid (max) and best ask (min) from a CLOB book. Never trusts level
 * order. A side with no valid level is `null` (empty), a valid state that is
 * distinct from a failed read.
 */
export function readTopOfBook(book: {
	bids?: ReadonlyArray<{ price: string | number }>;
	asks?: ReadonlyArray<{ price: string | number }>;
}): TopOfBook {
	const prices = (
		levels: ReadonlyArray<{ price: string | number }> | undefined,
	): number[] =>
		(levels ?? [])
			.map((level) => Number(level.price))
			.filter((price) => Number.isFinite(price) && price > 0 && price < 1);
	const bids = prices(book.bids);
	const asks = prices(book.asks);
	return {
		bestBid: bids.length > 0 ? Math.max(...bids) : null,
		bestAsk: asks.length > 0 ? Math.min(...asks) : null,
	};
}

// ---------------------------------------------------------------------------
// Mapping helpers (exported for unit tests)
// ---------------------------------------------------------------------------

function readStringAttribute(
	intent: OrderIntent,
	key: string,
): string | undefined {
	const value = intent.attributes?.[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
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
	/**
	 * maker-only-placement: a taker order was refused. Either the caller asked
	 * for a market order without `allow_taker`, or the CLOB rejected a
	 * post-only order that would cross the book. Nothing settled and no fee
	 * was paid. A clean skip, like `fokNoMatch`.
	 */
	takerRefused: "taker_refused",
	emptyResponse: "empty_response",
	httpError: "http_error",
	collateralPreflightUnavailable: "collateral_preflight_unavailable",
	dispatchDeadlineExceeded: "dispatch_deadline_exceeded",
	dispatchAborted: "dispatch_aborted",
	dispatchFence: "dispatch_fence",
	dispatchGuardUnavailable: "dispatch_guard_unavailable",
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

/** A POST may have succeeded; only reconciliation can release its reservation. */
class ClobSubmissionUnknownError extends Error {
	constructor() {
		super("CLOB submission outcome unknown: response missing order identity");
		this.name = "ClobSubmissionUnknownError";
	}
}

export class ClobRejectionError extends Error {
	readonly details: ClobFailureDetails;
	constructor(message: string, details: ClobFailureDetails) {
		super(message);
		this.name = "ClobRejectionError";
		this.details = details;
	}
}

/**
 * A guarded `POST /order` came back non-2xx. The order may or may not have
 * executed, so this is deliberately NOT a `ClobRejectionError`: callers keep
 * the ambiguous treatment. `details` is the venue's own classification
 * (code, status, text) so the adapter's log line can say why (bug.5246).
 */
class ClobHttpFailureError extends Error {
	readonly details: ClobFailureDetails;
	constructor(status: number, details: ClobFailureDetails) {
		super(`Guarded order HTTP failure (${status})`);
		// name stays "Error": receipts fall back to err.name and must not change.
		this.details = details;
	}
}

export class ClobDispatchFenceError extends ClobRejectionError {
	constructor() {
		super("Order was not dispatched: dispatch_fence", {
			error_code: "dispatch_fence",
			reason: "dispatch_fence",
			response_keys: [],
		});
	}
}

function classifyRejectionMessage(msg: string): PolyClobErrorCode {
	const lowered = msg.toLowerCase();
	// maker-only-placement: the CLOB refused a post-only order that would cross.
	if (
		lowered.includes("post-only") ||
		lowered.includes("post only") ||
		lowered.includes("postonly") ||
		lowered.includes("crosses book") ||
		lowered.includes("cross the book")
	)
		return POLY_CLOB_ERROR_CODES.takerRefused;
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

	// bug.5246: the guarded POST already classified the venue body.
	if (err instanceof ClobHttpFailureError) return enrich({ ...err.details });

	// The adapter's own below-floor refusal is thrown before anything is signed
	// or sent; it is an intent-shape problem, not an unclassified failure.
	if (
		err &&
		typeof err === "object" &&
		(err as { code?: unknown }).code === BELOW_MARKET_MIN_CODE
	) {
		return enrich({
			error_code: POLY_CLOB_ERROR_CODES.belowMinOrderSize,
			response_keys: [],
			reason: "below_market_floor",
		});
	}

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

	// maker-only-placement: a post-only cross refusal stays `taker_refused`
	// even when it arrives as a plain-text HTTP error body.
	const bodyText = typeof data === "string" && data !== "" ? data : message;
	const error_code = http_status
		? classifyRejectionMessage(bodyText) === POLY_CLOB_ERROR_CODES.takerRefused
			? POLY_CLOB_ERROR_CODES.takerRefused
			: POLY_CLOB_ERROR_CODES.httpError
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
	intent: OrderIntent,
): OrderReceipt {
	const r = (
		response && typeof response === "object" ? response : {}
	) as ClobOrderResponseLike;
	const placedOrderId = extractClobPlacedOrderId(response);
	// B2 — Polymarket returns `{success: false, errorMsg, orderID: "..."}` for
	// rejections (orderID can be populated even when the order was not accepted).
	// Treat an explicit `success === false` as a hard failure regardless of orderID.
	if (r.success === false) {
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
			details,
		);
	}

	if (!placedOrderId) throw new ClobSubmissionUnknownError();

	const rawStatus = r.status ?? "pending";
	const observedStatus = normalizePolymarketStatus(rawStatus);

	// B6 — Polymarket CLOB OrderResponse returns makingAmount/takingAmount as
	// DECIMAL USDC strings (e.g. "4.98473"), not atomic 1e6 units. An earlier
	// revision divided by 1,000,000 and produced filled_size_usdc off by a
	// factor of ~1M (observed live on 2026-04-17 fill 0x61f7ae0d…b58a).
	// For BUY, makingAmount is USDC paid; takingAmount is shares received.
	// For SELL, makingAmount is shares given; takingAmount is USDC received.
	const usdcRaw = intent.side === "BUY" ? r.makingAmount : r.takingAmount;
	const sharesRaw = intent.side === "BUY" ? r.takingAmount : r.makingAmount;
	const cost = finiteNonNegative(usdcRaw);
	const shares = finiteNonNegative(sharesRaw);
	// Preserve accepted identity and recovery ownership when POST accounting is unknown.
	const fillAccountingPending =
		cost === null ||
		shares === null ||
		(cost === 0) !== (shares === 0) ||
		(observedStatus === "filled" && cost === 0);
	const status = fillAccountingPending ? "open" : observedStatus;
	const filled_size_usdc = fillAccountingPending ? 0 : (cost ?? 0);

	// bug.5018 — surface realized fill data on the wire (was: dropped).
	// fill_price is VWAP (USDC / shares); only populated when a real match
	// occurred. Otherwise (status pending / no fill yet) leave undefined.
	const sharesNum = fillAccountingPending ? 0 : (shares ?? 0);
	const isRealizedFill =
		filled_size_usdc > 0 && Number.isFinite(sharesNum) && sharesNum > 0;
	const fill_price = isRealizedFill ? filled_size_usdc / sharesNum : undefined;
	const total_shares = isRealizedFill ? sharesNum : undefined;
	// Prod CLOB OrderResponse does not surface fees today — undefined when
	// absent. Stub fixtures (adapter-equivalence test) may inject `fee`.
	const fees_usdc =
		r.fee != null && Number.isFinite(Number(r.fee)) ? Number(r.fee) : undefined;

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
			...(fillAccountingPending ? { fillAccountingPending: true } : {}),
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
	trades: OwnOrderTrade[];
	executionRole: VenueFillRole;
}

/** Venue `match_time` (unix seconds, or `match_time_nano`) to ISO; null if unparseable. */
function tradeMatchTimeIso(trade: Trade): string | null {
	const nano = (trade as { match_time_nano?: unknown }).match_time_nano;
	let ms: number | null = null;
	if (typeof nano === "string" && /^[0-9]+$/.test(nano)) {
		ms = Number(nano) / 1e6;
	} else if (
		typeof trade.match_time === "string" &&
		/^[0-9]+(?:\.[0-9]+)?$/.test(trade.match_time)
	) {
		ms = Number(trade.match_time) * 1000;
	} else if (typeof trade.match_time === "string") {
		ms = Date.parse(trade.match_time);
	}
	if (ms === null || !Number.isFinite(ms)) return null;
	const date = new Date(ms);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function tradeSide(value: unknown): "BUY" | "SELL" | null {
	const upper = typeof value === "string" ? value.toUpperCase() : "";
	return upper === "BUY" || upper === "SELL" ? upper : null;
}

/**
 * Aggregate the authenticated CLOB trade receipts attributable to one order.
 * The order can be either the taker or one of several makers in a trade.
 * Failed settlement attempts are excluded; duplicate trade rows and single-trade
 * self-cross ambiguity (both taker and maker on the same trade) fail closed.
 */
export function aggregateRealizedFillForOrder(
	orderId: string,
	trades: readonly Trade[],
): ClobRealizedFill | null {
	let totalShares = 0;
	let filledSizeUsdc = 0;
	const tradeIds: string[] = [];
	const ownTrades: OwnOrderTrade[] = [];
	const seen = new Set<string>();
	let sawTaker = false;
	let sawMaker = false;

	for (const trade of trades) {
		if (typeof trade?.status !== "string") return null;
		const normalizedStatus = trade.status.trim().toUpperCase();
		if (
			seen.has(trade.id) ||
			normalizedStatus === "FAILED" ||
			normalizedStatus.endsWith("_FAILED")
		)
			return null;
		seen.add(trade.id);

		const isTaker = trade.taker_order_id === orderId;
		const matchingMakers = Array.isArray(trade.maker_orders)
			? trade.maker_orders.filter((maker) => maker.order_id === orderId)
			: [];
		if (isTaker && matchingMakers.length > 0) return null;
		if (matchingMakers.length > 1) return null;

		let matched = false;
		if (isTaker) {
			const shares = finitePositive(trade.size);
			const price = finitePositive(trade.price);
			if (shares === null || price === null) return null;
			totalShares += shares;
			filledSizeUsdc += shares * price;
			sawTaker = true;
			matched = true;
			const takerSide = tradeSide(trade.side);
			if (takerSide !== null)
				ownTrades.push({
				tradeId: trade.id,
				tokenId: trade.asset_id,
				side: takerSide,
				price,
				shares,
				role: "taker",
				feeRateBps: finiteNonNegative(trade.fee_rate_bps),
				matchTime: tradeMatchTimeIso(trade),
				txHash: trade.transaction_hash ?? null,
			});
		} else if (matchingMakers.length === 1) {
			const maker = matchingMakers[0];
			if (!maker) return null;
			const shares = finitePositive(maker.matched_amount);
			const price = finitePositive(maker.price);
			if (shares === null || price === null) return null;
			totalShares += shares;
			filledSizeUsdc += shares * price;
			sawMaker = true;
			matched = true;
			// Our leg's token and side: the maker row carries them when the venue
			// sends them; otherwise the opposite of the taker on the same token, or
			// the taker's side on the other token (mint/merge match).
			const takerSide = tradeSide(trade.side);
			const makerToken = maker.asset_id || trade.asset_id;
			const makerSide =
				tradeSide(maker.side) ??
				(takerSide === null
					? null
					: makerToken === trade.asset_id
						? takerSide === "BUY"
							? "SELL"
							: "BUY"
						: takerSide);
			if (makerSide !== null)
				ownTrades.push({
				tradeId: trade.id,
				tokenId: makerToken,
				side: makerSide,
				price,
				shares,
				role: "maker",
				feeRateBps: finiteNonNegative(maker.fee_rate_bps),
				matchTime: tradeMatchTimeIso(trade),
				txHash: trade.transaction_hash ?? null,
			});
		}
		if (!matched) return null;
		tradeIds.push(trade.id);
	}

	if (totalShares <= 0 || filledSizeUsdc <= 0) return null;
	const executionRole: VenueFillRole =
		sawTaker && sawMaker ? "mixed" : sawTaker ? "taker" : "maker";
	return {
		filledSizeUsdc,
		totalShares,
		fillPrice: filledSizeUsdc / totalShares,
		tradeIds,
		trades: ownTrades,
		executionRole,
	};
}

function finiteNonNegative(value: unknown): number | null {
	if (
		(typeof value !== "number" && typeof value !== "string") ||
		(typeof value === "string" && !/^[0-9]+(?:\.[0-9]+)?$/.test(value))
	)
		return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function finitePositive(value: unknown): number | null {
	const parsed = finiteNonNegative(value);
	return parsed !== null && parsed > 0 ? parsed : null;
}

export function mapOpenOrderToReceipt(
	open: ClobOpenOrderLike,
	realized?: ClobRealizedFill,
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
			realizedFillSource: realized ? "clob_associated_trades" : "unavailable",
			...(realized
				? {
						realizedTradeIds: realized.tradeIds,
						realizedTrades: realized.trades,
						venueFillRole: realized.executionRole,
					}
				: {}),
			...(open.market ? { market: open.market } : {}),
			...(open.asset_id ? { tokenId: open.asset_id } : {}),
			...(open.outcome ? { outcome: open.outcome } : {}),
			...(typeof open.created_at === "number"
				? { createdAt: open.created_at }
				: {}),
		},
	};
}
