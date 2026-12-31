// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/cancel-telemetry`
 * Purpose: Account-level cancel-latency aggregator and disjoint `serviceDb`
 *   persistence for `poly_maker_quant_telemetry` (`story.5043` Task B).
 * Scope: Runtime telemetry aggregation and disjoint `serviceDb` upserts.
 *   Never imported by pure `market-maker/index.ts` or `planner/`.
 * Invariants:
 *   - NON_BLOCKING_LOGGER_PATH: `record()` is synchronous, bounded to 50
 *     samples, and coalesces DB writes asynchronously so quoting never stalls.
 *   - POST_RESTART_NUMERIC_GUARD: Same-build same-night restarts with `< 20`
 *     samples preserve all four existing numeric cancel columns.
 *   - DISJOINT_TELEMETRY_WRITERS: Cancel upserts touch only `cancel_*` columns;
 *     markout breach upserts touch only `markout_breach_*` columns.
 *   - NOON_UTC_ROLLOVER: Resets in-memory samples at `12:00Z` rollover.
 * Links: story.5043, task.1791071099
 * @public
 */

import type { Database } from "@cogni/db-client";
import { polyMakerQuantTelemetry } from "@cogni/db-schema/copy-trade";
import { sql } from "drizzle-orm";
import { computeMakerNightStartMs } from "@/features/algorithms/market-maker";
import {
	CANCEL_LATENCY_WINDOW,
	CANCEL_TIMING_EVENT,
	selectCancelLatencySamples,
	summarizeCancelLatency,
} from "@/features/trading";

export const MAKER_TELEMETRY_ALGORITHM_ID =
	"poly.market-maker.two-sided" as const;
export const CANCEL_INCLUDE_PATHS = ["replace", "blocked", "eager"] as const;
export const CANCEL_MIN_PRESERVE_SAMPLES = 20;
export const DEFAULT_CANCEL_FLUSH_DEBOUNCE_MS = 20_000;
export const DEFAULT_CANCEL_REFRESH_INTERVAL_MS = 300_000;

export interface CancelTelemetryUpsertInput {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId?: string;
	readonly buildSha: string;
	readonly sampleCount: number;
	readonly censoredCount: number;
	readonly p50Ms: number | null;
	readonly p95Ms: number | null;
	readonly observedAt: Date;
	readonly nightStartMs: number;
}

export interface CancelObservedAtRefreshInput {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId?: string;
	readonly buildSha: string;
	readonly observedAt: Date;
	readonly nightStartMs: number;
}

export interface MarkoutBreachUpsertInput {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId?: string;
	readonly nightStartMs: number;
	readonly buildSha: string;
	readonly reason: string;
	readonly observedAt: Date;
}

export interface MakerQuantTelemetryStore {
	upsertCancelTelemetry(input: CancelTelemetryUpsertInput): Promise<void>;
	refreshCancelObservedAt(input: CancelObservedAtRefreshInput): Promise<void>;
	upsertMarkoutBreachTelemetry(input: MarkoutBreachUpsertInput): Promise<void>;
}

/**
 * Service-role telemetry store with two disjoint `ON CONFLICT DO UPDATE` writers.
 */
