// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/_components/markets-table/columns`
 * Purpose: TanStack column definitions for the dashboard markets aggregation
 *   table. The outer rows are market groups; the row-expansion cell renders a
 *   2-sided MM breakdown (`MakerLineBreakdown`) in maker/dashboard mode or the
 *   nested per-participant grid (`ParticipantsTable`) when copy targets exist.
 * Scope: Pure column descriptors + inline cells. No fetching.
 * Invariants:
 *   - HEADER_OWNS_CONTROLS: every header renders via reui `DataGridColumnHeader`
 *     so sort + visibility live inside the column dropdown; no toolbar.
 *   - EXPAND_VIA_GRID_META: row expansion piggybacks the reui DataGrid's
 *     `meta.expandedContent` slot — one rendered colspan cell per expanded row.
 *   - NO_RAW_TOKEN_IDS_IN_MM: MM breakdown never prints raw 78-digit `tokenId`s
 *     or copy-trade Primary/Hedge/Our wallet labels.
 *   - UNKNOWN_STAYS_DASH: missing/unavailable metrics render as "—", never 0.
 * Side-effects: none
 * @internal
 */

"use client";

import type {
	WalletExecutionMakerConditionStats,
	WalletExecutionMakerQuoteLeg,
	WalletExecutionMarketGroup,
	WalletExecutionMarketLeg,
	WalletExecutionMarketLine,
	WalletExecutionMarketParticipantRow,
} from "@cogni/poly-node-contracts";
import { type ColumnDef, createColumnHelper } from "@tanstack/react-table";
import { ArrowUpRight, ChevronDown, ChevronRight } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { Skeleton } from "@/components";
import { Badge } from "@/components/reui/badge";
import { DataGridColumnHeader } from "@/components/reui/data-grid/data-grid-column-header";
// eslint-disable-next-line no-restricted-imports -- pre-existing vendor import in app/, predates the kit-wrapper rule; tracked as follow-up
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/vendor/shadcn/table";
import { cn } from "@/shared/util/cn";
import { formatMarketUsd } from "./format";
import {
	computeGroupLockedPairEdge,
	formatSharesCell,
	formatStartsLabel,
	formatVwapCents,
	groupFillsAndOpen,
	type MarketSlateRowStage,
	type MarketsTableMarketLine,
	type MarketsTableRowGroup,
	summarizeGroupVwap,
	summarizeOurPosition,
} from "./mergeSlate";

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous TanStack column array
type AnyCol = ColumnDef<MarketsTableRowGroup, any>;

export type MarketsTableMeta = {
	nowMs?: number | null;
	mounted?: boolean;
	statusFilter?: "live" | "closed";
	showCopyColumns?: boolean;
	selectedConditionId?: string | null | undefined;
	onSelectConditionId?: ((conditionId: string) => void) | undefined;
};

const col = createColumnHelper<MarketsTableRowGroup>();

const SUB_HEAD_BASE =
	"h-7 px-2 text-right font-normal text-[11px] text-muted-foreground";
const SUB_HEAD_GROUP_LEAD = `border-l ${SUB_HEAD_BASE}`;
const GROUP_HEAD_BASE =
	"h-8 border-l px-2 text-center font-medium text-foreground";

const rightHeader = (node: ReactNode) => (
	<div className="flex w-full justify-end">{node}</div>
);

function formatUsd(value: number | null): string {
	return formatMarketUsd(value);
}

function formatSignedUsd(value: number | null): string {
	if (value === null) return "—";
	const sign = value > 0 ? "+" : value < 0 ? "-" : "";
	return `${sign}${formatUsd(Math.abs(value))}`;
}

function formatPrice(value: number | null): string {
	if (value === null) return "—";
	return value.toFixed(3);
}

