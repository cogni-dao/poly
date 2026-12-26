// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure point-in-time Liquidity Rewards scorer for hosted catalog replays of
 * `poly.rewards-maker` (task.1791071351, `use-backtest` §6.4 Rev 2).
 *
 * Reuses `computeQuadraticDistanceFactor` and `computeAnonymousPoolScoreProxy`
 * directly from `selectors/rewards-ranker/rules/rank-rewards.ts` so there is
 * zero formula duplication and `MARKET_MAKER_PLANNER_DIGEST` stays untouched.
 *
 * Invariants:
 *   - NO_LOOKAHEAD — for `rewardsParamSource === "marker"`, timestamps strictly
 *     before the earliest marker return all-null fields (never falling back to
 *     `market.rewards*` or raw `market.closed`).
 *   - UNKNOWN_REFUSES — missing/unknown `rewardsParamSource` maps to
 *     `"unavailable"` with all-null fields; absent `l2_bids`/`l2_asks` skips
 *     scoring instead of fabricating `Q_pool = 0` (100% share).
 *   - UTC_DAILY_CLIFF — Polymarket's `$1.00/day` minimum payout cliff is
 *     applied per UTC day across the merged cross-shard daily totals.
 *   - SEPARATE_FROM_PNL — modeled rewards are never folded into `settledNetUsdc`.
 */

import {
	computeAnonymousPoolScoreProxy,
	computeQuadraticDistanceFactor,
	type RewardsBookLevel,
} from "../../app/src/features/algorithms/selectors/rewards-ranker/rules/rank-rewards";

export type RewardsParamSource =
	| "marker"
	| "gamma_fallback_non_pit"
	| "unavailable";

export interface RewardsParamChange {
	readonly atMs: number;
	readonly dailyRateUsd: number | null;
	readonly maxSpreadCents: number | null;
	readonly minSizeShares: number | null;
	readonly acceptingOrders: boolean | null;
	readonly closed: boolean | null;
	readonly takerFeeRate: number | null;
}

export interface RewardsMarketMetaLike {
	readonly conditionId: string;
	readonly tokens: readonly [
		{ readonly tokenId: string },
		{ readonly tokenId: string },
	];
	readonly acceptingOrders?: boolean | null;
	readonly closed?: boolean | null;
	readonly endedAtMs?: number | null;
	readonly rewardsParamSource?: string | null;
	readonly rewardsParamChanges?: readonly RewardsParamChange[] | null;
	readonly rewardsDailyRateUsd?: number | null;
	readonly rewardsMaxSpreadCents?: number | null;
	readonly rewardsMinSizeShares?: number | null;
	readonly takerFeeRate?: number | null;
}

export interface PitRewardsParams {
	readonly source: RewardsParamSource;
	readonly hasParams: boolean;
	readonly dailyRateUsd: number | null;
	readonly maxSpreadCents: number | null;
	readonly minSizeShares: number | null;
	readonly acceptingOrders: boolean | null;
	readonly closed: boolean | null;
	readonly takerFeeRate: number | null;
}

export interface RewardsBookLike {
	readonly bid: number | null;
	readonly ask: number | null;
	readonly l2_bids?: readonly RewardsBookLevel[];
	readonly l2_asks?: readonly RewardsBookLevel[];
}

export interface RewardsOrderLike {
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly price: number;
	readonly shares: number;
}

export interface RewardsMinuteScoreResult {
	readonly quoted: boolean;
	readonly scoring: boolean;
	readonly minuteGrossUsdc: number;
}

const EPS = 1e-9;
const BOOST_BAND_MIN_MID = 0.1;
const BOOST_BAND_MAX_MID = 0.9;
const MINUTES_PER_UTC_DAY = 1440;
const UTC_DAILY_PAYOUT_CLIFF_USDC = 1.0;

const NULL_PARAMS = (source: RewardsParamSource): PitRewardsParams => ({
	source,
	hasParams: false,
	dailyRateUsd: null,
	maxSpreadCents: null,
	minSizeShares: null,
	acceptingOrders: null,
	closed: null,
	takerFeeRate: null,
});

