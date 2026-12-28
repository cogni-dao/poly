// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/utils/canvasViewport`
 * Purpose: Pure TradingView-style dynamic X/Y axis viewport math for
 *   `LiveProbabilityCanvas` (nice percentage ticks, auto-fit Y domain,
 *   cursor-anchored X/Y zoom, pan, box zoom, and reset detection).
 * Scope: Pure. Zero DOM, zero `node:*`, zero `@/features/algorithms/*` imports,
 *   zero clocks, zero randomness.
 * Links: work/items/task.1791071380,
 *   https://poly.cognidao.org/knowledge/dashboard-maker-control-design
 * @public
 */

export interface CanvasViewportState {
	readonly xStartMs: number | null;
	readonly xEndMs: number | null;
	readonly yMin: number;
	readonly yMax: number;
	readonly yAuto: boolean;
}

export const DEFAULT_CANVAS_VIEWPORT: CanvasViewportState = {
	xStartMs: null,
	xEndMs: null,
	yMin: 0,
	yMax: 1,
	yAuto: false,
};

const NICE_PERCENT_STEPS = [0.5, 1, 2, 5, 10, 20, 25] as const;

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.min(1, Math.max(0, value));
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

/**
 * Resolve the effective visible X timestamp window clamped inside
 * `[dataFirstTs, dataLastTs]`, falling back to full bounds when unzoomed.
 */
export function resolveVisibleXRange(
	vp: Pick<CanvasViewportState, "xStartMs" | "xEndMs">,
	dataFirstTs: number,
	dataLastTs: number,
	minSpanMs = 1_000,
): { visFirstTs: number; visLastTs: number } {
	const safeFirst = Number.isFinite(dataFirstTs) ? dataFirstTs : 0;
	const safeLast = Math.max(
		safeFirst + minSpanMs,
		Number.isFinite(dataLastTs) ? dataLastTs : safeFirst + minSpanMs,
	);
	if (
		vp.xStartMs === null ||
		vp.xEndMs === null ||
		!Number.isFinite(vp.xStartMs) ||
		!Number.isFinite(vp.xEndMs)
	) {
		return { visFirstTs: safeFirst, visLastTs: safeLast };
	}
	const lo = Math.min(vp.xStartMs, vp.xEndMs);
	const hi = Math.max(vp.xStartMs, vp.xEndMs);
	const totalSpan = safeLast - safeFirst;
	const targetSpan = Math.min(totalSpan, Math.max(minSpanMs, hi - lo));
	if (targetSpan >= totalSpan * 0.995) {
		return { visFirstTs: safeFirst, visLastTs: safeLast };
	}
	let visFirstTs = Math.max(safeFirst, Math.min(safeLast - targetSpan, lo));
	let visLastTs = visFirstTs + targetSpan;
	if (visLastTs > safeLast) {
		visLastTs = safeLast;
		visFirstTs = Math.max(safeFirst, visLastTs - targetSpan);
	}
	return { visFirstTs, visLastTs };
}

/**
 * Compute crisp ascending percentage Y-axis tick positions within `[yMin, yMax]`.
 * Full `[0, 1]` domain always returns `[0, 25, 50, 75, 100]` when `maxTicks >= 5`.
 */
export function computeNicePercentTicks(
	yMin: number,
	yMax: number,
	maxTicks = 6,
): number[] {
	const lo = clamp01(Math.min(yMin, yMax));
	const hi = clamp01(Math.max(yMin, yMax));
	if (hi - lo <= 1e-6) {
		return [round1(lo * 100)];
	}
	const cap = Math.max(2, Math.floor(maxTicks));
	if (lo <= 0.001 && hi >= 0.999 && cap >= 5) {
		return [0, 25, 50, 75, 100];
	}
	const loPct = lo * 100;
	const hiPct = hi * 100;
	let chosen = 25;
	for (const step of NICE_PERCENT_STEPS) {
		const first = Math.ceil((loPct - 1e-9) / step) * step;
		const last = Math.floor((hiPct + 1e-9) / step) * step;
		const count = last >= first ? Math.round((last - first) / step) + 1 : 0;
		if (count <= cap) {
			chosen = step;
			break;
		}
	}
	const ticks: number[] = [];
	const firstTick = Math.ceil((loPct - 1e-9) / chosen) * chosen;
	for (let v = firstTick; v <= hiPct + 1e-9; v += chosen) {
		const rounded = round1(Math.min(100, Math.max(0, v)));
		if (
			ticks.length === 0 ||
			rounded > (ticks[ticks.length - 1] ?? -1) + 1e-6
		) {
			ticks.push(rounded);
		}
	}
	if (ticks.length === 0) {
		ticks.push(round1(loPct), round1(hiPct));
	}
	return ticks;
}

