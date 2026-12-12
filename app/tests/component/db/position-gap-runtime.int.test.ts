// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomUUID } from "node:crypto";
import {
	polyAlgorithmInputSnapshots,
	polyCopyTradeFills,
} from "@cogni/db-schema/copy-trade";
import {
	polyPositionGapActions,
	polyPositionGapCohorts,
	polyPositionGapReservations,
	polyPositionGapRuns,
} from "@cogni/db-schema/position-gap";
import { toUserId, userActor } from "@cogni/ids";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "@/adapters/server/db/client";
import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import { buildPositionGapBuyIntent } from "@/features/copy-trade/position-gap-actor";
import { projectPositionGapCohorts } from "@/features/copy-trade/position-gap-cohorts";
import {
	PositionGapReservationConflictError,
	PositionGapRuntimeStore,
} from "@/features/copy-trade/position-gap-runtime-store";
import { createOrderLedger } from "@/features/trading/order-ledger";
import { billingAccounts, users } from "@/shared/db/schema";
import { targetIdFromWallet } from "@/shared/util/poly-target-id";

const future = new Date("2099-01-01T00:00:00.000Z");
const asOf = new Date("2026-10-08T00:00:00.000Z");
const algorithmHash = `sha256:${"a".repeat(64)}`;
const ledgerSnapshotHash = `sha256:${"b".repeat(64)}`;
const algorithmLineage = {
	algorithm_id: "poly.copy-mirror.position-gap" as const,
	algorithm_version_id: algorithmHash,
	config_hash: algorithmHash,
	input_snapshot_id: algorithmHash,
	assignment_id: "position-gap-component",
	correlation_id: "position-gap-component",
};

