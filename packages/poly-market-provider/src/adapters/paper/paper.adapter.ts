// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/paper/paper.adapter`
 * Purpose: Paper-trading adapter — typed IPC client over the hosted paper-trader
 *   sidecar (`sidecars/paper-trader`, NautilusTrader matching engine). Same `MarketProviderPort` shape as `PolymarketClobAdapter`, but Run-phase methods
 *   route to a loopback HTTP endpoint instead of the CLOB. Read-phase methods
 *   (`listMarkets`, `getMarketConstraints`) delegate to an injected live `readSource` so paper
 *   trades respect real tick + min-size constraints from Polymarket production.
 * Scope: HTTP IPC + Zod parsing. **No fill logic.** Fills, queue position and fees come from
 *   NautilusTrader inside the sidecar. If the sidecar misreports fees or fills, fix the engine
 *   pin or configuration there — never add fill logic here.
 * Invariants:
 *   - ADAPTERS_NOT_IN_CORE, PACKAGES_NO_ENV — sidecar URL is constructor-injected.
 *   - MARKET_PROVIDER_SHAPE_FROZEN — constructor + method list is stable from P1 on.
 *   - PAPER_DELEGATES_READS_TO_LIVE — `listMarkets` + `getMarketConstraints` must return live
 *     data so the copy-trade algorithm exercises real tick + min-size code paths under paper
 *     mode. Without delegation, `PRICE_TICK_NORMALIZED` cannot fire correctly.
 *   - PAPER_POPULATES_FILLED_USDC — the receipt's `filled_size_usdc` must reflect the sidecar's
 *     actual fill amount (0 for resting, partial for partial fills, full notional for fills).
 *     Required for `CAP_COUNTS_REALIZED_ON_CANCEL`; without it, cap accounting drifts on paper.
 *   - PAPER_NEVER_SILENTLY_RESEEDS — the adapter pins the sidecar `X-Paper-Boot-Id` it first
 *     sees per (sidecar, account). A different boot, or a 410 `simulator_state_lost`, opens a
 *     new labelled segment (`paper_simulator_lost`): `onSimulatorLost` fires once, the
 *     detecting `listOpenOrders` refuses, and every receipt placed afterwards carries
 *     `attributes.paper_segment` + `attributes.paper_simulator_lost`. Two simulators are never
 *     spliced into one continuous account (bug.5203).
 *   - PAPER_GETORDER_NEVER_NULL — the discriminated `GetOrderResult` is enforced exactly as in
 *     the CLOB adapter (task.0328 CP1).
 * Side-effects: HTTP IO to the loopback sidecar.
 * @public
 */

import { z } from "zod";
import {
	type CancelOrderOutcome,
	type GetOrderResult,
	type OrderIntent,
	OrderReceiptSchema,
	type PaperSimulatorLost,
} from "../../domain/order.js";
import type {
	ListMarketsParams,
	MarketProvider,
	NormalizedMarket,
} from "../../domain/schemas.js";
import {
	type MarketConstraints,
	type MarketProviderConfig,
	type MarketProviderPort,
	OrderNotSupportedError,
} from "../../port/market-provider.port.js";
import { isPostOnlyIntent, isTakerOptIn } from "../post-only.js";

const DEFAULT_SIDECAR_BASE_URL = "http://localhost:9100";

export type PaperCarryOverRead =
	| {
			readonly kind: "held";
			readonly shares: number;
			readonly avgPrice: number;
	  }
	| { readonly kind: "flat" }
	| { readonly kind: "pending" };

export type PaperCarryOverPositionResolver = (params: {
	readonly accountId: string;
	readonly bootId: string;
	readonly marketId: string;
	readonly tokenId: string;
}) => Promise<PaperCarryOverRead>;

export interface PaperPositionReconciledEvent {
	readonly accountId: string;
	readonly bootId: string;
	readonly tokenId: string;
	readonly reconciled: boolean;
	readonly alreadyReconciled: boolean;
	readonly shares: number;
	readonly avgPrice: number;
}

/** Process-wide per-`(sidecar, account, bootId, tokenId)` reconciled set (bug.5372). */
export type PaperReconciledPositions = Set<string>;
const SHARED_RECONCILED_POSITIONS: PaperReconciledPositions = new Set();
const INFLIGHT_RECONCILIATIONS = new WeakMap<
	PaperReconciledPositions,
	Map<string, Promise<void>>
>();
const MAX_RECONCILED_POSITIONS = 4096;

const ReconcilePositionResponseSchema = z.object({
	bootId: z.string().regex(/^[0-9a-f]{12}$/),
	reconciled: z.boolean(),
	alreadyReconciled: z.boolean(),
	shares: z.number().finite().nonnegative(),
});

class BootMismatchRetrySentinel extends Error {
	constructor(readonly nextBoot: string) {
		super(`boot_id_mismatch:${nextBoot}`);
		this.name = "BootMismatchRetrySentinel";
	}
}

