// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/poly-trade-executor`
 * Purpose: Per-tenant Polymarket trade executor. Given a `billingAccountId`,
 *   returns a `PolyTradeExecutor` with `placeIntent` / `closePosition` /
 *   `exitPosition` / `listPositions` methods. Entry and mirror-placement
 *   flows route through `PolyTraderWalletPort.authorizeIntent` before
 *   signing so scope + cap + grant-revoke checks run on the hot path.
 *   User-initiated exits are authorized by active tenant connection instead
 *   of grant caps so users can always unwind their own positions. Caches
 *   the per-tenant `PolymarketClobAdapter` + viem `WalletClient` so the
 *   Privy resolve / clob-client construction costs are paid once per tenant
 *   per process. CLOB credential provisioning lives in `poly-clob-creds.ts`;
 *   this module re-exports that boundary for legacy callers while keeping
 *   order execution separate from wallet setup.
 *
 *   Redeem is NOT a method on this executor — task.0388 moved it to the
 *   event-driven pipeline (`@bootstrap/redeem-pipeline`). The manual route
 *   enqueues a job through `RedeemJobsPort` directly.
 * Scope: Runtime composition. Does not read env directly (`serverEnv` supplies
 *   strings at the caller); does not persist anything. All HTTPS + signing
 *   happens inside the cached adapter.
 * Invariants:
 *   - AUTHORIZED_PLACE_ONLY — `placeIntent` calls `authorizeIntent` first and
 *     refuses to signal `placeOrder` when the result is `{ok: false}`. The
 *     branded `AuthorizedSigningContext` is the only way the adapter reaches
 *     the CLOB; bypassing the executor bypasses the brand.
 *   - TENANT_CACHE_KEYS_BILLING_ACCOUNT — cached entries are keyed on
 *     `billingAccountId`. No wallet-id / address keys; those can rotate while
 *     the billing account id stays stable.
 *   - CACHE_INVALIDATED_BY_AUTHORIZE — cached signing state is NOT consulted
 *     for auth decisions. Every `placeIntent` call re-runs `authorizeIntent`,
 *     which reads connection + grant rows fresh, so a revoke that lands after
 *     the executor was constructed cannot bypass it.
 *   - NO_STATIC_CLOB_IMPORT — CLOB SDKs are pulled in via dynamic imports at
 *     the bootstrap / provider boundaries so pods without Polymarket creds
 *     never load them on unrelated paths.
 *   - LAZY_INIT_ADAPTER — adapter construction happens on first per-tenant
 *     call. Subsequent calls reuse the cached `(billing account, venue)`
 *     instance until the process exits or an ops path invalidates that tenant.
 *   - SHARED_PUBLIC_CLIENT — the `viem.PublicClient` used for RPC reads is a
 *     process-level singleton; wallet clients fan out per tenant.
 *   - DATA_API_DISCOVERY_HINT_FOR_EXIT — `exitPosition` uses Data API as the
 *     cheap discovery path only. If a ledger-backed token is omitted there,
 *     CTF ERC-1155 `balanceOf(funder, tokenId)` is the close authority before
 *     deciding there is no position to sell.
 *   - VENUE_RESOLVED_FROM_ACCOUNT — the account's `poly_wallet_connections.kind`
 *     is the ONLY thing that selects a venue. The factory resolves it per
 *     `billingAccountId` (`deps.resolveExecutionVenue`) and then chooses
 *     `buildExecutor` (live CLOB) or `buildPaperOnlyExecutor` (paper sidecar)
 *     once, at executor-construction time. The cache key is `(billing account,
 *     venue)`, so two accounts in one process can hold different venues and a
 *     historical paper order remains routed to paper after live custody is
 *     added. Pairs with `MODE_STAMPED_FROM_ACCOUNT` (order-ledger.ts): the
 *     ledger returns the venue it durably stamped; placement and every later
 *     get/cancel/reconcile dispatch use that exact value. Per-target `mode`
 *     columns and
 *     `intent.attributes.mode` shadows were removed (task.5003); any attribute
 *     placed on an intent is purely advisory and the executor never reads it.
 *   - NO_PAPER_BYPASSES — the paper venue runs the real authorization path
 *     against its own `poly_wallet_grants` row, reports its own synthetic
 *     funder address, and throws a typed unavailable for any position read it
 *     cannot serve. It never skips authorize, never answers a share balance
 *     with a hardcoded 0, and never queries the zero address.
 * Side-effects: on first `placeIntent` for a new tenant: HTTPS to Polymarket
 *   CLOB + Privy API. Subsequent calls reuse cached clients.
 * Links: work/items/task.0318 (Phase B3), work/items/task.0388,
 *   https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md
 * @public
 */

