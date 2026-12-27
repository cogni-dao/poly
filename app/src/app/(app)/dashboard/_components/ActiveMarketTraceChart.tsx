// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/ActiveMarketTraceChart`
 * Purpose: Client viewer for the server-generated deterministic TradingView-style
 *   algorithm trace SVG (`algo-market-trace/v1`).
 * Scope: Imports types and layout constants ONLY from
 *   `@/features/algorithms/market-trace-types` (zero `node:*` imports in client
 *   bundle). Renders the exact server SVG bytes via an isolated data-URI `<img>`
 *   inside a reserved aspect-ratio box (`CLS <= 0.1`), plus lightweight hover
 *   tooltips mapped from `trace.markers` / `trace.lines`, Download `.svg`, and
 *   content-addressed SHA copy.
 * Links: work/items/task.1791071342
 * @public
 */

"use client";

import { Check, Copy, Download } from "lucide-react";
import Image from "next/image";
import { type ReactElement, useMemo, useState } from "react";
import {
	type AlgorithmMarketTrace,
	type AlgorithmTraceLine,
	type AlgorithmTraceMarker,
	DEFAULT_TRACE_SVG_HEIGHT,
	DEFAULT_TRACE_SVG_WIDTH,
	TRACE_SVG_LAYOUT,
} from "@/features/algorithms/market-trace-types";
import { cn } from "@/shared/util/cn";

type TooltipState =
	| {
			kind: "marker";
			xPct: number;
			yPct: number;
			item: AlgorithmTraceMarker;
	  }
	| {
			kind: "line";
			xPct: number;
			yPct: number;
			item: AlgorithmTraceLine;
	  };

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.min(1, Math.max(0, value));
}

function formatCents(prob: number): string {
	const c = Math.round(clamp01(prob) * 1000) / 10;
	return Number.isInteger(c) ? `${c}¢` : `${c.toFixed(1)}¢`;
}

function formatUtcShort(tsMs: number): string {
	const d = new Date(tsMs);
	const hh = String(d.getUTCHours()).padStart(2, "0");
	const mm = String(d.getUTCMinutes()).padStart(2, "0");
	return `${hh}:${mm}Z`;
}

function shortDigest(digest: string): string {
	const hex = digest.replace(/^sha256:/, "");
	return `sha256:${hex.slice(0, 8)}…${hex.slice(-4)}`;
}

