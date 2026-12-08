// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/db-storage-calculator`
 * Purpose: Node calculator `poly.db-storage@1`: how much Poly's database (or one table) grew over the last 24 hours, read from the `poly_db_*` gauges the
 *   leader job publishes (task.1791071027). Diagnostic only; it is never a goal KPI and carries no work target.
 * Scope: Measurement only. Registered through `createGoalMetrics({ nodeCalculators })`; the metric definition row is a hub contribution, never code. The
 *   series are node-local (this node's own database), so the calculator lives here and not in `@cogni-dao/metrics` (metrics-oss-boundary).
 * Invariants:
 *   - ONE_SOURCE_CALL: a single PromQL instant read through the same `MetricsQueryPort` that feeds `http.requests@1`. Query text is pinned in this file
 *     from code constants and validated scope values; no definition row, param or result label reaches a query except the relation name, which must
 *     match `RELATION_NAME` first.
 *   - SCOPE_IN_CODE: the node and env matchers (`promMatchers` from the published package) are on every query.
 *   - ABSENT_IS_NOT_ZERO: no series, a stale feed (newest sample older than 10 minutes) or a partial window (oldest sample later than 10% of the window)
 *     returns an empty vector, which reads `unavailable` and never 0. A failed read throws and surfaces as `source_failed`.
 *   - SURVIVES_LEADER_HANDOFF: the gauge is only set by the job leader, and a non-leader pod exports 0 (a label-less gauge) or no series. The query takes
 *     `max` across pods at each step BEFORE `delta`, so a new leader's first sample is not read as a database-sized jump.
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
/** The freshest sample at most this old at the read time. */
const MAX_AGE_SECONDS = 600;
/** The oldest sample may start this share of the window after its start. */
const MAX_START_GAP = 0.1;

const DATABASE_SERIES = "poly_db_database_bytes";
const RELATION_SERIES = "poly_db_relation_bytes";
/** A Postgres table name as the sampler publishes it; keeps the selector value inert. */
export const RELATION_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export const DbStorageParamsSchema = z
	.strictObject({
		output: z.enum(["growth_gb_24h", "relation_growth_gb_24h"]),
		relation: z.string().regex(RELATION_NAME).optional(),
	})
	.refine((p) => (p.output === "relation_growth_gb_24h") === !!p.relation, {
		message: "relation is required for relation_growth_gb_24h and only then",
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

/**
 * The pinned queries. `selector` is a complete series selector with scope
 * matchers. The growth read is guarded in the query itself (one source call):
 * the newest sample must be fresh and the oldest must cover 90% of the window,
 * otherwise the vector is empty.
 */
export function dbStorageQuery(selector: string, seriesFilter = ""): string {
	const w = `${WINDOW_SECONDS}`;
	const fresh = `max(last_over_time(timestamp(${selector})[30m:1m])) > time() - ${MAX_AGE_SECONDS}`;
	const covered = `min(min_over_time(timestamp(${selector})[${w}s:5m])) < time() - ${Math.round(WINDOW_SECONDS * (1 - MAX_START_GAP))}`;
	return `delta(max(${selector}${seriesFilter})[${w}s:5m]) and on() (${fresh}) and on() (${covered})`;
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
		sourceWatermarks: [{ source: "prometheus.poly_db_*", asOf }],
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
			const series =
				p.output === "growth_gb_24h" ? DATABASE_SERIES : RELATION_SERIES;
			const base = [
				"source:prometheus",
				`series:${series}`,
				`query:poly.db-storage.${p.output}@1`,
				"window:24h",
			];
			if (p.output === "relation_growth_gb_24h" && !p.relation)
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, "relation:missing"],
					asOf,
				);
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
			const matchers = promMatchers(promScope({}), deps.node, deps.environment);
			const query =
				p.output === "growth_gb_24h"
					? dbStorageQuery(`${DATABASE_SERIES}{${matchers}}`, " > 0")
					: dbStorageQuery(
							`${RELATION_SERIES}{${matchers},relation="${p.relation}"}`,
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
			// Empty: no series, a stale feed or a partial window. Never 0.
			if (result.result.length === 0)
				return unavailable(
					"history_unavailable",
					[...base, "series_absent_stale_or_partial"],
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

			const value = Math.round((bytes / BYTES_PER_GB) * 1e6) / 1e6;
			return {
				value,
				unit: "GB",
				complete: true,
				sourceWatermarks: [{ source: "prometheus.poly_db_*", asOf }],
				evidenceRefs: [
					...base,
					...(p.relation ? [`relation:${p.relation}`] : []),
					`delta_bytes:${Math.round(bytes)}`,
				],
			};
		},
	};
}
