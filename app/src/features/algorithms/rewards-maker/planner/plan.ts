// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/planner/plan`
 * Purpose: Pure, deterministic planner for `poly.rewards-maker` v0 — places
 *   post-only two-sided BUY bids strictly inside Polymarket's quadratic
 *   Liquidity Rewards band (`rewardsMaxSpread`) on calm non-sports markets.
 * Scope: Pure. Relative imports only. Zero I/O, no clock, no randomness.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071339
 * @public
 */

export const REWARDS_MAKER_ALGORITHM_ID = "poly.rewards-maker" as const;

export const REWARDS_MAKER_REASONS = [
	"quote_active",
	"inventory_skew_single_side",
	"quote_hold",
	"not_accepting_orders",
	"weather_floor_eliminated",
	"mid_out_of_boost_band",
	"spread_outside_rewards_band",
	"near_expiry",
	"market_cap_reached",
	"below_min_notional",
	"regime_freeze",
	"stale_facts",
	"invalid_input",
] as const;

export type RewardsMakerReason = (typeof REWARDS_MAKER_REASONS)[number];

export interface RewardsMakerPricingRegime {
	readonly regime:
		| "stationary_chop"
		| "post_shock_overshoot"
		| "momentum_continuation"
		| "lead_flip_inflection"
		| "one_way_blowout";
	readonly warmedUp: boolean;
	readonly trendScore?: number;
	readonly reversionScore?: number;
	readonly shockProb?: number;
	readonly confidence?: number;
	readonly externalFairBasisCents?: number | null;
}

export interface RewardsMakerConfig {
	readonly quoteOffsetFraction: number;
	readonly maxQuoteOffsetCents: number;
	readonly sizeShares: number;
	readonly marketCapUsd: number;
	readonly maxInventorySkewShares: number;
	readonly requoteTicks: number;
	readonly staleBookMs: number;
	readonly minMid: number;
	readonly maxMid: number;
	readonly minHoursToExpiry: number;
	readonly regimeFreezeEnabled?: boolean | undefined;
}

export const DEFAULT_REWARDS_MAKER_CONFIG: RewardsMakerConfig = Object.freeze({
	quoteOffsetFraction: 0.35,
	maxQuoteOffsetCents: 1.5,
	sizeShares: 25,
	marketCapUsd: 50,
	maxInventorySkewShares: 25,
	requoteTicks: 1,
	staleBookMs: 45_000,
	minMid: 0.1,
	maxMid: 0.9,
	minHoursToExpiry: 1.5,
});

export interface RewardsMakerBookTop {
	readonly bestBid: number;
	readonly bestAsk: number;
}

export interface RewardsMakerHolding {
	readonly tokenId: string;
	readonly shares: number;
	readonly costUsdc: number;
}

export interface RewardsMakerOpenOrder {
	readonly orderId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly price: number;
	readonly shares: number;
	readonly placedAtMs: number;
}

export interface RewardsMakerWeatherFloor {
	readonly unit: "C" | "F";
	readonly bracketMaxInclusive: number;
	readonly observedHigh: number;
}

export interface RewardsMakerInput {
	readonly conditionId: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number;
	readonly acceptingOrders: boolean;
	readonly minOrderUsdc: number | null;
	readonly rewardsMaxSpreadCents: number;
	readonly rewardsMinSizeShares: number;
	readonly weatherFloor: RewardsMakerWeatherFloor | null;
	readonly yesBook: RewardsMakerBookTop | null;
	readonly noBook: RewardsMakerBookTop | null;
	readonly holdings: readonly RewardsMakerHolding[];
	readonly openOrders: readonly RewardsMakerOpenOrder[];
	readonly nowMs: number;
	readonly endDateMs: number | null;
	readonly bookObservedAtMs: number | null;
	readonly metadataObservedAtMs: number | null;
	readonly accountObservedAtMs: number | null;
	readonly weatherObservedAtMs: number | null;
	readonly pricingRegime?: RewardsMakerPricingRegime | null | undefined;
}

