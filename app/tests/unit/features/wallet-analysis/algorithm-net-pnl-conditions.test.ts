// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.account.algorithm-net-pnl.v1` per-condition rows (task.1791071198): the pure shaping
 * of rows, the sum invariant against the aggregate, the unknown-never-zero rows, the
 * decisions fallbacks, the contract refinement and the opt-in SQL. No database.
 */
import { PolyAccountAlgorithmNetPnlQuerySchema } from "@cogni/poly-node-contracts";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
	algorithmNetPnlSelect,
	type ConditionDecisions,
	composeAlgorithmNetPnl,
	conditionDecisionsSelect,
	type RawAlgorithmNetPnlRow,
	type RawConditionNoFill,
	type RawConditionWithFills,
} from "@/features/wallet-analysis/server/algorithm-net-pnl-read";

const ACCOUNT = "c424c617-a5d2-4653-b928-72944df5a147";
const MAKER = "poly.market-maker.two-sided";
const START = "2026-12-18T00:00:00.000Z";
const END = "2026-12-21T00:00:00.000Z";

const withFills = (
	id: string,
	over: Partial<RawConditionWithFills> = {},
): RawConditionWithFills => ({
	condition_id: id,
	kind: "settled",
	fills: 2,
	buy_cost: 6,
	sell_proceeds: 1,
	settlement: 5,
	fees: 0.1,
	maker_fills: 2,
	recorded_fee_fills: 0,
	unknown_fee_fills: 0,
	fill_size_unknown: 0,
	net_short_tokens: 0,
	conflict: false,
	truncated: false,
	settled_at: "2026-12-19T12:00:00.000Z",
	placed_orders: 3,
	event_key: `event-${id}`,
	market_ids: [`prediction-market:polymarket:${id}`],
	version_ids: ["sha256:b", "sha256:a"],
	config_hashes: ["h1"],
	...over,
});

const noFill = (id: string): RawConditionNoFill => ({
	condition_id: id,
	placed_orders: 2,
	market_ids: [`prediction-market:polymarket:${id}`],
	event_key: null,
	settled_at: "2026-12-20T00:00:00.000Z",
});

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
		read_at: "2026-12-21T00:00:01.000Z",
		outcomes_as_of: "2026-12-20T23:00:00.000Z",
		modes: ["paper"],
		settled_markets: "2",
		outcome_conflicts: "0",
		lookback_truncated: "0",
		lookback_complete: true,
		settled_fills: "4",
		buy_cost: "12",
		sell_proceeds: "2",
		settlement: "10",
		fees: "0.2",
		maker_fills: "4",
		recorded_fee_fills: "0",
		unknown_fee_fills: "0",
		fill_size_unknown: "0",
		net_short_tokens: "0",
		open_markets: "0",
		open_cost: "0",
		orders_placed: "9",
		orders_taker: "0",
		orders_unproven: "0",
		conditions_with_fills: [withFills("0xaa"), withFills("0xbb")],
		conditions_no_fill: [noFill("0xcc")],
		...over,
	};
}

const decisionsFor = (ids: string[]): ReadonlyMap<string, ConditionDecisions> =>
	new Map(
		ids.map((id) => [
			id,
			{ counts: [{ outcome: "placed", reason: "quoted", count: 3 }] },
		]),
	);

