// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.db-runway@1`: days until Poly's database files fill a declared capacity, from the `max`
 * of `poly_db_database_bytes` and `poly_db_storage_sampled_seconds` now and at the window start,
 * read through a fake Prometheus instant reader. No network.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
	createDbRunwayCalculator,
	DB_RUNWAY_BUDGET,
	DB_RUNWAY_CAP_DAYS,
	DbRunwayParamsSchema,
	type DbRunwayReader,
	dbRunwayQuery,
} from "@/bootstrap/capabilities/db-runway-calculator";
import { createGoalMetrics } from "@/bootstrap/capabilities/goal-metrics";

vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

const END = "2026-12-08T12:00:00.000Z";
const END_S = Date.parse(END) / 1000;
const ctx = (): CalculatorContext => ({
	window: { start: "2026-12-07T12:00:00.000Z", end: END },
	signal: new AbortController().signal,
	budget: DB_RUNWAY_BUDGET,
	read: (source) => source(new AbortController().signal, DB_RUNWAY_BUDGET),
});

function reader(result: unknown[] | Error, resultType = "vector") {
	const queries: string[] = [];
	const fn = vi.fn(
		async ({
			query,
		}: {
			query: string;
			time: Date;
			signal?: AbortSignal;
			maxResponseBytes?: number;
		}) => {
			queries.push(query);
			if (result instanceof Error) throw result;
			return { resultType, result } as Awaited<
				ReturnType<DbRunwayReader["queryInstant"]>
			>;
		},
	);
	return { query: { queryInstant: fn } as DbRunwayReader, queries, fn };
}
const calc = (r?: DbRunwayReader) =>
	createDbRunwayCalculator({
		node: "4b06359a-a859-4399-888e-a8c7a6696f7e",
		environment: "production",
		...(r ? { prometheus: { query: r } } : {}),
	});
const row = (
	at: string,
	gauge: string,
	v: string | number,
	database = "poly",
) => ({
	metric: { at, gauge, database },
	value: [1, String(v)] as const,
});
/**
 * The four tagged series. Sample ages default to 5 minutes at each endpoint; the start endpoint is
 * `windowHours` before END.
 */
function points(
	now: string,
	start: string,
	opts: { windowHours?: number; nowAge?: number; startAge?: number } = {},
) {
	const w = (opts.windowHours ?? 24) * 3600;
	return [
		row("now", "bytes", now),
		row("now", "sampled", END_S - (opts.nowAge ?? 300)),
		row("start", "bytes", start),
		row("start", "sampled", END_S - w - (opts.startAge ?? 300)),
	];
}
const DAY = { capacity_gb: 210, window_hours: 24 } as const;
const WEEK = { capacity_gb: 210, window_hours: 168 } as const;

