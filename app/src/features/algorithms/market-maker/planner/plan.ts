// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker/plan`
 * Purpose: Pure `poly.market-maker.two-sided` planner (`engineVersion`:
 *   `"v0"` default = RN1's floor rule + optional realized-leg cap;
 *   canonical `"v1"` = 5 s smoothed fair, cancel-latency offset `h`, linear
 *   inventory skew on net shares, zero sunk cost, 30 s filled-leg pause, and
 *   `requoteTicks` quote-hold), emitting post-only BUY quotes or one bounded refusal.
 * Scope: Pure. No DB, network, clock, env, logging, wallet, ledger or venue
 *   calls. The runtime supplies `nowMs` and every fact. This directory has no
 *   import outside itself; its git tree hash is the planner digest.
 * Invariants:
 *   - BUY_ONLY_POST_ONLY — output is zero to two BUY quotes plus cancel
 *     directives for owned orders. Never SELL, never a taker flag.
 *   - PAIR_NEVER_ABOVE_PAIR_SUM — bidA + bidB <= pairSum after tick rounding,
 *     else `pair_too_dear`.
 *   - REALIZED_LEG_CAP (version 1, `config.realizedLegCap`) — when the
 *     opposite (heavy) leg holds unmatched shares, the light leg's bid is at
 *     most `pairSum` minus the realized VWAP of those unmatched shares,
 *     rounded down to the tick. Holdings carry no lot order, so that VWAP is
 *     the larger of the heavy leg's held average and the residual cost of the
 *     unmatched shares once every matched pair is charged `pairSum`:
 *     cap = min(pairSum − heavyCost/heavyShares,
 *               (pairSum × heavyShares − heavyCost − lightCost) / unmatched).
 *     The cap only lowers a bid; a cap under one tick refuses `pair_too_dear`.
 *     Off, the quotes and cancels are version 0's.
 *   - NEVER_CROSS — a bid at or above its own best ask refuses `would_cross`.
 *   - UNKNOWN_IS_UNAVAILABLE — a missing or stale fact returns `blocked` with
 *     zero actions, never a guess. A one-sided or crossed book is incomplete
 *     or incoherent and blocks too.
 *   - LIVE_GAMES_ONLY — quote only while `startedAt` is past, the period is
 *     not an explicit not-started marker (`NS`) and `ended` is not true; an ended game or a market that stopped accepting orders cancels
 *     every owned order (`game_over`).
 *   - REFUSAL_WITHDRAWS — every refusal cancels every owned order; the desired
 *     quote set is empty. Only the inventory cap quotes one side.
 *   - ONE_COMMON_SIZE — both sides rest the same share count (raised to the
 *     largest side floor), so every fill can pair.
 *   - SAME_INPUT_SAME_OUTPUT — integer tick arithmetic and sorted output.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine
 *   (§Rule, §Versions), task.1791071054, task.1791071074, story.5036
 * @public
 */

export const MARKET_MAKER_ALGORITHM_ID = "poly.market-maker.two-sided";

/**
 * The venue's minimum order value, USD, on every leg (candidate-a F4,
 * 2026-12-13: 9 of 26 placements refused "invalid amount for a marketable BUY
 * order ($0.3), min size: $1" — 5 shares at a 0.06 bid). Rule 4 raises the
 * common size to at least ceil(1 / bid) shares on each leg; a venue that
 * states a higher minimum (`minOrderUsdc`) raises it further.
 */
export const MARKET_MAKER_VENUE_MIN_ORDER_USDC = 1;

/** Canonical engine version 1 5 s sliding window for smoothed fair. */
export const MARKET_MAKER_BOOK_WINDOW_MS = 5_000;

/** Engine §Inputs: a fact older than this blocks the plan. */
export const MARKET_MAKER_STALE_AFTER_MS = Object.freeze({
	book: 5_000,
	metadata: 10 * 60_000,
	game: 60_000,
	/** Ledger holdings/foreign exposure; the runtime refreshes them every 15 s. */
	account: 60_000,
});

/**
 * Explicit not-started periods. A scheduled start in the past does not make a
 * game live while the source still reports one of these (pre-tip-off quoting
 * is the loss RN1 took pre-game).
 */
export const MARKET_MAKER_NOT_STARTED_PERIODS: ReadonlySet<string> = new Set([
	"NS",
	"PRE",
	"PREGAME",
	"SCHEDULED",
	"NOT_STARTED",
]);

/** Sport-agnostic normalized lifecycle phase supplied by the adapter. */
export type MarketMakerGameLifecyclePhase = "pre_start" | "live" | "terminal";

/**
 * Pure parity gate shared by universe, lane, and planner: explicit `LIVE` (any
 * sport) or an adapter-normalized `lifecyclePhase === "live"` with explicit
 * `ended === false` counts as live even before scheduled `startedAt`.
 */
export function isMarketMakerEarlyLive(
	period: string | null | undefined,
	endedConfirmed: boolean,
	lifecyclePhase?: MarketMakerGameLifecyclePhase,
): boolean {
	if (!endedConfirmed || lifecyclePhase === "terminal") return false;
	if (lifecyclePhase === "live") return true;
	const normalized = period?.trim().toUpperCase() ?? null;
	return normalized === "LIVE";
}

/** An observation stamped further than this in the future is incoherent. */
const FUTURE_SKEW_MS = 1_000;
const EPS = 1e-9;
/** Tolerance in ticks when flooring a cap: 0.99 - 0.62 is 37 ticks, not 36. */
const TICK_EPS = 1e-6;

export const MARKET_MAKER_QUOTE_REASONS = [
	"quoted",
	"inventory_cap",
	"filled_leg_pause",
] as const;
export const MARKET_MAKER_REFUSAL_REASONS = [
	"spread_too_wide",
	"pair_too_dear",
	"would_cross",
	"below_floor",
	"market_cap",
	"market_loss_limit",
	"game_over",
	"pre_game",
	"other_algorithm_position",
	"latency_too_slow",
	"price_velocity_pause",
	"extreme_odds",
] as const;
export const MARKET_MAKER_BLOCK_REASONS = [
	"invalid_input",
	"missing_facts",
	"stale_facts",
	"one_sided_book",
	"crossed_book",
] as const;

export type MarketMakerQuoteReason =
	(typeof MARKET_MAKER_QUOTE_REASONS)[number];
export type MarketMakerRefusalReason =
	(typeof MARKET_MAKER_REFUSAL_REASONS)[number];
export type MarketMakerBlockReason =
	(typeof MARKET_MAKER_BLOCK_REASONS)[number];
export type MarketMakerReason =
	| MarketMakerQuoteReason
	| MarketMakerRefusalReason
	| MarketMakerBlockReason;

/** Best bid/ask of one outcome token. A `null` price is an empty side. */
export interface MarketMakerBookTop {
	readonly bestBid: number | null;
	readonly bestBidShares: number | null;
	readonly bestAsk: number | null;
	readonly bestAskShares: number | null;
	readonly observedAtMs: number;
}

/** One two-sided book frame kept in the 5 s smoothed-fair window (`v1`). */
export interface MarketMakerBookFrame {
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly observedAtMs: number;
}

export interface MarketMakerTokenMetadata {
	readonly tickSize: number;
	readonly minOrderShares: number;
	/**
	 * Venue minimum order value in USD (the paper sidecar refuses a BUY under
	 * $1.00); null when the venue sets none. Raises the share count of a cheap side.
	 */
	readonly minOrderUsdc: number | null;
	/** Taker fee rate; version 0 rests as maker and never pays it. null = unknown. */
	readonly feeRateBps: number | null;
	readonly negRisk: boolean;
	readonly acceptingOrders: boolean;
	readonly observedAtMs: number;
}

export interface MarketMakerTokenFacts {
	readonly tokenId: string;
	readonly outcome: string;
	/** null = no book fact yet (missing, never an empty book). */
	readonly book: MarketMakerBookTop | null;
	/** Optional bounded 5 s book frames used by canonical `v1` median fair. */
	readonly bookHistory?: readonly MarketMakerBookFrame[] | undefined;
	/** null = token metadata unknown. */
	readonly metadata: MarketMakerTokenMetadata | null;
}

/** Sports game state (`SportsEventState`), translated by the runtime. */
export interface MarketMakerGameState {
	readonly startedAtMs: number | null;
	readonly ended: boolean;
	/**
	 * True when the source explicitly reported `ended: false` rather than `null`.
	 * Legacy `market-maker-facts-v1` snapshots omit this and fail closed before `startedAtMs`.
	 */
	readonly endedConfirmed?: boolean;
	/** Adapter-normalized lifecycle stage (`pre_start` | `live` | `terminal`). */
	readonly lifecyclePhase?: MarketMakerGameLifecyclePhase;
	/** True when this market requires an explicit live period to enter/stay live. */
	readonly requiresLivePeriod?: boolean;
	/** True only on opening-live phases eligible for initial session entry. */
	readonly openingLive?: boolean;
	readonly period: string | null;
	readonly observedAtMs: number;
}

/** An order this family owns and the venue has acknowledged. */
export interface MarketMakerOwnOrder {
	readonly orderId: string;
	readonly tokenId: string;
	readonly level: number;
	readonly limitPrice: number;
	readonly shares: number;
	readonly placedAtMs?: number | undefined;
	readonly fairAtPlacement?: number | null | undefined;
	readonly gameStateKeyAtPlacement?: string | null | undefined;
}

