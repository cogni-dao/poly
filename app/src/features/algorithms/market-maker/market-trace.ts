// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/market-trace`
 * Purpose: Pure deterministic TradingView-style market-trace projector for
 *   `poly.market-maker.two-sided` (OUTSIDE `planner/` so
 *   `MARKET_MAKER_PLANNER_DIGEST` stays untouched).
 * Scope: Pure. Zero I/O, zero clocks, zero randomness, zero `node:*` imports.
 * Invariants:
 *   - CANONICAL_ORDER: fills, orders, quotes, and price points are sorted
 *     deterministically before projecting markers, lines, and zones.
 *   - HONEST_EXIT_MECHANISM: buy-only paired maker reports
 *     `paired_opposite_buy_to_settlement` (never fabricates a literal SELL order).
 *   - FAIL_CLOSED_CONFIG: invalid/missing config sets `configAvailable: false`
 *     and omits derived hedge targets and quoting bands.
 *   - TRUNCATION_HONEST: `fillsTruncated: true` sets `holdingsComplete: false`
 *     and suppresses derived VWAP / pair edge / hedge targets.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/task.1791071342
 * @public
 */

import type {
	AlgorithmMarketTrace,
	AlgorithmMarketTraceInput,
	AlgorithmTraceFill,
	AlgorithmTraceHedgeCapBasis,
	AlgorithmTraceLine,
	AlgorithmTraceMarker,
	AlgorithmTracePricePoint,
	AlgorithmTraceReasonClass,
	AlgorithmTraceZone,
} from "../market-trace-types";
import type { MarketMakerConfig } from "./planner/plan";
import { MARKET_MAKER_REASON_CLASSES } from "./reason-classes";

const LEGACY_DUST_SHARES = 1e-4;
const V2_DUST_SHARES = 0.05;
const HEDGE_LOT_SUM_TOLERANCE = 1e-6;
const HEDGE_LOT_FLAT_EPS = 0.05;
const LOT_EPS = 1e-9;