import type {
	BatchOrderTradeFillsResult,
	CancelOrderOutcome,
	GetOrderResult,
	LoggerPort,
	MarketConstraintPlacement,
	MetricsPort,
	OrderIntent,
	OrderReceipt,
	OrderTradeFills,
	OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";
import type { PolymarketUserPosition } from "@cogni/poly-market-provider/adapters/polymarket";
import type {
	OrderIntentSummary,
	PolyTraderWalletPort,
} from "@cogni/poly-wallet";
import type { Logger } from "pino";
import type {
	ExecutionVenueResolver,
	PaperVenuePort,
} from "@/features/paper-accounts";
import { requiredBuyCollateralAtomic } from "@/features/trading";
import {
	type ClobExecutor,
	createClobExecutor,
} from "@/features/trading/clob-executor";
import {
	type PlaceStageTimings,
	type PlaceTimingOutcome,
	placeTimingFields,
	startEventLoopLagProbe,
} from "@/features/trading/place-timing";
import {
	recordPlacementStage,
	runInPlacementStage,
} from "@/shared/observability/placement-stage";

export {
	classifyClobCredentialRotationError,
	createOrDerivePolymarketApiKeyForSigner,
	normalizePolymarketApiKeyCreds,
	rotatePolymarketApiKeyForSigner,
} from "./poly-clob-creds";

const DEFAULT_CLOB_HOST = "https://clob.polymarket.com";

/**
 * bug.5129 — run one `placeIntent` inside the placement stage record (the ONE
 * timing seam, `@/shared/observability/placement-stage`) and emit ONE
 * `poly.trade.executor.place_timing` line with its stage split, whatever the
 * outcome. Nested code (the authorize statement) adds its own stages to the same
 * record. A `not_authorized` refusal (authorize, balance or allowance preflight)
 * logs `denied` with its reason; any other throw logs `error`. The receipt and the
 * thrown error pass through unchanged.
 */
export async function runTimedPlacement(
	logger: Pick<Logger, "info">,
	base: Record<string, unknown>,
	intent: OrderIntent,
	run: (stage: PlaceStageTimings) => Promise<OrderReceipt>,
	now: () => number = Date.now,
): Promise<OrderReceipt> {
	const stage: PlaceStageTimings = {};
	const startedAtMs = now();
	const lagProbe = startEventLoopLagProbe();
	let outcome: PlaceTimingOutcome = "error";
	let reason: string | undefined;
	try {
		const receipt = await runInPlacementStage(stage, () => run(stage));
		outcome = "placed";
		return receipt;
	} catch (err) {
		if (
			err instanceof PolyTradeExecutorError &&
			err.code === "not_authorized"
		) {
			outcome = "denied";
			reason = err.reason;
		}
		throw err;
	} finally {
		const eventLoopLagMaxMs = lagProbe.stop();
		logger.info(
			{
				...base,
				client_order_id: intent.client_order_id,
				intent_side: intent.side,
				...placeTimingFields({
					intent,
					stage,
					startedAtMs,
					endedAtMs: now(),
					outcome,
					reason,
					eventLoopLagMaxMs,
				}),
			},
			"poly-trade-executor: placement stage timing",
		);
	}
}

export { requiredBuyCollateralAtomic };

export function evaluateClobCollateralPreflight(input: {
	requiredAtomic: bigint;
	balanceAtomic: bigint;
	allowanceAtomic: bigint;
}): "insufficient_balance" | "insufficient_allowance" | null {
	if (input.balanceAtomic < input.requiredAtomic) return "insufficient_balance";
	if (input.allowanceAtomic < input.requiredAtomic)
		return "insufficient_allowance";
	return null;
}

/** Parameters for the autonomous SELL-to-close path. */
export interface ClosePositionParams {
	/** ERC-1155 asset id (Polymarket token). */
	tokenId: string;
	/** Notional USDC cap. Actual size = min(cap, position_size * curPrice). */
	max_size_usdc: number;
	/** Limit price for the SELL; if omitted, executor uses aggressive take-bid. */
	limit_price?: number;
	/** Caller-supplied idempotency key. */
	client_order_id: `0x${string}`;
}

/** User-initiated full exit of the current wallet position. */
export interface ExitPositionParams {
	/** ERC-1155 asset id (Polymarket token). */
	tokenId: string;
	/** Caller-supplied idempotency key. */
	client_order_id: `0x${string}`;
}

export interface OpenOrderSummary {
	orderId: string;
	marketId: string | null;
	tokenId: string | null;
	outcome: string | null;
	side: "BUY" | "SELL" | null;
	price: number | null;
	originalShares: number | null;
	matchedShares: number | null;
	remainingUsdc: number | null;
	submittedAt: string;
	status: string;
}

/** Thrown when close preconditions fail or the executor refuses to sign. */
export class PolyTradeExecutorError extends Error {
	/**
	 * Structured details shaped like `ClobFailureDetails` so the mirror-pipeline
	 * catch (`err.details.error_code`) surfaces this denial in Loki instead of
	 * falling back to the generic `placement_failed` bucket. `error_code` keeps
	 * the `authorize_denied` namespace distinct from CLOB-side codes
	 * (`insufficient_balance` etc.); `reason` carries the specific cause
	 * (`cap_exceeded_per_order`, `no_connection`, `trading_not_ready`, ...).
	 */
	public readonly details: {
		error_code: "authorize_denied" | "no_position_to_close";
		reason: string | null;
		error_class: "PolyTradeExecutorError";
	};

	constructor(
		public readonly code: "no_position_to_close" | "not_authorized",
		message: string,
		public readonly reason?: string,
	) {
		super(message);
		this.name = "PolyTradeExecutorError";
		this.details = {
			error_code:
				code === "not_authorized" ? "authorize_denied" : "no_position_to_close",
			reason: reason ?? null,
			error_class: "PolyTradeExecutorError",
		};
	}
}

/**
 * Per-tenant surface for placing, closing, and listing orders. Every
 * `placeIntent` / `closePosition` call routes through `authorizeIntent` so
 * scope + cap checks run on the hot path.
 */
export interface PolyTradeExecutor {
	/** Tenant this executor is bound to. */
	readonly billingAccountId: string;
	/**
	 * Authorized placement seam. Refuses (throws) when `authorizeIntent` denies.
	 * The mirror-pipeline consumes this verbatim; the caller has already
	 * selected sizing + client_order_id via `planMirrorFromFill`.
	 */
	placeIntent: (
		intent: OrderIntent,
		dispatchFence?: () => boolean,
	) => Promise<OrderReceipt>;
	/**
	 * Autonomous SELL-to-close path. Finds the operator's position for the
	 * token, caps size at position value, then routes through `placeIntent`
	 * so `authorizeIntent` enforces scope + caps.
	 */
	closePosition: (params: ClosePositionParams) => Promise<OrderReceipt>;
	/**
	 * User-facing full exit path. Sells the wallet's entire share balance for
	 * the token via a market FOK order and bypasses grant caps so users can
	 * always unwind exposure. Data API is only a discovery hint; Data API
	 * omission falls through to CTF ERC-1155 `balanceOf` before refusing close.
	 */
	exitPosition: (params: ExitPositionParams) => Promise<OrderReceipt>;
	/** Per-tenant position query for the operator address. */
	listPositions: () => Promise<PolymarketUserPosition[]>;
	/**
	 * Per-tenant getOrder for the reconciler path. Dispatch follows
	 * `VENUE_RESOLVED_FROM_ACCOUNT`: a paper account's executor reads the
	 * sidecar, a live account's reads the CLOB.
	 */
	getOrder: (orderId: string) => Promise<GetOrderResult>;
	/**
	 * bug.5135 — one order's executions from the authenticated CLOB trade
	 * history, attributed by exact order id. Used only after `getOrder` answers
	 * not_found. Throws when the read is incomplete. Absent on the paper venue,
	 * whose `getOrder` keeps answering for its own orders.
	 */
	getOrderFillsFromTrades?: (
		orderId: string,
		query: OrderTradeFillsQuery,
	) => Promise<OrderTradeFills>;
	/**
	 * bug.5162 — batched market trade attribution across multiple orders in one
	 * pagination pass. Present on live executors only; absent on paper.
	 */
	getOrdersFillsFromTrades?: (
		orderIds: readonly string[],
		query: OrderTradeFillsQuery,
	) => Promise<ReadonlyMap<string, BatchOrderTradeFillsResult>>;
	/**
	 * Per-tenant cancel seam (task.5001). Wraps the underlying adapter's
	 * `cancelOrder` with an audit log so the cancel boundary is tenant-
	 * attributed in Loki the same way placement is. The adapter swallows
	 * 404s (`CANCEL_404_SWALLOWED_IN_ADAPTER`); callers see only success /
	 * non-404 error. Dispatch follows `VENUE_RESOLVED_FROM_ACCOUNT`.
	 */
	cancelOrder: (orderId: string) => Promise<void>;
	/**
	 * `cancelOrder` that returns the venue's answer (task.1791071054, bug.5136):
	 * live CLOB reports `canceled`, `not_canceled` (with its reason) or
	 * `not_found`; the paper sidecar returns `canceled` on HTTP 204 and
	 * `not_found` on 404. Same audit log as `cancelOrder`.
	 */
	cancelOrderWithOutcome: (orderId: string) => Promise<CancelOrderOutcome>;
	/**
	 * Batch cancel multiple orders via `DELETE /orders` (task.1791071295).
	 * Present on live executors only; absent on paper.
	 */
	cancelOrdersWithOutcome?: (
		orderIds: readonly string[],
	) => Promise<ReadonlyMap<string, CancelOrderOutcome>>;
	/**
	 * Market-constraints fetch — returns market floors + tick for a token id. Used
	 * by the mirror pipeline to pre-flight sizing against the market's share
	 * minimum and normalize limit prices. Raw passthrough to
	 * `PolymarketClobAdapter.getMarketConstraints`.
	 */
	getMarketConstraints: (
		tokenId: string,
		placement?: MarketConstraintPlacement,
	) => Promise<{
		minShares: number;
		minUsdcNotional?: number;
		tickSize?: number;
		topOfBook?: { bestBid: number | null; bestAsk: number | null };
	}>;
	/** Per-tenant live open orders from the CLOB. */
	listOpenOrders: () => Promise<OpenOrderSummary[]>;
	/**
	 * Share balance for the tenant's account and token id. Live accounts read CTF
	 * ERC-1155 `balanceOf`. Paper accounts read the paper position projection;
	 * until that projection exists this throws a typed unavailable. It MUST NOT
	 * answer 0 — `NO_FABRICATED_VALUES`, and a fabricated 0 is what pinned
	 * `position_gap`'s gap math at `desired - 0` on every paper deployment.
	 */
	getPositionShareBalance: (tokenId: string) => Promise<number>;
	/** The tenant's current EOA address (used for profile URLs + position queries). */
	readonly funderAddress: `0x${string}`;
	/**
	 * bug.5129 — pre-warm the token's placement metadata and the account's
	 * collateral read so a later `placeIntent` skips cold reads. Never throws.
	 * Absent on venues with nothing to warm.
	 */
	readonly warmMarket?: (tokenId: string) => Promise<void>;
}

/**
 * Wrap an account so each EIP-712 signature adds its duration to the open
 * placement stage record (`@/shared/observability/placement-stage`, bug.5129).
 */
function withSignTiming<T>(account: T): T {
	const base = account as unknown as {
		signTypedData?: (args: unknown) => Promise<unknown>;
	};
	if (!base || typeof base.signTypedData !== "function") return account;
	const original = base.signTypedData.bind(base);
	const wrapped = Object.create(base) as typeof base;
	wrapped.signTypedData = async (args: unknown) => {
		const started = Date.now();
		try {
			return await original(args);
		} finally {
			recordPlacementStage("sign_ms", Date.now() - started);
			recordPlacementStage("sign_count", 1);
		}
	};
	return wrapped as unknown as T;
}

/**
 * One open paper position, exactly as the executor consumes it.
 *
 * Deliberately NOT `PolymarketUserPosition`. That shape is the Data-API
 * response: it requires `cashPnl`, `realizedPnl`, `percentPnl`, `redeemable`,
 * `title`, `eventSlug` and a dozen more fields a paper account has no fact for,
 * and synthesizing them to satisfy a type is the same class of lie as the
 * hardcoded `0` this slice removes. Every field below is either stored by the
 * paper projection or arithmetic over stored values.
 */
export interface PaperExecutorPosition {
	readonly conditionId: string;
	readonly tokenId: string;
	/** Net shares held; always > 0. */
	readonly shares: number;
	/** `shares × mid` at the projection's observation time. */
	readonly currentValueUsdc: number;
	/** Entry VWAP. */
	readonly avgPrice: number;
}

/**
 * Per-account paper position reads, backed by the paper fact projection
 * (`@features/wallet-analysis/server/paper-fact-source`). Bootstrap adapts the
 * fact readers to this shape.
 *
 * Both methods are expected to THROW a typed unavailable (rather than return an
 * empty book or a 0) when the projection has not run, is incomplete, or is
 * stale — see `PaperFactsUnavailableError`. An empty array from
 * `listOpenPositions` means "verifiably holds nothing", which is a fact.
 */
export interface PaperPositionSource {
	/** The account's open book as of the last complete projection tick. */
	listOpenPositions: (
		billingAccountId: string,
	) => Promise<readonly PaperExecutorPosition[]>;
	/** Shares held for one token id. */
	getPositionShareBalance: (
		billingAccountId: string,
		tokenId: string,
	) => Promise<number>;
}

export interface PolyTradeExecutorFactoryDeps {
	/** Optional request lifetime for an uncached bounded paper executor. */
	paperAbortSignal?: AbortSignal;
	/** Absolute action deadline forwarded only by the uncached qualification executor. */
	paperActionDeadlineAt?: number;
	/**
	 * Live custody + authorization port. Optional because a deployment can serve
	 * paper accounts with no Privy / AEAD credentials at all (the case bug.5253
	 * papered over with a Proxy whose every property access threw). When an
	 * account resolves to the LIVE venue and this is absent, the build fails
	 * loudly with `no_connection` — it never degrades to paper.
	 */
	walletPort?: PolyTraderWalletPort | undefined;
	logger: Logger;
	metrics: MetricsPort;
	host?: string | undefined;
	polygonRpcUrl?: string | undefined;
	/**
	 * Base URL of the hosted paper-trader sidecar. The sidecar
	 * runs as a sibling container in the same k8s pod; defaults to loopback.
	 * Bootstrap supplies this from the `PAPER_SIDECAR_URL` env var. Only
	 * consumed by `buildPaperOnlyExecutor`; ignored by the live builder.
	 */
	paperSidecarUrl?: string | undefined;
	/**
	 * VENUE_RESOLVED_FROM_ACCOUNT — maps a `billingAccountId` to its venue by
	 * reading that account's `poly_wallet_connections.kind`. Required: there is
	 * no default venue, and an account with no active connection must fail rather
	 * than be guessed at. Bootstrap wires
	 * `createExecutionVenueResolver({ db })`.
	 */
	resolveExecutionVenue: ExecutionVenueResolver;
	/**
	 * Authorization + identity for paper accounts — the paper analogue of
	 * `walletPort`. Required to build a paper executor; absent means a paper
	 * account cannot be served on this deployment, which fails loudly instead of
	 * placing unauthorized simulated orders.
	 */
	paperVenue?: PaperVenuePort | undefined;
	/** Paper position reads. See `PaperPositionSource`. */
	paperPositions?: PaperPositionSource | undefined;
}

/**
 * The exact intent fields an authorization decision is made against. Shared by
 * both venues so a paper account's grant sees the same summary its live twin
 * would — `GRANT_CAPS_MIRROR_LIVE` is only meaningful if the input is identical.
 */
function toOrderIntentSummary(intent: OrderIntent): OrderIntentSummary {
	return {
		side: intent.side,
		usdcAmount: intent.size_usdc,
		marketConditionId: intent.market_id.replace(
			/^prediction-market:polymarket:/,
			"",
		),
	};
}

/**
 * Build the SELL intent that closes a paper position. Pure, so the arithmetic is
 * testable without the paper sidecar or a CLOB client in the loop.
 *
 * Mirrors the live `closePosition` sizing exactly — cap the notional at the
 * position's value AT THE LIMIT, and default the limit to one cent through the
 * current mark — with `curPrice` derived as `currentValueUsdc / shares` (the mid
 * the projection marked at, which is the quantity the Data-API's `curPrice`
 * carries on the live path).
 *
 * @returns the intent, or `null` when the position cannot back a SELL. `null` is
 *   "you hold nothing here", which the caller turns into `no_position_to_close`
 *   — deliberately distinct from "I cannot see what you hold", which the fact
 *   reader raises before this is ever reached.
 * @public
 */
export function planPaperCloseIntent(
	params: ClosePositionParams,
	position: PaperExecutorPosition | undefined,
): OrderIntent | null {
	if (!position || position.shares <= 0) return null;
	const markedPrice = position.currentValueUsdc / position.shares;
	const limit_price =
		params.limit_price ??
		Math.max(0.01, (Number.isFinite(markedPrice) ? markedPrice : 0) - 0.01);
	const size_usdc = Math.min(
		params.max_size_usdc,
		position.shares * limit_price,
	);
	return {
		provider: "polymarket",
		market_id: `prediction-market:polymarket:${position.conditionId}`,
		// The projection stores no outcome label. The live path passes `""` whenever
		// the Data-API omits it, and `token_id` is what identifies the asset to the
		// venue, so this matches live behavior rather than inventing a label.
		outcome: "",
		side: "SELL",
		size_usdc,
		limit_price,
		client_order_id: params.client_order_id,
		attributes: { token_id: params.tokenId },
	};
}

type MarketExitAdapter = {
	sellPositionAtMarket: (params: {
		tokenId: string;
		shares: number;
		client_order_id: `0x${string}`;
		orderType?: "FOK" | "FAK";
		allowTaker?: boolean;
	}) => Promise<OrderReceipt>;
};

type CachedExecutor = {
	executor: PolyTradeExecutor;
	funderAddress: `0x${string}`;
};

/**
 * Process-level factory. Returns a function that caches executors per
 * `(billingAccountId, venue)`. Every cached entry reuses the same
 * `PolymarketClobAdapter` (one HTTPS client) + shared `PublicClient` for RPC
 * reads. Scope + cap checks go through `walletPort.authorizeIntent` on every
 * call — the cache never makes auth decisions.
 *
 * @public
 */
export function createPolyTradeExecutorFactory(
	deps: PolyTradeExecutorFactoryDeps,
): {
	getPolyTradeExecutorFor: (
		billingAccountId: string,
	) => Promise<PolyTradeExecutor>;
	getPolyTradeExecutorForVenue: (
		billingAccountId: string,
		venue: "live" | "paper",
	) => Promise<PolyTradeExecutor>;
	getBoundedPaperExecutor: (
		billingAccountId: string,
		signal: AbortSignal,
		scoped?: Pick<
			PolyTradeExecutorFactoryDeps,
			"resolveExecutionVenue" | "paperVenue" | "paperActionDeadlineAt"
		>,
	) => Promise<PolyTradeExecutor>;
	invalidatePolyTradeExecutorFor: (billingAccountId: string) => void;
} {
	const cache = new Map<string, CachedExecutor>();
	const inflight = new Map<string, Promise<CachedExecutor>>();

	async function getPolyTradeExecutorFor(
		billingAccountId: string,
	): Promise<PolyTradeExecutor> {
		const venue = await deps.resolveExecutionVenue(billingAccountId);
		return getPolyTradeExecutorForVenue(billingAccountId, venue);
	}

	async function getPolyTradeExecutorForVenue(
		billingAccountId: string,
		venue: "live" | "paper",
	): Promise<PolyTradeExecutor> {
		await deps.paperVenue?.experiments?.assertVenue(billingAccountId, venue);
		const cacheKey = `${billingAccountId}:${venue}`;
		const cached = cache.get(cacheKey);
		if (cached) return cached.executor;

		const existing = inflight.get(cacheKey);
		if (existing) return (await existing).executor;

		// VENUE_RESOLVED_FROM_ACCOUNT — read the account's connection `kind` and
		// build the venue it names. The resolver throws
		// `ExecutionVenueUnresolvedError` for an account with no active connection
		// (NO_DEFAULT_VENUE): a tenant that never provisioned anything gets a loud
		// failure, not a silent downgrade to simulation or a live CLOB attempt.
		//
		// The cache key includes the resolved venue, so an account transition can
		// never reuse a client from the other venue.
		const buildPromise = (async () => {
			return venue === "paper"
				? buildPaperOnlyExecutor(billingAccountId, deps)
				: buildExecutor(billingAccountId, deps);
		})().then((built) => {
			cache.set(cacheKey, built);
			inflight.delete(cacheKey);
			return built;
		});
		inflight.set(cacheKey, buildPromise);
		try {
			const built = await buildPromise;
			return built.executor;
		} catch (err) {
			inflight.delete(cacheKey);
			throw err;
		}
	}

	function invalidatePolyTradeExecutorFor(billingAccountId: string): void {
		for (const venue of ["live", "paper"] as const) {
			cache.delete(`${billingAccountId}:${venue}`);
			inflight.delete(`${billingAccountId}:${venue}`);
		}
	}

	return {
		getPolyTradeExecutorFor,
		getPolyTradeExecutorForVenue,
		async getBoundedPaperExecutor(billingAccountId, signal, scoped) {
			const boundedDeps = { ...deps, ...scoped, paperAbortSignal: signal };
			signal.throwIfAborted();
			if (
				(await boundedDeps.resolveExecutionVenue(billingAccountId)) !== "paper"
			) {
				throw new PolyTradeExecutorError(
					"not_authorized",
					"Qualification requires a paper-only account",
				);
			}
			signal.throwIfAborted();
			return (await buildPaperOnlyExecutor(billingAccountId, boundedDeps))
				.executor;
		},
		invalidatePolyTradeExecutorFor,
	};
}

async function buildExecutor(
	billingAccountId: string,
	deps: PolyTradeExecutorFactoryDeps,
): Promise<CachedExecutor> {
	// The live venue cannot be served without the custody port. Deployments that
	// only run paper accounts legitimately boot without Privy / AEAD credentials,
	// so this is a per-account failure rather than a boot failure — and it is a
	// failure, never a fallback to the paper venue.
	const maybeWalletPort = deps.walletPort;
	if (!maybeWalletPort) {
		throw new PolyTradeExecutorError(
			"not_authorized",
			`poly-trade-executor: account ${billingAccountId} resolves to the live venue but no trader-wallet port is configured on this deployment`,
			"no_connection",
		);
	}
	// Re-bind with the optionality stripped rather than relying on narrowing.
	// `authorizeWalletExit` and the other live-path helpers below are hoisted
	// FUNCTION DECLARATIONS, and TypeScript deliberately does not carry an
	// enclosing guard's narrowing into them — a declaration could in principle be
	// called before the guard ran. The annotation makes the post-guard type a
	// property of the binding instead of a property of the control flow, so the
	// helpers need neither `!` nor a repeated check.
	const walletPort: PolyTraderWalletPort = maybeWalletPort;
	const resolved = await walletPort.resolve(billingAccountId);
	if (!resolved) {
		throw new PolyTradeExecutorError(
			"not_authorized",
			`poly-trade-executor: no active trading wallet for billingAccountId=${billingAccountId}`,
			"no_connection",
		);
	}

	const {
		POLYGON_CONDITIONAL_TOKENS,
		ClobDispatchFenceError,
		PolymarketClobAdapter,
		PolymarketDataApiClient,
	} = await import("@cogni/poly-market-provider/adapters/polymarket");
	const {
		createPublicClient,
		createWalletClient,
		formatUnits,
		http,
		parseAbi,
	} = await import("viem");
	const { polygon } = await import("viem/chains");
	const [
		{ createSecureClient, forkEnvironmentConfig, production },
		{ signerFrom },
		{ SignatureTypeV2 },
	] = await Promise.all([
		import("@polymarket/client"),
		import("@polymarket/client/viem"),
		import("@polymarket/clob-client-v2"),
	]);

	// biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
	const accountAny: any = withSignTiming(resolved.account);
	const walletClient = createWalletClient({
		account: accountAny,
		chain: polygon,
		transport: http(deps.polygonRpcUrl),
	});
	const publicClient = createPublicClient({
		chain: polygon,
		transport: http(deps.polygonRpcUrl),
	});
	const conditionalTokensAbi = parseAbi([
		"function balanceOf(address account, uint256 id) view returns (uint256)",
	]);
	// biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
	const signerAny: any = walletClient;
	const officialSigner = signerFrom(walletClient);
	const v2OrderClient = await createSecureClient({
		signer: officialSigner,
		wallet: resolved.funderAddress,
		credentials: {
			key: resolved.clobCreds.key,
			secret: resolved.clobCreds.secret,
			passphrase: resolved.clobCreds.passphrase,
		} as never,
		// Same reason as `polymarketEnvironment` in poly-trader-wallet.ts: the
		// SDK default RPC rejects JSON-RPC batches above 10 calls.
		...(deps.polygonRpcUrl
			? {
					environment: forkEnvironmentConfig(
						{ name: "production", rpc: deps.polygonRpcUrl },
						production,
					),
				}
			: {}),
	});
	const usesDepositWallet =
		resolved.funderAddress.toLowerCase() !==
		resolved.account.address.toLowerCase();

	const loggerPort = adaptLogger(
		deps.logger.child({
			subcomponent: "poly-trade-executor",
			billing_account_id: billingAccountId,
		}),
	);

	const adapter = new PolymarketClobAdapter({
		signer: signerAny,
		creds: {
			key: resolved.clobCreds.key,
			secret: resolved.clobCreds.secret,
			passphrase: resolved.clobCreds.passphrase,
		},
		funderAddress: resolved.funderAddress,
		signatureType: usesDepositWallet
			? SignatureTypeV2.POLY_1271
			: SignatureTypeV2.EOA,
		v2OrderClient: v2OrderClient as never,
		host: deps.host ?? DEFAULT_CLOB_HOST,
		logger: loggerPort,
		metrics: deps.metrics,
	});

	const dataApiClient = new PolymarketDataApiClient();

	// VENUE_RESOLVED_FROM_ACCOUNT — `buildExecutor` runs ONLY for an account whose
	// connection `kind` resolved to `privy_live`, so every placement reaching this
	// builder is live by construction. There is no per-target paper dispatch here,
	// no `PaperAdapter` sibling, and no runtime branch on `intent.attributes.mode`;
	// reaching the paper venue requires a `kind = 'paper'` connection row.
	const livePlace: ClobExecutor = createClobExecutor({
		placeOrder: adapter.placeOrder.bind(adapter),
		logger: loggerPort,
		metrics: deps.metrics,
	});

	// bug.5129 — ONE timing seam (`@/shared/observability/placement-stage`):
	// `runTimedPlacement` opens the stage record and logs
	// `poly.trade.executor.place_timing`; nested code (authorize statement, the
	// signer wrapper) records into the same record. Every live receipt also carries
	// `receipt.attributes.stage_ms` for the late-settle placed line.
	const authorizedPlace = (
		intent: OrderIntent,
		dispatchFence?: () => boolean,
	): Promise<OrderReceipt> =>
		runTimedPlacement(
			deps.logger,
			{ billing_account_id: billingAccountId, execution_mode: "live" },
			intent,
			async (stage) => {
				const started = Date.now();
				const receipt = await authorizedPlaceStaged(
					intent,
					stage,
					dispatchFence,
				);
				const adapterStages =
					(receipt.attributes?.stage_ms as
						| Record<string, number>
						| undefined) ?? {};
				for (const [key, value] of Object.entries(adapterStages)) {
					if (stage[key] === undefined) stage[key] = value;
				}
				if (stage.sdk_ms !== undefined && stage.sign_ms !== undefined) {
					stage.sdk_non_sign_ms = stage.sdk_ms - stage.sign_ms;
				}
				return {
					...receipt,
					attributes: {
						...(receipt.attributes ?? {}),
						stage_ms: { ...stage, executor_total_ms: Date.now() - started },
					},
				};
			},
		);

	const assertDispatchEligible = (intent: OrderIntent): void => {
		const reason = intent.dispatch_signal?.aborted
			? "dispatch_aborted"
			: intent.dispatch_deadline_at_ms !== undefined &&
					(!Number.isFinite(intent.dispatch_deadline_at_ms) ||
						Date.now() >= intent.dispatch_deadline_at_ms)
				? "dispatch_deadline_exceeded"
				: null;
		if (reason)
			throw new PolyTradeExecutorError(
				"not_authorized",
				`Order was not dispatched: ${reason}`,
				reason,
			);
	};

	const authorizedPlaceStaged = async (
		intent: OrderIntent,
		stage: PlaceStageTimings,
		dispatchFence?: () => boolean,
	): Promise<OrderReceipt> => {
		assertDispatchEligible(intent);
		await deps.paperVenue?.experiments?.assertVenue(billingAccountId, "live");
		// On live BUY, overlap the read-only CLOB collateral preflight with authorizeIntent.
		// Note: `stage.authorize_ms` and `stage.collateral_ms` now overlap — do not sum them
		// against `executor_total_ms`. Authz denial still wins before collateral is read.
		const authorizeStartedAt = Date.now();
		const authzPromise = walletPort.authorizeIntent(
			billingAccountId,
			toOrderIntentSummary(intent),
		);
		const isBuy = intent.side === "BUY";
		const tokenId =
			isBuy && typeof intent.attributes?.token_id === "string"
				? intent.attributes.token_id
				: "";
		const collateralStartedAt = isBuy ? Date.now() : 0;
		const collateralPromise = isBuy
			? adapter.getCollateralBalanceAllowance(tokenId).then(
					(value) => ({
						ok: true as const,
						value,
						durationMs: Date.now() - collateralStartedAt,
					}),
					(error: unknown) => ({
						ok: false as const,
						error,
						durationMs: Date.now() - collateralStartedAt,
					}),
				)
			: null;
		const authz = await authzPromise;
		stage.authorize_ms = Date.now() - authorizeStartedAt;
		assertDispatchEligible(intent);
		if (!authz.ok) {
			deps.metrics.incr("poly_authorize_denied_total", {
				reason: authz.reason,
			});
			deps.logger.warn(
				{
					event: "poly.trade.executor.authorize_denied",
					billing_account_id: billingAccountId,
					intent_side: intent.side,
					intent_usdc: intent.size_usdc,
					reason: authz.reason,
				},
				"poly-trade-executor: authorize denied; refusing placeOrder",
			);
			throw new PolyTradeExecutorError(
				"not_authorized",
				`poly-trade-executor: authorize denied (${authz.reason})`,
				authz.reason,
			);
		}
		if (collateralPromise !== null) {
			const requiredAtomic = requiredBuyCollateralAtomic(intent.size_usdc);
			const collateralResult = await collateralPromise;
			stage.collateral_ms = collateralResult.durationMs;
			if (!collateralResult.ok) {
				throw collateralResult.error;
			}
			const collateral = collateralResult.value;
			assertDispatchEligible(intent);
			const preflightFailure = evaluateClobCollateralPreflight({
				requiredAtomic,
				balanceAtomic: collateral.balanceAtomic,
				allowanceAtomic: collateral.allowanceAtomic,
			});
			if (preflightFailure === "insufficient_balance") {
				deps.metrics.incr("poly_authorize_denied_total", {
					reason: "insufficient_balance",
				});
				deps.logger.warn(
					{
						event: "poly.trade.executor.balance_preflight_denied",
						billing_account_id: billingAccountId,
						client_order_id: intent.client_order_id,
						intent_usdc: intent.size_usdc,
						required_atomic: requiredAtomic.toString(),
						available_atomic: collateral.balanceAtomic.toString(),
					},
					"poly-trade-executor: CLOB balance preflight denied; refusing placeOrder",
				);
				throw new PolyTradeExecutorError(
					"not_authorized",
					"poly-trade-executor: balance preflight denied (insufficient_balance)",
					"insufficient_balance",
				);
			}
			if (preflightFailure === "insufficient_allowance") {
				deps.metrics.incr("poly_authorize_denied_total", {
					reason: "insufficient_allowance",
				});
				deps.logger.warn(
					{
						event: "poly.trade.executor.allowance_preflight_denied",
						billing_account_id: billingAccountId,
						client_order_id: intent.client_order_id,
						intent_usdc: intent.size_usdc,
						required_atomic: requiredAtomic.toString(),
						allowance_atomic: collateral.allowanceAtomic.toString(),
						spender: collateral.spender,
					},
					"poly-trade-executor: CLOB allowance preflight denied; refusing placeOrder",
				);
				throw new PolyTradeExecutorError(
					"not_authorized",
					"poly-trade-executor: collateral preflight denied (insufficient_allowance)",
					"insufficient_allowance",
				);
			}
		}
		deps.logger.info(
			{
				event: "poly.mirror.place.tenant",
				billing_account_id: billingAccountId,
				grant_id: authz.context.grantId,
				intent_side: intent.side,
				intent_usdc: intent.size_usdc,
				market_id: intent.market_id,
				client_order_id: intent.client_order_id,
				execution_mode: "live",
				paper_enforced: false,
			},
			"poly-trade-executor: authorized → placeOrder",
		);
		assertDispatchEligible(intent);
		if (dispatchFence && !dispatchFence())
			throw new PolyTradeExecutorError(
				"not_authorized",
				"Order was not dispatched: dispatch_fence",
				"dispatch_fence",
			);
		const venueStartedAt = Date.now();
		try {
			return await livePlace(
				dispatchFence
					? ({ ...intent, dispatch_fence: dispatchFence } as OrderIntent)
					: intent,
			);
		} catch (error) {
			if (error instanceof ClobDispatchFenceError)
				throw new PolyTradeExecutorError(
					"not_authorized",
					"Order was not dispatched: dispatch_fence",
					"dispatch_fence",
				);
			throw error;
		} finally {
			stage.venue_ms = Date.now() - venueStartedAt;
		}
	};

	// At this point `resolved` has been null-checked at top of `buildExecutor`;
	// TS narrowing doesn't propagate into the closure, so re-anchor the address.
	const funderAddress = resolved.funderAddress;

	async function closePosition(
		params: ClosePositionParams,
	): Promise<OrderReceipt> {
		// bug.5055 — single-page listUserPositions caps at ~100 rows (bug.5027).
		// Funders routinely hold long-tail positions; truncation would throw
		// `no_position_to_close` spuriously on any tokenId outside the top page.
		const positions = await dataApiClient.listAllUserPositions(funderAddress);
		const position = positions.find((p) => p.asset === params.tokenId);
		if (!position || position.size <= 0) {
			throw new PolyTradeExecutorError(
				"no_position_to_close",
				`poly-trade-executor: no open position for tokenId=${params.tokenId} on wallet=${funderAddress}`,
			);
		}
		const limit_price =
			params.limit_price ?? Math.max(0.01, position.curPrice - 0.01);
		const positionValueUsdcAtLimit = position.size * limit_price;
		const effective_size_usdc = Math.min(
			params.max_size_usdc,
			positionValueUsdcAtLimit,
		);
		const intent: OrderIntent = {
			provider: "polymarket",
			market_id: `prediction-market:polymarket:${position.conditionId}`,
			outcome: position.outcome ?? "",
			side: "SELL",
			size_usdc: effective_size_usdc,
			limit_price,
			client_order_id: params.client_order_id,
			attributes: { token_id: params.tokenId },
		};
		return authorizedPlace(intent);
	}

	async function authorizeWalletExit(params: {
		action: "close" | "redeem";
		requireTradingReady: boolean;
	}): Promise<void> {
		// `walletPort` (not `deps.walletPort`): the custody port is optional on the
		// factory deps because a paper-only deployment has none, and the ONE place
		// that absence is decided is the guard at the top of `buildExecutor`, which
		// turns it into a typed `no_connection` failure. Every live-path consumer
		// closes over the narrowed local, so "the port might be missing" cannot
		// leak into code that only runs after it was proven present.
		const connection = await walletPort.getConnectionSummary(billingAccountId);
		if (!connection) {
			deps.logger.warn(
				{
					event: "poly.trade.executor.exit_denied",
					billing_account_id: billingAccountId,
					action: params.action,
					reason: "no_connection",
				},
				"poly-trade-executor: exit denied; no active tenant wallet connection",
			);
			throw new PolyTradeExecutorError(
				"not_authorized",
				`poly-trade-executor: ${params.action} denied (no_connection)`,
				"no_connection",
			);
		}
		if (params.requireTradingReady && !connection.tradingApprovalsReadyAt) {
			try {
				const ready = await walletPort.ensureTradingApprovals(billingAccountId);
				if (ready.ready) return;
			} catch (err) {
				deps.logger.warn(
					{
						event: "poly.trade.executor.exit_denied",
						billing_account_id: billingAccountId,
						action: params.action,
						reason: "trading_not_ready",
						err: err instanceof Error ? err.message : String(err),
					},
					"poly-trade-executor: exit denied; trading approvals bootstrap failed",
				);
				throw new PolyTradeExecutorError(
					"not_authorized",
					`poly-trade-executor: ${params.action} denied (trading_not_ready)`,
					"trading_not_ready",
				);
			}
			deps.logger.warn(
				{
					event: "poly.trade.executor.exit_denied",
					billing_account_id: billingAccountId,
					action: params.action,
					reason: "trading_not_ready",
				},
				"poly-trade-executor: exit denied; trading approvals not ready",
			);
			throw new PolyTradeExecutorError(
				"not_authorized",
				`poly-trade-executor: ${params.action} denied (trading_not_ready)`,
				"trading_not_ready",
			);
		}
	}

	async function exitPosition(
		params: ExitPositionParams,
	): Promise<OrderReceipt> {
		await authorizeWalletExit({
			action: "close",
			requireTradingReady: true,
		});

		const marketExitAdapter = adapter as typeof adapter & MarketExitAdapter;
		// bug.5055 — paginate. Truncation here would silently bypass the
		// minShares-vs-onchain-balance branch and force every long-tail exit
		// through the on-chain fallback, masking the underlying coverage gap.
		const positions = await dataApiClient.listAllUserPositions(funderAddress);
		const position = positions.find((p) => p.asset === params.tokenId);
		const dataApiShares = position?.size ?? 0;
		let shares = dataApiShares;
		let shareSource: "data_api" | "onchain_balance" = "data_api";
		if (dataApiShares > 0) {
			const { minShares } = await adapter.getMarketConstraints(params.tokenId);
			if (dataApiShares < minShares) {
				shares = await getPositionShareBalance(params.tokenId);
				shareSource = "onchain_balance";
			}
		} else {
			shares = await getPositionShareBalance(params.tokenId);
			shareSource = "onchain_balance";
		}
		if (shares <= 0) {
			throw new PolyTradeExecutorError(
				"no_position_to_close",
				`poly-trade-executor: no open position for tokenId=${params.tokenId} on wallet=${funderAddress}`,
			);
		}

		deps.logger.info(
			{
				event: "poly.exit.place.tenant",
				billing_account_id: billingAccountId,
				token_id: params.tokenId,
				shares,
				share_source: shareSource,
				client_order_id: params.client_order_id,
				attempt: 1,
			},
			"poly-trade-executor: market exit authorized → placeOrder",
		);

		return marketExitAdapter.sellPositionAtMarket({
			tokenId: params.tokenId,
			shares,
			client_order_id: params.client_order_id,
			orderType: "FAK",
			// maker-only-placement: the owner's manual exit is the one approved
			// taker path. It pays the taker fee by the owner's explicit choice.
			allowTaker: true,
		});
	}

	async function cancelOrderWithOutcome(
		orderId: string,
	): Promise<CancelOrderOutcome> {
		deps.logger.info(
			{
				event: "poly.mirror.cancel.tenant",
				billing_account_id: billingAccountId,
				order_id: orderId,
				execution_mode: "live",
			},
			"poly-trade-executor: cancelOrder (tenant-scoped)",
		);
		return adapter.cancelOrderWithOutcome(orderId);
	}

	async function cancelOrder(orderId: string): Promise<void> {
		await cancelOrderWithOutcome(orderId);
	}

	async function cancelOrdersWithOutcome(
		orderIds: readonly string[],
	): Promise<ReadonlyMap<string, CancelOrderOutcome>> {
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
			const outcome = await cancelOrderWithOutcome(id);
			return new Map([[id, outcome]]);
		}
		deps.logger.info(
			{
				event: "poly.mirror.cancel.tenant",
				billing_account_id: billingAccountId,
				batch_size: unique.length,
				order_ids: unique,
				execution_mode: "live",
			},
			"poly-trade-executor: cancelOrders (tenant-scoped)",
		);
		return adapter.cancelOrdersWithOutcome(unique);
	}

	async function getOrder(orderId: string): Promise<GetOrderResult> {
		return adapter.getOrder(orderId);
	}

	async function getPositionShareBalance(tokenId: string): Promise<number> {
		const rawBalance = await publicClient.readContract({
			address: POLYGON_CONDITIONAL_TOKENS,
			abi: conditionalTokensAbi,
			functionName: "balanceOf",
			args: [funderAddress, BigInt(tokenId)],
		});
		return Number(formatUnits(rawBalance, 6));
	}

	const executor: PolyTradeExecutor = {
		billingAccountId,
		placeIntent: authorizedPlace,
		closePosition,
		exitPosition,
		// bug.5055 — paginate. Consumer is mirror-pipeline SELL path
		// (sell_without_position skip); single-page truncation drops long-tail
		// SELLs into the same silent-loss bucket as the chain-source metadata
		// cache miss.
		listPositions: () => dataApiClient.listAllUserPositions(funderAddress),
		getOrder,
		getOrderFillsFromTrades: (orderId, query) =>
			adapter.getOrderFillsFromTrades(orderId, query),
		getOrdersFillsFromTrades: (orderIds, query) =>
			adapter.getOrdersFillsFromTrades(orderIds, query),
		cancelOrder,
		cancelOrderWithOutcome,
		cancelOrdersWithOutcome,
		getMarketConstraints: adapter.getMarketConstraints.bind(adapter),
		listOpenOrders: async () =>
			(await adapter.listOpenOrders()).map(mapOpenOrderSummary),
		getPositionShareBalance,
		funderAddress,
		warmMarket: (tokenId: string) => adapter.warmMarketMetadata(tokenId),
	};

	return { executor, funderAddress };
}

