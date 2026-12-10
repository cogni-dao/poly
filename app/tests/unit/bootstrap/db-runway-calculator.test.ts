// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.db-runway@1`: days until Poly's database volume fills, from the `max` sample of
 * `poly_db_database_bytes` now and at the window start, read through a fake Prometheus
 * instant reader. No network.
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
const ctx = (): CalculatorContext => ({
	window: { start: "2026-12-07T12:00:00.000Z", end: END },
	signal: new AbortController().signal,
	budget: DB_RUNWAY_BUDGET,
	read: (source) => source(new AbortController().signal, DB_RUNWAY_BUDGET),
});

function reader(result: unknown[] | Error, resultType = "vector") {
	const queries: string[] = [];
	const fn = vi.fn(async ({ query }: { query: string }) => {
		queries.push(query);
		if (result instanceof Error) throw result;
		return { resultType, result } as Awaited<
			ReturnType<DbRunwayReader["queryInstant"]>
		>;
	});
	return { query: { queryInstant: fn } as DbRunwayReader, queries, fn };
}
const calc = (r?: DbRunwayReader) =>
	createDbRunwayCalculator({
		node: "4b06359a-a859-4399-888e-a8c7a6696f7e",
		environment: "production",
		...(r ? { prometheus: { query: r } } : {}),
	});
const at = (label: string, bytes: string) => ({
	metric: { at: label },
	value: [1, bytes] as const,
});
const ends = (now: string, start: string) => [
	at("now", now),
	at("start", start),
];
const DAY = { capacity_gb: 210, window_hours: 24 } as const;
const WEEK = { capacity_gb: 210, window_hours: 168 } as const;

