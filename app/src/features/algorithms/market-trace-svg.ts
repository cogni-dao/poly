// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-trace-svg`
 * Purpose: Pure deterministic TradingView-style SVG renderer for
 *   `AlgorithmMarketTrace` (`algo-market-trace/v1`).
 * Scope: Pure string generation only. ZERO `node:*` imports, ZERO I/O, ZERO
 *   `Date` / `Math.random` / locale-dependent formatting — UTC clock labels use
 *   pure integer arithmetic so output bytes are identical across platforms.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/task.1791071342
 * @public
 */

import { computeTrackingPnlAtPrice } from "./market-trace-position";
import {
	type AlgorithmMarketTrace,
	type AlgorithmTraceLine,
	type AlgorithmTraceMarker,
	type AlgorithmTraceTone,
	type AlgorithmTraceZone,
	DEFAULT_TRACE_SVG_HEIGHT,
	DEFAULT_TRACE_SVG_WIDTH,
	TRACE_SVG_LAYOUT,
} from "./market-trace-types";

const BG_HEX = "#0b0e14";
const FUTURE_BG = "rgba(15, 23, 42, 0.45)";
const PRIMARY_HEX = "#6ca0ff";
const SECONDARY_HEX = "#64748b";
const GRID_COLOR = "rgba(148, 163, 184, 0.14)";
const NOW_COLOR = "rgba(148, 163, 184, 0.42)";
const LABEL_COLOR = "#64748b";

const TONE_HEX: Readonly<Record<AlgorithmTraceTone, string>> = {
	emerald: "#22c55e",
	sky: "#38bdf8",
	amber: "#f59e0b",
	rose: "#f43f5e",
	slate: "#94a3b8",
};

const TONE_BG: Readonly<Record<AlgorithmTraceTone, string>> = {
	emerald: "rgba(34, 197, 94, 0.16)",
	sky: "rgba(56, 189, 248, 0.14)",
	amber: "rgba(245, 158, 11, 0.14)",
	rose: "rgba(244, 63, 94, 0.15)",
	slate: "rgba(100, 116, 139, 0.14)",
};

const ZONE_FILL: Readonly<Record<AlgorithmTraceZone["kind"], string>> = {
	locked_pair_profit: "rgba(34, 197, 94, 0.11)",
	underwater_pair_spread: "rgba(244, 63, 94, 0.11)",
	hedge_profit_target: "rgba(34, 197, 94, 0.15)",
	adverse_risk: "rgba(244, 63, 94, 0.14)",
	extreme_odds_no_quote: "rgba(148, 163, 184, 0.08)",
	settlement_profit: "rgba(34, 197, 94, 0.14)",
};

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	if (value < 0) return 0;
	if (value > 1) return 1;
	return value;
}

function fmt(n: number): string {
	return (Math.round(n * 100) / 100).toFixed(2);
}

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function truncateLabel(value: string, maxLen: number): string {
	if (value.length <= maxLen) return value;
	return `${value.slice(0, Math.max(1, maxLen - 1))}…`;
}

function pad2(n: number): string {
	const v = Math.floor(Math.abs(n));
	return v < 10 ? `0${v}` : String(v);
}

/** Pure civil UTC date breakdown from epoch days (Howard Hinnant algorithm). No `Date`. */
function utcMonthDayFromEpochDay(epochDay: number): string {
	const MONTHS = [
		"Jan",
		"Feb",
		"Mar",
		"Apr",
		"May",
		"Jun",
		"Jul",
		"Aug",
		"Sep",
		"Oct",
		"Nov",
		"Dec",
	] as const;
	const z = epochDay + 719_468;
	const era = Math.floor(z >= 0 ? z / 146_097 : (z - 146_096) / 146_097);
	const doe = z - era * 146_097;
	const yoe = Math.floor(
		(doe -
			Math.floor(doe / 1460) +
			Math.floor(doe / 36524) -
			Math.floor(doe / 146096)) /
			365,
	);
	const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
	const mp = Math.floor((5 * doy + 2) / 153);
	const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
	const month = mp < 10 ? mp + 3 : mp - 9;
	return `${MONTHS[(month - 1) % 12] ?? "Jan"} ${day}`;
}

/** Pure integer UTC axis formatter — zero `new Date()` calls. */
export function formatTraceUtcAxis(tsMs: number, spanMs: number): string {
	const totalSec = Math.floor(tsMs / 1000);
	const epochDay = Math.floor(totalSec / 86_400);
	const secOfDay = totalSec - epochDay * 86_400;
	const hh = Math.floor(secOfDay / 3600);
	const mm = Math.floor((secOfDay % 3600) / 60);
	if (spanMs >= 36 * 3_600_000) {
		return `${utcMonthDayFromEpochDay(epochDay)} ${pad2(hh)}:${pad2(mm)}`;
	}
	return `${pad2(hh)}:${pad2(mm)}Z`;
}

