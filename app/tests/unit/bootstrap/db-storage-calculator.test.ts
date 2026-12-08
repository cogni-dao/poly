// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.db-storage@1`: growth of Poly's database or one table over 24 hours,
 * read from the `poly_db_database_bytes` gauge through a fake Prometheus instant reader.
 * No network.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
	createDbStorageCalculator,
	DB_STORAGE_BUDGET,
	DbStorageParamsSchema,
	type DbStorageReader,
	dbStorageGrowthQuery,
} from "@/bootstrap/capabilities/db-storage-calculator";
import { createGoalMetrics } from "@/bootstrap/capabilities/goal-metrics";

vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

const END = "2026-12-08T12:00:00.000Z";
const ctx = (): CalculatorContext => ({
	window: { start: "2026-12-07T12:00:00.000Z", end: END },
	signal: new AbortController().signal,
	budget: DB_STORAGE_BUDGET,
	read: (source) => source(new AbortController().signal, DB_STORAGE_BUDGET),
});

function reader(result: unknown[] | Error, resultType = "vector") {
	const queries: string[] = [];
	const fn = vi.fn(async ({ query }: { query: string }) => {
		queries.push(query);
		if (result instanceof Error) throw result;
		return { resultType, result } as Awaited<
			ReturnType<DbStorageReader["queryInstant"]>
		>;
	});
	return { query: { queryInstant: fn } as DbStorageReader, queries, fn };
}
const calc = (r?: DbStorageReader) =>
	createDbStorageCalculator({
		node: "4b06359a-a859-4399-888e-a8c7a6696f7e",
		environment: "candidate-a",
		...(r ? { prometheus: { query: r } } : {}),
	});
const sample = (bytes: string) => [{ metric: {}, value: [1, bytes] as const }];
const DB = { output: "growth_gb_24h" } as const;

describe("poly.db-storage@1 compute", () => {
	it("database growth: difference in GB, one scoped call", async () => {
		const r = reader(sample("2500000000"));
		const out = await calc(r.query).compute(DB, ctx());
		expect(out).toMatchObject({ value: 2.5, unit: "GB", complete: true });
		expect(r.fn).toHaveBeenCalledTimes(1);
		const sel =
			'poly_db_database_bytes{env="candidate-a",node="4b06359a-a859-4399-888e-a8c7a6696f7e"}';
		// max across pods at each end, never delta (a new leader's series starts mid-window).
		expect(r.queries[0]).toBe(`max(${sel}) - max(${sel} offset 86400s)`);
		expect(r.queries[0]).not.toContain("delta");
		expect(r.fn.mock.calls[0]?.[0].time).toEqual(new Date(END));
		expect(out.evidenceRefs).toContain("delta_bytes:2500000000");
		expect(out.evidenceRefs).toContain("query:poly.db-storage.growth_gb_24h@1");
	});

	it("shrinkage is a real negative reading, not unavailable", async () => {
		const out = await calc(reader(sample("-500000000")).query).compute(
			DB,
			ctx(),
		);
		expect(out).toMatchObject({ value: -0.5, complete: true });
	});

	it("empty vector (absent, young or stale) is unavailable, never 0", async () => {
		const out = await calc(reader([]).query).compute(DB, ctx());
		expect(out.complete).toBe(false);
		expect(out.reason).toBe("history_unavailable");
		expect(out.evidenceRefs).toContain("series_absent_or_young");
	});

	it("no reader configured reads unknown, not 0", async () => {
		const out = await calc().compute(DB, ctx());
		expect(out.complete).toBe(false);
		expect(out.reason).toBe("source_failed");
		expect(out.evidenceRefs).toContain("prometheus:not_configured");
	});

	it("malformed vectors are incomplete_or_invalid_source", async () => {
		for (const bad of [
			reader(sample("NaN")),
			reader([...sample("1"), ...sample("2")]),
			reader([], "matrix"),
		]) {
			const out = await calc(bad.query).compute(DB, ctx());
			expect(out.complete).toBe(false);
			expect(out.reason).toBe("incomplete_or_invalid_source");
		}
	});

	it("a failed read throws (surfaces as source_failed), never a value", async () => {
		await expect(
			calc(reader(new Error("boom")).query).compute(DB, ctx()),
		).rejects.toThrow("boom");
	});

	it("an invalid env fails the reading, not registration", async () => {
		const bad = createDbStorageCalculator({
			node: "n",
			environment: 'x"}|up{y="',
			prometheus: { query: reader(sample("1")).query },
		});
		await expect(bad.compute(DB, ctx())).rejects.toThrow();
	});
});

describe("poly.db-storage@1 params and registration", () => {
	it("only growth_gb_24h, strict", () => {
		expect(DbStorageParamsSchema.safeParse(DB).success).toBe(true);
		expect(
			DbStorageParamsSchema.safeParse({ output: "relation_growth_gb_24h" })
				.success,
		).toBe(false);
		expect(
			DbStorageParamsSchema.safeParse({ ...DB, relation: "x" }).success,
		).toBe(false);
	});

	it("dbStorageGrowthQuery pins the offset window", () => {
		expect(dbStorageGrowthQuery('env="x",node="y"')).toContain("offset 86400s");
	});

	it("registers through createGoalMetrics and is injected the metrics reader", async () => {
		const empty = Object.assign(async () => [], {
			unsafe: async () => [],
		}) as unknown as Sql;
		const queries: string[] = [];
		const service = createGoalMetrics({
			knowledgeSql: empty,
			observationsSql: empty,
			environment: "candidate-a",
			log: () => undefined,
			metricsQuery: {
				queryInstant: async ({ query }: { query: string }) => {
					queries.push(query);
					return { resultType: "vector", result: sample("1000000000") };
				},
			} as never,
		});
		const c = service.registry.get("poly.db-storage@1");
		expect(c.unitFor?.(DB)).toBe("GB");
		expect(c.windowSeconds?.(DB)).toBe(86_400);
		expect(c.historicalWindows).toBeFalsy();
		expect(c.budget.maxSourceCalls).toBe(1);
		const out = await c.compute(DB, ctx());
		expect(out).toMatchObject({ value: 1, complete: true });
		expect(queries[0]).toContain('node="test-node"');
		expect(queries[0]).toContain('env="candidate-a"');
	});
});
