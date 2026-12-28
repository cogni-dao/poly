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
 *   - FRESH_THEN_STALE: an entry younger than `effectiveFreshMs` (shorter
 *     `degradedFreshMs` for transiently degraded entries) is served as is; one
 *     younger than `staleMs` is served while at most ONE background refresh runs
 *     per `effectiveFreshMs` cooldown; older entries or none wait for a compute.
 *   - SINGLE_FLIGHT: concurrent misses and refreshes for one origin share one
 *     compute. An expired foreground caller joining an in-flight background
 *     refresh waits at most `foregroundJoinWaitMs` when `entry` exists, then
 *     serves `last_good` instead of blocking past the session fetch timeout.
 *   - LAST_GOOD_ON_FAILURE: a failed compute serves the last good entry when one
 *     exists; with none it rejects, as the route did before this memo.
 *   - BOUNDED_KEYS: at most `maxKeys` origins are held; retry timestamps live on
 *     the entry itself so evicting the oldest entry bounds all state.
 * Side-effects: global (one memo map per process via processSingleton)
 * Links: https://poly.cognidao.org/knowledge/poly-cognition-expert, work/items/task.1791071187, work/items/task.1791071384
 * @internal
 */

import { processSingleton } from "@/shared/util/process-singleton";

export const COGNITION_MEMO_FRESH_MS = 30_000;
export const COGNITION_MEMO_DEGRADED_FRESH_MS = 5_000;
export const COGNITION_MEMO_STALE_MS = 300_000;
export const COGNITION_MEMO_FOREGROUND_JOIN_WAIT_MS = 2_400;
export const COGNITION_MEMO_MAX_KEYS = 8;

export type MemoServe = "fresh" | "stale" | "miss" | "last_good";

export interface MemoComputeContext {
	readonly isBackgroundRefresh: boolean;
}

interface MemoEntry<T> {
	readonly value: T;
	readonly at: number;
	lastRefreshAttemptAt?: number;
}

interface PendingFlight<T> {
	readonly promise: Promise<T>;
	readonly isBackground: boolean;
}

export interface BundleMemo<T> {
	get(
		key: string,
		compute: (context: MemoComputeContext) => Promise<T>,
		onRefreshError?: (error: unknown) => void,
	): Promise<{ value: T; served: MemoServe; ageMs: number }>;
}

export function createBundleMemo<T>(options: {
	freshMs: number;
	staleMs: number;
	maxKeys: number;
	degradedFreshMs?: number;
	isDegraded?: (value: T) => boolean;
	foregroundJoinWaitMs?: number;
	now?: () => number;
}): BundleMemo<T> {
	const now = options.now ?? Date.now;
	const entries = new Map<string, MemoEntry<T>>();
	const pending = new Map<string, PendingFlight<T>>();

	const effectiveFreshMs = (value: T): number =>
		options.isDegraded?.(value)
			? (options.degradedFreshMs ?? options.freshMs)
			: options.freshMs;

	const run = (
		key: string,
		compute: (context: MemoComputeContext) => Promise<T>,
		isBackground: boolean,
	): Promise<T> => {
		const existing = pending.get(key);
		if (existing) return existing.promise;
		const existingEntry = entries.get(key);
		if (existingEntry && isBackground) {
			existingEntry.lastRefreshAttemptAt = now();
		}
		const flight = compute({ isBackgroundRefresh: isBackground })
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
				if (pending.get(key)?.promise === flight) {
					pending.delete(key);
				}
			});
		pending.set(key, { promise: flight, isBackground });
		return flight;
	};

	const joinBackgroundOrLastGood = async (
		entry: MemoEntry<T>,
		flight: Promise<T>,
		ageMs: number,
		waitMs: number,
	): Promise<{ value: T; served: MemoServe; ageMs: number }> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const settled = await Promise.race([
				flight.then(
					(value) => ({ ok: true as const, value }),
					() => ({ ok: false as const }),
				),
				new Promise<{ ok: false }>((resolve) => {
					timer = setTimeout(() => resolve({ ok: false }), waitMs);
				}),
			]);
			if (settled.ok) {
				return { value: settled.value, served: "miss", ageMs: 0 };
			}
			return { value: entry.value, served: "last_good", ageMs };
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};

	return {
		async get(key, compute, onRefreshError) {
			const entry = entries.get(key);
			const currentTime = now();
			const ageMs = entry ? currentTime - entry.at : Number.POSITIVE_INFINITY;
			if (entry) {
				const freshLimit = effectiveFreshMs(entry.value);
				if (ageMs < freshLimit) {
					return { value: entry.value, served: "fresh", ageMs };
				}
				if (ageMs < options.staleMs) {
					const lastAttempt = entry.lastRefreshAttemptAt ?? entry.at;
					if (!pending.has(key) && currentTime - lastAttempt >= freshLimit) {
						run(key, compute, true).catch((error) => onRefreshError?.(error));
					}
					return { value: entry.value, served: "stale", ageMs };
				}
			}
			const existing = pending.get(key);
			if (
				entry &&
				existing?.isBackground &&
				options.foregroundJoinWaitMs !== undefined
			) {
				return joinBackgroundOrLastGood(
					entry,
					existing.promise,
					ageMs,
					options.foregroundJoinWaitMs,
				);
			}
			try {
				const value = await run(key, compute, false);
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
export function cognitionBundleMemo<T>(options?: {
	isDegraded?: (value: T) => boolean;
}): BundleMemo<T> {
	return processSingleton(MEMO_KEY, () =>
		createBundleMemo<T>({
			freshMs: COGNITION_MEMO_FRESH_MS,
			degradedFreshMs: COGNITION_MEMO_DEGRADED_FRESH_MS,
			staleMs: COGNITION_MEMO_STALE_MS,
			foregroundJoinWaitMs: COGNITION_MEMO_FOREGROUND_JOIN_WAIT_MS,
			maxKeys: COGNITION_MEMO_MAX_KEYS,
			...(options?.isDegraded ? { isDegraded: options.isDegraded } : {}),
		}),
	);
}
