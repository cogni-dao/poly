// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/wallet-analysis/maker-condition-stats`
 * Purpose: Unit proofs for `maker-condition-stats-read.ts`,
 *   `maker-ledger-snapshot-read.ts` condition_stats reuse,
 *   `market-exposure-service.ts` live+realized P/L + closedAt + makerStats
 *   attachment, and `tenant-wallet-dashboard-service.ts` fail-open savepoint.
 * Scope: Unit — fake SQL/DB handles with PgDialect SQL inspection; no Postgres.
 * Links: story.5040, task.1791071104, task.1791071106
 * @internal
 */

import { createHash } from "node:crypto";
import {
	REWARDS_MAKER_ALGORITHM_ID,
	type WalletExecutionMakerConditionStats,
	WalletExecutionMakerConditionStatsSchema,
	type WalletExecutionPosition,
} from "@cogni/poly-node-contracts";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
	buildMakerLatestDecisionsQuery,
	DEFAULT_MAKER_ALGORITHM_IDS,
	MAKER_ALGORITHM_ID,
	MAKER_CONDITION_STATS_MAX_CONDITIONS,
	MAKER_DECISIONS_TAPE_SCAN_LIMIT,
	normalizeMakerConditionIds,
	readMakerConditionStats,
	readMakerRestingConditionIds,
	readMakerSlateConditionIds,
	selectMakerStatsConditionIds,
} from "@/features/wallet-analysis/server/maker-condition-stats-read";
import { getMakerLedgerSnapshotForAccount } from "@/features/wallet-analysis/server/maker-ledger-snapshot-read";
import {
	attachMakerConditionStatsToMarketGroups,
	buildBoundedMarketExposureGroups,
	type ComparisonEconomicFact,
} from "@/features/wallet-analysis/server/market-exposure-service";
import { readTenantWalletDashboardIn } from "@/features/wallet-analysis/server/tenant-wallet-dashboard-service";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const OUR_WALLET = `0x${"1".repeat(40)}`;
const CID_A = `0x${"aa".repeat(32)}`;
const CID_B = `0x${"bb".repeat(32)}`;

function compileSql(query: SQL) {
	return new PgDialect().sqlToQuery(query);
}

function position(
	overrides: Partial<WalletExecutionPosition> = {},
): WalletExecutionPosition {
	return {
		positionId: `${CID_A}:101`,
		conditionId: CID_A,
		asset: "101",
		marketTitle: "Will Team A win?",
		eventTitle: "Match A",
		marketSlug: "team-a-win",
		eventSlug: "match-a",
		marketUrl: null,
		outcome: "Team A",
		status: "open",
		lifecycleState: "open",
		openedAt: "2026-10-01T10:00:00.000Z",
		closedAt: null,
		resolvesAt: null,
		size: 10,
		entryPrice: 0.5,
		currentPrice: 0.6,
		currentValue: 6,
		pnlUsd: 1,
		pnlPct: 20,
		heldMinutes: 15,
		timeline: [],
		events: [],
		...overrides,
	};
}

function emptyExposureDb(
	eventSlugsByCondition: Readonly<
		Record<string, { tokenId: string; eventSlug: string }>
	> = {},
) {
	return {
		execute: async (query: SQL) => {
			const { sql } = compileSql(query);
			if (sql.includes("jsonb_to_recordset")) {
				return Object.entries(eventSlugsByCondition).map(
					([conditionId, meta]) => ({
						condition_id: conditionId,
						token_id: meta.tokenId,
						requested_wallet: OUR_WALLET,
						requested_mode: "live",
						source: "current",
						observed_at: "2026-10-01T12:00:00.000Z",
						raw: {
							title: `Market ${conditionId.slice(0, 6)}`,
							slug: `market-${conditionId.slice(0, 6)}`,
							eventSlug: meta.eventSlug,
							eventTitle: meta.eventSlug,
							outcome: "Team A",
						},
					}),
				);
			}
			return [];
		},
	};
}