describe("position-gap runtime persistence", () => {
	let appDb: Database;
	const ownerA = randomUUID();
	const ownerB = randomUUID();
	const delegate = randomUUID();
	const stranger = randomUUID();
	const accountA = randomUUID();
	const accountB = randomUUID();
	const targetA = randomUUID();
	const targetB = randomUUID();
	const targetSafety = randomUUID();
	const targetNotFound = randomUUID();
	const targetQuantized = randomUUID();
	const targetActivationBackfill = randomUUID();
	const targetAmbiguousRejection = randomUUID();
	const targetAccountExposureA = randomUUID();
	const targetAccountExposureB = randomUUID();
	const targetReservationCatchup = randomUUID();
	const targetCanceledReceipt = randomUUID();

	beforeAll(async () => {
		appDb = getAppDb();
		const db = getSeedDb();
		await db.insert(users).values(
			[ownerA, ownerB, delegate, stranger].map((id, index) => ({
				id,
				name: `Position gap principal ${index}`,
				walletAddress: `0x${id.replaceAll("-", "")}${"0".repeat(8)}`.slice(
					0,
					42,
				),
			})),
		);
		await db.insert(billingAccounts).values([
			{ id: accountA, ownerUserId: ownerA, balanceCredits: 0n },
			{ id: accountB, ownerUserId: ownerB, balanceCredits: 0n },
		]);
		await seedAccountGrant(db, {
			principalId: delegate,
			accountId: accountA,
			approvedBy: ownerA,
			expiresAt: future,
		});

		const runB = randomUUID();
		const cohortB = randomUUID();
		const actionB = randomUUID();
		await db.insert(polyPositionGapRuns).values({
			id: runB,
			billingAccountId: accountB,
			createdByUserId: ownerB,
			targetId: targetB,
			budgetUsdc: "10",
			walletCashUsdcAtStart: "10",
			status: "completed",
			completedAt: asOf,
		});
		await db.insert(polyPositionGapCohorts).values({
			id: cohortB,
			billingAccountId: accountB,
			createdByUserId: ownerB,
			targetId: targetB,
			cohortKey: "tenant-b-cohort",
			sourceKind: "activation",
			sourceConfigRevision: "rev-b",
			sourceSnapshotId: "snapshot-b",
			sourceSnapshotHash: "hash-b",
			sourceSnapshotAsOf: asOf,
			sourceProvenance: { marker: "tenant-b" },
			createdRunId: runB,
			conditionId: "condition-b",
			tokenId: "1001",
			marketId: "prediction-market:polymarket:condition-b",
			outcome: "0",
			targetDeltaShares: "10",
			scaleAtCreation: "1",
			allowedMirrorShares: "10",
			initialAllowedMirrorShares: "10",
			benchmarkTargetVwap: "0.5",
			remainingShares: "10",
		});
		await db.insert(polyPositionGapActions).values({
			id: actionB,
			billingAccountId: accountB,
			createdByUserId: ownerB,
			targetId: targetB,
			runId: runB,
			cohortId: cohortB,
			cohortKey: "tenant-b-cohort",
			actionKey: "tenant-b-action",
			kind: "buy",
			conditionId: "condition-b",
			tokenId: "1001",
			marketId: "prediction-market:polymarket:condition-b",
			outcome: "0",
			desiredShares: "2",
			notionalUsdc: "1",
			limitPrice: "0.5",
			plannerAction: { marker: "tenant-b" },
			clientOrderId: `pg-b-${randomUUID()}`,
			status: "open",
		});
		await db.insert(polyPositionGapReservations).values({
			billingAccountId: accountB,
			createdByUserId: ownerB,
			targetId: targetB,
			cohortId: cohortB,
			buyActionId: actionB,
			budgetNotionalUsdc: "1",
			executorCashGuardAtomic: "1100000",
			cashGuardSource: "test",
		});
	});

	it("family recovery reads old legacy bids before unrelated and finished history", async () => {
		const rollback = new Error("family recovery rollback");
		await expect(
			getSeedDb().transaction(async (tx) => {
				const base = {
					billingAccountId: accountA,
					createdByUserId: ownerA,
					targetId: randomUUID(),
					mode: "live",
					observedAt: new Date("2026-01-01"),
					attributes: { size_usdc: 5, token_id: "111" },
				};
				const old = {
					...base,
					fillId: "late-settle:live14-old:old-condition:0.9950",
					clientOrderId: randomUUID(),
					orderId: randomUUID(),
					marketId: "live14-old",
					status: "open",
				};
				await tx.insert(polyCopyTradeFills).values(old);
				await tx.insert(polyCopyTradeFills).values(
					Array.from({ length: 501 }, (_, i) => ({
						...base,
						observedAt: new Date("2026-12-01"),
						fillId: `other-family:live14-${i}`,
						clientOrderId: randomUUID(),
						marketId: `live14-other-${i}`,
						status: "filled",
					})),
				);
				// Finished family history must not obscure the remaining order, either.
				await tx.insert(polyCopyTradeFills).values(
					Array.from({ length: 501 }, (_, i) => {
						const orderId = randomUUID();
						return {
							...base,
							observedAt: new Date("2026-12-01"),
							fillId: `late-settle:live14-${i}:condition-${i}:0.9900`,
							clientOrderId: randomUUID(),
							orderId,
							marketId: `live14-finished-${i}`,
							status: "canceled",
							attributes: {
								size_usdc: 5,
								filled_size_usdc: 0,
								final_order_observation: {
									source: "venue_get_order",
									order_id: orderId,
									status: "canceled",
									fill_evidence: "explicit_zero_size_matched",
									observed_at: "2026-12-01",
									filled_size_usdc: 0,
								},
							},
						};
					}),
				);
				await tx.insert(polyCopyTradeFills).values({
					...old,
					billingAccountId: accountB,
					createdByUserId: ownerB,
					clientOrderId: randomUUID(),
					orderId: randomUUID(),
				});
				const ledger = createOrderLedger({
					db: tx as never,
					logger: pino({ enabled: false }),
					resolveExecutionMode: async () => "live",
				});
				expect(
					(
						await ledger.listRecent({
							billing_account_id: accountA,
							limit: 500,
						})
					).some((r) => r.client_order_id === old.clientOrderId),
				).toBe(false);
				const recovered = await ledger.listRecent({
					billing_account_id: accountA,
					limit: 500,
					execution_key_prefix: "late-settle:",
					unresolved_first: true,
				});
				expect(recovered).toHaveLength(500); // Explicitly incomplete: entry must stay blocked.
				expect(recovered[0]?.client_order_id).toBe(old.clientOrderId);
				expect(
					recovered.every(
						(r) =>
							r.billing_account_id === accountA &&
							r.fill_id.startsWith("late-settle:"),
					),
				).toBe(true);
				expect(recovered[0]?.attributes?.algorithm_id).toBeUndefined(); // Pre-lineage execution keys remain owned.
				throw rollback;
			}),
		).rejects.toBe(rollback);
	});

	it("loads complete active BUY exposure across every target in the account", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const firstClientOrderId = `account-exposure-a-${randomUUID()}`;
		const secondClientOrderId = `account-exposure-b-${randomUUID()}`;
		const otherAccountClientOrderId = `account-exposure-other-${randomUUID()}`;
		await db.insert(polyCopyTradeFills).values([
			{
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetAccountExposureA,
				fillId: `test:${randomUUID()}`,
				marketId: "prediction-market:polymarket:account-exposure-a",
				observedAt: asOf,
				clientOrderId: firstClientOrderId,
				orderId: `venue-${randomUUID()}`,
				status: "partial",
				shares: "4",
				attributes: {
					side: "BUY",
					condition_id: "account-exposure-a",
					token_id: "1002",
					size_usdc: 10,
					limit_price: 0.5,
				},
			},
			{
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetAccountExposureB,
				fillId: `test:${randomUUID()}`,
				marketId: "prediction-market:polymarket:account-exposure-b",
				observedAt: asOf,
				clientOrderId: secondClientOrderId,
				status: "pending",
				attributes: {
					side: "BUY",
					condition_id: "account-exposure-b",
					token_id: "1001",
					size_usdc: 3,
					limit_price: 0.25,
				},
			},
			{
				billingAccountId: accountB,
				createdByUserId: ownerB,
				targetId: targetAccountExposureA,
				fillId: `test:${randomUUID()}`,
				marketId: "prediction-market:polymarket:account-exposure-other",
				observedAt: asOf,
				clientOrderId: otherAccountClientOrderId,
				status: "open",
				attributes: {
					side: "BUY",
					condition_id: "account-exposure-other",
					token_id: "1003",
					size_usdc: 100,
					limit_price: 0.5,
				},
			},
		]);

		try {
			const exposure = await store.loadAccountBuyExposure({
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetAccountExposureA,
			});
			expect(
				exposure
					.filter((row) =>
						[firstClientOrderId, secondClientOrderId].includes(
							row.clientOrderId,
						),
					)
					.map((row) => ({
						clientOrderId: row.clientOrderId,
						remainingShares: row.remainingShares,
					}))
					.sort((left, right) =>
						left.clientOrderId.localeCompare(right.clientOrderId),
					),
			).toEqual([
				{ clientOrderId: firstClientOrderId, remainingShares: 16 },
				{ clientOrderId: secondClientOrderId, remainingShares: 12 },
			]);
			expect(
				exposure.some((row) => row.clientOrderId === otherAccountClientOrderId),
			).toBe(false);
		} finally {
			await db
				.delete(polyCopyTradeFills)
				.where(
					inArray(polyCopyTradeFills.clientOrderId, [
						firstClientOrderId,
						secondClientOrderId,
						otherAccountClientOrderId,
					]),
				);
		}
	});

	it("fails closed when active BUY exposure lacks sizing provenance", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const clientOrderId = `account-exposure-malformed-${randomUUID()}`;
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetAccountExposureA,
			fillId: `test:${randomUUID()}`,
			marketId: "prediction-market:polymarket:account-exposure-malformed",
			observedAt: asOf,
			clientOrderId,
			status: "open",
			attributes: {
				side: "BUY",
				condition_id: "account-exposure-malformed",
				token_id: "1004",
				limit_price: 0.5,
			},
		});

		try {
			await expect(
				store.loadAccountBuyExposure({
					billingAccountId: accountA,
					createdByUserId: ownerA,
					targetId: targetAccountExposureA,
				}),
			).rejects.toThrow(
				`active BUY exposure was malformed for ${clientOrderId}`,
			);
		} finally {
			await db
				.delete(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
		}
	});

	afterAll(async () => {
		const db = getSeedDb();
		await db
			.delete(polyCopyTradeFills)
			.where(
				inArray(polyCopyTradeFills.billingAccountId, [accountA, accountB]),
			);
		await db
			.delete(polyPositionGapReservations)
			.where(
				inArray(polyPositionGapReservations.billingAccountId, [
					accountA,
					accountB,
				]),
			);
		await db
			.delete(polyPositionGapActions)
			.where(
				inArray(polyPositionGapActions.billingAccountId, [accountA, accountB]),
			);
		await db
			.delete(polyPositionGapCohorts)
			.where(
				inArray(polyPositionGapCohorts.billingAccountId, [accountA, accountB]),
			);
		await db
			.delete(polyPositionGapRuns)
			.where(
				inArray(polyPositionGapRuns.billingAccountId, [accountA, accountB]),
			);
		await deleteAccountGrants(db, [accountA]);
		await db
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, [accountA, accountB]));
		await db
			.delete(users)
			.where(inArray(users.id, [ownerA, ownerB, delegate, stranger]));
	});

	it("serializes aggregate reservations and makes exact replay idempotent", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const scope = {
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetA,
		};
		const cohortKey = "tenant-a-cohort";
		const base = {
			scope,
			triggerReasons: ["activation"],
			snapshot: {
				id: "snapshot-a",
				hash: "hash-a",
				asOf,
				expiresAt: new Date(asOf.getTime() + 600_000),
				value: { version: 1, complete: true },
			},
			inputSnapshot: {
				input_snapshot_id: algorithmHash,
				algorithm_id: "poly.copy-mirror.position-gap",
				input_contract_version: "position-gap-book-input-v2",
				canonical_input: { version: 2, exact: "planner-input-a" },
				quality: { validation: "validated" },
			},
			plannerVersion: "test",
			budgetUsdc: 10,
			eligibleNetNavUsdc: 100,
			scale: 0.1,
			walletCashUsdc: 20,
			plan: { version: 1, status: "ready" },
			cohortCreations: [
				{
					cohortKey,
					sourceKind: "activation" as const,
					sourceEventId: null,
					sourceConfigRevision: "rev-a",
					conditionId: "condition-a",
					tokenId: "1002",
					marketId: "prediction-market:polymarket:condition-a",
					outcome: "0",
					targetDeltaShares: 20,
					scaleAtCreation: 1,
					allowedMirrorShares: 20,
					benchmarkTargetVwap: 0.5,
					remainingShares: 20,
					createdAtMs: asOf.getTime(),
					provenance: { created_at_ms: asOf.getTime() },
				},
			],
			cohortReductions: [],
			cancellations: [],
		};
		const buy = (suffix: string) => ({
			actionKey: `action-${suffix}`,
			cohortKey,
			conditionId: "condition-a",
			tokenId: "1002",
			marketId: "prediction-market:polymarket:condition-a",
			outcome: "0",
			shares: 12,
			notionalUsdc: 6,
			limitPrice: 0.5,
			clientOrderId: `client-${suffix}`,
			plannerAction: { suffix },
		});

		const settled = await Promise.allSettled([
			store.persistPlan({ ...base, buys: [buy("a")] }),
			store.persistPlan({ ...base, buys: [buy("b")] }),
		]);
		expect(
			settled.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		const rejected = settled.find((result) => result.status === "rejected");
		expect(rejected?.status).toBe("rejected");
		if (rejected?.status === "rejected") {
			expect(rejected.reason).toBeInstanceOf(
				PositionGapReservationConflictError,
			);
		}

		const [persisted] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.billingAccountId, accountA));
		expect(persisted).toBeDefined();
		const replay = await store.persistPlan({
			...base,
			buys: [buy(persisted?.actionKey.endsWith("a") ? "a" : "b")],
		});
		expect(replay.buys).toHaveLength(1);
		const reservations = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.billingAccountId, accountA));
		expect(reservations).toHaveLength(1);
		const snapshots = await db
			.select()
			.from(polyAlgorithmInputSnapshots)
			.where(eq(polyAlgorithmInputSnapshots.billingAccountId, accountA));
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]?.canonicalInput).toEqual({
			version: 2,
			exact: "planner-input-a",
		});
		const runs = await db
			.select({
				inputSnapshotId: polyPositionGapRuns.inputSnapshotId,
				targetSnapshot: polyPositionGapRuns.targetSnapshot,
			})
			.from(polyPositionGapRuns)
			.where(eq(polyPositionGapRuns.billingAccountId, accountA));
		expect(runs.length).toBeGreaterThan(0);
		expect(runs.every((run) => run.inputSnapshotId === algorithmHash)).toBe(
			true,
		);
		expect(runs.every((run) => run.targetSnapshot === null)).toBe(true);
		await expect(
			store.persistPlan({
				...base,
				inputSnapshot: {
					...base.inputSnapshot,
					// bug.5051: identity is compared by primary key; the SHA-256 id
					// already binds canonical_input, so no full-jsonb equality read.
					input_contract_version: "position-gap-collision-contract",
				},
				buys: [],
				cohortCreations: [],
			}),
		).rejects.toThrow("algorithm_input_snapshot_collision");

		await store.markLedgered(persisted?.id ?? "missing");
		await store.markSubmitting(persisted?.id ?? "missing");
		const receipt = (
			status: "filled" | "open" | "partial",
			filledSizeUsdc: number,
			totalShares?: number,
			verified = false,
		) => ({
			order_id: "venue-order-a",
			client_order_id: persisted?.clientOrderId ?? "missing",
			status,
			filled_size_usdc: filledSizeUsdc,
			...(totalShares === undefined
				? {}
				: {
						total_shares: totalShares,
						fill_price: filledSizeUsdc / totalShares,
					}),
			submitted_at: asOf.toISOString(),
			...(verified
				? { attributes: { realizedFillSource: "clob_associated_trades" } }
				: {}),
		});
		await store.markPlacementReceipt(
			persisted?.id ?? "missing",
			receipt("open", 0),
		);
		await store.markPlacementReceipt(
			persisted?.id ?? "missing",
			receipt("partial", 1.5, 4),
		);
		await store.markPlacementReceipt(
			persisted?.id ?? "missing",
			receipt("partial", 1, 2),
		);
		await store.markPlacementReceipt(
			persisted?.id ?? "missing",
			receipt("filled", 4, 12),
		);
		await store.markPlacementReceipt(
			persisted?.id ?? "missing",
			receipt("partial", 2, 6),
		);
		// Associated-trade accounting may arrive after a terminal order receipt.
		// Equal cumulative shares upgrades the source and may correct the old
		// limit-derived cost downward; a later lower-share receipt cannot regress it.
		await store.markPlacementReceipt(
			persisted?.id ?? "missing",
			receipt("filled", 0.012, 12, true),
		);
		await store.markPlacementReceipt(
			persisted?.id ?? "missing",
			receipt("filled", 0.0005, 6, true),
		);

		const [filledAction] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, persisted?.id ?? "missing"));
		const [filledReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(
				eq(polyPositionGapReservations.buyActionId, persisted?.id ?? "missing"),
			);
		expect(filledAction?.status).toBe("filled");
		expect(Number(filledAction?.filledShares)).toBe(12);
		expect(Number(filledAction?.filledUsdc)).toBe(0.012);
		expect(filledAction?.plannerAction.realized_fill_source).toBe(
			"clob_associated_trades",
		);
		expect(Number(filledReservation?.releasedBudgetUsdc)).toBe(5.988);

		const repairPending = await store.loadPlannerState(scope);
		expect(repairPending.activeBuys.map((action) => action.id)).toContain(
			persisted?.id,
		);
		expect(repairPending.openBuyOrders).toHaveLength(0);
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetA,
			fillId: `position-gap-v3:${persisted?.actionKey}`,
			marketId: "prediction-market:polymarket:condition-a",
			observedAt: asOf,
			clientOrderId: persisted?.clientOrderId ?? "missing",
			orderId: "venue-order-a",
			status: "filled",
			price: "0.001",
			shares: "12",
			attributes: {
				filled_size_usdc: 0.012,
				realized_fill_source: "clob_associated_trades",
			},
		});
		const repairVerified = await store.loadPlannerState(scope);
		expect(repairVerified.activeBuys.map((action) => action.id)).not.toContain(
			persisted?.id,
		);
	});

	it("repairs target-wallet lineage only in the account's execution mode", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const targetWallet = "0x1111111111111111111111111111111111111111";
		const targetId = targetIdFromWallet(targetWallet);
		const paperFillId = `paper-lineage-${randomUUID()}`;
		const liveFillId = `live-lineage-${randomUUID()}`;

		await db.insert(polyCopyTradeFills).values([
			{
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId,
				fillId: paperFillId,
				marketId: "prediction-market:polymarket:paper-lineage",
				observedAt: asOf,
				clientOrderId: `paper-lineage-${randomUUID()}`,
				status: "filled",
				mode: "paper",
				attributes: { position_gap_version: "3" },
			},
			{
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId,
				fillId: liveFillId,
				marketId: "prediction-market:polymarket:live-lineage",
				observedAt: asOf,
				clientOrderId: `live-lineage-${randomUUID()}`,
				status: "filled",
				mode: "live",
				attributes: { position_gap_version: "3" },
			},
		]);

		await store.repairTargetWalletLineage(
			{
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId,
			},
			targetWallet,
			"paper",
		);

		const rows = await db
			.select({
				fillId: polyCopyTradeFills.fillId,
				attributes: polyCopyTradeFills.attributes,
			})
			.from(polyCopyTradeFills)
			.where(inArray(polyCopyTradeFills.fillId, [paperFillId, liveFillId]));
		const attributesByFill = new Map(
			rows.map((row) => [row.fillId, row.attributes]),
		);
		expect(attributesByFill.get(paperFillId)?.target_wallet).toBe(targetWallet);
		expect(attributesByFill.get(liveFillId)?.target_wallet).toBeUndefined();
	});

	it("retains the filled cost of all 49 canceled pending-fill reservations", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const scope = {
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetReservationCatchup,
		};
		const runId = randomUUID();
		const cohortId = randomUUID();
		const plannedNotional = 73.42378 / 49;
		await db.insert(polyPositionGapRuns).values({
			id: runId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetReservationCatchup,
			budgetUsdc: "50",
			walletCashUsdcAtStart: "50",
			status: "completed",
			completedAt: asOf,
		});
		await db.insert(polyPositionGapCohorts).values({
			id: cohortId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetReservationCatchup,
			cohortKey: "terminal-catchup-cohort",
			sourceKind: "activation",
			sourceConfigRevision: "rev-terminal-catchup",
			sourceSnapshotId: "snapshot-terminal-catchup",
			sourceSnapshotHash: "hash-terminal-catchup",
			sourceSnapshotAsOf: asOf,
			sourceProvenance: {},
			createdRunId: runId,
			conditionId: "condition-terminal-catchup",
			tokenId: "1005",
			marketId: "prediction-market:polymarket:condition-terminal-catchup",
			outcome: "0",
			targetDeltaShares: "98",
			scaleAtCreation: "1",
			allowedMirrorShares: "98",
			initialAllowedMirrorShares: "98",
			benchmarkTargetVwap: "0.284",
			acquiredShares: "48",
			openOrderShares: "0",
			remainingShares: "49",
			status: "exhausted",
		});
		const actions = Array.from({ length: 49 }, (_, index) => ({
			id: randomUUID(),
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetReservationCatchup,
			runId,
			cohortId,
			cohortKey: "terminal-catchup-cohort",
			actionKey: `terminal-catchup-action-${index}`,
			kind: "buy" as const,
			conditionId: "condition-terminal-catchup",
			tokenId: "1005",
			marketId: "prediction-market:polymarket:condition-terminal-catchup",
			outcome: "0",
			desiredShares: "2",
			filledShares: "1",
			filledUsdc: "0.1",
			notionalUsdc: plannedNotional.toString(),
			limitPrice: "0.284",
			plannerAction: { fill_accounting_status: "pending" },
			clientOrderId: `terminal-catchup-client-${index}`,
			orderId: `terminal-catchup-order-${index}`,
			status: "canceled" as const,
			completedAt: asOf,
		}));
		await db.insert(polyPositionGapActions).values(actions);
		await db.insert(polyPositionGapReservations).values(
			actions.map((action) => ({
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetReservationCatchup,
				cohortId,
				buyActionId: action.id,
				budgetNotionalUsdc: plannedNotional.toString(),
				executorCashGuardAtomic: "1648289",
				cashGuardSource: "test",
				filledCostUsdc: "0.1",
			})),
		);

		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBeCloseTo(
			73.42378,
			5,
		);
		const beforeRelease = await store.loadPlannerState(scope);
		expect(beforeRelease.openBuyOrders).toEqual([]);
		expect(beforeRelease.activeBuys).toHaveLength(8);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBeCloseTo(
			73.42378,
			5,
		);
		const reservations = await db
			.select()
			.from(polyPositionGapReservations)
			.where(
				eq(polyPositionGapReservations.targetId, targetReservationCatchup),
			);
		expect(reservations).toHaveLength(49);
		expect(
			reservations.every(
				(reservation) =>
					reservation.state === "active" &&
					Number(reservation.releasedBudgetUsdc) === 0 &&
					Number(reservation.filledCostUsdc) === 0.1,
			),
		).toBe(true);

		// A later historical cancel likewise remains fail-closed until its market
		// reaches an economically terminal lifecycle.
		const missingAcquisitionActionId = randomUUID();
		await db.insert(polyPositionGapActions).values({
			id: missingAcquisitionActionId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetReservationCatchup,
			runId,
			cohortId,
			cohortKey: "terminal-catchup-cohort",
			actionKey: "terminal-catchup-missing-acquisition",
			kind: "buy",
			conditionId: "condition-terminal-catchup",
			tokenId: "1005",
			marketId: "prediction-market:polymarket:condition-terminal-catchup",
			outcome: "0",
			desiredShares: "2",
			filledShares: "1",
			filledUsdc: "0.1",
			notionalUsdc: "1.5",
			limitPrice: "0.284",
			plannerAction: { fill_accounting_status: "pending" },
			clientOrderId: "terminal-catchup-missing-acquisition-client",
			orderId: "terminal-catchup-missing-acquisition-order",
			status: "canceled",
			completedAt: asOf,
		});
		await db.insert(polyPositionGapReservations).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetReservationCatchup,
			cohortId,
			buyActionId: missingAcquisitionActionId,
			budgetNotionalUsdc: "1.5",
			executorCashGuardAtomic: "1650000",
			cashGuardSource: "test",
			filledCostUsdc: "0.1",
		});
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBeCloseTo(
			74.92378,
			5,
		);
		await db.insert(polyCopyTradeFills).values(
			Array.from({ length: 50 }, (_, index) => ({
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetReservationCatchup,
				fillId: `terminal-catchup-fill-${index}`,
				marketId: "prediction-market:polymarket:condition-terminal-catchup",
				observedAt: asOf,
				clientOrderId:
					index < actions.length
						? `terminal-catchup-client-${index}`
						: "terminal-catchup-missing-acquisition-client",
				orderId:
					index < actions.length
						? `terminal-catchup-order-${index}`
						: "terminal-catchup-missing-acquisition-order",
				status: "canceled" as const,
				positionLifecycle: "loser" as const,
				price: "0.1",
				shares: "1",
				attributes: { position_gap_version: "3" },
			})),
		);
		// Holding loss cannot prove that the historical orders stopped executing.
		expect(await store.releaseTerminalExposure(scope)).toBe(0);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBeCloseTo(
			74.92378,
			5,
		);
		await db
			.update(polyCopyTradeFills)
			.set({
				attributes: {
					position_gap_version: "3",
					filled_size_usdc: 0.1,
					final_order_observation: {
						source: "venue_get_order",
						status: "canceled",
						observed_at: asOf.toISOString(),
						fill_evidence: "clob_associated_trades",
						filled_size_usdc: 0.1,
					},
				},
			})
			.where(eq(polyCopyTradeFills.targetId, targetReservationCatchup));
		// Each exact order ID must bind its own evidence; a shared/wrong ID refuses.
		expect(await store.releaseTerminalExposure(scope)).toBe(0);
		await db
			.update(polyCopyTradeFills)
			.set({
				attributes: sql`jsonb_set(${polyCopyTradeFills.attributes}, '{final_order_observation,order_id}', to_jsonb(${polyCopyTradeFills.orderId}))`,
			})
			.where(eq(polyCopyTradeFills.targetId, targetReservationCatchup));
		expect(await store.releaseTerminalExposure(scope)).toBe(50);
		expect(await store.releaseTerminalExposure(scope)).toBe(0);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(0);
	});

	it("retains canceled fill cost until terminal lifecycle releases it", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const scope = {
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetCanceledReceipt,
		};
		const common = {
			scope,
			triggerReasons: ["activation"],
			snapshot: {
				id: "snapshot-canceled-receipt",
				hash: "hash-canceled-receipt",
				asOf,
				expiresAt: future,
				value: { version: 1, complete: true },
			},
			plannerVersion: "test",
			budgetUsdc: 50,
			eligibleNetNavUsdc: 50,
			scale: 1,
			walletCashUsdc: 50,
			plan: { version: 1, status: "ready" },
			cohortReductions: [],
		};
		const initial = await store.persistPlan({
			...common,
			cohortCreations: [
				{
					cohortKey: "canceled-receipt-cohort",
					sourceKind: "activation" as const,
					sourceEventId: null,
					sourceConfigRevision: "rev-canceled-receipt",
					conditionId: "condition-canceled-receipt",
					tokenId: "1006",
					marketId: "prediction-market:polymarket:condition-canceled-receipt",
					outcome: "0",
					targetDeltaShares: 10,
					scaleAtCreation: 1,
					allowedMirrorShares: 10,
					benchmarkTargetVwap: 0.5,
					remainingShares: 10,
					createdAtMs: asOf.getTime(),
					provenance: { created_at_ms: asOf.getTime() },
				},
			],
			buys: [
				{
					actionKey: "canceled-receipt-buy",
					cohortKey: "canceled-receipt-cohort",
					conditionId: "condition-canceled-receipt",
					tokenId: "1006",
					marketId: "prediction-market:polymarket:condition-canceled-receipt",
					outcome: "0",
					shares: 10,
					notionalUsdc: 5,
					limitPrice: 0.5,
					clientOrderId: "canceled-receipt-client",
					plannerAction: { side: "BUY" },
				},
			],
			cancellations: [],
		});
		const buy = initial.buys[0];
		if (!buy) throw new Error("canceled receipt buy missing");
		await store.markLedgered(buy.id);
		await store.markSubmitting(buy.id);
		await store.markPlacementReceipt(buy.id, {
			order_id: "canceled-receipt-order",
			client_order_id: "canceled-receipt-client",
			status: "partial",
			filled_size_usdc: 1,
			fill_price: 0.5,
			total_shares: 2,
			submitted_at: asOf.toISOString(),
		});
		const cancellation = await store.persistPlan({
			...common,
			triggerReasons: ["timer"],
			cohortCreations: [],
			buys: [],
			cancellations: [
				{
					actionKey: "canceled-receipt-cancel",
					cohortKey: "canceled-receipt-cohort",
					orderId: "canceled-receipt-order",
					reason: "runtime_safety" as const,
					plannerAction: { reason: "runtime_safety" },
				},
			],
		});
		const cancel = cancellation.cancellations[0];
		if (!cancel) throw new Error("canceled receipt cancellation missing");
		const terminalReceipt = {
			order_id: "canceled-receipt-order",
			client_order_id: "canceled-receipt-order", // CLOB getOrder has no separate client ID.
			status: "canceled" as const,
			filled_size_usdc: 2,
			fill_price: 0.5,
			total_shares: 4,
			submitted_at: asOf.toISOString(),
		};

		await db.insert(polyCopyTradeFills).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetCanceledReceipt,
			fillId: "canceled-receipt-ledger",
			marketId: "prediction-market:polymarket:condition-canceled-receipt",
			observedAt: asOf,
			clientOrderId: "canceled-receipt-client",
			orderId: "canceled-receipt-order",
			status: "partial",
			mode: "paper",
			price: "0.5",
			shares: "2",
			attributes: {
				token_id: "1006",
				size_usdc: 5,
				filled_size_usdc: 1,
				realized_fill_source: "paper_order_receipt",
			},
		});
		await expect(
			store.markPlacementReceipt(
				buy.id,
				{ ...terminalReceipt, total_shares: undefined },
				"venue_get_order",
			),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		const [stillReserved] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, buy.id));
		expect(Number(stillReserved?.releasedBudgetUsdc)).toBe(0);
		await store.markPlacementReceipt(
			buy.id,
			terminalReceipt,
			"venue_get_order",
		);
		await store.markCancelConfirmed(cancel.id);
		await store.markPlacementReceipt(
			buy.id,
			terminalReceipt,
			"venue_get_order",
		);
		const [sharedCanceled] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"));
		expect(sharedCanceled?.attributes).toMatchObject({
			filled_size_usdc: 2,
			final_order_observation: {
				order_id: "canceled-receipt-order",
				filled_size_usdc: 2,
			},
		});

		// A refresh may have fetched this partial before cancellation committed.
		// Observe it afterwards through BOTH production entrypoints. The durable
		// terminal row, action and released reservation must remain identical.
		const canceledRows = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, buy.id));
		const delayedPartial = { ...terminalReceipt, status: "partial" as const };
		await store.markPlacementReceipt(buy.id, delayedPartial, "venue_get_order");
		const sharedLedger = createOrderLedger({
			db,
			logger: pino({ enabled: false }),
			resolveExecutionMode: async () => "paper",
		});
		await sharedLedger.markOrderId({
			client_order_id: "canceled-receipt-client",
			receipt: delayedPartial,
			observation: "venue_get_order",
		});
		const [afterDelayed] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"));
		expect(afterDelayed).toEqual(sharedCanceled);
		expect(
			await db
				.select()
				.from(polyPositionGapReservations)
				.where(eq(polyPositionGapReservations.buyActionId, buy.id)),
		).toEqual(canceledRows);
		const [action] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, buy.id));
		const [cancelAction] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, cancel.id));
		const [reservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, buy.id));
		const [cohort] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"));
		expect(action?.status).toBe("canceled");
		expect(Number(action?.filledShares)).toBe(4);
		expect(cancelAction?.status).toBe("canceled");
		expect(reservation).toMatchObject({
			state: "active",
			filledCostUsdc: "2.00000000",
		});
		expect(Number(reservation?.releasedBudgetUsdc)).toBe(3);
		expect(Number(cohort?.acquiredShares)).toBe(4);
		expect(Number(cohort?.remainingShares)).toBe(6);
		expect(Number(cohort?.openOrderShares)).toBe(0);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(2);
		const runtime = await store.loadPlannerState(scope, ["1006"]);
		expect(runtime.cohorts[0]?.acquiredMirrorShares).toBe(4);
		// story.5174: cohort reads are token-bounded; other tokens are not read.
		expect((await store.loadPlannerState(scope, ["1007"])).cohorts).toEqual([]);
		expect((await store.loadPlannerState(scope)).cohorts).toEqual([]);
		expect(runtime.activeBuys.map((entry) => entry.id)).toContain(buy.id);
		for (const observedStatus of ["partial", "open"] as const) {
			// A free cohort slot still cannot prove a canceled order reopened.
			// Use the real store and PostgreSQL, then roll this control back so the
			// following retry/cancellation/redeem sequence retains its own baseline.
			const rollbackPartialControl = new Error(
				`rollback ${observedStatus} control`,
			);
			await expect(
				db.transaction(async (tx) => {
					const controlStore = new PositionGapRuntimeStore(tx as never);
					await expect(
						controlStore.markPlacementReceipt(
							buy.id,
							{
								...terminalReceipt,
								status: observedStatus,
								total_shares: 6,
								filled_size_usdc: 3,
								fill_price: 0.5,
							},
							"venue_get_order",
						),
					).rejects.toThrow("position_gap_order_state_recovery_pending");
					const [reopenedAction] = await tx
						.select()
						.from(polyPositionGapActions)
						.where(eq(polyPositionGapActions.id, buy.id));
					const [reopenedLedger] = await tx
						.select()
						.from(polyCopyTradeFills)
						.where(
							eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"),
						);
					const [reopenedReservation] = await tx
						.select()
						.from(polyPositionGapReservations)
						.where(eq(polyPositionGapReservations.buyActionId, buy.id));
					const [reopenedCohort] = await tx
						.select()
						.from(polyPositionGapCohorts)
						.where(
							eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"),
						);
					expect(reopenedAction?.status).toBe("canceled");
					expect(reopenedLedger?.status).toBe("error");
					expect(Number(reopenedReservation?.releasedBudgetUsdc)).toBe(0);
					expect(Number(reopenedReservation?.filledCostUsdc)).toBe(3);
					expect(
						BigInt(reopenedReservation?.releasedCashGuardAtomic ?? "0"),
					).toBeLessThan(BigInt(reservation?.executorCashGuardAtomic ?? "0"));
					expect(Number(reopenedCohort?.acquiredShares)).toBe(6);
					expect(Number(reopenedCohort?.openOrderShares)).toBe(0);
					expect(Number(reopenedCohort?.remainingShares)).toBe(4);
					expect(
						(await controlStore.activeReservationTotals(scope)).budgetUsdc,
					).toBe(5);
					throw rollbackPartialControl;
				}),
			).rejects.toBe(rollbackPartialControl);
		}
		const retryPlan = await store.persistPlan({
			...common,
			triggerReasons: ["timer"],
			cohortCreations: [],
			cancellations: [],
			buys: [
				{
					actionKey: "canceled-receipt-retry",
					cohortKey: "canceled-receipt-cohort",
					conditionId: "condition-canceled-receipt",
					tokenId: "1006",
					marketId: "prediction-market:polymarket:condition-canceled-receipt",
					outcome: "0",
					shares: 3,
					notionalUsdc: 1.5,
					limitPrice: 0.5,
					clientOrderId: "canceled-receipt-retry-client",
					plannerAction: { side: "BUY" },
				},
			],
		});
		const retry = retryPlan.buys[0];
		if (!retry) throw new Error("intervening BUY missing");
		const [cohortBeforeReplay] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"));
		const [retryReservationBefore] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, retry.id));
		await store.markPlacementReceipt(
			buy.id,
			terminalReceipt,
			"venue_get_order",
		);
		await store.markCancelConfirmed(cancel.id);
		const [cohortAfterReplay] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"));
		expect(cohortAfterReplay).toEqual(cohortBeforeReplay);
		expect(Number(cohortAfterReplay?.remainingShares)).toBe(3);
		expect(Number(cohortAfterReplay?.openOrderShares)).toBe(3);
		// Root refresh corrects an already verified terminal row while the actor
		// is idle. Both correction directions must re-enter native getOrder on
		// the next tick and after restart, without touching the intervening retry.
		for (const terminalStatus of ["canceled", "filled"] as const) {
			const rollback = new Error(`rollback ${terminalStatus} cost corrections`);
			await expect(
				db.transaction(async (tx) => {
					await tx
						.update(polyCopyTradeFills)
						.set({ mode: "live" })
						.where(
							eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"),
						);
					const native = new PositionGapRuntimeStore(tx as never);
					const root = createOrderLedger({
						db: tx as never,
						logger: pino({ enabled: false }),
						resolveExecutionMode: async () => "live",
					});
					const receiptAtCost = (cost: number) => ({
						...terminalReceipt,
						status: terminalStatus,
						filled_size_usdc: cost,
						fill_price: cost / 4,
						attributes: { realizedFillSource: "clob_associated_trades" },
					});
					await native.markPlacementReceipt(
						buy.id,
						receiptAtCost(1.8),
						"venue_get_order",
					);
					for (const cost of [2, 1.8]) {
						await root.markOrderId({
							client_order_id: "canceled-receipt-client",
							receipt: receiptAtCost(cost),
							observation: "venue_get_order",
						});
						for (const reader of [
							native,
							new PositionGapRuntimeStore(tx as never),
						]) {
							expect(
								(await reader.loadPlannerState(scope)).activeBuys.map(
									(row) => row.id,
								),
							).toContain(buy.id);
							await expect(
								reader.reconcileLedgerTerminals(scope),
							).rejects.toThrow("position_gap_order_state_recovery_pending");
						}
						// Eight older unverified terminal rows fill the repair batch.
						// They have matching execution and no recovery flag; only the
						// unselected corrected original can trip the account fence.
						const boundedRollback = new Error("rollback full repair batch");
						await expect(
							tx.transaction(async (batchTx) => {
								const [original] = await batchTx
									.select()
									.from(polyPositionGapActions)
									.where(eq(polyPositionGapActions.id, buy.id));
								const [ledger] = await batchTx
									.select()
									.from(polyCopyTradeFills)
									.where(
										eq(
											polyCopyTradeFills.clientOrderId,
											"canceled-receipt-client",
										),
									);
								if (!original || !ledger)
									throw new Error("batch fixture missing original");
								for (let index = 0; index < 8; index++) {
									const identity = randomUUID();
									await batchTx.insert(polyPositionGapActions).values({
										...original,
										id: identity,
										actionKey: identity,
										clientOrderId: identity,
										orderId: identity,
										plannerAction: {
											...original.plannerAction,
											fill_accounting_last_attempt_at: null,
										},
									});
									await batchTx.insert(polyCopyTradeFills).values({
										...ledger,
										fillId: identity,
										clientOrderId: identity,
										orderId: identity,
										attributes: {
											filled_size_usdc: Number(original.filledUsdc),
										},
									});
								}
								const bounded = new PositionGapRuntimeStore(batchTx as never);
								const selected = (
									await bounded.loadPlannerState(scope)
								).activeBuys.filter((row) =>
									["canceled", "filled"].includes(row.status),
								);
								expect(selected).toHaveLength(8);
								expect(selected.map((row) => row.id)).not.toContain(buy.id);
								await expect(
									bounded.reconcileLedgerTerminals(scope),
								).rejects.toThrow("position_gap_order_state_recovery_pending");
								throw boundedRollback;
							}),
						).rejects.toBe(boundedRollback);
						// The account fence also sees a discrepancy outside this target's
						// bounded repair window. An unavailable read cannot release it.
						const otherScope = { ...scope, targetId: randomUUID() };
						expect(
							(await native.loadPlannerState(otherScope)).activeBuys,
						).toEqual([]);
						await expect(
							native.reconcileLedgerTerminals(otherScope),
						).rejects.toThrow("position_gap_order_state_recovery_pending");
						await native.markFillAccountingPending(
							buy.id,
							"native getOrder unavailable",
						);
						await expect(
							native.reconcileLedgerTerminals(scope),
						).rejects.toThrow("position_gap_order_state_recovery_pending");
						await native.markPlacementReceipt(
							buy.id,
							receiptAtCost(cost),
							"venue_get_order",
						);
						await expect(native.reconcileLedgerTerminals(scope)).resolves.toBe(
							0,
						);
						expect(
							(await native.loadPlannerState(scope)).activeBuys.map(
								(row) => row.id,
							),
						).not.toContain(buy.id);
						const [saved] = await tx
							.select()
							.from(polyPositionGapActions)
							.where(eq(polyPositionGapActions.id, buy.id));
						const [reserved] = await tx
							.select()
							.from(polyPositionGapReservations)
							.where(eq(polyPositionGapReservations.buyActionId, buy.id));
						expect(Number(saved?.filledShares)).toBe(4);
						expect(Number(saved?.filledUsdc)).toBe(cost);
						expect(Number(reserved?.filledCostUsdc)).toBe(cost);
						expect(Number(reserved?.releasedBudgetUsdc)).toBe(5 - cost);
						expect(
							(await native.activeReservationTotals(scope)).budgetUsdc,
						).toBeCloseTo(cost + 1.5);
						// A replay cannot release twice, move cohort entitlement, or touch retry.
						await native.markPlacementReceipt(
							buy.id,
							receiptAtCost(cost),
							"venue_get_order",
						);
						expect(
							(
								await tx
									.select()
									.from(polyPositionGapReservations)
									.where(eq(polyPositionGapReservations.buyActionId, buy.id))
							)[0],
						).toMatchObject({
							filledCostUsdc: reserved?.filledCostUsdc,
							releasedBudgetUsdc: reserved?.releasedBudgetUsdc,
							releasedCashGuardAtomic: reserved?.releasedCashGuardAtomic,
							state: reserved?.state,
						});
						expect(
							(
								await tx
									.select()
									.from(polyPositionGapReservations)
									.where(eq(polyPositionGapReservations.buyActionId, retry.id))
							)[0],
						).toEqual(retryReservationBefore);
						const [projected] = await tx
							.select()
							.from(polyPositionGapCohorts)
							.where(
								eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"),
							);
						expect(Number(projected?.acquiredShares)).toBe(4);
						expect(Number(projected?.openOrderShares)).toBe(3);
						expect(Number(projected?.remainingShares)).toBe(3);
					}
					// Native receipts retain more share precision than the root column,
					// and JSON cost retains more than the action's numeric scale. Equal
					// stored execution must not become a permanent recovery loop.
					for (const [shares, persisted] of [
						[4.000000004, "4.00000000"],
						[4.000000006, "4.00000001"],
					] as const) {
						const preciseAtCost = (cost: number) => ({
							...receiptAtCost(cost),
							total_shares: shares,
							fill_price: cost / shares,
						});
						await native.markPlacementReceipt(
							buy.id,
							preciseAtCost(2.25),
							"venue_get_order",
						);
						// These reads cross actual PG numeric(20,8) and numeric(30,12).
						const readExecution = async () => ({
							ledger: (
								await tx
									.select()
									.from(polyCopyTradeFills)
									.where(
										eq(
											polyCopyTradeFills.clientOrderId,
											"canceled-receipt-client",
										),
									)
							)[0],
							action: (
								await tx
									.select()
									.from(polyPositionGapActions)
									.where(eq(polyPositionGapActions.id, buy.id))
							)[0],
							reservation: (
								await tx
									.select()
									.from(polyPositionGapReservations)
									.where(eq(polyPositionGapReservations.buyActionId, buy.id))
							)[0],
						});
						const initial = await readExecution();
						expect(initial.ledger?.shares).toBe(persisted);
						expect(Number(initial.action?.filledShares)).toBe(shares);
						let previousCost = 2.25;
						for (const cost of [1.800000004, 1.800000006, 1.7, 1.9, 1.9]) {
							await root.markOrderId({
								client_order_id: "canceled-receipt-client",
								receipt: preciseAtCost(cost),
								observation: "venue_get_order",
							});
							if (cost !== previousCost) {
								expect(
									(await native.loadPlannerState(scope)).activeBuys.map(
										(row) => row.id,
									),
								).toContain(buy.id);
								await expect(
									native.reconcileLedgerTerminals(scope),
								).rejects.toThrow("position_gap_order_state_recovery_pending");
							}
							previousCost = cost;
							await native.markPlacementReceipt(
								buy.id,
								preciseAtCost(cost),
								"venue_get_order",
							);
							await expect(
								new PositionGapRuntimeStore(
									tx as never,
								).reconcileLedgerTerminals(scope),
							).resolves.toBe(0);
							// Exercise scale-8/scale-12 equality through terminal release.
							// Isolate each proof so later cost corrections retain the same reservation.
							const releaseRollback = new Error("precision release rollback");
							await expect(
								tx.transaction(async (settlementTx) => {
									const settled = new PositionGapRuntimeStore(
										settlementTx as never,
									);
									const ledgerKey = eq(
										polyCopyTradeFills.clientOrderId,
										"canceled-receipt-client",
									);
									const actionKey = eq(polyPositionGapActions.id, buy.id);
									for (const lifecycle of ["redeemed", "loser"] as const) {
										const lifecycleRollback = new Error("lifecycle rollback");
										await expect(
											settlementTx.transaction(async (proofTx) => {
												const proof = new PositionGapRuntimeStore(
													proofTx as never,
												);
												// A closed label alone does not prove returned cash.
												await proofTx
													.update(polyCopyTradeFills)
													.set({ positionLifecycle: "closed" })
													.where(ledgerKey);
												expect(await proof.releaseTerminalExposure(scope)).toBe(
													0,
												);
												await proofTx
													.update(polyCopyTradeFills)
													.set({ positionLifecycle: lifecycle })
													.where(ledgerKey);
												const [before] = await proofTx
													.select()
													.from(polyPositionGapActions)
													.where(actionKey);
												if (!before)
													throw new Error("missing precision action");
												// Exact order identity and coverage remain mandatory.
												await proofTx
													.update(polyPositionGapActions)
													.set({ orderId: "unrelated-order" })
													.where(actionKey);
												expect(await proof.releaseTerminalExposure(scope)).toBe(
													0,
												);
												await proofTx
													.update(polyPositionGapActions)
													.set({
														orderId: before.orderId,
														filledShares: String(shares + 0.00000002),
													})
													.where(actionKey);
												expect(await proof.releaseTerminalExposure(scope)).toBe(
													0,
												);
												await proofTx
													.update(polyPositionGapActions)
													.set({
														filledShares: before.filledShares,
														filledUsdc: String(cost + 0.00000002),
													})
													.where(actionKey);
												expect(await proof.releaseTerminalExposure(scope)).toBe(
													0,
												);
												await proofTx
													.update(polyPositionGapActions)
													.set({
														filledUsdc: before.filledUsdc,
														plannerAction: {
															...before.plannerAction,
															order_state_recovery_pending: true,
														},
													})
													.where(actionKey);
												expect(await proof.releaseTerminalExposure(scope)).toBe(
													0,
												);
												await proofTx
													.update(polyPositionGapActions)
													.set({ plannerAction: before.plannerAction })
													.where(actionKey);
												expect(await proof.releaseTerminalExposure(scope)).toBe(
													1,
												);
												expect(await proof.releaseTerminalExposure(scope)).toBe(
													0,
												);
												const [released] = await proofTx
													.select()
													.from(polyPositionGapReservations)
													.where(
														eq(polyPositionGapReservations.buyActionId, buy.id),
													);
												expect(released?.state).toBe("released");
												await proof.markPlacementReceipt(
													buy.id,
													preciseAtCost(cost),
													"venue_get_order",
												);
												expect(await proof.releaseTerminalExposure(scope)).toBe(
													0,
												);
												const [replayed] = await proofTx
													.select()
													.from(polyPositionGapReservations)
													.where(
														eq(polyPositionGapReservations.buyActionId, buy.id),
													);
												expect(replayed?.state).toBe("released");
												expect(replayed?.releasedBudgetUsdc).toBe(
													released?.releasedBudgetUsdc,
												);
												expect(replayed?.releasedCashGuardAtomic).toBe(
													released?.releasedCashGuardAtomic,
												);
												expect(Number(released?.releasedBudgetUsdc)).toBe(5);
												expect(
													(
														await proofTx
															.select()
															.from(polyPositionGapReservations)
															.where(
																eq(
																	polyPositionGapReservations.buyActionId,
																	retry.id,
																),
															)
													)[0],
												).toEqual(retryReservationBefore);
												throw lifecycleRollback;
											}),
										).rejects.toBe(lifecycleRollback);
									}
									expect(await settled.releaseTerminalExposure(scope)).toBe(0);
									throw releaseRollback;
								}),
							).rejects.toBe(releaseRollback);
							const saved = await readExecution();
							expect(saved.ledger?.shares).toBe(persisted);
							expect(Number(saved.action?.filledShares)).toBe(shares);
							expect(Number(saved.action?.filledUsdc)).toBeCloseTo(cost, 8);
							expect(Number(saved.reservation?.filledCostUsdc)).toBeCloseTo(
								cost,
								8,
							);
							expect(Number(saved.reservation?.releasedBudgetUsdc)).toBeCloseTo(
								5 - cost,
								8,
							);
						}
						const accepted = await readExecution();
						for (const invalid of [
							{
								total_shares: Number(persisted) - 0.00000001,
								filled_size_usdc: 2,
							},
							{
								total_shares: Number(persisted) + 0.00000001,
								filled_size_usdc: 1.8,
							},
							{ total_shares: 0, filled_size_usdc: 0 },
							{ total_shares: undefined, filled_size_usdc: 1.9 },
						]) {
							await expect(
								native.markPlacementReceipt(
									buy.id,
									{
										...preciseAtCost(invalid.filled_size_usdc),
										...invalid,
										fill_price: invalid.total_shares
											? invalid.filled_size_usdc / invalid.total_shares
											: undefined,
									},
									"venue_get_order",
								),
							).rejects.toThrow("ledger_final_accounting_unconfirmed");
							expect(await readExecution()).toEqual(accepted);
						}
						expect(
							(await native.loadPlannerState(scope)).activeBuys.map(
								(row) => row.id,
							),
						).not.toContain(buy.id);
						expect(
							(
								await tx
									.select()
									.from(polyPositionGapReservations)
									.where(eq(polyPositionGapReservations.buyActionId, retry.id))
							)[0],
						).toEqual(retryReservationBefore);
					}
					// Missing accepted cost is unknown, even with authoritative source.
					await tx
						.update(polyCopyTradeFills)
						.set({
							attributes: sql`${polyCopyTradeFills.attributes} - 'filled_size_usdc'`,
						})
						.where(
							eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"),
						);
					expect(
						(await native.loadPlannerState(scope)).activeBuys.map(
							(row) => row.id,
						),
					).toContain(buy.id);
					await expect(native.reconcileLedgerTerminals(scope)).rejects.toThrow(
						"position_gap_order_state_recovery_pending",
					);
					throw rollback;
				}),
			).rejects.toBe(rollback);
		}
		await db
			.update(polyCopyTradeFills)
			.set({
				status: "canceled",
				price: "0.45",
				shares: "4",
				attributes: {
					position_gap_version: "3",
					token_id: "1006",
					side: "BUY",
					size_usdc: 5,
					limit_price: 0.5,
					condition_id: "condition-canceled-receipt",
				},
			})
			.where(eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"));
		const evidence = {
			status: "verified" as const,
			source: "data_api_activity_position" as const,
			wallet: "0x8ca45685c5827f7acfdd890214180c4ea9d0bf58" as const,
			shares: 4,
			filledUsdc: 1.8,
			grossCashUsdc: 1.81,
			fillPrice: 0.45,
			feesUsdc: 0.01,
			transactionHashes: [`0x${"3".repeat(64)}`],
			evidenceStart: "2026-10-07T23:59:55.000Z",
			evidenceEnd: "2026-10-08T00:00:30.000Z",
		};
		expect(
			await store.applyDataApiFillAccounting(scope, buy.id, evidence),
		).toMatchObject({ to: "verified" });
		expect(
			await store.applyDataApiFillAccounting(scope, buy.id, evidence),
		).toMatchObject({ from: "verified", to: "verified" });
		const [verifiedReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, buy.id));
		expect(verifiedReservation?.state).toBe("active");
		expect(Number(verifiedReservation?.releasedBudgetUsdc)).toBe(3.19);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBeCloseTo(
			3.31,
		);
		await store.markPlacementReceipt(
			buy.id,
			{
				...terminalReceipt,
				total_shares: 5,
				filled_size_usdc: 2.25,
				fill_price: 0.45,
			},
			"venue_get_order",
		);
		const [lateCohort] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"));
		expect(Number(lateCohort?.acquiredShares)).toBe(5);
		expect(Number(lateCohort?.openOrderShares)).toBe(3);
		expect(Number(lateCohort?.remainingShares)).toBe(2);
		expect(lateCohort?.status).toBe(cohortBeforeReplay?.status);
		const [lateReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, buy.id));
		expect(Number(lateReservation?.releasedBudgetUsdc)).toBe(2.75);
		// Correct the same shares' cost, without moving cohort entitlement again.
		await store.markPlacementReceipt(
			buy.id,
			{
				...terminalReceipt,
				total_shares: 5,
				filled_size_usdc: 2.5,
				fill_price: 0.5,
			},
			"venue_get_order",
		);
		const [correctedCohort] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"));
		expect(correctedCohort).toEqual(lateCohort);
		const [retryReservationAfter] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, retry.id));
		expect(retryReservationAfter).toEqual(retryReservationBefore);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(4);

		await store.markPlacementReceipt(
			buy.id,
			{
				...terminalReceipt,
				total_shares: 5,
				filled_size_usdc: 2.25,
				fill_price: 0.45,
			},
			"venue_get_order",
		);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(3.75);
		for (const invalid of [
			{ total_shares: 4, filled_size_usdc: 2, fill_price: 0.5 },
			{ total_shares: 6, filled_size_usdc: 2.1, fill_price: 0.35 },
			{ total_shares: 5, filled_size_usdc: 2.5, fill_price: 0.45 },
			{ total_shares: undefined, filled_size_usdc: 2.5 },
			{ attributes: { realizedFillSource: "unknown" } },
		]) {
			await expect(
				store.markPlacementReceipt(
					buy.id,
					{ ...terminalReceipt, ...invalid },
					"venue_get_order",
				),
			).rejects.toThrow("ledger_final_accounting_unconfirmed");
			expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(
				3.75,
			);
		}
		for (const observedStatus of ["partial", "open"] as const) {
			const contradictory = {
				...terminalReceipt,
				status: observedStatus,
				total_shares: 6,
				filled_size_usdc: 2.7,
				fill_price: 0.45,
			};
			await expect(
				store.markPlacementReceipt(buy.id, contradictory, "venue_get_order"),
			).rejects.toThrow("position_gap_order_state_recovery_pending");
			const restarted = new PositionGapRuntimeStore(db);
			const [savedLedger] = await db
				.select()
				.from(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"));
			const [savedAction] = await db
				.select()
				.from(polyPositionGapActions)
				.where(eq(polyPositionGapActions.id, buy.id));
			expect(savedLedger?.status).toBe("error");
			expect(Number(savedLedger?.shares)).toBe(6);
			expect(savedLedger?.attributes?.filled_size_usdc).toBe(2.7);
			expect(savedLedger?.attributes?.order_state_recovery_pending).toBe(true);
			expect(await restarted.loadAccountBuyExposure(scope)).toContainEqual(
				expect.objectContaining({
					clientOrderId: "canceled-receipt-client",
					remainingShares: 4,
				}),
			);
			expect(savedAction?.status).toBe("canceled");
			expect(Number(savedAction?.filledShares)).toBe(6);
			expect(Number(savedAction?.filledUsdc)).toBe(2.7);
			expect(savedAction?.plannerAction.order_state_recovery_pending).toBe(
				true,
			);
			expect((await restarted.activeReservationTotals(scope)).budgetUsdc).toBe(
				6.5,
			);
			await expect(restarted.reconcileLedgerTerminals(scope)).rejects.toThrow(
				"position_gap_order_state_recovery_pending",
			);
			// Verified CLOB fill source must not hide order-state recovery on restart.
			expect(
				(await restarted.loadPlannerState(scope)).activeBuys.map(
					(row) => row.id,
				),
			).toContain(buy.id);
			const [uncertainCohort] = await db
				.select()
				.from(polyPositionGapCohorts)
				.where(eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"));
			expect(Number(uncertainCohort?.acquiredShares)).toBe(6);
			expect(Number(uncertainCohort?.openOrderShares)).toBe(3);
			expect(Number(uncertainCohort?.remainingShares)).toBe(1);
			const [uncertainReservation] = await db
				.select()
				.from(polyPositionGapReservations)
				.where(eq(polyPositionGapReservations.buyActionId, buy.id));
			expect(Number(uncertainReservation?.filledCostUsdc)).toBe(2.7);
			expect(Number(uncertainReservation?.releasedBudgetUsdc)).toBe(0);
			expect(
				BigInt(uncertainReservation?.releasedCashGuardAtomic ?? "0"),
			).toBeLessThan(
				BigInt(uncertainReservation?.executorCashGuardAtomic ?? "0"),
			);
			// A failed next read or a Data API cost repair cannot resolve order state.
			await restarted.markFillAccountingPending(
				buy.id,
				"native getOrder unavailable",
			);
			await expect(
				restarted.applyDataApiFillAccounting(scope, buy.id, {
					...evidence,
					shares: 6,
					filledUsdc: 2.7,
				}),
			).rejects.toThrow("position_gap_order_state_recovery_pending");
			await expect(restarted.reconcileLedgerTerminals(scope)).rejects.toThrow(
				"position_gap_order_state_recovery_pending",
			);
			await expect(
				restarted.markPlacementReceipt(
					buy.id,
					contradictory,
					"venue_get_order",
				),
			).rejects.toThrow("position_gap_order_state_recovery_pending");
			expect((await restarted.activeReservationTotals(scope)).budgetUsdc).toBe(
				6.5,
			);
			if (observedStatus === "open") {
				const rootOnlyRollback = new Error(
					"rollback root-only recovery control",
				);
				await expect(
					db.transaction(async (tx) => {
						await tx
							.update(polyPositionGapActions)
							.set({
								plannerAction: sql`${polyPositionGapActions.plannerAction} - 'order_state_recovery_pending'`,
							})
							.where(eq(polyPositionGapActions.id, buy.id));
						const rootOnly = new PositionGapRuntimeStore(tx as never);
						expect(
							(await rootOnly.loadPlannerState(scope)).activeBuys.map(
								(row) => row.id,
							),
						).toContain(buy.id);
						await expect(
							rootOnly.reconcileLedgerTerminals(scope),
						).rejects.toThrow("position_gap_order_state_recovery_pending");
						throw rootOnlyRollback;
					}),
				).rejects.toBe(rootOnlyRollback);
				// Prove the alternative FILLED recovery, then restore the durable pending baseline.
				const rollback = new Error("rollback filled resolution control");
				await expect(
					db.transaction(async (tx) => {
						const control = new PositionGapRuntimeStore(tx as never);
						await control.markPlacementReceipt(
							buy.id,
							{ ...contradictory, status: "filled" },
							"venue_get_order",
						);
						await control.reconcileLedgerTerminals(scope);
						expect(
							(await control.activeReservationTotals(scope)).budgetUsdc,
						).toBe(4.2);
						const [resolved] = await tx
							.select()
							.from(polyPositionGapActions)
							.where(eq(polyPositionGapActions.id, buy.id));
						expect(resolved?.status).toBe("filled");
						throw rollback;
					}),
				).rejects.toBe(rollback);
			}
			await restarted.markPlacementReceipt(
				buy.id,
				{ ...contradictory, status: "canceled" },
				"venue_get_order",
			);
			await restarted.markPlacementReceipt(
				buy.id,
				{ ...contradictory, status: "canceled" },
				"venue_get_order",
			);
			await restarted.reconcileLedgerTerminals(scope);
			expect((await restarted.activeReservationTotals(scope)).budgetUsdc).toBe(
				4.2,
			);
			const [retryAfterRecovery] = await db
				.select()
				.from(polyPositionGapReservations)
				.where(eq(polyPositionGapReservations.buyActionId, retry.id));
			expect(retryAfterRecovery).toEqual(retryReservationBefore);
			const [retryAction] = await db
				.select()
				.from(polyPositionGapActions)
				.where(eq(polyPositionGapActions.id, retry.id));
			expect(retryAction?.status).toBe("reserved");
		}
		// The same historical canceled action receives a late complete fill.
		const lateFill = {
			...terminalReceipt,
			status: "filled" as const,
			total_shares: 10,
			filled_size_usdc: 5,
			fill_price: 0.5,
		};
		await store.markPlacementReceipt(buy.id, lateFill, "venue_get_order");
		await store.markPlacementReceipt(buy.id, lateFill, "venue_get_order");
		const [recoveredAction] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, buy.id));
		const [recoveredLedger] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"));
		expect(recoveredAction).toMatchObject({
			status: "filled",
			filledShares: "10.000000000000",
			filledUsdc: "5.00000000",
		});
		expect(recoveredLedger?.status).toBe("filled");
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(6.5);
		const [fullCohort] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"));
		expect(Number(fullCohort?.acquiredShares)).toBe(10);
		expect(Number(fullCohort?.remainingShares)).toBe(0);
		expect(Number(fullCohort?.openOrderShares)).toBe(3);
		await store.markPlacementReceipt(
			buy.id,
			{ ...lateFill, status: "canceled" },
			"venue_get_order",
		);
		const [stillFilled] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, buy.id));
		expect(stillFilled?.status).toBe("filled");
		await db
			.update(polyCopyTradeFills)
			.set({ positionLifecycle: "winner" })
			.where(eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"));
		expect(await store.releaseTerminalExposure(scope)).toBe(0);
		const [retryBeforeRedeem] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, retry.id));
		expect(retryBeforeRedeem).toEqual(retryReservationBefore);

		await db
			.update(polyCopyTradeFills)
			.set({ positionLifecycle: "redeemed" })
			.where(eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"));
		expect(await store.releaseTerminalExposure(scope)).toBe(1);
		await store.markPlacementReceipt(buy.id, lateFill, "venue_get_order");
		expect(await store.releaseTerminalExposure(scope)).toBe(0);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(1.5);
		// A root cost correction after redemption repairs accounting without
		// resurrecting settled capacity or releasing the retry reservation.
		const settledCostRollback = new Error("rollback settled cost correction");
		await expect(
			db.transaction(async (tx) => {
				const native = new PositionGapRuntimeStore(tx as never);
				const root = createOrderLedger({
					db: tx as never,
					logger: pino({ enabled: false }),
					resolveExecutionMode: async () => "live",
				});
				const corrected = {
					...lateFill,
					filled_size_usdc: 3,
					fill_price: 3 / (lateFill.total_shares ?? 1),
				};
				await root.markOrderId({
					client_order_id: "canceled-receipt-client",
					receipt: corrected,
					observation: "venue_get_order",
				});
				expect(
					(await native.loadPlannerState(scope)).activeBuys.map(
						(row) => row.id,
					),
				).toContain(buy.id);
				await expect(native.reconcileLedgerTerminals(scope)).rejects.toThrow(
					"position_gap_order_state_recovery_pending",
				);
				await native.markPlacementReceipt(buy.id, corrected, "venue_get_order");
				await expect(native.reconcileLedgerTerminals(scope)).resolves.toBe(0);
				expect((await native.activeReservationTotals(scope)).budgetUsdc).toBe(
					1.5,
				);
				expect(await native.releaseTerminalExposure(scope)).toBe(0);
				const [settled] = await tx
					.select()
					.from(polyPositionGapReservations)
					.where(eq(polyPositionGapReservations.buyActionId, buy.id));
				expect(settled).toMatchObject({
					state: "released",
					releaseReason: "winner_redeemed",
					releasedBudgetUsdc: "5.00000000",
					filledCostUsdc: "3.00000000",
				});
				expect(
					(
						await tx
							.select()
							.from(polyPositionGapReservations)
							.where(eq(polyPositionGapReservations.buyActionId, retry.id))
					)[0],
				).toEqual(retryReservationBefore);
				throw settledCostRollback;
			}),
		).rejects.toBe(settledCostRollback);
		const settledContradictionRollback = new Error(
			"rollback settled order recovery control",
		);
		await expect(
			db.transaction(async (tx) => {
				const control = new PositionGapRuntimeStore(tx as never);
				await control.markPlacementReceipt(
					buy.id,
					{ ...lateFill, status: "canceled" },
					"venue_get_order",
				);
				// This branch needs a proven canceled original; filled status cannot downgrade.
				await tx
					.update(polyPositionGapActions)
					.set({ status: "canceled" })
					.where(eq(polyPositionGapActions.id, buy.id));
				await tx
					.update(polyCopyTradeFills)
					.set({ status: "canceled" })
					.where(
						eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"),
					);
				await expect(
					control.markPlacementReceipt(
						buy.id,
						{ ...lateFill, status: "open" },
						"venue_get_order",
					),
				).rejects.toThrow("position_gap_order_state_recovery_pending");
				expect((await control.activeReservationTotals(scope)).budgetUsdc).toBe(
					6.5,
				);
				expect(await control.releaseTerminalExposure(scope)).toBe(0);
				const [held] = await tx
					.select()
					.from(polyCopyTradeFills)
					.where(
						eq(polyCopyTradeFills.clientOrderId, "canceled-receipt-client"),
					);
				expect(held?.positionLifecycle).toBe("redeemed");
				await control.markPlacementReceipt(
					buy.id,
					{ ...lateFill, status: "canceled" },
					"venue_get_order",
				);
				expect((await control.activeReservationTotals(scope)).budgetUsdc).toBe(
					1.5,
				);
				expect(await control.releaseTerminalExposure(scope)).toBe(0);
				throw settledContradictionRollback;
			}),
		).rejects.toBe(settledContradictionRollback);
		const [cohortWithUnresolvedRetry] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "canceled-receipt-cohort"));
		expect(cohortWithUnresolvedRetry?.status).toBe(cohortBeforeReplay?.status);
		expect(Number(cohortWithUnresolvedRetry?.openOrderShares)).toBe(3);
		await store.markKnownRejected(retry.id, "pre-dispatch test cleanup");
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(0);
		const [releasedReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, buy.id));
		expect(releasedReservation).toMatchObject({
			state: "released",
			releaseReason: "winner_redeemed",
		});
		expect(Number(releasedReservation?.releasedBudgetUsdc)).toBe(5);
	});

	it("backfills late activation once across timer replay, restart, and resolved tombstones", async () => {
		const db = getSeedDb();
		const scope = {
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetActivationBackfill,
		};
		const store = new PositionGapRuntimeStore(db);
		const firstPosition = {
			conditionId: "condition-activation-first",
			tokenId: "1008",
			marketId: "prediction-market:polymarket:condition-activation-first",
			outcome: "0",
			netShares: 100,
			activationPriceCap: 0.4,
		};
		const latePosition = {
			conditionId: "condition-activation-late",
			tokenId: "1009",
			marketId: "prediction-market:polymarket:condition-activation-late",
			outcome: "1",
			netShares: 50,
			activationPriceCap: 0.3,
		};
		const activationTokens = [firstPosition.tokenId, latePosition.tokenId];
		const projection = (
			existing: Awaited<ReturnType<typeof store.loadCohorts>>,
			positions: readonly (typeof firstPosition)[],
			snapshot: number,
		) =>
			projectPositionGapCohorts({
				existing,
				netTargetPositions: positions,
				activity: [],
				snapshotId: `activation-snapshot-${snapshot}`,
				snapshotHash: `activation-hash-${snapshot}`,
				configRevision: "activation-revision",
				previousBudgetUsdc: null,
				budgetUsdc: 40,
				allocationDenominatorUsdc: 400,
				scale: 0.1,
				activation: true,
				nowMs: asOf.getTime() + snapshot * 1_000,
			});
		const persist = async (
			snapshot: number,
			cohortCreations: ReturnType<typeof projection>["creations"],
			buys: Parameters<typeof store.persistPlan>[0]["buys"] = [],
		) =>
			store.persistPlan({
				scope,
				triggerReasons: snapshot === 1 ? ["activation"] : ["timer"],
				snapshot: {
					id: `activation-snapshot-${snapshot}`,
					hash: `activation-hash-${snapshot}`,
					asOf: new Date(asOf.getTime() + snapshot * 1_000),
					expiresAt: future,
					value: { version: 1, complete: true },
				},
				plannerVersion: "position-gap-v3/book-plan-v1",
				budgetUsdc: 40,
				eligibleNetNavUsdc: 400,
				scale: 0.1,
				walletCashUsdc: 50,
				plan: { version: 1, status: "ready", intents: [] },
				cohortCreations,
				cohortReductions: [],
				buys,
				cancellations: [],
			});

		const initial = projection([], [firstPosition], 1);
		expect(initial.creations).toHaveLength(1);
		await persist(1, initial.creations);
		const [firstBefore] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(
				eq(
					polyPositionGapCohorts.cohortKey,
					initial.creations[0]?.cohortKey ?? "",
				),
			);

		const late = projection(
			await store.loadCohorts(scope, activationTokens),
			[firstPosition, latePosition],
			2,
		);
		expect(late.creations).toHaveLength(1);
		expect(late.creations[0]).toMatchObject({
			conditionId: latePosition.conditionId,
			tokenId: latePosition.tokenId,
			sourceKind: "activation",
			benchmarkTargetVwap: latePosition.activationPriceCap,
		});
		const lateCreation = late.creations[0];
		if (!lateCreation) throw new Error("late activation creation missing");
		const actionKey = "late-activation-buy";
		const clientOrderId = `pg-${randomUUID()}`;
		await persist(2, late.creations, [
			{
				actionKey,
				cohortKey: lateCreation.cohortKey,
				conditionId: lateCreation.conditionId,
				tokenId: lateCreation.tokenId,
				marketId: lateCreation.marketId,
				outcome: lateCreation.outcome,
				shares: lateCreation.allowedMirrorShares,
				notionalUsdc:
					lateCreation.allowedMirrorShares * lateCreation.benchmarkTargetVwap,
				limitPrice: lateCreation.benchmarkTargetVwap,
				clientOrderId,
				plannerAction: {
					side: "BUY",
					cohortId: lateCreation.cohortKey,
					targetVwap: lateCreation.benchmarkTargetVwap,
				},
			},
		]);

		const timerReplay = projection(
			await store.loadCohorts(scope, activationTokens),
			[firstPosition, latePosition],
			3,
		);
		expect(timerReplay.creations).toEqual([]);
		await persist(3, timerReplay.creations);

		const restartedStore = new PositionGapRuntimeStore(db);
		const restartReplay = projection(
			await restartedStore.loadCohorts(scope, activationTokens),
			[firstPosition, latePosition],
			4,
		);
		expect(restartReplay.creations).toEqual([]);

		await db
			.update(polyPositionGapCohorts)
			.set({ status: "resolved" })
			.where(eq(polyPositionGapCohorts.cohortKey, lateCreation.cohortKey));
		const afterResolve = await new PositionGapRuntimeStore(db).loadCohorts(
			scope,
			activationTokens,
		);
		// story.5174: only the requested tokens are read.
		const firstTokenOnly = await new PositionGapRuntimeStore(db).loadCohorts(
			scope,
			[firstPosition.tokenId],
		);
		expect(firstTokenOnly.length).toBeGreaterThan(0);
		expect(
			firstTokenOnly.every((row) => row.tokenId === firstPosition.tokenId),
		).toBe(true);
		expect(
			await new PositionGapRuntimeStore(db).loadCohorts(scope, []),
		).toEqual([]);
		// bug.5051: resolved rows are still loaded (they feed allowance sums,
		// held-share attribution and creation dedupe); only the jsonb is skipped.
		expect(afterResolve.map((row) => row.cohortKey)).toContain(
			lateCreation.cohortKey,
		);
		const resolvedReplay = projection(
			afterResolve,
			[firstPosition, latePosition],
			5,
		);
		expect(resolvedReplay.creations).toEqual([]);

		const [firstAfter] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.id, firstBefore?.id ?? "missing"));
		expect(firstAfter).toEqual(firstBefore);
		const actions = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.targetId, targetActivationBackfill));
		expect(actions).toHaveLength(1);
		expect(actions[0]?.kind).toBe("buy");
		expect(Number(actions[0]?.limitPrice)).toBeLessThanOrEqual(
			lateCreation.benchmarkTargetVwap,
		);
		const intent = buildPositionGapBuyIntent({
			marketId: actions[0]?.marketId ?? "missing",
			outcome: actions[0]?.outcome ?? "missing",
			notionalUsdc: Number(actions[0]?.notionalUsdc),
			limitPrice: Number(actions[0]?.limitPrice),
			clientOrderId: actions[0]?.clientOrderId ?? "missing",
			tokenId: actions[0]?.tokenId ?? "missing",
			conditionId: actions[0]?.conditionId ?? "missing",
			cohortKey: actions[0]?.cohortKey ?? "missing",
			targetWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
			lineage: algorithmLineage,
		});
		expect(intent).toMatchObject({
			side: "BUY",
			attributes: { placement: "limit", orderType: "GTC" },
		});
	});

	it("atomically reduces and reserves planner shares across NUMERIC(30,12) rounding", async () => {
		const store = new PositionGapRuntimeStore(getSeedDb());
		const cohortKey = "quantized-cohort";
		const originalShares = 2.0000000000004;
		const reducedShares = 1.0000000000004;
		const persisted = await store.persistPlan({
			scope: {
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetQuantized,
			},
			triggerReasons: ["activation"],
			snapshot: {
				id: "snapshot-quantized",
				hash: "hash-quantized",
				asOf,
				expiresAt: new Date(asOf.getTime() + 600_000),
				value: { version: 1, complete: true },
			},
			plannerVersion: "test",
			budgetUsdc: 10,
			eligibleNetNavUsdc: 100,
			scale: 0.1,
			walletCashUsdc: 10,
			plan: { version: 1, status: "ready" },
			cohortCreations: [
				{
					cohortKey,
					sourceKind: "activation",
					sourceEventId: null,
					sourceConfigRevision: "rev-quantized",
					conditionId: "condition-quantized",
					tokenId: "1010",
					marketId: "prediction-market:polymarket:condition-quantized",
					outcome: "0",
					targetDeltaShares: originalShares,
					scaleAtCreation: 1,
					allowedMirrorShares: originalShares,
					benchmarkTargetVwap: 0.5,
					remainingShares: originalShares,
					createdAtMs: asOf.getTime(),
					provenance: { created_at_ms: asOf.getTime() },
				},
			],
			cohortReductions: [
				{
					cohortId: cohortKey,
					cohortKey,
					previousAllowedMirrorShares: originalShares,
					allowedMirrorShares: reducedShares,
					remainingShares: reducedShares,
					status: "reduced",
				},
			],
			buys: [
				{
					actionKey: "quantized-buy",
					cohortKey,
					conditionId: "condition-quantized",
					tokenId: "1010",
					marketId: "prediction-market:polymarket:condition-quantized",
					outcome: "0",
					shares: reducedShares,
					notionalUsdc: reducedShares * 0.5,
					limitPrice: 0.5,
					clientOrderId: "quantized-client",
					plannerAction: { side: "BUY" },
				},
			],
			cancellations: [],
		});

		expect(persisted.buys).toHaveLength(1);
		const [cohort] = await getSeedDb()
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, cohortKey));
		expect(Number(cohort?.allowedMirrorShares)).toBe(1);
		expect(Number(cohort?.remainingShares)).toBe(0);
	});

	it("enforces FORCE RLS for owner, delegate, and stranger", async () => {
		const read = (principal: string) =>
			withTenantScope(appDb, userActor(toUserId(principal)), async (tx) => ({
				runs: await tx.select().from(polyPositionGapRuns),
				cohorts: await tx.select().from(polyPositionGapCohorts),
				actions: await tx.select().from(polyPositionGapActions),
				reservations: await tx.select().from(polyPositionGapReservations),
			}));
		const owner = await read(ownerA);
		const delegated = await read(delegate);
		const none = await read(stranger);
		expect(owner.runs.length).toBeGreaterThan(0);
		expect(delegated.runs).toHaveLength(owner.runs.length);
		expect(delegated.cohorts).toHaveLength(owner.cohorts.length);
		expect(delegated.actions).toHaveLength(owner.actions.length);
		expect(delegated.reservations).toHaveLength(owner.reservations.length);
		expect(none.runs).toEqual([]);
		expect(none.cohorts).toEqual([]);
		expect(none.actions).toEqual([]);
		expect(none.reservations).toEqual([]);

		const changed = await withTenantScope(
			appDb,
			userActor(toUserId(delegate)),
			(tx) =>
				tx
					.update(polyPositionGapRuns)
					.set({ status: "failed" })
					.where(eq(polyPositionGapRuns.billingAccountId, accountA))
					.returning({ id: polyPositionGapRuns.id }),
		);
		expect(changed).toEqual([]);
	});

	it("restores a runtime-safety cancel once and permits a fresh retry", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const scope = {
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetSafety,
		};
		const common = {
			scope,
			triggerReasons: ["activation"],
			snapshot: {
				id: "snapshot-safety",
				hash: "hash-safety",
				asOf,
				expiresAt: new Date(asOf.getTime() + 600_000),
				value: { version: 1, complete: true },
			},
			plannerVersion: "test",
			budgetUsdc: 10,
			eligibleNetNavUsdc: 100,
			scale: 0.1,
			walletCashUsdc: 20,
			plan: { version: 1, status: "ready" },
			cohortReductions: [],
		};
		const cohortKey = "safety-cohort";
		const initial = await store.persistPlan({
			...common,
			cohortCreations: [
				{
					cohortKey,
					sourceKind: "activation" as const,
					sourceEventId: null,
					sourceConfigRevision: "rev-safety",
					conditionId: "condition-safety",
					tokenId: "1011",
					marketId: "prediction-market:polymarket:condition-safety",
					outcome: "0",
					targetDeltaShares: 4,
					scaleAtCreation: 1,
					allowedMirrorShares: 4,
					benchmarkTargetVwap: 0.5,
					remainingShares: 4,
					createdAtMs: asOf.getTime(),
					provenance: { created_at_ms: asOf.getTime() },
				},
			],
			buys: [
				{
					actionKey: "safety-buy-1",
					cohortKey,
					conditionId: "condition-safety",
					tokenId: "1011",
					marketId: "prediction-market:polymarket:condition-safety",
					outcome: "0",
					shares: 4,
					notionalUsdc: 2,
					limitPrice: 0.5,
					clientOrderId: "safety-client-1",
					plannerAction: { side: "BUY" },
				},
			],
			cancellations: [],
		});
		const buy = initial.buys[0];
		expect(buy).toBeDefined();
		await store.markLedgered(buy?.id ?? "missing");
		await store.markSubmitting(buy?.id ?? "missing");
		await store.markPlacementReceipt(buy?.id ?? "missing", {
			order_id: "safety-order-1",
			client_order_id: "safety-client-1",
			status: "open",
			filled_size_usdc: 0,
			submitted_at: asOf.toISOString(),
		});

		const cancellation = await store.persistPlan({
			...common,
			triggerReasons: ["stale_snapshot"],
			cohortCreations: [],
			buys: [],
			cancellations: [
				{
					actionKey: "safety-cancel-1",
					cohortKey,
					orderId: "safety-order-1",
					reason: "runtime_safety",
					plannerAction: { reason: "runtime_safety" },
				},
			],
		});
		const cancel = cancellation.cancellations[0];
		expect(cancel).toBeDefined();

		await expect(
			store.markCancelConfirmed(cancel?.id ?? "missing"),
		).rejects.toThrow("position_gap_cancellation_unconfirmed");
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetSafety,
			fillId: "safety-ledger",
			marketId: "prediction-market:polymarket:condition-safety",
			observedAt: asOf,
			clientOrderId: "safety-client-1",
			orderId: "safety-order-1",
			status: "open",
			mode: "paper",
			attributes: { token_id: "1011", size_usdc: 2 },
		});
		await store.markPlacementReceipt(
			buy?.id ?? "missing",
			{
				order_id: "safety-order-1",
				client_order_id: "safety-client-1",
				status: "canceled",
				filled_size_usdc: 0,
				submitted_at: asOf.toISOString(),
			},
			"venue_get_order",
		);
		await store.markCancelConfirmed(cancel?.id ?? "missing");
		await store.markCancelConfirmed(cancel?.id ?? "missing");

		const [restored] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, cohortKey));
		const [releasedReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, buy?.id ?? "missing"));
		expect(Number(restored?.remainingShares)).toBe(4);
		expect(Number(restored?.openOrderShares)).toBe(0);
		expect(releasedReservation?.state).toBe("released");
		expect(Number(releasedReservation?.releasedBudgetUsdc)).toBe(2);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(0);

		const retry = await store.persistPlan({
			...common,
			triggerReasons: ["timer"],
			cohortCreations: [],
			buys: [
				{
					actionKey: "safety-buy-2",
					cohortKey,
					conditionId: "condition-safety",
					tokenId: "1011",
					marketId: "prediction-market:polymarket:condition-safety",
					outcome: "0",
					shares: 4,
					notionalUsdc: 2,
					limitPrice: 0.5,
					clientOrderId: "safety-client-2",
					plannerAction: { side: "BUY" },
				},
			],
			cancellations: [],
		});
		expect(retry.buys).toHaveLength(1);
	});

	it("recovers a durable allowance rejection but keeps transport ambiguity blocked", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const scope = {
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetAmbiguousRejection,
		};
		const tokenFor = (suffix: string): string => {
			if (suffix === "hard") return "1012";
			if (suffix === "transport") return "1014";
			if (suffix === "legacy") return "1015";
			if (suffix === "legacy-unknown") return "1016";
			const match = /^legacy-noise-(\d+)$/.exec(suffix);
			if (!match) throw new Error(`Unknown fixture suffix: ${suffix}`);
			return String(2000 + Number(match[1]));
		};
		const persistBuy = async (suffix: string) => {
			const cohortKey = `ambiguous-cohort-${suffix}`;
			return store.persistPlan({
				scope,
				triggerReasons: ["activation"],
				snapshot: {
					id: `ambiguous-snapshot-${suffix}`,
					hash: `ambiguous-hash-${suffix}`,
					asOf,
					expiresAt: future,
					value: { version: 1, complete: true },
				},
				plannerVersion: "test",
				budgetUsdc: 10,
				eligibleNetNavUsdc: 100,
				scale: 0.1,
				walletCashUsdc: 20,
				plan: { version: 1, status: "ready" },
				cohortCreations: [
					{
						cohortKey,
						sourceKind: "activation" as const,
						sourceEventId: null,
						sourceConfigRevision: "rev-ambiguous",
						conditionId: `condition-${suffix}`,
						tokenId: tokenFor(suffix),
						marketId: `prediction-market:polymarket:condition-${suffix}`,
						outcome: "0",
						targetDeltaShares: 4,
						scaleAtCreation: 1,
						allowedMirrorShares: 4,
						benchmarkTargetVwap: 0.5,
						remainingShares: 4,
						createdAtMs: asOf.getTime(),
						provenance: { created_at_ms: asOf.getTime() },
					},
				],
				cohortReductions: [],
				buys: [
					{
						actionKey: `ambiguous-buy-${suffix}`,
						cohortKey,
						conditionId: `condition-${suffix}`,
						tokenId: tokenFor(suffix),
						marketId: `prediction-market:polymarket:condition-${suffix}`,
						outcome: "0",
						shares: 4,
						notionalUsdc: 2,
						limitPrice: 0.5,
						clientOrderId: `ambiguous-client-${suffix}`,
						plannerAction: { side: "BUY" },
					},
				],
				cancellations: [],
			});
		};
		const ledger = createOrderLedger({
			db,
			logger: {
				debug: () => undefined,
				info: () => undefined,
				warn: () => undefined,
				error: () => undefined,
				child() {
					return this;
				},
			} as never, // MODE_STAMPED_FROM_ACCOUNT: the ledger resolves each write's mode from the
			// writing row's own billing account, never a process-wide env read. These
			// are live fixtures; stating the venue explicitly keeps the test honest
			// rather than leaning on a default production deliberately does not have.
			resolveExecutionMode: async () => "live" as const,
		});

		const hard = await persistBuy("hard");
		const hardBuy = hard.buys[0];
		if (!hardBuy) throw new Error("hard rejection BUY missing");
		await ledger.insertPending({
			billing_account_id: accountA,
			created_by_user_id: ownerA,
			target_id: targetAmbiguousRejection,
			fill_id: "position-gap-v3:ambiguous-buy-hard",
			observed_at: asOf,
			input_snapshot: {
				input_snapshot_id: ledgerSnapshotHash,
				algorithm_id: "poly.copy-mirror.position-gap",
				input_contract_version: "position-gap-book-input-v2",
				canonical_input: { exact: "ledger-pre-dispatch" },
				quality: { validation: "validated" },
			},
			intent: buildPositionGapBuyIntent({
				marketId: "prediction-market:polymarket:condition-hard",
				outcome: "0",
				notionalUsdc: 2,
				limitPrice: 0.5,
				clientOrderId: "ambiguous-client-hard",
				tokenId: "1012",
				conditionId: "condition-hard",
				cohortKey: "ambiguous-cohort-hard",
				targetWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
				lineage: { ...algorithmLineage, input_snapshot_id: ledgerSnapshotHash },
			}),
		});
		const [durableInput] = await db
			.select()
			.from(polyAlgorithmInputSnapshots)
			.where(
				eq(polyAlgorithmInputSnapshots.inputSnapshotId, ledgerSnapshotHash),
			);
		expect(durableInput?.canonicalInput).toEqual({
			exact: "ledger-pre-dispatch",
		});
		await expect(
			ledger.insertPending({
				billing_account_id: accountA,
				created_by_user_id: ownerA,
				target_id: targetAmbiguousRejection,
				fill_id: "position-gap-v3:collision",
				observed_at: asOf,
				input_snapshot: {
					input_snapshot_id: ledgerSnapshotHash,
					algorithm_id: "poly.copy-mirror.position-gap",
					input_contract_version: "position-gap-book-input-v2",
					canonical_input: { exact: "different" },
					quality: { validation: "validated" },
				},
				intent: buildPositionGapBuyIntent({
					marketId: "prediction-market:polymarket:condition-collision",
					outcome: "0",
					notionalUsdc: 1,
					limitPrice: 0.5,
					clientOrderId: "collision-client",
					tokenId: "1013",
					conditionId: "condition-collision",
					cohortKey: "collision-cohort",
					targetWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
					lineage: {
						...algorithmLineage,
						input_snapshot_id: ledgerSnapshotHash,
					},
				}),
			}),
		).rejects.toThrow("algorithm_input_snapshot_collision");
		await store.markLedgered(hardBuy.id);
		await store.markSubmitting(hardBuy.id);
		const durableDetail =
			'PolymarketClobAdapter.placeOrder: CLOB rejected order (error_code=insufficient_allowance, response_keys=[success,errorMsg], reason="insufficient_allowance", clob_error="not enough balance / allowance: the allowance is not enough")';
		await store.markAmbiguous(hardBuy.id, durableDetail);

		await expect(store.recoverKnownRejectedAmbiguities(scope)).resolves.toEqual(
			[
				{
					id: hardBuy.id,
					clientOrderId: "ambiguous-client-hard",
					errorCode: "insufficient_allowance",
				},
			],
		);
		await expect(store.recoverKnownRejectedAmbiguities(scope)).resolves.toEqual(
			[],
		);

		const [hardAction] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, hardBuy.id));
		const [hardReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, hardBuy.id));
		const [hardCohort] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "ambiguous-cohort-hard"));
		const [hardLedger] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, "ambiguous-client-hard"));
		expect(hardAction).toMatchObject({
			status: "rejected",
			errorCode: "placement_rejected",
			errorDetail: durableDetail,
		});
		expect(hardReservation).toMatchObject({
			state: "released",
			releaseReason: "known_rejected",
		});
		expect(Number(hardCohort?.openOrderShares)).toBe(0);
		expect(Number(hardCohort?.remainingShares)).toBe(4);
		expect(hardLedger).toMatchObject({ status: "error" });
		expect(hardLedger?.attributes).toMatchObject({
			error: durableDetail,
			non_execution_proof: {
				source: "venue_explicit_rejection",
				reason: "insufficient_allowance",
			},
		});
		expect(
			(await store.loadOrderBindings(scope, ["ambiguous-client-hard"])).get(
				"ambiguous-client-hard",
			)?.nonExecutionProof?.source,
		).toBe("venue_explicit_rejection");
		const retryIntent = buildPositionGapBuyIntent({
			marketId: "prediction-market:polymarket:condition-hard",
			outcome: "0",
			notionalUsdc: 2,
			limitPrice: 0.5,
			clientOrderId: "hard-retry",
			tokenId: "1012",
			conditionId: "condition-hard",
			cohortKey: "ambiguous-cohort-hard",
			targetWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
			lineage: { ...algorithmLineage, input_snapshot_id: ledgerSnapshotHash },
		});
		await ledger.insertPending({
			billing_account_id: accountA,
			created_by_user_id: ownerA,
			target_id: targetAmbiguousRejection,
			fill_id: "hard-retry",
			observed_at: asOf,
			intent: retryIntent,
		});
		expect(
			await ledger.cumulativeIntentForMarketToken(
				accountA,
				retryIntent.market_id,
				"1012",
			),
		).toBe(2);

		// Recreate the pre-upgrade writer's already-released rejected action and
		// error ledger, which carried the structured rejection but no typed proof.
		const legacy = await persistBuy("legacy");
		const legacyBuy = legacy.buys[0];
		if (!legacyBuy) throw new Error("legacy BUY missing");
		const legacyIntent = buildPositionGapBuyIntent({
			marketId: "prediction-market:polymarket:condition-legacy",
			outcome: "0",
			notionalUsdc: 2,
			limitPrice: 0.5,
			clientOrderId: "ambiguous-client-legacy",
			tokenId: tokenFor("legacy"),
			conditionId: "condition-legacy",
			cohortKey: "ambiguous-cohort-legacy",
			targetWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
			lineage: { ...algorithmLineage, input_snapshot_id: ledgerSnapshotHash },
		});
		await ledger.insertPending({
			billing_account_id: accountA,
			created_by_user_id: ownerA,
			target_id: targetAmbiguousRejection,
			fill_id: "position-gap-v3:ambiguous-buy-legacy",
			observed_at: asOf,
			intent: legacyIntent,
		});
		await store.markLedgered(legacyBuy.id);
		await store.markSubmitting(legacyBuy.id);
		await store.markAmbiguous(legacyBuy.id, durableDetail);
		await store.markKnownRejected(legacyBuy.id, durableDetail);
		await db
			.update(polyCopyTradeFills)
			.set({
				attributes: {
					...((
						await db
							.select()
							.from(polyCopyTradeFills)
							.where(
								eq(polyCopyTradeFills.clientOrderId, "ambiguous-client-legacy"),
							)
					)[0]?.attributes ?? {}),
					non_execution_proof: null,
				},
			})
			.where(eq(polyCopyTradeFills.clientOrderId, "ambiguous-client-legacy"));
		// More unknown historical outcomes than a repair batch must not consume
		// slots ahead of a canonical rejection, even on repeated recovery ticks.
		for (let index = 0; index < 105; index++) {
			const suffix = `legacy-noise-${index}`;
			const noise = await persistBuy(suffix);
			const noiseBuy = noise.buys[0];
			if (!noiseBuy) throw new Error("noise BUY missing");
			await ledger.insertPending({
				billing_account_id: accountA,
				created_by_user_id: ownerA,
				target_id: targetAmbiguousRejection,
				fill_id: `position-gap-v3:ambiguous-buy-${suffix}`,
				observed_at: asOf,
				intent: {
					...legacyIntent,
					market_id: `prediction-market:polymarket:condition-${suffix}`,
					client_order_id: `ambiguous-client-${suffix}`,
					attributes: {
						...legacyIntent.attributes,
						token_id: tokenFor(suffix),
						condition_id: `condition-${suffix}`,
						position_gap_cohort_key: `ambiguous-cohort-${suffix}`,
					},
				},
			});
			await store.markLedgered(noiseBuy.id);
			await store.markKnownRejected(
				noiseBuy.id,
				"connection reset after submit",
			);
			await db
				.update(polyCopyTradeFills)
				.set({
					attributes: sql`${polyCopyTradeFills.attributes} - 'non_execution_proof'`,
				})
				.where(
					eq(polyCopyTradeFills.clientOrderId, `ambiguous-client-${suffix}`),
				);
		}
		const [cohortBeforeRepair] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "ambiguous-cohort-legacy"));
		const [reservationBeforeRepair] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, legacyBuy.id));
		await expect(
			ledger.insertPending({
				billing_account_id: accountA,
				created_by_user_id: ownerA,
				target_id: targetAmbiguousRejection,
				fill_id: "legacy-retry",
				observed_at: asOf,
				intent: { ...legacyIntent, client_order_id: "legacy-retry" },
			}),
		).rejects.toThrow();
		await expect(store.recoverKnownRejectedAmbiguities(scope)).resolves.toEqual(
			[
				{
					id: legacyBuy.id,
					clientOrderId: "ambiguous-client-legacy",
					errorCode: "insufficient_allowance",
				},
			],
		);
		await expect(store.recoverKnownRejectedAmbiguities(scope)).resolves.toEqual(
			[],
		);
		const [cohortAfterRepair] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.cohortKey, "ambiguous-cohort-legacy"));
		const [reservationAfterRepair] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, legacyBuy.id));
		expect(cohortAfterRepair).toEqual(cohortBeforeRepair);
		expect(reservationAfterRepair).toEqual(reservationBeforeRepair);
		expect(
			(await store.loadOrderBindings(scope, ["ambiguous-client-legacy"])).get(
				"ambiguous-client-legacy",
			)?.nonExecutionProof?.source,
		).toBe("venue_explicit_rejection");
		await expect(
			ledger.insertPending({
				billing_account_id: accountA,
				created_by_user_id: ownerA,
				target_id: targetAmbiguousRejection,
				fill_id: "legacy-retry",
				observed_at: asOf,
				intent: { ...legacyIntent, client_order_id: "legacy-retry" },
			}),
		).resolves.toBeUndefined();
		const [legacyRetry] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, "legacy-retry"));
		expect(legacyRetry).toMatchObject({
			billingAccountId: accountA,
			targetId: targetAmbiguousRejection,
			status: "pending",
		});

		const unknown = await persistBuy("legacy-unknown");
		const unknownBuy = unknown.buys[0];
		if (!unknownBuy) throw new Error("unknown BUY missing");
		const unknownIntent = buildPositionGapBuyIntent({
			marketId: "prediction-market:polymarket:condition-legacy-unknown",
			outcome: "0",
			notionalUsdc: 2,
			limitPrice: 0.5,
			clientOrderId: "ambiguous-client-legacy-unknown",
			tokenId: tokenFor("legacy-unknown"),
			conditionId: "condition-legacy-unknown",
			cohortKey: "ambiguous-cohort-legacy-unknown",
			targetWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
			lineage: { ...algorithmLineage, input_snapshot_id: ledgerSnapshotHash },
		});
		await ledger.insertPending({
			billing_account_id: accountA,
			created_by_user_id: ownerA,
			target_id: targetAmbiguousRejection,
			fill_id: "position-gap-v3:ambiguous-buy-legacy-unknown",
			observed_at: asOf,
			intent: unknownIntent,
		});
		await store.markLedgered(unknownBuy.id);
		await store.markKnownRejected(
			unknownBuy.id,
			"connection reset after submit",
		);
		const [unknownLedger] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(
				eq(polyCopyTradeFills.clientOrderId, "ambiguous-client-legacy-unknown"),
			);
		await db
			.update(polyCopyTradeFills)
			.set({
				attributes: { ...unknownLedger?.attributes, non_execution_proof: null },
			})
			.where(
				eq(polyCopyTradeFills.clientOrderId, "ambiguous-client-legacy-unknown"),
			);
		await expect(store.recoverKnownRejectedAmbiguities(scope)).resolves.toEqual(
			[],
		);
		await expect(
			ledger.insertPending({
				billing_account_id: accountA,
				created_by_user_id: ownerA,
				target_id: targetAmbiguousRejection,
				fill_id: "legacy-unknown-retry",
				observed_at: asOf,
				intent: { ...unknownIntent, client_order_id: "legacy-unknown-retry" },
			}),
		).rejects.toThrow();

		const transport = await persistBuy("transport");
		const transportBuy = transport.buys[0];
		if (!transportBuy) throw new Error("transport BUY missing");
		await store.markLedgered(transportBuy.id);
		await store.markSubmitting(transportBuy.id);
		await store.markAmbiguous(transportBuy.id, "connection reset after submit");
		const transportIntent = buildPositionGapBuyIntent({
			marketId: "prediction-market:polymarket:condition-transport",
			outcome: "0",
			notionalUsdc: 2,
			limitPrice: 0.5,
			clientOrderId: "ambiguous-client-transport",
			tokenId: "1014",
			conditionId: "condition-transport",
			cohortKey: "ambiguous-cohort-transport",
			targetWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
			lineage: { ...algorithmLineage, input_snapshot_id: ledgerSnapshotHash },
		});
		await ledger.insertPending({
			billing_account_id: accountA,
			created_by_user_id: ownerA,
			target_id: targetAmbiguousRejection,
			fill_id: "transport",
			observed_at: asOf,
			intent: transportIntent,
		});
		await ledger.markError({
			client_order_id: "ambiguous-client-transport",
			error: "transport timeout",
		});
		expect(
			(
				await store.loadOrderBindings(scope, ["ambiguous-client-transport"])
			).get("ambiguous-client-transport")?.nonExecutionProof,
		).toBeNull();
		expect(
			await store.markKnownRejected(transportBuy.id, "generic error text"),
		).toBe(false);
		await expect(
			ledger.insertPending({
				billing_account_id: accountA,
				created_by_user_id: ownerA,
				target_id: targetAmbiguousRejection,
				fill_id: "transport-retry",
				observed_at: asOf,
				intent: { ...transportIntent, client_order_id: "transport-retry" },
			}),
		).rejects.toThrow();
		expect(
			await ledger.cumulativeIntentForMarketToken(
				accountA,
				transportIntent.market_id,
				"1014",
			),
		).toBe(2);

		await expect(store.recoverKnownRejectedAmbiguities(scope)).resolves.toEqual(
			[],
		);
		const [transportAction] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, transportBuy.id));
		expect(transportAction?.status).toBe("ambiguous");
		await expect(
			store.persistPlan({
				scope,
				triggerReasons: ["disabled"],
				snapshot: {
					id: "blocked-snapshot",
					hash: "blocked-hash",
					asOf,
					expiresAt: future,
					value: { version: 1, complete: true },
				},
				plannerVersion: "test",
				budgetUsdc: 10,
				eligibleNetNavUsdc: 0,
				scale: 0,
				walletCashUsdc: 20,
				plan: { version: 1, status: "blocked" },
				cohortCreations: [],
				cohortReductions: [],
				buys: [],
				cancellations: [],
			}),
		).rejects.toThrow("halted by an ambiguous placement");

		// A generic transport ambiguity remains fail-closed until durable ledger
		// evidence proves no venue order exists. The actor maps that evidence to
		// this narrow transition; it must retire the action and release its
		// reservation so a replacement generation can start safely.
		await store.markVenueNotFoundCanceled(transportBuy.id);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(2);
		await db
			.update(polyCopyTradeFills)
			.set({
				attributes: {
					size_usdc: 2,
					non_execution_proof: {
						source: "pre_dispatch_retirement",
						reason: "never_dispatched",
						observed_at: asOf.toISOString(),
					},
				},
			})
			.where(
				eq(polyCopyTradeFills.clientOrderId, "ambiguous-client-transport"),
			);
		await store.markVenueNotFoundCanceled(transportBuy.id);
		await store.markVenueNotFoundCanceled(transportBuy.id);
		const [retiredTransportAction] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, transportBuy.id));
		const [retiredTransportReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, transportBuy.id));
		expect(retiredTransportAction).toMatchObject({
			status: "canceled",
			errorCode: "never_placed",
		});
		expect(retiredTransportReservation).toMatchObject({
			state: "released",
			releaseReason: "non_execution_proven",
		});
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(0);
	});

	it("rejects a second live ledger row for the same v3 cohort before placement", async () => {
		const db = getSeedDb();
		const logger = {
			debug: () => undefined,
			info: () => undefined,
			warn: () => undefined,
			error: () => undefined,
			child() {
				return this;
			},
		};
		const ledger = createOrderLedger({
			db,
			logger: logger as never,
			// MODE_STAMPED_FROM_ACCOUNT: the ledger resolves each write's mode from
			// the writing row's own billing account rather than a process-wide env
			// read. These rows are live fixtures, so the venue is "live"; supplying
			// the resolver explicitly keeps the test honest about that rather than
			// relying on a default the production ledger deliberately does not have.
			resolveExecutionMode: async () => "live" as const,
		});
		const insert = (suffix: string) =>
			ledger.insertPending({
				billing_account_id: accountA,
				created_by_user_id: ownerA,
				target_id: targetA,
				fill_id: `position-gap-v3-ledger-${suffix}`,
				observed_at: asOf,
				intent: {
					provider: "polymarket",
					market_id: "prediction-market:polymarket:condition-ledger",
					outcome: "0",
					side: "BUY",
					size_usdc: 1,
					limit_price: 0.5,
					client_order_id: `position-gap-v3-client-${suffix}`,
					attributes: {
						token_id: "1014",
						position_gap_version: "3",
						position_gap_cohort_key: "cohort-ledger",
						placement: "limit",
					},
				},
			});

		await insert("first");
		await expect(insert("second")).rejects.toThrow();
	});

	it("atomically upgrades ledger fill accounting without share regression", async () => {
		const db = getSeedDb();
		const logger = {
			debug: () => undefined,
			info: () => undefined,
			warn: () => undefined,
			error: () => undefined,
			child() {
				return this;
			},
		};
		const ledger = createOrderLedger({
			db,
			logger: logger as never,
			// MODE_STAMPED_FROM_ACCOUNT: the ledger resolves each write's mode from
			// the writing row's own billing account rather than a process-wide env
			// read. These rows are live fixtures, so the venue is "live"; supplying
			// the resolver explicitly keeps the test honest about that rather than
			// relying on a default the production ledger deliberately does not have.
			resolveExecutionMode: async () => "live" as const,
		});
		const clientOrderId = `fill-accounting-${randomUUID()}`;
		await ledger.insertPending({
			billing_account_id: accountA,
			created_by_user_id: ownerA,
			target_id: targetA,
			fill_id: `position-gap-v3:${clientOrderId}`,
			observed_at: asOf,
			intent: {
				provider: "polymarket",
				market_id: `prediction-market:polymarket:${clientOrderId}`,
				outcome: "0",
				side: "BUY",
				size_usdc: 6,
				limit_price: 0.5,
				client_order_id: clientOrderId,
				attributes: { token_id: "9007199254740993" },
			},
		});
		await db
			.update(polyCopyTradeFills)
			.set({
				price: "0.002",
				shares: "12",
				attributes: {
					token_id: "9007199254740993",
					filled_size_usdc: 0.024,
					realized_fill_source: "data_api_activity_position",
				},
			})
			.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));

		await Promise.all([
			ledger.markOrderId({
				client_order_id: clientOrderId,
				receipt: {
					order_id: "venue-fill-accounting",
					client_order_id: clientOrderId,
					status: "open",
					filled_size_usdc: 4,
					fill_price: 4 / 12,
					total_shares: 12,
					submitted_at: asOf.toISOString(),
				},
			}),
			ledger.updateStatus({
				client_order_id: clientOrderId,
				status: "filled",
				filled_size_usdc: 0.012,
				fill_price: 0.001,
				total_shares: 12,
				realized_fill_source: "clob_associated_trades",
			}),
		]);
		await ledger.updateStatus({
			client_order_id: clientOrderId,
			status: "open",
			filled_size_usdc: 0.0005,
			fill_price: 0.00008,
			total_shares: 6,
			realized_fill_source: "clob_associated_trades",
		});

		const [row] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
		expect(Number(row?.shares)).toBe(12);
		expect(row?.status).toBe("filled");
		expect(Number(row?.price)).toBe(0.001);
		expect(Number(row?.attributes?.filled_size_usdc)).toBe(0.012);
		expect(row?.attributes?.realized_fill_source).toBe(
			"clob_associated_trades",
		);
	});

	it("atomically repairs a pruned PGv3 fill from exact Data API evidence", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const targetId = randomUUID();
		const runId = randomUUID();
		const cohortId = randomUUID();
		const actionId = randomUUID();
		const clientOrderId = `data-api-repair-${randomUUID()}`;
		const orderId = `0x${"1".repeat(64)}`;
		const scope = {
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId,
		};
		await db.insert(polyPositionGapRuns).values({
			id: runId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId,
			budgetUsdc: "10",
			walletCashUsdcAtStart: "10",
			status: "completed",
			completedAt: asOf,
		});
		await db.insert(polyPositionGapCohorts).values({
			id: cohortId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId,
			cohortKey: "data-api-repair-cohort",
			sourceKind: "activation",
			sourceConfigRevision: "rev",
			sourceSnapshotId: "snapshot",
			sourceSnapshotHash: "hash",
			sourceSnapshotAsOf: asOf,
			sourceProvenance: {},
			createdRunId: runId,
			conditionId: "condition-data-api-repair",
			tokenId: "1015",
			marketId: "prediction-market:polymarket:condition-data-api-repair",
			outcome: "1",
			targetDeltaShares: "9.3",
			scaleAtCreation: "1",
			allowedMirrorShares: "9.3",
			initialAllowedMirrorShares: "9.3",
			benchmarkTargetVwap: "0.3867",
			acquiredShares: "9.3",
			remainingShares: "0",
			status: "exhausted",
		});
		await db.insert(polyPositionGapActions).values({
			id: actionId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId,
			runId,
			cohortId,
			cohortKey: "data-api-repair-cohort",
			actionKey: "data-api-repair-action",
			kind: "buy",
			conditionId: "condition-data-api-repair",
			tokenId: "1015",
			marketId: "prediction-market:polymarket:condition-data-api-repair",
			outcome: "1",
			desiredShares: "9.306",
			filledShares: "9.3",
			filledUsdc: "3.5898",
			notionalUsdc: "3.592216",
			limitPrice: "0.386",
			plannerAction: { fill_accounting_status: "pending" },
			clientOrderId,
			orderId,
			status: "filled",
			submitStartedAt: new Date("2026-10-08T04:47:47.865Z"),
			completedAt: new Date("2026-10-08T04:48:00.000Z"),
		});
		await db.insert(polyPositionGapReservations).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId,
			cohortId,
			buyActionId: actionId,
			budgetNotionalUsdc: "3.592216",
			executorCashGuardAtomic: "3951438",
			cashGuardSource: "test",
			filledCostUsdc: "3.5898",
		});
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId,
			fillId: "position-gap-v3:data-api-repair-action",
			marketId: "prediction-market:polymarket:condition-data-api-repair",
			observedAt: asOf,
			clientOrderId,
			orderId,
			status: "filled",
			price: "0.386",
			shares: "9.3",
			attributes: {
				position_gap_version: "3",
				filled_size_usdc: 3.5898,
			},
		});

		const evidence = {
			status: "verified" as const,
			source: "data_api_activity_position" as const,
			wallet: "0x8ca45685c5827f7acfdd890214180c4ea9d0bf58" as const,
			shares: 9.3,
			filledUsdc: 0.009295,
			grossCashUsdc: 0.00976,
			fillPrice: 0.009295 / 9.3,
			feesUsdc: 0.00046,
			transactionHashes: [`0x${"2".repeat(64)}`],
			evidenceStart: "2026-10-08T04:47:42.000Z",
			evidenceEnd: "2026-10-08T04:48:30.000Z",
		};
		expect(
			await store.markFillAccountingMismatch(
				scope,
				actionId,
				"missing_activity",
				"no exact activity yet",
			),
		).toMatchObject({
			from: "pending",
			to: "mismatch",
			reason: "missing_activity",
		});
		expect(
			await store.applyDataApiFillAccounting(scope, actionId, evidence),
		).toMatchObject({ from: "mismatch", to: "verified" });
		expect(
			await store.applyDataApiFillAccounting(scope, actionId, evidence),
		).toMatchObject({ from: "verified", to: "verified" });
		const ledgerPort = createOrderLedger({
			db,
			logger: {
				debug: () => undefined,
				info: () => undefined,
				warn: () => undefined,
				error: () => undefined,
				child() {
					return this;
				},
			} as never, // MODE_STAMPED_FROM_ACCOUNT: the ledger resolves each write's mode from the
			// writing row's own billing account, never a process-wide env read. These
			// are live fixtures; stating the venue explicitly keeps the test honest
			// rather than leaning on a default production deliberately does not have.
			resolveExecutionMode: async () => "live" as const,
		});
		const [verifiedLedger] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
		await expect(
			ledgerPort.markOrderId({
				client_order_id: clientOrderId,
				receipt: {
					order_id: orderId,
					client_order_id: clientOrderId,
					status: "filled",
					filled_size_usdc: 1,
					fill_price: 0.1,
					total_shares: 10,
					submitted_at: "2026-10-08T04:47:47.865Z",
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		await expect(
			store.applyDataApiFillAccounting(
				{ ...scope, targetId: targetB },
				actionId,
				evidence,
			),
		).rejects.toThrow("attribution changed");

		const [action] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, actionId));
		const [ledger] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
		const [reservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, actionId));
		expect(Number(action?.filledUsdc)).toBe(0.009295);
		expect(action?.plannerAction.realized_fill_source).toBe(
			"data_api_activity_position",
		);
		expect(ledger).toEqual(verifiedLedger);
		expect(ledger).toMatchObject({ clientOrderId, orderId, status: "filled" });
		expect(Number(ledger?.price)).toBeCloseTo(0.009295 / 9.3, 8);
		expect(Number(ledger?.shares)).toBe(9.3);
		expect(Number(ledger?.feesUsdc)).toBe(0.00046);
		expect(ledger?.attributes?.filled_size_usdc).toBe(0.009295);
		expect(ledger?.attributes?.fill_accounting_gross_cash_usdc).toBe(0.00976);
		expect(ledger?.attributes?.realized_fill_source).toBe(
			"data_api_activity_position",
		);
		expect(Number(reservation?.filledCostUsdc)).toBe(0.00976);

		// Crash window 1: the runtime action committed authoritative CLOB
		// accounting while the ledger and reservation retained older Data evidence.
		await db
			.update(polyPositionGapActions)
			.set({
				filledUsdc: "0.008",
				plannerAction: {
					...action?.plannerAction,
					realized_fill_source: "clob_associated_trades",
					fill_accounting_status: "verified",
				},
			})
			.where(eq(polyPositionGapActions.id, actionId));
		await db
			.update(polyCopyTradeFills)
			.set({
				price: evidence.fillPrice.toString(),
				feesUsdc: evidence.feesUsdc.toString(),
				attributes: {
					...ledger?.attributes,
					filled_size_usdc: evidence.filledUsdc,
					realized_fill_source: "data_api_activity_position",
				},
			})
			.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
		await db
			.update(polyPositionGapReservations)
			.set({ filledCostUsdc: evidence.grossCashUsdc.toString() })
			.where(eq(polyPositionGapReservations.buyActionId, actionId));
		expect(
			await store.applyDataApiFillAccounting(scope, actionId, evidence),
		).toMatchObject({ source: "clob_associated_trades", to: "verified" });

		let [convergedAction] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, actionId));
		let [convergedLedger] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
		let [convergedReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, actionId));
		expect(Number(convergedAction?.filledUsdc)).toBe(0.008);
		expect(convergedLedger?.attributes?.realized_fill_source).toBe(
			"clob_associated_trades",
		);
		expect(Number(convergedLedger?.attributes?.filled_size_usdc)).toBe(0.008);
		expect(Number(convergedReservation?.filledCostUsdc)).toBe(0.00846);

		// Crash window 2: the ledger committed authoritative CLOB accounting while
		// the runtime action and reservation retained older Data evidence.
		await db
			.update(polyPositionGapActions)
			.set({
				filledUsdc: evidence.filledUsdc.toString(),
				plannerAction: {
					...convergedAction?.plannerAction,
					realized_fill_source: "data_api_activity_position",
					fill_accounting_status: "verified",
				},
			})
			.where(eq(polyPositionGapActions.id, actionId));
		await db
			.update(polyCopyTradeFills)
			.set({
				price: (0.012 / 9.3).toString(),
				shares: "9.3",
				feesUsdc: "0.0003",
				attributes: {
					...convergedLedger?.attributes,
					filled_size_usdc: 0.012,
					realized_fill_source: "clob_associated_trades",
				},
			})
			.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
		await db
			.update(polyPositionGapReservations)
			.set({ filledCostUsdc: evidence.grossCashUsdc.toString() })
			.where(eq(polyPositionGapReservations.buyActionId, actionId));
		expect(
			await store.applyDataApiFillAccounting(scope, actionId, evidence),
		).toMatchObject({ source: "clob_associated_trades", to: "verified" });
		expect(
			await store.applyDataApiFillAccounting(scope, actionId, evidence),
		).toMatchObject({ source: "clob_associated_trades", to: "verified" });
		[convergedAction] = await db
			.select()
			.from(polyPositionGapActions)
			.where(eq(polyPositionGapActions.id, actionId));
		[convergedLedger] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId));
		[convergedReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, actionId));
		expect(Number(convergedAction?.filledUsdc)).toBe(0.012);
		expect(convergedAction?.plannerAction.realized_fill_source).toBe(
			"clob_associated_trades",
		);
		expect(Number(convergedLedger?.attributes?.filled_size_usdc)).toBe(0.012);
		expect(Number(convergedReservation?.filledCostUsdc)).toBe(0.0123);
		// Reservation release is monotonic: a later authoritative cost correction
		// cannot re-reserve budget that the executor already made available.
		expect(Number(convergedReservation?.releasedBudgetUsdc)).toBeCloseTo(
			3.592216 - 0.00846,
			8,
		);
	});

	it("retains unresolved not_found through holding settlement until exact final evidence", async () => {
		const db = getSeedDb();
		const store = new PositionGapRuntimeStore(db);
		const runId = randomUUID();
		const cohortId = randomUUID();
		const actionId = randomUUID();
		await db.insert(polyPositionGapRuns).values({
			id: runId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetNotFound,
			budgetUsdc: "10",
			walletCashUsdcAtStart: "10",
			status: "completed",
		});
		await db.insert(polyPositionGapCohorts).values({
			id: cohortId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetNotFound,
			cohortKey: "not-found-cohort",
			sourceKind: "activation",
			sourceConfigRevision: "rev",
			sourceSnapshotId: "snapshot",
			sourceSnapshotHash: "hash",
			sourceSnapshotAsOf: asOf,
			sourceProvenance: {},
			createdRunId: runId,
			conditionId: "condition-not-found",
			tokenId: "1016",
			marketId: "prediction-market:polymarket:condition-not-found",
			outcome: "0",
			targetDeltaShares: "10",
			scaleAtCreation: "1",
			allowedMirrorShares: "10",
			initialAllowedMirrorShares: "10",
			benchmarkTargetVwap: "0.5",
			acquiredShares: "4",
			openOrderShares: "6",
			remainingShares: "0",
			status: "resting",
		});
		await db.insert(polyPositionGapActions).values({
			id: actionId,
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetNotFound,
			runId,
			cohortId,
			cohortKey: "not-found-cohort",
			actionKey: "not-found-action",
			kind: "buy",
			conditionId: "condition-not-found",
			tokenId: "1016",
			marketId: "prediction-market:polymarket:condition-not-found",
			outcome: "0",
			desiredShares: "10",
			filledShares: "4",
			filledUsdc: "2",
			notionalUsdc: "5",
			limitPrice: "0.5",
			plannerAction: {},
			clientOrderId: "not-found-client",
			orderId: "not-found-order",
			status: "partial",
		});
		await db.insert(polyPositionGapReservations).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetNotFound,
			cohortId,
			buyActionId: actionId,
			budgetNotionalUsdc: "5",
			executorCashGuardAtomic: "5500000",
			cashGuardSource: "test",
		});
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetNotFound,
			fillId: "position-gap-v3:not-found-action",
			marketId: "prediction-market:polymarket:condition-not-found",
			observedAt: asOf,
			clientOrderId: "not-found-client",
			orderId: "not-found-order",
			status: "canceled",
			attributes: { reason: "clob_not_found" },
		});

		const scope = {
			billingAccountId: accountA,
			createdByUserId: ownerA,
			targetId: targetNotFound,
		};
		expect(await store.reconcileLedgerTerminals(scope)).toBe(0);
		await store.markVenueNotFoundCanceled(actionId);
		for (const positionLifecycle of ["redeemed", "loser"] as const) {
			await db
				.update(polyCopyTradeFills)
				.set({ positionLifecycle })
				.where(eq(polyCopyTradeFills.clientOrderId, "not-found-client"));
			expect(await store.releaseTerminalExposure(scope)).toBe(0);
		}
		const [unresolvedReservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, actionId));
		expect(Number(unresolvedReservation?.releasedBudgetUsdc)).toBe(0);
		expect(unresolvedReservation?.releasedCashGuardAtomic).toBe("0");
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(5);
		const [unresolvedCohort] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.id, cohortId));
		expect(Number(unresolvedCohort?.openOrderShares)).toBe(6);
		expect(Number(unresolvedCohort?.remainingShares)).toBe(0);
		await db
			.update(polyCopyTradeFills)
			.set({
				price: "0.5",
				shares: "4",
				attributes: {
					reason: "clob_not_found",
					size_usdc: 5,
					filled_size_usdc: 2,
					realized_fill_source: "clob_associated_trades",
					final_order_observation: {
						source: "venue_get_order",
						status: "canceled",
						order_id: "not-found-order",
						observed_at: asOf.toISOString(),
						fill_evidence: "clob_associated_trades",
						filled_size_usdc: 2,
					},
				},
			})
			.where(eq(polyCopyTradeFills.clientOrderId, "not-found-client"));

		expect(
			await store.reconcileLedgerTerminals({
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetNotFound,
			}),
		).toBe(1);
		expect(
			await store.reconcileLedgerTerminals({
				billingAccountId: accountA,
				createdByUserId: ownerA,
				targetId: targetNotFound,
			}),
		).toBe(0);
		const [reservation] = await db
			.select()
			.from(polyPositionGapReservations)
			.where(eq(polyPositionGapReservations.buyActionId, actionId));
		const [cohort] = await db
			.select()
			.from(polyPositionGapCohorts)
			.where(eq(polyPositionGapCohorts.id, cohortId));
		expect(Number(reservation?.releasedBudgetUsdc)).toBe(3);
		expect(reservation?.state).toBe("active");
		expect(
			(
				await store.activeReservationTotals({
					billingAccountId: accountA,
					createdByUserId: ownerA,
					targetId: targetNotFound,
				})
			).budgetUsdc,
		).toBe(2);
		expect(Number(cohort?.acquiredShares)).toBe(4);
		expect(Number(cohort?.openOrderShares)).toBe(0);
		expect(Number(cohort?.remainingShares)).toBe(6);
		await db
			.update(polyCopyTradeFills)
			.set({ positionLifecycle: "redeemed" })
			.where(eq(polyCopyTradeFills.clientOrderId, "not-found-client"));
		expect(await store.releaseTerminalExposure(scope)).toBe(1);
		expect(await store.releaseTerminalExposure(scope)).toBe(0);
		expect((await store.activeReservationTotals(scope)).budgetUsdc).toBe(0);
	});
});
