// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/domain/order`
 * Purpose: Zod schemas and pure helpers for Run-phase order types — OrderIntent, OrderReceipt, OrderStatus, Fill, GetOrderResult, and limit-price tick normalization.
 * Scope: Pure type definitions used by the MarketProviderPort Run methods and by node-level copy-trade decision logic. Does not contain I/O or adapter dependencies.
 * Invariants:
 *   - IDEMPOTENT_BY_CLIENT_ID: every OrderIntent carries a caller-provided client_order_id.
 *   - PROVIDER_AGNOSTIC: provider-specific fields live under `attributes`, never as first-class fields.
 *   - FILL_ID_COMPOSITE: Fill.fill_id is `"<source>:<native_id>"` per P0.2 (task.0315 Phase 0 Findings).
 *   - GETORDER_NEVER_NULL: `getOrder` callers receive a discriminated `GetOrderResult`; null is
 *     never a valid return. Callers MUST branch on the discriminant. (task.0328 CP1)
 *   - RECEIPT_FILL_FIELDS_UNDEFINED_WHEN_UNFILLED (bug.5018): `fill_price` / `total_shares` /
 *     `fees_usdc` are populated ONLY for realized fills (status ∈ filled | partial). Open /
 *     pending / canceled / error receipts leave them `undefined` — distinct from "the adapter
 *     dropped them". Adapter symmetry is CI-gated by `tests/adapter-equivalence.test.ts`.
 * Side-effects: none
 *   poly-paper-trading-shortcomings (S3/S4 — closed by bug.5018)
 * @public
 */

import { z } from "zod";
import { MarketProviderSchema } from "./schemas.js";

/** Fill observation source — composite key namespace for `Fill.fill_id`. */
export const FillSourceSchema = z.enum(["data-api", "clob-ws", "chain"]);
export type FillSource = z.infer<typeof FillSourceSchema>;

/** Buy or sell side on a market outcome. */
export const OrderSideSchema = z.enum(["BUY", "SELL"]);
export type OrderSide = z.infer<typeof OrderSideSchema>;

/**
 * Order lifecycle status returned by a platform.
 * Mapped from platform-specific states to this canonical set by adapters.
 */
export const OrderStatusSchema = z.enum([
	"pending",
	"open",
	"filled",
	"partial",
	"canceled",
	"error",
]);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

/**
 * Caller's request to place an order on a prediction-market platform.
 *
 * Price is the limit price on the outcome share, not USD — for binary markets
 * this is in the closed interval [0, 1] (dollar price per share of the outcome
 * being bought). Size is expressed in USDC dollars (not atomic units) to keep
 * the port surface platform-agnostic; adapters convert to native units.
 *
 * `client_order_id` is the idempotency key. Per task.0315 `IDEMPOTENT_BY_CLIENT_ID`:
 * `client_order_id = hash(target_id || fill_id)` at the copy-trade decision layer,
 * and the platform dedupes repeat submissions server-side at order-placement time.
 */
export const OrderIntentSchema = z.object({
	provider: MarketProviderSchema,
	/** Cogni-normalized market id: "prediction-market:{provider}:{sourceId}" */
	market_id: z.string().min(1),
	/** Outcome label (e.g., "YES" / "NO" for binary markets) */
	outcome: z.string().min(1),
	side: OrderSideSchema,
	/** Size in USDC dollars (not atomic units). Adapters convert to native units. */
	size_usdc: z.number().positive(),
	/** Limit price on the outcome share (0–1 for binary; 0–100 for Kalshi cents). */
	limit_price: z.number().positive(),
	/** Caller idempotency key — adapters pass verbatim to the platform. */
	client_order_id: z.string().min(1),
	/** Absolute Unix epoch milliseconds; refuse dispatch at or after this time.
	 * This bounds request eligibility, not the lifetime of an accepted order.
	 */
	dispatch_deadline_at_ms: z.number().finite().int().optional(),
	/** Optional in-process stop signal; never serialized onto the venue wire. */
	dispatch_signal: z.instanceof(AbortSignal).optional(),
	/**
	 * Platform-specific placement fields (e.g., Polymarket `asset` = ERC1155 token id,
	 * `orderType` = GTC/FOK). Adapters interpret; callers do not populate unless
	 * they already know the target platform.
	 */
	attributes: z.record(z.string(), z.unknown()).optional(),
});
export type OrderIntent = z.infer<typeof OrderIntentSchema>;