describe("maker-condition-stats-read", () => {
	it("returns an empty Map without querying DB when conditionIds is empty", async () => {
		let calls = 0;
		const db = {
			execute: async () => {
				calls += 1;
				return [];
			},
		};
		const result = await readMakerConditionStats({
			db,
			billingAccountId: ACCOUNT_ID,
			mode: "live",
			conditionIds: ["", "   "],
		});
		expect(result.size).toBe(0);
		expect(calls).toBe(0);
	});

	it("normalizes, deduplicates, and caps conditionIds at 224", () => {
		const raw = [
			`prediction-market:polymarket:${CID_A.toUpperCase()}`,
			` ${CID_A} `,
			...Array.from(
				{ length: 250 },
				(_, i) => `0x${i.toString(16).padStart(64, "0")}`,
			),
		];
		const normalized = normalizeMakerConditionIds(raw);
		expect(normalized).toHaveLength(MAKER_CONDITION_STATS_MAX_CONDITIONS);
		expect(normalized[0]).toBe(CID_A);
		expect(new Set(normalized).size).toBe(MAKER_CONDITION_STATS_MAX_CONDITIONS);
	});

	it("executes <= 2 bounded SQL queries using partial indexes, shared resting predicates, and scalar decision projections", async () => {
		const captured: Array<{ sql: string; params: unknown[] }> = [];
		const db = {
			execute: async (query: SQL) => {
				const compiled = compileSql(query);
				captured.push(compiled);
				if (compiled.sql.includes("poly_copy_trade_fills")) {
					return [
						{
							condition_id: CID_A,
							buy_fills_count: 3,
							sell_fills_count: 1,
							open_orders_count: 2,
							resting_quotes: [
								{
									tokenId: "101",
									outcome: "Team A",
									side: "BUY",
									limitPrice: 0.48,
									shares: 5,
									openOrdersCount: 1,
								},
								{
									tokenId: "102",
									outcome: "Team B",
									side: "BUY",
									limitPrice: 0.5,
									shares: 5,
									openOrdersCount: 1,
								},
							],
						},
					];
				}
				return [
					{
						condition_id: CID_A,
						outcome: "placed",
						reason: "quoted",
						decided_at: "2026-10-01T12:00:00.000Z",
						plan_status: "ready",
						plan_detail: "pair_sum=0.98",
						plan_quotes: [
							{
								tokenId: "101",
								outcome: "Team A",
								limitPrice: 0.48,
								shares: 5,
							},
						],
					},
					{
						condition_id: CID_B,
						outcome: "skipped",
						reason: "pre_event",
						decided_at: "2026-10-01T12:01:00.000Z",
						plan_status: "no_action",
						plan_detail: "waiting for event start",
						plan_quotes: [],
					},
				];
			},
		};

		const stats = await readMakerConditionStats({
			db,
			billingAccountId: ACCOUNT_ID,
			mode: "live",
			conditionIds: [CID_A.toUpperCase(), CID_B],
		});

		expect(captured).toHaveLength(2);

		const queryA = captured[0];
		const queryB = captured[1];
		expect(queryA).toBeDefined();
		expect(queryB).toBeDefined();
		expect(queryA?.sql).toContain("poly_copy_trade_fills");
		expect(queryA?.sql).toContain("pnl_condition_digest");
		expect(queryA?.sql).toContain("final_order_observation");
		expect(queryA?.sql).toContain("non_execution_proof");
		expect(queryA?.sql).toContain("position_lifecycle");
		expect(queryA?.sql).toContain("interval '5 minutes'");
		expect(queryA?.sql).toContain("terminal_latest AS (");
		expect(queryA?.sql).toContain("interval '7 days'");
		expect(queryA?.sql).toContain("DISTINCT ON (condition_id)");
		// bug.5199: newest terminal = latest status change (updated_at), not placement time.
		expect(queryA?.sql).toMatch(
			/ORDER BY condition_id, "poly_copy_trade_fills"\."updated_at" DESC, "poly_copy_trade_fills"\."observed_at" DESC, "poly_copy_trade_fills"\."client_order_id" DESC/,
		);
		expect(queryA?.sql).not.toContain("LATERAL");
		expect(queryA?.params).toContain(ACCOUNT_ID);
		expect(queryA?.params).toContain("live");
		expect(queryA?.params).toContain(MAKER_ALGORITHM_ID);
		expect(queryA?.params).toContain(REWARDS_MAKER_ALGORITHM_ID);
		expect(queryA?.params).toContain(
			createHash("md5").update(CID_A).digest("hex"),
		);

		expect(queryB?.sql).not.toContain("LATERAL");
		expect(queryB?.sql).not.toContain("unnest");
		expect(queryB?.sql).toContain("recent_maker_decisions AS MATERIALIZED");
		expect(queryB?.sql).toContain("UNION ALL");
		expect(queryB?.sql).toContain("d.algorithm_id IS NOT NULL");
		expect(queryB?.sql).toContain("DISTINCT ON (condition_id)");
		expect(queryB?.sql).toContain("prediction-market:polymarket:");
		expect(queryB?.sql).toContain(
			"ORDER BY d.decided_at DESC NULLS FIRST, d.id DESC NULLS FIRST",
		);
		expect(queryB?.sql).toContain(
			"ORDER BY condition_id ASC, decided_at DESC NULLS FIRST, id DESC NULLS FIRST",
		);
		expect(queryB?.sql).toContain(
			"COALESCE(d.intent->'plan'->>'status', d.intent->>'status') AS plan_status",
		);
		expect(queryB?.sql).toContain(
			"left(COALESCE(d.intent->'plan'->>'detail', d.intent->>'detail', d.reason), 240)",
		);
		expect(queryB?.sql).toContain(
			"COALESCE(d.intent->'plan'->'quotes', d.intent->'orders') AS plan_quotes",
		);
		expect(queryB?.params).toContain(ACCOUNT_ID);
		expect(queryB?.params).toContain("live");
		expect(queryB?.params).toContain(MAKER_ALGORITHM_ID);
		expect(queryB?.params).toContain(REWARDS_MAKER_ALGORITHM_ID);
		expect(queryB?.params).toContain(MAKER_DECISIONS_TAPE_SCAN_LIMIT);
		expect(queryB?.sql).not.toContain("run_facts");
		expect(queryB?.sql).not.toContain("book_quality");
		expect(queryB?.sql).not.toMatch(/SELECT[\s\S]*\bd\.intent\b(?![->])/);

		const statA = stats.get(CID_A);
		expect(statA).toBeDefined();
		expect(
			WalletExecutionMakerConditionStatsSchema.safeParse(statA).success,
		).toBe(true);
		expect(statA).toMatchObject({
			conditionId: CID_A,
			fillsCount: 4,
			buyFillsCount: 3,
			sellFillsCount: 1,
			openOrdersCount: 2,
			latestDecisionOutcome: "placed",
			latestPlanStatus: "ready",
			waitingReason: "quoted",
			waitingDetail: "pair_sum=0.98",
		});
		expect(statA?.restingQuotes).toHaveLength(2);
		expect(statA?.plannedQuotes).toEqual([
			{
				tokenId: "101",
				outcome: "Team A",
				side: "BUY",
				limitPrice: 0.48,
				shares: 5,
				openOrdersCount: 0,
			},
		]);

		const statB = stats.get(CID_B);
		expect(statB).toMatchObject({
			conditionId: CID_B,
			fillsCount: 0,
			buyFillsCount: 0,
			sellFillsCount: 0,
			openOrdersCount: 0,
			latestDecisionOutcome: "skipped",
			latestPlanStatus: "no_action",
			waitingReason: "pre_event",
			waitingDetail: "waiting for event start",
		});
	});

	it("propagates SQL errors instead of fabricating zero counts", async () => {
		const db = {
			execute: async () => {
				throw new Error("statement timeout");
			},
		};
		await expect(
			readMakerConditionStats({
				db,
				billingAccountId: ACCOUNT_ID,
				mode: "paper",
				conditionIds: [CID_A],
			}),
		).rejects.toThrow("statement timeout");
	});

	it("readMakerSlateConditionIds extracts up to 24 normalized conditionIds from poly_algorithm_observations", async () => {
		const captured: Array<{ sql: string; params: unknown[] }> = [];
		const items = Array.from({ length: 30 }, (_, i) => ({
			conditionId: `0x${i.toString(16).padStart(64, "0")}`.toUpperCase(),
		}));
		const db = {
			execute: async (query: SQL) => {
				captured.push(compileSql(query));
				return [{ slate: { items } }];
			},
		};
		const cids = await readMakerSlateConditionIds(db, ACCOUNT_ID, "production");
		expect(cids).toHaveLength(24);
		expect(cids[0]).toBe(`0x${"0".repeat(64)}`);
		expect(captured[0]?.sql).toContain("poly_algorithm_observations");
		expect(captured[0]?.params).toEqual([
			ACCOUNT_ID,
			"production",
			MAKER_ALGORITHM_ID,
			REWARDS_MAKER_ALGORITHM_ID,
			DEFAULT_MAKER_ALGORITHM_IDS.length,
		]);
	});

	it("parameterizes reads across >=2 families, dedupes slate algorithmIds before LIMIT, handles empty list and top-level rewards intent (task.1791071362)", async () => {
		let calls = 0;
		const noopDb = {
			execute: async () => {
				calls += 1;
				return [];
			},
		};
		expect(
			await readMakerSlateConditionIds(noopDb, ACCOUNT_ID, "production", []),
		).toEqual([]);
		expect(
			await readMakerRestingConditionIds(noopDb, ACCOUNT_ID, "paper", []),
		).toEqual([]);
		expect(
			(
				await readMakerConditionStats({
					db: noopDb,
					billingAccountId: ACCOUNT_ID,
					mode: "paper",
					conditionIds: [CID_A],
					algorithmIds: [],
				})
			).size,
		).toBe(0);
		expect(calls).toBe(0);

		const captured: Array<{ sql: string; params: unknown[] }> = [];
		const slateIds = await readMakerSlateConditionIds(
			{
				execute: async (query: SQL) => {
					captured.push(compileSql(query));
					return [
						{ slate: { items: [{ conditionId: CID_A }] } },
						{ slate: { items: [{ conditionId: CID_B }] } },
					];
				},
			},
			ACCOUNT_ID,
			"production",
			[MAKER_ALGORITHM_ID, REWARDS_MAKER_ALGORITHM_ID, MAKER_ALGORITHM_ID, " "],
		);
		expect(slateIds).toEqual([CID_A, CID_B]);
		expect(captured[0]?.sql).toContain("LIMIT $5");
		expect(captured[0]?.params).toEqual([
			ACCOUNT_ID,
			"production",
			MAKER_ALGORITHM_ID,
			REWARDS_MAKER_ALGORITHM_ID,
			2,
		]);

		const singleAlgoSql = compileSql(
			buildMakerLatestDecisionsQuery({
				billingAccountId: ACCOUNT_ID,
				mode: "paper",
				conditionIds: [CID_A],
				algorithmIds: [MAKER_ALGORITHM_ID],
			}),
		);
		expect(singleAlgoSql.sql).not.toContain("UNION ALL");
		expect(singleAlgoSql.params).toContain(MAKER_ALGORITHM_ID);
		expect(singleAlgoSql.params).not.toContain(REWARDS_MAKER_ALGORITHM_ID);

		const rewardsStats = await readMakerConditionStats({
			db: {
				execute: async (query: SQL) => {
					const { sql } = compileSql(query);
					if (sql.includes("poly_copy_trade_fills")) return [];
					return [
						{
							condition_id: CID_A,
							outcome: "placed",
							reason: "quote_active",
							decided_at: "2026-12-27T05:00:00.000Z",
							plan_status: "ready",
							plan_detail: "quote_active",
							plan_quotes: [
								{
									token_id: "901",
									outcome: "YES",
									side: "BUY",
									limit_price: 0.44,
									shares: 10,
								},
							],
						},
					];
				},
			},
			billingAccountId: ACCOUNT_ID,
			mode: "paper",
			conditionIds: [CID_A],
			algorithmIds: [REWARDS_MAKER_ALGORITHM_ID],
		});
		expect(rewardsStats.get(CID_A)).toMatchObject({
			conditionId: CID_A,
			latestDecisionOutcome: "placed",
			latestPlanStatus: "ready",
			plannedQuotes: [
				{
					tokenId: "901",
					outcome: "YES",
					side: "BUY",
					limitPrice: 0.44,
					shares: 10,
					openOrdersCount: 0,
				},
			],
		});
	});
});

