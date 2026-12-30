// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/rewards-overlay`
 * Purpose: Pure opt-in Liquidity Rewards and METAR weather-floor overlay for
 *   `poly.market-maker.two-sided` (`task.1791071363`, `ABSENT_IS_OLD`). Lives
 *   OUTSIDE `planner/` so `market-maker/planner/*.ts` stays 0 bytes changed
 *   and `MARKET_MAKER_PLANNER_DIGEST` (`fffc2272...`) stays byte-identical for
 *   sports `RN1_V2` accounts.
 * Scope: Pure. Zero I/O, zero clocks, zero randomness. Composes exported
 *   primitives from `./planner/plan` (`tickScale`, `toTicks`, `ageIsFresh`,
 *   `unmatchedHeavyBasis`, `MARKET_MAKER_STALE_AFTER_MS`).
 * Invariants:
 *   - ABSENT_IS_OLD — called strictly when `config.rewardsBand !== undefined`.
 *   - WEATHER_FIRST — eliminated daily temperature brackets cancel all owned
 *     orders immediately even when the book is stale or quiet.
 *   - FIFO_HEDGE_CAP — enforces `unmatchedHeavyBasis` (`0.05`-sh CLOB dust)
 *     against `config.maxHedgePairSum`; unknown lots block risk-reducing hedges.
 *   - HEDGE_EXEMPTION_2X — filled slots withhold the heavy leg at `marketCapUsd`
 *     and continue quoting the risk-reducing light leg up to `2 * marketCapUsd`.
 *   - EXTREME_ODDS_HEDGE_ONLY — outside `[minFairPrice, maxFairPrice]` (default
 *     `[0.10, 0.90]` `c=3.0` boost band), opening legs cancel while hedges live.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071363
 * @public
 */

import {
	classifyPricingRegimeFromSnapshot,
	isPricingRegimeToxic,
	type PricingRegimeSignal,
	type StreamingFeatureSnapshot,
} from "../../market-features";
import type { AlgorithmReasonClass } from "../contract";
import {
	joinMarketMakerInput,
	type MarketMakerFactOwnOrderV2,
	type MarketMakerFactsV2,
	type MarketMakerRunFactsV2,
	splitMarketMakerInput,
} from "./planner/input-split";
import {
	ageIsFresh,
	MARKET_MAKER_STALE_AFTER_MS,
	type MarketMakerCancel,
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerPlan,
	type MarketMakerQuote,
	type MarketMakerReason,
	type MarketMakerTokenFacts,
	type MarketMakerTokenMetadata,
	type PairHeldSide,
	tickScale,
	toTicks,
	unmatchedHeavyBasis,
} from "./planner/plan";

export interface MarketMakerRewardsBandConfig {
	readonly quoteOffsetFraction: number;
	readonly maxQuoteOffsetCents: number;
	readonly staleBookMs: number;
	readonly requoteTicks: number;
	readonly minHoursToExpiry: number;
	readonly skewEnabled?: boolean | undefined;
	readonly dropCancelEager?: boolean | undefined;
	readonly maxEventSumProb?: number | undefined;
	readonly regimeFreezeEnabled?: boolean | undefined;
}

export interface MarketMakerWeatherFloorConfig {
	readonly enabled: boolean;
	readonly failClosed?: boolean | undefined;
}

export interface MarketMakerRewardsFacts {
	readonly maxSpreadCents: number;
	readonly minSizeShares: number;
}

export interface MarketMakerWeatherFloorFact {
	readonly unit: "C" | "F";
	readonly bracketMaxInclusive: number;
	readonly observedHigh: number;
}

export interface MarketMakerExternalSignals {
	readonly weatherFloor?: MarketMakerWeatherFloorFact | null | undefined;
	readonly weatherObservedAtMs?: number | null | undefined;
	readonly weatherStationExpected?: boolean | undefined;
	readonly eventSumProb?: number | null | undefined;
	readonly eventSumProbObservedAtMs?: number | null | undefined;
}

/** Extended input accepted by `market-maker/definition.ts` when rewards/weather facts are attached. */
export type MarketMakerRewardsInput = MarketMakerInput & {
	readonly rewards?: MarketMakerRewardsFacts | undefined;
	readonly externalSignals?: MarketMakerExternalSignals | undefined;
	readonly endDateMs?: number | null | undefined;
	readonly streamingFeatures?:
		| Readonly<Record<string, StreamingFeatureSnapshot>>
		| undefined;
};

/** Extended config accepted by `market-maker/definition.ts` when `rewardsBand`/`weatherFloor` are set. */
export type MarketMakerRewardsConfig = MarketMakerConfig & {
	readonly rewardsBand?: MarketMakerRewardsBandConfig | undefined;
	readonly weatherFloor?: MarketMakerWeatherFloorConfig | undefined;
};

export const MARKET_MAKER_REWARDS_REASONS = [
	"weather_floor_eliminated",
	"weather_floor_unavailable",
	"near_expiry",
	"spread_outside_rewards_band",
	"regime_freeze",
	"quote_hold",
] as const;

export type MarketMakerRewardsReason =
	(typeof MARKET_MAKER_REWARDS_REASONS)[number];

export const MARKET_MAKER_REWARDS_REASON_CLASSES = Object.freeze({
	weather_floor_eliminated: "expected_hold",
	weather_floor_unavailable: "failure",
	near_expiry: "expected_hold",
	spread_outside_rewards_band: "expected_hold",
	regime_freeze: "expected_hold",
	quote_hold: "expected_hold",
} as const satisfies Record<MarketMakerRewardsReason, AlgorithmReasonClass>);

export const DEFAULT_BOOST_BAND_MIN = 0.1;
export const DEFAULT_BOOST_BAND_MAX = 0.9;
const CAP_DUST_SHARES = 0.05;
const EPS = 1e-9;
const TICK_EPS = 1e-6;