function formatCentsTag(prob: number): string {
	const cents = Math.round(clamp01(prob) * 1000) / 10;
	return Number.isInteger(cents) ? `${cents}¢` : `${cents.toFixed(1)}¢`;
}

function dashForStyle(style: AlgorithmTraceLine["style"]): string {
	if (style === "dashed") return ' stroke-dasharray="6 4"';
	if (style === "dotted") return ' stroke-dasharray="2 3"';
	return "";
}

function markerFillColor(kind: AlgorithmTraceMarker["kind"]): string {
	switch (kind) {
		case "long_entry":
			return "#22c55e";
		case "opposite_leg_buy":
			return "#fb923c";
		case "long_exit":
			return "#ef4444";
		case "opposite_leg_sell":
			return "#14b8a6";
	}
}

function markerPointsUp(kind: AlgorithmTraceMarker["kind"]): boolean {
	return kind === "long_entry" || kind === "opposite_leg_sell";
}

function shortLineTag(
	line: AlgorithmTraceLine,
	tokenIds: readonly [string, string],
): string {
	const px = formatCentsTag(line.nativePrice);
	const isSecondary = line.tokenId !== null && line.tokenId === tokenIds[1];
	const leg = isSecondary
		? "B"
		: line.tokenId !== null && line.tokenId === tokenIds[0]
			? "A"
			: "";
	const verb = line.side === "SELL" ? "Ask" : "Bid";
	const equiv = isSecondary ? ` (≡${formatCentsTag(line.chartProbA)})` : "";
	switch (line.kind) {
		case "vwap_a":
			return `VWAP A ${px}`;
		case "vwap_b_equiv":
			return `VWAP B≡${formatCentsTag(line.chartProbA)} (${px})`;
		case "resting_order":
			return `${verb} ${leg ? `${leg} ` : ""}${px}${equiv}`;
		case "desired_quote":
			return `Plan ${verb} ${leg ? `${leg} ` : ""}${px}${equiv}`;
		case "desired_hedge_target":
			return `HEDGE ≡${formatCentsTag(line.chartProbA)}`;
		case "desired_sell":
			return `SELL ${px}`;
		case "settlement_target":
			return `SETTLE ${px}`;
		case "quoting_band_min":
			return `MIN ${px}`;
		case "quoting_band_max":
			return `MAX ${px}`;
	}
}

function exitMechanismBadge(
	mechanism: AlgorithmMarketTrace["exitMechanism"],
): string {
	switch (mechanism) {
		case "paired_opposite_buy_to_settlement":
			return "Paired opposite BUY -> settlement";
		case "hold_to_settlement":
			return "Hold to settlement ($1.00)";
		case "literal_sell":
			return "Literal SELL";
		case "none":
			return "No exit mechanism";
	}
}

export interface RenderTraceSvgOptions {
	readonly width?: number;
	readonly height?: number;
}

/**
 * Render a byte-stable TradingView-style SVG from a canonical `AlgorithmMarketTrace`.
 */