describe("bug.5199 waitingReason with 0 open orders", () => {
	const DECIDED = "2026-10-01T12:00:00.000Z";
	const LATER = "2026-10-01T12:05:00.000Z";
	const EARLIER = "2026-10-01T11:00:00.000Z";

	async function readWith(input: {
		open: number;
		outcome: "placed" | "skipped" | "error";
		reason: string;
		terminal?: { reason: string | null; at: string } | null;
	}) {
		let calls = 0;
		const db = {
			execute: async (query: SQL) => {
				calls += 1;
				const { sql } = compileSql(query);
				if (sql.includes("FROM fill_counts fc")) {
					return [
						{
							condition_id: CID_A,
							has_base: true,
							buy_fills_count: 0,
							sell_fills_count: 0,
							open_orders_count: input.open,
							resting_quotes: [],
							terminal_reason: input.terminal?.reason ?? null,
							terminal_observed_at: input.terminal?.at ?? null,
						},
					];
				}
				return [
					{
						condition_id: CID_A,
						outcome: input.outcome,
						reason: input.reason,
						decided_at: DECIDED,
						plan_status: "ready",
						plan_detail: "pair_sum=0.98",
						plan_quotes: [],
					},
				];
			},
		};
		const stats = await readMakerConditionStats({
			db,
			billingAccountId: ACCOUNT_ID,
			mode: "live",
			conditionIds: [CID_A],
		});
		expect(calls).toBe(2);
		return stats.get(CID_A);
	}

	it("placed + 0 open + canceled terminal shows the terminal reason, never quoted", async () => {
		const stat = await readWith({
			open: 0,
			outcome: "placed",
			reason: "quoted",
			terminal: { reason: "quote_session_stopped", at: LATER },
		});
		expect(stat?.waitingReason).toBe("quote_session_stopped");
		expect(stat?.waitingDetail).toBeNull();
	});

	it("placed + open > 0 keeps quoted", async () => {
		const stat = await readWith({
			open: 2,
			outcome: "placed",
			reason: "quoted",
			terminal: { reason: "quote_session_stopped", at: LATER },
		});
		expect(stat?.waitingReason).toBe("quoted");
		expect(stat?.waitingDetail).toBe("pair_sum=0.98");
	});

	it("skipped decision keeps its skip reason with 0 open", async () => {
		const stat = await readWith({
			open: 0,
			outcome: "skipped",
			reason: "pre_event",
			terminal: { reason: "quote_session_stopped", at: LATER },
		});
		expect(stat?.waitingReason).toBe("pre_event");
	});

	it("placed + 0 open + filled terminal shows filled", async () => {
		const stat = await readWith({
			open: 0,
			outcome: "placed",
			reason: "quoted",
			terminal: { reason: "filled", at: LATER },
		});
		expect(stat?.waitingReason).toBe("filled");
	});

	it("placed + 0 open + error terminal, no terminal row, or terminal older than the decision is unknown", async () => {
		for (const terminal of [
			{ reason: null, at: LATER },
			null,
			{ reason: "quote_session_stopped", at: EARLIER },
		]) {
			const stat = await readWith({
				open: 0,
				outcome: "placed",
				reason: "quoted",
				terminal,
			});
			expect(stat?.waitingReason).toBeNull();
		}
	});

	it("a terminal-only row without a decision creates no stats entry", async () => {
		const db = {
			execute: async (query: SQL) => {
				const { sql } = compileSql(query);
				if (sql.includes("FROM fill_counts fc")) {
					return [
						{
							condition_id: CID_A,
							has_base: false,
							buy_fills_count: 0,
							sell_fills_count: 0,
							open_orders_count: 0,
							resting_quotes: [],
							terminal_reason: "quote_session_stopped",
							terminal_observed_at: LATER,
						},
					];
				}
				return [];
			},
		};
		const stats = await readMakerConditionStats({
			db,
			billingAccountId: ACCOUNT_ID,
			mode: "live",
			conditionIds: [CID_A],
		});
		expect(stats.size).toBe(0);
	});
});

