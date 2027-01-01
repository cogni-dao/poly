// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/registry`
 * Purpose: The single pure runtime plugin registry for all Poly algorithm
 *   families. Every supported family registers here once.
 * Scope: Pure registration and lookup only. Zero I/O, zero DB/env/clock/
 *   logging/trading/executor imports.
 * Invariants:
 *   - ALGORITHM_DEFINED_ONCE — every supported family and algorithm ID is registered here.
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — runtime code composes the contract's exported pieces (`evaluateAlgorithm()` or `deriveAssignmentIds()`, `deriveInputSnapshot()`, `decideValidated()`), never raw family planners.
 * Side-effects: none.
 * Links: story.5042, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import type {
	AlgorithmControlDescriptor,
	AlgorithmDecisionClass,
	AlgorithmFamilyId,
	AlgorithmPlugin,
	PolyAlgorithmId,
	RegisteredAlgorithmDefinition,
} from "./contract";
import {
	lateSettleDefinition,
	lateSettlePlugin,
} from "./late-settle/definition";
import {
	macroParityDefinition,
	macroParityPlugin,
} from "./macro-parity/definition";
import {
	marketMakerDefinition,
	marketMakerPlugin,
} from "./market-maker/definition";
import {
	formatPositionDirectionSummary,
	formatStandingOrderLabel,
	replayPositionTimeline,
} from "./market-trace-position";
import type {
	AlgorithmMarketTrace,
	AlgorithmMarketTraceInput,
	AlgorithmTraceLine,
	AlgorithmTraceMarker,
	AlgorithmTracePricePoint,
} from "./market-trace-types";
import { metarLockDefinition, metarLockPlugin } from "./metar-lock/definition";
import {
	rewardsMakerDefinition,
	rewardsMakerPlugin,
} from "./rewards-maker/definition";
import {
	weatherParityDefinition,
	weatherParityPlugin,
} from "./weather-parity/definition";

export * from "./contract";
export type { LateSettleAlgorithmInput } from "./late-settle/definition";
export {
	MacroParityConfigSchema,
	MacroParityInputSchema,
} from "./macro-parity/definition";
export { MarketMakerConfigSchema } from "./market-maker/definition";
export {
	MetarLockConfigSchema,
	MetarLockInputSchema,
} from "./metar-lock/definition";
export {
	RewardsMakerConfigSchema,
	RewardsMakerInputSchema,
} from "./rewards-maker/definition";
export {
	WeatherParityConfigSchema,
	WeatherParityInputSchema,
} from "./weather-parity/definition";

export const ALGORITHM_PLUGINS = Object.freeze({
	"market-maker": marketMakerPlugin,
	"late-settle": lateSettlePlugin,
	"rewards-maker": rewardsMakerPlugin,
	"metar-lock": metarLockPlugin,
	"weather-parity": weatherParityPlugin,
	"macro-parity": macroParityPlugin,
} as const satisfies Record<AlgorithmFamilyId, AlgorithmPlugin>);

export const ALGORITHM_DEFINITIONS = Object.freeze({
	"poly.late-settle": lateSettleDefinition as RegisteredAlgorithmDefinition,
	"poly.market-maker.two-sided":
		marketMakerDefinition as RegisteredAlgorithmDefinition,
	"poly.rewards-maker": rewardsMakerDefinition as RegisteredAlgorithmDefinition,
	"poly.metar-lock": metarLockDefinition as RegisteredAlgorithmDefinition,
	"poly.weather-parity":
		weatherParityDefinition as RegisteredAlgorithmDefinition,
	"poly.macro-parity": macroParityDefinition as RegisteredAlgorithmDefinition,
} as const satisfies Record<PolyAlgorithmId, RegisteredAlgorithmDefinition>);

export function getAlgorithmPlugin(
	family: string,
): AlgorithmPlugin | undefined {
	if (!Object.hasOwn(ALGORITHM_PLUGINS, family)) return undefined;
	return ALGORITHM_PLUGINS[family as AlgorithmFamilyId];
}

export function getAlgorithmControlDescriptor(
	algorithmId: string,
): AlgorithmControlDescriptor | undefined {
	for (const plugin of Object.values(ALGORITHM_PLUGINS)) {
		if (Object.hasOwn(plugin.definitions, algorithmId)) {
			return plugin.control;
		}
	}
	return undefined;
}

/**
 * Pure class of one saved decision row (poly-algorithm-contract §Reason classes).
 * Outcome `error` is always a failure. A placed decision with no reason acts.
 * A reason the family does not map, or an unknown algorithm, reads `unclassified`.
 */
