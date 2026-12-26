// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/MarketTraceLens`
 * Purpose: Minimalist, unified market chart rendered directly inside the
 *   `Our Markets & Positions` card on `/dashboard`. Reuses the shared
 *   `@/features/volatility` live probability canvas, `mergeSeriesPoints`,
 *   direct CLOB WebSocket stream, Data-API v2 history, and CLOB identity hook,
 *   layered with the account's RLS DB-backed deterministic algorithm trace
 *   (`poly.account.active-market-trace.v1`) and 1-click `Live | SVG` switch.
 * Scope: Client component. Zero duplicate market queue, zero server fan-out.
 * Links: work/items/task.1791071342,
 *   https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, ChevronDown, ChevronUp } from "lucide-react";
import { type ReactElement, useEffect, useMemo, useState } from "react";
import type { MarketsTableRowGroup } from "@/app/(app)/_components/markets-table/mergeSlate";
import {
	AnimatedNumber,
	type CanvasProbabilityPoint,
	type ChartTimeframe,
	type LiveFeedMarketTarget,
	type LiveProbabilityAlgoOverlay,
	LiveProbabilityCanvas,
	mergeSeriesPoints,
	shortOutcomeLabel,
	useClobMarketIdentity,
	useMarketPriceHistory,
	usePolymarketLiveFeed,
} from "@/features/volatility";
import { cn } from "@/shared/util/cn";
import {
	activeMarketTraceQueryKey,
	fetchActiveMarketTrace,
} from "../_api/fetchActiveMarketTrace";
import { ActiveMarketTraceChart } from "./ActiveMarketTraceChart";

type ChartLens = "stream" | "svg";

const SIX_HOURS_MS = 6 * 3_600_000;

function formatCentsLabel(prob: number | null | undefined): string {
	if (prob === null || prob === undefined || !Number.isFinite(prob)) {
		return "—";
	}
	const c = Math.round(prob * 1000) / 10;
	return Number.isInteger(c) ? `${c}¢` : `${c.toFixed(1)}¢`;
}