export interface RewardsOverlayPlan {
	readonly status: "quoted" | "refused" | "blocked";
	readonly reason: MarketMakerReason | MarketMakerRewardsReason;
	readonly detail: string | null;
	readonly intents: readonly MarketMakerQuote[];
	readonly quotes: readonly MarketMakerQuote[];
	readonly takes: readonly [];
	readonly cancels: readonly MarketMakerCancel[];
	readonly diagnostics: Readonly<Record<string, unknown>>;
}

function roundUsdc(n: number): number {
	return Math.round(n * 100) / 100;
}

function fromTicks(ticks: number, scale: number): number {
	return Math.round(ticks) / scale;
}

function floorTick(price: number, scale: number): number {
	return Math.floor(price * scale + TICK_EPS);
}

function cancelAll(
	input: MarketMakerInput,
	reason: MarketMakerReason | MarketMakerRewardsReason | "stale_bid",
): MarketMakerCancel[] {
	return input.ownOrders
		.slice()
		.sort((a, b) =>
			a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
		)
		.map((order) => ({
			orderId: order.orderId,
			tokenId: order.tokenId,
			level: order.level,
			reason: reason as MarketMakerReason,
		}));
}

function emptyDiagnostics(
	extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
	return {
		fairSource: null,
		fairA: null,
		spreadTicks: null,
		bidA: null,
		bidB: null,
		unmatchedShares: [0, 0],
		plannedCostUsdc: 0,
		heldCostUsdc: 0,
		realizedLegCaps: [null, null],
		withheldTokenId: null,
		sizeShares: 0,
		inventoryCapShares: 0,
		...extra,
	};
}

function refuse(
	input: MarketMakerInput,
	status: "refused" | "blocked",
	reason: MarketMakerReason | MarketMakerRewardsReason,
	detail: string | null,
	extra: Readonly<Record<string, unknown>> = {},
): RewardsOverlayPlan {
	return {
		status,
		reason,
		detail,
		intents: [],
		quotes: [],
		takes: [],
		cancels: cancelAll(input, reason),
		diagnostics: emptyDiagnostics(extra),
	};
}

interface RewardsRegimeFreezeEvaluation {
	readonly frozen: boolean;
	readonly detail: string | null;
	readonly signal: PricingRegimeSignal | null;
}

function evaluateRewardsRegimeFreeze(
	tokens: readonly [MarketMakerTokenFacts, MarketMakerTokenFacts],
	streamingFeatures: MarketMakerRewardsInput["streamingFeatures"],
	nowMs: number,
	staleBookMs: number,
): RewardsRegimeFreezeEvaluation {
	let fallbackSignal: PricingRegimeSignal | null = null;
	for (const token of tokens) {
		const snap = streamingFeatures?.[token.tokenId];
		if (!snap) {
			return {
				frozen: true,
				detail: "streaming_features_missing",
				signal: fallbackSignal,
			};
		}
		if (
			snap.observedAtMs === null ||
			!ageIsFresh(snap.observedAtMs, nowMs, staleBookMs)
		) {
			return {
				frozen: true,
				detail: "streaming_features_stale",
				signal: fallbackSignal,
			};
		}
		const sig = classifyPricingRegimeFromSnapshot(snap);
		if (!sig.warmedUp) {
			return { frozen: true, detail: "regime_warming_up", signal: sig };
		}
		if (isPricingRegimeToxic(sig)) {
			return { frozen: true, detail: sig.regime, signal: sig };
		}
		if (fallbackSignal === null || sig.confidence < fallbackSignal.confidence) {
			fallbackSignal = sig;
		}
	}
	return { frozen: false, detail: null, signal: fallbackSignal };
}

function isRewardsRegimeToxicForStale(
	tokens: readonly [MarketMakerTokenFacts, MarketMakerTokenFacts],
	streamingFeatures: MarketMakerRewardsInput["streamingFeatures"],
	nowMs: number,
	staleBookMs: number,
): boolean {
	if (!streamingFeatures) return false;
	for (const token of tokens) {
		const snap = streamingFeatures[token.tokenId];
		if (!snap) continue;
		if (
			snap.observedAtMs === null ||
			!ageIsFresh(snap.observedAtMs, nowMs, staleBookMs)
		) {
			continue;
		}
		const sig = classifyPricingRegimeFromSnapshot(snap);
		if (sig.warmedUp && isPricingRegimeToxic(sig)) {
			return true;
		}
	}
	return false;
}

function isWeatherFloorEliminated(
	input: MarketMakerRewardsInput,
	config: MarketMakerRewardsConfig,
): boolean {
	if (config.weatherFloor?.enabled === false) return false;
	const wf = input.externalSignals?.weatherFloor;
	return (
		wf !== null &&
		wf !== undefined &&
		Number.isFinite(wf.bracketMaxInclusive) &&
		Number.isFinite(wf.observedHigh) &&
		wf.observedHigh > wf.bracketMaxInclusive
	);
}

function isWeatherFloorUnavailable(
	input: MarketMakerRewardsInput,
	config: MarketMakerRewardsConfig,
): boolean {
	return (
		config.weatherFloor?.enabled !== false &&
		config.weatherFloor?.failClosed === true &&
		input.externalSignals?.weatherStationExpected === true &&
		(input.externalSignals?.weatherFloor === null ||
			input.externalSignals?.weatherFloor === undefined)
	);
}

function resolveEventSumProb(
	signals: MarketMakerExternalSignals | undefined,
	nowMs: number,
	staleBookMs: number,
):
	| { readonly ok: true; readonly value: number | null }
	| { readonly ok: false } {
	const raw = signals?.eventSumProb;
	if (raw === undefined || raw === null) {
		return { ok: true, value: null };
	}
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
		return { ok: false };
	}
	const observedAtMs = signals?.eventSumProbObservedAtMs;
	if (
		observedAtMs !== undefined &&
		observedAtMs !== null &&
		!ageIsFresh(observedAtMs, nowMs, staleBookMs)
	) {
		return { ok: true, value: null };
	}
	return { ok: true, value: raw };
}