/**
 * Paper-account executor builder. Used when the account's connection
 * `kind = 'paper'` (VENUE_RESOLVED_FROM_ACCOUNT).
 *
 * Differences from `buildExecutor` — and nothing more than these:
 *   - Resolves the account from `paperVenue.resolveAccount` instead of
 *     `walletPort.resolve()`. A paper account holds no key material, so there is
 *     no Privy call and no CLOB credential to decrypt; what it does hold is a
 *     real connection row with a real synthetic funder address.
 *   - Authorizes through `paperVenue.authorizeIntent`, which runs the same
 *     decision sequence the live adapter runs against the paper account's own
 *     `poly_wallet_grants` row. There is NO bypass: the pre-0082 build skipped
 *     authorize entirely and logged `authorize_bypassed: true`, which silently
 *     neutered every cap the algorithm was supposed to be tested against.
 *   - Constructs `PolymarketClobAdapter` with a deterministic no-op signer +
 *     empty CLOB creds. The SDK's `getOrderBook` and `getTickSize` read paths
 *     (used by `getMarketConstraints`) hit Polymarket's public endpoints that
 *     don't auth, so this works for the mirror BUY path's tick/min-size lookup.
 *   - Wires `paperPlace` as the only placement path. `livePlace` doesn't exist
 *     in this builder — every intent routes to the sidecar.
 *   - Position reads come from `deps.paperPositions` — the paper fact projection
 *     (migration 0083), read back per account. They do NOT return `0` and do NOT
 *     query the Data-API for the zero address, which is what the pre-0082 build
 *     did: `getPositionShareBalance: async () => 0` fabricated a value that
 *     pinned `position_gap`'s gap math at `desired - 0` forever, and the
 *     zero-address Data-API read answered one deployment-wide "portfolio" that
 *     belonged to nobody. An absent / incomplete / stale projection raises a
 *     typed unavailable from the reader; only a complete, fresh projection
 *     licenses the statement "this account holds nothing".
 *   - `closePosition` sizes the mirror's SELL from those facts, same arithmetic
 *     as the live builder. `exitPosition` and the Data-API-shaped
 *     `listPositions` are refused with their own named reasons — the paper
 *     sidecar has no market-order seam, and the wide Data-API position shape
 *     carries realized-PnL / metadata fields paper has no fact for.
 */
