// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for `poly.account.algorithm-net-pnl.v1` (task.1791071044).
 *
 * Purpose: the one aggregate statement against real RLS, real outcome rows and real
 *   numerics, through `executeAccountRead`, and its client `poly.algorithm-net-pnl@1` as
 *   `node-ai`.
 * Invariants proven:
 *   - SETTLED_COHORT: only markets whose held tokens all have terminal outcomes resolved in
 *     the window count; a market resolved before the window, an open market and a void
 *     (`unknown`) market do not.
 *   - SETTLEMENT_ONCE: net shares × payout + sell proceeds − buy cost, hand-computed below.
 *   - FEE_BASIS_PER_FILL: post-only stamped fills are maker fills; an unstamped fill with a
 *     recorded fee is used; an unstamped fill with no fee is unknown and nulls net P&L.
 *   - ACCOUNT_IS_EXPLICIT: another account and another algorithm never merge.
 *   - OWNER_AND_AGENT_READ_THE_SAME; a stranger and another tenant get the denial.
 *   - METRIC_READS_NEED_A_GRANT: without a `node-ai` grant the reader is authority_unavailable.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { polyMergeJobs } from "@cogni/db-schema/poly-merge-jobs";
import {
	polyCopyTradeDecisions,
	polyCopyTradeFills,
} from "@cogni/poly-db-schema/copy-trade";
import { polyMarketOutcomes } from "@cogni/poly-db-schema/trader-activity";
import {
	type PolyAccountAlgorithmNetPnlResponse,
	polyAccountReadAlgorithmNetPnlOperation,
} from "@cogni/poly-node-contracts";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { createNodeAiAlgorithmNetPnlReader } from "@/bootstrap/algorithm-net-pnl-node-ai-reader";
import {
	ALGORITHM_NET_PNL_BUDGET,
	createAlgorithmNetPnlCalculator,
} from "@/bootstrap/capabilities/algorithm-net-pnl-calculator";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import {
	algorithmNetPnlAccountReadHandler,
	executeAccountRead,
} from "@/features/capability-plane";
import { createOrderLedger } from "@/features/trading/order-ledger";
import {
	algorithmNetPnlSelect,
	conditionDecisionsSelect,
} from "@/features/wallet-analysis/server/algorithm-net-pnl-read";
import {
	feeProvenanceRetryReadySql,
	missingLiveFillFeeProvenance,
} from "@/shared/db/order-ledger-predicates";
import { billingAccounts, users } from "@/shared/db/schema";
import { prepareHydrationIndexes } from "../../../../scripts/db/poly-hydration-indexes.mjs";

const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const hash = () => `sha256:${randomUUID().replaceAll("-", "").repeat(2)}`;
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW_START = new Date(NOW - 7 * DAY).toISOString();
const WINDOW_END = new Date(NOW + HOUR).toISOString();

const MAKER = "poly.market-maker.two-sided";
const LATE = "poly.late-settle";
const MIRROR = "poly.copy-mirror.position-gap";
const CONFLICT = "poly.copy-mirror.fill-exact";
const OLD = "poly.copy-mirror.min-bet";
const PAPER = "poly.copy-mirror.target-percentile";
const OLD_ONLY = "poly.test.old-only";
const AT_START = "poly.test.at-start";
const AT_END = "poly.test.at-end";
const BEFORE = "poly.test.before";
const TIMING = "poly.test.timing";
const TIMING_OLD = "poly.test.timing-old";
const OLD_EMPTY = "poly.test.old-empty";
const MODE_ACTIVITY = "poly.test.mode-activity";
const ENTRY_HASH = "poly.test.entry-hash";
const REQUOTE = "poly.copy-mirror.target-percentile-scaled";
const PER_CONDITION = "poly.test.per-condition";

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const STRANGER = randomUUID();
const DELEGATE = randomUUID();
const ACCOUNT_A = randomUUID();
const ACCOUNT_B = randomUUID();
// Isolate boundary scenarios by account while keeping ledger lineage valid.
const scenarioAccounts: Record<string, string> = Object.fromEntries(
	[
		OLD_ONLY,
		OLD_EMPTY,
		AT_START,
		AT_END,
		BEFORE,
		TIMING,
		TIMING_OLD,
		MODE_ACTIVITY,
		PER_CONDITION,
		ENTRY_HASH,
	].map((scenario) => [scenario, randomUUID()]),
);
function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("missing scenario fixture");
	return value;
}
const scenarioOwners: Record<string, string> = Object.fromEntries(
	Object.values(scenarioAccounts).map((account) => [account, randomUUID()]),
);
const TARGET = randomUUID();
const tag = randomUUID().replaceAll("-", "").slice(0, 12);
const condition = (n: number) => `0x${tag}${String(n).padStart(52, "0")}`;
const token = (n: number, side: 1 | 2) =>
	`${n}${side}${tag.replace(/\D/g, "1")}`;