function formatShares(value: number): string {
	return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function formatSignedShares(value: number): string {
	if (!Number.isFinite(value)) return "—";
	if (value === 0) return "0";
	const sign = value > 0 ? "+" : "-";
	return `${sign}${formatShares(Math.abs(value))}`;
}

function formatSignedCents(value: number | null): string {
	if (value === null || !Number.isFinite(value)) return "—";
	const cents = value * 100;
	const sign = cents > 0 ? "+" : cents < 0 ? "-" : "";
	return `${sign}${Math.abs(cents).toFixed(1)}¢`;
}

function formatSignedPct(value: number | null): string {
	if (value === null || !Number.isFinite(value)) return "—";
	const pct = value * 100;
	const sign = pct > 0 ? "+" : pct < 0 ? "-" : "";
	return `${sign}${Math.abs(pct).toFixed(1)}%`;
}

function pnlClass(value: number | null): string {
	if (value === null) return "text-muted-foreground";
	if (value > 0) return "text-success";
	if (value < 0) return "text-destructive";
	return "text-muted-foreground";
}

function groupLabel(group: WalletExecutionMarketGroup): string {
	return (
		group.eventTitle ??
		prettifyEventSlug(group.eventSlug, group.lines[0]?.marketTitle ?? "") ??
		group.lines[0]?.marketTitle ??
		group.eventSlug ??
		"Market"
	);
}

function prettifyEventSlug(
	slug: string | null | undefined,
	marketTitle: string,
): string | null {
	if (!slug) return null;
	const stripped = slug
		.replace(/-more-markets$/, "")
		.replace(/-\d{4}-\d{2}-\d{2}(?=-|$)/, "")
		.replace(/-\d{4}$/, "");
	if (!stripped) return null;
	const label = stripped
		.split("-")
		.filter(Boolean)
		.map((w) =>
			w.length <= 3 ? w.toUpperCase() : (w[0] ?? "").toUpperCase() + w.slice(1),
		)
		.join(" ");
	if (!label) return null;
	if (marketTitle.toLowerCase().includes(label.toLowerCase())) return null;
	return label;
}

function polymarketEventUrl(eventSlug: string | null): string | null {
	if (!eventSlug) return null;
	return `https://polymarket.com/event/${encodeURIComponent(eventSlug)}`;
}

function polymarketMarketUrl(
	eventSlug: string | null,
	marketSlug: string | null,
): string | null {
	if (eventSlug && marketSlug) {
		return `https://polymarket.com/event/${encodeURIComponent(eventSlug)}/${encodeURIComponent(marketSlug)}`;
	}
	if (marketSlug) {
		return `https://polymarket.com/market/${encodeURIComponent(marketSlug)}`;
	}
	return polymarketEventUrl(eventSlug);
}

function formatLiquidityCompact(value: number | null): string {
	if (value === null || !Number.isFinite(value)) return "—";
	if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}k`;
	return `$${Math.round(value)}`;
}

function stageBadgeSpec(
	stage: MarketSlateRowStage | undefined,
	status: WalletExecutionMarketGroup["status"],
): {
	label: string;
	variant: "success-light" | "warning-light" | "secondary" | "outline";
} {
	if (status === "closed") {
		return { label: "Closed", variant: "secondary" };
	}
	switch (stage) {
		case "quoting":
			return { label: "Quoting", variant: "success-light" };
		case "held":
			return { label: "Held", variant: "success-light" };
		case "closing":
			return { label: "Closing", variant: "warning-light" };
		case "unknown":
			return { label: "—", variant: "outline" };
		case "prepared":
			return { label: "Prepared", variant: "warning-light" };
		case "eligible":
			return { label: "Eligible", variant: "outline" };
		default:
			return { label: "Live", variant: "success-light" };
	}
}

function formatResolvesLabel(
	resolvesAt: string | null | undefined,
	mounted: boolean,
): string {
	if (!resolvesAt) return "—";
	const ms = Date.parse(resolvesAt);
	if (!Number.isFinite(ms)) return "—";
	const date = new Date(ms);
	return mounted
		? date.toLocaleString(undefined, {
				month: "short",
				day: "numeric",
				hour: "numeric",
				minute: "2-digit",
			})
		: `${date.toISOString().slice(0, 10)} ${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;
}

/** bug.5199: live stats with 0 open orders and no reason read `unknown`, never blank. */
export function displayWaitingReason(
	stats: WalletExecutionMakerConditionStats | null | undefined,
): string | null {
	if (!stats) return null;
	if (stats.waitingReason) return stats.waitingReason;
	return stats.openOrdersCount === 0 ? "unknown" : null;
}

function primaryGroupMakerStats(
	group: MarketsTableRowGroup,
): WalletExecutionMakerConditionStats | null {
	if (group.marketLines) {
		for (const market of group.marketLines) {
			if (market.makerStats && displayWaitingReason(market.makerStats))
				return market.makerStats;
		}
		return (
			group.marketLines.find((market) => market.makerStats)?.makerStats ?? null
		);
	}
	for (const line of group.lines) {
		if (line.makerStats && displayWaitingReason(line.makerStats))
			return line.makerStats;
	}
	for (const line of group.lines) {
		if (line.makerStats) return line.makerStats;
	}
	return null;
}

export function hasExpandableMakerStats(
	stats: WalletExecutionMakerConditionStats | null | undefined,
): boolean {
	if (!stats) return false;
	return (
		stats.waitingReason !== null ||
		stats.waitingDetail !== null ||
		stats.restingQuotes.length > 0 ||
		stats.plannedQuotes.length > 0 ||
		stats.fillsCount > 0 ||
		stats.openOrdersCount > 0
	);
}

export function canExpandMarketGroup(group: MarketsTableRowGroup): boolean {
	if (group.marketLines) {
		return (
			group.lines.length > 0 ||
			group.marketLines.length > 1 ||
			group.marketLines.some((market) =>
				hasExpandableMakerStats(market.makerStats),
			)
		);
	}
	return group.lines.length > 0;
}

function closedGroupTimestamp(group: MarketsTableRowGroup): string | null {
	return (
		group.closedAt ??
		group.lines[0]?.closedAt ??
		group.lines[0]?.resolvesAt ??
		null
	);
}

export function makeColumns(options?: {
	showCopyColumns?: boolean | undefined;
	/** Below 640 px: a narrower Market column so Market and P/L fit a phone. */
	narrow?: boolean | undefined;
	selectedConditionId?: string | null | undefined;
	onSelectLine?: ((conditionId: string) => void) | undefined;
}): AnyCol[] {
	const showCopyColumns = options?.showCopyColumns ?? true;
	const narrow = options?.narrow ?? false;
	const selectedConditionId = options?.selectedConditionId ?? null;
	const onSelectLine = options?.onSelectLine;
	return [
		col.display({
			id: "expand",
			header: () => <span className="sr-only">Expand</span>,
			enableSorting: false,
			enableHiding: false,
			size: 32,
			cell: ({ row }) =>
				row.getCanExpand() ? (
					<button
						type="button"
						aria-label={
							row.getIsExpanded() ? "Collapse market" : "Expand market"
						}
						onClick={(event) => {
							event.stopPropagation();
							row.toggleExpanded();
						}}
						className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/40 hover:text-foreground"
					>
						{row.getIsExpanded() ? (
							<ChevronDown className="size-4" aria-hidden="true" />
						) : (
							<ChevronRight className="size-4" aria-hidden="true" />
						)}
					</button>
				) : null,
			meta: {
				headerTitle: "",
				skeleton: <Skeleton className="size-4" />,
				expandedContent: (group: MarketsTableRowGroup) => (
					<MarketGroupExpandedBody
						group={group}
						showCopyColumns={showCopyColumns}
						selectedConditionId={selectedConditionId}
						onSelectLine={onSelectLine}
					/>
				),
			},
		}),
		col.accessor((row) => groupLabel(row), {
			id: "market",
			header: ({ column }) => (
				<DataGridColumnHeader column={column} title="Market" visibility />
			),
			minSize: narrow ? 140 : 220,
			cell: ({ row, table }) => {
				const group = row.original;
				const label = groupLabel(group);
				const meta = table.options.meta as MarketsTableMeta | undefined;
				const rowConditionId =
					group.marketLines?.[0]?.conditionId ??
					group.slate?.conditionId ??
					group.lines[0]?.conditionId ??
					null;
				const validRowCid =
					typeof rowConditionId === "string" &&
					/^0x[0-9a-fA-F]{64}$/.test(rowConditionId)
						? rowConditionId.toLowerCase()
						: null;
				const isFocused =
					validRowCid !== null &&
					typeof meta?.selectedConditionId === "string" &&
					meta.selectedConditionId.toLowerCase() === validRowCid;
				const href =
					polymarketEventUrl(group.eventSlug) ??
					polymarketMarketUrl(
						group.eventSlug,
						group.lines[0]?.marketSlug ?? null,
					);
				const slate = group.slate;
				const isUpcoming =
					slate?.stage === "prepared" || slate?.stage === "eligible";
				const metaParts: string[] = [];
				if (slate?.sport) {
					metaParts.push(
						slate.rank !== null
							? `${slate.sport} · #${slate.rank}`
							: slate.sport,
					);
				} else if (slate?.rank !== null && slate?.rank !== undefined) {
					metaParts.push(`#${slate.rank}`);
				}
				if (
					slate?.score !== null &&
					slate?.score !== undefined &&
					Number.isFinite(slate.score)
				) {
					metaParts.push(`score ${slate.score.toFixed(1)}`);
				}
				if (group.marketCount > 0) {
					metaParts.push(
						`${group.marketCount} line${group.marketCount === 1 ? "" : "s"}`,
					);
				} else if (
					slate &&
					(slate.spreadCents !== null || slate.liquidityUsd !== null)
				) {
					metaParts.push(
						`${slate.spreadCents !== null ? `${slate.spreadCents.toFixed(1)}¢` : "—"} · ${formatLiquidityCompact(slate.liquidityUsd)}`,
					);
				}
				const selectable = Boolean(validRowCid && meta?.onSelectConditionId);
				return (
					<div className="flex flex-col gap-0.5">
						<div className="flex flex-wrap items-center gap-1.5">
							{selectable ? (
								<>
									<button
										type="button"
										aria-pressed={isFocused}
										onClick={(e) => {
											e.stopPropagation();
											meta?.onSelectConditionId?.(validRowCid as string);
										}}
										className={cn(
											"cursor-pointer text-left font-medium text-sm transition-colors hover:text-sky-400 focus:outline-none focus-visible:underline",
											isFocused && "text-sky-400",
										)}
									>
										{isFocused ? (
											<span
												className="mr-1.5 inline-block size-1.5 shrink-0 rounded-full bg-sky-400 align-middle"
												aria-hidden="true"
											/>
										) : null}
										{label}
									</button>
									{href ? (
										<a
											href={href}
											target="_blank"
											rel="noreferrer"
											onClick={(e) => e.stopPropagation()}
											aria-label="Open on Polymarket"
											title="Open on Polymarket"
											className="text-muted-foreground/60 transition-colors hover:text-foreground"
										>
											<ArrowUpRight className="size-3.5" aria-hidden="true" />
										</a>
									) : null}
								</>
							) : href ? (
								<a
									href={href}
									target="_blank"
									rel="noreferrer"
									onClick={(e) => e.stopPropagation()}
									className="font-medium text-sm underline-offset-4 hover:underline"
								>
									{label}
								</a>
							) : (
								<span className="font-medium text-sm">{label}</span>
							)}
							{isUpcoming && slate?.isTargetedTopK !== undefined ? (
								<Badge
									variant={slate.isTargetedTopK ? "secondary" : "outline"}
									size="xs"
									className="font-mono"
								>
									{slate.isTargetedTopK ? "Top K" : "Bench"}
								</Badge>
							) : null}
						</div>
						{metaParts.length > 0 ? (
							<span className="font-mono text-muted-foreground text-xs tabular-nums">
								{metaParts.join(" · ")}
							</span>
						) : null}
					</div>
				);
			},
			meta: {
				headerTitle: "Market",
				skeleton: <Skeleton className="h-3.5 w-40" />,
			},
		}),
		col.accessor((row) => row.slate?.stage ?? row.status, {
			id: "stage",
			header: ({ column }) => (
				<DataGridColumnHeader column={column} title="Stage" visibility />
			),
			size: 110,
			cell: ({ row }) => {
				const spec = stageBadgeSpec(
					row.original.slate?.stage,
					row.original.status,
				);
				const makerStats =
					row.original.status === "live"
						? primaryGroupMakerStats(row.original)
						: null;
				return (
					<div className="flex flex-wrap items-center gap-1">
						<Badge variant={spec.variant} size="xs" className="font-mono">
							{spec.label}
						</Badge>
						{makerStats && displayWaitingReason(makerStats) ? (
							<Badge
								variant={
									makerStats.latestDecisionOutcome === "error"
										? "destructive-light"
										: "outline"
								}
								size="xs"
								className="font-mono text-muted-foreground"
								title={
									makerStats.waitingDetail ??
									displayWaitingReason(makerStats) ??
									undefined
								}
							>
								{displayWaitingReason(makerStats)}
							</Badge>
						) : null}
					</div>
				);
			},
			meta: {
				headerTitle: "Stage",
				skeleton: <Skeleton className="h-4 w-16" />,
			},
		}),
		col.accessor(
			(row) => {
				const ts =
					row.status === "closed"
						? (closedGroupTimestamp(row) ?? row.slate?.startsAt)
						: row.slate?.startsAt;
				if (!ts) return Number.POSITIVE_INFINITY;
				const ms = Date.parse(ts);
				return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
			},
			{
				id: "starts",
				header: ({ column, table }) => {
					const meta = table.options.meta as MarketsTableMeta | undefined;
					const title = meta?.statusFilter === "closed" ? "Closed" : "Starts";
					return (
						<DataGridColumnHeader column={column} title={title} visibility />
					);
				},
				size: 130,
				cell: ({ row, table }) => {
					const meta = table.options.meta as MarketsTableMeta | undefined;
					const isClosed = row.original.status === "closed";
					return (
						<span
							className="whitespace-nowrap font-mono text-muted-foreground text-xs tabular-nums"
							suppressHydrationWarning
						>
							{isClosed
								? formatResolvesLabel(
										closedGroupTimestamp(row.original),
										meta?.mounted ?? false,
									)
								: formatStartsLabel(
										row.original.slate?.startsAt ?? null,
										meta?.nowMs ?? null,
										meta?.mounted ?? false,
									)}
						</span>
					);
				},
				meta: {
					headerTitle: "Starts / Closed",
					skeleton: <Skeleton className="h-3.5 w-20" />,
				},
			},
		),
		col.accessor((row) => summarizeOurPosition(row)?.shares ?? -1, {
			id: "size",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader column={column} title="Size" visibility />,
				),
			size: 85,
			cell: ({ row }) => {
				const shares = summarizeOurPosition(row.original)?.shares ?? null;
				return (
					<div className="whitespace-nowrap text-right font-mono text-xs tabular-nums">
						{formatSharesCell(shares)}
					</div>
				);
			},
			meta: {
				headerTitle: "Size",
				skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
			},
		}),
		col.accessor((row) => summarizeGroupVwap(row) ?? -1, {
			id: "vwap",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader column={column} title="VWAP" visibility />,
				),
			size: 80,
			cell: ({ row }) => {
				const vwap = summarizeGroupVwap(row.original);
				return (
					<div className="whitespace-nowrap text-right font-mono text-xs tabular-nums">
						{formatVwapCents(vwap)}
					</div>
				);
			},
			meta: {
				headerTitle: "VWAP",
				skeleton: <Skeleton className="ms-auto h-3.5 w-12" />,
			},
		}),
		col.accessor(
			(row) =>
				row.status === "closed" && row.ourGrossBuyNotionalUsdc > 0
					? row.ourGrossBuyNotionalUsdc
					: row.ourEntryValueUsdc,
			{
				id: "ourEntry",
				header: ({ column }) =>
					rightHeader(
						<DataGridColumnHeader
							column={column}
							title="Our entry"
							visibility
						/>,
					),
				size: 100,
				cell: (info) => (
					<div
						className="text-right text-sm tabular-nums"
						title="Σ BUY notional from fills (preserved after exit)"
					>
						{formatUsd(info.getValue())}
					</div>
				),
				meta: {
					headerTitle: "Our entry",
					skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
				},
			},
		),
		col.accessor((row) => row.ourValueUsdc, {
			id: "ourValue",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader column={column} title="Our value" visibility />,
				),
			size: 100,
			cell: (info) => (
				<div
					className="text-right text-sm tabular-nums"
					title="Current mark-to-market ($0 once exited)"
				>
					{formatUsd(info.getValue())}
				</div>
			),
			meta: {
				headerTitle: "Our value",
				skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
			},
		}),
		col.accessor((row) => row.targetEntryValueUsdc, {
			id: "targetEntry",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader
						column={column}
						title="Target entry"
						visibility
					/>,
				),
			size: 110,
			cell: (info) => (
				<div
					className="text-right text-muted-foreground text-sm tabular-nums"
					title="Σ BUY notional across all targets"
				>
					{formatUsd(info.getValue())}
				</div>
			),
			meta: {
				headerTitle: "Target entry",
				skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
			},
		}),
		col.accessor((row) => row.targetValueUsdc, {
			id: "targetValue",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader
						column={column}
						title="Target value"
						visibility
					/>,
				),
			size: 110,
			cell: (info) => (
				<div
					className="text-right text-muted-foreground text-sm tabular-nums"
					title="Current target mark-to-market"
				>
					{formatUsd(info.getValue())}
				</div>
			),
			meta: {
				headerTitle: "Target value",
				skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
			},
		}),
		col.accessor((row) => row.status, {
			id: "status",
			header: ({ column }) => (
				<DataGridColumnHeader column={column} title="Status" visibility />
			),
			size: 90,
			cell: (info) => {
				const status = info.getValue();
				return (
					<Badge
						variant={status === "live" ? "success" : "secondary"}
						size="xs"
					>
						{status === "live" ? "Live" : "Closed"}
					</Badge>
				);
			},
			meta: {
				headerTitle: "Status",
				skeleton: <Skeleton className="h-4 w-12" />,
			},
		}),
		col.accessor((row) => row.pnlUsd, {
			id: "pnl",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader column={column} title="P/L" visibility />,
				),
			size: 110,
			cell: ({ row }) => {
				const v = row.original.pnlUsd;
				const { unrealizedPnlUsd, realizedPnlUsd } = row.original;
				const titleParts: string[] = [];
				if (unrealizedPnlUsd != null) {
					titleParts.push(`Unrealized ${formatSignedUsd(unrealizedPnlUsd)}`);
				}
				if (realizedPnlUsd != null) {
					titleParts.push(`Realized ${formatSignedUsd(realizedPnlUsd)}`);
				}
				return (
					<div
						className={cn("text-right text-sm tabular-nums", pnlClass(v))}
						title={titleParts.length > 0 ? titleParts.join(" · ") : undefined}
					>
						{formatSignedUsd(v)}
					</div>
				);
			},
			meta: {
				headerTitle: "P/L",
				skeleton: <Skeleton className="ms-auto h-3.5 w-16" />,
			},
		}),
		col.accessor((row) => groupFillsAndOpen(row).fillsCount ?? -1, {
			id: "fillsOpen",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader
						column={column}
						title="Fills / Open"
						visibility
					/>,
				),
			size: 100,
			cell: ({ row }) => {
				const { fillsCount, openOrdersCount } = groupFillsAndOpen(row.original);
				if (fillsCount === null && openOrdersCount === null) {
					return (
						<div className="text-right font-mono text-muted-foreground text-xs tabular-nums">
							—
						</div>
					);
				}
				return (
					<div className="whitespace-nowrap text-right font-mono text-xs tabular-nums">
						{`${fillsCount ?? "—"} / ${openOrdersCount ?? "—"}`}
					</div>
				);
			},
			meta: {
				headerTitle: "Fills / Open",
				skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
			},
		}),
		col.accessor((row) => groupFillsAndOpen(row).fillsCount ?? -1, {
			id: "trades",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader column={column} title="Trades" visibility />,
				),
			size: 80,
			cell: ({ row }) => {
				const { fillsCount } = groupFillsAndOpen(row.original);
				return (
					<div className="text-right font-mono text-xs tabular-nums">
						{fillsCount === null ? "—" : fillsCount}
					</div>
				);
			},
			meta: {
				headerTitle: "Trades",
				skeleton: <Skeleton className="ms-auto h-3.5 w-12" />,
			},
		}),
		col.accessor((row) => computeGroupLockedPairEdge(row), {
			id: "pairEdge",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader column={column} title="Pair Edge" visibility />,
				),
			size: 95,
			cell: ({ row }) => {
				const edge = computeGroupLockedPairEdge(row.original);
				return (
					<div
						className={cn(
							"text-right font-mono text-xs tabular-nums",
							pnlClass(edge),
						)}
					>
						{formatSignedCents(edge)}
					</div>
				);
			},
			meta: {
				headerTitle: "Pair Edge",
				skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
			},
		}),
		col.accessor((row) => row.hedgeCount, {
			id: "hedges",
			header: ({ column }) =>
				rightHeader(
					<DataGridColumnHeader column={column} title="Hedges" visibility />,
				),
			size: 90,
			cell: (info) => (
				<div className="text-right text-muted-foreground text-sm tabular-nums">
					{info.getValue()}
				</div>
			),
			meta: {
				headerTitle: "Hedges",
				skeleton: <Skeleton className="ms-auto h-3.5 w-12" />,
			},
		}),
	];
}

