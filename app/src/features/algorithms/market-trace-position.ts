// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-trace-position`
 * Purpose: Pure, client-safe deterministic FIFO position-replay math,
 *   cumulative breakeven, Tracking P&L, standing-order deduplication, and
 *   plain-English formatting shared across all algorithm trace projectors,
 *   the deterministic SVG renderer, and the interactive live canvas.
 * Scope: Pure. Zero I/O, zero `node:*` imports, zero clocks, zero randomness.
 * Invariants:
 *   - SINGLE_CUMULATIVE_BASIS: `realizedPnlUsdc` on SELL is gross of fees while
 *     `feesUsdc` accumulates known BUY+SELL fees separately. Cumulative
 *     `breakevenProbA = (costA + costB - sharesB - realizedPnlUsdc + feesUsdc) / (sharesA - sharesB)`
 *     satisfies `computeTrackingPnlAtPrice(step, step.breakevenProbA) === 0`
 *     (exact on unrounded math, tight tolerance after emission rounding).
 *   - NEVER_CLAMP_BREAKEVEN: raw `breakevenProbA` outside `[0, 1]` stays raw so
 *     callers know profit is guaranteed or capped across the entire `[0, 1]`
 *     domain instead of drawing a fake breakeven line.
 *   - FIFO_MATCHES_LEDGER: SELL consumes oldest BUY lots first (identical to
 *     `active-market-trace-read.ts::buildHoldingsFromFills`). Oversells clamp
 *     `>= 0` and mark `basisComplete: false`.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/task.1791071366
 * @public
 */

import type {
	AlgorithmTraceFill,
	AlgorithmTraceOrder,
	AlgorithmTracePositionDirection,
	AlgorithmTracePositionStep,
	AlgorithmTraceQuote,
} from "./market-trace-types";

const LOT_EPS = 1e-9;
const DELTA_EPS = 1e-6;
export const DEFAULT_ORDER_DEDUPE_TOLERANCE = 0.005;