function validTop(
	token: MarketMakerTokenFacts,
	scale: number,
): { bid: number; ask: number } | null {
	const book = token.book;
	if (!book || book.bestBid === null || book.bestAsk === null) return null;
	const bid = toTicks(book.bestBid, scale);
	const ask = toTicks(book.bestAsk, scale);
	if (
		bid === null ||
		ask === null ||
		bid < 1 ||
		ask > scale - 1 ||
		bid >= ask
	) {
		return null;
	}
	return { bid, ask };
}

function heldSideFor(
	input: MarketMakerInput,
	tokenId: string,
): PairHeldSide & { shares: number; costUsdc: number } {
	const rows = (input.account?.holdings ?? []).filter(
		(h) =>
			h.tokenId === tokenId &&
			Number.isFinite(h.shares) &&
			h.shares >= 0 &&
			Number.isFinite(h.costUsdc) &&
			h.costUsdc >= 0,
	);
	const withLots = rows.length > 0 && rows.every((h) => h.lots !== undefined);
	return {
		shares: rows.reduce((s, h) => s + h.shares, 0),
		costUsdc: rows.reduce((s, h) => s + h.costUsdc, 0),
		...(withLots ? { lots: rows.flatMap((h) => h.lots ?? []) } : {}),
	};
}

function computeFifoHedgeCap(
	held: readonly [PairHeldSide, PairHeldSide],
	unmatched: readonly [number, number],
	scale: number,
	maxHedgePairSum: number | undefined,
): {
	readonly heavyIdx: 0 | 1 | null;
	readonly hedgeCapTicks: number | null;
	readonly hedgeLotsUnknown: boolean;
} {
	const heavyIdx: 0 | 1 | null =
		unmatched[0] > CAP_DUST_SHARES
			? 0
			: unmatched[1] > CAP_DUST_SHARES
				? 1
				: null;
	if (heavyIdx === null || maxHedgePairSum === undefined) {
		return { heavyIdx, hedgeCapTicks: null, hedgeLotsUnknown: false };
	}
	const basis = unmatchedHeavyBasis(held[heavyIdx], unmatched[heavyIdx]);
	if (basis === null) {
		return { heavyIdx, hedgeCapTicks: null, hedgeLotsUnknown: true };
	}
	return {
		heavyIdx,
		hedgeCapTicks: Math.floor((maxHedgePairSum - basis) * scale + TICK_EPS),
		hedgeLotsUnknown: false,
	};
}

/**
 * Pure rewards-band and weather-floor quote planner inheriting FIFO
 * `maxHedgePairSum`, `maxUnhedgedCostUsd`, `2 * marketCapUsd` hedge exemption,
 * and `extremeOddsHedgeOnly` from `poly.market-maker.two-sided`.
 */
