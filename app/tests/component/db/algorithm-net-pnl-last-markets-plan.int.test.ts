// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Plan proof for the `last_markets` statement at production row counts (task.1791071206).
 *
 * Why this file: no raw SQL runs on any production database, so this is EXTRA evidence on a
 * seeded table; the production-size gate itself is a human gate on the work item. Counts come from the existing account read of the production maker
 * account (route `algorithm-net-pnl`, 2026-12-21): 7 d window = 233 settled markets, 1,127
 * settled fills, 28,125 placed order rows (~120 rows per market). Scaled to the 30 d
 * lookback: ~1,000 markets and 120,000 fill-table rows for the one account, plus 15,000
 * unrelated outcome rows (the fixture size of the existing plan test).
 * Invariants proven (EXPLAIN (ANALYZE, BUFFERS), APP role, RLS on):
 *   - No Seq Scan on `poly_copy_trade_fills` or `poly_market_outcomes` for `last_markets` 20
 *     and 100 over a 3 d search window (with `enable_seqscan = off`, a Seq Scan appears only
 *     when no index path exists, as in the main plan test, bug.5241).
 *   - The resolution-window index serves the candidate/outcome reads.
 *   - The rank limit binds: a top-level Limit node returns exactly N rows for N = 20, at most
 *     N for N = 100 (about 99 markets resolve in the 3 d window).
 *   - Execution time is under half the 5 s statement timeout (logged for the record).
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import { polyCopyTradeFills } from "@cogni/poly-db-schema/copy-trade";
import { polyMarketOutcomes } from "@cogni/poly-db-schema/trader-activity";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, like, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { algorithmNetPnlSelect } from "@/features/wallet-analysis/server/algorithm-net-pnl-read";
import { billingAccounts, users } from "@/shared/db/schema";

const MAKER = "poly.market-maker.two-sided";
const NOW = Date.now();
const DAY = 86_400_000;
const OWNER = randomUUID();
const ACCOUNT = randomUUID();
const TARGET = randomUUID();
const tag = randomUUID().replaceAll("-", "").slice(0, 12);
const MARKETS = 1_000;
const ROWS_PER_MARKET = 120;
const FILLED_PER_MARKET = 5;
const WINDOW_END = new Date(NOW).toISOString();
const WINDOW_START = new Date(NOW - 3 * DAY).toISOString();
const LOOKBACK = new Date(NOW - 33 * DAY).toISOString();
const fillPrefix = `lm-plan-${tag}-`;
const outcomePrefix = `lm-plan-out-${tag}-`;

type PlanNode = {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Index Cond"?: string;
	"Actual Rows": number;
	"Actual Loops": number;
	Plans?: PlanNode[];
};

async function explain(lastMarkets: number | undefined) {
	const compiled = new PgDialect().sqlToQuery(
		algorithmNetPnlSelect({
			accountId: ACCOUNT,
			algorithmId: MAKER,
			windowStart: WINDOW_START,
			windowEnd: WINDOW_END,
			lookbackStart: LOOKBACK,
			lastMarkets,
		}),
	);
	const out = await getAppDb().$client.begin(async (tx) => {
		await tx`SELECT set_config('app.current_user_id', ${OWNER}, true)`;
		await tx`SET LOCAL enable_seqscan = off`;
		await tx`SET LOCAL statement_timeout = 5000`;
		return tx.unsafe(
			`EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${compiled.sql}`,
			compiled.params as never[],
		);
	});
	const doc = (
		out[0] as unknown as {
			"QUERY PLAN": Array<{ Plan: PlanNode; "Execution Time": number }>;
		}
	)["QUERY PLAN"][0];
	const walk = (n: PlanNode): PlanNode[] => [
		n,
		...(n.Plans ?? []).flatMap(walk),
	];
	return { nodes: walk(doc.Plan), root: doc.Plan, ms: doc["Execution Time"] };
}