describe("maker-ledger-snapshot-read condition_stats reuse", () => {
	it("populates condition_stats from the shared readMakerConditionStats helper", async () => {
		const tx = {
			execute: async (query: SQL) => {
				const { sql } = compileSql(query);
				if (sql.includes("SET LOCAL statement_timeout")) return [];
				if (sql.includes('sum("poly_copy_trade_fills"."shares")')) {
					return [
						{
							condition_id: CID_A,
							token_id: "101",
							side: "BUY",
							fills_count: 2,
							shares: "10",
							notional_usd: "4.5",
						},
					];
				}
				if (sql.includes("SELECT COUNT(*)::int AS open_orders")) {
					return [{ open_orders: 1 }];
				}
				if (sql.includes("poly_market_outcomes")) {
					return [
						{
							condition_key: CID_A,
							token_id: "101",
							outcome: "unknown",
							identity_ambiguous: false,
						},
					];
				}
				if (sql.includes("FROM fill_counts fc")) {
					return [
						{
							condition_id: CID_A,
							buy_fills_count: 2,
							sell_fills_count: 0,
							open_orders_count: 1,
							resting_quotes: [],
						},
					];
				}
				if (sql.includes("recent_maker_decisions AS MATERIALIZED")) {
					expect(sql).not.toContain("UNION ALL");
					expect(compileSql(query).params).toContain(MAKER_ALGORITHM_ID);
					expect(compileSql(query).params).not.toContain(
						REWARDS_MAKER_ALGORITHM_ID,
					);
					return [
						{
							condition_id: CID_A,
							outcome: "placed",
							reason: "quoted",
							decided_at: "2026-10-01T12:00:00.000Z",
							plan_status: "ready",
							plan_detail: null,
							plan_quotes: [],
						},
					];
				}
				return [];
			},
			select: () => ({
				from: () => ({
					where: () => ({
						limit: async () => [],
					}),
				}),
			}),
		};

		const snapshot = await getMakerLedgerSnapshotForAccount(
			tx as never,
			ACCOUNT_ID,
			"production",
			{ since: "2026-10-01T00:00:00.000Z" },
		);

		expect(snapshot.condition_stats).toHaveLength(1);
		expect(snapshot.condition_stats?.[0]).toMatchObject({
			conditionId: CID_A,
			fillsCount: 2,
			buyFillsCount: 2,
			sellFillsCount: 0,
			openOrdersCount: 1,
			waitingReason: "quoted",
		});
	});
});

describe("maker-ledger-snapshot-read mode (task.1791071245)", () => {
	function captureTx(captured: ReturnType<typeof compileSql>[]) {
		return {
			execute: async (query: SQL) => {
				const compiled = compileSql(query);
				captured.push(compiled);
				if (compiled.sql.includes('sum("poly_copy_trade_fills"."shares")')) {
					return [
						{
							condition_id: CID_A,
							token_id: "101",
							side: "BUY",
							fills_count: 1,
							shares: "50",
							notional_usd: "20",
						},
					];
				}
				return [];
			},
			select: () => ({
				from: () => ({
					where: () => ({
						limit: async () => [],
					}),
				}),
			}),
		};
	}

	const LEGS = 'sum("poly_copy_trade_fills"."shares")';
	const fillsMode = (mode: string) =>
		`"poly_copy_trade_fills"."mode" = '${mode}'`;
	const decisionsMode = (mode: string) =>
		`"poly_copy_trade_decisions"."mode" = '${mode}'`;

	it("reads live when mode is omitted, with the same fixed 'live' predicates as before", async () => {
		const captured: ReturnType<typeof compileSql>[] = [];
		const snapshot = await getMakerLedgerSnapshotForAccount(
			captureTx(captured) as never,
			ACCOUNT_ID,
			"production",
			{ since: "2026-10-01T00:00:00.000Z" },
		);
		expect(snapshot.mode).toBe("live");
		const legs = captured.find((q) => q.sql.includes(LEGS));
		expect(legs?.sql).toContain(fillsMode("live"));
		expect(legs?.sql).not.toContain("'paper'");
		// legs, open orders, non-maker fills and non-maker decisions all keep a literal 'live'.
		expect(
			captured.filter((q) => q.sql.includes(fillsMode("live"))),
		).toHaveLength(3);
		expect(
			captured.filter((q) => q.sql.includes(decisionsMode("live"))),
		).toHaveLength(1);
	});

	it("reads paper when mode is paper, in every fills, decisions and condition-stats read", async () => {
		const captured: ReturnType<typeof compileSql>[] = [];
		const snapshot = await getMakerLedgerSnapshotForAccount(
			captureTx(captured) as never,
			ACCOUNT_ID,
			"preview",
			{ since: "2026-10-01T00:00:00.000Z", mode: "paper" },
		);
		expect(snapshot.mode).toBe("paper");
		expect(snapshot.legs).toEqual([
			expect.objectContaining({
				condition_id: CID_A,
				shares: 50,
				notional_usd: 20,
				vwap: 0.4,
			}),
		]);
		const legs = captured.find((q) => q.sql.includes(LEGS));
		expect(legs?.sql).toContain(fillsMode("paper"));
		expect(legs?.sql).not.toContain("'live'");
		const openOrders = captured.find((q) =>
			q.sql.includes("COUNT(*)::int AS open_orders"),
		);
		expect(openOrders?.sql).not.toContain(fillsMode("live"));
		expect(
			captured.filter((q) => q.sql.includes(decisionsMode("paper"))),
		).toHaveLength(1);
		// No read keeps a live predicate; the shared condition-stats reads bind the mode.
		expect(
			captured.filter(
				(q) =>
					q.sql.includes(fillsMode("live")) ||
					q.sql.includes(decisionsMode("live")),
			),
		).toHaveLength(0);
		expect(captured.some((q) => q.params.includes("paper"))).toBe(true);
		expect(captured.some((q) => q.params.includes("live"))).toBe(false);
	});
});

