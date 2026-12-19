// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_hooks/DashboardCacheBoundary`
 * Purpose: Paints the owner's last saved portfolio snapshot before the first
 *   render of the snapshot cards, then keeps that saved copy current, so a
 *   reload, a revisit or a phone resume never starts from a blank page.
 * Scope: Restores and saves the portfolio-snapshot slice of the shared React
 *   Query cache. Does not fetch; the live query refreshes restored data in the
 *   background (restored data is stale).
 * Invariants:
 *   - RESTORE_BEFORE_MOUNT: children mount only after the saved record was
 *     hydrated (or RESTORE_TIMEOUT_MS passed), so the cards paint saved data
 *     instead of a skeleton and no query fires twice.
 *   - NEWER_WINS: `hydrate` never replaces a newer in-memory entry.
 *   - SNAPSHOT_ONLY: only the portfolio snapshot is saved; every card that
 *     renders it shows its age (`SnapshotAgeLabel`). Snapshots carrying an
 *     transient-failure warning (the server cache's list), errors and pending reads are never saved.
 *   - REFUSAL_PURGES: a 401/403/404 from the live read drops the in-memory
 *     snapshot and the saved record, so a revoked or signed-out principal is
 *     never shown the saved copy as current.
 *   - NO_BUILD_NO_COPY: without a known build id nothing is restored or saved.
 * Side-effects: IO (IndexedDB via dashboard-cache-store)
 * Links: ../_lib/dashboard-cache-store.ts, ./useWalletDashboard.tsx,
 *   ../_components/SnapshotAgeLabel.tsx
 * @public
 */

"use client";

import {
	dehydrate,
	hydrate,
	type Query,
	type QueryClient,
	type QueryKey,
	useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { isRetainableSnapshot } from "@/features/wallet-analysis/portfolio-snapshot-transient";
import {
	DASHBOARD_CACHE_MAX_AGE_MS,
	dashboardCacheBuster,
	deleteDashboardRecord,
	deleteOtherPrincipalRecords,
	isUsableDashboardRecord,
	readDashboardRecord,
	writeDashboardRecord,
} from "../_lib/dashboard-cache-store";
import { WALLET_DASHBOARD_QUERY_KEY } from "./useWalletDashboard";

/** Upper bound on how long a slow storage read may hold the first paint. */
const RESTORE_TIMEOUT_MS = 300;
/** Coalesces bursts of query successes into one storage write. */
const PERSIST_THROTTLE_MS = 1_000;
/** Live-read statuses that mean "this principal may not see this snapshot". */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

export function isPersistedDashboardQueryKey(queryKey: QueryKey): boolean {
	return queryKey[0] === WALLET_DASHBOARD_QUERY_KEY;
}

/** The server cache's own rule: a snapshot with a transient failure is never kept. */
export const isSavableSnapshot = (data: unknown): boolean =>
	data !== undefined && data !== null && isRetainableSnapshot(data);

export function isRefusal(error: unknown): boolean {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" && REFUSAL_STATUSES.has(status);
}

function shouldPersistQuery(query: Query): boolean {
	return (
		query.state.status === "success" &&
		isPersistedDashboardQueryKey(query.queryKey) &&
		Date.now() - query.state.dataUpdatedAt < DASHBOARD_CACHE_MAX_AGE_MS &&
		isSavableSnapshot(query.state.data)
	);
}

function purgeSnapshot(queryClient: QueryClient, principalId: string): void {
	void queryClient.resetQueries({ queryKey: [WALLET_DASHBOARD_QUERY_KEY] });
	void deleteDashboardRecord(principalId);
}

export function DashboardCacheBoundary({
	principalId,
	buildId,
	fallback,
	children,
}: {
	principalId: string;
	buildId: string;
	fallback: ReactNode;
	children: ReactNode;
}): ReactNode {
	const queryClient = useQueryClient();
	const enabled = buildId !== "" && buildId !== "unknown";
	const [restored, setRestored] = useState(!enabled);
	const buster = dashboardCacheBuster(buildId);

	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		const release = () => {
			if (!cancelled) setRestored(true);
		};
		const timer = setTimeout(release, RESTORE_TIMEOUT_MS);
		void (async () => {
			const record = await readDashboardRecord(principalId);
			if (cancelled) return;
			const refused = queryClient
				.getQueryCache()
				.findAll({ queryKey: [WALLET_DASHBOARD_QUERY_KEY] })
				.some((query) => isRefusal(query.state.error));
			if (refused) {
				void deleteDashboardRecord(principalId);
			} else if (isUsableDashboardRecord(record, buster, Date.now())) {
				try {
					hydrate(queryClient, record.state);
				} catch {
					void deleteDashboardRecord(principalId);
				}
			} else if (record !== undefined) {
				void deleteDashboardRecord(principalId);
			}
			clearTimeout(timer);
			release();
			void deleteOtherPrincipalRecords(principalId);
		})();
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [enabled, queryClient, principalId, buster]);

	useEffect(() => {
		if (!enabled || !restored) return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const flush = () => {
			timer = null;
			const state = dehydrate(queryClient, {
				shouldDehydrateQuery: shouldPersistQuery,
				shouldDehydrateMutation: () => false,
			});
			void writeDashboardRecord(principalId, {
				buster,
				savedAt: Date.now(),
				state,
			});
		};
		const schedule = () => {
			if (timer === null) timer = setTimeout(flush, PERSIST_THROTTLE_MS);
		};
		const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
			if (
				event.type !== "updated" ||
				!isPersistedDashboardQueryKey(event.query.queryKey)
			) {
				return;
			}
			if (event.action.type === "success") {
				schedule();
			} else if (
				event.action.type === "error" &&
				isRefusal(event.action.error)
			) {
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
				// Reset only while a snapshot is shown: resetting an empty query
				// refetches into the same refusal and would loop.
				const shown = queryClient
					.getQueryCache()
					.findAll({ queryKey: [WALLET_DASHBOARD_QUERY_KEY] })
					.some((query) => query.state.data !== undefined);
				if (shown) purgeSnapshot(queryClient, principalId);
				else void deleteDashboardRecord(principalId);
			}
		});
		// A phone lock or tab switch may be the last chance to write before the
		// browser freezes or discards the page.
		const flushNow = () => {
			if (timer !== null) {
				clearTimeout(timer);
				flush();
			}
		};
		const onVisibility = () => {
			if (document.visibilityState === "hidden") flushNow();
		};
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("pagehide", flushNow);
		return () => {
			unsubscribe();
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("pagehide", flushNow);
			flushNow();
		};
	}, [enabled, restored, queryClient, principalId, buster]);

	return restored ? children : fallback;
}