export interface PaperAdapterConfig extends MarketProviderConfig {
	/** Absolute qualification deadline (epoch ms), enforced by the native helper too. */
	actionDeadlineAt?: number;
	/** Durable account identity carried on every stateful sidecar request. */
	accountId?: string;
	/** Seed used only when the sidecar first opens this account namespace. */
	startingBalanceUsdc?: number;
	/**
	 * The underlying platform this paper adapter simulates. Used as a label on
	 * telemetry emitted by the sidecar wrapper.
	 */
	providerIdentity?: MarketProvider;
	/**
	 * Base URL of the hosted paper-trader sidecar. The sidecar
	 * is expected to run in the same k8s pod and be reachable on loopback. The
	 * adapter itself reads no env vars (`PACKAGES_NO_ENV`); the bootstrap supplies
	 * this from `PAPER_SIDECAR_URL`.
	 */
	sidecarBaseUrl?: string;
	/**
	 * Live `MarketProviderPort` adapter the paper adapter delegates read calls
	 * to. `listMarkets` and `getMarketConstraints` must return real Polymarket
	 * data — paper trades respect real ticks + min-size + market discovery.
	 */
	readSource?: MarketProviderPort;
	/**
	 * Injectable for tests. Defaults to globalThis.fetch.
	 */
	fetchImpl?: typeof fetch;
	/** Fired once per detected simulator loss. Must not throw into the adapter. */
	onSimulatorLost?: (segment: PaperSimulatorLostSegment) => void;
	/** Injectable for tests. Defaults to a process-wide map. */
	bootPins?: PaperBootPins;
	/** Optional prior-boot position resolver for restart-safe SELLs (bug.5372). */
	resolveCarryOverPosition?: PaperCarryOverPositionResolver;
	/** Injectable reconciled-position cache for tests. Defaults to process-wide set. */
	reconciledPositions?: PaperReconciledPositions;
	/** Fired once when `/reconcile-position-v1` completes. Must not throw into the adapter. */
	onPositionReconciled?: (event: PaperPositionReconciledEvent) => void;
}

const BOOT_SHAPE = /^[0-9a-f]{12}$/;

/** One detected sidecar restart for one paper account (bug.5203). */
export interface PaperSimulatorLostSegment {
	readonly accountId: string;
	/** 1 for the first restart seen, then 2, ... */
	readonly segment: number;
	readonly issuedBoot: string;
	readonly currentBoot: string;
	/** ISO-8601 detection time. */
	readonly detectedAt: string;
	readonly source: "boot_changed" | "http_410";
}

interface BootPin {
	boot: string;
	segment: number;
	supportsPositionReconciliation?: boolean;
	lost?: PaperSimulatorLostSegment & { listRefused: boolean };
}

/** Process-wide pins, so a rebuilt adapter for the same account keeps its pin. */
export type PaperBootPins = Map<string, BootPin>;
const SHARED_BOOT_PINS: PaperBootPins = new Map();

/** Network timeout for a single sidecar call (ms). */
const SIDECAR_TIMEOUT_MS = 10_000;

/**
 * Structured failure thrown by every paper-adapter HTTP method. Carries
 * `.details` shaped like the live-CLOB error path so the mirror-pipeline
 * catch (`err.details.error_code`) classifies paper failures the same way it
 * classifies CLOB failures — instead of falling back to the generic
 * `placement_failed` bucket with no `errorReason` (bug.5060).
 */
export class PaperDispatchFenceError extends Error {
	readonly reason = "dispatch_fence";
	constructor() {
		super("Order was not dispatched: dispatch_fence");
	}
}

/** The FastAPI `detail` string of a sidecar error body, or undefined. */
function sidecarDetail(text: string): string | undefined {
	try {
		const detail = (JSON.parse(text) as { detail?: unknown }).detail;
		return typeof detail === "string" ? detail : undefined;
	} catch {
		return undefined;
	}
}

export class PaperAdapterError extends Error {
	readonly details: {
		error_code:
			| "paper_intent_invalid"
			| "fok_no_match"
			| "paper_maker_admission_refused"
			| "paper_feed_gap_unknown"
			| "paper_sidecar_http_error"
			| "paper_sidecar_unavailable"
			| "paper_simulator_lost";
		reason: string;
		error_class: "PaperAdapterError";
		operation: "placeOrder" | "cancelOrder" | "getOrder" | "listOpenOrders";
		http_status?: number;
		response_body?: string;
	};
	constructor(
		message: string,
		details: Omit<PaperAdapterError["details"], "error_class">,
	) {
		super(message);
		this.name = "PaperAdapterError";
		this.details = { ...details, error_class: "PaperAdapterError" };
	}
}

/** Request body shape posted to the sidecar's place-order endpoint. */
const PlaceOrderRequestSchema = z.object({
	action_deadline_at_ms: z.number().int().positive().optional(),
	maker_post_only: z.boolean().optional(),
	account_id: z.string().min(1),
	starting_balance_usdc: z.number().positive(),
	client_order_id: z.string().min(1),
	market_id: z.string().min(1),
	token_id: z.string().min(1).optional(),
	outcome: z.string().min(1),
	side: z.enum(["BUY", "SELL"]),
	size_usdc: z.number().positive(),
	limit_price: z.number().positive(),
	attributes: z.record(z.string(), z.unknown()).optional(),
});

/**
 * PaperAdapter — Phase 3 body.
 *
 * Methods that touch order state route HTTP to the sidecar. Methods that read
 * market structure delegate to the injected `readSource`. The adapter holds no
 * credentials and no per-pod state — the sidecar owns the open-order book.
 *
 * @public
 */
export class PaperAdapter implements MarketProviderPort {
	readonly provider: MarketProvider;

	private readonly sidecarBaseUrl: string;
	private readonly accountId: string | undefined;
	private readonly startingBalanceUsdc: number | undefined;
	private readonly readSource: MarketProviderPort | undefined;
	private readonly fetchImpl: typeof fetch;
	private readonly actionDeadlineAt: number | undefined;
	private readonly onSimulatorLost:
		| ((segment: PaperSimulatorLostSegment) => void)
		| undefined;
	private readonly bootPins: PaperBootPins;
	private readonly resolveCarryOverPosition:
		| PaperCarryOverPositionResolver
		| undefined;
	private readonly reconciledPositions: PaperReconciledPositions;
	private readonly onPositionReconciled:
		| ((event: PaperPositionReconciledEvent) => void)
		| undefined;