export function ActiveMarketTraceChart({
	trace,
	traceDigest,
	svg,
	imageSha256,
	width = DEFAULT_TRACE_SVG_WIDTH,
	height = DEFAULT_TRACE_SVG_HEIGHT,
	compact = false,
}: {
	trace: AlgorithmMarketTrace;
	traceDigest: string;
	svg: string;
	imageSha256: string;
	width?: number;
	height?: number;
	compact?: boolean;
}): ReactElement {
	const [tooltip, setTooltip] = useState<TooltipState | null>(null);
	const [copied, setCopied] = useState(false);

	const imgSrc = useMemo(
		() => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
		[svg],
	);

	const geometry = useMemo(() => {
		const totalPlotW = Math.max(
			120,
			width - TRACE_SVG_LAYOUT.padLeft - TRACE_SVG_LAYOUT.padRight,
		);
		const hasPnlSubpane = (trace.positionTimeline?.length ?? 0) > 0;
		const pnlSubpaneH = hasPnlSubpane ? TRACE_SVG_LAYOUT.pnlSubpaneHeight : 0;
		const pnlGap = hasPnlSubpane ? TRACE_SVG_LAYOUT.pnlSubpaneGap : 0;
		const plotH = Math.max(
			100,
			height -
				TRACE_SVG_LAYOUT.padTop -
				TRACE_SVG_LAYOUT.padBottom -
				pnlSubpaneH -
				pnlGap,
		);
		const histW = totalPlotW * TRACE_SVG_LAYOUT.historyFraction;
		const nowX = TRACE_SVG_LAYOUT.padLeft + histW;
		const rightEdgeX = TRACE_SVG_LAYOUT.padLeft + totalPlotW;
		const startMs = Math.min(trace.windowStartMs, trace.windowEndMs);
		const spanMs = Math.max(1_000, trace.windowEndMs - startMs);

		const markers = trace.markers.map((item) => {
			const frac = Math.min(1, Math.max(0, (item.tsMs - startMs) / spanMs));
			const x = TRACE_SVG_LAYOUT.padLeft + frac * histW;
			const y =
				TRACE_SVG_LAYOUT.padTop + (1 - clamp01(item.chartProbA)) * plotH;
			return {
				item,
				xPct: (x / width) * 100,
				yPct: (y / height) * 100,
			};
		});

		const lines = trace.lines.map((item) => {
			const xStart = item.extendsFuture ? nowX : TRACE_SVG_LAYOUT.padLeft;
			const y =
				TRACE_SVG_LAYOUT.padTop + (1 - clamp01(item.chartProbA)) * plotH;
			return {
				item,
				leftPct: (xStart / width) * 100,
				widthPct: ((rightEdgeX - xStart) / width) * 100,
				yPct: (y / height) * 100,
			};
		});

		return { markers, lines };
	}, [trace, width, height]);

	function handleDownload() {
		const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement("a");
		const shortCond = trace.conditionId.slice(0, 10);
		anchor.href = url;
		anchor.download = `algo-trace-${shortCond}-${imageSha256.replace(/^sha256:/, "").slice(0, 8)}.svg`;
		anchor.click();
		window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
	}

	async function handleCopySha() {
		try {
			await navigator.clipboard.writeText(imageSha256);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1_600);
		} catch {
			// Clipboard API may be unavailable in restricted contexts.
		}
	}

	const quality = trace.dataQuality;
	const isTruncated = quality.fillsTruncated || quality.tradesTruncated;

	return (
		<div className="space-y-2">
			{/* Top utility bar: minimal icon strip in compact mode; full source badges otherwise */}
			<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
				<div className="flex flex-wrap items-center gap-1.5">
					{!compact ? (
						<>
							<span className="rounded border border-slate-700/80 bg-slate-900/70 px-2 py-0.5 font-mono text-[11px] text-slate-300">
								{trace.schemaVersion}
							</span>
							<span className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[11px] text-sky-300">
								fills: {quality.fillSource}
							</span>
							<span
								className={cn(
									"rounded border px-2 py-0.5 font-mono text-[11px]",
									quality.priceSeriesSource === "market_price_history"
										? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
										: "border-amber-500/35 bg-amber-500/10 text-amber-300",
								)}
							>
								{quality.priceSeriesSource === "market_price_history"
									? `prices: DB (${quality.priceSeriesPoints})`
									: quality.priceSeriesSource === "execution_prices"
										? "price_history_unavailable · fill trace"
										: "price_history_unavailable"}
							</span>
						</>
					) : null}
					{isTruncated ? (
						<span className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 font-mono text-[11px] text-rose-200">
							truncated (holdings withheld)
						</span>
					) : null}
					{!compact && quality.restingOrdersTruncated ? (
						<span className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] text-amber-200">
							resting orders capped
						</span>
					) : null}
				</div>

				<div className="flex items-center gap-1">
					<button
						type="button"
						onClick={handleCopySha}
						aria-label={copied ? "SVG SHA copied" : "Copy SVG SHA-256"}
						title={`image.sha256: ${imageSha256}\ntrace_digest: ${traceDigest}`}
						className={cn(
							"inline-flex items-center gap-1 rounded border border-white/[0.08] bg-white/[0.03] font-mono text-[11px] text-slate-400 transition-colors hover:border-white/20 hover:text-slate-100",
							compact ? "p-1" : "px-2 py-1",
						)}
					>
						{copied ? (
							<Check className="size-3 text-emerald-400" />
						) : (
							<Copy className="size-3" />
						)}
						{!compact ? <span>{shortDigest(imageSha256)}</span> : null}
					</button>
					<button
						type="button"
						onClick={handleDownload}
						aria-label="Download deterministic SVG"
						title="Download SVG"
						className={cn(
							"inline-flex items-center gap-1 rounded border border-white/[0.08] bg-white/[0.03] font-mono text-[11px] text-slate-400 transition-colors hover:border-white/20 hover:text-slate-100",
							compact ? "p-1" : "px-2 py-1",
						)}
					>
						<Download className="size-3" />
						{!compact ? <span>SVG</span> : null}
					</button>
				</div>
			</div>

			{/* Reserved aspect-ratio chart container — zero CLS */}
			<div
				role="application"
				aria-label={`Interactive trace chart for ${trace.marketTitle}`}
				className="relative w-full overflow-hidden rounded-xl border border-white/[0.06] bg-[#0b0e14]"
				style={{ aspectRatio: `${width} / ${height}` }}
				data-trace-digest={traceDigest}
				data-image-sha256={imageSha256}
				onMouseLeave={() => setTooltip(null)}
			>
				<Image
					src={imgSrc}
					alt={`Deterministic algorithm trace for ${trace.marketTitle}`}
					width={width}
					height={height}
					unoptimized
					draggable={false}
					className="block h-full w-full select-none object-contain"
				/>

				{/* Interactive hover hitbands over horizontal standing/target lines */}
				{geometry.lines.map(({ item, leftPct, widthPct, yPct }) => (
					<button
						key={item.id}
						type="button"
						aria-label={item.label}
						onMouseEnter={() =>
							setTooltip({
								kind: "line",
								xPct: Math.min(82, Math.max(12, leftPct + widthPct * 0.5)),
								yPct,
								item,
							})
						}
						onFocus={() =>
							setTooltip({
								kind: "line",
								xPct: Math.min(82, Math.max(12, leftPct + widthPct * 0.5)),
								yPct,
								item,
							})
						}
						onBlur={() => setTooltip(null)}
						className="absolute -translate-y-1/2 cursor-crosshair bg-transparent focus:outline-none"
						style={{
							left: `${leftPct}%`,
							top: `${yPct}%`,
							width: `${widthPct}%`,
							height: "10px",
						}}
					/>
				))}

				{/* Interactive hover hitpoints over execution markers */}
				{geometry.markers.map(({ item, xPct, yPct }) => (
					<button
						key={item.id}
						type="button"
						aria-label={item.label}
						onMouseEnter={() =>
							setTooltip({ kind: "marker", xPct, yPct, item })
						}
						onFocus={() => setTooltip({ kind: "marker", xPct, yPct, item })}
						onBlur={() => setTooltip(null)}
						className="absolute size-4 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full bg-transparent hover:ring-2 hover:ring-sky-400/70 focus:outline-none focus:ring-2 focus:ring-sky-400"
						style={{ left: `${xPct}%`, top: `${yPct}%` }}
					/>
				))}

				{tooltip ? (
					<div
						className="pointer-events-none absolute z-10 max-w-[240px] -translate-x-1/2 rounded-lg border border-slate-600/80 bg-slate-950/95 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 shadow-lg"
						style={{
							left: `${Math.min(80, Math.max(18, tooltip.xPct))}%`,
							top:
								tooltip.yPct > 28
									? `${Math.max(4, tooltip.yPct - 16)}%`
									: `${Math.min(80, tooltip.yPct + 6)}%`,
						}}
					>
						{tooltip.kind === "marker" ? (
							<div className="space-y-0.5">
								<div className="font-semibold text-white">
									{tooltip.item.side} {tooltip.item.outcomeLabel}{" "}
									<span className="text-sky-300">
										{formatCents(tooltip.item.nativePrice)}
									</span>
								</div>
								<div className="text-slate-300">
									{tooltip.item.shares.toFixed(2)} sh · {tooltip.item.role} ·{" "}
									{formatUtcShort(tooltip.item.tsMs)}
								</div>
								{tooltip.item.secondaryProbB !== null ? (
									<div className="text-slate-400">
										≡ {formatCents(tooltip.item.chartProbA)} on Outcome A axis
									</div>
								) : null}
							</div>
						) : (
							<div className="space-y-0.5">
								<div className="font-semibold text-white">
									{tooltip.item.label}
								</div>
								<div className="text-slate-300">
									{tooltip.item.sublabel ?? tooltip.item.kind}
									{tooltip.item.shares !== null
										? ` · ${tooltip.item.shares.toFixed(1)} sh`
										: ""}
								</div>
							</div>
						)}
					</div>
				) : null}
			</div>

			{!compact ? (
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-muted-foreground">
					<span className="inline-flex items-center gap-1.5">
						<span className="text-emerald-500">▲</span> BUY {trace.outcomes[0]}
					</span>
					<span className="inline-flex items-center gap-1.5">
						<span className="text-orange-400">▼</span> BUY {trace.outcomes[1]}{" "}
						(≡ short A)
					</span>
					<span className="inline-flex items-center gap-1.5">
						<span className="inline-block h-0.5 w-3.5 bg-emerald-400" /> Resting
						order
					</span>
					<span className="inline-flex items-center gap-1.5">
						<span className="inline-block h-0.5 w-3.5 border-sky-400 border-t border-dashed" />{" "}
						Desired quote
					</span>
					<span className="inline-flex items-center gap-1.5">
						<span className="inline-block h-0.5 w-3.5 border-emerald-400 border-t-2 border-dashed" />{" "}
						Target hedge / settlement
					</span>
					<span className="inline-flex items-center gap-1.5">
						<span className="inline-block size-2.5 rounded-xs bg-emerald-500/25 ring-1 ring-emerald-500/40" />{" "}
						Profit / hedge zone
					</span>
				</div>
			) : null}
		</div>
	);
}