function MarketGroupExpandedBody({
	group,
	showCopyColumns = true,
	selectedConditionId = null,
	onSelectLine,
}: {
	group: MarketsTableRowGroup;
	showCopyColumns?: boolean | undefined;
	selectedConditionId?: string | null | undefined;
	onSelectLine?: ((conditionId: string) => void) | undefined;
}): ReactElement | null {
	// bug.5209: one block per market of the event row, each with its own
	// stage, Open and waiting cell (MakerLineBreakdown).
	if (group.marketLines) {
		if (!canExpandMarketGroup(group)) return null;
		return (
			<div className="space-y-4 bg-muted/10 px-4 py-3">
				{group.marketLines.map((market) => (
					<MarketLineBlock
						key={market.conditionId}
						conditionId={market.conditionId}
						line={market.line}
						title={marketLineTitle(market)}
						eventSlug={group.eventSlug}
						stage={market.stage}
						showCopyColumns={showCopyColumns}
						makerStats={market.makerStats}
						selectedConditionId={selectedConditionId}
						onSelectLine={onSelectLine}
					/>
				))}
			</div>
		);
	}
	if (group.lines.length === 0) return null;
	return (
		<div className="space-y-4 bg-muted/10 px-4 py-3">
			{group.lines.map((line) => (
				<MarketLineBlock
					key={line.conditionId}
					conditionId={line.conditionId}
					line={line}
					title={line.marketTitle}
					eventSlug={group.eventSlug}
					showCopyColumns={showCopyColumns}
					makerStats={line.makerStats ?? null}
					selectedConditionId={selectedConditionId}
					onSelectLine={onSelectLine}
				/>
			))}
		</div>
	);
}

