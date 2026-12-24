// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.maker-execution-health@1` (task.1791071281, bug.5337):
 * cancel-pending-fill rate (storm-safe, limit quotes only) and sub-cent (0.001-tick)
 * quote share from `poly_copy_trade_fills` through an app-role `withTenantScope` reader.
 * No network, no Postgres.
 */
import type { Database } from "@cogni/db-client";
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import { createGoalMetrics } from "@/bootstrap/capabilities/goal-metrics";
import {
	createMakerExecutionHealthCalculator,
	MAKER_EXECUTION_HEALTH_BUDGET,
	MAKER_EXECUTION_HEALTH_CALCULATOR_ID,
	MakerExecutionHealthParamsSchema,
	type MakerExecutionHealthReader,
} from "@/bootstrap/capabilities/maker-execution-health-calculator";
import { createNodeAiMakerExecutionHealthReader } from "@/bootstrap/capabilities/maker-execution-health-reader";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";

vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

const ACCOUNT_ID = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
const START = "2026-12-24T17:00:00.000Z";
const END = "2026-12-24T18:00:00.000Z";

const ctx = (start = START, end = END): CalculatorContext => ({
	window: { start, end },
	signal: new AbortController().signal,
	budget: MAKER_EXECUTION_HEALTH_BUDGET,
	read: (source) =>
		source(new AbortController().signal, MAKER_EXECUTION_HEALTH_BUDGET),
});

interface RowInput {
	has_grant?: unknown;
	placed_orders?: number | string | bigint;
	missing_placement_orders?: number | string | bigint;
	non_limit_placed_orders?: number | string | bigint;
	placed_quote_orders?: number | string | bigint;
	missing_limit_price_orders?: number | string | bigint;
	out_of_range_price_orders?: number | string | bigint;
	subcent_quote_orders?: number | string | bigint;
	settled_filled_orders?: number | string | bigint;
	settled_pending_fill_orders?: number | string | bigint;
	settled_cancel_pending_flag_orders?: number | string | bigint;
	pending_unsettled_orders?: number | string | bigint;
	flag_only_unsettled_orders?: number | string | bigint;
	matched_or_filled_orders?: number | string | bigint;
	cancel_pending_orders?: number | string | bigint;
}

function makeRow(overrides: RowInput = {}) {
	return {
		has_grant: true,
		placed_orders: 100,
		missing_placement_orders: 0,
		non_limit_placed_orders: 0,
		placed_quote_orders: 100,
		missing_limit_price_orders: 0,
		out_of_range_price_orders: 0,
		subcent_quote_orders: 45,
		settled_filled_orders: 20,
		settled_pending_fill_orders: 10,
		settled_cancel_pending_flag_orders: 10,
		pending_unsettled_orders: 0,
		flag_only_unsettled_orders: 0,
		matched_or_filled_orders: 20,
		cancel_pending_orders: 10,
		...overrides,
	};
}

function fakeReader(result: unknown) {
	const fn = vi.fn(async (_req: Parameters<MakerExecutionHealthReader>[0]) => {
		if (result instanceof Error) throw result;
		return result;
	});
	return { read: fn as MakerExecutionHealthReader, fn };
}

const baseParams = (
	output: "cancel_pending_fill_rate_pct" | "subcent_quote_share_pct",
) => ({
	algorithm_id: "poly.market-maker.two-sided" as const,
	billing_account_id: ACCOUNT_ID,
	hours: 1,
	mode: "live" as const,
	output,
});

describe("poly.maker-execution-health@1 params", () => {
	it("accepts valid strict params and rejects unknown keys or out-of-range bounds", () => {
		expect(
			MakerExecutionHealthParamsSchema.safeParse(
				baseParams("cancel_pending_fill_rate_pct"),
			).success,
		).toBe(true);
		expect(
			MakerExecutionHealthParamsSchema.safeParse({
				...baseParams("subcent_quote_share_pct"),
				extra: true,
			}).success,
		).toBe(false);
		expect(
			MakerExecutionHealthParamsSchema.safeParse({
				...baseParams("cancel_pending_fill_rate_pct"),
				hours: 25,
			}).success,
		).toBe(false);
		expect(
			MakerExecutionHealthParamsSchema.safeParse({
				...baseParams("cancel_pending_fill_rate_pct"),
				min_fills: 0,
			}).success,
		).toBe(false);
	});
});

