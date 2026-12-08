// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/market-delta-rows-rls.int.test`
 * Purpose: Prove, on real Postgres, that `poly_market_delta_rows` (the market-delta migration) is private to its tenant: the owner reads and writes it,
 *   a live `account:read` grantee reads it and nothing else, and a stranger, a wrong-scope, an expired and a revoked grantee read zero rows.
 * Scope: Real Postgres app/service roles through the app `withTenantScope`; the table's `tenant_isolation` owner policy and the add-only
 *   `poly_market_delta_rows_delegated_select` policy. Does not test the writer (S2) or the read capability (S3).
 * Invariants:
 *   - OWNER_AND_DELEGATE_BOTH_SEE_ROWS: non-zero for both, and identical (FORCE RLS makes a policy mistake return nothing, not raise).
 *   - CROSS_TENANT_IS_ZERO: a grant on account A never exposes account B.
 *   - DELEGATED_READ_GRANTS_NO_WRITE: the delegate cannot insert, update or delete; the owner can write only its own account.
 * Side-effects: IO (testcontainers Postgres)
 * Links: task.1791071019, app/src/adapters/server/db/migrations/*_market_delta_v2_rows.sql (the market-delta migration), app/tests/component/db/account-grant-rls.int.test.ts (precedent)
 * @internal
 */

import { randomUUID } from "node:crypto";
import { polyMarketDeltaRows } from "@cogni/db-schema/market-delta";
import { toUserId, userActor } from "@cogni/ids";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, asc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@/adapters/server/db/client";
import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import { billingAccounts, users } from "@/shared/db/schema";

type Principal = { userId: string; name: string };
type Tenant = Principal & { billingAccountId: string };

const future = new Date("2099-01-01T00:00:00.000Z");
const past = new Date("2000-01-01T00:00:00.000Z");
const longAgo = new Date("1999-01-01T00:00:00.000Z");
const TARGET_WALLET = `0x${"2".repeat(40)}`;

function principal(name: string): Principal {
	return { userId: randomUUID(), name };
}

function tenant(name: string): Tenant {
	return { ...principal(name), billingAccountId: randomUUID() };
}

function randomWalletAddress(): string {
	const first = randomUUID().replace(/-/g, "");
	const second = randomUUID().replace(/-/g, "");
	return `0x${first}${second}`.slice(0, 42);
}

/** A comparable market row; CHECK-valid. */
function row(account: Tenant, ourWallet: string, market: string) {
	return {
		ourWallet,
		targetWallet: TARGET_WALLET,
		market,
		calculatorVersion: 2,
		billingAccountId: account.billingAccountId,
		finishedAt: new Date("2026-12-03T08:00:00.000Z"),
		ourLegs: 4,
		ourCostUsdc: "9.57",
		ourPnlUsdc: "0.43",
		ourReturnPct: "4.53",
		ourFeesUsdc: "0.2",
		targetLegs: 10,
		targetCostUsdc: "95213",
		targetPnlUsdc: "-18527",
		targetReturnPct: "-19.46",
		targetFeesUsdc: "762.79",
		entered: true,
		signedGapPct: "-23.99",
		absGapPct: "23.99",
		rowHash: `hash-${market}`,
		runId: randomUUID(),
	};
}

