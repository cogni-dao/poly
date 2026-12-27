// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/MarketTraceLens`
 * Purpose: Minimalist, unified market chart rendered directly inside the
 *   `Our Markets & Positions` card on `/dashboard`. Supports:
 *     - Polymarket-style multi-line Event overview (`All lines`, default when
 *       clicking a multi-line event row) via `poly_market_metadata_event_slug_idx`
 *       `event_siblings`, `useMultiMarketPriceHistory`, and `usePolymarketLiveFeed`.
 *     - Single-line active net-position gradient band + synced bi-color
 *       Tracking P&L ($) sub-pane + algo-generic standing open orders
 *       (`poly.account.active-market-trace.v1`, `include_svg=false`).
 *     - Fixed zero-CLS `account-trace` stream window; streaming `<canvas>` only.
 *     - Strict per-line vs event P&L isolation (never displays parent event
 *       total under a single bracket line).
 * Scope: Client component. Imports only zero-`node:*` pure modules from
 *   `@/features/algorithms/market-trace-{position,types}` (never the barrel).
 * Links: work/items/task.1791071366, work/items/task.1791071374,
 *   https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, ChevronDown, ChevronUp } from "lucide-react";
import { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import type { MarketsTableRowGroup } from "@/app/(app)/_components/markets-table/mergeSlate";
import {
	computeStepNetEntryProbA,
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

type ViewMode = "event" | "line";

const SIX_HOURS_MS = 6 * 3_600_000;
const MAX_EVENT_CURVES = 6;
const MAX_EVENT_PILLS = 12;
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

function hasTemperatureCue(text: string): boolean {
	return /-?\d+\s*°[CF]/i.test(text);
}

function extractShortLabel(
	rawTitle: string | null | undefined,
	conditionId: string,
): string {
	const title = rawTitle?.trim() ?? "";
	const betweenMatch = title.match(
		/between\s+(-?\d+)(?:\s*°[CF])?\s+and\s+(-?\d+)\s*°([CF])/i,
	);
	if (betweenMatch?.[1] && betweenMatch[2] && betweenMatch[3]) {
		return `${betweenMatch[1]}-${betweenMatch[2]}°${betweenMatch[3].toUpperCase()}`;
	}
	const rangeMatch = title.match(/(-?\d+)\s*[-–]\s*(-?\d+)\s*°([CF])/i);
	if (rangeMatch?.[1] && rangeMatch[2] && rangeMatch[3]) {
		return `${rangeMatch[1]}-${rangeMatch[2]}°${rangeMatch[3].toUpperCase()}`;
	}
	const higherMatch = title.match(/(-?\d+)\s*°([CF])\s+or\s+(?:higher|above)/i);
	if (higherMatch?.[1] && higherMatch[2]) {
		return `${higherMatch[1]}°${higherMatch[2].toUpperCase()}+`;
	}
	const lowerMatch = title.match(/(-?\d+)\s*°([CF])\s+or\s+(?:lower|below)/i);
	if (lowerMatch?.[1] && lowerMatch[2]) {
		return `≤${lowerMatch[1]}°${lowerMatch[2].toUpperCase()}`;
	}
	const tempMatch = title.match(/(-?\d+\s*°[CF])/i);
	if (tempMatch?.[1]) return tempMatch[1].replace(/\s+/g, "");
	if (title.length > 0) {
		return title.length <= 16 ? title : `${title.slice(0, 15)}…`;
	}
	return conditionId.slice(0, 8);
}

function countRowLines(row: MarketsTableRowGroup | null): number {
	if (!row) return 0;
	const ids = new Set<string>();
	for (const ml of row.marketLines ?? []) {
		const cid = ml.conditionId.toLowerCase();
		if (/^0x[0-9a-f]{64}$/.test(cid)) ids.add(cid);
	}
	for (const l of row.lines ?? []) {
		const cid = l.conditionId.toLowerCase();
		if (/^0x[0-9a-f]{64}$/.test(cid)) ids.add(cid);
	}
	return ids.size;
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

/**
 * Extract an unambiguous `yes` token ID synchronously from `row` only when an
 * execution leg or resting quote explicitly labels `outcome === "yes"` (case-insensitive).
 * Never assumes `primary`/`hedge` cost-basis ordering equals Outcome A/B.
 */
function extractRowYesTokenId(
	row: MarketsTableRowGroup | null,
	conditionId: string | null,
): string {
	if (!row || !conditionId) return "";
	const lc = conditionId.toLowerCase();
	const marketLine = row.marketLines?.find(
		(m) => m.conditionId.toLowerCase() === lc,
	);
	const quotes = marketLine?.makerStats?.restingQuotes ?? [];
	for (const q of quotes) {
		if (
			q.tokenId &&
			!q.tokenId.startsWith("unknown-") &&
			q.outcome?.trim().toLowerCase() === "yes"
		) {
			return q.tokenId;
		}
	}
	const line =
		marketLine?.line ??
		row.lines.find((l) => l.conditionId.toLowerCase() === lc);
	for (const p of line?.participants ?? []) {
		const legs = p.legs ?? [p.primary, p.hedge];
		for (const leg of legs) {
			if (
				leg?.tokenId &&
				!leg.tokenId.startsWith("unknown-") &&
				leg.outcome.trim().toLowerCase() === "yes"
			) {
				return leg.tokenId;
			}
		}
	}
	return "";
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
	const rowGroupKey = row?.groupKey ?? "";
	const initialRowLineCount = countRowLines(row);
	const [viewMode, setViewMode] = useState<ViewMode>(() =>
		selectionScope === "line"
			? "line"
			: initialRowLineCount >= 2
				? "event"
				: "line",
	);
	const [inspectedUnheldCid, setInspectedUnheldCid] = useState<string | null>(
		null,
	);
	const [ledgerOpen, setLedgerOpen] = useState(false);
	const [nowMs, setNowMs] = useState<number>(() => Date.now());
	const lastServerSiblingsRef = useRef<
		Map<
			string,
			readonly {
				readonly condition_id: string;
				readonly label: string;
				readonly title: string;
				readonly market_slug: string | null;
				readonly token_ids: readonly [string, string];
				readonly outcomes: readonly [string, string];
				readonly last_price_a: number | null;
			}[]
		>
	>(new Map());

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

	// Reset zoom, ledger, unheld preview, and synchronous default view mode on selection/account/row change.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset visual state strictly on selection/account/row change
	useEffect(() => {
		const now = Date.now();
		const sMs = startedAtIso ? Date.parse(startedAtIso) : Number.NaN;
		const recent =
			Number.isFinite(sMs) && now >= sMs && now - sMs <= SIX_HOURS_MS;
		setTimeframe(recent ? "GAME" : "ALL");
		setLedgerOpen(false);
		setInspectedUnheldCid(null);
		setViewMode(
			selectionScope === "line"
				? "line"
				: countRowLines(row) >= 2
					? "event"
					: "line",
		);
	}, [principalId, normalizedCid, selectionScope, rowGroupKey]);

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
		staleTime: 30_000,
		retry: false,
	});

	const traceData = traceQuery.data ?? null;
	const trace = traceData?.trace ?? null;

	const rawEventSlug = traceData?.market.event_slug ?? row?.eventSlug ?? null;
	const distinctEventSlug =
		rawEventSlug &&
		rawEventSlug.trim().length > 0 &&
		rawEventSlug.toLowerCase() !== normalizedCid
			? rawEventSlug.trim()
			: null;
	const eventCacheKey = `${principalId}:${rowGroupKey || distinctEventSlug || normalizedCid || "none"}`;
	useEffect(() => {
		const sibs = traceData?.event_siblings;
		if (!sibs || sibs.length === 0) return;
		const cache = lastServerSiblingsRef.current;
		cache.delete(eventCacheKey);
		cache.set(eventCacheKey, sibs);
		if (cache.size > 24) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
	}, [eventCacheKey, traceData?.event_siblings]);
	const cachedServerSiblings =
		traceData?.event_siblings && traceData.event_siblings.length > 0
			? traceData.event_siblings
			: (lastServerSiblingsRef.current.get(eventCacheKey) ?? []);

	const { identity } = useClobMarketIdentity(normalizedCid);

	const heldMissingTokenCids = useMemo(() => {
		const serverSet = new Set(
			cachedServerSiblings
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
	}, [cachedServerSiblings, row, normalizedCid]);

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

	// Build unified ordered event sibling list: ALL held/quoted lines first, then unheld leaders.
	const eventSiblings = useMemo<EventSiblingEntry[]>(() => {
		const byCid = new Map<string, EventSiblingEntry>();
		const serverSiblings = cachedServerSiblings;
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
			const bestTitle =
				srv?.title ??
				fetched?.question ??
				(cid === normalizedCid
					? (identity?.question ??
						(traceData && !/^Condition 0x/i.test(traceData.market.title)
							? traceData.market.title
							: null))
					: null) ??
				titleRaw;
			const label =
				srv?.label &&
				(hasTemperatureCue(srv.label) ||
					!bestTitle ||
					!hasTemperatureCue(bestTitle))
					? srv.label
					: extractShortLabel(bestTitle, cid);
			byCid.set(cid, {
				conditionId: cid,
				label,
				title: bestTitle ?? `Condition ${cid.slice(0, 10)}…`,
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
			const unheldLabel =
				srv.label &&
				(hasTemperatureCue(srv.label) || !hasTemperatureCue(srv.title))
					? srv.label
					: extractShortLabel(srv.title, cid);
			unheld.push({
				conditionId: cid,
				label: unheldLabel,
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

		return [...byCid.values(), ...unheld].slice(0, MAX_EVENT_PILLS);
	}, [
		cachedServerSiblings,
		heldIdentitiesByCid,
		row,
		normalizedCid,
		tokenIds,
		identity?.question,
		traceData,
	]);

	const chartedSiblings = useMemo(
		() => eventSiblings.slice(0, MAX_EVENT_CURVES),
		[eventSiblings],
	);
	const isMultiLineEvent = eventSiblings.length > 1;
	const showEventMultiView = isMultiLineEvent && viewMode === "event";
	const inspectedSib = useMemo(() => {
		if (showEventMultiView || !inspectedUnheldCid) return null;
		return (
			eventSiblings.find(
				(s) => s.conditionId === inspectedUnheldCid && !s.isHeldOrQuoted,
			) ?? null
		);
	}, [showEventMultiView, inspectedUnheldCid, eventSiblings]);

	const effectiveCid = inspectedSib?.conditionId ?? normalizedCid;
	const effectiveTokenIds: readonly [string, string] = inspectedSib
		? inspectedSib.tokenIds
		: tokenIds;
	const effectiveOutcomes: readonly [string, string] = inspectedSib
		? inspectedSib.outcomes
		: outcomes;

	const trackedTargets = useMemo<LiveFeedMarketTarget[]>(() => {
		if (showEventMultiView) {
			return chartedSiblings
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
			effectiveCid &&
			effectiveTokenIds[0] &&
			effectiveTokenIds[1] &&
			!effectiveTokenIds[0].startsWith("unknown-") &&
			!effectiveTokenIds[1].startsWith("unknown-")
		) {
			return [{ conditionId: effectiveCid, tokenIds: effectiveTokenIds }];
		}
		return [];
	}, [showEventMultiView, chartedSiblings, effectiveCid, effectiveTokenIds]);

	const liveFeed = usePolymarketLiveFeed(trackedTargets);

	const multiHistoryTargets = useMemo<MultiHistoryTarget[]>(() => {
		if (!showEventMultiView) return [];
		return chartedSiblings
			.filter((s) => s.tokenIds[0] && !s.tokenIds[0].startsWith("unknown-"))
			.map((s) => ({ id: s.conditionId, tokenId: s.tokenIds[0] }));
	}, [showEventMultiView, chartedSiblings]);

	const { pointsById: multiHistoryById, isLoading: multiHistoryLoading } =
		useMultiMarketPriceHistory({
			targets: multiHistoryTargets,
			timeframe: activeTimeframe,
			startedAtIso,
		});

	const rowYesTokenId = useMemo(
		() => extractRowYesTokenId(row, normalizedCid),
		[row, normalizedCid],
	);
	const singleHistoryTokenId = showEventMultiView
		? ""
		: inspectedSib
			? inspectedSib.tokenIds[0]
			: tokenIds[0] || rowYesTokenId;
	const { points: historyPoints, isLoading: singleHistoryLoading } =
		useMarketPriceHistory({
			tokenId: singleHistoryTokenId,
			timeframe: activeTimeframe,
			startedAtIso,
		});

	const serverPoints = useMemo<CanvasProbabilityPoint[]>(
		() => (inspectedSib ? [] : (trace?.priceSeries ?? [])),
		[inspectedSib, trace?.priceSeries],
	);
	const liveTicks = effectiveCid
		? (liveFeed.liveTicksByConditionId[effectiveCid] ?? [])
		: [];
	const liveQuote = effectiveCid
		? liveFeed.quotesByConditionId[effectiveCid]
		: undefined;
	const tradePrints = effectiveCid
		? (liveFeed.tradePrintsByConditionId[effectiveCid] ?? [])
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
		if (inspectedSib) {
			return inspectedSib.lastPriceA ?? 0.5;
		}
		if (trace?.currentMidA !== null && trace?.currentMidA !== undefined) {
			return trace.currentMidA;
		}
		if (identity?.initialMid !== null && identity?.initialMid !== undefined) {
			return identity.initialMid;
		}
		return 0.5;
	}, [
		liveQuote,
		canvasPoints,
		inspectedSib,
		trace?.currentMidA,
		identity?.initialMid,
	]);

	const multiSeries = useMemo<CanvasMultiSeries[] | undefined>(() => {
		if (!showEventMultiView) return undefined;
		return chartedSiblings.map((sib, idx) => {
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
		chartedSiblings,
		liveFeed.quotesByConditionId,
		liveFeed.liveTicksByConditionId,
		multiHistoryById,
		activeTimeframe,
		nowMs,
	]);

	const algoOverlay = useMemo<LiveProbabilityAlgoOverlay | null>(() => {
		if (!trace || showEventMultiView || inspectedSib) return null;
		return {
			lines: trace.lines.filter((l) => l.kind === "resting_order"),
			markers: trace.markers,
			zones: [],
			positionTimeline: trace.positionTimeline,
			showPnlSubpane: true,
			computeTrackingPnl: computeTrackingPnlAtPrice,
			computeNetEntryProbA: computeStepNetEntryProbA,
			findActiveStep: findActivePositionStep,
			formatPositionSummary: formatPositionDirectionSummary,
		};
	}, [trace, showEventMultiView, inspectedSib]);

	const isStreamLoading = showEventMultiView
		? multiHistoryLoading ||
			(traceQuery.isLoading && multiHistoryTargets.length === 0)
		: singleHistoryLoading ||
			(traceQuery.isLoading && singleHistoryTokenId.length === 0);

	if (!normalizedCid) return null;

	const title = showEventMultiView
		? (row?.eventTitle ??
			traceData?.market.title ??
			`Event ${normalizedCid.slice(0, 10)}…`)
		: inspectedSib
			? inspectedSib.title
			: (identity?.question ??
				(traceData && !/^Condition 0x/i.test(traceData.market.title)
					? traceData.market.title
					: null) ??
				row?.eventTitle ??
				row?.marketLines?.[0]?.marketTitle ??
				`Condition ${normalizedCid.slice(0, 10)}…`);

	const pmUrl = polymarketMarketUrl(
		distinctEventSlug,
		showEventMultiView
			? null
			: inspectedSib
				? (cachedServerSiblings.find(
						(s) => s.condition_id.toLowerCase() === inspectedSib.conditionId,
					)?.market_slug ?? null)
				: (traceData?.market.market_slug ?? identity?.marketSlug ?? null),
		effectiveCid ?? normalizedCid,
	);

	const pctA = Math.round(liveMid * 100);
	const pctB = 100 - pctA;
	const availableTimeframes: readonly ChartTimeframe[] = hasGameStart
		? ["ALL", "GAME", "LIVE"]
		: ["ALL", "LIVE"];

	const latestStep =
		!inspectedSib &&
		trace?.positionTimeline &&
		trace.positionTimeline.length > 0
			? (trace.positionTimeline[trace.positionTimeline.length - 1] ?? null)
			: null;

	// Strict per-line vs event P&L isolation!
	const displayedPnlUsd = showEventMultiView
		? (row?.pnlUsd ?? null)
		: inspectedSib
			? null
			: (linePnlFromRow(row, normalizedCid) ??
				(latestStep ? computeTrackingPnlAtPrice(latestStep, liveMid) : null));
	const displayedPnlLabel = showEventMultiView
		? "Event P/L"
		: latestStep && latestStep.feesComplete === false
			? "P/L (pre-fee)"
			: "P/L";

	const matchedShares = inspectedSib ? 0 : (trace?.summary.matchedShares ?? 0);
	const unmatchedShares = inspectedSib
		? 0
		: (trace?.summary.unmatchedShares ?? 0);
	const fillsCount = inspectedSib ? 0 : (traceData?.recent_fills.length ?? 0);
	const restingCount = inspectedSib
		? 0
		: (traceData?.resting_orders.length ?? 0);
	const hasActivity =
		matchedShares > 0 ||
		unmatchedShares > 0 ||
		fillsCount > 0 ||
		restingCount > 0 ||
		displayedPnlUsd != null;

	const positionDirectionText =
		!showEventMultiView && !inspectedSib && latestStep
			? formatPositionDirectionSummary(latestStep, outcomes[0], outcomes[1])
			: null;
	const standingLines =
		!showEventMultiView && !inspectedSib
			? (trace?.lines.filter((l) => l.kind === "resting_order") ?? [])
			: [];
	const stageFallback = inspectedSib ? "No position" : rowStageSummary(row);
	const reserveSiblingBar = isMultiLineEvent || Boolean(distinctEventSlug);

	return (
		<div
			data-testid="market-trace-lens"
			data-condition-id={effectiveCid}
			data-view-mode={showEventMultiView ? "event" : "line"}
			className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#0b0e14] text-slate-100"
		>
			{/* Quiet header (reserved min-height prevents CLS on market switches) */}
			<div className="flex min-h-[60px] flex-col gap-2 px-4 pt-3.5 pb-2 sm:flex-row sm:items-start sm:justify-between">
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
						<div className="flex items-baseline gap-2 text-slate-400 text-xs">
							<span className="font-mono tabular-nums">
								{eventSiblings.length} lines
							</span>
							{chartedSiblings.length < eventSiblings.length ? (
								<span className="font-mono text-[11px] text-slate-500">
									· plotting top {chartedSiblings.length}
								</span>
							) : null}
						</div>
					) : (
						<div className="flex items-baseline gap-4">
							<div className="flex items-baseline gap-1.5">
								<span className="font-mono font-semibold text-2xl text-[#6ca0ff] tabular-nums">
									<AnimatedNumber value={pctA} format={(v) => `${v}%`} />
								</span>
								<span className="text-slate-400 text-xs">
									{shortOutcomeLabel(effectiveOutcomes[0], 18)}
								</span>
							</div>
							<div className="flex items-baseline gap-1.5">
								<span className="font-mono font-medium text-slate-400 text-xl tabular-nums">
									<AnimatedNumber value={pctB} format={(v) => `${v}%`} />
								</span>
								<span className="text-slate-500 text-xs">
									{shortOutcomeLabel(effectiveOutcomes[1], 18)}
								</span>
							</div>
						</div>
					)}
				</div>

				<div className="flex shrink-0 items-center gap-2">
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
				</div>
			</div>

			{/* Unified single-bar sibling switcher (reserved min-height prevents CLS when siblings arrive) */}
			{reserveSiblingBar ? (
				<div className="flex min-h-[28px] flex-wrap items-center gap-1.5 px-4 pb-2">
					{isMultiLineEvent ? (
						<>
							<button
								type="button"
								aria-pressed={viewMode === "event"}
								onClick={() => {
									setInspectedUnheldCid(null);
									setViewMode("event");
								}}
								className={cn(
									"rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors",
									viewMode === "event"
										? "border-sky-400/50 bg-sky-400/15 text-sky-200"
										: "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200",
								)}
							>
								All lines
							</button>
							{eventSiblings.map((sib, idx) => {
								const isInspected =
									inspectedSib?.conditionId === sib.conditionId;
								const active =
									viewMode === "line" &&
									(isInspected ||
										(!inspectedSib && sib.conditionId === normalizedCid));
								const dotColor =
									idx < MAX_EVENT_CURVES
										? (MULTI_SERIES_COLORS[idx % MULTI_SERIES_COLORS.length] ??
											"#6ca0ff")
										: null;
								const q = liveFeed.quotesByConditionId[sib.conditionId];
								const pct = Math.round(
									Math.min(1, Math.max(0, q?.mid ?? sib.lastPriceA ?? 0.5)) *
										100,
								);
								return (
									<button
										key={sib.conditionId}
										type="button"
										aria-pressed={active}
										onClick={() => {
											if (sib.isHeldOrQuoted) {
												setInspectedUnheldCid(null);
												setViewMode("line");
												onSelectLine?.(sib.conditionId);
											} else {
												setInspectedUnheldCid(sib.conditionId);
												setViewMode("line");
											}
										}}
										className={cn(
											"inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] tabular-nums transition-colors",
											active
												? "border-sky-400/50 bg-sky-400/15 text-white"
												: sib.isHeldOrQuoted
													? "border-white/10 bg-white/[0.03] text-slate-200 hover:text-white"
													: "border-white/[0.06] bg-white/[0.02] text-slate-400 hover:text-slate-200",
										)}
									>
										{dotColor ? (
											<span
												className="inline-block size-2 shrink-0 rounded-full"
												style={{ backgroundColor: dotColor }}
											/>
										) : null}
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
										) : (
											<span className="text-slate-500">{pct}%</span>
										)}
									</button>
								);
							})}
						</>
					) : null}
				</div>
			) : null}

			{/* Streaming canvas (fixed zero-CLS `account-trace` window) */}
			<div className="px-3 pb-2">
				<LiveProbabilityCanvas
					marketKey={
						showEventMultiView
							? `event:${row?.groupKey ?? normalizedCid}`
							: `${effectiveCid}:${effectiveTokenIds[0] || "pending"}`
					}
					points={canvasPoints}
					outcomes={effectiveOutcomes}
					tradePrints={tradePrints}
					liveMid={liveMid}
					timeframe={activeTimeframe}
					algoOverlay={algoOverlay}
					multiSeries={multiSeries}
					showTradePrints={false}
					layoutPreset="account-trace"
					isLoading={isStreamLoading}
					onRequestAllTimeframe={() => setTimeframe("ALL")}
				/>
			</div>

			{/* Always-rendered essentials strip (prevents vertical shift on market switch) */}
			<div className="min-h-[38px] border-white/[0.06] border-t bg-[#090c11] px-4 py-2 text-xs">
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
						) : hasActivity || inspectedSib ? null : (
							<span className="text-slate-500">—</span>
						)}
						{positionDirectionText ? (
							<span className="text-slate-200">{positionDirectionText}</span>
						) : null}
						{standingLines.length > 0 ? (
							<span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
								{standingLines.slice(0, 2).map((line) => (
									<span
										key={line.id}
										className={cn(
											"whitespace-nowrap",
											line.tone === "emerald"
												? "text-emerald-300"
												: line.tone === "amber"
													? "text-amber-300"
													: "text-sky-300",
										)}
									>
										{line.label}
									</span>
								))}
								{standingLines.length > 2 ? (
									<span className="text-slate-400">
										+{standingLines.length - 2} more
									</span>
								) : null}
							</span>
						) : stageFallback ? (
							<span className="text-slate-400">{stageFallback}</span>
						) : null}
					</div>

					{!showEventMultiView &&
					!inspectedSib &&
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

				{!showEventMultiView && !inspectedSib && ledgerOpen && traceData ? (
					<div className="mt-2.5 grid gap-3 border-white/[0.06] border-t pt-2.5 sm:grid-cols-2">
						<div>
							<div className="mb-1 font-mono text-[10px] text-slate-500 uppercase tracking-wider">
								Open orders ({restingCount})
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
		</div>
	);
}
