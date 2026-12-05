// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for the market-delta writer (story.5031 S2, task.1791071009): the Drizzle
 * store's SQL (pair selection, tuple deletes, VALUES updates, jsonb upserts, FORCE-RLS rows
 * written by the service role) and one full tick against fake Data API and Gamma ports.
 */
import { randomUUID } from "node:crypto";
import {
	polyMarketDeltaRows,
	polyMarketDeltaRuns,
	polyPublicPositionLegs,
} from "@cogni/db-schema/market-delta";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, inArray, or } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type DataApiPositionRow,
	type GammaMarketPayload,
	runMarketDeltaRefreshTick,
} from "@/features/wallet-analysis/server/market-delta-writer";
import { createDrizzleMarketDeltaStore } from "@/features/wallet-analysis/server/market-delta-writer-store";
import {
	billingAccounts,
	polyCopyTradeTargets,
	polyWalletBalanceSnapshots,
	polyWalletConnections,
	polyWalletGrants,
	users,
} from "@/shared/db/schema";

const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const suffix = randomUUID().replaceAll("-", "");
const USER_ID = `market-delta-user-${suffix}`;
const BILLING_ID = `market-delta-billing-${suffix}`;
const OUR_WALLET = hex40();
const TARGET_WALLET = hex40();
const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const DAY = 86_400_000;
const ago = (ms: number) => Math.floor((NOW - ms) / 1000);
const COND = (n: number) =>
	`0x${suffix.slice(0, 8)}${n.toString(16).padStart(56, "0")}`;
const TOKEN = (n: number, side: 1 | 2) => `${suffix.slice(0, 6)}${n}${side}`;

function row(
	wallet: string,
	n: number,
	over: Partial<DataApiPositionRow> = {},
): DataApiPositionRow {
	return {
		proxy_wallet: wallet,
		condition_id: COND(n),
		token_id: TOKEN(n, 1),
		status: "CLOSED",
		event_slug: `md-${suffix}-${n}`,
		event_id: `${n}`,
		last_event_at: ago(2 * DAY),
		avg_price: 0.5,
		total_size: 10,
		current_size: 0,
		total_cost_usdc: 0,
		realized_pnl: 5,
		percent_realized_pnl: 100,
		...over,
	};
}

function gamma(n: number, prices: [number, number]): GammaMarketPayload {
	const closedAt = new Date(NOW - 2 * DAY);
	return {
		conditionId: COND(n),
		closed: true,
		closedTime: closedAt
			.toISOString()
			.replace("T", " ")
			.replace("Z", "")
			.replace(/(\.\d{3})$/, "$1000+00"),
		clobTokenIds: JSON.stringify([TOKEN(n, 1), TOKEN(n, 2)]),
		outcomePrices: JSON.stringify(prices.map(String)),
		resolutionStatus: null,
		events: [
			{
				id: `${n}`,
				slug: `md-${suffix}-${n}`,
				closed: true,
				closedTime: closedAt.toISOString(),
			},
		],
	};
}