export interface RewardsMakerDesiredOrder {
	readonly tokenId: string;
	readonly outcome: "YES" | "NO";
	readonly side: "BUY";
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
}

export interface RewardsMakerCancellation {
	readonly orderId: string;
	readonly tokenId: string;
	readonly reason: string;
}

export interface RewardsMakerPlan {
	readonly status: "ready" | "skipped" | "blocked";
	readonly reason: RewardsMakerReason;
	readonly orders: readonly RewardsMakerDesiredOrder[];
	readonly cancellations: readonly RewardsMakerCancellation[];
	readonly diagnostics: Readonly<Record<string, unknown>>;
}

const ACCOUNT_STALE_AFTER_MS = 60_000;
const EPS = 1e-9;

function tickScale(tick: number): number {
	const raw = 1 / tick;
	const rounded = Math.round(raw);
	return rounded > 0 && Number.isFinite(rounded) ? rounded : 100;
}

function floorTick(price: number, tick: number): number {
	const scale = tickScale(tick);
	const ticks = Math.floor((price + EPS) * scale);
	return Math.round((ticks / scale) * scale) / scale;
}

function roundUsdc(n: number): number {
	return Math.round(n * 100) / 100;
}

function validBook(
	book: RewardsMakerBookTop | null,
): book is RewardsMakerBookTop {
	return (
		book !== null &&
		Number.isFinite(book.bestBid) &&
		Number.isFinite(book.bestAsk) &&
		book.bestBid > 0 &&
		book.bestAsk < 1 &&
		book.bestAsk > book.bestBid + EPS
	);
}

function cancelAllOpen(
	openOrders: readonly RewardsMakerOpenOrder[],
	reason: RewardsMakerReason,
): RewardsMakerCancellation[] {
	return openOrders
		.slice()
		.sort((a, b) =>
			a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
		)
		.map((o) => ({ orderId: o.orderId, tokenId: o.tokenId, reason }));
}

