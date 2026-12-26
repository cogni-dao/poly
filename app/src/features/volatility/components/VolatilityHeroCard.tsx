// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/VolatilityHeroCard`
 * Purpose: Dark Polymarket-parity Hero Spotlight card for the #1 (or pinned)
 *   maximum-volatility market: dual mirrored probability trace, right-aligned
 *   0–100% dotted grid, inline endpoint % labels, scoreboard/countdown header,
 *   quant breakdown strip, and direct Polymarket outcome buttons.
 * Scope: Presentational only. Reuses `@/components` `ChartContainer` + Recharts.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar
 * @public
 */

"use client";

import type {
	PolyVolatilityChallenger,
	PolyVolatilityMarket,
} from "@cogni/poly-node-contracts";
import { ArrowUpRight, Flame, Pin, Radio, Timer } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";
import {
	CartesianGrid,
	Line,
	LineChart,
	ReferenceDot,
	XAxis,
	YAxis,
} from "recharts";
import { type ChartConfig, ChartContainer, ChartTooltip } from "@/components";
import { cn } from "@/shared/util/cn";
import {
	formatCents,
	formatClassBadge,
	formatCompactUsd,
	formatMarketType,
	formatTau,
	regimeBadgeStyle,
	shortOutcomeLabel,
} from "./format";

export interface VolatilityHeroCardProps {
	readonly market: PolyVolatilityMarket;
	readonly isPinned: boolean;
	readonly challenger: PolyVolatilityChallenger | null;
	readonly nowMs: number;
	readonly onClearPin: () => void;
}

const PRIMARY_COLOR = "#4f8bff";
const SECONDARY_COLOR = "#64748b";

function formatClockTime(tsMs: number): string {
	return new Date(tsMs).toLocaleTimeString("en-US", {
		hour: "numeric",
		minute: "2-digit",
	});
}

function HeroChartTooltip({
	active,
	payload,
	outcomes,
}: {
	active?: boolean;
	payload?: Array<{
		payload?: { tsMs: number; primaryPct: number; secondaryPct: number };
	}>;
	outcomes: readonly [string, string];
}): ReactElement | null {
	if (!active || !payload?.length) return null;
	const row = payload[0]?.payload;
	if (!row) return null;
	return (
		<div className="min-w-36 rounded-lg border border-white/15 bg-[#121926] px-3 py-2 text-slate-100 text-xs shadow-2xl">
			<div className="mb-1.5 font-mono text-[11px] text-slate-400">
				{formatClockTime(row.tsMs)}
			</div>
			<div className="flex items-center justify-between gap-3">
				<span className="flex items-center gap-1.5 text-slate-300">
					<span
						className="inline-block size-2 rounded-full"
						style={{ backgroundColor: PRIMARY_COLOR }}
					/>
					{shortOutcomeLabel(outcomes[0], 14)}
				</span>
				<span className="font-mono font-semibold tabular-nums text-sky-300">
					{row.primaryPct.toFixed(1)}%
				</span>
			</div>
			<div className="mt-1 flex items-center justify-between gap-3">
				<span className="flex items-center gap-1.5 text-slate-400">
					<span
						className="inline-block size-2 rounded-full"
						style={{ backgroundColor: SECONDARY_COLOR }}
					/>
					{shortOutcomeLabel(outcomes[1], 14)}
				</span>
				<span className="font-mono tabular-nums text-slate-300">
					{row.secondaryPct.toFixed(1)}%
				</span>
			</div>
		</div>
	);
}

