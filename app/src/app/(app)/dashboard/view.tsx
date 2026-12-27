// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/view`
 * Purpose: Helps a human monitor active algorithms, execution markets, maker activity, work items, and runs.
 * Scope: Client-side view managing data fetching via React Query. Does not implement business logic.
 * Invariants:
 *   - Polls runs at 5s and work items at 30s
 *   - BOUNDED_BOARD_READS: Active Work is the package's `useOpenWork` — one `/api/v1/work/summaries` request for at most 5 active-status summaries, rank-sorted; full detail is fetched only for the item a person opens (task.0056)
 *   - Runs deduplicated by stateKey (one row per conversation thread)
 *   - "System Runs" toggle scopes Recent Runs to system-scoped runs
 * Side-effects: IO (via React Query)
 * Links: [fetchRuns](./_api/fetchRuns.ts), [AlgorithmControlsPanel](./_components/AlgorithmControlsPanel.tsx), [MakerActivityCard](./_components/MakerActivityCard.tsx)
 * @public
 */

"use client";

import { useOpenWork } from "@cogni/knowledge-base-ui";
import { GoalsProvider } from "@cogni/knowledge-base-ui/goals";
import type { WorkSummaryPage } from "@cogni/work-items";
import {
  useIsFetching,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Radio, RefreshCw } from "lucide-react";
import Link from "next/link";
import type { ReactElement } from "react";
import { useState } from "react";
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
import type { RunCardData } from "@/components/kit/data-display/RunCard";
import { CardGridSkeleton } from "@/components/kit/layout/CardGridSkeleton";
import { cn } from "@/shared/util/cn";
import { NODE_GOALS_HOST } from "../_components/goals-host";
import { workItemClient } from "../work/_api/fetchWorkItems";
import { WorkItemDetail } from "../work/_components/WorkItemDetail";
import { StatusPill, TypeIcon } from "../work/_components/work-item-icons";
import { postPolymarketRefresh } from "./_api/fetchPolymarketRefresh";
import { fetchRuns } from "./_api/fetchRuns";
import { AlgorithmControlsPanel } from "./_components/AlgorithmControlsPanel";
import { ExecutionActivityCard } from "./_components/ExecutionActivityCard";
import { MakerActivityCard } from "./_components/MakerActivityCard";
import { MarketTraceLens } from "./_components/MarketTraceLens";
import { OperatorWalletChartsRow } from "./_components/OperatorWalletChartsRow";
import { TradingWalletCard } from "./_components/TradingWalletCard";
import { DashboardCacheBoundary } from "./_hooks/DashboardCacheBoundary";
import { DashboardPrincipalProvider } from "./_hooks/useDashboardPrincipal";
import { FocusedAlgorithmProvider } from "./_hooks/useFocusedAlgorithm";
import {
  invalidateWalletDashboardSnapshot,
  WALLET_DASHBOARD_QUERY_KEY,
  WalletDashboardProvider,
} from "./_hooks/useWalletDashboard";

type Tab = "user" | "system";

/* ─── helpers ─── */

