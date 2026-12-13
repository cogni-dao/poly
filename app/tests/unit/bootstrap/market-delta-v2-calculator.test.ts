// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.market-delta@2` (story.5031 S4b): a client of the saved-rows capability aggregate. The
 * reader is faked; the calculator must add no formula, so every value is a field of the aggregate
 * the capability returned for the same run, and every unknown is a typed reason, never a 0.
 */
import type { PolyMarketDeltasAggregate } from "@cogni/poly-node-contracts";
import type { CalculatorContext, MetricSample } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import {
	createMarketDeltaV2Calculator,
	MARKET_DELTA_V2_CALCULATOR_ID,
	MarketDeltaV2ParamsSchema,
	createMarketDeltaDeclaredPairsReader,
	MARKET_DELTA_SPEC_ROW_CAP,
	marketDeltaPairsFromDefinitions,
} from "@/bootstrap/capabilities/market-delta-calculator";
import type {
	MarketDeltaAggregateReader,
	MarketDeltaAggregateResult,
} from "@/bootstrap/capabilities/market-delta-node-ai-reader";

const OURS = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";
const TARGET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const RUN_OURS = "11111111-1111-4111-8111-111111111111";
const RUN_TARGET = "22222222-2222-4222-8222-222222222222";
const WINDOW = {
	start: "2026-11-29T00:00:00.000Z",
	end: "2026-12-06T00:00:00.000Z",
};

function context(): CalculatorContext {
	return {
		window: WINDOW,
		signal: new AbortController().signal,
		budget: {
			timeoutMs: 20_000,
			maxSourceCalls: 2,
			maxRows: 10,
			maxResponseBytes: 1,
		},
		read: (source) => source(new AbortController().signal, {} as never),
	};
}

function aggregate(
	patch: Partial<PolyMarketDeltasAggregate> = {},
): PolyMarketDeltasAggregate {
	return {
		eligible_markets: 40,
		comparable_markets: 25,
		follow_rate_pct: 62.5,
		threshold_pct: 10,
		within_threshold_share_pct: 20,
		within_threshold_share_of_comparable_pct: 32,
		median_abs_gap_pct: 14.25,
		mean_abs_gap_pct: 21.5,
		min_comparable: 20,
		histogram: [],
		our_fees_usdc: 16.02,
		our_cost_usdc: 1042.43,
		fee_share_pct: 1.536,
		...patch,
	};
}

const FRESH = {
	calculator_version: 2 as const,
	status: "fresh" as const,
	max_age_seconds: 5400 as const,
	age_seconds: 600,
	runs: [
		{
			wallet_address: OURS,
			role: "ours" as const,
			run_id: RUN_OURS,
			ended_at: "2026-12-05T23:50:00.000Z",
		},
		{
			wallet_address: TARGET,
			role: "target" as const,
			run_id: RUN_TARGET,
			ended_at: "2026-12-05T23:51:00.000Z",
		},
	],
};

function ok(
	patch: Partial<PolyMarketDeltasAggregate> = {},
	freshness:
		| typeof FRESH
		| (Omit<typeof FRESH, "status"> & {
				status: "stale" | "never_run";
		  }) = FRESH,
): MarketDeltaAggregateResult {
	return { status: "ok", aggregate: aggregate(patch), freshness };
}

async function compute(
	result: MarketDeltaAggregateResult,
	output: string,
	extra: Record<string, unknown> = {},
): Promise<{ sample: MetricSample; read: ReturnType<typeof vi.fn> }> {
	const read = vi.fn<MarketDeltaAggregateReader>(async () => result);
	const calculator = createMarketDeltaV2Calculator({ read });
	const sample = await calculator.compute(
		{ wallet: OURS, target: TARGET, days: 7, output, ...extra },
		context(),
	);
	return { sample, read };
}

