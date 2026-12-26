// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker/plan`
 * Purpose: Pure `poly.market-maker.two-sided` planner (`engineVersion`:
 *   `"v0"` default = RN1's floor rule + optional realized-leg cap;
 *   canonical `"v1"` = 5 s smoothed fair, cancel-latency offset `h`, linear
 *   inventory skew on net shares, zero sunk cost, 30 s filled-leg pause, and
 *   `requoteTicks` quote-hold;
 *   `"v2"` = stripped RN1 core: direct symmetric `v2LegBidTicks` floor quote
 *   (with optional `minHalfSpreadCents`), hard `inventoryCapShares`,
 *   `maxUnhedgedCostUsd`, hedging-exempt `2*marketCapUsd`, and optional
 *   `maxHedgePairSum` strictly with `hedgeCapBasis: "unmatched"`),
 *   emitting post-only BUY quotes or one bounded refusal.
 * Scope: Pure. No DB, network, clock, env, logging, wallet, ledger or venue
 *   calls. The runtime supplies `nowMs` and every fact. This directory has no
 *   import outside itself; its git tree hash is the planner digest.
 * Invariants:
 *   - BUY_ONLY_POST_ONLY — output is zero to two post-only BUY quotes plus
 *     cancel directives for owned orders. Never SELL. The only taker output
 *     is the light-leg take (`takes`, `light-leg-take.ts`), planned only
 *     when `takerHedgeBandShares` is set.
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

import { planLightLegTake } from "./light-leg-take";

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
/** Dual-leg 2c bid-depth collapse constants matching shadow-depth-collapse.ts (task.1791071304). */
export const MARKET_MAKER_DEPTH_COLLAPSE_WINDOW_MS = 2_000;
export const MARKET_MAKER_DEPTH_COLLAPSE_DROP_RATIO = 0.7;
export const MARKET_MAKER_DEPTH_COLLAPSE_MAX_PAUSE_MS = 3_000;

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
/**
 * Legacy fill-rounding dust tolerance (`1e-4` sh) preserved for `v1` configs
 * without `hedgeCapBasis: "unmatched"` (`ABSENT_IS_OLD`, bug.5318, bug.5325).
 */
const LEGACY_CAP_DUST_SHARES = 1e-4;
/**
 * Polymarket CLOB settles maker fills with fractional USDC/share rounding up
 * to ~$0.01 USDC (`<= 0.05` sh at the `0.20` band floor; live 48h prod dust
 * across 548 fills: `4.999231`, `4.971831`, `5.02`, `0.035913`, max `<= $0.05`
 * exposure, bug.5344). Shared with `HEDGE_LOT_FLAT_EPS` when `v2` or
 * `hedgeCapBasis: "unmatched"` is active.
 */
const CAP_DUST_SHARES = 0.05;
/** Single predicate gating the `0.05`-sh CLOB dust tolerance (`ABSENT_IS_OLD`). */
function dustSharesFor(
	config: Partial<Pick<MarketMakerConfig, "engineVersion" | "hedgeCapBasis">>,
): number {
	return config.engineVersion === "v2" || config.hedgeCapBasis === "unmatched"
		? CAP_DUST_SHARES
		: LEGACY_CAP_DUST_SHARES;
}
/** Tolerance in ticks when flooring a cap: 0.99 - 0.62 is 37 ticks, not 36. */
const TICK_EPS = 1e-6;

export const MARKET_MAKER_QUOTE_REASONS = [
	"quoted",
	"inventory_cap",
	"filled_leg_pause",
	"light_leg_take",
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
	"price_velocity_pause",
	"extreme_odds",
	"post_score_pause",
	"depth_collapse_pause",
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
	/** Optional raw resting bid size within 2c of bestBid (run fact only; task.1791071304). */
	readonly bidDepthWithin2c?: number;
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
	/** Optional normalized live score string (e.g. `"10-7"`); absent on legacy snapshots. */
	readonly score?: string | null | undefined;
	/** Optional wall-clock ms when the live score last transitioned (initial null -> score never sets it). */
	readonly scoreChangedAtMs?: number | null | undefined;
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
	/**
	 * Fill lots of this holding, oldest first (bug.5273). Present only when the
	 * assignment sets `hedgeCapBasis`; absent keeps the facts unchanged.
	 */
	readonly lots?: readonly MarketMakerHoldingLot[];
}

