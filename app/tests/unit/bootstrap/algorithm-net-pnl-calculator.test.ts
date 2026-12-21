// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { PolyAccountAlgorithmNetPnlResponse } from "@cogni/poly-node-contracts";
/**
 * `poly.algorithm-net-pnl@1` (task.1791071044): params strictness, the composer's net P&L,
 * each refusal row of the design atom `independent-paper-pnl-design`, a valid control per
 * output, and fresh capability authorization for every output. No database.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import {
	ALGORITHM_NET_PNL_BUDGET,
	AlgorithmNetPnlParamsSchema,
	type AlgorithmNetPnlResult,
	createAlgorithmNetPnlCalculator,
	edgePct,
	netPerMarket,
} from "@/bootstrap/capabilities/algorithm-net-pnl-calculator";
import {
	composeAlgorithmNetPnl,
	type RawAlgorithmNetPnlRow,
} from "@/features/wallet-analysis/server/algorithm-net-pnl-read";

const ACCOUNT = "9d6b6c9e-6a3b-4b36-8a2e-2f6f9c7d1a01";
const MAKER = "poly.market-maker.two-sided";
const START = "2026-12-06T00:00:00.000Z";
const END = "2026-12-13T00:00:00.000Z";

const ctx: CalculatorContext = {
	window: { start: START, end: END },
	signal: new AbortController().signal,
	budget: ALGORITHM_NET_PNL_BUDGET,
	read: (source) =>
		source(new AbortController().signal, ALGORITHM_NET_PNL_BUDGET),
};

function row(over: Partial<RawAlgorithmNetPnlRow> = {}): RawAlgorithmNetPnlRow {
	return {
		lineage_assignments: null,
		lineage_version: null,
		lineage_config: null,
		lineage_complete: false,
		activity_placed: 0,
		activity_filled: 0,
		activity_markets: 0,
		activity_complete: false,
		activity_as_of_complete: false,
		activity_execution_complete: false,
		open_cost_complete: false,
		activity_sizes_complete: false,
		activity_min_size: null,
		activity_max_size: null,
		open_positions: 0,
		open_positions_complete: false,
		read_at: "2026-12-13T00:00:01.000Z",
		outcomes_as_of: "2026-12-12T23:00:00.000Z",
		modes: ["live"],
		settled_markets: "2",
		outcome_conflicts: "0",
		lookback_truncated: "0",
		lookback_complete: true,
		settled_fills: "4",
		buy_cost: "12.50000000",
		sell_proceeds: "1.40000000",
		settlement: "10.00000000",
		fees: "0",
		maker_fills: "4",
		recorded_fee_fills: "0",
		unknown_fee_fills: "0",
		fill_size_unknown: "0",
		net_short_tokens: "0",
		open_markets: "2",
		open_cost: "3.5",
		orders_placed: "9",
		orders_taker: "1",
		orders_unproven: "0",
		...over,
	};
}

const compose = (over: Partial<RawAlgorithmNetPnlRow> = {}) =>
	composeAlgorithmNetPnl({
		accountId: ACCOUNT,
		query: { algorithm_id: MAKER, window_start: START, window_end: END },
		lookbackStart: "2026-11-06T00:00:00.000Z",
		row: row(over),
	});

const params = (output: string, extra: Record<string, unknown> = {}) => ({
	algorithm_id: MAKER,
	billing_account_id: ACCOUNT,
	days: 7,
	output,
	...extra,
});

function calculatorFor(result: AlgorithmNetPnlResult) {
	const read = vi.fn(async () => result);
	return { calculator: createAlgorithmNetPnlCalculator({ read }), read };
}

const ok = (
	aggregate: PolyAccountAlgorithmNetPnlResponse,
): AlgorithmNetPnlResult => ({
	status: "ok",
	aggregate,
});

describe("poly.algorithm-net-pnl@1", () => {
	it("keeps database timeout distinct from other source failures", async () => {
		const timeout = calculatorFor({ status: "timeout" }).calculator;
		expect(await timeout.compute(params("net_pnl"), ctx)).toMatchObject({
			complete: false,
			reason: "source_timeout",
		});
		const failed = calculatorFor({ status: "failed" }).calculator;
		await expect(failed.compute(params("net_pnl"), ctx)).rejects.toThrow(
			"algorithm_net_pnl_read_failed",
		);
	});

	it("accepts the strict params and rejects anything else", () => {
		expect(AlgorithmNetPnlParamsSchema.parse(params("net_pnl"))).toBeTruthy();
		for (const bad of [
			params("net_pnl", { days: 0 }),
			params("net_pnl", { days: 31 }),
			params("pnl"),
			params("net_pnl", { billing_account_id: "flagship" }),
			params("net_pnl", { algorithm_id: "Maker" }),
			params("net_pnl", { wallet: "0xabc" }),
		]) {
			expect(AlgorithmNetPnlParamsSchema.safeParse(bad).success).toBe(false);
		}
	});

	it("composes net P&L = settlement + sells − buys − fees, and nulls it on any unknown", () => {
		expect(compose().settled.net_pnl_usdc).toBe(-1.1);
		expect(compose({ fees: "0.25" }).settled.net_pnl_usdc).toBe(-1.35);
		expect(compose({ unknown_fee_fills: "1" }).settled.net_pnl_usdc).toBeNull();
		expect(compose({ fill_size_unknown: "1" }).settled.net_pnl_usdc).toBeNull();
		expect(compose({ net_short_tokens: "1" }).settled.net_pnl_usdc).toBeNull();
		expect(compose({ settled_markets: "0" }).settled.net_pnl_usdc).toBeNull();
		expect(compose({ outcome_conflicts: "1" }).settled.net_pnl_usdc).toBeNull();
		expect(
			compose({ lookback_truncated: "1" }).settled.net_pnl_usdc,
		).toBeNull();
		expect(
			compose({ modes: ["live", "paper"] }).settled.net_pnl_usdc,
		).toBeNull();
	});

	it("reads each output through the capability (valid control)", async () => {
		const { calculator, read } = calculatorFor(ok(compose()));
		const net = await calculator.compute(params("net_pnl"), ctx);
		const fills = await calculator.compute(params("fills_count"), ctx);
		const takers = await calculator.compute(params("taker_order_count"), ctx);
		expect(net).toMatchObject({ value: -1.1, unit: "usdc", complete: true });
		expect(fills).toMatchObject({ value: 4, unit: "fills", complete: true });
		expect(takers).toMatchObject({ value: 1, unit: "orders", complete: true });
		expect(read).toHaveBeenCalledTimes(3);
		expect(net.evidenceRefs.join(" ")).toContain("unrealized=refused");
		expect(net.sourceWatermarks).toEqual([
			{ source: "poly_copy_trade_fills", asOf: "2026-12-13T00:00:01.000Z" },
		]);
	});

	it("rechecks authority on every output and recovers after a grant", async () => {
		let allowed = true;
		const read = vi.fn(
			async (): Promise<AlgorithmNetPnlResult> =>
				allowed ? ok(compose()) : { status: "authority_unavailable" },
		);
		const calculator = createAlgorithmNetPnlCalculator({ read });
		expect(await calculator.compute(params("net_pnl"), ctx)).toMatchObject({
			complete: true,
		});
		allowed = false;
		expect(await calculator.compute(params("fills_count"), ctx)).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		allowed = true;
		expect(await calculator.compute(params("fills_count"), ctx)).toMatchObject({
			complete: true,
			value: 4,
		});
	});

	it.each([
		[
			"net_pnl",
			{ unknown_fee_fills: "2" },
			"incomplete_or_invalid_source",
			"fee_basis_unavailable:2",
		],
		[
			"net_pnl",
			{ fill_size_unknown: "1" },
			"incomplete_or_invalid_source",
			"fill_size_unavailable:1",
		],
		[
			"fills_count",
			{ fill_size_unknown: "1" },
			"incomplete_or_invalid_source",
			"fill_size_unavailable:1",
		],
		[
			"net_pnl",
			{ net_short_tokens: "1" },
			"incomplete_or_invalid_source",
			"net_short_token:1",
		],
		[
			"net_pnl",
			{ outcome_conflicts: "1" },
			"incomplete_or_invalid_source",
			"outcome_conflict:1",
		],
		[
			"net_pnl",
			{ lookback_truncated: "2", lookback_complete: false },
			"insufficient_history",
			"cohort_completeness_unproven",
		],
		[
			"net_pnl",
			{ modes: ["live", "paper"] },
			"incomplete_or_invalid_source",
			"mixed_modes",
		],
		[
			"net_pnl",
			{ settled_markets: "0", settled_fills: "0" },
			"zero_denominator",
			"no_resolved_markets",
		],
		[
			"taker_order_count",
			{ orders_unproven: "3" },
			"incomplete_or_invalid_source",
			"order_placement_unproven:3",
		],
	] as const)("%s refuses %j as %s", async (output, over, reason, detail) => {
		const { calculator } = calculatorFor(ok(compose(over)));
		const sample = await calculator.compute(params(output), ctx);
		expect(sample).toMatchObject({ complete: false, reason });
		expect(sample.evidenceRefs).toContain(`detail=${detail}`);
	});

	it("refuses both cohort outputs when old-only history is possible, but preserves taker count", async () => {
		const { calculator } = calculatorFor(
			ok(compose({ lookback_complete: false, lookback_truncated: "0" })),
		);
		for (const output of ["net_pnl", "fills_count"]) {
			const sample = await calculator.compute(params(output), ctx);
			expect(sample).toMatchObject({
				complete: false,
				reason: "insufficient_history",
			});
			expect(sample.evidenceRefs).toContain(
				"detail=cohort_completeness_unproven",
			);
		}
		expect(
			await calculator.compute(params("taker_order_count"), ctx),
		).toMatchObject({ complete: true, value: 1 });
	});

	it("counts are valid at zero; an unknown fee does not block the fill count", async () => {
		const { calculator } = calculatorFor(
			ok(
				compose({
					settled_fills: "0",
					settled_markets: "0",
					orders_taker: "0",
					unknown_fee_fills: "0",
				}),
			),
		);
		expect(await calculator.compute(params("fills_count"), ctx)).toMatchObject({
			value: 0,
			complete: true,
		});
		expect(
			await calculator.compute(params("taker_order_count"), ctx),
		).toMatchObject({ value: 0, complete: true });
		const fee = calculatorFor(ok(compose({ unknown_fee_fills: "1" })));
		expect(
			await fee.calculator.compute(params("fills_count"), ctx),
		).toMatchObject({ value: 4, complete: true });
	});

	it("no node-ai grant is metric_authority_unavailable; a failed read throws", async () => {
		const denied = calculatorFor({ status: "authority_unavailable" });
		expect(
			await denied.calculator.compute(params("net_pnl"), ctx),
		).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
			sourceWatermarks: [{ source: "poly_copy_trade_fills", asOf: null }],
		});
		const failed = calculatorFor({ status: "failed" });
		await expect(
			failed.calculator.compute(params("net_pnl"), ctx),
		).rejects.toThrow("algorithm_net_pnl_read_failed");
	});
});

describe("poly.algorithm-net-pnl@1 short-window modes (task.1791071206)", () => {
	const hourParams = (output: string, extra: Record<string, unknown> = {}) => {
		const { days: _days, ...rest } = params(output);
		return { ...rest, hours: 1, ...extra };
	};

	it("takes exactly one of days or hours, within range", () => {
		expect(
			AlgorithmNetPnlParamsSchema.safeParse(hourParams("net_per_market"))
				.success,
		).toBe(true);
		for (const bad of [
			hourParams("net_per_market", { days: 7 }),
			{ ...hourParams("net_per_market"), hours: undefined },
			hourParams("net_per_market", { hours: 0 }),
			hourParams("net_per_market", { hours: 24 }),
			hourParams("net_per_market", { hours: 1.5 }),
		]) {
			expect(AlgorithmNetPnlParamsSchema.safeParse(bad).success).toBe(false);
		}
		// existing rows keep their params: days alone still parses
		const stored = params("net_pnl");
		expect(AlgorithmNetPnlParamsSchema.parse(stored)).toEqual(stored);
	});

	it("windowSeconds follows the mode", () => {
		const { calculator } = calculatorFor(ok(compose()));
		expect(calculator.windowSeconds(params("net_pnl"))).toBe(7 * 86_400);
		expect(calculator.windowSeconds(hourParams("net_per_market"))).toBe(3_600);
	});

	it("serves net per market and the market count from the same aggregate", async () => {
		const { calculator } = calculatorFor(ok(compose()));
		const net = await calculator.compute(hourParams("net_pnl"), ctx);
		const per = await calculator.compute(hourParams("net_per_market"), ctx);
		const count = await calculator.compute(hourParams("settled_markets"), ctx);
		expect(net).toMatchObject({ value: -1.1, complete: true });
		expect(per).toMatchObject({
			value: -0.55,
			unit: "usdc per market",
			complete: true,
		});
		expect(count).toMatchObject({ value: 2, unit: "markets", complete: true });
	});

	it("refuses 0 markets as insufficient_history for the new outputs, zero_denominator for net_pnl", async () => {
		const { calculator } = calculatorFor(
			ok(compose({ settled_markets: "0", settled_fills: "0" })),
		);
		for (const output of ["net_per_market", "settled_markets", "edge_pct"]) {
			const sample = await calculator.compute(hourParams(output), ctx);
			expect(sample).toMatchObject({
				complete: false,
				reason: "insufficient_history",
			});
			expect(sample.evidenceRefs).toContain("detail=no_resolved_markets");
		}
		const net = await calculator.compute(hourParams("net_pnl"), ctx);
		expect(net).toMatchObject({ complete: false, reason: "zero_denominator" });
	});

	it("lets lookback incompleteness and unknown fees beat the count check", async () => {
		const incomplete = calculatorFor(
			ok(
				compose({
					settled_markets: "0",
					lookback_complete: false,
					lookback_truncated: "1",
				}),
			),
		).calculator;
		expect(
			await incomplete.compute(hourParams("settled_markets"), ctx),
		).toMatchObject({
			reason: "insufficient_history",
		});
		const fee = calculatorFor(
			ok(compose({ unknown_fee_fills: "1" })),
		).calculator;
		for (const output of ["net_per_market", "settled_markets", "edge_pct"]) {
			const sample = await fee.compute(hourParams(output), ctx);
			expect(sample).toMatchObject({
				complete: false,
				reason: "incomplete_or_invalid_source",
			});
			expect(sample.evidenceRefs).toContain("detail=fee_basis_unavailable:1");
		}
	});

	it("netPerMarket is null for 0 markets or an unknown net, never 0", () => {
		expect(netPerMarket(-4.7, 3)).toBeCloseTo(-1.5667, 4);
		expect(netPerMarket(null, 3)).toBeNull();
		expect(netPerMarket(0, 0)).toBeNull();
	});

	it("serves edge as net over buy cost in percent, from the same aggregate", async () => {
		const { calculator } = calculatorFor(ok(compose()));
		// net -1.10 on a buy cost of 12.50
		const edge = await calculator.compute(hourParams("edge_pct"), ctx);
		expect(edge).toMatchObject({ unit: "% of cost", complete: true });
		expect(edge.value).toBeCloseTo(-8.8, 6);
		expect(calculator.unitFor?.(hourParams("edge_pct"))).toBe("% of cost");
		// existing rows are untouched by the new output
		const per = await calculator.compute(hourParams("net_per_market"), ctx);
		expect(per).toMatchObject({ value: -0.55, unit: "usdc per market" });
	});

	it("refuses edge on a buy cost of 0 as zero_denominator, never 0", async () => {
		const { calculator } = calculatorFor(
			ok(compose({ buy_cost: "0", settlement: "0", sell_proceeds: "0" })),
		);
		const edge = await calculator.compute(hourParams("edge_pct"), ctx);
		expect(edge).toMatchObject({ complete: false, reason: "zero_denominator" });
		expect(edge.evidenceRefs).toContain("detail=no_buy_cost");
	});

	it("edgePct is null for an unknown net or no buy cost, never 0", () => {
		expect(edgePct(-72.32, 2691.23)).toBeCloseTo(-2.6872, 4);
		expect(edgePct(null, 10)).toBeNull();
		expect(edgePct(0, 0)).toBeNull();
	});

	it("keeps the observation unit equal to the binding unit string", () => {
		const { calculator } = calculatorFor(ok(compose()));
		expect(calculator.unitFor?.(hourParams("net_per_market"))).toBe(
			"usdc per market",
		);
		expect(calculator.unitFor?.(params("net_pnl"))).toBe("usdc");
	});
});

describe("poly.algorithm-net-pnl@1 last_markets mode (task.1791071206 slice B)", () => {
	const lastParams = (output: string, extra: Record<string, unknown> = {}) => {
		const { days: _days, ...rest } = params(output);
		return { ...rest, last_markets: 5, ...extra };
	};
	const composeLast = (
		n: number | undefined,
		over: Partial<RawAlgorithmNetPnlRow> = {},
	) =>
		composeAlgorithmNetPnl({
			accountId: ACCOUNT,
			query: {
				algorithm_id: MAKER,
				window_start: START,
				window_end: "2026-12-09T00:00:00.000Z",
				...(n !== undefined ? { last_markets: n } : {}),
			},
			lookbackStart: "2026-11-06T00:00:00.000Z",
			row: row({ oldest_resolved_at: "2026-12-08T20:00:00.000Z", ...over }),
		});

	it("takes exactly one window mode and only the settled-cohort outputs", () => {
		const parse = (p: unknown) => AlgorithmNetPnlParamsSchema.safeParse(p);
		expect(parse(lastParams("net_per_market")).success).toBe(true);
		expect(parse(lastParams("edge_pct", { last_markets: 20 })).success).toBe(
			true,
		);
		expect(
			parse(lastParams("settled_markets", { last_markets: 100 })).success,
		).toBe(true);
		for (const bad of [
			lastParams("net_per_market", { days: 7 }),
			lastParams("net_per_market", { hours: 1 }),
			lastParams("net_per_market", { last_markets: 4 }),
			lastParams("net_per_market", { last_markets: 101 }),
			lastParams("net_per_market", { last_markets: 5.5 }),
			lastParams("net_pnl"),
			lastParams("fills_count"),
			lastParams("taker_order_count"),
		]) {
			expect(parse(bad).success).toBe(false);
		}
	});

	it("searches a 3 day window", () => {
		const { calculator } = calculatorFor(ok(composeLast(5)));
		expect(calculator.windowSeconds(lastParams("net_per_market"))).toBe(
			3 * 86_400,
		);
	});

	it("passes last_markets to the reader; two Ns are two requests", async () => {
		const { calculator, read } = calculatorFor(ok(composeLast(5)));
		await calculator.compute(lastParams("net_per_market"), ctx);
		await calculator.compute(
			lastParams("net_per_market", { last_markets: 20 }),
			ctx,
		);
		expect(read.mock.calls.map((c) => (c as unknown[])[0])).toMatchObject([
			{ lastMarkets: 5 },
			{ lastMarkets: 20 },
		]);
		// a days request carries no lastMarkets key
		await calculator.compute(params("net_pnl"), ctx);
		expect(read.mock.calls.at(-1)?.[0]).not.toHaveProperty("lastMarkets");
	});

	it("serves net per market and the count when N is reached, with the oldest settle in evidence", async () => {
		// 5 settled markets, net -1.1 (default row: 12.5 cost, 1.4 sells, 10 settlement)
		const reached = calculatorFor(
			ok(composeLast(5, { settled_markets: "5" })),
		).calculator;
		const count = await reached.compute(lastParams("settled_markets"), ctx);
		expect(count).toMatchObject({ value: 5, complete: true, unit: "markets" });
		expect(count.evidenceRefs).toContain(
			"last_markets=5,oldest_resolved_at=2026-12-08T20:00:00.000Z",
		);
		const per = await reached.compute(lastParams("net_per_market"), ctx);
		expect(per).toMatchObject({ complete: true, unit: "usdc per market" });
		expect(per.value).toBeCloseTo(-0.22, 9);
	});

	it("rejects an N under 5 at the params, not at the reader", () => {
		const bad = AlgorithmNetPnlParamsSchema.safeParse(
			lastParams("net_per_market", { last_markets: 2 }),
		);
		expect(bad.success).toBe(false);
		expect(JSON.stringify(bad.error?.issues)).toContain("last_markets");
	});

	it("refuses with fewer than N markets, after the other refusals", async () => {
		const short = calculatorFor(ok(composeLast(5))).calculator; // 2 markets
		for (const output of ["net_per_market", "settled_markets"]) {
			const sample = await short.compute(lastParams(output), ctx);
			expect(sample).toMatchObject({
				complete: false,
				reason: "insufficient_history",
			});
			expect(sample.evidenceRefs).toContain("detail=markets=2_of_5");
		}
		const zero = calculatorFor(
			ok(composeLast(5, { settled_markets: "0", settled_fills: "0" })),
		).calculator;
		expect(
			(await zero.compute(lastParams("net_per_market"), ctx)).evidenceRefs,
		).toContain("detail=no_resolved_markets");
		const fee = calculatorFor(
			ok(composeLast(5, { unknown_fee_fills: "1" })),
		).calculator;
		expect(await fee.compute(lastParams("net_per_market"), ctx)).toMatchObject({
			reason: "incomplete_or_invalid_source",
		});
		const incomplete = calculatorFor(
			ok(composeLast(5, { lookback_complete: false })),
		).calculator;
		expect(
			(await incomplete.compute(lastParams("net_per_market"), ctx))
				.evidenceRefs,
		).toContain("detail=cohort_completeness_unproven");
	});

	it("refuses when the reader did not echo last_markets (old node drops the param)", async () => {
		const { calculator } = calculatorFor(
			ok(composeLast(undefined, { settled_markets: "9" })),
		);
		const sample = await calculator.compute(lastParams("net_per_market"), ctx);
		expect(sample).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(sample.evidenceRefs).toContain("detail=last_markets_not_echoed");
	});

	it("composes the echo and oldest_resolved_at only with last_markets", () => {
		const withN = composeLast(5);
		expect(withN.last_markets).toBe(5);
		expect(withN.settled.oldest_resolved_at).toBe("2026-12-08T20:00:00.000Z");
		const without = composeLast(undefined);
		expect(without).not.toHaveProperty("last_markets");
		expect(without.settled).not.toHaveProperty("oldest_resolved_at");
		expect(
			composeLast(5, { oldest_resolved_at: null }).settled.oldest_resolved_at,
		).toBeNull();
	});
});
