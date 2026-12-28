// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/market-trace`
 * Purpose: Pure deterministic TradingView-style market-trace projector for
 *   `poly.rewards-maker` (OUTSIDE `planner/` so `REWARDS_MAKER_PLANNER_DIGEST`
 *   stays untouched).
 * Scope: Pure. Zero I/O, zero clocks, zero randomness, zero `node:*` imports.
 * Invariants:
 *   - STANDARDIZED_CONTRACT_IO: projects strictly FIFO `positionTimeline`,
 *     standing unfilled orders (`resting_order`), and deduplicated desired
 *     orders (`desired_quote`). Never emits internal `Min/Max` policy bands.
 *   - FAIL_CLOSED_CONFIG: invalid/missing config sets `configAvailable: false`.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/task.1791071366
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
	AlgorithmTraceFill,
	AlgorithmTraceLine,
	AlgorithmTraceMarker,
	AlgorithmTracePricePoint,
	AlgorithmTraceReasonClass,
} from "../market-trace-types";
import type { RewardsMakerConfig } from "./planner/plan";
import { REWARDS_MAKER_REASON_CLASSES } from "./reason-classes";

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

function classifyReason(reason: string | null): AlgorithmTraceReasonClass {
	if (!reason) return "unclassified";
	if (Object.hasOwn(REWARDS_MAKER_REASON_CLASSES, reason)) {
		return REWARDS_MAKER_REASON_CLASSES[
			reason as keyof typeof REWARDS_MAKER_REASON_CLASSES
		];
	}
	return "unclassified";
}

function sortPriceSeries(
	points: readonly AlgorithmTracePricePoint[],
): AlgorithmTracePricePoint[] {
	return points
		.filter(
			(p) =>
				Number.isFinite(p.tsMs) &&
				Number.isFinite(p.mid) &&
				p.mid >= 0 &&
				p.mid <= 1,
		)
		.map((p) => ({ tsMs: Math.round(p.tsMs), mid: round4(p.mid) }))
		.sort((a, b) => a.tsMs - b.tsMs || a.mid - b.mid);
}

function sortFills(fills: readonly AlgorithmTraceFill[]): AlgorithmTraceFill[] {
	return fills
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
}

function buildFallbackSeriesFromMarkers(
	markers: readonly AlgorithmTraceMarker[],
): AlgorithmTracePricePoint[] {
	const out: AlgorithmTracePricePoint[] = [];
	for (const m of markers) {
		const prev = out[out.length - 1];
		if (prev && prev.tsMs === m.tsMs) {
			out[out.length - 1] = { tsMs: m.tsMs, mid: m.chartProbA };
		} else {
			out.push({ tsMs: m.tsMs, mid: m.chartProbA });
		}
	}
	return out;
}

function unwrapRewardsMakerConfig(
	effectiveConfig: Record<string, unknown> | null,
	parseConfig: (raw: unknown) => RewardsMakerConfig | null,
): RewardsMakerConfig | null {
	if (!effectiveConfig) return null;
	const direct = parseConfig(effectiveConfig);
	if (direct !== null) return direct;
	const nested = effectiveConfig.config;
	if (nested && typeof nested === "object" && !Array.isArray(nested)) {
		return parseConfig(nested);
	}
	return null;
}