export function planRewardsOverlay(
	input: MarketMakerRewardsInput,
	config: MarketMakerRewardsConfig,
): RewardsOverlayPlan {
	const band = config.rewardsBand;
	if (!band) {
		return refuse(input, "blocked", "invalid_input", "missing_rewards_band");
	}
	if (
		!input.conditionId ||
		input.tokens.length !== 2 ||
		!Number.isFinite(input.nowMs)
	) {
		return refuse(input, "blocked", "invalid_input", "envelope");
	}
	const [tokenA, tokenB] = input.tokens as [
		MarketMakerTokenFacts,
		MarketMakerTokenFacts,
	];
	if (tokenA.tokenId === tokenB.tokenId) {
		return refuse(input, "blocked", "invalid_input", "duplicate_token");
	}
	const wf = input.externalSignals?.weatherFloor;
	if (
		wf !== null &&
		wf !== undefined &&
		(!Number.isFinite(wf.bracketMaxInclusive) ||
			!Number.isFinite(wf.observedHigh))
	) {
		return refuse(input, "blocked", "invalid_input", "weather_floor");
	}

	// WEATHER_FIRST: cancel all open orders immediately even if book is quiet or stale.
	if (isWeatherFloorEliminated(input, config)) {
		return refuse(
			input,
			"refused",
			"weather_floor_eliminated",
			"metar_tmax_exceeded",
			{
				unit: wf?.unit,
				bracketMaxInclusive: wf?.bracketMaxInclusive,
				observedHigh: wf?.observedHigh,
			},
		);
	}
	if (isWeatherFloorUnavailable(input, config)) {
		return refuse(
			input,
			"refused",
			"weather_floor_unavailable",
			"metar_floor_missing",
			{ weatherStationExpected: true },
		);
	}

	const eventSumCheck = resolveEventSumProb(
		input.externalSignals,
		input.nowMs,
		band.staleBookMs,
	);
	if (!eventSumCheck.ok) {
		return refuse(input, "blocked", "invalid_input", "event_sum_prob");
	}
	const effectiveEventSumProb = eventSumCheck.value;

	const nowMs = input.nowMs;
	const metaFresh = (token: MarketMakerTokenFacts) =>
		token.metadata !== null &&
		ageIsFresh(
			token.metadata.observedAtMs,
			nowMs,
			MARKET_MAKER_STALE_AFTER_MS.metadata,
		);
	for (const token of input.tokens) {
		if (metaFresh(token) && token.metadata?.acceptingOrders === false) {
			return refuse(input, "refused", "game_over", "not_accepting_orders");
		}
	}

	if (input.endDateMs !== undefined && input.endDateMs !== null) {
		if (!Number.isFinite(input.endDateMs)) {
			return refuse(input, "blocked", "invalid_input", "end_date");
		}
		const hoursLeft = (input.endDateMs - nowMs) / 3_600_000;
		if (hoursLeft < band.minHoursToExpiry) {
			return refuse(input, "refused", "near_expiry", "hours_to_expiry", {
				hoursLeft,
			});
		}
	}

	if (
		!input.rewards ||
		!Number.isFinite(input.rewards.maxSpreadCents) ||
		input.rewards.maxSpreadCents <= 0 ||
		!Number.isFinite(input.rewards.minSizeShares) ||
		input.rewards.minSizeShares <= 0
	) {
		return refuse(input, "blocked", "missing_facts", "rewards_params");
	}

	for (const token of input.tokens) {
		if (token.metadata === null) {
			return refuse(input, "blocked", "missing_facts", "metadata");
		}
		if (!metaFresh(token)) {
			return refuse(input, "blocked", "stale_facts", "metadata");
		}
	}
	const metaA = tokenA.metadata as MarketMakerTokenMetadata;
	const metaB = tokenB.metadata as MarketMakerTokenMetadata;
	const scale = tickScale(metaA.tickSize);
	if (scale === null || tickScale(metaB.tickSize) !== scale) {
		return refuse(input, "blocked", "invalid_input", "tick_size");
	}

	for (const token of input.tokens) {
		if (token.book === null) {
			return refuse(input, "blocked", "missing_facts", "book");
		}
		if (!ageIsFresh(token.book.observedAtMs, nowMs, band.staleBookMs)) {
			return refuse(input, "blocked", "stale_facts", "book");
		}
	}
	if (input.account === null) {
		return refuse(input, "blocked", "missing_facts", "account");
	}
	if (
		!ageIsFresh(
			input.account.observedAtMs,
			nowMs,
			MARKET_MAKER_STALE_AFTER_MS.account,
		)
	) {
		return refuse(input, "blocked", "stale_facts", "account");
	}
	if (input.account.foreignExposure.length > 0) {
		return refuse(
			input,
			"refused",
			"other_algorithm_position",
			"foreign_exposure",
		);
	}

	const topA = validTop(tokenA, scale);
	const topB = validTop(tokenB, scale);
	if (!topA || !topB) {
		const isCrossed = input.tokens.some((t) => {
			if (!t.book || t.book.bestBid === null || t.book.bestAsk === null) {
				return false;
			}
			const b = toTicks(t.book.bestBid, scale);
			const a = toTicks(t.book.bestAsk, scale);
			return b !== null && a !== null && b >= a;
		});
		return refuse(
			input,
			"blocked",
			isCrossed ? "crossed_book" : "one_sided_book",
			"book_top",
		);
	}

	const tick = 1 / scale;
	const fairA = (topA.bid + topA.ask) / (2 * scale);
	const fairB = 1 - fairA;
	const halfSpread = (topA.ask - topA.bid) / (2 * scale);
	const maxSpreadUsd = input.rewards.maxSpreadCents / 100;

	const heldA = heldSideFor(input, tokenA.tokenId);
	const heldB = heldSideFor(input, tokenB.tokenId);
	const heldCostUsdc = roundUsdc(heldA.costUsdc + heldB.costUsdc);
	const unmatched: [number, number] = [
		Math.max(0, heldA.shares - heldB.shares),
		Math.max(0, heldB.shares - heldA.shares),
	];
	const { heavyIdx, hedgeCapTicks, hedgeLotsUnknown } = computeFifoHedgeCap(
		[heldA, heldB],
		unmatched,
		scale,
		config.maxHedgePairSum,
	);
	const lightIdx: 0 | 1 | null =
		heavyIdx === null ? null : heavyIdx === 0 ? 1 : 0;
	const heldUnhedgedCostUsd =
		heavyIdx === null
			? 0
			: (() => {
					const heavy = heavyIdx === 0 ? heldA : heldB;
					const avg = heavy.shares > EPS ? heavy.costUsdc / heavy.shares : 0;
					return unmatched[heavyIdx] * avg;
				})();

	const minFair = config.minFairPrice ?? DEFAULT_BOOST_BAND_MIN;
	const maxFair = config.maxFairPrice ?? DEFAULT_BOOST_BAND_MAX;
	const isExtreme = fairA < minFair - EPS || fairA > maxFair + EPS;
	const extremeOddsHedgeOnly =
		isExtreme &&
		heavyIdx !== null &&
		hedgeCapTicks !== null &&
		!hedgeLotsUnknown;
	const isEventOverround =
		band.maxEventSumProb !== undefined &&
		effectiveEventSumProb !== null &&
		effectiveEventSumProb > band.maxEventSumProb + EPS;
	const overroundHedgeOnly =
		isEventOverround &&
		heavyIdx !== null &&
		hedgeCapTicks !== null &&
		!hedgeLotsUnknown;
	const regimeEval: RewardsRegimeFreezeEvaluation | null =
		band.regimeFreezeEnabled === true
			? evaluateRewardsRegimeFreeze(
					[tokenA, tokenB],
					input.streamingFeatures,
					nowMs,
					band.staleBookMs,
				)
			: null;
	const isRegimeFrozen = regimeEval?.frozen === true;
	const regimeFreezeHedgeOnly =
		isRegimeFrozen &&
		heavyIdx !== null &&
		hedgeCapTicks !== null &&
		!hedgeLotsUnknown;
	const regimeDiag: Readonly<Record<string, unknown>> =
		regimeEval !== null ? { regimeSignal: regimeEval.signal } : {};
	const hedgeOnly =
		extremeOddsHedgeOnly || overroundHedgeOnly || regimeFreezeHedgeOnly;

	if (isExtreme && !extremeOddsHedgeOnly) {
		return refuse(input, "refused", "extreme_odds", "fair_outside_band", {
			fairA,
			minFair,
			maxFair,
			heldCostUsdc,
			unmatchedShares: unmatched,
			...regimeDiag,
		});
	}

	if (isEventOverround && !overroundHedgeOnly && !extremeOddsHedgeOnly) {
		return refuse(
			input,
			"refused",
			"spread_outside_rewards_band",
			"event_sum_prob_exceeded",
			{
				eventSumProb: effectiveEventSumProb,
				maxEventSumProb: band.maxEventSumProb,
				fairA,
				heldCostUsdc,
				unmatchedShares: unmatched,
				...regimeDiag,
			},
		);
	}

	if (
		isRegimeFrozen &&
		!regimeFreezeHedgeOnly &&
		!extremeOddsHedgeOnly &&
		!overroundHedgeOnly
	) {
		return refuse(
			input,
			"refused",
			"regime_freeze",
			regimeEval?.detail ?? "regime_freeze",
			{
				fairA,
				heldCostUsdc,
				unmatchedShares: unmatched,
				...regimeDiag,
			},
		);
	}

	if (!hedgeOnly && halfSpread >= maxSpreadUsd - EPS) {
		return refuse(
			input,
			"refused",
			"spread_outside_rewards_band",
			"half_spread_exceeds_v",
			{ fairA, halfSpread, maxSpreadUsd, heldCostUsdc },
		);
	}

	const targetOffsetUsd = Math.max(
		halfSpread,
		Math.min(
			band.maxQuoteOffsetCents / 100,
			band.quoteOffsetFraction * maxSpreadUsd,
		),
	);
	let bidATicks = hedgeOnly
		? topA.bid
		: floorTick(
				Math.min(fairA - targetOffsetUsd, (topA.ask - 1) / scale),
				scale,
			);
	let bidBTicks = hedgeOnly
		? topB.bid
		: floorTick(
				Math.min(fairB - targetOffsetUsd, (topB.ask - 1) / scale),
				scale,
			);

	// Optional bounded 1-2c skew (rewards-maker/v2 parity) when enabled and two-sided.
	if (band.skewEnabled === true && !hedgeOnly && heavyIdx !== null) {
		const skewUnitTicks = Math.max(1, floorTick(0.01, scale));
		const skewSteps = Math.min(
			2,
			Math.max(
				1,
				Math.floor(unmatched[heavyIdx] / Math.max(1, config.sizeShares)),
			),
		);
		if (heavyIdx === 0) {
			const nextA = bidATicks - skewSteps * skewUnitTicks;
			if (nextA >= 1 && fairA - fromTicks(nextA, scale) < maxSpreadUsd - EPS) {
				bidATicks = nextA;
			}
			const nextB = bidBTicks + skewUnitTicks;
			if (
				nextB < topB.ask &&
				fairB - fromTicks(nextB, scale) > EPS &&
				fairB - fromTicks(nextB, scale) < maxSpreadUsd - EPS
			) {
				bidBTicks = nextB;
			}
		} else {
			const nextB = bidBTicks - skewSteps * skewUnitTicks;
			if (nextB >= 1 && fairB - fromTicks(nextB, scale) < maxSpreadUsd - EPS) {
				bidBTicks = nextB;
			}
			const nextA = bidATicks + skewUnitTicks;
			if (
				nextA < topA.ask &&
				fairA - fromTicks(nextA, scale) > EPS &&
				fairA - fromTicks(nextA, scale) < maxSpreadUsd - EPS
			) {
				bidATicks = nextA;
			}
		}
	}

	// Enforce FIFO maxHedgePairSum on light leg (blocks hedge entirely when lots unknown).
	let hedgeCapBound = false;
	if (lightIdx !== null && hedgeLotsUnknown) {
		if (hedgeOnly) {
			return refuse(
				input,
				"refused",
				extremeOddsHedgeOnly
					? "extreme_odds"
					: overroundHedgeOnly
						? "spread_outside_rewards_band"
						: "regime_freeze",
				"hedge_lots_unknown",
				{
					fairA,
					heldCostUsdc,
					unmatchedShares: unmatched,
					hedgeLotsUnknown: true,
					...regimeDiag,
				},
			);
		}
	} else if (lightIdx !== null && hedgeCapTicks !== null) {
		if (lightIdx === 0 && bidATicks > hedgeCapTicks) {
			bidATicks = hedgeCapTicks;
			hedgeCapBound = true;
		} else if (lightIdx === 1 && bidBTicks > hedgeCapTicks) {
			bidBTicks = hedgeCapTicks;
			hedgeCapBound = true;
		}
	}

	// Two-sided sub-unit + pairSum cap tie-break (tighter distance leg drops first; B on tie).
	const maxPairTicks = Math.floor(
		Math.min(config.pairSum, 1 - tick) * scale + TICK_EPS,
	);
	let tieStep = 0;
	while (
		!hedgeOnly &&
		bidATicks + bidBTicks > maxPairTicks &&
		tieStep < scale * 2
	) {
		const distA = fairA - fromTicks(bidATicks, scale);
		const distB = fairB - fromTicks(bidBTicks, scale);
		const dropB =
			Math.abs(distA - distB) <= EPS ? tieStep % 2 === 0 : distB < distA;
		if (dropB) {
			bidBTicks -= 1;
		} else {
			bidATicks -= 1;
		}
		tieStep += 1;
	}

	const validSide = (idx: 0 | 1): boolean => {
		const bidT = idx === 0 ? bidATicks : bidBTicks;
		const top = idx === 0 ? topA : topB;
		const mid = idx === 0 ? fairA : fairB;
		if (bidT < 1 || bidT >= top.ask) return false;
		if (idx === lightIdx && hedgeLotsUnknown) return false;
		// Risk-reducing light-leg hedges stay valid outside the rewards band or
		// fair-price band so FIFO maxHedgePairSum never strands an unmatched leg.
		if (idx === lightIdx) return true;
		return mid - fromTicks(bidT, scale) < maxSpreadUsd - EPS;
	};

	const baseShares = Math.max(config.sizeShares, input.rewards.minSizeShares);
	let includeA = !hedgeOnly || lightIdx === 0;
	let includeB = !hedgeOnly || lightIdx === 1;
	let withheldTokenId: string | null = hedgeOnly
		? heavyIdx === 0
			? tokenA.tokenId
			: tokenB.tokenId
		: null;
	let detail: string | null = extremeOddsHedgeOnly
		? "extreme_odds_hedge_only"
		: overroundHedgeOnly
			? "event_overround_hedge_only"
			: regimeFreezeHedgeOnly
				? "regime_freeze_hedge_only"
				: null;

	// Hard inventoryCapShares check on heavy leg (0.05-sh CLOB rounding dust).
	// Also withhold heavy leg when hedgeLotsUnknown is true so unknown cost
	// basis never increases unhedged exposure.
	if (heavyIdx !== null && hedgeLotsUnknown) {
		if (heavyIdx === 0 && includeA) {
			includeA = false;
			withheldTokenId = tokenA.tokenId;
			detail ??= "hedge_lots_unknown";
		} else if (heavyIdx === 1 && includeB) {
			includeB = false;
			withheldTokenId = tokenB.tokenId;
			detail ??= "hedge_lots_unknown";
		}
	} else if (
		heavyIdx !== null &&
		unmatched[heavyIdx] + baseShares >
			config.inventoryCapShares + CAP_DUST_SHARES
	) {
		if (heavyIdx === 0 && includeA) {
			includeA = false;
			withheldTokenId = tokenA.tokenId;
			detail ??= "unmatched_shares";
		} else if (heavyIdx === 1 && includeB) {
			includeB = false;
			withheldTokenId = tokenB.tokenId;
			detail ??= "unmatched_shares";
		}
	}

	if (includeA && !validSide(0)) {
		if (hedgeOnly || heavyIdx === 0 || (lightIdx === 0 && hedgeLotsUnknown)) {
			includeA = false;
		} else {
			return refuse(
				input,
				"refused",
				"spread_outside_rewards_band",
				"leg_a_outside_band",
				{
					fairA,
					bidA: fromTicks(bidATicks, scale),
					maxSpreadUsd,
					heldCostUsdc,
				},
			);
		}
	}
	if (includeB && !validSide(1)) {
		if (hedgeOnly || heavyIdx === 1 || (lightIdx === 1 && hedgeLotsUnknown)) {
			includeB = false;
		} else {
			return refuse(
				input,
				"refused",
				"spread_outside_rewards_band",
				"leg_b_outside_band",
				{
					fairA,
					bidB: fromTicks(bidBTicks, scale),
					maxSpreadUsd,
					heldCostUsdc,
				},
			);
		}
	}

	if (!includeA && !includeB) {
		return refuse(
			input,
			"refused",
			extremeOddsHedgeOnly
				? "extreme_odds"
				: overroundHedgeOnly
					? "spread_outside_rewards_band"
					: regimeFreezeHedgeOnly
						? "regime_freeze"
						: "pair_too_dear",
			hedgeLotsUnknown ? "hedge_lots_unknown" : "no_valid_side",
			{
				fairA,
				heldCostUsdc,
				unmatchedShares: unmatched,
				hedgeCapBound,
				hedgeLotsUnknown,
				...regimeDiag,
			},
		);
	}

	const activeIndices: Array<0 | 1> = [];
	if (includeA) activeIndices.push(0);
	if (includeB) activeIndices.push(1);

	const minNotionalShares = activeIndices.reduce<number>((acc, idx) => {
		const meta = idx === 0 ? metaA : metaB;
		const bid = fromTicks(idx === 0 ? bidATicks : bidBTicks, scale);
		const floorUsd =
			meta.minOrderUsdc !== null && meta.minOrderUsdc > 0
				? meta.minOrderUsdc
				: 0;
		if (floorUsd <= 0) return acc;
		return Math.max(acc, Math.ceil(floorUsd / bid - EPS));
	}, 0);
	const shares = Math.max(baseShares, minNotionalShares);

	let activeQuotes: MarketMakerQuote[] = activeIndices.map((idx) => {
		const token = idx === 0 ? tokenA : tokenB;
		const bid = fromTicks(idx === 0 ? bidATicks : bidBTicks, scale);
		return {
			tokenId: token.tokenId,
			outcome: token.outcome,
			level: 1,
			limitPrice: bid,
			shares,
			sizeUsdc: roundUsdc(shares * bid),
		};
	});

	// maxUnhedgedCostUsd: withhold heavy/opening leg, keep light-leg hedge live.
	if (config.maxUnhedgedCostUsd !== undefined) {
		const maxUnhedged = config.maxUnhedgedCostUsd;
		const filtered = activeQuotes.filter((q) => {
			if (lightIdx !== null && q.tokenId === input.tokens[lightIdx]?.tokenId) {
				return true;
			}
			const over = heldUnhedgedCostUsd + q.sizeUsdc > maxUnhedged + EPS;
			if (over) {
				withheldTokenId = q.tokenId;
				detail = "max_unhedged_cost";
			}
			return !over;
		});
		if (filtered.length === 0) {
			return refuse(input, "refused", "market_cap", "max_unhedged_cost", {
				fairA,
				heldCostUsdc,
				unmatchedShares: unmatched,
				sizeShares: shares,
			});
		}
		activeQuotes = filtered;
	}

	// 2 * marketCapUsd hedge exemption (matching plan.ts:2508): never evict filled slots.
	let plannedCostUsdc = roundUsdc(
		activeQuotes.reduce((s, q) => s + q.sizeUsdc, 0),
	);
	if (plannedCostUsdc + heldCostUsdc > config.marketCapUsd + EPS) {
		if (heavyIdx === null) {
			return refuse(input, "refused", "market_cap", "planned_plus_held", {
				fairA,
				plannedCostUsdc,
				heldCostUsdc,
			});
		}
		const heavyTokenId = input.tokens[heavyIdx]?.tokenId;
		if (activeQuotes.some((q) => q.tokenId === heavyTokenId)) {
			activeQuotes = activeQuotes.filter((q) => q.tokenId !== heavyTokenId);
			withheldTokenId = heavyTokenId ?? null;
			detail = "market_cap_hedge_only";
		}
		plannedCostUsdc = roundUsdc(
			activeQuotes.reduce((s, q) => s + q.sizeUsdc, 0),
		);
		if (
			activeQuotes.length === 0 ||
			plannedCostUsdc + heldCostUsdc > 2 * config.marketCapUsd + EPS
		) {
			return refuse(
				input,
				"refused",
				"market_cap",
				detail ?? "planned_plus_held",
				{
					fairA,
					plannedCostUsdc,
					heldCostUsdc,
				},
			);
		}
	}

	const desiredByToken = new Map(activeQuotes.map((q) => [q.tokenId, q]));
	const deadband = band.requoteTicks * tick;
	const heldTokens = new Set<string>();
	const cancels: MarketMakerCancel[] = [];
	const sortedOpen = input.ownOrders
		.slice()
		.sort((a, b) =>
			a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
		);
	for (const open of sortedOpen) {
		const desired = desiredByToken.get(open.tokenId);
		const dropNow =
			band.dropCancelEager === true &&
			desired !== undefined &&
			open.limitPrice > desired.limitPrice + EPS;
		if (
			desired &&
			!dropNow &&
			open.level === desired.level &&
			!heldTokens.has(open.tokenId) &&
			Math.abs(open.limitPrice - desired.limitPrice) < deadband - EPS &&
			Math.abs(open.shares - desired.shares) < 0.01
		) {
			heldTokens.add(open.tokenId);
			continue;
		}
		cancels.push({
			orderId: open.orderId,
			tokenId: open.tokenId,
			level: open.level,
			reason: "replaced",
		});
	}
	const intents = activeQuotes.filter((q) => !heldTokens.has(q.tokenId));
	const reason: MarketMakerReason | MarketMakerRewardsReason =
		intents.length === 0 && cancels.length === 0
			? "quote_hold"
			: withheldTokenId !== null
				? "inventory_cap"
				: "quoted";

	return {
		status: "quoted",
		reason,
		detail,
		intents,
		quotes: activeQuotes,
		takes: [],
		cancels,
		diagnostics: emptyDiagnostics({
			fairSource: "rewards_mid",
			fairA,
			spreadTicks: [topA.ask - topA.bid, topB.ask - topB.bid],
			bidA: fromTicks(bidATicks, scale),
			bidB: fromTicks(bidBTicks, scale),
			unmatchedShares: unmatched,
			plannedCostUsdc,
			heldCostUsdc,
			withheldTokenId,
			sizeShares: shares,
			inventoryCapShares: config.inventoryCapShares,
			hedgeCapBound,
			hedgeLotsUnknown,
			...regimeDiag,
		}),
	};
}

