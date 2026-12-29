// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `poly.backtest-health@1` and `createBacktestHealthReader`
 * (task.1791071317, task.1791071321). No network, no Postgres. Covers the exact 10-run
 * Dec 25 live baseline fixture, all four outputs, symmetric failure denominator,
 * refusal ordering, genuine zero counts, sub-floor / fault diagnostics, SQL shape,
 * statement_timeout, and abort/timeout bounds.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import {
	BACKTEST_HEALTH_BUDGET,
	BACKTEST_HEALTH_CALCULATOR_ID,
	type BacktestHealthReader,
	createBacktestHealthCalculator,
} from "@/bootstrap/capabilities/backtest-health-calculator";
import {
	BACKTEST_HEALTH_SQL,
	createBacktestHealthReader,
} from "@/bootstrap/capabilities/backtest-health-reader";

const START = "2026-12-24T08:17:00.000Z";
const END = "2026-12-25T08:17:00.000Z";
const START_MS = Date.parse(START);
const END_MS = Date.parse(END);

function makeCtx(start = START, end = END): CalculatorContext {
	return {
		window: { start, end },
		signal: new AbortController().signal,
		budget: BACKTEST_HEALTH_BUDGET,
		read: (source) =>
			source(new AbortController().signal, BACKTEST_HEALTH_BUDGET),
	};
}

interface AggRow {
	completed_runs: string | number | bigint;
	below_min_markets_done_runs: string | number | bigint;
	terminal_non_stopped_runs: string | number | bigint;
	clean_success_runs: string | number | bigint;
	stopped_runs: string | number | bigint;
	missing_duration_or_health_runs: string | number | bigint;
	tape_gap_runs: string | number | bigint;
	state_or_feed_fault_runs: string | number | bigint;
	no_tape_roots_runs: string | number | bigint;
	patch_guard_failed_runs: string | number | bigint;
	invalid_request_failed_runs: string | number | bigint;
	other_failed_runs: string | number | bigint;
	p50_sec_per_100_markets: number | string | null;
	p50_sec_per_100_market_arms: number | string | null;
	p50_arm_count: number | string | null;
}

const LIVE_10_RUN_FIXTURE: AggRow = {
	completed_runs: "8",
	below_min_markets_done_runs: "0",
	terminal_non_stopped_runs: "10", // 8 done + 2 failed (total_markets IS NULL)
	clean_success_runs: "8",
	stopped_runs: "0",
	missing_duration_or_health_runs: "0",
	tape_gap_runs: "8",
	state_or_feed_fault_runs: "0",
	no_tape_roots_runs: "0",
	patch_guard_failed_runs: "0",
	invalid_request_failed_runs: "0",
	other_failed_runs: "2",
	p50_sec_per_100_markets: 2394.0,
	p50_sec_per_100_market_arms: 598.5,
	p50_arm_count: 4,
};

function makeReader(result: unknown) {
	const fn = vi.fn(async (_req: Parameters<BacktestHealthReader>[0]) => {
		if (result instanceof Error) throw result;
		return result;
	});
	return { read: fn as BacktestHealthReader, fn };
}

const calc = (read?: BacktestHealthReader) =>
	createBacktestHealthCalculator(read ? { read } : {});