describe("poly_market_delta_rows RLS (tenant_isolation + delegated select)", () => {
	let db: Database;
	const ownerA = tenant("Market delta owner A");
	const ownerB = tenant("Market delta owner B");
	const delegate = principal("Live account:read delegate");
	const wrongScope = principal("Wrong-scope delegate");
	const expired = principal("Expired delegate");
	const revoked = principal("Revoked delegate");
	const stranger = principal("Stranger");
	const principals = [
		ownerA,
		ownerB,
		delegate,
		wrongScope,
		expired,
		revoked,
		stranger,
	];
	const walletA = randomWalletAddress().toLowerCase();
	const walletB = randomWalletAddress().toLowerCase();
	const marketsA = [`rls-a1-${randomUUID()}`, `rls-a2-${randomUUID()}`];
	const marketB = `rls-b1-${randomUUID()}`;
	const allMarkets = [...marketsA, marketB];

	beforeAll(async () => {
		db = getAppDb();
		const seedDb = getSeedDb();
		await seedDb.insert(users).values(
			principals.map((entry) => ({
				id: entry.userId,
				name: entry.name,
				walletAddress: randomWalletAddress(),
			})),
		);
		await seedDb.insert(billingAccounts).values([
			{
				id: ownerA.billingAccountId,
				ownerUserId: ownerA.userId,
				balanceCredits: 0n,
			},
			{
				id: ownerB.billingAccountId,
				ownerUserId: ownerB.userId,
				balanceCredits: 0n,
			},
		]);
		const grant = (
			agent: Principal,
			extra: Partial<Parameters<typeof seedAccountGrant>[1]> = {},
		) =>
			seedAccountGrant(seedDb, {
				principalId: agent.userId,
				accountId: ownerA.billingAccountId,
				approvedBy: ownerA.userId,
				expiresAt: future,
				...extra,
			});
		await grant(delegate);
		await grant(wrongScope, { scope: "knowledge:contribute" });
		await grant(expired, { grantedAt: longAgo, expiresAt: past });
		await grant(revoked, {
			grantedAt: new Date("2026-10-01T00:00:00.000Z"),
			revokedAt: new Date("2026-10-04T00:00:00.000Z"),
		});
		await seedDb
			.insert(polyMarketDeltaRows)
			.values([
				...marketsA.map((market) => row(ownerA, walletA, market)),
				row(ownerB, walletB, marketB),
			]);
	});

	afterAll(async () => {
		const seedDb = getSeedDb();
		await seedDb
			.delete(polyMarketDeltaRows)
			.where(inArray(polyMarketDeltaRows.market, allMarkets));
		await deleteAccountGrants(seedDb, [ownerA.billingAccountId]);
		await seedDb
			.delete(billingAccounts)
			.where(
				inArray(billingAccounts.id, [
					ownerA.billingAccountId,
					ownerB.billingAccountId,
				]),
			);
		await seedDb.delete(users).where(
			inArray(
				users.id,
				principals.map((entry) => entry.userId),
			),
		);
	});

	async function readMarkets(userId: string): Promise<string[]> {
		return withTenantScope(db, userActor(toUserId(userId)), async (tx) => {
			const rows = await tx
				.select({ market: polyMarketDeltaRows.market })
				.from(polyMarketDeltaRows)
				.where(inArray(polyMarketDeltaRows.market, allMarkets))
				.orderBy(asc(polyMarketDeltaRows.market));
			return rows.map((r) => r.market);
		});
	}

	it("the owner reads its own rows and no other tenant's", async () => {
		expect(await readMarkets(ownerA.userId)).toEqual([...marketsA].sort());
		expect(await readMarkets(ownerB.userId)).toEqual([marketB]);
	});

	it("a live account:read grantee reads exactly the owner's rows, and not the second tenant's", async () => {
		const delegated = await readMarkets(delegate.userId);
		expect(delegated).toEqual(await readMarkets(ownerA.userId));
		expect(delegated).not.toContain(marketB);
	});

	it.each([
		["a stranger", stranger],
		["a wrong-scope grantee", wrongScope],
		["an expired grantee", expired],
		["a revoked grantee", revoked],
	])("%s reads zero rows", async (_label, actor) => {
		expect(await readMarkets(actor.userId)).toEqual([]);
	});

	it("the delegate cannot write: insert is refused, update and delete touch nothing", async () => {
		await expect(
			withTenantScope(db, userActor(toUserId(delegate.userId)), (tx) =>
				tx
					.insert(polyMarketDeltaRows)
					.values(row(ownerA, walletA, `rls-denied-${randomUUID()}`)),
			),
		).rejects.toThrow();
		const updated = await withTenantScope(
			db,
			userActor(toUserId(delegate.userId)),
			(tx) =>
				tx
					.update(polyMarketDeltaRows)
					.set({ rowHash: "tampered" })
					.where(eq(polyMarketDeltaRows.market, marketsA[0] as string))
					.returning({ market: polyMarketDeltaRows.market }),
		);
		expect(updated).toEqual([]);
		const deleted = await withTenantScope(
			db,
			userActor(toUserId(delegate.userId)),
			(tx) =>
				tx
					.delete(polyMarketDeltaRows)
					.where(eq(polyMarketDeltaRows.market, marketsA[0] as string))
					.returning({ market: polyMarketDeltaRows.market }),
		);
		expect(deleted).toEqual([]);
		const [still] = await getSeedDb()
			.select({ rowHash: polyMarketDeltaRows.rowHash })
			.from(polyMarketDeltaRows)
			.where(eq(polyMarketDeltaRows.market, marketsA[0] as string));
		expect(still?.rowHash).toBe(`hash-${marketsA[0]}`);
	});

	it("the owner writes its own account and is refused another tenant's", async () => {
		const market = `rls-own-${randomUUID()}`;
		await withTenantScope(db, userActor(toUserId(ownerA.userId)), (tx) =>
			tx.insert(polyMarketDeltaRows).values(row(ownerA, walletA, market)),
		);
		try {
			const updated = await withTenantScope(
				db,
				userActor(toUserId(ownerA.userId)),
				(tx) =>
					tx
						.update(polyMarketDeltaRows)
						.set({ rowHash: "owner-updated" })
						.where(and(eq(polyMarketDeltaRows.market, market)))
						.returning({ market: polyMarketDeltaRows.market }),
			);
			expect(updated).toEqual([{ market }]);
			await expect(
				withTenantScope(db, userActor(toUserId(ownerA.userId)), (tx) =>
					tx
						.insert(polyMarketDeltaRows)
						.values(row(ownerB, walletB, `rls-cross-${randomUUID()}`)),
				),
			).rejects.toThrow();
		} finally {
			await getSeedDb()
				.delete(polyMarketDeltaRows)
				.where(eq(polyMarketDeltaRows.market, market));
		}
	});
});
