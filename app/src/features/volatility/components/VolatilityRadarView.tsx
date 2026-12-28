// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/VolatilityRadarView`
 * Purpose: Top-level interactive Maximum Volatility Radar view combining class
 *   filters, auto-rotate/pin state, Hero Spotlight, #2–#5 runner-up strip, and
 *   sortable scanner table.
 * Scope: Client component. Hydrated with SSR `initialSnapshot` (`PAINT_SAVED_FIRST`).
 * Side-effects: periodic polling via `useVolatilitySnapshot`, direct CLOB WS
 *   via `usePolymarketLiveFeed`, and Kalshi SSE via `useKalshiLiveFeed`.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar
 * @public
 */

"use client";

import type {
	PolyVolatilityMarket,
	PolyVolatilityMarketClass,
	PolyVolatilitySnapshotResponse,
	PredictionVenueId,
	PredictionVenueQuoteEnvelope,
} from "@cogni/poly-node-contracts";
import {
	getCoreRowModel,
	getSortedRowModel,
	type SortingState,
	useReactTable,
} from "@tanstack/react-table";
import { AlertTriangle, ArrowDownWideNarrow, Flame } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useMemo, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components";
import type { SiteJurisdiction } from "@/shared/geo/venue-links";
import { cn } from "@/shared/util/cn";
import { useKalshiLiveFeed } from "../hooks/useKalshiLiveFeed";
import { usePolymarketLiveFeed } from "../hooks/usePolymarketLiveFeed";
import { useVolatilitySnapshot } from "../hooks/useVolatilitySnapshot";
import { MarketDataGrid } from "./MarketDataGrid";
import { RunnerUpStrip } from "./RunnerUpStrip";
import { TickAgeCounter } from "./TickAgeCounter";
import { VolatilityHeroCard } from "./VolatilityHeroCard";
import { VolatilityMethodologyFooter } from "./VolatilityMethodologyFooter";
import {
	makeVolatilityScannerColumns,
	type VolatilityScannerMeta,
} from "./volatilityScannerColumns";

type ClassFilter = "all" | PolyVolatilityMarketClass;

const QUICK_SORT_OPTIONS: readonly {
	readonly id: string;
	readonly label: string;
	readonly desc: boolean;
}[] = [
	{ id: "score", label: "Volatility", desc: true },
	{ id: "impendingGamma", label: "Crunch", desc: true },
	{ id: "oscillationBv", label: "Chop", desc: true },
	{ id: "jumpShare", label: "Spikes", desc: true },
	{ id: "tau", label: "Left", desc: false },
	{ id: "volume", label: "Vol", desc: true },
];

function resolveKalshiEnvelope(
	market: PolyVolatilityMarket,
	envelopesByConditionId: Readonly<
		Record<string, PredictionVenueQuoteEnvelope>
	>,
): PredictionVenueQuoteEnvelope | undefined {
	return (
		envelopesByConditionId[market.conditionId] ??
		market.venues?.find((v) => v.venue === "kalshi")
	);
}

