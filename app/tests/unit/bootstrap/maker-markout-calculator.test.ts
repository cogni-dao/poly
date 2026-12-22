// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.maker-markout@1` (task.1791071207): params strictness, the 30-minute window ending
 * 5 minutes before the read, one reading per output, and each refusal. No database, no network.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import {
	createMakerMarkoutCalculator,
	MAKER_MARKOUT_BUDGET,
	MakerMarkoutParamsSchema,
	type MakerMarkoutReadResult,
	type MakerMarkoutSavedFill,
} from "@/bootstrap/capabilities/maker-markout-calculator";

const ACCOUNT = "9d6b6c9e-6a3b-4b36-8a2e-2f6f9c7d1a01";
const MAKER = "poly.market-maker.two-sided";
const END = Date.parse("2026-12-21T12:00:00.000Z");
const START = END - 35 * 60_000;
const UNTIL = END - 5 * 60_000;
const SINCE = UNTIL - 30 * 60_000;

const ctx: CalculatorContext = {
	window: {
		start: new Date(START).toISOString(),
		end: new Date(END).toISOString(),
	},
	signal: new AbortController().signal,
	budget: MAKER_MARKOUT_BUDGET,
	read: (source) => source(new AbortController().signal, MAKER_MARKOUT_BUDGET),
};

const params = (over: Record<string, unknown> = {}) => ({
	algorithm_id: MAKER,
	billing_account_id: ACCOUNT,
	horizon_s: 60,
	output: "mean_cents",
	...over,
});

const fill = (
	over: Partial<MakerMarkoutSavedFill> = {},
): MakerMarkoutSavedFill => ({
	conditionId: "0xc1",
	tokenId: "tok",
	side: "BUY",
	price: 0.5,
	timestampMs: SINCE + 60_000,
	eventKey: "ev1",
	configHash: "h1",
	...over,
});

function ok(
	over: Partial<Extract<MakerMarkoutReadResult, { status: "ok" }>> = {},
) {
	const f = fill();
	return {
		status: "ok" as const,
		fills: [f],
		tradesByCondition: new Map([
			[
				"0xc1",
				[
					{
						tokenId: "tok",
						price: 0.47,
						timestampMs: (f.timestampMs ?? 0) + 60_000,
					},
				],
			],
		]),
		truncatedTradeConditions: new Set<string>(),
		readAtMs: END,
		...over,
	};
}

const calc = (result: MakerMarkoutReadResult) => {
	const read = vi.fn(async () => result);
	return { c: createMakerMarkoutCalculator({ read }), read };
};

describe("poly.maker-markout@1", () => {
	it("rejects unknown params and horizons", () => {
		expect(() =>
			MakerMarkoutParamsSchema.parse(params({ extra: 1 })),
		).toThrow();
		expect(() =>
			MakerMarkoutParamsSchema.parse(params({ horizon_s: 30 })),
		).toThrow();
		expect(
			MakerMarkoutParamsSchema.parse(params({ horizon_s: 300 })).horizon_s,
		).toBe(300);
	});

	it("reads fills in the 30 minutes ending 5 minutes before the read, windowed 35 minutes", async () => {
		const { c, read } = calc(ok());
		expect(c.windowSeconds?.(params())).toBe(35 * 60);
		await c.compute(params(), ctx);
		expect(read).toHaveBeenCalledWith({
			billingAccountId: ACCOUNT,
			algorithmId: MAKER,
			sinceMs: SINCE,
			untilMs: UNTIL,
		});
	});

	it("publishes the mean in cents per share, the fills and the events", async () => {
		const { c } = calc(ok());
		const mean = await c.compute(params(), ctx);
		expect(mean.complete).toBe(true);
		expect(mean.unit).toBe("cents_per_share");
		expect(mean.value).toBeCloseTo(-3, 8);
		expect(mean.evidenceRefs.join(" ")).toContain("markout:n=1,events=1");
		const n = await c.compute(params({ output: "samples" }), ctx);
		expect(n.value).toBe(1);
		expect(n.unit).toBe("fills");
		const ev = await c.compute(params({ output: "events" }), ctx);
		expect(ev.value).toBe(1);
	});

	it("marks a fill in the last 5 minutes of the count window at 300 s, with the tape read to the window end", async () => {
		const f = fill({ timestampMs: UNTIL - 60_000 });
		const { c } = calc(
			ok({
				fills: [f],
				tradesByCondition: new Map([
					[
						"0xc1",
						[
							{
								tokenId: "tok",
								price: 0.4,
								timestampMs: (f.timestampMs ?? 0) + 300_000,
							},
						],
					],
				]),
			}),
		);
		const s = await c.compute(params({ horizon_s: 300 }), ctx);
		expect(s.complete).toBe(true);
		expect(s.value).toBeCloseTo(-10, 8);
	});

	it("refuses config_changed when two entry config hashes fall in the window", async () => {
		const { c } = calc(
			ok({
				fills: [
					fill(),
					fill({ configHash: "h2", timestampMs: SINCE + 120_000 }),
				],
			}),
		);
		const s = await c.compute(params(), ctx);
		expect(s.complete).toBe(false);
		expect(s.reason).toBe("incomplete_or_invalid_source");
		expect(s.evidenceRefs).toContain("detail=config_changed:2");
	});

	it("refuses a fill with no config hash", async () => {
		const { c } = calc(ok({ fills: [fill({ configHash: null })] }));
		const s = await c.compute(params(), ctx);
		expect(s.complete).toBe(false);
		expect(s.evidenceRefs).toContain("detail=config_hash_unknown:1");
	});

	it("ignores fills outside the counted window when checking config hashes", async () => {
		const { c } = calc(
			ok({
				fills: [fill(), fill({ configHash: "old", timestampMs: SINCE - 1 })],
			}),
		);
		const s = await c.compute(params(), ctx);
		expect(s.complete).toBe(true);
	});

	it("refuses a truncated tape and an empty sample, never reading 0", async () => {
		const t = await calc(
			ok({ truncatedTradeConditions: new Set(["0xc1"]) }),
		).c.compute(params(), ctx);
		expect(t.complete).toBe(false);
		expect(t.evidenceRefs).toContain("detail=tape_truncated");

		const z = await calc(ok({ tradesByCondition: new Map() })).c.compute(
			params(),
			ctx,
		);
		expect(z.complete).toBe(false);
		expect(z.reason).toBe("zero_denominator");
		expect(z.evidenceRefs).toContain("detail=no_markout_samples");
	});

	it("maps a missing grant, a timeout and a failed read", async () => {
		const g = await calc({ status: "authority_unavailable" }).c.compute(
			params(),
			ctx,
		);
		expect(g.reason).toBe("metric_authority_unavailable");
		const t = await calc({ status: "timeout" }).c.compute(params(), ctx);
		expect(t.reason).toBe("source_timeout");
		await expect(
			calc({ status: "failed" }).c.compute(params(), ctx),
		).rejects.toThrow("maker_markout_read_failed");
	});
});
