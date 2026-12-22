// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Query contract of `poly.account.algorithm-net-pnl.v1` for `last_markets` (task.1791071206). */
import { PolyAccountAlgorithmNetPnlQuerySchema } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";

const base = {
	billing_account_id: "9d6b6c9e-6a3b-4b36-8a2e-2f6f9c7d1a01",
	algorithm_id: "poly.market-maker.two-sided",
	window_start: "2026-12-18T00:00:00.000Z",
	window_end: "2026-12-21T00:00:00.000Z",
};
const parse = (extra: Record<string, unknown>) =>
	PolyAccountAlgorithmNetPnlQuerySchema.safeParse({ ...base, ...extra });

describe("algorithm-net-pnl query: last_markets", () => {
	it("coerces query-string numbers within 5..100", () => {
		const r = parse({ last_markets: "20" });
		expect(r.success && r.data.last_markets).toBe(20);
		expect(parse({}).success && parse({}).data?.last_markets).toBeUndefined();
		expect(parse({ last_markets: "5" }).success).toBe(true);
		expect(parse({ last_markets: "100" }).success).toBe(true);
	});

	it("refuses 4, 101, 5.5 and the empty string", () => {
		for (const bad of ["4", "101", "5.5", ""])
			expect(parse({ last_markets: bad }).success).toBe(false);
	});

	it("refuses last_markets with mode or with a window over 3 days", () => {
		expect(parse({ last_markets: "20", mode: "paper" }).success).toBe(false);
		expect(
			parse({ last_markets: "20", window_start: "2026-12-17T23:59:59.000Z" })
				.success,
		).toBe(false);
		// without last_markets a long window and mode stay valid
		expect(
			parse({ mode: "paper", window_start: "2026-12-01T00:00:00.000Z" })
				.success,
		).toBe(true);
	});
});

describe("algorithm-net-pnl query: per_condition with last_markets (task.1791071198 + task.1791071206)", () => {
	const messages = (extra: Record<string, unknown>) => {
		const r = parse(extra);
		return r.success ? [] : r.error.issues.map((i) => i.message);
	};

	it("per_condition=true needs mode, and mode and last_markets exclude each other, so the pair is always refused", () => {
		// per_condition alone with mode stays valid
		expect(parse({ per_condition: "true", mode: "paper" }).success).toBe(true);
		// per_condition without mode is refused
		expect(messages({ per_condition: "true" })).toContain(
			"`per_condition` requires `mode`",
		);
		// per_condition with last_markets is refused with and without mode
		for (const mode of [undefined, "paper", "live"]) {
			const extra = {
				per_condition: "true",
				last_markets: "20",
				...(mode ? { mode } : {}),
			};
			expect(parse(extra).success).toBe(false);
			expect(messages(extra)).toContain(
				"`per_condition` is not available with `last_markets`",
			);
		}
	});

	it("per_condition=false and an absent per_condition leave last_markets and mode as before", () => {
		expect(parse({ per_condition: "false", last_markets: "20" }).success).toBe(
			true,
		);
		expect(parse({ last_markets: "20" }).success).toBe(true);
		expect(parse({ per_condition: "false", mode: "paper" }).success).toBe(true);
		expect(
			parse({ per_condition: "false", last_markets: "20", mode: "paper" })
				.success,
		).toBe(false);
	});
});
