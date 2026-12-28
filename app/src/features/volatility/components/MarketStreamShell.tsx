// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/MarketStreamShell`
 * Purpose: Unified dark-terminal streaming market viewer shell shared by both
 *   `/volatility` (`VolatilityHeroCard`) and `/dashboard` (`MarketTraceLens`).
 *   Renders bold cycling `AnimatedNumber` odds, compact timeframe switcher,
 *   reserved optional slots (`eyebrow`, `rightMeta`, `subHeader`, `belowCanvas`,
 *   `footer`), and one embedded `LiveProbabilityCanvas`.
 * Scope: Presentational client component. Zero `@/adapters`, `@/bootstrap`,
 *   `@/app`, or sibling `@/features/*` imports.
 * Links: https://poly.cognidao.org/knowledge/dashboard-market-trace-design,
 *   https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071385
 * @public
 */

"use client";

import type { PredictionVenueId } from "@cogni/poly-node-contracts";
import { ArrowUpRight } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { cn } from "@/shared/util/cn";
import { AnimatedNumber } from "./AnimatedNumber";
import { shortOutcomeLabel } from "./format";
import {
	LiveProbabilityCanvas,
	type LiveProbabilityCanvasProps,
} from "./LiveProbabilityCanvas";

export interface MarketStreamShellProps {
	readonly testId?: string | undefined;
	readonly dataAttributes?: Readonly<Record<string, string | undefined>>;
	readonly ariaLabel?: string | undefined;
	readonly venueAccent?: PredictionVenueId | undefined;
	readonly title: string;
	readonly subtitle?: string | null | undefined;
	readonly isLive?: boolean | undefined;
	readonly externalUrl?: string | null | undefined;
	readonly externalLabel?: string | undefined;
	readonly eyebrow?: ReactNode;
	readonly rightMeta?: ReactNode;
	readonly outcomes: readonly [string, string];
	readonly liveMid: number;
	readonly isMultiLine?: boolean | undefined;
	readonly multiLineSummary?: ReactNode;
	readonly timeframes?: readonly ("ALL" | "GAME" | "LIVE")[] | undefined;
	readonly activeTimeframe?: ("ALL" | "GAME" | "LIVE") | undefined;
	readonly onSelectTimeframe?:
		| ((tf: "ALL" | "GAME" | "LIVE") => void)
		| undefined;
	readonly subHeader?: ReactNode;
	readonly canvasProps: LiveProbabilityCanvasProps;
	readonly belowCanvas?: ReactNode;
	readonly footer?: ReactNode;
	readonly className?: string | undefined;
}

