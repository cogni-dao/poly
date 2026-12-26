// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/AccountMarketsSpotlight`
 * Purpose: Signed-in, RLS-protected Volatility-parity Hero Spotlight + Runner-Up
 *   Queue embedded directly on core `/dashboard` (and reused by `/dashboard/active`).
 *   Ports the `/volatility` live probability canvas, direct CLOB WebSocket ticks,
 *   `+$` trade-print bubbles, and Data-API v2 `ALL/GAME/LIVE` history onto the
 *   account's own market selector (`market-ranker/v1.x`) for ALL active and
 *   upcoming (`prepared`/`eligible`) markets, layered with deterministic algorithm
 *   contract overlays and a 1-click `Algo Contract SVG` lens.
 * Scope: Client component. Account reads (`/api/v1/poly/wallet/dashboard`,
 *   `/api/v1/poly/account/algorithms`, `/api/v1/poly/account/active-market-trace`)
 *   are strictly RLS DB-backed; live market stream/history/identity use
 *   unauthenticated CORS-open Polymarket public endpoints directly from the browser
 *   (zero server fan-out, identical to `/volatility`).
 * Links: work/items/task.1791071342,
 *   https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

"use client";

import {
	MARKET_MAKER_ALGORITHM_ID,
	MarketMakerControlPolicySchema,
	type PolyAlgorithmSlate,
	type WalletExecutionMakerConditionStats,
} from "@cogni/poly-node-contracts";
import { useQuery } from "@tanstack/react-query";
import {
	ArrowLeft,
	ArrowUpRight,
	ChevronDown,
	ChevronUp,
	Download,
	Flame,
	Layers,
	Pin,
	ShieldCheck,
	Timer,
} from "lucide-react";
import Link from "next/link";
import { type ReactElement, useEffect, useMemo, useState } from "react";
import {
	type MarketsTableRowGroup,
	mergeMarketsWithSlate,
	type OurMarketsStageFilter,
} from "@/app/(app)/_components/markets-table/mergeSlate";
import {
	Badge,
	Button,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components";
import {
	AnimatedNumber,
	type CanvasProbabilityPoint,
	type ChartTimeframe,
	formatCompactUsd,
	formatMarketType,
	formatPct,
	formatShortMarketType,
	type LiveFeedMarketTarget,
	type LiveProbabilityAlgoOverlay,
	LiveProbabilityCanvas,
	shortOutcomeLabel,
	useClobMarketIdentities,
	useClobMarketIdentity,
	useMarketPriceHistory,
	usePolymarketLiveFeed,
} from "@/features/volatility";
import { cn } from "@/shared/util/cn";
import { accountAlgorithmsQueryOptions } from "../_api/fetchAccountAlgorithms";
import { useWalletDashboard } from "../_hooks/useWalletDashboard";
import {
	activeMarketTraceQueryKey,
	fetchActiveMarketTrace,
} from "../active/_api/fetchActiveMarketTrace";
import { ActiveMarketTraceChart } from "../active/_components/ActiveMarketTraceChart";

type ChartLens = "stream" | "svg";

function truncateAddress(address: string): string {
	return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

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

function isHexConditionId(value: string | null | undefined): value is string {
	return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function firstConditionIdForRow(row: MarketsTableRowGroup): string | null {
	const candidate =
		row.marketLines?.[0]?.conditionId ??
		row.slate?.conditionId ??
		row.lines[0]?.conditionId ??
		null;
	return isHexConditionId(candidate) ? candidate.toLowerCase() : null;
}

function rowMatchesConditionId(
	row: MarketsTableRowGroup,
	conditionId: string,
): boolean {
	const lc = conditionId.toLowerCase();
	if (row.marketLines?.some((l) => l.conditionId.toLowerCase() === lc)) {
		return true;
	}
	if (row.lines.some((l) => l.conditionId.toLowerCase() === lc)) {
		return true;
	}
	return row.slate?.conditionId.toLowerCase() === lc;
}

function rowMarketType(
	row: MarketsTableRowGroup | null | undefined,
): string | null {
	if (!row) return null;
	const mt = row.marketLines?.[0]?.slateItem?.marketType;
	return typeof mt === "string" && mt.trim().length > 0 ? mt.trim() : null;
}

function rowStageLabel(row: MarketsTableRowGroup | null | undefined): string {
	if (!row) return "selected";
	return (
		row.slate?.stage ??
		row.marketLines?.[0]?.stage ??
		(row.lines.length > 0 ? "held" : "closing")
	);
}

function stageBadgeClass(stage: string | undefined): string {
	switch (stage) {
		case "quoting":
			return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
		case "held":
			return "border-sky-500/40 bg-sky-500/15 text-sky-300";
		case "closing":
			return "border-amber-500/40 bg-amber-500/15 text-amber-300";
		case "prepared":
			return "border-indigo-500/40 bg-indigo-500/15 text-indigo-300";
		default:
			return "border-slate-600/50 bg-slate-800/70 text-slate-300";
	}
}

function formatStartsCountdown(
	startsAt: string | null | undefined,
	nowMs: number,
): { value: string; caption: string } {
	if (!startsAt) return { value: "LIVE", caption: "Selector" };
	const ms = Date.parse(startsAt);
	if (!Number.isFinite(ms)) return { value: "LIVE", caption: "Selector" };
	const diffMs = ms - nowMs;
	if (diffMs <= 0) {
		const elapsedMin = Math.floor(Math.abs(diffMs) / 60_000);
		if (elapsedMin < 180) {
			return { value: `${elapsedMin}m`, caption: "Since start" };
		}
		return {
			value: new Date(ms).toLocaleDateString("en-US", {
				month: "short",
				day: "numeric",
			}),
			caption: "Started",
		};
	}
	const totalMin = Math.floor(diffMs / 60_000);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	return {
		value: h > 0 ? `${h}h ${m}m` : `${m}m`,
		caption: "Starts in",
	};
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
		return sliced.length >= 2 ? sliced : deduped;
	}
	return deduped;
}

function polymarketMarketUrl(
	eventSlug: string | null | undefined,
	marketSlug: string | null | undefined,
	conditionId: string | null | undefined,
): string | null {
	const cleanEvent =
		eventSlug &&
		eventSlug.trim().length > 0 &&
		eventSlug.toLowerCase() !== (conditionId ?? "").toLowerCase()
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

export interface AccountMarketsSpotlightProps {
	readonly principalId: string;
	readonly selectedConditionId: string | null;
	readonly onSelectConditionId: (conditionId: string | null) => void;
	readonly variant?: "dashboard" | "standalone";
	readonly stageFilter?: Exclude<OurMarketsStageFilter, "closed">;
}

export function AccountMarketsSpotlight({
	principalId,
	selectedConditionId,
	onSelectConditionId,
	variant = "dashboard",
	stageFilter = "all",
}: AccountMarketsSpotlightProps): ReactElement {
	const dashboard = useWalletDashboard();
	const algorithmsQuery = useQuery({
		...accountAlgorithmsQueryOptions(principalId),
		enabled: Boolean(principalId),
	});

	const [lens, setLens] = useState<ChartLens>("stream");
	const [timeframe, setTimeframe] = useState<ChartTimeframe>("ALL");
	const [ledgerOpenOverride, setLedgerOpenOverride] = useState<boolean | null>(
		null,
	);
	const [nowMs, setNowMs] = useState<number>(() => Date.now());

	useEffect(() => {
		const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
		return () => window.clearInterval(timer);
	}, []);

	const overview = dashboard.data?.overview;
	const execution = dashboard.data?.execution;
	const accountKind = overview?.account_kind ?? null;
	const mode: "live" | "paper" | undefined =
		accountKind === "paper"
			? "paper"
			: accountKind === "privy_live"
				? "live"
				: undefined;

	const makerItem = useMemo(
		() =>
			algorithmsQuery.data?.algorithms.find(
				(item) => item.algorithmId === MARKET_MAKER_ALGORITHM_ID,
			) ?? null,
		[algorithmsQuery.data?.algorithms],
	);
	const makerSlate: PolyAlgorithmSlate | null =
		makerItem?.observation?.slate ?? null;
	const observedSelectorVersion = makerSlate?.selectorVersion ?? null;

	const parsedPolicy = useMemo(() => {
		if (!makerItem?.effectiveConfig) return null;
		const parsed = MarketMakerControlPolicySchema.safeParse(
			makerItem.effectiveConfig,
		);
		return parsed.success ? parsed.data : null;
	}, [makerItem?.effectiveConfig]);

	const maxTargetedMarkets = useMemo(() => {
		if (!parsedPolicy) return null;
		if (parsedPolicy.market.kind === "ranked_universe") {
			const clamped = Math.max(1, parsedPolicy.market.liveSlots);
			return Math.min(clamped, parsedPolicy.maxMarkets ?? clamped);
		}
		return parsedPolicy.maxMarkets;
	}, [parsedPolicy]);

	const engineVersion = useMemo(() => {
		const fromParsed = parsedPolicy?.config.engineVersion;
		if (typeof fromParsed === "string" && fromParsed.length > 0) {
			return fromParsed;
		}
		const nested = makerItem?.effectiveConfig?.config;
		if (nested && typeof nested === "object" && !Array.isArray(nested)) {
			const raw = (nested as Record<string, unknown>).engineVersion;
			if (typeof raw === "string" && raw.length > 0) return raw;
		}
		return null;
	}, [parsedPolicy, makerItem?.effectiveConfig]);

	// Fix `configured market: undefined`: only show version when explicitly set.
	const policyMarketLabel = useMemo(() => {
		if (!parsedPolicy) return null;
		if (parsedPolicy.market.kind === "ranked_universe") {
			return typeof parsedPolicy.market.version === "string" &&
				parsedPolicy.market.version.trim().length > 0
				? parsedPolicy.market.version.trim()
				: null;
		}
		return parsedPolicy.market.kind === "condition" ? "pinned condition" : null;
	}, [parsedPolicy]);

	const makerStatsByCondition = useMemo(() => {
		const stats = execution?.maker_condition_stats;
		if (stats === undefined) return undefined;
		const map = new Map<string, WalletExecutionMakerConditionStats>();
		for (const stat of stats) {
			map.set(stat.conditionId.toLowerCase(), stat);
		}
		return map;
	}, [execution?.maker_condition_stats]);

	const groups = execution?.market_groups ?? [];

	const { allRows, activeRows, holdingRows, upcomingRows } = useMemo(
		() => ({
			allRows: mergeMarketsWithSlate(groups, makerSlate, "all", {
				makerStatsByCondition,
				maxTargetedMarkets,
			}),
			activeRows: mergeMarketsWithSlate(groups, makerSlate, "active", {
				makerStatsByCondition,
				maxTargetedMarkets,
			}),
			holdingRows: mergeMarketsWithSlate(groups, makerSlate, "holding", {
				makerStatsByCondition,
				maxTargetedMarkets,
			}),
			upcomingRows: mergeMarketsWithSlate(groups, makerSlate, "upcoming", {
				makerStatsByCondition,
				maxTargetedMarkets,
			}),
		}),
		[groups, makerSlate, makerStatsByCondition, maxTargetedMarkets],
	);

	const scopedRows =
		stageFilter === "active"
			? activeRows
			: stageFilter === "holding"
				? holdingRows
				: stageFilter === "upcoming"
					? upcomingRows
					: allRows;

	const heroCandidateRows = useMemo(
		() =>
			scopedRows.length > 0
				? scopedRows
				: activeRows.length > 0
					? activeRows
					: holdingRows.length > 0
						? holdingRows
						: allRows,
		[scopedRows, activeRows, holdingRows, allRows],
	);

	const activeConditionId = useMemo(() => {
		if (selectedConditionId && isHexConditionId(selectedConditionId)) {
			return selectedConditionId.toLowerCase();
		}
		for (const row of heroCandidateRows) {
			const cid = firstConditionIdForRow(row);
			if (cid) return cid;
		}
		return null;
	}, [selectedConditionId, heroCandidateRows]);

	const isPinned =
		selectedConditionId !== null &&
		isHexConditionId(selectedConditionId) &&
		selectedConditionId.toLowerCase() === activeConditionId;

	const activeRow = useMemo(() => {
		if (activeConditionId) {
			const matched = allRows.find((r) =>
				rowMatchesConditionId(r, activeConditionId),
			);
			if (matched) return matched;
		}
		return !isPinned ? (heroCandidateRows[0] ?? null) : null;
	}, [allRows, activeConditionId, isPinned, heroCandidateRows]);

	const runnerUpRows = useMemo(
		() =>
			(scopedRows.length > 0 ? scopedRows : allRows)
				.filter((r) => {
					const cid = firstConditionIdForRow(r);
					return cid !== null && cid !== activeConditionId;
				})
				.slice(0, 5),
		[scopedRows, allRows, activeConditionId],
	);

	const runnerUpConditionIds = useMemo(
		() =>
			runnerUpRows
				.map((row) => firstConditionIdForRow(row))
				.filter((cid): cid is string => cid !== null),
		[runnerUpRows],
	);

	const traceQuery = useQuery({
		queryKey: activeMarketTraceQueryKey(
			principalId,
			activeConditionId ?? "none",
			mode,
		),
		queryFn: ({ signal }) =>
			fetchActiveMarketTrace({
				conditionId: activeConditionId as string,
				...(mode ? { mode } : {}),
				signal,
			}),
		enabled: Boolean(activeConditionId),
		staleTime: 10_000,
		retry: false,
	});

	const traceData = traceQuery.data ?? null;
	const trace = traceData?.trace ?? null;

	// Hydrate missing token IDs / question / outcomes directly from CLOB public endpoint (CORS *).
	const { identity: heroIdentity } = useClobMarketIdentity(activeConditionId);
	const runnerUpIdentities = useClobMarketIdentities(runnerUpConditionIds);

	const hasDbTokenIds = Boolean(
		traceData?.market.token_ids[0] &&
			!traceData.market.token_ids[0].startsWith("unknown-") &&
			traceData.market.token_ids[1] &&
			!traceData.market.token_ids[1].startsWith("unknown-"),
	);

	const heroTokenIds: readonly [string, string] = hasDbTokenIds
		? (traceData?.market.token_ids as [string, string])
		: (heroIdentity?.tokenIds ?? ["", ""]);

	const hasDbOutcomes = Boolean(
		traceData &&
			traceData.market.outcomes[0] !== "Outcome A" &&
			traceData.market.outcomes[1] !== "Outcome B",
	);
	const heroOutcomes: readonly [string, string] = hasDbOutcomes
		? (traceData?.market.outcomes as [string, string])
		: (heroIdentity?.outcomes ?? ["Outcome A", "Outcome B"]);

	const trackedTargets = useMemo<LiveFeedMarketTarget[]>(() => {
		const out: LiveFeedMarketTarget[] = [];
		if (activeConditionId && heroTokenIds[0] && heroTokenIds[1]) {
			out.push({ conditionId: activeConditionId, tokenIds: heroTokenIds });
		}
		for (const cid of runnerUpConditionIds) {
			const id = runnerUpIdentities[cid];
			if (id?.tokenIds) {
				out.push({ conditionId: cid, tokenIds: id.tokenIds });
			}
		}
		return out;
	}, [
		activeConditionId,
		heroTokenIds,
		runnerUpConditionIds,
		runnerUpIdentities,
	]);

	const liveFeed = usePolymarketLiveFeed(trackedTargets);

	const heroStartedAtIso = activeRow?.slate?.startsAt ?? null;
	const hasGameStart =
		heroStartedAtIso !== null &&
		Number.isFinite(Date.parse(heroStartedAtIso)) &&
		Date.parse(heroStartedAtIso) <= nowMs;
	const activeTimeframe: ChartTimeframe =
		!hasGameStart && timeframe === "GAME" ? "ALL" : timeframe;

	// Reset timeframe & ledger override cleanly when switching focused market.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset zoom state strictly on condition change
	useEffect(() => {
		setTimeframe(hasGameStart ? "GAME" : "ALL");
		setLedgerOpenOverride(null);
	}, [activeConditionId]);

	const { points: historyPoints, isLoading: historyLoading } =
		useMarketPriceHistory({
			tokenId: heroTokenIds[0],
			timeframe: activeTimeframe,
			startedAtIso: heroStartedAtIso,
		});

	const serverPoints = useMemo<CanvasProbabilityPoint[]>(
		() => trace?.priceSeries ?? [],
		[trace?.priceSeries],
	);
	const heroLiveTicks = activeConditionId
		? (liveFeed.liveTicksByConditionId[activeConditionId] ?? [])
		: [];
	const heroLiveQuote = activeConditionId
		? liveFeed.quotesByConditionId[activeConditionId]
		: undefined;
	const heroTradePrints = activeConditionId
		? (liveFeed.tradePrintsByConditionId[activeConditionId] ?? [])
		: [];

	const canvasPoints = useMemo(
		() =>
			mergeSeriesPoints(
				historyPoints,
				serverPoints,
				heroLiveTicks,
				activeTimeframe,
				nowMs,
			),
		[historyPoints, serverPoints, heroLiveTicks, activeTimeframe, nowMs],
	);

	const liveMid = useMemo(() => {
		if (heroLiveQuote) return heroLiveQuote.mid;
		const lastCanvas = canvasPoints[canvasPoints.length - 1];
		if (lastCanvas) return lastCanvas.mid;
		if (trace?.currentMidA !== null && trace?.currentMidA !== undefined) {
			return trace.currentMidA;
		}
		if (
			heroIdentity?.initialMid !== null &&
			heroIdentity?.initialMid !== undefined
		) {
			return heroIdentity.initialMid;
		}
		return 0.5;
	}, [
		heroLiveQuote,
		canvasPoints,
		trace?.currentMidA,
		heroIdentity?.initialMid,
	]);

	const algoOverlay = useMemo<LiveProbabilityAlgoOverlay | null>(() => {
		if (!trace) return null;
		return {
			lines: trace.lines,
			markers: trace.markers,
			zones: trace.zones,
		};
	}, [trace]);

	const hasFillsOrResting = Boolean(
		traceData &&
			(traceData.recent_fills.length > 0 ||
				traceData.resting_orders.length > 0),
	);
	const ledgerOpen = ledgerOpenOverride ?? hasFillsOrResting;

	const heroTitle =
		heroIdentity?.question ??
		(traceData && !/^Condition 0x/i.test(traceData.market.title)
			? traceData.market.title
			: null) ??
		activeRow?.eventTitle ??
		activeRow?.marketLines?.[0]?.marketTitle ??
		(activeConditionId
			? `Condition ${activeConditionId.slice(0, 10)}…`
			: "No active or upcoming markets on selector");

	const heroStage = activeRow ? rowStageLabel(activeRow) : null;
	const heroMarketType = rowMarketType(activeRow);
	const countdown = formatStartsCountdown(activeRow?.slate?.startsAt, nowMs);
	const pmUrl = polymarketMarketUrl(
		traceData?.market.event_slug ?? activeRow?.eventSlug ?? null,
		traceData?.market.market_slug ?? heroIdentity?.marketSlug ?? null,
		activeConditionId,
	);
	const availableTimeframes: readonly ChartTimeframe[] = hasGameStart
		? ["ALL", "GAME", "LIVE"]
		: ["ALL", "LIVE"];

	const feedBadge =
		liveFeed.wsStatus === "live"
			? {
					label: "WS LIVE",
					tone: "bg-emerald-500/15 text-emerald-300",
					dot: "bg-emerald-400 animate-pulse",
				}
			: liveFeed.wsStatus === "connecting" ||
					liveFeed.wsStatus === "reconnecting"
				? {
						label: "WS SYNC",
						tone: "bg-sky-500/15 text-sky-300",
						dot: "bg-sky-400 animate-pulse",
					}
				: {
						label: "DB SAVED",
						tone: "bg-white/8 text-slate-400",
						dot: "bg-slate-400",
					};

	function handleDownloadSvg() {
		if (!traceData) return;
		const blob = new Blob([traceData.image.svg], {
			type: "image/svg+xml;charset=utf-8",
		});
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `algo-trace-${traceData.condition_id.slice(0, 10)}.svg`;
		a.click();
		window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
	}

	const pctA = Math.round(liveMid * 100);
	const pctB = 100 - pctA;

	return (
		<section
			aria-label="Account active and upcoming markets radar"
			className="flex flex-col gap-3"
		>
			{/* Header bar */}
			<div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
				<div className="min-w-0 space-y-1">
					<div className="flex flex-wrap items-center gap-2">
						<Flame className="size-4 shrink-0 text-amber-400" />
						{variant === "standalone" ? (
							<h1 className="font-bold text-xl tracking-tight sm:text-2xl">
								Active Markets Radar
							</h1>
						) : (
							<h2 className="font-semibold text-sm uppercase tracking-wider text-muted-foreground">
								Active &amp; Upcoming Markets Radar
							</h2>
						)}
						<span className="inline-flex items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/10 px-2.5 py-0.5 font-mono text-[11px] text-sky-300">
							<Layers className="size-3" />
							selector: {observedSelectorVersion ?? "—"}
						</span>
						{accountKind === "paper" ? (
							<Badge
								intent="outline"
								className="border-amber-500/40 text-amber-300"
							>
								PAPER · Simulation
							</Badge>
						) : accountKind === "privy_live" ? (
							<Badge
								intent="outline"
								className="border-emerald-500/40 text-emerald-300"
							>
								LIVE
								{overview?.address
									? ` · ${truncateAddress(overview.address)}`
									: ""}
							</Badge>
						) : null}
					</div>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-muted-foreground text-xs">
						<span className="inline-flex items-center gap-1">
							<ShieldCheck className="size-3.5 text-emerald-400" />
							RLS DB-backed account · Public stream lens
						</span>
						{makerItem ? (
							<span>
								{makerItem.algorithmId}
								{engineVersion ? ` (${engineVersion})` : ""} ·{" "}
								{makerItem.observation?.status ??
									(makerItem.desiredEnabled ? "ENABLED" : "STOPPED")}
							</span>
						) : null}
						{policyMarketLabel ? (
							<span>configured selector: {policyMarketLabel}</span>
						) : null}
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					{variant === "standalone" ? (
						<Button asChild variant="outline" size="sm">
							<Link href="/dashboard">
								<ArrowLeft className="mr-1.5 size-3.5" />
								Dashboard
							</Link>
						</Button>
					) : (
						<Button asChild variant="outline" size="sm">
							<Link href="/dashboard/active">Full radar &rarr;</Link>
						</Button>
					)}
					<Link
						href="/volatility"
						className="font-mono text-muted-foreground text-xs hover:text-foreground"
					>
						Public /volatility
					</Link>
				</div>
			</div>

			{/* Main Hero Spotlight + Runner-Up Queue */}
			<div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_316px]">
				{/* Dark Volatility-Parity Hero Card */}
				<div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b0e14] text-slate-100 shadow-2xl">
					{/* Top Card Header */}
					<div className="flex flex-wrap items-start justify-between gap-3 border-white/[0.06] border-b px-4 pt-4 pb-3 sm:px-6">
						<div className="min-w-0 flex-1">
							<div className="mb-2 flex flex-wrap items-center gap-1.5">
								{heroStage ? (
									<span
										className={cn(
											"rounded-full border px-2.5 py-0.5 font-mono font-semibold text-[11px] uppercase",
											stageBadgeClass(heroStage),
										)}
									>
										{heroStage}
									</span>
								) : null}
								{activeRow?.slate?.rank ? (
									<span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 font-mono font-semibold text-[11px] text-amber-300">
										{isPinned ? (
											<Pin className="size-3" aria-hidden="true" />
										) : (
											<Flame className="size-3" aria-hidden="true" />
										)}
										{isPinned ? "PINNED" : "FOCUS"} #{activeRow.slate.rank}
									</span>
								) : isPinned ? (
									<span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 font-mono font-semibold text-[11px] text-amber-300">
										<Pin className="size-3" aria-hidden="true" />
										PINNED
									</span>
								) : null}
								{activeRow?.slate?.sport ? (
									<span className="rounded-full bg-white/[0.07] px-2 py-0.5 font-mono text-[11px] text-slate-300 uppercase tracking-wider">
										{activeRow.slate.sport}
									</span>
								) : null}
								{heroMarketType ? (
									<span className="rounded-full bg-sky-500/12 px-2 py-0.5 font-mono text-[11px] text-sky-300">
										{formatMarketType(heroMarketType)}
									</span>
								) : null}
								<span
									className={cn(
										"inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[11px]",
										feedBadge.tone,
									)}
								>
									<span
										className={cn("size-1.5 rounded-full", feedBadge.dot)}
									/>
									{feedBadge.label}
								</span>
								{isPinned ? (
									<button
										type="button"
										onClick={() => onSelectConditionId(null)}
										className="rounded-full bg-white/[0.08] px-2.5 py-0.5 text-[11px] text-slate-300 transition-colors hover:bg-white/15"
									>
										Resume auto
									</button>
								) : null}
							</div>

							<h3 className="font-semibold text-lg text-white leading-snug sm:text-xl">
								{heroTitle}
							</h3>
						</div>

						{/* Right-side timer / score box */}
						<div className="shrink-0 rounded-xl bg-white/[0.05] px-3 py-1.5 text-right">
							<div className="inline-flex items-center gap-1 font-bold font-mono text-base text-white tabular-nums sm:text-lg">
								<Timer className="size-3.5 text-sky-400" aria-hidden="true" />
								{countdown.value}
							</div>
							<div className="font-mono text-[10px] text-slate-400 uppercase">
								{countdown.caption}
							</div>
						</div>
					</div>

					{/* Outcome % counters + Lens / Timeframe Controls */}
					<div className="px-4 pt-4 pb-3 sm:px-6">
						<div className="mb-3 flex flex-wrap items-end justify-between gap-3">
							<div className="flex items-baseline gap-4">
								<div>
									<div className="font-medium text-sky-300 text-xs uppercase tracking-wide">
										{shortOutcomeLabel(heroOutcomes[0], 20)}
									</div>
									<div className="font-bold font-mono text-3xl text-[#6ca0ff] sm:text-4xl">
										<AnimatedNumber value={pctA} format={(v) => `${v}%`} />
									</div>
								</div>
								<div className="border-white/10 border-l pl-4">
									<div className="font-medium text-slate-400 text-xs uppercase tracking-wide">
										{shortOutcomeLabel(heroOutcomes[1], 20)}
									</div>
									<div className="font-bold font-mono text-2xl text-slate-400 sm:text-3xl">
										<AnimatedNumber value={pctB} format={(v) => `${v}%`} />
									</div>
								</div>
							</div>

							<div className="flex flex-col items-end gap-1.5">
								<div className="flex flex-wrap items-center justify-end gap-2">
									<fieldset
										aria-label="Chart lens"
										className="m-0 flex items-center gap-1 rounded-full border-0 bg-white/[0.05] p-0.5"
									>
										<button
											type="button"
											aria-pressed={lens === "stream"}
											onClick={() => setLens("stream")}
											className={cn(
												"rounded-full px-2.5 py-0.5 font-mono font-semibold text-[11px] transition-colors",
												lens === "stream"
													? "bg-sky-500/25 text-sky-200"
													: "text-slate-400 hover:text-slate-200",
											)}
										>
											Live Stream + Algo
										</button>
										<button
											type="button"
											aria-pressed={lens === "svg"}
											onClick={() => setLens("svg")}
											className={cn(
												"rounded-full px-2.5 py-0.5 font-mono font-semibold text-[11px] transition-colors",
												lens === "svg"
													? "bg-emerald-500/25 text-emerald-200"
													: "text-slate-400 hover:text-slate-200",
											)}
										>
											Algo Contract SVG
										</button>
									</fieldset>

									{lens === "stream" ? (
										<fieldset
											aria-label="Chart timeframe"
											className="m-0 flex items-center gap-1 rounded-full border-0 bg-white/[0.04] p-0.5"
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
										</fieldset>
									) : null}
								</div>

								<div className="flex items-center gap-2 font-mono text-[11px] text-slate-500 tabular-nums">
									{lens === "stream" ? (
										<span>
											{historyLoading && canvasPoints.length < 2
												? "Loading lifecycle history…"
												: `${canvasPoints.length} pts${heroLiveTicks.length > 0 ? ` · ${heroLiveTicks.length} live` : ""}${trace ? ` · ${trace.lines.length} algo lines` : ""}`}
										</span>
									) : traceData ? (
										<span>digest {traceData.trace_digest.slice(7, 15)}</span>
									) : null}
									{traceData ? (
										<button
											type="button"
											onClick={handleDownloadSvg}
											className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-100"
										>
											<Download className="size-3" />
											SVG
										</button>
									) : null}
								</div>
							</div>
						</div>

						{/* Chart canvas OR deterministic Algo Contract SVG */}
						{!activeConditionId ? (
							<div className="flex h-60 items-center justify-center rounded-xl border border-white/[0.06] bg-[#0a0d12] px-6 text-center text-slate-400 text-sm">
								No active or upcoming selector markets found for this account
								yet.
							</div>
						) : lens === "svg" ? (
							traceData ? (
								<ActiveMarketTraceChart
									trace={traceData.trace}
									traceDigest={traceData.trace_digest}
									svg={traceData.image.svg}
									imageSha256={traceData.image.sha256}
									width={traceData.image.width}
									height={traceData.image.height}
								/>
							) : traceQuery.isLoading ? (
								<div className="flex h-72 items-center justify-center rounded-xl border border-white/[0.06] bg-[#0a0d12] font-mono text-slate-400 text-xs">
									Generating deterministic algo trace…
								</div>
							) : (
								<div className="flex h-72 flex-col items-center justify-center gap-1 rounded-xl border border-white/[0.06] bg-[#0a0d12] px-6 text-center text-slate-400 text-xs">
									<span>
										No saved algorithm trace for this market on your account.
									</span>
									<span className="font-mono text-[11px] text-slate-500">
										{traceQuery.error instanceof Error
											? traceQuery.error.message
											: "Select a market from your account selector or live positions."}
									</span>
								</div>
							)
						) : (
							<LiveProbabilityCanvas
								marketKey={activeConditionId}
								points={canvasPoints}
								outcomes={heroOutcomes}
								tradePrints={heroTradePrints}
								liveMid={liveMid}
								timeframe={activeTimeframe}
								algoOverlay={algoOverlay}
							/>
						)}
					</div>

					{/* 6-tile Metric Strip */}
					<div className="grid grid-cols-2 gap-px border-white/[0.06] border-t border-b bg-white/[0.06] sm:grid-cols-6">
						<QuantTile
							label="Selector"
							value={
								activeRow?.slate?.rank
									? `#${activeRow.slate.rank}${activeRow.slate.score !== null ? ` · ${activeRow.slate.score.toFixed(1)}` : ""}`
									: "—"
							}
							accent="amber"
						/>
						<QuantTile
							label="Matched / Open"
							value={
								trace
									? `${trace.summary.matchedShares !== null ? trace.summary.matchedShares.toFixed(1) : "—"} / ${trace.summary.unmatchedShares !== null ? trace.summary.unmatchedShares.toFixed(1) : "—"}`
									: "—"
							}
						/>
						<QuantTile
							label="Pair VWAP"
							value={
								trace?.summary.pairVwap !== null &&
								trace?.summary.pairVwap !== undefined
									? `${formatCentsLabel(trace.summary.pairVwap)}${trace.summary.lockedEdgeCents !== null ? ` (${trace.summary.lockedEdgeCents >= 0 ? "+" : ""}${trace.summary.lockedEdgeCents.toFixed(1)}¢)` : ""}`
									: "—"
							}
							accent={
								trace?.summary.lockedEdgeCents !== null &&
								trace?.summary.lockedEdgeCents !== undefined
									? trace.summary.lockedEdgeCents >= 0
										? "positive"
										: "negative"
									: undefined
							}
						/>
						<QuantTile
							label="Fills (B/S)"
							value={
								trace
									? `${trace.summary.buyFillsCount} / ${trace.summary.sellFillsCount}`
									: "—"
							}
						/>
						<QuantTile
							label="Rest / Plan"
							value={
								trace
									? `${trace.summary.restingOrdersCount} / ${trace.summary.desiredQuotesCount}`
									: "—"
							}
						/>
						<QuantTile
							label="Next Action"
							value={
								trace?.summary.desiredStandingSummary ??
								trace?.summary.activeReason ??
								heroStage ??
								"—"
							}
						/>
					</div>

					{/* Bottom Bar + Collapsible Trade History & Standing Orders */}
					<div className="bg-[#090c11] px-4 py-2.5 sm:px-6">
						<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
							<div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-slate-400 tabular-nums">
								<span>
									{activeRow?.slate?.liquidityUsd !== null &&
									activeRow?.slate?.liquidityUsd !== undefined
										? `${formatCompactUsd(activeRow.slate.liquidityUsd)} Liq.`
										: "— Liq."}
								</span>
								<span>
									{activeRow?.slate?.spreadCents !== null &&
									activeRow?.slate?.spreadCents !== undefined
										? `${activeRow.slate.spreadCents.toFixed(1)}¢ sprd`
										: "— sprd"}
								</span>
								{traceData?.account.wallet_kind === "paper" ? (
									<span className="text-amber-300">Paper simulation</span>
								) : null}
							</div>

							<div className="flex flex-wrap items-center gap-2">
								{traceData ? (
									<button
										type="button"
										onClick={() => setLedgerOpenOverride(!ledgerOpen)}
										className="inline-flex items-center gap-1 rounded-lg bg-white/[0.06] px-2.5 py-1 font-mono text-[11px] text-slate-200 transition-colors hover:bg-white/12"
									>
										{ledgerOpen ? (
											<ChevronUp className="size-3" />
										) : (
											<ChevronDown className="size-3" />
										)}
										Fills ({traceData.recent_fills.length}) &amp; Standing (
										{traceData.resting_orders.length})
									</button>
								) : null}
								{pmUrl ? (
									<a
										href={pmUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="inline-flex items-center gap-1 rounded-lg bg-white/[0.06] px-2.5 py-1 font-medium text-[11px] text-slate-200 transition-colors hover:bg-white/12"
									>
										Polymarket
										<ArrowUpRight className="size-3" aria-hidden="true" />
									</a>
								) : null}
							</div>
						</div>

						{ledgerOpen && traceData ? (
							<div className="mt-3 grid gap-3 border-white/[0.06] border-t pt-3 md:grid-cols-2">
								<div className="min-w-0">
									<div className="mb-1.5 font-mono text-[10px] text-slate-400 uppercase tracking-wider">
										Resting Standing Orders ({traceData.resting_orders.length})
									</div>
									{traceData.resting_orders.length === 0 ? (
										<p className="font-mono text-slate-500 text-xs">
											No resting standing orders on this market.
										</p>
									) : (
										<div className="overflow-x-auto rounded-lg border border-white/[0.06]">
											<Table>
												<TableHeader>
													<TableRow>
														<TableHead className="text-xs">Side</TableHead>
														<TableHead className="text-right text-xs">
															Limit
														</TableHead>
														<TableHead className="text-right text-xs">
															Shares
														</TableHead>
														<TableHead className="text-right text-xs">
															Status
														</TableHead>
													</TableRow>
												</TableHeader>
												<TableBody>
													{traceData.resting_orders.map((order) => (
														<TableRow key={order.order_id}>
															<TableCell className="font-mono text-xs">
																{order.side}
															</TableCell>
															<TableCell className="text-right font-mono text-xs tabular-nums">
																{formatCentsLabel(order.limit_price)}
															</TableCell>
															<TableCell className="text-right font-mono text-xs tabular-nums">
																{order.shares !== null
																	? order.shares.toFixed(1)
																	: "—"}
															</TableCell>
															<TableCell className="text-right font-mono text-xs text-slate-400">
																{order.status}
															</TableCell>
														</TableRow>
													))}
												</TableBody>
											</Table>
										</div>
									)}
								</div>

								<div className="min-w-0">
									<div className="mb-1.5 font-mono text-[10px] text-slate-400 uppercase tracking-wider">
										Recent Account Fills ({traceData.recent_fills.length})
									</div>
									{traceData.recent_fills.length === 0 ? (
										<p className="font-mono text-slate-500 text-xs">
											No saved fills on this market yet.
										</p>
									) : (
										<div className="max-h-56 overflow-auto rounded-lg border border-white/[0.06]">
											<Table>
												<TableHeader>
													<TableRow>
														<TableHead className="text-xs">Outcome</TableHead>
														<TableHead className="text-right text-xs">
															Px
														</TableHead>
														<TableHead className="text-right text-xs">
															Sh
														</TableHead>
														<TableHead className="text-right text-xs">
															Role
														</TableHead>
													</TableRow>
												</TableHeader>
												<TableBody>
													{traceData.recent_fills.map((fill) => (
														<TableRow key={fill.id}>
															<TableCell className="max-w-[130px] truncate font-mono text-xs">
																{fill.side} {fill.outcome}
															</TableCell>
															<TableCell className="text-right font-mono text-xs tabular-nums">
																{formatCentsLabel(fill.price)}
															</TableCell>
															<TableCell className="text-right font-mono text-xs tabular-nums">
																{fill.shares.toFixed(1)}
															</TableCell>
															<TableCell className="text-right font-mono text-xs text-slate-400">
																{fill.role}
															</TableCell>
														</TableRow>
													))}
												</TableBody>
											</Table>
										</div>
									)}
								</div>
							</div>
						) : null}
					</div>
				</div>

				{/* Right column: Selector Runner-Up Queue */}
				<aside
					aria-label="Selector runner-up markets"
					className="flex flex-col gap-2"
				>
					<div className="flex items-center justify-between px-1">
						<span className="font-mono text-[11px] text-muted-foreground uppercase tracking-wider">
							Selector Queue ({runnerUpRows.length})
						</span>
						<span className="font-mono text-[11px] text-muted-foreground tabular-nums">
							{makerSlate
								? `${makerSlate.counts.active} live · ${makerSlate.counts.prepared} prep`
								: "—"}
						</span>
					</div>
					{runnerUpRows.length === 0 ? (
						<div className="rounded-xl border border-white/[0.07] bg-[#0b0e14] px-4 py-8 text-center text-slate-400 text-xs">
							No additional markets in your selector queue.
						</div>
					) : (
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
							{runnerUpRows.map((row) => {
								const cid = firstConditionIdForRow(row);
								const stage = rowStageLabel(row);
								const marketType = rowMarketType(row);
								const selected = cid !== null && cid === activeConditionId;
								const liveMidCard = cid
									? (liveFeed.quotesByConditionId[cid]?.mid ??
										runnerUpIdentities[cid]?.initialMid ??
										null)
									: null;
								const title =
									(cid ? runnerUpIdentities[cid]?.question : null) ??
									row.eventTitle ??
									row.marketLines?.[0]?.marketTitle ??
									row.groupKey;
								return (
									<button
										key={row.groupKey}
										type="button"
										disabled={!cid}
										onClick={() => cid && onSelectConditionId(cid)}
										className={cn(
											"group flex w-full flex-col gap-1.5 rounded-xl border p-3 text-left transition-colors",
											selected
												? "border-sky-400/60 bg-[#101826] text-white"
												: "border-white/[0.07] bg-[#0b0e14] text-slate-200 hover:border-white/20 hover:bg-[#0f1520]",
										)}
									>
										<div className="flex items-center justify-between gap-2">
											<div className="flex flex-wrap items-center gap-1.5">
												<span className="font-mono font-semibold text-amber-300 text-xs tabular-nums">
													{row.slate?.rank ? `#${row.slate.rank}` : "—"}
												</span>
												<span
													className={cn(
														"rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase",
														stageBadgeClass(stage),
													)}
												>
													{stage}
												</span>
												{marketType ? (
													<span className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
														{formatShortMarketType(marketType)}
													</span>
												) : null}
											</div>
											<span className="font-mono text-[11px] text-slate-400 group-hover:text-sky-300">
												{selected ? "Focused" : "Focus"}
											</span>
										</div>

										<div className="line-clamp-2 font-medium text-slate-100 text-xs leading-snug">
											{title}
										</div>

										<div className="flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
											<div className="flex items-center gap-2">
												{liveMidCard !== null ? (
													<AnimatedNumber
														value={liveMidCard}
														format={formatPct}
														className="font-bold text-[#6ca0ff]"
													/>
												) : (
													<span className="text-slate-500">—</span>
												)}
												<span className="text-slate-400">
													{row.openOrdersCount !== null
														? `${row.openOrdersCount} open`
														: "—"}
												</span>
											</div>
											<div className="flex items-center gap-2">
												{row.pnlUsd !== null && row.pnlUsd !== undefined ? (
													<span
														className={
															row.pnlUsd >= 0
																? "text-emerald-400"
																: "text-rose-400"
														}
													>
														{formatSignedUsd(row.pnlUsd)}
													</span>
												) : null}
												{row.slate?.score !== null &&
												row.slate?.score !== undefined ? (
													<span className="font-semibold text-amber-300">
														{row.slate.score.toFixed(1)}
													</span>
												) : null}
											</div>
										</div>
									</button>
								);
							})}
						</div>
					)}
				</aside>
			</div>
		</section>
	);
}

function QuantTile({
	label,
	value,
	accent,
}: {
	label: string;
	value: string;
	accent?: "positive" | "negative" | "amber" | undefined;
}): ReactElement {
	return (
		<div className="flex min-w-0 flex-col justify-center bg-[#0b0e14] px-3 py-2">
			<span className="truncate font-mono text-[10px] text-slate-400 uppercase tracking-wider">
				{label}
			</span>
			<span
				className={cn(
					"mt-0.5 truncate font-bold font-mono text-sm tabular-nums",
					accent === "positive"
						? "text-emerald-400"
						: accent === "negative"
							? "text-rose-400"
							: accent === "amber"
								? "text-amber-300"
								: "text-slate-100",
				)}
				title={value}
			>
				{value}
			</span>
		</div>
	);
}