/** One filled order's executed shares and cost, in fill order. */
export interface MarketMakerHoldingLot {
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
	/**
	 * Light-leg take (task.1791071183): true from the take's pending row
	 * until its ledger row is terminal and an account read that started after
	 * that write has landed. Never cleared by time. Absent reads as false.
	 */
	readonly takeUnresolved?: boolean | undefined;
	/** When the last own take ended without a fill (killed, refused); absent = none. */
	readonly lastTakeNoFillAtMs?: number | undefined;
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
	/**
	 * Hard cap on unmatched held shares: in `v1` and `v2`, a side is withheld when
	 * `unmatched + orderSize > inventoryCapShares + CAP_DUST_SHARES` (bug.5325).
	 */
	readonly inventoryCapShares: number;
	/** Planned cost plus held cost may not exceed this. */
	readonly marketCapUsd: number;
	/**
	 * Version 0 realized-leg cap: a leg bids at most `pairSum` minus the
	 * realized VWAP of the opposite leg's unmatched held shares. Ignored in `v1` and `v2`.
	 */
	readonly realizedLegCap: boolean;
	/** Engine pricing version: `"v0"` (default), `"v1"` (smoothed-fair), or `"v2"` (stripped RN1 core). */
	readonly engineVersion?: MarketMakerEngineVersion | undefined;
	/** Account p95 cancel-ack latency in ms (`v1` requires `<= 30_000`). */
	readonly cancelP95Ms?: number | null | undefined;
	/** Filled-leg quote pause duration in ms for canonical `v1` (default `30_000`). */
	readonly filledLegPauseMs?: number | undefined;
	/** Passive quote-hold band in ticks (`v1` default `2`): hold bids with |fair - fairAtPlacement| < requoteTicks * tickSize. */
	readonly requoteTicks?: number | undefined;
	/** Minimum `v1`/`v2` half-spread in whole cents (`1..20`, default `1` on `v1`, absent = `pairSum`-derived on `v2`). */
	readonly minHalfSpreadCents?: number | undefined;
	/** Optional post-score quote pause duration in ms (`0..60_000`, integer); absent or 0 = disabled. */
	readonly postScorePauseMs?: number | undefined;
	/** Optional dual-leg 2c bid-depth collapse sliding pause in ms (`0..3_000`, integer); absent or 0 = disabled (task.1791071304). */
	readonly depthCollapsePauseMs?: number | undefined;
	/** Optional v1 5 s book-mid velocity pause threshold in whole cents (`1..20`). */
	readonly velocityPauseCents?: number | undefined;
	/** Optional minimum fair price (`0 < minFairPrice < 1`) below which resting bids cancel (`extreme_odds`). */
	readonly minFairPrice?: number | undefined;
	/** Optional maximum fair price (`0 < maxFairPrice < 1`; `min < max` when both set) above which resting bids cancel (`extreme_odds`). */
	readonly maxFairPrice?: number | undefined;
	/** Optional `v1`/`v2` max projected unhedged USDC cost (`> 0`) for risk-increasing quotes. */
	readonly maxUnhedgedCostUsd?: number | undefined;
	/** Optional `v1`/`v2` pair-sum cap (`0 < x < 2`) on light-leg hedging bids vs held heavy VWAP. */
	readonly maxHedgePairSum?: number | undefined;
	/**
	 * Optional v1 inventory lean (`> 0`): unmatched heavy-leg shares per tick of
	 * skew, `skewTicks = round(n / skewSharesPerTick)`. Absent keeps the v1.0.0
	 * lean `round(2n / inventoryCapShares)`. Set, the lean no longer depends on
	 * the hard cap, and a heavy bid leaned below one tick withholds that leg
	 * (`inventory_cap`, `lean_floor`) instead of refusing the pair.
	 */
	readonly skewSharesPerTick?: number | undefined;
	/**
	 * Light-leg take (`>= 0`, task.1791071183): unmatched shares
	 * above this band plan one taker BUY of the light leg down to the band.
	 * Absent: no take (v1.0.0). See `planner/light-leg-take.ts`.
	 */
	readonly takerHedgeBandShares?: number | undefined;
	/**
	 * Optional `v1`/`v2` hedge-cap basis (bug.5273). Absent: the `maxHedgePairSum` cap
	 * prices against the heavy token's whole-position VWAP. `"unmatched"`:
	 * against the highest lot price among the newest unmatched heavy shares (FIFO
	 * pairing), so every hedge fill locks a FIFO pair at or under the sum. Needs
	 * `engineVersion` "v1" or "v2" and `maxHedgePairSum`.
	 */
	readonly hedgeCapBasis?: "unmatched" | undefined;
	/**
	 * Opt-in `v2` opening top-bid-sum cap (`0 < maxOpenTopBidSum < 1`).
	 * When `(topA.bid + topB.bid) / scale > maxOpenTopBidSum`, flat/unverified
	 * markets refuse `pair_too_dear` (`open_top_bid_sum`); markets holding
	 * verifiable unmatched heavy inventory keep only the risk-reducing light
	 * hedge leg under `hedgeCapTicks`. Absent = disabled (`ABSENT_IS_OLD`).
	 */
	readonly maxOpenTopBidSum?: number | undefined;
	/**
	 * Opt-in `v2` opening L1 top-bid depth floor in USD per leg (`> 0`).
	 * Fails closed to `0` when `bestBid`/`bestBidShares` is missing or invalid.
	 * Hedge-exempt when carrying verifiable unmatched heavy inventory.
	 * Absent = disabled (`ABSENT_IS_OLD`).
	 */
	readonly minOpenBidDepthUsd?: number | undefined;
	/**
	 * Opt-in `v2` opening elapsed-minutes cap since `game.startedAtMs`
	 * (`0 < x <= 1_440`). When `(nowMs - startedAtMs) / 60_000 > maxOpenElapsedMinutes`,
	 * flat/unverified markets refuse `game_over` (`open_late_game`); markets holding
	 * verifiable unmatched heavy inventory keep only the risk-reducing light hedge
	 * leg under `hedgeCapTicks`. Absent = disabled (`ABSENT_IS_OLD`).
	 */
	readonly maxOpenElapsedMinutes?: number | undefined;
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

export interface MarketMakerQuote {
	readonly tokenId: string;
	readonly outcome: string;
	readonly level: number;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
}

/**
 * One fill-or-kill taker BUY of the light leg at its best ask. The
 * runtime sends it with the taker opt-in; it never rests.
 */
export interface MarketMakerTake {
	readonly tokenId: string;
	readonly outcome: string;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
	/** Unmatched shares in the market before this take, for logs. */
	readonly unmatchedBefore: number;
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
	/**
	 * Set (true) only when `hedgeCapBasis` is `"unmatched"` and the heavy token's
	 * lots were missing or did not sum to its holding, so the whole-token cap
	 * applied (bug.5273). Absent otherwise.
	 */
	readonly hedgeLotsUnknown?: true;
	/**
	 * Set (true) only when `hedgeCapBasis` is `"unmatched"` and the cap lowered the
	 * hedge bid (bug.5273 mechanism read). Absent otherwise, so key-absent plans
	 * keep their diagnostics.
	 */
	readonly hedgeCapBound?: true;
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
	/** Light-leg takes: at most one; empty unless `takerHedgeBandShares` is set. */
	readonly takes: readonly MarketMakerTake[];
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
		takes: [],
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
		takes: [],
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

function hasPurgedV1Knob(config: MarketMakerConfig): boolean {
	return (
		config.cancelP95Ms !== undefined ||
		config.filledLegPauseMs !== undefined ||
		config.requoteTicks !== undefined ||
		config.velocityPauseCents !== undefined ||
		config.skewSharesPerTick !== undefined ||
		config.takerHedgeBandShares !== undefined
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
			config.engineVersion === "v1" ||
			config.engineVersion === "v2") &&
		(config.engineVersion !== "v2" || !hasPurgedV1Knob(config)) &&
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
		(config.postScorePauseMs === undefined ||
			(Number.isInteger(config.postScorePauseMs) &&
				config.postScorePauseMs >= 0 &&
				config.postScorePauseMs <= 60_000)) &&
		(config.depthCollapsePauseMs === undefined ||
			(Number.isInteger(config.depthCollapsePauseMs) &&
				config.depthCollapsePauseMs >= 0 &&
				config.depthCollapsePauseMs <=
					MARKET_MAKER_DEPTH_COLLAPSE_MAX_PAUSE_MS)) &&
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
		(config.skewSharesPerTick === undefined ||
			finitePositive(config.skewSharesPerTick)) &&
		(config.takerHedgeBandShares === undefined ||
			(finiteNonNegative(config.takerHedgeBandShares) &&
				config.engineVersion === "v1")) &&
		(config.hedgeCapBasis === undefined ||
			(config.hedgeCapBasis === "unmatched" &&
				(config.engineVersion === "v1" || config.engineVersion === "v2") &&
				config.maxHedgePairSum !== undefined)) &&
		(config.engineVersion !== "v2" ||
			config.maxHedgePairSum === undefined ||
			config.hedgeCapBasis === "unmatched") &&
		(config.maxOpenTopBidSum === undefined ||
			(typeof config.maxOpenTopBidSum === "number" &&
				Number.isFinite(config.maxOpenTopBidSum) &&
				config.maxOpenTopBidSum > 0 &&
				config.maxOpenTopBidSum < 1 &&
				config.engineVersion === "v2")) &&
		(config.minOpenBidDepthUsd === undefined ||
			(finitePositive(config.minOpenBidDepthUsd) &&
				config.engineVersion === "v2")) &&
		(config.maxOpenElapsedMinutes === undefined ||
			(finitePositive(config.maxOpenElapsedMinutes) &&
				config.maxOpenElapsedMinutes <= 1_440 &&
				config.engineVersion === "v2"))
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

/**
 * Symmetric `v2` pricing (bug.5337, bug.5340): exact float mid from A when A's
 * spread is tight, else complement of B's mid; both legs sit the same
 * `halfSpreadTicks` below their respective exact mid, floored to the tick and
 * clamped to each leg's live best bid (`top.bid`):
 *   halfSpreadTicks = max(0.5, ((1 - pairSum) / 2) * scale, (minHalfSpreadCents / 100) * scale).
 * Eliminates the `v0` `legBidTicks` 0.1c / 1.9c asymmetry on `scale=1000` markets
 * and unlocks RN1 `at_bb` quoting on `1c` books (`pairSum: 0.99`) while preserving
 * `bidA + bidB <= pairSum * scale` for `pairSum <= 1` and `SAME_RULE_NO_CHURN`
 * (since `staleOwnedBids` calls `pricePairBids`, which wraps `v2LegBidTicks`).
 */
export function v2LegBidTicks(
	topA: TickTop,
	topB: TickTop,
	scale: number,
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents"> &
		Partial<Pick<MarketMakerConfig, "minHalfSpreadCents">>,
): {
	readonly fairATicks: number;
	readonly fairSource: "mid_a" | "complement_b";
	readonly bidTicks: readonly [number, number];
} | null {
	const withinSpread = (ticks: number) =>
		(ticks * 100) / scale <= config.maxSpreadCents + EPS;
	let midATicks: number;
	let fairSource: "mid_a" | "complement_b";
	if (withinSpread(topA.ask - topA.bid)) {
		midATicks = (topA.bid + topA.ask) / 2;
		fairSource = "mid_a";
	} else if (withinSpread(topB.ask - topB.bid)) {
		midATicks = (2 * scale - topB.bid - topB.ask) / 2;
		fairSource = "complement_b";
	} else {
		return null;
	}
	const midBTicks = scale - midATicks;
	const halfSpreadTicks = Math.max(
		0.5,
		((1 - config.pairSum) / 2) * scale,
		config.minHalfSpreadCents !== undefined
			? (config.minHalfSpreadCents / 100) * scale
			: 0,
	);
	return {
		fairATicks: midATicks,
		fairSource,
		bidTicks: [
			Math.min(topA.bid, Math.floor(midATicks - halfSpreadTicks + TICK_EPS)),
			Math.min(topB.bid, Math.floor(midBTicks - halfSpreadTicks + TICK_EPS)),
		],
	};
}

export type PairHeldSide = {
	shares: number;
	costUsdc: number;
	/** Lots of every holding of the token, in holding order; undefined if any holding has none. */
	lots?: readonly MarketMakerHoldingLot[];
};
export type PairHeld = readonly [PairHeldSide, PairHeldSide];

/** Unmatched shares at or under this count as flat for the lot-based hedge cap. */
const HEDGE_LOT_FLAT_EPS = CAP_DUST_SHARES;
/** Relative tolerance when lots must sum to their holding. */
const HEDGE_LOT_SUM_TOLERANCE = 1e-6;

/**
 * Heavy-side price basis for `hedgeCapBasis: "unmatched"`: the highest lot
 * price among the newest `unmatched` shares (FIFO: the oldest `held - unmatched`
 * shares are matched). A lot enters the window only above `HEDGE_LOT_FLAT_EPS`
 * shares, so CLOB rounding slivers never pull in a neighbour lot; if no lot
 * clears `HEDGE_LOT_FLAT_EPS` (e.g., `unmatched > 0.05` split across multiple
 * sub-`0.05` partial fills), fall back to the highest lot price with
 * `inWindow > EPS` so the heavy basis is never understated. Null when the lots
 * are missing or do not sum to the holding.
 */
export function unmatchedHeavyBasis(
	heavy: PairHeldSide,
	unmatched: number,
): number | null {
	const lots = heavy.lots;
	if (lots === undefined || lots.length === 0) return null;
	let total = 0;
	for (const lot of lots) {
		if (!(lot.shares > 0) || !finiteNonNegative(lot.costUsdc)) return null;
		total += lot.shares;
	}
	if (Math.abs(total - heavy.shares) > HEDGE_LOT_SUM_TOLERANCE * heavy.shares) {
		return null;
	}
	let remaining = unmatched;
	let basis: number | null = null;
	let fallbackBasis: number | null = null;
	for (let i = lots.length - 1; i >= 0 && remaining > 0; i--) {
		const lot = lots[i] as MarketMakerHoldingLot;
		const inWindow = Math.min(lot.shares, remaining);
		remaining -= inWindow;
		if (inWindow > EPS) {
			const price = lot.costUsdc / lot.shares;
			fallbackBasis =
				fallbackBasis === null ? price : Math.max(fallbackBasis, price);
			if (inWindow > HEDGE_LOT_FLAT_EPS) {
				basis = basis === null ? price : Math.max(basis, price);
			}
		}
	}
	if (basis !== null) return basis;
	if (fallbackBasis !== null) return fallbackBasis;
	const newest = lots[lots.length - 1] as MarketMakerHoldingLot;
	return newest.costUsdc / newest.shares;
}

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

/**
 * Cent-consistent minimum `v1` fair offset in ticks: `1c` on `scale=100` (`1` tick)
 * and `scale=1000` (`10` ticks), floored to `<= (1/100)*scale` on non-decimal scales
 * and `>= 1` tick on coarse scales (e.g. `scale=10`). Fixes the `0.9c` sub-cent
 * drift gap in `isV1BidStale` while keeping `scale=100` skewed-order parity intact
 * (enforcing `hCents/100` for `hCents >= 2` would break skewed light-leg holds).
 */
export function minV1FairOffsetTicks(scale: number): number {
	return Math.max(1, Math.floor(scale / 100 + TICK_EPS));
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
		effectiveFair - limitPrice < minV1FairOffsetTicks(scale) / scale - EPS ||
		bestAskTicks <= orderTicks
	);
}

/**
 * Hard bound on unmatched inventory (`v1`/`v2`, bug.5325, bug.5344): withhold
 * a side when filling one full order of `orderSize` shares would push unmatched
 * shares past `cap` beyond `dustShares` fill-rounding dust. Flat sides
 * (`unmatched <= flatEps`) stay eligible so `size > inventoryCap` still refuses
 * `below_floor` (`inventory_cap_floor`) instead of quoting one leg.
 */
function sideExceedsInventoryCap(
	unmatched: number,
	orderSize: number,
	cap: number,
	dustShares = LEGACY_CAP_DUST_SHARES,
): boolean {
	const flatEps = dustShares === CAP_DUST_SHARES ? CAP_DUST_SHARES : EPS;
	return unmatched > flatEps && unmatched + orderSize > cap + dustShares;
}

function commonOrderSizeFor(
	baseSizeShares: number,
	sides: readonly {
		readonly meta?: MarketMakerTokenMetadata | null | undefined;
		readonly bidTicks: number;
	}[],
	scale: number,
): number {
	let maxShares = baseSizeShares;
	for (const side of sides) {
		if (side.meta && side.bidTicks >= 1) {
			maxShares = Math.max(
				maxShares,
				floorSharesForPrice(side.meta, fromTicks(side.bidTicks, scale)),
			);
		}
	}
	return Math.ceil(maxShares - EPS);
}

function applyInventorySkewV1(
	baseBids: readonly [number, number],
	unmatchedShares: readonly [number, number],
	capDenom: number,
	rawFairTicks: readonly [number, number],
	pairSum: number,
	scale: number,
	heavyWithheld: boolean,
	skewSharesPerTick?: number,
): [number, number] {
	const skewedBids: [number, number] = [baseBids[0], baseBids[1]];
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > EPS ? 0 : unmatchedShares[1] > EPS ? 1 : null;
	const leanSet = skewSharesPerTick !== undefined && skewSharesPerTick > EPS;
	if (heavyIdx === null || (!leanSet && !(capDenom > EPS))) {
		return skewedBids;
	}
	const lightIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
	const skewTicks = leanSet
		? Math.round(unmatchedShares[heavyIdx] / (skewSharesPerTick as number))
		: Math.round((2 * unmatchedShares[heavyIdx]) / capDenom);
	if (skewTicks <= 0) return skewedBids;
	const heavyBid = baseBids[heavyIdx] - skewTicks;
	const maxLightTicks = Math.floor(
		rawFairTicks[lightIdx] - minV1FairOffsetTicks(scale) + TICK_EPS,
	);
	const pairSumTicks = Math.floor(pairSum * scale + TICK_EPS);
	const lightBounds = [baseBids[lightIdx] + skewTicks, maxLightTicks];
	if (!heavyWithheld) {
		lightBounds.push(pairSumTicks - heavyBid);
	}
	skewedBids[heavyIdx] = heavyBid;
	skewedBids[lightIdx] = Math.min(...lightBounds);
	return skewedBids;
}

function computeHedgeCap(
	held: PairHeld,
	unmatchedShares: readonly [number, number],
	scale: number,
	config: Partial<
		Pick<
			MarketMakerConfig,
			"engineVersion" | "maxHedgePairSum" | "hedgeCapBasis"
		>
	>,
): {
	readonly heavyIdx: 0 | 1 | null;
	readonly hedgeCapTicks: number | null;
	readonly hedgeLotsUnknown: boolean;
} {
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > EPS ? 0 : unmatchedShares[1] > EPS ? 1 : null;
	let hedgeCapTicks: number | null = null;
	let hedgeLotsUnknown = false;
	// Under `v2` or `hedgeCapBasis: "unmatched"` (bug.5273, bug.5344), unmatched
	// shares at or under `CAP_DUST_SHARES` (0.05) are CLOB rounding dust, so the
	// market counts as flat and takes no hedge cap.
	const flatForLotCap =
		(config.engineVersion === "v2" || config.hedgeCapBasis === "unmatched") &&
		heavyIdx !== null &&
		unmatchedShares[heavyIdx] <= dustSharesFor(config);
	if (
		config.maxHedgePairSum !== undefined &&
		heavyIdx !== null &&
		held[heavyIdx].shares > EPS &&
		!flatForLotCap
	) {
		const lotBasis =
			config.hedgeCapBasis === "unmatched"
				? unmatchedHeavyBasis(held[heavyIdx], unmatchedShares[heavyIdx])
				: null;
		if (config.hedgeCapBasis === "unmatched" && lotBasis === null) {
			hedgeLotsUnknown = true;
		}
		const heavyVwap =
			lotBasis ?? held[heavyIdx].costUsdc / held[heavyIdx].shares;
		hedgeCapTicks = Math.floor(
			(config.maxHedgePairSum - heavyVwap) * scale + TICK_EPS,
		);
	}
	return { heavyIdx, hedgeCapTicks, hedgeLotsUnknown };
}

function applyHedgeCapToTicks(
	bidTicks: [number, number],
	heavyIdx: 0 | 1 | null,
	hedgeCapTicks: number | null,
	hedgeCapBasis: MarketMakerConfig["hedgeCapBasis"],
): boolean {
	if (hedgeCapTicks === null || heavyIdx === null) return false;
	const lightIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
	const capBound =
		hedgeCapBasis === "unmatched" && bidTicks[lightIdx] > hedgeCapTicks;
	bidTicks[lightIdx] = Math.min(bidTicks[lightIdx], hedgeCapTicks);
	return capBound;
}

function pricePairBidsV1(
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
				| "cancelP95Ms"
				| "sizeShares"
				| "inventoryCapShares"
				| "minHalfSpreadCents"
				| "maxHedgePairSum"
				| "skewSharesPerTick"
				| "hedgeCapBasis"
			>
		>,
	nowMs?: number,
): PairPricingResult | null {
	const rawHCents = cancelOffsetCentsV1(config.cancelP95Ms);
	if (rawHCents === null) return null;
	const hCents = Math.max(rawHCents, config.minHalfSpreadCents ?? 1);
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
	const effectiveFairTicks = asymmetricCancelFairTicks(smoothed, scale);
	const baseBids: readonly [number, number] = [
		Math.floor(effectiveFairTicks[0] - hTicks + TICK_EPS),
		Math.floor(effectiveFairTicks[1] - hTicks + TICK_EPS),
	];
	const capDenom =
		config.inventoryCapShares ?? DEFAULT_MARKET_MAKER_CONFIG.inventoryCapShares;
	const baseSizeShares =
		config.sizeShares ?? DEFAULT_MARKET_MAKER_CONFIG.sizeShares;
	const { heavyIdx, hedgeCapTicks, hedgeLotsUnknown } = computeHedgeCap(
		held,
		unmatchedShares,
		scale,
		config,
	);
	// Settle `heavyWithheld`, `pairSumTicks - heavyBid`, and `hedgeCapTicks`
	// together (at most 2 passes): if a clamped bid lifts the common order size
	// past `cap - unmatched`, withhold the heavy leg and re-price the light leg
	// without `pairSumTicks - heavyBid` (bug.5325).
	const priceFor = (withheld: boolean) => {
		const ticks = applyInventorySkewV1(
			baseBids,
			unmatchedShares,
			capDenom,
			effectiveFairTicks,
			config.pairSum,
			scale,
			withheld,
			config.skewSharesPerTick,
		);
		const capBound = applyHedgeCapToTicks(
			ticks,
			heavyIdx,
			hedgeCapTicks,
			config.hedgeCapBasis,
		);
		return { bidTicks: ticks, hedgeCapBound: capBound };
	};
	const dustShares = dustSharesFor(config);
	let heavyWithheld =
		heavyIdx !== null &&
		sideExceedsInventoryCap(
			unmatchedShares[heavyIdx],
			Math.ceil(baseSizeShares - EPS),
			capDenom,
			dustShares,
		);
	let settled = priceFor(heavyWithheld);
	if (heavyIdx !== null && !heavyWithheld) {
		const orderSizeWithBoth = commonOrderSizeFor(
			baseSizeShares,
			[
				{ meta: tokens[0].metadata, bidTicks: settled.bidTicks[0] },
				{ meta: tokens[1].metadata, bidTicks: settled.bidTicks[1] },
			],
			scale,
		);
		if (
			sideExceedsInventoryCap(
				unmatchedShares[heavyIdx],
				orderSizeWithBoth,
				capDenom,
				dustShares,
			)
		) {
			heavyWithheld = true;
			settled = priceFor(true);
		}
	}
	const { bidTicks, hedgeCapBound } = settled;
	const heavyWithheldIdx: 0 | 1 | null = heavyWithheld ? heavyIdx : null;
	// A set lean that pushes the heavy bid below one tick withholds that leg
	// (`lean_floor`) so the hedging leg keeps quoting; unset keeps v1.0.0.
	// Only the lean itself counts: a base bid already below one tick, or a
	// leg the hard cap withholds anyway, keeps its v1.0.0 outcome and detail.
	const leanFloorIdx: 0 | 1 | null =
		config.skewSharesPerTick !== undefined &&
		config.skewSharesPerTick > EPS &&
		heavyIdx !== null &&
		!heavyWithheld &&
		baseBids[heavyIdx] >= 1 &&
		bidTicks[heavyIdx] < 1
			? heavyIdx
			: null;
	const bothActive = heavyWithheldIdx === null && leanFloorIdx === null;
	return {
		fairATicks: smoothed.rawFairATicks,
		effectiveFairTicks,
		fairSource: smoothed.fairSource,
		midRangeTicks: smoothed.maxMidTicks - smoothed.minMidTicks,
		held,
		unmatchedShares,
		capDenom,
		heavyWithheldIdx,
		capTicks: [null, null],
		hedgeCapTicks,
		...(hedgeLotsUnknown ? { hedgeLotsUnknown: true as const } : {}),
		...(hedgeCapBound ? { hedgeCapBound: true as const } : {}),
		leanFloorIdx,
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
	const useRealizedCap = config.realizedLegCap ?? true;
	const capTicks: readonly (number | null)[] = ([0, 1] as const).map(
		(index) => {
			const heavyIdxForCap: 0 | 1 = index === 0 ? 1 : 0;
			const heavy = held[heavyIdxForCap];
			const light = held[index];
			const unmatched = unmatchedShares[heavyIdxForCap];
			if (!useRealizedCap || !(unmatched > EPS)) return null;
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
	readonly heavyWithheldIdx?: 0 | 1 | null;
	/** `v2`: `fairA` is outside `[minFairPrice, maxFairPrice]` while holding verifiable unmatched heavy inventory; heavy leg is withheld so only the capped light-leg hedge may quote. */
	readonly extremeOddsHedgeOnly?: true;
	/** `v2`: `(topA.bid + topB.bid) / scale > maxOpenTopBidSum`. */
	readonly openBookTooTight?: true;
	/** `v2`: `openBookTooTight` while holding verifiable unmatched heavy inventory; heavy leg is withheld so only the capped light-leg hedge may quote. */
	readonly openBookTightHedgeOnly?: true;
	/** `v2`: `min(topBidUsdA, topBidUsdB) < minOpenBidDepthUsd`. */
	readonly openBidDepthTooThin?: true;
	/** `v2`: `openBidDepthTooThin` while holding verifiable unmatched heavy inventory; heavy leg is withheld so only the capped light-leg hedge may quote. */
	readonly openBidDepthThinHedgeOnly?: true;
	/** `v2`: `(nowMs - startedAtMs) / 60_000 > maxOpenElapsedMinutes`. */
	readonly openLateGame?: true;
	/** `v2`: `openLateGame` while holding verifiable unmatched heavy inventory; heavy leg is withheld so only the capped light-leg hedge may quote. */
	readonly openLateGameHedgeOnly?: true;
	readonly capTicks: readonly (number | null)[];
	readonly hedgeCapTicks: number | null;
	/** `hedgeCapBasis` "unmatched" fell back to the whole-token cap: lots missing or inconsistent. */
	readonly hedgeLotsUnknown?: true;
	/** `hedgeCapBasis` "unmatched": the lot cap lowered the hedge bid. */
	readonly hedgeCapBound?: true;
	readonly cappedExceedsPairSum: boolean;
	readonly bidTicks: readonly [number, number];
	/** `v1` with `skewSharesPerTick`: the heavy leg leaned below one tick. */
	readonly leanFloorIdx?: 0 | 1 | null;
};

/**
 * Stripped RN1-core pricing (`engineVersion: "v2"`, task.1791071262, bug.5337,
 * task.1791071297, task.1791071300): symmetric `v2LegBidTicks` floor quote
 * (with optional `minHalfSpreadCents`, zero smoothed fair, latency offset, or
 * skew), inventory-aware light-leg hedge step-up up to `top.bid` /
 * `hedgeCapTicks` (only when `hedgeCapTicks !== null && !hedgeLotsUnknown`),
 * `extreme_odds` hedge-only withholding (`extremeOddsHedgeOnly`), and 2-pass
 * hard `sideExceedsInventoryCap` withholding (`BOUNDED_LOSS_FIRST`, bug.5325).
 */
/**
 * Shared `v2` elapsed-minutes check used by both `planTwoSidedQuotes` and
 * `staleOwnedBids` so `SAME_RULE_NO_CHURN` holds for hedge-exempt quotes.
 */
export function isOpenLateGame(
	game: Pick<MarketMakerGameState, "startedAtMs"> | null | undefined,
	nowMs: number,
	config: Partial<
		Pick<MarketMakerConfig, "engineVersion" | "maxOpenElapsedMinutes">
	>,
): boolean {
	if (
		config.engineVersion !== "v2" ||
		config.maxOpenElapsedMinutes === undefined ||
		game === null ||
		game === undefined ||
		game.startedAtMs === null ||
		!Number.isFinite(game.startedAtMs)
	) {
		return false;
	}
	return (
		(nowMs - game.startedAtMs) / 60_000 > config.maxOpenElapsedMinutes + EPS
	);
}

function pricePairBidsV2(
	tokens: readonly [
		Pick<MarketMakerTokenFacts, "tokenId"> &
			Partial<Pick<MarketMakerTokenFacts, "book" | "metadata">>,
		Pick<MarketMakerTokenFacts, "tokenId"> &
			Partial<Pick<MarketMakerTokenFacts, "book" | "metadata">>,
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
				| "sizeShares"
				| "inventoryCapShares"
				| "minHalfSpreadCents"
				| "maxHedgePairSum"
				| "hedgeCapBasis"
				| "minFairPrice"
				| "maxFairPrice"
				| "maxOpenTopBidSum"
				| "minOpenBidDepthUsd"
			>
		>,
	openLateGame?: boolean,
): PairPricingResult | null {
	const legs = v2LegBidTicks(topA, topB, scale, config);
	if (legs === null) return null;
	const capDenom =
		config.inventoryCapShares ?? DEFAULT_MARKET_MAKER_CONFIG.inventoryCapShares;
	const baseSizeShares =
		config.sizeShares ?? DEFAULT_MARKET_MAKER_CONFIG.sizeShares;
	const { heavyIdx, hedgeCapTicks, hedgeLotsUnknown } = computeHedgeCap(
		held,
		unmatchedShares,
		scale,
		{ ...config, engineVersion: "v2" },
	);
	const fairA = fromTicksFlexible(legs.fairATicks, scale);
	const isExtremeOdds =
		(config.minFairPrice !== undefined && fairA < config.minFairPrice - EPS) ||
		(config.maxFairPrice !== undefined && fairA > config.maxFairPrice + EPS);
	const extremeOddsHedgeOnly =
		isExtremeOdds &&
		heavyIdx !== null &&
		hedgeCapTicks !== null &&
		!hedgeLotsUnknown;
	const topBidSum = (topA.bid + topB.bid) / scale;
	const openBookTooTight =
		config.maxOpenTopBidSum !== undefined &&
		topBidSum > config.maxOpenTopBidSum + EPS;
	const openBookTightHedgeOnly =
		openBookTooTight &&
		heavyIdx !== null &&
		hedgeCapTicks !== null &&
		!hedgeLotsUnknown;
	const topBidUsd = (
		book: MarketMakerBookTop | null | undefined,
		top: TickTop,
	): number => {
		const bidSh = book?.bestBidShares;
		if (
			!book ||
			book.bestBid === null ||
			bidSh === null ||
			bidSh === undefined ||
			!Number.isFinite(bidSh) ||
			bidSh <= 0
		) {
			return 0;
		}
		return (top.bid / scale) * bidSh;
	};
	const openBidDepthTooThin =
		config.minOpenBidDepthUsd !== undefined &&
		Math.min(topBidUsd(tokens[0].book, topA), topBidUsd(tokens[1].book, topB)) <
			config.minOpenBidDepthUsd - EPS;
	const openBidDepthThinHedgeOnly =
		openBidDepthTooThin &&
		heavyIdx !== null &&
		hedgeCapTicks !== null &&
		!hedgeLotsUnknown;
	const openLateGameActive = openLateGame === true;
	const openLateGameHedgeOnly =
		openLateGameActive &&
		heavyIdx !== null &&
		hedgeCapTicks !== null &&
		!hedgeLotsUnknown;
	const priceFor = (
		withheld: boolean,
	): { bidTicks: [number, number]; hedgeCapBound: boolean } => {
		const bidTicks: [number, number] = [legs.bidTicks[0], legs.bidTicks[1]];
		if (heavyIdx !== null && hedgeCapTicks !== null && !hedgeLotsUnknown) {
			const lightIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
			const lightTopBid = lightIdx === 0 ? topA.bid : topB.bid;
			const pairSumTicks = Math.floor(config.pairSum * scale + TICK_EPS);
			const desiredLight = withheld
				? lightTopBid
				: Math.min(lightTopBid, pairSumTicks - bidTicks[heavyIdx]);
			bidTicks[lightIdx] = Math.max(bidTicks[lightIdx], desiredLight);
		}
		const hedgeCapBound = applyHedgeCapToTicks(
			bidTicks,
			heavyIdx,
			hedgeCapTicks,
			config.hedgeCapBasis,
		);
		return { bidTicks, hedgeCapBound };
	};
	let heavyWithheld =
		extremeOddsHedgeOnly ||
		openLateGameHedgeOnly ||
		openBookTightHedgeOnly ||
		openBidDepthThinHedgeOnly ||
		(heavyIdx !== null &&
			sideExceedsInventoryCap(
				unmatchedShares[heavyIdx],
				Math.ceil(baseSizeShares - EPS),
				capDenom,
				CAP_DUST_SHARES,
			));
	let settled = priceFor(heavyWithheld);
	if (heavyIdx !== null && !heavyWithheld) {
		const orderSizeWithBoth = commonOrderSizeFor(
			baseSizeShares,
			[
				{ meta: tokens[0].metadata, bidTicks: settled.bidTicks[0] },
				{ meta: tokens[1].metadata, bidTicks: settled.bidTicks[1] },
			],
			scale,
		);
		if (
			sideExceedsInventoryCap(
				unmatchedShares[heavyIdx],
				orderSizeWithBoth,
				capDenom,
				CAP_DUST_SHARES,
			)
		) {
			heavyWithheld = true;
			settled = priceFor(true);
		}
	}
	const { bidTicks, hedgeCapBound } = settled;
	const heavyWithheldIdx: 0 | 1 | null = heavyWithheld ? heavyIdx : null;
	const bothActive = heavyWithheldIdx === null;
	return {
		fairATicks: legs.fairATicks,
		effectiveFairTicks: [legs.fairATicks, scale - legs.fairATicks],
		fairSource: legs.fairSource,
		midRangeTicks: null,
		held,
		unmatchedShares,
		capDenom,
		heavyWithheldIdx,
		...(extremeOddsHedgeOnly ? { extremeOddsHedgeOnly: true as const } : {}),
		...(openBookTooTight ? { openBookTooTight: true as const } : {}),
		...(openBookTightHedgeOnly
			? { openBookTightHedgeOnly: true as const }
			: {}),
		...(openBidDepthTooThin ? { openBidDepthTooThin: true as const } : {}),
		...(openBidDepthThinHedgeOnly
			? { openBidDepthThinHedgeOnly: true as const }
			: {}),
		...(openLateGameActive ? { openLateGame: true as const } : {}),
		...(openLateGameHedgeOnly ? { openLateGameHedgeOnly: true as const } : {}),
		capTicks: [null, null],
		hedgeCapTicks,
		...(hedgeLotsUnknown ? { hedgeLotsUnknown: true as const } : {}),
		...(hedgeCapBound ? { hedgeCapBound: true as const } : {}),
		cappedExceedsPairSum:
			bothActive && (bidTicks[0] + bidTicks[1]) / scale > config.pairSum + EPS,
		bidTicks,
	};
}

/**
 * Pure stateless sliding-pause check for dual-leg 2c bid-depth collapse
 * (`dc2_both`, task.1791071304). No 256-entry deque cap so dropping frames
 * `< nowMs - MARKET_MAKER_BOOK_WINDOW_MS` never creates a phantom retrigger.
 */
export function isDepthCollapsePauseActive(
	tokenA: Pick<MarketMakerTokenFacts, "bookHistory">,
	tokenB: Pick<MarketMakerTokenFacts, "bookHistory">,
	nowMs: number,
	pauseMs: number | undefined,
): boolean {
	if (pauseMs === undefined || !Number.isFinite(pauseMs) || pauseMs <= 0) {
		return false;
	}
	if (
		!Array.isArray(tokenA.bookHistory) ||
		!Array.isArray(tokenB.bookHistory)
	) {
		return false;
	}
	const cutoffHistoryMs = nowMs - MARKET_MAKER_BOOK_WINDOW_MS;
	const extract = (
		history: readonly MarketMakerBookFrame[],
		leg: 0 | 1,
	): Array<{ ts: number; depth: number; leg: 0 | 1 }> => {
		const out: Array<{ ts: number; depth: number; leg: 0 | 1 }> = [];
		for (const f of history) {
			if (
				Number.isFinite(f.observedAtMs) &&
				f.observedAtMs <= nowMs &&
				f.observedAtMs >= cutoffHistoryMs &&
				typeof f.bidDepthWithin2c === "number" &&
				Number.isFinite(f.bidDepthWithin2c) &&
				f.bidDepthWithin2c >= 0
			) {
				out.push({ ts: f.observedAtMs, depth: f.bidDepthWithin2c, leg });
			}
		}
		return out;
	};
	const framesA = extract(tokenA.bookHistory, 0);
	const framesB = extract(tokenB.bookHistory, 1);
	if (framesA.length < 2 || framesB.length < 2) return false;
	const merged = [...framesA, ...framesB].sort(
		(a, b) => a.ts - b.ts || a.leg - b.leg,
	);
	type LegState = {
		cur: { ts: number; depth: number } | null;
		deque: Array<{ ts: number; depth: number }>;
		lastTs: number | null;
	};
	const stateA: LegState = { cur: null, deque: [], lastTs: null };
	const stateB: LegState = { cur: null, deque: [], lastTs: null };
	const prune = (dq: Array<{ ts: number; depth: number }>, cutoff: number) => {
		while (dq.length > 0 && (dq[0] as { ts: number }).ts < cutoff) {
			dq.shift();
		}
	};
	for (const frame of merged) {
		const { ts, depth, leg } = frame;
		const state = leg === 0 ? stateA : stateB;
		const other = leg === 0 ? stateB : stateA;
		if (state.lastTs !== null && ts < state.lastTs) {
			state.cur = null;
			state.deque.length = 0;
		}
		state.lastTs = ts;
		const cutoff = ts - MARKET_MAKER_DEPTH_COLLAPSE_WINDOW_MS;
		const dq = state.deque;
		prune(dq, cutoff);
		const updatingRef = dq.length > 0 ? (dq[0] as { depth: number }).depth : null;
		while (
			dq.length > 0 &&
			(dq[dq.length - 1] as { depth: number }).depth <= depth
		) {
			dq.pop();
		}
		dq.push({ ts, depth });
		state.cur = { ts, depth };
		prune(other.deque, cutoff);
		if (stateA.cur === null || stateB.cur === null) continue;
		const ageA = ts - stateA.cur.ts;
		const ageB = ts - stateB.cur.ts;
		if (
			ageA < 0 ||
			ageA > MARKET_MAKER_DEPTH_COLLAPSE_WINDOW_MS ||
			ageB < 0 ||
			ageB > MARKET_MAKER_DEPTH_COLLAPSE_WINDOW_MS
		) {
			continue;
		}
		const otherRef =
			other.deque.length > 0
				? (other.deque[0] as { depth: number }).depth
				: null;
		const refA = leg === 0 ? updatingRef : otherRef;
		const refB = leg === 0 ? otherRef : updatingRef;
		if (refA === null || refA <= 0 || refB === null || refB <= 0) continue;
		const dropA = (refA - stateA.cur.depth) / refA;
		const dropB = (refB - stateB.cur.depth) / refB;
		if (
			dropA >= MARKET_MAKER_DEPTH_COLLAPSE_DROP_RATIO &&
			dropB >= MARKET_MAKER_DEPTH_COLLAPSE_DROP_RATIO &&
			nowMs - ts < pauseMs
		) {
			return true;
		}
	}
	return false;
}

/**
 * Pure leg bid pricing shared by `planTwoSidedQuotes` and `v2` `staleOwnedBids`.
 * - `"v0"` (default): `legBidTicks` + optional `realizedLegCap`.
 * - `"v1"`: 5 s median fair, latency offset `h` (floored by `minHalfSpreadCents`),
 *   linear skew (`round(2*n/cap)`, or `round(n/skewSharesPerTick)` when set),
 *   optional `maxHedgePairSum` cap, and `capTicks = [null, null]`.
 * - `"v2"`: stripped RN1 core — symmetric `v2LegBidTicks` (optional
 *   `minHalfSpreadCents`) + hard inventory cap + optional `maxHedgePairSum`
 *   (`hedgeCapBasis: "unmatched"`).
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
				| "inventoryCapShares"
				| "realizedLegCap"
				| "minHalfSpreadCents"
				| "maxHedgePairSum"
				| "hedgeCapBasis"
				| "skewSharesPerTick"
				| "minFairPrice"
				| "maxFairPrice"
				| "maxOpenTopBidSum"
				| "minOpenBidDepthUsd"
			>
		>,
	nowMs?: number,
	openLateGame?: boolean,
): PairPricingResult | null {
	const sumHoldings = (tokenId: string) => {
		const rows = (account?.holdings ?? []).filter(
			(holding) =>
				holding.tokenId === tokenId &&
				finiteNonNegative(holding.shares) &&
				finiteNonNegative(holding.costUsdc),
		);
		const withLots =
			rows.length > 0 && rows.every((holding) => holding.lots !== undefined);
		return {
			shares: rows.reduce((sum, holding) => sum + holding.shares, 0),
			costUsdc: rows.reduce((sum, holding) => sum + holding.costUsdc, 0),
			...(withLots
				? { lots: rows.flatMap((holding) => holding.lots ?? []) }
				: {}),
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
	if (config.engineVersion === "v1") {
		return pricePairBidsV1(
			tokens,
			topA,
			topB,
			scale,
			held,
			unmatchedShares,
			config,
			nowMs,
		);
	}
	if (config.engineVersion === "v2") {
		return pricePairBidsV2(
			tokens,
			topA,
			topB,
			scale,
			held,
			unmatchedShares,
			config,
			openLateGame,
		);
	}
	return pricePairBidsV0(topA, topB, scale, held, unmatchedShares, config);
}

type RiskContextV1 = {
	readonly heavyTokenId: string | null;
	readonly lightTokenId: string | null;
	readonly heldUnhedgedCostUsd: number;
	readonly hedgeCapTicks: number | null;
	readonly scale: number;
};

function marketCapCeilingForQuotes(
	quotes: readonly MarketMakerQuote[],
	marketCapUsd: number,
	riskCtx: RiskContextV1 | null,
): number {
	const hedgingOnly =
		riskCtx !== null &&
		riskCtx.lightTokenId !== null &&
		quotes.length > 0 &&
		quotes.every((quote) => quote.tokenId === riskCtx.lightTokenId);
	return hedgingOnly ? 2 * marketCapUsd : marketCapUsd;
}

function settledViolatesCapsV1(
	settledQuotes: readonly MarketMakerQuote[],
	config: MarketMakerConfig,
	heldCostUsdc: number,
	riskCtx: RiskContextV1,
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
		marketCapCeilingForQuotes(settledQuotes, config.marketCapUsd, riskCtx) + EPS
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

/** Pure `poly.market-maker.two-sided` planner (`v0` / `v1` / `v2`). The runtime supplies `nowMs` and every fact. */
/**
 * The quote plan plus the light-leg take (`planner/light-leg-take.ts`).
 * With `takerHedgeBandShares` absent, `takes` is empty and the rest of the
 * plan is exactly the quote plan.
 */
export function planTwoSidedQuotes(
	input: MarketMakerInput,
	config: MarketMakerConfig,
): MarketMakerPlan {
	const plan = planQuotes(input, config);
	const takes = planLightLegTake(input, config, plan);
	if (takes.length === 0) return plan;
	// CANCEL_THEN_TAKE — a take frame quotes nothing and cancels every owned
	// order first, so the take cannot match our own resting bid and no light
	// bid can fill beside it. The runtime places the take only after those
	// cancels resolve without a fill; a fill they find re-plans.
	const cancels: MarketMakerCancel[] = input.ownOrders.map((order) => ({
		orderId: order.orderId,
		tokenId: order.tokenId,
		level: order.level,
		reason: "light_leg_take",
	}));
	cancels.sort(compareCancel);
	return {
		...plan,
		status: "ready",
		reason: "light_leg_take",
		detail: "unmatched_above_band",
		quotes: [],
		intents: [],
		cancels,
		takes,
	};
}

function planQuotes(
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
	const usesHardCaps = isV1 || isV2;
	if (isV1 && cancelOffsetCentsV1(config.cancelP95Ms) === null) {
		return refuse(
			input,
			"latency_too_slow",
			config.cancelP95Ms === undefined || config.cancelP95Ms === null
				? "missing_cancel_p95"
				: "cancel_p95_above_30s",
		);
	}
	const scoreChangedAtMs = input.game.scoreChangedAtMs;
	if (
		config.postScorePauseMs !== undefined &&
		config.postScorePauseMs > 0 &&
		typeof scoreChangedAtMs === "number" &&
		Number.isFinite(scoreChangedAtMs) &&
		nowMs >= scoreChangedAtMs &&
		nowMs - scoreChangedAtMs < config.postScorePauseMs
	) {
		return refuse(input, "post_score_pause", "score_changed");
	}
	if (
		isDepthCollapsePauseActive(
			tokenA,
			tokenB,
			nowMs,
			config.depthCollapsePauseMs,
		)
	) {
		return refuse(input, "depth_collapse_pause", "dual_bid_depth_collapse");
	}

	const spreadTicks = [topA.ask - topA.bid, topB.ask - topB.bid];
	const openLateGame = isOpenLateGame(input.game, nowMs, config);
	const pricedLegs = pricePairBids(
		[tokenA, tokenB],
		topA,
		topB,
		scale,
		input.account,
		config,
		nowMs,
		openLateGame,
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
		...(pricedLegs.hedgeLotsUnknown ? { hedgeLotsUnknown: true as const } : {}),
		...(pricedLegs.hedgeCapBound ? { hedgeCapBound: true as const } : {}),
	};
	const heldCostUsdc = roundUsdc(
		pricedLegs.held[0].costUsdc + pricedLegs.held[1].costUsdc,
	);
	if (
		isV1 &&
		config.velocityPauseCents !== undefined &&
		pricedLegs.midRangeTicks !== null &&
		pricedLegs.midRangeTicks / scale >= config.velocityPauseCents / 100 - EPS
	) {
		return refuse(input, "price_velocity_pause", "book_mid_swing", priced);
	}
	const fairA = fromTicksFlexible(fairATicks, scale);
	const extremeOdds =
		(config.minFairPrice !== undefined && fairA < config.minFairPrice - EPS) ||
		(config.maxFairPrice !== undefined && fairA > config.maxFairPrice + EPS);
	if (extremeOdds && !(isV2 && pricedLegs.extremeOddsHedgeOnly)) {
		return refuse(input, "extreme_odds", "fair_outside_band", priced);
	}
	if (isV2 && pricedLegs.openLateGame && !pricedLegs.openLateGameHedgeOnly) {
		return refuse(input, "game_over", "open_late_game", priced);
	}
	if (
		isV2 &&
		pricedLegs.openBookTooTight &&
		!pricedLegs.openBookTightHedgeOnly
	) {
		return refuse(input, "pair_too_dear", "open_top_bid_sum", priced);
	}
	if (
		isV2 &&
		pricedLegs.openBidDepthTooThin &&
		!pricedLegs.openBidDepthThinHedgeOnly
	) {
		return refuse(input, "pair_too_dear", "open_bid_depth_thin", priced);
	}
	const allSides = [
		{ token: tokenA, meta: metaA, top: topA, bidTicks: bidATicks },
		{ token: tokenB, meta: metaB, top: topB, bidTicks: bidBTicks },
	] as const;

	let activeSides: {
		token: MarketMakerTokenFacts;
		meta: MarketMakerTokenMetadata;
		top: { bid: number; ask: number };
		bidTicks: number;
	}[];
	let withheldTokenId: string | null = null;
	let size: number;
	let inventoryCap: number;

	if (usesHardCaps) {
		inventoryCap = capDenom ?? config.inventoryCapShares;
		const heavyWithheldIdx = pricedLegs.heavyWithheldIdx ?? null;
		const leanFloorIdx = pricedLegs.leanFloorIdx ?? null;
		activeSides = allSides.filter((side, index) => {
			const over = index === heavyWithheldIdx || index === leanFloorIdx;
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
		size = commonOrderSizeFor(config.sizeShares, activeSides, scale);
		for (const side of activeSides) {
			const price = fromTicks(side.bidTicks, scale);
			if (size < side.meta.minOrderShares - EPS) {
				return refuse(input, "below_floor", "min_order_shares", priced);
			}
			if (size * price < minOrderUsdcFor(side.meta) - EPS) {
				return refuse(input, "below_floor", "min_order_usdc", priced);
			}
		}
		const hedgeSide = activeSides[0];
		const hedgeReducesRisk =
			isV2 &&
			activeSides.length === 1 &&
			hedgeSide !== undefined &&
			heavyWithheldIdx !== null &&
			pricedLegs.hedgeCapTicks !== null &&
			!pricedLegs.hedgeLotsUnknown &&
			Math.max(0, size - unmatchedShares[heavyWithheldIdx]) <=
				unmatchedShares[heavyWithheldIdx] + CAP_DUST_SHARES &&
			size * fromTicks(hedgeSide.bidTicks, scale) <=
				unmatchedShares[heavyWithheldIdx] + CAP_DUST_SHARES;
		if (isV2 && pricedLegs.extremeOddsHedgeOnly && !hedgeReducesRisk) {
			return refuse(input, "extreme_odds", "fair_outside_band", priced);
		}
		if (isV2 && pricedLegs.openLateGameHedgeOnly && !hedgeReducesRisk) {
			return refuse(input, "game_over", "open_late_game", priced);
		}
		if (isV2 && pricedLegs.openBookTightHedgeOnly && !hedgeReducesRisk) {
			return refuse(input, "pair_too_dear", "open_top_bid_sum", priced);
		}
		if (isV2 && pricedLegs.openBidDepthThinHedgeOnly && !hedgeReducesRisk) {
			return refuse(input, "pair_too_dear", "open_bid_depth_thin", priced);
		}
		const hedgeFloorAllowed =
			hedgeReducesRisk &&
			heavyWithheldIdx !== null &&
			Math.max(0, size - unmatchedShares[heavyWithheldIdx]) <=
				inventoryCap + CAP_DUST_SHARES;
		if (size > inventoryCap + EPS && !hedgeFloorAllowed) {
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

	const pauseMs = isV1
		? (config.filledLegPauseMs ?? DEFAULT_FILLED_LEG_PAUSE_MS)
		: 0;
	const fillStamps = input.account.lastFillAtByToken ?? {};
	const pausedTokenIds = new Set<string>();
	let latestFillAtMs = Number.NEGATIVE_INFINITY;
	if (isV1) {
		for (const ts of Object.values(fillStamps)) {
			if (
				typeof ts === "number" &&
				Number.isFinite(ts) &&
				ts > latestFillAtMs
			) {
				latestFillAtMs = ts;
			}
		}
		for (const side of activeSides) {
			const lastFillAt = fillStamps[side.token.tokenId];
			if (
				typeof lastFillAt === "number" &&
				Number.isFinite(lastFillAt) &&
				nowMs - lastFillAt >= -FUTURE_SKEW_MS &&
				pauseMs > 0 &&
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
	const riskFlatEps =
		isV2 || config.hedgeCapBasis === "unmatched" ? CAP_DUST_SHARES : EPS;
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > riskFlatEps
			? 0
			: unmatchedShares[1] > riskFlatEps
				? 1
				: null;
	const heavyTokenId =
		heavyIdx === null ? null : allSides[heavyIdx].token.tokenId;
	const lightTokenId =
		heavyIdx === null ? null : allSides[heavyIdx === 0 ? 1 : 0].token.tokenId;
	// `unmatchedHeavyBasis` returns the max lot price in the newest unmatched
	// window (matching `computeHedgeCap`); fall back to whole-token VWAP only
	// when lots are missing or inconsistent.
	const heldUnhedgedCostUsd =
		heavyIdx !== null && pricedLegs.held[heavyIdx].shares > EPS
			? roundUsdc(
					unmatchedShares[heavyIdx] *
						((config.hedgeCapBasis === "unmatched"
							? unmatchedHeavyBasis(
									pricedLegs.held[heavyIdx],
									unmatchedShares[heavyIdx],
								)
							: null) ??
							pricedLegs.held[heavyIdx].costUsdc /
								pricedLegs.held[heavyIdx].shares),
				)
			: 0;
	const riskCtxV1: RiskContextV1 | null = usesHardCaps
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
	if (
		usesHardCaps &&
		config.maxUnhedgedCostUsd !== undefined &&
		quotes.length > 0
	) {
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

	// Rule 4/5 (cap) — v1/v2 exempt hedging-only light-leg quotes up to 2*marketCapUsd; v0 enforces 1*marketCapUsd strictly.
	if (!usesHardCaps) {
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
			? isV1 && (pricedLegs.leanFloorIdx ?? null) !== null
				? "lean_floor"
				: isV2 && pricedLegs.extremeOddsHedgeOnly
					? "extreme_odds_hedge_only"
					: isV2 && pricedLegs.openLateGameHedgeOnly
						? "open_late_game_hedge_only"
						: isV2 && pricedLegs.openBookTightHedgeOnly
							? "open_top_bid_sum_hedge_only"
							: isV2 && pricedLegs.openBidDepthThinHedgeOnly
								? "open_bid_depth_thin_hedge_only"
								: "unmatched_shares"
			: riskDetail !== null
				? riskDetail
				: pausedTokenIds.size > 0
					? "recent_fill"
					: null;

	const quoteHold: QuoteHoldContextV1 | undefined = isV1
		? {
				requoteTicks: config.requoteTicks ?? DEFAULT_REQUOTE_TICKS,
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
		riskCtxV1 !== null &&
		settledViolatesCapsV1(settled.quotes, config, heldCostUsdc, riskCtxV1)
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
		riskCtxV1,
	);
	if (finalPlannedCostUsdc + heldCostUsdc > finalCapCeiling + EPS) {
		return refuse(input, "market_cap", "planned_plus_held", finalDiagnostics);
	}
	return {
		...settled,
		diagnostics: finalDiagnostics,
	};
}