describe("poly.market-delta@2", () => {
	it("is a distinct id beside @1 and declares percent units", () => {
		const calculator = createMarketDeltaV2Calculator({ read: vi.fn() });
		expect(calculator.id).toBe("poly.market-delta@2");
		expect(MARKET_DELTA_V2_CALCULATOR_ID).toBe("poly.market-delta@2");
		const params = { wallet: OURS, target: TARGET, days: 7 };
		expect(
			calculator.unitFor?.({ ...params, output: "within_threshold_share" }),
		).toBe("%");
		expect(calculator.unitFor?.({ ...params, output: "median_abs_gap" })).toBe(
			"%",
		);
		expect(calculator.unitFor?.({ ...params, output: "fees_usdc" })).toBe(
			"usdc",
		);
		expect(
			calculator.windowSeconds?.({ ...params, output: "follow_rate" }),
		).toBe(7 * 86_400);
	});

	it("rejects a threshold in percentage points of @1 and unknown params", () => {
		expect(() =>
			MarketDeltaV2ParamsSchema.parse({
				wallet: OURS,
				target: TARGET,
				days: 7,
				output: "follow_rate",
				threshold_pp: 5,
			}),
		).toThrow();
	});

	it.each([
		["within_threshold_share", 20],
		["within_threshold_share_of_comparable", 32],
		["follow_rate", 62.5],
		["median_abs_gap", 14.25],
		["fee_share", 1.536],
		["fees_usdc", 16.02],
		["eligible_markets", 40],
		["comparable_markets", 25],
	])(
		"%s equals the capability aggregate field and cites both run ids",
		async (output, expected) => {
			const { sample } = await compute(ok(), output);
			expect(sample).toMatchObject({ value: expected, complete: true });
			expect(sample.evidenceRefs).toEqual(
				expect.arrayContaining([`run:${RUN_OURS}`, `run:${RUN_TARGET}`]),
			);
			expect(sample.sourceWatermarks).toEqual([
				{ source: "poly_market_delta_rows", asOf: "2026-12-05T23:50:00.000Z" },
			]);
		},
	);

	it("asks the capability for the window of the reading and the declared pair", async () => {
		const { read } = await compute(ok(), "follow_rate", { threshold_pct: 5 });
		expect(read).toHaveBeenCalledWith({
			wallet: OURS,
			target: TARGET,
			windowStart: WINDOW.start,
			windowEnd: WINDOW.end,
			thresholdPct: 5,
		});
	});

	it("without a node-ai grant the reading is metric_authority_unavailable, never 0 as a value", async () => {
		const { sample } = await compute(
			{ status: "authority_unavailable" },
			"within_threshold_share",
		);
		expect(sample).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
	});

	it("a stale or never-run source is incomplete_or_invalid_source and still cites the runs", async () => {
		const stale = { ...FRESH, status: "stale" as const, age_seconds: 7200 };
		const { sample } = await compute(ok({}, stale), "within_threshold_share");
		expect(sample).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(sample.evidenceRefs).toEqual(
			expect.arrayContaining([`run:${RUN_OURS}`]),
		);
		const never = {
			...FRESH,
			status: "never_run" as const,
			age_seconds: null,
			runs: [],
		};
		expect((await compute(ok({}, never), "follow_rate")).sample.reason).toBe(
			"incomplete_or_invalid_source",
		);
	});

	it("an undefined share is zero_denominator and a median below the floor is insufficient_history", async () => {
		const empty = ok({
			eligible_markets: 0,
			comparable_markets: 0,
			follow_rate_pct: null,
			within_threshold_share_pct: null,
			within_threshold_share_of_comparable_pct: null,
			median_abs_gap_pct: null,
			mean_abs_gap_pct: null,
			fee_share_pct: null,
			our_fees_usdc: 0,
			our_cost_usdc: 0,
		});
		for (const output of [
			"within_threshold_share",
			"follow_rate",
			"fee_share",
			"fees_usdc",
		]) {
			expect((await compute(empty, output)).sample.reason).toBe(
				"zero_denominator",
			);
		}
		const thin = ok({
			comparable_markets: 5,
			median_abs_gap_pct: null,
			mean_abs_gap_pct: null,
		});
		const { sample } = await compute(thin, "median_abs_gap");
		expect(sample).toMatchObject({
			complete: false,
			reason: "insufficient_history",
		});
		// The KPI share still reads: it divides by eligible markets, not by comparable ones.
		expect(
			(await compute(thin, "within_threshold_share")).sample.complete,
		).toBe(true);
	});

	it("a failed read throws so the engine records source_failed", async () => {
		await expect(
			compute({ status: "failed" }, "follow_rate"),
		).rejects.toThrow();
	});

	it("shares one capability call across the outputs of one window", async () => {
		const read = vi.fn<MarketDeltaAggregateReader>(async () => ok());
		const calculator = createMarketDeltaV2Calculator({ read });
		for (const output of [
			"within_threshold_share",
			"follow_rate",
			"median_abs_gap",
		]) {
			await calculator.compute(
				{ wallet: OURS, target: TARGET, days: 7, output },
				context(),
			);
		}
		expect(read).toHaveBeenCalledTimes(1);
	});
});