/**
 * Pure eager cancel check for `frameCancels` when `config.rewardsBand` is set.
 * Unknown/stale books emit no cancels (`UNKNOWN_IS_NOT_STALE`), EXCEPT
 * `weather_floor_eliminated`, which cancels all open orders immediately.
 */
export function staleOwnedRewardsBids(
	input: MarketMakerRewardsInput,
	config: MarketMakerRewardsConfig,
): MarketMakerCancel[] {
	if (input.ownOrders.length === 0 || input.tokens.length !== 2) return [];
	if (isWeatherFloorEliminated(input, config)) {
		return cancelAll(input, "weather_floor_eliminated");
	}
	if (isWeatherFloorUnavailable(input, config)) {
		return cancelAll(input, "weather_floor_unavailable");
	}
	const band = config.rewardsBand;
	if (!band || !input.rewards) return [];
	const [tokenA, tokenB] = input.tokens as [
		MarketMakerTokenFacts,
		MarketMakerTokenFacts,
	];
	if (!tokenA.metadata || !tokenB.metadata) return [];
	const scale = tickScale(tokenA.metadata.tickSize);
	if (scale === null || tickScale(tokenB.metadata.tickSize) !== scale) {
		return [];
	}
	if (
		!tokenA.book ||
		!tokenB.book ||
		!ageIsFresh(tokenA.book.observedAtMs, input.nowMs, band.staleBookMs) ||
		!ageIsFresh(tokenB.book.observedAtMs, input.nowMs, band.staleBookMs)
	) {
		return [];
	}
	const topA = validTop(tokenA, scale);
	const topB = validTop(tokenB, scale);
	if (!topA || !topB) return [];
	const maxSpreadUsd = input.rewards.maxSpreadCents / 100;
	const fairA = (topA.bid + topA.ask) / (2 * scale);
	const fairB = 1 - fairA;

	const heldA = heldSideFor(input, tokenA.tokenId);
	const heldB = heldSideFor(input, tokenB.tokenId);
	const unmatched: [number, number] = [
		Math.max(0, heldA.shares - heldB.shares),
		Math.max(0, heldB.shares - heldA.shares),
	];
	const { heavyIdx, hedgeCapTicks, hedgeLotsUnknown } = computeFifoHedgeCap(
		[heldA, heldB],
		unmatched,
		scale,
		config.maxHedgePairSum,
	);
	const lightIdx = heavyIdx === null ? null : heavyIdx === 0 ? 1 : 0;

	const eventSumCheck = resolveEventSumProb(
		input.externalSignals,
		input.nowMs,
		band.staleBookMs,
	);
	const effectiveEventSumProb = eventSumCheck.ok ? eventSumCheck.value : null;
	const isEventOverround =
		band.maxEventSumProb !== undefined &&
		effectiveEventSumProb !== null &&
		effectiveEventSumProb > band.maxEventSumProb + EPS;
	const isRegimeToxic =
		band.regimeFreezeEnabled === true &&
		isRewardsRegimeToxicForStale(
			[tokenA, tokenB],
			input.streamingFeatures,
			input.nowMs,
			band.staleBookMs,
		);
	if (
		(isEventOverround || isRegimeToxic) &&
		heavyIdx !== null &&
		(hedgeLotsUnknown || hedgeCapTicks === null)
	) {
		return cancelAll(
			input,
			isEventOverround ? "stale_bid" : "regime_freeze",
		);
	}

	const halfSpread = (topA.ask - topA.bid) / (2 * scale);
	const targetOffsetUsd = Math.max(
		halfSpread,
		Math.min(
			band.maxQuoteOffsetCents / 100,
			band.quoteOffsetFraction * maxSpreadUsd,
		),
	);
	const baseTargetBidTicksA = floorTick(
		Math.min(fairA - targetOffsetUsd, (topA.ask - 1) / scale),
		scale,
	);
	const baseTargetBidTicksB = floorTick(
		Math.min(fairB - targetOffsetUsd, (topB.ask - 1) / scale),
		scale,
	);

	return input.ownOrders
		.flatMap((order) => {
			const idx = order.tokenId === tokenA.tokenId ? 0 : 1;
			const top = idx === 0 ? topA : topB;
			const mid = idx === 0 ? fairA : fairB;
			const orderTicks = toTicks(order.limitPrice, scale);
			if (orderTicks === null) return [];
			const isNonRegimeStale =
				orderTicks >= top.ask ||
				(isEventOverround && idx !== lightIdx) ||
				(idx !== lightIdx && mid - order.limitPrice >= maxSpreadUsd - EPS) ||
				(band.dropCancelEager === true &&
					idx !== lightIdx &&
					orderTicks > (idx === 0 ? baseTargetBidTicksA : baseTargetBidTicksB)) ||
				(idx === lightIdx &&
					hedgeCapTicks !== null &&
					orderTicks > hedgeCapTicks);
			if (isNonRegimeStale) {
				return [
					{
						orderId: order.orderId,
						tokenId: order.tokenId,
						level: order.level,
						reason: "stale_bid" as const,
					},
				];
			}
			if (isRegimeToxic && idx !== lightIdx) {
				return [
					{
						orderId: order.orderId,
						tokenId: order.tokenId,
						level: order.level,
						reason: "regime_freeze" as MarketMakerReason,
					},
				];
			}
			return [];
		})
		.sort((a, b) =>
			a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
		);
}

