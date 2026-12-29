// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `poly.backtest-accuracy@1` and `createBacktestAccuracyReader`
 * (task.1791071327, Rev 3). No network, no Postgres.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import {
	BACKTEST_ACCURACY_BUDGET,
	BACKTEST_ACCURACY_CALCULATOR_ID,
	type BacktestAccuracyReader,
	createBacktestAccuracyCalculator,
} from "@/bootstrap/capabilities/backtest-accuracy-calculator";
import {
	BACKTEST_ACCURACY_SQL,
	createBacktestAccuracyReader,
} from "@/bootstrap/capabilities/backtest-accuracy-reader";

const START = "2026-12-13T00:00:00.000Z";
const END = "2026-12-27T00:00:00.000Z";
const START_MS = Date.parse(START);
const END_MS = Date.parse(END);

function makeCtx(start = START, end = END): CalculatorContext {
	return {
		window: { start, end },
		signal: new AbortController().signal,
		budget: BACKTEST_ACCURACY_BUDGET,
		read: (source) =>
			source(new AbortController().signal, BACKTEST_ACCURACY_BUDGET),
	};
}

const VALID_ROW = {
	calibration_id: "cal-20261227-mm",
	algorithm_id: "poly.market-maker.two-sided",
	cohort_id: "cohort-dec27",
	cohort_sha256: `sha256:${"a".repeat(64)}`,
	policy_hash: "sha256:policy-v1",
	planner_digest: "sha256:planner-v1",
	config_hash: "sha256:config-v1",
	evaluated_at: "2026-12-26T12:00:00.000Z",
	overlap_markets: 25,
	live_settled_markets: 30,
	edge_bias_pct: -1.23456,
	edge_wmae_pct: 2.34567,
	fill_ratio: 0.91234,
	rewards_ratio: 1.05432,
	stale_policy: false,
};

function makeReader(result: unknown) {
	const fn = vi.fn(async (_req: Parameters<BacktestAccuracyReader>[0]) => {
		if (result instanceof Error) throw result;
		return result;
	});
	return { read: fn as BacktestAccuracyReader, fn };
}

