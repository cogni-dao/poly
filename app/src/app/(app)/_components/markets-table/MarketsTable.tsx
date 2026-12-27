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
  type Updater,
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
  selectedConditionId?: string | null | undefined;
  onSelectConditionId?: ((conditionId: string) => void) | undefined;
  onSelectLine?: ((conditionId: string) => void) | undefined;
};

const NARROW_QUERY = "(max-width: 639px)";

function primaryConditionIdForRow(group: MarketsTableRowGroup): string | null {
  const candidate =
    group.marketLines?.[0]?.conditionId ??
    group.slate?.conditionId ??
    group.lines[0]?.conditionId ??
    null;
  return typeof candidate === "string" && /^0x[0-9a-fA-F]{64}$/.test(candidate)
    ? candidate.toLowerCase()
    : null;
}

/** True below 640 px. The table mounts client-side, so this is safe at render. */
function isNarrowViewport(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(NARROW_QUERY).matches
  );
}

function defaultVisibility(
  showCopyColumns: boolean,
  showSlateColumns: boolean,
  statusFilter: StatusFilter,
  narrow: boolean
): VisibilityState {
  const isClosed = statusFilter === "closed";
  // MOBILE_FIRST (poly-frontend-expert): below 640 px only Market and P/L show;
  // the rest stay one tap away in the column menu.
  if (narrow) {
    return {
      expand: true,
      market: true,
      pnl: true,
      stage: false,
      starts: false,
      size: false,
      vwap: false,
      ourEntry: false,
      ourValue: false,
      fillsOpen: false,
      trades: false,
      pairEdge: false,
      targetEntry: false,
      targetValue: false,
      status: false,
      hedges: false,
    };
  }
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
  selectedConditionId,
  onSelectConditionId,
  onSelectLine,
}: MarketsTableProps): ReactElement {
  const data = useMemo(
    () => (groups ? groups.filter((g) => g.status === statusFilter) : []),
    [groups, statusFilter]
  );

  const [narrow, setNarrow] = useState(isNarrowViewport);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(NARROW_QUERY);
    const update = () => setNarrow(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  const columns = useMemo(
    () =>
      makeColumns({
        showCopyColumns,
        narrow,
        selectedConditionId,
        onSelectLine,
      }),
    [showCopyColumns, narrow, selectedConditionId, onSelectLine]
  );
  const [mounted, setMounted] = useState(false);
  const [nowMs, setNowMs] = useState<number | null>(null);

  useEffect(() => {
    setMounted(true);
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);


  // Visibility is computed at render: the defaults for this width and filter,
  // plus only the columns the user toggled away from those defaults.
  const defaults = useMemo(
    () =>
      defaultVisibility(showCopyColumns, showSlateColumns, statusFilter, narrow),
    [showCopyColumns, showSlateColumns, statusFilter, narrow]
  );
  const [userVisibility, setUserVisibility] = useState<VisibilityState>({});
  const columnVisibility = useMemo<VisibilityState>(
    () => ({ ...defaults, ...userVisibility }),
    [defaults, userVisibility]
  );
  const onColumnVisibilityChange = (updater: Updater<VisibilityState>) => {
    setUserVisibility((prev) => {
      const current = { ...defaults, ...prev };
      const next = typeof updater === "function" ? updater(current) : updater;
      const overrides: VisibilityState = {};
      for (const [key, visible] of Object.entries(next)) {
        if (defaults[key] !== visible) overrides[key] = visible;
      }
      return overrides;
    });
  };
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: PAGE_SIZE,
  });
  const firstExpandableKey = useMemo(
    () => data.find((group) => canExpandMarketGroup(group))?.groupKey ?? null,
    [data]
  );
  // Rows start collapsed on a phone; on wider screens the first expandable row opens.
  const [expanded, setExpanded] = useState<ExpandedState>(() =>
    firstExpandableKey && !isNarrowViewport()
      ? { [firstExpandableKey]: true }
      : {}
  );

  // Keep the first expandable row expanded on first mount when position data arrives.
  useEffect(() => {
    setExpanded((current) => {
      if (!firstExpandableKey) return current;
      if (isNarrowViewport()) return current;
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
    () => ({
      nowMs,
      mounted,
      statusFilter,
      showCopyColumns,
      selectedConditionId,
      onSelectConditionId,
    }),
    [
      nowMs,
      mounted,
      statusFilter,
      showCopyColumns,
      selectedConditionId,
      onSelectConditionId,
    ]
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
    onColumnVisibilityChange,
    onPaginationChange: setPagination,
    onExpandedChange: setExpanded,
  });

  return (
    <div className="flex flex-col gap-2">
      <DataGrid<MarketsTableRowGroup>
        table={table}
        recordCount={data.length}
        isLoading={isLoading}
        loadingMode="skeleton"
        {...(onSelectConditionId
          ? {
              onRowClick: (group: MarketsTableRowGroup) => {
                const cid = primaryConditionIdForRow(group);
                if (cid) onSelectConditionId(cid);
              },
            }
          : {})}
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