describe("poly.db-runway@1 compute", () => {
	it("normal: headroom / daily growth in days, one scoped call for four series", async () => {
		// 187.38 GB used, +0.05 GB over 24h, 210 GB capacity: 22.62 / 0.05 = 452.4 days.
		const r = reader(points("187380000000", "187330000000"));
		const out = await calc(r.query).compute(DAY, ctx());
		expect(out).toMatchObject({ value: 452.4, unit: "days", complete: true });
		expect(r.fn).toHaveBeenCalledTimes(1);
		const m = 'env="production",node="4b06359a-a859-4399-888e-a8c7a6696f7e"';
		const tag = (expr: string, at: string, gauge: string) =>
			`label_replace(label_replace(max by (database) (${expr}), "at", "${at}", "", ""), "gauge", "${gauge}", "", "")`;
		// max across pods at two instants, never delta (a new leader's series starts mid-window).
		expect(r.queries[0]).toBe(
			[
				tag(`poly_db_database_bytes{${m}}`, "now", "bytes"),
				tag(`poly_db_storage_sampled_seconds{${m}}`, "now", "sampled"),
				tag(`poly_db_database_bytes{${m}} offset 24h`, "start", "bytes"),
				tag(
					`poly_db_storage_sampled_seconds{${m}} offset 24h`,
					"start",
					"sampled",
				),
			].join(" or "),
		);
		expect(r.queries[0]).not.toContain("delta");
		expect(r.fn.mock.calls[0]?.[0].time).toEqual(new Date(END));
		// The engine's signal and the 64 KiB cap reach the transport.
		expect(r.fn.mock.calls[0]?.[0]).toMatchObject({
			maxResponseBytes: 64 * 1024,
		});
		expect(r.fn.mock.calls[0]?.[0].signal).toBeInstanceOf(AbortSignal);
		expect(out.evidenceRefs).toEqual(
			expect.arrayContaining([
				"query:poly.db-runway@1",
				"database:poly",
				"now_bytes:187380000000",
				"start_bytes:187330000000",
				"capacity_gb:210",
				"window:24h",
				"growth_gb_per_day:0.05",
				"now_sample_age_seconds:300",
				"start_sample_age_seconds:300",
			]),
		);
	});

	it("a 168h window divides growth by 7 days and reads offset 168h", async () => {
		// +0.7 GB over 7 days = 0.1 GB/day; 10 GB headroom → 100 days.
		const r = reader(
			points("200000000000", "199300000000", { windowHours: 168 }),
		);
		const out = await calc(r.query).compute(WEEK, ctx());
		expect(out).toMatchObject({ value: 100, complete: true });
		expect(r.queries[0]).toContain("offset 168h");
		expect(out.evidenceRefs).toContain("window:168h");
	});

	it("rounds to 0.1 day and caps at 3650", async () => {
		// 10 GB headroom / 3 GB a day = 3.333… → 3.3.
		const rounded = await calc(
			reader(points("200000000000", "197000000000")).query,
		).compute(DAY, ctx());
		expect(rounded.value).toBe(3.3);
		// 110 GB headroom / 1 byte a day: capped.
		const capped = await calc(
			reader(points("100000000000", "99999999999")).query,
		).compute(DAY, ctx());
		expect(capped).toMatchObject({ value: DB_RUNWAY_CAP_DAYS, complete: true });
		expect(capped.evidenceRefs).toContain("runway_capped");
	});

	it("growth <= 0 with headroom reads the cap with growth_nonpositive", async () => {
		for (const start of ["187380000000", "190000000000"]) {
			const out = await calc(
				reader(points("187380000000", start)).query,
			).compute(DAY, ctx());
			expect(out).toMatchObject({ value: 3650, complete: true });
			expect(out.evidenceRefs).toContain("growth_nonpositive");
		}
	});

	it("headroom is checked first: no headroom reads 0, even when growth <= 0", async () => {
		for (const [now, start] of [
			["215000000000", "214000000000"],
			["210000000000", "209000000000"],
			["211000000000", "212000000000"],
			["211000000000", "211000000000"],
		] as const) {
			const out = await calc(reader(points(now, start)).query).compute(
				DAY,
				ctx(),
			);
			expect(out).toMatchObject({ value: 0, complete: true });
			expect(out.evidenceRefs).toContain("headroom_exhausted");
			expect(out.evidenceRefs).not.toContain("growth_nonpositive");
		}
	});

	it("a missing endpoint (absent, young or stale feed) is history_unavailable, never a number", async () => {
		const all = points("187380000000", "187330000000");
		const cases = [
			{ rows: [], missing: ["now_bytes", "start_bytes", "now_sampled"] },
			{ rows: all.slice(0, 2), missing: ["start_bytes", "start_sampled"] },
			{ rows: all.slice(2), missing: ["now_bytes", "now_sampled"] },
			// The freshness gauge is younger than the window (first week after it ships).
			{ rows: all.slice(0, 3), missing: ["start_sampled"] },
		];
		for (const { rows, missing } of cases) {
			const out = await calc(reader(rows).query).compute(DAY, ctx());
			expect(out.complete).toBe(false);
			expect(out.reason).toBe("history_unavailable");
			expect(out.unit).toBe("days");
			expect(out.evidenceRefs).toEqual(
				expect.arrayContaining(missing.map((k) => `series_absent:${k}`)),
			);
		}
	});

	it("a sample older than 20 minutes at either endpoint is unavailable with stale_sample", async () => {
		for (const [opts, which] of [
			[{ nowAge: 1201 }, "stale:now"],
			[{ startAge: 3600 }, "stale:start"],
		] as const) {
			const out = await calc(
				reader(points("187380000000", "187330000000", opts)).query,
			).compute(DAY, ctx());
			expect(out.complete).toBe(false);
			expect(out.reason).toBe("incomplete_or_invalid_source");
			expect(out.evidenceRefs).toEqual(
				expect.arrayContaining(["stale_sample", which]),
			);
		}
		// Exactly 20 minutes old is still fresh.
		const edge = await calc(
			reader(
				points("187380000000", "187330000000", {
					nowAge: 1200,
					startAge: 1200,
				}),
			).query,
		).compute(DAY, ctx());
		expect(edge).toMatchObject({ value: 452.4, complete: true });
	});

	it("a stalled sampler with unchanged bytes reads stale, never the healthy cap", async () => {
		// The leader stopped sampling 6 hours ago; its last bytes are still exported at both ends,
		// which alone would read as zero growth and 3650 days.
		const out = await calc(
			reader(
				points("187380000000", "187380000000", { nowAge: 6 * 3600 }),
			).query,
		).compute(DAY, ctx());
		expect(out.complete).toBe(false);
		expect(out.reason).toBe("incomplete_or_invalid_source");
		expect(out.evidenceRefs).toEqual(
			expect.arrayContaining(["stale_sample", "stale:now"]),
		);
		expect(out.evidenceRefs).not.toContain("growth_nonpositive");
	});

	it("a database that changes between endpoints is database_mismatch, never growth", async () => {
		// The database was replaced or renamed inside the window: comparing the two would read as growth or the cap.
		const rows = [
			row("now", "bytes", "187380000000", "poly_v2"),
			row("now", "sampled", END_S - 300, "poly_v2"),
			row("start", "bytes", "187380000000", "poly"),
			row("start", "sampled", END_S - 86_400 - 300, "poly"),
		];
		const out = await calc(reader(rows).query).compute(DAY, ctx());
		expect(out.complete).toBe(false);
		expect(out.reason).toBe("incomplete_or_invalid_source");
		expect(out.evidenceRefs).toContain("database_mismatch");
		expect(out.evidenceRefs).not.toContain("growth_nonpositive");
	});

	it("bytes and freshness from different databases is database_mismatch", async () => {
		const rows = [
			row("now", "bytes", "187380000000", "poly"),
			row("now", "sampled", END_S - 300, "other"),
			row("start", "bytes", "187330000000", "poly"),
			row("start", "sampled", END_S - 86_400 - 300, "other"),
		];
		const out = await calc(reader(rows).query).compute(DAY, ctx());
		expect(out.complete).toBe(false);
		expect(out.reason).toBe("incomplete_or_invalid_source");
		expect(out.evidenceRefs).toContain("database_mismatch");
	});

	it("two databases for one point is database_ambiguous", async () => {
		const ok = points("187380000000", "187330000000");
		for (const rows of [
			// Two databases inside the four-row bound.
			[...ok.slice(0, 3), row("now", "bytes", "1000", "other")],
			// Two complete databases: eight rows, still ambiguous rather than a guess.
			[
				...ok,
				...ok.map((r) => ({
					...r,
					metric: { ...r.metric, database: "other" },
				})),
			],
		]) {
			const out = await calc(reader(rows).query).compute(DAY, ctx());
			expect(out.complete).toBe(false);
			expect(out.reason).toBe("incomplete_or_invalid_source");
			expect(out.evidenceRefs).toContain("database_ambiguous");
		}
	});

	it("a missing endpoint under a mismatched database is still refused as a mismatch", async () => {
		const rows = [
			row("now", "bytes", "187380000000", "poly"),
			row("now", "sampled", END_S - 300, "poly"),
			row("start", "bytes", "187330000000", "other"),
		];
		const out = await calc(reader(rows).query).compute(DAY, ctx());
		expect(out.reason).toBe("incomplete_or_invalid_source");
		expect(out.evidenceRefs).toContain("database_mismatch");
	});

	it("no reader configured reads unknown, not a number", async () => {
		const out = await calc().compute(DAY, ctx());
		expect(out.complete).toBe(false);
		expect(out.reason).toBe("source_failed");
		expect(out.evidenceRefs).toContain("prometheus:not_configured");
	});

	it("any other shape is incomplete_or_invalid_source", async () => {
		const ok = points("2", "1");
		for (const bad of [
			reader([row("now", "bytes", "NaN"), ...ok.slice(1)]),
			reader([row("now", "bytes", "-1"), ...ok.slice(1)]),
			reader([...ok.slice(0, 3), row("now", "bytes", "2")]),
			reader([...ok.slice(0, 3), row("then", "sampled", "2")]),
			reader([...ok.slice(0, 3), row("start", "rows", "2")]),
			reader([{ metric: {}, value: [1, "1"] }]),
			// No database label: identity cannot be checked.
			reader([
				{ metric: { at: "now", gauge: "bytes" }, value: [1, "2"] },
				...ok.slice(1),
			]),
			reader([row("now", "bytes", "2", ""), ...ok.slice(1)]),
			reader([...ok, row("start", "bytes", "1")]),
			reader(ok, "matrix"),
		]) {
			const out = await calc(bad.query).compute(DAY, ctx());
			expect(out.complete).toBe(false);
			expect(out.reason).toBe("incomplete_or_invalid_source");
			expect(out.evidenceRefs).toContain("invalid_vector");
		}
	});

	it("a failed read throws (surfaces as source_failed), never a value", async () => {
		await expect(
			calc(reader(new Error("boom")).query).compute(DAY, ctx()),
		).rejects.toThrow("boom");
	});

	it("an invalid env fails the reading, not registration", async () => {
		const bad = createDbRunwayCalculator({
			node: "n",
			environment: 'x"}|up{y="',
			prometheus: { query: reader(points("2", "1")).query },
		});
		await expect(bad.compute(DAY, ctx())).rejects.toThrow();
	});
});

