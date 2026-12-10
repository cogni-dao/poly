// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/db-storage-calculator`
 * Purpose: Node calculator `poly.db-storage@1`: how much Poly's database grew over the last 24 hours, read from the `poly_db_database_bytes` gauge the
 *   leader job publishes (task.1791071027). Diagnostic only; it is never a goal KPI and carries no work target.
 *   Superseded by `poly.db-runway@1` (db-runway-calculator.ts, task.1791071052); kept registered only while the metric row `poly-db-growth-24h` reads it.
 *   A later inbox retires that row, then a follow-up deletes this file.
 * Scope: Measurement only. Registered through `createGoalMetrics({ nodeCalculators })`; the metric definition row is a hub contribution, never code. The
 *   series is node-local (this node's own database), so the calculator lives here and not in `@cogni-dao/metrics` (metrics-oss-boundary).
 * Invariants:
 *   - ONE_SOURCE_CALL: a single PromQL instant read through the same `MetricsQueryPort` that feeds `http.requests@1`. The query text is pinned in this
 *     file from code constants and validated scope values; no definition row or param reaches a query.
 *   - SCOPE_IN_CODE: the node and env matchers (`promMatchers` from the published package) are on every query.
 *   - GROWTH_IS_A_DIFFERENCE_OF_MAX: `max(now) - max(now offset 24h)`, never `delta`. The gauge is set only by the job leader and the leader changes on
 *     a blue/green release, so one series starts mid-window; `max` across pods reads the live sampler at each end. The gauge carries a `database` label,
 *     so a pod that never sampled exports no series (a label-less gauge would export 0).
 *   - ABSENT_IS_NOT_ZERO: if either end has no series (a young lane, a stale feed past the 5-minute lookback), the subtraction yields an empty vector,
 *     which reads `unavailable`. A failed read throws and surfaces as `source_failed`.
 * Side-effects: IO (one Prometheus-compatible instant query per compute)
 * Links: https://poly.cognidao.org/knowledge/poly-db-storage-telemetry, https://node-template.cognidao.org/knowledge/metrics-oss-boundary, work/items/task.1791071027
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { promMatchers, promScope } from "@cogni-dao/metrics/prometheus";
import { z } from "zod";

export const DB_STORAGE_CALCULATOR_ID = "poly.db-storage@1";

/** Hard bounds (published contract of this calculator; changing one is a version bump). */
export const DB_STORAGE_BUDGET = {
	timeoutMs: 10_000,
	maxSourceCalls: 1,
	maxRows: 1,
	maxResponseBytes: 64 * 1024,
} as const;

const WINDOW_SECONDS = 24 * 3600;
const BYTES_PER_GB = 1e9;
const DATABASE_SERIES = "poly_db_database_bytes";

export const DbStorageParamsSchema = z.strictObject({
	output: z.enum(["growth_gb_24h"]),
});
export type DbStorageParams = z.infer<typeof DbStorageParamsSchema>;

/** The slice of `MetricsQueryPort` this calculator needs. */
export interface DbStorageReader {
	queryInstant(params: {
		query: string;
		time: Date;
		signal?: AbortSignal;
	}): Promise<{
		resultType: string;
		result: ReadonlyArray<{
			metric: Readonly<Record<string, string>>;
			value: readonly [number, string];
		}>;
	}>;
}

/** The pinned growth query for one scope's matchers. */
export function dbStorageGrowthQuery(matchers: string): string {
	const selector = `${DATABASE_SERIES}{${matchers}}`;
	return `max(${selector}) - max(${selector} offset ${WINDOW_SECONDS}s)`;
}

function unavailable(
	reason: NonNullable<MetricSample["reason"]>,
	evidenceRefs: string[],
	asOf: string,
): MetricSample {
	return {
		value: 0, // never read: `complete: false` makes the engine store null + reason
		unit: "GB",
		complete: false,
		reason,
		sourceWatermarks: [{ source: `prometheus.${DATABASE_SERIES}`, asOf }],
		evidenceRefs,
	};
}

export function createDbStorageCalculator(deps: {
	prometheus?: { query: DbStorageReader };
	node: string;
	environment: string;
}): MetricCalculator {
	return {
		id: DB_STORAGE_CALCULATOR_ID,
		unit: "GB",
		unitFor: () => "GB",
		display: "volume",
		windowSeconds: () => WINDOW_SECONDS,
		paramsSchema: DbStorageParamsSchema,
		budget: DB_STORAGE_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = DbStorageParamsSchema.parse(params);
			const asOf = ctx.window.end;
			const base = [
				"source:prometheus",
				`series:${DATABASE_SERIES}`,
				`query:poly.db-storage.${p.output}@1`,
				"window:24h",
			];
			if (!deps.prometheus)
				return unavailable(
					"source_failed",
					[...base, "prometheus:not_configured"],
					asOf,
				);
			const end = Date.parse(asOf);
			if (!Number.isFinite(end))
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, "invalid_window"],
					asOf,
				);

			// Built per compute: an invalid node or env value fails this reading, never boot.
			const query = dbStorageGrowthQuery(
				promMatchers(promScope({}), deps.node, deps.environment),
			);
			const reader = deps.prometheus.query;
			const result = await ctx.read((signal) =>
				reader.queryInstant({ query, time: new Date(end), signal }),
			);

			if (result.resultType !== "vector" || !Array.isArray(result.result))
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, "invalid_vector"],
					asOf,
				);
			// Empty: no series now, none 24h ago, or a stale feed. Never 0.
			if (result.result.length === 0)
				return unavailable(
					"history_unavailable",
					[...base, "series_absent_or_young"],
					asOf,
				);
			const raw = result.result[0]?.value?.[1];
			const bytes = typeof raw === "string" ? Number(raw) : Number.NaN;
			if (result.result.length !== 1 || !Number.isFinite(bytes))
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, "invalid_vector"],
					asOf,
				);

			return {
				value: Math.round((bytes / BYTES_PER_GB) * 1e6) / 1e6,
				unit: "GB",
				complete: true,
				sourceWatermarks: [{ source: `prometheus.${DATABASE_SERIES}`, asOf }],
				evidenceRefs: [...base, `delta_bytes:${Math.round(bytes)}`],
			};
		},
	};
}
