// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/position-gap-lineage-retention.int.test`
 * Purpose: Prove the task.1791071028 Position-gap lineage retention against a real Postgres:
 *   ledger-referenced lineage survives, unreferenced lineage older than 48 hours is deleted,
 *   the newest run per (account, target) survives, and dry_run reports without deleting.
 * Scope: DB-backed tests for the retention statements, the store and the tick orchestrator.
 *   Does not test the job timer (unit) or the planner that writes the lineage.
 * Invariants:
 *   - REFERENCED_RUNS_SURVIVE: a run with an action or a cohort survives however old.
 *   - STATUS_KEEPS: `running`, `failed` and `halted` runs survive however old.
 *   - NEWEST_RUN_SURVIVES: the newest run of each (account, target) survives however old.
 *   - REFERENCED_SNAPSHOTS_SURVIVE: a snapshot referenced by a kept run, any fill, or a
 *     `placed`/`error` decision survives; a snapshot only a `skipped` decision references goes.
 *   - PAIR_SCOPED: the (billing_account_id, input_snapshot_id) pair is the key.
 *   - WINDOW_IS_48H: a row 47 hours old stays, a row 49 hours old goes.
 *   - DRY_RUN_COUNTS_WITHOUT_DELETING: dry_run reports exactly what delete mode then removes.
 *   - BATCH_BOUNDED: one run statement deletes at most its limit.
 *   - PROBES_USE_INDEXES: every NOT EXISTS probe is served by its named index.
 *   - STORED_HOUR_CURSOR: a deploy mid-walk resumes at the stored hour, and the first tick
 *     after the restart deletes from it (bug.5125).
 * Side-effects: IO (database operations via testcontainers)
 * Links: work/items/task.1791071028, bug.5125, src/features/copy-trade/position-gap-lineage-retention.ts
 * @public
 */

import { randomUUID } from "node:crypto";
import {
	polyAlgorithmInputSnapshots,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
} from "@cogni/db-schema/copy-trade";
import {
	polyPositionGapActions,
	polyPositionGapCohorts,
	polyPositionGapRuns,
} from "@cogni/db-schema/position-gap";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getAppDb } from "@/adapters/server/db/client";
import {
	createLineageRetentionStore,
	dryRunRunsStatement,
	dryRunSnapshotsStatement,
	newSampleCursors,
	pruneRunsStatement,
	runWindowBoundaryStatement,
	snapshotWindowBoundaryStatement,
	sampleHourPlanStatement,
	pruneUnreferencedPositionGapLineage,
	REQUIRED_RETENTION_INDEXES,
} from "@/features/copy-trade/position-gap-lineage-retention";
import {
	advanceDryRunWalk,
	newDryRunWalk,
	startDryRunWalk,
	summarizeDryRunWalk,
} from "@/features/copy-trade/position-gap-lineage-dry-run";
import { getRecentAttemptsForAccount } from "@/features/wallet-analysis/server/copy-trade-attempts-read";
import { billingAccounts, users } from "@/shared/db/schema";

const HOUR_MS = 3_600_000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);
const sha = (tag: string) =>
	`sha256:${Buffer.from(tag).toString("hex").padEnd(64, "0").slice(0, 64)}`;
const lineage = (snapshotId: string) => ({
	algorithmId: "poly.copy-mirror.position-gap",
	algorithmVersionId: sha("algorithm-version"),
	configHash: sha("config"),
	inputSnapshotId: snapshotId,
	assignmentId: "lineage-retention-component",
	correlationId: "lineage-retention-component",
});