/** Canonical key of game-state transitions used by `v1` Rule 5 quote-hold. */
export function marketMakerGameStateKey(
	game: MarketMakerGameState | null,
): string | null {
	if (game === null) return null;
	const period = game.period?.trim().toUpperCase() ?? "";
	const started =
		game.startedAtMs === null || !Number.isFinite(game.startedAtMs)
			? "null"
			: String(game.startedAtMs);
	const endedConfirmed =
		game.endedConfirmed === undefined ? "na" : String(game.endedConfirmed);
	const lifecyclePhase = game.lifecyclePhase ?? "na";
	const requiresLivePeriod =
		game.requiresLivePeriod === undefined
			? "na"
			: String(game.requiresLivePeriod);
	const openingLive =
		game.openingLive === undefined ? "na" : String(game.openingLive);
	return `${started}|${String(game.ended)}|${endedConfirmed}|${lifecyclePhase}|${requiresLivePeriod}|${openingLive}|${period}`;
}

/** Executed shares this family holds in the market (order ledger). */
export interface MarketMakerHolding {
	readonly tokenId: string;
	readonly shares: number;
	readonly costUsdc: number;
}

/** A position or open order in this market from another algorithm. */
export interface MarketMakerForeignExposure {
	readonly tokenId: string | null;
	readonly algorithmId: string | null;
	readonly kind: "position" | "open_order";
}

export interface MarketMakerAccountFacts {
	readonly holdings: readonly MarketMakerHolding[];
	readonly foreignExposure: readonly MarketMakerForeignExposure[];
	readonly observedAtMs: number;
	/** Most recent fill timestamp (ms) per tokenId, for `v1` filled-leg pause. */
	readonly lastFillAtByToken?: Readonly<Record<string, number>> | undefined;
	/** Optional total account equity in USD for dynamic breadth-first sizing. */
	readonly equityUsd?: number | undefined;
}

/** One complete planner input. `tokens[0]` is outcome A, `tokens[1]` outcome B. */
export interface MarketMakerInput {
	readonly nowMs: number;
	readonly conditionId: string;
	readonly tokens: readonly MarketMakerTokenFacts[];
	readonly game: MarketMakerGameState | null;
	readonly account: MarketMakerAccountFacts | null;
	readonly ownOrders: readonly MarketMakerOwnOrder[];
}

export type MarketMakerEngineVersion = "v0" | "v1";
export type MarketMakerQuoteStyle = "pair_complement" | "offset_from_fair";

export interface MarketMakerEquitySizingConfig {
	readonly fractionOfEquity: number;
	readonly maxMarketCapUsd: number;
	readonly tailGuardGamma: number;
	readonly bookDepthFraction: number;
	readonly maxFloorMultiplier: number;
}

export interface MarketMakerEffectiveParams {
	readonly quoteStyle: MarketMakerQuoteStyle;
	readonly fairWindowMs: number;
	readonly latencyOffsetScale: number;
	readonly inventorySkewTicks: number;
	readonly maxCancelP95Ms: number | null;
	readonly filledLegPauseMs: number;
	readonly requoteTicks: number;
	readonly minHalfSpreadCents: number;
	readonly strictInventoryCap: boolean;
	readonly asymmetricCancel: boolean;
	readonly hedgeExemptMarketCap: boolean;
	readonly applyRealizedLegCap: boolean;
	readonly residualPairCap: boolean;
}

export interface MarketMakerConfig {
	readonly observationSlots: number;
	readonly lookaheadMs: number;
	readonly firstEntryWindowMs: number;
	/** Most the pair of bids may cost per share pair. */
	readonly pairSum: number;
	/** Price levels per side. Version 0 quotes exactly one. */
	readonly levels: 1;
	readonly sizeShares: number;
	/**
	 * A token whose bid/ask spread is wider than this many cents (price × 100)
	 * cannot set fair alone. In cents, not ticks, so a 0.001-tick market is
	 * not held to a 0.4-cent spread.
	 */
	readonly maxSpreadCents: number;
	/** Unmatched held shares on one side above this stop that side's bid. */
	readonly inventoryCapShares: number;
	/** Planned cost plus held cost may not exceed this. */
	readonly marketCapUsd: number;
	/**
	 * Version 0 realized-leg cap: a leg bids at most `pairSum` minus the
	 * realized VWAP of the opposite leg's unmatched held shares. Ignored in `v1`
	 * or when promoted to `offset_from_fair`.
	 */
	readonly realizedLegCap: boolean;
	/** Engine pricing version: `"v0"` (default) or canonical `"v1"`. */
	readonly engineVersion?: MarketMakerEngineVersion | undefined;
	/** Smoothed fair frame window in ms (`0..5000`; `0` uses latest mid directly). */
	readonly fairWindowMs?: number | undefined;
	/** Multiplier on latency offset `rawH` (`0..5`). */
	readonly latencyOffsetScale?: number | undefined;
	/** Linear inventory skew ticks at full `inventoryCapShares` (`0..20`). */
	readonly inventorySkewTicks?: number | undefined;
	/** Maximum allowed `cancelP95Ms` in ms (`> 0`), or `null` to disable latency check. */
	readonly maxCancelP95Ms?: number | null | undefined;
	/** Account p95 cancel-ack latency in ms (`v1` requires `<= 30_000`). */
	readonly cancelP95Ms?: number | null | undefined;
	/** Filled-leg quote pause duration in ms for canonical `v1` (default `30_000`). */
	readonly filledLegPauseMs?: number | undefined;
	/** Passive quote-hold band in ticks (`v1` default `2`): hold bids with |fair - fairAtPlacement| < requoteTicks * tickSize. */
	readonly requoteTicks?: number | undefined;
	/** Minimum v1 half-spread in whole cents (`1..20`, default `1`). */
	readonly minHalfSpreadCents?: number | undefined;
	/** Optional v1 5 s book-mid velocity pause threshold in whole cents (`1..20`). */
	readonly velocityPauseCents?: number | undefined;
	/** Optional v1 minimum fair price (`0 < minFairPrice < 1`) below which resting bids cancel (`extreme_odds`). */
	readonly minFairPrice?: number | undefined;
	/** Optional v1 maximum fair price (`0 < maxFairPrice < 1`; `min < max` when both set) above which resting bids cancel (`extreme_odds`). */
	readonly maxFairPrice?: number | undefined;
	/** Optional v1 max projected unhedged USDC cost (`> 0`) for risk-increasing quotes. */
	readonly maxUnhedgedCostUsd?: number | undefined;
	/** Optional v1 pair-sum cap (`0 < x < 2`) on light-leg hedging bids vs held heavy VWAP. */
	readonly maxHedgePairSum?: number | undefined;
	/** Enforce cumulative residual pair VWAP cap alongside average cap when `maxHedgePairSum` is set (default `true`). */
	readonly residualPairCap?: boolean | undefined;
	/** Optional per-market bleed stop in USD (`> 0`) refusing `market_loss_limit`. */
	readonly maxMarketLockedLossUsd?: number | undefined;
	/** Optional dynamic equity & breadth-first sizing configuration. */
	readonly equitySizing?: MarketMakerEquitySizingConfig | undefined;
}

export const DEFAULT_REQUOTE_TICKS = 2;
export const DEFAULT_FILLED_LEG_PAUSE_MS = 30_000;

export const DEFAULT_MARKET_MAKER_CONFIG: MarketMakerConfig = Object.freeze({
	observationSlots: 1,
	lookaheadMs: 14_400_000,
	firstEntryWindowMs: 30_000,
	pairSum: 0.99,
	levels: 1,
	sizeShares: 5,
	maxSpreadCents: 10,
	inventoryCapShares: 10,
	marketCapUsd: 100,
	realizedLegCap: true,
	engineVersion: "v0",
});

/**
 * Normalize `"v0"` / `"v1"` presets plus continuous overrides into one shared
 * effective parameter record used across pricing, stale-bid checks, and risk guards.
 */
export function resolveEffectiveMarketMakerParams(
	config: Partial<MarketMakerConfig>,
): MarketMakerEffectiveParams {
	const residualPairCap = config.residualPairCap ?? true;
	if (config.engineVersion === "v1") {
		return {
			quoteStyle: "offset_from_fair",
			fairWindowMs: config.fairWindowMs ?? MARKET_MAKER_BOOK_WINDOW_MS,
			latencyOffsetScale: config.latencyOffsetScale ?? 1,
			inventorySkewTicks: config.inventorySkewTicks ?? 2,
			maxCancelP95Ms:
				config.maxCancelP95Ms !== undefined ? config.maxCancelP95Ms : 30_000,
			filledLegPauseMs: config.filledLegPauseMs ?? DEFAULT_FILLED_LEG_PAUSE_MS,
			requoteTicks: config.requoteTicks ?? DEFAULT_REQUOTE_TICKS,
			minHalfSpreadCents: config.minHalfSpreadCents ?? 1,
			strictInventoryCap: true,
			asymmetricCancel: true,
			hedgeExemptMarketCap: true,
			applyRealizedLegCap: false,
			residualPairCap,
		};
	}
	const promoteToOffset =
		config.cancelP95Ms !== undefined ||
		config.minHalfSpreadCents !== undefined ||
		config.velocityPauseCents !== undefined ||
		config.minFairPrice !== undefined ||
		config.maxFairPrice !== undefined ||
		config.maxUnhedgedCostUsd !== undefined ||
		config.maxHedgePairSum !== undefined ||
		(config.filledLegPauseMs !== undefined && config.filledLegPauseMs > 0) ||
		(config.requoteTicks !== undefined && config.requoteTicks > 0) ||
		(config.maxCancelP95Ms !== undefined && config.maxCancelP95Ms !== null) ||
		(config.fairWindowMs !== undefined && config.fairWindowMs > 0) ||
		(config.latencyOffsetScale !== undefined &&
			config.latencyOffsetScale > 0) ||
		(config.inventorySkewTicks !== undefined && config.inventorySkewTicks > 0);
	return {
		quoteStyle: promoteToOffset ? "offset_from_fair" : "pair_complement",
		fairWindowMs: config.fairWindowMs ?? 0,
		latencyOffsetScale: config.latencyOffsetScale ?? 0,
		inventorySkewTicks: config.inventorySkewTicks ?? 0,
		maxCancelP95Ms:
			config.maxCancelP95Ms !== undefined ? config.maxCancelP95Ms : null,
		filledLegPauseMs: config.filledLegPauseMs ?? 0,
		requoteTicks: config.requoteTicks ?? 0,
		minHalfSpreadCents: config.minHalfSpreadCents ?? 1,
		strictInventoryCap: false,
		asymmetricCancel: false,
		hedgeExemptMarketCap: false,
		applyRealizedLegCap: promoteToOffset
			? false
			: (config.realizedLegCap ?? true),
		residualPairCap,
	};
}

