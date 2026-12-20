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

import {
  canExpandMarketGroup,
  type MarketsTableMeta,
  makeColumns,
} from "./columns";
import type { MarketsTableRowGroup } from "./mergeSlate";

export type StatusFilter = "live" | "closed";

export type MarketsTableProps = {
  groups?: readonly MarketsTableRowGroup[] | undefined;
  isLoading?: boolean | undefined;
  showCopyColumns?: boolean | undefined;
  showSlateColumns?: boolean | undefined;
  statusFilter?: StatusFilter | undefined;
  emptyMessage?: string | undefined;
};

function defaultVisibility(
  showCopyColumns: boolean,
  showSlateColumns: boolean,
  statusFilter: StatusFilter
): VisibilityState {
  const isClosed = statusFilter === "closed";
  return {
    expand: true,
    market: true,
    stage: showSlateColumns,
    starts: showSlateColumns || isClosed,
    size: showCopyColumns && showSlateColumns,
    vwap: showCopyColumns && showSlateColumns,
    ourEntry: true,
    ourValue: true,
    fillsOpen: !showCopyColumns && !isClosed,
    trades: !showCopyColumns && isClosed,
    pairEdge: !showCopyColumns && isClosed,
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
  showSlateColumns = false,
  statusFilter = "live",
  emptyMessage,
}: MarketsTableProps): ReactElement {
  const data = useMemo(
    () => (groups ? groups.filter((g) => g.status === statusFilter) : []),
    [groups, statusFilter]
  );

  const columns = useMemo(
    () => makeColumns({ showCopyColumns }),
    [showCopyColumns]
  );
  const [mounted, setMounted] = useState(false);
  const [nowMs, setNowMs] = useState<number | null>(null);

  useEffect(() => {
    setMounted(true);
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  // MOBILE_FIRST (poly-frontend-expert): below 640 px only Market and P/L
  // stay visible. Hidden columns remain in the header's visibility menu.
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 639px)");
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  const [columnVisibility, setColumnVisibility] =
    useState<VisibilityState>(() =>
      defaultVisibility(showCopyColumns, showSlateColumns, statusFilter)
    );

  useEffect(() => {
    const isClosed = statusFilter === "closed";
    if (narrow) {
      setColumnVisibility((prev) => ({
        ...prev,
        stage: false,
        starts: false,
        size: false,
        vwap: false,
        ourEntry: false,
        ourValue: false,
        targetEntry: false,
        targetValue: false,
        fillsOpen: false,
        trades: false,
        pairEdge: false,
        hedges: false,
      }));
      return;
    }
    setColumnVisibility((prev) => ({
      ...prev,
      ourEntry: true,
      ourValue: true,
      stage: showSlateColumns,
      starts: showSlateColumns || isClosed,
      size: showCopyColumns && showSlateColumns,
      vwap: showCopyColumns && showSlateColumns,
      fillsOpen: !showCopyColumns && !isClosed,
      trades: !showCopyColumns && isClosed,
      pairEdge: !showCopyColumns && isClosed,
      targetEntry: showCopyColumns,
      targetValue: showCopyColumns,
      hedges: showCopyColumns,
    }));
  }, [narrow, showCopyColumns, showSlateColumns, statusFilter]);
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: PAGE_SIZE,
  });
  const firstExpandableKey = useMemo(
    () => data.find((group) => canExpandMarketGroup(group))?.groupKey ?? null,
    [data]
  );
  const [expanded, setExpanded] = useState<ExpandedState>(() =>
    firstExpandableKey ? { [firstExpandableKey]: true } : {}
  );

  // Keep the first expandable row expanded on first mount when position data arrives.
  useEffect(() => {
    setExpanded((current) => {
      if (!firstExpandableKey) return current;
      if (Object.keys(current).length > 0) return current;
      return { [firstExpandableKey]: true };
    });
  }, [firstExpandableKey]);

  useEffect(() => {
    setPagination((prev) => {
      const pageCount = Math.max(1, Math.ceil(data.length / prev.pageSize));
      if (prev.pageIndex < pageCount) return prev;
      return { ...prev, pageIndex: pageCount - 1 };
    });
  }, [data.length]);

  const tableMeta = useMemo<MarketsTableMeta>(
    () => ({ nowMs, mounted, statusFilter, showCopyColumns }),
    [nowMs, mounted, statusFilter, showCopyColumns]
  );

  const table = useReactTable({
    data,
    columns,
    meta: tableMeta,
    getRowId: (row) => row.groupKey,
    getRowCanExpand: (row) => canExpandMarketGroup(row.original),
    getIsRowExpanded: (row) =>
      canExpandMarketGroup(row.original) &&
      (expanded === true || Boolean(expanded[row.id])),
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
        emptyMessage={
          emptyMessage ??
          (statusFilter === "closed"
            ? "No closed markets in this window."
            : "No live markets.")
        }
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