interface Lot {
	shares: number;
	costUsdc: number;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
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

/**
 * Exact mark-to-market cumulative Tracking P&L at Outcome A probability `probA`.
 * Includes open shares value, open cost basis, gross realized P&L on sells,
 * and known cumulative fees.
 */
export function computeTrackingPnlAtPrice(
	step: Pick<
		AlgorithmTracePositionStep,
		| "sharesA"
		| "sharesB"
		| "costUsdcA"
		| "costUsdcB"
		| "realizedPnlUsdc"
		| "feesUsdc"
	>,
	probA: number,
): number {
	const safeProb = Number.isFinite(probA)
		? Math.min(1, Math.max(0, probA))
		: 0.5;
	return (
		(step.sharesA - step.sharesB) * safeProb +
		step.sharesB -
		step.costUsdcA -
		step.costUsdcB +
		step.realizedPnlUsdc -
		step.feesUsdc
	);
}

/**
 * Replay chronological execution fills into stepped FIFO position snapshots.
 * Withholds derived replay (`[]`) when `holdingsComplete` is false (truncated
 * fill or trade reads). Accumulates unrounded floats inside the loop and rounds
 * only emitted snapshot fields.
 */
export function replayPositionTimeline(args: {
	readonly fills: readonly AlgorithmTraceFill[];
	readonly tokenA: string;
	readonly tokenB: string;
	readonly holdingsComplete: boolean;
}): AlgorithmTracePositionStep[] {
	if (!args.holdingsComplete) return [];
	const chronological = args.fills
		.filter(
			(f) =>
				Number.isFinite(f.tsMs) &&
				Number.isFinite(f.price) &&
				f.price >= 0 &&
				f.price <= 1 &&
				Number.isFinite(f.shares) &&
				f.shares > 0 &&
				(f.tokenId === args.tokenA || f.tokenId === args.tokenB),
		)
		.sort(
			(a, b) =>
				Math.round(a.tsMs) - Math.round(b.tsMs) || compareStrings(a.id, b.id),
		);
	if (chronological.length === 0) return [];

	const lotsA: Lot[] = [];
	const lotsB: Lot[] = [];
	let realizedPnlUsdc = 0;
	let feesUsdc = 0;
	let feesComplete = true;
	let basisComplete = true;

	const sumLots = (lots: readonly Lot[]) => {
		let shares = 0;
		let costUsdc = 0;
		for (const lot of lots) {
			if (lot.shares <= LOT_EPS) continue;
			shares += lot.shares;
			costUsdc += lot.costUsdc;
		}
		return { shares, costUsdc };
	};

	const steps: AlgorithmTracePositionStep[] = [];
	for (const fill of chronological) {
		const isA = fill.tokenId === args.tokenA;
		const lots = isA ? lotsA : lotsB;
		const tsMs = Math.round(fill.tsMs);

		if (fill.feeUsdc !== null && Number.isFinite(fill.feeUsdc)) {
			feesUsdc += fill.feeUsdc;
		} else {
			feesComplete = false;
		}

		if (fill.side === "BUY") {
			lots.push({
				shares: fill.shares,
				costUsdc: fill.shares * fill.price,
			});
		} else {
			// Consume oldest lots first (FIFO); realized P&L is strictly gross of fees.
			let toSell = fill.shares;
			let costConsumed = 0;
			let matchedSellShares = 0;
			while (toSell > LOT_EPS && lots.length > 0) {
				const head = lots[0];
				if (!head) break;
				if (head.shares <= toSell + LOT_EPS) {
					matchedSellShares += head.shares;
					costConsumed += head.costUsdc;
					toSell -= head.shares;
					lots.shift();
				} else {
					const fraction = toSell / head.shares;
					const takenCost = head.costUsdc * fraction;
					matchedSellShares += toSell;
					costConsumed += takenCost;
					head.shares = Math.max(0, head.shares - toSell);
					head.costUsdc = Math.max(0, head.costUsdc - takenCost);
					toSell = 0;
				}
			}
			if (toSell > DELTA_EPS) {
				basisComplete = false;
			}
			realizedPnlUsdc += matchedSellShares * fill.price - costConsumed;
		}

		const openA = sumLots(lotsA);
		const openB = sumLots(lotsB);
		const sharesA = openA.shares;
		const costUsdcA = openA.costUsdc;
		const sharesB = openB.shares;
		const costUsdcB = openB.costUsdc;
		const matchedShares = Math.min(sharesA, sharesB);
		const netDeltaShares = sharesA - sharesB;
		const pnlAtYesWinUsdc =
			sharesA - costUsdcA - costUsdcB + realizedPnlUsdc - feesUsdc;
		const pnlAtNoWinUsdc =
			sharesB - costUsdcA - costUsdcB + realizedPnlUsdc - feesUsdc;

		let preferredDirection: AlgorithmTracePositionDirection;
		let breakevenProbA: number | null = null;
		if (sharesA <= DELTA_EPS && sharesB <= DELTA_EPS) {
			preferredDirection = "flat";
		} else if (Math.abs(netDeltaShares) <= DELTA_EPS) {
			preferredDirection =
				pnlAtYesWinUsdc >= 0 ? "locked_profit" : "locked_loss";
		} else {
			preferredDirection = netDeltaShares > 0 ? "up" : "down";
			const rawBreakeven =
				(costUsdcA + costUsdcB - sharesB - realizedPnlUsdc + feesUsdc) /
				netDeltaShares;
			if (Number.isFinite(rawBreakeven)) {
				breakevenProbA = round4(rawBreakeven);
			}
		}

		const step: AlgorithmTracePositionStep = {
			tsMs,
			sharesA: round4(sharesA),
			sharesB: round4(sharesB),
			costUsdcA: round4(costUsdcA),
			costUsdcB: round4(costUsdcB),
			realizedPnlUsdc: round4(realizedPnlUsdc),
			feesUsdc: round4(feesUsdc),
			feesComplete,
			basisComplete,
			matchedShares: round4(matchedShares),
			netDeltaShares: round4(netDeltaShares),
			preferredDirection,
			breakevenProbA,
			pnlAtYesWinUsdc: round2(pnlAtYesWinUsdc),
			pnlAtNoWinUsdc: round2(pnlAtNoWinUsdc),
		};

		const prev = steps[steps.length - 1];
		if (prev && prev.tsMs === tsMs) {
			steps[steps.length - 1] = step;
		} else {
			steps.push(step);
		}
	}
	return steps;
}

/**
 * Find the active stepped position snapshot at timestamp `tsMs`.
 * Returns `null` before the first fill.
 */
export function findActivePositionStep(
	timeline: readonly AlgorithmTracePositionStep[] | undefined,
	tsMs: number,
): AlgorithmTracePositionStep | null {
	if (!timeline || timeline.length === 0) return null;
	let active: AlgorithmTracePositionStep | null = null;
	for (const step of timeline) {
		if (step.tsMs <= tsMs) active = step;
		else break;
	}
	return active;
}

/**
 * Suppress desired quotes that already match a resting order on the same
 * `(tokenId, side)` within `tolerance` probability (default `0.5¢`).
 */
export function dedupeDesiredQuotesAgainstResting(
	restingOrders: readonly AlgorithmTraceOrder[],
	desiredQuotes: readonly AlgorithmTraceQuote[],
	tolerance = DEFAULT_ORDER_DEDUPE_TOLERANCE,
): AlgorithmTraceQuote[] {
	return desiredQuotes.filter(
		(quote) =>
			!restingOrders.some(
				(order) =>
					order.tokenId === quote.tokenId &&
					order.side === quote.side &&
					Math.abs(order.limitPrice - quote.limitPrice) <= tolerance,
			),
	);
}

/**
 * Plain-English standing order label for right-edge pills and ledgers.
 */
export function formatStandingOrderLabel(args: {
	readonly kind: "resting" | "desired";
	readonly side: "BUY" | "SELL";
	readonly outcome: string;
	readonly limitPrice: number;
	readonly chartProbA: number;
	readonly isSecondary: boolean;
	readonly shares: number | null;
}): string {
	const verb =
		args.kind === "desired"
			? args.side === "BUY"
				? "Plan Bid"
				: "Plan Ask"
			: args.side === "BUY"
				? "Bid"
				: "Ask";
	const shortName =
		args.outcome.length <= 10 ? args.outcome : `${args.outcome.slice(0, 9)}…`;
	const price = formatCents(args.limitPrice);
	const equiv = args.isSecondary ? ` (≡${formatCents(args.chartProbA)})` : "";
	const size =
		args.shares !== null && Number.isFinite(args.shares) && args.shares > 0
			? ` · ${Number.isInteger(Math.round(args.shares * 10) / 10) ? Math.round(args.shares) : args.shares.toFixed(1)} sh`
			: "";
	return `${verb} ${shortName} ${price}${equiv}${size}`;
}

/**
 * Actual net-side FIFO entry VWAP projected onto Outcome A probability coordinates:
 * - net long A (`netDeltaShares > DELTA_EPS`): `costUsdcA / sharesA`
 * - net short A / long B (`netDeltaShares < -DELTA_EPS`): `1 - costUsdcB / sharesB`
 * - incomplete basis, flat, locked, or zero-share leg: `null`
 */
export function computeStepNetEntryProbA(
	step: Pick<
		AlgorithmTracePositionStep,
		| "sharesA"
		| "sharesB"
		| "costUsdcA"
		| "costUsdcB"
		| "netDeltaShares"
		| "basisComplete"
	>,
): number | null {
	if (!step.basisComplete) return null;
	if (step.netDeltaShares > DELTA_EPS && step.sharesA > LOT_EPS) {
		const raw = step.costUsdcA / step.sharesA;
		return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : null;
	}
	if (step.netDeltaShares < -DELTA_EPS && step.sharesB > LOT_EPS) {
		const raw = 1 - step.costUsdcB / step.sharesB;
		return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : null;
	}
	return null;
}

/**
 * Concise human summary of the current stepped net position and profit bias.
 */
export function formatPositionDirectionSummary(
	step: AlgorithmTracePositionStep,
	outcomeA: string,
	outcomeB: string,
): string {
	const shortA = outcomeA.length <= 10 ? outcomeA : `${outcomeA.slice(0, 9)}…`;
	const shortB = outcomeB.length <= 10 ? outcomeB : `${outcomeB.slice(0, 9)}…`;
	if (step.preferredDirection === "flat") return "Flat";
	if (
		step.preferredDirection === "locked_profit" ||
		step.preferredDirection === "locked_loss"
	) {
		const val = step.pnlAtYesWinUsdc;
		const sign = val >= 0 ? "+" : "-";
		return `${step.matchedShares.toFixed(1)} pairs · Locked ${sign}$${Math.abs(val).toFixed(2)}`;
	}
	const net = Math.abs(step.netDeltaShares);
	const netStr = Number.isInteger(Math.round(net * 10) / 10)
		? `${Math.round(net)}`
		: net.toFixed(1);
	const netSide = step.preferredDirection === "up" ? shortA : shortB;
	const arrow = step.preferredDirection === "up" ? "↑" : "↓";
	const pairs =
		step.matchedShares > 0.05
			? ` · ${step.matchedShares.toFixed(1)} pairs`
			: "";
	const avgEntry = computeStepNetEntryProbA(step);
	const rawBe = step.breakevenProbA;
	let priceSummary = "";
	if (
		avgEntry !== null &&
		rawBe !== null &&
		rawBe >= 0 &&
		rawBe <= 1 &&
		Math.abs(avgEntry - rawBe) > 0.015
	) {
		priceSummary = ` · Avg ${formatCents(avgEntry)} · $0 P&L ${formatCents(rawBe)}`;
	} else if (avgEntry !== null && rawBe !== null && (rawBe < 0 || rawBe > 1)) {
		const always =
			(step.preferredDirection === "up" && rawBe < 0) ||
			(step.preferredDirection === "down" && rawBe > 1)
				? " · Always +"
				: " · Always -";
		priceSummary = ` · Avg ${formatCents(avgEntry)}${always}`;
	} else if (avgEntry !== null) {
		priceSummary = ` · Entry ${formatCents(avgEntry)}`;
	} else if (rawBe !== null && rawBe >= 0 && rawBe <= 1) {
		priceSummary = ` · BE ${formatCents(rawBe)}`;
	} else if (rawBe !== null) {
		priceSummary =
			(step.preferredDirection === "up" && rawBe < 0) ||
			(step.preferredDirection === "down" && rawBe > 1)
				? " · Always +"
				: " · Always -";
	}
	return `+${netStr} ${netSide}${pairs}${priceSummary} · Wants ${shortA} ${arrow}`;
}