describe("market-exposure-service live+realized P/L, closedAt, and makerStats", () => {
	it("computes live unrealized + realized P/L across leg, line, participant, and group when lifetimePnlUsdc is null", async () => {
		const fact: ComparisonEconomicFact = {
			mode: "live",
			conditionId: CID_A,
			tokenId: "101",
			heldShares: 10,
			currentValueUsdc: 6.35,
			remainingBasisUsdc: 4,
			unrealizedPnlUsdc: 2.35,
			realizedPnlUsdc: 1.15,
			lifetimePnlUsdc: null,
			inventoryCoverage: "complete",
			economicsCoverage: "partial",
		};
		const groups = await buildBoundedMarketExposureGroups({
			db: emptyExposureDb(),
			billingAccountId: ACCOUNT_ID,
			walletAddress: OUR_WALLET,
			mode: "live",
			livePositions: [position()],
			positionFacts: [fact],
		});

		const group = groups.groups[0];
		const line = group?.lines[0];
		const ourParticipant = line?.participants.find(
			(p) => p.side === "our_wallet",
		);

		expect(ourParticipant?.primary?.pnlUsdc).toBeNull();
		expect(ourParticipant?.primary?.unrealizedPnlUsdc).toBe(2.35);
		expect(ourParticipant?.primary?.realizedPnlUsdc).toBe(1.15);
		expect(ourParticipant?.net.pnlUsdc).toBe(3.5);
		expect(line?.pnlUsd).toBe(3.5);
		expect(line?.closedAt).toBeNull();
		expect(group?.pnlUsd).toBe(3.5);
		expect(group?.unrealizedPnlUsd).toBe(2.35);
		expect(group?.realizedPnlUsd).toBe(1.15);
		expect(group?.closedAt).toBeNull();
	});

	it("keeps leg.pnlUsdc null when realizedPnlUsdc is null (wallet-dashboard-snapshot parity) while exposing live unrealized on line/group", async () => {
		const fact: ComparisonEconomicFact = {
			mode: "live",
			conditionId: CID_A,
			tokenId: "101",
			heldShares: 10,
			currentValueUsdc: 6,
			remainingBasisUsdc: 4,
			unrealizedPnlUsdc: 2,
			realizedPnlUsdc: null,
			lifetimePnlUsdc: null,
			inventoryCoverage: "complete",
			economicsCoverage: "partial",
		};
		const groups = await buildBoundedMarketExposureGroups({
			db: emptyExposureDb(),
			billingAccountId: ACCOUNT_ID,
			walletAddress: OUR_WALLET,
			mode: "live",
			livePositions: [position()],
			positionFacts: [fact],
		});

		const group = groups.groups[0];
		const line = group?.lines[0];
		const ourParticipant = line?.participants.find(
			(p) => p.side === "our_wallet",
		);

		expect(ourParticipant?.primary?.pnlUsdc).toBeNull();
		expect(ourParticipant?.primary?.unrealizedPnlUsdc).toBe(2);
		expect(ourParticipant?.primary?.realizedPnlUsdc).toBeNull();
		expect(ourParticipant?.net.pnlUsdc).toBe(2);
		expect(line?.pnlUsd).toBe(2);
		expect(group?.pnlUsd).toBe(2);
		expect(group?.unrealizedPnlUsd).toBe(2);
		expect(group?.realizedPnlUsd).toBeNull();
	});

	it("withholds stale paper lifetimePnlUsdc when open position valuationUnavailable is true", async () => {
		const stalePaperFact: ComparisonEconomicFact = {
			mode: "paper",
			conditionId: CID_A,
			tokenId: "101",
			heldShares: 10,
			currentValueUsdc: null,
			remainingBasisUsdc: 4,
			unrealizedPnlUsdc: null,
			realizedPnlUsdc: null,
			lifetimePnlUsdc: 5,
			inventoryCoverage: "stale",
			economicsCoverage: "complete",
		};
		const groups = await buildBoundedMarketExposureGroups({
			db: emptyExposureDb(),
			billingAccountId: ACCOUNT_ID,
			walletAddress: OUR_WALLET,
			mode: "paper",
			livePositions: [
				position({ currentPrice: null, currentValue: null, pnlUsd: null }),
			],
			positionFacts: [stalePaperFact],
		});

		const group = groups.groups[0];
		const line = group?.lines[0];
		const ourParticipant = line?.participants.find(
			(p) => p.side === "our_wallet",
		);

		expect(ourParticipant?.primary?.pnlUsdc).toBeNull();
		expect(ourParticipant?.net.pnlUsdc).toBeNull();
		expect(line?.pnlUsd).toBeNull();
		expect(group?.pnlUsd).toBeNull();
	});

	it("never fabricates 0 P/L when mark, basis, or unrealized P/L is unavailable", async () => {
		const missingMarkFact: ComparisonEconomicFact = {
			mode: "live",
			conditionId: CID_A,
			tokenId: "101",
			heldShares: 10,
			currentValueUsdc: null,
			remainingBasisUsdc: 4,
			unrealizedPnlUsdc: null,
			realizedPnlUsdc: 1.25,
			lifetimePnlUsdc: null,
			inventoryCoverage: "stale",
			economicsCoverage: "partial",
		};
		const groups = await buildBoundedMarketExposureGroups({
			db: emptyExposureDb(),
			billingAccountId: ACCOUNT_ID,
			walletAddress: OUR_WALLET,
			mode: "live",
			livePositions: [
				position({ currentPrice: null, currentValue: null, pnlUsd: null }),
			],
			positionFacts: [missingMarkFact],
		});

		const group = groups.groups[0];
		const line = group?.lines[0];
		const ourParticipant = line?.participants.find(
			(p) => p.side === "our_wallet",
		);

		expect(ourParticipant?.primary?.pnlUsdc).toBeNull();
		expect(ourParticipant?.net.pnlUsdc).toBeNull();
		expect(line?.pnlUsd).toBeNull();
		expect(group?.pnlUsd).toBeNull();
		expect(group?.unrealizedPnlUsd).toBeNull();
		expect(group?.realizedPnlUsd).toBe(1.25);
	});

	it("populates closedAt on closed lines/groups and leaves it null when unavailable", async () => {
		const closedWithTs = position({
			conditionId: CID_A,
			asset: "101",
			positionId: `${CID_A}:101`,
			eventSlug: "closed-group",
			status: "closed",
			closedAt: "2026-10-02T15:30:00.000Z",
		});
		const closedOlder = position({
			conditionId: CID_B,
			asset: "201",
			positionId: `${CID_B}:201`,
			eventSlug: "closed-group",
			status: "closed",
			closedAt: "2026-10-01T12:00:00.000Z",
		});
		const CID_MISSING = `0x${"cc".repeat(32)}`;
		const closedMissingTs = position({
			conditionId: CID_MISSING,
			asset: "301",
			positionId: `${CID_MISSING}:301`,
			eventSlug: "closed-missing",
			status: "closed",
			closedAt: null,
		});

		const groups = await buildBoundedMarketExposureGroups({
			db: emptyExposureDb({
				[CID_A]: { tokenId: "101", eventSlug: "closed-group" },
				[CID_B]: { tokenId: "201", eventSlug: "closed-group" },
				[CID_MISSING]: { tokenId: "301", eventSlug: "closed-missing" },
			}),
			billingAccountId: ACCOUNT_ID,
			walletAddress: OUR_WALLET,
			mode: "live",
			livePositions: [],
			closedPositions: [closedOlder, closedWithTs, closedMissingTs],
			positionFacts: [
				{
					mode: "live",
					conditionId: CID_A,
					tokenId: "101",
					heldShares: 0,
					currentValueUsdc: 0,
					remainingBasisUsdc: 0,
					unrealizedPnlUsdc: null,
					realizedPnlUsdc: 2.5,
					lifetimePnlUsdc: 2.5,
					inventoryCoverage: "complete",
					economicsCoverage: "complete",
				},
				{
					mode: "live",
					conditionId: CID_B,
					tokenId: "201",
					heldShares: 0,
					currentValueUsdc: 0,
					remainingBasisUsdc: 0,
					unrealizedPnlUsdc: null,
					realizedPnlUsdc: null,
					lifetimePnlUsdc: -1.0,
					inventoryCoverage: "complete",
					economicsCoverage: "complete",
				},
			],
		});

		const closedGroup = groups.groups.find(
			(g) => g.groupKey === "event:closed-group",
		);
		expect(closedGroup?.closedAt).toBe("2026-10-02T15:30:00.000Z");
		expect(closedGroup?.unrealizedPnlUsd).toBeNull();
		// CID_B has realizedPnlUsdc: null, so group.realizedPnlUsd must preserve null.
		expect(closedGroup?.realizedPnlUsd).toBeNull();
		expect(closedGroup?.pnlUsd).toBe(1.5);

		const missingGroup = groups.groups.find(
			(g) => g.groupKey === "event:closed-missing",
		);
		expect(missingGroup?.closedAt).toBeNull();
		expect(missingGroup?.lines[0]?.closedAt).toBeNull();
	});

	it("closed legs read only complete lifetime P/L; a partial proof stays null (bug.5195)", async () => {
		const closed = position({
			status: "closed",
			closedAt: "2026-10-02T15:30:00.000Z",
		});
		const fact = (
			economicsCoverage: string,
			lifetimePnlUsdc: number | null,
		): ComparisonEconomicFact => ({
			mode: "live",
			conditionId: CID_A,
			tokenId: "101",
			heldShares: 0,
			currentValueUsdc: 0,
			remainingBasisUsdc: 4,
			unrealizedPnlUsdc: -4,
			realizedPnlUsdc: 1.5,
			lifetimePnlUsdc,
			inventoryCoverage: "complete",
			economicsCoverage,
		});
		const read = async (economicFact: ComparisonEconomicFact) =>
			(
				await buildBoundedMarketExposureGroups({
					db: emptyExposureDb({
						[CID_A]: { tokenId: "101", eventSlug: "match-a" },
					}),
					billingAccountId: ACCOUNT_ID,
					walletAddress: OUR_WALLET,
					mode: "live",
					livePositions: [],
					closedPositions: [closed],
					positionFacts: [economicFact],
				})
			).groups[0];
		// The old unrealized + realized fallback would have reported -2.5 here.
		const partial = await read(fact("partial", null));
		const partialOwn = partial?.lines[0]?.participants.find(
			(p) => p.side === "our_wallet",
		);
		expect(partialOwn?.net.pnlUsdc).toBeNull();
		expect(partial?.lines[0]?.pnlUsd).toBeNull();
		expect(partial?.pnlUsd).toBeNull();
		const complete = await read(fact("complete", -7.588889));
		expect(
			complete?.lines[0]?.participants.find((p) => p.side === "our_wallet")?.net
				.pnlUsdc,
		).toBe(-7.59);
		expect(complete?.pnlUsd).toBe(-7.59);
	});

	it("attachMakerConditionStatsToMarketGroups attaches makerStats per line and rolls up fillsCount & openOrdersCount", async () => {
		const CID_COPY = `0x${"dd".repeat(32)}`;
		const groups = await buildBoundedMarketExposureGroups({
			db: emptyExposureDb({
				[CID_A]: { tokenId: "101", eventSlug: "same-event" },
				[CID_B]: { tokenId: "201", eventSlug: "same-event" },
				[CID_COPY]: { tokenId: "401", eventSlug: "copy-only-event" },
			}),
			billingAccountId: ACCOUNT_ID,
			walletAddress: OUR_WALLET,
			mode: "live",
			livePositions: [
				position({ conditionId: CID_A, eventSlug: "same-event" }),
				position({
					conditionId: CID_B,
					asset: "201",
					positionId: `${CID_B}:201`,
					eventSlug: "same-event",
				}),
				position({
					conditionId: CID_COPY,
					asset: "401",
					positionId: `${CID_COPY}:401`,
					eventSlug: "copy-only-event",
				}),
			],
		});

		const statsMap = new Map<string, WalletExecutionMakerConditionStats>([
			[
				CID_A,
				{
					conditionId: CID_A,
					fillsCount: 5,
					buyFillsCount: 4,
					sellFillsCount: 1,
					openOrdersCount: 2,
					restingQuotes: [],
					plannedQuotes: [],
					latestDecisionAt: "2026-10-01T12:00:00.000Z",
					latestDecisionOutcome: "placed",
					latestPlanStatus: "ready",
					waitingReason: "quoted",
					waitingDetail: null,
				},
			],
			[
				CID_B,
				{
					conditionId: CID_B,
					fillsCount: 3,
					buyFillsCount: 3,
					sellFillsCount: 0,
					openOrdersCount: 1,
					restingQuotes: [],
					plannedQuotes: [],
					latestDecisionAt: "2026-10-01T12:01:00.000Z",
					latestDecisionOutcome: "skipped",
					latestPlanStatus: "no_action",
					waitingReason: "wide_spread",
					waitingDetail: null,
				},
			],
		]);

		const attached = attachMakerConditionStatsToMarketGroups(
			groups.groups,
			statsMap,
		);
		const makerGroup = attached.find((g) => g.groupKey === "event:same-event");
		expect(makerGroup?.fillsCount).toBe(8);
		expect(makerGroup?.openOrdersCount).toBe(3);
		expect(
			makerGroup?.lines.find((l) => l.conditionId === CID_A)?.makerStats
				?.fillsCount,
		).toBe(5);

		const copyGroup = attached.find(
			(g) => g.groupKey === "event:copy-only-event",
		);
		expect(copyGroup?.fillsCount).toBeNull();
		expect(copyGroup?.openOrdersCount).toBeNull();
		expect(copyGroup?.lines[0]?.makerStats).toBeNull();
	});
});