export type LimitPriceTickNormalization =
	| {
			ok: true;
			price: number;
	  }
	| {
			ok: false;
			reason: "price_outside_clob_bounds" | "invalid_tick_size";
			nearestValidPrice: number | null;
	  };

/**
 * Normalize a binary-outcome limit price to the venue's tick grid. Prices are
 * valid from one tick through `1 - tick`; a target price may round to the
 * nearest representable tick, but only when it is no farther than half a tick.
 */
export function normalizeLimitPriceToTick(
	price: number,
	tickSize: number,
): LimitPriceTickNormalization {
	if (
		!Number.isFinite(price) ||
		!Number.isFinite(tickSize) ||
		tickSize <= 0 ||
		tickSize >= 1
	) {
		return { ok: false, reason: "invalid_tick_size", nearestValidPrice: null };
	}

	const scale = Math.round(1 / tickSize);
	if (scale <= 1 || Math.abs(1 / scale - tickSize) > 1e-12) {
		return { ok: false, reason: "invalid_tick_size", nearestValidPrice: null };
	}

	const roundedTicks = Math.round(price * scale);
	const validTicks = Math.min(Math.max(roundedTicks, 1), scale - 1);
	const normalized = validTicks / scale;
	const distance = Math.abs(price - normalized);
	const epsilon = 1e-12;

	if (distance > tickSize / 2 + epsilon) {
		return {
			ok: false,
			reason: "price_outside_clob_bounds",
			nearestValidPrice: normalized,
		};
	}

	return { ok: true, price: normalized };
}

/**
 * Platform receipt after order submission. `order_id` is the platform-assigned
 * identifier (distinct from `client_order_id`). `filled_size_usdc` tracks
 * realized fills for status polling; `status` is the canonical mapping.
 *
 * Contract note (bug.5018 — NOT a Zod-enforceable invariant; Zod cannot encode
 * realized-vs-intent semantics):
 *   - `filled_size_usdc` is REALIZED USDC notional on matched volume, never the
 *     intent's submitted size. Adapters that have no realized fill data MUST
 *     emit 0 (canceled before any match) — never echo back `intent.size_usdc`.
 *   - `fill_price`, `total_shares`, `fees_usdc` are populated ONLY when the
 *     receipt represents a realized fill (status ∈ {filled, partial}). They
 *     MUST be `undefined` for open / pending / canceled / error receipts —
 *     distinct from "the adapter dropped the field".
 *   - `fill_price` is VWAP across all matched levels (cumulative USDC / cumulative shares).
 *   - Both PaperAdapter and PolymarketClobAdapter MUST produce structurally
 *     identical values for these fields on a canonical fill (CI-gated by
 *     `tests/adapter-equivalence.test.ts`).
 */
export const OrderReceiptSchema = z.object({
	/** Platform-assigned order id — used for cancel / status lookup. */
	order_id: z.string().min(1),
	/** Echoes OrderIntent.client_order_id for caller correlation. */
	client_order_id: z.string().min(1),
	status: OrderStatusSchema,
	/** Cumulative filled size in USDC dollars at time of receipt. */
	filled_size_usdc: z.number().min(0),
	/** Realized fill VWAP (outcome-share price). Undefined when no fill yet. */
	fill_price: z.number().positive().optional(),
	/** Realized shares filled (cumulative across matched levels). Undefined when no fill yet. */
	total_shares: z.number().positive().optional(),
	/** Realized fees in USDC. Often 0 on prod Polymarket. Undefined when no fill yet. */
	fees_usdc: z.number().min(0).optional(),
	/** ISO-8601 — platform-reported submission time (falls back to adapter clock). */
	submitted_at: z.string().min(1),
	/** Platform-specific receipt fields (rawStatus, maker/taker flag, etc.). */
	attributes: z.record(z.string(), z.unknown()).optional(),
});
export type OrderReceipt = z.infer<typeof OrderReceiptSchema>;

