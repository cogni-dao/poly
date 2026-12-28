// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/LiveProbabilityCanvas`
 * Purpose: 60fps high-DPI `<canvas>` probability chart delivering Polymarket-parity
 *   visuals: borderless `#0b0e14` canvas, spring-eased live leading head, glowing
 *   pulsing endpoint dots, subtle vertical venue-themed gradient area fill, mirrored
 *   secondary curve, dashed 0/25/50/75/100% grid, inline right-edge outcome %
 *   callouts, optional opt-in floating `+$` trade-print bubbles (off by default),
 *   and pointer crosshair tooltip.
 * Scope: Client component only. Uses `requestAnimationFrame` safely and respects
 *   `prefers-reduced-motion`. Zero external chart libraries for the live curve.
 * Side-effects: RAF loop while mounted; ResizeObserver for crisp DPR sizing.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071330
 * @public
 */

"use client";

import type { PredictionVenueId } from "@cogni/poly-node-contracts";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/shared/util/cn";
import type { LiveTradePrint } from "../hooks/usePolymarketLiveFeed";
import {
	type CanvasViewportState,
	computeAutoFitYDomain,
	computeNicePercentTicks,
	DEFAULT_CANVAS_VIEWPORT,
	formatPercentTick,
	isViewportZoomed,
	panViewport,
	resolveBoxZoomGesture,
	resolveVisibleXRange,
	zoomXAround,
	zoomYAround,
} from "../utils/canvasViewport";
import { shortOutcomeLabel } from "./format";

export type LiveProbabilityPositionDirection =
	| "up"
	| "down"
	| "locked_profit"
	| "locked_loss"
	| "flat";

export interface LiveProbabilityPositionStep {
	readonly tsMs: number;
	readonly sharesA: number;
	readonly sharesB: number;
	readonly costUsdcA: number;
	readonly costUsdcB: number;
	readonly realizedPnlUsdc: number;
	readonly feesUsdc: number;
	readonly feesComplete: boolean;
	readonly basisComplete: boolean;
	readonly matchedShares: number;
	readonly netDeltaShares: number;
	readonly preferredDirection: LiveProbabilityPositionDirection;
	readonly breakevenProbA: number | null;
	readonly pnlAtYesWinUsdc: number;
	readonly pnlAtNoWinUsdc: number;
}

export interface CanvasProbabilityPoint {
	readonly tsMs: number;
	readonly mid: number;
}

export type LiveProbabilityAlgoTone =
	| "emerald"
	| "sky"
	| "amber"
	| "rose"
	| "slate";

export interface LiveProbabilityAlgoLine {
	readonly id: string;
	readonly kind: string;
	readonly chartProbA: number;
	readonly label: string;
	readonly tone: LiveProbabilityAlgoTone;
	readonly style: "solid" | "dashed" | "dotted";
	readonly extendsFuture: boolean;
}

export interface LiveProbabilityAlgoMarker {
	readonly id: string;
	readonly tsMs: number;
	readonly side: "BUY" | "SELL";
	readonly nativePrice: number;
	readonly chartProbA: number;
	readonly shares: number;
	readonly kind: string;
}

export interface LiveProbabilityAlgoZone {
	readonly id: string;
	readonly kind: string;
	readonly minProbA: number;
	readonly maxProbA: number;
	readonly scope: "full" | "future";
	readonly tone: "emerald" | "rose" | "slate";
	readonly label: string | null;
}

export interface CanvasMultiSeries {
	readonly id: string;
	readonly label: string;
	readonly color: string;
	readonly points: readonly CanvasProbabilityPoint[];
	readonly liveMid: number;
	readonly badge?: string | null | undefined;
	readonly badgeTone?: "emerald" | "rose" | "slate" | undefined;
}

export interface LiveProbabilityAlgoOverlay {
	readonly lines: readonly LiveProbabilityAlgoLine[];
	readonly markers: readonly LiveProbabilityAlgoMarker[];
	readonly zones: readonly LiveProbabilityAlgoZone[];
	readonly positionTimeline?:
		| readonly LiveProbabilityPositionStep[]
		| undefined;
	readonly showPnlSubpane?: boolean | undefined;
	readonly computeTrackingPnl?:
		| ((step: LiveProbabilityPositionStep, probA: number) => number)
		| undefined;
	readonly computeNetEntryProbA?:
		| ((step: LiveProbabilityPositionStep) => number | null)
		| undefined;
	readonly findActiveStep?:
		| ((
				timeline: readonly LiveProbabilityPositionStep[] | undefined,
				tsMs: number,
		  ) => LiveProbabilityPositionStep | null)
		| undefined;
	readonly formatPositionSummary?:
		| ((
				step: LiveProbabilityPositionStep,
				outcomeA: string,
				outcomeB: string,
		  ) => string)
		| undefined;
}

export type LiveProbabilityLayoutPreset = "radar" | "account-trace";

export interface LiveProbabilityCanvasProps {
	readonly marketKey: string;
	readonly points: readonly CanvasProbabilityPoint[];
	readonly outcomes: readonly [string, string];
	readonly tradePrints: readonly LiveTradePrint[];
	readonly liveMid: number;
	readonly timeframe: "ALL" | "GAME" | "LIVE";
	readonly algoOverlay?: LiveProbabilityAlgoOverlay | null | undefined;
	readonly multiSeries?: readonly CanvasMultiSeries[] | undefined;
	readonly venueTheme?: PredictionVenueId | undefined;
	readonly showTradePrints?: boolean | undefined;
	readonly layoutPreset?: LiveProbabilityLayoutPreset | undefined;
	readonly isLoading?: boolean | undefined;
	readonly onRequestAllTimeframe?: (() => void) | undefined;
}

export interface ClusteredFillMarker<
	T extends LiveProbabilityAlgoMarker = LiveProbabilityAlgoMarker,
> {
	readonly x: number;
	readonly y: number;
	readonly side: "BUY" | "SELL";
	readonly kind: string;
	readonly bullishA: boolean;
	readonly count: number;
	readonly representative: T;
}

/**
 * Pure outcome-A directional polarity for execution fill markers:
 * - Long YES (`long_entry`, or closing a NO short `opposite_leg_sell`) -> true (`▲` green)
 * - Short YES / Buy NO (`opposite_leg_buy`, or selling YES `long_exit`) -> false (`▼` rose)
 */
export function isBullishOutcomeAMarker(marker: {
	readonly side: "BUY" | "SELL";
	readonly kind: string;
}): boolean {
	if (marker.kind === "long_entry" || marker.kind === "opposite_leg_sell") {
		return true;
	}
	if (marker.kind === "opposite_leg_buy" || marker.kind === "long_exit") {
		return false;
	}
	return marker.side === "BUY";
}

/**
 * Pure spatial clustering for execution fill markers so overlapping fills of
 * the same outcome-A polarity collapse into one clean directional triangle
 * with an optional `×N` badge while opposite legs stay separate.
 */
export function clusterFillMarkers<T extends LiveProbabilityAlgoMarker>(
	markers: readonly T[],
	xForTs: (tsMs: number) => number,
	yForProb: (probA: number) => number,
	radiusPx = 6,
): ClusteredFillMarker<T>[] {
	const clusters: Array<{
		sumX: number;
		sumY: number;
		count: number;
		side: "BUY" | "SELL";
		kind: string;
		bullishA: boolean;
		representative: T;
	}> = [];
	const r2 = radiusPx * radiusPx;
	for (const m of markers) {
		const mx = xForTs(m.tsMs);
		const my = yForProb(Math.min(1, Math.max(0, m.chartProbA)));
		if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
		const bullishA = isBullishOutcomeAMarker(m);
		let matched: (typeof clusters)[number] | undefined;
		for (const c of clusters) {
			if (c.bullishA !== bullishA) continue;
			const cx = c.sumX / c.count;
			const cy = c.sumY / c.count;
			const dx = mx - cx;
			const dy = my - cy;
			if (dx * dx + dy * dy <= r2) {
				matched = c;
				break;
			}
		}
		if (matched) {
			matched.sumX += mx;
			matched.sumY += my;
			matched.count += 1;
			if (m.tsMs >= matched.representative.tsMs) {
				matched.representative = m;
				matched.side = m.side;
				matched.kind = m.kind;
			}
		} else {
			clusters.push({
				sumX: mx,
				sumY: my,
				count: 1,
				side: m.side,
				kind: m.kind,
				bullishA,
				representative: m,
			});
		}
	}
	return clusters.map((c) => ({
		x: c.sumX / c.count,
		y: c.sumY / c.count,
		side: c.side,
		kind: c.kind,
		bullishA: c.bullishA,
		count: c.count,
		representative: c.representative,
	}));
}

interface HslColor {
	readonly h: number;
	readonly s: number;
	readonly l: number;
}

const DEFAULT_VENUE_COLORS: Record<PredictionVenueId, HslColor> = {
	polymarket: { h: 221, s: 90, l: 62 },
	kalshi: { h: 158, s: 72, l: 46 },
};

/**
 * Parse a CSS bare HSL triplet like `"221 90% 62%"` into numeric components
 * for portable Canvas 2D `hsl()`/`hsla()` color strings.
 */
export function parseHslTriplet(raw: string): HslColor | null {
	const match = raw
		.trim()
		.match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/);
	if (!match) return null;
	const h = Number(match[1]);
	const s = Number(match[2]);
	const l = Number(match[3]);
	if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l)) {
		return null;
	}
	return { h, s, l };
}

function hsl(c: HslColor, lightOffset = 0): string {
	const clampedL = Math.min(96, Math.max(4, c.l + lightOffset));
	return `hsl(${c.h}, ${c.s}%, ${clampedL}%)`;
}

function hsla(c: HslColor, alpha: number): string {
	return `hsla(${c.h}, ${c.s}%, ${c.l}%, ${alpha.toFixed(2)})`;
}

function getAccountTraceFutureWidth(plotW: number): number {
	return Math.min(52, Math.max(36, Math.round(plotW * 0.06)));
}

function getPadRight(
	width: number,
	hasAlgoLines: boolean,
	isMultiSeries = false,
	isAccountTrace = false,
): number {
	if (width < 480) return isMultiSeries ? 68 : isAccountTrace ? 42 : 48;
	if (isMultiSeries) return 86;
	if (isAccountTrace) return hasAlgoLines ? (width < 640 ? 168 : 196) : 44;
	return hasAlgoLines ? 202 : 128;
}

/**
 * Pure vertical de-overlapping for right-edge labels/pills.
 * Sorts ascending by `y`, pushes overlaps downward, and if the bottom-most
 * item exceeds `maxY`, cascades upward across ALL preceding items so
 * clustered tags near 0%–5% never pile onto one another.
 */
export function deoverlapRightLabels<
	T extends { readonly y: number; labelY: number },
>(items: T[], minY: number, maxY: number, minGap: number): T[] {
	if (items.length === 0) return items;
	const lo = Math.min(minY, maxY);
	const hi = Math.max(minY, maxY);
	const gap =
		items.length > 1 ? Math.min(minGap, (hi - lo) / (items.length - 1)) : 0;
	items.sort((a, b) => a.y - b.y);
	let prevY = lo - gap;
	for (const item of items) {
		const safeY = Number.isFinite(item.y) ? item.y : lo;
		const clamped = Math.max(lo, Math.min(hi, safeY));
		item.labelY = Math.max(clamped, prevY + gap);
		prevY = item.labelY;
	}
	const last = items[items.length - 1];
	if (last && last.labelY > hi) {
		let nextMax = hi;
		for (let i = items.length - 1; i >= 0; i--) {
			const item = items[i];
			if (!item) continue;
			item.labelY = Math.max(lo, Math.min(item.labelY, nextMax));
			nextMax = item.labelY - gap;
		}
	}
	return items;
}

function formatCentsCompact(prob: number): string {
	const c = Math.round(prob * 1000) / 10;
	return Number.isInteger(c) ? `${c}¢` : `${c.toFixed(1)}¢`;
}

function formatSignedUsdCompact(val: number): string {
	const sign = val > 0 ? "+" : val < 0 ? "-" : "";
	return `${sign}$${Math.abs(val).toFixed(2)}`;
}

function interpolateMidAtTs(
	pts: readonly CanvasProbabilityPoint[],
	targetTs: number,
	fallback: number,
): number {
	if (pts.length === 0) return fallback;
	let best = pts[0] as CanvasProbabilityPoint;
	let bestDist = Math.abs(best.tsMs - targetTs);
	for (const pt of pts) {
		const d = Math.abs(pt.tsMs - targetTs);
		if (d < bestDist) {
			best = pt;
			bestDist = d;
		}
	}
	return best.mid;
}

const ALGO_TONE_HEX: Readonly<Record<LiveProbabilityAlgoTone, string>> = {
	emerald: "#22c55e",
	sky: "#38bdf8",
	amber: "#f59e0b",
	rose: "#f43f5e",
	slate: "#94a3b8",
};

const ALGO_TONE_BG: Readonly<Record<LiveProbabilityAlgoTone, string>> = {
	emerald: "rgba(34, 197, 94, 0.18)",
	sky: "rgba(56, 189, 248, 0.16)",
	amber: "rgba(245, 158, 11, 0.16)",
	rose: "rgba(244, 63, 94, 0.16)",
	slate: "rgba(100, 116, 139, 0.16)",
};

const ALGO_ZONE_FILL: Readonly<Record<string, string>> = {
	locked_pair_profit: "rgba(34, 197, 94, 0.11)",
	underwater_pair_spread: "rgba(244, 63, 94, 0.11)",
	hedge_profit_target: "rgba(34, 197, 94, 0.15)",
	adverse_risk: "rgba(244, 63, 94, 0.14)",
	extreme_odds_no_quote: "rgba(148, 163, 184, 0.08)",
	settlement_profit: "rgba(34, 197, 94, 0.14)",
};

function shortOverlayLabel(value: string, maxLen: number): string {
	return value.length <= maxLen ? value : `${value.slice(0, maxLen - 1)}…`;
}

function drawRoundedRect(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	w: number,
	h: number,
	r: number,
) {
	ctx.beginPath();
	ctx.moveTo(x + r, y);
	ctx.lineTo(x + w - r, y);
	ctx.quadraticCurveTo(x + w, y, x + w, y + r);
	ctx.lineTo(x + w, y + h - r);
	ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
	ctx.lineTo(x + r, y + h);
	ctx.quadraticCurveTo(x, y + h, x, y + h - r);
	ctx.lineTo(x, y + r);
	ctx.quadraticCurveTo(x, y, x + r, y);
	ctx.closePath();
}