describe("tenant-wallet-dashboard-service makerStats savepoint", () => {
	it("emits warning and leaves makerStats undefined when maker-condition-stats savepoint fails", async () => {
		const fakeDb = {
			execute: async (query: SQL) => {
				const { sql } = compileSql(query);
				if (sql.includes("clock_timestamp")) {
					return [{ captured_at: new Date("2026-10-01T12:00:00.000Z") }];
				}
				if (sql.includes("FROM poly_wallet_connections")) {
					return [
						{
							address: OUR_WALLET,
							connection_kind: "privy_live",
							trading_approvals_ready_at: new Date("2026-09-01T00:00:00.000Z"),
							auto_wrap_consent_at: null,
							auto_wrap_revoked_at: null,
							auto_wrap_floor_usdce_6dp: null,
						},
					];
				}
				if (sql.includes("poly_algorithm_observations")) {
					throw new Error("simulated savepoint failure");
				}
				return [];
			},
			transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeDb),
		};

		const dashboard = await readTenantWalletDashboardIn(fakeDb as never, {
			billingAccountId: ACCOUNT_ID,
			interval: "1W",
			adapterConfigured: true,
			readBalance: async () => ({
				kind: "missing",
				address: OUR_WALLET as `0x${string}`,
				connectionKind: "privy_live",
			}),
		});

		expect(dashboard.execution.maker_condition_stats).toBeUndefined();
		expect(
			dashboard.warnings.some(
				(w) => w.code === "maker_condition_stats_unavailable",
			),
		).toBe(true);
	});

	it("populates execution.maker_condition_stats from slate + market_groups when makerStats savepoint succeeds", async () => {
		const fakeDb = {
			execute: async (query: SQL) => {
				const { sql } = compileSql(query);
				if (sql.includes("clock_timestamp")) {
					return [{ captured_at: new Date("2026-10-01T12:00:00.000Z") }];
				}
				if (sql.includes("FROM poly_wallet_connections")) {
					return [
						{
							address: OUR_WALLET,
							connection_kind: "privy_live",
							trading_approvals_ready_at: new Date("2026-09-01T00:00:00.000Z"),
							auto_wrap_consent_at: null,
							auto_wrap_revoked_at: null,
							auto_wrap_floor_usdce_6dp: null,
						},
					];
				}
				if (sql.includes("poly_algorithm_observations")) {
					return [{ slate: { items: [{ conditionId: CID_A }] } }];
				}
				if (sql.includes("FROM fill_counts fc")) {
					return [
						{
							condition_id: CID_A,
							buy_fills_count: 2,
							sell_fills_count: 1,
							open_orders_count: 2,
							resting_quotes: [],
						},
					];
				}
				if (
					sql.includes("recent_maker_decisions AS MATERIALIZED") &&
					sql.includes("poly_copy_trade_decisions")
				) {
					return [
						{
							condition_id: CID_A,
							outcome: "placed",
							reason: "quoted",
							decided_at: "2026-10-01T12:00:00.000Z",
							plan_status: "ready",
							plan_detail: null,
							plan_quotes: [],
						},
					];
				}
				return [];
			},
			transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeDb),
		};

		const dashboard = await readTenantWalletDashboardIn(fakeDb as never, {
			billingAccountId: ACCOUNT_ID,
			interval: "1W",
			adapterConfigured: true,
			readBalance: async () => ({
				kind: "missing",
				address: OUR_WALLET as `0x${string}`,
				connectionKind: "privy_live",
			}),
		});

		expect(dashboard.execution.maker_condition_stats).toHaveLength(1);
		expect(dashboard.execution.maker_condition_stats?.[0]).toMatchObject({
			conditionId: CID_A,
			fillsCount: 3,
			buyFillsCount: 2,
			sellFillsCount: 1,
			openOrdersCount: 2,
			waitingReason: "quoted",
		});
		expect(
			dashboard.warnings.some(
				(w) => w.code === "maker_condition_stats_unavailable",
			),
		).toBe(false);
	});

	it("parses snake_case quotes and drops null or empty-string limitPrice instead of coercing to 0", async () => {
		const fakeDb = {
			execute: async (query: SQL) => {
				const { sql } = compileSql(query);
				if (sql.includes("FROM fill_counts fc")) {
					return [
						{
							condition_id: CID_A,
							buy_fills_count: 1,
							sell_fills_count: 0,
							open_orders_count: 1,
							resting_quotes: [],
						},
					];
				}
				return [
					{
						condition_id: CID_A,
						outcome: "placed",
						reason: "quoted",
						decided_at: "2026-10-01T12:00:00.000Z",
						plan_status: "ready",
						plan_detail: null,
						plan_quotes: [
							{
								token_id: "tok-valid",
								outcome: "YES",
								side: "buy",
								limit_price: 0.44,
								shares: 5,
								open_orders_count: 2,
							},
							{
								token_id: "tok-null-price",
								outcome: "NO",
								side: "BUY",
								limit_price: null,
								shares: 5,
							},
							{
								token_id: "tok-empty-price",
								outcome: "NO",
								side: "BUY",
								limit_price: "",
								shares: 5,
							},
						],
					},
				];
			},
		};

		const stats = await readMakerConditionStats({
			db: fakeDb,
			billingAccountId: ACCOUNT_ID,
			mode: "live",
			conditionIds: [CID_A],
		});
		const entry = stats.get(CID_A);
		expect(entry?.plannedQuotes).toEqual([
			{
				tokenId: "tok-valid",
				outcome: "YES",
				side: "BUY",
				limitPrice: 0.44,
				shares: 5,
				openOrdersCount: 2,
			},
		]);
	});
});

