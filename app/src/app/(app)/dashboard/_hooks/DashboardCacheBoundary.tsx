// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_hooks/DashboardCacheBoundary`
 * Purpose: Paints the owner's last saved dashboard reads before the first
 *   render of the cards, then keeps that saved copy current, so a reload, a
 *   revisit or a phone resume never starts from a blank page.
 * Scope: Restores and saves an allowlisted slice of the shared React Query
 *   cache. Does not fetch; every card still runs its own live query, which
 *   refreshes the restored data in the background (restored data is stale).
 * Invariants:
 *   - RESTORE_BEFORE_MOUNT: children mount only after the saved record was
 *     hydrated (or RESTORE_TIMEOUT_MS passed), so cards render saved data on
 *     their first paint instead of a skeleton, and no query fires twice.
 *   - NEWER_WINS: `hydrate` never replaces a newer in-memory or server-hydrated
 *     entry with an older saved one.
 *   - PERSIST_ALLOWLIST: only account reads whose staleness is shown to the
 *     owner are saved. Algorithm controls are excluded: their ENABLED/STALLED
 *     state is time-derived and the page already server-prefetches them.
 *   - SUCCESS_ONLY: only successful reads are saved; errors and pending
 *     queries never reach storage.
 * Side-effects: IO (IndexedDB via dashboard-cache-store)
 * Links: ../_lib/dashboard-cache-store.ts, ./useWalletDashboard.tsx
 * @public
 */

"use client";

import {
	dehydrate,
	hydrate,
	type Query,
	type QueryKey,
	useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import {
	dashboardCacheBuster,
	deleteDashboardRecord,
	deleteOtherPrincipalRecords,
	isUsableDashboardRecord,
	readDashboardRecord,
	writeDashboardRecord,
} from "../_lib/dashboard-cache-store";
import { MARKET_DELTAS_QUERY_KEY } from "./useMarketDeltas";
import { WALLET_DASHBOARD_QUERY_KEY } from "./useWalletDashboard";

/** Upper bound on how long a slow storage read may hold the first paint. */
const RESTORE_TIMEOUT_MS = 300;
/** Coalesces bursts of query successes into one storage write. */
const PERSIST_THROTTLE_MS = 1_000;

const PERSISTED_KEY_ROOTS: ReadonlySet<string> = new Set([
	WALLET_DASHBOARD_QUERY_KEY,
	MARKET_DELTAS_QUERY_KEY,
	"poly-maker-activity",
	"poly-wallet-status",
]);

export function isPersistedDashboardQueryKey(queryKey: QueryKey): boolean {
	const root = queryKey[0];
	return typeof root === "string" && PERSISTED_KEY_ROOTS.has(root);
}

function shouldPersistQuery(query: Query): boolean {
	return (
		query.state.status === "success" &&
		isPersistedDashboardQueryKey(query.queryKey)
	);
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
	const [restored, setRestored] = useState(false);
	const buster = dashboardCacheBuster(buildId);

	useEffect(() => {
		let cancelled = false;
		const release = () => {
			if (!cancelled) setRestored(true);
		};
		const timer = setTimeout(release, RESTORE_TIMEOUT_MS);
		void (async () => {
			const record = await readDashboardRecord(principalId);
			if (cancelled) return;
			if (isUsableDashboardRecord(record, buster, Date.now())) {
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
	}, [queryClient, principalId, buster]);

	useEffect(() => {
		if (!restored) return;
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
				event.type === "updated" &&
				event.action.type === "success" &&
				isPersistedDashboardQueryKey(event.query.queryKey)
			) {
				schedule();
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
	}, [restored, queryClient, principalId, buster]);

	return restored ? children : fallback;
}
