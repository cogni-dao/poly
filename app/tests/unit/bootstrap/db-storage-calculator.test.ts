// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.db-storage@1`: growth of Poly's database or one table over 24 hours,
 * read from the `poly_db_*` gauges through a fake Prometheus instant reader.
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
	dbStorageQuery,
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
const REL = {
	output: "relation_growth_gb_24h",
	relation: "poly_trader_fills",
} as const;

describe("poly.db-storage@1 compute", () => {
	it("database growth: delta bytes in GB, one scoped call", async () => {
		const r = reader(sample("2500000000"));
		const out = await calc(r.query).compute(DB, ctx());
		expect(out).toMatchObject({ value: 2.5, unit: "GB", complete: true });
		expect(r.fn).toHaveBeenCalledTimes(1);
		const q = r.queries[0] ?? "";
		expect(q).toContain(
			'poly_db_database_bytes{env="candidate-a",node="4b06359a-a859-4399-888e-a8c7a6696f7e"}',
		);
		// max across pods BEFORE delta, so a new leader's first sample is not a jump.
		expect(q.startsWith("delta(max(")).toBe(true);
		expect(q).toContain("> 0)[86400s:5m]");
		expect(out.evidenceRefs).toContain("delta_bytes:2500000000");
		expect(out.evidenceRefs).toContain("query:poly.db-storage.growth_gb_24h@1");
	});

	it("relation growth selects exactly one relation", async () => {
		const r = reader(sample("1000000000"));
		const out = await calc(r.query).compute(REL, ctx());
		expect(out).toMatchObject({ value: 1, complete: true });
		expect(r.queries[0]).toContain('relation="poly_trader_fills"');
		expect(r.queries[0]).toContain("poly_db_relation_bytes{");
		expect(out.evidenceRefs).toContain("relation:poly_trader_fills");
	});

	it("shrinkage is a real negative reading, not unavailable", async () => {
		const out = await calc(reader(sample("-500000000")).query).compute(
			DB,
			ctx(),
		);
		expect(out).toMatchObject({ value: -0.5, complete: true });
	});

	it("empty vector (absent, stale or partial) is unavailable, never 0", async () => {
		const out = await calc(reader([]).query).compute(DB, ctx());
		expect(out.complete).toBe(false);
		expect(out.reason).toBe("history_unavailable");
		expect(out.evidenceRefs).toContain("series_absent_stale_or_partial");
	});

	it("the query guards freshness and window coverage", () => {
		const q = dbStorageQuery('poly_db_database_bytes{env="x",node="y"}');
		expect(q).toContain("> time() - 600");
		expect(q).toContain("< time() - 77760");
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
});

describe("poly.db-storage@1 params", () => {
	it("relation is required exactly for relation_growth_gb_24h", () => {
		expect(DbStorageParamsSchema.safeParse(DB).success).toBe(true);
		expect(DbStorageParamsSchema.safeParse(REL).success).toBe(true);
		expect(
			DbStorageParamsSchema.safeParse({ output: "relation_growth_gb_24h" })
				.success,
		).toBe(false);
		expect(
			DbStorageParamsSchema.safeParse({ ...DB, relation: "poly_x" }).success,
		).toBe(false);
	});

	it("a relation that could widen the selector is rejected", () => {
		for (const relation of ['a"}|up{x="', "Poly", "a b", "1x", ""])
			expect(
				DbStorageParamsSchema.safeParse({
					output: "relation_growth_gb_24h",
					relation,
				}).success,
			).toBe(false);
		expect(DbStorageParamsSchema.safeParse({ ...DB, extra: 1 }).success).toBe(
			false,
		);
	});

	it("registers through createGoalMetrics with its window and unit", () => {
		const empty = Object.assign(async () => [], {
			unsafe: async () => [],
		}) as unknown as Sql;
		const service = createGoalMetrics({
			knowledgeSql: empty,
			observationsSql: empty,
			environment: "test",
			log: () => undefined,
		});
		const c = service.registry.get("poly.db-storage@1");
		expect(c.unitFor?.(DB)).toBe("GB");
		expect(c.windowSeconds?.(DB)).toBe(86_400);
		expect(c.historicalWindows).toBeFalsy();
		expect(c.budget.maxSourceCalls).toBe(1);
	});
});
