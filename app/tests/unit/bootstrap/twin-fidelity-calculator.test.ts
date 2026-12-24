// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.twin-fidelity@1` (task.1791071142 part A): params strictness, the refusal order and each
 * `detail=` of the design, both rows' values and the evidence bound. Fake readers, no database.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it } from "vitest";
import {
	absentTwinLiveStateReader,
	absentTwinReplayReader,
	createTwinFidelityCalculator,
	TWIN_FIDELITY_BUDGET,
	TwinFidelityParamsSchema,
	type TwinLiveStateRead,
	type TwinReplayRead,
	type TwinReplayRecord,
} from "@/bootstrap/capabilities/twin-fidelity-calculator";

const ACCOUNT = "9d6b6c9e-6a3b-4b36-8a2e-2f6f9c7d1a01";
const ALGO = "poly.market-maker.two-sided";
const DIGEST = "planner-1";
const HASH = "entry-hash-1";
const START = "2026-12-14T00:00:00.000Z";
const END = "2026-12-21T00:00:00.000Z";

const params = (output: "fill_error" | "coverage" = "fill_error") => ({
	maker_billing_account_id: ACCOUNT,
	output,
	days: 7 as const,
	algorithm_id: ALGO,
	planner_digest: DIGEST,
	config_hash: HASH,
});

const ctx = (signal = new AbortController().signal): CalculatorContext => ({
	window: { start: START, end: END },
	signal,
	budget: TWIN_FIDELITY_BUDGET,
	read: (source) => source(signal, TWIN_FIDELITY_BUDGET),
});

let n = 0;
function rec(over: Partial<TwinReplayRecord> = {}): TwinReplayRecord {
	n += 1;
	return {
		order_id: `o${n}`,
		condition_id: "c1",
		token_id: "t1",
		side: "BUY",
		limit_price: 0.5,
		size_shares: 10,
		placed_ms: 1,
		cancel_ms: 2,
		algorithm_id: ALGO,
		planner_digest: DIGEST,
		config_hash: HASH,
		tape_id: "tape-1",
		tape_gap_free: true,
		live_filled_shares: 10,
		live_fill_count: 1,
		live_fee_usdc: 0.1,
		live_markout_30s: 0.01,
		twin_filled_shares_queue_on: 10,
		twin_filled_shares_queue_off: 10,
		twin_fill_count_queue_on: 1,
		twin_fee_queue_on: 0.1,
		twin_markout_30s_queue_on: 0.01,
		order_class: "take",
		exclusion_reason: null,
		...over,
	};
}

const excluded = (
	reason: NonNullable<TwinReplayRecord["exclusion_reason"]>,
	over: Partial<TwinReplayRecord> = {},
) =>
	rec({
		exclusion_reason: reason,
		twin_filled_shares_queue_on: null,
		twin_filled_shares_queue_off: null,
		...over,
	});

const replay = (
	records: TwinReplayRecord[],
	over: Partial<Extract<TwinReplayRead, { status: "ok" }>> = {},
): TwinReplayRead => ({
	status: "ok",
	records,
	complete: true,
	read_at: "2026-12-21T00:00:01.000Z",
	...over,
});

const state = (
	over: Partial<Extract<TwinLiveStateRead, { status: "ok" }>> = {},
): TwinLiveStateRead => ({
	status: "ok",
	live_fill_count: 40,
	maker_enabled: true,
	complete: true,
	...over,
});

const run = (
	r: TwinReplayRead | Error,
	s: TwinLiveStateRead,
	output: "fill_error" | "coverage" = "fill_error",
) =>
	createTwinFidelityCalculator({
		readReplay: async () => {
			if (r instanceof Error) throw r;
			return r;
		},
		readLiveState: async () => s,
	}).compute(params(output), ctx());

const detail = (s: { evidenceRefs?: readonly string[] }) =>
	s.evidenceRefs?.find((e) => e.startsWith("detail="));

