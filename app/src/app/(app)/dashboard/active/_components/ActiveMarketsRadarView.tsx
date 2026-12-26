// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/active/_components/ActiveMarketsRadarView`
 * Purpose: Full standalone radar view wrapping the shared `AccountMarketsSpotlight`
 *   (Volatility-parity live probability stream + deterministic algo overlays & SVG lens)
 *   above the selector-ranked account markets table.
 * Scope: Client component. Account state/trace reads are strictly RLS DB-backed;
 *   public live ticks/history stream directly from Polymarket in the browser.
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
import { useRouter } from "next/navigation";
import { type ReactElement, useMemo, useState } from "react";
import {
	type MarketsTableRowGroup,
	mergeMarketsWithSlate,
	type OurMarketsStageFilter,
	ourMarketsTabCounts,
} from "@/app/(app)/_components/markets-table/mergeSlate";
import {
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
import { AccountMarketsSpotlight } from "../../_components/AccountMarketsSpotlight";
import { DashboardCacheBoundary } from "../../_hooks/DashboardCacheBoundary";
import {
	useWalletDashboard,
	WalletDashboardProvider,
} from "../../_hooks/useWalletDashboard";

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

	const execution = dashboard.data?.execution;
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

	function handleSelectConditionId(conditionId: string | null) {
		if (!conditionId) {
			setSelectedConditionId(null);
			router.replace("/dashboard/active", { scroll: false });
			return;
		}
		const lc = conditionId.toLowerCase();
		setSelectedConditionId(lc);
		router.replace(`/dashboard/active?conditionId=${encodeURIComponent(lc)}`, {
			scroll: false,
		});
	}

	return (
		<>
			<AccountMarketsSpotlight
				principalId={principalId}
				selectedConditionId={selectedConditionId}
				onSelectConditionId={handleSelectConditionId}
				variant="standalone"
				stageFilter={stageFilter}
			/>

			{/* Stage filter strip */}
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
					<ToggleGroupItem value="all" className="gap-1.5">
						<span className="text-xs">All</span>
						<span className="font-mono text-muted-foreground text-xs tabular-nums">
							({allRows.length})
						</span>
					</ToggleGroupItem>
					<ToggleGroupItem value="active" className="gap-1.5">
						<span className="text-xs">Active</span>
						<span className="font-mono text-muted-foreground text-xs tabular-nums">
							({tabCounts.active})
						</span>
					</ToggleGroupItem>
					<ToggleGroupItem value="holding" className="gap-1.5">
						<span className="text-xs">Holding</span>
						<span className="font-mono text-muted-foreground text-xs tabular-nums">
							({tabCounts.holding})
						</span>
					</ToggleGroupItem>
					<ToggleGroupItem value="upcoming" className="gap-1.5">
						<span className="text-xs">Upcoming</span>
						<span className="font-mono text-muted-foreground text-xs tabular-nums">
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

			{/* Selector-Ranked Account Markets Table */}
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
									const isSelected =
										cid !== null && cid === selectedConditionId;
									return (
										<TableRow
											key={row.groupKey}
											className={cn(
												cid ? "cursor-pointer" : "",
												isSelected && "bg-sky-500/10",
											)}
											onClick={() => cid && handleSelectConditionId(cid)}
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