export function MarketStreamShell({
	testId,
	dataAttributes,
	ariaLabel,
	venueAccent = "polymarket",
	title,
	subtitle,
	isLive = false,
	externalUrl,
	externalLabel = "Open on Polymarket",
	eyebrow,
	rightMeta,
	outcomes,
	liveMid,
	isMultiLine = false,
	multiLineSummary,
	timeframes,
	activeTimeframe,
	onSelectTimeframe,
	subHeader,
	canvasProps,
	belowCanvas,
	footer,
	className,
}: MarketStreamShellProps): ReactElement {
	const clampedMid = Number.isFinite(liveMid)
		? Math.min(1, Math.max(0, liveMid))
		: 0.5;
	const pctA = Math.round(clampedMid * 100);
	const pctB = 100 - pctA;
	const isKalshi = venueAccent === "kalshi";

	return (
		<section
			data-testid={testId}
			aria-label={ariaLabel}
			data-venue={venueAccent}
			{...dataAttributes}
			className={cn(
				"overflow-hidden rounded-2xl border bg-[#0b0e14] text-slate-100 shadow-xl transition-colors",
				isKalshi ? "border-venue-kalshi/40" : "border-white/[0.08]",
				className,
			)}
		>
			{/* Compact header: optional eyebrow, title + live dot + external link, optional score/clock */}
			<div className="flex flex-wrap items-start justify-between gap-3 px-4 pt-3.5 pb-2 sm:px-5 sm:pt-4">
				<div className="min-w-0 flex-1 space-y-1">
					{eyebrow ? (
						<div className="flex flex-wrap items-center gap-1.5">{eyebrow}</div>
					) : null}
					<div className="flex min-w-0 items-center gap-1.5">
						<h2 className="min-w-0 truncate font-semibold text-base text-white leading-snug sm:text-xl">
							{title}
						</h2>
						{isLive ? (
							<span
								role="img"
								aria-label="Live stream"
								title="Live stream"
								className="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400 motion-reduce:animate-none"
							/>
						) : null}
						{externalUrl ? (
							<a
								href={externalUrl}
								target="_blank"
								rel="noopener noreferrer"
								aria-label={externalLabel}
								title={externalLabel}
								className="inline-flex size-6 shrink-0 items-center justify-center rounded text-slate-500 transition-colors hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
							>
								<ArrowUpRight className="size-3.5" aria-hidden="true" />
							</a>
						) : null}
					</div>
					{subtitle ? (
						<p className="truncate text-slate-400 text-xs">{subtitle}</p>
					) : null}
				</div>
				{rightMeta ? <div className="shrink-0">{rightMeta}</div> : null}
			</div>

			{/* Bold cycling odds row + timeframe selector */}
			<div className="flex flex-wrap items-end justify-between gap-3 px-4 pb-2 sm:px-5">
				{isMultiLine ? (
					<div className="min-w-0">{multiLineSummary}</div>
				) : (
					<div className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1.5">
						<div className="flex min-w-0 max-w-full items-baseline gap-1.5">
							<span
								className={cn(
									"font-bold font-mono text-3xl leading-none tabular-nums sm:text-4xl",
									isKalshi ? "text-venue-kalshi" : "text-venue-polymarket",
								)}
							>
								<AnimatedNumber value={pctA} format={(v) => `${v}%`} />
							</span>
							<span
								className={cn(
									"min-w-0 truncate font-medium text-xs uppercase tracking-wide",
									isKalshi ? "text-venue-kalshi/80" : "text-slate-400",
								)}
							>
								{shortOutcomeLabel(outcomes[0], 18)}
							</span>
						</div>
						<div className="flex min-w-0 max-w-full items-baseline gap-1.5 sm:border-white/10 sm:border-l sm:pl-4">
							<span className="font-bold font-mono text-2xl text-slate-400 leading-none tabular-nums sm:text-3xl">
								<AnimatedNumber value={pctB} format={(v) => `${v}%`} />
							</span>
							<span className="min-w-0 truncate font-medium text-slate-500 text-xs uppercase tracking-wide">
								{shortOutcomeLabel(outcomes[1], 18)}
							</span>
						</div>
					</div>
				)}

				{timeframes &&
				timeframes.length >= 2 &&
				activeTimeframe &&
				onSelectTimeframe ? (
					<fieldset
						aria-label="Chart timeframe"
						className="m-0 flex shrink-0 items-center gap-0.5 rounded-full border-0 bg-white/[0.04] p-0.5"
					>
						<legend className="sr-only">Chart timeframe</legend>
						{timeframes.map((tf) => (
							<button
								key={tf}
								type="button"
								aria-pressed={activeTimeframe === tf}
								onClick={() => onSelectTimeframe(tf)}
								className={cn(
									"rounded-full px-2.5 py-0.5 font-mono font-semibold text-[11px] transition-colors",
									activeTimeframe === tf
										? "bg-white/15 text-white"
										: "text-slate-400 hover:text-slate-200",
								)}
							>
								{tf}
							</button>
						))}
					</fieldset>
				) : null}
			</div>

			{subHeader}

			{/* Unified 60fps streaming probability + zoomable canvas */}
			<div className="px-2.5 pb-2 sm:px-4">
				<LiveProbabilityCanvas {...canvasProps} />
			</div>

			{belowCanvas}
			{footer}
		</section>
	);
}
