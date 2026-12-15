// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/pnl-condition-digest-stage-a`
 * Purpose: Prove Stage A (`0121`) metadata-only `pnl_condition_digest`
 *   column + `BEFORE` trigger safety and `service_poly` (`BYPASSRLS`)
 *   resumable backfill across multi-user `FORCE RLS` rows (task.1791071044).
 * Scope: Real PostgreSQL 15 via Testcontainers.
 */

import { createHash, randomUUID } from "node:crypto";
import { polyCopyTradeFills } from "@cogni/poly-db-schema/copy-trade";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { backfillPnlConditionDigest } from "@/features/wallet-analysis/server/pnl-condition-digest-backfill";
import {
	billingAccounts,
	polyCopyTradeTargets,
	users,
} from "@/shared/db/schema";

const md5Hex = (value: string) =>
	createHash("md5").update(value.toLowerCase()).digest("hex");

describe("Stage A pnl_condition_digest trigger, snapshot safety, and FORCE RLS backfill", () => {
	const tag = randomUUID().slice(0, 8);
	const ownerA = `pnl-stage-a-owner-a-${tag}`;
	const ownerB = `pnl-stage-a-owner-b-${tag}`;
	const delegateA = `pnl-stage-a-delegate-a-${tag}`;
	const accountA = randomUUID();
	const accountB = randomUUID();
	const targetA = randomUUID();
	const targetB = randomUUID();
	const baseTime = new Date("2026-12-01T12:00:00.000Z");

	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values([
			{
				id: ownerA,
				name: ownerA,
				walletAddress: `0x11111111111111111111111111111111${tag}`,
			},
			{
				id: ownerB,
				name: ownerB,
				walletAddress: `0x22222222222222222222222222222222${tag}`,
			},
			{
				id: delegateA,
				name: delegateA,
				walletAddress: `0x33333333333333333333333333333333${tag}`,
			},
		]);
		await seed.insert(billingAccounts).values([
			{ id: accountA, ownerUserId: ownerA, balanceCredits: 0n },
			{ id: accountB, ownerUserId: ownerB, balanceCredits: 0n },
		]);
		await seed.insert(polyCopyTradeTargets).values([
			{
				id: targetA,
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetWallet: `0xaaaa1111111111111111111111111111${tag}`,
			},
			{
				id: targetB,
				billingAccountId: accountB,
				createdByUserId: ownerB,
				targetWallet: `0xbbbb2222222222222222222222222222${tag}`,
			},
		]);
	});

	afterAll(async () => {
		const seed = getSeedDb();
		await seed.execute(
			sql`DELETE FROM poly_copy_trade_fills WHERE billing_account_id IN (${accountA}, ${accountB})`,
		);
		await seed.execute(
			sql`DELETE FROM poly_copy_trade_targets WHERE billing_account_id IN (${accountA}, ${accountB})`,
		);
		await seed.execute(
			sql`DELETE FROM billing_accounts WHERE id IN (${accountA}, ${accountB})`,
		);
		await seed.execute(
			sql`DELETE FROM users WHERE id IN (${ownerA}, ${ownerB}, ${delegateA})`,
		);
	});

	it("maintains pnl_condition_digest on INSERT, condition UPDATE, NULL reset, and unchanged-condition fast path", async () => {
		const seed = getSeedDb();
		const fillId = `stage-a-trig-${tag}`;
		const largeCondition = `0xLARGE_${"a".repeat(40_000)}`;
		try {
			await seed.insert(polyCopyTradeFills).values({
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetA,
				fillId,
				marketId: `prediction-market:polymarket:0xFALLBACK_${tag}`,
				observedAt: baseTime,
				clientOrderId: `coid-${fillId}`,
				status: "filled",
				mode: "live",
				shares: "5",
				price: "0.5",
				attributes: { condition_id: `0xATTR_${tag}` },
			});
			const readDigest = async () => {
				const res = await seed.execute(
					sql`SELECT pnl_condition_digest FROM poly_copy_trade_fills WHERE billing_account_id = ${accountA} AND fill_id = ${fillId}`,
				);
				const rows = Array.isArray(res) ? res : res.rows;
				return rows[0]?.pnl_condition_digest as string | null;
			};
			expect(await readDigest()).toBe(md5Hex(`0xATTR_${tag}`));

			// Unchanged condition_id + non-null digest fast path preserves digest when patching attributes.
			await seed.execute(
				sql`UPDATE poly_copy_trade_fills SET attributes = attributes || '{"post_only": true}'::jsonb WHERE billing_account_id = ${accountA} AND fill_id = ${fillId}`,
			);
			expect(await readDigest()).toBe(md5Hex(`0xATTR_${tag}`));

			// Clearing condition_id falls back to stripped market_id.
			await seed.execute(
				sql`UPDATE poly_copy_trade_fills SET attributes = attributes || '{"condition_id": ""}'::jsonb WHERE billing_account_id = ${accountA} AND fill_id = ${fillId}`,
			);
			expect(await readDigest()).toBe(md5Hex(`0xFALLBACK_${tag}`));

			// Updating market_id recomputes digest.
			await seed.execute(
				sql`UPDATE poly_copy_trade_fills SET market_id = ${`prediction-market:polymarket:${largeCondition}`} WHERE billing_account_id = ${accountA} AND fill_id = ${fillId}`,
			);
			expect(await readDigest()).toBe(md5Hex(largeCondition));

			// Manual NULL reset is immediately repaired by the BEFORE UPDATE trigger.
			await seed.execute(
				sql`UPDATE poly_copy_trade_fills SET pnl_condition_digest = NULL WHERE billing_account_id = ${accountA} AND fill_id = ${fillId}`,
			);
			expect(await readDigest()).toBe(md5Hex(largeCondition));
		} finally {
			await seed.execute(
				sql`DELETE FROM poly_copy_trade_fills WHERE billing_account_id = ${accountA} AND fill_id = ${fillId}`,
			);
		}
	});

	it("preserves pre-existing rows for concurrent REPEATABLE READ snapshots during Stage A DDL", async () => {
		const schema = `pnl_stage_a_mvcc_${tag}`;
		const appClient = getAppDb().$client;
		const seedClient = getSeedDb().$client;
		let tx1Started: (() => void) | undefined;
		let allowTx1Read: (() => void) | undefined;
		const waitTx1Started = new Promise<void>((r) => {
			tx1Started = r;
		});
		const waitAllowTx1Read = new Promise<void>((r) => {
			allowTx1Read = r;
		});

		try {
			await appClient.unsafe(`CREATE SCHEMA "${schema}"`);
			await appClient.unsafe(`
				CREATE TABLE "${schema}".fills_clone (
					billing_account_id text NOT NULL,
					created_by_user_id text NOT NULL,
					market_id text NOT NULL,
					attributes jsonb
				);
				INSERT INTO "${schema}".fills_clone VALUES
					('${accountA}', '${ownerA}', 'prediction-market:polymarket:0xMVCC1', '{"condition_id":"0xMVCC1"}'),
					('${accountB}', '${ownerB}', 'prediction-market:polymarket:0xMVCC2', NULL);
				ALTER TABLE "${schema}".fills_clone ENABLE ROW LEVEL SECURITY;
				ALTER TABLE "${schema}".fills_clone FORCE ROW LEVEL SECURITY;
				CREATE POLICY clone_sel ON "${schema}".fills_clone FOR SELECT USING (true);
				GRANT USAGE ON SCHEMA "${schema}" TO PUBLIC;
				GRANT SELECT ON "${schema}".fills_clone TO PUBLIC;
			`);

			// Session 1 mimics executeAccountRead: REPEATABLE READ snapshot + query on another table BEFORE touching fills.
			const readerPromise = seedClient.begin(async (tx1) => {
				await tx1.unsafe(
					"SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
				);
				await tx1`SELECT id FROM billing_accounts WHERE id = ${accountA}`;
				tx1Started?.();
				await waitAllowTx1Read;
				return tx1.unsafe(
					`SELECT market_id FROM "${schema}".fills_clone ORDER BY market_id`,
				);
			});

			await waitTx1Started;
			// Session 2 executes Stage A metadata-only ADD COLUMN + trigger while Session 1 holds an older snapshot.
			await appClient.begin(async (tx2) => {
				await tx2.unsafe("SET LOCAL lock_timeout = '5s'");
				await tx2.unsafe(
					`ALTER TABLE "${schema}".fills_clone ADD COLUMN pnl_condition_digest text`,
				);
				await tx2.unsafe(`
					CREATE TRIGGER clone_digest_trg
					BEFORE INSERT OR UPDATE OF market_id, attributes, pnl_condition_digest
					ON "${schema}".fills_clone
					FOR EACH ROW EXECUTE FUNCTION poly_copy_trade_fills_pnl_digest_fn()
				`);
			});
			allowTx1Read?.();

			const visibleRows = await readerPromise;
			expect(visibleRows).toHaveLength(2);
		} finally {
			await appClient.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		}
	});

	it("backfills multi-user NULL rows via service_poly while FORCE RLS stays active", async () => {
		const appClient = getAppDb().$client;
		const seed = getSeedDb();
		const ids = [
			{
				id: `bf-a1-${tag}`,
				acct: accountA,
				creator: ownerA,
				target: targetA,
				cond: `0xBF_A1_${tag}`,
				mode: "live",
			},
			{
				id: `bf-a2-${tag}`,
				acct: accountA,
				creator: delegateA,
				target: targetA,
				cond: `0xBF_A2_${tag}`,
				mode: "live",
			},
			{
				id: `bf-b1-${tag}`,
				acct: accountB,
				creator: ownerB,
				target: targetB,
				cond: `0xBF_B1_${tag}`,
				mode: "paper",
			},
			{
				id: `bf-b2-${tag}`,
				acct: accountB,
				creator: ownerB,
				target: targetB,
				cond: `0xBF_B2_${tag}`,
				mode: "live",
			},
		];
		try {
			// Verify FORCE RLS is active on poly_copy_trade_fills.
			const [rls] =
				await appClient`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'poly_copy_trade_fills'::regclass`;
			expect(rls).toMatchObject({
				relrowsecurity: true,
				relforcerowsecurity: true,
			});

			// Temporarily disable trigger as table owner ONLY to seed pre-Stage-A NULL rows, then immediately re-enable.
			await appClient`ALTER TABLE poly_copy_trade_fills DISABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg`;
			try {
				await seed.insert(polyCopyTradeFills).values(
					ids.map((r) => ({
						billingAccountId: r.acct,
						createdByUserId: r.creator,
						targetId: r.target,
						fillId: r.id,
						marketId: `prediction-market:polymarket:${r.cond}`,
						observedAt: baseTime,
						clientOrderId: `coid-${r.id}`,
						status: "filled",
						mode: r.mode,
						shares: "1",
						price: "0.5",
						attributes: { condition_id: r.cond },
					})),
				);
			} finally {
				await appClient`ALTER TABLE poly_copy_trade_fills ENABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg`;
			}

			// Pre-backfill: verify all 4 rows have NULL digest.
			const beforeRes = await seed.execute(
				sql`SELECT fill_id, pnl_condition_digest FROM poly_copy_trade_fills WHERE fill_id IN (${sql.join(
					ids.map((r) => sql`${r.id}`),
					sql`, `,
				)})`,
			);
			const beforeRows = Array.isArray(beforeRes) ? beforeRes : beforeRes.rows;
			expect(beforeRows).toHaveLength(4);
			expect(beforeRows.every((r) => r.pnl_condition_digest === null)).toBe(
				true,
			);

			// RLS-subject app role without current_user_id sees 0 rows and cannot drain NULLs.
			const appRes = await backfillPnlConditionDigest(getAppDb(), {
				batchSize: 2,
				pauseMs: 0,
			});
			expect(appRes.updated).toBe(0);

			// service_poly (BYPASSRLS) drains all multi-user/multi-account rows across small PK batches.
			const svcRes = await backfillPnlConditionDigest(seed, {
				batchSize: 2,
				pauseMs: 0,
			});
			expect(svcRes.completed).toBe(true);
			expect(svcRes.updated).toBeGreaterThanOrEqual(4);

			const afterRes = await seed.execute(
				sql`SELECT fill_id, pnl_condition_digest FROM poly_copy_trade_fills WHERE fill_id IN (${sql.join(
					ids.map((r) => sql`${r.id}`),
					sql`, `,
				)})`,
			);
			const afterRows = Array.isArray(afterRes) ? afterRes : afterRes.rows;
			for (const r of ids) {
				const found = afterRows.find((row) => row.fill_id === r.id);
				expect(found?.pnl_condition_digest).toBe(md5Hex(r.cond));
			}

			// Re-verify FORCE RLS stays enabled.
			const [rlsAfter] =
				await appClient`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'poly_copy_trade_fills'::regclass`;
			expect(rlsAfter).toMatchObject({
				relrowsecurity: true,
				relforcerowsecurity: true,
			});
		} finally {
			await appClient`ALTER TABLE poly_copy_trade_fills ENABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg`;
			await seed.execute(
				sql`DELETE FROM poly_copy_trade_fills WHERE fill_id IN (${sql.join(
					ids.map((r) => sql`${r.id}`),
					sql`, `,
				)})`,
			);
		}
	});
});