describe("poly.backtest-health@1", () => {
	it("computes exact Dec 25 baseline values across all four outputs and units", async () => {
		const c = calc(makeReader([LIVE_10_RUN_FIXTURE]).read);
		expect(c.id).toBe(BACKTEST_HEALTH_CALCULATOR_ID);
		expect(c.unitFor?.({ output: "p50_sec_per_100_markets", hours: 24 })).toBe(
			"s",
		);
		expect(
			c.unitFor?.({ output: "p50_sec_per_100_market_arms", hours: 24 }),
		).toBe("s");
		expect(c.unitFor?.({ output: "completed_runs", hours: 1 })).toBe("runs");
		expect(c.unitFor?.({ output: "clean_success_rate_pct", hours: 24 })).toBe(
			"%",
		);

		const dur = await c.compute(
			{
				output: "p50_sec_per_100_markets",
				hours: 24,
				min_markets: 10,
				replay_engine: "catalog",
			},
			makeCtx(),
		);
		expect(dur).toMatchObject({ value: 2394.0, unit: "s", complete: true });
		expect(dur.evidenceRefs).toEqual(
			expect.arrayContaining([
				"tape_gaps_excluded_from_clean_gate=true",
				"counts:completed_runs=8,below_min_markets_done_runs=0,terminal_non_stopped_runs=10,clean_success_runs=8,stopped_runs=0,missing_duration_or_health_runs=0",
				"health_diag:tape_gap_runs=8,state_or_feed_fault_runs=0",
				"fail_diag:no_tape_roots=0,patch_guard=0,invalid_request=0,other=2",
				"p50_arm_count:4",
				"p50_sec_per_100_market_arms:598.5",
			]),
		);

		const durArms = await c.compute(
			{ output: "p50_sec_per_100_market_arms", hours: 24 },
			makeCtx(),
		);
		expect(durArms).toMatchObject({ value: 598.5, unit: "s", complete: true });

		const cnt = await c.compute(
			{ output: "completed_runs", hours: 24 },
			makeCtx(),
		);
		expect(cnt).toMatchObject({ value: 8, unit: "runs", complete: true });

		const rate = await c.compute(
			{ output: "clean_success_rate_pct", hours: 24 },
			makeCtx(),
		);
		expect(rate).toMatchObject({ value: 80.0, unit: "%", complete: true });
	});

	it("returns genuine 0 for completed_runs on empty window while refusing p50 and rate", async () => {
		const empty: AggRow = {
			completed_runs: 0,
			below_min_markets_done_runs: 0,
			terminal_non_stopped_runs: 0,
			clean_success_runs: 0,
			stopped_runs: 2,
			missing_duration_or_health_runs: 0,
			tape_gap_runs: 0,
			state_or_feed_fault_runs: 0,
			no_tape_roots_runs: 0,
			patch_guard_failed_runs: 0,
			invalid_request_failed_runs: 0,
			other_failed_runs: 0,
			p50_sec_per_100_markets: null,
			p50_sec_per_100_market_arms: null,
			p50_arm_count: null,
		};
		const c = calc(makeReader({ rows: [empty] }).read);

		const cnt = await c.compute(
			{ output: "completed_runs", hours: 1 },
			makeCtx(),
		);
		expect(cnt).toMatchObject({ value: 0, unit: "runs", complete: true });
		expect(cnt.evidenceRefs).toEqual(
			expect.arrayContaining([
				"counts:completed_runs=0,below_min_markets_done_runs=0,terminal_non_stopped_runs=0,clean_success_runs=0,stopped_runs=2,missing_duration_or_health_runs=0",
				"fail_diag:no_tape_roots=0,patch_guard=0,invalid_request=0,other=0",
				"p50_arm_count:null",
				"p50_sec_per_100_market_arms:null",
			]),
		);

		const dur = await c.compute(
			{ output: "p50_sec_per_100_markets", hours: 24 },
			makeCtx(),
		);
		expect(dur).toMatchObject({
			complete: false,
			reason: "insufficient_history",
			unit: "s",
		});

		const durArms = await c.compute(
			{ output: "p50_sec_per_100_market_arms", hours: 24 },
			makeCtx(),
		);
		expect(durArms).toMatchObject({
			complete: false,
			reason: "insufficient_history",
			unit: "s",
		});
		expect(durArms.evidenceRefs).toContain("detail=no_completed_runs");

		const rate = await c.compute(
			{ output: "clean_success_rate_pct", hours: 24 },
			makeCtx(),
		);
		expect(rate).toMatchObject({
			complete: false,
			reason: "zero_denominator",
			unit: "%",
		});
	});

	it("excludes passing sub-floor done runs while keeping failed total_markets=NULL rows in denominator", async () => {
		const row: AggRow = {
			completed_runs: 1,
			below_min_markets_done_runs: 2,
			terminal_non_stopped_runs: 3, // 1 done >=10 + 2 failed (NULL markets); 2 done <10 excluded
			clean_success_runs: 1,
			stopped_runs: 1,
			missing_duration_or_health_runs: 0,
			tape_gap_runs: 0,
			state_or_feed_fault_runs: 1,
			no_tape_roots_runs: 0,
			patch_guard_failed_runs: 0,
			invalid_request_failed_runs: 0,
			other_failed_runs: 2,
			p50_sec_per_100_markets: 150.24,
			p50_sec_per_100_market_arms: 75.14,
			p50_arm_count: 2,
		};
		const c = calc(makeReader([row]).read);
		const rate = await c.compute(
			{ output: "clean_success_rate_pct", hours: 24 },
			makeCtx(),
		);
		expect(rate).toMatchObject({ value: 33.33, unit: "%", complete: true });
		expect(rate.evidenceRefs).toEqual(
			expect.arrayContaining([
				"counts:completed_runs=1,below_min_markets_done_runs=2,terminal_non_stopped_runs=3,clean_success_runs=1,stopped_runs=1,missing_duration_or_health_runs=0",
				"health_diag:tape_gap_runs=0,state_or_feed_fault_runs=1",
				"fail_diag:no_tape_roots=0,patch_guard=0,invalid_request=0,other=2",
				"p50_sec_per_100_market_arms:75.1",
			]),
		);

		const dur = await c.compute(
			{ output: "p50_sec_per_100_markets", hours: 24 },
			makeCtx(),
		);
		expect(dur).toMatchObject({ value: 150.2, unit: "s", complete: true });

		const durArms = await c.compute(
			{ output: "p50_sec_per_100_market_arms", hours: 24 },
			makeCtx(),
		);
		expect(durArms).toMatchObject({ value: 75.1, unit: "s", complete: true });

		// Even when below_min_markets_done_runs exceeds failed runs, completedRuns <= terminalNonStoppedRuns holds.
		const manySmoke: AggRow = {
			...row,
			below_min_markets_done_runs: 10,
			terminal_non_stopped_runs: 1,
			no_tape_roots_runs: 0,
			patch_guard_failed_runs: 0,
			invalid_request_failed_runs: 0,
			other_failed_runs: 0,
		};
		const smokeRate = await calc(makeReader([manySmoke]).read).compute(
			{ output: "clean_success_rate_pct", hours: 24 },
			makeCtx(),
		);
		expect(smokeRate).toMatchObject({ value: 100, unit: "%", complete: true });
	});

	it("handles null arm_count and arm_count=0 anomaly on p50_sec_per_100_market_arms", async () => {
		const noArms = await calc(
			makeReader([
				{
					...LIVE_10_RUN_FIXTURE,
					p50_arm_count: null,
					p50_sec_per_100_market_arms: null,
				},
			]).read,
		).compute({ output: "p50_sec_per_100_market_arms", hours: 24 }, makeCtx());
		expect(noArms).toMatchObject({
			complete: false,
			reason: "insufficient_history",
			unit: "s",
		});
		expect(noArms.evidenceRefs).toContain("detail=no_arm_count_runs");

		const zeroArms = await calc(
			makeReader([
				{
					...LIVE_10_RUN_FIXTURE,
					p50_arm_count: 0,
					p50_sec_per_100_market_arms: null,
				},
			]).read,
		).compute({ output: "p50_sec_per_100_market_arms", hours: 24 }, makeCtx());
		expect(zeroArms).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
			unit: "s",
		});
		expect(zeroArms.evidenceRefs).toContain(
			"detail=invalid_arm_count_with_completed_runs",
		);
	});

	it("refuses unconfigured reader, bad window, missing health/duration, and inconsistent partitions", async () => {
		const none = await calc().compute(
			{ output: "completed_runs", hours: 24 },
			makeCtx(),
		);
		expect(none).toMatchObject({ complete: false, reason: "source_failed" });

		const badWin = await calc(makeReader([LIVE_10_RUN_FIXTURE]).read).compute(
			{ output: "completed_runs", hours: 24 },
			makeCtx(END, START),
		);
		expect(badWin).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});

		const missingHealth = await calc(
			makeReader([
				{ ...LIVE_10_RUN_FIXTURE, missing_duration_or_health_runs: 1 },
			]).read,
		).compute({ output: "clean_success_rate_pct", hours: 24 }, makeCtx());
		expect(missingHealth).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});

		const inconsistent = await calc(
			makeReader([{ ...LIVE_10_RUN_FIXTURE, clean_success_runs: 9 }]).read,
		).compute({ output: "completed_runs", hours: 24 }, makeCtx());
		expect(inconsistent).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(inconsistent.evidenceRefs).toContain("detail=inconsistent_counts");

		// Partition sum mismatch (under-sum and over-sum) refuses with inconsistent_counts.
		for (const badBuckets of [
			{ other_failed_runs: 1 },
			{ no_tape_roots_runs: 1, other_failed_runs: 2 },
		]) {
			const res = await calc(
				makeReader([{ ...LIVE_10_RUN_FIXTURE, ...badBuckets }]).read,
			).compute({ output: "clean_success_rate_pct", hours: 24 }, makeCtx());
			expect(res).toMatchObject({
				complete: false,
				reason: "incomplete_or_invalid_source",
			});
			expect(res.evidenceRefs).toContain("detail=inconsistent_counts");
		}

		const badBucketType = await calc(
			makeReader([{ ...LIVE_10_RUN_FIXTURE, no_tape_roots_runs: -1 }]).read,
		).compute({ output: "clean_success_rate_pct", hours: 24 }, makeCtx());
		expect(badBucketType).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(badBucketType.evidenceRefs).toContain("detail=invalid_rows");
	});

	it("emits exhaustive 4-bucket fail_diag while keeping overloaded error codes in denominator", async () => {
		const row: AggRow = {
			...LIVE_10_RUN_FIXTURE,
			completed_runs: 30,
			clean_success_runs: 30,
			terminal_non_stopped_runs: 42, // 30 done + 12 failed
			no_tape_roots_runs: 4,
			patch_guard_failed_runs: 4,
			invalid_request_failed_runs: 1,
			other_failed_runs: 3,
		};
		const rate = await calc(makeReader([row]).read).compute(
			{ output: "clean_success_rate_pct", hours: 24 },
			makeCtx(),
		);
		expect(rate).toMatchObject({ value: 71.43, unit: "%", complete: true });
		expect(rate.evidenceRefs).toEqual(
			expect.arrayContaining([
				"counts:completed_runs=30,below_min_markets_done_runs=0,terminal_non_stopped_runs=42,clean_success_runs=30,stopped_runs=0,missing_duration_or_health_runs=0",
				"fail_diag:no_tape_roots=4,patch_guard=4,invalid_request=1,other=3",
			]),
		);
	});

	it("validates strict params schema and propagates driver failures", async () => {
		const schema = calc().paramsSchema;
		expect(
			schema.safeParse({ output: "completed_runs", hours: 0 }).success,
		).toBe(false);
		expect(
			schema.safeParse({ output: "completed_runs", hours: 24, extra: true })
				.success,
		).toBe(false);
		expect(
			schema.safeParse({
				output: "p50_sec_per_100_markets",
				hours: 24,
				min_markets: 10,
				replay_engine: "catalog",
			}).success,
		).toBe(true);

		const err = Object.assign(new Error("timeout"), { code: "57014" });
		await expect(
			calc(makeReader(err).read).compute(
				{ output: "completed_runs", hours: 24 },
				makeCtx(),
			),
		).rejects.toBe(err);
	});
});