	constructor(config: PaperAdapterConfig = {}) {
		this.provider = config.providerIdentity ?? "polymarket";
		this.sidecarBaseUrl = (
			config.sidecarBaseUrl ?? DEFAULT_SIDECAR_BASE_URL
		).replace(/\/$/, "");
		this.accountId = config.accountId;
		this.actionDeadlineAt = config.actionDeadlineAt;
		this.startingBalanceUsdc = config.startingBalanceUsdc;
		this.readSource = config.readSource;
		this.onSimulatorLost = config.onSimulatorLost;
		this.bootPins = config.bootPins ?? SHARED_BOOT_PINS;
		this.resolveCarryOverPosition = config.resolveCarryOverPosition;
		this.reconciledPositions =
			config.reconciledPositions ?? SHARED_RECONCILED_POSITIONS;
		this.onPositionReconciled = config.onPositionReconciled;
		this.fetchImpl =
			config.fetchImpl ?? (globalThis.fetch.bind(globalThis) as typeof fetch);
	}

	async listMarkets(params?: ListMarketsParams): Promise<NormalizedMarket[]> {
		if (!this.readSource) {
			throw new OrderNotSupportedError(
				this.provider,
				"placeOrder",
				"paper adapter requires `readSource` for market discovery — inject a live adapter at bootstrap",
			);
		}
		return this.readSource.listMarkets(params);
	}

	async placeOrder(intent: OrderIntent): Promise<OrderReceiptSchemaInferred> {
		const account = this.requirePaperAccount("placeOrder");
		const maker = intent.attributes?.quote_level !== undefined;
		if (
			maker &&
			(typeof intent.attributes?.quote_level !== "string" ||
				!isPostOnlyIntent(intent))
		) {
			throw new PaperAdapterError("paper maker intent invalid", {
				error_code: "paper_intent_invalid",
				reason: "post_only_required",
				operation: "placeOrder",
			});
		}
		const taker =
			!maker &&
			intent.side === "BUY" &&
			intent.attributes?.placement === "market_fok" &&
			isTakerOptIn(intent);
		const deadline =
			maker || taker
				? Math.min(
						this.actionDeadlineAt ?? Infinity,
						intent.dispatch_deadline_at_ms ?? Infinity,
						Date.now() + SIDECAR_TIMEOUT_MS,
					)
				: this.actionDeadlineAt;
		const dispatchFence = (
			intent as OrderIntent & { dispatch_fence?: () => boolean }
		).dispatch_fence;
		if (taker) {
			if (dispatchFence && !dispatchFence())
				throw new PaperDispatchFenceError();
			if (
				typeof intent.attributes?.token_id !== "string" ||
				!intent.attributes.token_id
			) {
				throw new PaperAdapterError("paper taker token identity invalid", {
					error_code: "paper_intent_invalid",
					reason: "token_identity",
					operation: "placeOrder",
				});
			}
			await this.requireCapability("takerFok", "fok-max-price-v1", deadline);
		}
		if (maker) {
			if (dispatchFence && !dispatchFence())
				throw new PaperDispatchFenceError();
			const a = intent.attributes;
			if (
				(a?.orderType !== undefined && a.orderType !== "GTC") ||
				(a?.placement !== undefined && a.placement !== "limit")
			) {
				throw new PaperAdapterError("paper maker order type invalid", {
					error_code: "paper_intent_invalid",
					reason: "unsupported_maker_order_type",
					operation: "placeOrder",
				});
			}
			if (
				typeof a?.token_id !== "string" ||
				!a.token_id ||
				(a.asset !== undefined && a.asset !== a.token_id)
			) {
				throw new PaperAdapterError("paper maker token identity invalid", {
					error_code: "paper_intent_invalid",
					reason: "token_identity",
					operation: "placeOrder",
				});
			}
			await this.requireCapability(
				"makerAdmission",
				"exact-token-post-only-v1",
				deadline,
			);
		}
		// Sidecar speaks the same shape as our OrderIntent (minus provider — implied
		// by sidecar identity). Strip provider; the rest passes through.
		const parsed = PlaceOrderRequestSchema.safeParse({
			action_deadline_at_ms: deadline,
			maker_post_only: maker ? true : undefined,
			client_order_id: intent.client_order_id,
			market_id: intent.market_id,
			token_id:
				typeof intent.attributes?.asset === "string"
					? intent.attributes.asset
					: typeof intent.attributes?.token_id === "string"
						? intent.attributes.token_id
						: undefined,
			outcome: intent.outcome,
			side: intent.side,
			size_usdc: intent.size_usdc,
			limit_price: intent.limit_price,
			attributes: intent.attributes,
			account_id: account.accountId,
			starting_balance_usdc: account.startingBalanceUsdc,
		});
		if (!parsed.success) {
			const reason = parsed.error.issues
				.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
				.join("; ");
			throw new PaperAdapterError(`paper adapter rejected intent: ${reason}`, {
				error_code: "paper_intent_invalid",
				reason,
				operation: "placeOrder",
			});
		}
		const body = parsed.data;

		if (intent.side === "SELL" && this.resolveCarryOverPosition !== undefined) {
			const reconcileDeadline = Math.min(
				this.actionDeadlineAt ?? Infinity,
				intent.dispatch_deadline_at_ms ?? Infinity,
				Date.now() + SIDECAR_TIMEOUT_MS,
			);
			await this.ensurePositionReconciledForSell({
				account,
				marketId: body.market_id,
				tokenId: body.token_id,
				maker,
				deadline: reconcileDeadline,
				dispatchFence,
			});
			if (dispatchFence && !dispatchFence())
				throw new PaperDispatchFenceError();
		}

		let response: Response;
		try {
			// Runtime authorization commits after the capability preflight. No
			// database transaction is held while this adapter performs network I/O.
			const authorize = (
				intent as OrderIntent & { authorize_dispatch?: () => Promise<void> }
			).authorize_dispatch;
			if (authorize) await authorize();
			response = await this.fetchWithTimeout(
				`${this.sidecarBaseUrl}/${maker ? "place-maker-order-v1" : taker ? "place-taker-fok-v1" : "place-order"}`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				},
				dispatchFence,
				deadline,
				maker || taker,
			);
		} catch (err) {
			if (err instanceof PaperDispatchFenceError) throw err;
			const reason = err instanceof Error ? err.message : String(err);
			throw new PaperAdapterError(`paper sidecar unreachable: ${reason}`, {
				error_code: "paper_sidecar_unavailable",
				reason,
				operation: "placeOrder",
			});
		}