export interface MarketMakerQuote {
	readonly tokenId: string;
	readonly outcome: string;
	readonly level: number;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
}

export interface MarketMakerCancel {
	readonly orderId: string;
	readonly tokenId: string;
	readonly level: number;
	/**
	 * `replaced` when the token is still quoted at another price or size;
	 * `stale_bid` from the eager check (`stale-bids.ts`, rule 6).
	 */
	readonly reason: "replaced" | "stale_bid" | MarketMakerReason;
}

export interface MarketMakerDiagnostics {
	readonly fairSource: "mid_a" | "complement_b" | null;
	readonly fairA: number | null;
	readonly spreadTicks: readonly (number | null)[];
	/** Final target bids, after inventory skew, realized-leg cap, and post-only clamp. */
	readonly bidA: number | null;
	readonly bidB: number | null;
	/**
	 * Realized-leg cap per side `[A, B]` (version 1); null where the opposite
	 * leg holds no unmatched shares or the cap is off.
	 */
	readonly realizedLegCaps: readonly (number | null)[];
	readonly unmatchedShares: readonly number[];
	readonly plannedCostUsdc: number | null;
	readonly heldCostUsdc: number | null;
	/** The side withheld by `inventory_cap`. */
	readonly withheldTokenId: string | null;
	/** Common size per side and the effective inventory cap, max(cap, size). */
	readonly sizeShares: number | null;
	readonly inventoryCapShares: number | null;
}

export interface MarketMakerPlan {
	readonly status: "ready" | "no_action" | "blocked";
	readonly reason: MarketMakerReason;
	/** Which fact or guard decided, for logs. */
	readonly detail: string | null;
	/** Resting quotes the plan wants after its actions. */
	readonly quotes: readonly MarketMakerQuote[];
	/** New BUY quotes to place, after the cancels. */
	readonly intents: readonly MarketMakerQuote[];
	readonly cancels: readonly MarketMakerCancel[];
	readonly diagnostics: MarketMakerDiagnostics;
}

const EMPTY_DIAGNOSTICS: MarketMakerDiagnostics = Object.freeze({
	fairSource: null,
	fairA: null,
	spreadTicks: [],
	bidA: null,
	bidB: null,
	realizedLegCaps: [],
	unmatchedShares: [],
	plannedCostUsdc: null,
	heldCostUsdc: null,
	withheldTokenId: null,
	sizeShares: null,
	inventoryCapShares: null,
});

function finitePositive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Ticks per unit price, or null when the tick is not 1/integer. */
export function tickScale(tickSize: number): number | null {
	if (!finitePositive(tickSize) || tickSize >= 1) return null;
	const scale = Math.round(1 / tickSize);
	if (scale <= 1 || Math.abs(1 / scale - tickSize) > 1e-12) return null;
	return scale;
}

/** Integer ticks of an on-grid price, or null when the price is off the grid. */
export function toTicks(price: number, scale: number): number | null {
	const ticks = Math.round(price * scale);
	return Math.abs(ticks / scale - price) <= EPS ? ticks : null;
}

function fromTicks(ticks: number, scale: number): number {
	const decimals = Math.max(0, Math.ceil(Math.log10(scale)));
	return Number((ticks / scale).toFixed(decimals));
}

function fromTicksFlexible(ticks: number, scale: number): number {
	const decimals = Math.max(0, Math.ceil(Math.log10(scale)));
	return Number((ticks / scale).toFixed(decimals + 2));
}

function roundUsdc(value: number): number {
	return Number(value.toFixed(6));
}

export function ageIsFresh(
	observedAtMs: number,
	nowMs: number,
	maxAgeMs: number,
) {
	const age = nowMs - observedAtMs;
	return Number.isFinite(age) && age >= -FUTURE_SKEW_MS && age <= maxAgeMs;
}

function blocked(
	reason: MarketMakerBlockReason,
	detail: string,
): MarketMakerPlan {
	return {
		status: "blocked",
		reason,
		detail,
		quotes: [],
		intents: [],
		cancels: [],
		diagnostics: EMPTY_DIAGNOSTICS,
	};
}

function compareCancel(a: MarketMakerCancel, b: MarketMakerCancel): number {
	if (a.tokenId !== b.tokenId) return a.tokenId < b.tokenId ? -1 : 1;
	if (a.level !== b.level) return a.level - b.level;
	if (a.orderId === b.orderId) return 0;
	return a.orderId < b.orderId ? -1 : 1;
}

function sameQuote(order: MarketMakerOwnOrder, quote: MarketMakerQuote) {
	return (
		order.tokenId === quote.tokenId &&
		order.level === quote.level &&
		Math.abs(order.limitPrice - quote.limitPrice) <= EPS &&
		Math.abs(order.shares - quote.shares) <= EPS
	);
}

interface QuoteHoldContextV1 {
	readonly requoteTicks: number;
	readonly scale: number;
	readonly rawFairByToken: ReadonlyMap<string, number>;
	readonly effectiveFairByToken: ReadonlyMap<string, number>;
	readonly metaByToken: ReadonlyMap<string, MarketMakerTokenMetadata>;
	readonly topsByToken: ReadonlyMap<string, TickTop>;
	readonly currentGameStateKey: string | null;
	readonly latestFillAtMs: number;
}

function canHoldPassiveOrderV1(
	order: MarketMakerOwnOrder,
	quote: MarketMakerQuote,
	hold: QuoteHoldContextV1,
): boolean {
	if (order.tokenId !== quote.tokenId || order.level !== quote.level) {
		return false;
	}
	if (hold.requoteTicks <= 0) return false;
	if (Math.abs(order.shares - quote.shares) > EPS) return false;
	const meta = hold.metaByToken.get(quote.tokenId);
	const top = hold.topsByToken.get(quote.tokenId);
	const currentFair = hold.rawFairByToken.get(quote.tokenId);
	const effectiveFair = hold.effectiveFairByToken.get(quote.tokenId);
	if (
		!meta ||
		!top ||
		currentFair === undefined ||
		effectiveFair === undefined
	) {
		return false;
	}
	if (
		order.shares < meta.minOrderShares - EPS ||
		order.shares * order.limitPrice < minOrderUsdcFor(meta) - EPS
	) {
		return false;
	}
	if (
		order.fairAtPlacement === undefined ||
		order.fairAtPlacement === null ||
		!Number.isFinite(order.fairAtPlacement)
	) {
		return false;
	}
	const tickSize = 1 / hold.scale;
	if (
		Math.abs(currentFair - order.fairAtPlacement) >=
		hold.requoteTicks * tickSize - EPS
	) {
		return false;
	}
	if (
		order.gameStateKeyAtPlacement === undefined ||
		order.gameStateKeyAtPlacement === null ||
		hold.currentGameStateKey === null ||
		order.gameStateKeyAtPlacement !== hold.currentGameStateKey
	) {
		return false;
	}
	if (hold.latestFillAtMs > Number.NEGATIVE_INFINITY) {
		if (
			order.placedAtMs === undefined ||
			!Number.isFinite(order.placedAtMs) ||
			hold.latestFillAtMs > order.placedAtMs
		) {
			return false;
		}
	}
	const orderTicks = toTicks(order.limitPrice, hold.scale);
	if (orderTicks === null || orderTicks < 1 || orderTicks > hold.scale - 1) {
		return false;
	}
	return !isV1BidStale(
		effectiveFair,
		order.limitPrice,
		orderTicks,
		top.ask,
		hold.scale,
	);
}

/**
 * Diff the desired quote set against owned orders: keep exact matches (and
 * safe `v1` Rule 5 quote-hold orders), cancel everything else, and place the
 * desired quotes no kept order already satisfies.
 */
function settle(
	input: MarketMakerInput,
	reason: MarketMakerReason,
	detail: string | null,
	quotes: readonly MarketMakerQuote[],
	diagnostics: MarketMakerDiagnostics,
	quoteHold?: QuoteHoldContextV1,
): MarketMakerPlan {
	const kept = new Set<MarketMakerOwnOrder>();
	const settledQuotes: MarketMakerQuote[] = [];
	const intents: MarketMakerQuote[] = [];
	for (const quote of quotes) {
		const exact = input.ownOrders.find(
			(order) => !kept.has(order) && sameQuote(order, quote),
		);
		if (exact) {
			kept.add(exact);
			settledQuotes.push(quote);
			continue;
		}
		const passive =
			quoteHold &&
			input.ownOrders.find(
				(order) =>
					!kept.has(order) && canHoldPassiveOrderV1(order, quote, quoteHold),
			);
		if (passive) {
			kept.add(passive);
			settledQuotes.push({
				...quote,
				limitPrice: passive.limitPrice,
				sizeUsdc: roundUsdc(passive.limitPrice * quote.shares),
			});
		} else {
			settledQuotes.push(quote);
			intents.push(quote);
		}
	}
	const quotedTokens = new Set(settledQuotes.map((quote) => quote.tokenId));
	const cancels: MarketMakerCancel[] = input.ownOrders
		.filter((order) => !kept.has(order))
		.map((order) => ({
			orderId: order.orderId,
			tokenId: order.tokenId,
			level: order.level,
			reason: quotedTokens.has(order.tokenId) ? "replaced" : reason,
		}));
	cancels.sort(compareCancel);
	return {
		status: intents.length > 0 || cancels.length > 0 ? "ready" : "no_action",
		reason,
		detail,
		quotes: settledQuotes,
		intents,
		cancels,
		diagnostics,
	};
}

