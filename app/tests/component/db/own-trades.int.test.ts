// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for per-fill own trades (task.1791071157): the write in
 * `OrderLedger.updateStatus` and the read `poly.account.own-trades.v1` through
 * `executeAccountRead` under APP-role RLS.
 *
 * Invariants proven:
 *   - ALL_OR_NONE: trades that do not sum to the ledger shares write no row and
 *     set `own_trades_attempts = 1`; a match writes every row and the marker.
 *   - RETRY_IS_A_NO_OP: replaying a recorded order changes neither rows nor marker.
 *   - CONDITION_ID_IS_CANONICAL: the ledger's prefixed market id is stored as the
 *     bare lowercase hex id, and the `condition_id` filter finds it.
 *   - ACCOUNT_IS_EXPLICIT: a delegate granted on two accounts reads each account's
 *     trades only; a stranger is denied.
 *   - KEYSET_PAGING: pages cross equal `match_time` values without a gap or a duplicate.
 *   - BAD_CURSOR_IS_INPUT: an undecodable cursor is `invalid_input`, not `failed`.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import type { OwnOrderTrade } from "@cogni/poly-market-provider";
import {
	type PolyAccountOwnTradesResponse,
	polyAccountReadOwnTradesOperation,
} from "@cogni/poly-node-contracts";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, inArray } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	classifyOwnTradesError,
	executeAccountRead,
	ownTradesAccountReadHandler,
} from "@/features/capability-plane";
import { createOrderLedger } from "@/features/trading/order-ledger";
import {
	billingAccounts,
	polyCopyTradeFills,
	polyOrderTrades,
	users,
} from "@/shared/db/schema";

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({ log: pino({ enabled: false }) }),
}));

type Db = PostgresJsDatabase<Record<string, unknown>>;

