// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/utils/mergeSeriesPoints`
 * Purpose: Pure helper merging Data-API v2 history, server ring-buffer/DB
 *   points, and live CLOB WebSocket ticks into one sorted, deduplicated
 *   probability series for `LiveProbabilityCanvas`.
 * Scope: Pure client/shared utility. Zero IO.
 * Links: work/items/task.1791071342,
 *   https://poly.cognidao.org/knowledge/maximum-volatility-radar
 * @public
 */

import type { CanvasProbabilityPoint } from "../components/LiveProbabilityCanvas";
import type { ChartTimeframe } from "../hooks/useMarketPriceHistory";

export function mergeSeriesPoints(
	historyPoints: readonly CanvasProbabilityPoint[],
	serverPoints: readonly CanvasProbabilityPoint[],
	liveTicks: readonly CanvasProbabilityPoint[],
	timeframe: ChartTimeframe,
	nowMs: number,
): CanvasProbabilityPoint[] {
	const merged: CanvasProbabilityPoint[] = [];
	const pushPoint = (pt: CanvasProbabilityPoint) => {
		if (
			!Number.isFinite(pt.tsMs) ||
			!Number.isFinite(pt.mid) ||
			pt.mid < 0 ||
			pt.mid > 1
		) {
			return;
		}
		merged.push(pt);
	};

	let maxHistoryTs = Number.NEGATIVE_INFINITY;
	for (const pt of historyPoints) {
		pushPoint(pt);
		if (pt.tsMs > maxHistoryTs) maxHistoryTs = pt.tsMs;
	}

	let maxServerTs = maxHistoryTs;
	for (const pt of serverPoints) {
		if (pt.tsMs > maxHistoryTs || historyPoints.length === 0) {
			pushPoint(pt);
			if (pt.tsMs > maxServerTs) maxServerTs = pt.tsMs;
		}
	}

	for (const pt of liveTicks) {
		if (pt.tsMs >= maxServerTs) {
			pushPoint(pt);
		}
	}

	merged.sort((a, b) => a.tsMs - b.tsMs);

	const deduped: CanvasProbabilityPoint[] = [];
	for (const pt of merged) {
		const prev = deduped[deduped.length - 1];
		if (prev && pt.tsMs - prev.tsMs < 250) {
			deduped[deduped.length - 1] = pt;
		} else {
			deduped.push(pt);
		}
	}

	if (timeframe === "LIVE") {
		const cutoff = nowMs - 60 * 60_000;
		const sliced = deduped.filter((p) => p.tsMs >= cutoff);
		const base = sliced.length >= 2 ? sliced : deduped;
		// Trim long flat pre-open placeholder runs (e.g. 5m crypto markets inside 1h history),
		// keeping one anchor point right before the first price move.
		if (base.length >= 6) {
			const firstMid = (base[0] as CanvasProbabilityPoint).mid;
			let firstChange = 0;
			while (
				firstChange < base.length - 1 &&
				Math.abs((base[firstChange] as CanvasProbabilityPoint).mid - firstMid) <
					1e-4
			) {
				firstChange += 1;
			}
			if (firstChange >= 4 && base.length - (firstChange - 1) >= 2) {
				return base.slice(firstChange - 1);
			}
		}
		return base;
	}
	return deduped;
}
