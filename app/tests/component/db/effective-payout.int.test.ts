// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/effective-payout`
 * Purpose: Resolved-market readers value a leg at its effective payout (bug.5088): a recorded 50-50 split pays 0.5 a share, a NULL-payout winner pays 1, a loser 0. Covers the realized-pnl token map, the trader-comparison size-P/L SQL and the `effectivePayoutSql` fragment itself.
 * Scope: Real testcontainers Postgres via the seed client. No Polymarket IO.
 * Invariants:
 *   - ONE_RULE: `effectivePayoutSql` equals `effectivePayout` (TS) on every seeded row, including an `unknown` row with a payout.
 * Side-effects: IO (test database seed + cleanup)
 * Links: work/items/bug.5088
 * @public
 */

import { effectivePayout } from "@cogni/poly-market-provider/analysis";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readWalletTokenPnlMap } from "@/features/wallet-analysis/server/realized-pnl-service";
import { readTradeSizePnl } from "@/features/wallet-analysis/server/trader-comparison-service";
import { effectivePayoutSql } from "@/shared/db/market-outcome-payout";
import {
	polyMarketOutcomes,
	polyTraderFills,
	polyTraderWallets,
} from "@/shared/db/schema";

type ServiceDb = Parameters<typeof readWalletTokenPnlMap>[0]["db"];

const ADDRESS = `0x${"b5".repeat(20)}`;
const CONDITIONS = {
	nullWinner: "payout-null-winner",
	split: "payout-split",
	loser: "payout-loser",
	unknownWithPayout: "payout-unknown-with-payout",
	unknownNull: "payout-unknown-null",
} as const;
const tokenOf = (condition: string) => `tok-${condition}`;

let walletId = "";

describe("effective payout (bug.5088)", () => {
	const db = getSeedDb();

	beforeAll(async () => {
		const [wallet] = await db
			.insert(polyTraderWallets)
			.values({ walletAddress: ADDRESS, kind: "cogni_wallet", label: "payout" })
			.returning({ id: polyTraderWallets.id });
		if (!wallet) throw new Error("wallet seed failed");
		walletId = wallet.id;

		const observedAt = new Date(Date.now() - 3 * 86_400_000);
		// 20 shares bought for 10 USDC on each of the three resolved legs.
		await db.insert(polyTraderFills).values(
			[CONDITIONS.nullWinner, CONDITIONS.split, CONDITIONS.loser].map(
				(condition) => ({
					traderWalletId: walletId,
					source: "data-api" as const,
					nativeId: `payout-${condition}`,
					conditionId: condition,
					tokenId: tokenOf(condition),
					side: "BUY" as const,
					price: "0.5",
					shares: "20",
					sizeUsdc: "10",
					observedAt,
				}),
			),
		);
		const resolvedAt = new Date(Date.now() - 86_400_000);
		await db.insert(polyMarketOutcomes).values([
			// CLOB writer: winner with no payout recorded.
			{
				conditionId: CONDITIONS.nullWinner,
				tokenId: tokenOf(CONDITIONS.nullWinner),
				outcome: "winner",
				payout: null,
				resolvedAt,
			},
			// Chain writer: a 50-50 split writes winner with payout 0.5.
			{
				conditionId: CONDITIONS.split,
				tokenId: tokenOf(CONDITIONS.split),
				outcome: "winner",
				payout: "0.5",
				resolvedAt,
			},
			{
				conditionId: CONDITIONS.loser,
				tokenId: tokenOf(CONDITIONS.loser),
				outcome: "loser",
				payout: null,
				resolvedAt,
			},
			{
				conditionId: CONDITIONS.unknownWithPayout,
				tokenId: tokenOf(CONDITIONS.unknownWithPayout),
				outcome: "unknown",
				payout: "0.5",
			},
			{
				conditionId: CONDITIONS.unknownNull,
				tokenId: tokenOf(CONDITIONS.unknownNull),
				outcome: "unknown",
				payout: null,
			},
		]);
	});

	afterAll(async () => {
		await db
			.delete(polyMarketOutcomes)
			.where(
				inArray(polyMarketOutcomes.conditionId, Object.values(CONDITIONS)),
			);
		await db
			.delete(polyTraderWallets)
			.where(eq(polyTraderWallets.id, walletId));
	});

	it("readWalletTokenPnlMap values a NULL-payout winner at 1, a 0.5 split at 0.5 and a loser at 0", async () => {
		const map = await readWalletTokenPnlMap({
			db: db as unknown as ServiceDb,
			walletAddress: ADDRESS,
		});
		const leg = (condition: string) =>
			[...map.values()].find((row) => row.tokenId === tokenOf(condition));
		expect(leg(CONDITIONS.nullWinner)).toMatchObject({
			marketOutcome: "winner",
			redemptionProceedsUsdc: 20,
			pnlUsd: 10,
		});
		expect(leg(CONDITIONS.split)).toMatchObject({
			marketOutcome: "winner",
			redemptionProceedsUsdc: 10,
			pnlUsd: 0,
		});
		expect(leg(CONDITIONS.loser)).toMatchObject({
			marketOutcome: "loser",
			redemptionProceedsUsdc: 0,
			pnlUsd: -10,
		});
	});

	it("trader-comparison size-P/L values the same three legs at 10 + 0 - 10 = 0, not +10 for the split", async () => {
		const result = await readTradeSizePnl(
			db as unknown as Parameters<typeof readTradeSizePnl>[0],
			ADDRESS,
			"1970-01-01T00:00:00.000Z",
		);
		const total = result.buckets.reduce(
			(sum, bucket) => sum + bucket.pnlUsdc,
			0,
		);
		expect(total).toBeCloseTo(0, 6);
	});

	it("effectivePayoutSql equals the TS effectivePayout on every seeded row, including unknown with a payout", async () => {
		const rows = (await db.execute(sql`
      SELECT o.condition_id, o.outcome, o.payout AS recorded,
             ${effectivePayoutSql("o")} AS effective
      FROM poly_market_outcomes o
      WHERE o.condition_id IN (${sql.join(
				Object.values(CONDITIONS).map((c) => sql`${c}`),
				sql`, `,
			)})
    `)) as unknown as Array<{
			condition_id: string;
			outcome: string;
			recorded: string | null;
			effective: string | null;
		}>;
		const list = Array.isArray(rows)
			? rows
			: ((rows as unknown as { rows: typeof rows }).rows ?? []);
		expect(list).toHaveLength(Object.values(CONDITIONS).length);
		for (const row of list) {
			const expected = effectivePayout(row.outcome, row.recorded);
			expect(row.effective === null ? null : Number(row.effective)).toBe(
				expected,
			);
		}
		const byCondition = new Map(list.map((row) => [row.condition_id, row]));
		expect(
			Number(byCondition.get(CONDITIONS.unknownWithPayout)?.effective),
		).toBe(0.5);
		expect(byCondition.get(CONDITIONS.unknownNull)?.effective).toBeNull();
	});
});