		if (taker && response.status === 409) {
			const text = await this.safeReadText(response);
			let detail: unknown;
			try {
				detail = (JSON.parse(text) as { detail?: unknown }).detail;
			} catch {
				detail = undefined;
			}
			if (detail === "fok_no_match") {
				throw new PaperAdapterError("paper taker order not matched", {
					error_code: "fok_no_match",
					reason: "fok_no_match",
					operation: "placeOrder",
					http_status: 409,
					response_body: text,
				});
			}
			throw new PaperAdapterError(
				`paper sidecar place-order failed: ${response.status} ${text}`,
				{
					error_code: "paper_sidecar_http_error",
					reason: text,
					operation: "placeOrder",
					http_status: response.status,
					response_body: text,
				},
			);
		}
		if (!response.ok) {
			const text = await this.safeReadText(response);
			// bug.5320: the sidecar answers a maker admission refusal (book not yet
			// ready, would-be taker, balance) with 422 before any order exists. That
			// is a known no-execution, so it gets its own code instead of the
			// "unknown outcome" paper_sidecar_http_error bucket.
			const refused =
				maker &&
				response.status === 422 &&
				sidecarDetail(text) === "paper_maker_admission_refused";
			throw new PaperAdapterError(
				`paper sidecar place-order failed: ${response.status} ${text}`,
				{
					error_code: refused
						? "paper_maker_admission_refused"
						: "paper_sidecar_http_error",
					reason: text,
					operation: "placeOrder",
					http_status: response.status,
					response_body: text,
				},
			);
		}

