// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/cancel-latency`
 * Purpose: task.1791071079 — the cancel-latency measure. A resting quote is
 *   exposed from the book frame that makes it stale until the venue acknowledges
 *   its cancel (`frame_to_ack_ms` on `poly.quote_session.cancel_timing`). This
 *   module turns the newest samples into n, p50 and p95. The p95 is the maker
 *   config's `cancelP95Ms`; the offset h it implies is pricing policy and lives
 *   only in the planner (market-maker-pricing-engine, version 1 rule 2).
 * Scope: Pure functions and constants over parsed log records. No imports, IO,
 *   clock or env, so a script can load this file directly.
 * Invariants:
 *   - NEWEST_WINDOW: the summary reads the newest `CANCEL_LATENCY_WINDOW` (50)
 *     samples, in the order given (oldest first).
 *   - TOO_FEW_IS_UNKNOWN: under `CANCEL_LATENCY_MIN_SAMPLES` (20) samples, p50
 *     and p95 are null, never a guess.
 *   - FAILED_IS_CENSORED: a cancel that left the quote resting is a sample of
 *     `Infinity`, never dropped; a percentile that lands on one is null
 *     (unknown is unavailable, never zero). Three failures in 50 null the p95.
 *   - ONE_BUILD: samples come from lines stamped with one build
 *     (`implementation_revision`); other builds and unstamped lines are dropped
 *     and counted.
 *   - MEASURE_NOT_POLICY: no offset, no refusal reason. h has one home, the
 *     planner (task.1791071076).
 * Side-effects: none
 * Links: https://poly.cognidao.org/work/items/task.1791071079,
 *   https://poly.cognidao.org/knowledge/market-maker-pricing-engine
 * @public
 */

/** The summary reads at most this many newest samples. */
export const CANCEL_LATENCY_WINDOW = 50;

/** Fewer samples than this give a null p50 and p95. */
export const CANCEL_LATENCY_MIN_SAMPLES = 20;

/** A cancel that left the quote resting: its exposure has no end yet. */
export const CENSORED_CANCEL_MS = Number.POSITIVE_INFINITY;

export interface CancelLatencySummary {
	/** Samples in the newest window, censored ones included. */
	readonly n: number;
	/** Censored samples (failed cancels) in that window. */
	readonly censored: number;
	readonly p50Ms: number | null;
	readonly p95Ms: number | null;
}

/**
 * Nearest-rank percentile of an ascending array: the smallest value with at
 * least `q` of the samples at or under it. Never interpolates, so it is always
 * an observed latency; a rank that lands on a censored sample is null.
 */
export function nearestRankPercentile(
	ascending: readonly number[],
	q: number,
): number | null {
	if (ascending.length === 0) return null;
	const rank = Math.max(1, Math.ceil(q * ascending.length));
	const value = ascending[Math.min(rank, ascending.length) - 1];
	return value === undefined || !Number.isFinite(value) ? null : value;
}

/**
 * n, p50 and p95 of the newest `window` samples (input oldest first). A sample
 * is a frame-to-ack time in ms, or `CENSORED_CANCEL_MS` for a failed cancel.
 * NaN and negative values are dropped before the window is taken.
 */
export function summarizeCancelLatency(
	samplesMs: readonly number[],
	options: { window?: number; minSamples?: number } = {},
): CancelLatencySummary {
	const window = options.window ?? CANCEL_LATENCY_WINDOW;
	const minSamples = options.minSamples ?? CANCEL_LATENCY_MIN_SAMPLES;
	const valid = samplesMs.filter((value) => !Number.isNaN(value) && value >= 0);
	const newest = valid.slice(Math.max(0, valid.length - window));
	const censored = newest.filter((value) => !Number.isFinite(value)).length;
	if (newest.length < minSamples) {
		return { n: newest.length, censored, p50Ms: null, p95Ms: null };
	}
	const ascending = [...newest].sort((a, b) => a - b);
	return {
		n: newest.length,
		censored,
		p50Ms: nearestRankPercentile(ascending, 0.5),
		p95Ms: nearestRankPercentile(ascending, 0.95),
	};
}

/** The `poly.quote_session.cancel_timing` event name (EVENT_NAMES repeats it). */
export const CANCEL_TIMING_EVENT = "poly.quote_session.cancel_timing";

/** Cancel paths whose quote a book frame made stale or unsafe. */
const SAMPLE_PATHS: ReadonlySet<unknown> = new Set(["replace", "blocked"]);

/** Feed wakes (book frames and game state); internal wakes carry no frame. */
const SAMPLE_TRIGGER = "book_change";

export interface CancelLatencySelection<T> {
	/** Stale-quote cancels of the build, oldest first, with their sample. */
	readonly samples: ReadonlyArray<{ readonly record: T; readonly ms: number }>;
	/** Every cancel_timing line of the build and account, sampled or not. */
	readonly buildRecords: readonly T[];
	/** cancel_timing lines written by another build, or with no build stamp. */
	readonly droppedOtherBuild: number;
	/** cancel_timing lines of another billing account. */
	readonly droppedOtherAccount: number;
}

/**
 * Pick the stale-quote samples of ONE build from parsed log records (oldest
 * first). The job leader can run an older build than `/version` for minutes
 * after a flight, so every sample must carry the build that wrote it
 * (`implementation_revision`). `buildSha` matches exactly, or as a prefix of
 * at least 7 characters. A cancel that left the quote resting is censored.
 */
export function selectCancelLatencySamples<T extends Record<string, unknown>>(
	records: readonly T[],
	filter: {
		buildSha: string;
		billingAccountId?: string | null;
		includePaths?: readonly string[];
	},
): CancelLatencySelection<T> {
	const want = filter.buildSha.toLowerCase();
	if (want.length < 7) throw new Error("buildSha needs at least 7 characters");
	const allowedPaths: ReadonlySet<unknown> = filter.includePaths
		? new Set(filter.includePaths)
		: SAMPLE_PATHS;
	let droppedOtherBuild = 0;
	let droppedOtherAccount = 0;
	const samples: Array<{ record: T; ms: number }> = [];
	const buildRecords: T[] = [];
	for (const record of records) {
		if (record.event !== CANCEL_TIMING_EVENT) continue;
		const build = record.implementation_revision;
		if (typeof build !== "string" || !build.toLowerCase().startsWith(want)) {
			droppedOtherBuild += 1;
			continue;
		}
		if (
			filter.billingAccountId &&
			record.billing_account_id !== filter.billingAccountId
		) {
			droppedOtherAccount += 1;
			continue;
		}
		buildRecords.push(record);
		if (!allowedPaths.has(record.path)) continue;
		if (record.trigger_reason !== SAMPLE_TRIGGER) continue;
		if (record.still_owned === true) {
			samples.push({ record, ms: CENSORED_CANCEL_MS });
			continue;
		}
		const ms = record.frame_to_ack_ms;
		if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
			samples.push({ record, ms });
		}
	}
	return { samples, buildRecords, droppedOtherBuild, droppedOtherAccount };
}
