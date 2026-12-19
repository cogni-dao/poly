// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_hooks/useWalletDashboard`
 * Purpose: One portfolio-snapshot query shared by the wallet, execution and
 *   chart cards.
 * Invariants:
 *   - ONE_QUERY_ONE_SNAPSHOT: every card reads the same snapshot identity.
 *   - NEVER_BLANK_ON_INTERVAL: switching 1D/1W/1M keeps the previous snapshot
 *     on screen (`keepPreviousData`) and flags it as a placeholder, so cards
 *     dim the interval-dependent charts instead of returning to skeletons.
 *   - FRESHNESS_IS_VISIBLE: `capturedAt` and `isFetching` travel with the data
 *     so a restored or placeholder snapshot is labelled with its age.
 * Links: ./DashboardCacheBoundary.tsx
 * @public
 */

"use client";

import type {
  PolyAccountPortfolioSnapshotOutput,
  PolyWalletOverviewInterval,
} from "@cogni/poly-node-contracts";
import {
  keepPreviousData,
  type QueryClient,
  useQuery,
} from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useState,
} from "react";
import { fetchWalletDashboard } from "../_api/fetchWalletDashboard";
import { DASHBOARD_CACHE_MAX_AGE_MS } from "../_lib/dashboard-cache-store";

export const WALLET_DASHBOARD_QUERY_KEY = "dashboard-wallet-snapshot";

/** Page-load time: a snapshot received before it came from the saved copy. */
const SESSION_STARTED_AT_MS = Date.now();

export function invalidateWalletDashboardSnapshot(
  queryClient: Pick<QueryClient, "invalidateQueries">
): Promise<void> {
  return queryClient.invalidateQueries({
    queryKey: [WALLET_DASHBOARD_QUERY_KEY],
  });
}

type WalletDashboardContextValue = {
  data: PolyAccountPortfolioSnapshotOutput | undefined;
  /** True only while no snapshot at all is available to render. */
  isLoading: boolean;
  isError: boolean;
  /** A read is in flight (first load, poll, focus refetch or interval switch). */
  isFetching: boolean;
  /** `data` belongs to the previously selected interval while the new one loads. */
  isPlaceholderData: boolean;
  /** `data` was restored from the saved copy and no live read replaced it yet. */
  isRestored: boolean;
  interval: PolyWalletOverviewInterval;
  setInterval: (interval: PolyWalletOverviewInterval) => void;
};

const WalletDashboardContext = createContext<WalletDashboardContextValue | null>(
  null
);

export function WalletDashboardProvider({
  children,
}: {
  children: ReactNode;
}): ReactNode {
  const [interval, setInterval] = useState<PolyWalletOverviewInterval>("1W");
  const query = useQuery({
    queryKey: [WALLET_DASHBOARD_QUERY_KEY, interval],
    queryFn: () => fetchWalletDashboard(interval),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
    staleTime: 15_000,
    // Keep every visited interval for as long as a saved copy may be painted,
    // so switching back is instant and the persister can save it.
    gcTime: DASHBOARD_CACHE_MAX_AGE_MS,
    retry: 1,
  });
  const value = useMemo<WalletDashboardContextValue>(
    () => ({
      data: query.data,
      isLoading: query.isLoading,
      isError: query.isError,
      isFetching: query.isFetching,
      isPlaceholderData: query.isPlaceholderData,
      isRestored:
        query.data !== undefined &&
        query.dataUpdatedAt > 0 &&
        query.dataUpdatedAt < SESSION_STARTED_AT_MS,
      interval,
      setInterval,
    }),
    [
      query.data,
      query.isLoading,
      query.isError,
      query.isFetching,
      query.isPlaceholderData,
      query.dataUpdatedAt,
      interval,
    ]
  );
  return (
    <WalletDashboardContext.Provider value={value}>
      {children}
    </WalletDashboardContext.Provider>
  );
}

export function useWalletDashboard(): WalletDashboardContextValue {
  const value = useContext(WalletDashboardContext);
  if (value === null) {
    throw new Error("useWalletDashboard must be used within WalletDashboardProvider");
  }
  return value;
}