function refuse(
	input: MarketMakerInput,
	reason: MarketMakerRefusalReason,
	detail: string,
	diagnostics: MarketMakerDiagnostics = EMPTY_DIAGNOSTICS,
): MarketMakerPlan {
	return settle(input, reason, detail, [], diagnostics);
}

function validOwnOrders(orders: readonly MarketMakerOwnOrder[]): boolean {
	return orders.every(
		(order) =>
			typeof order.orderId === "string" &&
			order.orderId.length > 0 &&
			typeof order.tokenId === "string" &&
			Number.isInteger(order.level) &&
			order.level >= 0 &&
			finitePositive(order.limitPrice) &&
			order.limitPrice < 1 &&
			finitePositive(order.shares) &&
			(order.placedAtMs === undefined || Number.isFinite(order.placedAtMs)) &&
			(order.fairAtPlacement === undefined ||
				order.fairAtPlacement === null ||
				(typeof order.fairAtPlacement === "number" &&
					Number.isFinite(order.fairAtPlacement) &&
					order.fairAtPlacement >= 0 &&
					order.fairAtPlacement <= 1)) &&
			(order.gameStateKeyAtPlacement === undefined ||
				order.gameStateKeyAtPlacement === null ||
				typeof order.gameStateKeyAtPlacement === "string"),
	);
}

function validEquitySizingConfig(es: MarketMakerEquitySizingConfig): boolean {
	return (
		typeof es === "object" &&
		es !== null &&
		finitePositive(es.fractionOfEquity) &&
		es.fractionOfEquity <= 1 &&
		finitePositive(es.maxMarketCapUsd) &&
		finiteNonNegative(es.tailGuardGamma) &&
		finitePositive(es.bookDepthFraction) &&
		es.bookDepthFraction <= 1 &&
		typeof es.maxFloorMultiplier === "number" &&
		Number.isFinite(es.maxFloorMultiplier) &&
		es.maxFloorMultiplier >= 1
	);
}

function validConfig(config: MarketMakerConfig): boolean {
	return (
		finitePositive(config.pairSum) &&
		config.pairSum < 2 &&
		config.levels === 1 &&
		finitePositive(config.sizeShares) &&
		finitePositive(config.maxSpreadCents) &&
		finitePositive(config.inventoryCapShares) &&
		finitePositive(config.marketCapUsd) &&
		typeof config.realizedLegCap === "boolean" &&
		(config.engineVersion === undefined ||
			config.engineVersion === "v0" ||
			config.engineVersion === "v1") &&
		(config.fairWindowMs === undefined ||
			(Number.isInteger(config.fairWindowMs) &&
				config.fairWindowMs >= 0 &&
				config.fairWindowMs <= 5_000)) &&
		(config.latencyOffsetScale === undefined ||
			(finiteNonNegative(config.latencyOffsetScale) &&
				config.latencyOffsetScale <= 5)) &&
		(config.inventorySkewTicks === undefined ||
			(finiteNonNegative(config.inventorySkewTicks) &&
				config.inventorySkewTicks <= 20)) &&
		(config.maxCancelP95Ms === undefined ||
			config.maxCancelP95Ms === null ||
			(Number.isInteger(config.maxCancelP95Ms) && config.maxCancelP95Ms > 0)) &&
		(config.cancelP95Ms === undefined ||
			config.cancelP95Ms === null ||
			(typeof config.cancelP95Ms === "number" &&
				Number.isFinite(config.cancelP95Ms))) &&
		(config.filledLegPauseMs === undefined ||
			(Number.isInteger(config.filledLegPauseMs) &&
				config.filledLegPauseMs >= 0 &&
				config.filledLegPauseMs <= 300_000)) &&
		(config.requoteTicks === undefined ||
			(Number.isInteger(config.requoteTicks) &&
				config.requoteTicks >= 0 &&
				config.requoteTicks <= 10)) &&
		(config.minHalfSpreadCents === undefined ||
			(Number.isInteger(config.minHalfSpreadCents) &&
				config.minHalfSpreadCents >= 1 &&
				config.minHalfSpreadCents <= 20)) &&
		(config.velocityPauseCents === undefined ||
			(Number.isInteger(config.velocityPauseCents) &&
				config.velocityPauseCents >= 1 &&
				config.velocityPauseCents <= 20)) &&
		(config.minFairPrice === undefined ||
			(typeof config.minFairPrice === "number" &&
				Number.isFinite(config.minFairPrice) &&
				config.minFairPrice > 0 &&
				config.minFairPrice < 1)) &&
		(config.maxFairPrice === undefined ||
			(typeof config.maxFairPrice === "number" &&
				Number.isFinite(config.maxFairPrice) &&
				config.maxFairPrice > 0 &&
				config.maxFairPrice < 1)) &&
		(config.minFairPrice === undefined ||
			config.maxFairPrice === undefined ||
			config.minFairPrice < config.maxFairPrice) &&
		(config.maxUnhedgedCostUsd === undefined ||
			finitePositive(config.maxUnhedgedCostUsd)) &&
		(config.maxHedgePairSum === undefined ||
			(finitePositive(config.maxHedgePairSum) && config.maxHedgePairSum < 2)) &&
		(config.residualPairCap === undefined ||
			typeof config.residualPairCap === "boolean") &&
		(config.maxMarketLockedLossUsd === undefined ||
			finitePositive(config.maxMarketLockedLossUsd)) &&
		(config.equitySizing === undefined ||
			validEquitySizingConfig(config.equitySizing))
	);
}

/** A two-sided, uncrossed book top in integer ticks. */
export interface TickTop {
	readonly bid: number;
	readonly ask: number;
}

/**
 * Rules 1 and 2 (version 0): fair for A from its own mid when A's spread is
 * tight, else from 1 − mid of B, rounded up to the tick; bidA one tick under
 * fair; bidB the pair remainder. Null when both spreads are too wide. The
 * planner and the eager stale check (`stale-bids.ts`) share it, so a resting
 * bid is judged by the exact rule that placed it.
 */
export function legBidTicks(
	topA: TickTop,
	topB: TickTop,
	scale: number,
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents">,
): {
	readonly fairATicks: number;
	readonly fairSource: "mid_a" | "complement_b";
	readonly bidTicks: readonly [number, number];
} | null {
	// Mids are kept in half ticks so "round up to the tick" stays exact.
	const withinSpread = (ticks: number) =>
		(ticks * 100) / scale <= config.maxSpreadCents + EPS;
	let fairATicks: number;
	let fairSource: "mid_a" | "complement_b";
	if (withinSpread(topA.ask - topA.bid)) {
		fairATicks = Math.ceil((topA.bid + topA.ask) / 2);
		fairSource = "mid_a";
	} else if (withinSpread(topB.ask - topB.bid)) {
		fairATicks = Math.ceil((2 * scale - topB.bid - topB.ask) / 2);
		fairSource = "complement_b";
	} else {
		return null;
	}
	return {
		fairATicks,
		fairSource,
		bidTicks: [
			fairATicks - 1,
			Math.round(config.pairSum * scale - (fairATicks - 1)),
		],
	};
}

export type PairHeld = readonly [
	{ shares: number; costUsdc: number },
	{ shares: number; costUsdc: number },
];

/**
 * Canonical `v1` Rule 2 offset `h` in cents from measured `cancelP95Ms`.
 * Null when missing, negative, or above `maxCancelP95Ms` (triggers `latency_too_slow`).
 */
export function cancelOffsetCentsV1(
	cancelP95Ms: number | null | undefined,
	maxCancelP95Ms = 30_000,
): 1 | 2 | 4 | null {
	if (!finiteNonNegative(cancelP95Ms) || cancelP95Ms > maxCancelP95Ms) {
		return null;
	}
	if (cancelP95Ms <= 2_000) return 1;
	if (cancelP95Ms <= 12_000) return 2;
	return 4;
}

function minOrderUsdcFor(meta: MarketMakerTokenMetadata): number {
	return Math.max(MARKET_MAKER_VENUE_MIN_ORDER_USDC, meta.minOrderUsdc ?? 0);
}

function floorSharesForPrice(
	meta: MarketMakerTokenMetadata,
	price: number,
): number {
	return Math.max(meta.minOrderShares, minOrderUsdcFor(meta) / price);
}

/**
 * Canonical `v1` Rule 1: 5 s median of mids when `>= 3` spread-passing frames
 * exist in window (deduplicating the current frame if already buffered),
 * else latest mid, using the exact same spread gate & complement B fallback as `v0`.
 * Also returns `[minMidTicks, maxMidTicks]` across the spread-passing window frames.
 */
