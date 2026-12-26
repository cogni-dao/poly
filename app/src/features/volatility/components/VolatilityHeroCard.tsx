// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/VolatilityHeroCard`
 * Purpose: Borderless dark Polymarket-parity Hero Spotlight card supporting
 *   dual-venue stacked attribution rows (Polymarket / Polymarket US and Kalshi),
 *   interactive `?venue=` flipping, 60fps venue-themed high-DPI canvas curve,
 *   full-lifecycle Data-API v2 history (`ALL / GAME / LIVE`), sub-second live
 *   ticks + trade-print bubbles, rolling digit counters, live sports clock, and
 *   textbook quant decomposition strip.
 * Scope: Client component. Zero server fan-out for WS or history.
 * Side-effects: Data-API v2 history fetch via `useMarketPriceHistory`.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071330
 * @public
 */

"use client";

import type {
	PolyVolatilityChallenger,
	PolyVolatilityMarket,
	PredictionVenueId,
	PredictionVenueQuoteEnvelope,
} from "@cogni/poly-node-contracts";
import { ArrowUpRight, Flame, Pin, Radio, Timer } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";
import {
	buildJurisdictionVenueLinks,
	type SiteJurisdiction,
} from "@/shared/geo/venue-links";
import { cn } from "@/shared/util/cn";
import type { KalshiSseStatus } from "../hooks/useKalshiLiveFeed";
import {
	type ChartTimeframe,
	useMarketPriceHistory,
} from "../hooks/useMarketPriceHistory";
import type {
	LiveMarketQuote,
	LivePriceTick,
	LiveTradePrint,
	PolymarketWsStatus,
} from "../hooks/usePolymarketLiveFeed";
import { AnimatedNumber } from "./AnimatedNumber";
import {
	formatCents,
	formatClassBadge,
	formatCompactUsd,
	formatLiveClock,
	formatMarketType,
	formatTau,
	regimeBadgeStyle,
	shortOutcomeLabel,
} from "./format";
import {
	type CanvasProbabilityPoint,
	LiveProbabilityCanvas,
} from "./LiveProbabilityCanvas";
import { KalshiLogo, PolymarketLogo } from "./VenueLogos";

export interface VolatilityHeroCardProps {
	readonly market: PolyVolatilityMarket;
	readonly isPinned: boolean;
	readonly challenger: PolyVolatilityChallenger | null;
	readonly nowMs: number;
	readonly onClearPin: () => void;
	readonly wsStatus?: PolymarketWsStatus | undefined;
	readonly liveQuote?: LiveMarketQuote | undefined;
	readonly liveTicks?: readonly LivePriceTick[] | undefined;
	readonly tradePrints?: readonly LiveTradePrint[] | undefined;
	readonly effectiveJurisdiction?: SiteJurisdiction;
	readonly activeVenue?: PredictionVenueId | undefined;
	readonly onSelectVenue?: ((venue: PredictionVenueId) => void) | undefined;
	readonly kalshiEnvelope?: PredictionVenueQuoteEnvelope | undefined;
	readonly kalshiTicks?: readonly LivePriceTick[] | undefined;
	readonly kalshiSseStatus?: KalshiSseStatus | undefined;
}