const NOW = Date.now();
const MINUTE = 60_000;
const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const hex64 = () =>
	`0x${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const DELEGATE = randomUUID();
const STRANGER = randomUUID();
const ACCOUNT_A = randomUUID();
const ACCOUNT_B = randomUUID();
const CONDITION_A = hex64();
const CONDITION_B = hex64();
const tag = randomUUID().slice(0, 8);
/** CLOB token ids are decimal strings (poly_copy_trade_fills_active_token_identity). */
const TOKEN_ID = `7132104567925221259462638553270691275033272857194253228963137931${Date.now()}`;

/** Five trades of one order at one instant, plus one trade id two orders share. */
const TIED_AT = new Date(NOW - 20 * MINUTE).toISOString();
const SHARED_TRADE = `${tag}-shared`;

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

function ledgerFor() {
	const db = getSeedDb() as unknown as Db;
	return createOrderLedger({
		db,
		makerReadConcurrency: 1,
		readDb: db,
		hotDb: db,
		appDb: getAppDb() as unknown as Db,
		logger: pino({ enabled: false }),
		resolveExecutionMode: async () => "live",
	});
}

const trade = (
	tradeId: string,
	shares: number,
	overrides: Partial<OwnOrderTrade> = {},
): OwnOrderTrade => ({
	tradeId,
	tokenId: TOKEN_ID,
	side: "BUY",
	price: 0.5,
	shares,
	role: "maker",
	feeRateBps: 0,
	matchTime: new Date(NOW - 30 * MINUTE).toISOString(),
	txHash: `0x${tag}`,
	...overrides,
});

/** One live, resting ledger row whose market id carries the ledger prefix. */
async function seedOrder(args: {
	account: string;
	owner: string;
	conditionId: string;
}): Promise<{ clientOrderId: string; orderId: string }> {
	const clientOrderId = randomUUID();
	const orderId = `0x${tag}-${randomUUID()}`;
	await getSeedDb()
		.insert(polyCopyTradeFills)
		.values({
			billingAccountId: args.account,
			createdByUserId: args.owner,
			targetId: randomUUID(),
			fillId: randomUUID(),
			// Upper-case on purpose: the stored id must be the lowercase hex.
			marketId: `prediction-market:polymarket:${args.conditionId.toUpperCase().replace("0X", "0x")}`,
			observedAt: new Date(NOW - 60 * MINUTE),
			clientOrderId,
			orderId,
			status: "open",
			mode: "live",
			attributes: { size_usdc: 100, token_id: TOKEN_ID, placement: "limit" },
			createdAt: new Date(NOW - 60 * MINUTE),
			updatedAt: new Date(NOW - 60 * MINUTE),
		});
	return { clientOrderId, orderId };
}

/** Cumulative fill of `shares` at 0.5, carrying `trades`. */
function fillUpdate(
	order: { clientOrderId: string; orderId: string },
	shares: number,
	trades: readonly OwnOrderTrade[],
) {
	return {
		client_order_id: order.clientOrderId,
		order_id: order.orderId,
		status: "partial" as const,
		total_shares: shares,
		fill_price: 0.5,
		filled_size_usdc: shares * 0.5,
		realized_fill_source: "clob_associated_trades" as const,
		venue_fill_role: "maker" as const,
		trades,
	};
}

async function storedTrades(orderId: string) {
	return getSeedDb()
		.select()
		.from(polyOrderTrades)
		.where(eq(polyOrderTrades.orderId, orderId));
}

async function storedAttributes(clientOrderId: string) {
	const [row] = await getSeedDb()
		.select({
			attributes: polyCopyTradeFills.attributes,
			shares: polyCopyTradeFills.shares,
		})
		.from(polyCopyTradeFills)
		.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
	return row;
}

async function read(
	principalId: string,
	input: Record<string, unknown>,
): Promise<
	| { status: "ok"; data: PolyAccountOwnTradesResponse }
	| { status: Exclude<Awaited<ReturnType<typeof executeAccountRead>>["status"], "ok"> }
> {
	const outcome = await executeAccountRead({
		db: getAppDb(),
		ctx: {
			log,
			reqId: randomUUID(),
			traceId: randomUUID(),
			routeId: "test.own_trades",
			clock: { now: () => new Date().toISOString() },
		},
		operation: polyAccountReadOwnTradesOperation,
		principalId,
		rawInput: input,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadOwnTradesOperation.id],
		handler: ownTradesAccountReadHandler,
		classifyError: classifyOwnTradesError,
	});
	return outcome.status === "ok"
		? { status: "ok", data: outcome.data }
		: { status: outcome.status };
}

const window = (account: string, extra: Record<string, unknown> = {}) => ({
	billing_account_id: account,
	since: new Date(NOW - 6 * 60 * MINUTE).toISOString(),
	until: new Date(NOW + 60 * MINUTE).toISOString(),
	...extra,
});

describe("poly own trades (real PostgreSQL)", () => {
	let matched: { clientOrderId: string; orderId: string };
	let mismatched: { clientOrderId: string; orderId: string };
	let tied: { clientOrderId: string; orderId: string };
	let sharing: { clientOrderId: string; orderId: string };
	let accountBOrder: { clientOrderId: string; orderId: string };

	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values(
			[OWNER_A, OWNER_B, DELEGATE, STRANGER].map((id) => ({
				id,
				name: `own-trades-${id}`,
				walletAddress: hex40(),
			})),
		);
		await seed.insert(billingAccounts).values([
			{ id: ACCOUNT_A, ownerUserId: OWNER_A, balanceCredits: 0n },
			{ id: ACCOUNT_B, ownerUserId: OWNER_B, balanceCredits: 0n },
		]);
		for (const [account, owner] of [
			[ACCOUNT_A, OWNER_A],
			[ACCOUNT_B, OWNER_B],
		] as const) {
			await seedAccountGrant(seed, {
				principalId: DELEGATE,
				accountId: account,
				approvedBy: owner,
				expiresAt: new Date("2099-01-01T00:00:00.000Z"),
			});
		}
		const a = { account: ACCOUNT_A, owner: OWNER_A, conditionId: CONDITION_A };
		matched = await seedOrder(a);
		tied = await seedOrder(a);
		sharing = await seedOrder(a);
		mismatched = await seedOrder({
			account: ACCOUNT_B,
			owner: OWNER_B,
			conditionId: CONDITION_B,
		});
		accountBOrder = await seedOrder({
			account: ACCOUNT_B,
			owner: OWNER_B,
			conditionId: CONDITION_B,
		});
	});

	afterAll(async () => {
		const seed = getSeedDb();
		const accounts = [ACCOUNT_A, ACCOUNT_B];
		await deleteAccountGrants(seed, accounts);
		await seed
			.delete(polyOrderTrades)
			.where(inArray(polyOrderTrades.billingAccountId, accounts));
		await seed
			.delete(polyCopyTradeFills)
			.where(inArray(polyCopyTradeFills.billingAccountId, accounts));
		await seed
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, accounts));
		await seed
			.delete(users)
			.where(inArray(users.id, [OWNER_A, OWNER_B, DELEGATE, STRANGER]));
	});

	it("a mismatch writes no trade row and counts one attempt; the fill itself still lands", async () => {
		await ledgerFor().updateStatus(
			fillUpdate(mismatched, 10, [
				trade(`${tag}-m1`, 4),
				trade(`${tag}-m2`, 5),
			]),
		);
		expect(await storedTrades(mismatched.orderId)).toEqual([]);
		const row = await storedAttributes(mismatched.clientOrderId);
		expect(Number(row?.shares)).toBe(10);
		expect(row?.attributes?.own_trades_attempts).toBe(1);
		expect(row?.attributes?.own_trades_recorded_shares).toBeUndefined();
	});

	it("a match writes every trade and the marker, with the canonical condition id", async () => {
		await ledgerFor().updateStatus(
			fillUpdate(matched, 10, [trade(`${tag}-t1`, 4), trade(`${tag}-t2`, 6)]),
		);
		const rows = await storedTrades(matched.orderId);
		expect(rows.map((r) => r.venueTradeId).sort()).toEqual([
			`${tag}-t1`,
			`${tag}-t2`,
		]);
		for (const r of rows) {
			expect(r.billingAccountId).toBe(ACCOUNT_A);
			expect(r.createdByUserId).toBe(OWNER_A);
			expect(r.conditionId).toBe(CONDITION_A);
			expect(r.venueFillRole).toBe("maker");
		}
		expect(rows.reduce((s, r) => s + Number(r.shares), 0)).toBe(10);
		const row = await storedAttributes(matched.clientOrderId);
		expect(row?.attributes?.own_trades_recorded_shares).toBe("10.00000000");
		expect(row?.attributes?.own_trades_attempts).toBe(0);
	});

	it("a retry of a recorded order is a no-op", async () => {
		const before = await storedTrades(matched.orderId);
		const attrsBefore = (await storedAttributes(matched.clientOrderId))
			?.attributes;
		// Same shares, different trade set: the marker already covers the order.
		await ledgerFor().updateStatus(
			fillUpdate(matched, 10, [trade(`${tag}-t1`, 4), trade(`${tag}-t2`, 6)]),
		);
		await ledgerFor().updateStatus(
			fillUpdate(matched, 10, [trade(`${tag}-ghost`, 10)]),
		);
		const after = await storedTrades(matched.orderId);
		const sortById = (rows: typeof before) =>
			[...rows].sort((x, y) => x.venueTradeId.localeCompare(y.venueTradeId));
		expect(sortById(after)).toEqual(sortById(before));
		const attrsAfter = (await storedAttributes(matched.clientOrderId))
			?.attributes;
		expect(attrsAfter?.own_trades_recorded_shares).toBe(
			attrsBefore?.own_trades_recorded_shares,
		);
		expect(attrsAfter?.own_trades_attempts).toBe(0);
	});

	it("a delegate granted on two accounts reads each account's trades only", async () => {
		await ledgerFor().updateStatus(
			fillUpdate(accountBOrder, 3, [trade(`${tag}-b1`, 3)]),
		);
		const a = await read(DELEGATE, window(ACCOUNT_A));
		const b = await read(DELEGATE, window(ACCOUNT_B));
		const owner = await read(OWNER_A, window(ACCOUNT_A));
		if (a.status !== "ok" || b.status !== "ok" || owner.status !== "ok")
			throw new Error(`read failed: ${a.status} ${b.status} ${owner.status}`);

		expect(new Set(a.data.trades.map((t) => t.order_id))).toEqual(
			new Set([matched.orderId]),
		);
		expect(a.data.billing_account_id).toBe(ACCOUNT_A);
		expect(a.data.trades.every((t) => t.order_complete)).toBe(true);
		expect(a.data.complete).toBe(true);
		expect(a.data.unrecorded_order_count).toBe(0);
		expect(owner.data.trades).toEqual(a.data.trades);

		expect(b.data.trades.map((t) => t.venue_trade_id)).toEqual([`${tag}-b1`]);
		expect(b.data.trades[0]?.condition_id).toBe(CONDITION_B);
		// The mismatched order holds shares but no trade: B is not complete.
		expect(b.data.unrecorded_order_count).toBe(1);
		expect(b.data.complete).toBe(false);

		expect((await read(STRANGER, window(ACCOUNT_A))).status).toBe("denied");
		expect((await read(OWNER_B, window(ACCOUNT_A))).status).toBe("denied");
	});

	it("the condition filter matches the canonical id, in any accepted spelling", async () => {
		const prefixed = await read(
			OWNER_A,
			window(ACCOUNT_A, {
				condition_id: `prediction-market:polymarket:${CONDITION_A.toUpperCase().replace("0X", "0x")}`,
			}),
		);
		const other = await read(
			OWNER_A,
			window(ACCOUNT_A, { condition_id: CONDITION_B }),
		);
		if (prefixed.status !== "ok" || other.status !== "ok")
			throw new Error("read failed");
		expect(prefixed.data.trades.map((t) => t.order_id)).toContain(
			matched.orderId,
		);
		expect(other.data.trades).toEqual([]);
	});

	it("cursor pages cross equal match_time values without a gap or a duplicate", async () => {
		const ids = [1, 2, 3, 4, 5].map((i) => `${tag}-tie-${i}`);
		await ledgerFor().updateStatus(
			fillUpdate(tied, 5, [
				...ids.map((id) => trade(id, 1, { matchTime: TIED_AT })),
			]),
		);
		// A second order reusing one trade id at the same instant: order_id breaks the tie.
		await ledgerFor().updateStatus(
			fillUpdate(sharing, 2, [trade(SHARED_TRADE, 2, { matchTime: TIED_AT })]),
		);
		await ledgerFor().updateStatus(
			fillUpdate(tied, 7, [
				...ids.map((id) => trade(id, 1, { matchTime: TIED_AT })),
				trade(SHARED_TRADE, 2, { matchTime: TIED_AT }),
			]),
		);
		// `tied` was already recorded at 5 shares; growing to 7 records the new set.
		expect((await storedTrades(tied.orderId)).length).toBe(6);

		const full = await read(
			OWNER_A,
			window(ACCOUNT_A, { limit: "200" }),
		);
		if (full.status !== "ok") throw new Error("read failed");
		const expected = full.data.trades.map(
			(t) => `${t.match_time}|${t.venue_trade_id}|${t.order_id}`,
		);
		expect(expected.length).toBe(2 + 6 + 1);

		const seen: string[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page += 1) {
			const res = await read(
				OWNER_A,
				window(ACCOUNT_A, {
					limit: "2",
					...(cursor ? { cursor } : {}),
				}),
			);
			if (res.status !== "ok") throw new Error(`page ${page}: ${res.status}`);
			expect(res.data.trades.length).toBeLessThanOrEqual(2);
			for (const t of res.data.trades)
				seen.push(`${t.match_time}|${t.venue_trade_id}|${t.order_id}`);
			if (res.data.next_cursor === null) {
				expect(res.data.complete).toBe(true);
				break;
			}
			expect(res.data.complete).toBe(false);
			cursor = res.data.next_cursor;
		}
		expect(seen).toEqual(expected);
		expect(new Set(seen).size).toBe(seen.length);
	});

	it("an undecodable cursor is invalid input, not a failure", async () => {
		const res = await read(
			OWNER_A,
			window(ACCOUNT_A, { cursor: "not-a-cursor" }),
		);
		expect(res.status).toBe("invalid_input");
	});
});