const compose = (
	r: RawAlgorithmNetPnlRow,
	decisions: ReadonlyMap<string, ConditionDecisions> = decisionsFor([
		"0xaa",
		"0xbb",
		"0xcc",
	]),
) =>
	composeAlgorithmNetPnl({
		accountId: ACCOUNT,
		query: {
			algorithm_id: MAKER,
			mode: "paper",
			window_start: START,
			window_end: END,
			per_condition: "true",
		},
		lookbackStart: "2026-11-18T00:00:00.000Z",
		row: r,
		decisions,
	});

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("algorithm-net-pnl per-condition rows (task.1791071198)", () => {
	it("settled rows sum to every counted settled field and to the net", () => {
		const out = compose(row());
		const settled = (out.conditions ?? []).filter((c) => c.kind === "settled");
		expect(settled).toHaveLength(out.settled.markets);
		expect(sum(settled.map((c) => c.fills))).toBe(out.settled.fills);
		expect(sum(settled.map((c) => c.buy_cost_usdc))).toBeCloseTo(
			out.settled.buy_cost_usdc,
			6,
		);
		expect(sum(settled.map((c) => c.sell_proceeds_usdc))).toBeCloseTo(
			out.settled.sell_proceeds_usdc,
			6,
		);
		expect(sum(settled.map((c) => c.settlement_usdc))).toBeCloseTo(
			out.settled.settlement_usdc,
			6,
		);
		expect(sum(settled.map((c) => c.fees_usdc))).toBeCloseTo(
			out.settled.fees_usdc,
			6,
		);
		expect(sum(settled.map((c) => c.maker_fills))).toBe(
			out.settled.maker_fills,
		);
		expect(out.settled.net_pnl_usdc).not.toBeNull();
		expect(sum(settled.map((c) => c.net_pnl_usdc ?? Number.NaN))).toBeCloseTo(
			out.settled.net_pnl_usdc ?? Number.NaN,
			6,
		);
		for (const c of settled) expect(c.complete).toBe(true);
	});

	it("an unknown fee makes that row incomplete with a null net, never 0", () => {
		const out = compose(
			row({
				unknown_fee_fills: "1",
				conditions_with_fills: [
					withFills("0xaa", { unknown_fee_fills: 1 }),
					withFills("0xbb"),
				],
			}),
		);
		const [a, b] = out.conditions ?? [];
		expect(a?.complete).toBe(false);
		expect(a?.net_pnl_usdc).toBeNull();
		expect(b?.net_pnl_usdc).not.toBeNull();
		expect(out.settled.net_pnl_usdc).toBeNull();
	});

	it("a global incomplete lookback or mixed modes leaves no row complete and no net known", () => {
		for (const over of [
			{ lookback_complete: false },
			{ modes: ["live", "paper"] },
		]) {
			const out = compose(row(over));
			for (const c of out.conditions ?? []) {
				expect(c.complete).toBe(false);
				expect(c.net_pnl_usdc).toBeNull();
			}
		}
	});

	it("a no_fill row is net 0 only when complete and sits outside the sum", () => {
		const out = compose(row());
		const n = (out.conditions ?? []).find((c) => c.kind === "no_fill");
		expect(n).toMatchObject({
			fills: 0,
			placed_orders: 2,
			net_pnl_usdc: 0,
			complete: true,
		});
		const incomplete = compose(row({ lookback_complete: false })).conditions;
		expect(
			incomplete?.find((c) => c.kind === "no_fill")?.net_pnl_usdc,
		).toBeNull();
	});

	it("an unresolved row never counts as settled or complete", () => {
		const out = compose(
			row({
				conditions_with_fills: [withFills("0xdd", { kind: "unresolved" })],
				conditions_no_fill: [],
			}),
		);
		expect(out.conditions?.[0]).toMatchObject({
			kind: "unresolved",
			complete: false,
			net_pnl_usdc: null,
		});
	});

	it("reports decisions as unmatched or failed, never as zero", () => {
		const missing = compose(row(), new Map());
		for (const c of missing.conditions ?? []) {
			expect(c.decisions).toBeNull();
			expect(c.decisions_unavailable).toBe("decisions_unmatched");
		}
		const failed = compose(
			row(),
			new Map([
				["0xaa", { unavailable: "decisions_read_failed" }],
				["0xbb", { unavailable: "decisions_read_failed" }],
				["0xcc", { unavailable: "decisions_read_failed" }],
			]),
		);
		for (const c of failed.conditions ?? [])
			expect(c.decisions_unavailable).toBe("decisions_read_failed");
	});

	it("types every Verdict Input it cannot supply, and returns the sorted lineage and market ids", () => {
		const first = compose(row()).conditions?.[0];
		expect(first?.unavailable.map((u) => u.field)).toEqual([
			"planner_digest",
			"entry_config_hash",
			"window_start",
			"enabled_interval",
			"entry_mid",
		]);
		expect(first?.unavailable.map((u) => u.owner)).toEqual([
			"task.1791071200",
			"task.1791071163",
			"task.1791071200",
			"task.1791071200",
			"task.1791071200",
		]);
		expect(first?.market_ids).toEqual(["prediction-market:polymarket:0xaa"]);
		expect(first?.event_key).toBe("event-0xaa");
	});

	it("an absent event key is typed unavailable on its row", () => {
		const noKey = compose(row()).conditions?.find((c) => c.kind === "no_fill");
		expect(noKey?.event_key).toBeNull();
		expect(noKey?.unavailable.at(-1)).toEqual({
			field: "event_key",
			reason: "event_key_unsourced",
			owner: "task.1791071198",
		});
	});

	it("omits conditions unless asked", () => {
		const plain = composeAlgorithmNetPnl({
			accountId: ACCOUNT,
			query: {
				algorithm_id: MAKER,
				mode: "paper",
				window_start: START,
				window_end: END,
			},
			lookbackStart: "2026-11-18T00:00:00.000Z",
			row: row({
				conditions_with_fills: undefined,
				conditions_no_fill: undefined,
			}),
		});
		expect("conditions" in plain).toBe(false);
	});

	it("requires mode for per_condition and accepts the string forms", () => {
		const base = {
			billing_account_id: ACCOUNT,
			algorithm_id: MAKER,
			window_start: START,
			window_end: END,
		};
		const parse = (q: Record<string, unknown>) =>
			PolyAccountAlgorithmNetPnlQuerySchema.safeParse({ ...base, ...q });
		expect(parse({ per_condition: "true" }).success).toBe(false);
		expect(parse({ per_condition: "true", mode: "paper" }).success).toBe(true);
		expect(parse({ per_condition: "false" }).success).toBe(true);
		expect(parse({}).success).toBe(true);
		expect(parse({ per_condition: true, mode: "paper" }).success).toBe(false);
	});
});

