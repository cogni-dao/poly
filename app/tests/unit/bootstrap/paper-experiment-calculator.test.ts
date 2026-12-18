// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.paper-experiment@1` (task.1791071148): strict params, the (a) per-market net with its
 * thresholds, the (e) paired mean and skip differences, the (b) cohort unions and returns, the
 * pin and grant refusals, and the per-output source-call budget. No database: the reader is a
 * fake; the real reader is proven in the component test.
 */

import type { PolyPaperArmMetricsResponse } from "@cogni/poly-node-contracts";
import type { CalculatorContext } from "@cogni-dao/metrics";
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import { createGoalMetrics } from "@/bootstrap/capabilities/goal-metrics";
import {
	createPaperExperimentCalculator,
	PAPER_EXPERIMENT_BUDGET,
	PAPER_EXPERIMENT_CALCULATOR_ID,
	PaperExperimentParamsSchema,
	type PaperExperimentReader,
} from "@/bootstrap/capabilities/paper-experiment-calculator";

// createGoalMetrics reads the node id from repo-spec; no server env in unit tests.
vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

const MAKER = "poly.market-maker.two-sided";
const START = "2026-12-11T00:00:00.000Z";
const END = "2026-12-18T00:00:00.000Z";
const CFG = "sha256:cfg";
const DIGEST = "sha256:digest";
const ACC_C = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACC_R = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const ctx: CalculatorContext = {
	window: { start: START, end: END },
	signal: new AbortController().signal,
	budget: PAPER_EXPERIMENT_BUDGET,
	read: (source) =>
		source(new AbortController().signal, PAPER_EXPERIMENT_BUDGET),
};

function arm(over: {
	account: string;
	byCondition: [string, number, number][];
	buyCost: number;
	openCost?: number;
	config?: string;
	digest?: string;
	skips?: [string, number][];
	placedConditions?: string[];
	openCostComplete?: boolean;
}): PolyPaperArmMetricsResponse {
	const net = over.byCondition.reduce((a, [, n]) => a + n, 0);
	const fills = over.byCondition.reduce((a, [, , f]) => a + f, 0);
	return {
		net: {
			billing_account_id: over.account,
			algorithm_id: MAKER,
			mode: "paper",
			window_start: START,
			window_end: END,
			lookback_start: "2026-11-11T00:00:00.000Z",
			read_at: END,
			outcomes_as_of: END,
			modes: ["paper"],
			settled: {
				markets: over.byCondition.length,
				fills,
				buy_cost_usdc: over.buyCost,
				sell_proceeds_usdc: 0,
				settlement_usdc: over.buyCost + net,
				fees_usdc: 0,
				net_pnl_usdc: net,
				maker_fills: 0,
				recorded_fee_fills: fills,
				unknown_fee_fills: 0,
				fill_size_unknown: 0,
				net_short_tokens: 0,
				outcome_conflicts: 0,
				lookback_truncated: 0,
				lookback_complete: true,
			},
			activity: {
				complete: true,
				as_of_complete: true,
				open_cost_complete: over.openCostComplete ?? true,
				execution_window_complete: true,
				open_positions: 0,
				open_positions_complete: true,
				placed_orders: 10,
				filled_orders: fills,
				filled_markets: over.byCondition.length,
				sizes_complete: true,
				min_size_usdc: null,
				max_size_usdc: null,
			},
			open: { markets: 0, cost_usdc: over.openCost ?? 0 },
			orders: { placed: 10, taker: 0, unproven: 0 },
			spine: "poly_copy_trade_fills",
		},
		version: {
			config_hashes: [over.config ?? CFG],
			config_hash_count: 1,
			null_config_hash_rows: 0,
			placed_config_hashes: [over.config ?? CFG],
			placed_config_hash_count: 1,
			planner_digests: [over.digest ?? DIGEST],
			planner_digest_count: 1,
			placed_decisions: 3,
			placed_without_digest: 0,
		},
		placed_conditions: {
			count: (over.placedConditions ?? []).length,
			condition_ids: over.placedConditions ?? [],
			truncated: false,
		},
		by_condition: over.byCondition.map(([condition_id, net_pnl_usdc, f]) => ({
			condition_id,
			net_pnl_usdc,
			fills: f,
		})),
		by_condition_truncated: false,
		skip_rows: (over.skips ?? []).map(([reason, count]) => ({ reason, count })),
		skip_rows_truncated: false,
		skipped_decisions: 0,
	};
}