export function classifyAlgorithmDecision(decision: {
	readonly algorithmId: string | null;
	readonly outcome: string;
	readonly reason: string | null;
}): AlgorithmDecisionClass {
	if (decision.outcome === "error") return "failure";
	const definitions: Readonly<Record<string, RegisteredAlgorithmDefinition>> =
		ALGORITHM_DEFINITIONS;
	const definition =
		decision.algorithmId !== null &&
		Object.hasOwn(definitions, decision.algorithmId)
			? definitions[decision.algorithmId]
			: undefined;
	if (decision.reason === null || decision.reason === "") {
		return decision.outcome === "placed" ? "acting" : "unclassified";
	}
	const classes = definition?.reasonClasses;
	if (classes === undefined || !Object.hasOwn(classes, decision.reason)) {
		return "unclassified";
	}
	return classes[decision.reason] ?? "unclassified";
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

function fallbackAlgorithmMarketTrace(
	input: AlgorithmMarketTraceInput,
): AlgorithmMarketTrace {
	const [tokenA, tokenB] = input.tokenIds;
	const [outcomeA, outcomeB] = input.outcomes;
	const fills = [...input.fills]
		.filter(
			(f) =>
				Number.isFinite(f.tsMs) &&
				Number.isFinite(f.price) &&
				f.price >= 0 &&
				f.price <= 1 &&
				Number.isFinite(f.shares) &&
				f.shares > 0,
		)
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
			tsMs: Math.round(fill.tsMs),
			tokenId: fill.tokenId,
			outcomeLabel,
			side: fill.side,
			role: fill.role,
			nativePrice: round4(fill.price),
			chartProbA,
			secondaryProbB: isSecondary ? round4(fill.price) : null,
			shares: round4(fill.shares),
			kind: isSecondary
				? fill.side === "BUY"
					? "opposite_leg_buy"
					: "opposite_leg_sell"
				: fill.side === "BUY"
					? "long_entry"
					: "long_exit",
			label: `${fill.side} ${outcomeLabel} ${fill.shares.toFixed(1)}`,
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
	const positionTimeline = replayPositionTimeline({
		fills,
		tokenA,
		tokenB,
		holdingsComplete:
			input.fillsTruncated !== true && input.tradesTruncated !== true,
	});
	const latestStep =
		positionTimeline.length > 0
			? (positionTimeline[positionTimeline.length - 1] ?? null)
			: null;
	const lines: AlgorithmTraceLine[] = [...input.restingOrders]
		.filter(
			(o) =>
				Number.isFinite(o.limitPrice) && o.limitPrice >= 0 && o.limitPrice <= 1,
		)
		.sort(
			(a, b) =>
				compareStrings(a.tokenId, b.tokenId) ||
				b.limitPrice - a.limitPrice ||
				compareStrings(a.orderId, b.orderId),
		)
		.map((order) => {
			const isSecondary = order.tokenId === tokenB;
			const chartProbA = isSecondary
				? round4(1 - order.limitPrice)
				: round4(order.limitPrice);
			return {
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
					outcome: isSecondary ? outcomeB : outcomeA,
					limitPrice: order.limitPrice,
					chartProbA,
					isSecondary,
					shares: order.shares,
				}),
				sublabel: order.status,
				tone: isSecondary ? "amber" : "emerald",
				style: "solid",
				extendsFuture: true,
			};
		});
	return {
		schemaVersion: "algo-market-trace/v1",
		algorithmId: input.algorithmId,
		algorithmVersionId: input.algorithmVersionId,
		configHash: input.configHash,
		engineVersion: null,
		exitMechanism: "none",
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
			configAvailable: false,
			holdingsComplete:
				input.fillsTruncated !== true && input.tradesTruncated !== true,
			matchedShares: latestStep?.matchedShares ?? null,
			unmatchedShares:
				latestStep !== null ? Math.abs(latestStep.netDeltaShares) : null,
			heavyOutcome: latestStep
				? latestStep.preferredDirection === "up"
					? outcomeA
					: latestStep.preferredDirection === "down"
						? outcomeB
						: null
				: null,
			vwapA: null,
			vwapB: null,
			pairVwap: null,
			lockedEdgeCents: null,
			buyFillsCount,
			sellFillsCount,
			restingOrdersCount: lines.length,
			desiredQuotesCount: 0,
			activeReason: input.latestDecision?.reason ?? null,
			activeDetail: input.latestDecision?.detail ?? null,
			activeReasonClass: "unclassified",
			hedgeCapBasis: "unavailable",
			desiredStandingSummary: latestStep
				? formatPositionDirectionSummary(latestStep, outcomeA, outcomeB)
				: null,
		},
		dataQuality: {
			fillSource:
				input.fillSource ?? (fills.length > 0 ? "order_trades" : "none"),
			priceSeriesSource,
			priceSeriesPoints: priceSeries.length,
			fillsTruncated: input.fillsTruncated === true,
			tradesTruncated: input.tradesTruncated === true,
			restingOrdersTruncated: input.restingOrdersTruncated === true,
		},
	};
}

/**
 * Pure registry dispatch for deterministic TradingView-style market traces.
 * Unknown algorithms fail closed with `exitMechanism: "none"` and zero derived targets.
 */
export function projectAlgorithmMarketTrace(
	input: AlgorithmMarketTraceInput,
): AlgorithmMarketTrace {
	const definitions: Readonly<Record<string, RegisteredAlgorithmDefinition>> =
		ALGORITHM_DEFINITIONS;
	const definition = Object.hasOwn(definitions, input.algorithmId)
		? definitions[input.algorithmId]
		: undefined;
	if (definition?.projectMarketTrace) {
		return definition.projectMarketTrace(input);
	}
	return fallbackAlgorithmMarketTrace(input);
}