function marketLineTitle(market: MarketsTableMarketLine): string {
	return market.marketTitle ?? `Market ${market.conditionId.slice(0, 10)}`;
}

function MarketLineBlock({
	conditionId,
	line,
	title,
	eventSlug,
	stage,
	showCopyColumns,
	makerStats,
	selectedConditionId,
	onSelectLine,
}: {
	conditionId: string;
	line: WalletExecutionMarketLine | null;
	title: string;
	eventSlug: string | null;
	stage?: MarketSlateRowStage | undefined;
	showCopyColumns: boolean;
	makerStats: WalletExecutionMakerConditionStats | null;
	selectedConditionId?: string | null | undefined;
	onSelectLine?: ((conditionId: string) => void) | undefined;
}): ReactElement {
	const href = polymarketMarketUrl(eventSlug, line?.marketSlug ?? null);
	const isValidCid = /^0x[0-9a-fA-F]{64}$/.test(conditionId);
	const normalizedCid = isValidCid ? conditionId.toLowerCase() : null;
	const isSelected = Boolean(
		normalizedCid &&
			selectedConditionId &&
			selectedConditionId.toLowerCase() === normalizedCid,
	);
	const selectable = Boolean(normalizedCid && onSelectLine);
	const hasCopyTargets =
		line?.participants.some(
			(participant) => participant.side === "copy_target",
		) ?? false;
	const renderCopyTable = line !== null && showCopyColumns && hasCopyTargets;
	const traderCount = line?.participants.length ?? 0;
	const stageSpec = stage ? stageBadgeSpec(stage, "live") : null;
	return (
		<div
			className={cn(
				"space-y-2 rounded-md border border-transparent p-2 -m-2 transition-colors",
				isSelected && "border-sky-400/40 bg-sky-400/[0.04]",
			)}
		>
			<div className="flex items-center gap-2">
				{selectable ? (
					<>
						<button
							type="button"
							aria-pressed={isSelected}
							onClick={(e) => {
								e.stopPropagation();
								onSelectLine?.(normalizedCid as string);
							}}
							className={cn(
								"min-w-0 cursor-pointer truncate text-left font-medium text-sm transition-colors hover:text-sky-400 focus:outline-none focus-visible:underline",
								isSelected && "text-sky-400",
							)}
						>
							{title}
						</button>
						{href ? (
							<a
								href={href}
								target="_blank"
								rel="noreferrer"
								onClick={(e) => e.stopPropagation()}
								aria-label="Open on Polymarket"
								title="Open on Polymarket"
								className="shrink-0 text-muted-foreground/60 transition-colors hover:text-foreground"
							>
								<ArrowUpRight className="size-3.5" aria-hidden="true" />
							</a>
						) : null}
					</>
				) : href ? (
					<a
						href={href}
						target="_blank"
						rel="noreferrer"
						onClick={(e) => e.stopPropagation()}
						className="min-w-0 truncate font-medium text-sm underline-offset-4 hover:underline"
					>
						{title}
					</a>
				) : (
					<p className="min-w-0 truncate font-medium text-sm">{title}</p>
				)}
				{stageSpec ? (
					<Badge
						variant={stageSpec.variant}
						size="xs"
						className="shrink-0 font-mono"
					>
						{stageSpec.label}
					</Badge>
				) : null}
				{renderCopyTable ? (
					<span className="shrink-0 text-muted-foreground text-xs tabular-nums">
						{traderCount} trader{traderCount === 1 ? "" : "s"}
					</span>
				) : null}
			</div>
			{renderCopyTable && line ? (
				<ParticipantsTable line={line} />
			) : (
				<MakerLineBreakdown line={line ?? undefined} makerStats={makerStats} />
			)}
		</div>
	);
}

