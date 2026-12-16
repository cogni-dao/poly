// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker/plan`
 * Purpose: Pure `poly.market-maker.two-sided` planner (`engineVersion`:
 *   `"v0"` default = RN1's floor rule + optional realized-leg cap;
 *   `"v1"` = 5 s smoothed fair, cancel-latency offset `h`, linear inventory
 *   skew on net shares, zero sunk cost, 30 s filled-leg pause, and
 *   `requoteTicks` quote-hold; `"v2"` = `"v1"` + unmatched-VWAP realized-leg
 *   cap across a configurable multi-level ladder `0..levels-1`), emitting post-only BUY quotes or one bounded refusal.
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

/** Soccer periods of live play; kept in `planner/` so purity holds. */
export const MARKET_MAKER_SOCCER_LIVE_PERIODS: ReadonlySet<string> = new Set([
	"1H",
	"HT",
	"2H",
	"ET",
	"BT",
	"PEN",
]);

/**
 * Pure parity gate shared by universe, lane, and planner: explicit `LIVE` (any
 * sport) or a confirmed live soccer period with explicit `ended === false`
 * counts as live even before scheduled `startedAt`.
 */
export function isMarketMakerEarlyLive(
	period: string | null | undefined,
	soccer: boolean,
	endedConfirmed: boolean,
): boolean {
	if (!endedConfirmed) return false;
	const normalized = period?.trim().toUpperCase() ?? null;
	if (normalized === null) return false;
	if (normalized === "LIVE") return true;
	return soccer && MARKET_MAKER_SOCCER_LIVE_PERIODS.has(normalized);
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
	"game_over",
	"pre_game",
	"other_algorithm_position",
	"latency_too_slow",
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
	/** True when the market carries Gamma's `soccer` tag; keeps `1H`..`PEN` scoped to soccer. */
	readonly soccer?: boolean;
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
	const soccer = game.soccer === undefined ? "na" : String(game.soccer);
	return `${started}|${String(game.ended)}|${endedConfirmed}|${soccer}|${period}`;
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

export type MarketMakerEngineVersion = "v0" | "v1" | "v2";
export type MarketMakerLevelCount = 1 | 2 | 3;
export type MarketMakerLevelPruneReason =
	| "market_cap"
	| "inventory_cap"
	| "below_tick"
	| "below_floor";

export interface MarketMakerConfig {
	readonly observationSlots: number;
	readonly lookaheadMs: number;
	readonly firstEntryWindowMs: number;
	/** Most the pair of bids may cost per share pair. */
	readonly pairSum: number;
	/** Price levels per side (`1` on `v0`/`v1`, `1 | 2 | 3` on `v2`). */
	readonly levels: MarketMakerLevelCount;
	readonly sizeShares: number;
	/**
	 * A token whose bid/ask spread is wider than this many cents (price × 100)
	 * cannot set fair alone. In cents, not ticks, so a 0.001-tick market is
	 * not held to a 0.4-cent spread.
	 */
	readonly maxSpreadCents: number;
	/** Unmatched held shares (plus cumulative open shares in `v2`) cap per side. */
	readonly inventoryCapShares: number;
	/** Planned cost plus held cost may not exceed this. */
	readonly marketCapUsd: number;
	/**
	 * Version 0 realized-leg cap: a leg bids at most `pairSum` minus the
	 * realized VWAP of the opposite leg's unmatched held shares. Ignored in `v1`;
	 * always enforced across every level in `v2`.
	 */
	readonly realizedLegCap: boolean;
	/** Engine pricing version: `"v0"` (default), `"v1"`, or multi-level `"v2"`. */
	readonly engineVersion?: MarketMakerEngineVersion | undefined;
	/** Account p95 cancel-ack latency in ms (`v1`/`v2` require `<= 30_000`). */
	readonly cancelP95Ms?: number | null | undefined;
	/** Filled-leg quote pause duration in ms for `v1`/`v2` (default `30_000`). */
	readonly filledLegPauseMs?: number | undefined;
	/** Passive quote-hold band in ticks (`v1`/`v2` default `2`): hold bids with |fair - fairAtPlacement| < requoteTicks * tickSize. */
	readonly requoteTicks?: number | undefined;
	/** Tick spacing between consecutive ladder levels `0..levels-1` in `v2` (default `1`). */
	readonly levelStepTicks?: number | undefined;
	/** Optional per-level base shares `[l0, ...]` matching `levels` in `v2`. */
	readonly levelSizeShares?: readonly number[] | undefined;
}

export const DEFAULT_REQUOTE_TICKS = 2;
export const DEFAULT_FILLED_LEG_PAUSE_MS = 30_000;
export const DEFAULT_LEVEL_STEP_TICKS = 1;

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
	/** Emitted ladder depth `[sideA, sideB]` on `v2` plans. */
	readonly levelsEmitted?: readonly [number, number] | undefined;
	/** First pruning reason triggered across incremental levels on `v2` plans. */
	readonly levelPruneReason?: MarketMakerLevelPruneReason | null | undefined;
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
	if (!meta || !top || currentFair === undefined) return false;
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
	if (
		orderTicks === null ||
		orderTicks < 1 ||
		orderTicks > hold.scale - 1 ||
		orderTicks >= top.ask
	) {
		return false;
	}
	return currentFair - order.limitPrice >= tickSize - EPS;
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

function validV2LevelOptions(config: MarketMakerConfig): boolean {
	const validLevels =
		config.levels === 1 || config.levels === 2 || config.levels === 3;
	if (!validLevels) return false;
	if (config.engineVersion !== "v2") {
		return (
			config.levels === 1 &&
			config.levelStepTicks === undefined &&
			config.levelSizeShares === undefined
		);
	}
	if (
		config.levelStepTicks !== undefined &&
		(!Number.isInteger(config.levelStepTicks) || config.levelStepTicks < 1)
	) {
		return false;
	}
	if (config.levelSizeShares !== undefined) {
		return (
			Array.isArray(config.levelSizeShares) &&
			config.levelSizeShares.length === config.levels &&
			config.levelSizeShares.every((shares) => finitePositive(shares))
		);
	}
	return true;
}

function validConfig(config: MarketMakerConfig): boolean {
	return (
		finitePositive(config.pairSum) &&
		config.pairSum < 2 &&
		finitePositive(config.sizeShares) &&
		finitePositive(config.maxSpreadCents) &&
		finitePositive(config.inventoryCapShares) &&
		finitePositive(config.marketCapUsd) &&
		typeof config.realizedLegCap === "boolean" &&
		(config.engineVersion === undefined ||
			config.engineVersion === "v0" ||
			config.engineVersion === "v1" ||
			config.engineVersion === "v2") &&
		validV2LevelOptions(config) &&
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
				config.requoteTicks <= 10))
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
 * Null when missing, negative, or above 30 s (triggers `latency_too_slow`).
 */
export function cancelOffsetCentsV1(
	cancelP95Ms: number | null | undefined,
): 1 | 2 | 4 | null {
	if (!finiteNonNegative(cancelP95Ms) || cancelP95Ms > 30_000) return null;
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

function effectiveV1CapShares(
	tokenA: Partial<Pick<MarketMakerTokenFacts, "metadata">>,
	tokenB: Partial<Pick<MarketMakerTokenFacts, "metadata">>,
	bidTicks: readonly [number, number],
	scale: number,
	config: Readonly<{
		inventoryCapShares?: number | undefined;
		sizeShares?: number | undefined;
	}>,
	sizeMultiplier: 1 | 2 = 2,
): number {
	const cap =
		config.inventoryCapShares ?? DEFAULT_MARKET_MAKER_CONFIG.inventoryCapShares;
	const sizeShares =
		config.sizeShares ?? DEFAULT_MARKET_MAKER_CONFIG.sizeShares;
	if (
		!tokenA.metadata ||
		!tokenB.metadata ||
		!finitePositive(tokenA.metadata.minOrderShares) ||
		!finitePositive(tokenB.metadata.minOrderShares) ||
		bidTicks[0] < 1 ||
		bidTicks[1] < 1
	) {
		return Math.max(cap, sizeMultiplier * sizeShares);
	}
	const priceA = fromTicks(bidTicks[0], scale);
	const priceB = fromTicks(bidTicks[1], scale);
	const commonSize = Math.ceil(
		Math.max(
			sizeShares,
			floorSharesForPrice(tokenA.metadata, priceA),
			floorSharesForPrice(tokenB.metadata, priceB),
		) - EPS,
	);
	return Math.max(cap, sizeMultiplier * commonSize);
}

/**
 * Canonical `v1` Rule 1: 5 s median of mids when `>= 3` spread-passing frames
 * exist in window (deduplicating the current frame if already buffered),
 * else latest mid, using the exact same spread gate & complement B fallback as `v0`.
 */
export function smoothedFairTicks(
	tokenA: Partial<Pick<MarketMakerTokenFacts, "book" | "bookHistory">>,
	tokenB: Partial<Pick<MarketMakerTokenFacts, "book" | "bookHistory">>,
	topA: TickTop,
	topB: TickTop,
	scale: number,
	nowMs: number,
	maxSpreadCents: number,
): {
	readonly rawFairATicks: number;
	readonly fairSource: "mid_a" | "complement_b";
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
	const mids: number[] = [];
	let currentInHistory = false;
	if (Array.isArray(history)) {
		for (const frame of history) {
			if (
				!Number.isFinite(frame.observedAtMs) ||
				!ageIsFresh(frame.observedAtMs, nowMs, MARKET_MAKER_BOOK_WINDOW_MS)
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
	if (mids.length < 3) {
		return { rawFairATicks: latestMidTicks, fairSource };
	}
	mids.sort((a, b) => a - b);
	const mid = Math.floor(mids.length / 2);
	const rawFairATicks =
		mids.length % 2 === 1
			? (mids[mid] as number)
			: ((mids[mid - 1] as number) + (mids[mid] as number)) / 2;
	return { rawFairATicks, fairSource };
}

function v2SideLevel0MinShares(
	meta: MarketMakerTokenMetadata | null | undefined,
	bidTicks: number,
	requestedShares: number,
	scale: number,
): number {
	if (bidTicks >= 1 && meta && finitePositive(meta.minOrderShares)) {
		return Math.ceil(
			Math.max(
				requestedShares,
				floorSharesForPrice(meta, fromTicks(bidTicks, scale)),
			) - EPS,
		);
	}
	return requestedShares;
}

function isV2SideOverCapAtLevel0(
	unmatched: number,
	meta: MarketMakerTokenMetadata | null | undefined,
	bidTicks: number,
	requestedShares: number,
	inventoryCapShares: number,
	scale: number,
): boolean {
	const minShares = v2SideLevel0MinShares(
		meta,
		bidTicks,
		requestedShares,
		scale,
	);
	return unmatched + minShares > Math.max(inventoryCapShares, minShares) + EPS;
}

function collectPausedTokenIds(
	sides: readonly { readonly token: Pick<MarketMakerTokenFacts, "tokenId"> }[],
	fillStamps: Readonly<Record<string, number>>,
	nowMs: number,
	pauseMs: number,
): Set<string> {
	const paused = new Set<string>();
	if (pauseMs <= 0) return paused;
	for (const side of sides) {
		const lastFillAt = fillStamps[side.token.tokenId];
		if (
			typeof lastFillAt === "number" &&
			Number.isFinite(lastFillAt) &&
			nowMs - lastFillAt >= -FUTURE_SKEW_MS &&
			nowMs - lastFillAt < pauseMs
		) {
			paused.add(side.token.tokenId);
		}
	}
	return paused;
}

function applyInventorySkewV1(
	baseBids: readonly [number, number],
	unmatchedShares: readonly [number, number],
	capDenom: number,
	rawFairTicks: readonly [number, number],
	pairSum: number,
	scale: number,
	heavyWithheldOverride?: boolean,
): [number, number] {
	const skewedBids: [number, number] = [baseBids[0], baseBids[1]];
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > EPS ? 0 : unmatchedShares[1] > EPS ? 1 : null;
	if (heavyIdx === null || !(capDenom > EPS)) {
		return skewedBids;
	}
	const lightIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
	const skewTicks = Math.round((2 * unmatchedShares[heavyIdx]) / capDenom);
	if (skewTicks <= 0) return skewedBids;
	const heavyBid = baseBids[heavyIdx] - skewTicks;
	const maxLightTicks = Math.floor(rawFairTicks[lightIdx] - 1 + TICK_EPS);
	const pairSumTicks = Math.floor(pairSum * scale + TICK_EPS);
	const heavyWithheld =
		heavyWithheldOverride ?? unmatchedShares[heavyIdx] > capDenom + EPS;
	const lightBounds = [baseBids[lightIdx] + skewTicks, maxLightTicks];
	if (!heavyWithheld) {
		lightBounds.push(pairSumTicks - heavyBid);
	}
	skewedBids[heavyIdx] = heavyBid;
	skewedBids[lightIdx] = Math.min(...lightBounds);
	return skewedBids;
}

function computeRealizedLegCaps(
	held: PairHeld,
	unmatchedShares: readonly [number, number],
	pairSum: number,
	scale: number,
): readonly (number | null)[] {
	return ([0, 1] as const).map((index) => {
		const heavyIdxForCap: 0 | 1 = index === 0 ? 1 : 0;
		const heavy = held[heavyIdxForCap];
		const light = held[index];
		const unmatched = unmatchedShares[heavyIdxForCap];
		if (!(unmatched > EPS)) return null;
		const averageCap = pairSum - heavy.costUsdc / heavy.shares;
		const budgetCap =
			(pairSum * heavy.shares - heavy.costUsdc - light.costUsdc) / unmatched;
		return Math.floor(Math.min(averageCap, budgetCap) * scale + TICK_EPS);
	});
}

function applyRealizedCapTicks(
	bids: readonly [number, number],
	capTicks: readonly (number | null)[],
): readonly [number, number] {
	return [
		capTicks[0] === null || capTicks[0] === undefined
			? bids[0]
			: Math.min(bids[0], capTicks[0]),
		capTicks[1] === null || capTicks[1] === undefined
			? bids[1]
			: Math.min(bids[1], capTicks[1]),
	];
}

function pricePairBidsV1OrV2(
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
		Partial<
			Pick<
				MarketMakerConfig,
				"cancelP95Ms" | "sizeShares" | "levelSizeShares" | "inventoryCapShares"
			>
		>,
	isV2: boolean,
	nowMs?: number,
): PairPricingResult | null {
	const hCents = cancelOffsetCentsV1(config.cancelP95Ms);
	if (hCents === null) return null;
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
	);
	if (smoothed === null) return null;
	const hTicks = Math.max(1, (hCents / 100) * scale);
	const rawFairTicks: readonly [number, number] = [
		smoothed.rawFairATicks,
		scale - smoothed.rawFairATicks,
	];
	const baseBids: readonly [number, number] = [
		Math.floor(rawFairTicks[0] - hTicks + TICK_EPS),
		Math.floor(rawFairTicks[1] - hTicks + TICK_EPS),
	];
	const level0SizeConfig =
		(isV2 ? config.levelSizeShares?.[0] : undefined) ??
		config.sizeShares ??
		DEFAULT_MARKET_MAKER_CONFIG.sizeShares;
	const configuredInventoryCap =
		config.inventoryCapShares ?? DEFAULT_MARKET_MAKER_CONFIG.inventoryCapShares;
	const capDenom = effectiveV1CapShares(
		tokens[0],
		tokens[1],
		baseBids,
		scale,
		{
			inventoryCapShares: config.inventoryCapShares,
			sizeShares: level0SizeConfig,
		},
		isV2 ? 1 : 2,
	);
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > EPS ? 0 : unmatchedShares[1] > EPS ? 1 : null;
	const heavyWithheldOverride =
		isV2 && heavyIdx !== null
			? isV2SideOverCapAtLevel0(
					unmatchedShares[heavyIdx],
					tokens[heavyIdx].metadata,
					baseBids[heavyIdx],
					level0SizeConfig,
					configuredInventoryCap,
					scale,
				)
			: undefined;
	const skewedBids = applyInventorySkewV1(
		baseBids,
		unmatchedShares,
		capDenom,
		rawFairTicks,
		config.pairSum,
		scale,
		heavyWithheldOverride,
	);
	const capTicks = isV2
		? computeRealizedLegCaps(held, unmatchedShares, config.pairSum, scale)
		: ([null, null] as const);
	const bidTicks = applyRealizedCapTicks(skewedBids, capTicks);
	const bothActive = isV2
		? !isV2SideOverCapAtLevel0(
				unmatchedShares[0],
				tokens[0].metadata,
				bidTicks[0],
				level0SizeConfig,
				configuredInventoryCap,
				scale,
			) &&
			!isV2SideOverCapAtLevel0(
				unmatchedShares[1],
				tokens[1].metadata,
				bidTicks[1],
				level0SizeConfig,
				configuredInventoryCap,
				scale,
			)
		: unmatchedShares[0] <= capDenom + EPS &&
			unmatchedShares[1] <= capDenom + EPS;
	return {
		fairATicks: smoothed.rawFairATicks,
		fairSource: smoothed.fairSource,
		held,
		unmatchedShares,
		capDenom,
		capTicks,
		cappedExceedsPairSum:
			bothActive && (bidTicks[0] + bidTicks[1]) / scale > config.pairSum + EPS,
		bidTicks,
	};
}

function pricePairBidsV0(
	topA: TickTop,
	topB: TickTop,
	scale: number,
	held: PairHeld,
	unmatchedShares: readonly [number, number],
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents"> &
		Partial<Pick<MarketMakerConfig, "inventoryCapShares" | "realizedLegCap">>,
): PairPricingResult | null {
	const legs = legBidTicks(topA, topB, scale, config);
	if (legs === null) return null;
	const capTicks =
		(config.realizedLegCap ?? true)
			? computeRealizedLegCaps(held, unmatchedShares, config.pairSum, scale)
			: ([null, null] as const);
	const cappedBids = applyRealizedCapTicks(legs.bidTicks, capTicks);
	return {
		fairATicks: legs.fairATicks,
		fairSource: legs.fairSource,
		held,
		unmatchedShares,
		capDenom: null,
		capTicks,
		cappedExceedsPairSum:
			(cappedBids[0] + cappedBids[1]) / scale > config.pairSum + EPS,
		bidTicks: cappedBids,
	};
}

type PairPricingResult = {
	readonly fairATicks: number;
	readonly fairSource: "mid_a" | "complement_b";
	readonly held: PairHeld;
	readonly unmatchedShares: readonly [number, number];
	readonly capDenom: number | null;
	readonly capTicks: readonly (number | null)[];
	readonly cappedExceedsPairSum: boolean;
	readonly bidTicks: readonly [number, number];
};

/**
 * Pure leg bid pricing shared by `planTwoSidedQuotes` and `v0` `staleOwnedBids`.
 * - `"v0"` (default): `legBidTicks` + optional `realizedLegCap`.
 * - `"v1"`: 5 s median fair, latency offset `h`, linear skew (`round(2*n/cap)`),
 *   and zero sunk cost (`capTicks = [null, null]`).
 * - `"v2"`: `"v1"` level-0 pricing plus unconditional unmatched-VWAP realized-leg cap.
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
		Partial<
			Pick<
				MarketMakerConfig,
				| "engineVersion"
				| "cancelP95Ms"
				| "sizeShares"
				| "levelSizeShares"
				| "inventoryCapShares"
				| "realizedLegCap"
			>
		>,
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
	if (config.engineVersion === "v1" || config.engineVersion === "v2") {
		return pricePairBidsV1OrV2(
			tokens,
			topA,
			topB,
			scale,
			held,
			unmatchedShares,
			config,
			config.engineVersion === "v2",
			nowMs,
		);
	}
	return pricePairBidsV0(topA, topB, scale, held, unmatchedShares, config);
}

interface LadderSideSpec {
	readonly idx: 0 | 1;
	readonly token: MarketMakerTokenFacts;
	readonly meta: MarketMakerTokenMetadata;
	readonly top: TickTop;
	readonly bidTicks: number;
	readonly capTicks: number | null;
	readonly unmatched: number;
	readonly stopped: boolean;
}

function commonSharesForLevel(
	candidates: readonly {
		readonly side: LadderSideSpec;
		readonly bidTicksK: number;
	}[],
	requestedShares: number,
	scale: number,
): { readonly shares: number; readonly failDetail: string | null } {
	const shares = Math.ceil(
		Math.max(
			requestedShares,
			...candidates.map((c) =>
				floorSharesForPrice(c.side.meta, fromTicks(c.bidTicksK, scale)),
			),
		) - EPS,
	);
	for (const c of candidates) {
		const price = fromTicks(c.bidTicksK, scale);
		if (shares < c.side.meta.minOrderShares - EPS) {
			return { shares, failDetail: "min_order_shares" };
		}
		if (shares * price < minOrderUsdcFor(c.side.meta) - EPS) {
			return { shares, failDetail: "min_order_usdc" };
		}
	}
	return { shares, failDetail: null };
}

function buildV2LadderPlan(
	input: MarketMakerInput,
	config: MarketMakerConfig,
	scale: number,
	sides: readonly [LadderSideSpec, LadderSideSpec],
	heldCostUsdc: number,
	priced: MarketMakerDiagnostics,
	size0: number,
	inventoryCap: number,
	initialWithheldTokenId: string | null,
):
	| { readonly refusal: MarketMakerPlan }
	| {
			readonly quotes: MarketMakerQuote[];
			readonly plannedCostUsdc: number;
			readonly withheldTokenId: string | null;
			readonly levelsEmitted: readonly [number, number];
			readonly levelPruneReason: MarketMakerLevelPruneReason | null;
	  } {
	const stepTicks = config.levelStepTicks ?? DEFAULT_LEVEL_STEP_TICKS;
	const cumOpenShares: [number, number] = [0, 0];
	const levelsEmitted: [number, number] = [0, 0];
	const sideStopped: [boolean, boolean] = [sides[0].stopped, sides[1].stopped];
	const quotes: MarketMakerQuote[] = [];
	let cumPlannedCost = 0;
	let withheldTokenId: string | null = initialWithheldTokenId;
	let levelPruneReason: MarketMakerLevelPruneReason | null = null;

	const recordSideStop = (
		side: LadderSideSpec,
		level: number,
		reason: "below_floor" | "inventory_cap",
	) => {
		sideStopped[side.idx] = true;
		if (reason === "below_floor") {
			if (levelPruneReason === null) levelPruneReason = "below_floor";
			return;
		}
		if (level === 0 && withheldTokenId === null) {
			withheldTokenId = side.token.tokenId;
		}
		if (level >= 1 && levelPruneReason === null) {
			levelPruneReason = "inventory_cap";
		}
	};

	const fitsInventoryCap = (side: LadderSideSpec, shares: number) =>
		side.unmatched + cumOpenShares[side.idx] + shares <= inventoryCap + EPS;

	for (let level = 0; level < config.levels; level += 1) {
		const candidates: { side: LadderSideSpec; bidTicksK: number }[] = [];
		for (const side of sides) {
			if (sideStopped[side.idx]) continue;
			const bidTicksK = side.bidTicks - level * stepTicks;
			if (bidTicksK < 1) {
				sideStopped[side.idx] = true;
				if (level >= 1 && levelPruneReason === null) {
					levelPruneReason = "below_tick";
				}
				continue;
			}
			if (
				bidTicksK >= side.top.ask ||
				(side.capTicks !== null && bidTicksK > side.capTicks)
			) {
				sideStopped[side.idx] = true;
				continue;
			}
			candidates.push({ side, bidTicksK });
		}
		if (candidates.length === 0) break;
		if (candidates.length === 2) {
			const c0 = candidates[0] as { bidTicksK: number };
			const c1 = candidates[1] as { bidTicksK: number };
			if ((c0.bidTicksK + c1.bidTicksK) / scale > config.pairSum + EPS) {
				break;
			}
		}

		const requestedShares = config.levelSizeShares
			? (config.levelSizeShares[level] as number)
			: config.sizeShares;
		let finalShares = 0;
		let eligible: { side: LadderSideSpec; bidTicksK: number }[] = [];
		const pairedSize = commonSharesForLevel(candidates, requestedShares, scale);
		if (pairedSize.failDetail !== null && level === 0) {
			return {
				refusal: refuse(input, "below_floor", pairedSize.failDetail, priced),
			};
		}
		const allFitPaired =
			pairedSize.failDetail === null &&
			candidates.every((c) => fitsInventoryCap(c.side, pairedSize.shares));
		if (allFitPaired) {
			eligible = candidates;
			finalShares = pairedSize.shares;
		} else {
			// Solo fallback: test each candidate against its own floor first, then
			// drop any survivor that fails the surviving common share size.
			const soloSurvivors: {
				readonly candidate: { side: LadderSideSpec; bidTicksK: number };
				readonly soloShares: number;
			}[] = [];
			for (const c of candidates) {
				const soloSize = commonSharesForLevel([c], requestedShares, scale);
				if (soloSize.failDetail !== null) {
					recordSideStop(c.side, level, "below_floor");
					continue;
				}
				if (!fitsInventoryCap(c.side, soloSize.shares)) {
					recordSideStop(c.side, level, "inventory_cap");
					continue;
				}
				soloSurvivors.push({ candidate: c, soloShares: soloSize.shares });
			}
			if (soloSurvivors.length === 0) break;
			if (soloSurvivors.length === 1) {
				const survivor = soloSurvivors[0] as {
					candidate: { side: LadderSideSpec; bidTicksK: number };
					soloShares: number;
				};
				eligible = [survivor.candidate];
				finalShares = survivor.soloShares;
			} else {
				const fitting: { side: LadderSideSpec; bidTicksK: number }[] = [];
				for (const entry of soloSurvivors) {
					if (pairedSize.failDetail !== null) {
						recordSideStop(entry.candidate.side, level, "below_floor");
						continue;
					}
					if (!fitsInventoryCap(entry.candidate.side, pairedSize.shares)) {
						recordSideStop(entry.candidate.side, level, "inventory_cap");
						continue;
					}
					fitting.push(entry.candidate);
				}
				if (fitting.length === 0) break;
				const common = commonSharesForLevel(fitting, requestedShares, scale);
				if (common.failDetail !== null) break;
				eligible = fitting;
				finalShares = common.shares;
			}
		}

		const levelQuotes: MarketMakerQuote[] = eligible.map((c) => {
			const limitPrice = fromTicks(c.bidTicksK, scale);
			return {
				tokenId: c.side.token.tokenId,
				outcome: c.side.token.outcome,
				level,
				limitPrice,
				shares: finalShares,
				sizeUsdc: roundUsdc(limitPrice * finalShares),
			};
		});
		const levelCost = roundUsdc(
			levelQuotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
		);
		if (heldCostUsdc + cumPlannedCost + levelCost > config.marketCapUsd + EPS) {
			if (level === 0) {
				return {
					refusal: refuse(input, "market_cap", "planned_plus_held", {
						...priced,
						unmatchedShares: [sides[0].unmatched, sides[1].unmatched],
						plannedCostUsdc: levelCost,
						heldCostUsdc,
						withheldTokenId,
						sizeShares: size0,
						inventoryCapShares: inventoryCap,
						levelsEmitted,
						levelPruneReason: null,
					}),
				};
			}
			if (levelPruneReason === null) levelPruneReason = "market_cap";
			break;
		}

		for (const c of eligible) {
			cumOpenShares[c.side.idx] += finalShares;
			levelsEmitted[c.side.idx] += 1;
		}
		quotes.push(...levelQuotes);
		cumPlannedCost = roundUsdc(cumPlannedCost + levelCost);
	}

	return {
		quotes,
		plannedCostUsdc: cumPlannedCost,
		withheldTokenId,
		levelsEmitted,
		levelPruneReason,
	};
}

/** Pure `poly.market-maker.two-sided` planner (`v0` / `v1` / `v2`). The runtime supplies `nowMs` and every fact. */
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
	if (gameFresh && input.game?.ended === true) {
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
			input.game.soccer === true,
			input.game.endedConfirmed === true,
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

	const isV1 = config.engineVersion === "v1";
	const isV2 = config.engineVersion === "v2";
	const isV1OrV2 = isV1 || isV2;
	if (isV1OrV2 && cancelOffsetCentsV1(config.cancelP95Ms) === null) {
		return refuse(
			input,
			"latency_too_slow",
			config.cancelP95Ms === undefined || config.cancelP95Ms === null
				? "missing_cancel_p95"
				: "cancel_p95_above_30s",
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
	const allSides = [
		{ token: tokenA, meta: metaA, top: topA, bidTicks: bidATicks },
		{ token: tokenB, meta: metaB, top: topB, bidTicks: bidBTicks },
	] as const;

	let withheldTokenId: string | null = null;
	let size: number;
	let inventoryCap: number;

	const pauseMs = isV1OrV2
		? (config.filledLegPauseMs ?? DEFAULT_FILLED_LEG_PAUSE_MS)
		: 0;
	const fillStamps = input.account.lastFillAtByToken ?? {};
	let pausedTokenIds = new Set<string>();
	let latestFillAtMs = Number.NEGATIVE_INFINITY;
	if (isV1OrV2) {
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

	let quotes: MarketMakerQuote[];
	let plannedCostUsdc: number;
	let diagnosticsExtras: Partial<MarketMakerDiagnostics> = {};

	if (isV2) {
		if (capTicks.some((ticks) => ticks !== null && ticks < 1)) {
			return refuse(input, "pair_too_dear", "realized_leg_cap", priced);
		}
		const requestedBase0 = config.levelSizeShares?.[0] ?? config.sizeShares;
		const level0Sides: readonly [LadderSideSpec, LadderSideSpec] = [
			{
				idx: 0,
				token: tokenA,
				meta: metaA,
				top: topA,
				bidTicks: bidATicks,
				capTicks: capTicks[0] ?? null,
				unmatched: unmatchedShares[0],
				stopped: isV2SideOverCapAtLevel0(
					unmatchedShares[0],
					metaA,
					bidATicks,
					requestedBase0,
					config.inventoryCapShares,
					scale,
				),
			},
			{
				idx: 1,
				token: tokenB,
				meta: metaB,
				top: topB,
				bidTicks: bidBTicks,
				capTicks: capTicks[1] ?? null,
				unmatched: unmatchedShares[1],
				stopped: isV2SideOverCapAtLevel0(
					unmatchedShares[1],
					metaB,
					bidBTicks,
					requestedBase0,
					config.inventoryCapShares,
					scale,
				),
			},
		];
		const firstOverCap = level0Sides.find((s) => s.stopped);
		if (firstOverCap) {
			withheldTokenId = firstOverCap.token.tokenId;
		}
		const activeLevel0Sides = level0Sides.filter((s) => !s.stopped);
		if (
			cappedExceedsPairSum ||
			activeLevel0Sides.some((s) => s.bidTicks < 1 || s.bidTicks > scale - 1)
		) {
			return refuse(input, "pair_too_dear", "pair_sum", priced);
		}
		if (activeLevel0Sides.some((s) => s.bidTicks >= s.top.ask)) {
			return refuse(input, "would_cross", "bid_at_or_above_ask", priced);
		}
		pausedTokenIds = collectPausedTokenIds(
			activeLevel0Sides,
			fillStamps,
			nowMs,
			pauseMs,
		);
		const sizingSides = activeLevel0Sides.filter(
			(s) => !pausedTokenIds.has(s.token.tokenId),
		);
		size = Math.ceil(
			Math.max(
				requestedBase0,
				...sizingSides.map((s) =>
					v2SideLevel0MinShares(s.meta, s.bidTicks, requestedBase0, scale),
				),
			) - EPS,
		);
		inventoryCap = Math.max(config.inventoryCapShares, size);
		const ladderSides: readonly [LadderSideSpec, LadderSideSpec] = [
			{
				...level0Sides[0],
				stopped:
					level0Sides[0].stopped ||
					pausedTokenIds.has(level0Sides[0].token.tokenId),
			},
			{
				...level0Sides[1],
				stopped:
					level0Sides[1].stopped ||
					pausedTokenIds.has(level0Sides[1].token.tokenId),
			},
		];
		const built = buildV2LadderPlan(
			input,
			config,
			scale,
			ladderSides,
			heldCostUsdc,
			priced,
			size,
			inventoryCap,
			withheldTokenId,
		);
		if ("refusal" in built) return built.refusal;
		quotes = built.quotes;
		plannedCostUsdc = built.plannedCostUsdc;
		withheldTokenId = built.withheldTokenId;
		diagnosticsExtras = {
			levelsEmitted: built.levelsEmitted,
			levelPruneReason: built.levelPruneReason,
		};
	} else {
		let activeSides: {
			token: MarketMakerTokenFacts;
			meta: MarketMakerTokenMetadata;
			top: { bid: number; ask: number };
			bidTicks: number;
		}[];
		if (isV1) {
			inventoryCap =
				capDenom ?? Math.max(config.inventoryCapShares, 2 * config.sizeShares);
			activeSides = allSides.filter((side, index) => {
				const over = (unmatchedShares[index] ?? 0) > inventoryCap + EPS;
				if (over) withheldTokenId = side.token.tokenId;
				return !over;
			});
			if (
				cappedExceedsPairSum ||
				activeSides.some(
					(side) => side.bidTicks < 1 || side.bidTicks > scale - 1,
				)
			) {
				return refuse(input, "pair_too_dear", "pair_sum", priced);
			}
			if (activeSides.some((side) => side.bidTicks >= side.top.ask)) {
				return refuse(input, "would_cross", "bid_at_or_above_ask", priced);
			}
			size = Math.ceil(
				Math.max(
					config.sizeShares,
					...activeSides.map((side) =>
						floorSharesForPrice(side.meta, fromTicks(side.bidTicks, scale)),
					),
				) - EPS,
			);
			for (const side of activeSides) {
				const price = fromTicks(side.bidTicks, scale);
				if (size < side.meta.minOrderShares - EPS) {
					return refuse(input, "below_floor", "min_order_shares", priced);
				}
				if (size * price < minOrderUsdcFor(side.meta) - EPS) {
					return refuse(input, "below_floor", "min_order_usdc", priced);
				}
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
			// Rule 4 — one common size for both sides.
			const priceA = fromTicks(bidATicks, scale);
			const priceB = fromTicks(bidBTicks, scale);
			size = Math.ceil(
				Math.max(
					config.sizeShares,
					floorSharesForPrice(metaA, priceA),
					floorSharesForPrice(metaB, priceB),
				) - EPS,
			);
			for (const [meta, price] of [
				[metaA, priceA],
				[metaB, priceB],
			] as const) {
				if (size < meta.minOrderShares - EPS) {
					return refuse(input, "below_floor", "min_order_shares", priced);
				}
				if (size * price < minOrderUsdcFor(meta) - EPS) {
					return refuse(input, "below_floor", "min_order_usdc", priced);
				}
			}
			// Rule 5 — inventory cap on unmatched held shares.
			inventoryCap = Math.max(config.inventoryCapShares, 2 * size);
			activeSides = allSides.filter((side, index) => {
				const over = (unmatchedShares[index] ?? 0) > inventoryCap + EPS;
				if (over) withheldTokenId = side.token.tokenId;
				return !over;
			});
		}

		if (isV1) {
			pausedTokenIds = collectPausedTokenIds(
				activeSides,
				fillStamps,
				nowMs,
				pauseMs,
			);
		}
		const quotedSides = activeSides.filter(
			(side) => !pausedTokenIds.has(side.token.tokenId),
		);
		quotes = quotedSides.map((side) => {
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
		plannedCostUsdc = roundUsdc(
			quotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
		);
		// Rule 4 (cap) — planned plus held cost within the market cap.
		if (plannedCostUsdc + heldCostUsdc > config.marketCapUsd + EPS) {
			return refuse(input, "market_cap", "planned_plus_held", {
				...priced,
				unmatchedShares,
				plannedCostUsdc,
				heldCostUsdc,
				withheldTokenId,
				sizeShares: size,
				inventoryCapShares: inventoryCap,
			});
		}
	}

	const diagnostics: MarketMakerDiagnostics = {
		...priced,
		unmatchedShares,
		plannedCostUsdc,
		heldCostUsdc,
		withheldTokenId,
		sizeShares: size,
		inventoryCapShares: inventoryCap,
		...diagnosticsExtras,
	};

	const quoteReason: MarketMakerQuoteReason =
		withheldTokenId !== null
			? "inventory_cap"
			: pausedTokenIds.size > 0
				? "filled_leg_pause"
				: "quoted";
	const quoteDetail =
		withheldTokenId !== null
			? "unmatched_shares"
			: pausedTokenIds.size > 0
				? "recent_fill"
				: null;

	const quoteHold: QuoteHoldContextV1 | undefined = isV1OrV2
		? {
				requoteTicks: config.requoteTicks ?? DEFAULT_REQUOTE_TICKS,
				scale,
				rawFairByToken: new Map<string, number>([
					[tokenA.tokenId, fromTicksFlexible(fairATicks, scale)],
					[tokenB.tokenId, fromTicksFlexible(scale - fairATicks, scale)],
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
	if (quoteHold !== undefined) {
		const settledCostUsdc = roundUsdc(
			settled.quotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
		);
		const byLevel = new Map<number, { a?: number; b?: number }>();
		const tokenIndexById = new Map<string, 0 | 1>([
			[tokenA.tokenId, 0],
			[tokenB.tokenId, 1],
		]);
		let exceedsVwapCap = false;
		for (const quote of settled.quotes) {
			const idx = tokenIndexById.get(quote.tokenId);
			if (idx === undefined) continue;
			const entry = byLevel.get(quote.level) ?? {};
			entry[idx === 0 ? "a" : "b"] = quote.limitPrice;
			byLevel.set(quote.level, entry);
			const sideCap = capTicks[idx];
			const qTicks = toTicks(quote.limitPrice, scale);
			if (
				isV2 &&
				sideCap !== null &&
				sideCap !== undefined &&
				qTicks !== null &&
				qTicks > sideCap
			) {
				exceedsVwapCap = true;
			}
		}
		let exceedsPairSum = false;
		for (const entry of byLevel.values()) {
			if (
				entry.a !== undefined &&
				entry.b !== undefined &&
				entry.a + entry.b > config.pairSum + EPS
			) {
				exceedsPairSum = true;
				break;
			}
		}
		const exceedsMarketCap =
			settledCostUsdc + heldCostUsdc > config.marketCapUsd + EPS;
		if (exceedsPairSum || exceedsMarketCap || exceedsVwapCap) {
			settled = settle(input, quoteReason, quoteDetail, quotes, diagnostics);
		}
	}
	const finalPlannedCostUsdc = roundUsdc(
		settled.quotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
	);
	const finalDiagnostics: MarketMakerDiagnostics = {
		...diagnostics,
		plannedCostUsdc: finalPlannedCostUsdc,
		...(isV2
			? {
					levelsEmitted: [
						settled.quotes.filter((q) => q.tokenId === tokenA.tokenId).length,
						settled.quotes.filter((q) => q.tokenId === tokenB.tokenId).length,
					] as const,
				}
			: {}),
	};
	if (finalPlannedCostUsdc + heldCostUsdc > config.marketCapUsd + EPS) {
		return refuse(input, "market_cap", "planned_plus_held", finalDiagnostics);
	}
	return {
		...settled,
		diagnostics: finalDiagnostics,
	};
}