const CONDITIONS = [
	1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23,
	24,
].map(condition);
const CASE_SIBLINGS = [
	condition(18).toUpperCase(),
	condition(19).toUpperCase(),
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

let seq = 0;
function fill(args: {
	account?: string;
	owner?: string;
	algorithm?: string;
	market: number;
	side: 1 | 2;
	trade?: "BUY" | "SELL";
	price: string | null;
	shares: string | null;
	status?: string;
	postOnly?: boolean;
	fees?: string | null;
	observedAgoMs: number;
	mode?: "live" | "paper";
}) {
	seq += 1;
	const attributes: Record<string, unknown> = {
		condition_id: condition(args.market),
		token_id: token(args.market, args.side),
		side: args.trade ?? "BUY",
		placement: "limit",
	};
	if (args.postOnly !== undefined) attributes.post_only = args.postOnly;
	return {
		billingAccountId:
			args.account ??
			(args.algorithm && scenarioAccounts[args.algorithm]) ??
			ACCOUNT_A,
		createdByUserId:
			args.owner ??
			scenarioOwners[
				(args.algorithm && scenarioAccounts[args.algorithm]) || ""
			] ??
			OWNER_A,
		targetId: TARGET,
		fillId: `net-pnl:${tag}:${seq}`,
		marketId: `prediction-market:polymarket:${condition(args.market)}`,
		observedAt: new Date(NOW - args.observedAgoMs),
		clientOrderId: `net-pnl-${tag}-${seq}`,
		orderId: `net-pnl-order-${tag}-${seq}`,
		status: args.status ?? "filled",
		mode: args.mode ?? "live",
		algorithmId:
			args.algorithm && scenarioAccounts[args.algorithm]
				? MAKER
				: (args.algorithm ?? MAKER),
		algorithmVersionId: hash(),
		configHash: hash(),
		inputSnapshotId: hash(),
		assignmentId: `net-pnl-assignment-${tag}`,
		correlationId: `net-pnl-correlation-${tag}-${seq}`,
		price: args.price,
		shares: args.shares,
		feesUsdc: args.fees ?? null,
		attributes,
	};
}

/** The CLOB writer's row: terminal outcome, payout NULL (market-outcome-service). */
function outcome(
	market: number,
	side: 1 | 2,
	kind: "winner" | "loser" | "unknown",
	resolvedAgoMs: number | null,
	payout: string | null = null,
) {
	return {
		conditionId: condition(market),
		tokenId: token(market, side),
		outcome: kind,
		payout,
		resolvedAt: resolvedAgoMs === null ? null : new Date(NOW - resolvedAgoMs),
	};
}

async function read(
	principalId: string,
	input: Record<string, unknown>,
): Promise<
	| { status: "ok"; data: PolyAccountAlgorithmNetPnlResponse }
	| {
			status:
				| "denied"
				| "not_found"
				| "invalid_input"
				| "invalid_output"
				| "failed";
	  }
> {
	const outcome = await executeAccountRead({
		db: getAppDb(),
		ctx: {
			log,
			reqId: randomUUID(),
			traceId: randomUUID(),
			routeId: "test.algorithm_net_pnl",
			clock: { now: () => new Date().toISOString() },
		},
		operation: polyAccountReadAlgorithmNetPnlOperation,
		principalId:
			principalId === OWNER_A && typeof input.billing_account_id === "string"
				? (scenarioOwners[input.billing_account_id] ?? principalId)
				: principalId,
		rawInput: input,
		eventName: "feature.poly_account.algorithm_net_pnl.complete",
		handler: algorithmNetPnlAccountReadHandler,
	});
	return outcome.status === "ok"
		? { status: "ok", data: outcome.data }
		: { status: outcome.status };
}

const q = (extra: Record<string, unknown> = {}) => ({
	billing_account_id: ACCOUNT_A,
	algorithm_id: MAKER,
	window_start: WINDOW_START,
	window_end: WINDOW_END,
	...extra,
	...(typeof extra.algorithm_id === "string" &&
	scenarioAccounts[extra.algorithm_id]
		? {
				billing_account_id: scenarioAccounts[extra.algorithm_id],
				algorithm_id: MAKER,
			}
		: {}),
});

describe("poly.account.algorithm-net-pnl.v1 over the order ledger", () => {
	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values(
			[
				OWNER_A,
				OWNER_B,
				STRANGER,
				DELEGATE,
				...Object.values(scenarioOwners),
			].map((id) => ({
				id,
				name: `net-pnl-${id}`,
				walletAddress: hex40(),
			})),
		);
		await seed.insert(billingAccounts).values([
			{ id: ACCOUNT_A, ownerUserId: OWNER_A, balanceCredits: 0n },
			{ id: ACCOUNT_B, ownerUserId: OWNER_B, balanceCredits: 0n },
			...Object.values(scenarioAccounts).map((id) => ({
				id,
				ownerUserId: required(scenarioOwners[id]),
				balanceCredits: 0n,
			})),
		]);
		await seedAccountGrant(seed, {
			principalId: DELEGATE,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		});
		await seed.insert(polyCopyTradeFills).values([
			// Market 1, resolved 1 day ago: both legs, maker. +10 settlement − 9.5 cost = +0.5.
			fill({
				market: 1,
				side: 1,
				price: "0.40",
				shares: "10",
				postOnly: true,
				observedAgoMs: 2 * DAY,
			}),
			fill({
				market: 1,
				side: 2,
				price: "0.55",
				shares: "10",
				postOnly: true,
				observedAgoMs: 2 * DAY,
			}),
			// Market 2, resolved 2 days ago: bought 5 @ 0.60 on the loser, sold 2 @ 0.70. 1.4 − 3 = −1.6.
			fill({
				market: 2,
				side: 1,
				price: "0.60",
				shares: "5",
				postOnly: true,
				observedAgoMs: 3 * DAY,
			}),
			fill({
				market: 2,
				side: 1,
				trade: "SELL",
				price: "0.70",
				shares: "2",
				postOnly: true,
				observedAgoMs: 3 * DAY,
			}),
			// A canceled order with no fill: not a fill, but a placed order (taker-capable stamp).
			fill({
				market: 2,
				side: 2,
				price: null,
				shares: null,
				status: "canceled",
				postOnly: false,
				observedAgoMs: 3 * DAY,
			}),
			// A canceled order without the stamp: placement unproven.
			fill({
				market: 2,
				side: 2,
				price: null,
				shares: null,
				status: "canceled",
				observedAgoMs: 3 * DAY,
			}),
			// Market 3 resolved before the window: excluded.
			fill({
				market: 3,
				side: 1,
				price: "0.50",
				shares: "4",
				postOnly: true,
				observedAgoMs: 11 * DAY,
			}),
			// Market 4 has no outcome row: open, cost 2.
			fill({
				market: 4,
				side: 1,
				price: "0.50",
				shares: "4",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// Market 5 is void (unknown, no payout): open, cost 1.5.
			fill({
				market: 5,
				side: 1,
				price: "0.30",
				shares: "5",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// Another algorithm on account A, market 1: never merges into the maker.
			fill({
				algorithm: MIRROR,
				market: 1,
				side: 1,
				price: "0.10",
				shares: "100",
				postOnly: true,
				observedAgoMs: 2 * DAY,
			}),
			// Market 7 is void: redeem recorded payout 0.5 on both winner rows. 1.5 − 1.5 = 0.
			fill({
				market: 7,
				side: 1,
				price: "0.50",
				shares: "3",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// Two winner rows without a recorded payout: a conflict.
			fill({
				algorithm: CONFLICT,
				market: 8,
				side: 1,
				price: "0.50",
				shares: "2",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// No winner row at all (an old void market frozen as loser): a conflict too.
			fill({
				algorithm: CONFLICT,
				market: 10,
				side: 1,
				price: "0.50",
				shares: "2",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// A fill older than the 30-day lookback on a market resolved in the window.
			fill({
				algorithm: OLD,
				market: 9,
				side: 1,
				price: "0.50",
				shares: "2",
				postOnly: true,
				observedAgoMs: 40 * DAY,
			}),
			fill({
				algorithm: OLD,
				market: 9,
				side: 1,
				price: "0.50",
				shares: "2",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// Old-only loss must not disappear behind a recent winner or an empty driver.
			{
				...fill({
					algorithm: OLD_ONLY,
					market: 12,
					side: 1,
					price: "1",
					shares: "10",
					postOnly: true,
					observedAgoMs: 40 * DAY,
				}),
				marketId: "unrelated",
				attributes: {
					condition_id: condition(12).toUpperCase(),
					token_id: token(12, 1),
					side: "BUY",
					post_only: true,
				},
			},
			fill({
				algorithm: OLD_ONLY,
				market: 13,
				side: 1,
				price: "0.5",
				shares: "2",
				postOnly: false,
				fees: "0.01",
				observedAgoMs: DAY,
			}),
			{
				...fill({
					algorithm: OLD_EMPTY,
					market: 14,
					side: 1,
					price: "1",
					shares: "10",
					postOnly: true,
					observedAgoMs: 40 * DAY,
				}),
				attributes: { token_id: token(14, 1), side: "BUY", post_only: true },
			},
			fill({
				algorithm: AT_START,
				market: 15,
				side: 1,
				price: "1",
				shares: "1",
				postOnly: true,
				observedAgoMs: 40 * DAY,
			}),
			fill({
				algorithm: AT_END,
				market: 16,
				side: 1,
				price: "1",
				shares: "1",
				postOnly: true,
				observedAgoMs: 40 * DAY,
			}),
			fill({
				algorithm: BEFORE,
				market: 17,
				side: 1,
				price: "1",
				shares: "1",
				postOnly: true,
				observedAgoMs: 40 * DAY,
			}),
			// Market 18 has old and recent history; its newest held-token row resolves at end.
			fill({
				algorithm: TIMING_OLD,
				market: 18,
				side: 1,
				price: "0.5",
				shares: "2",
				postOnly: true,
				observedAgoMs: 40 * DAY,
			}),
			fill({
				algorithm: TIMING_OLD,
				market: 18,
				side: 1,
				price: "0.5",
				shares: "2",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			fill({
				algorithm: TIMING_OLD,
				market: 18,
				side: 2,
				price: "0.25",
				shares: "2",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// Market 19 has no old history; newest held-token times max at start.
			fill({
				algorithm: TIMING,
				market: 19,
				side: 1,
				price: "0.5",
				shares: "2",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			fill({
				algorithm: TIMING,
				market: 19,
				side: 2,
				price: "0.25",
				shares: "2",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// An old cancelled requote with no fill does not truncate: market 11 counts.
			fill({
				algorithm: REQUOTE,
				market: 11,
				side: 1,
				price: null,
				shares: null,
				status: "canceled",
				postOnly: true,
				observedAgoMs: 40 * DAY,
			}),
			fill({
				algorithm: REQUOTE,
				market: 11,
				side: 1,
				price: "0.50",
				shares: "2",
				postOnly: true,
				observedAgoMs: DAY,
			}),
			// bug.5237: a paper post-only fill with a recorded 0 fee is a maker fill at fee 0 (engine rejects a crossing post-only order).
			fill({
				algorithm: PAPER,
				market: 1,
				side: 1,
				price: "0.40",
				shares: "5",
				postOnly: true,
				fees: "0",
				mode: "paper",
				observedAgoMs: 2 * DAY,
			}),
			// Late-settle on account A, market 6 (resolved in window): one recorded taker fee, one unknown.
			fill({
				algorithm: LATE,
				market: 6,
				side: 1,
				price: "0.95",
				shares: "10",
				fees: "0.02",
				observedAgoMs: DAY,
			}),
			fill({
				algorithm: LATE,
				market: 6,
				side: 1,
				price: "0.96",
				shares: "10",
				observedAgoMs: DAY,
			}),
			// Account B, maker, market 1: never merges into account A.
			fill({
				account: ACCOUNT_B,
				owner: OWNER_B,
				market: 1,
				side: 1,
				price: "0.20",
				shares: "50",
				postOnly: true,
				observedAgoMs: 2 * DAY,
			}),
		]);
		await seed.insert(polyMarketOutcomes).values([
			outcome(1, 1, "winner", DAY),
			outcome(1, 2, "loser", DAY),
			outcome(2, 1, "loser", 2 * DAY),
			outcome(2, 2, "winner", 2 * DAY),
			outcome(3, 1, "winner", 10 * DAY),
			outcome(5, 1, "unknown", null),
			outcome(6, 1, "winner", HOUR),
			outcome(7, 1, "winner", DAY, "0.5"),
			outcome(7, 2, "winner", DAY, "0.5"),
			outcome(8, 1, "winner", DAY),
			outcome(8, 2, "winner", DAY),
			outcome(9, 1, "winner", DAY),
			outcome(10, 1, "loser", DAY),
			outcome(10, 2, "loser", DAY),
			outcome(11, 1, "winner", DAY),
			outcome(12, 1, "loser", DAY),
			outcome(13, 1, "winner", DAY),
			outcome(14, 1, "loser", DAY),
			outcome(15, 1, "winner", 7 * DAY),
			outcome(16, 1, "winner", -HOUR),
			outcome(17, 1, "winner", 8 * DAY),
			// Same token, physical case siblings: latest updated row is at window end.
			{
				...outcome(18, 1, "winner", 7 * DAY),
				updatedAt: new Date(NOW - 2 * DAY),
			},
			{
				...outcome(18, 1, "winner", -HOUR),
				conditionId: condition(18).toUpperCase(),
				updatedAt: new Date(NOW - DAY),
			},
			outcome(18, 2, "loser", DAY),
			// Older physical row resolves outside, but newest is before start; second held token resolves at start.
			{
				...outcome(19, 1, "winner", -HOUR),
				updatedAt: new Date(NOW - 2 * DAY),
			},
			{
				...outcome(19, 1, "winner", 8 * DAY),
				conditionId: condition(19).toUpperCase(),
				updatedAt: new Date(NOW - DAY),
			},
			outcome(19, 2, "loser", 7 * DAY),
		]);
	});

	afterAll(async () => {
		const seed = getSeedDb();
		await deleteAccountGrants(seed, [ACCOUNT_A]);
		await seed
			.delete(polyCopyTradeDecisions)
			.where(
				inArray(polyCopyTradeDecisions.billingAccountId, [
					...Object.values(scenarioAccounts),
				]),
			);
		await seed
			.delete(polyCopyTradeFills)
			.where(
				inArray(polyCopyTradeFills.billingAccountId, [
					ACCOUNT_A,
					ACCOUNT_B,
					...Object.values(scenarioAccounts),
				]),
			);
		await seed
			.delete(polyMarketOutcomes)
			.where(
				inArray(polyMarketOutcomes.conditionId, [
					...CONDITIONS,
					...CASE_SIBLINGS,
				]),
			);
		await seed
			.delete(billingAccounts)
			.where(
				inArray(billingAccounts.id, [
					ACCOUNT_A,
					ACCOUNT_B,
					...Object.values(scenarioAccounts),
				]),
			);
		await seed
			.delete(users)
			.where(
				inArray(users.id, [
					OWNER_A,
					OWNER_B,
					STRANGER,
					DELEGATE,
					...Object.values(scenarioOwners),
				]),
			);
	});

	it("sums settlements, sells, costs and maker fees over the settled cohort only", async () => {
		const result = await read(OWNER_A, q());
		expect(result.status).toBe("ok");
		if (result.status !== "ok") return;
		const { settled, open, orders, modes } = result.data;
		expect(settled).toEqual({
			markets: 3,
			fills: 5,
			buy_cost_usdc: 14,
			sell_proceeds_usdc: 1.4,
			settlement_usdc: 11.5,
			fees_usdc: 0,
			net_pnl_usdc: -1.1,
			maker_fills: 5,
			recorded_fee_fills: 0,
			unknown_fee_fills: 0,
			fill_size_unknown: 0,
			net_short_tokens: 0,
			outcome_conflicts: 0,
			lookback_truncated: 0,
			lookback_complete: true,
		});
		expect(open).toEqual({ markets: 2, cost_usdc: 3.5 });
		// Maker orders observed in the window: markets 1 (2), 2 (4), 4, 5 and 7; market 3 is older.
		expect(orders).toEqual({ placed: 9, taker: 1, unproven: 1 });
		expect(modes).toEqual(["live"]);
		expect(result.data.spine).toBe("poly_copy_trade_fills");
	});

	it("returns one row per settled condition that sums to the aggregate, plus no-fill and incomplete rows (task.1791071198)", async () => {
		const seed = getSeedDb();
		const account = required(scenarioAccounts[PER_CONDITION]);
		const owner = required(scenarioOwners[account]);
		await seed.insert(polyCopyTradeFills).values([
			// Market 21: both legs, maker. Cost 4 + 5, payout 10, net +1.
			fill({
				algorithm: PER_CONDITION,
				market: 21,
				side: 1,
				price: "0.40",
				shares: "10",
				postOnly: true,
				observedAgoMs: 2 * DAY,
			}),
			fill({
				algorithm: PER_CONDITION,
				market: 21,
				side: 2,
				price: "0.50",
				shares: "10",
				postOnly: true,
				observedAgoMs: 2 * DAY,
			}),
			// Market 22: a taker fill with no recorded fee. The condition is incomplete, net unknown.
			fill({
				algorithm: PER_CONDITION,
				market: 22,
				side: 1,
				price: "0.60",
				shares: "5",
				postOnly: false,
				observedAgoMs: 2 * DAY,
			}),
			// Market 23: an order and no fill; its outcome settled in the window.
			fill({
				algorithm: PER_CONDITION,
				market: 23,
				side: 1,
				price: null,
				shares: null,
				status: "canceled",
				postOnly: true,
				observedAgoMs: 2 * DAY,
			}),
			// Market 24: an order and no fill; its outcome settled before the window. No row.
			fill({
				algorithm: PER_CONDITION,
				market: 24,
				side: 1,
				price: null,
				shares: null,
				status: "canceled",
				postOnly: true,
				observedAgoMs: 2 * DAY,
			}),
		]);
		await seed
			.insert(polyMarketOutcomes)
			.values([
				outcome(21, 1, "winner", DAY),
				outcome(21, 2, "loser", DAY),
				outcome(22, 1, "loser", DAY),
				outcome(23, 1, "winner", DAY),
				outcome(23, 2, "loser", DAY),
				outcome(24, 1, "winner", 20 * DAY),
				outcome(24, 2, "loser", 20 * DAY),
			]);
		await seed.insert(polyCopyTradeDecisions).values({
			billingAccountId: account,
			createdByUserId: owner,
			targetId: TARGET,
			fillId: `net-pnl-decision:${tag}:21`,
			outcome: "placed",
			reason: "quoted",
			mode: "live",
			algorithmId: MAKER,
			algorithmVersionId: hash(),
			configHash: hash(),
			inputSnapshotId: hash(),
			assignmentId: `net-pnl-assignment-${tag}`,
			correlationId: `net-pnl-decision-correlation-${tag}`,
			decidedAt: new Date(NOW - 2 * DAY),
			intent: {
				market_id: `prediction-market:polymarket:${condition(21)}`,
			},
		});
		const query = { algorithm_id: PER_CONDITION, mode: "live" };
		const plain = await read(OWNER_A, q(query));
		const result = await read(OWNER_A, q({ ...query, per_condition: "true" }));
		expect(plain.status).toBe("ok");
		expect(result.status).toBe("ok");
		if (plain.status !== "ok" || result.status !== "ok") return;
		expect(plain.data.conditions).toBeUndefined();
		// The aggregate is the same with and without the rows (read_at moves; the facts do not).
		expect(result.data.settled).toEqual(plain.data.settled);
		expect(result.data.orders).toEqual(plain.data.orders);
		// Independent oracle: two settled markets, three fills, cost 4 + 5 + 3, payout 10, 0 sold.
		expect(plain.data.settled).toMatchObject({
			markets: 2,
			fills: 3,
			buy_cost_usdc: 12,
			sell_proceeds_usdc: 0,
			settlement_usdc: 10,
			unknown_fee_fills: 1,
			net_pnl_usdc: null,
		});
		const rows = required(result.data.conditions);
		const settled = rows.filter((r) => r.kind === "settled");
		const noFill = rows.filter((r) => r.kind === "no_fill");
		expect(settled).toHaveLength(result.data.settled.markets);
		const total = (pick: (r: (typeof rows)[number]) => number) =>
			settled.reduce((sum, r) => sum + pick(r), 0);
		expect(total((r) => r.fills)).toBe(result.data.settled.fills);
		expect(total((r) => r.buy_cost_usdc)).toBeCloseTo(
			result.data.settled.buy_cost_usdc,
			6,
		);
		expect(total((r) => r.sell_proceeds_usdc)).toBeCloseTo(
			result.data.settled.sell_proceeds_usdc,
			6,
		);
		expect(total((r) => r.settlement_usdc)).toBeCloseTo(
			result.data.settled.settlement_usdc,
			6,
		);
		expect(total((r) => r.fees_usdc)).toBeCloseTo(
			result.data.settled.fees_usdc,
			6,
		);
		expect(total((r) => r.maker_fills)).toBe(result.data.settled.maker_fills);
		expect(total((r) => r.unknown_fee_fills)).toBe(
			result.data.settled.unknown_fee_fills,
		);
		// Per-order placement: distinct order ids per condition; no-fill and unsettled orders sit outside.
		expect(total((r) => r.placed_orders)).toBeLessThanOrEqual(
			result.data.orders.placed,
		);
		const m21 = required(rows.find((r) => r.condition_id === condition(21)));
		expect(m21).toMatchObject({
			kind: "settled",
			complete: true,
			fills: 2,
			placed_orders: 2,
			buy_cost_usdc: 9,
			settlement_usdc: 10,
			net_pnl_usdc: 1,
			maker_fills: 2,
		});
		expect(m21.market_ids).toEqual([
			`prediction-market:polymarket:${condition(21)}`,
		]);
		expect(m21.decisions).toEqual([
			{ outcome: "placed", reason: "quoted", count: 1 },
		]);
		const m22 = required(rows.find((r) => r.condition_id === condition(22)));
		expect(m22).toMatchObject({
			kind: "settled",
			complete: false,
			net_pnl_usdc: null,
			unknown_fee_fills: 1,
		});
		expect(m22.decisions).toBeNull();
		expect(m22.decisions_unavailable).toBe("decisions_unmatched");
		// The no-fill condition settled in the window counts as a row; the one settled before does not.
		expect(noFill.map((r) => r.condition_id)).toEqual([condition(23)]);
		expect(noFill[0]).toMatchObject({
			fills: 0,
			placed_orders: 1,
			net_pnl_usdc: 0,
			complete: true,
		});
		expect(rows.some((r) => r.condition_id === condition(24))).toBe(false);
		expect(m21.unavailable.map((u) => u.field)).toContain("planner_digest");

		// The decisions probe seeks the investigation index: with seqscan off, a Seq Scan on the
		// decisions table appears only when no index path exists (bug.5241).
		const probe = new PgDialect().sqlToQuery(
			conditionDecisionsSelect({
				accountId: account,
				algorithmId: MAKER,
				mode: "live",
				windowStart: WINDOW_START,
				windowEnd: WINDOW_END,
				pairs: m21.market_ids.map((marketId) => ({
					conditionId: m21.condition_id,
					marketId,
				})),
			}),
		);
		const planRows = await seed.$client.begin(async (tx) => {
			await tx.unsafe("ANALYZE poly_copy_trade_decisions");
			await tx`SET LOCAL enable_seqscan = off`;
			return tx.unsafe(
				`EXPLAIN (FORMAT JSON) ${probe.sql}`,
				probe.params as never[],
			);
		});
		type ProbeNode = {
			"Node Type": string;
			"Relation Name"?: string;
			"Index Name"?: string;
			Plans?: ProbeNode[];
		};
		const walk = (node: ProbeNode): ProbeNode[] => [
			node,
			...(node.Plans ?? []).flatMap(walk),
		];
		const nodes = walk(
			(planRows[0] as unknown as { "QUERY PLAN": Array<{ Plan: ProbeNode }> })[
				"QUERY PLAN"
			][0].Plan,
		);
		expect(
			nodes.filter(
				(n) =>
					n["Node Type"] === "Seq Scan" &&
					n["Relation Name"] === "poly_copy_trade_decisions",
			),
		).toEqual([]);
		expect(
			nodes.some((n) => n["Relation Name"] === "poly_copy_trade_decisions"),
		).toBe(true);
	});

	it("isolates mode and reports scoped distinct activity and frozen lineage", async () => {
		const seed = getSeedDb();
		const algorithm = MODE_ACTIVITY;
		const version = hash(),
			config = hash(),
			assignment = `activity-${tag}`;
		const row = fill({
			algorithm,
			market: 4,
			side: 1,
			price: "0.4",
			shares: "2",
			postOnly: true,
			observedAgoMs: HOUR,
		});
		const shared = {
			algorithmVersionId: version,
			configHash: config,
			assignmentId: assignment,
			createdAt: new Date(NOW - HOUR),
			updatedAt: new Date(NOW - HOUR),
		};
		const paper = {
			...row,
			...shared,
			mode: "paper" as const,
			attributes: { ...row.attributes, size_usdc: "5" },
		};
		const pending = fill({
			algorithm,
			market: 4,
			side: 2,
			price: "0.5",
			shares: null,
			status: "open",
			observedAgoMs: HOUR,
		});
		const live = fill({
			algorithm,
			market: 4,
			side: 1,
			price: "0.4",
			shares: "9",
			postOnly: true,
			observedAgoMs: HOUR,
		});
		await seed.insert(polyCopyTradeFills).values([
			paper,
			{
				...pending,
				...shared,
				mode: "paper",
				attributes: { ...pending.attributes, size_usdc: "7" },
			},
			{
				...live,
				...shared,
				mode: "live",
				attributes: { ...live.attributes, size_usdc: "9" },
			},
		]);
		try {
			const paperRead = await read(
				OWNER_A,
				q({ algorithm_id: algorithm, mode: "paper" }),
			);
			const liveRead = await read(
				OWNER_A,
				q({ algorithm_id: algorithm, mode: "live" }),
			);
			const oldRead = await read(OWNER_A, q({ algorithm_id: algorithm }));
			if (
				paperRead.status !== "ok" ||
				liveRead.status !== "ok" ||
				oldRead.status !== "ok"
			)
				throw new Error("read failed");
			expect(paperRead.data.modes).toEqual(["paper"]);
			expect(paperRead.data.lineage).toEqual({
				complete: true,
				assignment_ids: [assignment],
				algorithm_version_id: version,
				config_hash: config,
				// Nothing is stamped: one filled row and two order rows carry no entry hash.
				entry_config_hash: null,
				entry_config_hashes: 0,
				entry_config_unstamped_fills: 1,
				entry_config_unstamped_orders: 2,
			});
			expect(paperRead.data.activity).toMatchObject({
				complete: true,
				placed_orders: 2,
				filled_orders: 1,
				filled_markets: 1,
				sizes_complete: true,
				min_size_usdc: 5,
				max_size_usdc: 7,
			});
			expect(liveRead.data.activity).toMatchObject({
				placed_orders: 1,
				filled_orders: 1,
				min_size_usdc: 9,
			});
			const past = await read(
				OWNER_A,
				q({
					algorithm_id: algorithm,
					mode: "paper",
					window_end: new Date(NOW - 30 * 60_000).toISOString(),
				}),
			);
			if (past.status !== "ok") throw new Error("past read failed");
			expect(past.data.activity?.execution_window_complete).toBe(true);
			expect(past.data.activity?.as_of_complete).toBe(true);
			expect(oldRead.data.mode).toBeUndefined();
			expect(oldRead.data.activity).toBeUndefined();
			await seed
				.update(polyCopyTradeFills)
				.set({ shares: null, status: "partial" })
				.where(eq(polyCopyTradeFills.fillId, pending.fillId));
			const unknown = await read(
				OWNER_A,
				q({ algorithm_id: algorithm, mode: "paper" }),
			);
			if (unknown.status !== "ok") throw new Error("read failed");
			expect(unknown.data.activity?.complete).toBe(false);
			expect(unknown.data.activity?.open_cost_complete).toBe(false);
			expect(unknown.data.activity?.execution_window_complete).toBe(false);
		} finally {
			await seed
				.delete(polyCopyTradeFills)
				.where(
					inArray(polyCopyTradeFills.fillId, [
						row.fillId,
						pending.fillId,
						live.fillId,
					]),
				);
		}
	});

	it("reads the stamped entry config hash across decision-hash drift and counts unstamped rows (task.1791071163)", async () => {
		const seed = getSeedDb();
		const algorithm = ENTRY_HASH;
		const entryA = hash();
		const entryB = hash();
		const stamped = (entry: string, market: number) => {
			const row = fill({
				algorithm,
				market,
				side: 1,
				price: "0.4",
				shares: "2",
				postOnly: true,
				observedAgoMs: HOUR,
			});
			return {
				...row,
				mode: "paper" as const,
				createdAt: new Date(NOW - HOUR),
				updatedAt: new Date(NOW - HOUR),
				attributes: {
					...row.attributes,
					size_usdc: "5",
					entry_config_hash: entry,
				},
			};
		};
		const one = stamped(entryA, 5);
		const two = stamped(entryA, 6);
		const bare = (() => {
			const row = fill({
				algorithm,
				market: 7,
				side: 1,
				price: "0.4",
				shares: "2",
				postOnly: true,
				observedAgoMs: HOUR,
			});
			return {
				...row,
				mode: "paper" as const,
				orderId: null,
				createdAt: new Date(NOW - HOUR),
				updatedAt: new Date(NOW - HOUR),
			};
		})();
		const other = stamped(entryB, 8);
		const ids = [one.fillId, two.fillId, bare.fillId, other.fillId];
		const readLineage = async () => {
			const result = await read(
				OWNER_A,
				q({ algorithm_id: algorithm, mode: "paper" }),
			);
			if (result.status !== "ok") throw new Error("read failed");
			return result.data.lineage;
		};
		try {
			// Two decision hashes (the fill() helper draws one per row), one entry hash.
			await seed.insert(polyCopyTradeFills).values([one, two]);
			expect(await readLineage()).toMatchObject({
				// Two decision hashes: the decision lineage is not one config.
				complete: false,
				entry_config_hash: entryA,
				entry_config_hashes: 1,
				entry_config_unstamped_fills: 0,
				entry_config_unstamped_orders: 0,
			});
			// A filled row with a NULL order_id and no stamp feeds the P&L: counted.
			await seed.insert(polyCopyTradeFills).values([bare]);
			expect(await readLineage()).toMatchObject({
				entry_config_hash: entryA,
				entry_config_hashes: 1,
				entry_config_unstamped_fills: 1,
				entry_config_unstamped_orders: 0,
			});
			// Two entry hashes: no single one.
			await seed.insert(polyCopyTradeFills).values([other]);
			expect(await readLineage()).toMatchObject({
				entry_config_hash: null,
				entry_config_hashes: 2,
				entry_config_unstamped_fills: 1,
			});
		} finally {
			await seed
				.delete(polyCopyTradeFills)
				.where(inArray(polyCopyTradeFills.fillId, ids));
		}
	});

	it("an unstamped fill without a recorded fee nulls net P&L; a recorded fee is used", async () => {
		const result = await read(OWNER_A, q({ algorithm_id: LATE }));
		expect(result.status).toBe("ok");
		if (result.status !== "ok") return;
		expect(result.data.settled).toMatchObject({
			markets: 1,
			fills: 2,
			fees_usdc: 0.02,
			recorded_fee_fills: 1,
			unknown_fee_fills: 1,
			net_pnl_usdc: null,
		});
	});

	it("refuses old-only loss with a recent winner and with an empty recent driver", async () => {
		for (const algorithm of [OLD_ONLY, OLD_EMPTY]) {
			const result = await read(OWNER_A, q({ algorithm_id: algorithm }));
			if (result.status !== "ok") throw new Error("read failed");
			expect(result.data.settled).toMatchObject({
				lookback_complete: false,
				lookback_truncated: 0,
				net_pnl_usdc: null,
			});
		}
		const recent = await read(OWNER_A, q({ algorithm_id: OLD_ONLY }));
		if (recent.status !== "ok") throw new Error("read failed");
		expect(recent.data.orders.taker).toBe(1);
	});

	it("requires exact condition equality even when both digest probes collide", async () => {
		const account = required(scenarioAccounts[OLD_ONLY]);
		const owner = required(scenarioOwners[account]);
		const schema = `pnl_collision_${tag}`;
		const seed = getSeedDb();
		const client = getAppDb().$client;
		const old = fill({
			algorithm: OLD_ONLY,
			market: 13,
			side: 1,
			price: "1",
			shares: "1",
			postOnly: true,
			observedAgoMs: 40 * DAY,
		});
		const compiled = new PgDialect().sqlToQuery(
			algorithmNetPnlSelect({
				accountId: account,
				algorithmId: MAKER,
				windowStart: WINDOW_START,
				windowEnd: WINDOW_END,
				lookbackStart: new Date(
					Date.parse(WINDOW_START) - 30 * DAY,
				).toISOString(),
			}),
		);
		const candidate = compiled.sql
			.replaceAll(
				"old.pnl_condition_digest",
				`"${schema}".fixture_digest(lower(COALESCE(NULLIF(old.attributes->>'condition_id', ''), regexp_replace(old.market_id, '^prediction-market:polymarket:', ''))))`,
			)
			.replaceAll("md5(", `"${schema}".fixture_digest(`);
		const exact =
			/AND lower\(COALESCE\(NULLIF\(old\.attributes->>'condition_id', ''\),\s*regexp_replace\(old\.market_id, '\^prediction-market:polymarket:', ''\)\)\) = (c\.condition_id|cand\.condition_id)/g;
		const matches = [...candidate.matchAll(exact)];
		expect(matches).toHaveLength(2);
		const withoutDiagnostic = candidate.replace(exact, (match, rhs: string) =>
			rhs === "c.condition_id" ? "" : match,
		);
		const withoutGlobal = candidate.replace(exact, (match, rhs: string) =>
			rhs === "cand.condition_id" ? "" : match,
		);
		const run = (query: string) =>
			client.begin(async (tx) => {
				await tx`SELECT set_config('app.current_user_id', ${owner}, true)`;
				return tx.unsafe(query, compiled.params as never[]);
			});
		try {
			await getAppDb().execute(sql.raw(`CREATE SCHEMA "${schema}"`));
			await getAppDb().execute(
				sql.raw(
					`CREATE FUNCTION "${schema}".fixture_digest(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT 'collision'::text $$`,
				),
			);
			await getAppDb().execute(
				sql.raw(`GRANT USAGE ON SCHEMA "${schema}" TO PUBLIC`),
			);
			await getAppDb().execute(
				sql.raw(
					`CREATE INDEX "${schema}_idx" ON poly_copy_trade_fills (billing_account_id, algorithm_id, "${schema}".fixture_digest(lower(COALESCE(NULLIF(attributes->>'condition_id', ''), regexp_replace(market_id, '^prediction-market:polymarket:', '')))), observed_at) WHERE shares > 0 OR status IN ('filled', 'partial')`,
				),
			);
			// The unequal old market is outside the outcome window; the recent market is inside.
			await seed.execute(
				sql`UPDATE poly_market_outcomes SET resolved_at = ${new Date(NOW - 8 * DAY).toISOString()}::timestamptz WHERE condition_id = ${condition(12)}`,
			);
			const [control] = await run(candidate);
			expect(control?.lookback_complete).toBe(true);
			expect(Number(control?.lookback_truncated)).toBe(0);
			const [badDiagnostic] = await run(withoutDiagnostic);
			expect(Number(badDiagnostic?.lookback_truncated)).toBeGreaterThan(0);
			const [badGlobal] = await run(withoutGlobal);
			expect(badGlobal?.lookback_complete).toBe(false);
			await seed.insert(polyCopyTradeFills).values(old);
			const [matching] = await run(candidate);
			expect(matching?.lookback_complete).toBe(false);
			expect(Number(matching?.lookback_truncated)).toBeGreaterThan(0);
		} finally {
			await seed
				.delete(polyCopyTradeFills)
				.where(sql`${polyCopyTradeFills.fillId} = ${old.fillId}`);
			await seed.execute(
				sql`UPDATE poly_market_outcomes SET resolved_at = ${new Date(NOW - DAY).toISOString()}::timestamptz WHERE condition_id = ${condition(12)}`,
			);
			await getAppDb().execute(sql.raw(`DROP INDEX IF EXISTS "${schema}_idx"`));
			await getAppDb().execute(
				sql.raw(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
			);
		}
	});

	it("keeps null and empty attribute fallback and gives a nonempty attribute precedence", async () => {
		const seed = getSeedDb();
		const account = required(scenarioAccounts[OLD_EMPTY]);
		const id = condition(14);
		try {
			for (const value of [null, ""]) {
				await seed.execute(
					sql`UPDATE poly_copy_trade_fills SET attributes = jsonb_set(attributes, '{condition_id}', COALESCE(to_jsonb(${value}::text), 'null'::jsonb)) WHERE billing_account_id = ${account}`,
				);
				const result = await read(OWNER_A, q({ algorithm_id: OLD_EMPTY }));
				if (result.status !== "ok") throw new Error("read failed");
				expect(result.data.settled.lookback_complete).toBe(false);
			}
			await seed.execute(
				sql`UPDATE poly_copy_trade_fills SET attributes = jsonb_set(attributes, '{condition_id}', to_jsonb('different-condition'::text)) WHERE billing_account_id = ${account}`,
			);
			const result = await read(OWNER_A, q({ algorithm_id: OLD_EMPTY }));
			if (result.status !== "ok") throw new Error("read failed");
			expect(result.data.settled.lookback_complete).toBe(true);
		} finally {
			await seed.execute(
				sql`UPDATE poly_copy_trade_fills SET attributes = attributes - 'condition_id' WHERE billing_account_id = ${account} AND market_id = ${`prediction-market:polymarket:${id}`}`,
			);
		}
	});

	it("refuses lookback_complete when an old realized fill has pnl_condition_digest IS NULL", async () => {
		const seed = getSeedDb();
		const appClient = getAppDb().$client;
		const nullFill = fill({
			algorithm: LATE,
			market: 21,
			side: 1,
			price: "1",
			shares: "1",
			postOnly: true,
			observedAgoMs: 40 * DAY,
		});
		try {
			await appClient`ALTER TABLE poly_copy_trade_fills DISABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg`;
			try {
				await seed.insert(polyCopyTradeFills).values(nullFill);
			} finally {
				await appClient`ALTER TABLE poly_copy_trade_fills ENABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg`;
			}
			const refused = await read(OWNER_A, q({ algorithm_id: LATE }));
			if (refused.status !== "ok") throw new Error("read failed");
			expect(refused.data.settled.lookback_complete).toBe(false);
			expect(refused.data.settled.net_pnl_usdc).toBeNull();
		} finally {
			await appClient`ALTER TABLE poly_copy_trade_fills ENABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg`;
			await seed
				.delete(polyCopyTradeFills)
				.where(sql`${polyCopyTradeFills.fillId} = ${nullFill.fillId}`);
		}
	});

	it("requires deterministic effective collations for both condition expressions", async () => {
		const result = await getSeedDb().execute(sql`
			SELECT fc.collisdeterministic AS fill_deterministic, oc.collisdeterministic AS outcome_deterministic
			FROM poly_copy_trade_fills f, poly_market_outcomes o, pg_collation fc, pg_collation oc
			WHERE oc.oid = pg_collation_for(lower(o.condition_id))::regcollation
				AND fc.oid = pg_collation_for(lower(COALESCE(NULLIF(f.attributes->>'condition_id', ''), regexp_replace(f.market_id, '^prediction-market:polymarket:', ''))))::regcollation
				AND f.billing_account_id = ${ACCOUNT_A} AND o.condition_id = ${condition(1)} LIMIT 1
		`);
		const rows = Array.isArray(result) ? result : result.rows;
		expect(rows[0]).toMatchObject({
			fill_deterministic: true,
			outcome_deterministic: true,
		});
	});

	it("keeps outcome upserts and resolution transitions intact", async () => {
		const seed = getSeedDb();
		const row = outcome(20, 1, "unknown", null);
		try {
			await seed.insert(polyMarketOutcomes).values(row);
			await seed
				.insert(polyMarketOutcomes)
				.values({ ...row, outcome: "winner", resolvedAt: new Date(NOW - DAY) })
				.onConflictDoUpdate({
					target: [polyMarketOutcomes.conditionId, polyMarketOutcomes.tokenId],
					set: { outcome: "winner", resolvedAt: new Date(NOW - DAY) },
				});
			const found = await seed
				.select()
				.from(polyMarketOutcomes)
				.where(sql`${polyMarketOutcomes.conditionId} = ${condition(20)}`);
			expect(found).toHaveLength(1);
			expect(found[0]).toMatchObject({
				outcome: "winner",
				resolvedAt: new Date(NOW - DAY),
			});
		} finally {
			await seed
				.delete(polyMarketOutcomes)
				.where(sql`${polyMarketOutcomes.conditionId} = ${condition(20)}`);
		}
	});

	it("uses the resolution and scoped digest indexes with APP-role fixture data", async () => {
		const seed = getSeedDb();
		const account = required(scenarioAccounts[OLD_ONLY]);
		const owner = required(scenarioOwners[account]);
		const fillPrefix = `pnl-plan-fill-${tag}-`;
		const outcomePrefix = `pnl-plan-outcome-${tag}-`;
		try {
			await seed.execute(sql`
				INSERT INTO poly_market_outcomes (condition_id, token_id, outcome, resolved_at)
				SELECT ${outcomePrefix} || n, 'plan-token', 'winner', ${new Date(NOW - 90 * DAY).toISOString()}::timestamptz
				FROM generate_series(1, 15000) n
			`);
			// Add in-window non-matching candidates; physical probe order is not assumed.
			await seed.execute(sql`
				INSERT INTO poly_market_outcomes (condition_id, token_id, outcome, resolved_at)
				SELECT ${outcomePrefix} || 'window-' || n, 'plan-token', 'winner', ${new Date(NOW - 6 * DAY).toISOString()}::timestamptz
				FROM generate_series(1, 200) n
			`);
			await seed.execute(sql`
				INSERT INTO poly_copy_trade_fills (billing_account_id, created_by_user_id, target_id, fill_id, market_id, observed_at, client_order_id, status, mode, algorithm_id, algorithm_version_id, config_hash, input_snapshot_id, assignment_id, correlation_id, shares, attributes)
				SELECT f.billing_account_id, f.created_by_user_id, f.target_id, ${fillPrefix} || n, ${fillPrefix} || n,
					${new Date(NOW - 60 * DAY).toISOString()}::timestamptz, ${fillPrefix} || n, 'filled', f.mode, f.algorithm_id,
					f.algorithm_version_id, f.config_hash, f.input_snapshot_id, f.assignment_id, f.correlation_id, 1,
					jsonb_set(f.attributes, '{condition_id}', to_jsonb((${fillPrefix} || n)::text))
				FROM poly_copy_trade_fills f CROSS JOIN generate_series(1, 15000) n
				WHERE f.billing_account_id = ${account} AND f.market_id = 'unrelated'
			`);
			await getAppDb().execute(sql`ANALYZE poly_market_outcomes`);
			await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);
			const manifest = JSON.parse(
				readFileSync(
					new URL(
						"../../../src/adapters/server/db/migrations/0122_hydration-indexes.json",
						import.meta.url,
					),
					"utf8",
				),
			) as Array<{ name: string; definition: string }>;
			const diagnostics = await getAppDb().$client.begin(async (tx) => {
				await tx`SELECT set_config('app.current_user_id', ${owner}, true)`;
				const indexes =
					await tx`SELECT c.relname AS name, i.indisvalid, i.indisready, i.indislive, pg_get_indexdef(i.indexrelid) AS definition FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname IN ('poly_copy_trade_fills_pnl_completeness_idx', 'poly_copy_trade_fills_pnl_digest_null_idx', 'poly_market_outcomes_pnl_resolution_idx') ORDER BY c.relname`;
				const roleAndRls =
					await tx`SELECT current_user AS role, c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c WHERE c.oid IN ('poly_copy_trade_fills'::regclass, 'poly_market_outcomes'::regclass) ORDER BY c.relname`;
				const stageA =
					await tx`SELECT (SELECT count(*)::int FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid WHERE a.attrelid = 'poly_copy_trade_fills'::regclass AND a.attname = 'pnl_condition_digest' AND NOT a.attisdropped AND t.typname = 'text') AS column_ready, (SELECT count(*)::int FROM pg_trigger g WHERE g.tgrelid = 'poly_copy_trade_fills'::regclass AND g.tgname = 'poly_copy_trade_fills_pnl_digest_trg' AND NOT g.tgisinternal AND g.tgenabled IN ('O', 'A')) AS trigger_ready`;
				const counts =
					await tx`SELECT (SELECT count(*) FROM poly_copy_trade_fills WHERE billing_account_id = ${account}) AS account_fills, (SELECT count(*) FROM poly_copy_trade_fills WHERE fill_id LIKE ${`${fillPrefix}%`}) AS fixture_fills, (SELECT count(*) FROM poly_market_outcomes WHERE condition_id LIKE ${`${outcomePrefix}%`}) AS fixture_outcomes, (SELECT count(*) FROM poly_market_outcomes WHERE condition_id LIKE ${`${outcomePrefix}%`} AND resolved_at >= ${WINDOW_START}::timestamptz AND resolved_at < ${WINDOW_END}::timestamptz) AS fixture_window_outcomes`;
				const server =
					await tx`SELECT version() AS version, current_user AS role, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
				const functions =
					await tx`SELECT p.oid::regprocedure::text AS signature, p.provolatile, p.proparallel, p.proisstrict, p.proleakproof FROM pg_proc p WHERE p.oid IN (to_regprocedure('lower(text)'), to_regprocedure('regexp_replace(text,text,text)'), to_regprocedure('jsonb_object_field_text(jsonb,text)'), to_regprocedure('md5(text)'), to_regprocedure('texteq(text,text)')) ORDER BY signature`;
				const stats =
					await tx`SELECT c.relname, c.reltuples, s.n_live_tup, s.last_analyze, s.last_autoanalyze FROM pg_class c LEFT JOIN pg_stat_all_tables s ON s.relid = c.oid WHERE c.oid IN ('poly_copy_trade_fills'::regclass, 'poly_market_outcomes'::regclass) ORDER BY c.relname`;
				return {
					indexes,
					roleAndRls,
					stageA,
					counts,
					server,
					functions,
					stats,
				};
			});
			console.info(
				"P&L fixture index and role diagnostics:",
				JSON.stringify(diagnostics).slice(0, 8_000),
			);
			expect(diagnostics.indexes).toHaveLength(3);
			for (const index of diagnostics.indexes) {
				const expected = manifest.find((entry) => entry.name === index.name);
				expect(expected).toBeDefined();
				expect(index).toMatchObject({
					indisvalid: true,
					indisready: true,
					indislive: true,
					definition: expected?.definition,
				});
			}
			expect(diagnostics.server[0]).toMatchObject({
				role: "app_apptest",
				rolbypassrls: false,
			});
			expect(diagnostics.roleAndRls).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						relname: "poly_copy_trade_fills",
						relrowsecurity: true,
						relforcerowsecurity: true,
					}),
					expect.objectContaining({
						relname: "poly_market_outcomes",
						relrowsecurity: false,
					}),
				]),
			);
			expect(diagnostics.stageA[0]).toMatchObject({
				column_ready: 1,
				trigger_ready: 1,
			});
			const scenarios = [
				{
					label: "late-match",
					algorithm: MAKER,
					expectedComplete: false,
					nonEmpty: true,
					minCoverageLoops: 1,
					moveOldMatchOutOfWindow: false,
				},
				{
					label: "no-match",
					algorithm: MAKER,
					expectedComplete: true,
					nonEmpty: true,
					minCoverageLoops: 200,
					moveOldMatchOutOfWindow: true,
				},
				{
					label: "empty-partition",
					algorithm: LATE,
					expectedComplete: true,
					nonEmpty: false,
					minCoverageLoops: 0,
					moveOldMatchOutOfWindow: false,
				},
			] as const;
			const planFailures: string[] = [];
			for (const scenario of scenarios) {
				const {
					label,
					algorithm,
					expectedComplete,
					nonEmpty,
					minCoverageLoops,
					moveOldMatchOutOfWindow,
				} = scenario;
				try {
					if (moveOldMatchOutOfWindow) {
						await seed.execute(sql`
							UPDATE poly_market_outcomes
							SET resolved_at = ${new Date(NOW - 90 * DAY).toISOString()}::timestamptz
							WHERE condition_id = ${condition(12)}
						`);
						await getAppDb().execute(sql`ANALYZE poly_market_outcomes`);
					}
					const compiled = new PgDialect().sqlToQuery(
						algorithmNetPnlSelect({
							accountId: account,
							algorithmId: algorithm,
							windowStart: WINDOW_START,
							windowEnd: WINDOW_END,
							lookbackStart: new Date(
								Date.parse(WINDOW_START) - 30 * DAY,
							).toISOString(),
						}),
					);
					// ANALYZE alone cannot pin the plan; with seqscan off a Seq Scan appears only when no index path exists (bug.5241). Mutant plans pass forceIndex=false: they must keep the
					// planner's own choice so verifyPlan still rejects them.
					const explain = (query: string, forceIndex = true) =>
						getAppDb().$client.begin(async (tx) => {
							await tx`SELECT set_config('app.current_user_id', ${owner}, true)`;
							if (forceIndex) await tx`SET LOCAL enable_seqscan = off`;
							return tx.unsafe(
								`EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${query}`,
								compiled.params as never[],
							);
						});
					type PlanNode = {
						"Node Type": string;
						"Relation Name"?: string;
						Output?: string[];
						Alias?: string;
						"Subplan Name"?: string;
						"Join Filter"?: string;
						"Hash Cond"?: string;
						"Merge Cond"?: string;
						"Rows Removed by Filter"?: number;
						"Rows Removed by Join Filter"?: number;
						"Startup Cost"?: number;
						"Total Cost"?: number;
						"Shared Hit Blocks"?: number;
						"Shared Read Blocks"?: number;
						"Shared Dirtied Blocks"?: number;
						"Shared Written Blocks"?: number;
						"Temp Read Blocks"?: number;
						"Temp Written Blocks"?: number;
						"Index Name"?: string;
						"Index Cond"?: string;
						Filter?: string;
						"Actual Rows": number;
						"Actual Loops": number;
						Plans?: PlanNode[];
					};
					const verifyPlan = (plan: Awaited<ReturnType<typeof explain>>) => {
						const root = (
							plan[0] as unknown as { "QUERY PLAN": Array<{ Plan: PlanNode }> }
						)["QUERY PLAN"][0].Plan;
						const walk = (node: PlanNode): PlanNode[] => [
							node,
							...(node.Plans ?? []).flatMap(walk),
						];
						const nodes = walk(root);
						expect(root["Actual Rows"]).toBe(1);
						const seqScans = nodes.filter(
							(node) =>
								node["Node Type"] === "Seq Scan" &&
								(node["Relation Name"] === "poly_copy_trade_fills" ||
									node["Relation Name"] === "poly_market_outcomes"),
						);
						expect(seqScans).toHaveLength(0);
						const resolution = nodes.filter(
							(node) =>
								node["Index Name"] ===
								"poly_market_outcomes_pnl_resolution_idx",
						);
						expect(resolution.length).toBeGreaterThan(0);
						expect(
							resolution.some(
								(node) =>
									/resolved_at.*>=/.test(node["Index Cond"] ?? "") &&
									/resolved_at.*</.test(node["Index Cond"] ?? ""),
							),
						).toBe(true);
						const completenessScans = nodes.filter(
							(node) =>
								node["Index Name"] ===
									"poly_copy_trade_fills_pnl_completeness_idx" &&
								/observed_at\s*</.test(node["Index Cond"] ?? "") &&
								!/observed_at\s*>=/.test(node["Index Cond"] ?? ""),
						);
						expect(completenessScans.length).toBeGreaterThanOrEqual(2);
						for (const scan of completenessScans) {
							const access = scan["Index Cond"] ?? "";
							expect(access).toMatch(/billing_account_id/);
							expect(access).toMatch(/algorithm_id/);
							expect(access).toMatch(/observed_at.*</);
						}
						const probes = completenessScans.filter((node) =>
							/pnl_condition_digest\s*=/.test(node["Index Cond"] ?? ""),
						);
						if (nonEmpty) {
							// Non-empty 15k-row history (both late-match and no-match) must probe by digest on both completeness branches.
							expect(probes.length).toBeGreaterThanOrEqual(2);
							expect(
								probes.filter((node) => node["Actual Loops"] > 0).length,
							).toBeGreaterThanOrEqual(2);
							expect(
								probes.some((node) => node["Actual Loops"] >= minCoverageLoops),
							).toBe(true);
							for (const probe of probes) {
								expect(probe.Filter ?? "").toMatch(/condition_id/);
								expect(probe.Filter ?? "").toMatch(/lower/);
							}
						} else {
							// Separate empty-partition fast path (e.g. poly.late-settle) may Hash/Merge-Join the 0-row scan.
							expect(probes.length).toBeGreaterThanOrEqual(1);
							expect(
								completenessScans.some((node) => node["Actual Loops"] > 0),
							).toBe(true);
							const joinConds = nodes
								.filter((node) =>
									["Hash Join", "Merge Join"].includes(node["Node Type"]),
								)
								.map(
									(node) =>
										`${node["Hash Cond"] ?? ""} ${node["Merge Cond"] ?? ""} ${node["Join Filter"] ?? ""}`,
								);
							expect(
								probes.length >= 2 ||
									joinConds.some(
										(cond) =>
											/pnl_condition_digest/.test(cond) &&
											/lower/.test(cond) &&
											/condition_id/.test(cond),
									),
							).toBe(true);
						}
						const nullCheck = nodes.filter(
							(node) =>
								(node["Index Name"] ===
									"poly_copy_trade_fills_pnl_completeness_idx" &&
									/pnl_condition_digest IS NULL/.test(
										node["Index Cond"] ?? "",
									)) ||
								node["Index Name"] ===
									"poly_copy_trade_fills_pnl_digest_null_idx",
						);
						expect(nullCheck.length).toBeGreaterThanOrEqual(1);
					};
					const legitimatePlan = await explain(compiled.sql);
					let legitimatePassed = false;
					try {
						verifyPlan(legitimatePlan);
						legitimatePassed = true;
					} catch (error) {
						// Bounded fixture-only diagnostics identify the actual planner choice in CI.
						const root = (
							legitimatePlan[0] as unknown as {
								"QUERY PLAN": Array<{ Plan: PlanNode }>;
							}
						)["QUERY PLAN"][0].Plan;
						const summarize = (node: PlanNode): unknown[] => [
							{
								type: node["Node Type"],
								output: node.Output,
								alias: node.Alias,
								subplan: node["Subplan Name"],
								joinFilter: node["Join Filter"],
								hashCondition: node["Hash Cond"],
								removed: node["Rows Removed by Filter"],
								removedJoin: node["Rows Removed by Join Filter"],
								startupCost: node["Startup Cost"],
								totalCost: node["Total Cost"],
								sharedHit: node["Shared Hit Blocks"],
								sharedRead: node["Shared Read Blocks"],
								sharedDirtied: node["Shared Dirtied Blocks"],
								sharedWritten: node["Shared Written Blocks"],
								tempRead: node["Temp Read Blocks"],
								tempWritten: node["Temp Written Blocks"],
								index: node["Index Name"],
								condition: node["Index Cond"],
								filter: node.Filter,
								rows: node["Actual Rows"],
								loops: node["Actual Loops"],
							},
							...(node.Plans ?? []).flatMap(summarize),
						];
						console.error(
							`P&L fixture plan (${label}:${algorithm}):`,
							JSON.stringify(summarize(root)).slice(0, 24_000),
						);
						planFailures.push(`${label}(${algorithm}): ${String(error)}`);
					}
					if (legitimatePassed && nonEmpty) {
						// Mutate only one digest equality at a time; the exact equality remains.
						const digest =
							/AND old\.pnl_condition_digest = (md5\(c\.condition_id\)|cand\.condition_digest)/g;
						const matches = [...compiled.sql.matchAll(digest)];
						expect(matches).toHaveLength(2);
						for (const target of [
							"md5(c.condition_id)",
							"cand.condition_digest",
						]) {
							const mutant = compiled.sql.replace(
								digest,
								(match, rhs: string) => (rhs === target ? "" : match),
							);
							expect(mutant).not.toBe(compiled.sql);
							const mutantPlan = await explain(mutant, false);
							expect(() => verifyPlan(mutantPlan)).toThrow();
						}
					}
					const result = await read(
						owner,
						q({ billing_account_id: account, algorithm_id: algorithm }),
					);
					if (result.status !== "ok")
						throw new Error("plan fixture read failed");
					expect(result.data.settled.lookback_complete).toBe(expectedComplete);
				} catch (error) {
					planFailures.push(`${label}(${algorithm}): ${String(error)}`);
				} finally {
					if (moveOldMatchOutOfWindow) {
						await seed.execute(sql`
							UPDATE poly_market_outcomes
							SET resolved_at = ${new Date(NOW - DAY).toISOString()}::timestamptz
							WHERE condition_id = ${condition(12)}
						`);
						await getAppDb().execute(sql`ANALYZE poly_market_outcomes`);
					}
				}
			}
			if (planFailures.length)
				throw new Error(
					`P&L plan assertions failed: ${planFailures.join("; ")}`,
				);
		} finally {
			await seed.execute(
				sql`DELETE FROM poly_copy_trade_fills WHERE fill_id LIKE ${`${fillPrefix}%`}`,
			);
			await seed.execute(
				sql`DELETE FROM poly_market_outcomes WHERE condition_id LIKE ${`${outcomePrefix}%`}`,
			);
		}
	}, 60_000);

	it("fails the capability read when its bounded statement times out", async () => {
		expect((await read(OWNER_A, q())).status).toBe("ok");
		await getSeedDb().transaction(async (tx) => {
			await tx.execute(
				sql`LOCK TABLE poly_copy_trade_fills IN ACCESS EXCLUSIVE MODE`,
			);
			const started = performance.now();
			const result = await read(OWNER_A, q());
			const elapsedMs = performance.now() - started;
			expect(result.status).toBe("failed");
			expect(elapsedMs).toBeGreaterThanOrEqual(4_000);
			expect(elapsedMs).toBeLessThan(12_000);
		});
		expect((await read(OWNER_A, q())).status).toBe("ok");
	}, 15_000);

	it("reports an actual statement timeout through the node-ai calculator", async () => {
		const seed = getSeedDb();
		const grantId = await seedAccountGrant(seed, {
			principalId: NODE_AI_PRINCIPAL_ID,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
		});
		try {
			const calculator = createAlgorithmNetPnlCalculator({
				read: createNodeAiAlgorithmNetPnlReader({ db: getAppDb, log }),
			});
			await seed.transaction(async (tx) => {
				await tx.execute(
					sql`LOCK TABLE poly_copy_trade_fills IN ACCESS EXCLUSIVE MODE`,
				);
				const result = await calculator.compute(
					{
						billing_account_id: ACCOUNT_A,
						algorithm_id: MAKER,
						days: 7,
						output: "net_pnl",
					},
					{
						window: { start: WINDOW_START, end: WINDOW_END },
						signal: new AbortController().signal,
						budget: ALGORITHM_NET_PNL_BUDGET,
						read: (source) =>
							source(new AbortController().signal, ALGORITHM_NET_PNL_BUDGET),
					},
				);
				expect(result).toMatchObject({
					complete: false,
					reason: "source_timeout",
				});
			});
		} finally {
			await seed.execute(sql`DELETE FROM agent_roles WHERE id = ${grantId}`);
		}
	}, 15_000);

	it("uses a half-open resolution window for old-only candidates", async () => {
		for (const [algorithm, complete] of [
			[AT_START, false],
			[AT_END, true],
			[BEFORE, true],
		] as const) {
			const result = await read(OWNER_A, q({ algorithm_id: algorithm }));
			if (result.status !== "ok") throw new Error("read failed");
			expect(result.data.settled.lookback_complete).toBe(complete);
		}
	});

	it("uses newest physical held-token rows and their maximum resolution time", async () => {
		const inside = await read(OWNER_A, q({ algorithm_id: TIMING }));
		const outside = await read(OWNER_A, q({ algorithm_id: TIMING_OLD }));
		if (inside.status !== "ok" || outside.status !== "ok")
			throw new Error("read failed");
		// Market 19: newest token 1 is before start, token 2 is at start. Max=start,
		// so both fills count: 2 payout - 1.5 cost = 0.5. Using the older
		// physical sibling at end or min(resolved_at) would wrongly exclude it.
		expect(inside.data.settled).toMatchObject({
			markets: 1,
			fills: 2,
			lookback_complete: true,
			net_pnl_usdc: 0.5,
		});
		// Market 18: newest token 1 is at end, so max=end excludes the market.
		// Its earlier physical row at start still makes the global old-fill probe
		// refuse conservatively. Restricting that probe to newest rows would miss it.
		expect(outside.data.settled).toMatchObject({
			markets: 0,
			fills: 0,
			lookback_truncated: 0,
			lookback_complete: false,
			net_pnl_usdc: null,
		});
	});

	it("refuses what it cannot know: an outcome conflict, a truncated lookback; counts a stamped paper zero fee", async () => {
		const conflict = await read(OWNER_A, q({ algorithm_id: CONFLICT }));
		const old = await read(OWNER_A, q({ algorithm_id: OLD }));
		const paper = await read(OWNER_A, q({ algorithm_id: PAPER }));
		if (
			conflict.status !== "ok" ||
			old.status !== "ok" ||
			paper.status !== "ok"
		)
			throw new Error("read failed");
		expect(conflict.data.settled).toMatchObject({
			markets: 2,
			outcome_conflicts: 2,
			net_pnl_usdc: null,
		});
		expect(old.data.settled).toMatchObject({
			markets: 1,
			fills: 1,
			lookback_truncated: 1,
			lookback_complete: false,
			net_pnl_usdc: null,
		});
		// 5 shares × 1 − 5 × 0.40 cost, fee 0.
		expect(paper.data.settled).toMatchObject({
			maker_fills: 1,
			unknown_fee_fills: 0,
			net_pnl_usdc: 3,
		});
		expect(paper.data.modes).toEqual(["paper"]);
		const requote = await read(OWNER_A, q({ algorithm_id: REQUOTE }));
		if (requote.status !== "ok") throw new Error("read failed");
		// 2 shares × 1 − 1.00 cost: an unfilled requote older than the lookback changes nothing.
		expect(requote.data.settled).toMatchObject({
			markets: 1,
			fills: 1,
			lookback_truncated: 0,
			lookback_complete: true,
			net_pnl_usdc: 1,
		});
	});

	it("a market resolved outside the window does not count", async () => {
		const result = await read(
			OWNER_A,
			q({
				window_start: new Date(NOW - 12 * DAY).toISOString(),
				window_end: new Date(NOW - 9 * DAY).toISOString(),
			}),
		);
		expect(result.status).toBe("ok");
		if (result.status !== "ok") return;
		expect(result.data.settled).toMatchObject({
			markets: 1,
			fills: 1,
			net_pnl_usdc: 2,
		});
	});

	it("the owner and an approved agent read the same; a stranger and another tenant get the denial", async () => {
		const owner = await read(OWNER_A, q());
		const agent = await read(DELEGATE, q());
		if (owner.status !== "ok" || agent.status !== "ok")
			throw new Error("read failed");
		expect({ ...agent.data, read_at: "x" }).toEqual({
			...owner.data,
			read_at: "x",
		});
		expect((await read(STRANGER, q())).status).toBe("denied");
		expect((await read(OWNER_B, q())).status).toBe("denied");
		expect((await read(OWNER_A, q({ algorithm_id: "Not An Id" }))).status).toBe(
			"invalid_input",
		);
	});

	it("node-ai is authority_unavailable without a grant and reads the same aggregate with one", async () => {
		const reader = createNodeAiAlgorithmNetPnlReader({ db: getAppDb, log });
		const request = {
			billingAccountId: ACCOUNT_A,
			algorithmId: MAKER,
			windowStart: WINDOW_START,
			windowEnd: WINDOW_END,
		};
		expect(await reader(request)).toEqual({ status: "authority_unavailable" });
		const seed = getSeedDb();
		const grantId = await seedAccountGrant(seed, {
			principalId: NODE_AI_PRINCIPAL_ID,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		});
		let otherGrantId: string | undefined;
		try {
			const result = await reader(request);
			expect(result.status).toBe("ok");
			if (result.status !== "ok") return;
			expect(result.aggregate.settled.net_pnl_usdc).toBe(-1.1);
			expect(await reader(request)).toEqual(result);
			await seed.execute(
				sql`UPDATE agent_roles SET revoked_at = now() WHERE id = ${grantId}`,
			);
			expect(await reader(request)).toEqual({
				status: "authority_unavailable",
			});
			await seed.execute(
				sql`UPDATE agent_roles SET revoked_at = NULL, granted_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = ${grantId}`,
			);
			expect(await reader(request)).toEqual({
				status: "authority_unavailable",
			});
			await seed.execute(
				sql`UPDATE agent_roles SET expires_at = '2099-01-01' WHERE id = ${grantId}`,
			);
			expect(await reader(request)).toEqual(result);
			expect(await reader({ ...request, billingAccountId: ACCOUNT_B })).toEqual(
				{ status: "authority_unavailable" },
			);
			const otherAlgorithm = await reader({ ...request, algorithmId: LATE });
			expect(otherAlgorithm.status).toBe("ok");
			if (otherAlgorithm.status === "ok")
				expect(otherAlgorithm.aggregate.algorithm_id).toBe(LATE);
			const otherWindowStart = new Date(NOW - 12 * DAY).toISOString();
			const otherWindowEnd = new Date(NOW - 9 * DAY).toISOString();
			const otherWindow = await reader({
				...request,
				windowStart: otherWindowStart,
				windowEnd: otherWindowEnd,
			});
			expect(otherWindow.status).toBe("ok");
			if (otherWindow.status === "ok")
				expect(otherWindow.aggregate.settled.net_pnl_usdc).toBe(2);
			await seed.execute(
				sql`UPDATE agent_roles SET revoked_at = now() WHERE id = ${grantId}`,
			);
			otherGrantId = await seedAccountGrant(seed, {
				principalId: NODE_AI_PRINCIPAL_ID,
				accountId: ACCOUNT_B,
				approvedBy: OWNER_B,
				expiresAt: new Date("2099-01-01T00:00:00.000Z"),
			});
			expect(await reader(request)).toEqual({
				status: "authority_unavailable",
			});
			const otherAccount = await reader({
				...request,
				billingAccountId: ACCOUNT_B,
			});
			expect(otherAccount.status).toBe("ok");
			if (otherAccount.status === "ok")
				expect(otherAccount.aggregate.billing_account_id).toBe(ACCOUNT_B);
		} finally {
			await seed.execute(
				sql`DELETE FROM agent_roles WHERE id = ${grantId} OR id = ${otherGrantId ?? grantId}`,
			);
		}
	});

	describe("self-healing fee provenance and 0125 partial index (bug.5162)", () => {
		it("builds and verifies poly_copy_trade_fills_fee_provenance_missing_idx via prepareHydrationIndexes", async () => {
			const client = await getAppDb().$client.reserve();
			const folder = fileURLToPath(
				new URL("../../../src/adapters/server/db/migrations", import.meta.url),
			);
			const entries = JSON.parse(
				readFileSync(`${folder}/0125_hydration-indexes.json`, "utf8"),
			) as Array<{ name: string; definition: string; ddlHash: string }>;
			const statements = readFileSync(
				`${folder}/0125_goofy_onslaught.sql`,
				"utf8",
			).split("--> statement-breakpoint");
			try {
				for (const entry of entries) {
					await client.unsafe(`DROP INDEX CONCURRENTLY public."${entry.name}"`);
				}
				await prepareHydrationIndexes(client, folder);
				for (const entry of entries) {
					const [state] = await client`
						SELECT i.indisvalid, i.indisready, i.indislive,
							pg_get_indexdef(i.indexrelid) AS definition,
							obj_description(i.indexrelid, 'pg_class') AS marker
						FROM pg_index i
						WHERE i.indexrelid = to_regclass(${`public.${entry.name}`})
					`;
					expect(state).toMatchObject({
						indisvalid: true,
						indisready: true,
						indislive: true,
						definition: entry.definition,
						marker: `poly-murmur:bug.5162:${entry.ddlHash}`,
					});
				}
				await prepareHydrationIndexes(client, folder);
			} finally {
				for (const statement of statements) {
					if (statement.trim()) await client.unsafe(statement);
				}
				await prepareHydrationIndexes(client, folder);
				await client`RESET lock_timeout`;
				await client`RESET statement_timeout`;
				client.release();
			}
		}, 60_000);

		it("uses poly_copy_trade_fills_fee_provenance_missing_idx in EXPLAIN, rotates ready accounts without starvation, and enforces serviceDb lock guards", async () => {
			const seed = getSeedDb();
			const silentLogger = pino({ enabled: false });
			const ledger = createOrderLedger({
				db: seed as unknown as PostgresJsDatabase<Record<string, unknown>>,
				makerReadConcurrency: 1,
				readDb: seed as unknown as PostgresJsDatabase<Record<string, unknown>>,
				hotDb: seed as unknown as PostgresJsDatabase<Record<string, unknown>>,
				logger: silentLogger,
				resolveExecutionMode: async () => "live",
			});

			const ownerIds = Array.from({ length: 12 }, () => randomUUID());
			const accountIds = Array.from({ length: 12 }, () => randomUUID()).sort();
			const acctAt = (idx: number): string => {
				const v = accountIds[idx];
				if (!v) throw new Error(`missing accountIds[${idx}]`);
				return v;
			};
			const ownerAt = (idx: number): string => {
				const v = ownerIds[idx];
				if (!v) throw new Error(`missing ownerIds[${idx}]`);
				return v;
			};
			const listMissingFn = ledger.listLiveFillsMissingFeeProvenance;
			const recordProvFn = ledger.recordLiveFillFeeProvenance;
			const recordRetryFn = ledger.recordLiveFillFeeProvenanceRetry;
			if (!listMissingFn || !recordProvFn || !recordRetryFn) {
				throw new Error("OrderLedger provenance methods missing");
			}
			const mktCond = `0x${tag}5162${"1".repeat(48)}`;

			try {
				await seed.insert(users).values(
					ownerIds.map((id) => ({
						id,
						name: `prov-${id}`,
						walletAddress: hex40(),
					})),
				);
				await seed.insert(billingAccounts).values(
					accountIds.map((id, i) => ({
						id,
						ownerUserId: ownerAt(i),
						balanceCredits: 0n,
					})),
				);

				// Seed 600 non-matching historical rows first so PG planner reflects realistic heap cost.
				await seed.execute(sql`
					INSERT INTO poly_copy_trade_fills (billing_account_id, created_by_user_id, target_id, fill_id, market_id, observed_at, client_order_id, order_id, status, mode, algorithm_id, algorithm_version_id, config_hash, input_snapshot_id, assignment_id, correlation_id, price, shares, fees_usdc, attributes)
					SELECT ${accountIds[0]}, ${ownerIds[0]}, ${TARGET}, ${`noise-${tag}-`} || n, ${`prediction-market:polymarket:${mktCond}`},
						now() - interval '2 days', ${`noise-coid-${tag}-`} || n, ${`noise-ord-${tag}-`} || n, 'filled', 'live', ${MAKER}, ${hash()}, ${hash()}, ${hash()}, ${`assign-${tag}`}, ${`corr-noise-${tag}-`} || n, 0.5, 5, 0,
						'{"post_only": true}'::jsonb
					FROM generate_series(1, 600) n
				`);

				await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);

				// 1) Empty steady-state EXPLAIN must use partial index with zero Seq Scan.
				const dialect = new PgDialect();
				const nowIso = new Date().toISOString();
				const step2Empty = dialect.sqlToQuery(
					sql`SELECT client_order_id FROM ${polyCopyTradeFills}
						WHERE ${polyCopyTradeFills.billingAccountId} = ${acctAt(11)}
							AND ${missingLiveFillFeeProvenance}
							AND ${feeProvenanceRetryReadySql(nowIso)}
						ORDER BY ${desc(polyCopyTradeFills.observedAt)}, ${desc(polyCopyTradeFills.clientOrderId)}
						LIMIT 10`,
				);
				// ANALYZE alone cannot pin the plan; with seqscan off a Seq Scan appears only when no index path exists (bug.5241).
				const emptyPlanRaw = await seed.$client.begin(async (tx) => {
					await tx`SET LOCAL enable_seqscan = off`;
					return tx.unsafe(
						`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${step2Empty.sql}`,
						step2Empty.params as never[],
					);
				});
				const extractRootPlan = (raw: unknown): Record<string, unknown> => {
					const plan = (
						raw as Array<{
							"QUERY PLAN"?: Array<{ Plan?: Record<string, unknown> }>;
						}>
					)[0]?.["QUERY PLAN"]?.[0]?.Plan;
					if (!plan) throw new Error("missing EXPLAIN root Plan");
					return plan;
				};
				const walkPlan = (
					node: Record<string, unknown>,
				): Array<Record<string, unknown>> => [
					node,
					...(
						(node.Plans as Array<Record<string, unknown>> | undefined) ?? []
					).flatMap(walkPlan),
				];
				const emptyNodes = walkPlan(extractRootPlan(emptyPlanRaw));
				expect(
					emptyNodes.some(
						(n) =>
							n["Index Name"] ===
							"poly_copy_trade_fills_fee_provenance_missing_idx",
					),
				).toBe(true);
				expect(
					emptyNodes.some(
						(n) =>
							n["Node Type"] === "Seq Scan" &&
							n["Relation Name"] === "poly_copy_trade_fills",
					),
				).toBe(false);

				const step1Empty = dialect.sqlToQuery(
					sql`SELECT DISTINCT ${polyCopyTradeFills.billingAccountId} FROM ${polyCopyTradeFills}
						WHERE ${missingLiveFillFeeProvenance}
							AND ${feeProvenanceRetryReadySql(nowIso)}
						ORDER BY ${polyCopyTradeFills.billingAccountId}
						LIMIT 10`,
				);
				// ANALYZE alone cannot pin the plan; with seqscan off a Seq Scan appears only when no index path exists (bug.5241).
				const step1PlanRaw = await seed.$client.begin(async (tx) => {
					await tx`SET LOCAL enable_seqscan = off`;
					return tx.unsafe(
						`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${step1Empty.sql}`,
						step1Empty.params as never[],
					);
				});
				const step1Nodes = walkPlan(extractRootPlan(step1PlanRaw));
				expect(
					step1Nodes.some(
						(n) =>
							n["Index Name"] ===
							"poly_copy_trade_fills_fee_provenance_missing_idx",
					),
				).toBe(true);
				expect(
					step1Nodes.some(
						(n) =>
							n["Node Type"] === "Seq Scan" &&
							n["Relation Name"] === "poly_copy_trade_fills",
					),
				).toBe(false);

				const preExistingEligible = await seed
					.selectDistinct({
						billingAccountId: polyCopyTradeFills.billingAccountId,
					})
					.from(polyCopyTradeFills)
					.where(missingLiveFillFeeProvenance);
				const preExistingAccountIds = preExistingEligible.map(
					(r) => r.billingAccountId,
				);

				// Seed 12 accounts: acct[0] excluded (no_connection), acct[1] in future backoff,
				// acct[2..11] ready (with acct[5] holding a poisoned non-UTC retry stamp that CASE must treat as ready),
				// plus 1 exhausted, 1 paper, 1 null shares, 1 positive fee row.
				const baseRows = [
					...accountIds.map((acctId, idx) => ({
						billingAccountId: acctId,
						createdByUserId: ownerAt(idx),
						targetId: TARGET,
						fillId: `prov-${tag}-${idx}`,
						marketId: `prediction-market:polymarket:${mktCond}`,
						observedAt: new Date(NOW - (idx + 1) * 60_000),
						clientOrderId: `prov-coid-${tag}-${idx}`,
						orderId: `prov-ord-${tag}-${idx}`,
						status: "filled",
						mode: "live",
						algorithmId: MAKER,
						algorithmVersionId: hash(),
						configHash: hash(),
						inputSnapshotId: hash(),
						assignmentId: `assign-${tag}`,
						correlationId: `corr-prov-${tag}-${idx}`,
						price: "0.45",
						shares: "10",
						feesUsdc: null as string | null,
						attributes:
							idx === 1
								? {
										condition_id: mktCond,
										token_id: token(99, 1),
										side: "BUY",
										fee_provenance_next_retry_at: new Date(
											NOW + 10 * 60_000,
										).toISOString(),
									}
								: idx === 5
									? {
											condition_id: mktCond,
											token_id: token(99, 1),
											side: "BUY",
											fee_provenance_next_retry_at: "not-a-timestamp",
										}
									: {
											condition_id: mktCond,
											token_id: token(99, 1),
											side: "BUY",
										},
					})),
					{
						billingAccountId: acctAt(2),
						createdByUserId: ownerAt(2),
						targetId: TARGET,
						fillId: `prov-paper-${tag}`,
						marketId: `prediction-market:polymarket:${mktCond}`,
						observedAt: new Date(NOW - 30_000),
						clientOrderId: `prov-coid-paper-${tag}`,
						orderId: `prov-ord-paper-${tag}`,
						status: "filled",
						mode: "paper",
						algorithmId: MAKER,
						algorithmVersionId: hash(),
						configHash: hash(),
						inputSnapshotId: hash(),
						assignmentId: `assign-${tag}`,
						correlationId: `corr-prov-paper-${tag}`,
						price: "0.45",
						shares: "10",
						feesUsdc: null,
						attributes: {
							condition_id: mktCond,
							token_id: token(99, 1),
							side: "BUY",
						},
					},
					{
						billingAccountId: acctAt(2),
						createdByUserId: ownerAt(2),
						targetId: TARGET,
						fillId: `prov-posfee-${tag}`,
						marketId: `prediction-market:polymarket:${mktCond}`,
						observedAt: new Date(NOW - 20_000),
						clientOrderId: `prov-coid-posfee-${tag}`,
						orderId: `prov-ord-posfee-${tag}`,
						status: "filled",
						mode: "live",
						algorithmId: MAKER,
						algorithmVersionId: hash(),
						configHash: hash(),
						inputSnapshotId: hash(),
						assignmentId: `assign-${tag}`,
						correlationId: `corr-prov-posfee-${tag}`,
						price: "0.45",
						shares: "10",
						feesUsdc: "0.25",
						attributes: {
							condition_id: mktCond,
							token_id: token(99, 1),
							side: "BUY",
						},
					},
					{
						billingAccountId: acctAt(2),
						createdByUserId: ownerAt(2),
						targetId: TARGET,
						fillId: `prov-exhausted-${tag}`,
						marketId: `prediction-market:polymarket:${mktCond}`,
						observedAt: new Date(NOW - 10_000),
						clientOrderId: `prov-coid-exhausted-${tag}`,
						orderId: `prov-ord-exhausted-${tag}`,
						status: "filled",
						mode: "live",
						algorithmId: MAKER,
						algorithmVersionId: hash(),
						configHash: hash(),
						inputSnapshotId: hash(),
						assignmentId: `assign-${tag}`,
						correlationId: `corr-prov-ex-${tag}`,
						price: "0.45",
						shares: "10",
						feesUsdc: null,
						attributes: {
							condition_id: mktCond,
							token_id: token(99, 1),
							side: "BUY",
							fee_provenance_exhausted: true,
						},
					},
				];
				await seed.insert(polyCopyTradeFills).values(baseRows);
				await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);

				// Populated multi-account EXPLAIN on Step 2 must use the partial index without Seq Scan.
				// ANALYZE alone cannot pin the plan; with seqscan off a Seq Scan appears only when no index path exists (bug.5241).
				const popPlanRaw = await seed.$client.begin(async (tx) => {
					await tx`SET LOCAL enable_seqscan = off`;
					return tx.unsafe(
						`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${step2Empty.sql}`,
						step2Empty.params as never[],
					);
				});
				const popNodes = walkPlan(extractRootPlan(popPlanRaw));
				expect(
					popNodes.some(
						(n) =>
							n["Index Name"] ===
							"poly_copy_trade_fills_fee_provenance_missing_idx",
					),
				).toBe(true);
				expect(
					popNodes.some(
						(n) =>
							n["Node Type"] === "Seq Scan" &&
							n["Relation Name"] === "poly_copy_trade_fills",
					),
				).toBe(false);

				// Rotation test: exclude acct[0] and any pre-existing suite accounts; acct[1] in future backoff;
				// 5 accounts per slice rotates cleanly with wrap-around.
				const scan1 = await listMissingFn({
					maxAccounts: 5,
					excludeAccountIds: [acctAt(0), ...preExistingAccountIds],
					now: new Date(NOW),
				});
				expect(scan1.rows.map((r) => r.billing_account_id)).toEqual(
					accountIds.slice(2, 7),
				);
				expect(scan1.nextAccountCursor).toBe(accountIds[6]);

				const scan2 = await listMissingFn({
					maxAccounts: 6,
					afterBillingAccountId: scan1.nextAccountCursor,
					excludeAccountIds: [acctAt(0), ...preExistingAccountIds],
					now: new Date(NOW),
				});
				expect(scan2.rows.map((r) => r.billing_account_id)).toEqual([
					...accountIds.slice(7, 12),
					acctAt(2),
				]);

				// ServiceDB guard tests on acct[2]:
				const targetCoid = `prov-coid-${tag}-2`;
				const targetOrd = `prov-ord-${tag}-2`;
				const targetAcct = acctAt(2);

				// Share mismatch refuses cleanly.
				expect(
					await recordProvFn({
						billingAccountId: targetAcct,
						clientOrderId: targetCoid,
						orderId: targetOrd,
						realizedShares: 9.5,
						venueFillRole: "maker",
						tradeIds: ["t1"],
						verifiedAt: new Date(NOW),
					}),
				).toBe("skipped_mismatch");

				// Paper row refused.
				expect(
					await recordProvFn({
						billingAccountId: targetAcct,
						clientOrderId: `prov-coid-paper-${tag}`,
						orderId: `prov-ord-paper-${tag}`,
						realizedShares: 10,
						venueFillRole: "maker",
						tradeIds: ["t1"],
						verifiedAt: new Date(NOW),
					}),
				).toBe("skipped_ineligible");

				// Positive fees_usdc row preserved (already_proven, keeps 0.25).
				expect(
					await recordProvFn({
						billingAccountId: targetAcct,
						clientOrderId: `prov-coid-posfee-${tag}`,
						orderId: `prov-ord-posfee-${tag}`,
						realizedShares: 10,
						venueFillRole: "maker",
						tradeIds: ["t1"],
						verifiedAt: new Date(NOW),
					}),
				).toBe("already_proven");
				const [posFeeAfter] = await seed
					.select({ feesUsdc: polyCopyTradeFills.feesUsdc })
					.from(polyCopyTradeFills)
					.where(
						eq(polyCopyTradeFills.clientOrderId, `prov-coid-posfee-${tag}`),
					);
				expect(Number(posFeeAfter?.feesUsdc)).toBe(0.25);

				// FOR UPDATE SKIP LOCKED returns skipped_ineligible while another tx locks the row.
				await seed.$client.begin(async (tx) => {
					await tx`SELECT 1 FROM poly_copy_trade_fills WHERE client_order_id = ${targetCoid} FOR UPDATE`;
					expect(
						await recordProvFn({
							billingAccountId: targetAcct,
							clientOrderId: targetCoid,
							orderId: targetOrd,
							realizedShares: 10,
							venueFillRole: "maker",
							tradeIds: ["t1"],
							verifiedAt: new Date(NOW),
						}),
					).toBe("skipped_ineligible");
				});

				// Transient failure leaves permanent attempts = 0; then maker stamp clears retry keys & writes fees_usdc = 0.
				const transientRes = await recordRetryFn({
					billingAccountId: targetAcct,
					clientOrderId: targetCoid,
					orderId: targetOrd,
					permanentBudget: false,
					reason: "clob_transient_error",
					nextRetryAt: new Date(NOW - 1000),
				});
				expect(transientRes).toEqual({
					applied: true,
					exhausted: false,
					attempts: 0,
					transientFailures: 1,
				});

				expect(
					await recordProvFn({
						billingAccountId: targetAcct,
						clientOrderId: targetCoid,
						orderId: targetOrd,
						realizedShares: 10,
						venueFillRole: "maker",
						tradeIds: ["t-maker-1"],
						verifiedAt: new Date(NOW),
					}),
				).toBe("stamped_maker");
				const [afterMaker] = await seed
					.select({
						feesUsdc: polyCopyTradeFills.feesUsdc,
						attributes: polyCopyTradeFills.attributes,
					})
					.from(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.clientOrderId, targetCoid));
				expect(Number(afterMaker?.feesUsdc)).toBe(0);
				expect(afterMaker?.attributes).toMatchObject({
					venue_fill_role: "maker",
					fee_provenance_source: "clob_associated_trades",
				});
				expect(
					(afterMaker?.attributes as Record<string, unknown>)
						?.fee_provenance_transient_failures,
				).toBeUndefined();

				// Monotonic maker -> mixed clears prior 0 fee to NULL; downgrading back to maker returns already_proven.
				expect(
					await recordProvFn({
						billingAccountId: targetAcct,
						clientOrderId: targetCoid,
						orderId: targetOrd,
						realizedShares: 10,
						venueFillRole: "taker",
						tradeIds: ["t-maker-1", "t-taker-2"],
						verifiedAt: new Date(NOW),
					}),
				).toBe("stamped_non_maker");
				const [afterMixed] = await seed
					.select({
						feesUsdc: polyCopyTradeFills.feesUsdc,
						attributes: polyCopyTradeFills.attributes,
					})
					.from(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.clientOrderId, targetCoid));
				expect(afterMixed?.feesUsdc).toBeNull();
				expect(
					(afterMixed?.attributes as Record<string, unknown>)?.venue_fill_role,
				).toBe("mixed");

				expect(
					await recordProvFn({
						billingAccountId: targetAcct,
						clientOrderId: targetCoid,
						orderId: targetOrd,
						realizedShares: 10,
						venueFillRole: "maker",
						tradeIds: ["t-maker-1"],
						verifiedAt: new Date(NOW),
					}),
				).toBe("already_proven");

				// Equal-shares updateStatus provenance enrichment on already-clob_associated_trades row (acceptedFillAccounting).
				const equalShareCoid = `prov-coid-${tag}-3`;
				await ledger.updateStatus({
					client_order_id: equalShareCoid,
					order_id: `prov-ord-${tag}-3`,
					status: "filled",
					filled_size_usdc: 4.5,
					fill_price: 0.45,
					total_shares: 10,
					realized_fill_source: "clob_associated_trades",
				});
				await ledger.updateStatus({
					client_order_id: equalShareCoid,
					order_id: `prov-ord-${tag}-3`,
					status: "filled",
					filled_size_usdc: 4.5,
					fill_price: 0.45,
					total_shares: 10,
					realized_fill_source: "clob_associated_trades",
					venue_fill_role: "maker",
				});
				const [afterEqual] = await seed
					.select({
						feesUsdc: polyCopyTradeFills.feesUsdc,
						attributes: polyCopyTradeFills.attributes,
					})
					.from(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.clientOrderId, equalShareCoid));
				expect(Number(afterEqual?.feesUsdc)).toBe(0);
				expect(afterEqual?.attributes).toMatchObject({
					venue_fill_role: "maker",
					fee_provenance_source: "clob_associated_trades",
				});

				// 8-attempt permanent exhaustion removes row from missingLiveFillFeeProvenance scan set.
				const exhCoid = `prov-coid-${tag}-4`;
				const exhOrd = `prov-ord-${tag}-4`;
				for (let attempt = 1; attempt <= 8; attempt += 1) {
					const retryRes = await recordRetryFn({
						billingAccountId: acctAt(4),
						clientOrderId: exhCoid,
						orderId: exhOrd,
						permanentBudget: true,
						reason: "zero_attributed_trades",
						nextRetryAt: new Date(NOW - 1000),
					});
					expect(retryRes.attempts).toBe(attempt);
					expect(retryRes.exhausted).toBe(attempt === 8);
				}
				const stillEligible = await seed
					.select({ clientOrderId: polyCopyTradeFills.clientOrderId })
					.from(polyCopyTradeFills)
					.where(
						and(
							eq(polyCopyTradeFills.clientOrderId, exhCoid),
							missingLiveFillFeeProvenance,
						),
					);
				expect(stillEligible).toHaveLength(0);
			} finally {
				await seed
					.delete(polyCopyTradeFills)
					.where(
						or(
							sql`${polyCopyTradeFills.clientOrderId} LIKE ${`noise-coid-${tag}-%`}`,
							inArray(polyCopyTradeFills.billingAccountId, accountIds),
						),
					);
				await seed
					.delete(billingAccounts)
					.where(inArray(billingAccounts.id, accountIds));
				await seed.delete(users).where(inArray(users.id, ownerIds));
			}
		});

		it("counts CLOB-proven maker fills and stamped paper post-only fills as ok while failing closed on contradiction, taker/mixed, unverified, or unstamped paper rows", async () => {
			const seed = getSeedDb();
			const cases = [
				{
					name: "clob_maker_ok",
					mode: "live" as const,
					attrs: {
						venue_fill_role: "maker",
						fee_provenance_source: "clob_associated_trades",
					},
					feesUsdc: "0",
					expectOk: true,
					expectMakerFills: 1,
					expectUnknownFee: 0,
					expectUnprovenOrders: 1,
				},
				{
					name: "clob_taker_refuses",
					mode: "live" as const,
					attrs: {
						venue_fill_role: "taker",
						fee_provenance_source: "clob_associated_trades",
					},
					feesUsdc: null,
					expectOk: false,
					expectMakerFills: 0,
					expectUnknownFee: 1,
					expectUnprovenOrders: 1,
				},
				{
					name: "post_only_taker_contradiction_refuses",
					mode: "live" as const,
					attrs: {
						post_only: true,
						venue_fill_role: "taker",
						fee_provenance_source: "clob_associated_trades",
					},
					feesUsdc: null,
					expectOk: false,
					expectMakerFills: 0,
					expectUnknownFee: 1,
					expectUnprovenOrders: 0,
				},
				{
					name: "unverified_source_refuses",
					mode: "live" as const,
					attrs: { venue_fill_role: "maker" },
					feesUsdc: null,
					expectOk: false,
					expectMakerFills: 0,
					expectUnknownFee: 1,
					expectUnprovenOrders: 1,
				},
				{
					name: "paper_post_only_zero_fee_counts",
					mode: "paper" as const,
					attrs: { post_only: true },
					feesUsdc: "0",
					expectOk: true,
					expectMakerFills: 1,
					expectUnknownFee: 0,
					expectUnprovenOrders: 0,
				},
				{
					name: "paper_post_only_missing_fee_refuses",
					mode: "paper" as const,
					attrs: { post_only: true },
					feesUsdc: null,
					expectOk: false,
					expectMakerFills: 0,
					expectUnknownFee: 1,
					expectUnprovenOrders: 0,
				},
				{
					name: "paper_post_only_false_zero_fee_refuses",
					mode: "paper" as const,
					attrs: { post_only: false },
					feesUsdc: "0",
					expectOk: false,
					expectMakerFills: 0,
					expectUnknownFee: 1,
					expectUnprovenOrders: 0,
				},
				{
					name: "paper_post_only_positive_fee_is_maker_at_recorded_fee",
					mode: "paper" as const,
					attrs: { post_only: true },
					feesUsdc: "0.1",
					expectOk: true,
					expectNet: 5.9,
					expectMakerFills: 1,
					expectUnknownFee: 0,
					expectUnprovenOrders: 0,
				},
				{
					name: "paper_fok_take_recorded_fee_counts",
					mode: "paper" as const,
					attrs: { placement: "market_fok", taker: true },
					feesUsdc: "0.1",
					expectOk: true,
					expectNet: 5.9,
					expectMakerFills: 0,
					expectUnknownFee: 0,
					expectUnprovenOrders: 1,
				},
				{
					name: "paper_unstamped_zero_fee_refuses",
					mode: "paper" as const,
					attrs: {},
					feesUsdc: "0",
					expectOk: false,
					expectMakerFills: 0,
					expectUnknownFee: 1,
					expectUnprovenOrders: 1,
				},
				{
					name: "paper_maker_provenance_refuses",
					mode: "paper" as const,
					attrs: {
						venue_fill_role: "maker",
						fee_provenance_source: "clob_associated_trades",
					},
					feesUsdc: null,
					expectOk: false,
					expectMakerFills: 0,
					expectUnknownFee: 1,
					expectUnprovenOrders: 1,
				},
			];

			const createdOwners: string[] = [];
			const createdAccounts: string[] = [];
			const createdConds: string[] = [];
			try {
				for (const [i, c] of cases.entries()) {
					const ownerId = randomUUID();
					const accountId = randomUUID();
					const cond = `0x${tag}5163${String(i).padStart(48, "0")}`;
					const tok1 = `9901${tag.replace(/\D/g, "1")}${i}`;
					const tok2 = `9902${tag.replace(/\D/g, "1")}${i}`;
					createdOwners.push(ownerId);
					createdAccounts.push(accountId);
					createdConds.push(cond);

					await seed.insert(users).values({
						id: ownerId,
						name: `kpi-${c.name}`,
						walletAddress: hex40(),
					});
					await seed.insert(billingAccounts).values({
						id: accountId,
						ownerUserId: ownerId,
						balanceCredits: 0n,
					});
					await seed.insert(polyMarketOutcomes).values([
						{
							conditionId: cond,
							tokenId: tok1,
							outcome: "winner",
							payout: null,
							resolvedAt: new Date(NOW - DAY),
						},
						{
							conditionId: cond,
							tokenId: tok2,
							outcome: "loser",
							payout: null,
							resolvedAt: new Date(NOW - DAY),
						},
					]);
					await seed.insert(polyCopyTradeFills).values({
						billingAccountId: accountId,
						createdByUserId: ownerId,
						targetId: TARGET,
						fillId: `kpi:${tag}:${c.name}`,
						marketId: `prediction-market:polymarket:${cond}`,
						observedAt: new Date(NOW - 2 * DAY),
						clientOrderId: `kpi-coid-${tag}-${c.name}`,
						orderId: `kpi-ord-${tag}-${c.name}`,
						status: "filled",
						mode: c.mode,
						algorithmId: MAKER,
						algorithmVersionId: hash(),
						configHash: hash(),
						inputSnapshotId: hash(),
						assignmentId: `kpi-assign-${tag}`,
						correlationId: `kpi-corr-${tag}-${c.name}`,
						price: "0.40",
						shares: "10",
						feesUsdc: c.feesUsdc,
						attributes: {
							condition_id: cond,
							token_id: tok1,
							side: "BUY",
							...c.attrs,
						},
					});

					const res = await read(ownerId, {
						billing_account_id: accountId,
						algorithm_id: MAKER,
						window_start: WINDOW_START,
						window_end: WINDOW_END,
					});
					expect(res.status).toBe("ok");
					if (res.status !== "ok") throw new Error("expected ok response");
					expect(res.data.settled.maker_fills).toBe(c.expectMakerFills);
					expect(res.data.settled.unknown_fee_fills).toBe(c.expectUnknownFee);
					expect(res.data.orders.unproven).toBe(c.expectUnprovenOrders);
					if (c.expectOk) {
						expect(res.data.settled.net_pnl_usdc).toBe(
							"expectNet" in c ? c.expectNet : 6,
						);
					} else {
						expect(res.data.settled.net_pnl_usdc).toBeNull();
					}
				}
			} finally {
				await seed
					.delete(polyCopyTradeFills)
					.where(inArray(polyCopyTradeFills.billingAccountId, createdAccounts));
				await seed
					.delete(polyMarketOutcomes)
					.where(inArray(polyMarketOutcomes.conditionId, createdConds));
				await seed
					.delete(billingAccounts)
					.where(inArray(billingAccounts.id, createdAccounts));
				await seed.delete(users).where(inArray(users.id, createdOwners));
			}
		});

		it("has $0.00 drift before vs after confirmed non-dry-run poly_merge_jobs insert (task.1791071372)", async () => {
			const seed = getSeedDb();
			const ownerId = randomUUID();
			const accountId = randomUUID();
			const cond = `0x${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
			const tok1 = "9911001";
			const tok2 = "9911002";
			try {
				await seed.insert(users).values({
					id: ownerId,
					name: "merge-drift-owner",
					walletAddress: hex40(),
				});
				await seed.insert(billingAccounts).values({
					id: accountId,
					ownerUserId: ownerId,
					balanceCredits: 0n,
				});
				await seed.insert(polyMarketOutcomes).values([
					{
						conditionId: cond,
						tokenId: tok1,
						outcome: "winner",
						payout: null,
						resolvedAt: new Date(NOW - DAY),
					},
					{
						conditionId: cond,
						tokenId: tok2,
						outcome: "loser",
						payout: null,
						resolvedAt: new Date(NOW - DAY),
					},
				]);
				await seed.insert(polyCopyTradeFills).values([
					{
						billingAccountId: accountId,
						createdByUserId: ownerId,
						targetId: TARGET,
						fillId: `md-y-${cond.slice(2, 10)}`,
						marketId: `prediction-market:polymarket:${cond}`,
						observedAt: new Date(NOW - 2 * DAY),
						clientOrderId: `md-coid-y-${cond.slice(2, 10)}`,
						orderId: `md-ord-y-${cond.slice(2, 10)}`,
						status: "filled",
						mode: "live",
						algorithmId: MAKER,
						algorithmVersionId: hash(),
						configHash: hash(),
						inputSnapshotId: hash(),
						assignmentId: `md-assign-${cond.slice(2, 10)}`,
						correlationId: `md-corr-y-${cond.slice(2, 10)}`,
						price: "0.45",
						shares: "20",
						feesUsdc: "0",
						attributes: {
							condition_id: cond,
							token_id: tok1,
							side: "BUY",
							post_only: "true",
							filled_size_usdc: "9.00",
						},
					},
					{
						billingAccountId: accountId,
						createdByUserId: ownerId,
						targetId: TARGET,
						fillId: `md-n-${cond.slice(2, 10)}`,
						marketId: `prediction-market:polymarket:${cond}`,
						observedAt: new Date(NOW - 2 * DAY),
						clientOrderId: `md-coid-n-${cond.slice(2, 10)}`,
						orderId: `md-ord-n-${cond.slice(2, 10)}`,
						status: "filled",
						mode: "live",
						algorithmId: MAKER,
						algorithmVersionId: hash(),
						configHash: hash(),
						inputSnapshotId: hash(),
						assignmentId: `md-assign-${cond.slice(2, 10)}`,
						correlationId: `md-corr-n-${cond.slice(2, 10)}`,
						price: "0.52",
						shares: "20",
						feesUsdc: "0",
						attributes: {
							condition_id: cond,
							token_id: tok2,
							side: "BUY",
							post_only: "true",
							filled_size_usdc: "10.40",
						},
					},
				]);

				const before = await read(ownerId, {
					billing_account_id: accountId,
					algorithm_id: MAKER,
					window_start: WINDOW_START,
					window_end: WINDOW_END,
				});
				expect(before.status).toBe("ok");
				if (before.status !== "ok") throw new Error("expected ok before");

				await seed.insert(polyMergeJobs).values({
					id: randomUUID(),
					billingAccountId: accountId,
					funderAddress: hex40().toLowerCase(),
					conditionId: cond,
					yesPositionId: tok1,
					noPositionId: tok2,
					protocol: "ctf",
					flavor: "ctf-standard",
					collateralToken: hex40().toLowerCase(),
					mergeAmountAtomic: "20000000",
					expectedUsdcAtomic: "20000000",
					status: "confirmed",
					dryRun: false,
					confirmedAt: new Date(NOW - DAY),
				});

				const after = await read(ownerId, {
					billing_account_id: accountId,
					algorithm_id: MAKER,
					window_start: WINDOW_START,
					window_end: WINDOW_END,
				});
				expect(after.status).toBe("ok");
				if (after.status !== "ok") throw new Error("expected ok after");
				expect(after.data.settled).toEqual(before.data.settled);
				expect(after.data.orders).toEqual(before.data.orders);
			} finally {
				await seed
					.delete(polyMergeJobs)
					.where(eq(polyMergeJobs.billingAccountId, accountId));
				await seed
					.delete(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.billingAccountId, accountId));
				await seed
					.delete(polyMarketOutcomes)
					.where(eq(polyMarketOutcomes.conditionId, cond));
				await seed
					.delete(billingAccounts)
					.where(eq(billingAccounts.id, accountId));
				await seed.delete(users).where(eq(users.id, ownerId));
			}
		});
	});

	describe('multi-family portfolio mode algorithm_id="all" (task.1791071429)', () => {
		const REWARDS = "poly.rewards-maker";

		it("aggregates disjoint & shared markets across live families, excludes paper rows, isolates per-family net_short, and avoids Seq Scan", async () => {
			const seed = getSeedDb();
			const ownerId = randomUUID();
			const accountId = randomUUID();
			const targetId = randomUUID();
			const localTag = randomUUID().replaceAll("-", "").slice(0, 10);
			const condDisjointM = `0x${localTag}1`.padEnd(66, "0");
			const condDisjointR = `0x${localTag}2`.padEnd(66, "0");
			const condShared = `0x${localTag}3`.padEnd(66, "0");
			const tok = (idx: number, side: 1 | 2) =>
				`9${idx}${side}${localTag.replace(/\D/g, "2")}`;
			const mkFill = (args: {
				id: string;
				cond: string;
				token: string;
				algorithmId: string;
				mode: "live" | "paper";
				side: "BUY" | "SELL";
				price: string;
				shares: string;
				fees?: string | null;
			}) => ({
				billingAccountId: accountId,
				createdByUserId: ownerId,
				targetId,
				fillId: `pf-${localTag}-${args.id}`,
				marketId: `prediction-market:polymarket:${args.cond}`,
				observedAt: new Date(NOW - 2 * DAY),
				clientOrderId: `pf-cid-${localTag}-${args.id}`,
				orderId: `pf-oid-${localTag}-${args.id}`,
				status: "filled" as const,
				mode: args.mode,
				algorithmId: args.algorithmId,
				algorithmVersionId: hash(),
				configHash: hash(),
				inputSnapshotId: hash(),
				assignmentId: `pf-assign-${localTag}-${args.algorithmId}`,
				correlationId: `pf-corr-${localTag}-${args.id}`,
				price: args.price,
				shares: args.shares,
				feesUsdc: args.fees ?? "0",
				attributes: {
					condition_id: args.cond,
					token_id: args.token,
					side: args.side,
					post_only: "true",
				},
			});

			try {
				await seed.insert(users).values({
					id: ownerId,
					name: `pf-owner-${ownerId}`,
					walletAddress: hex40().toLowerCase(),
				});
				await seed.insert(billingAccounts).values({
					id: accountId,
					ownerUserId: ownerId,
					balanceCredits: 0n,
				});
				await seed.insert(polyMarketOutcomes).values([
					{
						conditionId: condDisjointM,
						tokenId: tok(1, 1),
						outcome: "winner",
						payout: "1",
						resolvedAt: new Date(NOW - DAY),
					},
					{
						conditionId: condDisjointM,
						tokenId: tok(1, 2),
						outcome: "loser",
						payout: "0",
						resolvedAt: new Date(NOW - DAY),
					},
					{
						conditionId: condDisjointR,
						tokenId: tok(2, 1),
						outcome: "loser",
						payout: "0",
						resolvedAt: new Date(NOW - DAY),
					},
					{
						conditionId: condDisjointR,
						tokenId: tok(2, 2),
						outcome: "winner",
						payout: "1",
						resolvedAt: new Date(NOW - DAY),
					},
					{
						conditionId: condShared,
						tokenId: tok(3, 1),
						outcome: "winner",
						payout: "1",
						resolvedAt: new Date(NOW - DAY),
					},
					{
						conditionId: condShared,
						tokenId: tok(3, 2),
						outcome: "loser",
						payout: "0",
						resolvedAt: new Date(NOW - DAY),
					},
				]);
				await seed.insert(polyCopyTradeFills).values([
					// MAKER disjoint: BUY 10 @ 0.40 on winner -> net +6.00
					mkFill({
						id: "m1",
						cond: condDisjointM,
						token: tok(1, 1),
						algorithmId: MAKER,
						mode: "live",
						side: "BUY",
						price: "0.40",
						shares: "10",
					}),
					// REWARDS disjoint: BUY 10 @ 0.70 on loser -> net -7.00
					mkFill({
						id: "r1",
						cond: condDisjointR,
						token: tok(2, 1),
						algorithmId: REWARDS,
						mode: "live",
						side: "BUY",
						price: "0.70",
						shares: "10",
					}),
					// SHARED market: MAKER BUY 10 @ 0.50 -> +5.00, REWARDS BUY 10 @ 0.60 -> +4.00
					mkFill({
						id: "ms",
						cond: condShared,
						token: tok(3, 1),
						algorithmId: MAKER,
						mode: "live",
						side: "BUY",
						price: "0.50",
						shares: "10",
					}),
					mkFill({
						id: "rs",
						cond: condShared,
						token: tok(3, 1),
						algorithmId: REWARDS,
						mode: "live",
						side: "BUY",
						price: "0.60",
						shares: "10",
					}),
					// Paper row on same account: must be excluded when mode='live'
					mkFill({
						id: "mp",
						cond: condDisjointM,
						token: tok(1, 2),
						algorithmId: MAKER,
						mode: "paper",
						side: "BUY",
						price: "0.20",
						shares: "50",
					}),
				]);

				const live = await read(ownerId, {
					billing_account_id: accountId,
					algorithm_id: "all",
					mode: "live",
					window_start: WINDOW_START,
					window_end: WINDOW_END,
				});
				expect(live.status).toBe("ok");
				if (live.status !== "ok") throw new Error("expected ok live");
				expect(live.data.modes).toEqual(["live"]);
				expect(live.data.lineage).toBeUndefined();
				expect(live.data.activity).toBeUndefined();
				// 3 unique conditions across both families; shared market counts once.
				expect(live.data.settled.markets).toBe(3);
				expect(live.data.settled.fills).toBe(4);
				// +6.00 - 7.00 + 5.00 + 4.00 = +8.00
				expect(live.data.settled.net_pnl_usdc).toBe(8);
				expect(live.data.by_family).toHaveLength(2);
				expect(live.data.by_family?.[0]).toMatchObject({
					algorithm_id: MAKER,
					markets: 2,
					fills: 2,
					net_pnl_usdc: 11,
				});
				expect(live.data.by_family?.[1]).toMatchObject({
					algorithm_id: REWARDS,
					markets: 2,
					fills: 2,
					net_pnl_usdc: -3,
				});

				// Per-family net_short isolation: REWARDS sells 12 shares while MAKER holds 10 long.
				await seed.insert(polyCopyTradeFills).values(
					mkFill({
						id: "rs-short",
						cond: condShared,
						token: tok(3, 1),
						algorithmId: REWARDS,
						mode: "live",
						side: "SELL",
						price: "0.50",
						shares: "12",
					}),
				);
				const shortCheck = await read(ownerId, {
					billing_account_id: accountId,
					algorithm_id: "all",
					mode: "live",
					window_start: WINDOW_START,
					window_end: WINDOW_END,
				});
				expect(shortCheck.status).toBe("ok");
				if (shortCheck.status !== "ok") throw new Error("expected ok short");
				expect(shortCheck.data.settled.net_short_tokens).toBe(1);
				expect(shortCheck.data.settled.net_pnl_usdc).toBeNull();
				expect(shortCheck.data.by_family?.[0]?.net_pnl_usdc).toBe(11);
				expect(shortCheck.data.by_family?.[1]?.net_short_tokens).toBe(1);
				expect(shortCheck.data.by_family?.[1]?.net_pnl_usdc).toBeNull();

				// Seed 200 historical rows for this account and ANALYZE so PG15 picks
				// `poly_copy_trade_fills_pnl_completeness_idx` over a 1-row unseen-UUID index.
				await seed.execute(sql`
					INSERT INTO poly_copy_trade_fills (
						billing_account_id, created_by_user_id, target_id, fill_id, market_id,
						observed_at, client_order_id, order_id, status, mode, algorithm_id,
						algorithm_version_id, config_hash, input_snapshot_id, assignment_id,
						correlation_id, price, shares, fees_usdc, attributes
					)
					SELECT
						${accountId}::uuid, ${ownerId}, ${targetId}::uuid,
						'pf-hist-' || ${localTag} || '-' || n,
						'prediction-market:polymarket:' || '0x' || ${localTag} || lpad(n::text, 54, '0'),
						${new Date(NOW - 45 * DAY).toISOString()}::timestamptz,
						'pf-hist-cid-' || ${localTag} || '-' || n,
						'pf-hist-oid-' || ${localTag} || '-' || n,
						'filled', 'live', ${MAKER},
						${hash()}, ${hash()}, ${hash()}, ${`pf-hist-assign-${localTag}`},
						'pf-hist-corr-' || ${localTag} || '-' || n,
						0.50, 1, 0,
						jsonb_build_object(
							'condition_id', '0x' || ${localTag} || lpad(n::text, 54, '0'),
							'token_id', '8' || n::text,
							'side', 'BUY',
							'post_only', 'true'
						)
					FROM generate_series(1, 200) n
				`);
				await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);
				await getAppDb().execute(sql`ANALYZE poly_market_outcomes`);

				const compiled = new PgDialect().sqlToQuery(
					algorithmNetPnlSelect({
						accountId,
						algorithmId: "all",
						mode: "live",
						windowStart: WINDOW_START,
						windowEnd: WINDOW_END,
						lookbackStart: new Date(
							Date.parse(WINDOW_START) - 30 * DAY,
						).toISOString(),
					}),
				);
				const planRows = await getAppDb().$client.begin(async (tx) => {
					await tx`SELECT set_config('app.current_user_id', ${ownerId}, true)`;
					await tx`SET LOCAL enable_seqscan = off`;
					await tx`SET LOCAL statement_timeout = 5000`;
					return tx.unsafe(
						`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${compiled.sql}`,
						compiled.params as never[],
					);
				});
				const doc = (
					planRows[0] as unknown as {
						"QUERY PLAN": Array<{
							Plan: {
								"Node Type": string;
								"Relation Name"?: string;
								"Index Name"?: string;
								"Index Cond"?: string;
								Plans?: unknown[];
							};
							"Execution Time": number;
						}>;
					}
				)["QUERY PLAN"][0];
				const walk = (n: {
					"Node Type": string;
					"Relation Name"?: string;
					"Index Name"?: string;
					"Index Cond"?: string;
					Plans?: unknown[];
				}): Array<{
					"Node Type": string;
					"Relation Name"?: string;
					"Index Name"?: string;
					"Index Cond"?: string;
				}> => [
					n,
					...(n.Plans ?? []).flatMap((child) => walk(child as typeof n)),
				];
				const nodes = walk(doc.Plan);
				console.info(
					JSON.stringify({
						probe: "portfolio_all_plan",
						executionMs: doc["Execution Time"],
						indexes: [
							...new Set(nodes.map((n) => n["Index Name"]).filter(Boolean)),
						],
					}),
				);
				const seq = nodes.filter(
					(n) =>
						n["Node Type"] === "Seq Scan" &&
						(n["Relation Name"] === "poly_copy_trade_fills" ||
							n["Relation Name"] === "poly_market_outcomes"),
				);
				expect(seq).toHaveLength(0);
				expect(nodes.map((n) => n["Index Name"]).filter(Boolean)).toContain(
					"poly_copy_trade_fills_pnl_completeness_idx",
				);
				expect(doc["Execution Time"]).toBeLessThan(2_500);
			} finally {
				await seed
					.delete(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.billingAccountId, accountId));
				await seed
					.delete(polyMarketOutcomes)
					.where(
						inArray(polyMarketOutcomes.conditionId, [
							condDisjointM,
							condDisjointR,
							condShared,
						]),
					);
				await seed
					.delete(billingAccounts)
					.where(eq(billingAccounts.id, accountId));
				await seed.delete(users).where(eq(users.id, ownerId));
			}
		});
	});
});