/**
 * Format a percentage tick without trailing `.0`.
 */
export function formatPercentTick(pct: number): string {
	const r = round1(pct);
	return Number.isInteger(r) ? `${r}%` : `${r.toFixed(1)}%`;
}

/**
 * Compute padded auto-fit Y bounds covering all finite probabilities in `[0, 1]`.
 */
export function computeAutoFitYDomain(
	values: readonly number[],
	minSpan = 0.08,
	padFrac = 0.14,
): { yMin: number; yMax: number } {
	let lo = Number.POSITIVE_INFINITY;
	let hi = Number.NEGATIVE_INFINITY;
	for (const raw of values) {
		if (!Number.isFinite(raw) || raw < 0 || raw > 1) continue;
		if (raw < lo) lo = raw;
		if (raw > hi) hi = raw;
	}
	if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
		return { yMin: 0, yMax: 1 };
	}
	const rawSpan = Math.max(0, hi - lo);
	const pad = Math.max(rawSpan * padFrac, 0.02);
	let yMin = lo - pad;
	let yMax = hi + pad;
	const safeMinSpan = Math.min(1, Math.max(0.02, minSpan));
	if (yMax - yMin < safeMinSpan) {
		const mid = (lo + hi) / 2;
		yMin = mid - safeMinSpan / 2;
		yMax = mid + safeMinSpan / 2;
	}
	if (yMin < 0) {
		yMax = Math.min(1, yMax - yMin);
		yMin = 0;
	}
	if (yMax > 1) {
		yMin = Math.max(0, yMin - (yMax - 1));
		yMax = 1;
	}
	if (yMax - yMin >= 0.995) {
		return { yMin: 0, yMax: 1 };
	}
	return { yMin, yMax };
}

/**
 * Zoom X range around `anchorTs` keeping its relative horizontal position fixed.
 * Returns `{ xStartMs: null, xEndMs: null }` once expanded back to full data span.
 */
export function zoomXAround(args: {
	readonly dataFirstTs: number;
	readonly dataLastTs: number;
	readonly visFirstTs: number;
	readonly visLastTs: number;
	readonly anchorTs: number;
	readonly scaleFactor: number;
	readonly minSpanMs?: number;
}): { xStartMs: number | null; xEndMs: number | null } {
	const {
		dataFirstTs,
		dataLastTs,
		visFirstTs,
		visLastTs,
		anchorTs,
		scaleFactor,
		minSpanMs = 30_000,
	} = args;
	const dataSpan = Math.max(1_000, dataLastTs - dataFirstTs);
	const curSpan = Math.max(1_000, visLastTs - visFirstTs);
	const effectiveMinSpan = Math.min(dataSpan, Math.max(1_000, minSpanMs));
	const safeScale =
		Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
	const nextSpan = Math.min(
		dataSpan,
		Math.max(effectiveMinSpan, curSpan * safeScale),
	);
	if (nextSpan >= dataSpan * 0.995) {
		return { xStartMs: null, xEndMs: null };
	}
	const frac = Math.min(1, Math.max(0, (anchorTs - visFirstTs) / curSpan));
	let nextStart = anchorTs - frac * nextSpan;
	let nextEnd = nextStart + nextSpan;
	if (nextStart < dataFirstTs) {
		nextStart = dataFirstTs;
		nextEnd = Math.min(dataLastTs, nextStart + nextSpan);
	}
	if (nextEnd > dataLastTs) {
		nextEnd = dataLastTs;
		nextStart = Math.max(dataFirstTs, nextEnd - nextSpan);
	}
	return { xStartMs: nextStart, xEndMs: nextEnd };
}

/**
 * Zoom Y range around `anchorProb` inside `[0, 1]`, disabling `yAuto`.
 */
