// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/MarketTraceLens`
 * Purpose: Minimalist, unified market chart rendered directly inside the
 *   `Our Markets & Positions` card on `/dashboard`. Supports:
 *     - Polymarket-style multi-line Event overview (`All lines`, default when
 *       clicking a multi-line event row) via `poly_market_metadata_event_slug_idx`
 *       `event_siblings`, `useMultiMarketPriceHistory`, and `usePolymarketLiveFeed`.
 *     - Single-line TradingView stepped Green/Red Position Box + synced
 *       Tracking P&L ($) sub-pane + standardized standing unfilled orders
 *       (`poly.account.active-market-trace.v1`) + 1-click `Live | SVG` switch.
 *     - Strict per-line vs event P&L isolation (never displays parent event
 *       total under a single bracket line).
 * Scope: Client component. Imports only zero-`node:*` pure modules from
 *   `@/features/algorithms/market-trace-{position,types}` (never the barrel).
 * Links: work/items/task.1791071366,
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
	computeTrackingPnlAtPrice,
	findActivePositionStep,
	formatPositionDirectionSummary,
} from "@/features/algorithms/market-trace-position";
import {
	AnimatedNumber,
	type CanvasMultiSeries,
	type CanvasProbabilityPoint,
	type ChartTimeframe,
	type LiveFeedMarketTarget,
	type LiveProbabilityAlgoOverlay,
	LiveProbabilityCanvas,
	type MultiHistoryTarget,
	mergeSeriesPoints,
	shortOutcomeLabel,
	useClobMarketIdentities,
	useClobMarketIdentity,
	useMarketPriceHistory,
	useMultiMarketPriceHistory,
	usePolymarketLiveFeed,
} from "@/features/volatility";
import { cn } from "@/shared/util/cn";
import {
	activeMarketTraceQueryKey,
	fetchActiveMarketTrace,
} from "../_api/fetchActiveMarketTrace";
import { ActiveMarketTraceChart } from "./ActiveMarketTraceChart";

type ChartLens = "stream" | "svg";
type ViewMode = "event" | "line";

const SIX_HOURS_MS = 6 * 3_600_000;
const MAX_EVENT_CURVES = 6;
const MULTI_SERIES_COLORS = [
	"#6ca0ff",
	"#f59e0b",
	"#22c55e",
	"#f43f5e",
	"#a78bfa",
	"#38bdf8",
] as const;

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

function extractShortLabel(
	rawTitle: string | null | undefined,
	conditionId: string,
): string {
	const title = rawTitle?.trim() ?? "";
	const tempMatch = title.match(
		/\b(-?\d+\s*°[CF](?:\s+or\s+(?:higher|lower|above|below))?)\b/i,
	);
	if (tempMatch?.[1]) return tempMatch[1].replace(/\s+/g, " ");
	if (title.length > 0) {
		return title.length <= 16 ? title : `${title.slice(0, 15)}…`;
	}
	return conditionId.slice(0, 8);
}

function linePnlFromRow(
	row: MarketsTableRowGroup | null,
	conditionId: string,
): number | null {
	if (!row) return null;
	const lc = conditionId.toLowerCase();
	const fromMarketLine = row.marketLines?.find(
		(m) => m.conditionId.toLowerCase() === lc,
	)?.line?.pnlUsd;
	if (typeof fromMarketLine === "number" && Number.isFinite(fromMarketLine)) {
		return fromMarketLine;
	}
	const fromLine = row.lines.find(
		(l) => l.conditionId.toLowerCase() === lc,
	)?.pnlUsd;
	if (typeof fromLine === "number" && Number.isFinite(fromLine)) {
		return fromLine;
	}
	return null;
}

interface EventSiblingEntry {
	readonly conditionId: string;
	readonly label: string;
	readonly title: string;
	readonly tokenIds: readonly [string, string];
	readonly outcomes: readonly [string, string];
	readonly lastPriceA: number | null;
	readonly pnlUsd: number | null;
	readonly isHeldOrQuoted: boolean;
}

export interface MarketTraceLensProps {
	readonly principalId: string;
	readonly conditionId: string | null;
	readonly row: MarketsTableRowGroup | null;
	readonly mode?: "live" | "paper" | undefined;
	readonly selectionScope?: "event" | "line" | undefined;
	readonly onSelectLine?: ((conditionId: string) => void) | undefined;
}

