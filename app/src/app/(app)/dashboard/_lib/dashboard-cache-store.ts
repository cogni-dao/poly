// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_lib/dashboard-cache-store`
 * Purpose: Saves the owner's last dashboard reads in this browser so a reload,
 *   a revisit or a phone resume paints the last saved snapshot at once while
 *   the live read refreshes it.
 * Scope: Browser-only IndexedDB record per principal. No network, no React.
 * Invariants:
 *   - ONE_RECORD_PER_PRINCIPAL: the record key names the signed-in principal;
 *     restoring for one principal deletes every other principal's record, so a
 *     shared browser never shows one owner's wallet to another.
 *   - BUILD_BUSTED: a record from another build or schema version is dropped,
 *     never hydrated, so a payload shape change cannot reach a component.
 *   - BOUNDED_AGE: a record older than DASHBOARD_CACHE_MAX_AGE_MS is dropped.
 *   - SIGNED_OUT_HOLDS_NOTHING: the signed-out home page deletes every
 *     record, so sign-out (which lands there) leaves no wallet data behind.
 *   - FAIL_OPEN: any storage error behaves like an empty cache; the live reads
 *     are unaffected.
 * Side-effects: IO (IndexedDB)
 * Links: ../_hooks/DashboardCacheBoundary.tsx, ../../../(public)/ClearDashboardCache.tsx
 * @public
 */

import type { DehydratedState } from "@tanstack/react-query";

/** Saved reads older than this are dropped instead of painted. */
export const DASHBOARD_CACHE_MAX_AGE_MS = 12 * 60 * 60_000;

/** Bump when a persisted query's data shape changes without a build change. */
const SCHEMA_VERSION = 1;

const DB_NAME = "poly-dashboard-cache";
const STORE_NAME = "records";
const KEY_PREFIX = "dashboard:";

export type DashboardCacheRecord = {
	buster: string;
	savedAt: number;
	state: DehydratedState;
};

export function dashboardCacheKey(principalId: string): string {
	return `${KEY_PREFIX}${principalId}`;
}

export function dashboardCacheBuster(buildId: string): string {
	return `${buildId}:v${SCHEMA_VERSION}`;
}

/** Pure admission check for a stored record. */
export function isUsableDashboardRecord(
	record: unknown,
	buster: string,
	nowMs: number,
): record is DashboardCacheRecord {
	if (!record || typeof record !== "object") return false;
	const candidate = record as Partial<DashboardCacheRecord>;
	return (
		candidate.buster === buster &&
		typeof candidate.savedAt === "number" &&
		nowMs - candidate.savedAt < DASHBOARD_CACHE_MAX_AGE_MS &&
		candidate.savedAt <= nowMs + 60_000 &&
		typeof candidate.state === "object" &&
		candidate.state !== null &&
		Array.isArray(candidate.state.queries)
	);
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
		if (typeof indexedDB === "undefined") {
			reject(new Error("indexedDB unavailable"));
			return;
		}
		const request = indexedDB.open(DB_NAME, 1);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(STORE_NAME)) {
				request.result.createObjectStore(STORE_NAME);
			}
		};
		request.onsuccess = () => {
			const db = request.result;
			// iOS Safari closes IndexedDB connections of backgrounded pages; the
			// next read or write after a resume must reopen instead of failing.
			db.onclose = () => {
				dbPromise = null;
			};
			db.onversionchange = () => {
				db.close();
				dbPromise = null;
			};
			resolve(db);
		};
		request.onerror = () => reject(request.error);
		request.onblocked = () => reject(new Error("indexedDB open blocked"));
	});
	dbPromise.catch(() => {
		dbPromise = null;
	});
	return dbPromise;
}

function run<T>(
	mode: IDBTransactionMode,
	op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
	return openDb().then(
		(db) =>
			new Promise<T>((resolve, reject) => {
				let request: IDBRequest<T>;
				try {
					request = op(
						db.transaction(STORE_NAME, mode).objectStore(STORE_NAME),
					);
				} catch (error) {
					// A closed connection throws here; drop it so the next call reopens.
					dbPromise = null;
					reject(error);
					return;
				}
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			}),
	);
}

export async function readDashboardRecord(
	principalId: string,
): Promise<unknown> {
	try {
		return await run("readonly", (store) =>
			store.get(dashboardCacheKey(principalId)),
		);
	} catch {
		return undefined;
	}
}

export async function writeDashboardRecord(
	principalId: string,
	record: DashboardCacheRecord,
): Promise<void> {
	try {
		await run("readwrite", (store) =>
			store.put(record, dashboardCacheKey(principalId)),
		);
	} catch {
		// FAIL_OPEN: quota or private-mode errors only cost the next fast paint.
	}
}

export async function deleteDashboardRecord(
	principalId: string,
): Promise<void> {
	try {
		await run("readwrite", (store) =>
			store.delete(dashboardCacheKey(principalId)),
		);
	} catch {
		// FAIL_OPEN
	}
}

/** Deletes every saved record that does not belong to `principalId`. */
export async function deleteOtherPrincipalRecords(
	principalId: string,
): Promise<void> {
	try {
		const keep = dashboardCacheKey(principalId);
		const keys = await run("readonly", (store) => store.getAllKeys());
		await Promise.all(
			keys
				.filter(
					(key): key is string =>
						typeof key === "string" &&
						key.startsWith(KEY_PREFIX) &&
						key !== keep,
				)
				.map((key) => run("readwrite", (store) => store.delete(key))),
		);
	} catch {
		// FAIL_OPEN
	}
}

/** Deletes every saved dashboard record in this browser. */
export async function deleteAllDashboardRecords(): Promise<void> {
	try {
		const keys = await run("readonly", (store) => store.getAllKeys());
		await Promise.all(
			keys
				.filter(
					(key): key is string =>
						typeof key === "string" && key.startsWith(KEY_PREFIX),
				)
				.map((key) => run("readwrite", (store) => store.delete(key))),
		);
	} catch {
		// FAIL_OPEN
	}
}