describe("algorithm-net-pnl last_markets plan at production row counts", () => {
	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values({
			id: OWNER,
			name: `lm-plan-${OWNER}`,
			walletAddress: `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`,
		});
		await seed
			.insert(billingAccounts)
			.values({ id: ACCOUNT, ownerUserId: OWNER, balanceCredits: 0n });
		// Market m (1..1000) spreads over the last 30 d; its rows are the first ROWS_PER_MARKET
		// seconds after the entry. The first FILLED_PER_MARKET rows are fills, the rest requotes.
		await seed.execute(sql`
			INSERT INTO poly_copy_trade_fills (billing_account_id, created_by_user_id, target_id, fill_id, market_id, observed_at, client_order_id, order_id, status, mode, algorithm_id, algorithm_version_id, config_hash, input_snapshot_id, assignment_id, correlation_id, price, shares, attributes)
			SELECT ${ACCOUNT}::uuid, ${OWNER}, ${TARGET}::uuid, ${fillPrefix} || m || '-' || k, 'prediction-market:polymarket:' || ${fillPrefix} || m,
				${new Date(NOW).toISOString()}::timestamptz - (interval '30 days' * (${sql.raw(String(MARKETS))} - m) / ${sql.raw(String(MARKETS))}) - interval '4 hours' + (k * interval '1 second'),
				${fillPrefix} || 'c' || m || '-' || k, ${fillPrefix} || 'o' || m || '-' || k,
				CASE WHEN k <= ${sql.raw(String(FILLED_PER_MARKET))} THEN 'filled' ELSE 'canceled' END, 'live', ${MAKER},
				'sha256:' || md5(${tag} || 'v') || md5(${tag} || 'V'), 'sha256:' || md5(${tag} || 'c') || md5(${tag} || 'C'), 'sha256:' || md5(${tag} || 'i') || md5(${tag} || 'I'), ${`lm-assignment-${tag}`}, ${fillPrefix} || 'r' || m || '-' || k,
				0.5, CASE WHEN k <= ${sql.raw(String(FILLED_PER_MARKET))} THEN 2 ELSE NULL END,
				jsonb_build_object('condition_id', ${fillPrefix} || m, 'token_id', ${fillPrefix} || 't' || m, 'side', 'BUY', 'placement', 'limit', 'post_only', true)
			FROM generate_series(1, ${sql.raw(String(MARKETS))}) m CROSS JOIN generate_series(1, ${sql.raw(String(ROWS_PER_MARKET))}) k
		`);
		// Both tokens of each market resolve 3 h before NOW at most; the entry is 4 h earlier.
		await seed.execute(sql`
			INSERT INTO poly_market_outcomes (condition_id, token_id, outcome, resolved_at)
			SELECT ${fillPrefix} || m, ${fillPrefix} || 't' || m, CASE WHEN m % 2 = 1 THEN 'winner' ELSE 'loser' END,
				${new Date(NOW).toISOString()}::timestamptz - (interval '30 days' * (${sql.raw(String(MARKETS))} - m) / ${sql.raw(String(MARKETS))}) - interval '1 hour'
			FROM generate_series(1, ${sql.raw(String(MARKETS))}) m
			UNION ALL
			SELECT ${fillPrefix} || m, ${fillPrefix} || 'x' || m, CASE WHEN m % 2 = 1 THEN 'loser' ELSE 'winner' END,
				${new Date(NOW).toISOString()}::timestamptz - (interval '30 days' * (${sql.raw(String(MARKETS))} - m) / ${sql.raw(String(MARKETS))}) - interval '1 hour'
			FROM generate_series(1, ${sql.raw(String(MARKETS))}) m
		`);
		await seed.execute(sql`
			INSERT INTO poly_market_outcomes (condition_id, token_id, outcome, resolved_at)
			SELECT ${outcomePrefix} || n, 'plan-token', 'winner', ${new Date(NOW - 90 * DAY).toISOString()}::timestamptz
			FROM generate_series(1, 15000) n
		`);
		// Other accounts' outcomes inside the window (no fills of this account): the whole-window
		// candidate scan has to walk them.
		await seed.execute(sql`
			INSERT INTO poly_market_outcomes (condition_id, token_id, outcome, resolved_at)
			SELECT ${outcomePrefix} || 'window-' || n, 'plan-token', 'winner', ${new Date(NOW - 1 * DAY).toISOString()}::timestamptz
			FROM generate_series(1, 300) n
		`);
		await getAppDb().execute(sql`ANALYZE poly_market_outcomes`);
		await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);
	}, 240_000);

	afterAll(async () => {
		const seed = getSeedDb();
		await seed
			.delete(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.billingAccountId, ACCOUNT));
		await seed
			.delete(polyMarketOutcomes)
			.where(like(polyMarketOutcomes.conditionId, `lm-plan-%${tag}%`));
		await seed.delete(billingAccounts).where(eq(billingAccounts.id, ACCOUNT));
		await seed.delete(users).where(eq(users.id, OWNER));
	}, 120_000);

	it("seeds production-scale counts", async () => {
		const seed = getSeedDb();
		const rows = (await seed.execute(
			sql`SELECT count(*)::int AS n FROM poly_copy_trade_fills WHERE billing_account_id = ${ACCOUNT}`,
		)) as unknown as Array<{ n: number }>;
		expect(rows[0]?.n).toBe(MARKETS * ROWS_PER_MARKET);
	});

	for (const n of [20, 100, undefined] as const) {
		it(`plans last_markets=${n ?? "off"} on indexes with no Seq Scan on fills or outcomes, under half the timeout`, async () => {
			const { nodes, root, ms } = await explain(n);
			const seq = nodes.filter(
				(node) =>
					node["Node Type"] === "Seq Scan" &&
					(node["Relation Name"] === "poly_copy_trade_fills" ||
						node["Relation Name"] === "poly_market_outcomes"),
			);
			expect(seq).toHaveLength(0);
			expect(root["Actual Rows"]).toBe(1);
			const indexes = [
				...new Set(nodes.map((node) => node["Index Name"]).filter(Boolean)),
			];
			expect(indexes).toContain("poly_market_outcomes_pnl_resolution_idx");
			console.info(
				JSON.stringify({
					probe: "last_markets_plan",
					lastMarkets: n ?? null,
					executionMs: ms,
					indexes,
				}),
			);
			if (n !== undefined) {
				// The settled-cohort rank limit: one top-level Limit (one loop) that returns N rows.
				const limits = nodes.filter(
					(node) =>
						node["Node Type"] === "Limit" &&
						node["Actual Loops"] === 1 &&
						node["Actual Rows"] > 1,
				);
				expect(limits.length).toBeGreaterThan(0);
				const rows = Math.max(...limits.map((node) => node["Actual Rows"]));
				if (n === 20) expect(rows).toBe(20);
				else {
					expect(rows).toBeGreaterThan(50);
					expect(rows).toBeLessThanOrEqual(n);
				}
			}
			expect(ms).toBeLessThan(2_500);
		}, 60_000);
	}
});
