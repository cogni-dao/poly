// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for the `last_markets` mode of `poly.account.algorithm-net-pnl.v1`
 * (task.1791071206 slice B).
 *
 * Invariants proven (hand-computed below):
 *   - The N most recent settled markets of the search window count; every sum (fills, cost,
 *     settlement, net) is over those N only.
 *   - A market resolved exactly at `window_end` is outside the half-open window.
 *   - Without `last_markets` the response is the whole window and carries neither the echo
 *     nor `oldest_resolved_at`.
 *   - `last_markets` with `mode` or with a window over 3 days is refused as invalid input.
 *   - Ties on `resolved_at` break by condition id; a market at `window_start` counts.
 *   - `cand` and `coverage` stay whole-window: an old-history market outside the top N makes
 *     the last-N read `lookback_complete = false` without being counted or truncated.
 *   - The `node-ai` reader keys its cache on N: two Ns on one window are two aggregates.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import { polyCopyTradeFills } from "@cogni/poly-db-schema/copy-trade";
import { polyMarketOutcomes } from "@cogni/poly-db-schema/trader-activity";
import { polyAccountReadAlgorithmNetPnlOperation } from "@cogni/poly-node-contracts";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { createNodeAiAlgorithmNetPnlReader } from "@/bootstrap/algorithm-net-pnl-node-ai-reader";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import {
	algorithmNetPnlAccountReadHandler,
	executeAccountRead,
} from "@/features/capability-plane";
import { billingAccounts, users } from "@/shared/db/schema";

const MAKER = "poly.market-maker.two-sided";
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TARGET = randomUUID();
const tag = randomUUID().replaceAll("-", "").slice(0, 12);
const condition = (n: number) => `0x${tag}${String(n).padStart(52, "0")}`;
const token = (n: number) => `${n}1${tag.replace(/\D/g, "1")}`;
const hash = () => `sha256:${randomUUID().replaceAll("-", "").repeat(2)}`;
const WINDOW_START = new Date(NOW - 3 * DAY).toISOString();
const WINDOW_END = new Date(NOW).toISOString();

type Scenario = { account: string; owner: string };
// MAIN: markets 1..8 resolve n hours before NOW; odd n: the held token wins, even n: it loses.
//   Market 9 resolves exactly at `window_end` and is outside the half-open window.
// TIES: markets 31..34 win at 1..4 h; 35 (win) and 36 (loss) resolve at the SAME instant, 5 h.
//   Market 38 resolves exactly at `window_start` (inside) and wins.
// OLD: markets 41..46 win at 1..6 h; market 47 resolves 20 h ago, outside the top 5, and has a
//   fill older than the 30 d lookback.
const MAIN: Scenario = { account: randomUUID(), owner: randomUUID() };
const TIES: Scenario = { account: randomUUID(), owner: randomUUID() };
const OLD: Scenario = { account: randomUUID(), owner: randomUUID() };
const SCENARIOS = [MAIN, TIES, OLD];

type Market = {
	n: number;
	sc: Scenario;
	/** Resolution time as an offset from NOW (ms, positive = past). */
	resolvedAgoMs: number;
	heldWins: boolean;
	observedAgoMs?: number;
	extraRecentFill?: boolean;
};
const markets: Market[] = [
	...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
		n,
		sc: MAIN,
		resolvedAgoMs: n * HOUR,
		heldWins: n % 2 === 1,
	})),
	{ n: 9, sc: MAIN, resolvedAgoMs: 0, heldWins: true },
	{ n: 31, sc: TIES, resolvedAgoMs: 1 * HOUR, heldWins: true },
	{ n: 32, sc: TIES, resolvedAgoMs: 2 * HOUR, heldWins: true },
	{ n: 33, sc: TIES, resolvedAgoMs: 3 * HOUR, heldWins: true },
	{ n: 34, sc: TIES, resolvedAgoMs: 4 * HOUR, heldWins: true },
	// 36 is inserted BEFORE 35 so heap order alone would pick the loss; only the condition-id
	// tie-break gives market 35 (a win) the fifth slot.
	{ n: 36, sc: TIES, resolvedAgoMs: 5 * HOUR, heldWins: false },
	{ n: 35, sc: TIES, resolvedAgoMs: 5 * HOUR, heldWins: true },
	{ n: 38, sc: TIES, resolvedAgoMs: 3 * DAY, heldWins: true },
	...[41, 42, 43, 44, 45, 46].map((n) => ({
		n,
		sc: OLD,
		resolvedAgoMs: (n - 40) * HOUR,
		heldWins: true,
	})),
	{
		n: 47,
		sc: OLD,
		resolvedAgoMs: 20 * HOUR,
		heldWins: true,
		observedAgoMs: 40 * DAY,
		// A second, recent fill puts the market in the read cohort; the old one beyond the
		// lookback makes it truncated whenever it is counted.
		extraRecentFill: true,
	},
];

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