const SECONDARY_HEX = "#64748b";
const BG_HEX = "#0b0e14";
const GRID_COLOR = "rgba(148, 163, 184, 0.14)";
const LABEL_COLOR = "#94a3b8";
const Y_LABEL_COLOR = "#94a3b8";

export function formatAxisTime(tsMs: number, spanMs: number): string {
	const d = new Date(tsMs);
	if (spanMs >= 36 * 3_600_000) {
		return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
	}
	if (spanMs < 5 * 60_000) {
		return d.toLocaleTimeString("en-US", {
			hour: "numeric",
			minute: "2-digit",
			second: "2-digit",
		});
	}
	return d.toLocaleTimeString("en-US", {
		hour: "numeric",
		minute: "2-digit",
	});
}

function formatTooltipTime(tsMs: number): string {
	return new Date(tsMs).toLocaleTimeString("en-US", {
		hour: "numeric",
		minute: "2-digit",
		second: "2-digit",
	});
}

function formatBubbleUsd(amount: number): string {
	if (amount >= 1000) return `+$${(amount / 1000).toFixed(1)}k`;
	if (amount >= 10) return `+$${Math.round(amount)}`;
	return `+$${amount.toFixed(0)}`;
}

export function LiveProbabilityCanvas({
	marketKey,
	points,
	outcomes,
	tradePrints,
	liveMid,
	timeframe,
	algoOverlay = null,
	multiSeries = undefined,
	venueTheme = "polymarket",
	showTradePrints = false,
	layoutPreset = "radar",
	isLoading = false,
	onRequestAllTimeframe = undefined,
}: LiveProbabilityCanvasProps): ReactElement {
	const isAccountTrace = layoutPreset === "account-trace";
	const containerRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const themeColorRef = useRef<HslColor>(DEFAULT_VENUE_COLORS[venueTheme]);
	const sizeRef = useRef<{ width: number; height: number }>({
		width: 720,
		height: isAccountTrace ? 344 : 280,
	});
	const pointsRef = useRef<readonly CanvasProbabilityPoint[]>(points);
	const printsRef = useRef<readonly LiveTradePrint[]>(tradePrints);
	const showTradePrintsRef = useRef<boolean>(showTradePrints);
	const outcomesRef = useRef<readonly [string, string]>(outcomes);
	const overlayRef = useRef<LiveProbabilityAlgoOverlay | null>(algoOverlay);
	const multiSeriesRef = useRef<readonly CanvasMultiSeries[] | undefined>(
		multiSeries,
	);
	const isAccountTraceRef = useRef<boolean>(isAccountTrace);
	const isLoadingRef = useRef<boolean>(isLoading);
	const plotBottomRef = useRef<number>(240);
	const targetMidRef = useRef<number>(liveMid);
	const displayMidRef = useRef<number>(liveMid);
	const midVelocityRef = useRef<number>(0);
	const hoverXRef = useRef<number | null>(null);
	const renderedSpanRef = useRef<{ firstTs: number; lastTs: number } | null>(
		null,
	);
	const viewportRef = useRef<CanvasViewportState>(DEFAULT_CANVAS_VIEWPORT);
	const axisHoverRef = useRef<"none" | "y" | "x">("none");
	const layoutRef = useRef<{
		padLeft: number;
		padTop: number;
		padBottom: number;
		plotW: number;
		plotH: number;
		histW: number;
		nowX: number;
		rightEdgeX: number;
		width: number;
		height: number;
		ticksInsidePlot: boolean;
		isMultiMode: boolean;
		dataFirstTs: number;
		dataLastTs: number;
		visFirstTs: number;
		visLastTs: number;
		visYMin: number;
		visYMax: number;
	} | null>(null);
	const dragRef = useRef<{
		mode: "none" | "pan" | "zoom-y" | "zoom-x" | "box";
		pointerId: number;
		startX: number;
		startY: number;
		curX: number;
		curY: number;
		startVp: CanvasViewportState;
		startVisFirstTs: number;
		startVisLastTs: number;
		startYMin: number;
		startYMax: number;
		moved: boolean;
	}>({
		mode: "none",
		pointerId: -1,
		startX: 0,
		startY: 0,
		curX: 0,
		curY: 0,
		startVp: DEFAULT_CANVAS_VIEWPORT,
		startVisFirstTs: 0,
		startVisLastTs: 1_000,
		startYMin: 0,
		startYMax: 1,
		moved: false,
	});
	const touchPinchRef = useRef<{
		dist: number;
		anchorTs: number;
		startVisFirstTs: number;
		startVisLastTs: number;
	} | null>(null);
	const [viewportUi, setViewportUi] = useState<{
		yAuto: boolean;
		isZoomed: boolean;
	}>({ yAuto: false, isZoomed: false });
	const [cursorClass, setCursorClass] = useState<string>("cursor-crosshair");

	const syncViewportUi = () => {
		const vp = viewportRef.current;
		const nextAuto = vp.yAuto;
		const nextZoomed = isViewportZoomed(vp);
		setViewportUi((prev) =>
			prev.yAuto === nextAuto && prev.isZoomed === nextZoomed
				? prev
				: { yAuto: nextAuto, isZoomed: nextZoomed },
		);
	};

	const resetViewport = () => {
		viewportRef.current = DEFAULT_CANVAS_VIEWPORT;
		dragRef.current.mode = "none";
		dragRef.current.moved = false;
		syncViewportUi();
	};

	const toggleYAuto = () => {
		const cur = viewportRef.current;
		if (cur.yAuto) {
			viewportRef.current = {
				...cur,
				yAuto: false,
				yMin: 0,
				yMax: 1,
			};
		} else {
			viewportRef.current = {
				...cur,
				yAuto: true,
			};
		}
		syncViewportUi();
	};

	const zoomXByButton = (scaleFactor: number) => {
		const layout = layoutRef.current;
		if (!layout) return;
		const nextX = zoomXAround({
			dataFirstTs: layout.dataFirstTs,
			dataLastTs: layout.dataLastTs,
			visFirstTs: layout.visFirstTs,
			visLastTs: layout.visLastTs,
			anchorTs: layout.visLastTs,
			scaleFactor,
		});
		viewportRef.current = { ...viewportRef.current, ...nextX };
		syncViewportUi();
	};
	const [hoverInfo, setHoverInfo] = useState<{
		x: number;
		y: number;
		anchorBottom?: boolean;
		tsMs: number;
		primaryPct: number;
		secondaryPct: number;
		positionSummary?: string | null;
		trackingPnlUsd?: number | null;
		feesComplete?: boolean;
		multiRows?: ReadonlyArray<{
			id: string;
			label: string;
			color: string;
			pct: number;
			badge?: string | null | undefined;
			badgeTone?: "emerald" | "rose" | "slate" | undefined;
		}>;
	} | null>(null);

	pointsRef.current = points;
	printsRef.current = tradePrints;
	showTradePrintsRef.current = showTradePrints;
	outcomesRef.current = outcomes;
	overlayRef.current = algoOverlay;
	multiSeriesRef.current = multiSeries;
	isAccountTraceRef.current = isAccountTrace;
	isLoadingRef.current = isLoading;
	targetMidRef.current = Math.min(1, Math.max(0, liveMid));

	const hasPnlSubpaneLayout = Boolean(
		(!multiSeries || multiSeries.length === 0) &&
			(isAccountTrace ||
				(algoOverlay?.showPnlSubpane !== false &&
					algoOverlay?.computeTrackingPnl &&
					algoOverlay.positionTimeline &&
					algoOverlay.positionTimeline.length > 0)),
	);

	// Count fills earlier than the visible series window for the clickable "switch to ALL" pill.
	const earlierFillsCount = (() => {
		if (
			timeframe === "ALL" ||
			!algoOverlay ||
			(multiSeries && multiSeries.length > 0) ||
			algoOverlay.markers.length === 0 ||
			points.length === 0
		) {
			return 0;
		}
		let firstTs = Number.POSITIVE_INFINITY;
		for (const pt of points) {
			if (pt.tsMs < firstTs) firstTs = pt.tsMs;
		}
		let count = 0;
		for (const m of algoOverlay.markers) {
			if (m.tsMs < firstTs) count += 1;
		}
		return count;
	})();

	// Resolve venue CSS token only when `venueTheme` changes (never inside RAF).
	useEffect(() => {
		const fallback = DEFAULT_VENUE_COLORS[venueTheme];
		const canvas = canvasRef.current;
		if (!canvas || typeof window === "undefined") {
			themeColorRef.current = fallback;
			return;
		}
		const varName =
			venueTheme === "kalshi" ? "--venue-kalshi" : "--venue-polymarket";
		const raw = window.getComputedStyle(canvas).getPropertyValue(varName);
		themeColorRef.current = parseHslTriplet(raw) ?? fallback;
	}, [venueTheme]);

	// Snap spring state immediately when switching markets so the dot never slides across games.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset visual state strictly on marketKey change
	useEffect(() => {
		displayMidRef.current = targetMidRef.current;
		midVelocityRef.current = 0;
		hoverXRef.current = null;
		renderedSpanRef.current = null;
		setHoverInfo(null);
	}, [marketKey]);

	// Reset dynamic X/Y zoom & pan cleanly whenever the market or timeframe changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset viewport strictly on marketKey/timeframe change
	useEffect(() => {
		viewportRef.current = DEFAULT_CANVAS_VIEWPORT;
		dragRef.current.mode = "none";
		dragRef.current.moved = false;
		axisHoverRef.current = "none";
		setViewportUi({ yAuto: false, isZoomed: false });
		setCursorClass("cursor-crosshair");
	}, [marketKey, timeframe]);

	// Non-passive wheel (Ctrl/Cmd+wheel X-zoom, Alt+wheel Y-zoom) and 2-finger pinch X-zoom.
	// Normal vertical page scrolling and 1-finger mobile scrolling are NEVER hijacked.
	// biome-ignore lint/correctness/useExhaustiveDependencies: listener reads mutable refs only
	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;

		const handleWheel = (e: WheelEvent) => {
			const layout = layoutRef.current;
			if (!layout) return;
			const rect = canvas.getBoundingClientRect();
			const x = e.clientX - rect.left;
			const y = e.clientY - rect.top;
			const zone = hitTestZone(x, y);
			const wantYZoom =
				(e.altKey && !e.ctrlKey && !e.metaKey) ||
				(zone === "y" && !e.ctrlKey && !e.metaKey);
			const wantXZoom =
				e.ctrlKey ||
				e.metaKey ||
				(zone === "x" && !e.altKey && Math.abs(e.deltaY) >= Math.abs(e.deltaX));
			if (!wantYZoom && !wantXZoom) return;
			e.preventDefault();
			const scaleFactor = Math.exp(e.deltaY * 0.006);
			const vp = viewportRef.current;
			if (wantYZoom) {
				const yFrac = Math.min(
					1,
					Math.max(0, (y - layout.padTop) / Math.max(1, layout.plotH)),
				);
				const anchorProb =
					layout.visYMax - yFrac * (layout.visYMax - layout.visYMin);
				const nextY = zoomYAround({
					yMin: layout.visYMin,
					yMax: layout.visYMax,
					anchorProb,
					scaleFactor,
				});
				viewportRef.current = { ...vp, ...nextY };
			} else {
				const xSpanPx = Math.max(
					1,
					layout.isMultiMode ? layout.plotW : layout.histW,
				);
				const xFrac = Math.min(1, Math.max(0, (x - layout.padLeft) / xSpanPx));
				const anchorTs =
					layout.visFirstTs + xFrac * (layout.visLastTs - layout.visFirstTs);
				const nextX = zoomXAround({
					dataFirstTs: layout.dataFirstTs,
					dataLastTs: layout.dataLastTs,
					visFirstTs: layout.visFirstTs,
					visLastTs: layout.visLastTs,
					anchorTs,
					scaleFactor,
				});
				viewportRef.current = { ...vp, ...nextX };
			}
			syncViewportUi();
		};

		const touchDistance = (t0: Touch, t1: Touch) =>
			Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);

		const handleTouchStart = (e: TouchEvent) => {
			if (e.touches.length !== 2) {
				touchPinchRef.current = null;
				return;
			}
			const layout = layoutRef.current;
			const t0 = e.touches[0];
			const t1 = e.touches[1];
			if (!layout || !t0 || !t1) return;
			const rect = canvas.getBoundingClientRect();
			const midX = (t0.clientX + t1.clientX) / 2 - rect.left;
			const xSpanPx = Math.max(
				1,
				layout.isMultiMode ? layout.plotW : layout.histW,
			);
			const xFrac = Math.min(1, Math.max(0, (midX - layout.padLeft) / xSpanPx));
			touchPinchRef.current = {
				dist: Math.max(10, touchDistance(t0, t1)),
				anchorTs:
					layout.visFirstTs + xFrac * (layout.visLastTs - layout.visFirstTs),
				startVisFirstTs: layout.visFirstTs,
				startVisLastTs: layout.visLastTs,
			};
		};

		const handleTouchMove = (e: TouchEvent) => {
			if (e.touches.length !== 2 || !touchPinchRef.current) return;
			const layout = layoutRef.current;
			const t0 = e.touches[0];
			const t1 = e.touches[1];
			if (!layout || !t0 || !t1) return;
			e.preventDefault();
			const pinch = touchPinchRef.current;
			const dist = Math.max(10, touchDistance(t0, t1));
			const scaleFactor = pinch.dist / dist;
			const nextX = zoomXAround({
				dataFirstTs: layout.dataFirstTs,
				dataLastTs: layout.dataLastTs,
				visFirstTs: pinch.startVisFirstTs,
				visLastTs: pinch.startVisLastTs,
				anchorTs: pinch.anchorTs,
				scaleFactor,
			});
			viewportRef.current = { ...viewportRef.current, ...nextX };
			syncViewportUi();
		};

		const handleTouchEnd = () => {
			touchPinchRef.current = null;
		};

		canvas.addEventListener("wheel", handleWheel, { passive: false });
		canvas.addEventListener("touchstart", handleTouchStart, { passive: true });
		canvas.addEventListener("touchmove", handleTouchMove, { passive: false });
		canvas.addEventListener("touchend", handleTouchEnd, { passive: true });
		canvas.addEventListener("touchcancel", handleTouchEnd, { passive: true });
		return () => {
			canvas.removeEventListener("wheel", handleWheel);
			canvas.removeEventListener("touchstart", handleTouchStart);
			canvas.removeEventListener("touchmove", handleTouchMove);
			canvas.removeEventListener("touchend", handleTouchEnd);
			canvas.removeEventListener("touchcancel", handleTouchEnd);
		};
	}, []);

	useEffect(() => {
		const container = containerRef.current;
		const canvas = canvasRef.current;
		if (!container || !canvas) return;

		const updateSize = () => {
			const rect = container.getBoundingClientRect();
			const width = Math.max(240, Math.floor(rect.width));
			const height = Math.max(180, Math.floor(rect.height));
			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			sizeRef.current = { width, height };
			canvas.width = Math.floor(width * dpr);
			canvas.height = Math.floor(height * dpr);
			canvas.style.width = `${width}px`;
			canvas.style.height = `${height}px`;
		};

		updateSize();
		const ro = new ResizeObserver(updateSize);
		ro.observe(container);
		return () => ro.disconnect();
	}, []);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;

		const prefersReduced =
			typeof window !== "undefined" &&
			window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

		let rafId = 0;
		let isInViewport = true;
		let lastFrameMs = performance.now();

		const isActive = () =>
			isInViewport &&
			(typeof document === "undefined" ||
				document.visibilityState !== "hidden");

		const stopRaf = () => {
			if (rafId !== 0) {
				cancelAnimationFrame(rafId);
				rafId = 0;
			}
		};

		const scheduleRaf = () => {
			if (rafId === 0 && isActive()) {
				lastFrameMs = performance.now();
				rafId = requestAnimationFrame(render);
			}
		};

		const render = (nowPerfMs: number) => {
			const dt = Math.min(
				0.05,
				Math.max(0.001, (nowPerfMs - lastFrameMs) / 1000),
			);
			lastFrameMs = nowPerfMs;

			// Spring-ease the leading live head for fluid Polymarket-like motion.
			const target = targetMidRef.current;
			if (prefersReduced) {
				displayMidRef.current = target;
				midVelocityRef.current = 0;
			} else {
				const stiffness = 120;
				const damping = 18;
				const accel =
					stiffness * (target - displayMidRef.current) -
					damping * midVelocityRef.current;
				midVelocityRef.current += accel * dt;
				displayMidRef.current += midVelocityRef.current * dt;
				if (
					Math.abs(target - displayMidRef.current) < 0.0002 &&
					Math.abs(midVelocityRef.current) < 0.001
				) {
					displayMidRef.current = target;
					midVelocityRef.current = 0;
				}
			}

			const { width, height } = sizeRef.current;
			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			ctx.save();
			ctx.scale(dpr, dpr);

			// Clear to borderless `#0b0e14`.
			ctx.fillStyle = BG_HEX;
			ctx.fillRect(0, 0, width, height);

			const compact = width < 480;
			const accountTraceMode = isAccountTraceRef.current;
			const loadingNow = isLoadingRef.current;
			const activeMulti = multiSeriesRef.current;
			const isMultiMode = Boolean(activeMulti && activeMulti.length > 0);
			const overlay = isMultiMode ? null : overlayRef.current;
			const timeline =
				!isMultiMode && overlay?.showPnlSubpane !== false
					? (overlay?.positionTimeline ?? [])
					: [];
			const computePnl = overlay?.computeTrackingPnl;
			const hasPnlData = timeline.length > 0 && Boolean(computePnl);
			const reservePnlSubpane =
				!isMultiMode && (accountTraceMode || hasPnlData);
			const pnlSubpaneH = reservePnlSubpane
				? compact
					? 44
					: accountTraceMode
						? 52
						: 48
				: 0;
			const pnlGap = reservePnlSubpane ? 10 : 0;
			const hasAlgoLines = Boolean(overlay && overlay.lines.length > 0);
			const hasFutureOverlay =
				hasAlgoLines ||
				Boolean(overlay?.zones.some((z) => z.scope === "future"));
			const hasFutureRegion = Boolean(
				!compact && !isMultiMode && hasFutureOverlay,
			);
			const padLeft = 10;
			const padRight = getPadRight(
				width,
				hasFutureOverlay,
				isMultiMode,
				accountTraceMode,
			);
			const padTop = 30;
			const padBottom = 26;
			const plotW = Math.max(40, width - padLeft - padRight);
			const plotH = Math.max(
				40,
				height - padTop - padBottom - pnlSubpaneH - pnlGap,
			);
			plotBottomRef.current = padTop + plotH;
			const histW = hasFutureRegion
				? accountTraceMode
					? Math.max(80, plotW - getAccountTraceFutureWidth(plotW))
					: plotW * 0.78
				: plotW;
			const nowX = padLeft + histW;
			const rightEdgeX = padLeft + plotW;
			const futureW = rightEdgeX - nowX;
			const ticksInsidePlot = !compact && hasFutureOverlay;

			// Polymarket-style multi-line event chart branch
			if (isMultiMode && activeMulti) {
				const nowWallMs = Date.now();
				let dataFirstTs = nowWallMs - 3_600_000;
				let dataLastTs = nowWallMs;
				let foundAny = false;
				for (const s of activeMulti) {
					for (const pt of s.points) {
						if (!foundAny) {
							dataFirstTs = pt.tsMs;
							dataLastTs = pt.tsMs;
							foundAny = true;
						} else {
							if (pt.tsMs < dataFirstTs) dataFirstTs = pt.tsMs;
							if (pt.tsMs > dataLastTs) dataLastTs = pt.tsMs;
						}
					}
				}
				dataLastTs = Math.max(
					dataFirstTs + 1_000,
					foundAny ? Math.max(dataLastTs, nowWallMs) : nowWallMs,
				);
				const vp = viewportRef.current;
				const { visFirstTs, visLastTs } = resolveVisibleXRange(
					vp,
					dataFirstTs,
					dataLastTs,
				);
				const visSpanMs = Math.max(1_000, visLastTs - visFirstTs);
				let visYMin = vp.yMin;
				let visYMax = vp.yMax;
				if (vp.yAuto) {
					const vals: number[] = [];
					for (const s of activeMulti) {
						for (const pt of s.points) {
							if (pt.tsMs >= visFirstTs && pt.tsMs <= visLastTs) {
								vals.push(pt.mid);
							}
						}
						if (visLastTs >= dataLastTs - 2_000) vals.push(s.liveMid);
					}
					const fit = computeAutoFitYDomain(vals);
					visYMin = fit.yMin;
					visYMax = fit.yMax;
				}
				const visYSpan = Math.max(0.01, visYMax - visYMin);
				const yForProb = (p: number) =>
					padTop + ((visYMax - p) / visYSpan) * plotH;
				const xForTs = (tsMs: number) =>
					padLeft + ((tsMs - visFirstTs) / visSpanMs) * plotW;

				renderedSpanRef.current = { firstTs: visFirstTs, lastTs: visLastTs };
				layoutRef.current = {
					padLeft,
					padTop,
					padBottom,
					plotW,
					plotH,
					histW: plotW,
					nowX: rightEdgeX,
					rightEdgeX,
					width,
					height,
					ticksInsidePlot: true,
					isMultiMode: true,
					dataFirstTs,
					dataLastTs,
					visFirstTs,
					visLastTs,
					visYMin,
					visYMax,
				};

				// Subtle interactive axis hover rail highlights
				if (axisHoverRef.current === "y" || dragRef.current.mode === "zoom-y") {
					ctx.fillStyle = "rgba(56, 189, 248, 0.10)";
					ctx.fillRect(rightEdgeX - 38, padTop, 38, plotH);
					ctx.fillStyle = "rgba(56, 189, 248, 0.55)";
					ctx.fillRect(rightEdgeX - 38, padTop, 1, plotH);
				} else if (
					axisHoverRef.current === "x" ||
					dragRef.current.mode === "zoom-x"
				) {
					ctx.fillStyle = "rgba(56, 189, 248, 0.10)";
					ctx.fillRect(padLeft, height - padBottom, plotW, padBottom);
					ctx.fillStyle = "rgba(56, 189, 248, 0.55)";
					ctx.fillRect(padLeft, height - padBottom, plotW, 1);
				}

				// Horizontal dashed grid + dynamic % ticks (inside right plot edge so right margin belongs strictly to series labels)
				ctx.font =
					"500 10px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				ctx.textBaseline = "middle";
				ctx.textAlign = "right";
				for (const pct of computeNicePercentTicks(
					visYMin,
					visYMax,
					compact ? 5 : 6,
				)) {
					const y = yForProb(pct / 100);
					if (y < padTop - 1 || y > padTop + plotH + 1) continue;
					ctx.beginPath();
					ctx.setLineDash([2, 4]);
					ctx.strokeStyle = GRID_COLOR;
					ctx.lineWidth = 1;
					ctx.moveTo(padLeft, y);
					ctx.lineTo(rightEdgeX, y);
					ctx.stroke();
					ctx.setLineDash([]);
					ctx.fillStyle = Y_LABEL_COLOR;
					ctx.fillText(
						formatPercentTick(pct),
						rightEdgeX - 4,
						y < padTop + 10 ? y + 7 : y - 7,
					);
				}

				// X-axis ticks
				ctx.fillStyle = LABEL_COLOR;
				ctx.textAlign = "center";
				ctx.textBaseline = "top";
				ctx.font =
					"500 10px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				const tickCount = compact ? 3 : 4;
				for (let i = 1; i <= tickCount; i++) {
					const frac = i / (tickCount + 1);
					const ts = visFirstTs + visSpanMs * frac;
					const x = padLeft + plotW * frac;
					ctx.fillText(
						formatAxisTime(ts, visSpanMs),
						x,
						height - padBottom + 8,
					);
				}

				// Draw each sibling series line + endpoint dot inside plot clip
				const rightLabels: Array<{
					s: CanvasMultiSeries;
					y: number;
					labelY: number;
				}> = [];
				if (loadingNow && !foundAny) {
					ctx.fillStyle = "rgba(148, 163, 184, 0.65)";
					ctx.font =
						"500 11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
					ctx.textAlign = "center";
					ctx.textBaseline = "middle";
					ctx.fillText(
						"Loading stream…",
						padLeft + plotW / 2,
						padTop + plotH / 2,
					);
				} else {
					ctx.save();
					ctx.beginPath();
					ctx.rect(padLeft, padTop, plotW, plotH);
					ctx.clip();
					for (const s of activeMulti) {
						const clampedLive = Math.min(1, Math.max(0, s.liveMid));
						const pts: CanvasProbabilityPoint[] =
							s.points.length > 0
								? (() => {
										const last = s.points[
											s.points.length - 1
										] as CanvasProbabilityPoint;
										if (nowWallMs - last.tsMs <= 2_000) {
											return [
												...s.points.slice(0, -1),
												{
													tsMs: Math.max(last.tsMs, nowWallMs),
													mid: clampedLive,
												},
											];
										}
										return [...s.points, { tsMs: nowWallMs, mid: clampedLive }];
									})()
								: [
										{ tsMs: dataFirstTs, mid: clampedLive },
										{ tsMs: dataLastTs, mid: clampedLive },
									];

						ctx.beginPath();
						ctx.strokeStyle = s.color;
						ctx.lineWidth = s.badge ? 2.4 : 1.75;
						ctx.globalAlpha = s.badge ? 0.96 : 0.78;
						ctx.lineJoin = "round";
						ctx.lineCap = "round";
						pts.forEach((pt, idx) => {
							const x = xForTs(pt.tsMs);
							const y = yForProb(pt.mid);
							if (idx === 0) ctx.moveTo(x, y);
							else ctx.lineTo(x, y);
						});
						ctx.stroke();
						ctx.globalAlpha = 1;

						if (visLastTs >= dataLastTs - 2_000) {
							const endY = yForProb(clampedLive);
							ctx.beginPath();
							ctx.arc(rightEdgeX, endY, s.badge ? 4.2 : 3.2, 0, Math.PI * 2);
							ctx.fillStyle = s.color;
							ctx.fill();
							ctx.strokeStyle = BG_HEX;
							ctx.lineWidth = 1.2;
							ctx.stroke();
						}
						const labelAnchorProb =
							visLastTs >= dataLastTs - 2_000
								? clampedLive
								: interpolateMidAtTs(pts, visLastTs, clampedLive);
						const endY = yForProb(labelAnchorProb);
						rightLabels.push({
							s,
							y: Math.max(padTop + 6, Math.min(padTop + plotH - 6, endY)),
							labelY: endY,
						});
					}
					ctx.restore();
				}

				// De-overlapped right-edge series labels with subtle leader lines when fanned out
				const multiMinGap = compact ? 13 : 15;
				deoverlapRightLabels(
					rightLabels,
					padTop + 6,
					padTop + plotH - 6,
					multiMinGap,
				);
				ctx.textAlign = "left";
				ctx.textBaseline = "middle";
				ctx.font = compact
					? "600 9px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
					: "600 9.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				for (const item of rightLabels) {
					if (Math.abs(item.labelY - item.y) > 3) {
						ctx.beginPath();
						ctx.strokeStyle = item.s.color;
						ctx.globalAlpha = 0.45;
						ctx.lineWidth = 0.9;
						ctx.moveTo(rightEdgeX + 2, item.y);
						ctx.lineTo(rightEdgeX + 7, item.labelY);
						ctx.stroke();
						ctx.globalAlpha = 1;
					}
					ctx.fillStyle = item.s.color;
					const pct = Math.round(
						Math.min(1, Math.max(0, item.s.liveMid)) * 100,
					);
					const tag = `${shortOverlayLabel(item.s.label, compact ? 5 : 8)} ${pct}%`;
					ctx.fillText(tag, rightEdgeX + 8, item.labelY);
				}

				// Box zoom selection overlay
				if (dragRef.current.mode === "box" && dragRef.current.moved) {
					const bx0 = Math.max(
						padLeft,
						Math.min(
							rightEdgeX,
							Math.min(dragRef.current.startX, dragRef.current.curX),
						),
					);
					const bx1 = Math.max(
						padLeft,
						Math.min(
							rightEdgeX,
							Math.max(dragRef.current.startX, dragRef.current.curX),
						),
					);
					const by0 = Math.max(
						padTop,
						Math.min(
							padTop + plotH,
							Math.min(dragRef.current.startY, dragRef.current.curY),
						),
					);
					const by1 = Math.max(
						padTop,
						Math.min(
							padTop + plotH,
							Math.max(dragRef.current.startY, dragRef.current.curY),
						),
					);
					ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
					ctx.fillRect(bx0, by0, bx1 - bx0, by1 - by0);
					ctx.setLineDash([4, 3]);
					ctx.strokeStyle = "rgba(56, 189, 248, 0.78)";
					ctx.lineWidth = 1;
					ctx.strokeRect(bx0, by0, bx1 - bx0, by1 - by0);
					ctx.setLineDash([]);
				}

				// Crosshair
				if (hoverXRef.current !== null && dragRef.current.mode === "none") {
					const hx = Math.min(rightEdgeX, Math.max(padLeft, hoverXRef.current));
					ctx.beginPath();
					ctx.setLineDash([3, 3]);
					ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
					ctx.lineWidth = 1;
					ctx.moveTo(hx, padTop);
					ctx.lineTo(hx, padTop + plotH);
					ctx.stroke();
					ctx.setLineDash([]);
				}

				ctx.restore();
				rafId = 0;
				if (isActive()) rafId = requestAnimationFrame(render);
				return;
			}

			// Single-line data & viewport domain resolution (before grid & curves)
			const rawPoints = pointsRef.current;
			const nowWallMs = Date.now();
			const headMid = Math.min(1, Math.max(0, displayMidRef.current));
			const effectivePoints: CanvasProbabilityPoint[] =
				rawPoints.length > 0
					? (() => {
							const last = rawPoints[
								rawPoints.length - 1
							] as CanvasProbabilityPoint;
							if (nowWallMs - last.tsMs <= 2_000) {
								return [
									...rawPoints.slice(0, -1),
									{ tsMs: Math.max(last.tsMs, nowWallMs), mid: headMid },
								];
							}
							return [...rawPoints, { tsMs: nowWallMs, mid: headMid }];
						})()
					: [{ tsMs: nowWallMs, mid: headMid }];

			const dataFirstTs = effectivePoints[0]?.tsMs ?? nowWallMs - 60_000;
			const dataLastTs = Math.max(
				dataFirstTs + 1_000,
				effectivePoints[effectivePoints.length - 1]?.tsMs ?? nowWallMs,
			);
			const vp = viewportRef.current;
			const { visFirstTs, visLastTs } = resolveVisibleXRange(
				vp,
				dataFirstTs,
				dataLastTs,
			);
			const visSpanMs = Math.max(1_000, visLastTs - visFirstTs);
			const isAtLiveTail = visLastTs >= dataLastTs - 2_000;

			let visYMin = vp.yMin;
			let visYMax = vp.yMax;
			if (vp.yAuto) {
				const vals: number[] = [];
				for (const pt of effectivePoints) {
					if (pt.tsMs >= visFirstTs && pt.tsMs <= visLastTs) {
						vals.push(pt.mid);
					}
				}
				if (overlay) {
					for (const line of overlay.lines) {
						vals.push(line.chartProbA);
					}
					const activeStep = overlay.findActiveStep
						? overlay.findActiveStep(overlay.positionTimeline, visLastTs)
						: (timeline[timeline.length - 1] ?? null);
					if (activeStep && activeStep.preferredDirection !== "flat") {
						const ae = overlay.computeNetEntryProbA
							? overlay.computeNetEntryProbA(activeStep)
							: null;
						if (ae !== null && Number.isFinite(ae) && ae >= 0 && ae <= 1) {
							vals.push(ae);
						}
						if (
							activeStep.breakevenProbA !== null &&
							Number.isFinite(activeStep.breakevenProbA) &&
							activeStep.breakevenProbA >= 0 &&
							activeStep.breakevenProbA <= 1
						) {
							vals.push(activeStep.breakevenProbA);
						}
					}
				}
				const fit = computeAutoFitYDomain(vals);
				visYMin = fit.yMin;
				visYMax = fit.yMax;
			}
			const visYSpan = Math.max(0.01, visYMax - visYMin);
			const yForProb = (p: number) =>
				padTop + ((visYMax - p) / visYSpan) * plotH;
			const xForTs = (tsMs: number) =>
				padLeft + ((tsMs - visFirstTs) / visSpanMs) * histW;

			renderedSpanRef.current = { firstTs: visFirstTs, lastTs: visLastTs };
			layoutRef.current = {
				padLeft,
				padTop,
				padBottom,
				plotW,
				plotH,
				histW,
				nowX,
				rightEdgeX,
				width,
				height,
				ticksInsidePlot,
				isMultiMode: false,
				dataFirstTs,
				dataLastTs,
				visFirstTs,
				visLastTs,
				visYMin,
				visYMax,
			};

			const firstTs = visFirstTs;
			const lastTs = visLastTs;
			const spanMs = visSpanMs;

			// Subtle interactive axis hover rail highlights
			if (axisHoverRef.current === "y" || dragRef.current.mode === "zoom-y") {
				const rx = ticksInsidePlot ? rightEdgeX - 42 : width - 44;
				ctx.fillStyle = "rgba(56, 189, 248, 0.10)";
				ctx.fillRect(rx, padTop, ticksInsidePlot ? 42 : 44, plotH);
				ctx.fillStyle = "rgba(56, 189, 248, 0.55)";
				ctx.fillRect(rx, padTop, 1, plotH);
			} else if (
				axisHoverRef.current === "x" ||
				dragRef.current.mode === "zoom-x"
			) {
				ctx.fillStyle = "rgba(56, 189, 248, 0.10)";
				ctx.fillRect(padLeft, height - padBottom, histW, padBottom);
				ctx.fillStyle = "rgba(56, 189, 248, 0.55)";
				ctx.fillRect(padLeft, height - padBottom, histW, 1);
			}

			// Future standing/target lane backdrop
			if (hasFutureRegion) {
				ctx.fillStyle = "rgba(15, 23, 42, 0.45)";
				ctx.fillRect(nowX, padTop, futureW, plotH);
			}

			// Full-width and future algo contract zones (drawn behind curves)
			if (overlay && overlay.zones.length > 0) {
				const placedZoneLabels: Array<{ scope: "full" | "future"; y: number }> =
					[];
				for (const zone of overlay.zones) {
					if (zone.scope === "future" && !hasFutureRegion) continue;
					const safeMin = Number.isFinite(zone.minProbA)
						? Math.min(1, Math.max(0, zone.minProbA))
						: 0;
					const safeMax = Number.isFinite(zone.maxProbA)
						? Math.min(1, Math.max(0, zone.maxProbA))
						: 0;
					const yTop = yForProb(Math.max(safeMin, safeMax));
					const yBot = yForProb(Math.min(safeMin, safeMax));
					const zH = Math.max(2, yBot - yTop);
					const zX = zone.scope === "future" ? nowX : padLeft;
					const zW = zone.scope === "future" ? futureW : plotW;
					ctx.fillStyle =
						ALGO_ZONE_FILL[zone.kind] ?? "rgba(148, 163, 184, 0.08)";
					ctx.fillRect(zX, yTop, zW, zH);
					if (zone.scope === "future") {
						ctx.strokeStyle =
							zone.tone === "emerald"
								? "rgba(34, 197, 94, 0.40)"
								: zone.tone === "rose"
									? "rgba(244, 63, 94, 0.40)"
									: "rgba(148, 163, 184, 0.25)";
						ctx.lineWidth = 1;
						ctx.strokeRect(zX, yTop, zW, zH);
					}
					if (zone.label && zH >= 14 && !compact) {
						const labelX = zone.scope === "future" ? nowX + 6 : padLeft + 8;
						let labelY =
							zone.kind === "adverse_risk" && zH >= 28
								? yBot - 8
								: yTop + Math.min(11, zH / 2);
						let tries = 0;
						while (
							tries < 6 &&
							placedZoneLabels.some(
								(p) => p.scope === zone.scope && Math.abs(p.y - labelY) < 13,
							)
						) {
							labelY = zone.kind === "adverse_risk" ? labelY - 13 : labelY + 13;
							tries += 1;
						}
						labelY = Math.max(
							padTop + 10,
							Math.min(padTop + plotH - 8, labelY),
						);
						if (
							!placedZoneLabels.some(
								(p) => p.scope === zone.scope && Math.abs(p.y - labelY) < 12,
							)
						) {
							placedZoneLabels.push({ scope: zone.scope, y: labelY });
							const text = shortOverlayLabel(
								zone.label,
								zone.scope === "future" ? 22 : 34,
							);
							ctx.font =
								"600 9px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
							ctx.textAlign = "left";
							ctx.textBaseline = "middle";
							if (zone.scope === "future") {
								const bgW = Math.min(
									futureW - 8,
									ctx.measureText(text).width + 8,
								);
								drawRoundedRect(ctx, labelX - 3, labelY - 6.5, bgW, 13, 3);
								ctx.fillStyle = "rgba(10, 13, 18, 0.84)";
								ctx.fill();
							}
							ctx.fillStyle =
								zone.tone === "emerald"
									? "#86efac"
									: zone.tone === "rose"
										? "#fda4af"
										: "#94a3b8";
							ctx.fillText(text, labelX, labelY);
						}
					}
				}
			}

			// Dashed horizontal dynamic % guides + right-aligned % ticks.
			ctx.font =
				"500 11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
			ctx.textBaseline = "middle";
			ctx.textAlign = "right";
			for (const pct of computeNicePercentTicks(
				visYMin,
				visYMax,
				compact ? 5 : 6,
			)) {
				const y = yForProb(pct / 100);
				if (y < padTop - 1 || y > padTop + plotH + 1) continue;
				ctx.beginPath();
				ctx.setLineDash([2, 4]);
				ctx.strokeStyle = GRID_COLOR;
				ctx.lineWidth = 1;
				ctx.moveTo(padLeft, y);
				ctx.lineTo(ticksInsidePlot ? rightEdgeX : width - 44, y);
				ctx.stroke();
				ctx.setLineDash([]);
				ctx.fillStyle = Y_LABEL_COLOR;
				const label = formatPercentTick(pct);
				if (ticksInsidePlot) {
					ctx.fillText(label, rightEdgeX - 4, y < padTop + 10 ? y + 7 : y - 7);
				} else {
					ctx.fillText(label, width - 6, y);
				}
			}

			// Bottom X-axis time ticks inside history window.
			ctx.fillStyle = LABEL_COLOR;
			ctx.textAlign = "center";
			ctx.textBaseline = "top";
			ctx.font =
				"500 10px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
			const tickCount = compact ? 3 : 4;
			for (let i = 1; i <= tickCount; i++) {
				const frac = i / (tickCount + 1);
				const ts = firstTs + spanMs * frac;
				const x = padLeft + histW * frac;
				ctx.fillText(formatAxisTime(ts, spanMs), x, height - padBottom + 8);
			}

			// NOW divider & OPEN ORDERS lane label
			if (hasFutureRegion) {
				ctx.beginPath();
				ctx.setLineDash([4, 4]);
				ctx.strokeStyle = "rgba(148, 163, 184, 0.42)";
				ctx.lineWidth = 1;
				ctx.moveTo(nowX, padTop);
				ctx.lineTo(nowX, padTop + plotH);
				ctx.stroke();
				ctx.setLineDash([]);

				drawRoundedRect(ctx, nowX - 18, height - padBottom + 5, 36, 15, 4);
				ctx.fillStyle = "rgba(56, 189, 248, 0.16)";
				ctx.fill();
				ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
				ctx.lineWidth = 1;
				ctx.stroke();
				ctx.fillStyle = "#7dd3fc";
				ctx.font =
					"700 9px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				ctx.textAlign = "center";
				ctx.textBaseline = "middle";
				ctx.fillText("NOW", nowX, height - padBottom + 12.5);

				ctx.fillStyle = "#64748b";
				ctx.font =
					"600 9px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				ctx.textBaseline = "top";
				if (accountTraceMode) {
					ctx.textAlign = "left";
					ctx.fillText("OPEN ORDERS", rightEdgeX + 8, height - padBottom + 8);
				} else {
					ctx.fillText(
						"OPEN ORDERS",
						nowX + futureW / 2,
						height - padBottom + 8,
					);
				}
			}

			// True stepped Avg Entry / Net BE timeseries + calm ribbon + quiet $0 P&L threshold.
			const latestActiveStep =
				hasPnlData && rawPoints.length >= 2
					? (timeline[timeline.length - 1] ?? null)
					: null;
			const hasActivePosition = Boolean(
				latestActiveStep && latestActiveStep.preferredDirection !== "flat",
			);
			let topBadge: {
				text: string;
				x: number;
				y: number;
				color: string;
				font: string;
				bw: number;
				bh: number;
			} | null = null;
			let secondaryBadge: {
				text: string;
				x: number;
				y: number;
				color: string;
				font: string;
				bw: number;
				bh: number;
			} | null = null;
			let mobileOrderPills: Array<{
				line: LiveProbabilityAlgoLine;
				y: number;
				labelY: number;
				edgeDir: "above" | "below" | null;
			}> = [];
			const interpMidAt = (ts: number): number => {
				const firstPt = effectivePoints[0] as CanvasProbabilityPoint;
				if (ts <= firstPt.tsMs) return firstPt.mid;
				for (let j = 1; j < effectivePoints.length; j++) {
					const prev = effectivePoints[j - 1] as CanvasProbabilityPoint;
					const curr = effectivePoints[j] as CanvasProbabilityPoint;
					if (ts <= curr.tsMs) {
						const dt = curr.tsMs - prev.tsMs;
						if (dt <= 0) return curr.mid;
						return prev.mid + ((ts - prev.tsMs) / dt) * (curr.mid - prev.mid);
					}
				}
				return (
					effectivePoints[effectivePoints.length - 1] as CanvasProbabilityPoint
				).mid;
			};

			// Clip plot drawings (ribbons, curves, fills, in-plot standing order lines) strictly inside [padLeft, padTop, histW, plotH].
			ctx.save();
			ctx.beginPath();
			ctx.rect(padLeft, padTop, histW, plotH);
			ctx.clip();

			if (hasPnlData && rawPoints.length >= 2 && timeline.length > 0) {
				let prevInRangePrimaryY: number | null = null;
				for (let i = 0; i < timeline.length; i++) {
					const step = timeline[i];
					const nextTs = timeline[i + 1]?.tsMs ?? dataLastTs;
					if (!step || step.preferredDirection === "flat") {
						prevInRangePrimaryY = null;
						continue;
					}
					const t0 = Math.max(firstTs, step.tsMs);
					const t1 = Math.min(lastTs, nextTs);
					if (t1 <= t0) continue;
					const x0 = xForTs(t0);
					const x1 = xForTs(t1);
					const segW = x1 - x0;
					if (segW < 0.5) continue;

					const rawBe = step.breakevenProbA;
					const isLockedProfit =
						step.preferredDirection === "locked_profit" ||
						(rawBe !== null &&
							Number.isFinite(rawBe) &&
							((step.preferredDirection === "up" && rawBe < 0) ||
								(step.preferredDirection === "down" && rawBe > 1)));
					const isLockedLoss =
						step.preferredDirection === "locked_loss" ||
						(rawBe !== null &&
							Number.isFinite(rawBe) &&
							((step.preferredDirection === "up" && rawBe > 1) ||
								(step.preferredDirection === "down" && rawBe < 0)));

					if (isLockedProfit || isLockedLoss) {
						ctx.fillStyle = isLockedProfit
							? "rgba(16, 185, 129, 0.09)"
							: "rgba(244, 63, 94, 0.09)";
						ctx.fillRect(x0, padTop, segW, plotH);
						prevInRangePrimaryY = null;
						if (i === timeline.length - 1 && computePnl) {
							const lockedVal = Math.min(
								step.pnlAtYesWinUsdc,
								step.pnlAtNoWinUsdc,
							);
							const text = `${isLockedProfit ? "LOCKED" : "MAX LOSS"} ${formatSignedUsdCompact(lockedVal)}`;
							const font = compact
								? "600 8.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
								: "600 9px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
							ctx.font = font;
							const bw = ctx.measureText(text).width + 10;
							const bh = 15;
							topBadge = {
								text,
								x: Math.max(padLeft + 4, Math.min(nowX - bw - 4, x0 + 6)),
								y: padTop + 13.5,
								color: isLockedProfit ? "#86efac" : "#fda4af",
								font,
								bw,
								bh,
							};
						}
						continue;
					}

					const inRangeBe =
						rawBe !== null && Number.isFinite(rawBe) && rawBe >= 0 && rawBe <= 1
							? rawBe
							: null;
					const avgEntry = overlay?.computeNetEntryProbA
						? overlay.computeNetEntryProbA(step)
						: null;
					const primaryProb = avgEntry !== null ? avgEntry : inRangeBe;
					if (primaryProb === null) {
						prevInRangePrimaryY = null;
						continue;
					}
					const hasSeparateBe =
						avgEntry !== null &&
						inRangeBe !== null &&
						Math.abs(avgEntry - inRangeBe) > 0.015;
					const yPrimary = yForProb(primaryProb);

					// Soft profit/loss ribbon strictly between Yes(t) and primaryProb, colored by exact Tracking P&L (>=0)
					// and split cleanly at both primaryProb and rawBe crossings (so P&L sign flips are pixel-exact).
					if (computePnl) {
						const samples: CanvasProbabilityPoint[] = [
							{ tsMs: t0, mid: interpMidAt(t0) },
						];
						for (const pt of effectivePoints) {
							if (pt.tsMs > t0 && pt.tsMs < t1) samples.push(pt);
						}
						samples.push({ tsMs: t1, mid: interpMidAt(t1) });

						const fillQuad = (
							xa: number,
							ya: number,
							xb: number,
							yb: number,
							profit: boolean,
						) => {
							ctx.beginPath();
							ctx.moveTo(xa, ya);
							ctx.lineTo(xb, yb);
							ctx.lineTo(xb, yPrimary);
							ctx.lineTo(xa, yPrimary);
							ctx.closePath();
							ctx.fillStyle = profit
								? "rgba(16, 185, 129, 0.14)"
								: "rgba(244, 63, 94, 0.16)";
							ctx.fill();
						};

						const splitThresholds: number[] = [primaryProb];
						if (hasSeparateBe && inRangeBe !== null) {
							splitThresholds.push(inRangeBe);
						}

						for (let j = 1; j < samples.length; j++) {
							const p0 = samples[j - 1] as CanvasProbabilityPoint;
							const p1 = samples[j] as CanvasProbabilityPoint;
							const fracs: number[] = [0, 1];
							const dm = p1.mid - p0.mid;
							if (Math.abs(dm) > 1e-9) {
								for (const thr of splitThresholds) {
									const f = (thr - p0.mid) / dm;
									if (f > 0.001 && f < 0.999) fracs.push(f);
								}
							}
							fracs.sort((a, b) => a - b);
							for (let k = 1; k < fracs.length; k++) {
								const fa = fracs[k - 1] as number;
								const fb = fracs[k] as number;
								if (fb - fa <= 1e-6) continue;
								const tA = p0.tsMs + fa * (p1.tsMs - p0.tsMs);
								const tB = p0.tsMs + fb * (p1.tsMs - p0.tsMs);
								const mA = p0.mid + fa * dm;
								const mB = p0.mid + fb * dm;
								fillQuad(
									xForTs(tA),
									yForProb(mA),
									xForTs(tB),
									yForProb(mB),
									computePnl(step, (mA + mB) / 2) >= 0,
								);
							}
						}
					}

					// Faint dashed vertical step connector on Avg Entry / BE changes.
					if (
						prevInRangePrimaryY !== null &&
						Math.abs(prevInRangePrimaryY - yPrimary) > 0.5
					) {
						ctx.beginPath();
						ctx.setLineDash([2, 2]);
						ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
						ctx.lineWidth = 1;
						ctx.moveTo(x0, prevInRangePrimaryY);
						ctx.lineTo(x0, yPrimary);
						ctx.stroke();
						ctx.setLineDash([]);
					}

					// Quiet dotted $0 P&L threshold when pair/realized profit shifts breakeven away from actual Avg Entry.
					if (hasSeparateBe && inRangeBe !== null) {
						const yBeLine = yForProb(inRangeBe);
						ctx.beginPath();
						ctx.setLineDash([2, 4]);
						ctx.strokeStyle = "rgba(148, 163, 184, 0.52)";
						ctx.lineWidth = 1;
						ctx.moveTo(x0, yBeLine);
						ctx.lineTo(x1, yBeLine);
						ctx.stroke();
						ctx.setLineDash([]);
					} else if (i === timeline.length - 1) {
						// Subtle directional halo only on simple unpaired positions.
						const profitAbove = step.preferredDirection === "up";
						const available = profitAbove
							? yPrimary - padTop
							: padTop + plotH - yPrimary;
						const haloH = Math.min(34, Math.max(0, available));
						if (haloH > 1) {
							const haloEndY = profitAbove
								? yPrimary - haloH
								: yPrimary + haloH;
							const hGrad = ctx.createLinearGradient(0, yPrimary, 0, haloEndY);
							hGrad.addColorStop(0, "rgba(16, 185, 129, 0.09)");
							hGrad.addColorStop(1, "rgba(16, 185, 129, 0.00)");
							ctx.fillStyle = hGrad;
							ctx.fillRect(x0, profitAbove ? haloEndY : yPrimary, segW, haloH);
						}
					}

					// Crisp horizontal stepped Avg Entry / BE line.
					ctx.beginPath();
					ctx.strokeStyle = "rgba(226, 232, 240, 0.82)";
					ctx.lineWidth = 1.4;
					ctx.moveTo(x0, yPrimary);
					ctx.lineTo(x1, yPrimary);
					ctx.stroke();
					prevInRangePrimaryY = yPrimary;

					if (i === timeline.length - 1) {
						if (computePnl && isAtLiveTail) {
							const yLive = yForProb(headMid);
							const livePnl = computePnl(step, headMid);
							ctx.beginPath();
							ctx.setLineDash([4, 3]);
							ctx.strokeStyle =
								livePnl >= 0
									? "rgba(134, 239, 172, 0.85)"
									: "rgba(253, 164, 175, 0.85)";
							ctx.lineWidth = 1.2;
							ctx.moveTo(x0, yPrimary);
							ctx.lineTo(nowX, yLive);
							ctx.stroke();
							ctx.setLineDash([]);
						}

						const dirArrow = step.preferredDirection === "up" ? "↑" : "↓";
						const text = `${shortOutcomeLabel(outcomesRef.current[0], 6)} ${avgEntry !== null ? "Avg" : "BE"} ${formatCentsCompact(primaryProb)} ${dirArrow}`;
						const font = compact
							? "600 8.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
							: "600 9px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
						ctx.font = font;
						const bw = ctx.measureText(text).width + 10;
						const bh = 14;
						const ly = Math.max(
							padTop + 10,
							Math.min(padTop + plotH - 10, yPrimary - 10),
						);
						const beX = Math.max(padLeft + 4, Math.min(nowX - bw - 4, x0 + 5));
						topBadge = {
							text,
							x: beX,
							y: ly,
							color: "#e2e8f0",
							font,
							bw,
							bh,
						};

						if (hasSeparateBe && inRangeBe !== null) {
							const sText = `$0 P&L ${formatCentsCompact(inRangeBe)}`;
							const sBw = ctx.measureText(sText).width + 10;
							const yBeLine = yForProb(inRangeBe);
							let sLy = Math.max(
								padTop + 10,
								Math.min(padTop + plotH - 10, yBeLine - 9),
							);
							if (Math.abs(sLy - ly) < 17) {
								const preferAbove = yBeLine <= yPrimary;
								const firstTry = Math.max(
									padTop + 10,
									Math.min(
										padTop + plotH - 10,
										preferAbove ? ly - 17 : ly + 17,
									),
								);
								sLy =
									Math.abs(firstTry - ly) >= 17
										? firstTry
										: Math.max(
												padTop + 10,
												Math.min(
													padTop + plotH - 10,
													preferAbove ? ly + 17 : ly - 17,
												),
											);
							}
							const sX = Math.max(
								padLeft + 4,
								Math.min(nowX - sBw - 4, x0 + 5),
							);
							secondaryBadge = {
								text: sText,
								x: sX,
								y: sLy,
								color: "#cbd5e1",
								font,
								bw: sBw,
								bh: 14,
							};
						}
					}
				}
			}

			// Draw curves only when >= 2 points exist; show calm loading text instead of a bogus flat line.
			const primaryColor = themeColorRef.current;
			const primaryStroke = hsl(primaryColor);
			const secondaryAlpha = hasPnlData ? 0.42 : 1;
			const showEmptyLoading = loadingNow && rawPoints.length < 2;
			if (showEmptyLoading) {
				ctx.fillStyle = "rgba(148, 163, 184, 0.65)";
				ctx.font =
					"500 11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				ctx.textAlign = "center";
				ctx.textBaseline = "middle";
				ctx.fillText(
					"Loading stream…",
					padLeft + histW / 2,
					padTop + plotH / 2,
				);
			} else if (effectivePoints.length >= 2) {
				// Subtle vertical venue-themed gradient fill under primary line.
				const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
				grad.addColorStop(0, hsla(primaryColor, 0.22));
				grad.addColorStop(0.7, hsla(primaryColor, 0.04));
				grad.addColorStop(1, hsla(primaryColor, 0.0));

				ctx.beginPath();
				effectivePoints.forEach((pt, idx) => {
					const x = xForTs(pt.tsMs);
					const y = yForProb(pt.mid);
					if (idx === 0) ctx.moveTo(x, y);
					else ctx.lineTo(x, y);
				});
				const tailX = xForTs(
					(
						effectivePoints[
							effectivePoints.length - 1
						] as CanvasProbabilityPoint
					).tsMs,
				);
				const headX = xForTs(
					(effectivePoints[0] as CanvasProbabilityPoint).tsMs,
				);
				ctx.lineTo(tailX, padTop + plotH);
				ctx.lineTo(headX, padTop + plotH);
				ctx.closePath();
				ctx.fillStyle = grad;
				ctx.fill();

				// Secondary mirrored line (`1 - mid`) kept subtly visible during open positions
				// so the complement stays readable without overpowering Yes Avg -> live Yes.
				ctx.beginPath();
				ctx.globalAlpha = hasActivePosition
					? 0.28
					: hasPnlData
						? secondaryAlpha
						: 1;
				ctx.strokeStyle = SECONDARY_HEX;
				ctx.lineWidth = hasActivePosition ? 1.2 : hasPnlData ? 1.3 : 1.6;
				ctx.lineJoin = "round";
				ctx.lineCap = "round";
				effectivePoints.forEach((pt, idx) => {
					const x = xForTs(pt.tsMs);
					const y = yForProb(1 - pt.mid);
					if (idx === 0) ctx.moveTo(x, y);
					else ctx.lineTo(x, y);
				});
				ctx.stroke();
				ctx.globalAlpha = 1;

				// Primary line (`mid`).
				ctx.beginPath();
				ctx.strokeStyle = primaryStroke;
				ctx.lineWidth = 2.4;
				ctx.lineJoin = "round";
				ctx.lineCap = "round";
				effectivePoints.forEach((pt, idx) => {
					const x = xForTs(pt.tsMs);
					const y = yForProb(pt.mid);
					if (idx === 0) ctx.moveTo(x, y);
					else ctx.lineTo(x, y);
				});
				ctx.stroke();
			} else {
				// Faint horizontal reference guides while warming first tick.
				ctx.beginPath();
				ctx.strokeStyle = SECONDARY_HEX;
				ctx.lineWidth = 1.5;
				ctx.moveTo(padLeft, yForProb(1 - headMid));
				ctx.lineTo(nowX, yForProb(1 - headMid));
				ctx.stroke();

				ctx.beginPath();
				ctx.strokeStyle = primaryStroke;
				ctx.lineWidth = 2.2;
				ctx.moveTo(padLeft, yForProb(headMid));
				ctx.lineTo(nowX, yForProb(headMid));
				ctx.stroke();
			}

			// End clip for primary plot rect before drawing right-edge pills & future lane bridges
			ctx.restore();

			// Horizontal algo-contract lines + de-overlapped right-edge pills (with ↑/↓ pins when Y-zoomed off-screen)
			if (overlay && overlay.lines.length > 0) {
				const pillItems: Array<{
					line: LiveProbabilityAlgoLine;
					y: number;
					labelY: number;
					edgeDir: "above" | "below" | null;
				}> = [];
				for (const line of overlay.lines) {
					const rawY = yForProb(Math.min(1, Math.max(0, line.chartProbA)));
					const edgeDir: "above" | "below" | null =
						rawY < padTop ? "above" : rawY > padTop + plotH ? "below" : null;
					const clampedY = Math.max(
						padTop + 8,
						Math.min(padTop + plotH - 8, rawY),
					);
					const xStart = line.extendsFuture && hasFutureRegion ? nowX : padLeft;
					const strokeColor = ALGO_TONE_HEX[line.tone];
					const isResting = line.kind === "resting_order";
					if (edgeDir === null) {
						ctx.save();
						ctx.beginPath();
						ctx.rect(padLeft, padTop, plotW, plotH);
						ctx.clip();
						ctx.beginPath();
						if (isResting) ctx.setLineDash([5, 3]);
						else if (line.style === "dashed") ctx.setLineDash([6, 4]);
						else if (line.style === "dotted") ctx.setLineDash([2, 3]);
						else ctx.setLineDash([]);
						ctx.strokeStyle = strokeColor;
						ctx.lineWidth = isResting
							? compact
								? 1.6
								: 2.0
							: line.kind === "desired_hedge_target" ||
									line.kind === "desired_sell"
								? 2.0
								: 1.4;
						ctx.moveTo(xStart, rawY);
						ctx.lineTo(rightEdgeX, rawY);
						ctx.stroke();
						ctx.setLineDash([]);
						if (isResting && !compact && hasFutureRegion) {
							ctx.beginPath();
							ctx.arc(nowX, rawY, 3, 0, Math.PI * 2);
							ctx.fillStyle = strokeColor;
							ctx.fill();
							ctx.strokeStyle = BG_HEX;
							ctx.lineWidth = 1;
							ctx.stroke();
						}
						ctx.restore();
					}
					pillItems.push({ line, y: clampedY, labelY: clampedY, edgeDir });
				}

				if (!compact) {
					deoverlapRightLabels(pillItems, padTop + 8, padTop + plotH - 8, 18);
					const pillX = rightEdgeX + 8;
					const maxPillW = Math.max(72, padRight - 12);
					ctx.textAlign = "left";
					ctx.textBaseline = "middle";
					ctx.font =
						"600 9.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
					for (const item of pillItems) {
						const color = ALGO_TONE_HEX[item.line.tone];
						const prefix =
							item.edgeDir === "above"
								? "↑ "
								: item.edgeDir === "below"
									? "↓ "
									: "";
						const labelText = shortOverlayLabel(
							`${prefix}${item.line.label}`,
							accountTraceMode ? (width < 640 ? 25 : 30) : 30,
						);
						const pillW = accountTraceMode
							? Math.min(
									maxPillW,
									Math.max(
										64,
										Math.ceil(ctx.measureText(labelText).width) + 12,
									),
								)
							: Math.max(88, padRight - 14);
						ctx.beginPath();
						if (item.edgeDir !== null) ctx.setLineDash([2, 2]);
						ctx.strokeStyle = color;
						ctx.globalAlpha = item.edgeDir !== null ? 0.65 : 0.55;
						ctx.lineWidth = 1;
						ctx.moveTo(rightEdgeX, item.y);
						ctx.lineTo(pillX, item.labelY);
						ctx.stroke();
						ctx.setLineDash([]);
						ctx.globalAlpha = 1;

						drawRoundedRect(ctx, pillX, item.labelY - 8, pillW, 16, 4);
						ctx.fillStyle = ALGO_TONE_BG[item.line.tone];
						ctx.fill();
						ctx.strokeStyle = color;
						ctx.lineWidth = 0.9;
						ctx.stroke();

						ctx.fillStyle =
							item.line.tone === "emerald"
								? "#bbf7d0"
								: item.line.tone === "rose"
									? "#fecdd3"
									: "#e2e8f0";
						ctx.fillText(labelText, pillX + 6, item.labelY + 0.5);
					}
				} else {
					mobileOrderPills = pillItems;
				}
			}

			// Clustered algo execution fill markers (`BUY ▲`, `SELL ▼`, `×N` when overlapping), clipped inside plot rect
			if (!showEmptyLoading && overlay && overlay.markers.length > 0) {
				ctx.save();
				ctx.beginPath();
				ctx.rect(padLeft, padTop, histW, plotH);
				ctx.clip();
				const visibleMarkers: LiveProbabilityAlgoMarker[] = [];
				for (const m of overlay.markers) {
					if (m.tsMs >= firstTs && m.tsMs <= lastTs) visibleMarkers.push(m);
				}
				const clustered = clusterFillMarkers(
					visibleMarkers,
					xForTs,
					yForProb,
					compact ? 8 : 7,
				);
				for (const c of clustered) {
					const bullishA = c.bullishA;
					const color = bullishA ? "#22c55e" : "#f43f5e";
					ctx.beginPath();
					if (bullishA) {
						ctx.moveTo(c.x, c.y - 5.5);
						ctx.lineTo(c.x + 5, c.y + 4.5);
						ctx.lineTo(c.x - 5, c.y + 4.5);
					} else {
						ctx.moveTo(c.x, c.y + 5.5);
						ctx.lineTo(c.x + 5, c.y - 4.5);
						ctx.lineTo(c.x - 5, c.y - 4.5);
					}
					ctx.closePath();
					ctx.fillStyle = color;
					ctx.fill();
					ctx.strokeStyle = BG_HEX;
					ctx.lineWidth = 1.2;
					ctx.stroke();

					if (c.count > 1) {
						const tag = `×${c.count}`;
						ctx.font =
							"700 8px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
						const tw = ctx.measureText(tag).width + 4;
						const tagX = Math.max(
							padLeft + 2,
							Math.min(nowX - tw - 2, c.x + 4),
						);
						const tagY = Math.max(padTop + 2, c.y - 12);
						drawRoundedRect(ctx, tagX, tagY, tw, 10, 2.5);
						ctx.fillStyle = "rgba(11, 14, 20, 0.90)";
						ctx.fill();
						ctx.fillStyle = "#e2e8f0";
						ctx.textAlign = "left";
						ctx.textBaseline = "middle";
						ctx.fillText(tag, tagX + 2, tagY + 5.5);
					}
				}
				ctx.restore();
			}

			// Pulsing endpoint dots (only when live tail is visible and within Y bounds).
			const endX = nowX;
			const endYPrimary = yForProb(headMid);
			const endYSecondary = yForProb(1 - headMid);
			const pulse = prefersReduced
				? 0.5
				: 0.5 + 0.5 * Math.sin((nowPerfMs / 1000) * Math.PI * 1.8);

			if (!showEmptyLoading && isAtLiveTail) {
				if (
					endYSecondary >= padTop - 4 &&
					endYSecondary <= padTop + plotH + 4
				) {
					ctx.beginPath();
					ctx.globalAlpha = hasActivePosition ? 0.5 : 1;
					ctx.arc(
						endX,
						endYSecondary,
						hasActivePosition ? 2.5 : 5 + pulse * 3,
						0,
						Math.PI * 2,
					);
					ctx.fillStyle = hasActivePosition
						? "#94a3b8"
						: "rgba(100, 116, 139, 0.20)";
					ctx.fill();
					if (!hasActivePosition) {
						ctx.beginPath();
						ctx.arc(endX, endYSecondary, 3.2, 0, Math.PI * 2);
						ctx.fillStyle = "#94a3b8";
						ctx.fill();
					}
					ctx.globalAlpha = 1;
				}

				if (endYPrimary >= padTop - 4 && endYPrimary <= padTop + plotH + 4) {
					ctx.beginPath();
					ctx.arc(endX, endYPrimary, 7 + pulse * 5, 0, Math.PI * 2);
					ctx.fillStyle = hsla(primaryColor, 0.28 - pulse * 0.14);
					ctx.fill();
					ctx.beginPath();
					ctx.arc(endX, endYPrimary, 4, 0, Math.PI * 2);
					ctx.fillStyle = hsl(primaryColor, 28);
					ctx.fill();
				}
			}

			// Top-layer mobile sitting-order pills (painted above curves, markers, and endpoint dots)
			if (compact && mobileOrderPills.length > 0) {
				deoverlapRightLabels(
					mobileOrderPills,
					padTop + 10,
					padTop + plotH - 10,
					16,
				);
				ctx.font =
					"600 8.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				ctx.textAlign = "left";
				ctx.textBaseline = "middle";
				for (const item of mobileOrderPills) {
					const color = ALGO_TONE_HEX[item.line.tone];
					const prefix =
						item.edgeDir === "above"
							? "↑ "
							: item.edgeDir === "below"
								? "↓ "
								: "";
					const labelText = shortOverlayLabel(
						`${prefix}${item.line.label}`,
						18,
					);
					const pillW = Math.min(
						Math.max(58, plotW - 16),
						Math.ceil(ctx.measureText(labelText).width) + 10,
					);
					const pillX = Math.max(padLeft + 4, rightEdgeX - pillW - 10);
					ctx.beginPath();
					ctx.arc(rightEdgeX, item.y, 3, 0, Math.PI * 2);
					ctx.fillStyle = color;
					ctx.fill();
					ctx.strokeStyle = BG_HEX;
					ctx.lineWidth = 1;
					ctx.stroke();

					drawRoundedRect(ctx, pillX, item.labelY - 7, pillW, 14, 3);
					ctx.fillStyle = "rgba(11, 14, 20, 0.92)";
					ctx.fill();
					ctx.strokeStyle = color;
					ctx.lineWidth = 0.9;
					ctx.stroke();

					ctx.fillStyle = "#e2e8f0";
					ctx.fillText(labelText, pillX + 5, item.labelY + 0.5);
				}
			}

			// Top-layer Avg Entry / locked-range badge + secondary muted $0 P&L badge
			if (topBadge && !showEmptyLoading) {
				ctx.font = topBadge.font;
				drawRoundedRect(
					ctx,
					topBadge.x,
					topBadge.y - topBadge.bh / 2,
					topBadge.bw,
					topBadge.bh,
					3,
				);
				ctx.fillStyle = "rgba(11, 14, 20, 0.92)";
				ctx.fill();
				ctx.strokeStyle = "rgba(226, 232, 240, 0.28)";
				ctx.lineWidth = 0.8;
				ctx.stroke();
				ctx.fillStyle = topBadge.color;
				ctx.textAlign = "left";
				ctx.textBaseline = "middle";
				ctx.fillText(topBadge.text, topBadge.x + 5, topBadge.y + 0.5);
			}
			if (secondaryBadge && !showEmptyLoading) {
				ctx.font = secondaryBadge.font;
				drawRoundedRect(
					ctx,
					secondaryBadge.x,
					secondaryBadge.y - secondaryBadge.bh / 2,
					secondaryBadge.bw,
					secondaryBadge.bh,
					3,
				);
				ctx.fillStyle = "rgba(11, 14, 20, 0.88)";
				ctx.fill();
				ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
				ctx.lineWidth = 0.8;
				ctx.stroke();
				ctx.fillStyle = secondaryBadge.color;
				ctx.textAlign = "left";
				ctx.textBaseline = "middle";
				ctx.fillText(
					secondaryBadge.text,
					secondaryBadge.x + 5,
					secondaryBadge.y + 0.5,
				);
			}

			// Inline right-edge outcome % labels only in radar mode without algo pills.
			if (!compact && !hasAlgoLines && !accountTraceMode) {
				const labelAnchorX = (hasFutureRegion ? rightEdgeX : endX) + 9;
				const pctA = Math.round(headMid * 100);
				const pctB = 100 - pctA;
				const [nameA, nameB] = outcomesRef.current;
				let labelYA = endYPrimary;
				let labelYB = endYSecondary;
				if (Math.abs(labelYA - labelYB) < 28) {
					if (labelYA <= labelYB) {
						labelYA = Math.max(padTop + 10, labelYA - 14);
						labelYB = Math.min(padTop + plotH - 10, labelYB + 14);
					} else {
						labelYB = Math.max(padTop + 10, labelYB - 14);
						labelYA = Math.min(padTop + plotH - 10, labelYA + 14);
					}
				}
				ctx.textAlign = "left";
				ctx.textBaseline = "middle";
				ctx.font =
					"600 10px ui-sans-serif, system-ui, -apple-system, sans-serif";
				ctx.fillStyle = hsl(primaryColor, 14);
				ctx.fillText(shortOutcomeLabel(nameA, 9), labelAnchorX, labelYA - 7);
				ctx.font =
					"700 14px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				ctx.fillStyle = hsl(primaryColor, 24);
				ctx.fillText(`${pctA}%`, labelAnchorX, labelYA + 7);

				ctx.font =
					"500 10px ui-sans-serif, system-ui, -apple-system, sans-serif";
				ctx.fillStyle = "#94a3b8";
				ctx.fillText(shortOutcomeLabel(nameB, 9), labelAnchorX, labelYB - 7);
				ctx.font =
					"600 12px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				ctx.fillStyle = "#cbd5e1";
				ctx.fillText(`${pctB}%`, labelAnchorX, labelYB + 7);
			}

			// Floating `+$` trade-print bubbles rising and fading along the left edge (off by default).
			const prints = printsRef.current;
			if (showTradePrintsRef.current && prints.length > 0 && !prefersReduced) {
				ctx.textAlign = "left";
				ctx.textBaseline = "middle";
				const visible = prints
					.slice(-8)
					.filter((pr) => {
						const ageMs = nowWallMs - pr.tsMs;
						return ageMs >= 0 && ageMs <= 12_000;
					})
					.sort((a, b) => b.tsMs - a.tsMs)
					.slice(0, 6);
				let lastBubbleY = padTop + plotH + 10;
				ctx.font =
					"600 11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				for (const pr of visible) {
					const ageMs = nowWallMs - pr.tsMs;
					const t = ageMs / 12_000;
					const alpha = Math.max(0, 1 - t ** 1.35) * 0.92;
					const rawY = padTop + plotH - 14 - t * (plotH - 32);
					const y = Math.min(rawY, lastBubbleY - 17);
					if (y < padTop + 8) break;
					lastBubbleY = y;
					ctx.fillStyle =
						pr.side === "BUY"
							? `rgba(74, 222, 128, ${alpha.toFixed(2)})`
							: `rgba(248, 113, 113, ${alpha.toFixed(2)})`;
					ctx.fillText(formatBubbleUsd(pr.notionalUsd), padLeft + 8, y);
				}
			}

			// Synced bottom bi-color Tracking P&L ($) sub-pane (always reserved in `account-trace`)
			if (reservePnlSubpane) {
				const pTop = padTop + plotH + pnlGap;
				drawRoundedRect(
					ctx,
					padLeft,
					pTop,
					rightEdgeX - padLeft,
					pnlSubpaneH,
					4,
				);
				ctx.fillStyle = "rgba(15, 23, 42, 0.55)";
				ctx.fill();
				ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
				ctx.lineWidth = 0.8;
				ctx.stroke();

				ctx.fillStyle = "#64748b";
				ctx.textAlign = "left";
				ctx.textBaseline = "top";
				ctx.font =
					"600 8px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
				ctx.fillText("TRACKING P&L", padLeft + 6, pTop + 4);

				if (hasPnlData && computePnl && !showEmptyLoading) {
					const pPts: Array<{ x: number; pnl: number }> = [];
					const firstEntryTs = timeline[0]?.tsMs ?? Infinity;
					const pnlAtTs = (ts: number, midVal: number): number => {
						if (ts < firstEntryTs) return 0;
						let active: LiveProbabilityPositionStep | null = null;
						for (const s of timeline) {
							if (s.tsMs <= ts) active = s;
							else break;
						}
						return active ? computePnl(active, midVal) : 0;
					};
					pPts.push({
						x: xForTs(firstTs),
						pnl: pnlAtTs(firstTs, interpMidAt(firstTs)),
					});
					for (const pt of effectivePoints) {
						if (pt.tsMs > firstTs && pt.tsMs < lastTs) {
							pPts.push({
								x: xForTs(pt.tsMs),
								pnl: pnlAtTs(pt.tsMs, pt.mid),
							});
						}
					}
					pPts.push({
						x: xForTs(lastTs),
						pnl: pnlAtTs(lastTs, interpMidAt(lastTs)),
					});
					const maxAbs = Math.max(1, ...pPts.map((p) => Math.abs(p.pnl)));
					const yForPnl = (v: number) =>
						pTop + pnlSubpaneH / 2 - (v / maxAbs) * (pnlSubpaneH / 2 - 6);
					const zeroY = yForPnl(0);

					ctx.beginPath();
					ctx.setLineDash([2, 3]);
					ctx.strokeStyle = "rgba(148, 163, 184, 0.30)";
					ctx.lineWidth = 0.8;
					ctx.moveTo(padLeft, zeroY);
					ctx.lineTo(rightEdgeX, zeroY);
					ctx.stroke();
					ctx.setLineDash([]);

					if (pPts.length >= 2) {
						const buildAreaPath = () => {
							ctx.beginPath();
							ctx.moveTo((pPts[0] as { x: number; pnl: number }).x, zeroY);
							for (const p of pPts) {
								ctx.lineTo(p.x, yForPnl(p.pnl));
							}
							ctx.lineTo(
								(pPts[pPts.length - 1] as { x: number; pnl: number }).x,
								zeroY,
							);
							ctx.closePath();
						};
						const buildStrokePath = () => {
							ctx.beginPath();
							pPts.forEach((p, idx) => {
								const py = yForPnl(p.pnl);
								if (idx === 0) ctx.moveTo(p.x, py);
								else ctx.lineTo(p.x, py);
							});
						};

						// Upper half (>= $0): emerald
						ctx.save();
						ctx.beginPath();
						ctx.rect(
							padLeft,
							pTop,
							rightEdgeX - padLeft,
							Math.max(0, zeroY - pTop),
						);
						ctx.clip();
						buildAreaPath();
						ctx.fillStyle = "rgba(34, 197, 94, 0.22)";
						ctx.fill();
						buildStrokePath();
						ctx.strokeStyle = "#22c55e";
						ctx.lineWidth = 1.6;
						ctx.lineJoin = "round";
						ctx.lineCap = "round";
						ctx.stroke();
						ctx.restore();

						// Lower half (< $0): rose
						ctx.save();
						ctx.beginPath();
						ctx.rect(
							padLeft,
							zeroY,
							rightEdgeX - padLeft,
							Math.max(0, pTop + pnlSubpaneH - zeroY),
						);
						ctx.clip();
						buildAreaPath();
						ctx.fillStyle = "rgba(244, 63, 94, 0.22)";
						ctx.fill();
						buildStrokePath();
						ctx.strokeStyle = "#f43f5e";
						ctx.lineWidth = 1.6;
						ctx.lineJoin = "round";
						ctx.lineCap = "round";
						ctx.stroke();
						ctx.restore();

						const lastPnl = pPts[pPts.length - 1]?.pnl ?? 0;
						const badgeColor = lastPnl >= 0 ? "#22c55e" : "#f43f5e";
						if (compact || !hasFutureRegion) {
							const pnlText = formatSignedUsdCompact(lastPnl);
							ctx.font =
								"700 9.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
							const tw = ctx.measureText(pnlText).width;
							drawRoundedRect(
								ctx,
								rightEdgeX - tw - 11,
								pTop + 2,
								tw + 8,
								13,
								3,
							);
							ctx.fillStyle = "rgba(11, 14, 20, 0.86)";
							ctx.fill();
							ctx.fillStyle = badgeColor;
							ctx.textAlign = "right";
							ctx.textBaseline = "top";
							ctx.fillText(pnlText, rightEdgeX - 7, pTop + 4);
						} else {
							ctx.fillStyle = badgeColor;
							ctx.textAlign = "left";
							ctx.textBaseline = "middle";
							ctx.font =
								"700 10.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
							ctx.fillText(
								formatSignedUsdCompact(lastPnl),
								rightEdgeX + 8,
								pTop + pnlSubpaneH / 2,
							);
						}
					}
				} else {
					const zeroY = pTop + pnlSubpaneH / 2;
					ctx.beginPath();
					ctx.setLineDash([2, 3]);
					ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
					ctx.lineWidth = 0.8;
					ctx.moveTo(padLeft, zeroY);
					ctx.lineTo(rightEdgeX, zeroY);
					ctx.stroke();
					ctx.setLineDash([]);

					ctx.fillStyle = "#64748b";
					ctx.font =
						"500 9.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
					const placeholder = loadingNow ? "Loading…" : "No fills";
					if (compact || !hasFutureRegion) {
						ctx.textAlign = "right";
						ctx.textBaseline = "top";
						ctx.fillText(placeholder, rightEdgeX - 7, pTop + 4);
					} else {
						ctx.textAlign = "left";
						ctx.textBaseline = "middle";
						ctx.fillText(placeholder, rightEdgeX + 8, pTop + pnlSubpaneH / 2);
					}
				}
			}

			// Box zoom selection overlay (Shift+drag)
			if (dragRef.current.mode === "box" && dragRef.current.moved) {
				const bx0 = Math.max(
					padLeft,
					Math.min(
						nowX,
						Math.min(dragRef.current.startX, dragRef.current.curX),
					),
				);
				const bx1 = Math.max(
					padLeft,
					Math.min(
						nowX,
						Math.max(dragRef.current.startX, dragRef.current.curX),
					),
				);
				const by0 = Math.max(
					padTop,
					Math.min(
						padTop + plotH,
						Math.min(dragRef.current.startY, dragRef.current.curY),
					),
				);
				const by1 = Math.max(
					padTop,
					Math.min(
						padTop + plotH,
						Math.max(dragRef.current.startY, dragRef.current.curY),
					),
				);
				ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
				ctx.fillRect(bx0, by0, bx1 - bx0, by1 - by0);
				ctx.setLineDash([4, 3]);
				ctx.strokeStyle = "rgba(56, 189, 248, 0.78)";
				ctx.lineWidth = 1;
				ctx.strokeRect(bx0, by0, bx1 - bx0, by1 - by0);
				ctx.setLineDash([]);
			}

			// Interactive vertical crosshair line when hovering.
			if (hoverXRef.current !== null && dragRef.current.mode === "none") {
				const hx = Math.min(
					padLeft + plotW,
					Math.max(padLeft, hoverXRef.current),
				);
				ctx.beginPath();
				ctx.setLineDash([3, 3]);
				ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
				ctx.lineWidth = 1;
				ctx.moveTo(hx, padTop);
				ctx.lineTo(
					hx,
					reservePnlSubpane
						? padTop + plotH + pnlGap + pnlSubpaneH
						: padTop + plotH,
				);
				ctx.stroke();
				ctx.setLineDash([]);
			}

			ctx.restore();
			rafId = 0;
			if (isActive()) {
				rafId = requestAnimationFrame(render);
			}
		};

		const handleVisibility = () => {
			if (isActive()) {
				scheduleRaf();
			} else {
				stopRaf();
			}
		};

		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", handleVisibility);
		}

		let observer: IntersectionObserver | null = null;
		const container = containerRef.current;
		if (container && typeof IntersectionObserver !== "undefined") {
			observer = new IntersectionObserver((entries) => {
				const entry = entries[0];
				isInViewport = entry ? entry.isIntersecting : true;
				if (isActive()) {
					scheduleRaf();
				} else {
					stopRaf();
				}
			});
			observer.observe(container);
		}

		scheduleRaf();
		return () => {
			if (typeof document !== "undefined") {
				document.removeEventListener("visibilitychange", handleVisibility);
			}
			observer?.disconnect();
			stopRaf();
		};
	}, []);

	const hitTestZone = (
		x: number,
		y: number,
	): "y" | "x" | "plot" | "outside" => {
		const layout = layoutRef.current;
		if (!layout) return "outside";
		const yStripLeft = layout.isMultiMode
			? layout.rightEdgeX - 38
			: layout.ticksInsidePlot
				? layout.rightEdgeX - 42
				: layout.width - 44;
		const yStripRight = layout.isMultiMode
			? layout.rightEdgeX
			: layout.ticksInsidePlot
				? layout.rightEdgeX
				: layout.width;
		if (
			y >= layout.padTop &&
			y <= layout.padTop + layout.plotH &&
			x >= yStripLeft &&
			x <= yStripRight
		) {
			return "y";
		}
		if (
			y >= layout.height - layout.padBottom &&
			y <= layout.height &&
			x >= layout.padLeft &&
			x <= (layout.isMultiMode ? layout.rightEdgeX : layout.nowX)
		) {
			return "x";
		}
		if (
			y >= layout.padTop &&
			y <= layout.padTop + layout.plotH &&
			x >= layout.padLeft &&
			x <= (layout.isMultiMode ? layout.rightEdgeX : layout.nowX)
		) {
			return "plot";
		}
		return "outside";
	};

	const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
		// Let mobile 1-finger touch scroll vertically natively; mouse/pen drag pans & zooms axes.
		if (e.pointerType === "touch") return;
		if (e.button !== 0) return;
		const canvas = canvasRef.current;
		const layout = layoutRef.current;
		if (!canvas || !layout) return;
		const rect = canvas.getBoundingClientRect();
		const x = e.clientX - rect.left;
		const y = e.clientY - rect.top;
		const zone = hitTestZone(x, y);
		if (zone === "outside") return;
		const mode: "pan" | "zoom-y" | "zoom-x" | "box" =
			zone === "y"
				? "zoom-y"
				: zone === "x"
					? "zoom-x"
					: e.shiftKey || !isViewportZoomed(viewportRef.current)
						? "box"
						: "pan";
		dragRef.current = {
			mode,
			pointerId: e.pointerId,
			startX: x,
			startY: y,
			curX: x,
			curY: y,
			startVp: viewportRef.current,
			startVisFirstTs: layout.visFirstTs,
			startVisLastTs: layout.visLastTs,
			startYMin: layout.visYMin,
			startYMax: layout.visYMax,
			moved: false,
		};
		canvas.setPointerCapture?.(e.pointerId);
		if (mode === "zoom-y") setCursorClass("cursor-ns-resize");
		else if (mode === "zoom-x") setCursorClass("cursor-ew-resize");
		else if (mode === "pan") setCursorClass("cursor-grabbing");
		else setCursorClass("cursor-crosshair");
		hoverXRef.current = null;
		setHoverInfo(null);
	};

	const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const drag = dragRef.current;
		if (drag.mode === "none" || drag.pointerId !== e.pointerId) return;
		const canvas = canvasRef.current;
		const layout = layoutRef.current;
		if (drag.mode === "box" && drag.moved && layout) {
			const xSpanPx = Math.max(
				1,
				layout.isMultiMode ? layout.plotW : layout.histW,
			);
			const nextVp = resolveBoxZoomGesture({
				startX: drag.startX,
				curX: drag.curX,
				startY: drag.startY,
				curY: drag.curY,
				padLeft: layout.padLeft,
				padTop: layout.padTop,
				xSpanPx,
				plotH: layout.plotH,
				visFirstTs: drag.startVisFirstTs,
				visLastTs: drag.startVisLastTs,
				xStartMs: drag.startVp.xStartMs,
				xEndMs: drag.startVp.xEndMs,
				yMin: drag.startYMin,
				yMax: drag.startYMax,
				yAuto: drag.startVp.yAuto,
			});
			if (nextVp) {
				viewportRef.current = nextVp;
				syncViewportUi();
			}
		}
		dragRef.current.mode = "none";
		dragRef.current.moved = false;
		canvas?.releasePointerCapture?.(e.pointerId);
		const rect = canvas?.getBoundingClientRect();
		if (rect) {
			const zone = hitTestZone(e.clientX - rect.left, e.clientY - rect.top);
			axisHoverRef.current = zone === "y" || zone === "x" ? zone : "none";
			setCursorClass(
				zone === "y"
					? "cursor-ns-resize"
					: zone === "x"
						? "cursor-ew-resize"
						: "cursor-crosshair",
			);
		} else {
			axisHoverRef.current = "none";
			setCursorClass("cursor-crosshair");
		}
	};

	const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const rect = canvas.getBoundingClientRect();
		const zone = hitTestZone(e.clientX - rect.left, e.clientY - rect.top);
		if (zone === "y") {
			toggleYAuto();
		} else if (zone === "x") {
			viewportRef.current = {
				...viewportRef.current,
				xStartMs: null,
				xEndMs: null,
			};
			syncViewportUi();
		} else if (zone === "plot") {
			resetViewport();
		}
	};

	const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const rect = canvas.getBoundingClientRect();
		const x = e.clientX - rect.left;
		const y = e.clientY - rect.top;
		const drag = dragRef.current;
		const layout = layoutRef.current;

		if (drag.mode !== "none" && drag.pointerId === e.pointerId && layout) {
			const dx = x - drag.startX;
			const dy = y - drag.startY;
			if (Math.hypot(dx, dy) >= (drag.mode === "box" ? 6 : 3)) {
				drag.moved = true;
			}
			drag.curX = x;
			drag.curY = y;
			if (!drag.moved) return;

			if (drag.mode === "zoom-y") {
				const scaleFactor = Math.exp(dy * 0.01);
				const anchorProb = (drag.startYMin + drag.startYMax) / 2;
				const nextY = zoomYAround({
					yMin: drag.startYMin,
					yMax: drag.startYMax,
					anchorProb,
					scaleFactor,
				});
				viewportRef.current = { ...viewportRef.current, ...nextY };
				syncViewportUi();
			} else if (drag.mode === "zoom-x") {
				const scaleFactor = Math.exp(-dx * 0.008);
				const anchorTs = (drag.startVisFirstTs + drag.startVisLastTs) / 2;
				const nextX = zoomXAround({
					dataFirstTs: layout.dataFirstTs,
					dataLastTs: layout.dataLastTs,
					visFirstTs: drag.startVisFirstTs,
					visLastTs: drag.startVisLastTs,
					anchorTs,
					scaleFactor,
				});
				viewportRef.current = { ...viewportRef.current, ...nextX };
				syncViewportUi();
			} else if (drag.mode === "pan") {
				const xSpanPx = Math.max(
					1,
					layout.isMultiMode ? layout.plotW : layout.histW,
				);
				viewportRef.current = panViewport({
					dataFirstTs: layout.dataFirstTs,
					dataLastTs: layout.dataLastTs,
					visFirstTs: drag.startVisFirstTs,
					visLastTs: drag.startVisLastTs,
					yMin: drag.startYMin,
					yMax: drag.startYMax,
					yAuto: drag.startVp.yAuto,
					dxPx: dx,
					dyPx: dy,
					histW: xSpanPx,
					plotH: layout.plotH,
				});
				syncViewportUi();
			}
			return;
		}

		const zone = hitTestZone(x, y);
		const nextAxisHover = zone === "y" || zone === "x" ? zone : "none";
		if (axisHoverRef.current !== nextAxisHover) {
			axisHoverRef.current = nextAxisHover;
			setCursorClass(
				zone === "y"
					? "cursor-ns-resize"
					: zone === "x"
						? "cursor-ew-resize"
						: "cursor-crosshair",
			);
		}
		if (zone === "y" || zone === "x") {
			hoverXRef.current = null;
			setHoverInfo(null);
			return;
		}

		const padLeft = 10;
		const compact = rect.width < 480;
		const isMultiMode = Boolean(multiSeries && multiSeries.length > 0);

		if (isMultiMode && multiSeries) {
			const padRight = getPadRight(rect.width, false, true, isAccountTrace);
			const plotW = Math.max(40, rect.width - padLeft - padRight);
			if (x < padLeft || x > padLeft + plotW) {
				hoverXRef.current = null;
				setHoverInfo(null);
				return;
			}
			hoverXRef.current = x;
			const nowWallMs = Date.now();
			const firstTs = renderedSpanRef.current?.firstTs ?? nowWallMs - 3_600_000;
			const lastTs =
				renderedSpanRef.current?.lastTs ?? Math.max(firstTs + 1_000, nowWallMs);
			const targetTs = firstTs + ((x - padLeft) / plotW) * (lastTs - firstTs);
			const multiRows = multiSeries
				.map((s) => ({
					id: s.id,
					label: s.label,
					color: s.color,
					pct: interpolateMidAtTs(s.points, targetTs, s.liveMid) * 100,
					badge: s.badge,
					badgeTone: s.badgeTone,
				}))
				.sort((a, b) => b.pct - a.pct);
			const relY = e.clientY - rect.top;
			const anchorBottom = relY > plotBottomRef.current * 0.52;
			setHoverInfo({
				x,
				y: Math.max(8, Math.min(plotBottomRef.current - 122, relY - 56)),
				anchorBottom,
				tsMs: targetTs,
				primaryPct: multiRows[0]?.pct ?? 0,
				secondaryPct: 0,
				multiRows,
			});
			return;
		}

		if (points.length === 0) return;
		const hasAlgoLines = Boolean(algoOverlay && algoOverlay.lines.length > 0);
		const hasFutureOverlay =
			hasAlgoLines ||
			Boolean(algoOverlay?.zones.some((z) => z.scope === "future"));
		const hasFutureRegion = Boolean(!compact && hasFutureOverlay);
		const padRight = getPadRight(
			rect.width,
			hasFutureOverlay,
			false,
			isAccountTrace,
		);
		const plotW = Math.max(40, rect.width - padLeft - padRight);
		const histW = hasFutureRegion
			? isAccountTrace
				? Math.max(80, plotW - getAccountTraceFutureWidth(plotW))
				: plotW * 0.78
			: plotW;
		if (x < padLeft || x > padLeft + histW) {
			hoverXRef.current = null;
			setHoverInfo(null);
			return;
		}
		hoverXRef.current = x;
		const frac = (x - padLeft) / histW;
		const firstTs =
			renderedSpanRef.current?.firstTs ?? points[0]?.tsMs ?? Date.now();
		const lastTs =
			renderedSpanRef.current?.lastTs ??
			Math.max(firstTs + 1_000, points[points.length - 1]?.tsMs ?? Date.now());
		const targetTs = firstTs + frac * (lastTs - firstTs);
		let best = points[0] as CanvasProbabilityPoint;
		let bestDist = Math.abs(best.tsMs - targetTs);
		for (const pt of points) {
			const dist = Math.abs(pt.tsMs - targetTs);
			if (dist < bestDist) {
				best = pt;
				bestDist = dist;
			}
		}
		const activeStep =
			algoOverlay?.showPnlSubpane !== false && algoOverlay?.findActiveStep
				? algoOverlay.findActiveStep(algoOverlay.positionTimeline, best.tsMs)
				: null;
		const relY = e.clientY - rect.top;
		const anchorBottom = relY > plotBottomRef.current * 0.52;
		setHoverInfo({
			x,
			y: Math.max(8, Math.min(plotBottomRef.current - 122, relY - 56)),
			anchorBottom,
			tsMs: best.tsMs,
			primaryPct: best.mid * 100,
			secondaryPct: (1 - best.mid) * 100,
			positionSummary:
				activeStep && algoOverlay?.formatPositionSummary
					? algoOverlay.formatPositionSummary(
							activeStep,
							outcomes[0],
							outcomes[1],
						)
					: null,
			trackingPnlUsd:
				activeStep && algoOverlay?.computeTrackingPnl
					? algoOverlay.computeTrackingPnl(activeStep, best.mid)
					: null,
			feesComplete: activeStep?.feesComplete ?? true,
		});
	};

	const handlePointerLeave = () => {
		hoverXRef.current = null;
		axisHoverRef.current = "none";
		if (dragRef.current.mode === "none") {
			setCursorClass("cursor-crosshair");
		}
		setHoverInfo(null);
	};

	return (
		<div
			ref={containerRef}
			className={cn(
				"relative w-full select-none",
				isAccountTrace
					? "h-[280px] sm:h-[344px]"
					: hasPnlSubpaneLayout
						? "h-72 sm:h-80"
						: "h-56 sm:h-72",
			)}
			data-timeframe={timeframe}
			data-layout-preset={layoutPreset}
			data-y-auto={viewportUi.yAuto ? "true" : "false"}
			data-zoomed={viewportUi.isZoomed ? "true" : "false"}
		>
			<canvas
				ref={canvasRef}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={handlePointerUp}
				onLostPointerCapture={handlePointerUp}
				onPointerLeave={handlePointerLeave}
				onDoubleClick={handleDoubleClick}
				aria-label={`Live probability chart for ${outcomes[0]} versus ${outcomes[1]}`}
				className={cn("block h-full w-full touch-pan-y", cursorClass)}
			/>
			<div className="pointer-events-auto absolute top-0 left-2 z-20 flex items-center gap-1 sm:right-1.5 sm:left-auto">
				{viewportUi.isZoomed ? (
					<button
						type="button"
						data-testid="canvas-zoom-reset-btn"
						onClick={resetViewport}
						className="rounded border border-white/15 bg-[#0b0e14]/90 px-1.5 py-0.5 font-mono font-medium text-[10px] text-slate-300 transition-colors hover:border-white/30 hover:text-white"
					>
						Reset
					</button>
				) : null}
				<button
					type="button"
					data-testid="canvas-zoom-out-btn"
					aria-label="Zoom out"
					onClick={() => zoomXByButton(1.54)}
					title="Zoom out time axis"
					className="rounded border border-white/15 bg-[#0b0e14]/90 px-1.5 py-0.5 font-mono font-medium text-[10px] text-slate-300 transition-colors hover:border-white/30 hover:text-white"
				>
					−
				</button>
				<button
					type="button"
					data-testid="canvas-zoom-in-btn"
					aria-label="Zoom in"
					onClick={() => zoomXByButton(0.65)}
					title="Zoom in time axis"
					className="rounded border border-white/15 bg-[#0b0e14]/90 px-1.5 py-0.5 font-mono font-medium text-[10px] text-slate-300 transition-colors hover:border-white/30 hover:text-white"
				>
					+
				</button>
				<button
					type="button"
					data-testid="canvas-y-auto-btn"
					aria-pressed={viewportUi.yAuto}
					onClick={toggleYAuto}
					title="Toggle auto-fit Y scale (or double-click Y axis)"
					className={cn(
						"rounded border px-1.5 py-0.5 font-mono font-medium text-[10px] transition-colors",
						viewportUi.yAuto
							? "border-sky-400/50 bg-sky-400/20 text-sky-200"
							: "border-white/15 bg-[#0b0e14]/90 text-slate-400 hover:border-white/30 hover:text-slate-200",
					)}
				>
					Auto
				</button>
			</div>
			{timeframe !== "ALL" && earlierFillsCount > 0 && onRequestAllTimeframe ? (
				<button
					type="button"
					onClick={onRequestAllTimeframe}
					className="absolute top-6 left-4 z-10 rounded border border-amber-400/50 bg-slate-900/90 px-2.5 py-0.5 font-mono font-semibold text-[10px] text-amber-300 transition-colors hover:border-amber-300 hover:bg-slate-800/95"
				>
					{earlierFillsCount} earlier fill{earlierFillsCount === 1 ? "" : "s"} —
					switch to ALL
				</button>
			) : null}
			{hoverInfo
				? (() => {
						const flipLeft = hoverInfo.x > sizeRef.current.width * 0.52;
						const tooltipLeft = flipLeft
							? Math.max(8, hoverInfo.x - 216)
							: Math.min(
									Math.max(8, hoverInfo.x + 12),
									Math.max(8, sizeRef.current.width - 216),
								);
						return (
							<div
								className="pointer-events-none absolute z-10 w-[204px] rounded-lg border border-white/15 bg-[#121926]/95 px-2.5 py-1.5 text-slate-100 text-xs shadow-2xl backdrop-blur"
								style={{
									left: tooltipLeft,
									maxWidth: Math.max(
										160,
										sizeRef.current.width - tooltipLeft - 8,
									),
									...(hoverInfo.anchorBottom
										? {
												bottom: Math.max(
													8,
													sizeRef.current.height - plotBottomRef.current + 6,
												),
											}
										: { top: hoverInfo.y }),
								}}
							>
								<div className="mb-1 font-mono text-[10px] text-slate-400">
									{formatTooltipTime(hoverInfo.tsMs)}
								</div>
								{hoverInfo.multiRows ? (
									<div className="space-y-0.5">
										{hoverInfo.multiRows.map((row) => (
											<div
												key={row.id}
												className="flex items-center justify-between gap-3"
											>
												<span className="flex items-center gap-1.5 truncate text-slate-200">
													<span
														className="inline-block size-2 shrink-0 rounded-full"
														style={{ backgroundColor: row.color }}
													/>
													<span className="truncate">{row.label}</span>
												</span>
												<span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
													<span className="text-slate-100">
														{row.pct.toFixed(1)}%
													</span>
													{row.badge ? (
														<span
															className={cn(
																"text-[10px]",
																row.badgeTone === "emerald"
																	? "text-emerald-400"
																	: row.badgeTone === "rose"
																		? "text-rose-400"
																		: "text-slate-400",
															)}
														>
															{row.badge}
														</span>
													) : null}
												</span>
											</div>
										))}
									</div>
								) : (
									<>
										<div className="flex items-center justify-between gap-3">
											<span className="flex items-center gap-1.5 text-slate-300">
												<span
													className={cn(
														"inline-block size-2 rounded-full",
														venueTheme === "kalshi"
															? "bg-venue-kalshi"
															: "bg-venue-polymarket",
													)}
												/>
												{shortOutcomeLabel(outcomes[0], 12)}
											</span>
											<span
												className={cn(
													"font-mono font-semibold tabular-nums",
													venueTheme === "kalshi"
														? "text-venue-kalshi"
														: "text-venue-polymarket",
												)}
											>
												{hoverInfo.primaryPct.toFixed(1)}%
											</span>
										</div>
										<div className="mt-0.5 flex items-center justify-between gap-3">
											<span className="flex items-center gap-1.5 text-slate-400">
												<span
													className="inline-block size-2 rounded-full"
													style={{ backgroundColor: SECONDARY_HEX }}
												/>
												{shortOutcomeLabel(outcomes[1], 12)}
											</span>
											<span className="font-mono tabular-nums text-slate-300">
												{hoverInfo.secondaryPct.toFixed(1)}%
											</span>
										</div>
										{hoverInfo.positionSummary ||
										(hoverInfo.trackingPnlUsd !== null &&
											hoverInfo.trackingPnlUsd !== undefined) ? (
											<div className="mt-1.5 space-y-0.5 border-white/10 border-t pt-1 font-mono text-[10px] tabular-nums">
												{hoverInfo.positionSummary ? (
													<div className="break-words text-slate-300">
														{hoverInfo.positionSummary}
													</div>
												) : null}
												{hoverInfo.trackingPnlUsd !== null &&
												hoverInfo.trackingPnlUsd !== undefined ? (
													<div className="flex items-center justify-between gap-2">
														<span className="text-slate-400">
															{hoverInfo.feesComplete === false
																? "P&L (pre-fee)"
																: "Tracking P&L"}
														</span>
														<span
															className={
																hoverInfo.trackingPnlUsd >= 0
																	? "font-semibold text-emerald-400"
																	: "font-semibold text-rose-400"
															}
														>
															{formatSignedUsdCompact(hoverInfo.trackingPnlUsd)}
														</span>
													</div>
												) : null}
											</div>
										) : null}
									</>
								)}
							</div>
						);
					})()
				: null}
		</div>
	);
}