export function planRewardsMakerQuotes(args: {
	readonly input: RewardsMakerInput;
	readonly config: RewardsMakerConfig;
}): RewardsMakerPlan {
	const { input, config } = args;
	const tick = input.tickSize;

	if (
		!input.conditionId ||
		!input.yesTokenId ||
		!input.noTokenId ||
		input.yesTokenId === input.noTokenId ||
		!Number.isFinite(tick) ||
		tick <= 0 ||
		tick >= 0.5 ||
		!Number.isFinite(input.rewardsMaxSpreadCents) ||
		input.rewardsMaxSpreadCents <= 0 ||
		!Number.isFinite(input.rewardsMinSizeShares) ||
		input.rewardsMinSizeShares <= 0 ||
		!Number.isFinite(input.nowMs) ||
		(input.weatherFloor !== null &&
			(!Number.isFinite(input.weatherFloor.bracketMaxInclusive) ||
				!Number.isFinite(input.weatherFloor.observedHigh)))
	) {
		return {
			status: "blocked",
			reason: "invalid_input",
			orders: [],
			cancellations: cancelAllOpen(input.openOrders, "invalid_input"),
			diagnostics: {},
		};
	}

	if (!input.acceptingOrders) {
		return {
			status: "skipped",
			reason: "not_accepting_orders",
			orders: [],
			cancellations: cancelAllOpen(input.openOrders, "not_accepting_orders"),
			diagnostics: {},
		};
	}

	// Cancel immediately on eliminated daily temperature bracket even if book is quiet/stale.
	if (
		input.weatherFloor !== null &&
		input.weatherFloor.observedHigh > input.weatherFloor.bracketMaxInclusive
	) {
		return {
			status: "skipped",
			reason: "weather_floor_eliminated",
			orders: [],
			cancellations: cancelAllOpen(
				input.openOrders,
				"weather_floor_eliminated",
			),
			diagnostics: {
				unit: input.weatherFloor.unit,
				bracketMaxInclusive: input.weatherFloor.bracketMaxInclusive,
				observedHigh: input.weatherFloor.observedHigh,
			},
		};
	}

	if (
		input.bookObservedAtMs === null ||
		input.metadataObservedAtMs === null ||
		input.accountObservedAtMs === null ||
		input.nowMs - input.bookObservedAtMs > config.staleBookMs ||
		input.nowMs - input.metadataObservedAtMs > ACCOUNT_STALE_AFTER_MS ||
		input.nowMs - input.accountObservedAtMs > ACCOUNT_STALE_AFTER_MS
	) {
		return {
			status: "blocked",
			reason: "stale_facts",
			orders: [],
			cancellations: cancelAllOpen(input.openOrders, "stale_facts"),
			diagnostics: {
				bookAgeMs:
					input.bookObservedAtMs !== null
						? input.nowMs - input.bookObservedAtMs
						: null,
				metadataAgeMs:
					input.metadataObservedAtMs !== null
						? input.nowMs - input.metadataObservedAtMs
						: null,
				accountAgeMs:
					input.accountObservedAtMs !== null
						? input.nowMs - input.accountObservedAtMs
						: null,
			},
		};
	}

	if (input.endDateMs !== null && Number.isFinite(input.endDateMs)) {
		const hoursLeft = (input.endDateMs - input.nowMs) / 3_600_000;
		if (hoursLeft < config.minHoursToExpiry) {
			return {
				status: "skipped",
				reason: "near_expiry",
				orders: [],
				cancellations: cancelAllOpen(input.openOrders, "near_expiry"),
				diagnostics: { hoursLeft },
			};
		}
	}

	if (!validBook(input.yesBook) || !validBook(input.noBook)) {
		return {
			status: "blocked",
			reason: "invalid_input",
			orders: [],
			cancellations: cancelAllOpen(input.openOrders, "invalid_input"),
			diagnostics: { reason: "book_unavailable_or_crossed" },
		};
	}

	if (config.regimeFreezeEnabled === true) {
		const pr = input.pricingRegime;
		if (!pr || !pr.warmedUp || pr.regime !== "stationary_chop") {
			return {
				status: "skipped",
				reason: "regime_freeze",
				orders: [],
				cancellations: cancelAllOpen(input.openOrders, "regime_freeze"),
				diagnostics: { pricingRegime: pr ?? null },
			};
		}
	}

	let yesShares = 0;
	let noShares = 0;
	let heldCostUsd = 0;
	for (const h of input.holdings) {
		if (h.tokenId === input.yesTokenId) {
			yesShares += h.shares;
			heldCostUsd += h.costUsdc;
		} else if (h.tokenId === input.noTokenId) {
			noShares += h.shares;
			heldCostUsd += h.costUsdc;
		}
	}

	const netYes = yesShares - noShares;
	const yesMid = (input.yesBook.bestBid + input.yesBook.bestAsk) / 2;
	const noMid = 1 - yesMid;
	const halfSpread = (input.yesBook.bestAsk - input.yesBook.bestBid) / 2;
	const maxSpreadUsd = input.rewardsMaxSpreadCents / 100;

	if (yesMid < config.minMid || yesMid > config.maxMid) {
		return {
			status: "skipped",
			reason: "mid_out_of_boost_band",
			orders: [],
			cancellations: cancelAllOpen(input.openOrders, "mid_out_of_boost_band"),
			diagnostics: { yesMid },
		};
	}

	if (halfSpread >= maxSpreadUsd - EPS) {
		return {
			status: "skipped",
			reason: "spread_outside_rewards_band",
			orders: [],
			cancellations: cancelAllOpen(
				input.openOrders,
				"spread_outside_rewards_band",
			),
			diagnostics: { halfSpread, maxSpreadUsd },
		};
	}

	const targetOffsetUsd = Math.max(
		halfSpread,
		Math.min(
			config.maxQuoteOffsetCents / 100,
			config.quoteOffsetFraction * maxSpreadUsd,
		),
	);

	const scale = tickScale(tick);
	let yesBid = floorTick(
		Math.min(yesMid - targetOffsetUsd, input.yesBook.bestAsk - tick),
		tick,
	);
	let noBid = floorTick(
		Math.min(noMid - targetOffsetUsd, input.noBook.bestAsk - tick),
		tick,
	);

	// Bounded cent-invariant Avellaneda-Stoikov inventory skew (rewards-maker/v2):
	// retreat the heavy leg by 1-2c (capped at 2c per Barzykin anti-skew-sniffer rule)
	// and advance the hedge leg by 1c while respecting book, mid, band, and sub-unit bounds.
	let skewSteps = 0;
	if (Math.abs(netYes) > EPS) {
		const skewUnit = Math.max(tick, floorTick(0.01, tick));
		skewSteps = Math.min(
			2,
			Math.max(
				1,
				Math.floor(Math.abs(netYes) / Math.max(1, config.sizeShares)),
			),
		);
		if (netYes > 0) {
			const shiftedYes =
				Math.round((yesBid - skewSteps * skewUnit) * scale) / scale;
			if (shiftedYes > 0 && yesMid - shiftedYes < maxSpreadUsd - EPS) {
				yesBid = shiftedYes;
			}
			const shiftedNo = Math.round((noBid + skewUnit) * scale) / scale;
			if (
				shiftedNo < input.noBook.bestAsk - EPS &&
				noMid - shiftedNo > EPS &&
				noMid - shiftedNo < maxSpreadUsd - EPS &&
				yesBid + shiftedNo <= 1 - tick + EPS
			) {
				noBid = shiftedNo;
			}
		} else {
			const shiftedNo =
				Math.round((noBid - skewSteps * skewUnit) * scale) / scale;
			if (shiftedNo > 0 && noMid - shiftedNo < maxSpreadUsd - EPS) {
				noBid = shiftedNo;
			}
			const shiftedYes = Math.round((yesBid + skewUnit) * scale) / scale;
			if (
				shiftedYes < input.yesBook.bestAsk - EPS &&
				yesMid - shiftedYes > EPS &&
				yesMid - shiftedYes < maxSpreadUsd - EPS &&
				shiftedYes + noBid <= 1 - tick + EPS
			) {
				yesBid = shiftedYes;
			}
		}
	}

	// Tie-break when yesBid + noBid > 1 - tick: step down the tighter-distance leg
	// (tie: NO first, alternating by tick) until strictly sub-unit, keeping both legs
	// symmetric to maximize min(Q_one, Q_two) inside maxSpreadUsd.
	let tieStep = 0;
	while (yesBid + noBid > 1 - tick + EPS && tieStep < 100) {
		const yesDist = yesMid - yesBid;
		const noDist = noMid - noBid;
		const dropNo =
			Math.abs(yesDist - noDist) <= EPS ? tieStep % 2 === 0 : noDist < yesDist;
		if (dropNo) {
			noBid = Math.round((noBid - tick) * scale) / scale;
		} else {
			yesBid = Math.round((yesBid - tick) * scale) / scale;
		}
		tieStep += 1;
	}

	const yesValid =
		yesBid > 0 &&
		yesBid < input.yesBook.bestAsk - EPS &&
		yesMid - yesBid < maxSpreadUsd - EPS;
	const noValid =
		noBid > 0 &&
		noBid < input.noBook.bestAsk - EPS &&
		noMid - noBid < maxSpreadUsd - EPS;

	if (!yesValid || !noValid || yesBid + noBid > 1 - tick + EPS) {
		return {
			status: "skipped",
			reason: "spread_outside_rewards_band",
			orders: [],
			cancellations: cancelAllOpen(
				input.openOrders,
				"spread_outside_rewards_band",
			),
			diagnostics: { yesBid, noBid, yesMid, maxSpreadUsd },
		};
	}
	const quoteYes = netYes < config.maxInventorySkewShares - EPS;
	const quoteNo = -netYes < config.maxInventorySkewShares - EPS;
	const isSkewed = quoteYes !== quoteNo;

	const activeSpecs: Array<{
		readonly tokenId: string;
		readonly outcome: "YES" | "NO";
		readonly limitPrice: number;
	}> = [];
	if (quoteYes) {
		activeSpecs.push({
			tokenId: input.yesTokenId,
			outcome: "YES",
			limitPrice: yesBid,
		});
	}
	if (quoteNo) {
		activeSpecs.push({
			tokenId: input.noTokenId,
			outcome: "NO",
			limitPrice: noBid,
		});
	}

	if (activeSpecs.length === 0) {
		return {
			status: "skipped",
			reason: "market_cap_reached",
			orders: [],
			cancellations: cancelAllOpen(input.openOrders, "market_cap_reached"),
			diagnostics: { netYes, heldCostUsd },
		};
	}

	const minSharesFromNotional = activeSpecs.reduce((max, spec) => {
		if (input.minOrderUsdc === null || input.minOrderUsdc <= 0) return max;
		const needed = Math.ceil(input.minOrderUsdc / spec.limitPrice - EPS);
		return Math.max(max, needed);
	}, 0);

	const shares = Math.max(
		config.sizeShares,
		input.rewardsMinSizeShares,
		minSharesFromNotional,
	);

	const totalCostUsd = activeSpecs.reduce(
		(sum, spec) => sum + shares * spec.limitPrice,
		0,
	);
	const remCapUsd = Math.max(0, config.marketCapUsd - heldCostUsd);
	if (totalCostUsd > remCapUsd + EPS) {
		return {
			status: "skipped",
			reason: "market_cap_reached",
			orders: [],
			cancellations: cancelAllOpen(input.openOrders, "market_cap_reached"),
			diagnostics: { totalCostUsd, remCapUsd, heldCostUsd },
		};
	}

	const desiredMap = new Map<string, RewardsMakerDesiredOrder>();
	for (const spec of activeSpecs) {
		desiredMap.set(spec.tokenId, {
			tokenId: spec.tokenId,
			outcome: spec.outcome,
			side: "BUY",
			limitPrice: spec.limitPrice,
			shares,
			sizeUsdc: roundUsdc(shares * spec.limitPrice),
		});
	}

	const deadband = config.requoteTicks * tick;
	const heldTokens = new Set<string>();
	const cancellations: RewardsMakerCancellation[] = [];

	const sortedOpen = input.openOrders
		.slice()
		.sort((a, b) =>
			a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
		);

	for (const open of sortedOpen) {
		const desired = desiredMap.get(open.tokenId);
		if (
			desired &&
			open.side === "BUY" &&
			!heldTokens.has(open.tokenId) &&
			Math.abs(open.price - desired.limitPrice) < deadband - EPS &&
			Math.abs(open.shares - desired.shares) < 0.01
		) {
			heldTokens.add(open.tokenId);
			continue;
		}
		cancellations.push({
			orderId: open.orderId,
			tokenId: open.tokenId,
			reason: desired ? "quote_replaced" : "quote_withdrawn",
		});
	}

	const orders: RewardsMakerDesiredOrder[] = [];
	for (const spec of activeSpecs) {
		if (!heldTokens.has(spec.tokenId)) {
			const order = desiredMap.get(spec.tokenId);
			if (order) orders.push(order);
		}
	}

	if (orders.length === 0 && cancellations.length === 0) {
		return {
			status: "skipped",
			reason: "quote_hold",
			orders: [],
			cancellations: [],
			diagnostics: {
				yesBid,
				noBid,
				shares,
				heldTokens: heldTokens.size,
				netYes,
				skewSteps,
			},
		};
	}

	return {
		status: "ready",
		reason: isSkewed ? "inventory_skew_single_side" : "quote_active",
		orders,
		cancellations,
		diagnostics: {
			yesBid,
			noBid,
			shares,
			yesMid,
			offsetUsd: targetOffsetUsd,
			netYes,
			skewSteps,
		},
	};
}