async function read(sc: Scenario, extra: Record<string, unknown> = {}) {
	return executeAccountRead({
		db: getAppDb(),
		ctx: {
			log,
			reqId: randomUUID(),
			traceId: randomUUID(),
			routeId: "test.algorithm_net_pnl.last_markets",
			clock: { now: () => new Date().toISOString() },
		},
		operation: polyAccountReadAlgorithmNetPnlOperation,
		principalId: sc.owner,
		rawInput: {
			billing_account_id: sc.account,
			algorithm_id: MAKER,
			window_start: WINDOW_START,
			window_end: WINDOW_END,
			...extra,
		},
		eventName: "feature.poly_account.algorithm_net_pnl.complete",
		handler: algorithmNetPnlAccountReadHandler,
	});
}

async function ok(sc: Scenario, extra: Record<string, unknown> = {}) {
	const r = await read(sc, extra);
	if (r.status !== "ok") throw new Error(`read ${r.status}`);
	return r.data;
}

describe("poly.account.algorithm-net-pnl.v1 last_markets", () => {
	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values(
			SCENARIOS.map((sc) => ({
				id: sc.owner,
				name: `last-markets-${sc.owner}`,
				walletAddress: `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`,
			})),
		);
		await seed.insert(billingAccounts).values(
			SCENARIOS.map((sc) => ({
				id: sc.account,
				ownerUserId: sc.owner,
				balanceCredits: 0n,
			})),
		);
		// One maker BUY of 2 shares at 0.50 per market (cost 1.00): win = +1.00, loss = -1.00.
		await seed.insert(polyCopyTradeFills).values(
			markets.map((m) => ({
				billingAccountId: m.sc.account,
				createdByUserId: m.sc.owner,
				targetId: TARGET,
				fillId: `last-markets:${tag}:${m.n}`,
				marketId: `prediction-market:polymarket:${condition(m.n)}`,
				observedAt: new Date(NOW - (m.observedAgoMs ?? 2 * DAY)),
				clientOrderId: `last-markets-${tag}-${m.n}`,
				orderId: `last-markets-order-${tag}-${m.n}`,
				status: "filled",
				mode: "live" as const,
				algorithmId: MAKER,
				algorithmVersionId: hash(),
				configHash: hash(),
				inputSnapshotId: hash(),
				assignmentId: `last-markets-assignment-${tag}`,
				correlationId: `last-markets-correlation-${tag}-${m.n}`,
				price: "0.50",
				shares: "2",
				feesUsdc: null,
				attributes: {
					condition_id: condition(m.n),
					token_id: token(m.n),
					side: "BUY",
					placement: "limit",
					post_only: true,
				},
			})),
		);
		const extra = markets.filter((m) => m.extraRecentFill);
		await seed.insert(polyCopyTradeFills).values(
			extra.map((m) => ({
				billingAccountId: m.sc.account,
				createdByUserId: m.sc.owner,
				targetId: TARGET,
				fillId: `last-markets:${tag}:${m.n}:recent`,
				marketId: `prediction-market:polymarket:${condition(m.n)}`,
				observedAt: new Date(NOW - 2 * DAY),
				clientOrderId: `last-markets-${tag}-${m.n}-recent`,
				orderId: `last-markets-order-${tag}-${m.n}-recent`,
				status: "filled",
				mode: "live" as const,
				algorithmId: MAKER,
				algorithmVersionId: hash(),
				configHash: hash(),
				inputSnapshotId: hash(),
				assignmentId: `last-markets-assignment-${tag}`,
				correlationId: `last-markets-correlation-${tag}-${m.n}-recent`,
				price: "0.50",
				shares: "2",
				feesUsdc: null,
				attributes: {
					condition_id: condition(m.n),
					token_id: token(m.n),
					side: "BUY",
					placement: "limit",
					post_only: true,
				},
			})),
		);
		// Both tokens carry a terminal row; a market with no winner row reads as an outcome conflict.
		await seed.insert(polyMarketOutcomes).values(
			markets.flatMap((m) => {
				const resolvedAt = new Date(NOW - m.resolvedAgoMs);
				return [
					{
						conditionId: condition(m.n),
						tokenId: token(m.n),
						outcome: m.heldWins ? ("winner" as const) : ("loser" as const),
						payout: null,
						resolvedAt,
					},
					{
						conditionId: condition(m.n),
						tokenId: `${token(m.n)}9`,
						outcome: m.heldWins ? ("loser" as const) : ("winner" as const),
						payout: null,
						resolvedAt,
					},
				];
			}),
		);
	});

	afterAll(async () => {
		const seed = getSeedDb();
		const accounts = SCENARIOS.map((sc) => sc.account);
		await deleteAccountGrants(seed, accounts);
		await seed
			.delete(polyCopyTradeFills)
			.where(inArray(polyCopyTradeFills.billingAccountId, accounts));
		await seed.delete(polyMarketOutcomes).where(
			inArray(
				polyMarketOutcomes.conditionId,
				markets.map((m) => condition(m.n)),
			),
		);
		await seed
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, accounts));
		await seed.delete(users).where(
			inArray(
				users.id,
				SCENARIOS.map((sc) => sc.owner),
			),
		);
	});

	it("counts the whole window without last_markets: 8 markets, net 0, no echo", async () => {
		const data = await ok(MAIN);
		expect(data.settled).toMatchObject({
			markets: 8,
			fills: 8,
			net_pnl_usdc: 0,
			lookback_complete: true,
		});
		expect(data).not.toHaveProperty("last_markets");
		expect(data.settled).not.toHaveProperty("oldest_resolved_at");
	});

	it("keeps the 5 most recent markets and sums over those only", async () => {
		const data = await ok(MAIN, { last_markets: 5 });
		// Markets 1..5: wins at 1,3,5 (+3), losses at 2,4 (-2): net +1; cost 5.00; settlement 6.00.
		expect(data.last_markets).toBe(5);
		expect(data.settled).toMatchObject({
			markets: 5,
			fills: 5,
			buy_cost_usdc: 5,
			settlement_usdc: 6,
			net_pnl_usdc: 1,
			lookback_complete: true,
			oldest_resolved_at: new Date(NOW - 5 * HOUR).toISOString(),
		});
	});

	it("returns the whole cohort when N exceeds the markets, and two Ns differ", async () => {
		const wide = await ok(MAIN, { last_markets: 100 });
		const six = await ok(MAIN, { last_markets: 6 });
		expect(wide.settled).toMatchObject({ markets: 8, net_pnl_usdc: 0 });
		// Markets 1..6: wins 1,3,5 (+3), losses 2,4,6 (-3): net 0, 6 fills, cost 6.
		expect(six.settled).toMatchObject({
			markets: 6,
			fills: 6,
			buy_cost_usdc: 6,
			net_pnl_usdc: 0,
		});
		// Markets 1..7 differ from 1..6 in net (+1) and market count.
		const seven = await ok(MAIN, { last_markets: 7 });
		expect(seven.settled).toMatchObject({ markets: 7, net_pnl_usdc: 1 });
	});

	it("excludes a market resolved exactly at window_end", async () => {
		const data = await ok(MAIN, { last_markets: 100 });
		expect(data.settled.markets).toBe(8);
	});

	it("includes a market resolved exactly at window_start", async () => {
		const data = await ok(TIES, { last_markets: 100 });
		// 31..34 +4, 35 +1, 36 -1, 38 +1 = +5 over 7 markets.
		expect(data.settled).toMatchObject({ markets: 7, net_pnl_usdc: 5 });
		expect(data.settled.oldest_resolved_at).toBe(WINDOW_START);
	});

	it("breaks a resolved_at tie by condition id at the cut", async () => {
		const data = await ok(TIES, { last_markets: 5 });
		// 31..34 and the tied pair 35/36 at 5 h: the 5th slot goes to market 35 (lower condition id,
		// a win), never 36 (a loss): net +5. The other tie-break would read +3.
		expect(data.settled).toMatchObject({ markets: 5, net_pnl_usdc: 5 });
	});

	it("keeps the candidate and coverage probes whole-window", async () => {
		const top = await ok(OLD, { last_markets: 5 });
		// Market 47 (old fill, 20 h ago) is outside the top 5: it is not counted or truncated,
		// yet the window-wide probe still makes the read incomplete and the net unknown.
		expect(top.settled).toMatchObject({
			markets: 5,
			lookback_truncated: 0,
			lookback_complete: false,
			net_pnl_usdc: null,
		});
		const all = await ok(OLD);
		expect(all.settled).toMatchObject({
			markets: 7,
			lookback_truncated: 1,
			lookback_complete: false,
		});
	});

	it("refuses last_markets with mode or a window over 3 days", async () => {
		expect((await read(MAIN, { last_markets: 5, mode: "live" })).status).toBe(
			"invalid_input",
		);
		expect(
			(
				await read(MAIN, {
					last_markets: 5,
					window_start: new Date(NOW - 4 * DAY).toISOString(),
				})
			).status,
		).toBe("invalid_input");
	});

	it("keys the node-ai reader cache on last_markets", async () => {
		const seed = getSeedDb();
		await seedAccountGrant(seed, {
			principalId: NODE_AI_PRINCIPAL_ID,
			accountId: MAIN.account,
			approvedBy: MAIN.owner,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		});
		try {
			const reader = createNodeAiAlgorithmNetPnlReader({ db: getAppDb, log });
			const base = {
				billingAccountId: MAIN.account,
				algorithmId: MAKER,
				windowStart: WINDOW_START,
				windowEnd: WINDOW_END,
			};
			const five = await reader({ ...base, lastMarkets: 5 });
			const seven = await reader({ ...base, lastMarkets: 7 });
			const fiveAgain = await reader({ ...base, lastMarkets: 5 });
			if (
				five.status !== "ok" ||
				seven.status !== "ok" ||
				fiveAgain.status !== "ok"
			)
				throw new Error("reader not ok");
			expect(five.aggregate.settled.markets).toBe(5);
			expect(seven.aggregate.settled.markets).toBe(7);
			expect(fiveAgain.aggregate.settled.markets).toBe(5);
			expect(fiveAgain).toEqual(five);
		} finally {
			await deleteAccountGrants(seed, [MAIN.account]);
		}
	});
});
