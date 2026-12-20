// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/_memo`
 * Purpose: One process-wide stale-while-revalidate memo for the composed
 *   cognition bundle, so a session start never waits on hub reads (task.1791071187).
 * Scope: Pure caching policy over an injected `compute`. No IO of its own.
 * Invariants:
 *   - PRINCIPAL_AGNOSTIC: the bundle is identical for every caller, so entries are
 *     keyed by public origin only, never by principal.
 *   - FRESH_THEN_STALE: an entry younger than `freshMs` is served as is; one younger
 *     than `staleMs` is served while ONE background refresh runs; older entries or
 *     none wait for a compute.
 *   - SINGLE_FLIGHT: concurrent misses and refreshes for one origin share one compute.
 *   - LAST_GOOD_ON_FAILURE: a failed compute serves the last good entry when one
 *     exists; with none it rejects, as the route did before this memo.
 *   - BOUNDED_KEYS: at most `maxKeys` origins are held; storing a new one evicts the
 *     oldest, so client-sent forwarded hosts cannot grow the heap.
 * Side-effects: global (one memo map per process via processSingleton)
 * Links: https://poly.cognidao.org/knowledge/poly-cognition-expert, work/items/task.1791071187
 * @internal
 */

import { processSingleton } from "@/shared/util/process-singleton";

export const COGNITION_MEMO_FRESH_MS = 30_000;
export const COGNITION_MEMO_STALE_MS = 300_000;
export const COGNITION_MEMO_MAX_KEYS = 8;

export type MemoServe = "fresh" | "stale" | "miss" | "last_good";

interface MemoEntry<T> {
	readonly value: T;
	readonly at: number;
}

export interface BundleMemo<T> {
	get(
		key: string,
		compute: () => Promise<T>,
		onRefreshError?: (error: unknown) => void,
	): Promise<{ value: T; served: MemoServe; ageMs: number }>;
}

export function createBundleMemo<T>(options: {
	freshMs: number;
	staleMs: number;
	maxKeys: number;
	now?: () => number;
}): BundleMemo<T> {
	const now = options.now ?? Date.now;
	const entries = new Map<string, MemoEntry<T>>();
	const pending = new Map<string, Promise<T>>();

	const run = (key: string, compute: () => Promise<T>): Promise<T> => {
		const existing = pending.get(key);
		if (existing) return existing;
		const flight = compute()
			.then((value) => {
				entries.delete(key);
				entries.set(key, { value, at: now() });
				while (entries.size > options.maxKeys) {
					const oldest = entries.keys().next().value;
					if (oldest === undefined) break;
					entries.delete(oldest);
				}
				return value;
			})
			.finally(() => {
				pending.delete(key);
			});
		pending.set(key, flight);
		return flight;
	};

	return {
		async get(key, compute, onRefreshError) {
			const entry = entries.get(key);
			const ageMs = entry ? now() - entry.at : Number.POSITIVE_INFINITY;
			if (entry && ageMs < options.freshMs) {
				return { value: entry.value, served: "fresh", ageMs };
			}
			if (entry && ageMs < options.staleMs) {
				run(key, compute).catch((error) => onRefreshError?.(error));
				return { value: entry.value, served: "stale", ageMs };
			}
			try {
				const value = await run(key, compute);
				return { value, served: "miss", ageMs: 0 };
			} catch (error) {
				if (entry) return { value: entry.value, served: "last_good", ageMs };
				throw error;
			}
		},
	};
}

const MEMO_KEY = "cognition.bundle-memo";

/** The process-wide memo the route uses. */
export function cognitionBundleMemo<T>(): BundleMemo<T> {
	return processSingleton(MEMO_KEY, () =>
		createBundleMemo<T>({
			freshMs: COGNITION_MEMO_FRESH_MS,
			staleMs: COGNITION_MEMO_STALE_MS,
			maxKeys: COGNITION_MEMO_MAX_KEYS,
		}),
	);
}