export function renderAlgorithmMarketTraceSvg(
	trace: AlgorithmMarketTrace,
	options: RenderTraceSvgOptions = {},
): string {
	const width = Math.max(
		360,
		Math.floor(options.width ?? DEFAULT_TRACE_SVG_WIDTH),
	);
	const height = Math.max(
		240,
		Math.floor(options.height ?? DEFAULT_TRACE_SVG_HEIGHT),
	);

	const padLeft = TRACE_SVG_LAYOUT.padLeft;
	const padTop = TRACE_SVG_LAYOUT.padTop;
	const padBottom = TRACE_SVG_LAYOUT.padBottom;
	const padRight = TRACE_SVG_LAYOUT.padRight;
	const timeline = trace.positionTimeline ?? [];
	const hasPnlSubpane = timeline.length > 0;
	const pnlSubpaneH = hasPnlSubpane ? TRACE_SVG_LAYOUT.pnlSubpaneHeight : 0;
	const pnlGap = hasPnlSubpane ? TRACE_SVG_LAYOUT.pnlSubpaneGap : 0;
	const totalPlotW = Math.max(120, width - padLeft - padRight);
	const plotH = Math.max(
		100,
		height - padTop - padBottom - pnlSubpaneH - pnlGap,
	);
	const histW = totalPlotW * TRACE_SVG_LAYOUT.historyFraction;
	const nowX = padLeft + histW;
	const rightEdgeX = padLeft + totalPlotW;
	const futureW = rightEdgeX - nowX;

	const startMs = Math.min(trace.windowStartMs, trace.windowEndMs);
	const spanMs = Math.max(1_000, trace.windowEndMs - startMs);

	const xForTs = (tsMs: number) => {
		const frac = Math.min(1, Math.max(0, (tsMs - startMs) / spanMs));
		return padLeft + frac * histW;
	};
	const yForProb = (p: number) => padTop + (1 - clamp01(p)) * plotH;

	const parts: string[] = [];
	const gradId = "algoTracePrimaryFill";
	const clipHistId = "algoTraceHistClip";

	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(`Deterministic algorithm trace for ${trace.marketTitle}`)}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">`,
	);
	parts.push("<defs>");
	parts.push(
		`<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${PRIMARY_HEX}" stop-opacity="0.22"/><stop offset="70%" stop-color="${PRIMARY_HEX}" stop-opacity="0.04"/><stop offset="100%" stop-color="${PRIMARY_HEX}" stop-opacity="0"/></linearGradient>`,
	);
	parts.push(
		`<clipPath id="${clipHistId}"><rect x="${fmt(padLeft)}" y="${fmt(padTop)}" width="${fmt(histW)}" height="${fmt(plotH)}"/></clipPath>`,
	);
	parts.push("</defs>");

	// Background + Future Standing Zone tint
	parts.push(
		`<rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="${BG_HEX}"/>`,
	);
	parts.push(
		`<rect x="${fmt(nowX)}" y="${fmt(padTop)}" width="${fmt(futureW)}" height="${fmt(plotH)}" fill="${FUTURE_BG}"/>`,
	);

	// TradingView stepped Position Box (anchored strictly from each step's entry tsMs -> next step / NOW)
	if (hasPnlSubpane) {
		for (let i = 0; i < timeline.length; i++) {
			const step = timeline[i];
			if (!step || step.preferredDirection === "flat") continue;
			const nextStep = timeline[i + 1];
			const x1 = Math.max(padLeft, xForTs(step.tsMs));
			const x2 = nextStep
				? Math.min(nowX, Math.max(x1, xForTs(nextStep.tsMs)))
				: nowX;
			const boxW = x2 - x1;
			if (boxW < 0.5) continue;

			if (
				step.preferredDirection === "locked_profit" ||
				step.preferredDirection === "locked_loss"
			) {
				const isProfit = step.preferredDirection === "locked_profit";
				parts.push(
					`<rect x="${fmt(x1)}" y="${fmt(padTop)}" width="${fmt(boxW)}" height="${fmt(plotH)}" fill="${isProfit ? "rgba(34,197,94,0.12)" : "rgba(244,63,94,0.12)"}"/>`,
				);
				continue;
			}

			const rawBe = step.breakevenProbA;
			if (rawBe === null || !Number.isFinite(rawBe)) continue;
			if (rawBe < 0 || rawBe > 1) {
				// Guaranteed profit or loss across [0, 1] — never clamp to a fake breakeven line!
				const isAlwaysProfit =
					(step.preferredDirection === "up" && rawBe < 0) ||
					(step.preferredDirection === "down" && rawBe > 1);
				parts.push(
					`<rect x="${fmt(x1)}" y="${fmt(padTop)}" width="${fmt(boxW)}" height="${fmt(plotH)}" fill="${isAlwaysProfit ? "rgba(34,197,94,0.11)" : "rgba(244,63,94,0.11)"}"/>`,
				);
				continue;
			}

			const yBe = yForProb(rawBe);
			const greenTop = step.preferredDirection === "up" ? padTop : yBe;
			const greenH =
				step.preferredDirection === "up"
					? Math.max(0, yBe - padTop)
					: Math.max(0, padTop + plotH - yBe);
			const redTop = step.preferredDirection === "up" ? yBe : padTop;
			const redH =
				step.preferredDirection === "up"
					? Math.max(0, padTop + plotH - yBe)
					: Math.max(0, yBe - padTop);

			if (greenH > 0) {
				parts.push(
					`<rect x="${fmt(x1)}" y="${fmt(greenTop)}" width="${fmt(boxW)}" height="${fmt(greenH)}" fill="rgba(34,197,94,0.14)"/>`,
				);
			}
			if (redH > 0) {
				parts.push(
					`<rect x="${fmt(x1)}" y="${fmt(redTop)}" width="${fmt(boxW)}" height="${fmt(redH)}" fill="rgba(244,63,94,0.12)"/>`,
				);
			}
			parts.push(
				`<line x1="${fmt(x1)}" y1="${fmt(yBe)}" x2="${fmt(x2)}" y2="${fmt(yBe)}" stroke="rgba(226,232,240,0.68)" stroke-width="1.2"/>`,
			);
			// Dashed diagonal from active entry breakeven to live endpoint on the last step
			if (!nextStep && trace.currentMidA !== null) {
				const yLive = yForProb(trace.currentMidA);
				const livePnl = computeTrackingPnlAtPrice(step, trace.currentMidA);
				const diagColor =
					livePnl >= 0 ? "rgba(134,239,172,0.8)" : "rgba(253,164,175,0.8)";
				parts.push(
					`<line x1="${fmt(x1)}" y1="${fmt(yBe)}" x2="${fmt(nowX)}" y2="${fmt(yLive)}" stroke="${diagColor}" stroke-width="1.1" stroke-dasharray="4 3"/>`,
				);
				// Compact BE badge inside the history box (right-aligned to NOW) so it never crowds future standing rails
				parts.push(
					`<text x="${fmt(nowX - 6)}" y="${fmt(Math.max(padTop + 10, Math.min(padTop + plotH - 6, yBe - 3)))}" fill="#cbd5e1" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" font-weight="600" text-anchor="end">BE ${escapeXml(formatCentsTag(rawBe))}</text>`,
				);
			}
		}
	}

	// Highlighted zones (rendered behind grid and price traces) with de-overlapped labels
	const placedZoneLabels: Array<{ scope: "full" | "future"; y: number }> = [];
	for (const zone of trace.zones) {
		const yTop = yForProb(Math.max(zone.minProbA, zone.maxProbA));
		const yBot = yForProb(Math.min(zone.minProbA, zone.maxProbA));
		const zH = Math.max(2, yBot - yTop);
		const zX = zone.scope === "future" ? nowX : padLeft;
		const zW = zone.scope === "future" ? futureW : totalPlotW;
		const fill = ZONE_FILL[zone.kind];
		const stroke =
			zone.scope === "future"
				? zone.tone === "emerald"
					? "rgba(34, 197, 94, 0.40)"
					: zone.tone === "rose"
						? "rgba(244, 63, 94, 0.40)"
						: "rgba(148, 163, 184, 0.25)"
				: "none";
		parts.push(
			`<rect x="${fmt(zX)}" y="${fmt(yTop)}" width="${fmt(zW)}" height="${fmt(zH)}" fill="${fill}"${stroke !== "none" ? ` stroke="${stroke}" stroke-width="1"` : ""}/>`,
		);
		if (zone.label && zH >= 14) {
			const labelColor =
				zone.tone === "emerald"
					? "#86efac"
					: zone.tone === "rose"
						? "#fda4af"
						: "#94a3b8";
			const labelX = zone.scope === "future" ? nowX + 8 : padLeft + 8;
			let labelY =
				zone.kind === "adverse_risk" && zH >= 28
					? yBot - 6
					: yTop + Math.min(13, zH / 2 + 3.5);
			const maxTries = 6;
			let tries = 0;
			while (
				tries < maxTries &&
				placedZoneLabels.some(
					(p) => p.scope === zone.scope && Math.abs(p.y - labelY) < 13,
				)
			) {
				labelY = zone.kind === "adverse_risk" ? labelY - 13 : labelY + 13;
				tries += 1;
			}
			const clampedLabelY = Math.max(
				padTop + 11,
				Math.min(padTop + plotH - 5, labelY),
			);
			const stillCollides = placedZoneLabels.some(
				(p) => p.scope === zone.scope && Math.abs(p.y - clampedLabelY) < 12,
			);
			if (!stillCollides) {
				placedZoneLabels.push({ scope: zone.scope, y: clampedLabelY });
				const text = truncateLabel(
					zone.label,
					zone.scope === "future" ? 28 : 42,
				);
				if (zone.scope === "future") {
					const bgW = Math.min(futureW - 10, text.length * 5.8 + 10);
					parts.push(
						`<rect x="${fmt(labelX - 4)}" y="${fmt(clampedLabelY - 9.5)}" width="${fmt(bgW)}" height="13" rx="3" fill="rgba(10,13,18,0.84)"/>`,
					);
				}
				parts.push(
					`<text x="${fmt(labelX)}" y="${fmt(clampedLabelY)}" fill="${labelColor}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" font-weight="600" opacity="0.95">${escapeXml(text)}</text>`,
				);
			}
		}
	}

	// Horizontal dashed 0/25/50/75/100% grid + right-edge percentage scale
	for (const pct of [0, 25, 50, 75, 100]) {
		const y = yForProb(pct / 100);
		parts.push(
			`<line x1="${fmt(padLeft)}" y1="${fmt(y)}" x2="${fmt(rightEdgeX)}" y2="${fmt(y)}" stroke="${GRID_COLOR}" stroke-width="1" stroke-dasharray="2 4"/>`,
		);
	}
	// Right-edge faint axis ticks inside plot border for clean TradingView feel
	for (const pct of [0, 25, 50, 75, 100]) {
		const y = yForProb(pct / 100);
		parts.push(
			`<text x="${fmt(rightEdgeX - 4)}" y="${fmt(y - 3)}" fill="${LABEL_COLOR}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9" text-anchor="end" opacity="0.65">${pct}%</text>`,
		);
	}

	// X-axis UTC ticks inside history window
	const axisLabelY = hasPnlSubpane
		? padTop + plotH + pnlGap + pnlSubpaneH + 14
		: padTop + plotH + 15;
	const tickCount = 4;
	for (let i = 1; i <= tickCount; i++) {
		const frac = i / (tickCount + 1);
		const x = padLeft + histW * frac;
		const ts = startMs + spanMs * frac;
		parts.push(
			`<line x1="${fmt(x)}" y1="${fmt(padTop)}" x2="${fmt(x)}" y2="${fmt(padTop + plotH)}" stroke="rgba(148,163,184,0.06)" stroke-width="1"/>`,
		);
		parts.push(
			`<text x="${fmt(x)}" y="${fmt(axisLabelY)}" fill="${LABEL_COLOR}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" text-anchor="middle">${escapeXml(formatTraceUtcAxis(ts, spanMs))}</text>`,
		);
	}

	// Secondary line dims slightly when the TradingView position box is active
	const secondaryOpacity = hasPnlSubpane ? "0.42" : "0.82";
	// Price curves clipped to history region
	if (trace.priceSeries.length >= 2) {
		const primaryCoords = trace.priceSeries.map(
			(pt) => `${fmt(xForTs(pt.tsMs))},${fmt(yForProb(pt.mid))}`,
		);
		const secondaryCoords = trace.priceSeries.map(
			(pt) => `${fmt(xForTs(pt.tsMs))},${fmt(yForProb(1 - pt.mid))}`,
		);
		const firstPt = trace.priceSeries[0] as { tsMs: number; mid: number };
		const lastPt = trace.priceSeries[trace.priceSeries.length - 1] as {
			tsMs: number;
			mid: number;
		};
		const areaD = `M${primaryCoords.join(" L")} L${fmt(xForTs(lastPt.tsMs))},${fmt(padTop + plotH)} L${fmt(xForTs(firstPt.tsMs))},${fmt(padTop + plotH)} Z`;
		parts.push(`<g clip-path="url(#${clipHistId})">`);
		parts.push(`<path d="${areaD}" fill="url(#${gradId})"/>`);
		parts.push(
			`<polyline points="${secondaryCoords.join(" ")}" fill="none" stroke="${SECONDARY_HEX}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" opacity="${secondaryOpacity}"/>`,
		);
		parts.push(
			`<polyline points="${primaryCoords.join(" ")}" fill="none" stroke="${PRIMARY_HEX}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`,
		);
		parts.push("</g>");
	} else if (trace.currentMidA !== null) {
		const yA = yForProb(trace.currentMidA);
		const yB = yForProb(1 - trace.currentMidA);
		parts.push(
			`<line x1="${fmt(padLeft)}" y1="${fmt(yB)}" x2="${fmt(nowX)}" y2="${fmt(yB)}" stroke="${SECONDARY_HEX}" stroke-width="1.4" opacity="0.7"/>`,
		);
		parts.push(
			`<line x1="${fmt(padLeft)}" y1="${fmt(yA)}" x2="${fmt(nowX)}" y2="${fmt(yA)}" stroke="${PRIMARY_HEX}" stroke-width="2.0" opacity="0.9"/>`,
		);
	}

	// Horizontal reference / standing order / target lines + de-overlapped right-edge TradingView price tags
	const pillCandidates: Array<{
		readonly line: AlgorithmTraceLine;
		readonly y: number;
		labelY: number;
	}> = [];
	for (const line of trace.lines) {
		const y = yForProb(line.chartProbA);
		const xStart = line.extendsFuture ? nowX : padLeft;
		const xEnd = rightEdgeX;
		const color = TONE_HEX[line.tone];
		const strokeW =
			line.kind === "desired_hedge_target" ||
			line.kind === "desired_sell" ||
			line.kind === "resting_order"
				? 2.0
				: line.kind === "desired_quote" || line.kind === "settlement_target"
					? 1.7
					: 1.3;
		const dash = dashForStyle(line.style);
		const opacity =
			line.kind === "quoting_band_min" || line.kind === "quoting_band_max"
				? 0.55
				: 0.92;
		parts.push(
			`<line x1="${fmt(xStart)}" y1="${fmt(y)}" x2="${fmt(xEnd)}" y2="${fmt(y)}" stroke="${color}" stroke-width="${strokeW}" stroke-opacity="${opacity}"${dash}/>`,
		);
		if (!line.extendsFuture) {
			// Also highlight subtle span inside history plot for VWAP traces
			parts.push(
				`<line x1="${fmt(padLeft)}" y1="${fmt(y)}" x2="${fmt(nowX)}" y2="${fmt(y)}" stroke="${color}" stroke-width="1" stroke-opacity="0.35"${dash}/>`,
			);
		}
		pillCandidates.push({ line, y, labelY: y });
	}

	// Deterministic vertical de-overlapping for right-edge price-tag pills
	const PILL_H = 18;
	const MIN_GAP = 20;
	pillCandidates.sort(
		(a, b) =>
			a.y - b.y || (a.line.id < b.line.id ? -1 : a.line.id > b.line.id ? 1 : 0),
	);
	let prevY = padTop - MIN_GAP;
	for (const item of pillCandidates) {
		const clamped = Math.max(
			padTop + PILL_H / 2,
			Math.min(padTop + plotH - PILL_H / 2, item.y),
		);
		item.labelY = Math.max(clamped, prevY + MIN_GAP);
		prevY = item.labelY;
	}
	// Push back up if bottom overflowed
	const maxLabelY = padTop + plotH - PILL_H / 2;
	if (
		pillCandidates.length > 0 &&
		(pillCandidates[pillCandidates.length - 1]?.labelY ?? 0) > maxLabelY
	) {
		let nextMax = maxLabelY;
		for (let i = pillCandidates.length - 1; i >= 0; i--) {
			const item = pillCandidates[i];
			if (!item) continue;
			item.labelY = Math.min(item.labelY, nextMax);
			nextMax = item.labelY - MIN_GAP;
		}
	}

	for (const item of pillCandidates) {
		const { line, y, labelY } = item;
		const color = TONE_HEX[line.tone];
		const bg = TONE_BG[line.tone];
		const px = rightEdgeX + 8;
		const pw = padRight - 14;
		if (Math.abs(labelY - y) > 2) {
			parts.push(
				`<line x1="${fmt(rightEdgeX)}" y1="${fmt(y)}" x2="${fmt(px)}" y2="${fmt(labelY)}" stroke="${color}" stroke-width="0.9" stroke-opacity="0.5"/>`,
			);
		}
		parts.push(
			`<rect x="${fmt(px)}" y="${fmt(labelY - PILL_H / 2)}" width="${fmt(pw)}" height="${PILL_H}" rx="4" fill="${bg}" stroke="${color}" stroke-width="1"/>`,
		);
		parts.push(
			`<text x="${fmt(px + 6)}" y="${fmt(labelY + 3.5)}" fill="#f8fafc" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5" font-weight="600">${escapeXml(truncateLabel(shortLineTag(line, trace.tokenIds), 24))}</text>`,
		);
	}

	// Vertical NOW divider line separating realized history from future standing orders
	parts.push(
		`<line x1="${fmt(nowX)}" y1="${fmt(padTop)}" x2="${fmt(nowX)}" y2="${fmt(padTop + plotH)}" stroke="${NOW_COLOR}" stroke-width="1.2" stroke-dasharray="4 3"/>`,
	);
	parts.push(
		`<rect x="${fmt(nowX - 18)}" y="${fmt(axisLabelY - 11)}" width="36" height="15" rx="3" fill="rgba(56,189,248,0.16)" stroke="rgba(56,189,248,0.45)" stroke-width="0.8"/>`,
	);
	parts.push(
		`<text x="${fmt(nowX)}" y="${fmt(axisLabelY - 0.5)}" fill="#7dd3fc" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" font-weight="700" text-anchor="middle">NOW</text>`,
	);
	parts.push(
		`<text x="${fmt(nowX + futureW / 2)}" y="${fmt(axisLabelY)}" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9" text-anchor="middle" opacity="0.8">STANDING / TARGET</text>`,
	);

	// Current live dot at NOW divider
	if (trace.currentMidA !== null) {
		const yA = yForProb(trace.currentMidA);
		const yB = yForProb(1 - trace.currentMidA);
		parts.push(
			`<circle cx="${fmt(nowX)}" cy="${fmt(yB)}" r="3.4" fill="#94a3b8" stroke="${BG_HEX}" stroke-width="1.2"/>`,
		);
		parts.push(
			`<circle cx="${fmt(nowX)}" cy="${fmt(yA)}" r="7" fill="rgba(108,160,255,0.25)"/>`,
		);
		parts.push(
			`<circle cx="${fmt(nowX)}" cy="${fmt(yA)}" r="3.8" fill="#dbeafe" stroke="${PRIMARY_HEX}" stroke-width="1.6"/>`,
		);
	}

	// TradingView-style execution markers (BUY A ▲, BUY B ≡ Short A ▼ + pair tick, SELL ▼/▲)
	const placedLabels: Array<{ x: number; y: number }> = [];
	for (const marker of trace.markers) {
		const x = xForTs(marker.tsMs);
		const y = yForProb(marker.chartProbA);
		const color = markerFillColor(marker.kind);
		const up = markerPointsUp(marker.kind);

		if (marker.secondaryProbB !== null) {
			const yB = yForProb(marker.secondaryProbB);
			parts.push(
				`<line x1="${fmt(x)}" y1="${fmt(y)}" x2="${fmt(x)}" y2="${fmt(yB)}" stroke="${color}" stroke-width="0.9" stroke-dasharray="2 3" opacity="0.4"/>`,
			);
			parts.push(
				`<circle cx="${fmt(x)}" cy="${fmt(yB)}" r="2.1" fill="${color}" opacity="0.72"/>`,
			);
		}

		const triD = up
			? `M${fmt(x)},${fmt(y - 6)} L${fmt(x - 5.5)},${fmt(y + 4.5)} L${fmt(x + 5.5)},${fmt(y + 4.5)} Z`
			: `M${fmt(x)},${fmt(y + 6)} L${fmt(x - 5.5)},${fmt(y - 4.5)} L${fmt(x + 5.5)},${fmt(y - 4.5)} Z`;
		parts.push(
			`<path d="${triD}" fill="${color}" stroke="#0b0e14" stroke-width="1.2"/>`,
		);

		// Greedy non-overlapping price micro-tag near marker
		const tagY = up ? y - 12 : y + 15;
		const collides = placedLabels.some(
			(p) => Math.abs(p.x - x) < 42 && Math.abs(p.y - tagY) < 13,
		);
		if (!collides && tagY > padTop + 8 && tagY < padTop + plotH - 4) {
			placedLabels.push({ x, y: tagY });
			parts.push(
				`<text x="${fmt(x)}" y="${fmt(tagY)}" fill="${color}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" font-weight="700" text-anchor="middle">${escapeXml(`${formatCentsTag(marker.nativePrice)}`)}</text>`,
			);
		}
	}

	// Empty price history honest indicator
	if (trace.priceSeries.length === 0 && trace.markers.length === 0) {
		parts.push(
			`<text x="${fmt(padLeft + histW / 2)}" y="${fmt(padTop + plotH / 2)}" fill="#64748b" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" text-anchor="middle">No saved price history or fills yet</text>`,
		);
	}

	// Top header strip (outcomes + title + honest price source note)
	const headerTitle = truncateLabel(trace.marketTitle, 52);
	parts.push(
		`<text x="${fmt(padLeft)}" y="18" fill="#f1f5f9" font-size="12.5" font-weight="600">${escapeXml(headerTitle)}</text>`,
	);
	const legendItems = [
		`A: ${truncateLabel(trace.outcomes[0], 20)}`,
		`B: ${truncateLabel(trace.outcomes[1], 20)}`,
		`${trace.summary.buyFillsCount}B/${trace.summary.sellFillsCount}S fills`,
		`${trace.summary.restingOrdersCount} resting`,
		`${trace.summary.desiredQuotesCount} desired`,
	];
	if (trace.dataQuality.priceSeriesSource === "execution_prices") {
		legendItems.push("price_history_unavailable (fill trace)");
	} else if (trace.dataQuality.priceSeriesSource === "none") {
		legendItems.push("price_history_unavailable");
	}
	parts.push(
		`<text x="${fmt(padLeft)}" y="32" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="9.5">${escapeXml(legendItems.join("  ·  "))}</text>`,
	);

	// Top-right locked edge / status pill
	if (trace.summary.lockedEdgeCents !== null) {
		const edge = trace.summary.lockedEdgeCents;
		const edgeColor = edge >= 0 ? "#22c55e" : "#f43f5e";
		const edgeBg =
			edge >= 0 ? "rgba(34, 197, 94, 0.14)" : "rgba(244, 63, 94, 0.14)";
		const edgeText = `${edge >= 0 ? "+" : ""}${edge.toFixed(1)}¢/pair`;
		parts.push(
			`<rect x="${fmt(width - padRight + 8)}" y="10" width="${fmt(padRight - 14)}" height="20" rx="5" fill="${edgeBg}" stroke="${edgeColor}" stroke-width="1"/>`,
		);
		parts.push(
			`<text x="${fmt(width - padRight + 8 + (padRight - 14) / 2)}" y="23.5" fill="${edgeColor}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="700" text-anchor="middle">${escapeXml(edgeText)}</text>`,
		);
	}

	// Bottom contract watermark
	const watermark = `${trace.algorithmId}${trace.engineVersion ? ` · ${trace.engineVersion}` : ""} · ${exitMechanismBadge(trace.exitMechanism)}`;
	parts.push(
		`<text x="${fmt(width - 12)}" y="${fmt(height - 7)}" fill="#475569" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5" text-anchor="end">${escapeXml(watermark)}</text>`,
	);

	parts.push(
		`<text x="${fmt(padLeft)}" y="${fmt(height - 7)}" fill="#475569" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8.5">algo-market-trace/v1 · deterministic SVG</text>`,
	);

	// Synced Tracking P&L ($) sub-pane below the probability plot
	if (hasPnlSubpane) {
		const pTop = padTop + plotH + pnlGap;
		const pBot = pTop + pnlSubpaneH;
		const pPts: Array<{ x: number; y: number; pnl: number }> = [];
		let sIdx = 0;
		for (const pt of trace.priceSeries) {
			while (
				sIdx + 1 < timeline.length &&
				(timeline[sIdx + 1]?.tsMs ?? Infinity) <= pt.tsMs
			) {
				sIdx += 1;
			}
			const step = timeline[sIdx];
			if (!step || pt.tsMs < (timeline[0]?.tsMs ?? 0)) {
				pPts.push({ x: xForTs(pt.tsMs), y: 0, pnl: 0 });
				continue;
			}
			pPts.push({
				x: xForTs(pt.tsMs),
				y: 0,
				pnl: computeTrackingPnlAtPrice(step, pt.mid),
			});
		}
		const lastPriceTs =
			trace.priceSeries.length > 0
				? (trace.priceSeries[trace.priceSeries.length - 1]?.tsMs ?? -Infinity)
				: -Infinity;
		const lastStep = timeline[timeline.length - 1];
		if (lastStep && trace.currentMidA !== null) {
			const liveVal = computeTrackingPnlAtPrice(lastStep, trace.currentMidA);
			if (pPts.length === 0) {
				pPts.push({ x: xForTs(lastStep.tsMs), y: 0, pnl: liveVal });
				pPts.push({ x: nowX, y: 0, pnl: liveVal });
			} else if (lastPriceTs < lastStep.tsMs) {
				const stepX = xForTs(lastStep.tsMs);
				pPts.push({ x: stepX, y: 0, pnl: liveVal });
				if (Math.abs(nowX - stepX) >= 0.5) {
					pPts.push({ x: nowX, y: 0, pnl: liveVal });
				}
			} else {
				const prevX = pPts[pPts.length - 1]?.x ?? padLeft;
				if (Math.abs(nowX - prevX) >= 0.5 || pPts.length === 1) {
					pPts.push({ x: nowX, y: 0, pnl: liveVal });
				}
			}
		}
		const maxAbs = Math.max(1, ...pPts.map((p) => Math.abs(p.pnl)));
		const yForPnl = (v: number) =>
			pTop + pnlSubpaneH / 2 - (v / maxAbs) * (pnlSubpaneH / 2 - 6);
		const zeroY = yForPnl(0);
		parts.push(
			`<rect x="${fmt(padLeft)}" y="${fmt(pTop)}" width="${fmt(totalPlotW)}" height="${fmt(pnlSubpaneH)}" rx="4" fill="rgba(15,23,42,0.55)" stroke="rgba(148,163,184,0.12)" stroke-width="0.8"/>`,
		);
		parts.push(
			`<line x1="${fmt(padLeft)}" y1="${fmt(zeroY)}" x2="${fmt(rightEdgeX)}" y2="${fmt(zeroY)}" stroke="rgba(148,163,184,0.28)" stroke-width="0.8" stroke-dasharray="2 3"/>`,
		);
		parts.push(
			`<text x="${fmt(padLeft + 6)}" y="${fmt(pTop + 10)}" fill="#64748b" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="8" font-weight="600">TRACKING P&amp;L</text>`,
		);
		if (pPts.length >= 2) {
			const lastPnl = pPts[pPts.length - 1]?.pnl ?? 0;
			const strokeColor = lastPnl >= 0 ? "#22c55e" : "#f43f5e";
			const fillColor =
				lastPnl >= 0 ? "rgba(34,197,94,0.18)" : "rgba(244,63,94,0.18)";
			const coords = pPts.map((p) => `${fmt(p.x)},${fmt(yForPnl(p.pnl))}`);
			const firstX = pPts[0]?.x ?? padLeft;
			const lastX = pPts[pPts.length - 1]?.x ?? nowX;
			const areaD = `M${fmt(firstX)},${fmt(zeroY)} L${coords.join(" L")} L${fmt(lastX)},${fmt(zeroY)} Z`;
			parts.push(`<path d="${areaD}" fill="${fillColor}"/>`);
			parts.push(
				`<polyline points="${coords.join(" ")}" fill="none" stroke="${strokeColor}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`,
			);
			const sign = lastPnl > 0 ? "+" : lastPnl < 0 ? "-" : "";
			parts.push(
				`<text x="${fmt(rightEdgeX + 10)}" y="${fmt((pTop + pBot) / 2 + 3.5)}" fill="${strokeColor}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10.5" font-weight="700">${escapeXml(`${sign}$${Math.abs(lastPnl).toFixed(2)}`)}</text>`,
			);
		}
	}

	parts.push("</svg>");
	return parts.join("");
}
