// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Request-local timing for one selector query; null means unavailable, never zero. */
export type SelectorFailurePhase =
	| "acquire"
	| "query"
	| "validation"
	| "release";
export interface SelectorTiming {
	pool_wait_ms: number | null;
	query_ms: number | null;
	query_started: boolean;
	query_ok: boolean;
	failure_phase: SelectorFailurePhase | null;
	dependency_reason: "timeout" | "capacity" | "connection" | "other" | null;
}

/** Runs one selector on a leased connection; returns it before any provider IO. */
export type WithSelectorConnection<Query> = <T>(
	run: (executor: { execute(query: Query): Promise<unknown> }) => Promise<T>,
	observe: (timing: SelectorTiming) => void,
) => Promise<T>;
