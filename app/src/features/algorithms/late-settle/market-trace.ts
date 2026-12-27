// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/late-settle/market-trace`
 * Purpose: Pure deterministic TradingView-style market-trace projector for
 *   `poly.late-settle` (OUTSIDE `planner/`).
 * Scope: Pure. Zero I/O, zero clocks, zero randomness, zero `node:*` imports.
 * Invariants:
 *   - HONEST_EXIT_MECHANISM: `poly.late-settle` holds winning shares to `$1.00`
 *     settlement (`hold_to_settlement`); never fabricates SELL orders.
 *   - FAIL_CLOSED_CONFIG: invalid/missing config sets `configAvailable: false`
 *     and omits derived ladder lines.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/task.1791071342
 * @public
 */

import {
	dedupeDesiredQuotesAgainstResting,
	formatPositionDirectionSummary,
	formatStandingOrderLabel,
	replayPositionTimeline,
} from "../market-trace-position";
import type {
	AlgorithmMarketTrace,
	AlgorithmMarketTraceInput,
	AlgorithmTraceLine,
	AlgorithmTraceMarker,
	AlgorithmTracePricePoint,
	AlgorithmTraceZone,
} from "../market-trace-types";
import type { LateSettleConfig } from "./planner/plan";

function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function formatCents(prob: number): string {
	const c = Math.round(prob * 1000) / 10;
	return Number.isInteger(c) ? `${c}¢` : `${c.toFixed(1)}¢`;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function projectLateSettleTrace(
	input: AlgorithmMarketTraceInput,
	parseConfig: (raw: unknown) => LateSettleConfig | null,
): AlgorithmMarketTrace {
	const [tokenA, tokenB] = input.tokenIds;
	const [outcomeA, outcomeB] = input.outcomes;
	const config = input.effectiveConfig
		? parseConfig(input.effectiveConfig)
		: null;
	const fillsTruncated = input.fillsTruncated === true;
	const tradesTruncated = input.tradesTruncated === true;
	const restingOrdersTruncated = input.restingOrdersTruncated === true;
	const holdingsComplete = !fillsTruncated && !tradesTruncated;

	const fills = input.fills
		.filter(
			(f) =>
				Number.isFinite(f.tsMs) &&
				Number.isFinite(f.price) &&
				f.price >= 0 &&
				f.price <= 1 &&
				Number.isFinite(f.shares) &&
				f.shares > 0,
		)
		.map((f) => ({
			...f,
			tsMs: Math.round(f.tsMs),
			price: round4(f.price),
			shares: round4(f.shares),
		}))
		.sort((a, b) => a.tsMs - b.tsMs || compareStrings(a.id, b.id));

	let buyFillsCount = 0;
	let sellFillsCount = 0;
	const markers: AlgorithmTraceMarker[] = fills.map((fill) => {
		if (fill.side === "BUY") buyFillsCount += 1;
		else sellFillsCount += 1;
		const isSecondary = fill.tokenId === tokenB;
		const chartProbA = isSecondary
			? round4(1 - fill.price)
			: round4(fill.price);
		const outcomeLabel = isSecondary ? outcomeB : outcomeA;
		return {
			id: fill.id,
			tsMs: fill.tsMs,
			tokenId: fill.tokenId,
			outcomeLabel,
			side: fill.side,
			role: fill.role,
			nativePrice: fill.price,
			chartProbA,
			secondaryProbB: isSecondary ? round4(fill.price) : null,
			shares: fill.shares,
			kind: isSecondary
				? fill.side === "BUY"
					? "opposite_leg_buy"
					: "opposite_leg_sell"
				: fill.side === "BUY"
					? "long_entry"
					: "long_exit",
			label: `${fill.side} ${outcomeLabel} ${fill.shares.toFixed(1)} @ ${formatCents(fill.price)}`,
		};
	});

	const rawSeries: AlgorithmTracePricePoint[] = input.priceSeries
		.filter(
			(p) =>
				Number.isFinite(p.tsMs) &&
				Number.isFinite(p.mid) &&
				p.mid >= 0 &&
				p.mid <= 1,
		)
		.map((p) => ({ tsMs: Math.round(p.tsMs), mid: round4(p.mid) }))
		.sort((a, b) => a.tsMs - b.tsMs || a.mid - b.mid);

	const priceSeriesSource: AlgorithmMarketTrace["dataQuality"]["priceSeriesSource"] =
		rawSeries.length >= 2
			? "market_price_history"
			: markers.length >= 2
				? "execution_prices"
				: rawSeries.length === 1
					? "market_price_history"
					: "none";
	const priceSeries =
		rawSeries.length >= 2
			? rawSeries
			: markers.length >= 2
				? markers.map((m) => ({ tsMs: m.tsMs, mid: m.chartProbA }))
				: rawSeries;

	const timestamps = [
		...priceSeries.map((p) => p.tsMs),
		...markers.map((m) => m.tsMs),
	];
	const minTs =
		timestamps.length > 0 ? Math.min(...timestamps) : input.asOfMs - 3_600_000;
	const maxTs =
		timestamps.length > 0
			? Math.max(...timestamps, input.asOfMs)
			: input.asOfMs;
	const windowEndMs = Math.max(minTs + 60_000, maxTs);
	const windowStartMs = minTs === windowEndMs ? windowEndMs - 3_600_000 : minTs;
	const currentMidA =
		priceSeries.length > 0
			? (priceSeries[priceSeries.length - 1]?.mid ?? null)
			: markers.length > 0
				? (markers[markers.length - 1]?.chartProbA ?? null)
				: null;

	const holdingA = input.holdings.find((h) => h.tokenId === tokenA);
	const sharesA = holdingsComplete ? Math.max(0, holdingA?.shares ?? 0) : null;
	const vwapA =
		holdingsComplete && sharesA !== null && sharesA > 0
			? holdingA?.vwap !== null &&
				holdingA?.vwap !== undefined &&
				Number.isFinite(holdingA.vwap)
				? round4(holdingA.vwap)
				: holdingA && holdingA.costUsdc > 0
					? round4(holdingA.costUsdc / sharesA)
					: null
			: null;

	const restingOrders = [...input.restingOrders]
		.filter(
			(o) =>
				Number.isFinite(o.limitPrice) && o.limitPrice >= 0 && o.limitPrice <= 1,
		)
		.sort(
			(a, b) =>
				compareStrings(a.tokenId, b.tokenId) ||
				b.limitPrice - a.limitPrice ||
				compareStrings(a.orderId, b.orderId),
		);

	const lines: AlgorithmTraceLine[] = [];
	const zones: AlgorithmTraceZone[] = [];

	const positionTimeline = replayPositionTimeline({
		fills,
		tokenA,
		tokenB,
		holdingsComplete,
	});
	const latestStep =
		positionTimeline.length > 0
			? (positionTimeline[positionTimeline.length - 1] ?? null)
			: null;

	if (positionTimeline.length === 0 && vwapA !== null) {
		lines.push({
			id: "vwap:a",
			kind: "vwap_a",
			side: "BUY",
			tokenId: tokenA,
			nativePrice: vwapA,
			chartProbA: vwapA,
			shares: sharesA,
			label: `VWAP ${outcomeA} ${formatCents(vwapA)}`,
			sublabel: sharesA !== null ? `${sharesA.toFixed(1)} sh` : null,
			tone: "sky",
			style: "dotted",
			extendsFuture: false,
		});
		zones.push({
			id: "zone:settlement",
			kind: "settlement_profit",
			minProbA: vwapA,
			maxProbA: 1,
			scope: "future",
			tone: "emerald",
			label: `Settle $1.00 (+${round2((1 - vwapA) * 100).toFixed(1)}¢/sh)`,
		});
	}

	lines.push({
		id: "target:settlement",
		kind: "settlement_target",
		side: null,
		tokenId: tokenA,
		nativePrice: 1,
		chartProbA: 1,
		shares: sharesA,
		label: "SETTLE $1.00",
		sublabel: "hold_to_settlement",
		tone: "emerald",
		style: "dashed",
		extendsFuture: true,
	});

	for (const order of restingOrders) {
		const isSecondary = order.tokenId === tokenB;
		const chartProbA = isSecondary
			? round4(1 - order.limitPrice)
			: round4(order.limitPrice);
		const outcomeLabel = isSecondary ? outcomeB : outcomeA;
		lines.push({
			id: `rest:${order.orderId}`,
			kind: "resting_order",
			side: order.side,
			tokenId: order.tokenId,
			nativePrice: round4(order.limitPrice),
			chartProbA,
			shares: order.shares !== null ? round4(order.shares) : null,
			label: formatStandingOrderLabel({
				kind: "resting",
				side: order.side,
				outcome: outcomeLabel,
				limitPrice: order.limitPrice,
				chartProbA,
				isSecondary,
				shares: order.shares,
			}),
			sublabel: order.status,
			tone: isSecondary ? "amber" : "emerald",
			style: "solid",
			extendsFuture: true,
		});
	}

	const rawDesiredLevels = (config ? [...config.levels] : [])
		.sort((a, b) => b - a)
		.map((level, idx) => ({
			tokenId: tokenA,
			outcome: outcomeA,
			side: "BUY" as const,
			limitPrice: round4(level),
			shares: null,
			level: idx,
		}));
	const desiredLevels = dedupeDesiredQuotesAgainstResting(
		restingOrders,
		rawDesiredLevels,
	);
	desiredLevels.forEach((quote, idx) => {
		lines.push({
			id: `ladder:${idx}:${round4(quote.limitPrice)}`,
			kind: "desired_quote",
			side: "BUY",
			tokenId: tokenA,
			nativePrice: round4(quote.limitPrice),
			chartProbA: round4(quote.limitPrice),
			shares: null,
			label: formatStandingOrderLabel({
				kind: "desired",
				side: "BUY",
				outcome: outcomeA,
				limitPrice: quote.limitPrice,
				chartProbA: quote.limitPrice,
				isSecondary: false,
				shares: null,
			}),
			sublabel: "configured level",
			tone: "sky",
			style: "dashed",
			extendsFuture: true,
		});
	});

	return {
		schemaVersion: "algo-market-trace/v1",
		algorithmId: input.algorithmId,
		algorithmVersionId: input.algorithmVersionId,
		configHash: input.configHash,
		engineVersion: "ladder-v4",
		exitMechanism: "hold_to_settlement",
		conditionId: input.conditionId.toLowerCase(),
		marketTitle: input.marketTitle,
		outcomes: [outcomeA, outcomeB],
		tokenIds: [tokenA, tokenB],
		asOfMs: Math.round(input.asOfMs),
		windowStartMs,
		windowEndMs,
		currentMidA,
		priceSeries,
		markers,
		lines,
		zones,
		positionTimeline,
		summary: {
			configAvailable: config !== null,
			holdingsComplete,
			matchedShares: null,
			unmatchedShares: sharesA !== null ? round4(sharesA) : null,
			heavyOutcome: sharesA !== null && sharesA > 0 ? outcomeA : null,
			vwapA,
			vwapB: null,
			pairVwap: null,
			lockedEdgeCents: null,
			buyFillsCount,
			sellFillsCount,
			restingOrdersCount: restingOrders.length,
			desiredQuotesCount: desiredLevels.length,
			activeReason: input.latestDecision?.reason ?? null,
			activeDetail: input.latestDecision?.detail ?? null,
			activeReasonClass: "unclassified",
			hedgeCapBasis: "unavailable",
			desiredStandingSummary: latestStep
				? formatPositionDirectionSummary(latestStep, outcomeA, outcomeB)
				: desiredLevels.length > 0
					? `Hold to $1.00 settlement · ${desiredLevels.length} configured BUY level(s)`
					: "Hold to $1.00 settlement",
		},
		dataQuality: {
			fillSource:
				input.fillSource ?? (fills.length > 0 ? "order_trades" : "none"),
			priceSeriesSource,
			priceSeriesPoints: priceSeries.length,
			fillsTruncated,
			tradesTruncated,
			restingOrdersTruncated,
		},
	};
}