describe("algorithm-net-pnl SQL per condition", () => {
	const build = (extra: { mode?: "live" | "paper"; perCondition?: boolean }) =>
		new PgDialect()
			.sqlToQuery(
				algorithmNetPnlSelect({
					accountId: ACCOUNT,
					algorithmId: MAKER,
					windowStart: START,
					windowEnd: END,
					lookbackStart: "2026-11-18T00:00:00.000Z",
					...extra,
				}),
			)
			.sql.replace(/\s+/g, " ");
	const NEW_PARTS = [
		"pc_meta",
		"percond",
		"nofill",
		"placed_by_cond",
		"cond_resolved_at",
		"event_slug",
		"no_token",
		"conditions_with_fills",
	];

	it("adds nothing to the aggregate statement unless per_condition and mode are both set", () => {
		for (const extra of [
			{},
			{ mode: "paper" as const },
			{ mode: "paper" as const, perCondition: false },
			{ perCondition: true },
		]) {
			const text = build(extra);
			for (const part of NEW_PARTS) expect(text).not.toContain(part);
		}
	});

	it("adds the per-condition CTEs in the same statement when asked", () => {
		const text = build({ mode: "paper", perCondition: true });
		for (const part of NEW_PARTS) expect(text).toContain(part);
		expect(text).toContain("FROM tok WHERE is_settled");
		expect(text).toContain(
			"NOT EXISTS (SELECT 1 FROM f WHERE f.condition_id = o.condition_id)",
		);
	});

	it("probes decisions by the exact stored market id on the indexed expression", () => {
		const text = new PgDialect()
			.sqlToQuery(
				conditionDecisionsSelect({
					accountId: ACCOUNT,
					algorithmId: MAKER,
					mode: "paper",
					windowStart: START,
					windowEnd: END,
					pairs: [
						{
							conditionId: "0xaa",
							marketId: "prediction-market:polymarket:0xaa",
						},
					],
				}),
			)
			.sql.replace(/\s+/g, " ");
		expect(text).toContain("(d.intent->>'market_id') = m.market_id");
		expect(text).not.toMatch(/lower\(\s*d\.intent/);
		expect(text).not.toContain("regexp_replace(d.intent");
	});
});
