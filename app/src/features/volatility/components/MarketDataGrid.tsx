// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/MarketDataGrid`
 * Purpose: Unified dark-terminal DataGrid wrapper over Tier-2 `reui` `DataGrid`,
 *   shared by `/dashboard` (`MarketsTable`) and `/volatility` scanner so there
 *   is ONE market-table shell with consistent spacing, sticky dark header,
 *   hover/selected highlight, skeleton loading, and optional pagination.
 * Scope: Generic presentational client component. Leaves Tier-2
 *   `components/reui/data-grid/**` completely untouched.
 * Links: https://poly.cognidao.org/knowledge/dashboard-market-trace-design,
 *   https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071385
 * @public
 */

"use client";

import type { Table } from "@tanstack/react-table";
import type { ReactElement, ReactNode } from "react";
import {
	DataGrid,
	DataGridContainer,
} from "@/components/reui/data-grid/data-grid";
import { DataGridPagination } from "@/components/reui/data-grid/data-grid-pagination";
import { DataGridTable } from "@/components/reui/data-grid/data-grid-table";
import { cn } from "@/shared/util/cn";

export interface MarketDataGridProps<TData extends object> {
	readonly table: Table<TData>;
	readonly recordCount: number;
	readonly isLoading?: boolean | undefined;
	readonly emptyMessage?: ReactNode | string | undefined;
	readonly onRowClick?: ((row: TData) => void) | undefined;
	readonly header?: ReactNode;
	readonly showPagination?: boolean | undefined;
	readonly paginationSizes?: readonly number[] | undefined;
	readonly dense?: boolean | undefined;
	readonly columnsVisibility?: boolean | undefined;
	readonly className?: string | undefined;
}

export function MarketDataGrid<TData extends object>({
	table,
	recordCount,
	isLoading = false,
	emptyMessage = "No markets.",
	onRowClick,
	header,
	showPagination = false,
	paginationSizes,
	dense = true,
	columnsVisibility = false,
	className,
}: MarketDataGridProps<TData>): ReactElement {
	return (
		<div className={cn("flex flex-col gap-2", className)}>
			<DataGrid<TData>
				table={table}
				recordCount={recordCount}
				isLoading={isLoading}
				loadingMode="skeleton"
				{...(onRowClick ? { onRowClick } : {})}
				tableLayout={{
					headerSticky: true,
					headerBackground: false,
					headerBorder: true,
					rowBorder: true,
					dense,
					columnsVisibility,
				}}
				tableClassNames={{
					base: "text-slate-100",
					headerRow:
						"bg-white/[0.025] border-white/[0.08] [&>th]:border-white/[0.08] text-slate-400",
					headerSticky: "sticky top-0 z-15 bg-[#0b0e14]/95 backdrop-blur-xs",
					bodyRow:
						"border-white/[0.05] [&:not(:last-child)>td]:border-white/[0.05] hover:bg-white/[0.04] data-[state=selected]:bg-sky-500/10 data-[state=selected]:hover:bg-sky-500/15 transition-colors",
				}}
				emptyMessage={emptyMessage}
			>
				<DataGridContainer className="dark overflow-x-auto rounded-2xl border border-white/[0.08] bg-[#0b0e14] text-slate-100">
					{header ? (
						<div className="border-white/[0.06] border-b px-4 py-2.5">
							{header}
						</div>
					) : null}
					<DataGridTable />
				</DataGridContainer>
				{showPagination && paginationSizes && paginationSizes.length > 0 ? (
					<DataGridPagination sizes={[...paginationSizes]} />
				) : null}
			</DataGrid>
		</div>
	);
}
