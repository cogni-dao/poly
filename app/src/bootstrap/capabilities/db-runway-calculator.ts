// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/db-runway-calculator`
 * Purpose: Node calculator `poly.db-runway@1`: days until Poly's database files fill a declared capacity at the recent growth rate, read from the
 *   `poly_db_database_bytes` and `poly_db_storage_sampled_seconds` gauges the leader job publishes (task.1791071027). It is the storage guardrail for
 *   `flagship-pnl-7d`: a full database stops trading. It replaces `poly.db-storage@1` (24h growth in GB), which stays registered until its metric row
 *   `poly-db-growth-24h` is retired. It is database-file runway within a declared budget, not measured disk-free runway: WAL and other volume usage
 *   are excluded, and operator volume-free and WAL signals stay authoritative.
 * Scope: Measurement only. Registered through `createGoalMetrics({ nodeCalculators })`; the metric definition row (`poly-db-runway-days`) is a hub
 *   contribution, never code. The series are node-local (this node's own database), so the calculator lives here and not in `@cogni-dao/metrics`
 *   (metrics-oss-boundary).
 * Invariants:
 *   - ONE_SOURCE_CALL: a single PromQL instant read through the same `MetricsQueryPort` that feeds `http.requests@1`. It returns at most four series,
 *     labelled `at` (`now` | `start`) × `gauge` (`bytes` | `sampled`). The query text is pinned in this file from code constants, the validated
 *     `window_hours` enum and validated scope values; no definition row or free-form param reaches a query.
 *   - SCOPE_IN_CODE: the node and env matchers (`promMatchers` from the published package) are on every selector.
 *   - ONE_DATABASE: each point is `max by (database)`, and all four points must carry one identical `database` label. Two databases for one
 *     point read `database_ambiguous`; different databases across points (a rename or replacement inside the window, or bytes and freshness
 *     from different databases) read `database_mismatch`. Both are `incomplete_or_invalid_source`, never a number.
 *   - BUDGET_REACHES_TRANSPORT: the engine's abort signal and the 64 KiB `maxResponseBytes` pass through `MetricsQueryPort.queryInstant` to the
 *     Mimir adapter, which combines the signal with its own timeout and refuses an oversized body while streaming, before JSON decoding.
 *   - MAX_AT_TWO_INSTANTS: `max by (database) (...)` now and at `offset window`, never `delta`. The gauges are set only by the job leader and the leader changes
 *     on a blue/green release, so one series starts mid-window; `max` across pods reads the live sampler at each end.
 *   - FRESH_AT_BOTH_ENDS: the last successful sample (`poly_db_storage_sampled_seconds`) must be at most 20 minutes older than its endpoint. A stalled
 *     sampler keeps exporting its last bytes, which would read as zero growth and a healthy cap; it reads unavailable with `stale_sample` instead.
 *   - CAPACITY_IS_A_PARAM: the node cannot read its volume size (the operator owns it), so `capacity_gb` (decimal GB) is a reviewed row param.
 *   - ABSENT_IS_NOT_A_NUMBER: a missing endpoint (a young lane, a stale feed past the 5-minute lookback) reads `history_unavailable`; any other
 *     shape reads `incomplete_or_invalid_source`. A failed read throws and surfaces as `source_failed`.
 *   - HEADROOM_FIRST: headroom = capacity_gb − now_bytes/1e9. Headroom ≤ 0 reads 0 days, even when growth ≤ 0. Otherwise growth ≤ 0 reads the
 *     3,650-day cap (`growth_nonpositive`); positive growth reads min(3650, headroom / growth GB per day), rounded to 0.1 day.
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
	maxRows: 4,
	maxResponseBytes: 64 * 1024,
} as const;

/** Runway cap: zero or negative growth reads this many days. */
export const DB_RUNWAY_CAP_DAYS = 3650;
/** Oldest acceptable last-successful-sample age at each endpoint (the sampler runs every 10 minutes). */
export const DB_RUNWAY_MAX_SAMPLE_AGE_SECONDS = 20 * 60;