export function zoomYAround(args: {
	readonly yMin: number;
	readonly yMax: number;
	readonly anchorProb: number;
	readonly scaleFactor: number;
	readonly minSpan?: number;
}): { yMin: number; yMax: number; yAuto: boolean } {
	const { yMin, yMax, anchorProb, scaleFactor, minSpan = 0.04 } = args;
	const curMin = clamp01(Math.min(yMin, yMax));
	const curMax = clamp01(Math.max(yMin, yMax));
	const curSpan = Math.max(0.01, curMax - curMin);
	const safeScale =
		Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
	const nextSpan = Math.min(1, Math.max(minSpan, curSpan * safeScale));
	if (nextSpan >= 0.995) {
		return { yMin: 0, yMax: 1, yAuto: false };
	}
	const safeAnchor = clamp01(anchorProb);
	const frac = Math.min(1, Math.max(0, (safeAnchor - curMin) / curSpan));
	let nextMin = safeAnchor - frac * nextSpan;
	let nextMax = nextMin + nextSpan;
	if (nextMin < 0) {
		nextMin = 0;
		nextMax = Math.min(1, nextSpan);
	}
	if (nextMax > 1) {
		nextMax = 1;
		nextMin = Math.max(0, 1 - nextSpan);
	}
	return { yMin: nextMin, yMax: nextMax, yAuto: false };
}

/**
 * Pan X (and Y when Y is manually zoomed) in pixel deltas clamped to bounds.
 */
export function panViewport(args: {
	readonly dataFirstTs: number;
	readonly dataLastTs: number;
	readonly visFirstTs: number;
	readonly visLastTs: number;
	readonly yMin: number;
	readonly yMax: number;
	readonly yAuto: boolean;
	readonly dxPx: number;
	readonly dyPx: number;
	readonly histW: number;
	readonly plotH: number;
}): CanvasViewportState {
	const {
		dataFirstTs,
		dataLastTs,
		visFirstTs,
		visLastTs,
		yMin,
		yMax,
		yAuto,
		dxPx,
		dyPx,
		histW,
		plotH,
	} = args;
	const dataSpan = Math.max(1_000, dataLastTs - dataFirstTs);
	const xSpan = Math.max(1_000, visLastTs - visFirstTs);
	let xStartMs: number | null = null;
	let xEndMs: number | null = null;
	if (xSpan < dataSpan * 0.995 && histW > 0) {
		const dt = (-dxPx / histW) * xSpan;
		let nextStart = visFirstTs + dt;
		let nextEnd = nextStart + xSpan;
		if (nextStart < dataFirstTs) {
			nextStart = dataFirstTs;
			nextEnd = nextStart + xSpan;
		}
		if (nextEnd > dataLastTs) {
			nextEnd = dataLastTs;
			nextStart = nextEnd - xSpan;
		}
		xStartMs = nextStart;
		xEndMs = nextEnd;
	}

	let nextYMin = clamp01(Math.min(yMin, yMax));
	let nextYMax = clamp01(Math.max(yMin, yMax));
	let nextYAuto = yAuto;
	const ySpan = nextYMax - nextYMin;
	if (!yAuto && ySpan < 0.999 && plotH > 0) {
		const dp = (dyPx / plotH) * ySpan;
		nextYMin += dp;
		nextYMax += dp;
		if (nextYMin < 0) {
			nextYMax = Math.min(1, nextYMax - nextYMin);
			nextYMin = 0;
		}
		if (nextYMax > 1) {
			nextYMin = Math.max(0, nextYMin - (nextYMax - 1));
			nextYMax = 1;
		}
		nextYAuto = false;
	}
	return {
		xStartMs,
		xEndMs,
		yMin: nextYMin,
		yMax: nextYMax,
		yAuto: nextYAuto,
	};
}

/**
 * Convert normalized plot-rect box drag fractions (`[0, 1]`, Y top=0 bottom=1)
 * into a zoomed viewport covering both X and Y.
 */