async function buildPaperOnlyExecutor(
	billingAccountId: string,
	deps: PolyTradeExecutorFactoryDeps,
): Promise<CachedExecutor> {
	const paperVenue = deps.paperVenue;
	if (!paperVenue) {
		throw new PolyTradeExecutorError(
			"not_authorized",
			`poly-trade-executor: account ${billingAccountId} resolves to the paper venue but no paper venue is configured on this deployment`,
			"no_connection",
		);
	}
	// Throws `PaperAccountUnavailableError` when the paper row vanished between
	// venue resolution and here (a revoke mid-build). Fail, never substitute.
	deps.paperAbortSignal?.throwIfAborted();
	const account = await paperVenue.resolveAccount(billingAccountId);
	deps.paperAbortSignal?.throwIfAborted();
	const funderAddress = account.funderAddress;

	const { PolymarketClobAdapter } = await import(
		"@cogni/poly-market-provider/adapters/polymarket"
	);
	const { PaperAdapter, PaperDispatchFenceError } = await import(
		"@cogni/poly-market-provider/adapters/paper"
	);
	const { createWalletClient, http } = await import("viem");
	const { privateKeyToAccount } = await import("viem/accounts");
	const { polygon } = await import("viem/chains");

	deps.paperAbortSignal?.throwIfAborted();

	// Stable, well-known throwaway private key. Used only to satisfy the
	// ClobClient SDK constructor's signer requirement — the paper venue never
	// signs, and this key is never the account identity (that is
	// `account.funderAddress`, read off the connection row).
	// pubkey: 0x7e5f4552091a69125d5dfcb7b8c2659029395bdf
	const PAPER_NOOP_PRIVATE_KEY =
		"0x0000000000000000000000000000000000000000000000000000000000000001" as const;

	// biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
	const noopAccount: any = privateKeyToAccount(PAPER_NOOP_PRIVATE_KEY);
	const walletClient = createWalletClient({
		account: noopAccount,
		chain: polygon,
		transport: http(deps.polygonRpcUrl),
	});
	// biome-ignore lint/suspicious/noExplicitAny: cross-peerDep viem type drift
	const signerAny: any = walletClient;

	const loggerPort = adaptLogger(
		deps.logger.child({
			subcomponent: "poly-trade-executor",
			billing_account_id: billingAccountId,
			execution_mode: "paper",
		}),
	);

	// CLOB adapter exists ONLY as the read source for getMarketConstraints.
	// Its placeOrder would fail with empty creds — but the dispatcher never
	// calls it because paperPlace is the only placement path.
	const adapter = new PolymarketClobAdapter({
		signer: signerAny,
		creds: { key: "", secret: "", passphrase: "" },
		funderAddress,
		host: deps.host ?? DEFAULT_CLOB_HOST,
		logger: loggerPort,
		metrics: deps.metrics,
	});

	const readCarryOverPosition = paperVenue.readCarryOverPosition;
	const paperAdapter = new PaperAdapter({
		...(deps.paperActionDeadlineAt !== undefined
			? { actionDeadlineAt: deps.paperActionDeadlineAt }
			: {}),
		accountId: account.connectionId,
		startingBalanceUsdc: Number(account.seedUsdc),
		// bug.5203: a restarted sidecar re-seeds this account. Say so, loudly;
		// the adapter labels every later receipt with the new segment.
		onSimulatorLost: (segment) =>
			deps.logger.error(
				{
					event: "adapter.paper.simulator_lost",
					billing_account_id: billingAccountId,
					paper_account_id: segment.accountId,
					segment: segment.segment,
					issued_boot: segment.issuedBoot,
					current_boot: segment.currentBoot,
					source: segment.source,
				},
				"paper sidecar restarted: account simulator state lost",
			),
		...(readCarryOverPosition
			? {
					resolveCarryOverPosition: ({ bootId, marketId, tokenId }) =>
						readCarryOverPosition({
							billingAccountId,
							marketId,
							tokenId,
							currentBootId: bootId,
						}),
				}
			: {}),
		onPositionReconciled: (ev) =>
			deps.logger.info(
				{
					event: "adapter.paper.position_reconciled",
					billing_account_id: billingAccountId,
					paper_account_id: ev.accountId,
					token_id: ev.tokenId,
					boot_id: ev.bootId,
					reconciled: ev.reconciled,
					already_reconciled: ev.alreadyReconciled,
					shares: ev.shares,
					avg_price: ev.avgPrice,
				},
				"paper sidecar prior-boot position reconciled",
			),
		...(deps.paperSidecarUrl !== undefined
			? { sidecarBaseUrl: deps.paperSidecarUrl }
			: {}),
		readSource: adapter,
		...(deps.paperAbortSignal
			? {
					fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
						const signal = deps.paperAbortSignal;
						if (!signal) throw new Error("missing paper request signal");
						signal.throwIfAborted();
						const request = {
							...init,
							redirect: "error" as const,
							signal: AbortSignal.any([
								signal,
								...(init?.signal ? [init.signal] : []),
							]),
						};
						if (
							deps.paperActionDeadlineAt !== undefined &&
							Date.now() >= deps.paperActionDeadlineAt
						)
							throw new DOMException(
								"paper action deadline exceeded",
								"TimeoutError",
							);
						return fetch(url, request);
					},
				}
			: {}),
	});

	const paperPlace: ClobExecutor = createClobExecutor({
		placeOrder: paperAdapter.placeOrder.bind(paperAdapter),
		logger: loggerPort.child({ adapter: "paper" }),
		metrics: deps.metrics,
	});

	const authorizedPlace = (
		intent: OrderIntent,
		dispatchFence?: () => boolean,
	): Promise<OrderReceipt> =>
		runTimedPlacement(
			deps.logger,
			{ billing_account_id: billingAccountId, execution_mode: "paper" },
			intent,
			(stage) => paperPlaceStaged(intent, stage, dispatchFence),
		).catch(async (error: unknown) => {
			const revision = intent.attributes?.preview_control_revision;
			if (
				typeof revision === "number" &&
				Number.isInteger(revision) &&
				!(
					error instanceof Error &&
					error.message === "preview_paper_action_reserved"
				) &&
				// A killed light-leg take is a known no-fill, not a safety event
				// (task.1791071183, maker-light-leg-take).
				!(
					intent.attributes?.light_leg_take === true &&
					(error as { details?: { error_code?: unknown } } | null)?.details
						?.error_code === "fok_no_match"
				)
			)
				await paperVenue.experiments
					?.stop(billingAccountId, revision, "safety")
					.catch(() => {
						deps.logger.warn(
							{
								event: "poly.trade.executor.authorize_denied",
								billing_account_id: billingAccountId,
								reason: "experiment_stop_pending",
							},
							"experiment stop will be retried by the leader",
						);
					});
			throw error;
		});

	const paperPlaceStaged = async (
		intent: OrderIntent,
		stage: PlaceStageTimings,
		dispatchFence?: () => boolean,
	): Promise<OrderReceipt> => {
		// AUTHORIZED_PLACE_ONLY applies to paper exactly as it does to live: the
		// grant row, its scopes, and its per-order / daily / hourly caps decide.
		// Read fresh on every call, so a revoke that lands after this executor was
		// cached still denies (CACHE_INVALIDATED_BY_AUTHORIZE).
		const authorizeStartedAt = Date.now();
		const authz = await paperVenue.authorizeIntent(
			billingAccountId,
			toOrderIntentSummary(intent),
			{ clientOrderId: intent.client_order_id },
		);
		stage.authorize_ms = Date.now() - authorizeStartedAt;
		if (!authz.ok) {
			deps.metrics.incr("poly_authorize_denied_total", {
				reason: authz.reason,
			});
			deps.logger.warn(
				{
					event: "poly.trade.executor.authorize_denied",
					billing_account_id: billingAccountId,
					intent_side: intent.side,
					intent_usdc: intent.size_usdc,
					reason: authz.reason,
					execution_mode: "paper",
				},
				"poly-trade-executor: authorize denied; refusing paper placeOrder",
			);
			throw new PolyTradeExecutorError(
				"not_authorized",
				`poly-trade-executor: authorize denied (${authz.reason})`,
				authz.reason,
			);
		}
		deps.logger.info(
			{
				event: "poly.mirror.place.tenant",
				billing_account_id: billingAccountId,
				intent_side: intent.side,
				intent_usdc: intent.size_usdc,
				market_id: intent.market_id,
				client_order_id: intent.client_order_id,
				execution_mode: "paper",
				grant_id: authz.grantId,
			},
			"poly-trade-executor (paper): authorized → placeOrder",
		);
		deps.paperAbortSignal?.throwIfAborted();
		if (dispatchFence && !dispatchFence())
			throw new PolyTradeExecutorError(
				"not_authorized",
				"Order was not dispatched: dispatch_fence",
				"dispatch_fence",
			);
		const experiments = paperVenue.experiments;
		const reservation = await experiments?.reserve(billingAccountId, intent, {
			makerOnly:
				intent.attributes?.allow_taker === undefined ||
				intent.attributes.allow_taker === false,
		});
		const finalFence = () =>
			(!reservation || Date.now() < reservation.deadlineAt) &&
			(dispatchFence?.() ?? true);
		const venueStartedAt = Date.now();
		try {
			return await paperPlace({
				...intent,
				...(reservation
					? {
							dispatch_deadline_at_ms: Math.min(
								intent.dispatch_deadline_at_ms ?? Infinity,
								reservation.deadlineAt,
							),
						}
					: {}),
				dispatch_fence: finalFence,
				...(reservation && experiments
					? {
							authorize_dispatch: () =>
								experiments.authorizeDispatch(
									billingAccountId,
									intent,
									reservation,
								),
						}
					: {}),
			} as OrderIntent);
		} catch (error) {
			if (error instanceof PaperDispatchFenceError)
				throw new PolyTradeExecutorError(
					"not_authorized",
					"Order was not dispatched: dispatch_fence",
					"dispatch_fence",
				);
			throw error;
		} finally {
			stage.venue_ms = Date.now() - venueStartedAt;
			if (reservation?.firstOrder)
				await paperVenue.experiments
					?.stop(billingAccountId, reservation.revision, "first_order")
					.catch(() => {
						deps.logger.warn(
							{
								event: "poly.trade.executor.authorize_denied",
								billing_account_id: billingAccountId,
								reason: "experiment_stop_pending",
							},
							"experiment stop will be retried by the leader",
						);
					});
		}
	};

	const paperPositions = deps.paperPositions;

	/**
	 * Refuse an operation the paper venue cannot answer from facts.
	 *
	 * `reason` is deliberately specific: "the projection is not wired on this
	 * deployment" and "this shape cannot be produced honestly for paper" are
	 * different operator problems, and collapsing them is what makes a gap look
	 * like a bug (or worse, gets papered over with a 0).
	 */
	function paperRefuse(
		operation: string,
		reason: string,
		detail: string,
	): never {
		throw new PolyTradeExecutorError(
			"not_authorized",
			`poly-trade-executor: ${operation} unavailable for the paper venue — ${detail}`,
			reason,
		);
	}

	function requirePaperPositions(operation: string): PaperPositionSource {
		// `??` rather than an `if` + narrowing: `paperRefuse` returns `never`, so
		// this expression types as the port with no control-flow-analysis subtlety.
		return (
			paperPositions ??
			paperRefuse(
				operation,
				"paper_positions_unavailable",
				"no paper position source is wired on this deployment",
			)
		);
	}

	/**
	 * SELL-to-close for a paper account — the mirror's exit path.
	 *
	 * Same shape as the live `closePosition`, with the position read coming from
	 * the paper projection instead of the Data-API. Sizing lives in the pure
	 * `planPaperCloseIntent` above; this function is the IO around it.
	 *
	 * A token the account verifiably does not hold raises `no_position_to_close`,
	 * exactly as live does. An unreadable projection raises its own typed
	 * unavailable from inside `listOpenPositions` — the two are never conflated,
	 * because "you hold nothing" and "I cannot see what you hold" are different
	 * answers.
	 */
	async function paperClosePosition(
		params: ClosePositionParams,
	): Promise<OrderReceipt> {
		const positions =
			await requirePaperPositions("closePosition").listOpenPositions(
				billingAccountId,
			);
		const intent = planPaperCloseIntent(
			params,
			positions.find((p) => p.tokenId === params.tokenId),
		);
		if (!intent) {
			throw new PolyTradeExecutorError(
				"no_position_to_close",
				`poly-trade-executor: no open paper position for tokenId=${params.tokenId} on account=${billingAccountId}`,
			);
		}
		return authorizedPlace(intent);
	}

	async function paperCancelOrderWithOutcome(
		orderId: string,
	): Promise<CancelOrderOutcome> {
		deps.logger.info(
			{
				event: "poly.mirror.cancel.tenant",
				billing_account_id: billingAccountId,
				order_id: orderId,
				execution_mode: "paper",
			},
			"poly-trade-executor: cancelOrder (tenant-scoped)",
		);
		return paperAdapter.cancelOrderWithOutcome(orderId);
	}

	const executor: PolyTradeExecutor = {
		billingAccountId,
		placeIntent: authorizedPlace,
		closePosition: paperClosePosition,
		// The user-facing full exit sells the whole balance at market via the live
		// adapter's `sellPositionAtMarket`. `PaperAdapter` exposes no market-order
		// seam, so this is a genuine capability gap in the paper venue — named as
		// one, not emulated with a limit order that might not fill.
		exitPosition: async () =>
			paperRefuse(
				"exitPosition",
				"paper_market_exit_unsupported",
				"the paper sidecar has no market-order seam; close via the mirror's SELL path instead",
			),
		// `PolyTradeExecutor.listPositions` is typed as the Data-API
		// `PolymarketUserPosition[]`, which carries realized-PnL and market-metadata
		// fields the paper projection has no fact for. Callers that need a paper
		// account's book take `PaperPositionSource.listOpenPositions` (bootstrap
		// wires the mirror's portfolio snapshot straight to it); nothing fabricates
		// the wide shape to satisfy this signature.
		listPositions: async () =>
			paperRefuse(
				"listPositions",
				"paper_positions_shape_unavailable",
				"the Data-API position shape cannot be produced from paper facts; use the paper portfolio snapshot",
			),
		getOrder: paperAdapter.getOrder.bind(paperAdapter),
		cancelOrder: async (orderId: string) => {
			await paperCancelOrderWithOutcome(orderId);
		},
		cancelOrderWithOutcome: paperCancelOrderWithOutcome,
		getMarketConstraints: adapter.getMarketConstraints.bind(adapter),
		listOpenOrders: async () =>
			(await paperAdapter.listOpenOrders()).map(mapOpenOrderSummary),
		getPositionShareBalance: async (tokenId: string) =>
			requirePaperPositions("getPositionShareBalance").getPositionShareBalance(
				billingAccountId,
				tokenId,
			),
		funderAddress,
	};

	return { executor, funderAddress };
}