export function smoothedFairTicks(
	tokenA: Partial<Pick<MarketMakerTokenFacts, "book" | "bookHistory">>,
	tokenB: Partial<Pick<MarketMakerTokenFacts, "book" | "bookHistory">>,
	topA: TickTop,
	topB: TickTop,
	scale: number,
	nowMs: number,
	maxSpreadCents: number,
	fairWindowMs = MARKET_MAKER_BOOK_WINDOW_MS,
): {
	readonly rawFairATicks: number;
	readonly latestMidATicks: number;
	readonly fairSource: "mid_a" | "complement_b";
	readonly minMidTicks: number;
	readonly maxMidTicks: number;
} | null {
	const withinSpread = (ticks: number) =>
		(ticks * 100) / scale <= maxSpreadCents + EPS;
	let fairSource: "mid_a" | "complement_b";
	let history: readonly MarketMakerBookFrame[] | undefined;
	let currentObsMs: number | undefined;
	let latestMidTicks: number;
	if (withinSpread(topA.ask - topA.bid)) {
		fairSource = "mid_a";
		history = tokenA.bookHistory;
		currentObsMs = tokenA.book?.observedAtMs;
		latestMidTicks = (topA.bid + topA.ask) / 2;
	} else if (withinSpread(topB.ask - topB.bid)) {
		fairSource = "complement_b";
		history = tokenB.bookHistory;
		currentObsMs = tokenB.book?.observedAtMs;
		latestMidTicks = (2 * scale - topB.bid - topB.ask) / 2;
	} else {
		return null;
	}
	if (fairWindowMs <= 0) {
		return {
			rawFairATicks: latestMidTicks,
			latestMidATicks: latestMidTicks,
			fairSource,
			minMidTicks: latestMidTicks,
			maxMidTicks: latestMidTicks,
		};
	}
	const mids: number[] = [];
	let currentInHistory = false;
	if (Array.isArray(history)) {
		for (const frame of history) {
			if (
				!Number.isFinite(frame.observedAtMs) ||
				!ageIsFresh(frame.observedAtMs, nowMs, fairWindowMs)
			) {
				continue;
			}
			const bid = toTicks(frame.bestBid, scale);
			const ask = toTicks(frame.bestAsk, scale);
			if (
				bid === null ||
				ask === null ||
				bid < 1 ||
				ask > scale - 1 ||
				bid >= ask ||
				!withinSpread(ask - bid)
			) {
				continue;
			}
			if (currentObsMs !== undefined && frame.observedAtMs === currentObsMs) {
				currentInHistory = true;
			}
			mids.push(
				fairSource === "mid_a" ? (bid + ask) / 2 : (2 * scale - bid - ask) / 2,
			);
		}
	}
	if (!currentInHistory) {
		mids.push(latestMidTicks);
	}
	let minMidTicks = mids[0] as number;
	let maxMidTicks = mids[0] as number;
	for (const value of mids) {
		if (value < minMidTicks) minMidTicks = value;
		if (value > maxMidTicks) maxMidTicks = value;
	}
	if (mids.length < 3) {
		return {
			rawFairATicks: latestMidTicks,
			latestMidATicks: latestMidTicks,
			fairSource,
			minMidTicks,
			maxMidTicks,
		};
	}
	mids.sort((a, b) => a - b);
	const mid = Math.floor(mids.length / 2);
	const rawFairATicks =
		mids.length % 2 === 1
			? (mids[mid] as number)
			: ((mids[mid - 1] as number) + (mids[mid] as number)) / 2;
	return {
		rawFairATicks,
		latestMidATicks: latestMidTicks,
		fairSource,
		minMidTicks,
		maxMidTicks,
	};
}

/**
 * Asymmetric instant-book fair bound per leg (`min(smoothedFair, latestMid)`):
 * upward noise spikes stay anchored to the smoothed median, while downward
 * drops tighten both placement and Rule 7 cancel checks immediately.
 */
export function asymmetricCancelFairTicks(
	smoothed: Pick<
		NonNullable<ReturnType<typeof smoothedFairTicks>>,
		"rawFairATicks" | "latestMidATicks"
	>,
	scale: number,
): readonly [number, number] {
	return [
		Math.min(smoothed.rawFairATicks, smoothed.latestMidATicks),
		Math.min(scale - smoothed.rawFairATicks, scale - smoothed.latestMidATicks),
	];
}

/** Shared `v1` Rule 6/7 staleness check used by both `planTwoSidedQuotes` and `staleOwnedBids`. */
export function isV1BidStale(
	effectiveFair: number,
	limitPrice: number,
	orderTicks: number,
	bestAskTicks: number,
	scale: number,
): boolean {
	return (
		effectiveFair - limitPrice < 1 / scale - EPS || bestAskTicks <= orderTicks
	);
}

function applyInventorySkew(
	baseBids: readonly [number, number],
	unmatchedShares: readonly [number, number],
	capDenom: number,
	rawFairTicks: readonly [number, number],
	pairSum: number,
	scale: number,
	inventorySkewTicks: number,
	strictInventoryCap: boolean,
): [number, number] {
	const skewedBids: [number, number] = [baseBids[0], baseBids[1]];
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > EPS ? 0 : unmatchedShares[1] > EPS ? 1 : null;
	if (heavyIdx === null || !(capDenom > EPS) || !(inventorySkewTicks > 0)) {
		return skewedBids;
	}
	const lightIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
	const skewTicks = Math.round(
		(inventorySkewTicks * unmatchedShares[heavyIdx]) / capDenom,
	);
	if (skewTicks <= 0) return skewedBids;
	const heavyBid = baseBids[heavyIdx] - skewTicks;
	const maxLightTicks = Math.floor(rawFairTicks[lightIdx] - 1 + TICK_EPS);
	const pairSumTicks = Math.floor(pairSum * scale + TICK_EPS);
	const heavyWithheld =
		strictInventoryCap && unmatchedShares[heavyIdx] >= capDenom - EPS;
	const lightBounds = [baseBids[lightIdx] + skewTicks, maxLightTicks];
	if (!heavyWithheld) {
		lightBounds.push(pairSumTicks - heavyBid);
	}
	skewedBids[heavyIdx] = heavyBid;
	skewedBids[lightIdx] = Math.min(...lightBounds);
	return skewedBids;
}

function pricePairBidsOffsetFromFair(
	tokens: readonly [
		Pick<MarketMakerTokenFacts, "tokenId"> &
			Partial<Pick<MarketMakerTokenFacts, "book" | "bookHistory" | "metadata">>,
		Pick<MarketMakerTokenFacts, "tokenId"> &
			Partial<Pick<MarketMakerTokenFacts, "book" | "bookHistory" | "metadata">>,
	],
	topA: TickTop,
	topB: TickTop,
	scale: number,
	held: PairHeld,
	unmatchedShares: readonly [number, number],
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents"> &
		Partial<Omit<MarketMakerConfig, "pairSum" | "maxSpreadCents">>,
	effective: MarketMakerEffectiveParams,
	nowMs?: number,
): PairPricingResult | null {
	let rawHCents = 0;
	if (effective.maxCancelP95Ms !== null) {
		const mapped = cancelOffsetCentsV1(
			config.cancelP95Ms,
			effective.maxCancelP95Ms,
		);
		if (mapped === null) return null;
		rawHCents = mapped;
	}
	const hCents = Math.max(
		rawHCents * effective.latencyOffsetScale,
		effective.minHalfSpreadCents,
	);
	const fallbackNowMs = Math.max(
		tokens[0].book?.observedAtMs ?? 0,
		tokens[1].book?.observedAtMs ?? 0,
	);
	const smoothed = smoothedFairTicks(
		tokens[0],
		tokens[1],
		topA,
		topB,
		scale,
		nowMs ?? fallbackNowMs,
		config.maxSpreadCents,
		effective.fairWindowMs,
	);
	if (smoothed === null) return null;
	const hTicks = Math.max(1, (hCents / 100) * scale);
	const effectiveFairTicks: readonly [number, number] =
		effective.asymmetricCancel
			? asymmetricCancelFairTicks(smoothed, scale)
			: [smoothed.rawFairATicks, scale - smoothed.rawFairATicks];
	const baseBids: readonly [number, number] = [
		Math.floor(effectiveFairTicks[0] - hTicks + TICK_EPS),
		Math.floor(effectiveFairTicks[1] - hTicks + TICK_EPS),
	];
	const capDenom =
		config.inventoryCapShares ?? DEFAULT_MARKET_MAKER_CONFIG.inventoryCapShares;
	const bidTicks = applyInventorySkew(
		baseBids,
		unmatchedShares,
		capDenom,
		effectiveFairTicks,
		config.pairSum,
		scale,
		effective.inventorySkewTicks,
		effective.strictInventoryCap,
	);
	let hedgeCapTicks: number | null = null;
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > EPS ? 0 : unmatchedShares[1] > EPS ? 1 : null;
	if (
		config.maxHedgePairSum !== undefined &&
		heavyIdx !== null &&
		held[heavyIdx].shares > EPS
	) {
		const lightIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
		const averageCap =
			config.maxHedgePairSum - held[heavyIdx].costUsdc / held[heavyIdx].shares;
		const residualCap =
			(config.maxHedgePairSum * held[heavyIdx].shares -
				held[heavyIdx].costUsdc -
				held[lightIdx].costUsdc) /
			unmatchedShares[heavyIdx];
		const capPrice = effective.residualPairCap
			? Math.min(averageCap, residualCap)
			: averageCap;
		hedgeCapTicks = Math.floor(capPrice * scale + TICK_EPS);
		bidTicks[lightIdx] = Math.min(bidTicks[lightIdx], hedgeCapTicks);
	}
	const bothActive = effective.strictInventoryCap
		? unmatchedShares[0] < capDenom - EPS && unmatchedShares[1] < capDenom - EPS
		: true;
	return {
		fairATicks: smoothed.rawFairATicks,
		effectiveFairTicks,
		fairSource: smoothed.fairSource,
		midRangeTicks: smoothed.maxMidTicks - smoothed.minMidTicks,
		held,
		unmatchedShares,
		capDenom,
		capTicks: [null, null],
		hedgeCapTicks,
		cappedExceedsPairSum:
			bothActive && (bidTicks[0] + bidTicks[1]) / scale > config.pairSum + EPS,
		bidTicks,
	};
}

