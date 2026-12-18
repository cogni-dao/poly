// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.paper-experiment@1` (task.1791071148): strict params, the (a) per-market net with its
 * thresholds, the (e) paired mean and skip differences, the (b) cohort unions and returns, the
 * pin and publication refusals, and the per-output source-call budget. No database: the
 * reader is a fake; the real reader is proven in the component test.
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
const PUB_C = "11111111-1111-4111-8111-111111111111";
const PUB_R = "22222222-2222-4222-8222-222222222222";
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

function reader(
	arms: Record<string, PolyPaperArmMetricsResponse>,
	published: Record<string, { account: string; alias: string }>,
): PaperExperimentReader & { calls: () => number } {
	let calls = 0;
	return {
		calls: () => calls,
		lookup: vi.fn(async (ids: readonly string[]) => {
			calls += 1;
			return {
				status: "ok" as const,
				publications: new Map(
					ids
						.filter((id) => published[id])
						.map((id) => [
							id,
							{
								billingAccountId: published[id]?.account as string,
								alias: published[id]?.alias as string,
							},
						]),
				),
			};
		}),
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
const PUBLISHED = {
	[PUB_C]: { account: ACC_C, alias: "arm-c" },
	[PUB_R]: { account: ACC_R, alias: "reference-01" },
};
const armC = {
	algorithm_id: MAKER,
	days: 7,
	arm_alias: "arm-c",
	publication_id: PUB_C,
	planner_digest: DIGEST,
	config_hash: CFG,
};

describe("poly.paper-experiment@1", () => {
	it("keeps params strict: no billing id, 2 to 6 distinct arms", () => {
		expect(
			PaperExperimentParamsSchema.safeParse({
				...armC,
				output: "arm_net",
				billing_account_id: ACC_C,
			}).success,
		).toBe(false);
		const cohort = { algorithm_id: MAKER, days: 7, output: "markets_tested" };
		expect(
			PaperExperimentParamsSchema.safeParse({
				...cohort,
				arm_publication_ids: [PUB_C],
			}).success,
		).toBe(false);
		expect(
			PaperExperimentParamsSchema.safeParse({
				...cohort,
				arm_publication_ids: [PUB_C, PUB_C],
			}).success,
		).toBe(false);
	});

	it("(a) reads net per settled market within two source calls, names no account", async () => {
		const r = reader({ [ACC_C]: C }, PUBLISHED);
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
		expect(r.calls()).toBe(2);
	});

	it("(a) refuses pins, publication and thresholds with shared reasons", async () => {
		const run = async (
			params: Record<string, unknown>,
			arms = { [ACC_C]: C },
			published: Parameters<typeof reader>[1] = PUBLISHED,
		) =>
			createPaperExperimentCalculator({
				reader: reader(arms, published),
			}).compute({ ...armC, output: "arm_net", ...params }, ctx);
		const detail = (s: { evidenceRefs: string[] }) => s.evidenceRefs.at(-1);
		expect(detail(await run({ config_hash: "sha256:other" }))).toMatch(
			/^detail=config_changed/,
		);
		expect(detail(await run({ planner_digest: "sha256:other" }))).toMatch(
			/^detail=version_unproven/,
		);
		expect(detail(await run({ arm_alias: "someone-else" }))).toBe(
			"detail=publication_mismatch",
		);
		expect(await run({}, { [ACC_C]: C }, {})).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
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
		const r = reader({ [ACC_C]: C, [ACC_R]: R }, PUBLISHED);
		const sample = await createPaperExperimentCalculator({ reader: r }).compute(
			{
				...armC,
				output: "arm_delta_vs_ref",
				reference_alias: "reference-01",
				reference_publication_id: PUB_R,
				reference_planner_digest: DIGEST,
				reference_config_hash: "sha256:ref",
			},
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
		expect(r.calls()).toBe(3);
	});

	it("(b) unions presets and markets, averages returns, and refuses an unpublished arm", async () => {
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
			published: Parameters<typeof reader>[1] = PUBLISHED,
		) =>
			createPaperExperimentCalculator({
				reader: reader(arms, published),
			}).compute(
				{
					algorithm_id: MAKER,
					days: 7,
					output,
					arm_publication_ids: [PUB_C, PUB_R],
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
		const partial = await run("presets_tested", {
			[PUB_C]: PUBLISHED[PUB_C] as never,
		});
		expect(partial).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(partial.evidenceRefs.at(-1)).toBe("detail=not_published");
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
				paperExperimentReader: reader({}, PUBLISHED),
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
