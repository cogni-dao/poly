// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { CalculatorContext } from "@cogni/metrics";
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
	createGeoDomainAlignmentCalculator,
	GEO_DOMAIN_ALIGNMENT_BUDGET,
	GEO_DOMAIN_ALIGNMENT_CALCULATOR_ID,
	GeoDomainAlignmentParamsSchema,
	type GeoDomainAlignmentReader,
	geoDomainAlignmentQuery,
} from "@/bootstrap/capabilities/geo-domain-alignment-calculator";
import { createGoalMetrics } from "@/bootstrap/capabilities/goal-metrics";

vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

const END = "2026-12-26T06:00:00.000Z";
const ctx = (): CalculatorContext => ({
	window: { start: "2026-12-25T06:00:00.000Z", end: END },
	signal: new AbortController().signal,
	budget: GEO_DOMAIN_ALIGNMENT_BUDGET,
	read: (source) =>
		source(new AbortController().signal, GEO_DOMAIN_ALIGNMENT_BUDGET),
});

function reader(result: unknown[] | Error, resultType = "vector") {
	const fn = vi.fn(
		async (_: {
			query: string;
			time: Date;
			signal?: AbortSignal;
			maxResponseBytes?: number;
		}) => {
			if (result instanceof Error) throw result;
			return { resultType, result } as Awaited<
				ReturnType<GeoDomainAlignmentReader["queryInstant"]>
			>;
		},
	);
	return { query: { queryInstant: fn } as GeoDomainAlignmentReader, fn };
}

const cell = (
	site_jurisdiction: string,
	alignment: string,
	action: string,
	v: string | number,
) => ({
	metric: { site_jurisdiction, alignment, action },
	value: [1, String(v)] as const,
});

const calc = (r?: GeoDomainAlignmentReader) =>
	createGeoDomainAlignmentCalculator({
		node: "4b06359a-a859-4399-888e-a8c7a6696f7e",
		environment: "production",
		...(r ? { prometheus: { query: r } } : {}),
	});

describe("poly.geo-domain-alignment@1 compute", () => {
	it("computes 1d and 30d_rolling queries with closed labels", async () => {
		const r = reader([
			cell("global", "aligned", "pass", 95),
			cell("global", "misaligned_blocked", "redirect_us", 3),
			cell("global", "misaligned_served", "header_us_fallback", 2),
			cell("global", "internal_or_unknown", "pass", 40),
		]);
		const out1d = await calc(r.query).compute(
			{ output: "misaligned_served", window: "1d", min_requests: 10 },
			ctx(),
		);
		expect(out1d).toMatchObject({
			value: 2,
			unit: "misaligned_served",
			complete: true,
		});
		expect(r.fn.mock.calls[0]?.[0].query).toBe(
			'sum by (site_jurisdiction, alignment, action) (increase(poly_geo_domain_access_total{env="production",node="4b06359a-a859-4399-888e-a8c7a6696f7e"}[24h]))',
		);

		const out30d = await calc(r.query).compute(
			{ output: "total_requests", window: "30d_rolling", min_requests: 10 },
			ctx(),
		);
		expect(out30d).toMatchObject({ value: 100, complete: true });
		expect(geoDomainAlignmentQuery('env="p"', "30d_rolling")).toContain(
			"[30d]",
		);
	});

	it("guards fractional misaligned_served > 0 via Math.ceil even below min_requests", async () => {
		const r = reader([
			cell("global", "misaligned_served", "header_us_fallback", 0.2),
		]);
		const out = await calc(r.query).compute(
			{ output: "misaligned_served", window: "1d", min_requests: 50 },
			ctx(),
		);
		expect(out).toMatchObject({ value: 1, complete: true });
		expect(out.evidenceRefs).toContain("fractional_violation_guard");
	});

	it("enforces ABSENT_IS_NOT_ZERO and rejects invalid vectors/labels", async () => {
		expect(
			await calc(reader([]).query).compute(
				{ output: "misaligned_served", window: "1d" },
				ctx(),
			),
		).toMatchObject({ complete: false, reason: "history_unavailable" });

		expect(
			await calc(
				reader([cell("global", "internal_or_unknown", "pass", 5)]).query,
			).compute(
				{ output: "misaligned_served", window: "1d", min_requests: 1 },
				ctx(),
			),
		).toMatchObject({ complete: false, reason: "zero_denominator" });

		expect(
			await calc(reader([cell("eu", "aligned", "pass", 10)]).query).compute(
				{ output: "total_requests", window: "1d" },
				ctx(),
			),
		).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});

		expect(
			await calc().compute({ output: "total_requests", window: "1d" }, ctx()),
		).toMatchObject({ complete: false, reason: "source_failed" });
	});

	it("validates strict params and registers inside createGoalMetrics", () => {
		expect(
			GeoDomainAlignmentParamsSchema.safeParse({
				output: "misaligned_served",
				window: "total",
			}).success,
		).toBe(false);

		const empty = Object.assign(async () => [], {
			unsafe: async () => [],
		}) as unknown as Sql;
		const service = createGoalMetrics({
			knowledgeSql: empty,
			observationsSql: empty,
			environment: "production",
			log: () => undefined,
		});
		const c = service.registry.get(GEO_DOMAIN_ALIGNMENT_CALCULATOR_ID);
		expect(
			c.windowSeconds?.({ output: "misaligned_served", window: "1d" }),
		).toBe(86_400);
		expect(
			c.windowSeconds?.({ output: "misaligned_served", window: "30d_rolling" }),
		).toBe(2_592_000);
	});
});