export function VolatilityRadarView({
	initialSnapshot,
	siteJurisdiction: _siteJurisdiction = "global",
	effectiveJurisdiction = "global",
	initialVenue = "polymarket",
}: {
	readonly initialSnapshot: PolyVolatilitySnapshotResponse;
	readonly siteJurisdiction?: SiteJurisdiction;
	readonly effectiveJurisdiction?: SiteJurisdiction;
	readonly initialVenue?: PredictionVenueId | undefined;
}): ReactElement {
	const { snapshot, nowMs, ageSec, isError, errorMessage } =
		useVolatilitySnapshot(initialSnapshot);

	const [classFilter, setClassFilter] = useState<ClassFilter>("all");
	const [pinnedConditionId, setPinnedConditionId] = useState<string | null>(
		null,
	);
	const [activeVenue, setActiveVenue] =
		useState<PredictionVenueId>(initialVenue);

	const handleSelectVenue = useCallback((venue: PredictionVenueId) => {
		setActiveVenue(venue);
		if (typeof window === "undefined") return;
		const url = new URL(window.location.href);
		url.searchParams.set("venue", venue);
		window.history.replaceState(
			window.history.state,
			"",
			`${url.pathname}${url.search}${url.hash}`,
		);
	}, []);

	const filteredMarkets = useMemo(() => {
		if (classFilter === "all") return snapshot.markets;
		return snapshot.markets.filter((m) => m.marketClass === classFilter);
	}, [snapshot.markets, classFilter]);

	const activeHero = useMemo(() => {
		if (filteredMarkets.length === 0) return null;
		if (pinnedConditionId) {
			const pinned = filteredMarkets.find(
				(m) => m.conditionId === pinnedConditionId,
			);
			if (pinned) return pinned;
		}
		if (snapshot.heroConditionId) {
			const serverHero = filteredMarkets.find(
				(m) => m.conditionId === snapshot.heroConditionId,
			);
			if (serverHero) return serverHero;
		}
		return filteredMarkets[0] ?? null;
	}, [filteredMarkets, pinnedConditionId, snapshot.heroConditionId]);

	const runnerUps = useMemo(() => {
		if (!activeHero) return [];
		return filteredMarkets
			.filter((m) => m.conditionId !== activeHero.conditionId)
			.slice(0, 4);
	}, [filteredMarkets, activeHero]);

	const trackedMarkets = useMemo(
		() => (activeHero ? [activeHero, ...runnerUps] : []),
		[activeHero, runnerUps],
	);
	const liveFeed = usePolymarketLiveFeed(trackedMarkets);
	const kalshiFeed = useKalshiLiveFeed(trackedMarkets);

	const [sorting, setSorting] = useState<SortingState>([
		{ id: "score", desc: true },
	]);
	const scannerColumns = useMemo(() => makeVolatilityScannerColumns(), []);
	const scannerMeta = useMemo<VolatilityScannerMeta>(
		() => ({
			nowMs,
			heroConditionId: activeHero?.conditionId ?? null,
			effectiveJurisdiction,
			quotesByConditionId: liveFeed.quotesByConditionId,
			kalshiEnvelopesByConditionId: kalshiFeed.envelopesByConditionId,
		}),
		[
			nowMs,
			activeHero?.conditionId,
			effectiveJurisdiction,
			liveFeed.quotesByConditionId,
			kalshiFeed.envelopesByConditionId,
		],
	);
	const scannerRowSelection = useMemo(
		() => (activeHero ? { [activeHero.conditionId]: true } : {}),
		[activeHero],
	);
	const scannerTable = useReactTable({
		data: filteredMarkets as PolyVolatilityMarket[],
		columns: scannerColumns,
		meta: scannerMeta,
		enableRowSelection: true,
		getRowId: (row) => row.conditionId,
		getCoreRowModel: getCoreRowModel(),
		getSortedRowModel: getSortedRowModel(),
		state: { sorting, rowSelection: scannerRowSelection },
		onSortingChange: setSorting,
	});
	const activeSortId = sorting[0]?.id ?? "score";

	const handleSelectMarket = useCallback((conditionId: string) => {
		setPinnedConditionId((prev) => (prev === conditionId ? null : conditionId));
	}, []);
	const handleClearPin = useCallback(() => setPinnedConditionId(null), []);

	const newestLiveTickMs = useMemo(() => {
		let maxMs: number | null = kalshiFeed.lastTickMs;
		for (const quote of Object.values(liveFeed.quotesByConditionId)) {
			if (
				Number.isFinite(quote.updatedAtMs) &&
				(maxMs === null || quote.updatedAtMs > maxMs)
			) {
				maxMs = quote.updatedAtMs;
			}
		}
		return maxMs;
	}, [kalshiFeed.lastTickMs, liveFeed.quotesByConditionId]);

	const anyLive =
		liveFeed.wsStatus === "live" || kalshiFeed.sseStatus === "live";
	const pillLabel =
		snapshot.status === "degraded" || isError
			? "DEGRADED"
			: anyLive
				? "LIVE"
				: "SYNC";
	const pillDotTone =
		pillLabel === "DEGRADED"
			? "text-amber-400"
			: pillLabel === "LIVE"
				? "text-emerald-400"
				: "text-sky-400";

	const formatFeedState = (state: string) =>
		state === "live"
			? "Live"
			: state === "connecting" || state === "reconnecting"
				? "Connecting"
				: "Offline";

	return (
		<div
			data-venue={activeVenue}
			className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-3 py-5 sm:px-6 sm:py-6"
		>
			{/* Header bar */}
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex items-center gap-2">
					<Flame className="size-5 text-amber-400" aria-hidden="true" />
					<h1 className="font-bold text-xl tracking-tight sm:text-2xl">
						Maximum Volatility
					</h1>
				</div>

				<Popover>
					<PopoverTrigger asChild>
						<button
							type="button"
							aria-label="Live feed status and freshness details"
							className="inline-flex min-h-[36px] items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 font-mono text-muted-foreground text-xs tabular-nums transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-polymarket"
						>
							<span
								className={cn(
									"size-2 rounded-full bg-current",
									pillDotTone,
									pillLabel === "LIVE"
										? "animate-pulse motion-reduce:animate-none"
										: "",
								)}
							/>
							<span className="font-semibold text-foreground">{pillLabel}</span>
							<TickAgeCounter
								referenceMs={newestLiveTickMs}
								fallbackLabel={`${ageSec}s`}
								className="text-muted-foreground"
							/>
						</button>
					</PopoverTrigger>
					<PopoverContent
						align="end"
						className="w-64 rounded-xl border border-white/10 bg-[#0f1520] p-3 text-slate-100 shadow-2xl"
					>
						<div className="space-y-1.5 font-mono text-xs">
							<div className="flex items-center justify-between gap-2">
								<span className="text-slate-400">Polymarket WS</span>
								<span className="text-slate-100">
									{formatFeedState(liveFeed.wsStatus)}
								</span>
							</div>
							<div className="flex items-center justify-between gap-2">
								<span className="text-slate-400">Kalshi SSE</span>
								<span className="text-slate-100">
									{formatFeedState(kalshiFeed.sseStatus)}
								</span>
							</div>
							<div className="border-white/10 border-t pt-1.5 text-[11px] text-slate-300 leading-relaxed">
								Rank scan: {ageSec}s ago (30s server / 10s edge cache)
							</div>
							{isError ? (
								<div className="text-[11px] text-amber-300">
									Last refresh error: {errorMessage ?? "unavailable"}
								</div>
							) : null}
						</div>
					</PopoverContent>
				</Popover>
			</div>

			{/* Class filter & counts */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-1.5">
					{(
						[
							{ id: "all", label: "All" },
							{ id: "sports_esports", label: "Sports" },
							{ id: "crypto_short", label: "Crypto" },
						] as const
					).map((tab) => (
						<button
							key={tab.id}
							type="button"
							aria-pressed={classFilter === tab.id}
							onClick={() => setClassFilter(tab.id)}
							className={cn(
								"rounded-full px-3 py-1 font-medium text-xs transition-colors",
								classFilter === tab.id
									? "bg-primary text-primary-foreground"
									: "bg-secondary text-muted-foreground hover:text-foreground",
							)}
						>
							{tab.label}
						</button>
					))}
				</div>

				<div className="font-mono text-muted-foreground text-xs tabular-nums">
					{snapshot.universeCounts.sportsEsports ?? "—"} sports ·{" "}
					{snapshot.universeCounts.cryptoShort ?? "—"} crypto ·{" "}
					{snapshot.universeCounts.eligible ?? "—"} eligible
				</div>
			</div>

			{/* Degraded / warning / fetch-error banners */}
			{isError ? (
				<div className="flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-destructive text-xs">
					<AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
					<span>
						Refresh failed ({errorMessage ?? "unavailable"}). Showing last saved
						snapshot from {ageSec}s ago.
					</span>
				</div>
			) : null}

			{snapshot.warnings.length > 0 && snapshot.status !== "ok" ? (
				<div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-amber-300 text-xs">
					<AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
					<span className="truncate">
						{snapshot.status === "warming"
							? "Initial live scan in progress — values appear automatically."
							: `Degraded scan: ${snapshot.warnings.join(" · ")}`}
					</span>
				</div>
			) : null}

			{/* Main Hero + Runner-Up Queue */}
			{activeHero ? (
				<div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
					<VolatilityHeroCard
						market={activeHero}
						isPinned={pinnedConditionId === activeHero.conditionId}
						challenger={
							snapshot.challenger &&
							filteredMarkets.some(
								(m) => m.conditionId === snapshot.challenger?.conditionId,
							)
								? snapshot.challenger
								: null
						}
						nowMs={nowMs}
						wsStatus={liveFeed.wsStatus}
						effectiveJurisdiction={effectiveJurisdiction}
						activeVenue={activeVenue}
						onSelectVenue={handleSelectVenue}
						kalshiEnvelope={resolveKalshiEnvelope(
							activeHero,
							kalshiFeed.envelopesByConditionId,
						)}
						kalshiTicks={
							kalshiFeed.liveTicksByConditionId[activeHero.conditionId]
						}
						kalshiSseStatus={kalshiFeed.sseStatus}
						liveQuote={liveFeed.quotesByConditionId[activeHero.conditionId]}
						liveTicks={liveFeed.liveTicksByConditionId[activeHero.conditionId]}
						tradePrints={
							liveFeed.tradePrintsByConditionId[activeHero.conditionId]
						}
						onClearPin={handleClearPin}
					/>
					<RunnerUpStrip
						markets={runnerUps}
						heroConditionId={activeHero.conditionId}
						pinnedConditionId={pinnedConditionId}
						challenger={
							snapshot.challenger &&
							filteredMarkets.some(
								(m) => m.conditionId === snapshot.challenger?.conditionId,
							)
								? snapshot.challenger
								: null
						}
						nowMs={nowMs}
						quotesByConditionId={liveFeed.quotesByConditionId}
						onSelectMarket={handleSelectMarket}
					/>
				</div>
			) : (
				<div className="rounded-2xl border border-white/[0.07] bg-[#0b0e14] px-6 py-12 text-center text-slate-300">
					<p className="font-medium text-base">
						{snapshot.status === "warming"
							? "Scanning live Polymarket markets…"
							: "No contested near-resolution markets match this filter right now."}
					</p>
					<p className="mt-1 text-slate-400 text-xs">
						{snapshot.status === "warming"
							? "Auto-refreshing every 15 seconds."
							: "Try switching back to All live or check again as games tip off."}
					</p>
				</div>
			)}

			{/* Unified dark-terminal DataGrid scanner (shared with /dashboard) */}
			{filteredMarkets.length > 0 ? (
				<MarketDataGrid<PolyVolatilityMarket>
					table={scannerTable}
					recordCount={filteredMarkets.length}
					onRowClick={(market) => handleSelectMarket(market.conditionId)}
					emptyMessage="No markets."
					header={
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex items-center gap-2 font-semibold text-sm text-white">
								<ArrowDownWideNarrow
									className="size-4 text-sky-400"
									aria-hidden="true"
								/>
								<span className="tabular-nums">
									Live ({filteredMarkets.length})
								</span>
							</div>
							<div className="flex flex-wrap items-center gap-1.5">
								{QUICK_SORT_OPTIONS.map((opt) => (
									<button
										key={opt.id}
										type="button"
										aria-pressed={activeSortId === opt.id}
										onClick={() => setSorting([{ id: opt.id, desc: opt.desc }])}
										className={cn(
											"rounded-full px-2.5 py-1 font-mono text-[11px] transition-colors",
											activeSortId === opt.id
												? "bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40"
												: "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200",
										)}
									>
										{opt.label}
									</button>
								))}
							</div>
						</div>
					}
				/>
			) : null}

			{/* Quant definitions, active filters & Knowledge Hub links */}
			<VolatilityMethodologyFooter
				selectorVersion={snapshot.selectorVersion}
				admissionThresholds={snapshot.admissionThresholds}
			/>
		</div>
	);
}