const UNIT = "days";
const BYTES_PER_GB = 1e9;
const BYTES_SERIES = "poly_db_database_bytes";
const SAMPLED_SERIES = "poly_db_storage_sampled_seconds";

export const DbRunwayParamsSchema = z.strictObject({
	/** Usable capacity in decimal GB (1e9 bytes); the operator owns the volume, so this is a reviewed param. */
	capacity_gb: z.number().finite().positive().max(100_000),
	/** Growth window: the last day or the last week. */
	window_hours: z.union([z.literal(24), z.literal(168)]),
});
export type DbRunwayParams = z.infer<typeof DbRunwayParamsSchema>;

/** The slice of `MetricsQueryPort` this calculator needs. */
export interface DbRunwayReader {
	queryInstant(params: {
		query: string;
		time: Date;
		/** Calculator cancellation; the transport combines it with its own timeout. */
		signal?: AbortSignal;
		/** Response body cap, enforced while streaming before JSON decoding. */
		maxResponseBytes?: number;
	}): Promise<{
		resultType: string;
		result: ReadonlyArray<{
			metric: Readonly<Record<string, string>>;
			value: readonly [number, string];
		}>;
	}>;
}

type End = "now" | "start";
type Gauge = "bytes" | "sampled";
type Point = `${End}_${Gauge}`;
const POINTS: readonly Point[] = [
	"now_bytes",
	"now_sampled",
	"start_bytes",
	"start_sampled",
];

/**
 * The pinned query for one scope's matchers: `max by (database)` of database bytes and of the last-sample timestamp, now and at the window
 * start, each tagged with `at` and `gauge`. `or` keeps all four because their label sets differ; an absent endpoint simply drops its series.
 * `by (database)` keeps database identity, so the parser can require one database across all four points.
 */
export function dbRunwayQuery(
	matchers: string,
	windowHours: DbRunwayParams["window_hours"],
): string {
	const parts: string[] = [];
	for (const [at, offset] of [
		["now", ""],
		["start", ` offset ${windowHours}h`],
	] as const) {
		for (const [gauge, series] of [
			["bytes", BYTES_SERIES],
			["sampled", SAMPLED_SERIES],
		] as const) {
			parts.push(
				`label_replace(label_replace(max by (database) (${series}{${matchers}}${offset}), "at", "${at}", "", ""), "gauge", "${gauge}", "", "")`,
			);
		}
	}
	return parts.join(" or ");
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
		sourceWatermarks: [{ source: `prometheus.${BYTES_SERIES}`, asOf }],
		evidenceRefs,
	};
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

type ReadResult =
	| { ok: true; points: Partial<Record<Point, number>>; database: string | null }
	| { ok: false; marker: "invalid_vector" | "database_ambiguous" | "database_mismatch" };

/**
 * Parse the tagged vector. Every row must carry a database label, and all present points must name the same database: two databases for one
 * point is `database_ambiguous`; different databases across points (a replacement or rename inside the window, or bytes and freshness from
 * different databases) is `database_mismatch`. Any other bad shape is `invalid_vector`.
 */
