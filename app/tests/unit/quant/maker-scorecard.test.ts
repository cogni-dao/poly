// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { describe, expect, it } from "vitest";
import {
	collect,
	keyForOrigin,
	type Run,
	scorecard,
	validateRun,
} from "../../../../scripts/quant/maker-scorecard";

const run: Run = {
	account: "11111111-1111-4111-8111-111111111111",
	mode: "paper",
	start: "2026-12-01T00:00:00.000Z",
	end: "2026-12-02T00:00:00.000Z",
	description: "arm A",
	purpose: "economics",
	settings: "v1",
	stopPolicy: "continuous",
	assignmentIds: ["assignment"],
	configDigest: `sha256:${"a".repeat(64)}`,
	algoVersion: `sha256:${"b".repeat(64)}`,
};
const pnl = {
	billing_account_id: run.account,
	algorithm_id: "poly.market-maker.two-sided",
	window_start: run.start,
	window_end: run.end,
	mode: "paper",
	modes: ["paper"],
	lineage: {
		complete: true,
		assignment_ids: run.assignmentIds,
		config_hash: run.configDigest,
		algorithm_version_id: run.algoVersion,
	},
	activity: {
		complete: true,
		open_positions: 1,
		open_positions_complete: true,
		placed_orders: 4,
		filled_orders: 2,
		filled_markets: 1,
		sizes_complete: true,
		min_size_usdc: 4,
		max_size_usdc: 6,
	},
	settled: {
		markets: 2,
		fills: 3,
		net_pnl_usdc: 6,
		lookback_complete: true,
		unknown_fee_fills: 0,
		fill_size_unknown: 0,
		net_short_tokens: 0,
		outcome_conflicts: 0,
		lookback_truncated: 0,
	},
	open: { markets: 1, cost_usdc: 5 },
};
const attempt = {
	attempt_id: "1",
	decided_at: "2026-12-01T01:00:00.000Z",
	mode: run.mode,
	algorithm: {
		availability: "observed",
		algorithm_id: "poly.market-maker.two-sided",
		assignment_id: run.assignmentIds[0],
		config_hash: run.configDigest,
		algorithm_version_id: run.algoVersion,
	},
	decision: { outcome: "skipped" },
};
function page(attempts: unknown[], cursor: string | null = null) {
	return {
		billing_account_id: run.account,
		mode: run.mode,
		outcome: "all",
		since: run.start,
		until: run.end,
		captured_at: run.end,
		attempts,
		next_cursor: cursor,
		truncated: Boolean(cursor),
		completeness: {
			complete: !cursor,
			truncated: Boolean(cursor),
			attempts_missing_ledger_row: 0,
		},
	};
}
describe("maker scorecard", () => {
	it("renders scoped measures in five lines, keeping filled orders distinct", () => {
		const result = scorecard(run, {
			pnl,
			attemptPages: [{ requestCursor: null, response: page([attempt]) }],
		});
		expect(result.split("\n")).toHaveLength(5);
		expect(result).toContain("placed orders 4 | filled orders 2 | skips 1");
		expect(result).toContain("submitted size 4–6");
		expect(result).toContain("in-lookback open token positions 1");
		expect(result).toContain("net/market 3");
		expect(result).toContain("in-lookback unsettled buy cost 5");
	});
	it("accepts two pinned market assignments and rejects a different config", () => {
		const multi = {
			...run,
			assignmentIds: ["assignment", "assignment-2", "no-fill-market"],
		};
		const two = {
			...pnl,
			lineage: {
				...pnl.lineage,
				assignment_ids: ["assignment", "assignment-2"],
			},
		};
		const second = {
			...attempt,
			attempt_id: "2",
			algorithm: { ...attempt.algorithm, assignment_id: "assignment-2" },
		};
		expect(
			scorecard(multi, {
				pnl: two,
				attemptPages: [
					{ requestCursor: null, response: page([attempt, second]) },
				],
			}),
		).toContain("skips 2");
		expect(
			scorecard(multi, {
				pnl: {
					...two,
					lineage: { ...two.lineage, config_hash: `sha256:${"c".repeat(64)}` },
				},
				attemptPages: [{ requestCursor: null, response: page([attempt]) }],
			}),
		).toContain("settled net GAP");
	});

	it("withholds mixed lineage, unknown fees, duplicate attempts and first-order rankings", () => {
		const result = scorecard(
			{ ...run, stopPolicy: "first_order" },
			{
				pnl: {
					...pnl,
					lineage: { ...pnl.lineage, assignment_ids: ["other"] },
					settled: { ...pnl.settled, unknown_fee_fills: 1 },
				},
				attemptPages: [
					{ requestCursor: null, response: page([attempt, attempt]) },
				],
			},
		);
		expect(result).toContain("settled net GAP");
		expect(result).toContain("skips GAP");
		expect(result).toContain("first_order excluded");
	});
	it("withholds incomplete sizes and unsafe page windows", () => {
		const result = scorecard(run, {
			pnl: { ...pnl, activity: { ...pnl.activity, sizes_complete: false } },
			attemptPages: [
				{ requestCursor: null, response: { ...page([attempt]), until: "bad" } },
			],
		});
		expect(result).toContain("submitted size GAP–GAP");
		expect(result).toContain("skips GAP");
	});
	it("collects bounded pages with a frozen cursor and mode", async () => {
		const original = globalThis.fetch;
		const urls: URL[] = [];
		globalThis.fetch = async (input) => {
			const url = new URL(String(input));
			urls.push(url);
			return Response.json(
				url.pathname.endsWith("algorithm-net-pnl")
					? pnl
					: urls.length === 2
						? page([attempt], "cursor")
						: page([
								{
									...attempt,
									attempt_id: "2",
									decision: { outcome: "placed" },
								},
							]),
			);
		};
		try {
			const evidence = await collect(
				run,
				"https://poly-test.cognidao.org",
				"fixture",
			);
			expect(scorecard(run, evidence)).toContain("skips 1");
			expect(urls[0]?.searchParams.get("mode")).toBe("paper");
			expect(urls[2]?.searchParams.get("cursor")).toBe("cursor");
			expect(urls[2]?.searchParams.get("captured_at")).toBe(run.end);
		} finally {
			globalThis.fetch = original;
		}
	});
	it("rejects bad manifests and origins, selects the production key with a slash", () => {
		expect(validateRun(run)).toEqual(run);
		expect(() => validateRun({ ...run, stopPolicy: "anything" })).toThrow();
		expect(() => validateRun({ ...run, mode: undefined })).toThrow();
		expect(() => validateRun({ ...run, configDigest: "v1" })).toThrow();
		expect(() => keyForOrigin("https://example.test")).toThrow();
		expect(keyForOrigin("https://poly.cognidao.org/")).toBe(
			"COGNI_NODE_API_KEY",
		);
	});
	it("leaves denied reads as gaps", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = async () => new Response(null, { status: 403 });
		try {
			const evidence = await collect(
				run,
				"https://poly-test.cognidao.org",
				"fixture",
			);
			expect(scorecard(run, evidence)).toContain("attempts GAP");
		} finally {
			globalThis.fetch = original;
		}
	});
});
