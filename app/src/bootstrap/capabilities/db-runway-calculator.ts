// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/db-runway-calculator`
 * Purpose: Node calculator `poly.db-runway@1`: days until Poly's database volume fills at the recent growth rate, read from the
 *   `poly_db_database_bytes` gauge the leader job publishes (task.1791071027). It is the storage guardrail for `flagship-pnl-7d`: a full database stops
 *   trading. It replaces `poly.db-storage@1` (24h growth in GB), which stays registered until its metric row `poly-db-growth-24h` is retired.
 * Scope: Measurement only. Registered through `createGoalMetrics({ nodeCalculators })`; the metric definition row (`poly-db-runway-days`) is a hub
 *   contribution, never code. The series is node-local (this node's own database), so the calculator lives here and not in `@cogni-dao/metrics`
 *   (metrics-oss-boundary).
 * Invariants:
 *   - ONE_SOURCE_CALL: a single PromQL instant read through the same `MetricsQueryPort` that feeds `http.requests@1`. It returns at most two series,
 *     labelled `at="now"` and `at="start"`. The query text is pinned in this file from code constants, the validated `window_hours` enum and validated
 *     scope values; no definition row or free-form param reaches a query.
 *   - SCOPE_IN_CODE: the node and env matchers (`promMatchers` from the published package) are on every query.
 *   - MAX_AT_TWO_INSTANTS: `max(now)` and `max(now offset window)`, never `delta`. The gauge is set only by the job leader and the leader changes on a
 *     blue/green release, so one series starts mid-window; `max` across pods reads the live sampler at each end.
 *   - CAPACITY_IS_A_PARAM: the node cannot read its volume size (the operator owns it), so `capacity_gb` is a reviewed row param. A resize edits the row.
 *   - ABSENT_IS_NOT_A_NUMBER: a missing end (a young lane, a stale feed past the 5-minute lookback) reads `history_unavailable`; any other shape reads
 *     `incomplete_or_invalid_source`. A failed read throws and surfaces as `source_failed`.
 *   - BOUNDED_VALUE: no headroom reads 0; zero or negative growth reads the 3,650-day cap (`growth_nonpositive`); otherwise
 *     min(headroom / growth per day, cap), rounded to 0.1 day.
 * Side-effects: IO (one Prometheus-compatible instant query per compute)
 * Links: https://poly.cognidao.org/knowledge/poly-db-storage-telemetry, https://poly.cognidao.org/knowledge/poly-database-expert,
 *   https://node-template.cognidao.org/knowledge/metrics-oss-boundary, work/items/task.1791071052
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { promMatchers, promScope } from "@cogni-dao/metrics/prometheus";
import { z } from "zod";

export const DB_RUNWAY_CALCULATOR_ID = "poly.db-runway@1";

/** Hard bounds (published contract of this calculator; changing one is a version bump). */
export const DB_RUNWAY_BUDGET = {
	timeoutMs: 10_000,
	maxSourceCalls: 1,
	maxRows: 2,
	maxResponseBytes: 64 * 1024,
} as const;

/** Runway cap: zero or negative growth reads this many days. */
export const DB_RUNWAY_CAP_DAYS = 3650;

const UNIT = "days";
const BYTES_PER_GB = 1e9;
const DATABASE_SERIES = "poly_db_database_bytes";

export const DbRunwayParamsSchema = z.strictObject({
	/** Usable volume in GB (1e9 bytes); the operator owns the volume, so this is a reviewed param. */
	capacity_gb: z.number().positive().max(100_000),
	/** Growth window: the last day or the last week. */
	window_hours: z.union([z.literal(24), z.literal(168)]),
});
export type DbRunwayParams = z.infer<typeof DbRunwayParamsSchema>;

/** The slice of `MetricsQueryPort` this calculator needs. */
export interface DbRunwayReader {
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
 * The pinned query for one scope's matchers: the `max` sample now (`at="now"`) and at the window start (`at="start"`).
 * `or` keeps both because their label sets differ; an absent end simply drops its series.
 */
export function dbRunwayQuery(
	matchers: string,
	windowHours: DbRunwayParams["window_hours"],
): string {
	const selector = `${DATABASE_SERIES}{${matchers}}`;
	return (
		`label_replace(max(${selector}), "at", "now", "", "")` +
		` or ` +
		`label_replace(max(${selector} offset ${windowHours}h), "at", "start", "", "")`
	);
}

function unavailable(
	reason: NonNullable<MetricSample["reason"]>,
	evidenceRefs: string[],
	asOf: string,
): MetricSample {
	return {
		value: 0, // never read: `complete: false` makes the engine store null + reason
		unit: UNIT,
		complete: false,
		reason,
		sourceWatermarks: [{ source: `prometheus.${DATABASE_SERIES}`, asOf }],
		evidenceRefs,
	};
}

/** Parse the two-series vector; `null` means a shape this calculator does not accept. */
function readEnds(
	result: unknown,
): { now?: number; start?: number } | null {
	if (!Array.isArray(result) || result.length > DB_RUNWAY_BUDGET.maxRows)
		return null;
	const ends: { now?: number; start?: number } = {};
	for (const row of result) {
		const at: unknown = row?.metric?.at;
		const raw: unknown = row?.value?.[1];
		const bytes = typeof raw === "string" ? Number(raw) : Number.NaN;
		if ((at !== "now" && at !== "start") || ends[at] !== undefined)
			return null;
		if (!Number.isFinite(bytes) || bytes < 0) return null;
		ends[at] = bytes;
	}
	return ends;
}

export function createDbRunwayCalculator(deps: {
	prometheus?: { query: DbRunwayReader };
	node: string;
	environment: string;
}): MetricCalculator {
	return {
		id: DB_RUNWAY_CALCULATOR_ID,
		unit: UNIT,
		unitFor: () => UNIT,
		// A plain amount: the row carries no goal target, and the healthy floor (≥ 90 days) is a band, not a target.
		display: "volume",
		windowSeconds: (params) =>
			DbRunwayParamsSchema.parse(params).window_hours * 3600,
		paramsSchema: DbRunwayParamsSchema,
		budget: DB_RUNWAY_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = DbRunwayParamsSchema.parse(params);
			const asOf = ctx.window.end;
			const base = [
				"source:prometheus",
				`series:${DATABASE_SERIES}`,
				`query:${DB_RUNWAY_CALCULATOR_ID}`,
				`window:${p.window_hours}h`,
				`capacity_gb:${p.capacity_gb}`,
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
			const query = dbRunwayQuery(
				promMatchers(promScope({}), deps.node, deps.environment),
				p.window_hours,
			);
			const reader = deps.prometheus.query;
			const result = await ctx.read((signal) =>
				reader.queryInstant({ query, time: new Date(end), signal }),
			);

			const ends =
				result.resultType === "vector" ? readEnds(result.result) : null;
			if (!ends)
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, "invalid_vector"],
					asOf,
				);
			const { now, start } = ends;
			const seen = [
				...(now !== undefined ? [`now_bytes:${Math.round(now)}`] : []),
				...(start !== undefined ? [`start_bytes:${Math.round(start)}`] : []),
			];
			// A young lane, a stale feed or a leader gap: never a number.
			if (now === undefined || start === undefined)
				return unavailable(
					"history_unavailable",
					[
						...base,
						...seen,
						...(now === undefined ? ["series_absent:now"] : []),
						...(start === undefined ? ["series_absent:start"] : []),
					],
					asOf,
				);

			const growthPerDay = (now - start) / (p.window_hours / 24);
			const headroom = p.capacity_gb * BYTES_PER_GB - now;
			const refs = [
				...base,
				...seen,
				`growth_bytes_per_day:${Math.round(growthPerDay)}`,
				`headroom_bytes:${Math.round(headroom)}`,
			];
			let value: number;
			if (headroom <= 0) {
				value = 0;
				refs.push("headroom_exhausted");
			} else if (growthPerDay <= 0) {
				value = DB_RUNWAY_CAP_DAYS;
				refs.push("growth_nonpositive");
			} else {
				const days = headroom / growthPerDay;
				if (days >= DB_RUNWAY_CAP_DAYS) refs.push("runway_capped");
				value = Math.round(Math.min(days, DB_RUNWAY_CAP_DAYS) * 10) / 10;
			}

			return {
				value,
				unit: UNIT,
				complete: true,
				sourceWatermarks: [{ source: `prometheus.${DATABASE_SERIES}`, asOf }],
				evidenceRefs: refs,
			};
		},
	};
}