type MakerSideRow = {
	key: string;
	outcome: string;
	shares: number | null;
	vwap: number | null;
	costBasisUsdc: number | null;
	currentValueUsdc: number | null;
	pnlUsdc: number | null;
	unrealizedPnlUsdc: number | null;
	restingBid: number | null;
	plannedBid: number | null;
	openOrdersCount: number | null;
};

function indexQuotesByToken(
	quotes: readonly WalletExecutionMakerQuoteLeg[],
): Map<
	string,
	{ quote: WalletExecutionMakerQuoteLeg; openOrdersCount: number }
> {
	const map = new Map<
		string,
		{ quote: WalletExecutionMakerQuoteLeg; openOrdersCount: number }
	>();
	for (const quote of quotes) {
		const existing = map.get(quote.tokenId);
		if (!existing) {
			map.set(quote.tokenId, {
				quote,
				openOrdersCount: quote.openOrdersCount,
			});
		} else {
			const preferNext =
				(quote.side === "BUY" && existing.quote.side !== "BUY") ||
				(quote.side === existing.quote.side &&
					quote.limitPrice > existing.quote.limitPrice);
			map.set(quote.tokenId, {
				quote: preferNext ? quote : existing.quote,
				openOrdersCount: existing.openOrdersCount + quote.openOrdersCount,
			});
		}
	}
	return map;
}