describe("poly.db-runway@1 params and registration", () => {
	it("capacity_gb positive, finite and <= 100000, window_hours 24 or 168, strict", () => {
		expect(DbRunwayParamsSchema.safeParse(DAY).success).toBe(true);
		expect(DbRunwayParamsSchema.safeParse(WEEK).success).toBe(true);
		expect(
			DbRunwayParamsSchema.safeParse({ ...DAY, capacity_gb: 100_000 }).success,
		).toBe(true);
		for (const bad of [
			{ ...DAY, capacity_gb: 0 },
			{ ...DAY, capacity_gb: -1 },
			{ ...DAY, capacity_gb: 100_001 },
			{ ...DAY, capacity_gb: Number.POSITIVE_INFINITY },
			{ ...DAY, capacity_gb: Number.NaN },
			{ ...DAY, capacity_gb: "210" },
			{ ...DAY, window_hours: 48 },
			{ ...DAY, window_hours: "24" },
			{ capacity_gb: 210 },
			{ window_hours: 24 },
			{ ...DAY, output: "growth_gb_24h" },
		]) {
			expect(DbRunwayParamsSchema.safeParse(bad).success).toBe(false);
		}
	});

	it("dbRunwayQuery pins four tagged series and the offset window", () => {
		const q = dbRunwayQuery('env="x",node="y"', 168);
		expect(q.split(" or ")).toHaveLength(4);
		expect(q.match(/max by \(database\) \(/g)).toHaveLength(4);
		expect(q).not.toMatch(/max\(/);
		expect(q.match(/offset 168h/g)).toHaveLength(2);
		expect(q).toContain('"gauge", "sampled"');
		expect(q).toContain('"at", "start"');
	});

	it("registers through createGoalMetrics beside poly.db-storage@1 and is injected the metrics reader", async () => {
		const empty = Object.assign(async () => [], {
			unsafe: async () => [],
		}) as unknown as Sql;
		const queries: string[] = [];
		const service = createGoalMetrics({
			knowledgeSql: empty,
			observationsSql: empty,
			environment: "production",
			log: () => undefined,
			metricsQuery: {
				queryInstant: async ({ query }: { query: string }) => {
					queries.push(query);
					return {
						resultType: "vector",
						result: points("200000000000", "199000000000"),
					};
				},
			} as never,
		});
		const c = service.registry.get("poly.db-runway@1");
		expect(c.unitFor?.(DAY)).toBe("days");
		expect(c.windowSeconds?.(DAY)).toBe(86_400);
		expect(c.windowSeconds?.(WEEK)).toBe(7 * 86_400);
		expect(c.historicalWindows).toBeFalsy();
		expect(c.budget).toMatchObject({
			timeoutMs: 10_000,
			maxSourceCalls: 1,
			maxRows: 4,
			maxResponseBytes: 64 * 1024,
		});
		const out = await c.compute(DAY, ctx());
		expect(out).toMatchObject({ value: 10, complete: true });
		expect(queries[0]).toContain('node="test-node"');
		expect(queries[0]).toContain('env="production"');
		// The growth calculator stays registered until poly-db-growth-24h is retired.
		expect(service.registry.get("poly.db-storage@1").id).toBe(
			"poly.db-storage@1",
		);
	});
});