export type MarketMakerRewardsFactsV2 = MarketMakerFactsV2 & {
	readonly rewards?: MarketMakerRewardsFacts;
	readonly weatherFloor?: MarketMakerWeatherFloorFact | null;
	readonly weatherStationExpected?: boolean;
	readonly eventSumProb?: number | null;
};

export type MarketMakerRewardsRunFactsV2 = MarketMakerRunFactsV2 & {
	readonly endDateMs?: number | null;
	readonly weatherObservedAtMs?: number | null;
	readonly eventSumProbObservedAtMs?: number | null;
	readonly streamingFeatures?: MarketMakerRewardsInput["streamingFeatures"];
};

/** Wrapper split preserving `planner/input-split.ts` untouched when rewards/weather fields are absent. */
export function splitMarketMakerRewardsInput(input: MarketMakerRewardsInput): {
	readonly facts: MarketMakerRewardsFactsV2;
	readonly runFacts: MarketMakerRewardsRunFactsV2;
} {
	const hasRewards = input.rewards !== undefined;
	const hasSignals = input.externalSignals !== undefined;
	const hasEndDate = input.endDateMs !== undefined;
	const hasStreamingFeatures = input.streamingFeatures !== undefined;
	const signals = input.externalSignals;
	const base = splitMarketMakerInput(input);
	if (!hasRewards && !hasSignals && !hasEndDate && !hasStreamingFeatures) {
		return base;
	}
	const facts: MarketMakerRewardsFactsV2 = {
		...base.facts,
		...(hasRewards ? { rewards: input.rewards } : {}),
		...(hasSignals && signals?.weatherFloor !== undefined
			? { weatherFloor: signals.weatherFloor }
			: {}),
		...(hasSignals && signals?.weatherStationExpected !== undefined
			? { weatherStationExpected: signals.weatherStationExpected }
			: {}),
		...(hasSignals && signals?.eventSumProb !== undefined
			? { eventSumProb: signals.eventSumProb }
			: {}),
	};
	const runFacts: MarketMakerRewardsRunFactsV2 = {
		...base.runFacts,
		...(hasEndDate ? { endDateMs: input.endDateMs } : {}),
		...(hasSignals && signals?.weatherObservedAtMs !== undefined
			? { weatherObservedAtMs: signals.weatherObservedAtMs }
			: {}),
		...(hasSignals && signals?.eventSumProbObservedAtMs !== undefined
			? { eventSumProbObservedAtMs: signals.eventSumProbObservedAtMs }
			: {}),
		...(hasStreamingFeatures
			? { streamingFeatures: input.streamingFeatures }
			: {}),
	};
	return { facts, runFacts };
}