describe("bug.5209 resting-first stats input", () => {
	const CID_RESTING = `0x${"cc".repeat(32)}`;

	it("keeps a resting-order condition when 230 held/slate ids exceed the 224 cap", () => {
		const slate = Array.from(
			{ length: 24 },
			(_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}`,
		);
		const held = Array.from(
			{ length: 206 },
			(_, i) => `0x${(i + 1000).toString(16).padStart(64, "0")}`,
		);
		const ids = selectMakerStatsConditionIds({
			restingConditionIds: [CID_RESTING.toUpperCase()],
			slateConditionIds: slate,
			marketGroupConditionIds: held,
		});
		expect(ids).toHaveLength(MAKER_CONDITION_STATS_MAX_CONDITIONS);
		expect(ids[0]).toBe(CID_RESTING);
		// Without the resting-first order the same condition would fall off the cap.
		expect(
			normalizeMakerConditionIds([...slate, ...held, CID_RESTING]),
		).not.toContain(CID_RESTING);
	});

	it("reads resting conditions account-wide with the ledger's three resting predicates and no LIMIT", async () => {
		const captured: Array<{ sql: string; params: unknown[] }> = [];
		const ids = await readMakerRestingConditionIds(
			{
				execute: async (query: SQL) => {
					captured.push(compileSql(query));
					return [
						{ condition_id: CID_RESTING.toUpperCase() },
						{ condition_id: CID_A },
						{ condition_id: null },
					];
				},
			},
			ACCOUNT_ID,
			"paper",
		);
		expect(ids).toEqual([CID_RESTING, CID_A]);
		const query = captured[0];
		expect(query?.sql).toContain("poly_copy_trade_fills");
		expect(query?.sql).toContain("position_lifecycle");
		expect(query?.sql).toContain("interval '5 minutes'");
		expect(query?.sql).not.toContain("LIMIT");
		expect(query?.params).toEqual(
			expect.arrayContaining([ACCOUNT_ID, "paper", MAKER_ALGORITHM_ID]),
		);
	});

	it("dashboard stats input carries an orders-only condition with its stored event_slug", async () => {
		const statsInputs: unknown[][] = [];
		const fakeDb = {
			execute: async (query: SQL) => {
				const { sql, params } = compileSql(query);
				if (sql.includes("clock_timestamp")) {
					return [{ captured_at: new Date("2026-10-01T12:00:00.000Z") }];
				}
				if (sql.includes("FROM poly_wallet_connections")) {
					return [
						{
							address: OUR_WALLET,
							connection_kind: "privy_live",
							trading_approvals_ready_at: new Date("2026-09-01T00:00:00.000Z"),
							auto_wrap_consent_at: null,
							auto_wrap_revoked_at: null,
							auto_wrap_floor_usdce_6dp: null,
						},
					];
				}
				if (sql.includes("poly_algorithm_observations")) {
					return [{ slate: { items: [{ conditionId: CID_A }] } }];
				}
				if (sql.includes("SELECT DISTINCT lower(COALESCE(")) {
					return [{ condition_id: CID_RESTING }];
				}
				if (sql.includes("FROM fill_counts fc")) {
					statsInputs.push(params);
					return [
						{
							condition_id: CID_RESTING,
							buy_fills_count: 0,
							sell_fills_count: 0,
							open_orders_count: 2,
							resting_quotes: [],
							event_slug: "cbb-iowast-msrst",
							market_title: "Iowa State vs Missouri State",
						},
					];
				}
				return [];
			},
			transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeDb),
		};

		const dashboard = await readTenantWalletDashboardIn(fakeDb as never, {
			billingAccountId: ACCOUNT_ID,
			interval: "1W",
			adapterConfigured: true,
			readBalance: async () => ({
				kind: "missing",
				address: OUR_WALLET as `0x${string}`,
				connectionKind: "privy_live",
			}),
		});

		expect(statsInputs[0]).toEqual(
			expect.arrayContaining([CID_RESTING, CID_A]),
		);
		const stats = dashboard.execution.maker_condition_stats ?? [];
		expect(stats[0]).toMatchObject({
			conditionId: CID_RESTING,
			openOrdersCount: 2,
			eventSlug: "cbb-iowast-msrst",
			marketTitle: "Iowa State vs Missouri State",
		});
		expect(
			WalletExecutionMakerConditionStatsSchema.parse(stats[0]),
		).toBeTruthy();
	});
});

describe("bug.5209 market-group truncation flag", () => {
	it("groupsTruncated is set only when the 200-group cap drops groups", async () => {
		const positions = (count: number) =>
			Array.from({ length: count }, (_, i) => {
				const cid = `0x${(i + 1).toString(16).padStart(64, "0")}`;
				return position({
					positionId: `${cid}:101`,
					conditionId: cid,
					eventSlug: `event-${i + 1}`,
				});
			});
		const read = (count: number) =>
			buildBoundedMarketExposureGroups({
				db: emptyExposureDb(),
				billingAccountId: ACCOUNT_ID,
				walletAddress: OUR_WALLET,
				mode: "live",
				livePositions: positions(count),
			});
		const under = await read(3);
		expect(under.groups).toHaveLength(3);
		expect(under.groupsTruncated).toBe(false);
		const over = await read(201);
		expect(over.groups).toHaveLength(200);
		expect(over.groupsTruncated).toBe(true);
	});
});