function mergeSeriesPoints(
	historyPoints: readonly CanvasProbabilityPoint[],
	serverPoints: readonly CanvasProbabilityPoint[],
	liveTicks: readonly CanvasProbabilityPoint[],
	timeframe: ChartTimeframe,
	nowMs: number,
): CanvasProbabilityPoint[] {
	const merged: CanvasProbabilityPoint[] = [];
	const pushPoint = (pt: CanvasProbabilityPoint) => {
		if (
			!Number.isFinite(pt.tsMs) ||
			!Number.isFinite(pt.mid) ||
			pt.mid < 0 ||
			pt.mid > 1
		) {
			return;
		}
		merged.push(pt);
	};

	let maxHistoryTs = 0;
	for (const pt of historyPoints) {
		pushPoint(pt);
		if (pt.tsMs > maxHistoryTs) maxHistoryTs = pt.tsMs;
	}

	let maxServerTs = maxHistoryTs;
	for (const pt of serverPoints) {
		if (pt.tsMs > maxHistoryTs || historyPoints.length === 0) {
			pushPoint(pt);
			if (pt.tsMs > maxServerTs) maxServerTs = pt.tsMs;
		}
	}

	for (const pt of liveTicks) {
		if (pt.tsMs >= maxServerTs) {
			pushPoint(pt);
		}
	}

	merged.sort((a, b) => a.tsMs - b.tsMs);

	const deduped: CanvasProbabilityPoint[] = [];
	for (const pt of merged) {
		const prev = deduped[deduped.length - 1];
		if (prev && pt.tsMs - prev.tsMs < 250) {
			deduped[deduped.length - 1] = pt;
		} else {
			deduped.push(pt);
		}
	}

	if (timeframe === "LIVE") {
		const cutoff = nowMs - 60 * 60_000;
		const sliced = deduped.filter((p) => p.tsMs >= cutoff);
		const base = sliced.length >= 2 ? sliced : deduped;
		// Trim long flat pre-open placeholder runs (e.g. 5m crypto markets inside 1h history),
		// keeping one anchor point right before the first price move.
		if (base.length >= 6) {
			const firstMid = (base[0] as CanvasProbabilityPoint).mid;
			let firstChange = 0;
			while (
				firstChange < base.length - 1 &&
				Math.abs((base[firstChange] as CanvasProbabilityPoint).mid - firstMid) <
					1e-4
			) {
				firstChange += 1;
			}
			if (firstChange >= 4 && base.length - (firstChange - 1) >= 2) {
				return base.slice(firstChange - 1);
			}
		}
		return base;
	}
	return deduped;
}