function finiteOrNull(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function boolOrNull(v: unknown): boolean | null {
	return typeof v === "boolean" ? v : null;
}

/** Strict allowlist classification matching `catalog_replay_meta.py`. */
export function rewardsParamSourceOf(
	market: Pick<RewardsMarketMetaLike, "rewardsParamSource">,
): RewardsParamSource {
	if (market.rewardsParamSource === "marker") return "marker";
	if (market.rewardsParamSource === "gamma_fallback_non_pit") {
		return "gamma_fallback_non_pit";
	}
	return "unavailable";
}

/**
 * Point-in-time Liquidity Rewards parameters for `market` at `nowMs`.
 *
 * Preserves input order for `"marker"` rows (which `catalog_replay_meta.py`
 * sorts by `(ts_ns, seq)` and ceils to `atMs`), so equal-`atMs` updates let
 * the latest `seq` win.
 */
export function rewardsParamsAt(
	market: RewardsMarketMetaLike,
	nowMs: number,
): PitRewardsParams {
	const source = rewardsParamSourceOf(market);
	if (source === "unavailable") {
		return NULL_PARAMS("unavailable");
	}
	if (source === "marker") {
		const changes = market.rewardsParamChanges;
		if (!Array.isArray(changes) || changes.length === 0) {
			return NULL_PARAMS("marker");
		}
		let active: RewardsParamChange | null = null;
		for (const entry of changes) {
			if (
				!entry ||
				typeof entry.atMs !== "number" ||
				!Number.isFinite(entry.atMs)
			) {
				continue;
			}
			if (entry.atMs <= nowMs) {
				active = entry;
			}
		}
		if (active === null) {
			return NULL_PARAMS("marker");
		}
		const dailyRateUsd = finiteOrNull(active.dailyRateUsd);
		const maxSpreadCents = finiteOrNull(active.maxSpreadCents);
		const minSizeShares = finiteOrNull(active.minSizeShares);
		return {
			source: "marker",
			hasParams:
				dailyRateUsd !== null ||
				maxSpreadCents !== null ||
				minSizeShares !== null,
			dailyRateUsd,
			maxSpreadCents,
			minSizeShares,
			acceptingOrders: boolOrNull(active.acceptingOrders),
			closed: boolOrNull(active.closed),
			takerFeeRate: finiteOrNull(active.takerFeeRate),
		};
	}
	const dailyRateUsd = finiteOrNull(market.rewardsDailyRateUsd);
	const maxSpreadCents = finiteOrNull(market.rewardsMaxSpreadCents);
	const minSizeShares = finiteOrNull(market.rewardsMinSizeShares);
	const closed =
		market.closed === true &&
		market.endedAtMs !== null &&
		market.endedAtMs !== undefined &&
		Number.isFinite(market.endedAtMs) &&
		nowMs >= market.endedAtMs;
	return {
		source: "gamma_fallback_non_pit",
		hasParams:
			dailyRateUsd !== null ||
			maxSpreadCents !== null ||
			minSizeShares !== null,
		dailyRateUsd,
		maxSpreadCents,
		minSizeShares,
		acceptingOrders: boolOrNull(market.acceptingOrders),
		closed,
		takerFeeRate: finiteOrNull(market.takerFeeRate),
	};
}

export function utcDayKey(nowMs: number): string {
	return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Score one UTC-minute boundary snapshot for one market and one arm.
 * Mutates `dailyGrossByUtcDay` only when `minuteGrossUsdc > 0`.
 */
export function scoreRewardsMinute(args: {
	readonly market: RewardsMarketMetaLike;
	readonly nowMs: number;
	readonly yesBook: RewardsBookLike | null | undefined;
	readonly openOrders: readonly RewardsOrderLike[];
	readonly dailyGrossByUtcDay: Record<string, number>;
}): RewardsMinuteScoreResult {
	const { market, nowMs, yesBook, openOrders, dailyGrossByUtcDay } = args;
	const buyOrders = openOrders.filter(
		(o) =>
			o.side === "BUY" &&
			Number.isFinite(o.price) &&
			Number.isFinite(o.shares) &&
			o.shares > EPS,
	);
	const quoted = buyOrders.length > 0;
	if (!quoted) {
		return { quoted: false, scoring: false, minuteGrossUsdc: 0 };
	}

	const pit = rewardsParamsAt(market, nowMs);
	if (
		pit.dailyRateUsd === null ||
		!(pit.dailyRateUsd > 0) ||
		pit.maxSpreadCents === null ||
		!(pit.maxSpreadCents > 0) ||
		pit.minSizeShares === null ||
		!(pit.minSizeShares > 0) ||
		pit.acceptingOrders === false ||
		pit.closed === true
	) {
		return { quoted: true, scoring: false, minuteGrossUsdc: 0 };
	}

	if (
		!yesBook ||
		yesBook.bid === null ||
		yesBook.ask === null ||
		!Number.isFinite(yesBook.bid) ||
		!Number.isFinite(yesBook.ask) ||
		!(yesBook.bid > 0) ||
		!(yesBook.ask < 1) ||
		!(yesBook.ask > yesBook.bid) ||
		!Array.isArray(yesBook.l2_bids) ||
		!Array.isArray(yesBook.l2_asks)
	) {
		return { quoted: true, scoring: false, minuteGrossUsdc: 0 };
	}

	const midYes = (yesBook.bid + yesBook.ask) / 2;
	const midNo = 1 - midYes;
	const maxSpreadUsd = pit.maxSpreadCents / 100;
	const inBoostBand =
		midYes >= BOOST_BAND_MIN_MID && midYes <= BOOST_BAND_MAX_MID;
	const yesTokenId = market.tokens[0].tokenId;
	const noTokenId = market.tokens[1].tokenId;

	let q1 = 0;
	let q2 = 0;
	for (const order of buyOrders) {
		if (order.shares < pit.minSizeShares - EPS) continue;
		if (order.tokenId === yesTokenId) {
			const w = computeQuadraticDistanceFactor(
				midYes - order.price,
				maxSpreadUsd,
			);
			if (w > 0) q1 += w * order.shares;
		} else if (order.tokenId === noTokenId) {
			const w = computeQuadraticDistanceFactor(
				midNo - order.price,
				maxSpreadUsd,
			);
			if (w > 0) q2 += w * order.shares;
		}
	}

	const qArm = inBoostBand
		? Math.max(Math.min(q1, q2), Math.max(q1, q2) / 3)
		: Math.min(q1, q2);
	if (!(qArm > 0)) {
		return { quoted: true, scoring: false, minuteGrossUsdc: 0 };
	}

	const { poolProxy: qPool } = computeAnonymousPoolScoreProxy(
		yesBook.l2_bids,
		yesBook.l2_asks,
		midYes,
		maxSpreadUsd,
		inBoostBand,
	);
	const denom = qPool + qArm;
	if (!(denom > 0) || !Number.isFinite(denom)) {
		return { quoted: true, scoring: false, minuteGrossUsdc: 0 };
	}

	const minuteGrossUsdc =
		(pit.dailyRateUsd / MINUTES_PER_UTC_DAY) * (qArm / denom);
	if (!(minuteGrossUsdc > 0) || !Number.isFinite(minuteGrossUsdc)) {
		return { quoted: true, scoring: true, minuteGrossUsdc: 0 };
	}
	const dayKey = utcDayKey(nowMs);
	dailyGrossByUtcDay[dayKey] =
		(dailyGrossByUtcDay[dayKey] ?? 0) + minuteGrossUsdc;
	return { quoted: true, scoring: true, minuteGrossUsdc };
}

/** Merge per-UTC-day gross reward maps across shards before applying the daily cliff. */
export function mergeDailyGrossRewards(
	maps: readonly (Readonly<Record<string, number>> | undefined)[],
): Record<string, number> {
	const merged: Record<string, number> = {};
	for (const map of maps) {
		if (!map) continue;
		for (const [day, val] of Object.entries(map)) {
			if (typeof val !== "number" || !Number.isFinite(val) || val <= 0)
				continue;
			merged[day] = (merged[day] ?? 0) + val;
		}
	}
	return merged;
}

/** Apply Polymarket's `$1.00/day` UTC payout cliff across sorted UTC day keys. */
export function finalizeDailyRewards(byDay: Readonly<Record<string, number>>): {
	readonly modeledGrossRewardsUsdc: number;
	readonly modeledRewardsUsdc: number;
} {
	const keys = Object.keys(byDay).sort();
	let gross = 0;
	let net = 0;
	for (const k of keys) {
		const dayTotal = byDay[k] ?? 0;
		if (!Number.isFinite(dayTotal) || dayTotal <= 0) continue;
		gross += dayTotal;
		if (dayTotal >= UTC_DAILY_PAYOUT_CLIFF_USDC) {
			net += dayTotal;
		}
	}
	return {
		modeledGrossRewardsUsdc: gross,
		modeledRewardsUsdc: net,
	};
}
