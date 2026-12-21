// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/decisions-retention-report.int.test`
 * Purpose: Prove the task.1791071201 decision-retention dry run against a real Postgres: the report counts the maker `skipped` rows older than
 *   14 days whose snapshot is gone, keeps the rest, deletes nothing, and the eligible read uses the partial index.
 * Scope: DB-backed test of `sampleDecisionsRetentionReport` and the plan of its eligible statement. Does not test the job timer (unit).
 * Invariants:
 *   - ELIGIBLE_IS_MAKER_SKIPPED_OLD: only maker `skipped` rows older than 14 days count; young, `placed`, `error` and copy-side rows do not.
 *   - SNAPSHOT_EXISTS_KEEPS: a row whose (account, snapshot) still exists is kept and counted as such.
 *   - NEWEST_BUDGET_ROW_KEEPS: the account's newest row with a budget key is kept.
 *   - DRY_RUN_DELETES_NOTHING: every row is still there after the report.
 *   - ELIGIBLE_USES_PARTIAL_INDEX: with sequential scans off after ANALYZE the candidate read plans on `poly_copy_trade_decisions_maker_skipped_idx`.
 * Side-effects: IO (database operations via testcontainers)
 * Links: work/items/task.1791071201, src/adapters/server/db/decisions-retention-report.ts
 * @public
 */

import { randomUUID } from "node:crypto";
import {
	polyAlgorithmInputSnapshots,
	polyCopyTradeDecisions,
} from "@cogni/db-schema/copy-trade";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	DECISIONS_MAKER_ALGORITHM_ID,
	type DecisionsReportDb,
	ELIGIBLE_SQL,
	MAKER_SKIPPED_INDEX,
	sampleDecisionsRetentionReport,
} from "@/adapters/server/db/decisions-retention-report";
import { billingAccounts, users } from "@/shared/db/schema";

const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
const sha = (tag: string) =>
	`sha256:${Buffer.from(tag).toString("hex").padEnd(64, "0").slice(0, 64)}`;
const lineage = (algorithmId: string, snapshotId: string) => ({
	algorithmId,
	algorithmVersionId: sha("algorithm-version"),
	configHash: sha("config"),
	inputSnapshotId: snapshotId,
	assignmentId: "decisions-retention-component",
	correlationId: "decisions-retention-component",
});

