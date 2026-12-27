// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/calibration-math`
 * Purpose: Pure live-vs-backtest calibration math for `poly.backtest-accuracy@1`
 *   (shared server/CLI single source of truth; re-exported by `scripts/quant/backtest-accuracy-lib.ts`).
 * Scope: Server/CLI-only (uses `node:crypto`). Zero I/O. Never import from client components.
 *   1. `TRADE` fills joined to backtest `?include=markets` on lowercase `condition_id`
 *      using backtest `winnerTokenId` (ex-rebate, ex-rewards on both sides; never `REDEEM`).
 *   2. `REWARD` payouts aggregated at wallet x UTC window `[windowStart, windowEnd)`
 *      (Data API v2 `REWARD` rows carry `condition_id: ""`).
 * Zero denominator always produces `null` (never `0` or `Infinity`).
 * Links: work/items/task.1791071327, work/items/task.1791071375
 * @public
 */

import { createHash } from "node:crypto";

export interface BacktestMarketCalibrationRow {
	readonly conditionId: string;
	readonly settled: boolean;
	readonly winnerTokenId: string | null;
	readonly fills: number;
	readonly costUsdc: number;
	readonly netUsdc: number | null;
}

export interface LiveTradeActivityRow {
	readonly type: string;
	readonly condition_id: string;
	readonly token_id: string;
	readonly side: string;
	readonly size: number;
	readonly usdc_size: number;
	readonly timestamp: number;
}

export interface LiveRewardActivityRow {
	readonly type: string;
	readonly usdc_size: number;
	readonly timestamp: number;
}

export interface ComputedCalibrationMetrics {
	readonly cohortSha256: string;
	readonly overlapMarkets: number;
	readonly liveSettledMarkets: number;
	readonly liveFills: number;
	readonly backtestFills: number;
	readonly liveCostUsdc: number;
	readonly backtestCostUsdc: number;
	readonly liveEdgePct: number | null;
	readonly backtestEdgePct: number | null;
	readonly edgeBiasPct: number | null;
	readonly edgeWmaePct: number | null;
	readonly fillRatio: number | null;
	readonly liveRewardsUsdc: number | null;
	readonly modeledRewardsUsdc: number | null;
	readonly rewardsRatio: number | null;
}

const DISALLOWED_ACTIVITY_TYPES = new Set(["SPLIT", "MERGE", "CONVERSION"]);

