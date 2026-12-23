// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/db-runway-v2-calculator`
 * Purpose: Node calculator `poly.db-runway@2`: days until Poly's database files fill a declared capacity at the recent growth rate, read from Poly's own
 *   Postgres table `poly_db_storage_samples` (one row per 10-minute leader sample), not from Mimir. The operator's free-tier allowlist drops every
 *   `poly_db_*` series, so `poly.db-runway@1` reads unavailable on production (bug.5326). Same params, formula, budget style and reason markers as @1,
 *   which stays registered until its metric row switches here.
 * Scope: Measurement only. Registered through `createGoalMetrics({ nodeCalculators })` when a samples reader is injected; the metric definition row
 *   (`poly-db-runway-days`) is a hub contribution, never code. The reader (`./db-runway-samples-reader`) owns the SQL; this module owns the maths.
 * Invariants:
 *   - ONE_SOURCE_CALL: one `ctx.read`, one injected reader call, one statement (a `UNION ALL` of two `ORDER BY sampled_at DESC LIMIT 1` subqueries). It
 *     returns at most two rows, tagged `at` = `now` | `start`. No definition row or free-form param reaches the SQL: it carries two timestamps from the
 *     engine window and the validated `window_hours` enum.
 *   - NEWEST_AT_OR_BEFORE: `now` is the newest sample at or before the window end; `start` is the newest at or before the window end minus `window_hours`.
 *     Blue/green double-leading writes two true samples a few ms or minutes apart; taking the newest at each instant is correct for both.
 *   - FRESH_AT_BOTH_ENDS: each endpoint must be at most 20 minutes older than its instant, else unavailable with marker `stale_sample`. A stalled sampler
 *     (or a young table) must not turn old bytes into a healthy cap.
 *   - ONE_DATABASE: both endpoints must name the same database, else `database_mismatch` (a rename or replacement inside the window).
 *   - ABSENT_IS_NOT_A_NUMBER: a missing endpoint (the table starts empty, so the 24 h window reads this for about 25 hours after the writer ships)
 *     reads `history_unavailable`; any other bad shape reads `incomplete_or_invalid_source`. A failed or timed-out read throws (including pool
 *     exhaustion 53300 and statement timeout 57014), and the engine records `source_failed`.
 *   - DRIVER_SHAPES: the reader returns the raw driver result; rows are `result` on postgres-js and `result.rows` on node-postgres. A timestamp arrives
 *     as a `Date`, an ISO or Postgres-text string, or epoch milliseconds, and parses to the same instant.
 *   - CAPACITY_IS_A_PARAM: the node cannot read its volume size, so `capacity_gb` (decimal GB) is a reviewed row param.
 *   - HEADROOM_FIRST: headroom = capacity_gb - now_bytes/1e9. Headroom <= 0 reads 0 days, even when growth <= 0. Otherwise growth <= 0 reads the
 *     3,650-day cap (`growth_nonpositive`); positive growth reads min(3650, headroom / growth GB per day), rounded to 0.1 day.
 * Side-effects: IO (one bounded Postgres read per compute, through the injected reader)
 * Links: https://poly.cognidao.org/knowledge/poly-db-storage-telemetry, https://poly.cognidao.org/knowledge/poly-database-expert,
 *   src/bootstrap/capabilities/db-runway-calculator.ts (@1), work/items/bug.5326
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import {
	DB_RUNWAY_CAP_DAYS,
	DB_RUNWAY_MAX_SAMPLE_AGE_SECONDS,
	DbRunwayParamsSchema,
} from "./db-runway-calculator";

export const DB_RUNWAY_V2_CALCULATOR_ID = "poly.db-runway@2";

/** Hard bounds (published contract of this calculator; changing one is a version bump). */
export const DB_RUNWAY_V2_BUDGET = {
	timeoutMs: 10_000,
	maxSourceCalls: 1,
	maxRows: 2,
	maxResponseBytes: 64 * 1024,
} as const;

const UNIT = "days";
const BYTES_PER_GB = 1e9;
const SOURCE = "postgres.poly_db_storage_samples";

/** The two instants one read answers for. */
export interface DbRunwaySamplesRequest {
	/** The window end. */
	nowAt: Date;
	/** The window end minus `window_hours`. */
	startAt: Date;
	/** Calculator cancellation. */
	signal?: AbortSignal;
}

/**
 * Injected reader: ONE statement, the raw driver result. Rows carry `at` (`now` | `start`), `sampled_at`, `database` and `database_bytes`.
 * It throws on pool exhaustion, an acquire wait that runs too long, or a statement timeout.
 */
export type DbRunwaySamplesReader = (
	request: DbRunwaySamplesRequest,
) => Promise<unknown>;

/** `execute()` / `unsafe()` return a bare array on postgres-js and `{ rows }` on node-postgres. */
const rowsOf = (result: unknown): unknown[] =>
	Array.isArray(result)
		? result
		: (((result as { rows?: unknown[] } | null)?.rows ?? []) as unknown[]);

function instantMs(value: unknown): number {
	if (value instanceof Date) return value.getTime();
	if (typeof value === "string") return Date.parse(value);
	if (typeof value === "number") return value;
	return Number.NaN;
}