function readPoints(result: unknown): ReadResult {
	if (!Array.isArray(result)) return { ok: false, marker: "invalid_vector" };
	const rows: { point: Point; database: string; n: number }[] = [];
	for (const row of result) {
		const key = `${row?.metric?.at}_${row?.metric?.gauge}`;
		const database: unknown = row?.metric?.database;
		const raw: unknown = row?.value?.[1];
		const n = typeof raw === "string" ? Number(raw) : Number.NaN;
		if (!POINTS.includes(key as Point)) return { ok: false, marker: "invalid_vector" };
		if (typeof database !== "string" || database === "")
			return { ok: false, marker: "invalid_vector" };
		if (!Number.isFinite(n) || n < 0) return { ok: false, marker: "invalid_vector" };
		rows.push({ point: key as Point, database, n });
	}
	const points: Partial<Record<Point, number>> = {};
	const owner: Partial<Record<Point, string>> = {};
	for (const r of rows) {
		const prior = owner[r.point];
		if (prior !== undefined)
			return {
				ok: false,
				marker: prior === r.database ? "invalid_vector" : "database_ambiguous",
			};
		owner[r.point] = r.database;
		points[r.point] = r.n;
	}
	if (rows.length > DB_RUNWAY_BUDGET.maxRows)
		return { ok: false, marker: "invalid_vector" };
	const databases = new Set(rows.map((r) => r.database));
	if (databases.size > 1) return { ok: false, marker: "database_mismatch" };
	return { ok: true, points, database: rows[0]?.database ?? null };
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
		// A plain amount: the row carries no goal target, and the 30/90-day bands are bands, not a target.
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
				`series:${BYTES_SERIES}`,
				`series:${SAMPLED_SERIES}`,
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
			// The engine's signal and byte cap reach the transport: the adapter aborts on cancellation and refuses an oversized body.
			const result = await ctx.read((signal, budget) =>
				reader.queryInstant({
					query,
					time: new Date(end),
					signal,
					maxResponseBytes: Math.min(
						budget.maxResponseBytes,
						DB_RUNWAY_BUDGET.maxResponseBytes,
					),
				}),
			);

			const read: ReadResult =
				result.resultType === "vector"
					? readPoints(result.result)
					: { ok: false, marker: "invalid_vector" };
			if (!read.ok)
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, read.marker],
					asOf,
				);
			const { points } = read;
			if (read.database !== null) base.push(`database:${read.database}`);
			const seen = POINTS.flatMap((k) => {
				const v = points[k];
				return v === undefined ? [] : [`${k}:${Math.round(v)}`];
			});
			const absent = POINTS.filter((k) => points[k] === undefined);
			// A young lane, a stale feed or a leader gap: never a number.
			if (absent.length > 0)
				return unavailable(
					"history_unavailable",
					[...base, ...seen, ...absent.map((k) => `series_absent:${k}`)],
					asOf,
				);
			const nowBytes = points.now_bytes as number;
			const startBytes = points.start_bytes as number;

			// A stalled sampler keeps exporting its last bytes: unchanged bytes must not read as a healthy cap.
			const endSeconds = end / 1000;
			const ages = {
				now: endSeconds - (points.now_sampled as number),
				start:
					endSeconds - p.window_hours * 3600 - (points.start_sampled as number),
			};
			const ageRefs = [
				`now_sample_age_seconds:${Math.round(ages.now)}`,
				`start_sample_age_seconds:${Math.round(ages.start)}`,
			];
			const stale = (["now", "start"] as const).filter(
				(e) => ages[e] > DB_RUNWAY_MAX_SAMPLE_AGE_SECONDS,
			);
			// The published reason enum has no `stale`; the marker names the failed check (as `feed_stale` does for http.requests@1).
			if (stale.length > 0)
				return unavailable(
					"incomplete_or_invalid_source",
					[
						...base,
						...seen,
						...ageRefs,
						"stale_sample",
						...stale.map((e) => `stale:${e}`),
					],
					asOf,
				);

			const headroomGb = p.capacity_gb - nowBytes / BYTES_PER_GB;
			const growthGbPerDay =
				(nowBytes - startBytes) / BYTES_PER_GB / (p.window_hours / 24);
			const refs = [
				...base,
				...seen,
				...ageRefs,
				`headroom_gb:${round6(headroomGb)}`,
				`growth_gb_per_day:${round6(growthGbPerDay)}`,
			];
			let value: number;
			if (headroomGb <= 0) {
				value = 0;
				refs.push("headroom_exhausted");
			} else if (growthGbPerDay <= 0) {
				value = DB_RUNWAY_CAP_DAYS;
				refs.push("growth_nonpositive");
			} else {
				const days = headroomGb / growthGbPerDay;
				if (days >= DB_RUNWAY_CAP_DAYS) refs.push("runway_capped");
				value = Math.round(Math.min(DB_RUNWAY_CAP_DAYS, days) * 10) / 10;
			}

			return {
				value,
				unit: UNIT,
				complete: true,
				sourceWatermarks: [
					{ source: `prometheus.${BYTES_SERIES}`, asOf },
					{ source: `prometheus.${SAMPLED_SERIES}`, asOf },
				],
				evidenceRefs: refs,
			};
		},
	};
}
