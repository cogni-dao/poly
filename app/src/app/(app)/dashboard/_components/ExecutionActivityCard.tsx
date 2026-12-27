// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/ExecutionActivityCard`
 * Purpose: Helps a human inspect Our markets (`Live` open market groups and `Closed`
 *   closed positions) alongside raw `Positions` (`Live`/`Closed`).
 * Scope: Client component. Read-only. Live rows sourced from
 * live_positions; closed rows from closed_positions.
 * Invariants:
 *   - LIVE_POSITIONS_ONLY_IN_LIVE_FILTER: the Positions and Our markets views
 *     render live open data when statusFilter==="live".
 *   - CLOSE_BUTTON_ONLY_ON_LIVE_FILTER: closed filter is read-only
 *     (PositionsTable variant="history").
 *   - NO_STALE_OPEN_ROW_AFTER_CLOSE: recentlyClosedIds suppresses closed
 *     rows until the next live_positions refetch confirms they are gone.
 *     Applies only when statusFilter==="live"; closed rows are sourced
 *     from closed_positions which is unaffected by close-action latency.
 *   - MISSING_MODEL_IS_NOT_EMPTY: when the current-position read model is
 *     unavailable, the Live count and empty state render as unavailable rather
 *     than claiming there are zero open positions.
 *   - OUR_MARKETS_COUNTS (bug.5209): Active = `slate.counts.active` and Holding =
 *     live `market_groups` (account:read values as is); All/Upcoming/Closed are
 *     row (event) counts; Upcoming shows `k+` over the capped slate preview.
 *   - OUR_MARKETS_STANDARDIZED_TABLE (task.1791071102): All/Active/Holding/Upcoming/Closed
 *     under Our markets render the standardized MarketsTable (Positions tab still
 *     renders PositionsTable for token-level Close / Redeem actions).
 *   - SHARED_ACCOUNT_READ: the owner dashboard and approved account-read tools
 *     receive this same snapshot through `portfolioSnapshotAccountReadHandler`.
 * Side-effects: IO (React Query), clipboard (user-triggered).
 * Links: [fetchExecution](../_api/fetchExecution.ts)
 * @public
 */

"use client";

import {
  MARKET_MAKER_ALGORITHM_ID,
  MarketMakerControlPolicySchema,
  type PolyAlgorithmSlate,
  type PolyWalletOverviewInterval,
  REWARDS_MAKER_ALGORITHM_ID,
  RewardsMakerControlPolicySchema,
  type WalletExecutionMakerConditionStats,
  type WalletExecutionMarketGroup,
} from "@cogni/poly-node-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  MarketsTable,
  type StatusFilter,
} from "@/app/(app)/_components/markets-table";
import {
  enrichClosedMarketGroups,
  type MarketsTableRowGroup,
  mergeMarketsWithSlate,
  type OurMarketsStageFilter,
  ourMarketsTabCounts,
} from "@/app/(app)/_components/markets-table/mergeSlate";
import { PositionsTable } from "@/app/(app)/_components/positions-table";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components";
import {
  TimeWindowHeader,
  type WalletPosition,
} from "@/features/wallet-analysis";
import {
  accountAlgorithmsQueryOptions,
} from "../_api/fetchAccountAlgorithms";
import {
  postClosePosition,
  postRedeemPosition,
} from "../_api/fetchPositionActions";
import {
  invalidateWalletDashboardSnapshot,
  useWalletDashboard,
} from "../_hooks/useWalletDashboard";
import { StaleRefetchNotice } from "./StaleRefetchNotice";
import { SnapshotAgeLabel } from "./SnapshotAgeLabel";

type ExecutionView = "positions" | "markets";

const LIVE_POSITION_UNAVAILABLE_CODES = new Set([
  "current_positions_wallet_missing",
  "current_positions_never_observed",
  "current_positions_read_model_unavailable",
]);

const CLOSED_POSITION_UNAVAILABLE_CODES = new Set([
  "history_unavailable",
]);

function isValidConditionId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function firstValidConditionId(row: MarketsTableRowGroup): string | null {
  const candidate =
    row.marketLines?.[0]?.conditionId ??
    row.slate?.conditionId ??
    row.lines[0]?.conditionId ??
    null;
  return isValidConditionId(candidate) ? candidate.toLowerCase() : null;
}