export function boxZoomViewport(args: {
	readonly visFirstTs: number;
	readonly visLastTs: number;
	readonly yMin: number;
	readonly yMax: number;
	readonly x0Frac: number;
	readonly x1Frac: number;
	readonly y0Frac: number;
	readonly y1Frac: number;
	readonly minSpanMs?: number;
	readonly minYSpan?: number;
}): CanvasViewportState {
	const {
		visFirstTs,
		visLastTs,
		yMin,
		yMax,
		x0Frac,
		x1Frac,
		y0Frac,
		y1Frac,
		minSpanMs = 30_000,
		minYSpan = 0.04,
	} = args;
	const xLo = clamp01(Math.min(x0Frac, x1Frac));
	const xHi = clamp01(Math.max(x0Frac, x1Frac));
	const yTop = clamp01(Math.min(y0Frac, y1Frac));
	const yBot = clamp01(Math.max(y0Frac, y1Frac));
	const visXSpan = Math.max(1_000, visLastTs - visFirstTs);
	const visYSpan = Math.max(0.01, yMax - yMin);

	let xStartMs = visFirstTs + xLo * visXSpan;
	let xEndMs = visFirstTs + xHi * visXSpan;
	const effMinX = Math.min(visXSpan, Math.max(1_000, minSpanMs));
	if (xEndMs - xStartMs < effMinX) {
		const mid = (xStartMs + xEndMs) / 2;
		xStartMs = Math.max(visFirstTs, mid - effMinX / 2);
		xEndMs = Math.min(visLastTs, xStartMs + effMinX);
		xStartMs = Math.max(visFirstTs, xEndMs - effMinX);
	}

	let nextYMax = clamp01(yMax - yTop * visYSpan);
	let nextYMin = clamp01(yMax - yBot * visYSpan);
	if (nextYMax - nextYMin < minYSpan) {
		const mid = (nextYMin + nextYMax) / 2;
		nextYMin = Math.max(0, mid - minYSpan / 2);
		nextYMax = Math.min(1, nextYMin + minYSpan);
		nextYMin = Math.max(0, nextYMax - minYSpan);
	}

	return {
		xStartMs,
		xEndMs,
		yMin: nextYMin,
		yMax: nextYMax,
		yAuto: false,
	};
}

/**
 * Resolve box-drag pixel geometry into X-only, Y-only, or diagonal zoom.
 * Returns `null` for tiny accidental clicks (`<10×10px`).
 */
export function resolveBoxZoomGesture(args: {
	readonly startX: number;
	readonly curX: number;
	readonly startY: number;
	readonly curY: number;
	readonly padLeft: number;
	readonly padTop: number;
	readonly xSpanPx: number;
	readonly plotH: number;
	readonly visFirstTs: number;
	readonly visLastTs: number;
	readonly xStartMs: number | null;
	readonly xEndMs: number | null;
	readonly yMin: number;
	readonly yMax: number;
	readonly yAuto: boolean;
	readonly minSpanMs?: number;
	readonly minYSpan?: number;
}): CanvasViewportState | null {
	const boxW = Math.abs(args.curX - args.startX);
	const boxH = Math.abs(args.curY - args.startY);
	if (boxW < 10 && boxH < 10) return null;
	const full = boxZoomViewport({
		visFirstTs: args.visFirstTs,
		visLastTs: args.visLastTs,
		yMin: args.yMin,
		yMax: args.yMax,
		x0Frac: (args.startX - args.padLeft) / Math.max(1, args.xSpanPx),
		x1Frac: (args.curX - args.padLeft) / Math.max(1, args.xSpanPx),
		y0Frac: (args.startY - args.padTop) / Math.max(1, args.plotH),
		y1Frac: (args.curY - args.padTop) / Math.max(1, args.plotH),
		...(args.minSpanMs !== undefined ? { minSpanMs: args.minSpanMs } : {}),
		...(args.minYSpan !== undefined ? { minYSpan: args.minYSpan } : {}),
	});
	if (boxW >= 10 && boxH < 12) {
		const isFullWidth =
			full.xStartMs !== null &&
			full.xEndMs !== null &&
			(full.xEndMs - full.xStartMs) /
				Math.max(1, args.visLastTs - args.visFirstTs) >=
				0.995;
		return {
			xStartMs: isFullWidth ? args.xStartMs : full.xStartMs,
			xEndMs: isFullWidth ? args.xEndMs : full.xEndMs,
			yMin: args.yMin,
			yMax: args.yMax,
			yAuto: args.yAuto,
		};
	}
	if (boxH >= 10 && boxW < 12) {
		return {
			xStartMs: args.xStartMs,
			xEndMs: args.xEndMs,
			yMin: full.yMin,
			yMax: full.yMax,
			yAuto: false,
		};
	}
	return full;
}

/**
 * True whenever X range, Y range, or auto-fit differs from the default `0–100%` full window.
 */
export function isViewportZoomed(vp: CanvasViewportState): boolean {
	return (
		vp.xStartMs !== null ||
		vp.xEndMs !== null ||
		vp.yAuto ||
		vp.yMin > 0.001 ||
		vp.yMax < 0.999
	);
}