function pricePairBidsPairComplement(
	topA: TickTop,
	topB: TickTop,
	scale: number,
	held: PairHeld,
	unmatchedShares: readonly [number, number],
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents">,
	applyRealizedLegCap: boolean,
): PairPricingResult | null {
	const legs = legBidTicks(topA, topB, scale, config);
	if (legs === null) return null;
	const capTicks: readonly (number | null)[] = ([0, 1] as const).map(
		(index) => {
			const heavyIdxForCap: 0 | 1 = index === 0 ? 1 : 0;
			const heavy = held[heavyIdxForCap];
			const light = held[index];
			const unmatched = unmatchedShares[heavyIdxForCap];
			if (!applyRealizedLegCap || !(unmatched > EPS)) return null;
			const averageCap = config.pairSum - heavy.costUsdc / heavy.shares;
			const budgetCap =
				(config.pairSum * heavy.shares - heavy.costUsdc - light.costUsdc) /
				unmatched;
			return Math.floor(Math.min(averageCap, budgetCap) * scale + TICK_EPS);
		},
	);
	const cappedBids: readonly [number, number] = [
		capTicks[0] === null || capTicks[0] === undefined
			? legs.bidTicks[0]
			: Math.min(legs.bidTicks[0], capTicks[0]),
		capTicks[1] === null || capTicks[1] === undefined
			? legs.bidTicks[1]
			: Math.min(legs.bidTicks[1], capTicks[1]),
	];
	return {
		fairATicks: legs.fairATicks,
		effectiveFairTicks: [legs.fairATicks, scale - legs.fairATicks],
		fairSource: legs.fairSource,
		midRangeTicks: null,
		held,
		unmatchedShares,
		capDenom: null,
		capTicks,
		hedgeCapTicks: null,
		cappedExceedsPairSum:
			(cappedBids[0] + cappedBids[1]) / scale > config.pairSum + EPS,
		bidTicks: cappedBids,
	};
}

type PairPricingResult = {
	readonly fairATicks: number;
	readonly effectiveFairTicks: readonly [number, number];
	readonly fairSource: "mid_a" | "complement_b";
	readonly midRangeTicks: number | null;
	readonly held: PairHeld;
	readonly unmatchedShares: readonly [number, number];
	readonly capDenom: number | null;
	readonly capTicks: readonly (number | null)[];
	readonly hedgeCapTicks: number | null;
	readonly cappedExceedsPairSum: boolean;
	readonly bidTicks: readonly [number, number];
};

/**
 * Pure leg bid pricing shared by `planTwoSidedQuotes` and `v0` `staleOwnedBids`.
 * - `"pair_complement"` (`"v0"`): `legBidTicks` + optional `realizedLegCap`.
 * - `"offset_from_fair"` (`"v1"` / promoted `"v0.0x"`): smoothed fair, latency
 *   offset `h`, linear skew, optional `maxHedgePairSum` + `residualPairCap`,
 *   and `capTicks = [null, null]`.
 */
export function pricePairBids(
	tokens: readonly [
		Pick<MarketMakerTokenFacts, "tokenId"> &
			Partial<Pick<MarketMakerTokenFacts, "book" | "bookHistory" | "metadata">>,
		Pick<MarketMakerTokenFacts, "tokenId"> &
			Partial<Pick<MarketMakerTokenFacts, "book" | "bookHistory" | "metadata">>,
	],
	topA: TickTop,
	topB: TickTop,
	scale: number,
	account: MarketMakerAccountFacts | null | undefined,
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents"> &
		Partial<Omit<MarketMakerConfig, "pairSum" | "maxSpreadCents">>,
	nowMs?: number,
): PairPricingResult | null {
	const sumHoldings = (tokenId: string) => {
		const rows = (account?.holdings ?? []).filter(
			(holding) =>
				holding.tokenId === tokenId &&
				finiteNonNegative(holding.shares) &&
				finiteNonNegative(holding.costUsdc),
		);
		return {
			shares: rows.reduce((sum, holding) => sum + holding.shares, 0),
			costUsdc: rows.reduce((sum, holding) => sum + holding.costUsdc, 0),
		};
	};
	const held: PairHeld = [
		sumHoldings(tokens[0].tokenId),
		sumHoldings(tokens[1].tokenId),
	];
	const unmatchedShares: readonly [number, number] = [
		Math.max(0, held[0].shares - held[1].shares),
		Math.max(0, held[1].shares - held[0].shares),
	];
	const effective = resolveEffectiveMarketMakerParams(config);
	if (effective.quoteStyle === "offset_from_fair") {
		return pricePairBidsOffsetFromFair(
			tokens,
			topA,
			topB,
			scale,
			held,
			unmatchedShares,
			config,
			effective,
			nowMs,
		);
	}
	return pricePairBidsPairComplement(
		topA,
		topB,
		scale,
		held,
		unmatchedShares,
		config,
		effective.applyRealizedLegCap,
	);
}

type RiskContext = {
	readonly heavyTokenId: string | null;
	readonly lightTokenId: string | null;
	readonly heldUnhedgedCostUsd: number;
	readonly hedgeCapTicks: number | null;
	readonly scale: number;
};

function marketCapCeilingForQuotes(
	quotes: readonly MarketMakerQuote[],
	marketCapUsd: number,
	riskCtx: RiskContext | null,
	hedgeExemptMarketCap: boolean,
): number {
	const hedgingOnly =
		hedgeExemptMarketCap &&
		riskCtx !== null &&
		riskCtx.lightTokenId !== null &&
		quotes.length > 0 &&
		quotes.every((quote) => quote.tokenId === riskCtx.lightTokenId);
	return hedgingOnly ? 2 * marketCapUsd : marketCapUsd;
}

function settledViolatesCaps(
	settledQuotes: readonly MarketMakerQuote[],
	config: MarketMakerConfig,
	heldCostUsdc: number,
	riskCtx: RiskContext,
	hedgeExemptMarketCap: boolean,
): boolean {
	if (
		settledQuotes.length === 2 &&
		(settledQuotes[0] as MarketMakerQuote).limitPrice +
			(settledQuotes[1] as MarketMakerQuote).limitPrice >
			config.pairSum + EPS
	) {
		return true;
	}
	const settledCostUsdc = roundUsdc(
		settledQuotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
	);
	if (
		settledCostUsdc + heldCostUsdc >
		marketCapCeilingForQuotes(
			settledQuotes,
			config.marketCapUsd,
			riskCtx,
			hedgeExemptMarketCap,
		) +
			EPS
	) {
		return true;
	}
	if (
		config.maxUnhedgedCostUsd !== undefined &&
		settledQuotes.some(
			(quote) =>
				!(
					riskCtx.lightTokenId !== null &&
					quote.tokenId === riskCtx.lightTokenId
				) &&
				riskCtx.heldUnhedgedCostUsd + quote.sizeUsdc >
					(config.maxUnhedgedCostUsd as number) + EPS,
		)
	) {
		return true;
	}
	if (
		riskCtx.hedgeCapTicks !== null &&
		riskCtx.lightTokenId !== null &&
		settledQuotes.some((quote) => {
			if (quote.tokenId !== riskCtx.lightTokenId) return false;
			const ticks = toTicks(quote.limitPrice, riskCtx.scale);
			return ticks === null || ticks > (riskCtx.hedgeCapTicks as number);
		})
	) {
		return true;
	}
	return false;
}

interface ActiveQuoteSide {
	readonly token: MarketMakerTokenFacts;
	readonly meta: MarketMakerTokenMetadata;
	readonly top: { readonly bid: number; readonly ask: number };
	readonly bidTicks: number;
}

function resolveCommonSize(
	sides: readonly ActiveQuoteSide[],
	scale: number,
	config: MarketMakerConfig,
	account: MarketMakerAccountFacts,
	effectiveFairATicks: number,
):
	| { readonly ok: true; readonly size: number }
	| {
			readonly ok: false;
			readonly reason: MarketMakerRefusalReason;
			readonly detail: string;
	  } {
	const venueFloorShares = Math.ceil(
		Math.max(
			...sides.map((side) =>
				floorSharesForPrice(side.meta, fromTicks(side.bidTicks, scale)),
			),
		) - EPS,
	);
	let size: number;
	if (config.equitySizing !== undefined && account.equityUsd !== undefined) {
		if (
			sides.length === 0 ||
			sides.some((side) => !finitePositive(side.token.book?.bestBidShares))
		) {
			return {
				ok: false,
				reason: "below_floor",
				detail: "missing_book_depth",
			};
		}
		const es = config.equitySizing;
		const budget = Math.min(
			account.equityUsd * es.fractionOfEquity,
			es.maxMarketCapUsd,
			config.marketCapUsd,
		);
		const effFairA = effectiveFairATicks / scale;
		const attenuation =
			Math.max(0, 4 * effFairA * (1 - effFairA)) ** es.tailGuardGamma;
		const pairBidCost = sides.reduce(
			(sum, side) => sum + fromTicks(side.bidTicks, scale),
			0,
		);
		const rawTarget = (budget / pairBidCost) * attenuation;
		const minBestBidShares = Math.min(
			...sides.map((side) => side.token.book?.bestBidShares as number),
		);
		const targetShares = Math.floor(
			Math.min(rawTarget, es.bookDepthFraction * minBestBidShares) + EPS,
		);
		if (
			targetShares <= 0 ||
			venueFloorShares > es.maxFloorMultiplier * targetShares + EPS
		) {
			return {
				ok: false,
				reason: "below_floor",
				detail: "min_size_exceeds_budget",
			};
		}
		size = Math.max(targetShares, venueFloorShares);
	} else {
		size = Math.ceil(Math.max(config.sizeShares, venueFloorShares) - EPS);
	}
	for (const side of sides) {
		const price = fromTicks(side.bidTicks, scale);
		if (size < side.meta.minOrderShares - EPS) {
			return { ok: false, reason: "below_floor", detail: "min_order_shares" };
		}
		if (size * price < minOrderUsdcFor(side.meta) - EPS) {
			return { ok: false, reason: "below_floor", detail: "min_order_usdc" };
		}
	}
	return { ok: true, size };
}