describe("poly.maker-execution-health@1 compute", () => {
	it("computes cancel_pending_fill_rate_pct across settled and unsettled pending-fill orders", async () => {
		// Active associate_trades-lag storm: 5 settled fills (0 flagged), 15 unsettled pending fills => 15/20 = 75%.
		const r = fakeReader([
			makeRow({
				settled_filled_orders: 5,
				settled_pending_fill_orders: 0,
				settled_cancel_pending_flag_orders: 0,
				pending_unsettled_orders: 15,
				flag_only_unsettled_orders: 2,
				matched_or_filled_orders: 20,
				cancel_pending_orders: 15,
			}),
		]);
		const out = await createMakerExecutionHealthCalculator({
			read: r.read,
		}).compute(baseParams("cancel_pending_fill_rate_pct"), ctx());
		expect(out).toMatchObject({ value: 75, unit: "%", complete: true });
		expect(out.evidenceRefs).toContain(
			"basis:cancel_pending_proxy_not_match_time_pickoff",
		);
		expect(
			out.evidenceRefs.some((e) =>
				e.includes("pending_unsettled=15,flag_only_unsettled=2"),
			),
		).toBe(true);
		expect(r.fn).toHaveBeenCalledTimes(1);
	});

	it("computes subcent_quote_share_pct over limit quotes only (excludes market_fok takes)", async () => {
		// node-postgres { rows } wrapper shape; 100 total placed = 80 limit + 20 non-limit; 18/80 = 22.5%.
		const r = fakeReader({
			rows: [
				makeRow({
					placed_orders: 100,
					non_limit_placed_orders: 20,
					placed_quote_orders: 80,
					subcent_quote_orders: 18,
				}),
			],
		});
		const out = await createMakerExecutionHealthCalculator({
			read: r.read,
		}).compute(baseParams("subcent_quote_share_pct"), ctx());
		expect(out).toMatchObject({ value: 22.5, unit: "%", complete: true });
		expect(
			out.evidenceRefs.some((e) =>
				e.includes(
					"placed:total=100,limit=80,non_limit=20,missing_placement=0",
				),
			),
		).toBe(true);
	});

	it("refuses metric_authority_unavailable when has_grant is false before any zero-denominator check", async () => {
		const r = fakeReader([
			{
				has_grant: false,
				placed_orders: 0,
				matched_or_filled_orders: 0,
			},
		]);
		const out = await createMakerExecutionHealthCalculator({
			read: r.read,
		}).compute(baseParams("cancel_pending_fill_rate_pct"), ctx());
		expect(out).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(out.evidenceRefs).toContain("detail=no_account_read_grant");
	});

	it("refuses zero_denominator and insufficient_history instead of returning 0", async () => {
		const empty = fakeReader([
			makeRow({
				placed_orders: 0,
				placed_quote_orders: 0,
				subcent_quote_orders: 0,
				settled_filled_orders: 0,
				settled_pending_fill_orders: 0,
				settled_cancel_pending_flag_orders: 0,
				matched_or_filled_orders: 0,
				cancel_pending_orders: 0,
			}),
		]);
		expect(
			await createMakerExecutionHealthCalculator({ read: empty.read }).compute(
				baseParams("cancel_pending_fill_rate_pct"),
				ctx(),
			),
		).toMatchObject({ complete: false, reason: "zero_denominator" });
		expect(
			await createMakerExecutionHealthCalculator({ read: empty.read }).compute(
				baseParams("subcent_quote_share_pct"),
				ctx(),
			),
		).toMatchObject({ complete: false, reason: "zero_denominator" });

		const sparse = fakeReader([
			makeRow({
				placed_orders: 12,
				placed_quote_orders: 12,
				subcent_quote_orders: 6,
				settled_filled_orders: 4,
				settled_pending_fill_orders: 2,
				settled_cancel_pending_flag_orders: 2,
				matched_or_filled_orders: 4,
				cancel_pending_orders: 2,
			}),
		]);
		expect(
			await createMakerExecutionHealthCalculator({ read: sparse.read }).compute(
				baseParams("cancel_pending_fill_rate_pct"),
				ctx(),
			),
		).toMatchObject({ complete: false, reason: "insufficient_history" });
		expect(
			await createMakerExecutionHealthCalculator({ read: sparse.read }).compute(
				baseParams("subcent_quote_share_pct"),
				ctx(),
			),
		).toMatchObject({ complete: false, reason: "insufficient_history" });
	});

	it("fails closed on missing placement, missing or out-of-range limit_price, bad rows, and broken partitions", async () => {
		const missingPlacement = fakeReader([
			makeRow({
				placed_orders: 101,
				missing_placement_orders: 1,
				placed_quote_orders: 100,
			}),
		]);
		expect(
			await createMakerExecutionHealthCalculator({
				read: missingPlacement.read,
			}).compute(baseParams("subcent_quote_share_pct"), ctx()),
		).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
			evidenceRefs: expect.arrayContaining(["detail=placement_missing:1"]),
		});

		const missingPrice = fakeReader([
			makeRow({ missing_limit_price_orders: 2, subcent_quote_orders: 10 }),
		]);
		expect(
			await createMakerExecutionHealthCalculator({
				read: missingPrice.read,
			}).compute(baseParams("subcent_quote_share_pct"), ctx()),
		).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
			evidenceRefs: expect.arrayContaining(["detail=limit_price_missing:2"]),
		});

		const badPrice = fakeReader([
			makeRow({ out_of_range_price_orders: 1, subcent_quote_orders: 10 }),
		]);
		expect(
			await createMakerExecutionHealthCalculator({
				read: badPrice.read,
			}).compute(baseParams("subcent_quote_share_pct"), ctx()),
		).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
			evidenceRefs: expect.arrayContaining([
				"detail=limit_price_out_of_range:1",
			]),
		});

		const brokenPartition = fakeReader([
			makeRow({
				placed_orders: 99,
				placed_quote_orders: 90,
				missing_placement_orders: 0,
				non_limit_placed_orders: 0,
			}),
		]);
		expect(
			await createMakerExecutionHealthCalculator({
				read: brokenPartition.read,
			}).compute(baseParams("cancel_pending_fill_rate_pct"), ctx()),
		).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
			evidenceRefs: expect.arrayContaining(["detail=inconsistent_counts"]),
		});

		const emptyRows = fakeReader([]);
		expect(
			await createMakerExecutionHealthCalculator({
				read: emptyRows.read,
			}).compute(baseParams("cancel_pending_fill_rate_pct"), ctx()),
		).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
			evidenceRefs: expect.arrayContaining(["detail=invalid_rows"]),
		});

		const missingReader = await createMakerExecutionHealthCalculator(
			{},
		).compute(baseParams("cancel_pending_fill_rate_pct"), ctx());
		expect(missingReader).toMatchObject({
			complete: false,
			reason: "source_failed",
			evidenceRefs: expect.arrayContaining(["detail=reader:not_configured"]),
		});
	});

	it("registers through createGoalMetrics when makerExecutionHealthReader is supplied", async () => {
		const r = fakeReader([makeRow()]);
		const service = createGoalMetrics({
			knowledgeSql: (() => {
				throw new Error("unused");
			}) as never,
			observationsSql: (() => {
				throw new Error("unused");
			}) as never,
			environment: "production",
			log: () => undefined,
			makerExecutionHealthReader: r.read,
		});
		const calc = service.registry.get(MAKER_EXECUTION_HEALTH_CALCULATOR_ID);
		expect(calc).toBeDefined();
		expect(calc?.unit).toBe("%");
		expect(calc?.display).toBe("volume");
	});
});