describe("position-gap lineage retention (task.1791071028)", () => {
	const db = getSeedDb();
	const store = createLineageRetentionStore(db);
	const owner = randomUUID();
	const otherOwner = randomUUID();
	const account = randomUUID();
	const otherAccount = randomUUID();
	const target = randomUUID();
	const soloTarget = randomUUID();
	const batchTarget = randomUUID();
	const tieTarget = randomUUID();

	const runIds = {
		orphan: randomUUID(),
		boundary49: randomUUID(),
		boundary47: randomUUID(),
		running: randomUUID(),
		failed: randomUUID(),
		halted: randomUUID(),
		withAction: randomUUID(),
		withCohort: randomUUID(),
		holdsSnapshot: randomUUID(),
		young: randomUUID(),
		onlyRunOfTarget: randomUUID(),
	};
	const snapshots = {
		/** Only the deletable old run references it: goes after its run, in the same tick. */
		ofOrphanRun: sha("of-orphan-run"),
		ofBoundary47: sha("of-boundary-47"),
		ofRunningRun: sha("of-running-run"),
		ofFailedRun: sha("of-failed-run"),
		ofHaltedRun: sha("of-halted-run"),
		ofActionRun: sha("of-action-run"),
		ofCohortRun: sha("of-cohort-run"),
		/** Old snapshot reused by a young remaining run. */
		heldByYoungRun: sha("held-by-young-run"),
		ofYoungRun: sha("of-young-run"),
		/** The only run of its target is the newest run, so it and its snapshot stay. */
		ofOnlyRun: sha("of-only-run"),
		unreferenced: sha("unreferenced"),
		/** The oldest snapshot of its (algorithm, target, hour) key stays as a replay sample. */
		sampleOfTarget: sha("sample-of-target"),
		sampleOfNothing: sha("sample-of-nothing"),
		young: sha("young-unreferenced"),
		ofFill: sha("of-fill"),
		ofPlacedDecision: sha("of-placed-decision"),
		ofErrorDecision: sha("of-error-decision"),
		onlySkippedDecision: sha("only-skipped-decision"),
		/** Same id is referenced by a fill in `account`, but unreferenced in `otherAccount`. */
		sharedId: sha("shared-id"),
	};
	const deletableRuns = [runIds.orphan, runIds.boundary49];
	const deletableSnapshots = [
		snapshots.ofOrphanRun,
		snapshots.unreferenced,
		snapshots.onlySkippedDecision,
	];

	function snapshotRow(
		billingAccountId: string,
		createdByUserId: string,
		inputSnapshotId: string,
		createdAt: Date,
	) {
		return {
			billingAccountId,
			createdByUserId,
			inputSnapshotId,
			algorithmId: "poly.copy-mirror.position-gap",
			inputContractVersion: "test",
			canonicalInput: { marker: inputSnapshotId },
			quality: { marker: "lineage-retention" },
			createdAt,
		};
	}

	function runRow(
		id: string,
		targetId: string,
		startedAt: Date,
		inputSnapshotId: string | null,
		status = "completed",
	) {
		return {
			id,
			billingAccountId: account,
			createdByUserId: owner,
			targetId,
			budgetUsdc: "10",
			walletCashUsdcAtStart: "10",
			status,
			inputSnapshotId,
			startedAt,
			createdAt: startedAt,
			...(status === "running" ? {} : { completedAt: startedAt }),
		};
	}

	async function snapshotIds(billingAccountId: string): Promise<string[]> {
		const rows = await db
			.select({ id: polyAlgorithmInputSnapshots.inputSnapshotId })
			.from(polyAlgorithmInputSnapshots)
			.where(
				eq(polyAlgorithmInputSnapshots.billingAccountId, billingAccountId),
			);
		return rows.map((r) => r.id);
	}

	async function runIdsLeft(targetId: string): Promise<string[]> {
		const rows = await db
			.select({ id: polyPositionGapRuns.id })
			.from(polyPositionGapRuns)
			.where(
				and(
					eq(polyPositionGapRuns.billingAccountId, account),
					eq(polyPositionGapRuns.targetId, targetId),
				),
			);
		return rows.map((r) => r.id);
	}

	beforeAll(async () => {
		await db.insert(users).values(
			[owner, otherOwner].map((id, index) => ({
				id,
				name: `Lineage retention ${index}`,
				walletAddress: `0x${id.replaceAll("-", "")}${"0".repeat(8)}`.slice(
					0,
					42,
				),
			})),
		);
		await db.insert(billingAccounts).values([
			{ id: account, ownerUserId: owner, balanceCredits: 0n },
			{ id: otherAccount, ownerUserId: otherOwner, balanceCredits: 0n },
		]);

		// One UTC clock hour 60h ago: samples sit 10 minutes in, everything else 30 minutes in.
		const hourBase = Math.floor((Date.now() - 60 * HOUR_MS) / HOUR_MS) * HOUR_MS;
		const old = new Date(hourBase + 30 * 60_000);
		const sampleAt = new Date(hourBase + 10 * 60_000);
		const youngSnapshots = new Set([
			snapshots.young,
			snapshots.ofYoungRun,
			snapshots.ofBoundary47,
		]);
		await db
			.insert(polyAlgorithmInputSnapshots)
			.values([
				...Object.values(snapshots).map((id) =>
					snapshotRow(
						account,
						owner,
						id,
						id === snapshots.ofBoundary47
							? hoursAgo(47)
							: youngSnapshots.has(id)
								? hoursAgo(6)
								: id === snapshots.sampleOfTarget ||
										id === snapshots.sampleOfNothing
									? sampleAt
									: old,
					),
				),
				snapshotRow(otherAccount, otherOwner, snapshots.sharedId, old),
			]);

		await db.insert(polyPositionGapRuns).values([
			runRow(runIds.orphan, target, old, snapshots.ofOrphanRun),
			runRow(runIds.boundary49, target, hoursAgo(49), null, "skipped"),
			runRow(runIds.boundary47, target, hoursAgo(47), snapshots.ofBoundary47),
			runRow(runIds.running, target, old, snapshots.ofRunningRun, "running"),
			runRow(runIds.failed, target, old, snapshots.ofFailedRun, "failed"),
			runRow(runIds.halted, target, old, snapshots.ofHaltedRun, "halted"),
			runRow(runIds.withAction, target, old, snapshots.ofActionRun),
			runRow(runIds.withCohort, target, old, snapshots.ofCohortRun),
			// A young run that still points at an old snapshot: the snapshot must stay.
			runRow(runIds.holdsSnapshot, target, hoursAgo(20), snapshots.heldByYoungRun),
			// The newest run of `target`: every older run above is no longer newest.
			runRow(runIds.young, target, hoursAgo(6), snapshots.ofYoungRun),
			// The only run of its target is its newest, however old.
			runRow(runIds.onlyRunOfTarget, soloTarget, old, snapshots.ofOnlyRun),
		]);

		const cohortId = randomUUID();
		await db.insert(polyPositionGapCohorts).values({
			id: cohortId,
			billingAccountId: account,
			createdByUserId: owner,
			targetId: target,
			cohortKey: `lineage-retention-${cohortId}`,
			sourceKind: "activation",
			sourceConfigRevision: "rev",
			sourceSnapshotId: "snapshot",
			sourceSnapshotHash: "hash",
			sourceSnapshotAsOf: old,
			sourceProvenance: { marker: "lineage-retention" },
			createdRunId: runIds.withCohort,
			conditionId: "condition-lineage",
			tokenId: "2001",
			marketId: "prediction-market:polymarket:condition-lineage",
			outcome: "0",
			targetDeltaShares: "10",
			scaleAtCreation: "1",
			allowedMirrorShares: "10",
			initialAllowedMirrorShares: "10",
			benchmarkTargetVwap: "0.5",
			remainingShares: "10",
		});
		await db.insert(polyPositionGapActions).values({
			billingAccountId: account,
			createdByUserId: owner,
			targetId: target,
			runId: runIds.withAction,
			cohortId,
			cohortKey: `lineage-retention-${cohortId}`,
			actionKey: `lineage-retention-action-${randomUUID()}`,
			kind: "buy",
			conditionId: "condition-lineage",
			tokenId: "2001",
			marketId: "prediction-market:polymarket:condition-lineage",
			outcome: "0",
			desiredShares: "2",
			notionalUsdc: "1",
			limitPrice: "0.5",
			plannerAction: { marker: "lineage-retention" },
			clientOrderId: `lineage-retention-${randomUUID()}`,
			status: "filled",
		});

		const fill = (
			snapshotId: string,
			billingAccountId: string,
			ownerId: string,
		) => ({
			billingAccountId,
			createdByUserId: ownerId,
			targetId: target,
			fillId: `test:${randomUUID()}`,
			marketId: "prediction-market:polymarket:lineage-retention",
			observedAt: old,
			clientOrderId: `lineage-retention-${randomUUID()}`,
			orderId: `venue-${randomUUID()}`,
			status: "filled",
			shares: "1",
			...lineage(snapshotId),
		});
		await db
			.insert(polyCopyTradeFills)
			.values([
				fill(snapshots.ofFill, account, owner),
				fill(snapshots.sharedId, account, owner),
			]);

		const decision = (
			snapshotId: string,
			outcome: "placed" | "skipped" | "error",
		) => ({
			billingAccountId: account,
			createdByUserId: owner,
			targetId: target,
			fillId: `test:${randomUUID()}`,
			outcome,
			reason: outcome === "placed" ? null : "lineage-retention",
			intent: { marker: "lineage-retention" },
			decidedAt: old,
			...lineage(snapshotId),
		});
		await db
			.insert(polyCopyTradeDecisions)
			.values([
				decision(snapshots.ofPlacedDecision, "placed"),
				decision(snapshots.ofErrorDecision, "error"),
				decision(snapshots.onlySkippedDecision, "skipped"),
				decision(snapshots.sampleOfTarget, "skipped"),
			]);
	}, 30_000);

	afterAll(async () => {
		await db
			.delete(polyPositionGapActions)
			.where(eq(polyPositionGapActions.billingAccountId, account));
		await db
			.delete(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.billingAccountId, account));
		await db
			.delete(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.billingAccountId, account));
		await db
			.delete(polyCopyTradeDecisions)
			.where(eq(polyCopyTradeDecisions.billingAccountId, account));
		await db
			.delete(polyPositionGapRuns)
			.where(eq(polyPositionGapRuns.billingAccountId, account));
		await db
			.delete(polyAlgorithmInputSnapshots)
			.where(
				inArray(polyAlgorithmInputSnapshots.billingAccountId, [
					account,
					otherAccount,
				]),
			);
		await db.execute(
			sql`DELETE FROM poly_retention_hour_cursors WHERE billing_account_id IN (${account}, ${otherAccount})`,
		);
		await db
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, [account, otherAccount]));
		await db.delete(users).where(inArray(users.id, [owner, otherOwner]));
	});

	it("finds every probe index valid on a migrated database", async () => {
		expect(await store.missingIndexes()).toEqual([]);
		expect(REQUIRED_RETENTION_INDEXES).toHaveLength(5);
	});

	it("skips and deletes nothing when a probe index is missing", async () => {
		const result = await pruneUnreferencedPositionGapLineage({
			store: {
				...store,
				missingIndexes: async () => [REQUIRED_RETENTION_INDEXES[0]],
			},
			mode: "delete",
		});
		expect(result.skippedMissingIndexes).toEqual([
			REQUIRED_RETENTION_INDEXES[0],
		]);
		expect(result.runsDeleted + result.snapshotsDeleted).toBe(0);
		expect(await runIdsLeft(target)).toContain(runIds.orphan);
	});

	it("dry_run counts exactly what delete would remove, says why the rest stays, and removes nothing", async () => {
		const never = () => false;
		const walkOf = async (
			targets: Array<{ billingAccountId: string; targetId: string }>,
			accounts: string[],
			windowRows: number,
		) => {
			const walk = newDryRunWalk();
			startDryRunWalk(
				walk,
				targets,
				accounts,
				Date.now(),
				await store.walkCutoff(),
				windowRows,
			);
			await advanceDryRunWalk(store, walk, never);
			return summarizeDryRunWalk(walk);
		};
		const targetKey = { billingAccountId: account, targetId: target };
		const soloKey = { billingAccountId: account, targetId: soloTarget };
		// Window sizes 1, 2 and the default must agree: windows tile the rows exactly.
		for (const windowRows of [1, 2, undefined]) {
			const main = await walkOf([targetKey], [], windowRows ?? 1_000);
			expect(main).toMatchObject({
				complete: true,
				eligibleRuns: deletableRuns.length,
				keptRunsStatus: 3,
				keptRunsReferenced: 2,
				keptRunsNewest: 0,
			});
			const solo = await walkOf([soloKey], [], windowRows ?? 1_000);
			expect(solo).toMatchObject({
				eligibleRuns: 0,
				keptRunsStatus: 0,
				keptRunsReferenced: 0,
				keptRunsNewest: 1,
			});
			const snapshotsDry = await walkOf([], [account], windowRows ?? 1_000);
			expect(snapshotsDry).toMatchObject({
				complete: true,
				// Two unreferenced rows are the oldest of their key-hour: replay samples.
				eligibleSnapshotsBeforeSample: deletableSnapshots.length + 2,
				eligibleSnapshots: deletableSnapshots.length,
				totalSnapshots: Object.keys(snapshots).length,
				keptSnapshotsFill: 2,
				keptSnapshotsDecision: 2,
				keptSnapshotsRun: 7,
				sampleRows: 2,
			});
			// Exact bytes: eligible bytes are part of, and less than, the total bytes.
			expect(snapshotsDry.eligibleSnapshotBytesBeforeSample).toBeGreaterThan(0);
			expect(snapshotsDry.totalSnapshotBytes).toBeGreaterThan(
				snapshotsDry.eligibleSnapshotBytesBeforeSample,
			);
			expect(snapshotsDry.groups).toHaveLength(1);
			expect(snapshotsDry.groups[0]).toMatchObject({
				algorithmId: "poly.copy-mirror.position-gap",
				contractVersion: "test",
			});
			const other = await walkOf([], [otherAccount], windowRows ?? 1_000);
			expect(other.eligibleSnapshotsBeforeSample).toBe(1);
		}
		expect(await store.maxWalSize()).toMatch(/\d/);

		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "dry_run",
			dryRunWalk: newDryRunWalk(),
		});
		expect(result.failedCode).toBeNull();
		expect(result.dryRun?.complete).toBe(true);
		expect(result.dryRun?.eligibleRuns).toBeGreaterThanOrEqual(
			deletableRuns.length,
		);
		expect(result.dryRun?.eligibleSnapshotsBeforeSample).toBeGreaterThanOrEqual(
			deletableSnapshots.length + 1,
		);
		expect(result.dryRun?.eligibleSnapshotBytesBeforeSample).toBeGreaterThan(0);
		expect(result.dryRun?.keptRunsStatus).toBeGreaterThanOrEqual(3);
		expect(result.dryRun?.keptSnapshotsRun).toBeGreaterThanOrEqual(7);
		expect(result.maxWalSize).not.toBeNull();
		expect(result.runsDeleted + result.snapshotsDeleted).toBe(0);
		expect(await runIdsLeft(target)).toHaveLength(10);
		expect(await snapshotIds(account)).toHaveLength(
			Object.keys(snapshots).length,
		);
	});

	it("dry run is exact across clock hours, algorithms and the 90-day edge, and reads no TOAST blocks", async () => {
		const hourOwner = randomUUID();
		const hourAccount = randomUUID();
		await db.insert(users).values({
			id: hourOwner,
			name: "Lineage hours",
			walletAddress: `0x${hourOwner.replaceAll("-", "")}${"0".repeat(8)}`.slice(0, 42),
		});
		await db
			.insert(billingAccounts)
			.values({ id: hourAccount, ownerUserId: hourOwner, balanceCredits: 0n });
		try {
			// Incompressible 1 MB payloads land in TOAST, so a detoast would show in the counters.
			const payload = sql`jsonb_build_object('pad', (SELECT string_agg(md5(i::text || ${hourAccount}), '') FROM generate_series(1, 30000) i))`;
			const row = (
				id: string,
				algorithm: string,
				created: ReturnType<typeof sql>,
			) => sql`INSERT INTO poly_algorithm_input_snapshots
				(billing_account_id, created_by_user_id, input_snapshot_id, algorithm_id,
				 input_contract_version, canonical_input, quality, created_at)
				VALUES (${hourAccount}, ${hourOwner}, ${sha(id)}, ${algorithm}, 'c1', ${payload},
				 '{}'::jsonb, ${created})`;
			// h1 and h2 are clock hours well inside 48h..90d; the old row is past 90 days.
			const h1 = sql`date_trunc('hour', now() - interval '60 hours')`;
			const h2 = sql`date_trunc('hour', now() - interval '63 hours')`;
			await db.execute(row("a1", "algo-x", sql`${h1} + interval '5 minutes'`));
			await db.execute(row("a2", "algo-x", sql`${h1} + interval '25 minutes'`));
			await db.execute(row("b1", "algo-x", sql`${h2} + interval '10 minutes'`));
			await db.execute(row("c1", "algo-y", sql`${h1} + interval '15 minutes'`));
			await db.execute(row("d-old", "algo-x", sql`now() - interval '100 days'`));
			await db.execute(row("e-young", "algo-x", sql`now() - interval '10 hours'`));
			// task.1791071055: an 8-day-old hour of algo-z holds a sample (z1) and one row past 7 days (z2).
			const h8 = sql`date_trunc('hour', now() - interval '8 days')`;
			await db.execute(row("z1", "algo-z", sql`${h8} + interval '5 minutes'`));
			await db.execute(row("z2", "algo-z", sql`${h8} + interval '20 minutes'`));

			const oracle = await db.execute(sql`
				SELECT
				  sum(pg_column_size(canonical_input) + pg_column_size(quality))::bigint AS total_bytes,
				  sum(pg_column_size(canonical_input) + pg_column_size(quality))
				    FILTER (WHERE created_at < now() - interval '48 hours')::bigint AS eligible_bytes,
				  sum(pg_column_size(canonical_input) + pg_column_size(quality))
				    FILTER (WHERE input_snapshot_id IN (${sql.join(
							["a1", "b1", "c1", "z1"].map((id) => sql`${sha(id)}`),
							sql`, `,
						)}))::bigint AS sample_bytes
				FROM poly_algorithm_input_snapshots WHERE billing_account_id = ${hourAccount}`);
			const exact = oracle[0] as {
				total_bytes: string;
				eligible_bytes: string;
				sample_bytes: string;
			};

			const summaries = [];
			for (const windowRows of [1, 2, 1_000]) {
				const walk = newDryRunWalk();
				startDryRunWalk(
					walk,
					[],
					[hourAccount],
					Date.now(),
					await store.walkCutoff(),
					windowRows,
				);
				await advanceDryRunWalk(store, walk, () => false);
				summaries.push(summarizeDryRunWalk(walk));
			}
			for (const summary of summaries) {
				expect(summary.complete).toBe(true);
				expect(summary.totalSnapshots).toBe(8);
				expect(summary.totalSnapshotBytes).toBe(Number(exact.total_bytes));
				// Seven rows are old enough; the 10-hour-old row is not.
				expect(summary.eligibleSnapshotsBeforeSample).toBe(7);
				expect(summary.eligibleSnapshotBytesBeforeSample).toBe(
					Number(exact.eligible_bytes),
				);
				// Samples: a1 (oldest of h1/algo-x), b1 (h2), c1 (h1/algo-y), z1 (h8/algo-z). a2 is not
				// the oldest of its hour, and d-old is past 90 days.
				expect(summary.sampleRows).toBe(4);
				expect(summary.sampleBytes).toBe(Number(exact.sample_bytes));
				expect(summary.eligibleSnapshots).toBe(3);
				// Eligible non-samples older than 7 days: d-old and z2. a2 is too young; z1 is a sample.
				expect(summary.eligibleOver7d).toBe(2);
				expect(
					summary.groups
						.map((g) => `${g.algorithmId}:${g.eligibleRows}:${g.sampleRows}`)
						.sort(),
				).toEqual(["algo-x:4:2", "algo-y:1:1", "algo-z:2:1"]);
			}

			// The walk's statement reads the TOAST pointer, never the payload. Buffer counts show it:
			// the control statement detoasts about 1 MB a row and touches far more buffers.
			const buffers = async (statement: ReturnType<typeof sql>) =>
				await db.transaction(async (tx) => {
					const plan = await tx.execute(
						sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
					);
					const root = (
						plan[0] as {
							"QUERY PLAN": Array<{
								Plan: { "Shared Hit Blocks": number; "Shared Read Blocks": number };
							}>;
						}
					)["QUERY PLAN"][0]?.Plan;
					return (root?.["Shared Hit Blocks"] ?? 0) + (root?.["Shared Read Blocks"] ?? 0);
				});
			const window = await buffers(dryRunSnapshotsStatement(hourAccount));
			const control = await buffers(
				sql`SELECT sum(length(canonical_input::text)) FROM poly_algorithm_input_snapshots WHERE billing_account_id = ${hourAccount}`,
			);
			expect(control).toBeGreaterThan(500);
			expect(window * 5).toBeLessThan(control);
		} finally {
			await db
				.delete(polyAlgorithmInputSnapshots)
				.where(eq(polyAlgorithmInputSnapshots.billingAccountId, hourAccount));
			await db.delete(billingAccounts).where(eq(billingAccounts.id, hourAccount));
			await db.delete(users).where(eq(users.id, hourOwner));
		}
	});

	it("keeps the oldest snapshot per algorithm, target and hour, and its oldest run; expires the rest and 90-day-old samples", async () => {
		const sOwner = randomUUID();
		const sAccount = randomUUID();
		const t1 = randomUUID();
		const t2 = randomUUID();
		await db.insert(users).values({
			id: sOwner,
			name: "Lineage samples",
			walletAddress: `0x${sOwner.replaceAll("-", "")}${"0".repeat(8)}`.slice(0, 42),
		});
		await db
			.insert(billingAccounts)
			.values({ id: sAccount, ownerUserId: sOwner, balanceCredits: 0n });
		const hourBase = Math.floor((Date.now() - 60 * HOUR_MS) / HOUR_MS) * HOUR_MS;
		const at = (minutes: number) => new Date(hourBase + minutes * 60_000);
		const ids = {
			x1a: sha("s-x-t1-oldest"),
			x1b: sha("s-x-t1-newer"),
			x2: sha("s-x-t2-only"),
			xNoneOld: sha("s-x-none-oldest"),
			xNoneNew: sha("s-x-none-newer"),
			xPinned: sha("s-x-none-fill"),
			y1: sha("s-y-t1-oldest-with-runs"),
			y1b: sha("s-y-t1-newer-with-run"),
			ancient: sha("s-x-none-ancient"),
		};
		const rowFor = (id: string, algorithm: string, created: Date) => ({
			...snapshotRow(sAccount, sOwner, id, created),
			algorithmId: algorithm,
		});
		await db.insert(polyAlgorithmInputSnapshots).values([
			rowFor(ids.x1a, "algo-x", at(10)),
			rowFor(ids.x1b, "algo-x", at(20)),
			rowFor(ids.x2, "algo-x", at(15)),
			rowFor(ids.xNoneOld, "algo-x", at(12)),
			rowFor(ids.xNoneNew, "algo-x", at(25)),
			rowFor(ids.xPinned, "algo-x", at(40)),
			rowFor(ids.y1, "algo-y", at(11)),
			rowFor(ids.y1b, "algo-y", at(21)),
			rowFor(ids.ancient, "algo-x", new Date(Date.now() - 100 * 24 * HOUR_MS)),
		]);
		const run = (id: string, targetId: string, started: Date, snap: string | null) => ({
			...runRow(id, targetId, started, snap, "completed"),
			billingAccountId: sAccount,
			createdByUserId: sOwner,
		});
		const r = {
			y1First: randomUUID(),
			y1Second: randomUUID(),
			y1bOnly: randomUUID(),
			ancientRun: randomUUID(),
			newestT1: randomUUID(),
		};
		await db.insert(polyPositionGapRuns).values([
			run(r.y1First, t1, at(11), ids.y1),
			run(r.y1Second, t1, at(12), ids.y1),
			run(r.y1bOnly, t1, at(21), ids.y1b),
			run(r.ancientRun, t1, new Date(Date.now() - 100 * 24 * HOUR_MS), ids.ancient),
			// The newest run of target t1, so none of the runs above is the live one.
			run(r.newestT1, t1, hoursAgo(1), null),
		]);
		const decide = (snapshotId: string, targetId: string) => ({
			billingAccountId: sAccount,
			createdByUserId: sOwner,
			targetId,
			fillId: `test:${randomUUID()}`,
			outcome: "skipped" as const,
			reason: "lineage-retention",
			intent: { marker: "lineage-retention" },
			decidedAt: at(10),
			...lineage(snapshotId),
		});
		await db.insert(polyCopyTradeDecisions).values([
			decide(ids.x1a, t1),
			decide(ids.x1b, t1),
			decide(ids.x2, t2),
		]);
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: sAccount,
			createdByUserId: sOwner,
			targetId: t1,
			fillId: `test:${randomUUID()}`,
			marketId: "prediction-market:polymarket:lineage-retention",
			observedAt: at(40),
			clientOrderId: `lineage-retention-${randomUUID()}`,
			orderId: `venue-${randomUUID()}`,
			status: "filled",
			shares: "1",
			...lineage(ids.xPinned),
		});
		try {
			// Walk the account hour by hour exactly as a tick does.
			let after = "-infinity";
			let guard = 0;
			for (;;) {
				const step = await store.pruneSampleHour(sAccount, after, 50);
				if (step.hourStart === null || guard++ > 20) break;
				after = step.nextAfter;
			}
			const left = new Set(
				(
					await db
						.select({ id: polyAlgorithmInputSnapshots.inputSnapshotId })
						.from(polyAlgorithmInputSnapshots)
						.where(eq(polyAlgorithmInputSnapshots.billingAccountId, sAccount))
				).map((x) => x.id),
			);
			// Samples: oldest of (x, t1), (x, t2), (x, none), (y, t1). Pinned by a fill: xPinned.
			expect([...left].sort()).toEqual(
				[ids.x1a, ids.x2, ids.xNoneOld, ids.y1, ids.xPinned].sort(),
			);
			// Expired: the newer rows, and the ancient row although it was the oldest of its hour.
			for (const gone of [ids.x1b, ids.xNoneNew, ids.y1b, ids.ancient])
				expect(left.has(gone)).toBe(false);
			const runsLeft = new Set(
				(
					await db
						.select({ id: polyPositionGapRuns.id })
						.from(polyPositionGapRuns)
						.where(eq(polyPositionGapRuns.billingAccountId, sAccount))
				).map((x) => x.id),
			);
			// The sample snapshot keeps only its oldest run; runs of expired snapshots go.
			expect(runsLeft.has(r.y1First)).toBe(true);
			expect(runsLeft.has(r.y1Second)).toBe(false);
			expect(runsLeft.has(r.y1bOnly)).toBe(false);
			expect(runsLeft.has(r.ancientRun)).toBe(false);
			expect(runsLeft.has(r.newestT1)).toBe(true);
			// A second pass changes nothing.
			const again = await store.pruneSampleHour(sAccount, "-infinity", 50);
			expect(again.snapshots + again.runs).toBe(0);
		} finally {
			await db.delete(polyCopyTradeFills).where(eq(polyCopyTradeFills.billingAccountId, sAccount));
			await db.delete(polyCopyTradeDecisions).where(eq(polyCopyTradeDecisions.billingAccountId, sAccount));
			await db.delete(polyPositionGapRuns).where(eq(polyPositionGapRuns.billingAccountId, sAccount));
			await db.delete(polyAlgorithmInputSnapshots).where(eq(polyAlgorithmInputSnapshots.billingAccountId, sAccount));
			await db.delete(billingAccounts).where(eq(billingAccounts.id, sAccount));
			await db.delete(users).where(eq(users.id, sOwner));
		}
	});

	it("deletes the expired runs of a pinned non-sample snapshot, walks a big hour in batches, and never moves the cursor past the cutoff", async () => {
		const pOwner = randomUUID();
		const pAccount = randomUUID();
		const pt = randomUUID();
		await db.insert(users).values({
			id: pOwner,
			name: "Lineage pinned",
			walletAddress: `0x${pOwner.replaceAll("-", "")}${"0".repeat(8)}`.slice(0, 42),
		});
		await db
			.insert(billingAccounts)
			.values({ id: pAccount, ownerUserId: pOwner, balanceCredits: 0n });
		const hourBase = Math.floor((Date.now() - 60 * HOUR_MS) / HOUR_MS) * HOUR_MS;
		const at = (minutes: number) => new Date(hourBase + minutes * 60_000);
		const ids = {
			sample: sha("p-sample"),
			sampleT: sha("p-sample-of-target"),
			pinned: sha("p-pinned-by-fill"),
			b1: sha("p-batch-1"),
			b2: sha("p-batch-2"),
			b3: sha("p-batch-3"),
			cut: sha("p-near-cutoff"),
		};
		const base = (id: string, created: Date) => ({
			...snapshotRow(pAccount, pOwner, id, created),
		});
		const cutoffMs = Date.now() - 48 * HOUR_MS;
		await db.insert(polyAlgorithmInputSnapshots).values([
			base(ids.sample, at(10)),
			base(ids.sampleT, at(5)),
			base(ids.pinned, at(20)),
			base(ids.b1, at(30)),
			base(ids.b2, at(31)),
			base(ids.b3, at(32)),
			base(ids.cut, new Date(cutoffMs - 60_000)),
		]);
		const pinnedRun = randomUUID();
		const sampleTRun = randomUUID();
		const newest = randomUUID();
		const mk = (id: string, started: Date, snap: string | null) => ({
			...runRow(id, pt, started, snap, "completed"),
			billingAccountId: pAccount,
			createdByUserId: pOwner,
		});
		await db.insert(polyPositionGapRuns).values([
			mk(sampleTRun, at(5), ids.sampleT),
			mk(pinnedRun, at(20), ids.pinned),
			mk(newest, hoursAgo(1), null),
		]);
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: pAccount,
			createdByUserId: pOwner,
			targetId: pt,
			fillId: `test:${randomUUID()}`,
			marketId: "prediction-market:polymarket:lineage-retention",
			observedAt: at(20),
			clientOrderId: `lineage-retention-${randomUUID()}`,
			orderId: `venue-${randomUUID()}`,
			status: "filled",
			shares: "1",
			...lineage(ids.pinned),
		});
		try {
			// A limit of one walks the hour a snapshot at a time; the hour is done only at the end.
			let after = "-infinity";
			let steps = 0;
			let doneHour: string | null = null;
			for (;;) {
				const step = await store.pruneSampleHour(pAccount, after, 1);
				if (step.hourStart === null || steps++ > 20) break;
				if (steps === 1) expect(step.done).toBe(false);
				after = step.nextAfter;
				doneHour = step.done ? step.nextAfter : doneHour;
			}
			expect(steps).toBeGreaterThanOrEqual(4);
			const left = (
				await db
					.select({ id: polyAlgorithmInputSnapshots.inputSnapshotId })
					.from(polyAlgorithmInputSnapshots)
					.where(eq(polyAlgorithmInputSnapshots.billingAccountId, pAccount))
			).map((x) => x.id);
			// Two samples, the fill-pinned snapshot and the near-cutoff row (alone in its hour, so a
			// sample) stay; the three batch rows go.
			expect(left.sort()).toEqual(
				[ids.sample, ids.sampleT, ids.pinned, ids.cut].sort(),
			);
			// The pinned snapshot's expired run goes with the sweep; the newest run stays.
			const runsLeft = (
				await db
					.select({ id: polyPositionGapRuns.id })
					.from(polyPositionGapRuns)
					.where(eq(polyPositionGapRuns.billingAccountId, pAccount))
			).map((x) => x.id);
			expect(runsLeft.sort()).toEqual([newest, sampleTRun].sort());
			// The cursor stays at or before the cutoff (an unaged tail of that hour is read again).
			expect(doneHour).not.toBeNull();
			const [bounded] = await db.execute(
				sql`SELECT (${String(doneHour)}::timestamptz <= now() - interval '48 hours' + interval '5 seconds') AS ok`,
			);
			expect((bounded as { ok: boolean }).ok).toBe(true);
		} finally {
			await db.delete(polyCopyTradeFills).where(eq(polyCopyTradeFills.billingAccountId, pAccount));
			await db.delete(polyPositionGapRuns).where(eq(polyPositionGapRuns.billingAccountId, pAccount));
			await db.delete(polyAlgorithmInputSnapshots).where(eq(polyAlgorithmInputSnapshots.billingAccountId, pAccount));
			await db.delete(billingAccounts).where(eq(billingAccounts.id, pAccount));
			await db.delete(users).where(eq(users.id, pOwner));
		}
	});

	it("resumes at the stored hour after a deploy mid-walk, and the first tick after the restart deletes from it (bug.5125)", async () => {
		const rAccount = randomUUID();
		const rOwner = randomUUID();
		await db.insert(users).values({
			id: rOwner,
			name: "Lineage cursor restart",
			walletAddress: `0x${rOwner.replaceAll("-", "")}${"0".repeat(8)}`.slice(0, 42),
		});
		await db
			.insert(billingAccounts)
			.values({ id: rAccount, ownerUserId: rOwner, balanceCredits: 0n });
		const hourStart = (hoursBack: number) =>
			Math.floor((Date.now() - hoursBack * HOUR_MS) / HOUR_MS) * HOUR_MS;
		// Five sample-only hours (one snapshot each, so each is its hour's replay sample), then
		// one hour 60h ago whose two newer snapshots are deletable.
		const sampleHours = [100, 99, 98, 97, 96];
		const oneHour = hourStart(60);
		const rows = [
			...sampleHours.map((h) =>
				snapshotRow(rAccount, rOwner, sha(`r-sample-${h}`), new Date(hourStart(h) + 600_000)),
			),
			snapshotRow(rAccount, rOwner, sha("r-keep"), new Date(oneHour + 600_000)),
			snapshotRow(rAccount, rOwner, sha("r-drop-1"), new Date(oneHour + 1_200_000)),
			snapshotRow(rAccount, rOwner, sha("r-drop-2"), new Date(oneHour + 1_800_000)),
		];
		await db.insert(polyAlgorithmInputSnapshots).values(rows);
		// Only this account, and no run pass, so the other fixtures are untouched.
		const scoped = (afters: string[], statements: { n: number }) => ({
			...store,
			snapshotAccounts: async () => [rAccount],
			runTargets: async () => [],
			pruneSampleHour: async (
				...args: Parameters<typeof store.pruneSampleHour>
			) => {
				afters.push(args[1]);
				statements.n += 1;
				return await store.pruneSampleHour(...args);
			},
		});
		const storedCursor = async () => {
			const [row] = await db.execute(
				sql`SELECT hour_cursor::text AS hour_cursor,
				  (extract(epoch FROM reset_at) * 1000)::float8 AS reset_at_ms
				FROM poly_retention_hour_cursors WHERE billing_account_id = ${rAccount}`,
			);
			return row as { hour_cursor: string | null; reset_at_ms: number } | undefined;
		};
		try {
			// Before the deploy: the leader walks three sample-only hours, then the tick ends.
			const base = Date.now();
			const beforeAfters: string[] = [];
			const beforeStatements = { n: 0 };
			const before = newSampleCursors();
			const first = await pruneUnreferencedPositionGapLineage({
				store: scoped(beforeAfters, beforeStatements),
				mode: "delete",
				sampleCursors: before,
				now: () => base + (beforeStatements.n >= 3 ? 60_000 : 0),
			});
			expect(beforeStatements.n).toBe(3);
			expect(first.snapshotsDeleted).toBe(0);
			expect(first.samplesSeen).toBe(3);
			const walked = before.positions.get(rAccount);
			expect(walked).toBeDefined();
			// Each sample-only hour stored its advance in the batch transaction.
			const stored = await storedCursor();
			expect(stored?.hour_cursor).toBe(walked);
			expect(stored?.reset_at_ms).toBe(base);

			// The deploy: a new process with empty in-memory cursors over the same database.
			const afterAfters: string[] = [];
			const afterStatements = { n: 0 };
			const after = newSampleCursors();
			const resumed = await pruneUnreferencedPositionGapLineage({
				store: scoped(afterAfters, afterStatements),
				mode: "delete",
				sampleCursors: after,
			});
			expect(resumed.failedCode).toBeNull();
			// It starts at the stored hour, never re-reading the walked sample hours.
			expect(afterAfters[0]).toBe(walked);
			expect(afterAfters).not.toContain("-infinity");
			expect(resumed.samplesSeen).toBe(3);
			// The first tick after the restart deletes from there.
			expect(resumed.snapshotsDeleted).toBe(2);
			const left = await snapshotIds(rAccount);
			expect(left.sort()).toEqual(
				[...sampleHours.map((h) => sha(`r-sample-${h}`)), sha("r-keep")].sort(),
			);
			// The daily reset still counts from the stored reset time, not from the restart.
			expect(after.resetAtMs.get(rAccount)).toBe(base);
			expect((await storedCursor())?.reset_at_ms).toBe(base);
		} finally {
			await db
				.delete(polyAlgorithmInputSnapshots)
				.where(eq(polyAlgorithmInputSnapshots.billingAccountId, rAccount));
			await db.execute(
				sql`DELETE FROM poly_retention_hour_cursors WHERE billing_account_id = ${rAccount}`,
			);
			await db.delete(billingAccounts).where(eq(billingAccounts.id, rAccount));
			await db.delete(users).where(eq(users.id, rOwner));
		}
	});

	it("deletes expired unreferenced lineage and keeps everything a ledger row needs", async () => {
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
		});
		expect(result.failedCode).toBeNull();
		expect(result.hitDeadline).toBe(false);
		expect(result.runsDeleted).toBeGreaterThanOrEqual(deletableRuns.length);
		// Three in `account`; `otherAccount`'s lone snapshot is a replay sample and stays.
		expect(result.snapshotsDeleted).toBeGreaterThanOrEqual(3);
		expect(result.snapshotBytesDeleted).toBeGreaterThan(0);

		// Runs: the two expired no-op runs are gone; the newest run, the 47-hour run,
		// failed/halted/running runs and action/cohort runs stay.
		const left = await runIdsLeft(target);
		expect(left.sort()).toEqual(
			[
				runIds.boundary47,
				runIds.running,
				runIds.failed,
				runIds.halted,
				runIds.withAction,
				runIds.withCohort,
				runIds.holdsSnapshot,
				runIds.young,
			].sort(),
		);
		for (const gone of deletableRuns) expect(left).not.toContain(gone);
		// The only run of its target is its newest run and survives however old.
		expect(await runIdsLeft(soloTarget)).toEqual([runIds.onlyRunOfTarget]);

		const kept = await snapshotIds(account);
		expect(kept.sort()).toEqual(
			Object.values(snapshots)
				.filter((id) => !deletableSnapshots.includes(id))
				.sort(),
		);
		for (const gone of deletableSnapshots) expect(kept).not.toContain(gone);
	});

	it("scopes snapshot references by billing account", async () => {
		// `account`'s fill references sharedId; `otherAccount` held the same id unreferenced.
		expect(await snapshotIds(otherAccount)).toEqual([snapshots.sharedId]);
		expect(await snapshotIds(account)).toContain(snapshots.sharedId);
	});

	it("keeps every executed fill, placed or errored decision and action reachable to its snapshot", async () => {
		const fills = await db.execute(sql`
			SELECT f.input_snapshot_id FROM poly_copy_trade_fills f
			WHERE f.billing_account_id = ${account}
			  AND NOT EXISTS (
			    SELECT 1 FROM poly_algorithm_input_snapshots s
			    WHERE s.billing_account_id = f.billing_account_id
			      AND s.input_snapshot_id = f.input_snapshot_id)`);
		expect(fills.length).toBe(0);
		const decisions = await db.execute(sql`
			SELECT d.input_snapshot_id FROM poly_copy_trade_decisions d
			WHERE d.billing_account_id = ${account} AND d.outcome IN ('placed', 'error')
			  AND NOT EXISTS (
			    SELECT 1 FROM poly_algorithm_input_snapshots s
			    WHERE s.billing_account_id = d.billing_account_id
			      AND s.input_snapshot_id = d.input_snapshot_id)`);
		expect(decisions.length).toBe(0);
		const actions = await db.execute(sql`
			SELECT a.run_id FROM poly_position_gap_actions a
			WHERE a.billing_account_id = ${account}
			  AND NOT EXISTS (SELECT 1 FROM poly_position_gap_runs r WHERE r.id = a.run_id)`);
		expect(actions.length).toBe(0);
	});

	it("is idempotent: a second tick deletes nothing more for these accounts", async () => {
		const again = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
		});
		expect(again).toMatchObject({
			runsDeleted: 0,
			snapshotsDeleted: 0,
			failedCode: null,
		});
	});

	it("shows a decision whose snapshot expired as expired, never as observed", async () => {
		const page = await db.transaction((tx) =>
			getRecentAttemptsForAccount(
				tx as unknown as Parameters<typeof getRecentAttemptsForAccount>[0],
				{ billing_account_id: account, mode: "all", outcome: "all", limit: 50 },
				account,
			),
		);
		const byId = new Map(
			(page?.attempts ?? []).map((a) => [
				a.algorithm.availability === "observed"
					? a.algorithm.input_snapshot_id
					: a.attempt_id,
				a,
			]),
		);
		// Placed and error decisions pinned their snapshots: still observed.
		expect(byId.get(snapshots.ofPlacedDecision)?.algorithm.availability).toBe(
			"observed",
		);
		expect(byId.get(snapshots.ofErrorDecision)?.algorithm.availability).toBe(
			"observed",
		);
		// The skipped decision's snapshot was deleted: expired, not observed.
		const expired = (page?.attempts ?? []).filter(
			(a) =>
				a.algorithm.availability === "unavailable" &&
				a.algorithm.reason === "input_snapshot_expired",
		);
		expect(expired).toHaveLength(1);
		expect(expired[0]?.decision.outcome).toBe("skipped");
	});

	it("keeps both runs when two runs tie for newest", async () => {
		const tied = hoursAgo(80);
		const ids = [randomUUID(), randomUUID()];
		await db
			.insert(polyPositionGapRuns)
			.values(ids.map((id) => runRow(id, tieTarget, tied, null, "skipped")));
		await pruneUnreferencedPositionGapLineage({ store, mode: "delete" });
		expect((await runIdsLeft(tieTarget)).sort()).toEqual([...ids].sort());
	});

	it("deletes at most the batch limit per run statement, oldest first", async () => {
		const ids = Array.from({ length: 5 }, () => randomUUID());
		await db.insert(polyPositionGapRuns).values([
			...ids.map((id, i) =>
				runRow(id, batchTarget, hoursAgo(60 + i), null, "skipped"),
			),
			runRow(randomUUID(), batchTarget, hoursAgo(1), null),
		]);
		const deleted = await store.pruneRuns(
			{ billingAccountId: account, targetId: batchTarget },
			2,
		);
		expect(deleted).toBe(2);
		const left = await runIdsLeft(batchTarget);
		expect(left).toHaveLength(4);
		// ids[4] and ids[3] are the two oldest.
		expect(left).not.toContain(ids[4]);
		expect(left).not.toContain(ids[3]);
	});

	it("serves every NOT EXISTS probe from its named index", async () => {
		// Planner choices only mean something with realistic statistics: bulk up the runs
		// table across several targets, then ANALYZE.
		await db.execute(sql`
			INSERT INTO poly_position_gap_runs
			  (id, billing_account_id, created_by_user_id, target_id, budget_usdc,
			   wallet_cash_usdc_at_start, status, started_at, created_at, completed_at)
			SELECT gen_random_uuid(), ${account}, ${owner},
			  CASE WHEN g % 100 = 0 THEN ${target}::uuid ELSE md5((g % 100)::text)::uuid END,
			  10, 10, 'skipped',
			  now() - make_interval(mins => g) - interval '49 hours',
			  now() - make_interval(mins => g) - interval '49 hours',
			  now() - make_interval(mins => g) - interval '49 hours'
			FROM generate_series(1, 20000) g`);
		await db.execute(sql`
			INSERT INTO poly_position_gap_runs
			  (id, billing_account_id, created_by_user_id, target_id, budget_usdc,
			   wallet_cash_usdc_at_start, status, started_at, created_at, completed_at)
			SELECT gen_random_uuid(), ${account}, ${owner}, gen_random_uuid(), 10, 10, 'skipped',
			  now() - interval '1 hour', now() - interval '1 hour', now() - interval '1 hour'
			FROM generate_series(1, 2000) g`);
		await db.execute(sql`
			INSERT INTO poly_algorithm_input_snapshots
			  (billing_account_id, created_by_user_id, input_snapshot_id, algorithm_id,
			   input_contract_version, canonical_input, quality, created_at)
			SELECT ${account}, ${owner}, 'sha256:' || md5(g::text) || md5(g::text || 'x'),
			  'poly.copy-mirror.position-gap', 'test', '{"bulk":true}'::jsonb, '{}'::jsonb,
			  now() - make_interval(mins => g) - interval '49 hours'
			FROM generate_series(1, 20000) g`);
		// Migrations run as the app role. BYPASSRLS permits seeding and EXPLAIN,
		// but does not let the service role ANALYZE tables it does not own.
		const ownerDb = getAppDb();
		await ownerDb.execute(sql`ANALYZE poly_position_gap_runs`);
		await ownerDb.execute(sql`ANALYZE poly_algorithm_input_snapshots`);
		// Fail at setup if ANALYZE was skipped instead of testing a stale plan.
		for (const [relation, minimumRows] of [
			["poly_position_gap_runs", 22_000],
			["poly_algorithm_input_snapshots", 20_000],
		] as const) {
			const stats = await db.execute(sql`
				SELECT reltuples FROM pg_class WHERE oid = ${relation}::regclass`);
			expect(
				Number(stats[0]?.reltuples),
				`${relation} analyzed rows`,
			).toBeGreaterThanOrEqual(minimumRows);
		}
		const plan = async (statement: ReturnType<typeof pruneRunsStatement>) =>
			await db.transaction(async (tx) => {
				await tx.execute(sql`SET LOCAL enable_seqscan = off`);
				const rows = await tx.execute(
					sql`EXPLAIN (FORMAT JSON) ${statement}`,
				);
				return JSON.stringify(rows);
			});
		const runsPlan = await plan(pruneRunsStatement(account, target));
		for (const index of [
			"poly_position_gap_actions_run_idx",
			"poly_position_gap_cohorts_created_run_idx",
			"poly_position_gap_runs_account_target_started_idx",
		])
			expect(runsPlan).toContain(index);
		const snapshotsPlan = await plan(
			sampleHourPlanStatement(
				account,
				new Date(
					Math.floor((Date.now() - 60 * HOUR_MS) / HOUR_MS) * HOUR_MS,
				).toISOString(),
			),
		);
		for (const index of [
			"poly_algorithm_input_snapshots_created_idx",
			"poly_position_gap_runs_input_snapshot_idx",
			"poly_copy_trade_fills_input_snapshot_idx",
			"poly_copy_trade_decisions_input_snapshot_idx",
		])
			expect(snapshotsPlan).toContain(index);
		const windows = await plan(
			runWindowBoundaryStatement(account, target, "-infinity"),
		);
		// The window edge must come from an index of the run table, never a seq scan.
		expect(windows).toMatch(/poly_position_gap_runs_[a-z_]+_idx/);
		expect(windows).not.toContain('"Node Type":"Seq Scan"');
		expect(
			await plan(snapshotWindowBoundaryStatement(account, "-infinity")),
		).toContain("poly_algorithm_input_snapshots_created_idx");
		const dryRuns = await plan(dryRunRunsStatement(account, target));
		expect(dryRuns).toContain("poly_position_gap_runs_account_target_started_idx");
		const dry = await plan(dryRunSnapshotsStatement(account));
		expect(dry).toContain("poly_position_gap_runs_input_snapshot_idx");
	});
});
