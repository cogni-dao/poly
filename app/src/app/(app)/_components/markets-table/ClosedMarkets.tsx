// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/_components/markets-table/ClosedMarkets`
 * Purpose: The dashboard Markets table, Closed view: every finished market of the interval
 *   from the saved market-delta rows (`poly.account.market-deltas.v1`), keyset-paged, sorted
 *   by |gap| with the sort in the URL. The |Δ| histogram is one card above the Positions and Markets
 *   tabs (`MarketDeltaHistogram`), so it shows in every view.
 * Scope: Client component. It renders what the capability returned; it computes no return,
 *   gap, median or bin. The list is the rows, never the 30-position closed preview.
 * Invariants:
 *   - SAVED_ROWS_ONLY: the only inputs are the aggregate and a page of saved rows.
 *   - ABS_GAP_IS_THE_MEASURE: the default and the explicit sort is by |gap|; no cell is
 *     coloured, filtered or ranked by the sign of the gap. The signed gap shows once, as
 *     plain text, in the drill-down.
 *   - TITLE_GAP_AND_ONE_VALUE: a row shows the title, |gap| and at most one more value.
 *   - ONE_LEVEL_DRILL_DOWN: cost, P&L, fees and return per side, and the signed gap.
 *   - UNKNOWN_IS_UNAVAILABLE: a market we did not enter shows "—", never 0.
 *   - SORT_IN_URL: `?market_sort=abs_gap|finished_at`, read on mount and written with
 *     `history.replaceState` (no navigation, the hash stays).
 * Side-effects: IO (React Query), `history.replaceState`.
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, work/items/task.1791071021
 * @public
 */

"use client";

import type {
	PolyMarketDeltaRow,
	PolyMarketDeltasSort,
	PolyWalletOverviewInterval,
} from "@cogni/poly-node-contracts";
import { ChevronDown, ChevronRight } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useState } from "react";

import { Button, ToggleGroup, ToggleGroupItem } from "@/components";
// eslint-disable-next-line no-restricted-imports -- pre-existing vendor import in app/, predates the kit-wrapper rule; tracked as follow-up
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/vendor/shadcn/table";
import { StaleRefetchNotice } from "../../dashboard/_components/StaleRefetchNotice";
import { useMarketDeltas } from "../../dashboard/_hooks/useMarketDeltas";
import { formatPct } from "./DeltaDistribution";
import { formatMarketUsd } from "./format";

const SORT_PARAM = "market_sort";

export function parseMarketSort(value: string | null): PolyMarketDeltasSort {
	return value === "finished_at" ? "finished_at" : "abs_gap";
}

/** `?market_sort=` is the sort; the default is |gap|. Written without navigating. */
export function useMarketSortParam(): readonly [
	PolyMarketDeltasSort,
	(next: PolyMarketDeltasSort) => void,
] {
	const [sort, setSortState] = useState<PolyMarketDeltasSort>("abs_gap");
	useEffect(() => {
		setSortState(
			parseMarketSort(
				new URLSearchParams(window.location.search).get(SORT_PARAM),
			),
		);
	}, []);
	const setSort = useCallback((next: PolyMarketDeltasSort) => {
		setSortState(next);
		const url = new URL(window.location.href);
		url.searchParams.set(SORT_PARAM, next);
		window.history.replaceState(window.history.state, "", url);
	}, []);
	return [sort, setSort] as const;
}

/** Slugs like `nba-min-sas-2026-12-03` should never reach the user untouched when no title was saved. */
function rowLabel(row: PolyMarketDeltaRow): string {
	return row.title ?? row.market;
}

function formatFinished(iso: string): string {
	return new Date(iso).toLocaleDateString(undefined, {
		month: "short",
		day: "numeric",
	});
}

function formatReturn(value: number | null): string {
	return value === null ? "—" : `${value.toFixed(2)}%`;
}