describe("decisions retention dry run (task.1791071201)", () => {
	const db = getSeedDb();
	const owner = randomUUID();
	const account = randomUUID();
	const target = randomUUID();
	const COPY_ALGORITHM_ID = "poly.copy-mirror.position-gap";
	const keptSnapshot = sha("kept-snapshot");

	const row = (
		algorithmId: string,
		outcome: "placed" | "skipped" | "error",
		ageDays: number,
		snapshotTag: string,
		intent: Record<string, unknown> = { marker: "decisions-retention" },
	) => ({
		billingAccountId: account,
		createdByUserId: owner,
		targetId: target,
		fillId: `test:${randomUUID()}`,
		outcome,
		reason: outcome === "placed" ? null : "decisions-retention",
		intent,
		decidedAt: daysAgo(ageDays),
		...lineage(algorithmId, sha(snapshotTag)),
	});

	let baseline: Awaited<ReturnType<typeof sampleDecisionsRetentionReport>>;

	beforeAll(async () => {
		// The database is shared with other files: assert this account's rows as deltas over a baseline.
		baseline = await sampleDecisionsRetentionReport(
			db as unknown as DecisionsReportDb,
			"production",
		);
		await db.insert(users).values({
			id: owner,
			name: "Decisions retention",
			walletAddress: `0x${owner.replaceAll("-", "")}${"0".repeat(8)}`.slice(
				0,
				42,
			),
		});
		await db
			.insert(billingAccounts)
			.values({ id: account, ownerUserId: owner, balanceCredits: 0n });
		await db.insert(polyAlgorithmInputSnapshots).values({
			billingAccountId: account,
			createdByUserId: owner,
			inputSnapshotId: keptSnapshot,
			algorithmId: DECISIONS_MAKER_ALGORITHM_ID,
			inputContractVersion: "test",
			canonicalInput: { kept: true },
			quality: {},
		});
		await db.insert(polyCopyTradeDecisions).values([
			// Eligible: maker skipped, older than 14 days, snapshot gone.
			row(DECISIONS_MAKER_ALGORITHM_ID, "skipped", 15, "gone-1"),
			row(DECISIONS_MAKER_ALGORITHM_ID, "skipped", 20, "gone-2"),
			// Kept: the snapshot still exists.
			{
				...row(DECISIONS_MAKER_ALGORITHM_ID, "skipped", 16, "kept-snapshot"),
				inputSnapshotId: keptSnapshot,
			},
			// Kept: the account's newest row with a budget key.
			row(DECISIONS_MAKER_ALGORITHM_ID, "skipped", 18, "budget-old", {
				effective_mirror_capital_budget_usdc: 5,
			}),
			// Not candidates: young maker skipped, maker placed and error, copy-side skipped.
			row(DECISIONS_MAKER_ALGORITHM_ID, "skipped", 13, "young"),
			row(DECISIONS_MAKER_ALGORITHM_ID, "placed", 30, "placed-old"),
			row(DECISIONS_MAKER_ALGORITHM_ID, "error", 30, "error-old"),
			row(COPY_ALGORITHM_ID, "skipped", 30, "copy-skipped-old"),
		]);
		await db.execute(sql`ANALYZE poly_copy_trade_decisions`);
	}, 30_000);

	afterAll(async () => {
		await db
			.delete(polyCopyTradeDecisions)
			.where(eq(polyCopyTradeDecisions.billingAccountId, account));
		await db
			.delete(polyAlgorithmInputSnapshots)
			.where(eq(polyAlgorithmInputSnapshots.billingAccountId, account));
		await db
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, [account]));
		await db.delete(users).where(inArray(users.id, [owner]));
	});

	it("reports the eligible rows and the kept rows, and deletes nothing", async () => {
		const before = await db.$count(
			polyCopyTradeDecisions,
			eq(polyCopyTradeDecisions.billingAccountId, account),
		);
		const report = await sampleDecisionsRetentionReport(
			db as unknown as DecisionsReportDb,
			"production",
		);
		expect(report.mode).toBe("dry_run");
		expect(report.indexReady).toBe(true);
		// Seeded: 2 eligible, 1 kept by an existing snapshot, 1 kept as the newest budget row; the
		// young, placed, error and copy-side rows are not candidates.
		expect(
			(report.eligible?.eligible ?? 0) - (baseline.eligible?.eligible ?? 0),
		).toBe(2);
		expect(
			(report.eligible?.keptSnapshotExists ?? 0) -
				(baseline.eligible?.keptSnapshotExists ?? 0),
		).toBe(1);
		expect(
			(report.eligible?.keptNewestBudgetRow ?? 0) -
				(baseline.eligible?.keptNewestBudgetRow ?? 0),
		).toBe(1);
		expect(
			(report.eligible?.sampled ?? 0) - (baseline.eligible?.sampled ?? 0),
		).toBe(4);
		const after = await db.$count(
			polyCopyTradeDecisions,
			eq(polyCopyTradeDecisions.billingAccountId, account),
		);
		expect(after).toBe(before);
	});

	it("plans the eligible candidate read on the partial index (sequential scans off after ANALYZE)", async () => {
		await db.execute(sql`
			INSERT INTO poly_copy_trade_decisions
			  (billing_account_id, created_by_user_id, target_id, fill_id, outcome, reason, intent, decided_at,
			   algorithm_id, algorithm_version_id, config_hash, input_snapshot_id, assignment_id, correlation_id)
			SELECT ${account}, ${owner}, ${target}::uuid, 'bulk:' || g, 'placed', NULL, '{"bulk":true}'::jsonb,
			  now() - make_interval(mins => g),
			  ${DECISIONS_MAKER_ALGORITHM_ID}, ${sha("algorithm-version")}, ${sha("config")},
			  ${sha("bulk")}, 'bulk', 'bulk'
			FROM generate_series(1, 20000) g`);
		await db.execute(sql`
			INSERT INTO poly_copy_trade_decisions
			  (billing_account_id, created_by_user_id, target_id, fill_id, outcome, reason, intent, decided_at,
			   algorithm_id, algorithm_version_id, config_hash, input_snapshot_id, assignment_id, correlation_id)
			SELECT ${account}, ${owner}, ${target}::uuid, 'bulk-skipped:' || g, 'skipped', 'bulk', '{"bulk":true}'::jsonb,
			  now() - interval '15 days' - make_interval(mins => g),
			  ${DECISIONS_MAKER_ALGORITHM_ID}, ${sha("algorithm-version")}, ${sha("config")},
			  ${sha("bulk-skipped")}, 'bulk', 'bulk'
			FROM generate_series(1, 2000) g`);
		await db.execute(sql`ANALYZE poly_copy_trade_decisions`);
		// The planner may also use the account/algorithm tape index for a tiny test table. Plan inside a
		// transaction that drops it and rolls back, so the partial index is the only candidate that
		// can serve the predicate: this proves the inlined literals make the partial index usable.
		let plan = "";
		const rollback = new Error("rollback");
		await db
			.transaction(async (tx) => {
				await tx.execute(sql`SET LOCAL enable_seqscan = off`);
				await tx.execute(
					sql`DROP INDEX poly_copy_trade_decisions_account_algorithm_tape_idx`,
				);
				plan = JSON.stringify(
					await tx.execute(sql`EXPLAIN (FORMAT JSON) ${ELIGIBLE_SQL}`),
				);
				throw rollback;
			})
			.catch((err: unknown) => {
				if (err !== rollback) throw err;
			});
		expect(plan).toContain(MAKER_SKIPPED_INDEX);
	}, 60_000);
});