function round6(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

export function computeCohortSha256(args: {
	readonly algorithmId: string;
	readonly windowStart: string;
	readonly windowEnd: string;
	readonly conditionIds: readonly string[];
}): string {
	const startIso = new Date(Date.parse(args.windowStart)).toISOString();
	const endIso = new Date(Date.parse(args.windowEnd)).toISOString();
	const uniqueSorted = [
		...new Set(args.conditionIds.map((c) => c.trim().toLowerCase())),
	]
		.filter((c) => c.length > 0)
		.sort();
	const canonical = JSON.stringify({
		algorithmId: args.algorithmId,
		conditionIds: uniqueSorted,
		windowEnd: endIso,
		windowStart: startIso,
	});
	return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function computeBacktestAccuracyMetrics(args: {
	readonly algorithmId: string;
	readonly windowStart: string;
	readonly windowEnd: string;
	readonly backtestMarkets: readonly BacktestMarketCalibrationRow[];
	readonly liveActivities: readonly LiveTradeActivityRow[];
	readonly liveRewards: readonly LiveRewardActivityRow[];
	readonly modeledRewardsUsdc: number | null;
	/** True when computing wallet x UTC window rewards calibration (`poly.rewards-maker`). */
	readonly includeRewardsWindow: boolean;
}): ComputedCalibrationMetrics {
	const startSec = Date.parse(args.windowStart) / 1_000;
	const endSec = Date.parse(args.windowEnd) / 1_000;
	if (
		!Number.isFinite(startSec) ||
		!Number.isFinite(endSec) ||
		endSec < startSec
	) {
		throw new Error("invalid calibration window bounds");
	}

	const btByCond = new Map<string, BacktestMarketCalibrationRow>();
	for (const m of args.backtestMarkets) {
		if (
			!m.settled ||
			!m.winnerTokenId ||
			m.netUsdc === null ||
			!Number.isFinite(m.netUsdc) ||
			!Number.isFinite(m.costUsdc) ||
			m.costUsdc < 0 ||
			!Number.isFinite(m.fills) ||
			m.fills < 0
		) {
			continue;
		}
		btByCond.set(m.conditionId.trim().toLowerCase(), m);
	}

	interface LiveCondAgg {
		fills: number;
		buyCost: number;
		sellProceeds: number;
		winningShares: number;
	}
	const liveByCond = new Map<string, LiveCondAgg>();

	for (const row of args.liveActivities) {
		if (!Number.isFinite(row.timestamp)) {
			throw new Error("invalid_live_activity_timestamp");
		}
		if (row.timestamp < startSec || row.timestamp >= endSec) continue;
		const typ = row.type.trim().toUpperCase();
		if (DISALLOWED_ACTIVITY_TYPES.has(typ)) {
			throw new Error(`unsupported_live_activity_type:${typ}`);
		}
		if (typ !== "TRADE") continue;
		const cid = row.condition_id.trim().toLowerCase();
		if (!cid) continue;
		const bt = btByCond.get(cid);
		if (!bt?.winnerTokenId) continue;
		if (
			!Number.isFinite(row.size) ||
			!Number.isFinite(row.usdc_size) ||
			row.size < 0 ||
			row.usdc_size < 0
		) {
			throw new Error("invalid_live_activity_amounts");
		}
		const side = row.side.trim().toUpperCase();
		if (side !== "BUY" && side !== "SELL") continue;
		let agg = liveByCond.get(cid);
		if (!agg) {
			agg = { fills: 0, buyCost: 0, sellProceeds: 0, winningShares: 0 };
			liveByCond.set(cid, agg);
		}
		agg.fills += 1;
		if (side === "BUY") {
			agg.buyCost += row.usdc_size;
			if (row.token_id === bt.winnerTokenId) agg.winningShares += row.size;
		} else {
			agg.sellProceeds += row.usdc_size;
			if (row.token_id === bt.winnerTokenId) agg.winningShares -= row.size;
		}
	}

	const overlapConds = [...liveByCond.keys()].sort();
	let liveFills = 0;
	let btFills = 0;
	let liveCostUsdc = 0;
	let btCostUsdc = 0;
	let liveNetUsdc = 0;
	let btNetUsdc = 0;
	let wmaeNum = 0;
	let wmaeDen = 0;

	for (const cid of overlapConds) {
		const live = liveByCond.get(cid) as LiveCondAgg;
		const bt = btByCond.get(cid) as BacktestMarketCalibrationRow;
		const marketLiveNet = live.sellProceeds + live.winningShares - live.buyCost;
		const btNet = bt.netUsdc as number;
		liveFills += live.fills;
		btFills += bt.fills;
		liveCostUsdc += live.buyCost;
		btCostUsdc += bt.costUsdc;
		liveNetUsdc += marketLiveNet;
		btNetUsdc += btNet;

		if (live.buyCost > 0 && bt.costUsdc > 0) {
			const liveMktEdge = (marketLiveNet / live.buyCost) * 100;
			const btMktEdge = (btNet / bt.costUsdc) * 100;
			wmaeNum += live.buyCost * Math.abs(btMktEdge - liveMktEdge);
			wmaeDen += live.buyCost;
		}
	}

	const liveEdgePct =
		liveCostUsdc > 0 ? round6((liveNetUsdc / liveCostUsdc) * 100) : null;
	const backtestEdgePct =
		btCostUsdc > 0 ? round6((btNetUsdc / btCostUsdc) * 100) : null;
	const edgeBiasPct =
		liveEdgePct !== null && backtestEdgePct !== null
			? round6(backtestEdgePct - liveEdgePct)
			: null;
	const edgeWmaePct = wmaeDen > 0 ? round6(wmaeNum / wmaeDen) : null;
	const fillRatio = liveFills > 0 ? round6(btFills / liveFills) : null;

	let liveRewardsUsdc: number | null = null;
	let modeledRewardsUsdc: number | null = null;
	let rewardsRatio: number | null = null;
	if (args.includeRewardsWindow) {
		let sumRewards = 0;
		for (const r of args.liveRewards) {
			if (r.type.trim().toUpperCase() !== "REWARD") continue;
			if (!Number.isFinite(r.timestamp)) {
				throw new Error("invalid_live_reward_timestamp");
			}
			if (r.timestamp < startSec || r.timestamp >= endSec) continue;
			if (!Number.isFinite(r.usdc_size) || r.usdc_size < 0) {
				throw new Error("invalid_live_reward_amount");
			}
			sumRewards += r.usdc_size;
		}
		liveRewardsUsdc = round6(sumRewards);
		modeledRewardsUsdc =
			args.modeledRewardsUsdc !== null &&
			Number.isFinite(args.modeledRewardsUsdc) &&
			args.modeledRewardsUsdc >= 0
				? round6(args.modeledRewardsUsdc)
				: null;
		rewardsRatio =
			liveRewardsUsdc > 0 && modeledRewardsUsdc !== null
				? round6(modeledRewardsUsdc / liveRewardsUsdc)
				: null;
	}

	return {
		cohortSha256: computeCohortSha256({
			algorithmId: args.algorithmId,
			windowStart: args.windowStart,
			windowEnd: args.windowEnd,
			conditionIds: overlapConds,
		}),
		overlapMarkets: overlapConds.length,
		liveSettledMarkets: overlapConds.length,
		liveFills,
		backtestFills: btFills,
		liveCostUsdc: round6(liveCostUsdc),
		backtestCostUsdc: round6(btCostUsdc),
		liveEdgePct,
		backtestEdgePct,
		edgeBiasPct,
		edgeWmaePct,
		fillRatio,
		liveRewardsUsdc,
		modeledRewardsUsdc,
		rewardsRatio,
	};
}