describe("marketDeltaPairsFromDefinitions (bug.5137): the writer tracks what the KPIs read", () => {
	const RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
	const FLAGSHIP = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";
	const spec = (id: string, params: Record<string, unknown>, calculatorId = MARKET_DELTA_V2_CALCULATOR_ID) => ({
		id,
		spec: { calculatorId, params },
	});
	// The production flagship fidelity definitions as registered 2026-12-09.
	const FLAGSHIP_SPECS = [
		spec("flagship-delta-within10-7d", { days: 7, output: "within_threshold_share", target: RN1, wallet: FLAGSHIP, threshold_pct: 10 }),
		spec("flagship-delta-within1-7d", { days: 7, output: "within_threshold_share", target: RN1, wallet: FLAGSHIP, threshold_pct: 1 }),
		spec("flagship-delta-median-7d", { days: 7, output: "median_abs_gap", target: RN1, wallet: FLAGSHIP }),
		spec("flagship-follow-rate-7d", { days: 7, output: "follow_rate", target: RN1, wallet: FLAGSHIP }),
		spec("flagship-fees-7d", { days: 7, output: "fees_usdc", target: RN1, wallet: FLAGSHIP }),
	];

	it("pins the tracked pair to the registered flagship specs", () => {
		expect(marketDeltaPairsFromDefinitions(FLAGSHIP_SPECS)).toEqual([
			{
				ourWallet: FLAGSHIP,
				targetWallet: RN1,
				metricIds: [
					"flagship-delta-median-7d",
					"flagship-delta-within1-7d",
					"flagship-delta-within10-7d",
					"flagship-fees-7d",
					"flagship-follow-rate-7d",
				],
			},
		]);
	});

	it("ignores other calculators and specs the calculator itself would refuse", () => {
		const other = "0x8ca45685c5827f7acfdd890214180c4ea9d0bf58";
		expect(
			marketDeltaPairsFromDefinitions([
				...FLAGSHIP_SPECS,
				spec("flagship-pnl-7d", { days: 7, output: "net_pnl", wallet: FLAGSHIP }, "poly.wallet-pnl@1"),
				spec("bad-checksum", { days: 7, output: "follow_rate", target: RN1, wallet: "0x8CA45685c5827f7acfdd890214180c4ea9d0bf58" }),
				spec("second-pair", { days: 7, output: "follow_rate", target: RN1, wallet: other }),
			]).map((p) => [p.ourWallet, p.targetWallet]),
		).toEqual([
			[FLAGSHIP, RN1],
			[other, RN1],
		]);
	});
});

describe("createMarketDeltaDeclaredPairsReader (bug.5137): one definitions-only read", () => {
	const RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
	const FLAGSHIP = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";
	const stored = (params: Record<string, unknown>, calculatorId = MARKET_DELTA_V2_CALCULATOR_ID) => ({
		calculatorId,
		params,
		cadenceSeconds: 3600,
		maxAgeSeconds: 7200,
	});

	it("reads id and metric_spec only, once, and returns the declared pairs", async () => {
		const unsafe = vi.fn(async () => [
			{ id: "flagship-follow-rate-7d", metric_spec: JSON.stringify(stored({ days: 7, output: "follow_rate", target: RN1, wallet: FLAGSHIP })) },
			{ id: "flagship-delta-median-7d", metric_spec: stored({ days: 7, output: "median_abs_gap", target: RN1, wallet: FLAGSHIP }) },
			{ id: "flagship-pnl-7d", metric_spec: stored({ days: 7, output: "net_pnl", wallet: FLAGSHIP }, "poly.wallet-pnl@1") },
			{ id: "broken", metric_spec: "{not json" },
		]);
		const pairs = await createMarketDeltaDeclaredPairsReader({ unsafe })();
		expect(unsafe).toHaveBeenCalledOnce();
		expect(String((unsafe.mock.calls[0] as unknown[])[0])).toMatch(
			/^SELECT id, metric_spec FROM knowledge WHERE metric_spec IS NOT NULL AND status <> 'deprecated'/,
		);
		expect(pairs).toEqual([
			{
				ourWallet: FLAGSHIP,
				targetWallet: RN1,
				metricIds: ["flagship-delta-median-7d", "flagship-follow-rate-7d"],
			},
		]);
	});

	it.each([
		["no knowledge store", undefined, "metrics_unavailable"],
		["a failed read", { unsafe: async () => { throw new Error("conn"); } }, "doltgres_error"],
		[
			"more rows than the cap",
			{ unsafe: async () => Array.from({ length: MARKET_DELTA_SPEC_ROW_CAP + 1 }, (_, i) => ({ id: `m${i}`, metric_spec: {} })) },
			"metric_definitions_row_cap",
		],
	] as const)("refuses %s with a stable code", async (_case, sql, code) => {
		await expect(
			createMarketDeltaDeclaredPairsReader(sql as never)(),
		).rejects.toMatchObject({ code });
	});
});