function mapOpenOrderSummary(order: OrderReceipt): OpenOrderSummary {
	const attrs = (order.attributes ?? {}) as Record<string, unknown>;
	const price = readFinite(attrs.price);
	const originalShares = readFinite(attrs.originalSize);
	const matchedShares = readFinite(attrs.sizeMatched) ?? 0;
	const side =
		attrs.side === "BUY" || attrs.side === "SELL" ? attrs.side : null;
	const remainingShares =
		originalShares !== null
			? Math.max(0, originalShares - matchedShares)
			: null;
	const remainingUsdc =
		price !== null && remainingShares !== null
			? roundToCents(price * remainingShares)
			: null;

	return {
		orderId: order.order_id,
		marketId: typeof attrs.market === "string" ? attrs.market : null,
		tokenId: typeof attrs.tokenId === "string" ? attrs.tokenId : null,
		outcome: typeof attrs.outcome === "string" ? attrs.outcome : null,
		side,
		price,
		originalShares,
		matchedShares,
		remainingUsdc,
		submittedAt: order.submitted_at,
		status: order.status,
	};
}

function readFinite(value: unknown): number | null {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value === "string") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function roundToCents(value: number): number {
	return Math.round(value * 100) / 100;
}

function adaptLogger(pinoLogger: Logger): LoggerPort {
	return {
		debug(obj, msg) {
			pinoLogger.debug(obj as object, msg);
		},
		info(obj, msg) {
			pinoLogger.info(obj as object, msg);
		},
		warn(obj, msg) {
			pinoLogger.warn(obj as object, msg);
		},
		error(obj, msg) {
			pinoLogger.error(obj as object, msg);
		},
		child(bindings) {
			return adaptLogger(pinoLogger.child(bindings));
		},
	};
}