describe("poly.db-runway@1 compute", () => {
	it("normal: headroom / daily growth in days, one scoped call", async () => {
		// 187.38 GB used, +0.05 GB over 24h, 210 GB usable: 22.62 / 0.05 = 452.4 days.
		const r = reader(ends("187380000000", "187330000000"));
		const out = await calc(r.query).compute(DAY, ctx());
		expect(out).toMatchObject({ value: 452.4, unit: "days", complete: true });
		expect(r.fn).toHaveBeenCalledTimes(1);
		const sel =
			'poly_db_database_bytes{env="production",node="4b06359a-a859-4399-888e-a8c7a6696f7e"}';
		// max across pods at two instants, never delta (a new leader's series starts mid-window).
		expect(r.queries[0]).toBe(
			`label_replace(max(${sel}), "at", "now", "", "") or label_replace(max(${sel} offset 24h), "at", "start", "", "")`,
		);
		expect(r.queries[0]).not.toContain("delta");
		expect(r.fn.mock.calls[0]?.[0].time).toEqual(new Date(END));
		expect(out.evidenceRefs).toEqual(
			expect.arrayContaining([
				"query:poly.db-runway@1",
				"now_bytes:187380000000",
				"start_bytes:187330000000",
				"capacity_gb:210",
				"window:24h",
				"growth_bytes_per_day:50000000",
			]),
		);
	});

	it("a 168h window divides growth by 7 days and reads offset 168h", async () => {
		// +0.7 GB over 7 days = 0.1 GB/day; 10 GB headroom → 100 days.
		const r = reader(ends("200000000000", "199300000000"));
		const out = await calc(r.query).compute(WEEK, ctx());
		expect(out).toMatchObject({ value: 100, complete: true });
		expect(r.queries[0]).toContain("offset 168h");
		expect(out.evidenceRefs).toContain("window:168h");
	});

	it("rounds to 0.1 day and caps at 3650", async () => {
		// 10 GB headroom / 3 GB a day = 3.333… → 3.3.
		const rounded = await calc(
			reader(ends("200000000000", "197000000000")).query,
		).compute(DAY, ctx());
		expect(rounded.value).toBe(3.3);
		// 110 GB headroom / 1 byte a day: capped.
		const capped = await calc(
			reader(ends("100000000000", "99999999999")).query,
		).compute(DAY, ctx());
		expect(capped).toMatchObject({ value: DB_RUNWAY_CAP_DAYS, complete: true });
		expect(capped.evidenceRefs).toContain("runway_capped");
	});

	it("growth <= 0 reads the cap with growth_nonpositive", async () => {
		for (const start of ["187380000000", "190000000000"]) {
			const out = await calc(
				reader(ends("187380000000", start)).query,
			).compute(DAY, ctx());
			expect(out).toMatchObject({ value: 3650, complete: true });
			expect(out.evidenceRefs).toContain("growth_nonpositive");
		}
	});

	it("no headroom reads 0, even when growth is not positive", async () => {
		for (const [now, start] of [
			["215000000000", "214000000000"],
			["210000000000", "209000000000"],
			["211000000000", "212000000000"],
		] as const) {
			const out = await calc(reader(ends(now, start)).query).compute(
				DAY,
				ctx(),
			);
			expect(out).toMatchObject({ value: 0, complete: true });
			expect(out.evidenceRefs).toContain("headroom_exhausted");
		}
	});

	it("a missing end (absent, young or stale) is history_unavailable, never a number", async () => {
		const cases = [
			{ rows: [], missing: ["series_absent:now", "series_absent:start"] },
			{ rows: [at("now", "187380000000")], missing: ["series_absent:start"] },
			{ rows: [at("start", "187330000000")], missing: ["series_absent:now"] },
		];
		for (const { rows, missing } of cases) {
			const out = await calc(reader(rows).query).compute(DAY, ctx());
			expect(out.complete).toBe(false);
			expect(out.reason).toBe("history_unavailable");
			expect(out.unit).toBe("days");
			expect(out.evidenceRefs).toEqual(expect.arrayContaining(missing));
		}
	});

	it("no reader configured reads unknown, not a number", async () => {
		const out = await calc().compute(DAY, ctx());
		expect(out.complete).toBe(false);
		expect(out.reason).toBe("source_failed");
		expect(out.evidenceRefs).toContain("prometheus:not_configured");
	});

	it("any other shape is incomplete_or_invalid_source", async () => {
		for (const bad of [
			reader([at("now", "NaN"), at("start", "1")]),
			reader([at("now", "-1"), at("start", "1")]),
			reader([at("now", "1"), at("now", "2")]),
			reader([at("now", "1"), at("then", "2")]),
			reader([{ metric: {}, value: [1, "1"] }]),
			reader([...ends("2", "1"), at("start", "1")]),
			reader(ends("2", "1"), "matrix"),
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
			prometheus: { query: reader(ends("2", "1")).query },
		});
		await expect(bad.compute(DAY, ctx())).rejects.toThrow();
	});
});

describe("poly.db-runway@1 params and registration", () => {
	it("capacity_gb positive and <= 100000, window_hours 24 or 168, strict", () => {
		expect(DbRunwayParamsSchema.safeParse(DAY).success).toBe(true);
		expect(DbRunwayParamsSchema.safeParse(WEEK).success).toBe(true);
		expect(
			DbRunwayParamsSchema.safeParse({ ...DAY, capacity_gb: 100_000 }).success,
		).toBe(true);
		for (const bad of [
			{ ...DAY, capacity_gb: 0 },
			{ ...DAY, capacity_gb: -1 },
			{ ...DAY, capacity_gb: 100_001 },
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

	it("dbRunwayQuery pins both ends and the offset window", () => {
		const q = dbRunwayQuery('env="x",node="y"', 168);
		expect(q).toContain('"at", "now"');
		expect(q).toContain('"at", "start"');
		expect(q).toContain("offset 168h");
		expect(q).toContain(" or ");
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
						result: ends("200000000000", "199000000000"),
					};
				},
			} as never,
		});
		const c = service.registry.get("poly.db-runway@1");
		expect(c.unitFor?.(DAY)).toBe("days");
		expect(c.windowSeconds?.(DAY)).toBe(86_400);
		expect(c.windowSeconds?.(WEEK)).toBe(7 * 86_400);
		expect(c.historicalWindows).toBeFalsy();
		expect(c.budget).toMatchObject({ maxSourceCalls: 1, maxRows: 2 });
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