export function projectRewardsMakerTrace(
	input: AlgorithmMarketTraceInput,
	parseConfig: (raw: unknown) => RewardsMakerConfig | null,
): AlgorithmMarketTrace {
	const [tokenA, tokenB] = input.tokenIds;
	const [outcomeA, outcomeB] = input.outcomes;
	const config = unwrapRewardsMakerConfig(input.effectiveConfig, parseConfig);
	const fillsTruncated = input.fillsTruncated === true;
	const tradesTruncated = input.tradesTruncated === true;
	const restingOrdersTruncated = input.restingOrdersTruncated === true;
	const holdingsComplete = !fillsTruncated && !tradesTruncated;

	const fills = sortFills(input.fills);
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
	const rawDesiredQuotes = [...input.desiredQuotes]
		.filter(
			(q) =>
				Number.isFinite(q.limitPrice) && q.limitPrice >= 0 && q.limitPrice <= 1,
		)
		.sort(
			(a, b) =>
				compareStrings(a.tokenId, b.tokenId) ||
				b.limitPrice - a.limitPrice ||
				(a.level ?? -1) - (b.level ?? -1) ||
				compareStrings(a.outcome ?? "", b.outcome ?? ""),
		);
	const desiredQuotes = dedupeDesiredQuotesAgainstResting(
		restingOrders,
		rawDesiredQuotes,
	);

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
		const kind = isSecondary
			? fill.side === "BUY"
				? "opposite_leg_buy"
				: "opposite_leg_sell"
			: fill.side === "BUY"
				? "long_entry"
				: "long_exit";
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
			kind,
			label: `${fill.side} ${outcomeLabel} ${fill.shares.toFixed(1)} @ ${formatCents(fill.price)}`,
		};
	});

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

	const rawSeries = sortPriceSeries(input.priceSeries);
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
				? buildFallbackSeriesFromMarkers(markers)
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
	const holdingB = input.holdings.find((h) => h.tokenId === tokenB);
	const sharesA = holdingsComplete ? Math.max(0, holdingA?.shares ?? 0) : null;
	const sharesB = holdingsComplete ? Math.max(0, holdingB?.shares ?? 0) : null;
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
	const vwapB =
		holdingsComplete && sharesB !== null && sharesB > 0
			? holdingB?.vwap !== null &&
				holdingB?.vwap !== undefined &&
				Number.isFinite(holdingB.vwap)
				? round4(holdingB.vwap)
				: holdingB && holdingB.costUsdc > 0
					? round4(holdingB.costUsdc / sharesB)
					: null
			: null;
	const matchedShares =
		sharesA !== null && sharesB !== null
			? round4(Math.min(sharesA, sharesB))
			: null;
	const unmatchedShares =
		sharesA !== null && sharesB !== null
			? round4(Math.abs(sharesA - sharesB))
			: null;
	const pairVwap =
		vwapA !== null && vwapB !== null ? round4(vwapA + vwapB) : null;
	const lockedEdgeCents =
		pairVwap !== null ? round2((1 - pairVwap) * 100) : null;
	const heavyOutcome = latestStep
		? latestStep.preferredDirection === "up"
			? outcomeA
			: latestStep.preferredDirection === "down"
				? outcomeB
				: null
		: null;

	const lines: AlgorithmTraceLine[] = [];
	for (const order of restingOrders) {
		const isSecondary = order.tokenId === tokenB;
		const isBullishYesOrder = isSecondary
			? order.side === "SELL"
			: order.side === "BUY";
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
			tone: isBullishYesOrder ? "emerald" : "rose",
			style: "solid",
			extendsFuture: true,
		});
	}

	desiredQuotes.forEach((quote, idx) => {
		const isSecondary = quote.tokenId === tokenB;
		const chartProbA = isSecondary
			? round4(1 - quote.limitPrice)
			: round4(quote.limitPrice);
		const outcomeLabel = quote.outcome ?? (isSecondary ? outcomeB : outcomeA);
		lines.push({
			id: `desired:${quote.tokenId}:${quote.level ?? "na"}:${round4(quote.limitPrice)}:${idx}`,
			kind: "desired_quote",
			side: quote.side,
			tokenId: quote.tokenId,
			nativePrice: round4(quote.limitPrice),
			chartProbA,
			shares: quote.shares !== null ? round4(quote.shares) : null,
			label: formatStandingOrderLabel({
				kind: "desired",
				side: quote.side,
				outcome: outcomeLabel,
				limitPrice: quote.limitPrice,
				chartProbA,
				isSecondary,
				shares: quote.shares,
			}),
			sublabel: "latest decision",
			tone: "sky",
			style: "dashed",
			extendsFuture: true,
		});
	});

	const activeReason = input.latestDecision?.reason ?? null;
	const activeDetail = input.latestDecision?.detail ?? null;
	const desiredStandingSummary = latestStep
		? formatPositionDirectionSummary(latestStep, outcomeA, outcomeB)
		: restingOrders.length > 0
			? `${restingOrders.length} standing unfilled order${restingOrders.length === 1 ? "" : "s"}`
			: null;

	return {
		schemaVersion: "algo-market-trace/v1",
		algorithmId: input.algorithmId,
		algorithmVersionId: input.algorithmVersionId,
		configHash: input.configHash,
		engineVersion: "rewards-maker/v2",
		exitMechanism: "paired_opposite_buy_to_settlement",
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
		zones: [],
		positionTimeline,
		summary: {
			configAvailable: config !== null,
			holdingsComplete,
			matchedShares,
			unmatchedShares,
			heavyOutcome,
			vwapA,
			vwapB,
			pairVwap,
			lockedEdgeCents,
			buyFillsCount,
			sellFillsCount,
			restingOrdersCount: restingOrders.length,
			desiredQuotesCount: desiredQuotes.length,
			activeReason,
			activeDetail,
			activeReasonClass: classifyReason(activeReason),
			hedgeCapBasis: "unavailable",
			desiredStandingSummary,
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