describe("poly.backtest-accuracy@1", () => {
	it("computes all four outputs with correct units, rounding, and windowSeconds", async () => {
		const calc = createBacktestAccuracyCalculator({
			read: makeReader([VALID_ROW]).read,
		});
		expect(calc.id).toBe(BACKTEST_ACCURACY_CALCULATOR_ID);
		expect(
			calc.unitFor?.({
				algorithm_id: "poly.market-maker.two-sided",
				output: "edge_abs_bias_pct",
			}),
		).toBe("%");
		expect(
			calc.unitFor?.({
				algorithm_id: "poly.rewards-maker",
				output: "edge_wmae_pct",
			}),
		).toBe("%");
		expect(
			calc.unitFor?.({
				algorithm_id: "poly.market-maker.two-sided",
				output: "fill_ratio",
			}),
		).toBe("ratio");
		expect(
			calc.unitFor?.({
				algorithm_id: "poly.rewards-maker",
				output: "rewards_ratio",
			}),
		).toBe("ratio");
		expect(
			calc.windowSeconds?.({
				algorithm_id: "poly.rewards-maker",
				output: "rewards_ratio",
				max_age_days: 7,
			}),
		).toBe(7 * 86_400);

		const absBias = await calc.compute(
			{
				algorithm_id: "poly.market-maker.two-sided",
				output: "edge_abs_bias_pct",
				expected_policy_hash: "sha256:policy-v1",
				expected_planner_digest: "sha256:planner-v1",
				expected_config_hash: "sha256:config-v1",
			},
			makeCtx(),
		);
		expect(absBias).toMatchObject({
			value: 1.2346,
			unit: "%",
			complete: true,
			sourceWatermarks: [
				{ source: "postgres.poly_backtest_calibrations", asOf: END },
			],
		});
		expect(absBias.evidenceRefs).toEqual(
			expect.arrayContaining([
				"calibration_id:cal-20261227-mm",
				"cohort_id:cohort-dec27",
				"overlap_markets:25",
				"policy_hash:sha256:policy-v1",
				`evaluated_at:${VALID_ROW.evaluated_at}`,
			]),
		);

		const wmae = await calc.compute(
			{ algorithm_id: "poly.market-maker.two-sided", output: "edge_wmae_pct" },
			makeCtx(),
		);
		expect(wmae).toMatchObject({
			value: 2.3457,
			unit: "%",
			complete: true,
			sourceWatermarks: [
				{ source: "postgres.poly_backtest_calibrations", asOf: END },
			],
		});

		const fill = await calc.compute(
			{ algorithm_id: "poly.market-maker.two-sided", output: "fill_ratio" },
			makeCtx(),
		);
		expect(fill).toMatchObject({
			value: 0.9123,
			unit: "ratio",
			complete: true,
			sourceWatermarks: [
				{ source: "postgres.poly_backtest_calibrations", asOf: END },
			],
		});

		const rewards = await calc.compute(
			{ algorithm_id: "poly.rewards-maker", output: "rewards_ratio" },
			makeCtx(),
		);
		expect(rewards).toMatchObject({
			value: 1.0543,
			unit: "ratio",
			complete: true,
			sourceWatermarks: [
				{ source: "postgres.poly_backtest_calibrations", asOf: END },
			],
		});
	});

	it("fails closed on absent reader, missing row, out-of-window row, and low overlap", async () => {
		const noReader = await createBacktestAccuracyCalculator({}).compute(
			{ algorithm_id: "poly.rewards-maker", output: "rewards_ratio" },
			makeCtx(),
		);
		expect(noReader).toMatchObject({
			complete: false,
			reason: "source_failed",
		});
		expect(noReader.evidenceRefs).toContain("detail=reader_not_configured");

		const empty = await createBacktestAccuracyCalculator({
			read: makeReader([]).read,
		}).compute(
			{ algorithm_id: "poly.rewards-maker", output: "edge_abs_bias_pct" },
			makeCtx(),
		);
		expect(empty).toMatchObject({
			complete: false,
			reason: "insufficient_history",
		});
		expect(empty.evidenceRefs).toContain("detail=no_calibration_row");

		const staleWindow = await createBacktestAccuracyCalculator({
			read: makeReader([
				{ ...VALID_ROW, evaluated_at: "2026-12-01T00:00:00.000Z" },
			]).read,
		}).compute(
			{ algorithm_id: "poly.rewards-maker", output: "edge_abs_bias_pct" },
			makeCtx(),
		);
		expect(staleWindow).toMatchObject({
			complete: false,
			reason: "insufficient_history",
			sourceWatermarks: [
				{ source: "postgres.poly_backtest_calibrations", asOf: END },
			],
		});
		expect(staleWindow.evidenceRefs).toContain("detail=no_calibration_row");

		// max_age_days=7 expiry still fails closed with insufficient_history.
		const sevenDayStart = new Date(END_MS - 7 * 86_400_000).toISOString();
		const expiredRowAt = new Date(END_MS - 8 * 86_400_000).toISOString();
		const expired = await createBacktestAccuracyCalculator({
			read: makeReader([{ ...VALID_ROW, evaluated_at: expiredRowAt }]).read,
		}).compute(
			{
				algorithm_id: "poly.market-maker.two-sided",
				output: "edge_abs_bias_pct",
				max_age_days: 7,
			},
			makeCtx(sevenDayStart, END),
		);
		expect(expired).toMatchObject({
			complete: false,
			reason: "insufficient_history",
			sourceWatermarks: [
				{ source: "postgres.poly_backtest_calibrations", asOf: END },
			],
		});
		expect(expired.evidenceRefs).toContain("detail=no_calibration_row");

		const lowOverlap = await createBacktestAccuracyCalculator({
			read: makeReader([{ ...VALID_ROW, overlap_markets: 19 }]).read,
		}).compute(
			{
				algorithm_id: "poly.market-maker.two-sided",
				output: "edge_abs_bias_pct",
			},
			makeCtx(),
		);
		expect(lowOverlap).toMatchObject({
			complete: false,
			reason: "insufficient_history",
			sourceWatermarks: [
				{
					source: "postgres.poly_backtest_calibrations",
					asOf: VALID_ROW.evaluated_at,
				},
			],
		});
		expect(lowOverlap.evidenceRefs).toContain(
			"detail=below_min_overlap_markets",
		);
		expect(lowOverlap.evidenceRefs).toContain(
			`evaluated_at:${VALID_ROW.evaluated_at}`,
		);

		const badWindow = await createBacktestAccuracyCalculator({
			read: makeReader([VALID_ROW]).read,
		}).compute(
			{ algorithm_id: "poly.rewards-maker", output: "edge_abs_bias_pct" },
			makeCtx(END, START),
		);
		expect(badWindow).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(badWindow.evidenceRefs).toContain("detail=invalid_window");
	});

	it("fails closed on stale_policy flag and expected hash mismatches", async () => {
		const flagged = await createBacktestAccuracyCalculator({
			read: makeReader([{ ...VALID_ROW, stale_policy: true }]).read,
		}).compute(
			{ algorithm_id: "poly.market-maker.two-sided", output: "fill_ratio" },
			makeCtx(),
		);
		expect(flagged).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(flagged.evidenceRefs).toContain("detail=stale_policy_cohort");

		for (const params of [
			{
				algorithm_id: "poly.market-maker.two-sided" as const,
				output: "fill_ratio" as const,
				expected_policy_hash: "sha256:other",
			},
			{
				algorithm_id: "poly.market-maker.two-sided" as const,
				output: "fill_ratio" as const,
				expected_planner_digest: "sha256:other",
			},
			{
				algorithm_id: "poly.market-maker.two-sided" as const,
				output: "fill_ratio" as const,
				expected_config_hash: "sha256:other",
			},
		]) {
			const res = await createBacktestAccuracyCalculator({
				read: makeReader([VALID_ROW]).read,
			}).compute(params, makeCtx());
			expect(res).toMatchObject({
				complete: false,
				reason: "incomplete_or_invalid_source",
			});
			expect(res.evidenceRefs).toContain("detail=stale_policy_cohort");
		}
	});

	it("fails closed on null denominators and non-finite float values", async () => {
		const nullRewards = await createBacktestAccuracyCalculator({
			read: makeReader([{ ...VALID_ROW, rewards_ratio: null }]).read,
		}).compute(
			{ algorithm_id: "poly.rewards-maker", output: "rewards_ratio" },
			makeCtx(),
		);
		expect(nullRewards).toMatchObject({
			complete: false,
			reason: "zero_denominator",
		});
		expect(nullRewards.evidenceRefs).toContain("detail=null_rewards_ratio");

		const inf = await createBacktestAccuracyCalculator({
			read: makeReader([
				{ ...VALID_ROW, edge_bias_pct: Number.POSITIVE_INFINITY },
			]).read,
		}).compute(
			{
				algorithm_id: "poly.market-maker.two-sided",
				output: "edge_abs_bias_pct",
			},
			makeCtx(),
		);
		expect(inf).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(inf.evidenceRefs).toContain("detail=invalid_edge_bias_pct");

		const overflow = await createBacktestAccuracyCalculator({
			read: makeReader([{ ...VALID_ROW, edge_bias_pct: 1e306 }]).read,
		}).compute(
			{
				algorithm_id: "poly.market-maker.two-sided",
				output: "edge_abs_bias_pct",
			},
			makeCtx(),
		);
		expect(overflow).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(overflow.evidenceRefs).toContain("detail=invalid_edge_bias_pct");

		const negRatio = await createBacktestAccuracyCalculator({
			read: makeReader([{ ...VALID_ROW, fill_ratio: -0.5 }]).read,
		}).compute(
			{ algorithm_id: "poly.market-maker.two-sided", output: "fill_ratio" },
			makeCtx(),
		);
		expect(negRatio).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(negRatio.evidenceRefs).toContain("detail=invalid_fill_ratio");

		const badStale = await createBacktestAccuracyCalculator({
			read: makeReader([{ ...VALID_ROW, stale_policy: "no" }]).read,
		}).compute(
			{ algorithm_id: "poly.market-maker.two-sided", output: "fill_ratio" },
			makeCtx(),
		);
		expect(badStale).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(badStale.evidenceRefs).toContain("detail=stale_policy_cohort");
	});
});