function buildMakerSideRows(
	line: WalletExecutionMarketLine | undefined,
	makerStats: WalletExecutionMakerConditionStats | null,
): { hasOurParticipant: boolean; sideRows: MakerSideRow[] } {
	const ourParticipant = line?.participants.find(
		(participant) => participant.side === "our_wallet",
	);
	const legs = ourParticipant
		? (ourParticipant.legs ??
			[ourParticipant.primary, ourParticipant.hedge].filter(
				(item): item is WalletExecutionMarketLeg => item !== null,
			))
		: [];
	const restingByToken = indexQuotesByToken(makerStats?.restingQuotes ?? []);
	const plannedByToken = indexQuotesByToken(makerStats?.plannedQuotes ?? []);

	const sideRows: MakerSideRow[] = [];
	const seenTokens = new Set<string>();

	for (const leg of legs) {
		seenTokens.add(leg.tokenId);
		const resting = restingByToken.get(leg.tokenId);
		const planned = plannedByToken.get(leg.tokenId);
		sideRows.push({
			key: `side-${sideRows.length}-${leg.outcome}`,
			outcome: leg.outcome,
			shares: leg.shares,
			vwap: leg.vwap,
			costBasisUsdc: leg.costBasisUsdc,
			currentValueUsdc: leg.currentValueUsdc,
			pnlUsdc: leg.pnlUsdc,
			unrealizedPnlUsdc: leg.unrealizedPnlUsdc ?? null,
			restingBid: resting ? resting.quote.limitPrice : null,
			plannedBid: planned ? planned.quote.limitPrice : null,
			openOrdersCount: makerStats ? (resting?.openOrdersCount ?? 0) : null,
		});
	}

	const extraTokenIds = new Set<string>([
		...restingByToken.keys(),
		...plannedByToken.keys(),
	]);
	for (const tokenId of extraTokenIds) {
		if (seenTokens.has(tokenId)) continue;
		seenTokens.add(tokenId);
		const resting = restingByToken.get(tokenId);
		const planned = plannedByToken.get(tokenId);
		const quote = resting?.quote ?? planned?.quote;
		if (!quote) continue;
		sideRows.push({
			key: `side-${sideRows.length}-${quote.outcome ?? quote.side}`,
			outcome: quote.outcome ?? quote.side,
			shares: ourParticipant ? 0 : null,
			vwap: null,
			costBasisUsdc: null,
			currentValueUsdc: null,
			pnlUsdc: null,
			unrealizedPnlUsdc: null,
			restingBid: resting ? resting.quote.limitPrice : null,
			plannedBid: planned ? planned.quote.limitPrice : null,
			openOrdersCount: makerStats ? (resting?.openOrdersCount ?? 0) : null,
		});
	}

	return { hasOurParticipant: Boolean(ourParticipant), sideRows };
}