describe("poly.twin-fidelity@1 params", () => {
	it("is strict: unknown keys, a non-7 window and a bad output are rejected", () => {
		expect(TwinFidelityParamsSchema.safeParse(params()).success).toBe(true);
		expect(
			TwinFidelityParamsSchema.safeParse({ ...params(), extra: 1 }).success,
		).toBe(false);
		expect(
			TwinFidelityParamsSchema.safeParse({ ...params(), days: 3 }).success,
		).toBe(false);
		expect(
			TwinFidelityParamsSchema.safeParse({ ...params(), output: "other" })
				.success,
		).toBe(false);
	});

	it("declares a ratio unit and a 7 day window", () => {
		const calc = createTwinFidelityCalculator({
			readReplay: absentTwinReplayReader,
			readLiveState: absentTwinLiveStateReader,
		});
		expect(calc.id).toBe("poly.twin-fidelity@1");
		expect(calc.unitFor?.(params())).toBe("ratio");
		expect(calc.windowSeconds?.(params())).toBe(7 * 86_400);
	});

	it("forwards algorithmId and abort signal to both readers", async () => {
		const seen: Array<{ algorithmId?: string; hasSignal: boolean }> = [];
		const abort = new AbortController();
		const calc = createTwinFidelityCalculator({
			readReplay: async (w, signal) => {
				seen.push({
					algorithmId: w.algorithmId,
					hasSignal: signal instanceof AbortSignal,
				});
				return { status: "source_absent" };
			},
			readLiveState: async (w, signal) => {
				seen.push({
					algorithmId: w.algorithmId,
					hasSignal: signal instanceof AbortSignal,
				});
				return { status: "source_absent" };
			},
		});
		await calc.compute(params(), ctx(abort.signal));
		expect(seen).toEqual([
			{ algorithmId: ALGO, hasSignal: true },
			{ algorithmId: ALGO, hasSignal: true },
		]);
	});
});

describe("poly.twin-fidelity@1 refusals", () => {
	it("default readers report source_absent for both rows, never 0", async () => {
		const calc = createTwinFidelityCalculator({
			readReplay: absentTwinReplayReader,
			readLiveState: absentTwinLiveStateReader,
		});
		for (const output of ["fill_error", "coverage"] as const) {
			const s = await calc.compute(params(output), ctx());
			expect(s.complete).toBe(false);
			expect(s.reason).toBe("incomplete_or_invalid_source");
			expect(detail(s)).toBe("detail=source_absent");
		}
	});

	it("a reader error is source_failed", async () => {
		const s = await run(new Error("boom"), state());
		expect(s.reason).toBe("source_failed");
		expect(detail(s)).toBe("detail=reader_error");
	});

	it("an aborted read keeps the engine's own failure", async () => {
		const abort = new AbortController();
		abort.abort();
		const calc = createTwinFidelityCalculator({
			readReplay: async () => {
				throw new Error("aborted");
			},
			readLiveState: async () => state(),
		});
		await expect(calc.compute(params(), ctx(abort.signal))).rejects.toThrow(
			"aborted",
		);
	});

	it("zero live orders is zero_denominator for both rows", async () => {
		for (const output of ["fill_error", "coverage"] as const) {
			const s = await run(replay([]), state(), output);
			expect(s.reason).toBe("zero_denominator");
			expect(s.complete).toBe(false);
		}
	});

	it("a partial read of either reader is incomplete_read", async () => {
		const a = await run(replay([rec()], { complete: false }), state());
		expect(detail(a)).toBe("detail=incomplete_read");
		const b = await run(replay([rec()]), state({ complete: false }));
		expect(detail(b)).toBe("detail=incomplete_read");
		const big = Array.from({ length: TWIN_FIDELITY_BUDGET.maxRows + 1 }, () =>
			rec(),
		);
		const c = await run(replay(big), state());
		expect(detail(c)).toBe("detail=incomplete_read");
	});

	it("every order excluded as version_unjournaled refuses both rows, no ratio", async () => {
		const records = [
			excluded("version_unjournaled", {
				algorithm_id: null,
				planner_digest: null,
				config_hash: null,
			}),
		];
		for (const output of ["fill_error", "coverage"] as const) {
			const s = await run(replay(records), state(), output);
			expect(s.reason).toBe("incomplete_or_invalid_source");
			expect(detail(s)).toBe("detail=version_unjournaled");
		}
	});

	it("an order with another version key is config_changed", async () => {
		const s = await run(
			replay([rec(), rec({ config_hash: "entry-hash-2" })]),
			state(),
		);
		expect(detail(s)).toBe("detail=config_changed");
		const planner = await run(
			replay([rec({ planner_digest: "planner-2" })]),
			state(),
			"coverage",
		);
		expect(detail(planner)).toBe("detail=config_changed");
	});

	it("an unjournaled order does not by itself change the version key", async () => {
		const records = [
			...Array.from({ length: 9 }, () => rec()),
			excluded("version_unjournaled", {
				algorithm_id: null,
				planner_digest: null,
				config_hash: null,
			}),
		];
		const s = await run(replay(records), state(), "coverage");
		expect(s.complete).toBe(true);
		expect(s.value).toBe(0.9);
	});

	it("a stopped or unknown maker refuses both rows", async () => {
		const off = await run(
			replay([rec()]),
			state({ maker_enabled: false }),
			"coverage",
		);
		expect(detail(off)).toBe("detail=maker_off");
		const unknown = await run(replay([rec()]), state({ maker_enabled: null }));
		expect(detail(unknown)).toBe("detail=maker_state_unknown");
	});

	it("fill_error refuses coverage under 0.90 and fewer than 30 live fills", async () => {
		const low = [
			...Array.from({ length: 8 }, () => rec()),
			excluded("tape_gap"),
			excluded("no_tape"),
		];
		const c = await run(replay(low), state());
		expect(c.reason).toBe("incomplete_or_invalid_source");
		expect(detail(c)).toBe("detail=coverage");
		const f = await run(replay([rec()]), state({ live_fill_count: 29 }));
		expect(detail(f)).toBe("detail=live_fills_lt_30");
	});

	it("zero live filled shares on the replayed orders is zero_denominator", async () => {
		const s = await run(
			replay([rec({ live_filled_shares: 0, twin_filled_shares_queue_on: 0 })]),
			state(),
		);
		expect(s.reason).toBe("zero_denominator");
	});
});

