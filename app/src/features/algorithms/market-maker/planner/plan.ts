// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker/plan`
 * Purpose: Pure `poly.market-maker.two-sided` planner, version 1: RN1's floor
 *   rule (version 0: bid one tick under fair on outcome A and `pairSum - bidA`
 *   on outcome B) plus the realized-leg cap, as post-only BUY quotes, or refuse
 *   with one bounded reason.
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

export const MARKET_MAKER_QUOTE_REASONS = ["quoted", "inventory_cap"] as const;
export const MARKET_MAKER_REFUSAL_REASONS = [
	"spread_too_wide",
	"pair_too_dear",
	"would_cross",
	"below_floor",
	"market_cap",
	"game_over",
	"pre_game",
	"other_algorithm_position",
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
	 * Version 1 realized-leg cap: a leg bids at most `pairSum` minus the
	 * realized VWAP of the opposite leg's unmatched held shares. false = the
	 * version-0 rule.
	 */
	readonly realizedLegCap: boolean;
	/** Max ticks to linearly skew away from heavy inventory and toward light leg (0 disables). */
	readonly maxSkewTicks?: number | undefined;
	/** Passive hysteresis band in ticks: hold resting bids lagging desired by < N ticks. */
	readonly requoteLagTicks?: number | undefined;
}

export const DEFAULT_MAX_SKEW_TICKS = 3;
export const DEFAULT_REQUOTE_LAG_TICKS = 2;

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
	maxSkewTicks: DEFAULT_MAX_SKEW_TICKS,
	requoteLagTicks: DEFAULT_REQUOTE_LAG_TICKS,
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

function canKeepPassiveOrder(
	order: MarketMakerOwnOrder,
	quote: MarketMakerQuote,
	scale: number,
	top: TickTop,
	requoteLagTicks: number,
): boolean {
	if (order.tokenId !== quote.tokenId || order.level !== quote.level) {
		return false;
	}
	if (Math.abs(order.shares - quote.shares) > EPS) return false;
	if (requoteLagTicks <= 1) return false;
	const orderTicks = toTicks(order.limitPrice, scale);
	const desiredTicks = toTicks(quote.limitPrice, scale);
	if (orderTicks === null || desiredTicks === null) return false;
	// Cancel immediately on any ask cross or toxic drop where resting bid > desired.
	if (orderTicks >= top.ask || orderTicks > desiredTicks) return false;
	return desiredTicks - orderTicks < requoteLagTicks;
}

/**
 * Diff the desired quote set against owned orders: keep exact matches (and
 * safe passive orders lagging within `requoteLagTicks`), cancel everything else,
 * and place the desired quotes no kept order already satisfies.
 */