describe("createBacktestHealthReader (service pool)", () => {
	it("runs one static aggregate with SET LOCAL statement_timeout = '2s' and symmetric failure denominator", async () => {
		const calls: { text: string; params?: unknown[] }[] = [];
		const sql = {
			begin: async (fn: (tx: unknown) => Promise<unknown>) =>
				fn({
					unsafe: async (text: string, params?: unknown[]) => {
						calls.push({ text, params });
						return text.includes("poly_backtest_runs")
							? [LIVE_10_RUN_FIXTURE]
							: [];
					},
				}),
		};
		const read = createBacktestHealthReader({
			sql: sql as never,
			environment: "production",
		});
		const out = await read({
			windowStart: new Date(START_MS),
			windowEnd: new Date(END_MS),
			replayEngine: "catalog",
			minMarkets: 10,
		});
		expect(out).toEqual([LIVE_10_RUN_FIXTURE]);
		expect(calls).toHaveLength(2);
		expect(calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(calls[1]?.text).toBe(BACKTEST_HEALTH_SQL);
		expect(BACKTEST_HEALTH_SQL).toContain("WHERE status = 'failed'");
		expect(BACKTEST_HEALTH_SQL).toContain(
			"OR (status = 'done' AND total_markets IS NOT NULL AND total_markets >= $5::integer)",
		);
		expect(BACKTEST_HEALTH_SQL).toContain("p50_sec_per_100_market_arms");
		expect(BACKTEST_HEALTH_SQL).toContain("below_min_markets_done_runs");
		expect(BACKTEST_HEALTH_SQL).toContain("tape_gap_runs");
		expect(BACKTEST_HEALTH_SQL).toContain("state_or_feed_fault_runs");
		expect(BACKTEST_HEALTH_SQL).toContain("no_tape_roots_runs");
		expect(BACKTEST_HEALTH_SQL).toContain("patch_guard_failed_runs");
		expect(BACKTEST_HEALTH_SQL).toContain("invalid_request_failed_runs");
		expect(BACKTEST_HEALTH_SQL).toContain("other_failed_runs");
		expect(BACKTEST_HEALTH_SQL).toContain("error_code IS NULL");
		expect(calls[1]?.params).toEqual(["production", START, END, "catalog", 10]);
	});

	it("rejects on acquire timeout without running queued query and on abort signal", async () => {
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
			const read = createBacktestHealthReader({
				sql: sql as never,
				environment: "production",
				timeoutMs: 2500,
			});
			const pending = read({
				windowStart: new Date(START_MS),
				windowEnd: new Date(END_MS),
				replayEngine: "catalog",
				minMarkets: 10,
			});
			const settled = expect(pending).rejects.toThrow(
				"backtest_health_read_timeout",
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
		const readAbort = createBacktestHealthReader({
			sql: { begin: () => new Promise(() => undefined) } as never,
			environment: "production",
		});
		await expect(
			readAbort({
				windowStart: new Date(START_MS),
				windowEnd: new Date(END_MS),
				replayEngine: "catalog",
				minMarkets: 10,
				signal: ac.signal,
			}),
		).rejects.toThrow("backtest_health_read_aborted");
	});
});
