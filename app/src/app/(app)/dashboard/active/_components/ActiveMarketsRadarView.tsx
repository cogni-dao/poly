// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/active/_components/ActiveMarketsRadarView`
 * Purpose: Signed-in, RLS-protected, strictly DB-backed radar view mirroring
 *   the visual cadence of public `/volatility` for the user's own account.
 * Scope: Reads ONLY tenant-scoped APIs (`/api/v1/poly/wallet/dashboard`,
 *   `/api/v1/poly/account/algorithms`, `/api/v1/poly/account/active-market-trace`).
 *   ZERO browser-side Polymarket Data-API / WS calls (`SAVED_FACTS_ONLY`,
 *   `PAGE_LOAD_DB_ONLY`, `AGENT_PARITY`).
 * Links: work/items/task.1791071342,
 *   https://poly.cognidao.org/knowledge/dashboard-maker-control-design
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
	ChevronDown,
	ChevronUp,
	Flame,
	Layers,
	ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactElement, useMemo, useState } from "react";
import {
	type MarketsTableRowGroup,
	mergeMarketsWithSlate,
	type OurMarketsStageFilter,
	ourMarketsTabCounts,
} from "@/app/(app)/_components/markets-table/mergeSlate";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	ToggleGroup,
	ToggleGroupItem,
} from "@/components";
import { CardGridSkeleton } from "@/components/kit/layout/CardGridSkeleton";
import { cn } from "@/shared/util/cn";
import { accountAlgorithmsQueryOptions } from "../../_api/fetchAccountAlgorithms";
import { DashboardCacheBoundary } from "../../_hooks/DashboardCacheBoundary";
import {
	useWalletDashboard,
	WalletDashboardProvider,
} from "../../_hooks/useWalletDashboard";
import {
	activeMarketTraceQueryKey,
	fetchActiveMarketTrace,
} from "../_api/fetchActiveMarketTrace";
import { ActiveMarketTraceChart } from "./ActiveMarketTraceChart";