function settle(
	input: MarketMakerInput,
	reason: MarketMakerReason,
	detail: string | null,
	quotes: readonly MarketMakerQuote[],
	diagnostics: MarketMakerDiagnostics,
	hysteresis?: {
		readonly scale: number;
		readonly topsByToken: ReadonlyMap<string, TickTop>;
		readonly requoteLagTicks: number;
	},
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
			hysteresis &&
			input.ownOrders.find((order) => {
				if (kept.has(order)) return false;
				const top = hysteresis.topsByToken.get(quote.tokenId);
				return (
					top !== undefined &&
					canKeepPassiveOrder(
						order,
						quote,
						hysteresis.scale,
						top,
						hysteresis.requoteLagTicks,
					)
				);
			});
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
			finitePositive(order.shares),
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
		(config.maxSkewTicks === undefined ||
			(Number.isInteger(config.maxSkewTicks) &&
				config.maxSkewTicks >= 0 &&
				config.maxSkewTicks <= 20)) &&
		(config.requoteLagTicks === undefined ||
			(Number.isInteger(config.requoteLagTicks) &&
				config.requoteLagTicks >= 0 &&
				config.requoteLagTicks <= 10))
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
 * Pure leg bid pricing shared by `planTwoSidedQuotes` and `staleOwnedBids`:
 * base `legBidTicks` -> continuous linear inventory skew (`maxSkewTicks`) ->
 * version-1 realized-leg cap -> one-sided post-only clamp (`top.ask - 1`).
 */
export function pricePairBids(
	tokens: readonly [
		Pick<MarketMakerTokenFacts, "tokenId">,
		Pick<MarketMakerTokenFacts, "tokenId">,
	],
	topA: TickTop,
	topB: TickTop,
	scale: number,
	account: MarketMakerAccountFacts | null | undefined,
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents"> &
		Partial<
			Pick<
				MarketMakerConfig,
				"inventoryCapShares" | "realizedLegCap" | "maxSkewTicks"
			>
		>,
): {
	readonly fairATicks: number;
	readonly fairSource: "mid_a" | "complement_b";
	readonly held: PairHeld;
	readonly unmatchedShares: readonly [number, number];
	readonly capTicks: readonly (number | null)[];
	readonly cappedExceedsPairSum: boolean;
	readonly bidTicks: readonly [number, number];
} | null {
	const legs = legBidTicks(topA, topB, scale, config);
	if (legs === null) return null;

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

	// Continuous linear inventory skew: heavy leg retreats passively while light
	// leg improves up toward pairSum (before realized-leg cap and post-only clamp).
	const maxSkewTicks = config.maxSkewTicks ?? DEFAULT_MAX_SKEW_TICKS;
	const skewedBids: [number, number] = [legs.bidTicks[0], legs.bidTicks[1]];
	const heavyIdx: 0 | 1 | null =
		unmatchedShares[0] > EPS ? 0 : unmatchedShares[1] > EPS ? 1 : null;
	if (
		heavyIdx !== null &&
		maxSkewTicks > 0 &&
		legs.bidTicks[0] >= 1 &&
		legs.bidTicks[1] >= 1
	) {
		const lightIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
		const denom =
			config.inventoryCapShares ??
			DEFAULT_MARKET_MAKER_CONFIG.inventoryCapShares;
		const unmatchedHeavy = unmatchedShares[heavyIdx];
		const ratio = denom > EPS ? Math.min(1, unmatchedHeavy / denom) : 1;
		const skewTicks = Math.round(ratio * maxSkewTicks);
		if (skewTicks > 0) {
			const heavyBid = Math.max(1, legs.bidTicks[heavyIdx] - skewTicks);
			const pairSumTicks = Math.floor(config.pairSum * scale + TICK_EPS);
			const lightBid = Math.min(
				legs.bidTicks[lightIdx] + skewTicks,
				pairSumTicks - heavyBid,
			);
			skewedBids[heavyIdx] = heavyBid;
			skewedBids[lightIdx] = lightBid;
		}
	}

	// Version 1 — realized-leg cap: only lowers a bid, checked per leg against its opposite.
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
			? skewedBids[0]
			: Math.min(skewedBids[0], capTicks[0]),
		capTicks[1] === null || capTicks[1] === undefined
			? skewedBids[1]
			: Math.min(skewedBids[1], capTicks[1]),
	];
	const cappedExceedsPairSum =
		(cappedBids[0] + cappedBids[1]) / scale > config.pairSum + EPS;

	// One-sided post-only clamp before any would_cross refusal.
	const bidTicks: readonly [number, number] = [
		Math.min(cappedBids[0], topA.ask - 1),
		Math.min(cappedBids[1], topB.ask - 1),
	];

	return {
		fairATicks: legs.fairATicks,
		fairSource: legs.fairSource,
		held,
		unmatchedShares,
		capTicks,
		cappedExceedsPairSum,
		bidTicks,
	};
}