export function createMakerQuantTelemetryStore(
	db: Database,
): MakerQuantTelemetryStore {
	return {
		async upsertCancelTelemetry(input) {
			const algorithmId = input.algorithmId ?? MAKER_TELEMETRY_ALGORITHM_ID;
			const observedAtIso = input.observedAt.toISOString();
			const nightStartIso = new Date(input.nightStartMs).toISOString();
			const preserveExisting = sql`(
				${polyMakerQuantTelemetry.cancelBuildSha} = EXCLUDED.cancel_build_sha
				AND ${polyMakerQuantTelemetry.cancelObservedAt} >= ${nightStartIso}::timestamptz
				AND EXCLUDED.cancel_sample_count < ${CANCEL_MIN_PRESERVE_SAMPLES}
				AND ${polyMakerQuantTelemetry.cancelSampleCount} IS NOT NULL
				AND (
					${polyMakerQuantTelemetry.cancelSampleCount} >= ${CANCEL_MIN_PRESERVE_SAMPLES}
					OR ${polyMakerQuantTelemetry.cancelSampleCount} >= EXCLUDED.cancel_sample_count
				)
			)`;

			await db.execute(sql`
				INSERT INTO poly_maker_quant_telemetry (
					billing_account_id,
					environment,
					algorithm_id,
					cancel_build_sha,
					cancel_sample_count,
					cancel_censored_count,
					cancel_p50_ms,
					cancel_p95_ms,
					cancel_observed_at
				)
				VALUES (
					${input.billingAccountId},
					${input.environment},
					${algorithmId},
					${input.buildSha},
					${input.sampleCount},
					${input.censoredCount},
					${input.p50Ms},
					${input.p95Ms},
					${observedAtIso}::timestamptz
				)
				ON CONFLICT (billing_account_id, environment, algorithm_id)
				DO UPDATE SET
					cancel_build_sha = EXCLUDED.cancel_build_sha,
					cancel_sample_count = CASE
						WHEN ${preserveExisting} THEN ${polyMakerQuantTelemetry.cancelSampleCount}
						ELSE EXCLUDED.cancel_sample_count
					END,
					cancel_censored_count = CASE
						WHEN ${preserveExisting} THEN ${polyMakerQuantTelemetry.cancelCensoredCount}
						ELSE EXCLUDED.cancel_censored_count
					END,
					cancel_p50_ms = CASE
						WHEN ${preserveExisting} THEN ${polyMakerQuantTelemetry.cancelP50Ms}
						ELSE EXCLUDED.cancel_p50_ms
					END,
					cancel_p95_ms = CASE
						WHEN ${preserveExisting} THEN ${polyMakerQuantTelemetry.cancelP95Ms}
						ELSE EXCLUDED.cancel_p95_ms
					END,
					cancel_observed_at = GREATEST(
						COALESCE(${polyMakerQuantTelemetry.cancelObservedAt}, EXCLUDED.cancel_observed_at),
						EXCLUDED.cancel_observed_at
					)
			`);
		},

		async refreshCancelObservedAt(input) {
			const algorithmId = input.algorithmId ?? MAKER_TELEMETRY_ALGORITHM_ID;
			const observedAtIso = input.observedAt.toISOString();
			const nightStartIso = new Date(input.nightStartMs).toISOString();
			await db.execute(sql`
				UPDATE poly_maker_quant_telemetry
				SET cancel_observed_at = ${observedAtIso}::timestamptz
				WHERE billing_account_id = ${input.billingAccountId}
					AND environment = ${input.environment}
					AND algorithm_id = ${algorithmId}
					AND cancel_build_sha = ${input.buildSha}
					AND cancel_observed_at >= ${nightStartIso}::timestamptz
			`);
		},

		async upsertMarkoutBreachTelemetry(input) {
			const algorithmId = input.algorithmId ?? MAKER_TELEMETRY_ALGORITHM_ID;
			const observedAtIso = input.observedAt.toISOString();
			await db.execute(sql`
				INSERT INTO poly_maker_quant_telemetry (
					billing_account_id,
					environment,
					algorithm_id,
					markout_breach_night_start_ms,
					markout_breach_build_sha,
					markout_breach_reason,
					markout_breach_observed_at
				)
				VALUES (
					${input.billingAccountId},
					${input.environment},
					${algorithmId},
					${input.nightStartMs},
					${input.buildSha},
					${input.reason},
					${observedAtIso}::timestamptz
				)
				ON CONFLICT (billing_account_id, environment, algorithm_id)
				DO UPDATE SET
					markout_breach_night_start_ms = EXCLUDED.markout_breach_night_start_ms,
					markout_breach_build_sha = EXCLUDED.markout_breach_build_sha,
					markout_breach_reason = EXCLUDED.markout_breach_reason,
					markout_breach_observed_at = EXCLUDED.markout_breach_observed_at
			`);
		},
	};
}

export interface MakerCancelTelemetryAggregator {
	record(logRecord: Record<string, unknown>): void;
	refreshObservedAt(billingAccountId?: string): Promise<void>;
	flush(): Promise<void>;
	stop(): Promise<void>;
}

interface AccountCancelBuffer {
	nightStartMs: number;
	samples: number[];
	dirty: boolean;
	debounceTimer: ReturnType<typeof setTimeout> | null;
	inFlight: Promise<void> | null;
}