export function MakerLineBreakdown({
	line,
	makerStats,
}: {
	line?: WalletExecutionMarketLine | undefined;
	makerStats: WalletExecutionMakerConditionStats | null;
}): ReactElement {
	const { hasOurParticipant, sideRows } = buildMakerSideRows(line, makerStats);
	const sideA = sideRows[0];
	const sideB = sideRows[1];
	const sharesA = sideA?.shares ?? null;
	const sharesB = sideB?.shares ?? (hasOurParticipant ? 0 : null);

	const matchedPairsLabel =
		hasOurParticipant && sharesA !== null
			? formatShares(Math.min(sharesA, sharesB ?? 0))
			: "—";
	const netSkewLabel =
		hasOurParticipant && sharesA !== null
			? formatSignedShares(sharesA - (sharesB ?? 0))
			: "—";

	const lockedPairEdge =
		sideA && sideB && sideA.vwap !== null && sideB.vwap !== null
			? 1 - (sideA.vwap + sideB.vwap)
			: null;
	const lockedPairEdgeLabel =
		lockedPairEdge !== null
			? `${formatSignedCents(lockedPairEdge)} (${formatSignedPct(lockedPairEdge)})`
			: "—";

	// Only compute Quoted Pair Spread when BOTH sides have active resting bids.
	const bidA = sideA?.restingBid ?? null;
	const bidB = sideB?.restingBid ?? null;
	const quotedPairSpread =
		bidA !== null && bidB !== null ? 1 - (bidA + bidB) : null;

	const fillsOpenLabel = makerStats
		? `${makerStats.fillsCount} / ${makerStats.openOrdersCount}`
		: "—";
	const waitingLabel =
		makerStats?.waitingDetail ?? displayWaitingReason(makerStats) ?? "—";

	return (
		<div className="space-y-2">
			{sideRows.length > 0 ? (
				<div className="overflow-hidden rounded-md border bg-background">
					<Table className="text-xs">
						<TableHeader>
							<TableRow className="bg-muted/40">
								<TableHead className="h-7 px-2">Outcome</TableHead>
								<TableHead className="h-7 px-2 text-right">Shares</TableHead>
								<TableHead className="h-7 px-2 text-right">VWAP</TableHead>
								<TableHead className="h-7 px-2 text-right">Entry</TableHead>
								<TableHead className="h-7 px-2 text-right">Value</TableHead>
								<TableHead className="h-7 px-2 text-right">P/L</TableHead>
								<TableHead className="h-7 px-2 text-right">
									Active Bid
								</TableHead>
								<TableHead className="h-7 px-2 text-right">
									Open Orders
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{sideRows.map((side) => {
								const effectivePnl = side.pnlUsdc ?? side.unrealizedPnlUsdc;
								const isUnrealizedOnly =
									side.pnlUsdc === null && side.unrealizedPnlUsdc !== null;
								return (
									<TableRow key={side.key}>
										<TableCell className="px-2 py-1.5 font-medium">
											{side.outcome}
										</TableCell>
										<TableCell className="px-2 py-1.5 text-right font-mono tabular-nums">
											{side.shares !== null ? formatShares(side.shares) : "—"}
										</TableCell>
										<TableCell className="px-2 py-1.5 text-right font-mono tabular-nums">
											{formatVwapCents(side.vwap)}
										</TableCell>
										<TableCell className="px-2 py-1.5 text-right tabular-nums">
											{formatUsd(side.costBasisUsdc)}
										</TableCell>
										<TableCell className="px-2 py-1.5 text-right tabular-nums">
											{formatUsd(side.currentValueUsdc)}
										</TableCell>
										<TableCell
											className={cn(
												"px-2 py-1.5 text-right tabular-nums",
												pnlClass(effectivePnl),
											)}
										>
											{isUnrealizedOnly ? (
												<span className="block text-[10px] text-muted-foreground">
													Unrealized
												</span>
											) : null}
											{formatSignedUsd(effectivePnl)}
										</TableCell>
										<TableCell
											className="px-2 py-1.5 text-right font-mono tabular-nums"
											title={
												side.restingBid === null && side.plannedBid !== null
													? `Planned bid: ${formatVwapCents(side.plannedBid)}`
													: undefined
											}
										>
											{side.restingBid !== null
												? formatVwapCents(side.restingBid)
												: "—"}
										</TableCell>
										<TableCell className="px-2 py-1.5 text-right font-mono tabular-nums">
											{side.openOrdersCount !== null
												? side.openOrdersCount
												: "—"}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				</div>
			) : (
				<p className="text-muted-foreground text-xs">
					No legs or resting quotes recorded yet.
				</p>
			)}

			<div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-md border bg-background/60 px-3 py-2 text-xs">
				<div className="flex items-center gap-1.5">
					<span className="text-muted-foreground">Matched Pairs</span>
					<span className="font-mono font-medium tabular-nums">
						{matchedPairsLabel}
					</span>
				</div>
				<div className="flex items-center gap-1.5">
					<span className="text-muted-foreground">Net Skew</span>
					<span className="font-mono font-medium tabular-nums">
						{netSkewLabel}
					</span>
				</div>
				<div className="flex items-center gap-1.5">
					<span className="text-muted-foreground">Locked Pair Edge</span>
					<span
						className={cn(
							"font-mono font-medium tabular-nums",
							pnlClass(lockedPairEdge),
						)}
					>
						{lockedPairEdgeLabel}
					</span>
				</div>
				<div className="flex items-center gap-1.5">
					<span className="text-muted-foreground">Quoted Pair Spread</span>
					<span
						className={cn(
							"font-mono font-medium tabular-nums",
							pnlClass(quotedPairSpread),
						)}
					>
						{formatSignedCents(quotedPairSpread)}
					</span>
				</div>
				<div className="flex items-center gap-1.5">
					<span className="text-muted-foreground">Fills / Open</span>
					<span className="font-mono font-medium tabular-nums">
						{fillsOpenLabel}
					</span>
				</div>
				<div className="flex items-center gap-1.5">
					<span className="text-muted-foreground">Waiting / Refusal</span>
					<span className="font-mono text-muted-foreground">
						{waitingLabel}
					</span>
				</div>
			</div>
		</div>
	);
}

function ParticipantsTable({
	line,
}: {
	line: WalletExecutionMarketLine;
}): ReactElement {
	return (
		<div className="overflow-hidden rounded-md border bg-background">
			<Table className="text-xs">
				<TableHeader>
					<TableRow className="bg-muted/40">
						<TableHead className="h-8 px-2 align-middle" rowSpan={2}>
							Trader
						</TableHead>
						<TableHead
							className={GROUP_HEAD_BASE}
							colSpan={3}
							aria-label="Primary leg"
						>
							Primary
						</TableHead>
						<TableHead
							className={GROUP_HEAD_BASE}
							colSpan={3}
							aria-label="Hedge leg"
						>
							Hedge
						</TableHead>
						<TableHead
							className={GROUP_HEAD_BASE}
							colSpan={2}
							aria-label="Net across legs"
						>
							Net
						</TableHead>
					</TableRow>
					<TableRow className="bg-muted/40">
						<TableHead className={SUB_HEAD_GROUP_LEAD}>Value</TableHead>
						<TableHead className={SUB_HEAD_BASE}>VWAP</TableHead>
						<TableHead className={SUB_HEAD_BASE}>P/L</TableHead>
						<TableHead className={SUB_HEAD_GROUP_LEAD}>Value</TableHead>
						<TableHead className={SUB_HEAD_BASE}>VWAP</TableHead>
						<TableHead className={SUB_HEAD_BASE}>P/L</TableHead>
						<TableHead className={SUB_HEAD_GROUP_LEAD}>Value</TableHead>
						<TableHead className={SUB_HEAD_BASE}>P/L</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{line.participants.map((participant) => (
						<ParticipantRow
							key={`${participant.walletAddress}:${participant.conditionId}`}
							participant={participant}
							comparisons={line.tokenComparisons?.filter(
								(c) => c.targetWallet === participant.walletAddress,
							)}
						/>
					))}
				</TableBody>
			</Table>
		</div>
	);
}

export function ParticipantRow({
	participant,
	comparisons,
}: {
	participant: WalletExecutionMarketParticipantRow;
	comparisons?: WalletExecutionMarketGroup["lines"][number]["tokenComparisons"];
}): ReactElement {
	return (
		<TableRow>
			<TableCell className="py-1.5 align-top">
				<div className="flex flex-col gap-0.5">
					<span className="font-medium text-sm">
						{participant.side === "our_wallet"
							? "Our wallet"
							: participant.label}
					</span>
					{comparisons?.map((c) => (
						<span className="text-muted-foreground text-xs" key={c.ourTokenId}>
							{c.relation === "same"
								? "Same token"
								: c.relation === "opposite"
									? "Opposite token"
									: "Comparison unavailable"}
							{" · "}
							{c.ourTokenId.slice(0, 10)}…
						</span>
					))}
					{comparisons
						?.filter(
							(c) => c.relation === "same" && c.oppositeTargetTokenIds?.length,
						)
						.map((c) => (
							<span
								className="text-muted-foreground text-xs"
								key={`opposite:${c.ourTokenId}`}
							>
								Opposite token{" · "}
								{c.oppositeTargetTokenIds?.join(", ")}
							</span>
						))}
					{(participant.legs ?? [participant.primary, participant.hedge])
						.filter((leg): leg is WalletExecutionMarketLeg => leg !== null)
						.map((leg) => (
							<span className="text-muted-foreground text-xs" key={leg.tokenId}>
								{leg.tokenId === participant.primary?.tokenId
									? "Primary"
									: leg.tokenId === participant.hedge?.tokenId
										? "Hedge"
										: "Additional"}
								{" · "}
								{leg.outcome}
								{" · "}
								{leg.tokenId}
								{" · "}
								{formatShares(leg.shares)} sh{" · "}
								{formatUsd(leg.currentValueUsdc)}
							</span>
						))}
				</div>
			</TableCell>
			<LegTriple leg={participant.primary} />
			<LegTriple leg={participant.hedge} />
			<NetPair net={participant.net} />
		</TableRow>
	);
}

function LegTriple({
	leg,
}: {
	leg: WalletExecutionMarketLeg | null;
}): ReactElement {
	if (leg === null) {
		return (
			<>
				<TableCell className="border-l py-1.5 text-right text-muted-foreground tabular-nums">
					—
				</TableCell>
				<TableCell className="py-1.5 text-right text-muted-foreground tabular-nums">
					—
				</TableCell>
				<TableCell className="py-1.5 text-right text-muted-foreground tabular-nums">
					—
				</TableCell>
			</>
		);
	}
	return (
		<>
			<TableCell className="border-l py-1.5 text-right tabular-nums">
				<span className="block text-muted-foreground text-xs">
					{leg.outcome}
				</span>
				{formatUsd(leg.currentValueUsdc)}
			</TableCell>
			<TableCell className="py-1.5 text-right text-muted-foreground tabular-nums">
				{formatPrice(leg.vwap)}
			</TableCell>
			<TableCell
				className={cn("py-1.5 text-right tabular-nums", pnlClass(leg.pnlUsdc))}
			>
				{leg.pnlUsdc !== null ? (
					formatSignedUsd(leg.pnlUsdc)
				) : leg.unrealizedPnlUsdc != null ? (
					<>
						<span className="block text-muted-foreground text-xs">
							Unrealized
						</span>
						{formatSignedUsd(leg.unrealizedPnlUsdc)}
					</>
				) : (
					"—"
				)}
			</TableCell>
		</>
	);
}

function NetPair({
	net,
}: {
	net: WalletExecutionMarketParticipantRow["net"];
}): ReactElement {
	return (
		<>
			<TableCell className="border-l py-1.5 text-right font-medium tabular-nums">
				{formatUsd(net.currentValueUsdc)}
			</TableCell>
			<TableCell
				className={cn(
					"py-1.5 text-right font-medium tabular-nums",
					pnlClass(net.pnlUsdc),
				)}
			>
				{formatSignedUsd(net.pnlUsdc)}
			</TableCell>
		</>
	);
}