/** Exact inverse of `splitMarketMakerRewardsInput`. */
export function joinMarketMakerRewardsInput(
	facts: MarketMakerRewardsFactsV2,
	runFacts: MarketMakerRewardsRunFactsV2,
): MarketMakerRewardsInput {
	const {
		rewards,
		weatherFloor,
		weatherStationExpected,
		eventSumProb,
		...baseFacts
	} = facts;
	const {
		endDateMs,
		weatherObservedAtMs,
		eventSumProbObservedAtMs,
		streamingFeatures,
		...baseRunFacts
	} = runFacts;
	const base = joinMarketMakerInput(baseFacts, baseRunFacts);
	const hasSignals =
		weatherFloor !== undefined ||
		weatherObservedAtMs !== undefined ||
		weatherStationExpected !== undefined ||
		eventSumProb !== undefined ||
		eventSumProbObservedAtMs !== undefined;
	return {
		...base,
		...(rewards !== undefined ? { rewards } : {}),
		...(endDateMs !== undefined ? { endDateMs } : {}),
		...(streamingFeatures !== undefined ? { streamingFeatures } : {}),
		...(hasSignals
			? {
					externalSignals: {
						...(weatherFloor !== undefined ? { weatherFloor } : {}),
						...(weatherObservedAtMs !== undefined
							? { weatherObservedAtMs }
							: {}),
						...(weatherStationExpected !== undefined
							? { weatherStationExpected }
							: {}),
						...(eventSumProb !== undefined ? { eventSumProb } : {}),
						...(eventSumProbObservedAtMs !== undefined
							? { eventSumProbObservedAtMs }
							: {}),
					},
				}
			: {}),
	};
}

export type { MarketMakerFactOwnOrderV2, MarketMakerPlan };
