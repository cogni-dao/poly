// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * task.1791071031 on real Postgres: an unchanged book reuses one input snapshot
 * row, every run keeps its own run facts, a recorded run replays from the
 * stored rows, and the snapshot/run foreign key race retries exactly once.
 */
import { randomUUID } from "node:crypto";
import { polyAlgorithmInputSnapshots } from "@cogni/db-schema/copy-trade";
import { polyPositionGapRuns } from "@cogni/db-schema/position-gap";
import {
	BLOCK,
	input,
	NOW,
	REVISION,
	TARGET,
} from "@tests/_fixtures/copy-trade/position-gap-input";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/copy-trade/algorithm-registry";
import {
	isInputSnapshotForeignKeyViolation,
	type PersistPositionGapPlanInput,
	PositionGapRuntimeStore,
} from "@/features/copy-trade/position-gap-runtime-store";
import { planPositionGapBook } from "@/features/copy-trade/position-gap-v3/batch-plan";
import {
	joinPositionGapInput,
	type PositionGapBookFactsV3,
	type PositionGapRunFactsV1,
} from "@/features/copy-trade/position-gap-v3/input-split";
import { billingAccounts, users } from "@/shared/db/schema";
import { targetIdFromWallet } from "@/shared/util/poly-target-id";

const definition = ALGORITHM_DEFINITIONS["poly.copy-mirror.position-gap"];

function evaluate(value: ReturnType<typeof input>) {
	return evaluateAlgorithm({
		definition,
		input: value,
		config: { config_revision: "fixture-v1", configured_budget_usdc: 10 },
		implementationRevision: REVISION,
		assignmentId: "assignment-1",
		correlationId: `position-gap:${randomUUID()}`,
	});
}