describe("createNodeAiMakerExecutionHealthReader", () => {
	function stringifySql(q: unknown): string {
		if (typeof q === "string") return q;
		if (q && typeof q === "object" && "queryChunks" in q) {
			return (q as { queryChunks: unknown[] }).queryChunks
				.map((chunk) =>
					chunk && typeof chunk === "object" && "value" in chunk
						? String((chunk as { value: unknown }).value)
						: stringifySql(chunk),
				)
				.join("");
		}
		return "";
	}

	it("runs inside withTenantScope as NODE_AI_PRINCIPAL_ID with statement_timeout and agent_has_scope", async () => {
		const statements: string[] = [];
		const fakeTx = {
			execute: vi.fn(async (q: unknown) => {
				statements.push(stringifySql(q));
				return [makeRow()];
			}),
		};
		const fakeDb = {
			transaction: vi.fn(async (fn: (tx: typeof fakeTx) => Promise<unknown>) =>
				fn(fakeTx),
			),
		} as unknown as Database;

		const read = createNodeAiMakerExecutionHealthReader({ db: () => fakeDb });
		const result = await read({
			billingAccountId: ACCOUNT_ID,
			algorithmId: "poly.market-maker.two-sided",
			mode: "live",
			windowStart: new Date(START),
			windowEnd: new Date(END),
		});

		expect(Array.isArray(result)).toBe(true);
		expect(statements[0]).toContain(
			`SET LOCAL app.current_user_id = '${NODE_AI_PRINCIPAL_ID}'`,
		);
		expect(statements[1]).toContain("SET LOCAL statement_timeout = '2s'");
		expect(statements[2]).toContain("agent_has_scope(");
		expect(statements[2]).toContain("'account:read'");
		expect(statements[2]).toContain("attributes->>'placement' = 'limit'");
		expect(statements[2]).not.toContain("agent_capability_grants");
		expect(statements[2]).not.toContain("light_leg_take");
	});

	it("rejects on client acquire timeout without waiting for a hung transaction", async () => {
		const fakeDb = {
			transaction: vi.fn(() => new Promise(() => undefined)),
		} as unknown as Database;
		const read = createNodeAiMakerExecutionHealthReader({
			db: () => fakeDb,
			timeoutMs: 25,
		});
		await expect(
			read({
				billingAccountId: ACCOUNT_ID,
				algorithmId: "poly.market-maker.two-sided",
				mode: "live",
				windowStart: new Date(START),
				windowEnd: new Date(END),
			}),
		).rejects.toThrow("maker_execution_health_read_timeout");
	});
});