/** Pure version-1 plan. The runtime supplies `nowMs` and every fact. */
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

	// Rules 1 & 2, continuous inventory skew, version-1 realized-leg cap, and post-only clamp.
	const spreadTicks = [topA.ask - topA.bid, topB.ask - topB.bid];
	const pricedLegs = pricePairBids(
		[tokenA, tokenB],
		topA,
		topB,
		scale,
		input.account,
		config,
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
		capTicks,
		cappedExceedsPairSum,
	} = pricedLegs;
	const [bidATicks, bidBTicks] = pricedLegs.bidTicks;
	const priced: MarketMakerDiagnostics = {
		...EMPTY_DIAGNOSTICS,
		fairSource,
		fairA: fromTicks(fairATicks, scale),
		spreadTicks,
		bidA: fromTicks(bidATicks, scale),
		bidB: fromTicks(bidBTicks, scale),
		realizedLegCaps: capTicks.map((ticks) =>
			ticks === null ? null : fromTicks(ticks, scale),
		),
	};
	if (capTicks.some((ticks) => ticks !== null && ticks < 1)) {
		return refuse(input, "pair_too_dear", "realized_leg_cap", priced);
	}
	if (
		cappedExceedsPairSum ||
		bidATicks < 1 ||
		bidBTicks < 1 ||
		bidATicks > scale - 1 ||
		bidBTicks > scale - 1 ||
		(bidATicks + bidBTicks) / scale > config.pairSum + EPS
	) {
		return refuse(input, "pair_too_dear", "pair_sum", priced);
	}

	// Rule 3 — safety backstop if either bid still meets or crosses its ask.
	if (bidATicks >= topA.ask || bidBTicks >= topB.ask) {
		return refuse(input, "would_cross", "bid_at_or_above_ask", priced);
	}

	// Rule 4 — one common size for both sides: the largest of `sizeShares` and
	// each side's floor (its minimum shares, and the minimum order value over
	// its bid: at least the venue's $1, more where the metadata states more),
	// rounded up to whole shares. Equal sizes keep every fill pairable;
	// `market_cap` below refuses a floor-raised pair that, with what is held,
	// costs more than `marketCapUsd`.
	const priceA = fromTicks(bidATicks, scale);
	const priceB = fromTicks(bidBTicks, scale);
	const minOrderUsdc = (meta: MarketMakerTokenMetadata) =>
		Math.max(MARKET_MAKER_VENUE_MIN_ORDER_USDC, meta.minOrderUsdc ?? 0);
	const floorShares = (meta: MarketMakerTokenMetadata, price: number) =>
		Math.max(meta.minOrderShares, minOrderUsdc(meta) / price);
	const size = Math.ceil(
		Math.max(
			config.sizeShares,
			floorShares(metaA, priceA),
			floorShares(metaB, priceB),
		) - EPS,
	);
	for (const [meta, price] of [
		[metaA, priceA],
		[metaB, priceB],
	] as const) {
		if (size < meta.minOrderShares - EPS) {
			return refuse(input, "below_floor", "min_order_shares", priced);
		}
		if (size * price < minOrderUsdc(meta) - EPS) {
			return refuse(input, "below_floor", "min_order_usdc", priced);
		}
	}

	// Rule 5 — inventory cap on unmatched held shares.
	const heldCostUsdc = roundUsdc(
		input.account.holdings
			.filter(
				(holding) =>
					holding.tokenId === tokenA.tokenId ||
					holding.tokenId === tokenB.tokenId,
			)
			.reduce((sum, holding) => sum + holding.costUsdc, 0),
	);
	const sides: { token: MarketMakerTokenFacts; bidTicks: number }[] = [
		{ token: tokenA, bidTicks: bidATicks },
		{ token: tokenB, bidTicks: bidBTicks },
	];
	// Rule 5 caps unmatched shares at a single raised lot: max(cap, size).
	const inventoryCap = Math.max(config.inventoryCapShares, size);
	let withheldTokenId: string | null = null;
	const quotedSides = sides.filter((side, index) => {
		const over = (unmatchedShares[index] ?? 0) > inventoryCap + EPS;
		if (over) withheldTokenId = side.token.tokenId;
		return !over;
	});
	const quotes: MarketMakerQuote[] = quotedSides.map((side) => {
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
	const plannedCostUsdc = roundUsdc(
		quotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
	);
	const diagnostics: MarketMakerDiagnostics = {
		...priced,
		unmatchedShares,
		plannedCostUsdc,
		heldCostUsdc,
		withheldTokenId,
		sizeShares: size,
		inventoryCapShares: inventoryCap,
	};

	// Rule 4 (cap) — planned plus held cost within the market cap.
	if (plannedCostUsdc + heldCostUsdc > config.marketCapUsd + EPS) {
		return refuse(input, "market_cap", "planned_plus_held", diagnostics);
	}

	return settle(
		input,
		withheldTokenId === null ? "quoted" : "inventory_cap",
		withheldTokenId === null ? null : "unmatched_shares",
		quotes,
		diagnostics,
		{
			scale,
			topsByToken: new Map<string, TickTop>([
				[tokenA.tokenId, topA],
				[tokenB.tokenId, topB],
			]),
			requoteLagTicks: config.requoteLagTicks ?? DEFAULT_REQUOTE_LAG_TICKS,
		},
	);
}