/**
 * Normalized fill observation — a trade that has happened on a tracked wallet.
 *
 * `fill_id` is composite `"<source>:<native_id>"` per task.0315 P0.2 decision:
 *   - `data-api` source: native_id = `${transactionHash}:${asset}:${side}:${timestamp}`
 *     Empty-transactionHash rows MUST be rejected upstream (DA_EMPTY_HASH_REJECTED invariant)
 *     — they cannot be reliably deduped cross-source and are incapable of being mirrored.
 *   - `clob-ws` source: native_id = operator trade id (shape committed in the P4 migration).
 *
 * `size_usdc` is in USDC dollars (notional on the outcome share, not atomic units).
 * `observed_at` is ISO-8601; adapters normalize unix-seconds inputs.
 */
export const FillSchema = z.object({
	/** Wallet that produced the fill (the target being copied). */
	target_wallet: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
	/** Composite "<source>:<native_id>". See FILL_ID_SHAPE_DECIDED invariant. */
	fill_id: z.string().min(1),
	source: FillSourceSchema,
	/** Cogni-normalized market id. */
	market_id: z.string().min(1),
	outcome: z.string().min(1),
	side: OrderSideSchema,
	/** Executed price on the outcome share (0–1 for binary). */
	price: z.number().positive(),
	/** Notional size in USDC dollars (not atomic units). */
	size_usdc: z.number().positive(),
	/** ISO-8601 timestamp of fill observation (match-time for WS, settlement-time for DA). */
	observed_at: z.string().min(1),
	/** Platform-specific fields (asset/conditionId for Polymarket; trade_id for WS). */
	attributes: z.record(z.string(), z.unknown()).optional(),
});
export type Fill = z.infer<typeof FillSchema>;

/**
 * Discriminated-union result for `getOrder` calls.
 *
 * GETORDER_NEVER_NULL invariant (task.0328 CP1): `getOrder` must never return
 * `null`. 404 / empty-body responses from the CLOB produce `{ status: "not_found" }`.
 * Network errors still throw — those are unrelated failure modes.
 *
 * Callers MUST branch on the discriminant:
 *   if (result.status === "not_found") { ... }
 *   const receipt = result.found;
 */
export type GetOrderResult =
	| { found: OrderReceipt }
	| { status: "not_found"; readonly simulatorLost?: PaperSimulatorLost };

/**
 * bug.5201 — the paper sidecar proved this order id was issued by a prior
 * sidecar boot. Every boot keeps its simulator in an ephemeral data dir, so
 * the order no longer exists anywhere and can never fill. Paper venue only;
 * a plain `not_found` never carries it.
 */
export interface PaperSimulatorLost {
	readonly issuedBoot: string;
	readonly currentBoot: string;
}

export const VenueFillRoleSchema = z.enum(["maker", "taker", "mixed"]);
export type VenueFillRole = z.infer<typeof VenueFillRoleSchema>;

/**
 * One own execution of one order (task.1791071157). `role` is the leg our order
 * played in the trade; `feeRateBps` is our leg's rate (maker_orders[].fee_rate_bps
 * as maker, trade.fee_rate_bps as taker). `matchTime` is ISO-8601 or null when
 * the venue stamp is unparseable (the ledger then refuses to store the order).
 */
export interface OwnOrderTrade {
	readonly tradeId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly price: number;
	readonly shares: number;
	readonly role: "maker" | "taker";
	readonly feeRateBps: number | null;
	readonly matchTime: string | null;
	readonly txHash: string | null;
}

