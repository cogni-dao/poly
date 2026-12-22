// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real PostgreSQL proof of ONE_ACCOUNT_READ (bug.5301): maker reads of one
 * account that queue behind the gate join one statement, and each member gets
 * back exactly the rows its own per-market read returns.
 */
import { randomUUID } from "node:crypto";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { drizzle } from "drizzle-orm/postgres-js";
import pino from "pino";
import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { createOrderLedger } from "@/features/trading/order-ledger";
import { billingAccounts, polyCopyTradeFills, users } from "@/shared/db/schema";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		log: pino({ enabled: false }),
		getBoundedPaperExecutor: vi.fn(),
	}),
}));

const FAMILY = "poly.market-maker.two-sided";
const hash = (c: string) => `sha256:${c.repeat(64)}`;

async function account() {
	const db = getSeedDb();
	const userId = randomUUID();
	const id = randomUUID();
	await db.insert(users).values({
		id: userId,
		walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
	});
	await db
		.insert(billingAccounts)
		.values({ id, ownerUserId: userId, balanceCredits: 0n });
	return { id, userId };
}

function marketOf() {
	const conditionId = `0x${randomUUID().replaceAll("-", "")}`;
	return {
		market: `prediction-market:polymarket:${conditionId}`,
		target: marketMakerTargetId(conditionId),
	};
}

async function seed(
	acct: { id: string; userId: string },
	m: { market: string; target: string },
	row: {
		status: string;
		ageMinutes: number;
		token: string;
		shares?: string;
		price?: string;
		family?: boolean;
	},
) {
	const id = randomUUID();
	const createdAt = new Date(Date.now() - row.ageMinutes * 60_000 - 123);
	await getSeedDb()
		.insert(polyCopyTradeFills)
		.values({
			billingAccountId: acct.id,
			createdByUserId: acct.userId,
			targetId: m.target,
			fillId: id,
			marketId: m.market,
			observedAt: createdAt,
			clientOrderId: id,
			orderId: `ord-${id}`,
			status: row.status,
			mode: "paper",
			attributes: {
				token_id: row.token,
				size_usdc: 2.35,
				limit_price: 0.47,
				quote_level: "0",
				placement_meta: { source: "test", n: 1 },
			},
			...(row.shares ? { shares: row.shares, price: row.price ?? "0.47" } : {}),
			...(row.family === false
				? {}
				: {
						algorithmId: FAMILY,
						algorithmVersionId: hash("a"),
						configHash: hash("b"),
						inputSnapshotId: hash("c"),
						assignmentId: "market-maker:candidate-a:test",
						correlationId: id,
					}),
			createdAt,
			updatedAt: createdAt,
		});
	return id;
}