		const json = await response.json();
		const parsedReceipt = OrderReceiptSchema.safeParse(json);
		if (!parsedReceipt.success && taker) {
			throw new PaperAdapterError("paper taker receipt invalid", {
				error_code: "paper_sidecar_unavailable",
				reason: "taker_receipt_invalid",
				operation: "placeOrder",
			});
		}
		const receipt = this.stampSegment(OrderReceiptSchema.parse(json));
		if (
			maker &&
			(receipt.client_order_id !== intent.client_order_id ||
				receipt.attributes?.tokenId !== intent.attributes?.token_id ||
				receipt.attributes?.post_only !== true)
		) {
			throw new PaperAdapterError("paper maker receipt identity invalid", {
				error_code: "paper_sidecar_unavailable",
				reason: "maker_receipt_identity",
				operation: "placeOrder",
			});
		}
		if (taker) {
			const fee = receipt.fees_usdc;
			const price = receipt.fill_price;
			const shares = receipt.total_shares;
			if (
				receipt.client_order_id !== intent.client_order_id ||
				receipt.status !== "filled" ||
				shares === undefined ||
				!(shares > 0) ||
				price === undefined ||
				!(price <= intent.limit_price + 1e-9) ||
				fee === undefined ||
				!(fee >= 0) ||
				(receipt.attributes?.post_only !== undefined &&
					receipt.attributes.post_only !== false)
			) {
				throw new PaperAdapterError("paper taker receipt invalid", {
					error_code: "paper_sidecar_unavailable",
					reason: "taker_receipt_invalid",
					operation: "placeOrder",
				});
			}
			return {
				...receipt,
				attributes: { ...(receipt.attributes ?? {}), post_only: false },
			};
		}
		return receipt;
	}

	async cancelOrder(orderId: string): Promise<void> {
		await this.cancelOrderWithOutcome(orderId);
	}

	/**
	 * Cancel a resting paper order and map the sidecar's HTTP receipt:
	 *   - 2xx (`204 No Content`) → `{ status: "canceled" }`
	 *   - 404 → `{ status: "not_found" }`
	 *   - non-2xx → throws `PaperAdapterError`
	 */
	async cancelOrderWithOutcome(orderId: string): Promise<CancelOrderOutcome> {
		const account = this.requirePaperAccount("cancelOrder");
		const response = await this.fetchWithTimeout(
			`${this.sidecarBaseUrl}/orders/${encodeURIComponent(orderId)}/cancel?account_id=${encodeURIComponent(account.accountId)}&starting_balance_usdc=${encodeURIComponent(String(account.startingBalanceUsdc))}${this.actionDeadlineQuery()}`,
			{ method: "POST" },
		);

		// 404 on cancel is idempotent — already-cancelled or never-existed orders
		// return `not_found` without throwing so callers can inspect getOrder.
		if (response.status === 404) return { status: "not_found" };
		const cancelLost = await this.readSimulatorLost(response);
		if (cancelLost) return { status: "not_found", simulatorLost: cancelLost };
		if (!response.ok) {
			const text = await this.safeReadText(response);
			throw new PaperAdapterError(
				`paper sidecar cancel-order failed: ${response.status} ${text}`,
				{
					error_code: "paper_sidecar_http_error",
					reason: text,
					operation: "cancelOrder",
					http_status: response.status,
					response_body: text,
				},
			);
		}
		return { status: "canceled" };
	}

	async getMarketConstraints(
		tokenId: string,
		placement?: "market_fok" | "limit",
	): Promise<MarketConstraints> {
		// PAPER_DELEGATES_READS_TO_LIVE — paper trades must respect real ticks +
		// min-size from Polymarket production. The bootstrap factory injects the
		// live read source.
		if (!this.readSource) {
			throw new OrderNotSupportedError(
				this.provider,
				"getMarketConstraints",
				"paper adapter requires `readSource` for tick + min-size — inject a live adapter at bootstrap",
			);
		}
		return this.readSource.getMarketConstraints(tokenId, placement);
	}

	async getOrder(orderId: string): Promise<GetOrderResult> {
		const account = this.requirePaperAccount("getOrder");
		const response = await this.fetchWithTimeout(
			`${this.sidecarBaseUrl}/orders/${encodeURIComponent(orderId)}?account_id=${encodeURIComponent(account.accountId)}&starting_balance_usdc=${encodeURIComponent(String(account.startingBalanceUsdc))}${this.actionDeadlineQuery()}`,
			{ method: "GET" },
		);

		// PAPER_GETORDER_NEVER_NULL — return the discriminated `not_found` sentinel.
		if (response.status === 404) return { status: "not_found" };
		const lost = await this.readSimulatorLost(response);
		if (lost) return { status: "not_found", simulatorLost: lost };

		if (!response.ok) {
			const text = await this.safeReadText(response);
			const gapUnknown =
				response.status === 503 && sidecarDetail(text) === "feed_gap_unknown";
			throw new PaperAdapterError(
				`paper sidecar get-order failed: ${response.status} ${text}`,
				{
					error_code: gapUnknown
						? "paper_feed_gap_unknown"
						: "paper_sidecar_http_error",
					reason: text,
					operation: "getOrder",
					http_status: response.status,
					response_body: text,
				},
			);
		}

		const json = await response.json();
		return { found: this.stampSegment(OrderReceiptSchema.parse(json)) };
	}

	/**
	 * bug.5201 — a 410 `simulator_state_lost` naming two distinct, well-formed
	 * boots proves the order's simulator is gone. Anything else returns null
	 * and the caller's ordinary HTTP error path keeps the body.
	 */
	private async readSimulatorLost(
		response: Response,
	): Promise<PaperSimulatorLost | null> {
		if (response.status !== 410) return null;
		const body = (await response
			.clone()
			.json()
			.catch(() => null)) as {
			detail?: { code?: unknown; issuedBoot?: unknown; currentBoot?: unknown };
		} | null;
		const detail = body?.detail;
		const boot = /^[0-9a-f]{12}$/;
		if (
			detail?.code !== "simulator_state_lost" ||
			typeof detail.issuedBoot !== "string" ||
			typeof detail.currentBoot !== "string" ||
			!boot.test(detail.issuedBoot) ||
			!boot.test(detail.currentBoot) ||
			detail.issuedBoot === detail.currentBoot
		)
			return null;
		this.openSegment(detail.issuedBoot, detail.currentBoot, "http_410");
		return { issuedBoot: detail.issuedBoot, currentBoot: detail.currentBoot };
	}

	/** Account-scoped open orders from the sidecar's SQLite-backed book. */
	async listOpenOrders(): Promise<OrderReceiptSchemaInferred[]> {
		const account = this.requirePaperAccount("listOpenOrders");
		const response = await this.fetchWithTimeout(
			`${this.sidecarBaseUrl}/orders?account_id=${encodeURIComponent(account.accountId)}&starting_balance_usdc=${encodeURIComponent(String(account.startingBalanceUsdc))}${this.actionDeadlineQuery()}`,
			{ method: "GET" },
		);
		if (!response.ok) {
			const text = await this.safeReadText(response);
			const gapUnknown =
				response.status === 503 && sidecarDetail(text) === "feed_gap_unknown";
			throw new PaperAdapterError(
				`paper sidecar list-open-orders failed: ${response.status} ${text}`,
				{
					error_code: gapUnknown
						? "paper_feed_gap_unknown"
						: "paper_sidecar_http_error",
					reason: text,
					operation: "listOpenOrders",
					http_status: response.status,
					response_body: text,
				},
			);
		}
		const lost = this.pinKey(account.accountId);
		const pin = this.bootPins.get(lost);
		if (pin?.lost && !pin.lost.listRefused) {
			pin.lost.listRefused = true;
			throw new PaperAdapterError(
				`paper simulator lost: sidecar boot ${pin.lost.issuedBoot} -> ${pin.lost.currentBoot}`,
				{
					error_code: "paper_simulator_lost",
					reason: `simulator_state_lost:${pin.lost.issuedBoot}->${pin.lost.currentBoot}`,
					operation: "listOpenOrders",
				},
			);
		}
		return z
			.array(OrderReceiptSchema)
			.parse(await response.json())
			.map((r) => this.stampSegment(r));
	}

	private pinKey(accountId: string): string {
		return `${this.sidecarBaseUrl}|${accountId}`;
	}

	/**
	 * Pin the boot this account's responses come from; a different boot opens a
	 * new labelled segment. Responses without a well-formed header (an older
	 * sidecar) pin nothing.
	 */
	private observeBoot(response: Response): void {
		if (!this.accountId) return;
		const boot = response.headers.get("x-paper-boot-id");
		if (!boot || !BOOT_SHAPE.test(boot)) return;
		const pin = this.bootPins.get(this.pinKey(this.accountId));
		if (!pin) {
			this.bootPins.set(this.pinKey(this.accountId), { boot, segment: 0 });
			return;
		}
		if (pin.boot !== boot) this.openSegment(pin.boot, boot, "boot_changed");
	}

	private openSegment(
		issuedBoot: string,
		currentBoot: string,
		source: PaperSimulatorLostSegment["source"],
	): void {
		if (!this.accountId) return;
		const key = this.pinKey(this.accountId);
		const pin = this.bootPins.get(key);
		if (pin?.lost?.currentBoot === currentBoot) return;
		const segment: PaperSimulatorLostSegment = {
			accountId: this.accountId,
			segment: (pin?.segment ?? 0) + 1,
			issuedBoot,
			currentBoot,
			detectedAt: new Date().toISOString(),
			source,
		};
		this.bootPins.set(key, {
			boot: currentBoot,
			segment: segment.segment,
			lost: { ...segment, listRefused: false },
		});
		const stalePrefix = `${this.sidecarBaseUrl}|${this.accountId}|${issuedBoot}|`;
		for (const reconciledKey of this.reconciledPositions) {
			if (reconciledKey.startsWith(stalePrefix)) {
				this.reconciledPositions.delete(reconciledKey);
			}
		}
		try {
			this.onSimulatorLost?.(segment);
		} catch {
			// Observability must never break the adapter.
		}
	}

	private rememberReconciled(key: string): void {
		if (!this.reconciledPositions.has(key)) {
			while (this.reconciledPositions.size >= MAX_RECONCILED_POSITIONS) {
				const oldest = this.reconciledPositions.values().next().value;
				if (oldest === undefined) break;
				this.reconciledPositions.delete(oldest);
			}
		}
		this.reconciledPositions.add(key);
	}

	private recordReconciliationCapability(
		response: Response,
		version: Record<string, unknown> | null,
	): void {
		if (
			!this.accountId ||
			!response.ok ||
			!version ||
			typeof version !== "object"
		) {
			return;
		}
		const pin = this.bootPins.get(this.pinKey(this.accountId));
		if (!pin) return;
		pin.supportsPositionReconciliation =
			version.positionReconciliation === "reconcile-position-v1";
	}

	private inflightReconciliations(): Map<string, Promise<void>> {
		let map = INFLIGHT_RECONCILIATIONS.get(this.reconciledPositions);
		if (!map) {
			map = new Map();
			INFLIGHT_RECONCILIATIONS.set(this.reconciledPositions, map);
		}
		return map;
	}

	private isCallerAbortError(err: unknown): boolean {
		if (err instanceof PaperDispatchFenceError) return true;
		if (err instanceof DOMException) {
			return err.name === "AbortError" || err.name === "TimeoutError";
		}
		if (err instanceof PaperAdapterError) {
			return (
				err.details.error_code === "paper_sidecar_unavailable" &&
				/abort|timeout|deadline/i.test(err.details.reason)
			);
		}
		if (err instanceof Error) {
			return (
				err.name === "AbortError" ||
				err.name === "TimeoutError" ||
				/abort|timeout|deadline/i.test(err.message)
			);
		}
		return false;
	}

	/** Ensure boot + `positionReconciliation` capability are read within `deadline`. */
	private async ensureBootPinned(
		deadline: number,
	): Promise<BootPin | undefined> {
		if (!this.accountId) return undefined;
		const existing = this.bootPins.get(this.pinKey(this.accountId));
		if (existing && existing.supportsPositionReconciliation !== undefined) {
			return existing;
		}
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(),
			Math.max(0, Math.min(SIDECAR_TIMEOUT_MS, deadline - Date.now())),
		);
		try {
			if (Date.now() >= deadline) {
				throw new Error("paper action deadline exceeded");
			}
			const response = await this.fetchImpl(`${this.sidecarBaseUrl}/version`, {
				signal: controller.signal,
			});
			this.observeBoot(response);
			const version = (await response.json().catch(() => null)) as Record<
				string,
				unknown
			> | null;
			if (!response.ok || !version || typeof version !== "object") {
				throw new Error(`version unavailable (${response.status})`);
			}
			this.recordReconciliationCapability(response, version);
			if (Date.now() >= deadline) {
				throw new Error("paper action deadline exceeded");
			}
			return this.bootPins.get(this.pinKey(this.accountId));
		} catch (err) {
			throw new PaperAdapterError("paper position reconcile unavailable", {
				error_code: "paper_sidecar_unavailable",
				reason: String(err),
				operation: "placeOrder",
			});
		} finally {
			clearTimeout(timer);
		}
	}

	private async runReconcileOnce(params: {
		account: { accountId: string; startingBalanceUsdc: number };
		bootId: string;
		reconcileKey: string;
		marketId: string;
		tokenId: string;
		maker: boolean;
		deadline: number;
		dispatchFence: (() => boolean) | undefined;
	}): Promise<void> {
		const resolver = this.resolveCarryOverPosition;
		if (!resolver) return;
		let carryOver: PaperCarryOverRead;
		try {
			carryOver = await resolver({
				accountId: params.account.accountId,
				bootId: params.bootId,
				marketId: params.marketId,
				tokenId: params.tokenId,
			});
		} catch (err) {
			throw new PaperAdapterError(
				`paper carry-over position read failed: ${String(err)}`,
				{
					error_code: "paper_sidecar_unavailable",
					reason: "position_reconcile_read_failed",
					operation: "placeOrder",
				},
			);
		}
		if (carryOver.kind === "pending") return;
		if (carryOver.kind === "flat") {
			this.rememberReconciled(params.reconcileKey);
			return;
		}
		if (
			!Number.isFinite(carryOver.shares) ||
			carryOver.shares <= 0 ||
			!Number.isFinite(carryOver.avgPrice) ||
			carryOver.avgPrice <= 0 ||
			carryOver.avgPrice >= 1
		) {
			throw new PaperAdapterError("paper carry-over position invalid", {
				error_code: "paper_sidecar_unavailable",
				reason: "position_reconcile_invalid",
				operation: "placeOrder",
			});
		}
		let response: Response;
		try {
			response = await this.fetchWithTimeout(
				`${this.sidecarBaseUrl}/reconcile-position-v1`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						account_id: params.account.accountId,
						starting_balance_usdc: params.account.startingBalanceUsdc,
						expected_boot_id: params.bootId,
						action_deadline_at_ms: Math.floor(params.deadline),
						market_id: params.marketId,
						token_id: params.tokenId,
						shares: carryOver.shares,
						avg_price: carryOver.avgPrice,
					}),
				},
				params.dispatchFence,
				params.deadline,
				true,
			);
		} catch (err) {
			if (err instanceof PaperDispatchFenceError) throw err;
			throw new PaperAdapterError(
				`paper sidecar unreachable during reconcile: ${String(err)}`,
				{
					error_code: "paper_sidecar_unavailable",
					reason: String(err),
					operation: "placeOrder",
				},
			);
		}
		if (response.status === 409) {
			const text = await this.safeReadText(response);
			if (sidecarDetail(text) === "boot_id_mismatch") {
				const nextPin = this.bootPins.get(
					this.pinKey(params.account.accountId),
				);
				if (nextPin && nextPin.boot !== params.bootId) {
					throw new BootMismatchRetrySentinel(nextPin.boot);
				}
				throw new PaperAdapterError(
					`paper sidecar boot mismatch during reconcile: ${text}`,
					{
						error_code: "paper_sidecar_unavailable",
						reason: "boot_id_mismatch",
						operation: "placeOrder",
						http_status: 409,
						response_body: text,
					},
				);
			}
			throw new PaperAdapterError(
				`paper sidecar reconcile failed: 409 ${text}`,
				{
					error_code: "paper_sidecar_http_error",
					reason: text,
					operation: "placeOrder",
					http_status: 409,
					response_body: text,
				},
			);
		}
		if (!response.ok) {
			const text = await this.safeReadText(response);
			const refused =
				params.maker &&
				response.status === 422 &&
				sidecarDetail(text) === "paper_book_unavailable";
			throw new PaperAdapterError(
				`paper sidecar reconcile failed: ${response.status} ${text}`,
				{
					error_code: refused
						? "paper_maker_admission_refused"
						: "paper_sidecar_http_error",
					reason: text,
					operation: "placeOrder",
					http_status: response.status,
					response_body: text,
				},
			);
		}
		const rawJson = await response.json().catch(() => null);
		const parsedResp = ReconcilePositionResponseSchema.safeParse(rawJson);
		if (!parsedResp.success || parsedResp.data.bootId !== params.bootId) {
			throw new PaperAdapterError("paper reconcile response boot mismatch", {
				error_code: "paper_sidecar_unavailable",
				reason: "position_reconcile_boot_mismatch",
				operation: "placeOrder",
			});
		}
		this.rememberReconciled(params.reconcileKey);
		try {
			this.onPositionReconciled?.({
				accountId: params.account.accountId,
				bootId: params.bootId,
				tokenId: params.tokenId,
				reconciled: parsedResp.data.reconciled,
				alreadyReconciled: parsedResp.data.alreadyReconciled,
				shares: parsedResp.data.shares,
				avgPrice: carryOver.avgPrice,
			});
		} catch {
			// Observability must never break the adapter.
		}
	}

	private async ensurePositionReconciledForSell(params: {
		account: { accountId: string; startingBalanceUsdc: number };
		marketId: string;
		tokenId: string | undefined;
		maker: boolean;
		deadline: number;
		dispatchFence: (() => boolean) | undefined;
	}): Promise<void> {
		if (!params.tokenId) return;
		const inflight = this.inflightReconciliations();
		let bootRetries = 0;
		let abortRetries = 0;
		while (true) {
			if (params.dispatchFence && !params.dispatchFence()) {
				throw new PaperDispatchFenceError();
			}
			if (Date.now() >= params.deadline) {
				throw new PaperAdapterError("paper position reconcile deadline spent", {
					error_code: "paper_sidecar_unavailable",
					reason: "paper action deadline exceeded",
					operation: "placeOrder",
				});
			}
			const pin = await this.ensureBootPinned(params.deadline);
			if (!pin || pin.supportsPositionReconciliation === false) return;
			const reconcileKey = `${this.sidecarBaseUrl}|${params.account.accountId}|${pin.boot}|${params.tokenId}`;
			if (this.reconciledPositions.has(reconcileKey)) return;

			const existing = inflight.get(reconcileKey);
			const isInitiator = existing === undefined;
			const currentPromise =
				existing ??
				this.runReconcileOnce({
					account: params.account,
					bootId: pin.boot,
					reconcileKey,
					marketId: params.marketId,
					tokenId: params.tokenId,
					maker: params.maker,
					deadline: params.deadline,
					dispatchFence: params.dispatchFence,
				});
			if (isInitiator) {
				inflight.set(reconcileKey, currentPromise);
			}
			try {
				await currentPromise;
				return;
			} catch (err) {
				if (err instanceof BootMismatchRetrySentinel) {
					if (bootRetries < 1) {
						bootRetries += 1;
						continue;
					}
					throw new PaperAdapterError(
						"paper sidecar boot mismatch during reconcile retry",
						{
							error_code: "paper_sidecar_unavailable",
							reason: "boot_id_mismatch",
							operation: "placeOrder",
							http_status: 409,
						},
					);
				}
				if (
					!isInitiator &&
					abortRetries < 1 &&
					this.isCallerAbortError(err) &&
					!(params.dispatchFence && !params.dispatchFence()) &&
					Date.now() < params.deadline
				) {
					abortRetries += 1;
					continue;
				}
				throw err;
			} finally {
				if (isInitiator && inflight.get(reconcileKey) === currentPromise) {
					inflight.delete(reconcileKey);
				}
			}
		}
	}

	/** Label a receipt with the boot + segment that produced it. */
	private stampSegment<T extends { attributes?: Record<string, unknown> }>(
		receipt: T,
	): T {
		const pin = this.accountId
			? this.bootPins.get(this.pinKey(this.accountId))
			: undefined;
		if (!pin) return receipt;
		return {
			...receipt,
			attributes: {
				...(receipt.attributes ?? {}),
				paper_boot_id: pin.boot,
				paper_segment: pin.segment,
				...(pin.lost
					? {
							paper_simulator_lost: {
								issued_boot: pin.lost.issuedBoot,
								current_boot: pin.lost.currentBoot,
								detected_at: pin.lost.detectedAt,
								source: pin.lost.source,
							},
						}
					: {}),
			},
		};
	}

	/** Preflight `/version` for one named sidecar capability before an admitted placement. */
	private async requireCapability(
		field: "makerAdmission" | "takerFok",
		expected: string,
		deadline: number | undefined,
	): Promise<void> {
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(),
			Math.max(0, (deadline ?? 0) - Date.now()),
		);
		try {
			const response = await this.fetchImpl(`${this.sidecarBaseUrl}/version`, {
				signal: controller.signal,
			});
			this.observeBoot(response);
			const version = await response.json();
			this.recordReconciliationCapability(
				response,
				version && typeof version === "object"
					? (version as Record<string, unknown>)
					: null,
			);
			if (
				!response.ok ||
				version?.[field] !== expected ||
				Date.now() >= (deadline ?? 0)
			)
				throw new Error(`unsupported ${field}`);
		} catch (err) {
			throw new PaperAdapterError(
				field === "takerFok"
					? "paper taker capability unavailable"
					: "paper maker capability unavailable",
				{
					error_code: "paper_sidecar_unavailable",
					reason: String(err),
					operation: "placeOrder",
				},
			);
		} finally {
			clearTimeout(timer);
		}
	}

	private actionDeadlineQuery(): string {
		return this.actionDeadlineAt === undefined
			? ""
			: `&action_deadline_at_ms=${encodeURIComponent(String(this.actionDeadlineAt))}`;
	}

	private requirePaperAccount(
		operation: PaperAdapterError["details"]["operation"],
	): { accountId: string; startingBalanceUsdc: number } {
		if (
			!this.accountId ||
			this.startingBalanceUsdc === undefined ||
			!Number.isFinite(this.startingBalanceUsdc) ||
			this.startingBalanceUsdc <= 0
		) {
			throw new PaperAdapterError(
				"paper adapter requires an account id and positive starting balance",
				{
					error_code: "paper_intent_invalid",
					reason: "paper_account_unconfigured",
					operation,
				},
			);
		}
		return {
			accountId: this.accountId,
			startingBalanceUsdc: this.startingBalanceUsdc,
		};
	}

	private async fetchWithTimeout(
		url: string,
		init: RequestInit,
		dispatchFence?: () => boolean,
		deadline = this.actionDeadlineAt,
		readBody = false,
	): Promise<Response> {
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(),
			Math.max(
				0,
				Math.min(SIDECAR_TIMEOUT_MS, (deadline ?? Infinity) - Date.now()),
			),
		);
		try {
			const request = { ...init, signal: controller.signal };
			// Timer callbacks may lag synchronous work. Check at the dispatch seam,
			// independently of the deadline forwarded to native helper admission.
			if (deadline !== undefined && Date.now() >= deadline)
				throw new DOMException(
					"paper action deadline exceeded",
					"TimeoutError",
				);
			if (dispatchFence && !dispatchFence())
				throw new PaperDispatchFenceError();
			const response = await this.fetchImpl(url, request);
			this.observeBoot(response);
			if (!readBody) return response;
			const bytes = await response.arrayBuffer();
			if (deadline !== undefined && Date.now() >= deadline)
				throw new DOMException(
					"paper action deadline exceeded",
					"TimeoutError",
				);
			return new Response(bytes, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
		} finally {
			clearTimeout(timer);
		}
	}

	private async safeReadText(response: Response): Promise<string> {
		try {
			return await response.text();
		} catch {
			return "<no body>";
		}
	}
}

// Inline type alias to avoid re-importing the inferred type from the domain
// module — keeps the public shape stable.
type OrderReceiptSchemaInferred = z.infer<typeof OrderReceiptSchema>;
