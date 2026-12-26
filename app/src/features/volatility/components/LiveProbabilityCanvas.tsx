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
import { shortOutcomeLabel } from "./format";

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

export interface LiveProbabilityAlgoOverlay {
	readonly lines: readonly LiveProbabilityAlgoLine[];
	readonly markers: readonly LiveProbabilityAlgoMarker[];
	readonly zones: readonly LiveProbabilityAlgoZone[];
}

export interface LiveProbabilityCanvasProps {
	readonly marketKey: string;
	readonly points: readonly CanvasProbabilityPoint[];
	readonly outcomes: readonly [string, string];
	readonly tradePrints: readonly LiveTradePrint[];
	readonly liveMid: number;
	readonly timeframe: "ALL" | "GAME" | "LIVE";
	readonly algoOverlay?: LiveProbabilityAlgoOverlay | null | undefined;
	readonly venueTheme?: PredictionVenueId | undefined;
	readonly showTradePrints?: boolean | undefined;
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

function getPadRight(width: number, hasAlgoLines: boolean): number {
	if (width < 480) return 48;
	return hasAlgoLines ? 158 : 128;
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
	venueTheme = "polymarket",
	showTradePrints = false,
}: LiveProbabilityCanvasProps): ReactElement {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const themeColorRef = useRef<HslColor>(DEFAULT_VENUE_COLORS[venueTheme]);
	const sizeRef = useRef<{ width: number; height: number }>({
		width: 720,
		height: 280,
	});
	const pointsRef = useRef<readonly CanvasProbabilityPoint[]>(points);
	const printsRef = useRef<readonly LiveTradePrint[]>(tradePrints);
	const showTradePrintsRef = useRef<boolean>(showTradePrints);
	const outcomesRef = useRef<readonly [string, string]>(outcomes);
	const overlayRef = useRef<LiveProbabilityAlgoOverlay | null>(algoOverlay);
	const targetMidRef = useRef<number>(liveMid);
	const displayMidRef = useRef<number>(liveMid);
	const midVelocityRef = useRef<number>(0);
	const hoverXRef = useRef<number | null>(null);
	const [hoverInfo, setHoverInfo] = useState<{
		x: number;
		y: number;
		tsMs: number;
		primaryPct: number;
		secondaryPct: number;
	} | null>(null);

	pointsRef.current = points;
	printsRef.current = tradePrints;
	showTradePrintsRef.current = showTradePrints;
	outcomesRef.current = outcomes;
	overlayRef.current = algoOverlay;
	targetMidRef.current = Math.min(1, Math.max(0, liveMid));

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
		setHoverInfo(null);
	}, [marketKey]);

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
			const overlay = overlayRef.current;
			const hasAlgoLines = Boolean(overlay && overlay.lines.length > 0);
			const hasFutureRegion = Boolean(
				!compact &&
					overlay &&
					(overlay.lines.some((l) => l.extendsFuture) ||
						overlay.zones.some((z) => z.scope === "future")),
			);
			const padLeft = 10;
			const padRight = getPadRight(width, hasAlgoLines);
			const padTop = 22;
			const padBottom = 26;
			const plotW = Math.max(40, width - padLeft - padRight);
			const plotH = Math.max(40, height - padTop - padBottom);
			const histW = hasFutureRegion ? plotW * 0.78 : plotW;
			const nowX = padLeft + histW;
			const rightEdgeX = padLeft + plotW;
			const futureW = rightEdgeX - nowX;

			const yForProb = (p: number) => padTop + (1 - p) * plotH;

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

			// Dashed horizontal 0/25/50/75/100% guides + right-aligned % ticks.
			ctx.font =
				"500 11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
			ctx.textBaseline = "middle";
			ctx.textAlign = "right";
			for (const pct of [0, 25, 50, 75, 100]) {
				const y = yForProb(pct / 100);
				ctx.beginPath();
				ctx.setLineDash([2, 4]);
				ctx.strokeStyle = GRID_COLOR;
				ctx.lineWidth = 1;
				ctx.moveTo(padLeft, y);
				ctx.lineTo(hasAlgoLines && !compact ? rightEdgeX : width - 44, y);
				ctx.stroke();
				ctx.setLineDash([]);
				ctx.fillStyle = Y_LABEL_COLOR;
				if (hasAlgoLines && !compact) {
					ctx.fillText(`${pct}%`, rightEdgeX - 4, y - 7);
				} else {
					ctx.fillText(`${pct}%`, width - 6, y);
				}
			}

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

			const firstTs = effectivePoints[0]?.tsMs ?? nowWallMs - 60_000;
			const lastTs = Math.max(
				firstTs + 1_000,
				effectivePoints[effectivePoints.length - 1]?.tsMs ?? nowWallMs,
			);
			const spanMs = lastTs - firstTs;
			const xForTs = (tsMs: number) =>
				padLeft + ((tsMs - firstTs) / spanMs) * histW;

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

			// NOW divider & STANDING / TARGET label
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
				ctx.fillText("TARGET", nowX + futureW / 2, height - padBottom + 8);
			}

			// Draw curves only when >= 2 distinct points exist (or flat live baseline).
			const primaryColor = themeColorRef.current;
			const primaryStroke = hsl(primaryColor);
			if (effectivePoints.length >= 2) {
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

				// Secondary mirrored line (`1 - mid`).
				ctx.beginPath();
				ctx.strokeStyle = SECONDARY_HEX;
				ctx.lineWidth = 1.6;
				ctx.lineJoin = "round";
				ctx.lineCap = "round";
				effectivePoints.forEach((pt, idx) => {
					const x = xForTs(pt.tsMs);
					const y = yForProb(1 - pt.mid);
					if (idx === 0) ctx.moveTo(x, y);
					else ctx.lineTo(x, y);
				});
				ctx.stroke();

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

			// Horizontal algo-contract lines + de-overlapped right-edge pills
			if (overlay && overlay.lines.length > 0) {
				const pillItems: Array<{
					line: LiveProbabilityAlgoLine;
					y: number;
					labelY: number;
				}> = [];
				for (const line of overlay.lines) {
					const y = yForProb(Math.min(1, Math.max(0, line.chartProbA)));
					const xStart = line.extendsFuture && hasFutureRegion ? nowX : padLeft;
					const strokeColor = ALGO_TONE_HEX[line.tone];
					ctx.beginPath();
					if (line.style === "dashed") ctx.setLineDash([6, 4]);
					else if (line.style === "dotted") ctx.setLineDash([2, 3]);
					else ctx.setLineDash([]);
					ctx.strokeStyle = strokeColor;
					ctx.lineWidth =
						line.kind === "desired_hedge_target" ||
						line.kind === "desired_sell" ||
						line.kind === "resting_order"
							? 2.0
							: 1.4;
					ctx.moveTo(xStart, y);
					ctx.lineTo(rightEdgeX, y);
					ctx.stroke();
					ctx.setLineDash([]);
					pillItems.push({ line, y, labelY: y });
				}

				if (!compact) {
					pillItems.sort((a, b) => a.y - b.y);
					const minGap = 18;
					for (let i = 1; i < pillItems.length; i++) {
						const prev = pillItems[i - 1] as (typeof pillItems)[number];
						const curr = pillItems[i] as (typeof pillItems)[number];
						if (curr.labelY - prev.labelY < minGap) {
							curr.labelY = prev.labelY + minGap;
						}
					}
					const maxY = padTop + plotH - 6;
					for (let i = pillItems.length - 1; i >= 0; i--) {
						const curr = pillItems[i] as (typeof pillItems)[number];
						if (curr.labelY > maxY) {
							curr.labelY = maxY;
							if (i > 0) {
								const prev = pillItems[i - 1] as (typeof pillItems)[number];
								if (curr.labelY - prev.labelY < minGap) {
									prev.labelY = Math.max(padTop + 6, curr.labelY - minGap);
								}
							}
						}
					}
					const pillX = rightEdgeX + 8;
					const pillW = Math.max(88, padRight - 14);
					ctx.textAlign = "left";
					ctx.textBaseline = "middle";
					ctx.font =
						"600 9.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
					for (const item of pillItems) {
						const color = ALGO_TONE_HEX[item.line.tone];
						ctx.beginPath();
						ctx.strokeStyle = color;
						ctx.globalAlpha = 0.55;
						ctx.lineWidth = 1;
						ctx.moveTo(rightEdgeX, item.y);
						ctx.lineTo(pillX, item.labelY);
						ctx.stroke();
						ctx.globalAlpha = 1;

						drawRoundedRect(ctx, pillX, item.labelY - 8, pillW, 16, 4);
						ctx.fillStyle = ALGO_TONE_BG[item.line.tone];
						ctx.fill();
						ctx.strokeStyle = color;
						ctx.lineWidth = 0.9;
						ctx.stroke();

						ctx.fillStyle = "#e2e8f0";
						ctx.fillText(
							shortOverlayLabel(item.line.label, 21),
							pillX + 5,
							item.labelY + 0.5,
						);
					}
				}
			}

			// Algo execution fill markers (`BUY ▲`, `SELL ▼`)
			if (overlay && overlay.markers.length > 0) {
				let earlierCount = 0;
				const visibleMarkers: LiveProbabilityAlgoMarker[] = [];
				for (const m of overlay.markers) {
					if (m.tsMs < firstTs) earlierCount += 1;
					else if (m.tsMs <= lastTs) visibleMarkers.push(m);
				}
				for (const m of visibleMarkers) {
					const mx = xForTs(m.tsMs);
					const my = yForProb(Math.min(1, Math.max(0, m.chartProbA)));
					const isBuy = m.side === "BUY";
					const color =
						m.kind === "opposite_leg_buy"
							? "#f59e0b"
							: isBuy
								? "#22c55e"
								: "#f43f5e";
					ctx.beginPath();
					if (isBuy) {
						ctx.moveTo(mx, my - 5.5);
						ctx.lineTo(mx + 5, my + 4.5);
						ctx.lineTo(mx - 5, my + 4.5);
					} else {
						ctx.moveTo(mx, my + 5.5);
						ctx.lineTo(mx + 5, my - 4.5);
						ctx.lineTo(mx - 5, my - 4.5);
					}
					ctx.closePath();
					ctx.fillStyle = color;
					ctx.fill();
					ctx.strokeStyle = BG_HEX;
					ctx.lineWidth = 1.2;
					ctx.stroke();
				}
				if (earlierCount > 0 && !compact) {
					const badge = `${earlierCount} earlier fill${earlierCount === 1 ? "" : "s"} — switch to ALL`;
					ctx.font =
						"600 10px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
					const bw = ctx.measureText(badge).width + 14;
					drawRoundedRect(ctx, padLeft + 6, padTop + 6, bw, 18, 4);
					ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
					ctx.fill();
					ctx.strokeStyle = "rgba(245, 158, 11, 0.55)";
					ctx.lineWidth = 1;
					ctx.stroke();
					ctx.fillStyle = "#fcd34d";
					ctx.textAlign = "left";
					ctx.textBaseline = "middle";
					ctx.fillText(badge, padLeft + 13, padTop + 15.5);
				}
			}

			// Pulsing endpoint dots + inline outcome callout labels.
			const endX = nowX;
			const endYPrimary = yForProb(headMid);
			const endYSecondary = yForProb(1 - headMid);
			const pulse = prefersReduced
				? 0.5
				: 0.5 + 0.5 * Math.sin((nowPerfMs / 1000) * Math.PI * 1.8);

			// Secondary dot
			ctx.beginPath();
			ctx.arc(endX, endYSecondary, 5 + pulse * 3, 0, Math.PI * 2);
			ctx.fillStyle = "rgba(100, 116, 139, 0.20)";
			ctx.fill();
			ctx.beginPath();
			ctx.arc(endX, endYSecondary, 3.2, 0, Math.PI * 2);
			ctx.fillStyle = "#94a3b8";
			ctx.fill();

			// Primary glowing dot
			ctx.beginPath();
			ctx.arc(endX, endYPrimary, 7 + pulse * 5, 0, Math.PI * 2);
			ctx.fillStyle = hsla(primaryColor, 0.28 - pulse * 0.14);
			ctx.fill();
			ctx.beginPath();
			ctx.arc(endX, endYPrimary, 4, 0, Math.PI * 2);
			ctx.fillStyle = hsl(primaryColor, 28);
			ctx.fill();

			// Inline right-edge outcome % labels only when algo pills are absent.
			if (!compact && !hasAlgoLines) {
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

			// Interactive vertical crosshair line when hovering.
			if (hoverXRef.current !== null) {
				const hx = Math.min(
					padLeft + plotW,
					Math.max(padLeft, hoverXRef.current),
				);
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

	const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const canvas = canvasRef.current;
		if (!canvas || points.length === 0) return;
		const rect = canvas.getBoundingClientRect();
		const x = e.clientX - rect.left;
		const padLeft = 10;
		const hasAlgoLines = Boolean(algoOverlay && algoOverlay.lines.length > 0);
		const compact = rect.width < 480;
		const hasFutureRegion = Boolean(
			!compact &&
				algoOverlay &&
				(algoOverlay.lines.some((l) => l.extendsFuture) ||
					algoOverlay.zones.some((z) => z.scope === "future")),
		);
		const padRight = getPadRight(rect.width, hasAlgoLines);
		const plotW = Math.max(40, rect.width - padLeft - padRight);
		const histW = hasFutureRegion ? plotW * 0.78 : plotW;
		if (x < padLeft || x > padLeft + histW) {
			hoverXRef.current = null;
			setHoverInfo(null);
			return;
		}
		hoverXRef.current = x;
		const frac = (x - padLeft) / histW;
		const firstTs = points[0]?.tsMs ?? Date.now();
		const lastTs = Math.max(
			firstTs + 1_000,
			points[points.length - 1]?.tsMs ?? Date.now(),
		);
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
		setHoverInfo({
			x,
			y: Math.max(8, Math.min(rect.height - 64, e.clientY - rect.top - 36)),
			tsMs: best.tsMs,
			primaryPct: best.mid * 100,
			secondaryPct: (1 - best.mid) * 100,
		});
	};

	const handlePointerLeave = () => {
		hoverXRef.current = null;
		setHoverInfo(null);
	};

	return (
		<div
			ref={containerRef}
			className="relative h-56 w-full select-none sm:h-72"
			data-timeframe={timeframe}
		>
			<canvas
				ref={canvasRef}
				onPointerMove={handlePointerMove}
				onPointerLeave={handlePointerLeave}
				aria-label={`Live probability chart for ${outcomes[0]} versus ${outcomes[1]}`}
				className="block h-full w-full cursor-crosshair touch-none"
			/>
			{hoverInfo ? (
				<div
					className="pointer-events-none absolute z-10 min-w-36 rounded-lg border border-white/15 bg-[#121926]/95 px-2.5 py-1.5 text-slate-100 text-xs shadow-2xl backdrop-blur"
					style={{
						left: Math.min(
							Math.max(8, hoverInfo.x + 12),
							Math.max(8, sizeRef.current.width - 160),
						),
						top: hoverInfo.y,
					}}
				>
					<div className="mb-1 font-mono text-[10px] text-slate-400">
						{formatTooltipTime(hoverInfo.tsMs)}
					</div>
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
				</div>
			) : null}
		</div>
	);
}