describe("position-gap run facts persistence", () => {
	const owner = randomUUID();
	const account = randomUUID();
	const targetId = targetIdFromWallet(TARGET);
	const scope = {
		billingAccountId: account,
		createdByUserId: owner,
		targetId,
	};

	beforeAll(async () => {
		const db = getSeedDb();
		await db.insert(users).values({
			id: owner,
			name: "Position gap run facts",
			walletAddress: `0x${owner.replaceAll("-", "")}${"0".repeat(8)}`.slice(
				0,
				42,
			),
		});
		await db
			.insert(billingAccounts)
			.values({ id: account, ownerUserId: owner, balanceCredits: 0n });
	});

	afterAll(async () => {
		const db = getSeedDb();
		await db
			.delete(polyPositionGapRuns)
			.where(eq(polyPositionGapRuns.billingAccountId, account));
		await db
			.delete(polyAlgorithmInputSnapshots)
			.where(eq(polyAlgorithmInputSnapshots.billingAccountId, account));
		await db.delete(billingAccounts).where(eq(billingAccounts.id, account));
		await db.delete(users).where(inArray(users.id, [owner]));
	});

	function persistInput(
		evaluation: ReturnType<typeof evaluate>,
	): PersistPositionGapPlanInput {
		const snapshot = evaluation.runFacts as PositionGapRunFactsV1;
		return {
			scope,
			triggerReasons: ["timer"],
			snapshot: {
				id: String(snapshot.snapshot.snapshotId),
				hash: "hash",
				asOf: new Date(Number(snapshot.snapshot.updatedAtMs)),
				expiresAt: new Date(Number(snapshot.snapshot.expiresAtMs)),
				value: {},
			},
			inputSnapshot: evaluation.inputSnapshot,
			runFacts: evaluation.runFacts as Record<string, unknown>,
			plannerVersion: evaluation.lineage.algorithm_version_id,
			budgetUsdc: 10,
			eligibleNetNavUsdc: 100,
			scale: 0.1,
			walletCashUsdc: 10,
			plan: evaluation.decision.diagnostics.source_plan as Record<
				string,
				unknown
			>,
			cohortCreations: [],
			cohortReductions: [],
			buys: [],
			cancellations: [],
		};
	}

	it("reuses one snapshot row for an unchanged book and replays each run from its rows", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const first = evaluate(input());
		const later = input();
		const second = evaluate({
			...later,
			nowMs: NOW + 30_000,
			venues: [
				{
					...later.venues[0],
					quotes: [{ ...later.venues[0]?.quotes[0], bestAsk: 0.52 }],
				},
			],
			snapshot: {
				...later.snapshot,
				snapshotId: "snapshot-2",
				updatedAtMs: NOW + 2,
				expiresAtMs: NOW + 60_000,
			},
		} as ReturnType<typeof input>);
		expect(second.lineage.input_snapshot_id).toBe(
			first.lineage.input_snapshot_id,
		);

		const persistedFirst = await store.persistPlan(persistInput(first));
		const persistedSecond = await store.persistPlan(persistInput(second));
		expect(persistedFirst.inputSnapshotReused).toBe(false);
		expect(persistedSecond.inputSnapshotReused).toBe(true);

		const snapshots = await db
			.select()
			.from(polyAlgorithmInputSnapshots)
			.where(eq(polyAlgorithmInputSnapshots.billingAccountId, account));
		expect(snapshots).toHaveLength(1);
		const runs = await db
			.select()
			.from(polyPositionGapRuns)
			.where(eq(polyPositionGapRuns.billingAccountId, account));
		expect(runs).toHaveLength(2);
		expect(new Set(runs.map((run) => run.inputSnapshotId)).size).toBe(1);
		expect(new Set(runs.map((run) => JSON.stringify(run.runFacts))).size).toBe(
			2,
		);

		// Replay: join the stored snapshot with each run's stored run facts.
		for (const run of runs) {
			const replayInput = joinPositionGapInput(
				snapshots[0]?.canonicalInput as PositionGapBookFactsV3,
				run.runFacts as unknown as PositionGapRunFactsV1,
			);
			expect(planPositionGapBook(replayInput)).toEqual(run.plan);
		}
	});

	it("rebuilds the last target snapshot from the v3 snapshot plus the run row", async () => {
		const store = new PositionGapRuntimeStore(getSeedDb());
		const loaded = await store.loadLastSnapshot(scope);
		// The newest run is the second one: its refresh stamps come from its run_facts.
		expect(loaded).toMatchObject({
			version: 1,
			complete: true,
			targetWallet: TARGET,
			snapshotId: "snapshot-2",
			updatedAtMs: NOW + 2,
			expiresAtMs: NOW + 60_000,
		});
		expect(loaded?.refreshStats.sourceMaxSyncedBlock).toBe(BLOCK);
		expect(loaded?.conditions[0]?.tokens[0]).toMatchObject({
			tokenId: "condition-1-yes",
			markPrice: 0.5,
		});
		// Presentation metadata is not stored with the facts.
		expect(JSON.stringify(loaded)).not.toContain("marketTitle");
	});

	it("upserts the snapshot again and retries once when retention deletes it before the run insert", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const evaluation = evaluate({
			...input(),
			actualWalletCashUsdc: 9.5,
		});
		const real = (
			store as unknown as {
				persistPlanTransaction: (
					value: PersistPositionGapPlanInput,
				) => Promise<unknown>;
			}
		).persistPlanTransaction.bind(store);
		let calls = 0;
		(
			store as unknown as { persistPlanTransaction: typeof real }
		).persistPlanTransaction = async (value) => {
			calls += 1;
			if (calls === 1) {
				// Retention wins the race: the snapshot is gone before the run insert.
				await db
					.delete(polyAlgorithmInputSnapshots)
					.where(
						eq(
							polyAlgorithmInputSnapshots.inputSnapshotId,
							evaluation.lineage.input_snapshot_id,
						),
					);
			}
			return real(value);
		};
		const persisted = await store.persistPlan(persistInput(evaluation));
		expect(calls).toBe(2);
		expect(persisted.inputSnapshotReused).toBe(false);
		const [row] = await db
			.select()
			.from(polyPositionGapRuns)
			.where(eq(polyPositionGapRuns.id, persisted.runId));
		expect(row?.inputSnapshotId).toBe(evaluation.lineage.input_snapshot_id);
	});

	it("throws when the foreign key fails twice", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const evaluation = evaluate({
			...input(),
			actualWalletCashUsdc: 9.25,
		});
		const real = (
			store as unknown as {
				persistPlanTransaction: (
					value: PersistPositionGapPlanInput,
				) => Promise<unknown>;
			}
		).persistPlanTransaction.bind(store);
		let calls = 0;
		(
			store as unknown as { persistPlanTransaction: typeof real }
		).persistPlanTransaction = async (value) => {
			calls += 1;
			await db
				.delete(polyAlgorithmInputSnapshots)
				.where(
					eq(
						polyAlgorithmInputSnapshots.inputSnapshotId,
						evaluation.lineage.input_snapshot_id,
					),
				);
			return real(value);
		};
		const failure = await store
			.persistPlan(persistInput(evaluation))
			.then(() => null)
			.catch((error: unknown) => error);
		expect(calls).toBe(2);
		expect(isInputSnapshotForeignKeyViolation(failure)).toBe(true);
	});
});