describe("market-delta writer against Postgres", () => {
	const db = getSeedDb();
	const store = createDrizzleMarketDeltaStore({ db });
	const books = new Map<string, DataApiPositionRow[]>();
	const markets = new Map<string, GammaMarketPayload>();
	let now = NOW;

	const lines: Record<string, unknown>[] = [];
	const logger = {
		info: (o: Record<string, unknown>) => lines.push(o),
		warn: (o: Record<string, unknown>) => lines.push(o),
		error: (o: Record<string, unknown>) => lines.push(o),
		debug: () => undefined,
		child() {
			return logger;
		},
	} as never;
	const tick = () =>
		runMarketDeltaRefreshTick({
			store,
			logger,
			nowMs: () => now,
			sleep: async () => undefined,
			limits: { backfillDays: 0 },
			dataApi: {
				async listPage(wallet, params) {
					const pool = (books.get(wallet) ?? []).filter(
						(r) =>
							r.status === params.status &&
							(r.last_event_at ?? 0) >= (params.start ?? 0) &&
							(r.last_event_at ?? 0) <= (params.end ?? Number.MAX_SAFE_INTEGER),
					);
					return { positions: pool, rejectedRows: 0, nextCursor: null };
				},
			},
			gamma: {
				async listClosedMarkets(ids) {
					return ids.flatMap((id) => {
						const m = markets.get(id);
						return m ? [m] : [];
					});
				},
			},
		});

	beforeAll(async () => {
		await db.insert(users).values({
			id: USER_ID,
			name: USER_ID,
			walletAddress: OUR_WALLET,
		});
		await db.insert(billingAccounts).values({
			id: BILLING_ID,
			ownerUserId: USER_ID,
			balanceCredits: 0n,
		});
		const [connection] = await db
			.insert(polyWalletConnections)
			.values({
				billingAccountId: BILLING_ID,
				createdByUserId: USER_ID,
				privyWalletId: `privy-${suffix}`,
				address: OUR_WALLET,
				funderAddress: OUR_WALLET,
				clobApiKeyCiphertext: Buffer.from("component-test"),
				encryptionKeyId: "component-test",
				custodialConsentAcceptedAt: new Date(),
				custodialConsentActorKind: "user",
				custodialConsentActorId: USER_ID,
			})
			.returning({ id: polyWalletConnections.id });
		if (!connection) throw new Error("connection seed failed");
		await db.insert(polyWalletGrants).values({
			billingAccountId: BILLING_ID,
			walletConnectionId: connection.id,
			createdByUserId: USER_ID,
			scopes: ["poly:trade:buy", "poly:trade:sell"],
			perOrderUsdcCap: "10.00",
			dailyUsdcCap: "100.00",
			hourlyFillsCap: 100,
			expiresAt: new Date("2099-01-01T00:00:00Z"),
		});
		await db.insert(polyCopyTradeTargets).values({
			billingAccountId: BILLING_ID,
			createdByUserId: USER_ID,
			targetWallet: TARGET_WALLET,
		});
	});

	afterAll(async () => {
		const wallets = [OUR_WALLET, TARGET_WALLET];
		await db
			.delete(polyMarketDeltaRows)
			.where(eq(polyMarketDeltaRows.billingAccountId, BILLING_ID));
		await db
			.delete(polyPublicPositionLegs)
			.where(inArray(polyPublicPositionLegs.walletAddress, wallets));
		await db
			.delete(polyMarketDeltaRuns)
			.where(inArray(polyMarketDeltaRuns.walletAddress, wallets));
		await db
			.delete(polyWalletBalanceSnapshots)
			.where(eq(polyWalletBalanceSnapshots.billingAccountId, BILLING_ID));
		await db
			.delete(polyCopyTradeTargets)
			.where(eq(polyCopyTradeTargets.billingAccountId, BILLING_ID));
		await db
			.delete(polyWalletGrants)
			.where(eq(polyWalletGrants.billingAccountId, BILLING_ID));
		await db
			.delete(polyWalletConnections)
			.where(eq(polyWalletConnections.billingAccountId, BILLING_ID));
		await db.delete(billingAccounts).where(eq(billingAccounts.id, BILLING_ID));
		await db.delete(users).where(eq(users.id, USER_ID));
	});

	it("selects the live copy pair, and drops it when the wallet is known to hold no collateral", async () => {
		expect(
			(await store.listPairs()).filter((p) => p.ourWallet === OUR_WALLET),
		).toEqual([
			{
				billingAccountId: BILLING_ID,
				ourWallet: OUR_WALLET,
				targetWallet: TARGET_WALLET,
			},
		]);
		await db.insert(polyWalletBalanceSnapshots).values({
			billingAccountId: BILLING_ID,
			address: OUR_WALLET,
			usdcE: "0",
			pusd: "0",
			pol: "1",
			status: "ok",
			observedAt: new Date(),
		});
		expect(
			(await store.listPairs()).filter((p) => p.ourWallet === OUR_WALLET),
		).toEqual([]);
		await db
			.delete(polyWalletBalanceSnapshots)
			.where(eq(polyWalletBalanceSnapshots.billingAccountId, BILLING_ID));
	});

	it("writes legs, rows and complete runs, then skips every unchanged write the next hour", async () => {
		books.set(TARGET_WALLET, [
			row(TARGET_WALLET, 1),
			row(TARGET_WALLET, 2, {
				status: "REDEEMABLE",
				current_size: 10,
				total_cost_usdc: 5,
				realized_pnl: 0,
				percent_realized_pnl: 0,
				last_event_at: ago(3 * DAY),
			}),
		]);
		books.set(OUR_WALLET, [
			row(OUR_WALLET, 1, { realized_pnl: 2, percent_realized_pnl: 40 }),
		]);
		markets.set(COND(1), gamma(1, [1, 0]));
		markets.set(COND(2), gamma(2, [0, 1]));

		const first = await tick();
		const ours = first.wallets.filter((w) =>
			[OUR_WALLET, TARGET_WALLET].includes(w.wallet),
		);
		expect(ours.map((w) => w.complete)).toEqual([true, true]);

		const rows = await db
			.select()
			.from(polyMarketDeltaRows)
			.where(eq(polyMarketDeltaRows.billingAccountId, BILLING_ID));
		expect(rows.map((r) => r.market).sort()).toEqual([
			`md-${suffix}-1`,
			`md-${suffix}-2`,
		]);
		const entered = rows.find((r) => r.market === `md-${suffix}-1`);
		expect(Number(entered?.absGapPct)).toBeCloseTo(60, 6);
		expect(entered?.entered).toBe(true);
		const legs = await db
			.select()
			.from(polyPublicPositionLegs)
			.where(
				or(
					eq(polyPublicPositionLegs.walletAddress, OUR_WALLET),
					eq(polyPublicPositionLegs.walletAddress, TARGET_WALLET),
				),
			);
		expect(legs).toHaveLength(3);
		const redeemable = legs.find((l) => l.status === "REDEEMABLE");
		expect(Number(redeemable?.settlePrice)).toBe(0);
		expect(redeemable?.eventClosed).toBe(true);
		expect(redeemable?.payload).toMatchObject({ token_id: TOKEN(2, 1) });
		const runs = await db
			.select()
			.from(polyMarketDeltaRuns)
			.where(
				inArray(polyMarketDeltaRuns.walletAddress, [OUR_WALLET, TARGET_WALLET]),
			);
		expect(runs.every((r) => r.complete && r.reason === null)).toBe(true);

		now += 70 * 60_000;
		const second = await tick();
		expect(
			second.wallets
				.filter((w) => [OUR_WALLET, TARGET_WALLET].includes(w.wallet))
				.map((w) => [w.changedLegs, w.changedRows]),
		).toEqual([
			[0, 0],
			[0, 0],
		]);
	});

	it("removes a REDEEMABLE leg a complete walk no longer returns and a leg a redeem replaced", async () => {
		// Market 2 was redeemed: the REDEEMABLE leg is gone and a CLOSED leg took its place.
		books.set(TARGET_WALLET, [
			row(TARGET_WALLET, 1),
			row(TARGET_WALLET, 2, {
				last_event_at: ago(60_000),
				realized_pnl: -5,
				percent_realized_pnl: -100,
			}),
		]);
		now += 70 * 60_000;
		await tick();
		const legs = await db
			.select()
			.from(polyPublicPositionLegs)
			.where(eq(polyPublicPositionLegs.walletAddress, TARGET_WALLET));
		expect(
			legs
				.map((l) => `${l.conditionId === COND(2) ? 2 : 1}:${l.status}`)
				.sort(),
		).toEqual(["1:CLOSED", "2:CLOSED"]);
	});

	it("expires legs 35 days after their condition closed unless a fresh row needs them", async () => {
		const removed = await store.deleteExpiredLegs(
			TARGET_WALLET,
			NOW + 60 * DAY - 35 * DAY,
		);
		// Rows finished two days before NOW are older than that horizon: nothing keeps the legs.
		expect(removed).toBeGreaterThan(0);
		const left = await db
			.select()
			.from(polyPublicPositionLegs)
			.where(eq(polyPublicPositionLegs.walletAddress, TARGET_WALLET));
		expect(left).toHaveLength(0);
	});
});