function formatSignedUsd(value: number | null | undefined): string {
	if (value === null || value === undefined || !Number.isFinite(value)) {
		return "—";
	}
	const sign = value > 0 ? "+" : value < 0 ? "-" : "";
	return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function polymarketMarketUrl(
	eventSlug: string | null | undefined,
	marketSlug: string | null | undefined,
	conditionId: string,
): string | null {
	const cleanEvent =
		eventSlug &&
		eventSlug.trim().length > 0 &&
		eventSlug.toLowerCase() !== conditionId.toLowerCase()
			? eventSlug.trim()
			: null;
	if (cleanEvent && marketSlug && marketSlug.trim().length > 0) {
		return `https://polymarket.com/event/${encodeURIComponent(cleanEvent)}/${encodeURIComponent(marketSlug.trim())}`;
	}
	if (cleanEvent) {
		return `https://polymarket.com/event/${encodeURIComponent(cleanEvent)}`;
	}
	if (marketSlug && marketSlug.trim().length > 0) {
		return `https://polymarket.com/market/${encodeURIComponent(marketSlug.trim())}`;
	}
	return null;
}

function rowStageSummary(row: MarketsTableRowGroup | null): string | null {
	if (!row) return null;
	if (row.status === "closed") return "Closed";
	const rawStage =
		row.slate?.stage ??
		row.marketLines?.[0]?.stage ??
		(row.lines.length > 0 ? "Held" : null);
	if (!rawStage) return null;
	const label = rawStage.charAt(0).toUpperCase() + rawStage.slice(1);
	return row.slate?.rank ? `${label} · #${row.slate.rank}` : label;
}

export interface MarketTraceLensProps {
	readonly principalId: string;
	readonly conditionId: string | null;
	readonly row: MarketsTableRowGroup | null;
	readonly mode?: "live" | "paper" | undefined;
}

export function MarketTraceLens({
	principalId,
	conditionId,
	row,
	mode,
}: MarketTraceLensProps): ReactElement | null {
	const normalizedCid = conditionId ? conditionId.toLowerCase() : null;
	const [lens, setLens] = useState<ChartLens>("stream");
	const [ledgerOpen, setLedgerOpen] = useState(false);
	const [nowMs, setNowMs] = useState<number>(() => Date.now());

	const startedAtIso = row?.slate?.startsAt ?? null;
	const startsMs = startedAtIso ? Date.parse(startedAtIso) : Number.NaN;
	const hasGameStart = Number.isFinite(startsMs) && nowMs >= startsMs;
	const isRecentLiveGame = hasGameStart && nowMs - startsMs <= SIX_HOURS_MS;

	const [timeframe, setTimeframe] = useState<ChartTimeframe>(() =>
		isRecentLiveGame ? "GAME" : "ALL",
	);

	useEffect(() => {
		const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
		return () => window.clearInterval(timer);
	}, []);

	// Reset zoom & ledger state strictly when switching selected market.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset visual state on market change only
	useEffect(() => {
		const now = Date.now();
		const sMs = startedAtIso ? Date.parse(startedAtIso) : Number.NaN;
		const recent =
			Number.isFinite(sMs) && now >= sMs && now - sMs <= SIX_HOURS_MS;
		setTimeframe(recent ? "GAME" : "ALL");
		setLedgerOpen(false);
	}, [normalizedCid]);

	const activeTimeframe: ChartTimeframe =
		!hasGameStart && timeframe === "GAME" ? "ALL" : timeframe;

	const traceQuery = useQuery({
		queryKey: activeMarketTraceQueryKey(
			principalId,
			normalizedCid ?? "none",
			mode,
		),
		queryFn: ({ signal }) =>
			fetchActiveMarketTrace({
				conditionId: normalizedCid as string,
				...(mode ? { mode } : {}),
				signal,
			}),
		enabled: normalizedCid !== null,
		staleTime: 10_000,
		retry: false,
	});

	const traceData = traceQuery.data ?? null;
	const trace = traceData?.trace ?? null;

	const { identity } = useClobMarketIdentity(normalizedCid);

	const hasDbTokenIds = Boolean(
		traceData?.market.token_ids[0] &&
			!traceData.market.token_ids[0].startsWith("unknown-") &&
			traceData.market.token_ids[1] &&
			!traceData.market.token_ids[1].startsWith("unknown-"),
	);
	const tokenIds: readonly [string, string] = hasDbTokenIds
		? (traceData?.market.token_ids as [string, string])
		: (identity?.tokenIds ?? ["", ""]);

	const hasDbOutcomes = Boolean(
		traceData &&
			traceData.market.outcomes[0] !== "Outcome A" &&
			traceData.market.outcomes[1] !== "Outcome B",
	);
	const outcomes: readonly [string, string] = useMemo(() => {
		if (hasDbOutcomes && traceData) {
			return traceData.market.outcomes as [string, string];
		}
		if (identity?.outcomes) {
			if (!hasDbTokenIds || !identity.tokenIds) {
				return identity.outcomes;
			}
			if (identity.tokenIds[0] === tokenIds[0]) {
				return identity.outcomes;
			}
			if (identity.tokenIds[0] === tokenIds[1]) {
				return [identity.outcomes[1], identity.outcomes[0]];
			}
		}
		return ["Outcome A", "Outcome B"];
	}, [hasDbOutcomes, traceData, hasDbTokenIds, identity, tokenIds]);

	const trackedTargets = useMemo<LiveFeedMarketTarget[]>(() => {
		if (
			normalizedCid &&
			tokenIds[0] &&
			tokenIds[1] &&
			!tokenIds[0].startsWith("unknown-") &&
			!tokenIds[1].startsWith("unknown-")
		) {
			return [{ conditionId: normalizedCid, tokenIds }];
		}
		return [];
	}, [normalizedCid, tokenIds]);

	const liveFeed = usePolymarketLiveFeed(trackedTargets);

	const { points: historyPoints } = useMarketPriceHistory({
		tokenId: tokenIds[0],
		timeframe: activeTimeframe,
		startedAtIso,
	});

	const serverPoints = useMemo<CanvasProbabilityPoint[]>(
		() => trace?.priceSeries ?? [],
		[trace?.priceSeries],
	);
	const liveTicks = normalizedCid
		? (liveFeed.liveTicksByConditionId[normalizedCid] ?? [])
		: [];
	const liveQuote = normalizedCid
		? liveFeed.quotesByConditionId[normalizedCid]
		: undefined;
	const tradePrints = normalizedCid
		? (liveFeed.tradePrintsByConditionId[normalizedCid] ?? [])
		: [];

	const canvasPoints = useMemo(
		() =>
			mergeSeriesPoints(
				historyPoints,
				serverPoints,
				liveTicks,
				activeTimeframe,
				nowMs,
			),
		[historyPoints, serverPoints, liveTicks, activeTimeframe, nowMs],
	);

	const liveMid = useMemo(() => {
		if (liveQuote) return liveQuote.mid;
		const lastCanvas = canvasPoints[canvasPoints.length - 1];
		if (lastCanvas) return lastCanvas.mid;
		if (trace?.currentMidA !== null && trace?.currentMidA !== undefined) {
			return trace.currentMidA;
		}
		if (identity?.initialMid !== null && identity?.initialMid !== undefined) {
			return identity.initialMid;
		}
		return 0.5;
	}, [liveQuote, canvasPoints, trace?.currentMidA, identity?.initialMid]);

	const algoOverlay = useMemo<LiveProbabilityAlgoOverlay | null>(() => {
		if (!trace) return null;
		return {
			lines: trace.lines,
			markers: trace.markers,
			zones: trace.zones,
		};
	}, [trace]);

	if (!normalizedCid) return null;

	const title =
		identity?.question ??
		(traceData && !/^Condition 0x/i.test(traceData.market.title)
			? traceData.market.title
			: null) ??
		row?.eventTitle ??
		row?.marketLines?.[0]?.marketTitle ??
		`Condition ${normalizedCid.slice(0, 10)}…`;

	const pmUrl = polymarketMarketUrl(
		traceData?.market.event_slug ?? row?.eventSlug ?? null,
		traceData?.market.market_slug ?? identity?.marketSlug ?? null,
		normalizedCid,
	);

	const pctA = Math.round(liveMid * 100);
	const pctB = 100 - pctA;
	const availableTimeframes: readonly ChartTimeframe[] = hasGameStart
		? ["ALL", "GAME", "LIVE"]
		: ["ALL", "LIVE"];

	const matchedShares = trace?.summary.matchedShares ?? 0;
	const unmatchedShares = trace?.summary.unmatchedShares ?? 0;
	const fillsCount = traceData?.recent_fills.length ?? 0;
	const restingCount = traceData?.resting_orders.length ?? 0;
	const hasActivity =
		matchedShares > 0 ||
		unmatchedShares > 0 ||
		fillsCount > 0 ||
		restingCount > 0 ||
		row?.pnlUsd != null;

	const targetLine = trace?.lines.find(
		(l) =>
			l.kind === "desired_hedge_target" ||
			l.kind === "desired_sell" ||
			l.kind === "resting_order" ||
			l.kind === "desired_quote",
	);
	const stageFallback = rowStageSummary(row);

	const showBottomStrip = Boolean(hasActivity || targetLine || stageFallback);

	return (
		<div
			data-testid="market-trace-lens"
			data-condition-id={normalizedCid}
			className="min-h-[340px] overflow-hidden rounded-xl border border-white/[0.08] bg-[#0b0e14] text-slate-100"
		>
			{/* Quiet header: title + live dot + external icon + lens/timeframe switch */}
			<div className="flex flex-col gap-2 px-4 pt-3.5 pb-2 sm:flex-row sm:items-start sm:justify-between">
				<div className="min-w-0 flex-1 space-y-1">
					<div className="flex min-w-0 items-center gap-1.5">
						<h3 className="min-w-0 truncate font-medium text-slate-100 text-sm leading-snug sm:text-base">
							{title}
						</h3>
						{liveFeed.wsStatus === "live" ? (
							<span
								className="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400"
								title="Live stream"
								aria-label="Live stream"
							/>
						) : null}
						{pmUrl ? (
							<a
								href={pmUrl}
								target="_blank"
								rel="noopener noreferrer"
								aria-label="Open on Polymarket"
								title="Open on Polymarket"
								className="shrink-0 text-slate-500 transition-colors hover:text-slate-200"
							>
								<ArrowUpRight className="size-3.5" aria-hidden="true" />
							</a>
						) : null}
					</div>

					<div className="flex items-baseline gap-4">
						<div className="flex items-baseline gap-1.5">
							<span className="font-mono font-semibold text-2xl text-[#6ca0ff] tabular-nums">
								<AnimatedNumber value={pctA} format={(v) => `${v}%`} />
							</span>
							<span className="text-slate-400 text-xs">
								{shortOutcomeLabel(outcomes[0], 18)}
							</span>
						</div>
						<div className="flex items-baseline gap-1.5">
							<span className="font-mono font-medium text-slate-400 text-xl tabular-nums">
								<AnimatedNumber value={pctB} format={(v) => `${v}%`} />
							</span>
							<span className="text-slate-500 text-xs">
								{shortOutcomeLabel(outcomes[1], 18)}
							</span>
						</div>
					</div>
				</div>

				<div className="flex shrink-0 items-center gap-2">
					<fieldset
						aria-label="Chart lens"
						className="m-0 flex items-center gap-0.5 rounded-full border-0 bg-white/[0.05] p-0.5"
					>
						<button
							type="button"
							aria-pressed={lens === "stream"}
							onClick={() => setLens("stream")}
							className={cn(
								"rounded-full px-2.5 py-0.5 font-mono font-medium text-[11px] transition-colors",
								lens === "stream"
									? "bg-white/15 text-white"
									: "text-slate-400 hover:text-slate-200",
							)}
						>
							Live
						</button>
						<button
							type="button"
							aria-pressed={lens === "svg"}
							onClick={() => setLens("svg")}
							className={cn(
								"rounded-full px-2.5 py-0.5 font-mono font-medium text-[11px] transition-colors",
								lens === "svg"
									? "bg-white/15 text-white"
									: "text-slate-400 hover:text-slate-200",
							)}
						>
							SVG
						</button>
					</fieldset>

					{lens === "stream" ? (
						<fieldset
							aria-label="Chart timeframe"
							className="m-0 flex items-center gap-0.5 rounded-full border-0 bg-white/[0.04] p-0.5"
						>
							{availableTimeframes.map((tf) => (
								<button
									key={tf}
									type="button"
									aria-pressed={activeTimeframe === tf}
									onClick={() => setTimeframe(tf)}
									className={cn(
										"rounded-full px-2 py-0.5 font-mono font-medium text-[11px] transition-colors",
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
			</div>

			{/* Chart canvas OR deterministic Algo Contract SVG */}
			<div className="px-3 pb-2">
				{lens === "svg" ? (
					traceData ? (
						<ActiveMarketTraceChart
							trace={traceData.trace}
							traceDigest={traceData.trace_digest}
							svg={traceData.image.svg}
							imageSha256={traceData.image.sha256}
							width={traceData.image.width}
							height={traceData.image.height}
							compact
						/>
					) : traceQuery.isLoading ? (
						<div className="h-56 w-full animate-pulse rounded-lg bg-white/[0.03] sm:h-72" />
					) : (
						<div className="flex h-56 items-center justify-center rounded-lg border border-white/[0.06] bg-[#0a0d12] px-4 text-center text-slate-400 text-xs sm:h-72">
							Trace unavailable for this market.
						</div>
					)
				) : (
					<LiveProbabilityCanvas
						marketKey={normalizedCid}
						points={canvasPoints}
						outcomes={outcomes}
						tradePrints={tradePrints}
						liveMid={liveMid}
						timeframe={activeTimeframe}
						algoOverlay={algoOverlay}
						showTradePrints={false}
					/>
				)}
			</div>

			{/* Compact essentials strip — only non-empty facts */}
			{showBottomStrip ? (
				<div className="border-white/[0.06] border-t bg-[#090c11] px-4 py-2 text-xs">
					<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
						<div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono tabular-nums">
							{matchedShares > 0 || unmatchedShares > 0 ? (
								<span className="text-slate-300">
									{matchedShares > 0
										? `Matched ${matchedShares.toFixed(1)}`
										: null}
									{matchedShares > 0 && unmatchedShares > 0 ? " · " : null}
									{unmatchedShares > 0
										? `Open ${unmatchedShares.toFixed(1)} sh`
										: null}
								</span>
							) : null}
							{trace?.summary.pairVwap !== null &&
							trace?.summary.pairVwap !== undefined ? (
								<span className="text-slate-300">
									Pair {formatCentsLabel(trace.summary.pairVwap)}
								</span>
							) : null}
							{row?.pnlUsd !== null && row?.pnlUsd !== undefined ? (
								<span
									className={
										row.pnlUsd > 0
											? "text-emerald-400"
											: row.pnlUsd < 0
												? "text-rose-400"
												: "text-slate-400"
									}
								>
									{formatSignedUsd(row.pnlUsd)} P/L
								</span>
							) : null}
							{targetLine ? (
								<span className="truncate text-sky-300">{targetLine.label}</span>
							) : stageFallback ? (
								<span className="text-slate-400">{stageFallback}</span>
							) : null}
						</div>

						{traceData && (fillsCount > 0 || restingCount > 0) ? (
							<button
								type="button"
								aria-expanded={ledgerOpen}
								onClick={() => setLedgerOpen((prev) => !prev)}
								className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] text-slate-300 transition-colors hover:bg-white/12 hover:text-white"
							>
								{ledgerOpen ? (
									<ChevronUp className="size-3" aria-hidden="true" />
								) : (
									<ChevronDown className="size-3" aria-hidden="true" />
								)}
								Trades ({fillsCount}) · Orders ({restingCount})
							</button>
						) : null}
					</div>

					{ledgerOpen && traceData ? (
						<div className="mt-2.5 grid gap-3 border-white/[0.06] border-t pt-2.5 md:grid-cols-2">
							{restingCount > 0 ? (
								<div className="min-w-0">
									<div className="mb-1 font-mono text-[10px] text-slate-400 uppercase tracking-wider">
										Resting Orders
									</div>
									<div className="overflow-x-auto rounded-lg border border-white/[0.06]">
										<table className="w-full text-left font-mono text-[11px]">
											<thead className="bg-white/[0.03] text-slate-400">
												<tr>
													<th className="px-2 py-1 font-normal">Side</th>
													<th className="px-2 py-1 text-right font-normal">
														Limit
													</th>
													<th className="px-2 py-1 text-right font-normal">
														Sh
													</th>
													<th className="px-2 py-1 text-right font-normal">
														Status
													</th>
												</tr>
											</thead>
											<tbody className="divide-y divide-white/[0.05]">
												{traceData.resting_orders.map((order) => (
													<tr key={order.order_id}>
														<td className="px-2 py-1">{order.side}</td>
														<td className="px-2 py-1 text-right tabular-nums">
															{formatCentsLabel(order.limit_price)}
														</td>
														<td className="px-2 py-1 text-right tabular-nums">
															{order.shares !== null
																? order.shares.toFixed(1)
																: "—"}
														</td>
														<td className="px-2 py-1 text-right text-slate-400">
															{order.status}
														</td>
													</tr>
												))}
											</tbody>
										</table>
									</div>
								</div>
							) : null}

							{fillsCount > 0 ? (
								<div className="min-w-0">
									<div className="mb-1 font-mono text-[10px] text-slate-400 uppercase tracking-wider">
										Recent Trades
									</div>
									<div className="max-h-48 overflow-auto rounded-lg border border-white/[0.06]">
										<table className="w-full text-left font-mono text-[11px]">
											<thead className="bg-white/[0.03] text-slate-400">
												<tr>
													<th className="px-2 py-1 font-normal">Outcome</th>
													<th className="px-2 py-1 text-right font-normal">
														Px
													</th>
													<th className="px-2 py-1 text-right font-normal">
														Sh
													</th>
													<th className="px-2 py-1 text-right font-normal">
														Role
													</th>
												</tr>
											</thead>
											<tbody className="divide-y divide-white/[0.05]">
												{traceData.recent_fills.map((fill) => (
													<tr key={fill.id}>
														<td className="max-w-[140px] truncate px-2 py-1">
															{fill.side} {fill.outcome}
														</td>
														<td className="px-2 py-1 text-right tabular-nums">
															{formatCentsLabel(fill.price)}
														</td>
														<td className="px-2 py-1 text-right tabular-nums">
															{fill.shares.toFixed(1)}
														</td>
														<td className="px-2 py-1 text-right text-slate-400">
															{fill.role}
														</td>
													</tr>
												))}
											</tbody>
										</table>
									</div>
								</div>
							) : null}
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}