function unmatchedHeavyLotBasis(
	lots:
		| readonly { readonly shares: number; readonly costUsdc: number }[]
		| undefined,
	heavyShares: number,
	unmatchedShares: number,
): number | null {
	if (!lots || lots.length === 0) return null;
	let total = 0;
	for (const lot of lots) {
		if (
			!Number.isFinite(lot.shares) ||
			!(lot.shares > 0) ||
			!Number.isFinite(lot.costUsdc) ||
			lot.costUsdc < 0
		) {
			return null;
		}
		total += lot.shares;
	}
	if (Math.abs(total - heavyShares) > HEDGE_LOT_SUM_TOLERANCE * heavyShares) {
		return null;
	}
	let remaining = unmatchedShares;
	let basis: number | null = null;
	let fallbackBasis: number | null = null;
	for (let i = lots.length - 1; i >= 0 && remaining > 0; i -= 1) {
		const lot = lots[i];
		if (!lot) return null;
		const inWindow = Math.min(lot.shares, remaining);
		remaining -= inWindow;
		if (inWindow > LOT_EPS) {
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
	const newest = lots[lots.length - 1];
	return newest ? newest.costUsdc / newest.shares : null;
}

function clampProb(value: number): number {
	if (!Number.isFinite(value)) return 0.5;
	return Math.min(0.99, Math.max(0.01, Math.round(value * 10_000) / 10_000));
}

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

function unwrapMarketMakerConfig(
	effectiveConfig: Record<string, unknown> | null,
	parseConfig: (raw: unknown) => MarketMakerConfig | null,
): MarketMakerConfig | null {
	if (!effectiveConfig) return null;
	const direct = parseConfig(effectiveConfig);
	if (direct !== null) return direct;
	const nested = effectiveConfig.config;
	if (nested && typeof nested === "object" && !Array.isArray(nested)) {
		return parseConfig(nested);
	}
	return null;
}

function classifyReason(reason: string | null): AlgorithmTraceReasonClass {
	if (!reason) return "unclassified";
	if (Object.hasOwn(MARKET_MAKER_REASON_CLASSES, reason)) {
		return MARKET_MAKER_REASON_CLASSES[
			reason as keyof typeof MARKET_MAKER_REASON_CLASSES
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

export function projectMarketMakerTrace(
	input: AlgorithmMarketTraceInput,
	parseConfig: (raw: unknown) => MarketMakerConfig | null,
): AlgorithmMarketTrace {
	const [tokenA, tokenB] = input.tokenIds;
	const [outcomeA, outcomeB] = input.outcomes;
	const config = unwrapMarketMakerConfig(input.effectiveConfig, parseConfig);
	const configAvailable = config !== null;
	const engineVersion = config?.engineVersion ?? (config ? "v0" : null);
	const dustShares =
		config?.engineVersion === "v2" || config?.hedgeCapBasis === "unmatched"
			? V2_DUST_SHARES
			: LEGACY_DUST_SHARES;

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
	const desiredQuotes = [...input.desiredQuotes]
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

	// Execution markers in canonical Outcome A probability coordinates
	let buyFillsCount = 0;
	let sellFillsCount = 0;
	const markers: AlgorithmTraceMarker[] = fills.map((fill) => {
		if (fill.side === "BUY") buyFillsCount += 1;
		else sellFillsCount += 1;
		const isSecondary = fill.tokenId === tokenB;
		const chartProbA = isSecondary
			? round4(1 - fill.price)
			: round4(fill.price);
		const secondaryProbB = isSecondary ? round4(fill.price) : null;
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
			secondaryProbB,
			shares: fill.shares,
			kind,
			label: `${fill.side} ${outcomeLabel} ${fill.shares.toFixed(1)} @ ${formatCents(fill.price)}`,
		};
	});

	// Price series: prefer saved market price history; honestly fall back to fill trace when empty.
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

	// Window bounds strictly derived from inputs + explicit asOfMs (no system clock).
	const timestamps: number[] = [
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

	// Holdings math (suppressed if fillsTruncated per NO_FABRICATED_VALUES)
	const holdingA = input.holdings.find((h) => h.tokenId === tokenA);
	const holdingB = input.holdings.find((h) => h.tokenId === tokenB);
	const sharesA = holdingsComplete ? Math.max(0, holdingA?.shares ?? 0) : null;
	const sharesB = holdingsComplete ? Math.max(0, holdingB?.shares ?? 0) : null;
	const costA = holdingsComplete ? Math.max(0, holdingA?.costUsdc ?? 0) : null;
	const costB = holdingsComplete ? Math.max(0, holdingB?.costUsdc ?? 0) : null;
	const vwapA =
		holdingsComplete && sharesA !== null && sharesA > 0
			? holdingA?.vwap !== null &&
				holdingA?.vwap !== undefined &&
				Number.isFinite(holdingA.vwap)
				? round4(holdingA.vwap)
				: costA !== null && costA > 0
					? round4(costA / sharesA)
					: null
			: null;
	const vwapB =
		holdingsComplete && sharesB !== null && sharesB > 0
			? holdingB?.vwap !== null &&
				holdingB?.vwap !== undefined &&
				Number.isFinite(holdingB.vwap)
				? round4(holdingB.vwap)
				: costB !== null && costB > 0
					? round4(costB / sharesB)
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
	const heavyLeg: "A" | "B" | null =
		sharesA !== null &&
		sharesB !== null &&
		unmatchedShares !== null &&
		unmatchedShares > dustShares
			? sharesA > sharesB
				? "A"
				: "B"
			: null;
	const pairVwap =
		vwapA !== null && vwapB !== null ? round4(vwapA + vwapB) : null;
	const lockedEdgeCents =
		pairVwap !== null ? round2((1 - pairVwap) * 100) : null;

	const lines: AlgorithmTraceLine[] = [];
	const zones: AlgorithmTraceZone[] = [];

	// Quoting band & extreme-odds no-quote zones from configured policy
	if (config?.minFairPrice !== undefined) {
		lines.push({
			id: "band:min",
			kind: "quoting_band_min",
			side: null,
			tokenId: null,
			nativePrice: round4(config.minFairPrice),
			chartProbA: round4(config.minFairPrice),
			shares: null,
			label: `Min fair ${formatCents(config.minFairPrice)}`,
			sublabel: "extreme_odds floor",
			tone: "slate",
			style: "dotted",
			extendsFuture: false,
		});
		zones.push({
			id: "zone:extreme-low",
			kind: "extreme_odds_no_quote",
			minProbA: 0,
			maxProbA: round4(config.minFairPrice),
			scope: "full",
			tone: "slate",
			label: `No-quote <${formatCents(config.minFairPrice)}`,
		});
	}
	if (config?.maxFairPrice !== undefined) {
		lines.push({
			id: "band:max",
			kind: "quoting_band_max",
			side: null,
			tokenId: null,
			nativePrice: round4(config.maxFairPrice),
			chartProbA: round4(config.maxFairPrice),
			shares: null,
			label: `Max fair ${formatCents(config.maxFairPrice)}`,
			sublabel: "extreme_odds cap",
			tone: "slate",
			style: "dotted",
			extendsFuture: false,
		});
		zones.push({
			id: "zone:extreme-high",
			kind: "extreme_odds_no_quote",
			minProbA: round4(config.maxFairPrice),
			maxProbA: 1,
			scope: "full",
			tone: "slate",
			label: `No-quote >${formatCents(config.maxFairPrice)}`,
		});
	}

	// Held VWAP traces & locked-pair spread band
	if (vwapA !== null) {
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
	}
	if (vwapB !== null) {
		const equivA = round4(1 - vwapB);
		lines.push({
			id: "vwap:b",
			kind: "vwap_b_equiv",
			side: "BUY",
			tokenId: tokenB,
			nativePrice: vwapB,
			chartProbA: equivA,
			shares: sharesB,
			label: `VWAP ${outcomeB} ${formatCents(vwapB)} (≡ ${formatCents(equivA)})`,
			sublabel: sharesB !== null ? `${sharesB.toFixed(1)} sh` : null,
			tone: "amber",
			style: "dotted",
			extendsFuture: false,
		});
	}
	if (vwapA !== null && vwapB !== null && lockedEdgeCents !== null) {
		const bEquiv = round4(1 - vwapB);
		const isProfit = lockedEdgeCents >= 0;
		zones.push({
			id: "zone:pair-spread",
			kind: isProfit ? "locked_pair_profit" : "underwater_pair_spread",
			minProbA: Math.min(vwapA, bEquiv),
			maxProbA: Math.max(vwapA, bEquiv),
			scope: "full",
			tone: isProfit ? "emerald" : "rose",
			label: `${isProfit ? "Locked edge +" : "Pair deficit "}${lockedEdgeCents.toFixed(1)}¢/pair`,
		});
	}

	// Solid resting standing orders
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
			label: isSecondary
				? `REST ${order.side} ${outcomeLabel} @ ${formatCents(order.limitPrice)} (≡ ${formatCents(chartProbA)})`
				: `REST ${order.side} ${outcomeLabel} @ ${formatCents(order.limitPrice)}`,
			sublabel: order.status,
			tone: isSecondary ? "amber" : "emerald",
			style: "solid",
			extendsFuture: true,
		});
	}

	// Dashed desired standing quotes from latest saved decision plan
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
			label: isSecondary
				? `DESIRED ${quote.side} ${outcomeLabel} @ ${formatCents(quote.limitPrice)} (≡ ${formatCents(chartProbA)})`
				: `DESIRED ${quote.side} ${outcomeLabel} @ ${formatCents(quote.limitPrice)}`,
			sublabel: "latest decision",
			tone: "sky",
			style: "dashed",
			extendsFuture: true,
		});
	});

	// Deterministic future standing hedge / equivalent sell target derived from algorithm contract
	let hedgeCapBasis: AlgorithmTraceHedgeCapBasis = "unavailable";
	let desiredStandingSummary: string | null = null;
	if (
		config &&
		holdingsComplete &&
		heavyLeg !== null &&
		unmatchedShares !== null
	) {
		const heavyHolding = heavyLeg === "A" ? holdingA : holdingB;
		const heavyShares = (heavyLeg === "A" ? sharesA : sharesB) ?? 0;
		const heavyCost = (heavyLeg === "A" ? costA : costB) ?? 0;
		const lightCost = (heavyLeg === "A" ? costB : costA) ?? 0;
		const heavyVwap = heavyLeg === "A" ? vwapA : vwapB;

		if (heavyVwap !== null) {
			const isV0 =
				config.engineVersion === undefined || config.engineVersion === "v0";
			const targetSum = isV0 ? config.pairSum : config.maxHedgePairSum;

			if (targetSum !== undefined) {
				let capOpposite = targetSum - heavyVwap;
				if (isV0 && config.realizedLegCap) {
					const residualCap =
						(config.pairSum * heavyShares - heavyCost - lightCost) /
						unmatchedShares;
					if (Number.isFinite(residualCap)) {
						capOpposite = Math.min(capOpposite, residualCap);
					}
					hedgeCapBasis = "realized_leg_cap";
				} else if (config.hedgeCapBasis === "unmatched") {
					const lotBasis = unmatchedHeavyLotBasis(
						heavyHolding?.lots,
						heavyShares,
						unmatchedShares,
					);
					if (lotBasis !== null) {
						capOpposite = targetSum - lotBasis;
						hedgeCapBasis = "fifo_unmatched_lots";
					} else {
						hedgeCapBasis = "whole_token_vwap_upper_bound";
					}
				} else {
					hedgeCapBasis = "whole_token_vwap";
				}

				if (capOpposite > 0) {
					const maxOppBuy = clampProb(capOpposite);
					if (heavyLeg === "A") {
						const equivSellA = clampProb(1 - maxOppBuy);
						lines.push({
							id: "target:hedge",
							kind: "desired_hedge_target",
							side: "BUY",
							tokenId: tokenB,
							nativePrice: maxOppBuy,
							chartProbA: equivSellA,
							shares: unmatchedShares,
							label: `TARGET HEDGE (≡ SELL ${outcomeA} @ ${formatCents(equivSellA)} · BUY ${outcomeB} ≤ ${formatCents(maxOppBuy)})`,
							sublabel: hedgeCapBasis,
							tone: "emerald",
							style: "dashed",
							extendsFuture: true,
						});
						zones.push({
							id: "zone:future-target",
							kind: "hedge_profit_target",
							minProbA: equivSellA,
							maxProbA: Math.min(1, round4(equivSellA + 0.12)),
							scope: "future",
							tone: "emerald",
							label: `Hedge target ≤${Math.round(targetSum * 100)}¢ pair`,
						});
						zones.push({
							id: "zone:future-risk",
							kind: "adverse_risk",
							minProbA: Math.max(0, round4(heavyVwap - 0.12)),
							maxProbA: heavyVwap,
							scope: "future",
							tone: "rose",
							label: `Heavy ${outcomeA} risk`,
						});
						desiredStandingSummary = `BUY ${outcomeB} ≤ ${formatCents(maxOppBuy)} (≡ SELL ${outcomeA} @ ${formatCents(equivSellA)}) for ${unmatchedShares.toFixed(1)} sh`;
					} else {
						const heavyEquivA = round4(1 - heavyVwap);
						lines.push({
							id: "target:hedge",
							kind: "desired_hedge_target",
							side: "BUY",
							tokenId: tokenA,
							nativePrice: maxOppBuy,
							chartProbA: maxOppBuy,
							shares: unmatchedShares,
							label: `TARGET HEDGE (BUY ${outcomeA} ≤ ${formatCents(maxOppBuy)} · ≤${Math.round(targetSum * 100)}¢ pair)`,
							sublabel: hedgeCapBasis,
							tone: "emerald",
							style: "dashed",
							extendsFuture: true,
						});
						zones.push({
							id: "zone:future-target",
							kind: "hedge_profit_target",
							minProbA: Math.max(0, round4(maxOppBuy - 0.12)),
							maxProbA: maxOppBuy,
							scope: "future",
							tone: "emerald",
							label: `Hedge target ≤${Math.round(targetSum * 100)}¢ pair`,
						});
						zones.push({
							id: "zone:future-risk",
							kind: "adverse_risk",
							minProbA: heavyEquivA,
							maxProbA: Math.min(1, round4(heavyEquivA + 0.12)),
							scope: "future",
							tone: "rose",
							label: `Heavy ${outcomeB} risk`,
						});
						desiredStandingSummary = `BUY ${outcomeA} ≤ ${formatCents(maxOppBuy)} for ${unmatchedShares.toFixed(1)} sh`;
					}
				} else {
					desiredStandingSummary = `No profitable hedge cap (≤ ${Math.round(targetSum * 100)}¢ pair exceeds heavy basis)`;
				}
			}
		}
	}

	const activeReason = input.latestDecision?.reason ?? null;
	const activeDetail = input.latestDecision?.detail ?? null;
	return {
		schemaVersion: "algo-market-trace/v1",
		algorithmId: input.algorithmId,
		algorithmVersionId: input.algorithmVersionId,
		configHash: input.configHash,
		engineVersion,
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
		zones,
		summary: {
			configAvailable,
			holdingsComplete,
			matchedShares,
			unmatchedShares,
			heavyOutcome:
				heavyLeg === "A" ? outcomeA : heavyLeg === "B" ? outcomeB : null,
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
			hedgeCapBasis,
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