export function createMakerCancelTelemetryAggregator(deps: {
	readonly environment: string;
	readonly buildSha: string;
	readonly store: Pick<
		MakerQuantTelemetryStore,
		"upsertCancelTelemetry" | "refreshCancelObservedAt"
	>;
	readonly now?: () => number;
	readonly flushDebounceMs?: number;
	readonly refreshIntervalMs?: number;
	readonly onError?: (err: unknown) => void;
}): MakerCancelTelemetryAggregator {
	const now = deps.now ?? Date.now;
	const flushDebounceMs = Math.max(
		0,
		deps.flushDebounceMs ?? DEFAULT_CANCEL_FLUSH_DEBOUNCE_MS,
	);
	const refreshIntervalMs =
		deps.refreshIntervalMs ?? DEFAULT_CANCEL_REFRESH_INTERVAL_MS;
	const accounts = new Map<string, AccountCancelBuffer>();
	let stopped = false;
	let stopPromise: Promise<void> | null = null;

	const clearDebounceTimer = (buf: AccountCancelBuffer) => {
		if (buf.debounceTimer !== null) {
			clearTimeout(buf.debounceTimer);
			buf.debounceTimer = null;
		}
	};

	const getBuffer = (billingAccountId: string, nowMs: number) => {
		const nightStartMs = computeMakerNightStartMs(nowMs);
		let buf = accounts.get(billingAccountId);
		if (!buf) {
			buf = {
				nightStartMs,
				samples: [],
				dirty: false,
				debounceTimer: null,
				inFlight: null,
			};
			accounts.set(billingAccountId, buf);
		} else if (buf.nightStartMs !== nightStartMs) {
			buf.nightStartMs = nightStartMs;
			buf.samples = [];
			buf.dirty = false;
		}
		return buf;
	};

	const startFlushNow = (
		billingAccountId: string,
		allowDuringStop: boolean,
	) => {
		if (stopped && !allowDuringStop) return;
		const buf = accounts.get(billingAccountId);
		if (!buf || buf.inFlight || !buf.dirty) return;
		clearDebounceTimer(buf);
		buf.dirty = false;

		let run: Promise<void> | null = null;
		run = (async () => {
			try {
				const currentMs = now();
				const nightStartMs = computeMakerNightStartMs(currentMs);
				if (buf.nightStartMs !== nightStartMs) {
					buf.nightStartMs = nightStartMs;
					buf.samples = [];
				}
				if (buf.samples.length === 0) return;
				const summary = summarizeCancelLatency(buf.samples);
				try {
					await deps.store.upsertCancelTelemetry({
						billingAccountId,
						environment: deps.environment,
						buildSha: deps.buildSha,
						sampleCount: summary.n,
						censoredCount: summary.censored,
						p50Ms: summary.p50Ms,
						p95Ms: summary.p95Ms,
						observedAt: new Date(currentMs),
						nightStartMs: buf.nightStartMs,
					});
				} catch (err) {
					deps.onError?.(err);
				}
			} finally {
				if (buf.inFlight === run) {
					buf.inFlight = null;
					if (buf.dirty && !stopped) {
						scheduleDebouncedFlush(billingAccountId);
					}
				}
			}
		})();

		buf.inFlight = run;
	};

	const scheduleDebouncedFlush = (billingAccountId: string) => {
		if (stopped) return;
		const buf = accounts.get(billingAccountId);
		if (!buf || buf.inFlight || buf.debounceTimer !== null) return;
		if (flushDebounceMs <= 0) {
			startFlushNow(billingAccountId, false);
			return;
		}
		const handle = setTimeout(() => {
			buf.debounceTimer = null;
			startFlushNow(billingAccountId, false);
		}, flushDebounceMs);
		if (typeof handle.unref === "function") {
			handle.unref();
		}
		buf.debounceTimer = handle;
	};

	const refreshObservedAt = async (targetBillingAccountId?: string) => {
		if (stopped) return;
		const ids = targetBillingAccountId
			? [targetBillingAccountId]
			: [...accounts.keys()];
		for (const billingAccountId of ids) {
			const currentMs = now();
			const buf = getBuffer(billingAccountId, currentMs);
			try {
				await deps.store.refreshCancelObservedAt({
					billingAccountId,
					environment: deps.environment,
					buildSha: deps.buildSha,
					observedAt: new Date(currentMs),
					nightStartMs: buf.nightStartMs,
				});
			} catch (err) {
				deps.onError?.(err);
			}
		}
	};

	const timer =
		refreshIntervalMs > 0
			? setInterval(() => {
					void refreshObservedAt();
				}, refreshIntervalMs)
			: null;
	if (timer && typeof timer.unref === "function") {
		timer.unref();
	}

	return {
		record(logRecord) {
			if (stopped) return;
			if (logRecord.event !== CANCEL_TIMING_EVENT) return;
			const billingAccountId =
				typeof logRecord.billing_account_id === "string" &&
				logRecord.billing_account_id.length > 0
					? logRecord.billing_account_id
					: null;
			if (!billingAccountId) return;

			const selection = selectCancelLatencySamples([logRecord], {
				buildSha: deps.buildSha,
				billingAccountId,
				includePaths: CANCEL_INCLUDE_PATHS,
			});
			if (selection.samples.length === 0) return;

			const buf = getBuffer(billingAccountId, now());
			for (const sample of selection.samples) {
				buf.samples.push(sample.ms);
			}
			if (buf.samples.length > CANCEL_LATENCY_WINDOW) {
				buf.samples = buf.samples.slice(
					buf.samples.length - CANCEL_LATENCY_WINDOW,
				);
			}
			buf.dirty = true;
			scheduleDebouncedFlush(billingAccountId);
		},

		refreshObservedAt,

		async flush() {
			for (const [billingAccountId, buf] of accounts.entries()) {
				while (buf.inFlight || (!stopped && buf.dirty)) {
					if (buf.inFlight) {
						await buf.inFlight;
					}
					if (!stopped && buf.dirty && !buf.inFlight) {
						clearDebounceTimer(buf);
						startFlushNow(billingAccountId, false);
					}
				}
			}
		},

		async stop() {
			if (stopPromise) return stopPromise;
			stopped = true;
			if (timer) clearInterval(timer);
			for (const buf of accounts.values()) {
				clearDebounceTimer(buf);
			}
			stopPromise = (async () => {
				for (const [billingAccountId, buf] of accounts.entries()) {
					if (buf.inFlight) {
						await buf.inFlight.catch(() => {});
					}
					if (buf.dirty) {
						startFlushNow(billingAccountId, true);
						if (buf.inFlight) {
							await buf.inFlight.catch(() => {});
						}
					}
				}
			})();
			return stopPromise;
		},
	};
}