interface Endpoint {
	sampledAtMs: number;
	database: string;
	bytes: number;
}

type Parsed =
	| { ok: true; now: Endpoint | undefined; start: Endpoint | undefined }
	| { ok: false };

function parseRows(result: unknown): Parsed {
	const rows = rowsOf(result);
	if (rows.length > DB_RUNWAY_V2_BUDGET.maxRows) return { ok: false };
	const found: { now?: Endpoint; start?: Endpoint } = {};
	for (const raw of rows) {
		const row = raw as Record<string, unknown> | null;
		const at = row?.at;
		if (at !== "now" && at !== "start") return { ok: false };
		const sampledAtMs = instantMs(row?.sampled_at);
		const bytes =
			typeof row?.database_bytes === "bigint"
				? Number(row.database_bytes)
				: typeof row?.database_bytes === "string" ||
						typeof row?.database_bytes === "number"
					? Number(row.database_bytes)
					: Number.NaN;
		const database = row?.database;
		if (
			found[at] !== undefined ||
			!Number.isFinite(sampledAtMs) ||
			!Number.isFinite(bytes) ||
			bytes < 0 ||
			typeof database !== "string" ||
			database === ""
		)
			return { ok: false };
		found[at] = { sampledAtMs, database, bytes };
	}
	return { ok: true, now: found.now, start: found.start };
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
		sourceWatermarks: [{ source: SOURCE, asOf }],
		evidenceRefs,
	};
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

export function createDbRunwayV2Calculator(deps: {
	/** Absent reads unavailable (`reader:not_configured`). */
	read?: DbRunwaySamplesReader;
}): MetricCalculator {
	return {
		id: DB_RUNWAY_V2_CALCULATOR_ID,
		unit: UNIT,
		unitFor: () => UNIT,
		// A plain amount: the row carries no goal target, and the 30/90-day bands are bands, not a target.
		display: "volume",
		windowSeconds: (params) =>
			DbRunwayParamsSchema.parse(params).window_hours * 3600,
		paramsSchema: DbRunwayParamsSchema,
		budget: DB_RUNWAY_V2_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = DbRunwayParamsSchema.parse(params);
			const asOf = ctx.window.end;
			const base = [
				"source:postgres",
				"table:poly_db_storage_samples",
				`query:${DB_RUNWAY_V2_CALCULATOR_ID}`,
				`window:${p.window_hours}h`,
				`capacity_gb:${p.capacity_gb}`,
			];
			const reader = deps.read;
			if (!reader)
				return unavailable(
					"source_failed",
					[...base, "reader:not_configured"],
					asOf,
				);
			const end = Date.parse(asOf);
			if (!Number.isFinite(end))
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, "invalid_window"],
					asOf,
				);
			const startInstant = end - p.window_hours * 3600 * 1000;

			// ONE source call; the engine's signal reaches the reader.
			const result = await ctx.read((signal) =>
				reader({
					nowAt: new Date(end),
					startAt: new Date(startInstant),
					signal,
				}),
			);

			const parsed = parseRows(result);
			if (!parsed.ok)
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, "invalid_rows"],
					asOf,
				);
			const { now, start } = parsed;
			const seen = [
				...(now ? [`now_bytes:${Math.round(now.bytes)}`] : []),
				...(start ? [`start_bytes:${Math.round(start.bytes)}`] : []),
				...(now
					? [`now_sampled_at:${new Date(now.sampledAtMs).toISOString()}`]
					: []),
				...(start
					? [`start_sampled_at:${new Date(start.sampledAtMs).toISOString()}`]
					: []),
			];
			// A young table or a sampler gap: never a number.
			if (!now || !start)
				return unavailable(
					"history_unavailable",
					[
						...base,
						...seen,
						...(now ? [] : ["sample_absent:now"]),
						...(start ? [] : ["sample_absent:start"]),
					],
					asOf,
				);
			if (now.database !== start.database)
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, ...seen, "database_mismatch"],
					asOf,
				);
			base.push(`database:${now.database}`);

			const ages = {
				now: (end - now.sampledAtMs) / 1000,
				start: (startInstant - start.sampledAtMs) / 1000,
			};
			// The query selects at or before each instant, so a negative age is a malformed read.
			if (ages.now < 0 || ages.start < 0)
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, ...seen, "invalid_rows"],
					asOf,
				);
			const ageRefs = [
				`now_sample_age_seconds:${Math.round(ages.now)}`,
				`start_sample_age_seconds:${Math.round(ages.start)}`,
			];
			const stale = (["now", "start"] as const).filter(
				(e) => ages[e] > DB_RUNWAY_MAX_SAMPLE_AGE_SECONDS,
			);
			// The published reason enum has no `stale`; the marker names the failed check (as in @1).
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

			const headroomGb = p.capacity_gb - now.bytes / BYTES_PER_GB;
			const growthGbPerDay =
				(now.bytes - start.bytes) / BYTES_PER_GB / (p.window_hours / 24);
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
				sourceWatermarks: [{ source: SOURCE, asOf }],
				evidenceRefs: refs,
			};
		},
	};
}