/** A fake reader: an account missing from `arms` has no owner grant to node-ai. */
function reader(
	arms: Record<string, PolyPaperArmMetricsResponse>,
): PaperExperimentReader & { calls: () => number } {
	let calls = 0;
	return {
		calls: () => calls,
		readArm: vi.fn(async ({ billingAccountId }) => {
			calls += 1;
			const data = arms[billingAccountId];
			return data
				? { status: "ok" as const, data }
				: { status: "authority_unavailable" as const };
		}),
	};
}

const C = arm({
	account: ACC_C,
	byCondition: [
		["0xa", 3, 40],
		["0xb", -1, 40],
		["0xc", 2, 40],
		["0xd", 10, 40],
	],
	buyCost: 40,
	openCost: 10,
	skips: [
		["spread_too_wide", 5],
		["inventory_cap", 2],
	],
	placedConditions: ["0xa", "0xb", "0xc", "0xd", "0xe"],
});
const R = arm({
	account: ACC_R,
	byCondition: [
		["0xa", 1, 50],
		["0xb", 1, 50],
		["0xd", 2, 50],
		["0xz", 4, 50],
	],
	buyCost: 80,
	config: "sha256:ref",
	skips: [["spread_too_wide", 7]],
	placedConditions: ["0xa", "0xz"],
});
const armC = {
	algorithm_id: MAKER,
	days: 7,
	arm_alias: "arm-c",
	billing_account_id: ACC_C,
	planner_digest: DIGEST,
	config_hash: CFG,
};
const deltaParams = {
	...armC,
	output: "arm_delta_vs_ref",
	reference_alias: "reference-01",
	reference_billing_account_id: ACC_R,
	reference_planner_digest: DIGEST,
	reference_config_hash: "sha256:ref",
};
const cohortArms = [
	{ alias: "arm-c", billing_account_id: ACC_C },
	{ alias: "reference-01", billing_account_id: ACC_R },
];