/**
 * One order's executions read from the authenticated CLOB trade history
 * (bug.5135). Trades are attributed by exact order id (taker_order_id or
 * maker_orders[].order_id), never by token or price. A complete read with no
 * attributed trade answers zero; an incomplete or malformed read throws.
 */
export interface OrderTradeFills {
	readonly orderId: string;
	readonly filledShares: number;
	readonly filledUsdc: number;
	/** Volume-weighted execution price; null when nothing executed. */
	readonly fillPrice: number | null;
	readonly tradeIds: readonly string[];
	/** Per-trade executions behind the aggregate (task.1791071157). */
	readonly trades?: readonly OwnOrderTrade[];
	/** Proven execution role across all attributed trades; null when nothing executed. */
	readonly executionRole?: VenueFillRole | null;
}

/** Per-order outcome returned by batched `getOrdersFillsFromTrades`. */
export type BatchOrderTradeFillsResult =
	| { readonly status: "ok"; readonly fills: OrderTradeFills }
	| { readonly status: "unattributable"; readonly orderId: string };

/**
 * Scope of the trade-history read: the order's market and placement time.
 * Never filtered by outcome token: a maker order matched against a buyer of
 * the other outcome (mint/merge match) sits in a trade whose top-level
 * `asset_id` is the other token; only order-id attribution is exact.
 */
export interface OrderTradeFillsQuery {
	/** Condition id of the order's market. */
	readonly market: string;
	/** Unix seconds; must be at or before the order's placement. Absent = whole history. */
	readonly afterSec?: number;
}

/**
 * The venue's answer to one cancel request (task.1791071054). A cancel that
 * returns without an error is not proof the order was cancelled: Polymarket
 * answers `{ canceled: [...], not_canceled: { id: reason } }`, and a matched
 * order lands in `not_canceled`.
 *   - `canceled`: the venue listed the id as cancelled.
 *   - `not_canceled`: the venue refused, with its reason (matched, or already
 *     cancelled; ambiguous, so the caller reads the order before writing a
 *     terminal status).
 *   - `not_found`: the venue answered 404 for the id.
 *   - `unconfirmed`: the call succeeded but the body named the id in neither
 *     list (older clients, paper sidecar).
 */
export type CancelOrderOutcome =
	| { readonly status: "canceled" }
	| { readonly status: "not_canceled"; readonly reason: string }
	| {
			readonly status: "not_found";
			readonly simulatorLost?: PaperSimulatorLost;
	  }
	| { readonly status: "unconfirmed" };

/** Venue reasons are free text; logs and ledger rows keep a bounded prefix. */
const CANCEL_REASON_MAX_CHARS = 160;

/**
 * Classify a cancel response body for one order id. Accepts the CLOB REST
 * shape (`not_canceled`) and the V2 client's camel-cased `notCanceled`; ids
 * compare case-insensitively. Pure.
 */
export function cancelOutcomeFromResponse(
	body: unknown,
	orderId: string,
): CancelOrderOutcome {
	if (!body || typeof body !== "object") return { status: "unconfirmed" };
	const id = orderId.toLowerCase();
	const record = body as {
		canceled?: unknown;
		not_canceled?: unknown;
		notCanceled?: unknown;
	};
	const refused = record.not_canceled ?? record.notCanceled;
	if (refused && typeof refused === "object") {
		for (const [key, reason] of Object.entries(
			refused as Record<string, unknown>,
		)) {
			if (key.toLowerCase() !== id) continue;
			const text =
				typeof reason === "string" && reason.trim().length > 0
					? reason.trim()
					: "unspecified";
			return {
				status: "not_canceled",
				reason: text.slice(0, CANCEL_REASON_MAX_CHARS),
			};
		}
	}
	if (
		Array.isArray(record.canceled) &&
		record.canceled.some(
			(entry) => typeof entry === "string" && entry.toLowerCase() === id,
		)
	) {
		return { status: "canceled" };
	}
	return { status: "unconfirmed" };
}
