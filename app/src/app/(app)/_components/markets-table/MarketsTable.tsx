// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/_components/markets-table/MarketsTable`
 * Purpose: THE single markets-aggregation table organism for the dashboard Live view: our
 *   live market groups next to the copy targets' current legs. Closed markets are a different
 *   read: the saved market-delta rows in `ClosedMarkets` (story.5031).
 * Scope: Client component. Thin wrapper over the vendored `reui` DataGrid kit;
 *   inline expansion is wired through TanStack `getExpandedRowModel` and the
 *   reui `meta.expandedContent` slot.
 * Invariants:
 *   - HEADER_OWNS_CONTROLS: sort + hide live on column-header dropdown.
 *   - SINGLE_TABLE_EXPANSION: expanded children render inside one rendered row
 *     of the same table (colspan body), not a sibling card or sheet.
 *   - PIVOTED_PARTICIPANT_ROW: relies on the server-side participant pivot in
 *     `market-exposure-service.ts`; the client never reshapes legs.
 *   - NO_LIVE_GAP: this view shows current positions and marks. It has no gap column, no
 *     gap-sign filter and no gap-sign colour; the copy gap is a saved row of a finished market.
 *   - DEFAULT_EXPAND_FIRST: the first group is expanded on mount.
 * Side-effects: none
 * @public
 */

"use client";

import type { WalletExecutionMarketGroup } from "@cogni/poly-node-contracts";
import {
  type ExpandedState,
  getCoreRowModel,
  getExpandedRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  type PaginationState,
  useReactTable,
  type VisibilityState,
} from "@tanstack/react-table";
import type { ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";

import {
  DataGrid,
  DataGridContainer,
} from "@/components/reui/data-grid/data-grid";
import { DataGridPagination } from "@/components/reui/data-grid/data-grid-pagination";
import { DataGridTable } from "@/components/reui/data-grid/data-grid-table";

import { makeColumns } from "./columns";

export type StatusFilter = "live" | "closed";

export type MarketsTableProps = {
  groups?: readonly WalletExecutionMarketGroup[] | undefined;
  isLoading?: boolean | undefined;
  showCopyColumns?: boolean | undefined;
};

function defaultVisibility(showCopyColumns: boolean): VisibilityState {
  return {
    expand: true,
    market: true,
    ourEntry: true,
    ourValue: true,
    targetEntry: showCopyColumns,
    targetValue: showCopyColumns,
    // Status owned by the toolbar segmented control; redundant in every row.
    // Still toggleable via column-visibility menu.
    status: false,
    pnl: true,
    hedges: showCopyColumns,
  };
}
const PAGE_SIZE = 25;
const PAGE_SIZE_OPTIONS = [25, 50, 100] as const;

export function MarketsTable({
  groups,
  isLoading = false,
  showCopyColumns = true,
}: MarketsTableProps): ReactElement {
  const data = useMemo(
    () => (groups ? groups.filter((g) => g.status === "live") : []),
    [groups]
  );

  const columns = useMemo(() => makeColumns(), []);

  const [columnVisibility, setColumnVisibility] =
    useState<VisibilityState>(() => defaultVisibility(showCopyColumns));

  useEffect(() => {
    setColumnVisibility((prev) => ({
      ...prev,
      targetEntry: showCopyColumns,
      targetValue: showCopyColumns,
      hedges: showCopyColumns,
    }));
  }, [showCopyColumns]);
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: PAGE_SIZE,
  });
  const [expanded, setExpanded] = useState<ExpandedState>(() =>
    data.length > 0 ? { 0: true } : {}
  );

  // Keep the first row expanded on first mount when data first arrives.
  useEffect(() => {
    setExpanded((current) => {
      if (data.length === 0) return current;
      if (Object.keys(current).length > 0) return current;
      return { 0: true };
    });
  }, [data.length]);

  useEffect(() => {
    setPagination((prev) => {
      const pageCount = Math.max(1, Math.ceil(data.length / prev.pageSize));
      if (prev.pageIndex < pageCount) return prev;
      return { ...prev, pageIndex: pageCount - 1 };
    });
  }, [data.length]);

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getExpandedRowModel: getExpandedRowModel(),
    state: { columnVisibility, pagination, expanded },
    onColumnVisibilityChange: setColumnVisibility,
    onPaginationChange: setPagination,
    onExpandedChange: setExpanded,
  });

  return (
    <div className="flex flex-col gap-2">
      <DataGrid
        table={table}
        recordCount={data.length}
        isLoading={isLoading}
        loadingMode="skeleton"
        tableLayout={{
          headerSticky: true,
          headerBackground: true,
          rowBorder: true,
          dense: true,
          columnsVisibility: true,
        }}
        emptyMessage="No live markets."
      >
        <DataGridContainer className="overflow-x-auto">
          <DataGridTable />
        </DataGridContainer>
        {data.length >= PAGE_SIZE ? (
          <DataGridPagination sizes={[...PAGE_SIZE_OPTIONS]} />
        ) : null}
      </DataGrid>
    </div>
  );
}