export function MarketTraceLens({
	principalId,
	conditionId,
	row,
	mode,
	selectionScope = "event",
	onSelectLine,
}: MarketTraceLensProps): ReactElement | null {
	const normalizedCid = conditionId ? conditionId.toLowerCase() : null;
	const [lens, setLens] = useState<ChartLens>("stream");
	const [viewMode, setViewMode] = useState<ViewMode>(
		selectionScope === "line" ? "line" : "event",
	);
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

	// Reset zoom, ledger, and default view mode strictly on selection change.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset visual state on market/scope change only
	useEffect(() => {
		const now = Date.now();
		const sMs = startedAtIso ? Date.parse(startedAtIso) : Number.NaN;
		const recent =
			Number.isFinite(sMs) && now >= sMs && now - sMs <= SIX_HOURS_MS;
		setTimeframe(recent ? "GAME" : "ALL");
		setLedgerOpen(false);
		setViewMode(selectionScope === "line" ? "line" : "event");
		setLens("stream");
	}, [normalizedCid, selectionScope]);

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

	const heldMissingTokenCids = useMemo(() => {
		const serverSet = new Set(
			(traceData?.event_siblings ?? [])
				.filter(
					(s) =>
						s.token_ids[0] &&
						s.token_ids[1] &&
						!s.token_ids[0].startsWith("unknown-") &&
						!s.token_ids[1].startsWith("unknown-"),
				)
				.map((s) => s.condition_id.toLowerCase()),
		);
		const out: string[] = [];
		const add = (cidRaw: string) => {
			const cid = cidRaw.toLowerCase();
			if (
				cid !== normalizedCid &&
				/^0x[0-9a-f]{64}$/.test(cid) &&
				!serverSet.has(cid) &&
				!out.includes(cid)
			) {
				out.push(cid);
			}
		};
		for (const ml of row?.marketLines ?? []) add(ml.conditionId);
		for (const l of row?.lines ?? []) add(l.conditionId);
		return out;
	}, [traceData?.event_siblings, row, normalizedCid]);

	const heldIdentitiesByCid = useClobMarketIdentities(heldMissingTokenCids);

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

	// Build unified ordered event sibling list: ALL held/quoted lines first, then top unheld leaders.
	const eventSiblings = useMemo<EventSiblingEntry[]>(() => {
		const byCid = new Map<string, EventSiblingEntry>();
		const serverSiblings = traceData?.event_siblings ?? [];
		const serverByCid = new Map(
			serverSiblings.map((s) => [s.condition_id.toLowerCase(), s]),
		);

		const addHeldRow = (
			cidRaw: string,
			titleRaw: string | null | undefined,
			pnlUsd: number | null,
		) => {
			const cid = cidRaw.toLowerCase();
			if (!/^0x[0-9a-f]{64}$/.test(cid) || byCid.has(cid)) return;
			const srv = serverByCid.get(cid);
			const fetched = heldIdentitiesByCid[cid];
			const tokens: readonly [string, string] = srv
				? srv.token_ids
				: fetched?.tokenIds
					? fetched.tokenIds
					: cid === normalizedCid
						? tokenIds
						: ["", ""];
			byCid.set(cid, {
				conditionId: cid,
				label: srv?.label ?? extractShortLabel(titleRaw, cid),
				title:
					srv?.title ??
					fetched?.question ??
					titleRaw ??
					`Condition ${cid.slice(0, 10)}…`,
				tokenIds: tokens,
				outcomes: srv?.outcomes ?? fetched?.outcomes ?? ["Yes", "No"],
				lastPriceA: srv?.last_price_a ?? fetched?.initialMid ?? null,
				pnlUsd,
				isHeldOrQuoted: true,
			});
		};

		if (row?.marketLines) {
			for (const ml of row.marketLines) {
				addHeldRow(ml.conditionId, ml.marketTitle, ml.line?.pnlUsd ?? null);
			}
		}
		if (row?.lines) {
			for (const l of row.lines) {
				addHeldRow(l.conditionId, l.marketTitle, l.pnlUsd ?? null);
			}
		}

		const unheld: EventSiblingEntry[] = [];
		for (const srv of serverSiblings) {
			const cid = srv.condition_id.toLowerCase();
			if (byCid.has(cid)) continue;
			unheld.push({
				conditionId: cid,
				label: srv.label,
				title: srv.title,
				tokenIds: srv.token_ids,
				outcomes: srv.outcomes,
				lastPriceA: srv.last_price_a,
				pnlUsd: null,
				isHeldOrQuoted: false,
			});
		}
		unheld.sort(
			(a, b) =>
				(b.lastPriceA ?? -1) - (a.lastPriceA ?? -1) ||
				(a.conditionId < b.conditionId ? -1 : 1),
		);

		const ordered = [...byCid.values(), ...unheld];
		return ordered.slice(0, MAX_EVENT_CURVES);
	}, [
		traceData?.event_siblings,
		heldIdentitiesByCid,
		row,
		normalizedCid,
		tokenIds,
	]);

	const isMultiLineEvent = eventSiblings.length > 1;
	const showEventMultiView =
		isMultiLineEvent && viewMode === "event" && lens === "stream";

	const trackedTargets = useMemo<LiveFeedMarketTarget[]>(() => {
		if (showEventMultiView) {
			return eventSiblings
				.filter(
					(s) =>
						s.tokenIds[0] &&
						s.tokenIds[1] &&
						!s.tokenIds[0].startsWith("unknown-") &&
						!s.tokenIds[1].startsWith("unknown-"),
				)
				.map((s) => ({
					conditionId: s.conditionId,
					tokenIds: s.tokenIds,
				}));
		}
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
	}, [showEventMultiView, eventSiblings, normalizedCid, tokenIds]);

	const liveFeed = usePolymarketLiveFeed(trackedTargets);

	const multiHistoryTargets = useMemo<MultiHistoryTarget[]>(() => {
		if (!showEventMultiView) return [];
		return eventSiblings
			.filter((s) => s.tokenIds[0] && !s.tokenIds[0].startsWith("unknown-"))
			.map((s) => ({ id: s.conditionId, tokenId: s.tokenIds[0] }));
	}, [showEventMultiView, eventSiblings]);

	const { pointsById: multiHistoryById } = useMultiMarketPriceHistory({
		targets: multiHistoryTargets,
		timeframe: activeTimeframe,
		startedAtIso,
	});

	const { points: historyPoints } = useMarketPriceHistory({
		tokenId: showEventMultiView ? "" : tokenIds[0],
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

	const multiSeries = useMemo<CanvasMultiSeries[] | undefined>(() => {
		if (!showEventMultiView) return undefined;
		return eventSiblings.map((sib, idx) => {
			const q = liveFeed.quotesByConditionId[sib.conditionId];
			const hist = multiHistoryById[sib.conditionId] ?? [];
			const ticks = liveFeed.liveTicksByConditionId[sib.conditionId] ?? [];
			const merged = mergeSeriesPoints(hist, [], ticks, activeTimeframe, nowMs);
			const sibMid =
				q?.mid ?? merged[merged.length - 1]?.mid ?? sib.lastPriceA ?? 0.5;
			const badge = sib.pnlUsd !== null ? formatSignedUsd(sib.pnlUsd) : null;
			const badgeTone =
				sib.pnlUsd !== null
					? sib.pnlUsd > 0
						? "emerald"
						: sib.pnlUsd < 0
							? "rose"
							: "slate"
					: undefined;
			return {
				id: sib.conditionId,
				label: sib.label,
				color:
					MULTI_SERIES_COLORS[idx % MULTI_SERIES_COLORS.length] ?? "#6ca0ff",
				points: merged,
				liveMid: sibMid,
				badge,
				badgeTone,
			};
		});
	}, [
		showEventMultiView,
		eventSiblings,
		liveFeed.quotesByConditionId,
		liveFeed.liveTicksByConditionId,
		multiHistoryById,
		activeTimeframe,
		nowMs,
	]);

	const algoOverlay = useMemo<LiveProbabilityAlgoOverlay | null>(() => {
		if (!trace || showEventMultiView) return null;
		return {
			lines: trace.lines,
			markers: trace.markers,
			zones: trace.zones,
			positionTimeline: trace.positionTimeline,
			showPnlSubpane: true,
			computeTrackingPnl: computeTrackingPnlAtPrice,
			findActiveStep: findActivePositionStep,
			formatPositionSummary: formatPositionDirectionSummary,
		};
	}, [trace, showEventMultiView]);

	if (!normalizedCid) return null;

	const title = showEventMultiView
		? (row?.eventTitle ??
			traceData?.market.title ??
			`Event ${normalizedCid.slice(0, 10)}…`)
		: (identity?.question ??
			(traceData && !/^Condition 0x/i.test(traceData.market.title)
				? traceData.market.title
				: null) ??
			row?.eventTitle ??
			row?.marketLines?.[0]?.marketTitle ??
			`Condition ${normalizedCid.slice(0, 10)}…`);

	const pmUrl = polymarketMarketUrl(
		traceData?.market.event_slug ?? row?.eventSlug ?? null,
		showEventMultiView
			? null
			: (traceData?.market.market_slug ?? identity?.marketSlug ?? null),
		normalizedCid,
	);

	const pctA = Math.round(liveMid * 100);
	const pctB = 100 - pctA;
	const availableTimeframes: readonly ChartTimeframe[] = hasGameStart
		? ["ALL", "GAME", "LIVE"]
		: ["ALL", "LIVE"];

	const latestStep =
		trace?.positionTimeline && trace.positionTimeline.length > 0
			? (trace.positionTimeline[trace.positionTimeline.length - 1] ?? null)
			: null;

	// Strict per-line vs event P&L isolation!
	const displayedPnlUsd = showEventMultiView
		? (row?.pnlUsd ?? null)
		: (linePnlFromRow(row, normalizedCid) ??
			(latestStep ? computeTrackingPnlAtPrice(latestStep, liveMid) : null));
	const displayedPnlLabel = showEventMultiView
		? "Event P/L"
		: latestStep && latestStep.feesComplete === false
			? "P/L (pre-fee)"
			: "P/L";

	const matchedShares = trace?.summary.matchedShares ?? 0;
	const unmatchedShares = trace?.summary.unmatchedShares ?? 0;
	const fillsCount = traceData?.recent_fills.length ?? 0;
	const restingCount = traceData?.resting_orders.length ?? 0;
	const hasActivity =
		matchedShares > 0 ||
		unmatchedShares > 0 ||
		fillsCount > 0 ||
		restingCount > 0 ||
		displayedPnlUsd != null;

	const positionDirectionText =
		!showEventMultiView && latestStep
			? formatPositionDirectionSummary(latestStep, outcomes[0], outcomes[1])
			: null;
	const standingLine = !showEventMultiView
		? trace?.lines.find(
				(l) =>
					l.kind === "resting_order" ||
					l.kind === "desired_hedge_target" ||
					l.kind === "desired_quote",
			)
		: undefined;
	const stageFallback = rowStageSummary(row);
	const showBottomStrip = Boolean(
		hasActivity || positionDirectionText || standingLine || stageFallback,
	);

	return (
		<div
			data-testid="market-trace-lens"
			data-condition-id={normalizedCid}
			data-view-mode={showEventMultiView ? "event" : "line"}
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
								role="img"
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

					{showEventMultiView ? (
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
							{eventSiblings.map((sib, idx) => {
								const color =
									MULTI_SERIES_COLORS[idx % MULTI_SERIES_COLORS.length] ??
									"#6ca0ff";
								const q = liveFeed.quotesByConditionId[sib.conditionId];
								const pct = Math.round(
									Math.min(1, Math.max(0, q?.mid ?? sib.lastPriceA ?? 0.5)) *
										100,
								);
								return (
									<span
										key={sib.conditionId}
										className={cn(
											"inline-flex items-center gap-1.5 font-mono",
											sib.isHeldOrQuoted ? "text-slate-200" : "text-slate-400",
										)}
									>
										<span
											className="inline-block size-2 rounded-full"
											style={{ backgroundColor: color }}
										/>
										<span>{sib.label}</span>
										<span className="font-semibold text-white tabular-nums">
											{pct}%
										</span>
									</span>
								);
							})}
						</div>
					) : (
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
					)}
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

			{/* Multi-line sibling switcher bar (omitted on single-line events) */}
			{isMultiLineEvent ? (
				<div className="flex flex-wrap items-center gap-1.5 px-4 pb-2">
					<button
						type="button"
						aria-pressed={viewMode === "event" && lens === "stream"}
						onClick={() => {
							setViewMode("event");
							setLens("stream");
						}}
						className={cn(
							"rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors",
							viewMode === "event" && lens === "stream"
								? "border-sky-400/50 bg-sky-400/15 text-sky-200"
								: "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200",
						)}
					>
						All lines
					</button>
					{eventSiblings
						.filter((sib) => sib.isHeldOrQuoted)
						.map((sib) => {
							const active =
								(viewMode === "line" || lens === "svg") &&
								sib.conditionId === normalizedCid;
							return (
								<button
									key={sib.conditionId}
									type="button"
									aria-pressed={active}
									onClick={() => {
										setViewMode("line");
										onSelectLine?.(sib.conditionId);
									}}
									className={cn(
										"inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] tabular-nums transition-colors",
										active
											? "border-sky-400/50 bg-sky-400/15 text-white"
											: "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200",
									)}
								>
									<span>{sib.label}</span>
									{sib.pnlUsd !== null ? (
										<span
											className={
												sib.pnlUsd > 0
													? "text-emerald-400"
													: sib.pnlUsd < 0
														? "text-rose-400"
														: "text-slate-400"
											}
										>
											{formatSignedUsd(sib.pnlUsd)}
										</span>
									) : null}
								</button>
							);
						})}
				</div>
			) : null}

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
						marketKey={
							showEventMultiView
								? `event:${row?.groupKey ?? normalizedCid}`
								: normalizedCid
						}
						points={canvasPoints}
						outcomes={outcomes}
						tradePrints={tradePrints}
						liveMid={liveMid}
						timeframe={activeTimeframe}
						algoOverlay={algoOverlay}
						multiSeries={multiSeries}
						showTradePrints={false}
					/>
				)}
			</div>

			{/* Compact essentials strip — only non-empty facts */}
			{showBottomStrip ? (
				<div className="border-white/[0.06] border-t bg-[#090c11] px-4 py-2 text-xs">
					<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
						<div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-4 gap-y-1 font-mono tabular-nums">
							{displayedPnlUsd !== null && displayedPnlUsd !== undefined ? (
								<span
									className={
										displayedPnlUsd > 0
											? "text-emerald-400"
											: displayedPnlUsd < 0
												? "text-rose-400"
												: "text-slate-400"
									}
								>
									{formatSignedUsd(displayedPnlUsd)} {displayedPnlLabel}
								</span>
							) : null}
							{positionDirectionText ? (
								<span className="text-slate-200">{positionDirectionText}</span>
							) : null}
							{standingLine ? (
								<span className="truncate text-sky-300">
									{standingLine.label}
								</span>
							) : stageFallback ? (
								<span className="text-slate-400">{stageFallback}</span>
							) : null}
						</div>

						{!showEventMultiView &&
						traceData &&
						(fillsCount > 0 || restingCount > 0) ? (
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

					{!showEventMultiView && ledgerOpen && traceData ? (
						<div className="mt-2.5 grid gap-3 border-white/[0.06] border-t pt-2.5 sm:grid-cols-2">
							<div>
								<div className="mb-1 font-mono text-[10px] text-slate-500 uppercase tracking-wider">
									Standing orders ({restingCount})
								</div>
								{traceData.resting_orders.length === 0 ? (
									<p className="text-slate-500 text-xs">None</p>
								) : (
									<ul className="space-y-1 font-mono text-[11px] tabular-nums">
										{traceData.resting_orders.slice(0, 12).map((o) => {
											const isB = o.token_id === tokenIds[1];
											const sideLabel = isB ? outcomes[1] : outcomes[0];
											return (
												<li
													key={o.order_id}
													className="flex items-center justify-between gap-2 text-slate-300"
												>
													<span className="truncate">
														{o.side === "BUY" ? "Bid" : "Ask"}{" "}
														{shortOutcomeLabel(sideLabel, 12)}
													</span>
													<span className="shrink-0 text-slate-400">
														{Math.round(o.limit_price * 1000) / 10}¢
														{o.shares !== null
															? ` · ${o.shares.toFixed(1)} sh`
															: ""}
													</span>
												</li>
											);
										})}
									</ul>
								)}
							</div>
							<div>
								<div className="mb-1 font-mono text-[10px] text-slate-500 uppercase tracking-wider">
									Recent fills ({fillsCount})
								</div>
								{traceData.recent_fills.length === 0 ? (
									<p className="text-slate-500 text-xs">None</p>
								) : (
									<ul className="space-y-1 font-mono text-[11px] tabular-nums">
										{traceData.recent_fills.slice(0, 12).map((f) => (
											<li
												key={f.id}
												className="flex items-center justify-between gap-2 text-slate-300"
											>
												<span className="truncate">
													{f.side === "BUY" ? "Buy" : "Sell"}{" "}
													{shortOutcomeLabel(f.outcome, 12)}
												</span>
												<span className="shrink-0 text-slate-400">
													{Math.round(f.price * 1000) / 10}¢ ·{" "}
													{f.shares.toFixed(1)} sh
												</span>
											</li>
										))}
									</ul>
								)}
							</div>
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}