function formatGraphName(graphId: string | null): string {
  if (!graphId) return "Unknown";
  const name = graphId.includes(":") ? graphId.split(":").pop() : graphId;
  if (!name) return graphId;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const seconds = Math.floor(diff / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatDuration(startedAt: string, completedAt: string): string {
  const seconds = Math.max(
    0,
    Math.floor(
      (new Date(completedAt).getTime() - new Date(startedAt).getTime()) / 1000
    )
  );
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

const STATUS_DOT: Record<string, string> = {
  running: "bg-success animate-pulse",
  pending: "bg-muted-foreground animate-pulse",
  success: "bg-success",
  error: "bg-destructive",
  skipped: "bg-muted-foreground",
  cancelled: "bg-muted-foreground",
};

const STATUS_LABEL: Record<string, string> = {
  running: "Running",
  pending: "Queued",
  success: "Completed",
  error: "Failed",
  skipped: "Skipped",
  cancelled: "Cancelled",
};

function sortRuns(runs: RunCardData[]): RunCardData[] {
  const statusOrder: Record<string, number> = {
    running: 0,
    pending: 1,
    error: 2,
    success: 3,
    skipped: 4,
    cancelled: 5,
  };
  return [...runs].sort((a, b) => {
    const aOrder = statusOrder[a.status] ?? 99;
    const bOrder = statusOrder[b.status] ?? 99;
    if (aOrder !== bOrder) return aOrder - bOrder;
    const aTime = a.startedAt ? new Date(a.startedAt).getTime() : 0;
    const bTime = b.startedAt ? new Date(b.startedAt).getTime() : 0;
    return bTime - aTime;
  });
}

function badgeIntent(status: string): "destructive" | "default" | "secondary" {
  if (status === "error") return "destructive";
  if (status === "running") return "default";
  return "secondary";
}

/** Deduplicate runs by stateKey (or graphId for runs without stateKey).
 *  Keeps the most recent run per conversation thread. */
function dedupeByThread(runs: RunCardData[]): RunCardData[] {
  const seen = new Map<string, RunCardData>();
  for (const run of runs) {
    // Chat runs: dedup by thread (stateKey). System/webhook runs: each run is unique.
    const key = run.stateKey ?? run.runId ?? run.id;
    if (!seen.has(key)) {
      seen.set(key, run);
    }
  }
  return [...seen.values()];
}

/* ─── data fetchers ─── */

const NO_WORK: WorkSummaryPage = {
  items: [],
  pageInfo: { endCursor: null, hasMore: false },
};

/** The node's summaries endpoint for the package's open-work request. */
async function fetchOpenWorkPage(
  params: URLSearchParams,
  signal: AbortSignal
): Promise<WorkSummaryPage> {
  try {
    const res = await fetch(`/api/v1/work/summaries?${params}`, { signal });
    if (res.ok) return res.json();
    if (res.status === 404) return NO_WORK;
    throw Object.assign(new Error(`Failed to fetch work items: ${res.status}`), {
      status: res.status,
    });
  } catch (err) {
    if (err instanceof TypeError) return NO_WORK;
    throw err;
  }
}

/* ─── main view ─── */

export function DashboardView({
  principalId,
  buildId,
  initialConditionId = null,
}: {
  principalId: string;
  /** Deployed build; a saved dashboard copy from another build is discarded. */
  buildId: string;
  initialConditionId?: string | null;
}): ReactElement {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("user");
  const [selectedWorkItemId, setSelectedWorkItemId] = useState<string | null>(
    null
  );
  const [selectedConditionId, setSelectedConditionId] = useState<string | null>(
    initialConditionId
  );
  const [selectionScope, setSelectionScope] = useState<"event" | "line">(
    initialConditionId ? "line" : "event"
  );

  function scrollToMarketsTop() {
    const el = document.getElementById("markets");
    if (el && el.getBoundingClientRect().top < 0) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function handleSelectConditionId(conditionId: string) {
    setSelectedConditionId(conditionId);
    setSelectionScope("event");
    scrollToMarketsTop();
  }

  function handleSelectLine(conditionId: string) {
    setSelectedConditionId(conditionId);
    setSelectionScope("line");
    scrollToMarketsTop();
  }

  const { data: runsData, isLoading: runsLoading } = useQuery({
    queryKey: ["dashboard-runs", tab],
    queryFn: () => fetchRuns({ tab, limit: 5 }),
    // Poll fast only while a run is active; idle dashboards were issuing a
    // full /runs round-trip every 5s regardless (task.5009).
    refetchInterval: (query) =>
      query.state.data?.runs?.some((r) => r.status === "running")
        ? 5_000
        : 30_000,
    staleTime: 3_000,
    gcTime: 60_000,
  });

  // One request: the top open items by rank (package-owned shape, ≤ 5 rows).
  const { items: workItems, isLoading: workLoading } = useOpenWork({
    fetchPage: fetchOpenWorkPage,
  });

  const selectedWorkItem = useQuery({
    queryKey: ["work-item", selectedWorkItemId],
    queryFn: ({ signal }) =>
      workItemClient.fetchItem(selectedWorkItemId as string, {}, signal),
    enabled: selectedWorkItemId !== null,
    retry: false,
    staleTime: 30_000,
  });

  const polymarketFetches =
    useIsFetching({ queryKey: [WALLET_DASHBOARD_QUERY_KEY] }) +
    useIsFetching({ queryKey: ["poly-wallet-status"] });
  const refreshPolymarket = useMutation({
    mutationFn: postPolymarketRefresh,
    onSettled: () => {
      void invalidateWalletDashboardSnapshot(queryClient);
      void queryClient.invalidateQueries({ queryKey: ["poly-wallet-status"] });
    },
  });
  const isRefreshingPolymarket =
    refreshPolymarket.isPending || polymarketFetches > 0;

  const runs = runsData?.runs ? sortRuns(runsData.runs) : [];
  const agents = dedupeByThread(runs);
  const activeCount = runs.filter((r) => r.status === "running").length;

  return (
    <div className="flex flex-col gap-6 p-5 md:p-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <h1 className="font-bold text-2xl tracking-tight">Dashboard</h1>
          <div className="flex flex-wrap items-center gap-2">
            {activeCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2.5 py-0.5 font-medium text-sm text-success">
                <Radio className="size-3.5 animate-pulse" />
                {activeCount} agent{activeCount === 1 ? "" : "s"} live
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Refresh Polymarket data"
            title="Refresh Polymarket data"
            onClick={() => refreshPolymarket.mutate()}
            disabled={isRefreshingPolymarket}
            className="size-8 px-0"
          >
            <RefreshCw
              className={cn("size-4", isRefreshingPolymarket && "animate-spin")}
            />
          </Button>
        </div>
      </div>

      {/* Independent algorithm controls + live markets, positions, and maker activity.
          The boundary paints the last saved reads first, so a reload or a phone
          resume shows the dashboard at once while the live reads refresh it. */}
      <FocusedAlgorithmProvider>
      <AlgorithmControlsPanel principalId={principalId} />
      <DashboardCacheBoundary
        principalId={principalId}
        buildId={buildId}
        fallback={
          <CardGridSkeleton count={4} cols={{ base: 1 }} cardHeight="h-32" />
        }
      >
        <WalletDashboardProvider>
          <TradingWalletCard />
          <ExecutionActivityCard
            principalId={principalId}
            selectedConditionId={selectedConditionId}
            onSelectConditionId={handleSelectConditionId}
            onSelectLine={handleSelectLine}
            renderSelectedMarket={({ conditionId, row, mode, onSelectLine }) => (
              <MarketTraceLens
                principalId={principalId}
                conditionId={conditionId}
                row={row}
                mode={mode}
                selectionScope={selectionScope}
                onSelectLine={onSelectLine}
              />
            )}
          />
          <OperatorWalletChartsRow />
        </WalletDashboardProvider>
        <DashboardPrincipalProvider principalId={principalId}>
          <MakerActivityCard />
        </DashboardPrincipalProvider>
      </DashboardCacheBoundary>
      </FocusedAlgorithmProvider>

      {/* Two-column section: Agents + Work (demoted below the trading cards) */}
      <div className="grid gap-6 lg:grid-cols-2 [&>*]:min-w-0">
        {/* Left — Agents */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 px-5 py-3">
            <CardTitle className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
              {tab === "system" ? "System Runs" : "Recent Runs"}
            </CardTitle>
            <ToggleGroup
              type="single"
              value={tab}
              onValueChange={(v) => {
                if (v) setTab(v as Tab);
              }}
              className="rounded-lg border"
            >
              <ToggleGroupItem value="user" className="px-2.5 text-xs">
                My Runs
              </ToggleGroupItem>
              <ToggleGroupItem value="system" className="px-2.5 text-xs">
                System Runs
              </ToggleGroupItem>
            </ToggleGroup>
          </CardHeader>
          <CardContent className="p-0">
            {runsLoading ? (
              <div className="animate-pulse space-y-px px-5 pb-4">
                <div className="h-10 rounded bg-muted" />
                <div className="h-10 rounded bg-muted" />
              </div>
            ) : agents.length > 0 ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8" />
                    <TableHead>Agent</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="hidden text-right sm:table-cell">
                      Duration
                    </TableHead>
                    <TableHead className="text-right">When</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {agents.map((run) => {
                    const threadHref = run.stateKey
                      ? `/chat?thread=${encodeURIComponent(run.stateKey)}`
                      : null;
                    return (
                      <TableRow key={run.stateKey ?? run.id}>
                        <TableCell className="pr-0">
                          <span
                            className={cn(
                              "inline-block size-2 rounded-full",
                              STATUS_DOT[run.status] ?? "bg-muted-foreground"
                            )}
                          />
                        </TableCell>
                        <TableCell className="font-medium text-sm">
                          {threadHref ? (
                            <Link href={threadHref} className="hover:underline">
                              {formatGraphName(run.graphId)}
                            </Link>
                          ) : (
                            formatGraphName(run.graphId)
                          )}
                        </TableCell>
                        <TableCell>
                          <Badge intent={badgeIntent(run.status)} size="sm">
                            {run.statusLabel ??
                              STATUS_LABEL[run.status] ??
                              run.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="hidden text-right text-muted-foreground text-sm tabular-nums sm:table-cell">
                          {run.startedAt && run.completedAt
                            ? formatDuration(run.startedAt, run.completedAt)
                            : run.status === "running"
                              ? "..."
                              : "—"}
                        </TableCell>
                        <TableCell className="text-right text-muted-foreground text-sm">
                          {run.startedAt ? timeAgo(run.startedAt) : "—"}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            ) : (
              <p className="px-5 py-6 text-center text-muted-foreground text-sm">
                {tab === "system"
                  ? "No system runs yet. Create a schedule to get started."
                  : "No recent runs. Start a conversation to see runs here."}
              </p>
            )}
          </CardContent>
        </Card>

        {/* Right — Work Items */}
        <Card>
          <CardHeader className="px-5 py-3">
            <div className="flex items-center justify-between">
              <CardTitle className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
                Active Work
              </CardTitle>
              <Link
                href="/work"
                className="text-muted-foreground text-xs hover:text-foreground"
              >
                View all &rarr;
              </Link>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {workLoading ? (
              <div className="animate-pulse space-y-px px-5 pb-4">
                <div className="h-9 rounded bg-muted" />
                <div className="h-9 rounded bg-muted" />
                <div className="h-9 rounded bg-muted" />
              </div>
            ) : workItems.length > 0 ? (
              <div className="divide-y divide-border">
                {workItems.map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className="flex w-full items-center gap-3 px-5 py-2.5 text-left hover:bg-muted/50"
                    onClick={() => setSelectedWorkItemId(item.id)}
                  >
                    <TypeIcon type={item.type} className="size-3.5 shrink-0" />
                    <StatusPill status={item.status} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {item.title}
                    </span>
                    {item.priority !== undefined && (
                      <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                        P{item.priority}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ) : (
              <p className="px-5 py-4 text-center text-muted-foreground text-sm">
                No active work items
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      {/* The detail's Moves block links goals and metrics with the node's client-navigation Link. */}
      <GoalsProvider {...NODE_GOALS_HOST}>
        <WorkItemDetail
          item={selectedWorkItem.data ?? null}
          {...(selectedWorkItemId !== null && { itemId: selectedWorkItemId })}
          isLoading={selectedWorkItem.isLoading}
          error={selectedWorkItem.error}
          open={selectedWorkItemId !== null}
          onOpenChange={(open) => {
            if (!open) setSelectedWorkItemId(null);
          }}
        />
      </GoalsProvider>
    </div>
  );
}