describe("createBacktestAccuracyReader (service pool)", () => {
	it("runs bounded single-row SQL with SET LOCAL statement_timeout = '2s'", async () => {
		const calls: { text: string; params?: unknown[] }[] = [];
		const sql = {
			begin: async (fn: (tx: unknown) => Promise<unknown>) =>
				fn({
					unsafe: async (text: string, params?: unknown[]) => {
						calls.push({ text, params });
						return text.includes("poly_backtest_calibrations")
							? [VALID_ROW]
							: [];
					},
				}),
		};
		const read = createBacktestAccuracyReader({
			sql: sql as never,
			environment: "production",
		});
		const out = await read({
			algorithmId: "poly.rewards-maker",
			windowStart: new Date(START_MS),
			windowEnd: new Date(END_MS),
		});
		expect(out).toEqual([VALID_ROW]);
		expect(calls).toHaveLength(2);
		expect(calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(calls[1]?.text).toBe(BACKTEST_ACCURACY_SQL);
		expect(calls[1]?.params).toEqual([
			"production",
			"poly.rewards-maker",
			START,
			END,
		]);
		expect(BACKTEST_ACCURACY_SQL).toContain("evaluated_at >= $3::timestamptz");
		expect(BACKTEST_ACCURACY_SQL).toContain("evaluated_at <= $4::timestamptz");
		expect(BACKTEST_ACCURACY_SQL).toContain("LIMIT 1");
	});

	it("rejects on timeout without running queued query and on abort signal", async () => {
		vi.useFakeTimers();
		try {
			let release: (() => void) | undefined;
			let ran = false;
			const sql = {
				begin: (fn: (tx: unknown) => Promise<unknown>) =>
					new Promise((resolve, reject) => {
						release = () => {
							fn({
								unsafe: async () => {
									ran = true;
									return [];
								},
							}).then(resolve, reject);
						};
					}),
			};
			const read = createBacktestAccuracyReader({
				sql: sql as never,
				environment: "production",
				timeoutMs: 2500,
			});
			const pending = read({
				algorithmId: "poly.market-maker.two-sided",
				windowStart: new Date(START_MS),
				windowEnd: new Date(END_MS),
			});
			const settled = expect(pending).rejects.toThrow(
				"backtest_accuracy_read_timeout",
			);
			await vi.advanceTimersByTimeAsync(2500);
			await settled;
			release?.();
			await vi.advanceTimersByTimeAsync(0);
			expect(ran).toBe(false);
		} finally {
			vi.useRealTimers();
		}

		const ac = new AbortController();
		ac.abort();
		const readAbort = createBacktestAccuracyReader({
			sql: { begin: () => new Promise(() => undefined) } as never,
			environment: "production",
		});
		await expect(
			readAbort({
				algorithmId: "poly.rewards-maker",
				windowStart: new Date(START_MS),
				windowEnd: new Date(END_MS),
				signal: ac.signal,
			}),
		).rejects.toThrow("backtest_accuracy_read_aborted");
	});
});
