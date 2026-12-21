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

export class PaperAdapterError extends Error {
	readonly details: {
		error_code:
			| "paper_intent_invalid"
			| "fok_no_match"
			| "paper_sidecar_http_error"
			| "paper_sidecar_unavailable"
			| "paper_simulator_lost";
		reason: string;
		error_class: "PaperAdapterError";
		operation: "placeOrder" | "cancelOrder" | "getOrder" | "listOpenOrders";
		http_status?: number;
		response_body?: string;
		/**
		 * bug.5173 — bounded evidence token for a failed placement: words and
		 * underscores only, never body text. Absent when no safe token exists.
		 */
		reason_code?: string;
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

/**
 * bug.5173 — a `reason_code` is a short snake_case code: lowercase words
 * joined by underscores, no digit, no space, at most 48 characters. A hex or
 * uuid string, a sentence and a number never match.
 */
const PAPER_REASON_TOKEN = /^[a-z]+(?:_[a-z]+){0,5}$/;

export function isPaperReasonToken(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= 48 &&
		PAPER_REASON_TOKEN.test(value)
	);
}

/**
 * bug.5173 — the sidecar's reason for refusing a placement: only a JSON body
 * whose `detail` is a token string, or an object carrying a token `code`. A
 * non-JSON body, a list `detail` or free text gives none. The body text itself
 * never becomes a token.
 */
export function sidecarReasonToken(body: string): string | undefined {
	let detail: unknown;
	try {
		detail = (JSON.parse(body) as { detail?: unknown } | null)?.detail;
	} catch {
		return undefined;
	}
	const candidate =
		detail && typeof detail === "object" && !Array.isArray(detail)
			? (detail as { code?: unknown }).code
			: detail;
	return isPaperReasonToken(candidate) ? candidate : undefined;
}

function isTimeoutError(err: unknown): boolean {
	const name =
		err && typeof err === "object" ? (err as { name?: unknown }).name : null;
	return name === "TimeoutError" || name === "AbortError";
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
				reason_code: "post_only_required",
				operation: "placeOrder",
			});
		}
		const taker =
			!maker &&
			intent.side === "BUY" &&
			intent.attributes?.placement === "market_fok" &&
			isTakerOptIn(intent);
		const deadline = maker || taker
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
					reason_code: "token_identity",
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
					reason_code: "unsupported_maker_order_type",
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
					reason_code: "token_identity",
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
				reason_code: "request_schema_invalid",
				operation: "placeOrder",
			});
		}
		const body = parsed.data;

		let response: Response;
		// Runtime authorization commits after the capability preflight. No
		// database transaction is held while this adapter performs network I/O.
		const authorize = (
			intent as OrderIntent & { authorize_dispatch?: () => Promise<void> }
		).authorize_dispatch;
		if (authorize) {
			try {
				await authorize();
			} catch (err) {
				if (err instanceof PaperDispatchFenceError) throw err;
				const reason = err instanceof Error ? err.message : String(err);
				throw new PaperAdapterError(`paper sidecar unreachable: ${reason}`, {
					error_code: "paper_sidecar_unavailable",
					reason,
					reason_code: "authorize_dispatch_failed",
					operation: "placeOrder",
				});
			}
		}
		try {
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
				reason_code: isTimeoutError(err) ? "timeout" : "fetch_failed",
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
			throw this.placeHttpError(response.status, text);
		}
		if (!response.ok) {
			const text = await this.safeReadText(response);
			throw this.placeHttpError(response.status, text);
		}

		let json: unknown;
		try {
			json = await response.json();
		} catch {
			throw this.receiptUnreadable();
		}
		const parsedReceipt = OrderReceiptSchema.safeParse(json);
		if (!parsedReceipt.success && taker) {
			throw new PaperAdapterError("paper taker receipt invalid", {
				error_code: "paper_sidecar_unavailable",
				reason: "taker_receipt_invalid",
				reason_code: "taker_receipt_invalid",
				operation: "placeOrder",
			});
		}
		if (!parsedReceipt.success) throw this.receiptUnreadable();
		const receipt = this.stampSegment(parsedReceipt.data);
		if (
			maker &&
			(receipt.client_order_id !== intent.client_order_id ||
				receipt.attributes?.tokenId !== intent.attributes?.token_id ||
				receipt.attributes?.post_only !== true)
		) {
			throw new PaperAdapterError("paper maker receipt identity invalid", {
				error_code: "paper_sidecar_unavailable",
				reason: "maker_receipt_identity",
				reason_code: "maker_receipt_identity",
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
				!(fee >= 0)
			) {
				throw new PaperAdapterError("paper taker receipt invalid", {
					error_code: "paper_sidecar_unavailable",
					reason: "taker_receipt_invalid",
					reason_code: "taker_receipt_invalid",
					operation: "placeOrder",
				});
			}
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
			throw new PaperAdapterError(
				`paper sidecar get-order failed: ${response.status} ${text}`,
				{
					error_code: "paper_sidecar_http_error",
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
			throw new PaperAdapterError(
				`paper sidecar list-open-orders failed: ${response.status} ${text}`,
				{
					error_code: "paper_sidecar_http_error",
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
		try {
			this.onSimulatorLost?.(segment);
		} catch {
			// Observability must never break the adapter.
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
		// bug.5173 — what failed, as a bounded token: the fetch itself
		// (unreachable), the answer (unsupported), or the deadline (timeout).
		let reasonCode = "capability_unreachable";
		try {
			const response = await this.fetchImpl(`${this.sidecarBaseUrl}/version`, {
				signal: controller.signal,
			});
			this.observeBoot(response);
			reasonCode = "capability_unsupported";
			const version = await response.json();
			if (!response.ok || version?.[field] !== expected)
				throw new Error(`unsupported ${field}`);
			if (Date.now() >= (deadline ?? 0)) {
				reasonCode = "capability_timeout";
				throw new Error(`unsupported ${field}`);
			}
		} catch (err) {
			if (isTimeoutError(err)) reasonCode = "capability_timeout";
			throw new PaperAdapterError(
				field === "takerFok"
					? "paper taker capability unavailable"
					: "paper maker capability unavailable",
				{
					error_code: "paper_sidecar_unavailable",
					reason: String(err),
					reason_code: reasonCode,
					operation: "placeOrder",
				},
			);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * bug.5173 — a placement the sidecar answered with a non-2xx status. The
	 * message and `reason_code` name the status and, when the body is JSON with
	 * a token `detail`, the sidecar's own code; the body text stays in
	 * `reason` / `response_body` for the copy path and never enters the message.
	 */
	private placeHttpError(status: number, text: string): PaperAdapterError {
		const token = sidecarReasonToken(text);
		return new PaperAdapterError(
			`paper sidecar place-order failed: ${status}${token ? ` ${token}` : ""}`,
			{
				error_code: "paper_sidecar_http_error",
				reason: text,
				operation: "placeOrder",
				http_status: status,
				response_body: text,
				...(token ? { reason_code: token } : {}),
			},
		);
	}

	/** bug.5173 — a 2xx whose body is not a valid receipt: constant text only. */
	private receiptUnreadable(): PaperAdapterError {
		return new PaperAdapterError("paper sidecar receipt unreadable", {
			error_code: "paper_sidecar_unavailable",
			reason: "receipt_unreadable",
			reason_code: "receipt_unreadable",
			operation: "placeOrder",
		});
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
					reason_code: "paper_account_unconfigured",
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
