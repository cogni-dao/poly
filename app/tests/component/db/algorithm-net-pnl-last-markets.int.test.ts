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
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import { polyCopyTradeFills } from "@cogni/poly-db-schema/copy-trade";
import { polyMarketOutcomes } from "@cogni/poly-db-schema/trader-activity";
import { polyAccountReadAlgorithmNetPnlOperation } from "@cogni/poly-node-contracts";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	algorithmNetPnlAccountReadHandler,
	executeAccountRead,
} from "@/features/capability-plane";
import { billingAccounts, users } from "@/shared/db/schema";

const MAKER = "poly.market-maker.two-sided";
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OWNER = randomUUID();
const ACCOUNT = randomUUID();
const TARGET = randomUUID();
const tag = randomUUID().replaceAll("-", "").slice(0, 12);
const condition = (n: number) => `0x${tag}${String(n).padStart(52, "0")}`;
const token = (n: number) => `${n}1${tag.replace(/\D/g, "1")}`;
const hash = () => `sha256:${randomUUID().replaceAll("-", "").repeat(2)}`;

// Markets 1..8 resolve n hours before NOW; odd n: the held token wins, even n: it loses.
// Each market: one maker BUY of 2 shares at 0.50 (cost 1.00). Win = +1.00, loss = -1.00.
// Market 9 resolves exactly at `window_end` (= NOW) and is outside the window.
const HOURS = [1, 2, 3, 4, 5, 6, 7, 8];
const MARKETS = [...HOURS, 9];
const WINDOW_START = new Date(NOW - 3 * DAY).toISOString();
const WINDOW_END = new Date(NOW).toISOString();

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

async function read(extra: Record<string, unknown> = {}) {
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
		principalId: OWNER,
		rawInput: {
			billing_account_id: ACCOUNT,
			algorithm_id: MAKER,
			window_start: WINDOW_START,
			window_end: WINDOW_END,
			...extra,
		},
		eventName: "feature.poly_account.algorithm_net_pnl.complete",
		handler: algorithmNetPnlAccountReadHandler,
	});
}

describe("poly.account.algorithm-net-pnl.v1 last_markets", () => {
	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values({
			id: OWNER,
			name: `last-markets-${OWNER}`,
			walletAddress: `0x${tag}${"0".repeat(28)}`,
		});
		await seed
			.insert(billingAccounts)
			.values({ id: ACCOUNT, ownerUserId: OWNER, balanceCredits: 0n });
		await seed.insert(polyCopyTradeFills).values(
			MARKETS.map((n) => ({
				billingAccountId: ACCOUNT,
				createdByUserId: OWNER,
				targetId: TARGET,
				fillId: `last-markets:${tag}:${n}`,
				marketId: `prediction-market:polymarket:${condition(n)}`,
				observedAt: new Date(NOW - 2 * DAY),
				clientOrderId: `last-markets-${tag}-${n}`,
				orderId: `last-markets-order-${tag}-${n}`,
				status: "filled",
				mode: "live" as const,
				algorithmId: MAKER,
				algorithmVersionId: hash(),
				configHash: hash(),
				inputSnapshotId: hash(),
				assignmentId: `last-markets-assignment-${tag}`,
				correlationId: `last-markets-correlation-${tag}-${n}`,
				price: "0.50",
				shares: "2",
				feesUsdc: null,
				attributes: {
					condition_id: condition(n),
					token_id: token(n),
					side: "BUY",
					placement: "limit",
					post_only: true,
				},
			})),
		);
		// Both tokens carry a terminal row; a market with no winner row reads as an outcome conflict.
		await seed.insert(polyMarketOutcomes).values(
			MARKETS.flatMap((n) => {
				const resolvedAt = new Date(NOW - (n === 9 ? 0 : n) * HOUR);
				const heldWins = n % 2 === 1;
				return [
					{
						conditionId: condition(n),
						tokenId: token(n),
						outcome: heldWins ? ("winner" as const) : ("loser" as const),
						payout: null,
						resolvedAt,
					},
					{
						conditionId: condition(n),
						tokenId: `${token(n)}9`,
						outcome: heldWins ? ("loser" as const) : ("winner" as const),
						payout: null,
						resolvedAt,
					},
				];
			}),
		);
	});

	afterAll(async () => {
		const seed = getSeedDb();
		await seed
			.delete(polyCopyTradeFills)
			.where(inArray(polyCopyTradeFills.billingAccountId, [ACCOUNT]));
		await seed
			.delete(polyMarketOutcomes)
			.where(inArray(polyMarketOutcomes.conditionId, MARKETS.map(condition)));
		await seed
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, [ACCOUNT]));
		await seed.delete(users).where(inArray(users.id, [OWNER]));
	});

	it("counts the whole window without last_markets: 8 markets, net 0, no echo", async () => {
		const r = await read();
		if (r.status !== "ok") throw new Error(`read ${r.status}`);
		expect(r.data.settled).toMatchObject({
			markets: 8,
			fills: 8,
			net_pnl_usdc: 0,
			lookback_complete: true,
		});
		expect(r.data).not.toHaveProperty("last_markets");
		expect(r.data.settled).not.toHaveProperty("oldest_resolved_at");
	});

	it("keeps the 5 most recent markets and sums over those only", async () => {
		const r = await read({ last_markets: 5 });
		if (r.status !== "ok") throw new Error(`read ${r.status}`);
		// Markets 1..5: wins at 1,3,5 (+3), losses at 2,4 (-2): net +1; cost 5.00; settlement 6.00.
		expect(r.data.last_markets).toBe(5);
		expect(r.data.settled).toMatchObject({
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
		const wide = await read({ last_markets: 100 });
		const seven = await read({ last_markets: 7 });
		if (wide.status !== "ok" || seven.status !== "ok")
			throw new Error("read failed");
		expect(wide.data.settled).toMatchObject({ markets: 8, net_pnl_usdc: 0 });
		// Markets 1..7: wins 1,3,5,7 (+4), losses 2,4,6 (-3): net +1.
		expect(seven.data.settled).toMatchObject({ markets: 7, net_pnl_usdc: 1 });
	});

	it("excludes a market resolved exactly at window_end", async () => {
		const r = await read({ last_markets: 100 });
		if (r.status !== "ok") throw new Error("read failed");
		expect(r.data.settled.markets).toBe(8);
	});

	it("refuses last_markets with mode or a window over 3 days", async () => {
		expect((await read({ last_markets: 5, mode: "live" })).status).toBe(
			"invalid_input",
		);
		expect(
			(
				await read({
					last_markets: 5,
					window_start: new Date(NOW - 4 * DAY).toISOString(),
				})
			).status,
		).toBe("invalid_input");
	});
});