function rowHasConditionId(
  row: MarketsTableRowGroup,
  conditionId: string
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

export function ExecutionActivityCard({
  principalId,
  selectedConditionId,
  onSelectConditionId,
  onSelectLine,
  renderSelectedMarket,
}: {
  principalId?: string | undefined;
  selectedConditionId?: string | null | undefined;
  onSelectConditionId?: ((conditionId: string) => void) | undefined;
  onSelectLine?: ((conditionId: string) => void) | undefined;
  renderSelectedMarket?:
    | ((args: {
        conditionId: string;
        row: MarketsTableRowGroup | null;
        mode: "live" | "paper" | undefined;
        onSelectLine: (conditionId: string) => void;
      }) => ReactNode)
    | undefined;
} = {}): ReactElement {
  const queryClient = useQueryClient();
  const [view, setView] = useState<ExecutionView>("markets");
  const [positionActionError, setPositionActionError] = useState<string | null>(
    null
  );

  // Per-item suppression: ids added on close success, removed when refetch
  // confirms the position is gone from live_positions.
  const [recentlyClosedIds, setRecentlyClosedIds] = useState<
    ReadonlySet<string>
  >(new Set());

  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get("view");
    if (param === "positions" || param === "markets") {
      setView(param);
      return;
    }
    if (window.location.hash === "#positions") setView("positions");
  }, []);

  function handleViewChange(next: string) {
    if (next !== "markets" && next !== "positions") return;
    setView(next);
    const url = new URL(window.location.href);
    if (next === "markets") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    window.history.replaceState(null, "", url.toString());
  }

  const positionAction = useMutation({
    mutationFn: async (args: {
      kind: "close" | "redeem";
      position: WalletPosition;
    }) => {
      if (args.kind === "close") {
        return postClosePosition(args.position.asset);
      }
      return postRedeemPosition(args.position.conditionId);
    },
    onSuccess: (result, vars) => {
      setPositionActionError(null);
      const shouldSuppress =
        vars.kind === "redeem"
          ? "tx_hash" in result
          : "kind" in result &&
            (result.kind === "order" || result.kind === "classified");
      if (shouldSuppress) {
        setRecentlyClosedIds(
          (prev) => new Set([...prev, vars.position.positionId])
        );
      }
      void invalidateWalletDashboardSnapshot(queryClient);
    },
    onError: (err: unknown) => {
      setPositionActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const pendingActionPositionId =
    positionAction.isPending && positionAction.variables
      ? positionAction.variables.position.positionId
      : null;

  const handlePositionAction = useCallback(
    (position: WalletPosition, action: "close" | "redeem") => {
      positionAction.mutate({ kind: action, position });
    },
    [positionAction]
  );

  const [selectedSlateAlgorithmId, setSelectedSlateAlgorithmId] = useState<
    string | null
  >(null);
  const dashboard = useWalletDashboard();
  const algorithmsInventory = useQuery({
    ...accountAlgorithmsQueryOptions(principalId ?? "anonymous"),
    enabled: Boolean(principalId),
  });
  const algorithmList = Array.isArray(algorithmsInventory.data?.algorithms)
    ? algorithmsInventory.data.algorithms
    : [];
  const makerItem = algorithmList.find(
    (item) => item.algorithmId === MARKET_MAKER_ALGORITHM_ID
  );
  const rewardsItem = algorithmList.find(
    (item) => item.algorithmId === REWARDS_MAKER_ALGORITHM_ID
  );
  const controllableAlgoItems = [makerItem, rewardsItem].filter(
    (item): item is NonNullable<typeof item> => item !== undefined
  );
  const slateAlgoItems = controllableAlgoItems.filter(
    (item) => item.observation?.slate != null
  );
  const defaultAlgoItem = useMemo(() => {
    const items = [makerItem, rewardsItem].filter(
      (item): item is NonNullable<typeof item> => item !== undefined
    );
    const withSlate = items.filter((item) => item.observation?.slate != null);
    const enabledWithSlate = withSlate.filter(
      (item) => item.desiredEnabled === true
    );
    if (enabledWithSlate.length > 0) {
      return (
        enabledWithSlate.find(
          (item) => (item.observation?.slate?.counts.active ?? 0) > 0
        ) ??
        enabledWithSlate.find(
          (item) => item.algorithmId === MARKET_MAKER_ALGORITHM_ID
        ) ??
        enabledWithSlate[0]
      );
    }
    const anyEnabled = items.find((item) => item.desiredEnabled === true);
    if (anyEnabled) return anyEnabled;
    if (withSlate.length > 0) {
      return (
        withSlate.find(
          (item) => item.algorithmId === MARKET_MAKER_ALGORITHM_ID
        ) ?? withSlate[0]
      );
    }
    return makerItem;
  }, [makerItem, rewardsItem]);
  const activeAlgoItem =
    (selectedSlateAlgorithmId
      ? slateAlgoItems.find(
          (item) => item.algorithmId === selectedSlateAlgorithmId
        )
      : undefined) ?? defaultAlgoItem;
  const activeSlate = activeAlgoItem?.observation?.slate ?? null;
  const maxTargetedMarkets = useMemo(() => {
    if (!activeAlgoItem?.effectiveConfig) return null;
    if (activeAlgoItem.algorithmId === REWARDS_MAKER_ALGORITHM_ID) {
      const parsed = RewardsMakerControlPolicySchema.safeParse(
        activeAlgoItem.effectiveConfig
      );
      return parsed.success ? parsed.data.maxMarkets : null;
    }
    const parsed = MarketMakerControlPolicySchema.safeParse(
      activeAlgoItem.effectiveConfig
    );
    if (!parsed.success) return null;
    const { market, maxMarkets } = parsed.data;
    if (market.kind === "ranked_universe") {
      const clampedSlots = Math.max(1, market.liveSlots);
      return Math.min(clampedSlots, maxMarkets ?? clampedSlots);
    }
    return maxMarkets;
  }, [activeAlgoItem?.algorithmId, activeAlgoItem?.effectiveConfig]);
  const executionData = dashboard.data?.execution;
  const hasExecutionData = executionData !== undefined;
  // bug.5209: undefined = stats unavailable, so every row Open renders "—".
  const makerStatsByCondition = useMemo(() => {
    const stats = executionData?.maker_condition_stats;
    if (stats === undefined) return undefined;
    const map = new Map<string, WalletExecutionMakerConditionStats>();
    for (const stat of stats) {
      map.set(stat.conditionId.toLowerCase(), stat);
    }
    return map;
  }, [executionData?.maker_condition_stats]);
  const isPaperAccount = dashboard.data?.overview?.account_kind === "paper";
  const accountMode: "live" | "paper" | undefined =
    dashboard.data?.overview?.account_kind === "paper"
      ? "paper"
      : dashboard.data?.overview?.account_kind === "privy_live"
        ? "live"
        : undefined;
  const actionsAllowed =
    dashboard.data?.facts?.positions?.actionsAllowed === true;
  useEffect(() => {
    if (!executionData) return;
    const liveIds = new Set(
      executionData.live_positions.map((position) => position.positionId)
    );
    setRecentlyClosedIds((prev) => {
      const next = new Set([...prev].filter((id) => liveIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [executionData]);
  const isExecutionLoading = dashboard.isLoading;
  const isExecutionError = dashboard.isError;
  const accessWarning =
    dashboard.data?.overview?.configured === false
      ? {
          code: "wallet_adapter_unconfigured",
          message: "Trading-wallet execution is unavailable on this deployment.",
        }
      : executionData?.warnings.find((warning) =>
          ["wallet_adapter_unconfigured", "no_trading_wallet"].includes(
            warning.code
          )
        );

  const openPositions = useMemo<WalletPosition[]>(
    () =>
      (executionData?.live_positions ?? [])
        .filter((p) => !recentlyClosedIds.has(p.positionId))
        .map((position) => ({
          ...position,
          ...(position.marketSlug !== null
            ? { marketSlug: position.marketSlug }
            : {}),
          ...(position.eventSlug !== null
            ? { eventSlug: position.eventSlug }
            : {}),
          ...(position.marketUrl !== null
            ? { marketUrl: position.marketUrl }
            : {}),
          ...(position.closedAt !== null
            ? { closedAt: position.closedAt }
            : {}),
        })),
    [executionData?.live_positions, recentlyClosedIds]
  );

  const closedPositions = useMemo<WalletPosition[]>(
    () =>
      (executionData?.closed_positions ?? []).map((position) => ({
        ...position,
        ...(position.marketSlug !== null
          ? { marketSlug: position.marketSlug }
          : {}),
        ...(position.eventSlug !== null
          ? { eventSlug: position.eventSlug }
          : {}),
        ...(position.marketUrl !== null
          ? { marketUrl: position.marketUrl }
          : {}),
        ...(position.closedAt !== null ? { closedAt: position.closedAt } : {}),
      })),
    [executionData?.closed_positions]
  );

  const hasCopyOrigins = useMemo(
    () =>
      openPositions.some((p) => (p.copyOrigins?.length ?? 0) > 0) ||
      closedPositions.some((p) => (p.copyOrigins?.length ?? 0) > 0),
    [openPositions, closedPositions]
  );

  return (
    <Card id="markets">
      <CardHeader className="px-5 py-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
              Our Markets &amp; Positions
            </CardTitle>
            <SnapshotAgeLabel />
            {activeSlate?.selectorVersion ? (
              <span className="font-mono text-[11px] text-muted-foreground/70">
                {activeSlate.selectorVersion}
              </span>
            ) : null}
            {slateAlgoItems.length > 1 ? (
              <ToggleGroup
                type="single"
                size="sm"
                variant="outline"
                value={activeAlgoItem?.algorithmId ?? ""}
                onValueChange={(value) => {
                  if (value) setSelectedSlateAlgorithmId(value);
                }}
                aria-label="Filter slate by algorithm"
              >
                {slateAlgoItems.map((item) => (
                  <ToggleGroupItem
                    key={item.algorithmId}
                    value={item.algorithmId}
                    className="px-2 text-[11px]"
                  >
                    {item.algorithmId === REWARDS_MAKER_ALGORITHM_ID
                      ? "Rewards maker"
                      : "Market maker"}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            ) : null}
          </div>

          <ToggleGroup
            type="single"
            value={view}
            onValueChange={handleViewChange}
            className="rounded-lg border"
          >
            <ToggleGroupItem value="markets" className="px-3 text-xs">
              Our markets
            </ToggleGroupItem>
            <ToggleGroupItem value="positions" className="px-3 text-xs">
              Positions
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {!isExecutionLoading &&
        isExecutionError &&
        dashboard.data !== undefined ? (
          <div className="px-5 pb-3">
            <StaleRefetchNotice />
          </div>
        ) : null}
        {accessWarning ? (
          <p
            className="px-5 py-6 text-center text-muted-foreground text-sm"
            role="status"
          >
            {accessWarning.code === "no_trading_wallet"
              ? "Connect a wallet on Money."
              : "Execution unavailable here."}
          </p>
        ) : view === "positions" ? (
          <PositionsPanel
            openPositions={openPositions}
            livePositionCount={executionData?.live_position_count}
            closedPositionCount={executionData?.closed_position_count}
            closedPositions={closedPositions}
            warnings={executionData?.warnings ?? []}
            hasData={hasExecutionData}
            isLoading={isExecutionLoading}
            onPositionAction={actionsAllowed ? handlePositionAction : undefined}
            actionsAllowed={actionsAllowed}
            isPaperAccount={isPaperAccount}
            pendingActionPositionId={pendingActionPositionId}
            positionActionError={positionActionError}
            interval={dashboard.interval}
            onIntervalChange={dashboard.setInterval}
            showCopyOrigin={hasCopyOrigins}
          />
        ) : (
          <MarketGroupsPanel
            groups={executionData?.market_groups ?? []}
            slate={activeSlate}
            makerStatsByCondition={makerStatsByCondition}
            maxTargetedMarkets={maxTargetedMarkets}
            warnings={executionData?.warnings ?? []}
            hasData={hasExecutionData}
            isLoading={isExecutionLoading}
            interval={dashboard.interval}
            onIntervalChange={dashboard.setInterval}
            selectedConditionId={selectedConditionId}
            onSelectConditionId={onSelectConditionId}
            onSelectLine={onSelectLine}
            accountMode={accountMode}
            renderSelectedMarket={renderSelectedMarket}
          />
        )}
      </CardContent>
    </Card>
  );
}

function MarketGroupsPanel({
  groups,
  slate,
  makerStatsByCondition,
  maxTargetedMarkets,
  warnings,
  hasData,
  isLoading,
  interval,
  onIntervalChange,
  selectedConditionId,
  onSelectConditionId,
  onSelectLine,
  accountMode,
  renderSelectedMarket,
}: {
  groups: readonly WalletExecutionMarketGroup[];
  slate: PolyAlgorithmSlate | null;
  makerStatsByCondition:
    | ReadonlyMap<string, WalletExecutionMakerConditionStats>
    | undefined;
  maxTargetedMarkets: number | null;
  warnings: readonly { code: string; message: string }[];
  hasData: boolean;
  isLoading: boolean;
  interval: PolyWalletOverviewInterval;
  onIntervalChange: (interval: PolyWalletOverviewInterval) => void;
  selectedConditionId?: string | null | undefined;
  onSelectConditionId?: ((conditionId: string) => void) | undefined;
  onSelectLine?: ((conditionId: string) => void) | undefined;
  accountMode?: "live" | "paper" | undefined;
  renderSelectedMarket?:
    | ((args: {
        conditionId: string;
        row: MarketsTableRowGroup | null;
        mode: "live" | "paper" | undefined;
        onSelectLine: (conditionId: string) => void;
      }) => ReactNode)
    | undefined;
}): ReactElement {
  const [statusFilter, setStatusFilter] = useState<OurMarketsStageFilter>("all");
  const [showBench, setShowBench] = useState(false);
  const { allRows, activeRows, holdingRows, upcomingRows, closedRows } = useMemo(
    () => ({
      allRows: mergeMarketsWithSlate(groups, slate, "all", {
        makerStatsByCondition,
        maxTargetedMarkets,
      }),
      activeRows: mergeMarketsWithSlate(groups, slate, "active", {
        makerStatsByCondition,
        maxTargetedMarkets,
      }),
      holdingRows: mergeMarketsWithSlate(groups, slate, "holding", {
        makerStatsByCondition,
        maxTargetedMarkets,
      }),
      upcomingRows: mergeMarketsWithSlate(groups, slate, "upcoming", {
        makerStatsByCondition,
        maxTargetedMarkets,
      }),
      closedRows: enrichClosedMarketGroups(groups, makerStatsByCondition),
    }),
    [groups, slate, makerStatsByCondition, maxTargetedMarkets]
  );

  const topKUpcomingRows = upcomingRows.filter(
    (row) => row.slate?.isTargetedTopK !== false
  );
  const benchCount = upcomingRows.length - topKUpcomingRows.length;
  const displayedUpcomingRows = showBench ? upcomingRows : topKUpcomingRows;
  const activeSlotsCount = slate?.counts.active ?? 0;
  const allTargetedSlotsActive =
    maxTargetedMarkets !== null &&
    maxTargetedMarkets > 0 &&
    activeSlotsCount >= maxTargetedMarkets;
  const displayedRows =
    statusFilter === "active"
      ? activeRows
      : statusFilter === "holding"
        ? holdingRows
        : statusFilter === "upcoming"
        ? displayedUpcomingRows
        : allRows;
  const activeTabRows = statusFilter === "closed" ? closedRows : displayedRows;
  const resolvedConditionId = useMemo(() => {
    if (isValidConditionId(selectedConditionId)) {
      return selectedConditionId.toLowerCase();
    }
    for (const pool of [activeTabRows, allRows, closedRows]) {
      for (const row of pool) {
        const cid = firstValidConditionId(row);
        if (cid) return cid;
      }
    }
    return null;
  }, [selectedConditionId, activeTabRows, allRows, closedRows]);
  const resolvedRow = useMemo(() => {
    if (!resolvedConditionId) return null;
    for (const pool of [activeTabRows, allRows, closedRows]) {
      const matched = pool.find((r) =>
        rowHasConditionId(r, resolvedConditionId)
      );
      if (matched) return matched;
    }
    return null;
  }, [resolvedConditionId, activeTabRows, allRows, closedRows]);

  if (!isLoading && !hasData) {
    return (
      <p className="px-5 py-6 text-center text-muted-foreground text-sm">
        Failed to load market exposure. Try again shortly.
      </p>
    );
  }

  const exposureUnavailable = warnings.some(
    (warning) => warning.code === "market_exposure_unavailable"
  );
  const tabCounts = ourMarketsTabCounts({
    slate,
    groups,
    warnings,
    upcomingRowCount: upcomingRows.length,
  });
  const closedInventoryUnavailable =
    exposureUnavailable ||
    warnings.some((warning) => CLOSED_POSITION_UNAVAILABLE_CODES.has(warning.code));

  return (
    <div className="space-y-3 px-5 pb-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={statusFilter}
            className="flex-wrap"
            onValueChange={(value) => {
              if (
                value === "all" ||
                value === "active" ||
                value === "holding" ||
                value === "upcoming" ||
                value === "closed"
              ) {
                setStatusFilter(value);
              }
            }}
            aria-label="Filter markets by status"
          >
            <ToggleGroupItem value="all" className="gap-1.5">
              <span className="text-xs">All</span>
              <span className="font-mono text-muted-foreground text-xs tabular-nums">
                ({exposureUnavailable && allRows.length === 0 ? "—" : allRows.length})
              </span>
            </ToggleGroupItem>
            <ToggleGroupItem
              value="active"
              className="gap-1.5"
              title="Markets quoting now; rows are events"
            >
              <span className="text-xs">Active</span>
              <span className="font-mono text-muted-foreground text-xs tabular-nums">
                ({tabCounts.active})
              </span>
            </ToggleGroupItem>
            <ToggleGroupItem
              value="holding"
              className="gap-1.5"
              title="Events holding shares now"
            >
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
            <ToggleGroupItem value="closed" className="gap-1.5">
              <span className="text-xs">Closed</span>
              <span className="font-mono text-muted-foreground text-xs tabular-nums">
                ({closedInventoryUnavailable && closedRows.length === 0
                  ? "—"
                  : closedRows.length})
              </span>
            </ToggleGroupItem>
          </ToggleGroup>
          <div className="flex flex-wrap items-center gap-2">
            {statusFilter === "upcoming" && benchCount > 0 ? (
              <button
                type="button"
                onClick={() => setShowBench((prev) => !prev)}
                className="rounded-md border px-2.5 py-1 font-mono text-muted-foreground text-xs transition-colors hover:bg-muted/50 hover:text-foreground"
              >
                {showBench
                  ? `Hide bench (${benchCount})`
                  : `Show bench (${benchCount})`}
              </button>
            ) : null}
            {slate ? (
              <span className="font-mono text-muted-foreground text-xs tabular-nums">
                {slate.counts.active} quoting · {slate.counts.prepared} prepared ·{" "}
                {slate.counts.eligible} eligible
              </span>
            ) : null}
          </div>
        </div>
        {renderSelectedMarket
          ? isLoading && !hasData
            ? (
                <div
                  aria-hidden="true"
                  className="min-h-[340px] animate-pulse rounded-xl border border-white/[0.08] bg-[#0b0e14]"
                />
              )
            : resolvedConditionId
              ? renderSelectedMarket({
                  conditionId: resolvedConditionId,
                  row: resolvedRow,
                  mode: accountMode,
                  onSelectLine:
                    onSelectLine ?? onSelectConditionId ?? (() => undefined),
                })
              : null
          : null}
        {statusFilter === "closed" ? (
          <>
            <TimeWindowHeader
              interval={interval}
              onIntervalChange={onIntervalChange}
            />
            {closedInventoryUnavailable && closedRows.length === 0 ? (
              <p
                className="py-6 text-center text-muted-foreground text-sm"
                role="status"
              >
                Closed market history unavailable.
              </p>
            ) : (
              <MarketsTable
                groups={closedRows}
                statusFilter="closed"
                isLoading={isLoading}
                showCopyColumns={false}
                showSlateColumns
                selectedConditionId={resolvedConditionId}
                onSelectConditionId={onSelectConditionId}
                onSelectLine={onSelectLine}
                emptyMessage="No closed markets in this window."
              />
            )}
          </>
        ) : exposureUnavailable &&
          displayedRows.length === 0 &&
          (statusFilter !== "upcoming" || benchCount === 0) ? (
          <p
            className="py-6 text-center text-muted-foreground text-sm"
            role="status"
          >
            Live markets temporarily unavailable.
          </p>
        ) : (
          <div className="space-y-2">
            {exposureUnavailable ? (
              <p className="text-destructive text-xs" role="status">
                Live position metrics temporarily unavailable — showing scanner slate.
              </p>
            ) : null}
            <MarketsTable
              groups={displayedRows}
              isLoading={isLoading}
              showCopyColumns={false}
              showSlateColumns
              selectedConditionId={resolvedConditionId}
              onSelectConditionId={onSelectConditionId}
              onSelectLine={onSelectLine}
              emptyMessage={
                statusFilter === "upcoming"
                  ? benchCount > 0 && !showBench && allTargetedSlotsActive
                    ? "All targeted slots are active."
                    : "No upcoming markets in window."
                  : undefined
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}

function PositionsPanel({
  openPositions,
  livePositionCount,
  closedPositionCount,
  closedPositions,
  warnings,
  hasData,
  isLoading,
  onPositionAction,
  actionsAllowed,
  isPaperAccount,
  pendingActionPositionId,
  positionActionError,
  interval,
  onIntervalChange,
  showCopyOrigin,
}: {
  openPositions: readonly WalletPosition[];
  livePositionCount?: number | null | undefined;
  closedPositionCount?: number | null | undefined;
  closedPositions: readonly WalletPosition[];
  warnings: readonly { code: string; message: string }[];
  hasData: boolean;
  isLoading: boolean;
  onPositionAction?:
    | ((position: WalletPosition, action: "close" | "redeem") => void)
    | undefined;
  actionsAllowed: boolean;
  isPaperAccount: boolean;
  pendingActionPositionId: string | null;
  positionActionError: string | null;
  interval: PolyWalletOverviewInterval;
  onIntervalChange: (interval: PolyWalletOverviewInterval) => void;
  showCopyOrigin: boolean;
}): ReactElement {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("live");

  if (!isLoading && !hasData) {
    return (
      <p className="px-5 py-6 text-center text-muted-foreground text-sm">
        Failed to load execution data. Try again shortly.
      </p>
    );
  }

  const isLive = statusFilter === "live";
  const positions = isLive ? openPositions : closedPositions;
  const liveInventoryUnavailable = warnings.some((warning) =>
    LIVE_POSITION_UNAVAILABLE_CODES.has(warning.code)
  );
  const closedInventoryUnavailable = warnings.some((warning) =>
    CLOSED_POSITION_UNAVAILABLE_CODES.has(warning.code)
  );
  return (
    <div className="space-y-3 px-5 pb-4">
      <div className="space-y-2">
        <h3 className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
          Positions
        </h3>
        {isLive && !actionsAllowed && !liveInventoryUnavailable ? (
          <p className="text-muted-foreground text-xs" role="status">
            {isPaperAccount
              ? "Manual position actions are unavailable for paper accounts."
              : "Position actions are paused until the inventory snapshot is fresh."}
          </p>
        ) : null}
        {isLive && positionActionError ? (
          <p className="rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-xs">
            {positionActionError}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={statusFilter}
            className="flex-wrap"
            onValueChange={(value) => {
              if (value === "live" || value === "closed")
                setStatusFilter(value);
            }}
            disabled={isLoading}
            aria-label="Filter positions by status"
          >
            <ToggleGroupItem value="live" className="gap-1.5">
              <span className="text-xs">Live</span>
              <span className="font-mono text-muted-foreground text-xs tabular-nums">
                ({liveInventoryUnavailable
                  ? "—"
                  : (livePositionCount ?? openPositions.length)})
              </span>
            </ToggleGroupItem>
            <ToggleGroupItem value="closed" className="gap-1.5">
              <span className="text-xs">Closed</span>
              <span className="font-mono text-muted-foreground text-xs tabular-nums">
                ({closedInventoryUnavailable
                  ? "—"
                  : (closedPositionCount ?? closedPositions.length)})
              </span>
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        {!isLive ? (
          <TimeWindowHeader
            interval={interval}
            onIntervalChange={onIntervalChange}
          />
        ) : null}
        {isLive ? (
          <PositionsTable
            positions={positions}
            isLoading={isLoading}
            emptyMessage={
              liveInventoryUnavailable
                ? "Open positions unavailable."
                : "No open positions."
            }
            onPositionAction={onPositionAction}
            allowedActions={
              actionsAllowed
                ? ["close", "redeem"]
                : []
            }
            pendingActionPositionId={pendingActionPositionId}
            showCopyOrigin={showCopyOrigin}
          />
        ) : (
          <PositionsTable
            positions={positions}
            isLoading={isLoading}
            variant="history"
            onPositionAction={onPositionAction}
            allowedActions={actionsAllowed ? ["redeem"] : []}
            pendingActionPositionId={pendingActionPositionId}
            showCopyOrigin={showCopyOrigin}
            emptyMessage={
              closedInventoryUnavailable
                ? "Closed position history unavailable."
                : "No closed positions yet."
            }
          />
        )}
      </div>
    </div>
  );
}