export function VolatilityHeroCard({
	market,
	isPinned,
	challenger,
	nowMs,
	onClearPin,
}: VolatilityHeroCardProps): ReactElement {
	const [outcomeA, outcomeB] = market.outcomes;
	const pctA = Math.round(market.mid * 100);
	const pctB = 100 - pctA;

	const chartConfig = useMemo<ChartConfig>(
		() => ({
			primaryPct: { label: outcomeA, color: PRIMARY_COLOR },
			secondaryPct: { label: outcomeB, color: SECONDARY_COLOR },
		}),
		[outcomeA, outcomeB],
	);

	const chartData = useMemo(
		() =>
			market.series.map((point) => ({
				tsMs: point.tsMs,
				primaryPct: Math.round(point.mid * 1000) / 10,
				secondaryPct: Math.round((1 - point.mid) * 1000) / 10,
			})),
		[market.series],
	);

	const lastPoint = chartData.at(-1);
	const hasTrace = chartData.length >= 2;
	const tauLabel = formatTau(
		market.metrics.estimatedMinutesRemaining,
		market.endDateIso,
		nowMs,
		market.marketClass,
	);

	return (
		<section
			aria-label="Hero maximum volatility market"
			className="overflow-hidden rounded-2xl border border-white/10 bg-[#0d121a] text-slate-100 shadow-2xl"
		>
			{/* Top header */}
			<div className="flex flex-wrap items-start justify-between gap-3 border-white/10 border-b px-4 pt-4 pb-3 sm:px-6 sm:pt-5">
				<div className="min-w-0 flex-1">
					<div className="mb-2 flex flex-wrap items-center gap-2">
						<span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 font-mono font-semibold text-amber-300 text-xs">
							{isPinned ? (
								<>
									<Pin className="size-3" aria-hidden="true" />
									PINNED #{market.rank}
								</>
							) : (
								<>
									<Flame className="size-3" aria-hidden="true" />#{market.rank}{" "}
									MAX VOL
								</>
							)}
						</span>
						<span className="rounded-full bg-white/8 px-2 py-0.5 font-mono text-[11px] text-slate-300 uppercase tracking-wider">
							{formatClassBadge(market)}
						</span>
						{market.phase === "climax_hold" ? (
							<span className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 font-mono text-[11px] text-rose-300">
								<Radio className="size-3 animate-pulse" aria-hidden="true" />
								CLIMAX {Math.round(market.climaxRemainingSec ?? 0)}s
							</span>
						) : (
							<span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
								<span className="size-1.5 rounded-full bg-emerald-400" />
								LIVE
							</span>
						)}
						{isPinned ? (
							<button
								type="button"
								onClick={onClearPin}
								className="rounded-full border border-white/15 px-2 py-0.5 text-[11px] text-slate-300 transition-colors hover:bg-white/10"
							>
								Resume auto
							</button>
						) : null}
					</div>

					<h2 className="font-semibold text-lg text-white leading-snug sm:text-2xl">
						{market.question}
					</h2>
				</div>

				{/* Score / countdown centerpiece */}
				<div className="flex shrink-0 flex-col items-end gap-1 text-right">
					{market.score || market.period ? (
						<div className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5">
							<div className="font-bold font-mono text-lg text-white tabular-nums sm:text-xl">
								{market.score ?? "LIVE"}
							</div>
							<div className="font-mono text-[11px] text-slate-400 uppercase">
								{market.period ?? "In Play"}
							</div>
						</div>
					) : (
						<div className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5">
							<div className="inline-flex items-center gap-1 font-bold font-mono text-lg text-white tabular-nums sm:text-xl">
								<Timer className="size-4 text-sky-400" aria-hidden="true" />
								{tauLabel}
							</div>
							<div className="font-mono text-[11px] text-slate-400 uppercase">
								Est. left
							</div>
						</div>
					)}
				</div>
			</div>

			{/* Main probability visualization */}
			<div className="relative px-4 pt-4 pb-3 sm:px-6">
				<div className="mb-3 flex flex-wrap items-baseline justify-between gap-4">
					<div className="flex items-baseline gap-4">
						<div>
							<div className="font-medium text-sky-300 text-xs uppercase tracking-wide">
								{shortOutcomeLabel(outcomeA, 20)}
							</div>
							<div className="font-bold font-mono text-3xl text-[#6ca0ff] tabular-nums sm:text-4xl">
								{pctA}%
							</div>
						</div>
						<div className="border-white/10 border-l pl-4">
							<div className="font-medium text-slate-400 text-xs uppercase tracking-wide">
								{shortOutcomeLabel(outcomeB, 20)}
							</div>
							<div className="font-bold font-mono text-2xl text-slate-400 tabular-nums sm:text-3xl">
								{pctB}%
							</div>
						</div>
					</div>
					<div className="text-right font-mono text-xs text-slate-400">
						{hasTrace
							? `${chartData.length} snapshots · trailing 10m`
							: "Collecting live history…"}
					</div>
				</div>

				{hasTrace ? (
					<div className="h-56 w-full sm:h-64">
						<ChartContainer config={chartConfig} className="h-full w-full">
							<LineChart
								data={chartData}
								margin={{ top: 10, right: 8, bottom: 4, left: 0 }}
							>
								<CartesianGrid
									vertical={false}
									stroke="rgba(148,163,184,0.16)"
									strokeDasharray="2 4"
								/>
								<XAxis
									dataKey="tsMs"
									tickFormatter={formatClockTime}
									axisLine={false}
									tickLine={false}
									minTickGap={48}
									tick={{ fill: "#64748b", fontSize: 11 }}
								/>
								<YAxis
									orientation="right"
									domain={[0, 100]}
									ticks={[0, 25, 50, 75, 100]}
									tickFormatter={(v) => `${v}%`}
									axisLine={false}
									tickLine={false}
									width={40}
									tick={{ fill: "#94a3b8", fontSize: 11 }}
								/>
								<ChartTooltip
									cursor={{
										stroke: "rgba(148,163,184,0.35)",
										strokeDasharray: "3 3",
									}}
									content={<HeroChartTooltip outcomes={market.outcomes} />}
								/>
								<Line
									dataKey="secondaryPct"
									type="monotone"
									stroke={SECONDARY_COLOR}
									strokeWidth={1.75}
									dot={false}
									activeDot={{ r: 3.5, fill: SECONDARY_COLOR }}
									isAnimationActive={false}
								/>
								<Line
									dataKey="primaryPct"
									type="monotone"
									stroke={PRIMARY_COLOR}
									strokeWidth={2.5}
									dot={false}
									activeDot={{ r: 4, fill: "#93c5fd" }}
									isAnimationActive={false}
								/>
								{lastPoint ? (
									<>
										<ReferenceDot
											x={lastPoint.tsMs}
											y={lastPoint.primaryPct}
											r={4.5}
											fill="#93c5fd"
											stroke="rgba(79,139,255,0.45)"
											strokeWidth={5}
										/>
										<ReferenceDot
											x={lastPoint.tsMs}
											y={lastPoint.secondaryPct}
											r={3.5}
											fill="#94a3b8"
											stroke="rgba(100,116,139,0.35)"
											strokeWidth={4}
										/>
									</>
								) : null}
							</LineChart>
						</ChartContainer>
					</div>
				) : (
					<div className="flex h-40 flex-col justify-center gap-3 rounded-xl border border-white/10 bg-white/[0.02] px-4 sm:h-48">
						<div className="flex h-10 w-full overflow-hidden rounded-lg bg-white/5">
							<div
								className="flex items-center justify-center bg-[#4f8bff]/80 px-2 font-mono font-semibold text-white text-xs transition-all"
								style={{ width: `${Math.max(8, pctA)}%` }}
							>
								{pctA >= 16
									? `${shortOutcomeLabel(outcomeA, 8)} ${pctA}%`
									: null}
							</div>
							<div
								className="flex items-center justify-center bg-slate-600/70 px-2 font-mono font-semibold text-slate-100 text-xs transition-all"
								style={{ width: `${Math.max(8, pctB)}%` }}
							>
								{pctB >= 16
									? `${shortOutcomeLabel(outcomeB, 8)} ${pctB}%`
									: null}
							</div>
						</div>
						<p className="text-center font-mono text-slate-400 text-xs">
							Dual-line probability curve paints after the second 30s snapshot.
						</p>
					</div>
				)}

				{/* Challenger banner when auto-swap timer is armed */}
				{!isPinned && challenger ? (
					<div className="mt-2 flex items-center justify-between gap-3 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 font-mono text-sky-200 text-xs">
						<span>Challenger leading +{challenger.leadPct.toFixed(1)}%</span>
						<span className="tabular-nums">
							Swap in{" "}
							{Math.max(
								0,
								Math.round(challenger.requiredSeconds - challenger.heldSeconds),
							)}
							s
						</span>
					</div>
				) : null}
			</div>

			{/* Quant decomposition strip */}
			<div className="grid grid-cols-2 gap-px border-white/10 border-t border-b bg-white/10 sm:grid-cols-6">
				<MetricTile
					label="MaxVol Score"
					value={market.metrics.score.toFixed(1)}
					accent="text-amber-300"
				/>
				<MetricTile
					label="Gamma ¢/√m"
					value={market.metrics.impendingGamma.toFixed(1)}
				/>
				<MetricTile
					label="Osc BV"
					value={
						market.metrics.oscillationBv !== null
							? market.metrics.oscillationBv.toFixed(2)
							: "Warm"
					}
				/>
				<MetricTile
					label="Jump %"
					value={
						market.metrics.jumpShare !== null
							? `${Math.round(market.metrics.jumpShare * 100)}%`
							: "—"
					}
				/>
				<MetricTile label="Est. τ" value={tauLabel} />
				<div className="flex flex-col justify-center bg-[#0d121a] px-3 py-2.5">
					<span className="font-mono text-[10px] text-slate-400 uppercase tracking-wider">
						Regime
					</span>
					<span
						className={cn(
							"mt-1 inline-flex w-fit rounded border px-1.5 py-0.5 font-mono font-semibold text-[11px] uppercase",
							regimeBadgeStyle(market.metrics.regime),
						)}
					>
						{market.metrics.regime}
					</span>
				</div>
			</div>

			{/* Polymarket-style bottom action bar */}
			<div className="flex flex-wrap items-center justify-between gap-3 bg-[#0a0f16] px-4 py-3 sm:px-6">
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
					<span className="font-semibold text-white">
						{formatMarketType(market.marketType)}
					</span>
					<span className="font-mono text-slate-400 tabular-nums">
						{formatCompactUsd(market.volumeUsd)} Vol.
					</span>
					<span className="font-mono text-slate-400 tabular-nums">
						{formatCompactUsd(market.liquidityUsd)} Liq.
					</span>
					{market.metrics.spreadCents !== null ? (
						<span className="font-mono text-slate-400 tabular-nums">
							{market.metrics.spreadCents.toFixed(1)}¢ sprd
						</span>
					) : null}
				</div>

				<div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
					<a
						href={market.polymarketUrl}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#3b6ff5] px-4 py-2 font-mono font-semibold text-white text-xs transition-colors hover:bg-[#4f8bff] sm:flex-initial"
					>
						<span>{shortOutcomeLabel(outcomeA, 8)}</span>
						<span className="tabular-nums">{formatCents(market.mid)}</span>
					</a>
					<a
						href={market.polymarketUrl}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg bg-white/10 px-4 py-2 font-mono font-semibold text-slate-100 text-xs transition-colors hover:bg-white/15 sm:flex-initial"
					>
						<span>{shortOutcomeLabel(outcomeB, 8)}</span>
						<span className="tabular-nums">{formatCents(1 - market.mid)}</span>
					</a>
					<a
						href={market.polymarketUrl}
						target="_blank"
						rel="noopener noreferrer"
						aria-label="Open on Polymarket"
						className="inline-flex items-center justify-center gap-1 rounded-lg border border-white/15 px-3 py-2 font-medium text-slate-300 text-xs transition-colors hover:bg-white/10 hover:text-white"
					>
						Polymarket
						<ArrowUpRight className="size-3.5" aria-hidden="true" />
					</a>
				</div>
			</div>
		</section>
	);
}

function MetricTile({
	label,
	value,
	accent,
}: {
	label: string;
	value: string;
	accent?: string;
}): ReactElement {
	return (
		<div className="flex flex-col justify-center bg-[#0d121a] px-3 py-2.5">
			<span className="font-mono text-[10px] text-slate-400 uppercase tracking-wider">
				{label}
			</span>
			<span
				className={cn(
					"mt-0.5 font-bold font-mono text-base tabular-nums",
					accent ?? "text-slate-100",
				)}
			>
				{value}
			</span>
		</div>
	);
}