export function VolatilityHeroCard({
	market,
	isPinned,
	challenger,
	nowMs,
	onClearPin,
	wsStatus = "offline",
	liveQuote,
	liveTicks = [],
	tradePrints = [],
	effectiveJurisdiction = "global",
	activeVenue = "polymarket",
	onSelectVenue,
	kalshiEnvelope,
	kalshiTicks = [],
	kalshiSseStatus = "offline",
}: VolatilityHeroCardProps): ReactElement {
	const venueLinks = buildJurisdictionVenueLinks({
		jurisdiction: effectiveJurisdiction,
		eventSlug: market.eventSlug,
		marketSlug: market.marketSlug,
		polymarketUrl: market.polymarketUrl,
		polymarketUsUrl: market.polymarketUsUrl,
		kalshiUrl: kalshiEnvelope?.attribution.url,
	});
	const kalshiLive =
		kalshiEnvelope !== undefined &&
		(kalshiEnvelope.status === "live" || kalshiEnvelope.status === "stale") &&
		kalshiEnvelope.mid !== null;
	const showingKalshi = activeVenue === "kalshi" && kalshiLive;
	const displayVenue: PredictionVenueId = showingKalshi
		? "kalshi"
		: "polymarket";
	const kalshiUnavailableLabel =
		kalshiEnvelope?.status === "unmatched" ||
		kalshiEnvelope?.unavailabilityReason === "no_confident_match"
			? "No Kalshi match"
			: kalshiEnvelope === undefined &&
					(kalshiSseStatus === "connecting" ||
						kalshiSseStatus === "reconnecting")
				? "Kalshi connecting"
				: "Kalshi offline";
	const [outcomeA, outcomeB] = market.outcomes;
	const hasGameStart = market.startedAtIso !== null;
	const defaultTimeframe = (m: PolyVolatilityMarket): ChartTimeframe =>
		m.startedAtIso !== null
			? "GAME"
			: m.marketClass === "crypto_short"
				? "LIVE"
				: "ALL";
	const [timeframe, setTimeframe] = useState<ChartTimeframe>(
		defaultTimeframe(market),
	);

	// Reset zoom cleanly when switching Hero markets.
	useEffect(() => {
		setTimeframe(
			market.startedAtIso !== null
				? "GAME"
				: market.marketClass === "crypto_short"
					? "LIVE"
					: "ALL",
		);
	}, [market.conditionId, market.startedAtIso, market.marketClass]);

	const activeTimeframe: ChartTimeframe =
		!hasGameStart && timeframe === "GAME" ? "ALL" : timeframe;

	const { points: historyPoints, isLoading: historyLoading } =
		useMarketPriceHistory({
			tokenId: market.tokenIds[0],
			timeframe: activeTimeframe,
			startedAtIso: market.startedAtIso,
		});

	const polyMid = liveQuote ? liveQuote.mid : market.mid;
	const polyBestBid = liveQuote ? liveQuote.bestBid : market.bestBid;
	const polyBestAsk = liveQuote ? liveQuote.bestAsk : market.bestAsk;
	const polySpreadCents =
		Number.isFinite(polyBestAsk) &&
		Number.isFinite(polyBestBid) &&
		polyBestAsk >= polyBestBid
			? (polyBestAsk - polyBestBid) * 100
			: market.metrics.spreadCents;

	const displayedMid =
		showingKalshi &&
		kalshiEnvelope?.mid !== null &&
		kalshiEnvelope?.mid !== undefined
			? kalshiEnvelope.mid
			: polyMid;
	const displayedVolumeUsd = showingKalshi
		? (kalshiEnvelope?.volumeUsd ?? null)
		: market.volumeUsd;
	const displayedLiquidityUsd = showingKalshi
		? (kalshiEnvelope?.liquidityUsd ?? null)
		: market.liquidityUsd;
	const displayedSpreadCents = showingKalshi
		? (kalshiEnvelope?.spreadCents ?? null)
		: polySpreadCents;

	const pctA = Math.round(displayedMid * 100);
	const pctB = 100 - pctA;

	const canvasPoints = useMemo(
		() =>
			showingKalshi
				? mergeSeriesPoints([], [], kalshiTicks, activeTimeframe, nowMs)
				: mergeSeriesPoints(
						historyPoints,
						market.series,
						liveTicks,
						activeTimeframe,
						nowMs,
					),
		[
			showingKalshi,
			kalshiTicks,
			historyPoints,
			market.series,
			liveTicks,
			activeTimeframe,
			nowMs,
		],
	);

	const tauLabel = formatTau(
		market.metrics.estimatedMinutesRemaining,
		market.endDateIso,
		nowMs,
		market.marketClass,
	);
	const clockLabel = formatLiveClock(market.period, market.clock);
	const availableTimeframes: readonly ChartTimeframe[] = hasGameStart
		? ["ALL", "GAME", "LIVE"]
		: ["ALL", "LIVE"];

	const feedBadge =
		wsStatus === "live"
			? {
					label: "WS LIVE",
					tone: "bg-emerald-500/15 text-emerald-300",
					dot: "bg-emerald-400 animate-pulse",
				}
			: wsStatus === "connecting" || wsStatus === "reconnecting"
				? {
						label: "WS SYNC",
						tone: "bg-sky-500/15 text-sky-300",
						dot: "bg-sky-400 animate-pulse",
					}
				: {
						label: "POLL 15s",
						tone: "bg-white/8 text-slate-400",
						dot: "bg-slate-400",
					};

	return (
		<section
			aria-label="Hero impending volatility market"
			data-venue={activeVenue}
			className={cn(
				"overflow-hidden rounded-2xl border bg-[#0b0e14] text-slate-100 shadow-2xl transition-colors",
				activeVenue === "kalshi"
					? "border-venue-kalshi/40"
					: "border-white/[0.07]",
			)}
		>
			{/* Top header */}
			<div className="flex flex-wrap items-start justify-between gap-3 border-white/[0.06] border-b px-4 pt-4 pb-3 sm:px-6 sm:pt-5">
				<div className="min-w-0 flex-1">
					<div className="mb-2 flex flex-wrap items-center gap-1.5">
						<span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 font-mono font-semibold text-amber-300 text-xs">
							{isPinned ? (
								<>
									<Pin className="size-3" aria-hidden="true" />
									PINNED #{market.rank}
								</>
							) : (
								<>
									<Flame className="size-3" aria-hidden="true" />#{market.rank}{" "}
									TOP σ
								</>
							)}
						</span>
						<span className="rounded-full bg-white/[0.07] px-2 py-0.5 font-mono text-[11px] text-slate-300 uppercase tracking-wider">
							{formatClassBadge(market)}
						</span>
						<span className="rounded-full bg-sky-500/12 px-2 py-0.5 font-mono text-[11px] text-sky-300">
							{formatMarketType(market.marketType)}
						</span>
						{market.phase === "climax_hold" ? (
							<span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 font-mono text-[11px] text-rose-300">
								<Radio className="size-3 animate-pulse" aria-hidden="true" />
								CLIMAX {Math.round(market.climaxRemainingSec ?? 0)}s
							</span>
						) : (
							<span
								className={cn(
									"inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[11px]",
									feedBadge.tone,
								)}
							>
								<span className={cn("size-1.5 rounded-full", feedBadge.dot)} />
								{feedBadge.label}
							</span>
						)}
						{isPinned ? (
							<button
								type="button"
								onClick={onClearPin}
								className="rounded-full bg-white/[0.08] px-2.5 py-0.5 text-[11px] text-slate-300 transition-colors hover:bg-white/15"
							>
								Resume auto
							</button>
						) : null}
					</div>

					<h2 className="font-semibold text-lg text-white leading-snug sm:text-2xl">
						{market.question}
					</h2>
				</div>

				{/* Score / live clock centerpiece */}
				<div className="flex shrink-0 flex-col items-end gap-1 text-right">
					{market.score || clockLabel ? (
						<div className="rounded-xl bg-white/[0.05] px-3 py-1.5">
							<div className="font-bold font-mono text-lg text-white tabular-nums sm:text-xl">
								{market.score ?? "LIVE"}
							</div>
							<div className="font-mono text-[11px] text-slate-400 uppercase tabular-nums">
								{clockLabel ?? "In Play"}
							</div>
						</div>
					) : (
						<div className="rounded-xl bg-white/[0.05] px-3 py-1.5">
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
				<div className="mb-2 flex flex-wrap items-end justify-between gap-4">
					<div className="flex items-baseline gap-4">
						<div>
							<div
								className={cn(
									"font-medium text-xs uppercase tracking-wide",
									showingKalshi ? "text-venue-kalshi" : "text-venue-polymarket",
								)}
							>
								{shortOutcomeLabel(outcomeA, 20)}
							</div>
							<div
								className={cn(
									"font-bold font-mono text-3xl sm:text-4xl",
									showingKalshi ? "text-venue-kalshi" : "text-venue-polymarket",
								)}
							>
								<AnimatedNumber value={pctA} format={(v) => `${v}%`} />
							</div>
						</div>
						<div className="border-white/10 border-l pl-4">
							<div className="font-medium text-slate-400 text-xs uppercase tracking-wide">
								{shortOutcomeLabel(outcomeB, 20)}
							</div>
							<div className="font-bold font-mono text-2xl text-slate-400 sm:text-3xl">
								<AnimatedNumber value={pctB} format={(v) => `${v}%`} />
							</div>
						</div>
					</div>

					<div className="flex flex-col items-end gap-1.5">
						<div
							role="group"
							aria-label="Chart timeframe"
							className="flex items-center gap-1 rounded-full bg-white/[0.04] p-0.5"
						>
							{availableTimeframes.map((tf) => (
								<button
									key={tf}
									type="button"
									aria-pressed={activeTimeframe === tf}
									onClick={() => setTimeframe(tf)}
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
						</div>
						<div className="text-right font-mono text-[11px] text-slate-500 tabular-nums">
							{!showingKalshi && historyLoading && canvasPoints.length < 2
								? "Loading lifecycle history…"
								: `${canvasPoints.length} pts${(showingKalshi ? kalshiTicks.length : liveTicks.length) > 0 ? ` · ${showingKalshi ? kalshiTicks.length : liveTicks.length} live` : ""}`}
						</div>
					</div>
				</div>

				{activeVenue === "kalshi" && !kalshiLive ? (
					<div className="mb-2 flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-slate-300 text-xs">
						<KalshiLogo className="size-3.5 text-venue-kalshi" />
						<span>{kalshiUnavailableLabel} — showing Polymarket</span>
					</div>
				) : null}

				<LiveProbabilityCanvas
					marketKey={`${market.conditionId}:${displayVenue}`}
					points={canvasPoints}
					outcomes={market.outcomes}
					tradePrints={showingKalshi ? [] : tradePrints}
					liveMid={displayedMid}
					timeframe={activeTimeframe}
					venueTheme={displayVenue}
				/>

				{/* Challenger banner when auto-swap timer is armed */}
				{!isPinned && challenger ? (
					<div className="mt-2 flex items-center justify-between gap-3 rounded-lg bg-sky-500/12 px-3 py-1.5 font-mono text-sky-200 text-xs">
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
			{showingKalshi ? (
				<div className="border-white/[0.06] border-t bg-[#0b0e14] px-3 py-1 font-mono text-[10px] text-slate-500">
					Volatility metrics below are derived from {venueLinks.polymarketLabel}
				</div>
			) : null}
			<div className="grid grid-cols-2 gap-px border-white/[0.06] border-t border-b bg-white/[0.06] sm:grid-cols-6">
				<MetricTile
					label="Eff. σ"
					title="Liquidity- and BPV-oscillation-weighted effective volatility (¢/√min)"
					value={market.metrics.score.toFixed(1)}
					accent="text-amber-300"
				/>
				<MetricTile
					label="Pin γ"
					title="Binary martingale pin pressure 100·√(p(1−p)/τ_eff) (¢/√min)"
					value={market.metrics.impendingGamma.toFixed(1)}
				/>
				<MetricTile
					label="BPV σ"
					title="10-minute bipower variation oscillation rate (¢/√min)"
					value={
						market.metrics.oscillationBv !== null
							? market.metrics.oscillationBv.toFixed(2)
							: "Warm"
					}
				/>
				<MetricTile
					label="Jump %"
					title="Fraction of realized variance from discrete jumps: (RV − BV) / RV"
					value={
						market.metrics.jumpShare !== null
							? `${Math.round(market.metrics.jumpShare * 100)}%`
							: "—"
					}
				/>
				<MetricTile
					label="Est. τ"
					title="Estimated minutes remaining until resolution"
					value={tauLabel}
				/>
				<div className="flex flex-col justify-center bg-[#0b0e14] px-3 py-2.5">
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

			{/* Dual-venue stacked attribution & interactive flip rows */}
			<div className="flex flex-col gap-2.5 bg-[#090c11] px-4 py-3 sm:px-6">
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
					<span className="font-semibold text-white">
						{showingKalshi ? "Kalshi" : venueLinks.polymarketLabel} ·{" "}
						{formatMarketType(market.marketType)}
					</span>
					<span className="font-mono text-slate-400 tabular-nums">
						{formatCompactUsd(displayedVolumeUsd)} Vol.
					</span>
					<span className="font-mono text-slate-400 tabular-nums">
						{formatCompactUsd(displayedLiquidityUsd)} Liq.
					</span>
					{displayedSpreadCents !== null ? (
						<span className="font-mono text-slate-400 tabular-nums">
							{displayedSpreadCents.toFixed(1)}¢ sprd
						</span>
					) : (
						<span className="font-mono text-slate-500 tabular-nums">
							— sprd
						</span>
					)}
				</div>

				<div className="flex flex-col gap-2">
					{/* Row 1: Polymarket / Polymarket US */}
					<div
						className={cn(
							"relative flex min-h-[44px] flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 transition-colors",
							activeVenue === "polymarket"
								? "border-venue-polymarket/60 bg-venue-polymarket/10"
								: "border-white/[0.08] bg-white/[0.02] hover:border-white/20",
						)}
					>
						<button
							type="button"
							aria-pressed={activeVenue === "polymarket"}
							aria-label={`Show ${venueLinks.polymarketLabel} live odds and chart`}
							onClick={() => onSelectVenue?.("polymarket")}
							className="absolute inset-0 cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-polymarket focus-visible:ring-inset"
						/>
						<div className="pointer-events-none relative z-10 flex min-w-0 items-center gap-2">
							<PolymarketLogo
								className={cn(
									activeVenue === "polymarket"
										? "text-venue-polymarket"
										: "text-slate-400",
								)}
							/>
							<span className="font-medium text-slate-100 text-xs">
								{venueLinks.polymarketLabel}
							</span>
						</div>
						<div className="pointer-events-none relative z-10 flex flex-wrap items-center gap-1.5">
							<a
								href={venueLinks.polymarketUrl}
								target="_blank"
								rel="noopener noreferrer"
								aria-label={`${shortOutcomeLabel(outcomeA, 16)} ${formatCents(polyMid)} on ${venueLinks.polymarketLabel}`}
								className="pointer-events-auto inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg bg-venue-polymarket px-3 py-1.5 font-mono font-semibold text-slate-950 text-xs transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-polymarket focus-visible:ring-offset-1 focus-visible:ring-offset-[#090c11] sm:min-h-[30px]"
							>
								<span>{shortOutcomeLabel(outcomeA, 8)}</span>
								<AnimatedNumber
									value={polyMid}
									format={formatCents}
									flash={false}
								/>
							</a>
							<a
								href={venueLinks.polymarketUrl}
								target="_blank"
								rel="noopener noreferrer"
								aria-label={`${shortOutcomeLabel(outcomeB, 16)} ${formatCents(1 - polyMid)} on ${venueLinks.polymarketLabel}`}
								className="pointer-events-auto inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 font-mono font-semibold text-slate-100 text-xs transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-polymarket focus-visible:ring-offset-1 focus-visible:ring-offset-[#090c11] sm:min-h-[30px]"
							>
								<span>{shortOutcomeLabel(outcomeB, 8)}</span>
								<AnimatedNumber value={1 - polyMid} format={formatCents} />
							</a>
							<a
								href={venueLinks.polymarketUrl}
								target="_blank"
								rel="noopener noreferrer"
								aria-label={`Open market on ${venueLinks.polymarketLabel}`}
								className="pointer-events-auto inline-flex size-8 items-center justify-center rounded-lg bg-white/[0.06] text-slate-300 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-polymarket focus-visible:ring-offset-1 focus-visible:ring-offset-[#090c11] sm:size-7"
							>
								<ArrowUpRight className="size-3.5" aria-hidden="true" />
							</a>
						</div>
					</div>

					{/* Row 2: Kalshi */}
					<div
						className={cn(
							"relative flex min-h-[44px] flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 transition-colors",
							activeVenue === "kalshi"
								? "border-venue-kalshi/60 bg-venue-kalshi/10"
								: "border-white/[0.08] bg-white/[0.02] hover:border-white/20",
						)}
					>
						<button
							type="button"
							aria-pressed={activeVenue === "kalshi"}
							aria-label="Show Kalshi live odds and chart"
							onClick={() => onSelectVenue?.("kalshi")}
							className="absolute inset-0 cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-kalshi focus-visible:ring-inset"
						/>
						<div className="pointer-events-none relative z-10 flex min-w-0 items-center gap-2">
							<KalshiLogo
								className={cn(
									activeVenue === "kalshi"
										? "text-venue-kalshi"
										: "text-slate-400",
								)}
							/>
							<span className="font-medium text-slate-100 text-xs">Kalshi</span>
							{kalshiLive && kalshiEnvelope?.status === "stale" ? (
								<span className="rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[10px] text-slate-400 uppercase">
									stale
								</span>
							) : null}
						</div>
						<div className="pointer-events-none relative z-10 flex flex-wrap items-center gap-1.5">
							{kalshiLive &&
							kalshiEnvelope?.mid !== null &&
							kalshiEnvelope?.mid !== undefined ? (
								<>
									<a
										href={venueLinks.kalshiUrl}
										target="_blank"
										rel="noopener noreferrer"
										aria-label={`${shortOutcomeLabel(outcomeA, 16)} ${formatCents(kalshiEnvelope.mid)} on Kalshi`}
										className="pointer-events-auto inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg bg-venue-kalshi px-3 py-1.5 font-mono font-semibold text-slate-950 text-xs transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-kalshi focus-visible:ring-offset-1 focus-visible:ring-offset-[#090c11] sm:min-h-[30px]"
									>
										<span>{shortOutcomeLabel(outcomeA, 8)}</span>
										<AnimatedNumber
											value={kalshiEnvelope.mid}
											format={formatCents}
											flash={false}
										/>
									</a>
									<a
										href={venueLinks.kalshiUrl}
										target="_blank"
										rel="noopener noreferrer"
										aria-label={`${shortOutcomeLabel(outcomeB, 16)} ${formatCents(1 - kalshiEnvelope.mid)} on Kalshi`}
										className="pointer-events-auto inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 font-mono font-semibold text-slate-100 text-xs transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-kalshi focus-visible:ring-offset-1 focus-visible:ring-offset-[#090c11] sm:min-h-[30px]"
									>
										<span>{shortOutcomeLabel(outcomeB, 8)}</span>
										<AnimatedNumber
											value={1 - kalshiEnvelope.mid}
											format={formatCents}
										/>
									</a>
								</>
							) : (
								<span className="inline-flex items-center gap-2 font-mono text-slate-400 text-xs">
									<span>{kalshiUnavailableLabel}</span>
									<span className="text-slate-500">—</span>
								</span>
							)}
							<a
								href={venueLinks.kalshiUrl}
								target="_blank"
								rel="noopener noreferrer"
								aria-label={
									venueLinks.kalshiIsExact
										? "Open market on Kalshi"
										: "Open Kalshi"
								}
								className="pointer-events-auto inline-flex size-8 items-center justify-center rounded-lg bg-white/[0.06] text-slate-300 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-kalshi focus-visible:ring-offset-1 focus-visible:ring-offset-[#090c11] sm:size-7"
							>
								<ArrowUpRight className="size-3.5" aria-hidden="true" />
							</a>
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}

function MetricTile({
	label,
	title,
	value,
	accent,
}: {
	label: string;
	title?: string;
	value: string;
	accent?: string;
}): ReactElement {
	return (
		<div
			className="flex flex-col justify-center bg-[#0b0e14] px-3 py-2.5"
			title={title}
		>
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