function truncateAddress(address: string): string {
	return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function formatUsd(value: number | null | undefined): string {
	if (value === null || value === undefined || !Number.isFinite(value)) {
		return "—";
	}
	const sign = value < 0 ? "-" : "";
	return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatSignedUsd(value: number | null | undefined): string {
	if (value === null || value === undefined || !Number.isFinite(value)) {
		return "—";
	}
	const sign = value > 0 ? "+" : value < 0 ? "-" : "";
	return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatCents(prob: number | null | undefined): string {
	if (prob === null || prob === undefined || !Number.isFinite(prob)) {
		return "—";
	}
	const c = Math.round(prob * 1000) / 10;
	return Number.isInteger(c) ? `${c}¢` : `${c.toFixed(1)}¢`;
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

export function ActiveMarketsRadarView({
	principalId,
	buildId,
	initialConditionId,
}: {
	principalId: string;
	buildId: string;
	initialConditionId: string | null;
}): ReactElement {
	return (
		<div className="flex flex-col gap-5 overflow-x-hidden p-4 md:p-6">
			<DashboardCacheBoundary
				principalId={principalId}
				buildId={buildId}
				fallback={
					<CardGridSkeleton count={3} cols={{ base: 1 }} cardHeight="h-44" />
				}
			>
				<WalletDashboardProvider>
					<ActiveMarketsRadarInner
						principalId={principalId}
						initialConditionId={initialConditionId}
					/>
				</WalletDashboardProvider>
			</DashboardCacheBoundary>
		</div>
	);
}

function ActiveMarketsRadarInner({
	principalId,
	initialConditionId,
}: {
	principalId: string;
	initialConditionId: string | null;
}): ReactElement {
	const router = useRouter();
	const dashboard = useWalletDashboard();
	const algorithmsQuery = useQuery({
		...accountAlgorithmsQueryOptions(principalId),
		enabled: Boolean(principalId),
	});

	const [stageFilter, setStageFilter] =
		useState<Exclude<OurMarketsStageFilter, "closed">>("all");
	const [selectedConditionId, setSelectedConditionId] = useState<string | null>(
		isHexConditionId(initialConditionId)
			? initialConditionId.toLowerCase()
			: null,
	);
	const [ledgerOpen, setLedgerOpen] = useState(false);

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
	const warnings = execution?.warnings ?? [];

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

	const tabCounts = useMemo(
		() =>
			ourMarketsTabCounts({
				slate: makerSlate,
				groups,
				warnings,
				upcomingRowCount: upcomingRows.length,
			}),
		[makerSlate, groups, warnings, upcomingRows.length],
	);

	const visibleRows =
		stageFilter === "active"
			? activeRows
			: stageFilter === "holding"
				? holdingRows
				: stageFilter === "upcoming"
					? upcomingRows
					: allRows;

	const heroCandidateRows = useMemo(
		() =>
			activeRows.length > 0
				? activeRows
				: holdingRows.length > 0
					? holdingRows
					: allRows,
		[activeRows, holdingRows, allRows],
	);

	const activeConditionId = useMemo(() => {
		if (selectedConditionId) return selectedConditionId;
		for (const row of heroCandidateRows) {
			const cid = firstConditionIdForRow(row);
			if (cid) return cid;
		}
		return null;
	}, [selectedConditionId, heroCandidateRows]);

	const activeRow = useMemo(() => {
		if (activeConditionId) {
			const matched = allRows.find((r) =>
				rowMatchesConditionId(r, activeConditionId),
			);
			if (matched) return matched;
		}
		return selectedConditionId === null ? (heroCandidateRows[0] ?? null) : null;
	}, [allRows, activeConditionId, selectedConditionId, heroCandidateRows]);

	const runnerUpRows = useMemo(
		() =>
			allRows
				.filter((r) => {
					const cid = firstConditionIdForRow(r);
					return cid !== null && cid !== activeConditionId;
				})
				.slice(0, 6),
		[allRows, activeConditionId],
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

	function handleSelectMarket(conditionId: string) {
		const lc = conditionId.toLowerCase();
		setSelectedConditionId(lc);
		router.replace(`/dashboard/active?conditionId=${encodeURIComponent(lc)}`, {
			scroll: false,
		});
	}

	const trace = traceQuery.data?.trace ?? null;
	const policyMarketLabel =
		parsedPolicy?.market.kind === "ranked_universe"
			? `${parsedPolicy.market.version}`
			: parsedPolicy?.market.kind === "condition"
				? "pinned condition"
				: null;

	return (
		<>
			{/* Account & Selector Header */}
			<div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
				<div className="min-w-0 space-y-1.5">
					<div className="flex flex-wrap items-center gap-2">
						<Flame className="size-5 shrink-0 text-amber-400" />
						<h1 className="font-bold text-xl tracking-tight sm:text-2xl">
							Active Markets Radar
						</h1>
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
						) : (
							<Badge intent="outline" className="text-muted-foreground">
								No active wallet
							</Badge>
						)}
					</div>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-muted-foreground text-xs">
						<span className="inline-flex items-center gap-1">
							<ShieldCheck className="size-3.5 text-emerald-400" />
							RLS DB-backed · Saved facts only
						</span>
						{makerItem ? (
							<span>
								{makerItem.algorithmId}
								{engineVersion ? ` (${engineVersion})` : ""} ·{" "}
								{makerItem.observation?.status ??
									(makerItem.desiredEnabled ? "ENABLED" : "STOPPED")}
							</span>
						) : (
							<span>algorithm: —</span>
						)}
						{policyMarketLabel ? (
							<span>configured market: {policyMarketLabel}</span>
						) : null}
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					<Button asChild variant="outline" size="sm">
						<Link href="/dashboard">
							<ArrowLeft className="mr-1.5 size-3.5" />
							Dashboard
						</Link>
					</Button>
					<Button asChild variant="ghost" size="sm">
						<Link href="/volatility">Public /volatility</Link>
					</Button>
				</div>
			</div>

			{/* Stage Filter Bar */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<ToggleGroup
					type="single"
					size="sm"
					variant="outline"
					value={stageFilter}
					className="flex-wrap"
					onValueChange={(value) => {
						if (
							value === "all" ||
							value === "active" ||
							value === "holding" ||
							value === "upcoming"
						) {
							setStageFilter(value);
						}
					}}
					aria-label="Filter account markets by stage"
				>
					<ToggleGroupItem value="all" className="gap-1.5 text-xs">
						<span>All</span>
						<span className="font-mono text-muted-foreground tabular-nums">
							({allRows.length})
						</span>
					</ToggleGroupItem>
					<ToggleGroupItem value="active" className="gap-1.5 text-xs">
						<span>Active</span>
						<span className="font-mono text-muted-foreground tabular-nums">
							({tabCounts.active})
						</span>
					</ToggleGroupItem>
					<ToggleGroupItem value="holding" className="gap-1.5 text-xs">
						<span>Holding</span>
						<span className="font-mono text-muted-foreground tabular-nums">
							({tabCounts.holding})
						</span>
					</ToggleGroupItem>
					<ToggleGroupItem value="upcoming" className="gap-1.5 text-xs">
						<span>Upcoming</span>
						<span className="font-mono text-muted-foreground tabular-nums">
							({tabCounts.upcoming})
						</span>
					</ToggleGroupItem>
				</ToggleGroup>

				{makerSlate ? (
					<span className="font-mono text-muted-foreground text-xs tabular-nums">
						{makerSlate.counts.active} quoting · {makerSlate.counts.prepared}{" "}
						prepared · {makerSlate.counts.eligible} eligible ·{" "}
						{makerSlate.counts.candidates} scanned
					</span>
				) : null}
			</div>

			{/* Hero Deterministic Trace + Runner-Up Queue */}
			<div className="grid gap-4 xl:grid-cols-3 [&>*]:min-w-0">
				<Card className="border-slate-800/80 bg-[#0d1117] xl:col-span-2">
					<CardHeader className="space-y-2 px-4 pt-4 pb-2 sm:px-5">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-2">
								<span
									className={cn(
										"rounded border px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide",
										stageBadgeClass(
											activeRow ? rowStageLabel(activeRow) : undefined,
										),
									)}
								>
									{rowStageLabel(activeRow)}
								</span>
								{activeRow?.slate?.rank ? (
									<span className="font-mono text-[11px] text-amber-300">
										RANK #{activeRow.slate.rank}
									</span>
								) : null}
								{activeRow?.slate?.sport ? (
									<span className="font-mono text-[11px] text-slate-400">
										{activeRow.slate.sport}
									</span>
								) : null}
								{trace ? (
									<span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
										{trace.exitMechanism}
									</span>
								) : null}
							</div>

							{trace?.summary.desiredStandingSummary ? (
								<span className="max-w-full truncate rounded border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] text-emerald-300">
									{trace.summary.desiredStandingSummary}
								</span>
							) : null}
						</div>

						<CardTitle className="text-lg text-slate-100 leading-snug sm:text-xl">
							{traceQuery.data?.market.title ??
								activeRow?.eventTitle ??
								(activeConditionId
									? `Condition ${activeConditionId.slice(0, 10)}…`
									: "No active market selected")}
						</CardTitle>

						{trace ? (
							<div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
								<div className="flex items-baseline gap-2">
									<span className="font-mono text-slate-400 text-xs uppercase">
										{trace.outcomes[0]}
									</span>
									<span className="font-bold font-mono text-2xl text-[#6ca0ff] tabular-nums">
										{trace.currentMidA !== null
											? `${Math.round(trace.currentMidA * 100)}%`
											: "—"}
									</span>
								</div>
								<div className="flex items-baseline gap-2">
									<span className="font-mono text-slate-400 text-xs uppercase">
										{trace.outcomes[1]}
									</span>
									<span className="font-bold font-mono text-slate-300 text-xl tabular-nums">
										{trace.currentMidA !== null
											? `${Math.round((1 - trace.currentMidA) * 100)}%`
											: "—"}
									</span>
								</div>
							</div>
						) : null}
					</CardHeader>

					<CardContent className="space-y-4 px-4 pb-4 sm:px-5">
						{!activeConditionId ? (
							<div className="flex aspect-[960/380] w-full flex-col items-center justify-center gap-2 rounded-xl border border-slate-800 bg-[#0b0e14] p-6 text-center">
								<p className="font-medium text-slate-200 text-sm">
									No active or held market yet
								</p>
								<p className="max-w-md text-muted-foreground text-xs">
									Once your account quotes or holds a market, its deterministic
									algorithm trace renders here from saved ledger, trade, and
									price-history facts.
								</p>
							</div>
						) : traceQuery.isLoading ? (
							<div className="aspect-[960/380] w-full animate-pulse rounded-xl border border-slate-800 bg-[#0b0e14]" />
						) : traceQuery.isError || !traceQuery.data ? (
							<div className="flex aspect-[960/380] w-full flex-col items-center justify-center gap-2 rounded-xl border border-slate-800 bg-[#0b0e14] p-6 text-center">
								<p className="font-medium text-slate-200 text-sm">
									No saved trace available for this market
								</p>
								<p className="max-w-md font-mono text-slate-400 text-xs">
									{traceQuery.error instanceof Error
										? traceQuery.error.message
										: "Not yet associated with this account's saved fills, orders, or decisions."}
								</p>
							</div>
						) : (
							<>
								<ActiveMarketTraceChart
									trace={traceQuery.data.trace}
									traceDigest={traceQuery.data.trace_digest}
									svg={traceQuery.data.image.svg}
									imageSha256={traceQuery.data.image.sha256}
									width={traceQuery.data.image.width}
									height={traceQuery.data.image.height}
								/>

								{/* 6-tile quant strip */}
								<div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
									<QuantTile
										label="Matched"
										value={
											traceQuery.data.trace.summary.matchedShares !== null
												? `${traceQuery.data.trace.summary.matchedShares.toFixed(1)} sh`
												: "—"
										}
									/>
									<QuantTile
										label="Unmatched"
										value={
											traceQuery.data.trace.summary.unmatchedShares !== null
												? `${traceQuery.data.trace.summary.unmatchedShares.toFixed(1)} sh`
												: "—"
										}
									/>
									<QuantTile
										label="Pair VWAP"
										value={formatCents(traceQuery.data.trace.summary.pairVwap)}
									/>
									<QuantTile
										label="Locked Edge"
										value={
											traceQuery.data.trace.summary.lockedEdgeCents !== null
												? `${traceQuery.data.trace.summary.lockedEdgeCents >= 0 ? "+" : ""}${traceQuery.data.trace.summary.lockedEdgeCents.toFixed(1)}¢`
												: "—"
										}
										accent={
											traceQuery.data.trace.summary.lockedEdgeCents === null
												? undefined
												: traceQuery.data.trace.summary.lockedEdgeCents >= 0
													? "positive"
													: "negative"
										}
									/>
									<QuantTile
										label="Hedge Basis"
										value={traceQuery.data.trace.summary.hedgeCapBasis}
									/>
									<QuantTile
										label="Reason"
										value={traceQuery.data.trace.summary.activeReason ?? "—"}
									/>
								</div>

								{/* Collapsible saved fills & resting orders drawer */}
								<div className="rounded-lg border border-slate-800/80 bg-[#0b0e14]/70">
									<button
										type="button"
										onClick={() => setLedgerOpen((prev) => !prev)}
										className="flex w-full items-center justify-between px-3.5 py-2 font-mono text-slate-300 text-xs hover:text-white"
									>
										<span>
											Saved resting orders (
											{traceQuery.data.resting_orders.length}) · Recent fills (
											{traceQuery.data.recent_fills.length})
										</span>
										{ledgerOpen ? (
											<ChevronUp className="size-4" />
										) : (
											<ChevronDown className="size-4" />
										)}
									</button>
									{ledgerOpen ? (
										<div className="grid gap-3 border-slate-800/80 border-t p-3 md:grid-cols-2">
											<div className="min-w-0 space-y-1.5">
												<p className="font-mono text-[11px] text-slate-400 uppercase">
													Resting orders
												</p>
												{traceQuery.data.resting_orders.length === 0 ? (
													<p className="text-muted-foreground text-xs">
														No resting orders stored.
													</p>
												) : (
													<div className="max-h-52 overflow-auto">
														<Table>
															<TableHeader>
																<TableRow>
																	<TableHead className="text-xs">
																		Side
																	</TableHead>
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
																{traceQuery.data.resting_orders.map((ord) => (
																	<TableRow key={ord.order_id}>
																		<TableCell className="font-mono text-xs">
																			{ord.side}
																		</TableCell>
																		<TableCell className="text-right font-mono text-xs tabular-nums">
																			{formatCents(ord.limit_price)}
																		</TableCell>
																		<TableCell className="text-right font-mono text-xs tabular-nums">
																			{ord.shares !== null
																				? ord.shares.toFixed(1)
																				: "—"}
																		</TableCell>
																		<TableCell className="text-right font-mono text-xs text-slate-400">
																			{ord.status}
																		</TableCell>
																	</TableRow>
																))}
															</TableBody>
														</Table>
													</div>
												)}
											</div>
											<div className="min-w-0 space-y-1.5">
												<p className="font-mono text-[11px] text-slate-400 uppercase">
													Recent fills
												</p>
												{traceQuery.data.recent_fills.length === 0 ? (
													<p className="text-muted-foreground text-xs">
														No fills stored.
													</p>
												) : (
													<div className="max-h-52 overflow-auto">
														<Table>
															<TableHeader>
																<TableRow>
																	<TableHead className="text-xs">
																		Outcome
																	</TableHead>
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
																{traceQuery.data.recent_fills.map((fill) => (
																	<TableRow key={fill.id}>
																		<TableCell className="max-w-[120px] truncate font-mono text-xs">
																			{fill.side} {fill.outcome}
																		</TableCell>
																		<TableCell className="text-right font-mono text-xs tabular-nums">
																			{formatCents(fill.price)}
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
							</>
						)}
					</CardContent>
				</Card>

				{/* Runner-Up Queue */}
				<Card className="border-slate-800/80 bg-[#0d1117]">
					<CardHeader className="px-4 pt-4 pb-2">
						<CardTitle className="font-mono text-slate-400 text-xs uppercase tracking-wider">
							Runner-Up Queue
						</CardTitle>
					</CardHeader>
					<CardContent className="space-y-2 px-4 pb-4">
						{runnerUpRows.length === 0 ? (
							<p className="py-6 text-center text-muted-foreground text-xs">
								No additional markets in the selector queue.
							</p>
						) : (
							runnerUpRows.map((row) => {
								const cid = firstConditionIdForRow(row);
								const selected = cid !== null && cid === activeConditionId;
								return (
									<button
										key={row.groupKey}
										type="button"
										disabled={!cid}
										onClick={() => cid && handleSelectMarket(cid)}
										className={cn(
											"flex w-full flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors",
											selected
												? "border-sky-500/60 bg-sky-500/10"
												: "border-slate-800 bg-[#0b0e14] hover:border-slate-600",
										)}
									>
										<div className="flex items-center justify-between gap-2">
											<span
												className={cn(
													"rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase",
													stageBadgeClass(rowStageLabel(row)),
												)}
											>
												{rowStageLabel(row)}
											</span>
											<span className="font-mono text-[11px] text-slate-400 tabular-nums">
												{row.slate?.rank ? `#${row.slate.rank}` : "—"}
											</span>
										</div>
										<span className="line-clamp-2 font-medium text-slate-100 text-xs">
											{row.eventTitle ??
												row.marketLines?.[0]?.marketTitle ??
												row.groupKey}
										</span>
										<div className="flex items-center justify-between font-mono text-[11px] text-slate-400 tabular-nums">
											<span>
												{row.openOrdersCount !== null
													? `${row.openOrdersCount} open`
													: "—"}
											</span>
											<span
												className={cn(
													row.pnlUsd === null || row.pnlUsd === undefined
														? "text-slate-400"
														: row.pnlUsd >= 0
															? "text-emerald-400"
															: "text-rose-400",
												)}
											>
												{formatSignedUsd(row.pnlUsd)}
											</span>
										</div>
									</button>
								);
							})
						)}
					</CardContent>
				</Card>
			</div>

			{/* Selector-Ranked Account Markets Table (MOBILE_FIRST) */}
			<Card>
				<CardHeader className="px-4 py-3 sm:px-5">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<CardTitle className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
							Account Markets by Selector ({observedSelectorVersion ?? "—"})
						</CardTitle>
						<span className="font-mono text-muted-foreground text-xs tabular-nums">
							{visibleRows.length} row{visibleRows.length === 1 ? "" : "s"}
						</span>
					</div>
				</CardHeader>
				<CardContent className="p-0">
					{visibleRows.length === 0 ? (
						<p className="px-5 py-8 text-center text-muted-foreground text-sm">
							No markets in this stage filter.
						</p>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Market</TableHead>
									<TableHead className="hidden sm:table-cell">Stage</TableHead>
									<TableHead className="hidden text-right sm:table-cell">
										Rank
									</TableHead>
									<TableHead className="hidden text-right md:table-cell">
										Score
									</TableHead>
									<TableHead className="hidden text-right md:table-cell">
										Open
									</TableHead>
									<TableHead className="hidden text-right lg:table-cell">
										Value
									</TableHead>
									<TableHead className="text-right">P/L</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{visibleRows.map((row) => {
									const cid = firstConditionIdForRow(row);
									const isSelected = cid !== null && cid === activeConditionId;
									return (
										<TableRow
											key={row.groupKey}
											className={cn(
												cid ? "cursor-pointer" : "",
												isSelected && "bg-sky-500/10",
											)}
											onClick={() => cid && handleSelectMarket(cid)}
										>
											<TableCell className="min-w-0 max-w-[240px] sm:max-w-[360px]">
												<div className="truncate font-medium text-sm">
													{row.eventTitle ??
														row.marketLines?.[0]?.marketTitle ??
														row.groupKey}
												</div>
												{cid ? (
													<div className="truncate font-mono text-[11px] text-muted-foreground">
														{cid.slice(0, 10)}…{cid.slice(-6)}
													</div>
												) : null}
											</TableCell>
											<TableCell className="hidden sm:table-cell">
												<span
													className={cn(
														"rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase",
														stageBadgeClass(rowStageLabel(row)),
													)}
												>
													{rowStageLabel(row)}
												</span>
											</TableCell>
											<TableCell className="hidden text-right font-mono text-xs tabular-nums sm:table-cell">
												{row.slate?.rank ? `#${row.slate.rank}` : "—"}
											</TableCell>
											<TableCell className="hidden text-right font-mono text-xs tabular-nums md:table-cell">
												{row.slate?.score !== null &&
												row.slate?.score !== undefined
													? row.slate.score.toFixed(2)
													: "—"}
											</TableCell>
											<TableCell className="hidden text-right font-mono text-xs tabular-nums md:table-cell">
												{row.openOrdersCount ?? "—"}
											</TableCell>
											<TableCell className="hidden text-right font-mono text-xs tabular-nums lg:table-cell">
												{formatUsd(row.ourValueUsdc)}
											</TableCell>
											<TableCell
												className={cn(
													"text-right font-mono text-xs tabular-nums",
													row.pnlUsd === null || row.pnlUsd === undefined
														? "text-muted-foreground"
														: row.pnlUsd >= 0
															? "text-emerald-500"
															: "text-rose-500",
												)}
											>
												{formatSignedUsd(row.pnlUsd)}
											</TableCell>
										</TableRow>
									);
								})}
							</TableBody>
						</Table>
					)}
				</CardContent>
			</Card>
		</>
	);
}

function QuantTile({
	label,
	value,
	accent,
}: {
	label: string;
	value: string;
	accent?: "positive" | "negative" | undefined;
}): ReactElement {
	return (
		<div className="min-w-0 rounded-lg border border-slate-800/80 bg-[#0b0e14] px-3 py-2">
			<div className="truncate font-mono text-[10px] text-slate-400 uppercase tracking-wider">
				{label}
			</div>
			<div
				className={cn(
					"mt-0.5 truncate font-mono font-semibold text-sm tabular-nums",
					accent === "positive"
						? "text-emerald-400"
						: accent === "negative"
							? "text-rose-400"
							: "text-slate-100",
				)}
			>
				{value}
			</div>
		</div>
	);
}
