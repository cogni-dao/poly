// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for the market-delta writer (story.5031 S2, task.1791071009): the Drizzle
 * store's SQL (pair selection, tuple deletes, VALUES tombstones, typed leg and array resolution
 * upserts, by-reference retention, FORCE-RLS rows written by the service role) and one full tick against fake Data API and Gamma ports.
 */
import { randomUUID } from "node:crypto";
import {
	polyMarketDeltaRows,
	polyMarketDeltaRuns,
	polyMarketResolutions,
	polyPublicPositionLegs,
} from "@cogni/db-schema/market-delta";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, eq, inArray, or } from "drizzle-orm";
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
			.delete(polyMarketResolutions)
			.where(
				inArray(
					polyMarketResolutions.conditionId,
					[1, 2, 3, 4, 5].map(COND),
				),
			);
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
		// A leg holds typed inputs only (no vendor payload) and no tombstone.
		const redeemable = legs.find((l) => l.status === "REDEEMABLE");
		expect(redeemable).toMatchObject({
			tokenId: TOKEN(2, 1),
			totalCostUsdc: 5,
			currentSize: 10,
			absentRuns: 0,
			absentSince: null,
		});
		expect(redeemable).not.toHaveProperty("payload");
		// The settle price and the event state live once per condition.
		const resolutions = await db
			.select()
			.from(polyMarketResolutions)
			.where(inArray(polyMarketResolutions.conditionId, [COND(1), COND(2)]));
		const second2 = resolutions.find((r) => r.conditionId === COND(2));
		expect(resolutions).toHaveLength(2);
		expect(second2).toMatchObject({
			tokenIds: [TOKEN(2, 1), TOKEN(2, 2)],
			payouts: [0, 1],
			eventClosed: true,
		});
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

	it("drops a REDEEMABLE leg at once when a walked leg of another status replaced it (a redeem), not by absence", async () => {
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

	it("tombstones a leg a complete walk stops returning, counts it, keeps a leg that a row names for 24 hours, then drops it", async () => {
		const base = books.get(TARGET_WALLET) ?? [];
		books.set(TARGET_WALLET, [
			...base,
			row(TARGET_WALLET, 4, {
				status: "REDEEMABLE",
				current_size: 10,
				total_cost_usdc: 5,
				realized_pnl: 0,
				percent_realized_pnl: 0,
				last_event_at: ago(3 * DAY),
			}),
		]);
		markets.set(COND(4), gamma(4, [0, 1]));
		now += 70 * 60_000;
		await tick();
		const legOf = () =>
			db
				.select()
				.from(polyPublicPositionLegs)
				.where(
					and(
						eq(polyPublicPositionLegs.walletAddress, TARGET_WALLET),
						eq(polyPublicPositionLegs.conditionId, COND(4)),
					),
				);
		expect(await legOf()).toHaveLength(1);
		const rowHashOf = async () =>
			(
				await db
					.select()
					.from(polyMarketDeltaRows)
					.where(
						and(
							eq(polyMarketDeltaRows.billingAccountId, BILLING_ID),
							eq(polyMarketDeltaRows.market, `md-${suffix}-4`),
						),
					)
			)[0]?.rowHash;
		const hashWithLeg = await rowHashOf();
		expect(hashWithLeg).toBeDefined();

		// The vendor stops returning the leg. Three complete absences keep it, and it keeps counting.
		books.set(TARGET_WALLET, base);
		for (const absentRuns of [1, 2, 3]) {
			now += 70 * 60_000;
			const result = await tick();
			const [leg] = await legOf();
			expect(leg).toMatchObject({ absentRuns });
			expect(leg?.absentSince).not.toBeNull();
			expect(await rowHashOf()).toBe(hashWithLeg);
			expect(result.wallets.find((w) => w.wallet === TARGET_WALLET)).toMatchObject({
				absentLegs: 1,
				tombstonedLegs: absentRuns === 1 ? 1 : 0,
				droppedLegs: 0,
			});
		}
		// A row names this leg, so three complete absences are not enough: it waits 24 hours.
		now += 25 * 60 * 60_000;
		const third = await tick();
		expect(await legOf()).toHaveLength(0);
		expect(third.wallets.find((w) => w.wallet === TARGET_WALLET)).toMatchObject({
			droppedLegs: 1,
		});
		const dropped = await db
			.select()
			.from(polyMarketDeltaRuns)
			.where(eq(polyMarketDeltaRuns.walletAddress, TARGET_WALLET));
		expect(dropped.some((r) => r.droppedLegs === 1)).toBe(true);
	});

	it("retains by reference: a leg a row names stays at any age; an unreferenced leg of a long-closed event, an old-version row, orphan resolutions and old runs go", async () => {
		const far = NOW + 400 * DAY;
		// Market 5: only we hold it, so no delta row names it; its event closed two days before NOW.
		await db.insert(polyMarketResolutions).values({
			conditionId: COND(5),
			eventSlug: `md-${suffix}-5`,
			tokenIds: [TOKEN(5, 1), TOKEN(5, 2)],
			payouts: [1, 0],
			closedTime: new Date(NOW - 2 * DAY),
			eventClosed: true,
			// Inside the retention band: closed 10 days before the retention clock.
			eventClosedTime: new Date(far - 10 * DAY),
		});
		// Market 6: a leg with no resolution row, last traded 190 days before the retention clock.
		await db.insert(polyPublicPositionLegs).values({
			walletAddress: OUR_WALLET,
			conditionId: COND(6),
			tokenId: TOKEN(6, 1),
			status: "CLOSED",
			eventSlug: `md-${suffix}-6`,
			lastEventAt: new Date(far - 190 * DAY),
			avgPrice: 0.5,
			totalSize: 1,
			currentSize: 0,
			totalCostUsdc: 0,
			realizedPnl: 0,
			payloadHash: "unresolved",
			lastSeenRunId: randomUUID(),
		});
		await db.insert(polyPublicPositionLegs).values({
			walletAddress: OUR_WALLET,
			conditionId: COND(5),
			tokenId: TOKEN(5, 1),
			status: "CLOSED",
			eventSlug: `md-${suffix}-5`,
			lastEventAt: new Date(NOW - 40 * DAY),
			avgPrice: 0.5,
			totalSize: 1,
			currentSize: 0,
			totalCostUsdc: 0,
			realizedPnl: 0,
			payloadHash: "unreferenced",
			lastSeenRunId: randomUUID(),
		});
		// An older calculator version of a row the current version also holds.
		const [current] = await db
			.select()
			.from(polyMarketDeltaRows)
			.where(
				and(
					eq(polyMarketDeltaRows.billingAccountId, BILLING_ID),
					eq(polyMarketDeltaRows.market, `md-${suffix}-1`),
				),
			);
		if (!current) throw new Error("seed row missing");
		await db
			.insert(polyMarketDeltaRows)
			.values({ ...current, calculatorVersion: 1 });
		const legsBefore = await db
			.select()
			.from(polyPublicPositionLegs)
			.where(
				inArray(polyPublicPositionLegs.walletAddress, [
					OUR_WALLET,
					TARGET_WALLET,
				]),
			);

		const counts = await store.retain({
			nowMs: far,
			calculatorVersion: 2,
			wallets: [OUR_WALLET, TARGET_WALLET],
			batch: 100,
			eventClosedBeforeMs: far - 7 * DAY,
			eventClosedAfterMs: far - 21 * DAY,
			unresolvedLegBeforeMs: far - 180 * DAY,
			unresolvedLegAfterMs: far - 210 * DAY,
			supersededRowsBeforeMs: far - 30 * DAY,
			runsBeforeMs: far - 14 * DAY,
		});
		expect(counts.unreferencedLegs).toBe(1);
		expect(counts.unresolvedLegs).toBe(1);
		expect(counts.supersededRows).toBe(1);
		expect(counts.orphanResolutions).toBeGreaterThanOrEqual(1);

		const legsAfter = await db
			.select()
			.from(polyPublicPositionLegs)
			.where(
				inArray(polyPublicPositionLegs.walletAddress, [
					OUR_WALLET,
					TARGET_WALLET,
				]),
			);
		// Every leg a row names is still here, however old.
		expect(legsAfter.map((l) => l.conditionId).sort()).toEqual(
			legsBefore
				.filter((l) => l.conditionId !== COND(5) && l.conditionId !== COND(6))
				.map((l) => l.conditionId)
				.sort(),
		);
		const versions = await db
			.select()
			.from(polyMarketDeltaRows)
			.where(
				and(
					eq(polyMarketDeltaRows.billingAccountId, BILLING_ID),
					eq(polyMarketDeltaRows.market, `md-${suffix}-1`),
				),
			);
		expect(versions.map((r) => r.calculatorVersion)).toEqual([2]);
		// Old runs expire; the newest complete run of each wallet stays for the freshness reading.
		const runs = await db
			.select()
			.from(polyMarketDeltaRuns)
			.where(
				inArray(polyMarketDeltaRuns.walletAddress, [OUR_WALLET, TARGET_WALLET]),
			);
		expect(runs.filter((r) => r.walletAddress === OUR_WALLET)).toHaveLength(1);
		expect(runs.filter((r) => r.walletAddress === TARGET_WALLET)).toHaveLength(1);
		expect(runs.every((r) => r.complete)).toBe(true);
	});
});