describe("poly.twin-fidelity@1 values", () => {
	it("coverage covers every live order and returns its ratio even under the band", async () => {
		const records = [
			rec(),
			rec(),
			excluded("tape_gap"),
			excluded("cancel_unanchored"),
		];
		const s = await run(
			replay(records),
			state({ live_fill_count: 3 }),
			"coverage",
		);
		expect(s.complete).toBe(true);
		expect(s.value).toBe(0.5);
		expect(s.unit).toBe("ratio");
		expect(s.evidenceRefs).toContain("excluded:cancel_unanchored=1,tape_gap=1");
	});

	it("an order on a tape with a gap is not covered", async () => {
		const s = await run(
			replay([rec(), rec({ tape_gap_free: false })]),
			state(),
			"coverage",
		);
		expect(s.value).toBe(0.5);
	});

	it("fill_error is sum abs(twin - live) over sum live, on the queue-on bound", async () => {
		const records = [
			rec({ live_filled_shares: 10, twin_filled_shares_queue_on: 8 }),
			rec({ live_filled_shares: 10, twin_filled_shares_queue_on: 13 }),
			rec({ live_filled_shares: 0, twin_filled_shares_queue_on: 0 }),
			...Array.from({ length: 7 }, () => rec()),
		];
		const s = await run(replay(records), state());
		// (2 + 3 + 0 + 7 * 0) / (10 + 10 + 0 + 70)
		expect(s.complete).toBe(true);
		expect(s.value).toBeCloseTo(5 / 90, 6);
	});

	it("keeps the queue-off bound and the other errors as evidence, not as the value", async () => {
		const records = Array.from({ length: 10 }, () =>
			rec({
				twin_filled_shares_queue_off: 12,
				twin_fee_queue_on: 0.2,
				twin_markout_30s_queue_on: 0.03,
				order_class: "rest_level_1",
			}),
		);
		const s = await run(replay(records), state());
		expect(s.value).toBe(0);
		expect(s.evidenceRefs).toContain("fill_error_queue_off=0.2");
		expect(s.evidenceRefs).toContain("fee_error_queue_on=1");
		expect(s.evidenceRefs).toContain("markout_30s_error_queue_on=0.02");
		expect(s.evidenceRefs).toContain(
			"class:rest_level_1=orders:10,fill_error:0",
		);
	});
});