describe("poly.paper-experiment@1", () => {
	it("keeps params strict: a billing id per arm, no publication id, 2 to 6 distinct arms", () => {
		const net = { ...armC, output: "arm_net" };
		expect(PaperExperimentParamsSchema.safeParse(net).success).toBe(true);
		expect(
			PaperExperimentParamsSchema.safeParse({
				...net,
				publication_id: ACC_C,
			}).success,
		).toBe(false);
		const { billing_account_id: _omit, ...noAccount } = net;
		expect(PaperExperimentParamsSchema.safeParse(noAccount).success).toBe(
			false,
		);
		const cohort = { algorithm_id: MAKER, days: 7, output: "markets_tested" };
		expect(
			PaperExperimentParamsSchema.safeParse({ ...cohort, arms: cohortArms })
				.success,
		).toBe(true);
		expect(
			PaperExperimentParamsSchema.safeParse({
				...cohort,
				arms: [cohortArms[0]],
			}).success,
		).toBe(false);
		expect(
			PaperExperimentParamsSchema.safeParse({
				...cohort,
				arms: [cohortArms[0], { ...cohortArms[0], alias: "other" }],
			}).success,
		).toBe(false);
		expect(
			PaperExperimentParamsSchema.safeParse({
				...cohort,
				arms: [cohortArms[0], { ...cohortArms[1], alias: "arm-c" }],
			}).success,
		).toBe(false);
	});

	it("(a) reads net per settled market in one source call, names no account", async () => {
		const r = reader({ [ACC_C]: C });
		const sample = await createPaperExperimentCalculator({ reader: r }).compute(
			{ ...armC, output: "arm_net" },
			ctx,
		);
		expect(sample).toMatchObject({
			complete: true,
			value: 3.5,
			unit: "usdc per market",
		});
		expect(sample.evidenceRefs.join(" ")).toContain("return_pct=35");
		expect(sample.evidenceRefs.join(" ")).not.toContain(ACC_C);
		expect(r.calls()).toBe(1);
	});

	it("(a) refuses pins, a missing grant and thresholds with shared reasons", async () => {
		const run = async (
			params: Record<string, unknown>,
			arms: Record<string, PolyPaperArmMetricsResponse> = { [ACC_C]: C },
		) =>
			createPaperExperimentCalculator({
				reader: reader(arms),
			}).compute({ ...armC, output: "arm_net", ...params }, ctx);
		const detail = (s: { evidenceRefs: string[] }) => s.evidenceRefs.at(-1);
		expect(detail(await run({ config_hash: "sha256:other" }))).toMatch(
			/^detail=config_changed/,
		);
		expect(detail(await run({ planner_digest: "sha256:other" }))).toMatch(
			/^detail=version_unproven/,
		);
		const noGrant = await run({}, {});
		expect(noGrant).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(detail(noGrant)).toBe("detail=no_account_read_grant:arm=arm-c");
		expect(noGrant.evidenceRefs.join(" ")).not.toContain(ACC_C);
		const two = arm({
			account: ACC_C,
			byCondition: [
				["0xa", 1, 1],
				["0xb", 1, 1],
			],
			buyCost: 2,
		});
		expect(await run({}, { [ACC_C]: two })).toMatchObject({
			complete: false,
			reason: "insufficient_history",
		});
		const unknownFee = {
			...C,
			net: {
				...C.net,
				settled: { ...C.net.settled, unknown_fee_fills: 1, net_pnl_usdc: null },
			},
		};
		expect(detail(await run({}, { [ACC_C]: unknownFee }))).toMatch(
			/^detail=fee_basis_unavailable/,
		);
	});

	it("(e) is the mean C − R over paired conditions, with top-3 trim and skip differences", async () => {
		const r = reader({ [ACC_C]: C, [ACC_R]: R });
		const sample = await createPaperExperimentCalculator({ reader: r }).compute(
			deltaParams,
			ctx,
		);
		// Paired 0xa, 0xb, 0xd: diffs 2, −2, 8 → mean 2.666667; top 3 removed leaves none.
		expect(sample).toMatchObject({ complete: true, value: 2.666667 });
		const evidence = sample.evidenceRefs.join(" ");
		expect(evidence).toContain(
			"paired:n=3,fills_c=120,fills_r=150,mean_without_top3=unavailable",
		);
		expect(evidence).toContain(
			"skips_c_minus_r:inventory_cap=2,spread_too_wide=-2",
		);
		expect(evidence).toContain(
			"verdict=inconclusive:n_below_10|fills_below_150|twin_fidelity_unproven",
		);
		expect(r.calls()).toBe(2);
	});

	it("(e) trims the three conditions where C gained most versus R (n >= 4)", async () => {
		const ids = ["0x1", "0x2", "0x3", "0x4", "0x5"];
		// C − R per condition: 5, 4, 3, −1, −3 → mean 1.6; without the top 3: (−1 − 3) / 2 = −2.
		const cNet = [6, 5, 4, 0, -2];
		const c5 = arm({
			account: ACC_C,
			byCondition: ids.map((id, i) => [id, cNet[i] as number, 2]),
			buyCost: 20,
		});
		const r5 = arm({
			account: ACC_R,
			byCondition: ids.map((id) => [id, 1, 3]),
			buyCost: 20,
			config: "sha256:ref",
		});
		const sample = await createPaperExperimentCalculator({
			reader: reader({ [ACC_C]: c5, [ACC_R]: r5 }),
		}).compute(deltaParams, ctx);
		expect(sample).toMatchObject({ complete: true, value: 1.6 });
		expect(sample.evidenceRefs.join(" ")).toContain(
			"paired:n=5,fills_c=10,fills_r=15,mean_without_top3=-2",
		);
	});

	it("(b) unions presets and markets, averages returns, and refuses an arm without a grant", async () => {
		const many = (
			account: string,
			n: number,
			net: number,
			buyCost: number,
			config: string,
		) =>
			arm({
				account,
				byCondition: Array.from(
					{ length: n },
					(_, i) => [`0x${i}`, net / n, 1] as [string, number, number],
				),
				buyCost,
				config,
				placedConditions: Array.from({ length: n }, (_, i) => `0x${i}`),
			});
		const arms = {
			[ACC_C]: many(ACC_C, 10, 5, 50, CFG),
			[ACC_R]: many(ACC_R, 12, -6, 60, "sha256:ref"),
		};
		const run = (
			output: string,
			readable: Record<string, PolyPaperArmMetricsResponse> = arms,
		) =>
			createPaperExperimentCalculator({
				reader: reader(readable),
			}).compute(
				{
					algorithm_id: MAKER,
					days: 7,
					output,
					arms: cohortArms,
				},
				ctx,
			);
		expect(await run("presets_tested")).toMatchObject({
			complete: true,
			value: 2,
			unit: "configs",
		});
		expect(await run("markets_tested")).toMatchObject({
			complete: true,
			value: 12,
			unit: "markets",
		});
		// Returns 10% and −10% → mean 0.
		expect(await run("avg_return")).toMatchObject({
			complete: true,
			value: 0,
			unit: "%",
		});
		// Ratios 5/50 = 0.1 and −6/60 = −0.1 → best 0.1, arm-c.
		const best = await run("riskreward_best");
		expect(best).toMatchObject({ complete: true, value: 0.1, unit: "ratio" });
		expect(best.evidenceRefs.join(" ")).toContain("best:arm=arm-c");
		// An unsized open leg makes peak deployed cost unknown: refuse, never rank.
		const ref = arms[ACC_R] as PolyPaperArmMetricsResponse;
		const refActivity = ref.net.activity as NonNullable<
			PolyPaperArmMetricsResponse["net"]["activity"]
		>;
		const unsized = await run("riskreward_best", {
			...arms,
			[ACC_R]: {
				...ref,
				net: {
					...ref.net,
					activity: { ...refActivity, open_cost_complete: false },
				},
			},
		});
		expect(unsized).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(unsized.evidenceRefs.at(-1)).toBe(
			"detail=open_cost_unavailable:arm=reference-01",
		);
		const partial = await run("presets_tested", {
			[ACC_C]: arms[ACC_C] as PolyPaperArmMetricsResponse,
		});
		expect(partial).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(partial.evidenceRefs.at(-1)).toBe(
			"detail=no_account_read_grant:arm=reference-01",
		);
	});

	it("registers only on local, candidate-a and preview (fail-closed allowlist)", () => {
		const empty = Object.assign(async () => [], {
			unsafe: async () => [],
		}) as unknown as Sql;
		const registered = (environment: string) => {
			const service = createGoalMetrics({
				knowledgeSql: empty,
				observationsSql: empty,
				environment,
				log: () => undefined,
				paperExperimentReader: reader({}),
			});
			try {
				return service.registry.get(PAPER_EXPERIMENT_CALCULATOR_ID).id;
			} catch {
				return null;
			}
		};
		for (const environment of ["local", "candidate-a", "preview"])
			expect(registered(environment)).toBe(PAPER_EXPERIMENT_CALCULATOR_ID);
		for (const environment of ["production", "unknown", "test", ""])
			expect(registered(environment)).toBeNull();
	});
});