/** Pure `poly.market-maker.two-sided` planner (`v0` / `v1`). The runtime supplies `nowMs` and every fact. */
export function planTwoSidedQuotes(
	input: MarketMakerInput,
	config: MarketMakerConfig,
): MarketMakerPlan {
	if (!validConfig(config)) return blocked("invalid_input", "config");
	if (
		!Number.isFinite(input.nowMs) ||
		typeof input.conditionId !== "string" ||
		input.conditionId.length === 0 ||
		!Array.isArray(input.tokens) ||
		input.tokens.length !== 2 ||
		!Array.isArray(input.ownOrders) ||
		!validOwnOrders(input.ownOrders)
	) {
		return blocked("invalid_input", "shape");
	}
	const tokenA = input.tokens[0] as MarketMakerTokenFacts;
	const tokenB = input.tokens[1] as MarketMakerTokenFacts;
	if (!tokenA.tokenId || !tokenB.tokenId || tokenA.tokenId === tokenB.tokenId) {
		return blocked("invalid_input", "token_identity");
	}
	const nowMs = input.nowMs;
	const metadataFresh = (token: MarketMakerTokenFacts) =>
		token.metadata !== null &&
		ageIsFresh(
			token.metadata.observedAtMs,
			nowMs,
			MARKET_MAKER_STALE_AFTER_MS.metadata,
		);
	const gameFresh =
		input.game !== null &&
		ageIsFresh(
			input.game.observedAtMs,
			nowMs,
			MARKET_MAKER_STALE_AFTER_MS.game,
		);

	// LIVE_GAMES_ONLY — a fresh "over" observation is a safety fact: cancel
	// every owned order even when another fact is missing or stale.
	if (
		gameFresh &&
		(input.game?.ended === true || input.game?.lifecyclePhase === "terminal")
	) {
		return refuse(input, "game_over", "game_ended");
	}
	for (const token of input.tokens) {
		if (metadataFresh(token) && token.metadata?.acceptingOrders === false) {
			return refuse(input, "game_over", "not_accepting_orders");
		}
	}

	if (input.game === null) return blocked("missing_facts", "game_state");
	if (!gameFresh) return blocked("stale_facts", "game_state");
	const startedAtMs = input.game.startedAtMs;
	if (startedAtMs === null || !Number.isFinite(startedAtMs)) {
		return refuse(input, "pre_game", "start_unknown");
	}
	const period = input.game.period?.trim().toUpperCase() ?? null;
	if (period !== null && MARKET_MAKER_NOT_STARTED_PERIODS.has(period)) {
		return refuse(input, "pre_game", "period_not_started");
	}
	if (
		startedAtMs > nowMs &&
		!isMarketMakerEarlyLive(
			period,
			input.game.endedConfirmed === true,
			input.game.lifecyclePhase,
		)
	) {
		return refuse(input, "pre_game", "not_started");
	}

	for (const token of input.tokens) {
		if (token.metadata === null) return blocked("missing_facts", "metadata");
		if (!metadataFresh(token)) return blocked("stale_facts", "metadata");
	}
	const metaA = tokenA.metadata as MarketMakerTokenMetadata;
	const metaB = tokenB.metadata as MarketMakerTokenMetadata;
	const scale = tickScale(metaA.tickSize);
	if (scale === null || tickScale(metaB.tickSize) !== scale) {
		return blocked("invalid_input", "tick_size");
	}
	if (
		!finitePositive(metaA.minOrderShares) ||
		!finitePositive(metaB.minOrderShares)
	) {
		return blocked("invalid_input", "min_order_shares");
	}

	for (const token of input.tokens) {
		if (token.book === null) return blocked("missing_facts", "book");
		if (
			!ageIsFresh(
				token.book.observedAtMs,
				nowMs,
				MARKET_MAKER_STALE_AFTER_MS.book,
			)
		) {
			return blocked("stale_facts", "book");
		}
	}

	if (input.account === null) return blocked("missing_facts", "account");
	if (
		!ageIsFresh(
			input.account.observedAtMs,
			nowMs,
			MARKET_MAKER_STALE_AFTER_MS.account,
		)
	) {
		return blocked("stale_facts", "account");
	}
	if (
		!input.account.holdings.every(
			(holding) =>
				finiteNonNegative(holding.shares) &&
				finiteNonNegative(holding.costUsdc),
		)
	) {
		return blocked("invalid_input", "holdings");
	}
	if (
		input.account.equityUsd !== undefined &&
		!finitePositive(input.account.equityUsd)
	) {
		return blocked("invalid_input", "account_equity");
	}

	// Integer ticks of each top; an empty side blocks, a crossed top blocks.
	const tops: { bid: number; ask: number }[] = [];
	for (const token of input.tokens) {
		const book = token.book as MarketMakerBookTop;
		if (book.bestBid === null || book.bestAsk === null) {
			return blocked("one_sided_book", token.tokenId);
		}
		const bid = toTicks(book.bestBid, scale);
		const ask = toTicks(book.bestAsk, scale);
		if (bid === null || ask === null || bid < 1 || ask > scale - 1) {
			return blocked("invalid_input", "book_price");
		}
		if (bid >= ask) return blocked("crossed_book", token.tokenId);
		tops.push({ bid, ask });
	}
	const [topA, topB] = tops as [
		{ bid: number; ask: number },
		{ bid: number; ask: number },
	];

	if (input.account.foreignExposure.length > 0) {
		return refuse(input, "other_algorithm_position", "foreign_exposure");
	}

	const effective = resolveEffectiveMarketMakerParams(config);
	if (
		effective.quoteStyle === "offset_from_fair" &&
		effective.maxCancelP95Ms !== null &&
		cancelOffsetCentsV1(config.cancelP95Ms, effective.maxCancelP95Ms) === null
	) {
		return refuse(
			input,
			"latency_too_slow",
			config.cancelP95Ms === undefined || config.cancelP95Ms === null
				? "missing_cancel_p95"
				: effective.maxCancelP95Ms === 30_000
					? "cancel_p95_above_30s"
					: "cancel_p95_above_max",
		);
	}

	const spreadTicks = [topA.ask - topA.bid, topB.ask - topB.bid];
	const pricedLegs = pricePairBids(
		[tokenA, tokenB],
		topA,
		topB,
		scale,
		input.account,
		config,
		nowMs,
	);
	if (pricedLegs === null) {
		return refuse(input, "spread_too_wide", "both_spreads", {
			...EMPTY_DIAGNOSTICS,
			spreadTicks,
		});
	}
	const {
		fairATicks,
		fairSource,
		unmatchedShares,
		capDenom,
		capTicks,
		cappedExceedsPairSum,
	} = pricedLegs;
	const [bidATicks, bidBTicks] = pricedLegs.bidTicks;
	const priced: MarketMakerDiagnostics = {
		...EMPTY_DIAGNOSTICS,
		fairSource,
		fairA: fromTicksFlexible(fairATicks, scale),
		spreadTicks,
		bidA: fromTicks(bidATicks, scale),
		bidB: fromTicks(bidBTicks, scale),
		realizedLegCaps: capTicks.map((ticks) =>
			ticks === null ? null : fromTicks(ticks, scale),
		),
	};
	const heldCostUsdc = roundUsdc(
		pricedLegs.held[0].costUsdc + pricedLegs.held[1].costUsdc,
	);
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > EPS ? 0 : unmatchedShares[1] > EPS ? 1 : null;

	if (config.maxMarketLockedLossUsd !== undefined) {
		const matchedShares = Math.min(
			pricedLegs.held[0].shares,
			pricedLegs.held[1].shares,
		);
		const lockedLossUsd =
			matchedShares > EPS
				? matchedShares *
					Math.max(
						0,
						pricedLegs.held[0].costUsdc / pricedLegs.held[0].shares +
							pricedLegs.held[1].costUsdc / pricedLegs.held[1].shares -
							1,
					)
				: 0;
		const effectiveFairHeavy =
			heavyIdx !== null ? pricedLegs.effectiveFairTicks[heavyIdx] / scale : 0;
		const unmatchedLossUsd =
			heavyIdx !== null && pricedLegs.held[heavyIdx].shares > EPS
				? unmatchedShares[heavyIdx] *
					Math.max(
						0,
						pricedLegs.held[heavyIdx].costUsdc /
							pricedLegs.held[heavyIdx].shares -
							effectiveFairHeavy,
					)
				: 0;
		if (
			lockedLossUsd + unmatchedLossUsd >=
			config.maxMarketLockedLossUsd - EPS
		) {
			return refuse(input, "market_loss_limit", "market_loss_limit", priced);
		}
	}

	if (
		effective.quoteStyle === "offset_from_fair" &&
		config.velocityPauseCents !== undefined &&
		pricedLegs.midRangeTicks !== null &&
		pricedLegs.midRangeTicks / scale >= config.velocityPauseCents / 100 - EPS
	) {
		return refuse(input, "price_velocity_pause", "book_mid_swing", priced);
	}
	const fairA = fromTicksFlexible(fairATicks, scale);
	if (
		effective.quoteStyle === "offset_from_fair" &&
		((config.minFairPrice !== undefined && fairA < config.minFairPrice - EPS) ||
			(config.maxFairPrice !== undefined && fairA > config.maxFairPrice + EPS))
	) {
		return refuse(input, "extreme_odds", "fair_outside_band", priced);
	}
	const allSides: readonly [ActiveQuoteSide, ActiveQuoteSide] = [
		{ token: tokenA, meta: metaA, top: topA, bidTicks: bidATicks },
		{ token: tokenB, meta: metaB, top: topB, bidTicks: bidBTicks },
	];

	let activeSides: readonly ActiveQuoteSide[];
	let withheldTokenId: string | null = null;
	let size: number;
	let inventoryCap: number;

	if (effective.strictInventoryCap) {
		inventoryCap = capDenom ?? config.inventoryCapShares;
		activeSides = allSides.filter((side, index) => {
			const over = (unmatchedShares[index] ?? 0) >= inventoryCap - EPS;
			if (over) withheldTokenId = side.token.tokenId;
			return !over;
		});
		if (
			cappedExceedsPairSum ||
			activeSides.some((side) => side.bidTicks < 1 || side.bidTicks > scale - 1)
		) {
			return refuse(input, "pair_too_dear", "pair_sum", priced);
		}
		if (activeSides.some((side) => side.bidTicks >= side.top.ask)) {
			return refuse(input, "would_cross", "bid_at_or_above_ask", priced);
		}
		const sized = resolveCommonSize(
			activeSides,
			scale,
			config,
			input.account,
			pricedLegs.effectiveFairTicks[0],
		);
		if (!sized.ok) {
			return refuse(input, sized.reason, sized.detail, priced);
		}
		size = sized.size;
		if (size > inventoryCap + EPS) {
			return refuse(input, "below_floor", "inventory_cap_floor", priced);
		}
	} else {
		if (capTicks.some((ticks) => ticks !== null && ticks < 1)) {
			return refuse(input, "pair_too_dear", "realized_leg_cap", priced);
		}
		if (
			cappedExceedsPairSum ||
			bidATicks < 1 ||
			bidBTicks < 1 ||
			bidATicks > scale - 1 ||
			bidBTicks > scale - 1
		) {
			return refuse(input, "pair_too_dear", "pair_sum", priced);
		}
		// Rule 3 — safety backstop if either bid still meets or crosses its ask.
		if (bidATicks >= topA.ask || bidBTicks >= topB.ask) {
			return refuse(input, "would_cross", "bid_at_or_above_ask", priced);
		}
		const sized = resolveCommonSize(
			allSides,
			scale,
			config,
			input.account,
			pricedLegs.effectiveFairTicks[0],
		);
		if (!sized.ok) {
			return refuse(input, sized.reason, sized.detail, priced);
		}
		size = sized.size;
		// Rule 5 — inventory cap on unmatched held shares.
		inventoryCap = Math.max(config.inventoryCapShares, 2 * size);
		activeSides = allSides.filter((side, index) => {
			const over = (unmatchedShares[index] ?? 0) > inventoryCap + EPS;
			if (over) withheldTokenId = side.token.tokenId;
			return !over;
		});
	}

	const pauseMs = effective.filledLegPauseMs;
	const fillStamps = input.account.lastFillAtByToken ?? {};
	const pausedTokenIds = new Set<string>();
	let latestFillAtMs = Number.NEGATIVE_INFINITY;
	if (pauseMs > 0 || effective.requoteTicks > 0) {
		for (const ts of Object.values(fillStamps)) {
			if (
				typeof ts === "number" &&
				Number.isFinite(ts) &&
				ts > latestFillAtMs
			) {
				latestFillAtMs = ts;
			}
		}
	}
	if (pauseMs > 0) {
		for (const side of activeSides) {
			const lastFillAt = fillStamps[side.token.tokenId];
			if (
				typeof lastFillAt === "number" &&
				Number.isFinite(lastFillAt) &&
				nowMs - lastFillAt >= -FUTURE_SKEW_MS &&
				nowMs - lastFillAt < pauseMs
			) {
				pausedTokenIds.add(side.token.tokenId);
			}
		}
	}
	const quotedSides = activeSides.filter(
		(side) => !pausedTokenIds.has(side.token.tokenId),
	);
	let quotes: MarketMakerQuote[] = quotedSides.map((side) => {
		const limitPrice = fromTicks(side.bidTicks, scale);
		return {
			tokenId: side.token.tokenId,
			outcome: side.token.outcome,
			level: 0,
			limitPrice,
			shares: size,
			sizeUsdc: roundUsdc(limitPrice * size),
		};
	});
	const heavyTokenId =
		heavyIdx === null ? null : allSides[heavyIdx].token.tokenId;
	const lightTokenId =
		heavyIdx === null ? null : allSides[heavyIdx === 0 ? 1 : 0].token.tokenId;
	const heldUnhedgedCostUsd =
		heavyIdx !== null && pricedLegs.held[heavyIdx].shares > EPS
			? roundUsdc(
					unmatchedShares[heavyIdx] *
						(pricedLegs.held[heavyIdx].costUsdc /
							pricedLegs.held[heavyIdx].shares),
				)
			: 0;
	const riskCtx: RiskContext | null =
		effective.quoteStyle === "offset_from_fair" || effective.requoteTicks > 0
			? {
					heavyTokenId,
					lightTokenId,
					heldUnhedgedCostUsd,
					hedgeCapTicks: pricedLegs.hedgeCapTicks,
					scale,
				}
			: null;
	let riskWithheldTokenId: string | null = null;
	let riskDetail: string | null = null;
	if (config.maxUnhedgedCostUsd !== undefined && quotes.length > 0) {
		const filtered = quotes.filter((quote) => {
			if (lightTokenId !== null && quote.tokenId === lightTokenId) {
				return true;
			}
			const overUnhedged =
				heldUnhedgedCostUsd + quote.sizeUsdc >
				(config.maxUnhedgedCostUsd as number) + EPS;
			if (overUnhedged) {
				riskWithheldTokenId = quote.tokenId;
				riskDetail = "max_unhedged_cost";
			}
			return !overUnhedged;
		});
		if (filtered.length === 0) {
			return refuse(input, "market_cap", "max_unhedged_cost", {
				...priced,
				unmatchedShares,
				plannedCostUsdc: 0,
				heldCostUsdc,
				withheldTokenId: withheldTokenId ?? riskWithheldTokenId,
				sizeShares: size,
				inventoryCapShares: inventoryCap,
			});
		}
		quotes = filtered;
	}
	let plannedCostUsdc = roundUsdc(
		quotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
	);
	let diagnostics: MarketMakerDiagnostics = {
		...priced,
		unmatchedShares,
		plannedCostUsdc,
		heldCostUsdc,
		withheldTokenId: withheldTokenId ?? riskWithheldTokenId,
		sizeShares: size,
		inventoryCapShares: inventoryCap,
	};

	// Rule 4/5 (cap) — hedging-exempt cap lifts light-leg hedging quotes up to 2*marketCapUsd; otherwise strict 1*marketCapUsd.
	if (!effective.hedgeExemptMarketCap) {
		if (plannedCostUsdc + heldCostUsdc > config.marketCapUsd + EPS) {
			return refuse(input, "market_cap", "planned_plus_held", diagnostics);
		}
	} else if (plannedCostUsdc + heldCostUsdc > config.marketCapUsd + EPS) {
		if (heavyIdx === null) {
			return refuse(input, "market_cap", "planned_plus_held", diagnostics);
		}
		if (
			heavyTokenId !== null &&
			quotes.some((quote) => quote.tokenId === heavyTokenId)
		) {
			quotes = quotes.filter((quote) => quote.tokenId !== heavyTokenId);
			riskWithheldTokenId = heavyTokenId;
			riskDetail = "market_cap_hedge_only";
		}
		plannedCostUsdc = roundUsdc(
			quotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
		);
		diagnostics = {
			...diagnostics,
			plannedCostUsdc,
			withheldTokenId: withheldTokenId ?? riskWithheldTokenId,
		};
		if (quotes.length === 0) {
			return refuse(
				input,
				"market_cap",
				riskDetail ?? "planned_plus_held",
				diagnostics,
			);
		}
		if (plannedCostUsdc + heldCostUsdc > 2 * config.marketCapUsd + EPS) {
			return refuse(input, "market_cap", "planned_plus_held", diagnostics);
		}
	}

	const anyWithheld = withheldTokenId !== null || riskWithheldTokenId !== null;
	const quoteReason: MarketMakerQuoteReason = anyWithheld
		? "inventory_cap"
		: pausedTokenIds.size > 0
			? "filled_leg_pause"
			: "quoted";
	const quoteDetail =
		withheldTokenId !== null
			? "unmatched_shares"
			: riskDetail !== null
				? riskDetail
				: pausedTokenIds.size > 0
					? "recent_fill"
					: null;

	const quoteHold: QuoteHoldContextV1 | undefined =
		effective.requoteTicks > 0
			? {
					requoteTicks: effective.requoteTicks,
					scale,
					rawFairByToken: new Map<string, number>([
						[tokenA.tokenId, fromTicksFlexible(fairATicks, scale)],
						[tokenB.tokenId, fromTicksFlexible(scale - fairATicks, scale)],
					]),
					effectiveFairByToken: new Map<string, number>([
						[tokenA.tokenId, pricedLegs.effectiveFairTicks[0] / scale],
						[tokenB.tokenId, pricedLegs.effectiveFairTicks[1] / scale],
					]),
					metaByToken: new Map<string, MarketMakerTokenMetadata>([
						[tokenA.tokenId, metaA],
						[tokenB.tokenId, metaB],
					]),
					topsByToken: new Map<string, TickTop>([
						[tokenA.tokenId, topA],
						[tokenB.tokenId, topB],
					]),
					currentGameStateKey: marketMakerGameStateKey(input.game),
					latestFillAtMs,
				}
			: undefined;

	let settled = settle(
		input,
		quoteReason,
		quoteDetail,
		quotes,
		diagnostics,
		quoteHold,
	);
	if (
		quoteHold !== undefined &&
		riskCtx !== null &&
		settledViolatesCaps(
			settled.quotes,
			config,
			heldCostUsdc,
			riskCtx,
			effective.hedgeExemptMarketCap,
		)
	) {
		settled = settle(input, quoteReason, quoteDetail, quotes, diagnostics);
	}
	const finalPlannedCostUsdc = roundUsdc(
		settled.quotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
	);
	const finalDiagnostics: MarketMakerDiagnostics = {
		...diagnostics,
		plannedCostUsdc: finalPlannedCostUsdc,
	};
	const finalCapCeiling = marketCapCeilingForQuotes(
		settled.quotes,
		config.marketCapUsd,
		riskCtx,
		effective.hedgeExemptMarketCap,
	);
	if (finalPlannedCostUsdc + heldCostUsdc > finalCapCeiling + EPS) {
		return refuse(input, "market_cap", "planned_plus_held", finalDiagnostics);
	}
	return {
		...settled,
		diagnostics: finalDiagnostics,
	};
}