function DrillDown({ row }: { row: PolyMarketDeltaRow }): ReactElement {
	return (
		<div className="space-y-2 px-4 py-3 text-xs">
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead className="h-7" />
						<TableHead className="h-7 text-right">Legs</TableHead>
						<TableHead className="h-7 text-right">Cost</TableHead>
						<TableHead className="h-7 text-right">P&amp;L</TableHead>
						<TableHead className="h-7 text-right">Fees</TableHead>
						<TableHead className="h-7 text-right">Return</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{(
						[
							["Ours", row.ours],
							["Target", row.target],
						] as const
					).map(([label, side]) => (
						<TableRow key={label}>
							<TableCell className="py-1.5 font-medium">{label}</TableCell>
							<TableCell className="py-1.5 text-right tabular-nums">
								{side.legs}
							</TableCell>
							<TableCell className="py-1.5 text-right tabular-nums">
								{formatMarketUsd(side.cost_usdc)}
							</TableCell>
							<TableCell className="py-1.5 text-right tabular-nums">
								{formatMarketUsd(side.pnl_usdc)}
							</TableCell>
							<TableCell className="py-1.5 text-right tabular-nums">
								{formatMarketUsd(side.fees_usdc)}
							</TableCell>
							<TableCell className="py-1.5 text-right tabular-nums">
								{formatReturn(side.return_pct)}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			<p className="text-muted-foreground">
				{row.entered
					? `Signed gap (target − ours): ${row.signed_gap_pct?.toFixed(2)} pp. Diagnosis only; the measure is |gap|.`
					: "We did not enter this market, so it has no gap. It counts as a miss in the share of finished markets."}
			</p>
		</div>
	);
}

export type ClosedMarketsProps = {
	interval: PolyWalletOverviewInterval;
};

export function ClosedMarkets({ interval }: ClosedMarketsProps): ReactElement {
	const [sort, setSort] = useMarketSortParam();
	const { aggregate, rows } = useMarketDeltas(interval, sort);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const markets = rows.data?.pages.flatMap((page) => page.markets) ?? [];
	const eligible = aggregate.data?.aggregate?.eligible_markets;
	const hasRowsData = rows.data !== undefined;
	const showBlockingError = !rows.isLoading && !hasRowsData;
	const showRefetchNotice = hasRowsData && (rows.isError || aggregate.isError);

	const toggle = (key: string) =>
		setOpen((current) => {
			const next = new Set(current);
			if (!next.delete(key)) next.add(key);
			return next;
		});

	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="font-mono text-muted-foreground text-xs tabular-nums">
					{eligible === undefined ? "Closed" : `${eligible} finished markets`}
				</span>
				<ToggleGroup
					type="single"
					size="sm"
					variant="outline"
					value={sort}
					onValueChange={(value) => {
						if (value === "abs_gap" || value === "finished_at") setSort(value);
					}}
					aria-label="Sort finished markets"
				>
					<ToggleGroupItem value="abs_gap" className="text-xs">
						Largest |Δ|
					</ToggleGroupItem>
					<ToggleGroupItem value="finished_at" className="text-xs">
						Newest
					</ToggleGroupItem>
				</ToggleGroup>
			</div>
			{showBlockingError ? (
				<p
					className="py-6 text-center text-muted-foreground text-sm"
					role="status"
				>
					Failed to load finished markets. Try again shortly.
				</p>
			) : (
				<>
					{showRefetchNotice ? <StaleRefetchNotice /> : null}
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead className="w-8" />
								<TableHead>Market</TableHead>
								<TableHead className="text-right">|Δ|</TableHead>
								<TableHead className="text-right">Finished</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{rows.isLoading ? (
								<TableRow>
									<TableCell
										colSpan={4}
										className="py-6 text-center text-muted-foreground text-sm"
									>
										Loading finished markets…
									</TableCell>
								</TableRow>
							) : markets.length === 0 ? (
								<TableRow>
									<TableCell
										colSpan={4}
										className="py-6 text-center text-muted-foreground text-sm"
									>
										No finished markets in this window.
									</TableCell>
								</TableRow>
							) : (
								markets.flatMap((row) => {
									const key = `${row.target_wallet}|${row.market}|${row.our_wallet}`;
									const expanded = open.has(key);
									return [
										<TableRow key={key}>
											<TableCell className="py-1.5">
												<button
													type="button"
													aria-label={
														expanded ? "Collapse market" : "Expand market"
													}
													aria-expanded={expanded}
													onClick={() => toggle(key)}
													className="text-muted-foreground"
												>
													{expanded ? (
														<ChevronDown
															className="size-4"
															aria-hidden="true"
														/>
													) : (
														<ChevronRight
															className="size-4"
															aria-hidden="true"
														/>
													)}
												</button>
											</TableCell>
											<TableCell className="max-w-[28rem] truncate py-1.5 text-sm">
												{rowLabel(row)}
											</TableCell>
											<TableCell className="py-1.5 text-right text-sm tabular-nums">
												{formatPct(row.abs_gap_pct)}
											</TableCell>
											<TableCell className="py-1.5 text-right text-muted-foreground text-xs tabular-nums">
												{formatFinished(row.finished_at)}
											</TableCell>
										</TableRow>,
										...(expanded
											? [
													<TableRow key={`${key}:drill`}>
														<TableCell colSpan={4} className="bg-muted/30 p-0">
															<DrillDown row={row} />
														</TableCell>
													</TableRow>,
												]
											: []),
									];
								})
							)}
						</TableBody>
					</Table>
				</>
			)}
			{rows.hasNextPage ? (
				<div className="flex justify-center">
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={rows.isFetchingNextPage}
						onClick={() => {
							void rows.fetchNextPage();
						}}
					>
						{rows.isFetchingNextPage ? "Loading…" : "Load more"}
					</Button>
				</div>
			) : null}
		</div>
	);
}