describe("ONE_ACCOUNT_READ (real PostgreSQL, bug.5301)", () => {
	it("joins the queued reads of one account into one statement and hands each member its own rows", async () => {
		const a = await account();
		const b = await account();
		const m1 = marketOf();
		const m2 = marketOf();
		const m3 = marketOf();
		await seed(a, m1, {
			status: "filled",
			ageMinutes: 3,
			token: "101",
			shares: "5",
			price: "0.20",
		});
		await seed(a, m1, {
			status: "filled",
			ageMinutes: 1,
			token: "101",
			shares: "5",
			price: "0.29",
		});
		await seed(a, m1, { status: "open", ageMinutes: 1, token: "202" });
		await seed(a, m2, { status: "open", ageMinutes: 2, token: "303" });
		await seed(a, m2, {
			status: "filled",
			ageMinutes: 2,
			token: "404",
			shares: "3",
		});
		await seed(a, m3, { status: "open", ageMinutes: 2, token: "505" });
		// Another account's rows on the same market never come back (the tenant wall).
		await seed(b, m1, {
			status: "filled",
			ageMinutes: 1,
			token: "101",
			shares: "9",
		});
		await seed(b, m1, { status: "open", ageMinutes: 1, token: "202" });

		const statements: string[] = [];
		const logged = drizzle(
			postgres(process.env.DATABASE_SERVICE_URL as string, { max: 2 }),
			{ logger: { logQuery: (query) => void statements.push(query) } },
		) as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const ledger = createOrderLedger({
			db: logged,
			makerReadConcurrency: 1,
			readDb: logged,
			hotDb: logged,
			appDb: getAppDb() as unknown as PostgresJsDatabase<
				Record<string, unknown>
			>,
			logger: pino({ enabled: false }),
			resolveExecutionMode: async () => "paper",
		});
		const tenant = (acct: typeof a) =>
			ledger.forTenant({
				billing_account_id: acct.id,
				created_by_user_id: acct.userId,
			});
		const who = (acct: typeof a) => ({
			billing_account_id: acct.id,
			created_by_user_id: acct.userId,
		});

		// What each per-market read returns today (the unjoined paths).
		const expectExposure = await Promise.all(
			[m1, m2, m3].map((m) =>
				tenant(a).marketExposure(m.market, { with_lots: true }),
			),
		);
		const openOf = async (
			m: { market: string; target: string },
			tokens: string[],
		) =>
			(
				await Promise.all(
					tokens.map((token_id) =>
						tenant(a).findOpenForMarket({
							target_id: m.target,
							market_id: m.market,
							token_id,
						}),
					),
				)
			).flat();
		const expectOpen = [
			await openOf(m1, ["101", "202"]),
			await openOf(m2, ["303", "404"]),
		];

		statements.length = 0;
		const joined = await Promise.all([
			ledger.readMakerMarketExposure?.({
				...who(a),
				market_id: m1.market,
				with_lots: true,
			}),
			ledger.readMakerMarketExposure?.({
				...who(a),
				market_id: m2.market,
				with_lots: true,
			}),
			ledger.readMakerMarketExposure?.({
				...who(a),
				market_id: m3.market,
				with_lots: true,
			}),
			ledger.findOpenForMakerMarket?.({
				...who(a),
				target_id: m1.target,
				market_id: m1.market,
				token_ids: ["101", "202"],
			}),
			ledger.findOpenForMakerMarket?.({
				...who(a),
				target_id: m2.target,
				market_id: m2.market,
				token_ids: ["303", "404"],
			}),
		]);

		const fills = statements.filter((s) => s.includes("poly_copy_trade_fills"));
		// The first request runs alone at the idle gate; the four behind it are one statement.
		expect(fills).toHaveLength(2);
		expect(fills[1]).toContain("union all");

		const sorted = <T extends { target_id: string; token_id: string | null }>(
			rows: T[],
		) =>
			[...rows].sort((x, y) =>
				`${x.target_id}${x.token_id}`.localeCompare(
					`${y.target_id}${y.token_id}`,
				),
			);
		for (const [i, want] of expectExposure.entries()) {
			expect(sorted(joined[i] as never)).toEqual(sorted(want));
		}
		const key = (r: { client_order_id: string }) => r.client_order_id;
		const byId = <T extends { client_order_id: string }>(rows: T[]) =>
			[...rows].sort((x, y) => key(x).localeCompare(key(y)));
		expect(byId(joined[3] as never)).toEqual(byId(expectOpen[0] as never));
		expect(byId(joined[4] as never)).toEqual(byId(expectOpen[1] as never));
		// Own rows only: the other account's token-202 order is not in market 1's rows.
		expect(
			(joined[3] as Array<{ billing_account_id: string }>).every(
				(r) => r.billing_account_id === a.id,
			),
		).toBe(true);
		expect((joined[3] as unknown[]).length).toBe(1);
	});

	it("an idle gate runs each request alone, and a failed statement fails every member", async () => {
		const a = await account();
		const m = marketOf();
		await seed(a, m, { status: "open", ageMinutes: 1, token: "101" });
		const statements: string[] = [];
		const db = drizzle(
			postgres(process.env.DATABASE_SERVICE_URL as string, { max: 2 }),
			{ logger: { logQuery: (query) => void statements.push(query) } },
		) as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const ledger = createOrderLedger({
			db,
			makerReadConcurrency: 1,
			readDb: db,
			hotDb: db,
			appDb: getAppDb() as unknown as PostgresJsDatabase<
				Record<string, unknown>
			>,
			logger: pino({ enabled: false }),
			resolveExecutionMode: async () => "paper",
		});
		const args = { billing_account_id: a.id, created_by_user_id: a.userId };
		await ledger.readMakerMarketExposure?.({ ...args, market_id: m.market });
		await ledger.readMakerMarketExposure?.({ ...args, market_id: m.market });
		expect(
			statements.filter((s) => s.includes("poly_copy_trade_fills")),
		).toHaveLength(2);
		// A non-canonical token id still refuses before any statement.
		expect(() =>
			ledger.findOpenForMakerMarket?.({
				...args,
				target_id: m.target,
				market_id: m.market,
				token_ids: ["not-a-token"],
			}),
		).toThrow();
	});

	it("a failed statement rejects every joined member once and the next read still runs", async () => {
		const a = await account();
		const m = marketOf();
		let fail = true;
		const real = getSeedDb() as unknown as PostgresJsDatabase<
			Record<string, unknown>
		>;
		const flaky = new Proxy(real, {
			get(target, key, receiver) {
				if (key === "select" && fail) {
					return () => {
						throw new Error("boom");
					};
				}
				return Reflect.get(target, key, receiver);
			},
		});
		const ledger = createOrderLedger({
			db: real,
			makerReadConcurrency: 1,
			readDb: flaky,
			hotDb: real,
			appDb: getAppDb() as unknown as PostgresJsDatabase<
				Record<string, unknown>
			>,
			logger: pino({ enabled: false }),
			resolveExecutionMode: async () => "paper",
		});
		const args = {
			billing_account_id: a.id,
			created_by_user_id: a.userId,
			market_id: m.market,
		};
		const results = await Promise.allSettled([
			ledger.readMakerMarketExposure?.(args),
			ledger.readMakerMarketExposure?.(args),
			ledger.readMakerMarketExposure?.(args),
			ledger.readMakerMarketExposure?.(args),
		]);
		expect(results.map((r) => r.status)).toEqual([
			"rejected",
			"rejected",
			"rejected",
			"rejected",
		]);
		fail = false;
		await expect(ledger.readMakerMarketExposure?.(args)).resolves.toEqual([]);
	});
});
