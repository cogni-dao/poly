// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	TargetBookProviderV1,
	TargetBookSnapshotV1,
} from "@cogni/poly-market-provider";
import { ClobRejectionError } from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";

import {
	buildPositionGapBuyIntent,
	knownNoOrder,
	requireConfirmedSafetyCancellation,
	selectPositionGapVenueCandidates,
	startPositionGapActor,
} from "@/features/copy-trade/position-gap-actor";
import { recoverableHardClobRejectionCode } from "@/features/copy-trade/position-gap-placement-errors";
import { PositionGapTargetRefreshCoordinator } from "@/features/copy-trade/position-gap-target-refresh";

const snapshot: TargetBookSnapshotV1 = {
	version: 1,
	snapshotId: "snapshot-1",
	targetWallet: "0x1111111111111111111111111111111111111111",
	fullRefreshAtMs: 1,
	updatedAtMs: 1,
	expiresAtMs: 10_000,
	complete: true,
	refreshStats: {
		kind: "full",
		discoveryRows: 0,
		conditionCount: 0,
		dataApiCalls: 1,
		sourceComputedAt: "2026-10-08T00:00:00.000Z",
		sourceMaxSyncedBlock: 1,
	},
	conditions: [],
};

function provider(): TargetBookProviderV1 {
	return {
		readFresh: vi.fn(() => snapshot),
		refreshFull: vi.fn(async () => ({ published: true, snapshot })),
		refreshDirty: vi.fn(async () => ({ published: true, snapshot })),
		invalidate: vi.fn(),
	};
}

describe("PositionGapTargetRefreshCoordinator", () => {
	it("coalesces concurrent account refreshes for one target", async () => {
		const target = provider();
		const coordinator = new PositionGapTargetRefreshCoordinator(target);

		await Promise.all([
			coordinator.refreshDirty(snapshot.targetWallet, ["condition-b"]),
			coordinator.refreshDirty(snapshot.targetWallet, ["condition-a"]),
		]);

		expect(target.refreshDirty).toHaveBeenCalledTimes(1);
		expect(target.refreshDirty).toHaveBeenCalledWith(snapshot.targetWallet, [
			"condition-a",
			"condition-b",
		]);
	});

	it("joins a second account to an already in-flight full refresh", async () => {
		let releaseRefresh!: () => void;
		const target = provider();
		let markStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		vi.mocked(target.refreshFull).mockImplementation(
			() =>
				new Promise((resolve) => {
					releaseRefresh = () => resolve({ published: true, snapshot });
					markStarted();
				}),
		);
		const coordinator = new PositionGapTargetRefreshCoordinator(target);
		const accountA = coordinator.refreshFull(snapshot.targetWallet);
		await started;
		const accountB = coordinator.refreshFull(snapshot.targetWallet);
		releaseRefresh();

		await expect(Promise.all([accountA, accountB])).resolves.toHaveLength(2);
		expect(target.refreshFull).toHaveBeenCalledTimes(1);
	});

	it("settles thrown refreshes and permits a later retry", async () => {
		const target = provider();
		vi.mocked(target.refreshFull)
			.mockRejectedValueOnce(new Error("upstream exploded"))
			.mockResolvedValueOnce({ published: true, snapshot });
		const coordinator = new PositionGapTargetRefreshCoordinator(target);

		await expect(
			coordinator.refreshFull(snapshot.targetWallet),
		).resolves.toMatchObject({ published: false, reason: "upstream" });
		await expect(
			coordinator.refreshFull(snapshot.targetWallet),
		).resolves.toMatchObject({ published: true });
		expect(target.refreshFull).toHaveBeenCalledTimes(2);
	});
});

describe("selectPositionGapVenueCandidates", () => {
	it("bounds an RN1-sized book before any CLOB constraint reads", () => {
		const candidates = selectPositionGapVenueCandidates({
			snapshot,
			cohorts: Array.from({ length: 151 }, (_, index) => ({
				tokenId: `token-${index.toString().padStart(3, "0")}`,
				allowedMirrorShares: 10 + index,
				benchmarkTargetVwap: 0.5,
			})),
			holdings: [],
			openOrders: [],
			perOrderHeadroomUsdc: 24,
		});

		expect(candidates.size).toBe(16);
		expect(candidates.has("token-150")).toBe(true);
	});

	it("keeps a sub-$1 GTC candidate so venue share floors remain observable", () => {
		expect(
			selectPositionGapVenueCandidates({
				snapshot,
				cohorts: [
					{
						tokenId: "token",
						allowedMirrorShares: 100,
						benchmarkTargetVwap: 0.5,
					},
				],
				holdings: [],
				openOrders: [],
				perOrderHeadroomUsdc: 0.99,
			}),
		).toEqual(new Set(["token"]));
	});

	it("keeps an under-share-floor gap for bounded floor and minimum-sleeve diagnostics", () => {
		expect(
			selectPositionGapVenueCandidates({
				snapshot,
				cohorts: [
					{
						tokenId: "rn1-token",
						allowedMirrorShares: 1.087455525259,
						benchmarkTargetVwap: 0.18,
					},
				],
				holdings: [],
				openOrders: [],
				perOrderHeadroomUsdc: 5,
			}),
		).toEqual(new Set(["rn1-token"]));
	});

	it("prioritizes a mechanically feasible cheap share lot inside the 16-token bound", () => {
		const candidates = selectPositionGapVenueCandidates({
			snapshot,
			cohorts: [
				...Array.from({ length: 16 }, (_, index) => ({
					tokenId: `expensive-${index.toString().padStart(2, "0")}`,
					allowedMirrorShares: 4,
					benchmarkTargetVwap: 0.9,
				})),
				{
					tokenId: "cheap-five-share-lot",
					allowedMirrorShares: 5,
					benchmarkTargetVwap: 0.01,
				},
			],
			holdings: [],
			openOrders: [],
			perOrderHeadroomUsdc: 5,
		});

		expect(candidates.size).toBe(16);
		expect(candidates.has("cheap-five-share-lot")).toBe(true);
		expect(candidates.has("expensive-15")).toBe(false);
	});

	it("never nets our holdings across a condition before deciding a gap needs venue truth (story.5035)", () => {
		const binarySnapshot: TargetBookSnapshotV1 = {
			...snapshot,
			conditions: [
				{
					conditionId: "condition",
					status: "OPEN",
					redeemable: false,
					endDate: null,
					negativeRisk: false,
					tokens: [
						{
							tokenId: "yes",
							oppositeTokenId: "no",
							outcomeIndex: 0,
							shares: 5,
							markPrice: 0.5,
							averagePrice: 0.5,
						},
						{
							tokenId: "no",
							oppositeTokenId: "yes",
							outcomeIndex: 1,
							shares: 0,
							markPrice: 0.5,
							averagePrice: 0.5,
						},
					],
				},
			],
		};

		expect(
			selectPositionGapVenueCandidates({
				snapshot: binarySnapshot,
				cohorts: [
					{
						tokenId: "yes",
						allowedMirrorShares: 5,
						benchmarkTargetVwap: 0.5,
					},
				],
				holdings: [
					{ conditionId: "condition", tokenId: "yes", shares: 10 },
					{ conditionId: "condition", tokenId: "no", shares: 10 },
				],
				openOrders: [],
				perOrderHeadroomUsdc: 24,
			}),
		).toEqual(new Set());
	});
});

describe("buildPositionGapBuyIntent", () => {
	it("exposes only a BUY limit-GTC intent to the executor seam", () => {
		const intent = buildPositionGapBuyIntent({
			marketId: "prediction-market:polymarket:condition",
			outcome: "0",
			notionalUsdc: 2,
			limitPrice: 0.4,
			clientOrderId: "client",
			tokenId: "yes",
			conditionId: "condition",
			cohortKey: "activation:yes",
			targetWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
			lineage: {
				algorithm_id: "poly.copy-mirror.position-gap",
				algorithm_version_id: `sha256:${"a".repeat(64)}`,
				config_hash: `sha256:${"b".repeat(64)}`,
				input_snapshot_id: `sha256:${"c".repeat(64)}`,
				assignment_id: "assignment",
				correlation_id: "client",
			},
		});

		expect(intent.side).toBe("BUY");
		expect(intent.attributes).toMatchObject({
			orderType: "GTC",
			placement: "limit",
			position_gap_version: "3",
			algorithm_id: "poly.copy-mirror.position-gap",
			target_wallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
		});
	});

	it("distinguishes explicit no-order rejection from ambiguous transport failure", () => {
		expect(
			knownNoOrder(
				new ClobRejectionError("rejected", {
					error_code: "insufficient_balance",
					reason: "rejected",
					response_keys: [],
				}),
			),
		).toBe(true);
		expect(knownNoOrder(new Error("connection reset after submit"))).toBe(
			false,
		);
	});

	it("recognizes structured CLOB rejection details across bundle identities", () => {
		const crossBundleError = Object.assign(
			new Error(
				'PolymarketClobAdapter.placeOrder: CLOB rejected order (error_code=insufficient_allowance, response_keys=[success,errorMsg], reason="insufficient_allowance")',
			),
			{
				name: "ClobRejectionError",
				details: {
					error_code: "insufficient_allowance",
					response_keys: ["success", "errorMsg"],
					reason: "insufficient_allowance",
				},
			},
		);

		expect(crossBundleError).not.toBeInstanceOf(ClobRejectionError);
		expect(knownNoOrder(crossBundleError)).toBe(true);
		expect(
			knownNoOrder(
				Object.assign(
					new Error(
						"invalid amount for a marketable BUY order ($0.22729), min size: $1 (https://clob.polymarket.com/order)",
					),
					{
						name: "p",
						details: {
							error_code: "below_min_order_size",
							response_keys: [],
							reason: "below_min_order_size",
						},
					},
				),
			),
		).toBe(true);
		expect(
			knownNoOrder(
				Object.assign(new Error("connection reset after submit"), {
					details: {
						error_code: "insufficient_allowance",
						response_keys: [],
					},
				}),
			),
		).toBe(false);
	});

	it("recovers only canonical durable hard rejections", () => {
		expect(
			recoverableHardClobRejectionCode(
				'PolymarketClobAdapter.placeOrder: CLOB rejected order (error_code=insufficient_allowance, response_keys=[success,errorMsg], reason="insufficient_allowance", clob_error="allowance is not enough")',
			),
		).toBe("insufficient_allowance");
		expect(
			recoverableHardClobRejectionCode(
				'PolymarketClobAdapter.placeOrder: CLOB rejected order (error_code=insufficient_balance, response_keys=[success,errorMsg], reason="insufficient_balance", clob_error="not enough balance")',
			),
		).toBe("insufficient_balance");
		expect(
			recoverableHardClobRejectionCode(
				"invalid amount for a marketable BUY order ($0.22729), min size: $1 (https://clob.polymarket.com/order)",
			),
		).toBe("below_min_order_size");
		expect(
			recoverableHardClobRejectionCode(
				"PolymarketClobAdapter.placeOrder: CLOB rejected order (error_code=insufficient_allowance)",
			),
		).toBeNull();
		expect(
			recoverableHardClobRejectionCode(
				"not enough balance / allowance: allowance is not enough",
			),
		).toBeNull();
		expect(
			recoverableHardClobRejectionCode("connection reset after submit"),
		).toBeNull();
	});

	it("blocks a safety stop until the venue confirms cancellation", async () => {
		const cancelBuy = vi.fn(async () => undefined);
		const getBuy = vi
			.fn()
			.mockResolvedValueOnce({ not_found: true })
			.mockResolvedValueOnce({
				found: {
					order_id: "order",
					client_order_id: "client",
					status: "canceled",
					submitted_at: "2026-10-08T00:00:00.000Z",
				},
			});
		const markCancelConfirmed = vi.fn(async () => undefined);
		const ledgerMarkCanceled = vi.fn(async () => undefined);
		const input = {
			execution: { cancelBuy, getBuy },
			store: {
				markCancelConfirmed,
				markPlacementReceipt: vi.fn(async () => undefined),
			},
			ledger: {
				markCanceled: ledgerMarkCanceled,
				markOrderId: vi.fn(async () => undefined),
			},
			cancellation: { id: "cancel", orderId: "order" },
			active: {
				id: "buy",
				runId: "run",
				clientOrderId: "client",
				orderId: "order",
				conditionId: "condition",
				tokenId: "token",
				cohortKey: "cohort",
				marketId: "market",
				outcome: "0",
				shares: 2,
				filledShares: 0,
				notionalUsdc: 1,
				limitPrice: 0.5,
				status: "open",
			},
		};

		await expect(requireConfirmedSafetyCancellation(input)).rejects.toThrow(
			"unconfirmed",
		);
		expect(markCancelConfirmed).not.toHaveBeenCalled();
		await expect(
			requireConfirmedSafetyCancellation(input),
		).resolves.toBeUndefined();
		expect(markCancelConfirmed).toHaveBeenCalledOnce();
		expect(ledgerMarkCanceled).toHaveBeenCalledOnce();
	});

	it("recovers a hard rejection before disable cancels an accepted BUY", async () => {
		const recoverKnownRejectedAmbiguities = vi.fn(async () => [
			{
				id: "rejected-buy",
				clientOrderId: "rejected-client",
				errorCode: "insufficient_allowance" as const,
			},
		]);
		const openBuy = {
			id: "open-buy",
			runId: "open-run",
			clientOrderId: "open-client",
			orderId: "open-order",
			conditionId: "condition",
			tokenId: "token",
			cohortKey: "cohort",
			marketId: "prediction-market:polymarket:condition",
			outcome: "0",
			shares: 2,
			filledShares: 0,
			notionalUsdc: 1,
			limitPrice: 0.5,
			status: "open",
		};
		const loadPlannerState = vi.fn(async () => ({
			cohorts: [],
			openBuyOrders: [
				{
					orderId: "open-order",
					conditionId: "condition",
					tokenId: "token",
					cohortId: "cohort",
					remainingShares: 2,
					reservedUsdc: 1,
					limitPrice: 0.5,
				},
			],
			activeBuys: [openBuy],
		}));
		const cancelBuy = vi.fn(async () => undefined);
		const getBuy = vi
			.fn()
			.mockResolvedValueOnce({
				found: {
					order_id: "open-order",
					client_order_id: "open-client",
					status: "open",
					submitted_at: "2026-10-08T00:00:00.000Z",
				},
			})
			.mockResolvedValueOnce({
				found: {
					order_id: "open-order",
					client_order_id: "open-client",
					status: "canceled",
					submitted_at: "2026-10-08T00:00:00.000Z",
				},
			});
		const markCancelConfirmed = vi.fn(async () => undefined);
		const persistPlan = vi.fn(async () => ({
			runId: "safety-run",
			buys: [],
			cancellations: [
				{
					id: "cancel-action",
					orderId: "open-order",
					relatedBuyActionId: "open-buy",
				},
			],
		}));
		const never = new Promise<number>(() => undefined);
		const databaseCause = Object.assign(
			new Error("violates check constraint"),
			{ code: "23514" },
		);
		const repairTargetWalletLineage = vi.fn(async () => {
			throw new Error("Failed query", { cause: databaseCause });
		});
		const loggerWarn = vi.fn();
		const actorLogger = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: loggerWarn,
			error: vi.fn(),
			child() {
				return this;
			},
		};
		const loggerChild = vi.fn(() => actorLogger);
		const handle = startPositionGapActor({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row",
			isAssignmentCurrent: vi.fn(async () => true),
			scope: {
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "target",
			},
			targetWallet: "0x1111111111111111111111111111111111111111",
			configRevision: "revision",
			ratio: 1,
			positionGapBudgetGroup: {
				positionGapTargetCount: 1,
				explicitBudgetTotalUsdc: 10,
				automaticTargetCount: 0,
				unbudgetedTargetCount: 0,
			},
			source: {
				fetchSince: vi.fn(),
				subscribeWake: vi.fn(() => () => undefined),
			},
			refresh: {} as never,
			store: {
				recoverSubmittingAsAmbiguous: vi.fn(() => never),
				repairTargetWalletLineage,
				recoverKnownRejectedAmbiguities,
				loadPlannerState,
				loadOrderBindings: vi.fn(
					async () =>
						new Map([
							["open-client", { mode: "paper" as const, status: "open" }],
						]),
				),
				loadAccountBuyExposure: vi.fn(async () => [
					{
						clientOrderId: "open-client",
						orderId: "open-order",
						mode: "paper" as const,
						conditionId: "condition",
						tokenId: "token",
						remainingShares: 1,
					},
				]),
				reconcileLedgerTerminals: vi.fn(async () => 0),
				loadLastSnapshot: vi.fn(async () => snapshot),
				persistPlan,
				markPlacementReceipt: vi.fn(async () => undefined),
				markCancelConfirmed,
				finishRun: vi.fn(async () => undefined),
			} as never,
			ledger: {
				markOrderId: vi.fn(async () => undefined),
				markCanceled: vi.fn(async () => undefined),
			} as never,
			getExecutionMode: vi.fn(async () => "paper" as const),
			executionForMode: () => ({
				placeBuy: vi.fn(),
				cancelBuy,
				getBuy,
				getMarketConstraints: vi.fn(),
				listOpenOrders: vi.fn(async () => []),
			}),
			fillEvidence: {
				getWalletAddress: vi.fn(),
				listActivity: vi.fn(),
				listPositions: vi.fn(),
			},
			getWalletCashUsdc: vi.fn(async () => 20),
			getTargetCashUsdc: vi.fn(async () => ({
				pusdUsdc: 0,
				usdcEUsdc: 0,
				observedBlock: 1,
			})),
			getAuthoritativeHoldings: vi.fn(),
			publishTargetSnapshot: vi.fn(async (targetSnapshot) => ({
				applied: true,
				positions: targetSnapshot.conditions.length,
				snapshotId: targetSnapshot.snapshotId,
			})),
			logger: { ...actorLogger, child: loggerChild },
			setInterval: vi.fn(() => 1 as never),
			clearInterval: vi.fn(),
		});

		await expect(handle.stop()).resolves.toBeUndefined();
		expect(recoverKnownRejectedAmbiguities).toHaveBeenCalledOnce();
		expect(repairTargetWalletLineage).toHaveBeenCalledWith(
			{
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "target",
			},
			"0x1111111111111111111111111111111111111111",
			"paper",
		);
		expect(loggerWarn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.position_gap.v3.target_lineage_repair_failed",
				err: "Failed query",
				err_cause: "violates check constraint",
				err_code: "23514",
			}),
			expect.any(String),
		);
		expect(loggerChild).toHaveBeenCalledWith({
			billing_account_id: "billing-account",
			target_id: "target",
			target_row_id: "target-row",
			assignment_id: "target-row:revision",
		});
		expect(cancelBuy).toHaveBeenCalledWith("open-order");
		expect(markCancelConfirmed).toHaveBeenCalledWith("cancel-action");
		expect(
			recoverKnownRejectedAmbiguities.mock.invocationCallOrder[0],
		).toBeLessThan(cancelBuy.mock.invocationCallOrder[0] ?? 0);
	});

	it("refuses to plan when the durable assignment revision is retired", async () => {
		const isAssignmentCurrent = vi.fn(async () => false);
		const loadPlannerState = vi.fn(async () => ({
			cohorts: [],
			openBuyOrders: [],
			activeBuys: [],
		}));
		const refreshFull = vi.fn();
		const placeBuy = vi.fn();
		const loggerWarn = vi.fn();
		const actorLogger = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: loggerWarn,
			error: vi.fn(),
			child() {
				return this;
			},
		};
		const handle = startPositionGapActor({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row",
			isAssignmentCurrent,
			scope: {
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "wallet-derived-target",
			},
			targetWallet: "0x1111111111111111111111111111111111111111",
			configRevision: "revision",
			ratio: 1,
			positionGapBudgetGroup: {
				positionGapTargetCount: 1,
				explicitBudgetTotalUsdc: 10,
				automaticTargetCount: 0,
				unbudgetedTargetCount: 0,
			},
			source: { fetchSince: vi.fn() },
			refresh: { refreshFull, readFresh: vi.fn() } as never,
			store: {
				recoverSubmittingAsAmbiguous: vi.fn(async () => 0),
				loadPlannerState,
			} as never,
			ledger: {} as never,
			getExecutionMode: vi.fn(async () => "paper" as const),
			executionForMode: () => ({ placeBuy }) as never,
			fillEvidence: {} as never,
			getWalletCashUsdc: vi.fn(),
			getTargetCashUsdc: vi.fn(),
			getAuthoritativeHoldings: vi.fn(),
			publishTargetSnapshot: vi.fn(),
			logger: {
				...actorLogger,
				child: vi.fn(() => actorLogger),
			},
			setInterval: vi.fn(() => 1 as never),
			clearInterval: vi.fn(),
		});

		await vi.waitFor(() => expect(loadPlannerState).toHaveBeenCalledOnce());
		expect(isAssignmentCurrent).toHaveBeenCalledOnce();
		expect(refreshFull).not.toHaveBeenCalled();
		expect(placeBuy).not.toHaveBeenCalled();
		expect(loggerWarn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.mirror.assignment_retired",
				outcome: "skipped",
				reason: "assignment_retired",
				stage: "reconcile_entry",
			}),
			expect.any(String),
		);
		void handle;
	});

	it("does not publish target facts after the assignment retires during refresh", async () => {
		const isAssignmentCurrent = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const emptyRuntime = {
			cohorts: [],
			openBuyOrders: [],
			activeBuys: [],
			provisionalFilledHoldings: [],
		};
		const publishTargetSnapshot = vi.fn();
		const loggerInfo = vi.fn();
		const loggerWarn = vi.fn();
		const handle = startPositionGapActor({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row",
			isAssignmentCurrent,
			scope: {
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "wallet-derived-target",
			},
			targetWallet: "0x1111111111111111111111111111111111111111",
			configRevision: "revision",
			ratio: 1,
			positionGapBudgetGroup: {
				positionGapTargetCount: 1,
				explicitBudgetTotalUsdc: 10,
				automaticTargetCount: 0,
				unbudgetedTargetCount: 0,
			},
			source: { fetchSince: vi.fn() },
			refresh: {
				refreshFull: vi.fn(async () => ({ published: true, snapshot })),
				readFresh: vi.fn(() => snapshot),
			} as never,
			store: {
				recoverSubmittingAsAmbiguous: vi.fn(async () => 0),
				recoverKnownRejectedAmbiguities: vi.fn(async () => []),
				repairTargetWalletLineage: vi.fn(async () => undefined),
				loadPlannerState: vi.fn(async () => emptyRuntime),
				loadOrderBindings: vi.fn(async () => new Map()),
				reconcileLedgerTerminals: vi.fn(async () => 0),
				releaseTerminalExposure: vi.fn(async () => undefined),
			} as never,
			ledger: {} as never,
			getExecutionMode: vi.fn(async () => "paper" as const),
			executionForMode: vi.fn(() => ({}) as never),
			fillEvidence: {} as never,
			getWalletCashUsdc: vi.fn(),
			getTargetCashUsdc: vi.fn(),
			getAuthoritativeHoldings: vi.fn(),
			publishTargetSnapshot,
			logger: {
				debug: vi.fn(),
				info: loggerInfo,
				warn: loggerWarn,
				error: vi.fn(),
				child() {
					return this;
				},
			},
			now: () => 2,
			setInterval: vi.fn(() => 1 as never),
			clearInterval: vi.fn(),
		});

		await vi.waitFor(() =>
			expect(loggerWarn).toHaveBeenCalledWith(
				expect.objectContaining({
					event: "poly.mirror.assignment_retired",
					stage: "before_target_snapshot_publish",
				}),
				expect.any(String),
			),
		);
		expect(isAssignmentCurrent).toHaveBeenCalledTimes(2);
		expect(publishTargetSnapshot).not.toHaveBeenCalled();
		expect(loggerInfo).not.toHaveBeenCalled();
		void handle;
	});

	it("halts a zero-intent run when its assignment retires after persistence", async () => {
		const isAssignmentCurrent = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const emptyRuntime = {
			cohorts: [],
			openBuyOrders: [],
			activeBuys: [],
			provisionalFilledHoldings: [],
		};
		const persistPlan = vi.fn(async () => ({
			runId: "zero-intent-run",
			buys: [],
			cancellations: [],
		}));
		const finishRun = vi.fn(async () => undefined);
		const recordDecision = vi.fn();
		const placeBuy = vi.fn();
		const publishTargetSnapshot = vi.fn(async (targetSnapshot) => ({
			applied: true,
			positions: targetSnapshot.conditions.length,
			snapshotId: targetSnapshot.snapshotId,
		}));
		const handle = startPositionGapActor({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row",
			isAssignmentCurrent,
			scope: {
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "wallet-derived-target",
			},
			targetWallet: "0x1111111111111111111111111111111111111111",
			configRevision: "revision",
			ratio: 1,
			positionGapBudgetGroup: {
				positionGapTargetCount: 1,
				explicitBudgetTotalUsdc: 10,
				automaticTargetCount: 0,
				unbudgetedTargetCount: 0,
			},
			source: { fetchSince: vi.fn() },
			refresh: {
				refreshFull: vi.fn(async () => ({ published: true, snapshot })),
				readFresh: vi.fn(() => snapshot),
			} as never,
			store: {
				recoverSubmittingAsAmbiguous: vi.fn(async () => 0),
				recoverKnownRejectedAmbiguities: vi.fn(async () => []),
				repairTargetWalletLineage: vi.fn(async () => undefined),
				loadPlannerState: vi.fn(async () => emptyRuntime),
				loadOrderBindings: vi.fn(async () => new Map()),
				reconcileLedgerTerminals: vi.fn(async () => 0),
				releaseTerminalExposure: vi.fn(async () => undefined),
				loadLastSnapshot: vi.fn(async () => snapshot),
				loadCohorts: vi.fn(async () => []),
				activeReservationTotals: vi.fn(async () => ({
					budgetUsdc: 0,
					cashGuardAtomicForAccount: 0n,
				})),
				loadConfirmedCapacity: vi.fn(async () => ({
					dailyHeadroomUsdc: 100,
					perOrderUsdc: 100,
					remainingIntentCount: 8,
				})),
				loadAccountBuyExposure: vi.fn(async () => []),
				persistPlan,
				finishRun,
			} as never,
			ledger: {
				forTenant: vi.fn(() => ({ recordDecision })),
			} as never,
			getExecutionMode: vi.fn(async () => "paper" as const),
			executionForMode: () =>
				({
					placeBuy,
					getMarketConstraints: vi.fn(),
					listOpenOrders: vi.fn(async () => []),
				}) as never,
			fillEvidence: {} as never,
			getWalletCashUsdc: vi.fn(async () => 10),
			getTargetCashUsdc: vi.fn(async () => ({
				pusdUsdc: 10,
				usdcEUsdc: 0,
				observedBlock: 1,
			})),
			getAuthoritativeHoldings: vi.fn(async () => ({
				holdings: [],
				tokenAliases: [],
				observedBlock: 1,
			})),
			publishTargetSnapshot,
			logger: {
				debug: vi.fn(),
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				child() {
					return this;
				},
			},
			now: () => 2,
			setInterval: vi.fn(() => 1 as never),
			clearInterval: vi.fn(),
		});

		await vi.waitFor(() =>
			expect(finishRun).toHaveBeenCalledWith(
				"zero-intent-run",
				"halted",
				"assignment_retired",
			),
		);
		expect(isAssignmentCurrent).toHaveBeenCalledTimes(5);
		expect(publishTargetSnapshot).toHaveBeenCalledOnce();
		expect(persistPlan).toHaveBeenCalledOnce();
		expect(recordDecision).not.toHaveBeenCalled();
		expect(placeBuy).not.toHaveBeenCalled();
		void handle;
	});

	it("plans from a snapshot recovered from stored input but never publishes it as target facts", async () => {
		const emptyRuntime = {
			cohorts: [],
			openBuyOrders: [],
			activeBuys: [],
			provisionalFilledHoldings: [],
		};
		const persistPlan = vi.fn(async () => ({
			runId: "recovered-run",
			inputSnapshotReused: false,
			buys: [],
			cancellations: [],
		}));
		const loadLastSnapshot = vi.fn(async () => snapshot);
		const publishTargetSnapshot = vi.fn();
		const handle = startPositionGapActor({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row",
			isAssignmentCurrent: vi.fn(async () => true),
			scope: {
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "wallet-derived-target",
			},
			targetWallet: "0x1111111111111111111111111111111111111111",
			configRevision: "revision",
			ratio: 1,
			positionGapBudgetGroup: {
				positionGapTargetCount: 1,
				explicitBudgetTotalUsdc: 10,
				automaticTargetCount: 0,
				unbudgetedTargetCount: 0,
			},
			source: { fetchSince: vi.fn() },
			// The provider has nothing fresh and every refresh fails, so the only
			// snapshot left is the one rebuilt from the stored input.
			refresh: {
				refreshFull: vi.fn(async () => ({
					published: false,
					reason: "upstream",
					retainedSnapshotId: null,
				})),
				readFresh: vi.fn(() => null),
			} as never,
			store: {
				recoverSubmittingAsAmbiguous: vi.fn(async () => 0),
				recoverKnownRejectedAmbiguities: vi.fn(async () => []),
				repairTargetWalletLineage: vi.fn(async () => undefined),
				loadPlannerState: vi.fn(async () => emptyRuntime),
				loadOrderBindings: vi.fn(async () => new Map()),
				reconcileLedgerTerminals: vi.fn(async () => 0),
				releaseTerminalExposure: vi.fn(async () => undefined),
				loadLastSnapshot,
				loadCohorts: vi.fn(async () => []),
				activeReservationTotals: vi.fn(async () => ({
					budgetUsdc: 0,
					cashGuardAtomicForAccount: 0n,
				})),
				loadConfirmedCapacity: vi.fn(async () => ({
					dailyHeadroomUsdc: 100,
					perOrderUsdc: 100,
					remainingIntentCount: 8,
				})),
				loadAccountBuyExposure: vi.fn(async () => []),
				persistPlan,
				finishRun: vi.fn(async () => undefined),
			} as never,
			ledger: {
				forTenant: vi.fn(() => ({ recordDecision: vi.fn() })),
			} as never,
			getExecutionMode: vi.fn(async () => "paper" as const),
			executionForMode: () =>
				({
					placeBuy: vi.fn(),
					getMarketConstraints: vi.fn(),
					listOpenOrders: vi.fn(async () => []),
				}) as never,
			fillEvidence: {} as never,
			getWalletCashUsdc: vi.fn(async () => 10),
			getTargetCashUsdc: vi.fn(async () => ({
				pusdUsdc: 10,
				usdcEUsdc: 0,
				observedBlock: 1,
			})),
			getAuthoritativeHoldings: vi.fn(async () => ({
				holdings: [],
				tokenAliases: [],
				observedBlock: 1,
			})),
			publishTargetSnapshot,
			logger: {
				debug: vi.fn(),
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				child() {
					return this;
				},
			},
			now: () => 2,
			setInterval: vi.fn(() => 1 as never),
			clearInterval: vi.fn(),
		});

		// The first reconcile has no snapshot at all and only recovers one.
		await vi.waitFor(() => expect(loadLastSnapshot).toHaveBeenCalledOnce());
		// The next reconcile plans from it.
		handle.wake("config");
		await vi.waitFor(() => expect(persistPlan).toHaveBeenCalledOnce());
		expect(publishTargetSnapshot).not.toHaveBeenCalled();
	});

	it("fails closed with a stable code when assignment liveness is unavailable", async () => {
		const isAssignmentCurrent = vi.fn(async () => {
			throw new Error("database detail must not leak");
		});
		const refreshFull = vi.fn();
		const placeBuy = vi.fn();
		const loggerError = vi.fn();
		const actorLogger = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: loggerError,
			child() {
				return this;
			},
		};
		const handle = startPositionGapActor({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row",
			isAssignmentCurrent,
			scope: {
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "wallet-derived-target",
			},
			targetWallet: "0x1111111111111111111111111111111111111111",
			configRevision: "revision",
			ratio: 1,
			positionGapBudgetGroup: {
				positionGapTargetCount: 1,
				explicitBudgetTotalUsdc: 10,
				automaticTargetCount: 0,
				unbudgetedTargetCount: 0,
			},
			source: { fetchSince: vi.fn() },
			refresh: { refreshFull, readFresh: vi.fn() } as never,
			store: {
				recoverSubmittingAsAmbiguous: vi.fn(async () => 0),
			} as never,
			ledger: {} as never,
			getExecutionMode: vi.fn(async () => "paper" as const),
			executionForMode: () => ({ placeBuy }) as never,
			fillEvidence: {} as never,
			getWalletCashUsdc: vi.fn(),
			getTargetCashUsdc: vi.fn(),
			getAuthoritativeHoldings: vi.fn(),
			publishTargetSnapshot: vi.fn(),
			logger: {
				...actorLogger,
				child: vi.fn(() => actorLogger),
			},
			setInterval: vi.fn(() => 1 as never),
			clearInterval: vi.fn(),
		});

		await vi.waitFor(() => expect(loggerError).toHaveBeenCalledOnce());
		expect(refreshFull).not.toHaveBeenCalled();
		expect(placeBuy).not.toHaveBeenCalled();
		expect(loggerError).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.mirror.assignment_retired",
				outcome: "error",
				reason: "assignment_liveness_unavailable",
				errorCode: "assignment_liveness_unavailable",
				stage: "reconcile_entry",
			}),
			expect.any(String),
		);
		expect(JSON.stringify(loggerError.mock.calls)).not.toContain(
			"database detail must not leak",
		);
		void handle;
	});

	describe("failure backoff (bug.5051)", () => {
		function startBackoffActor(options: {
			getExecutionMode: () => Promise<"live" | "paper">;
			readFresh: () => TargetBookSnapshotV1 | undefined;
			loadPlannerState?: () => Promise<unknown>;
			getNowMs: () => number;
		}) {
			const intervals: (() => void)[] = [];
			const timeouts: { callback: () => void; delayMs: number }[] = [];
			const loggerError = vi.fn();
			const actorLogger = {
				debug: vi.fn(),
				info: vi.fn(),
				warn: vi.fn(),
				error: loggerError,
				child() {
					return this;
				},
			};
			const handle = startPositionGapActor({
				implementationRevision: "0123456789abcdef0123456789abcdef01234567",
				targetRowId: "target-row",
				isAssignmentCurrent: vi.fn(async () => true),
				scope: {
					billingAccountId: "billing-account",
					createdByUserId: "user",
					targetId: "wallet-derived-target",
				},
				targetWallet: "0x1111111111111111111111111111111111111111",
				configRevision: "revision",
				ratio: 1,
				positionGapBudgetGroup: {
					positionGapTargetCount: 1,
					explicitBudgetTotalUsdc: 10,
					automaticTargetCount: 0,
					unbudgetedTargetCount: 0,
				},
				source: { fetchSince: vi.fn() },
				refresh: {
					refreshFull: vi.fn(),
					readFresh: vi.fn(options.readFresh),
				} as never,
				store: {
					recoverSubmittingAsAmbiguous: vi.fn(async () => 0),
					loadPlannerState: options.loadPlannerState ?? vi.fn(),
				} as never,
				ledger: {} as never,
				getExecutionMode: options.getExecutionMode,
				executionForMode: vi.fn(() => ({}) as never),
				fillEvidence: {} as never,
				getWalletCashUsdc: vi.fn(),
				getTargetCashUsdc: vi.fn(),
				getAuthoritativeHoldings: vi.fn(),
				publishTargetSnapshot: vi.fn(),
				logger: { ...actorLogger, child: vi.fn(() => actorLogger) },
				now: options.getNowMs,
				setInterval: vi.fn((callback: () => void) => {
					intervals.push(callback);
					return intervals.length as never;
				}) as never,
				clearInterval: vi.fn(),
				setTimeout: vi.fn((callback: () => void, delayMs?: number) => {
					timeouts.push({ callback, delayMs: delayMs ?? 0 });
					return timeouts.length as never;
				}) as never,
				clearTimeout: vi.fn(),
			});
			return { handle, intervals, timeouts, loggerError };
		}

		it("backs off failed runs, retries the failed batch's reasons, and lets config bypass", async () => {
			let nowMs = 1_000_000;
			const getExecutionMode = vi.fn(async (): Promise<"live" | "paper"> => {
				throw new Error("canceling statement due to statement timeout");
			});
			const { handle, intervals, timeouts, loggerError } = startBackoffActor({
				getExecutionMode,
				readFresh: () => ({ ...snapshot, expiresAtMs: 2_000_000 }),
				getNowMs: () => nowMs,
			});

			// Activation run fails -> 15s backoff window, logged, retry scheduled.
			await vi.waitFor(() => expect(loggerError).toHaveBeenCalledTimes(1));
			expect(loggerError).toHaveBeenLastCalledWith(
				expect.objectContaining({
					event: "poly.position_gap.v3.run_failed",
					consecutive_failures: 1,
					backoff_ms: 15_000,
				}),
				expect.any(String),
			);
			expect(timeouts).toHaveLength(1);
			expect(timeouts[0]?.delayMs).toBe(15_000);

			// Timer, periodic and wake events inside the window are deferred behind
			// that ONE timeout; the fresh snapshot means the timer safety pass
			// has nothing to cancel and no reconcile runs.
			intervals[0]?.();
			intervals[1]?.();
			handle.wake("target_activity");
			await Promise.resolve();
			await Promise.resolve();
			expect(getExecutionMode).toHaveBeenCalledTimes(1);
			expect(timeouts).toHaveLength(1);

			// Window elapses: one retry runs carrying the FAILED batch's own reason
			// (activation) plus the deferred wakes, and fails with a doubled window.
			nowMs += 15_000;
			timeouts[0]?.callback();
			await vi.waitFor(() => expect(loggerError).toHaveBeenCalledTimes(2));
			expect(getExecutionMode).toHaveBeenCalledTimes(2);
			expect(loggerError).toHaveBeenLastCalledWith(
				expect.objectContaining({
					consecutive_failures: 2,
					backoff_ms: 30_000,
					reasons: expect.arrayContaining([
						"activation",
						"timer",
						"target_activity",
					]),
				}),
				expect.any(String),
			);

			// Operator intent (config) bypasses the backoff window, and when that
			// batch fails its `config` reason is retried after the next window.
			handle.wake("config");
			await vi.waitFor(() => expect(getExecutionMode).toHaveBeenCalledTimes(3));
			await vi.waitFor(() => expect(loggerError).toHaveBeenCalledTimes(3));
			nowMs += 60_000;
			timeouts[timeouts.length - 1]?.callback();
			await vi.waitFor(() => expect(loggerError).toHaveBeenCalledTimes(4));
			expect(loggerError).toHaveBeenLastCalledWith(
				expect.objectContaining({
					reasons: expect.arrayContaining(["config"]),
				}),
				expect.any(String),
			);
		});

		it("a timer inside the backoff window still cancels on a stale snapshot without reconciling", async () => {
			const nowMs = 1_000_000;
			const getExecutionMode = vi.fn(async (): Promise<"live" | "paper"> => {
				throw new Error("canceling statement due to statement timeout");
			});
			const loadPlannerState = vi.fn(async () => ({
				cohorts: [],
				openBuyOrders: [],
				activeBuys: [],
				provisionalFilledHoldings: [],
			}));
			const { intervals, timeouts, loggerError } = startBackoffActor({
				getExecutionMode,
				// Expired relative to getNowMs, and nothing retained.
				readFresh: () => undefined,
				loadPlannerState,
				getNowMs: () => nowMs,
			});

			await vi.waitFor(() => expect(loggerError).toHaveBeenCalledTimes(1));
			expect(loadPlannerState).not.toHaveBeenCalled();
			expect(timeouts[0]?.delayMs).toBe(15_000);

			intervals[0]?.();
			await vi.waitFor(() => expect(loadPlannerState).toHaveBeenCalledOnce());
			// Safety pass only: no new reconcile, no new failure, backoff intact.
			expect(getExecutionMode).toHaveBeenCalledTimes(1);
			expect(loggerError).toHaveBeenCalledTimes(1);
			expect(timeouts).toHaveLength(1);
		});
	});
});

describe("position-gap actor market entry (story.5035)", () => {
	const marketSnapshot: TargetBookSnapshotV1 = {
		...snapshot,
		snapshotId: "snapshot-entry",
		expiresAtMs: Date.parse("2026-10-08T00:10:00.000Z"),
		refreshStats: { ...snapshot.refreshStats, conditionCount: 1 },
		conditions: [
			{
				conditionId: "condition-entry",
				eventSlug: "event-entry",
				status: "OPEN",
				redeemable: false,
				endDate: null,
				negativeRisk: false,
				tokens: [
					{
						tokenId: "entry-yes",
						oppositeTokenId: "entry-no",
						outcomeIndex: 0,
						shares: 1_000,
						markPrice: 0.5,
						averagePrice: 0.5,
					},
					{
						tokenId: "entry-no",
						oppositeTokenId: "entry-yes",
						outcomeIndex: 1,
						shares: 0,
						markPrice: 0.5,
						averagePrice: 0.5,
					},
				],
			},
		],
	};

	it("records the entry with its BUYs in one saved plan, logs each market decision once per change, and adds nothing on an unchanged tick", async () => {
		const calls: string[] = [];
		const savedPlans: Array<{
			cohortCreations: Array<Record<string, unknown>>;
			buys: Array<{ cohortKey: string }>;
		}> = [];
		let durableCohorts: unknown[] = [];
		const persistPlan = vi.fn(async (input: (typeof savedPlans)[number]) => {
			calls.push("persistPlan");
			savedPlans.push(input);
			// The store committed the entry rows; this test reserves no BUY, so
			// nothing reaches the venue.
			durableCohorts = [
				...durableCohorts,
				...input.cohortCreations.map((creation) => ({
					id: creation.cohortKey,
					cohortKey: creation.cohortKey,
					sourceKind: creation.sourceKind,
					conditionId: creation.conditionId,
					tokenId: creation.tokenId,
					marketId: creation.marketId,
					outcome: creation.outcome,
					targetDeltaShares: creation.targetDeltaShares,
					scaleAtCreation: creation.scaleAtCreation,
					allowedMirrorShares: creation.allowedMirrorShares,
					benchmarkTargetVwap: creation.benchmarkTargetVwap,
					acquiredShares: creation.allowedMirrorShares,
					openOrderShares: 0,
					remainingShares: 0,
					createdAtMs: creation.createdAtMs,
					marketKey: (creation.provenance as { market_key: string }).market_key,
				})),
			];
			return {
				runId: `run-${savedPlans.length}`,
				buys: [],
				cancellations: [],
			};
		});
		const placeBuy = vi.fn(async () => {
			calls.push("placeBuy");
			throw new Error("no placement expected");
		});
		const info = vi.fn();
		const logger = {
			debug: vi.fn(),
			info,
			warn: vi.fn(),
			error: vi.fn(),
			child() {
				return this;
			},
		};
		const emptyRuntime = {
			cohorts: [],
			openBuyOrders: [],
			activeBuys: [],
			provisionalFilledHoldings: [],
		};
		const handle = startPositionGapActor({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row",
			isAssignmentCurrent: vi.fn(async () => true),
			scope: {
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "wallet-derived-target",
			},
			targetWallet: "0x1111111111111111111111111111111111111111",
			configRevision: "revision",
			ratio: 0.02,
			positionGapBudgetGroup: {
				positionGapTargetCount: 1,
				explicitBudgetTotalUsdc: 0,
				automaticTargetCount: 1,
				unbudgetedTargetCount: 0,
			},
			source: { fetchSince: vi.fn() },
			refresh: {
				refreshFull: vi.fn(async () => ({
					published: true,
					snapshot: marketSnapshot,
				})),
				readFresh: vi.fn(() => marketSnapshot),
			} as never,
			store: {
				recoverSubmittingAsAmbiguous: vi.fn(async () => 0),
				recoverKnownRejectedAmbiguities: vi.fn(async () => []),
				repairTargetWalletLineage: vi.fn(async () => undefined),
				loadPlannerState: vi.fn(async () => emptyRuntime),
				loadOrderBindings: vi.fn(async () => new Map()),
				reconcileLedgerTerminals: vi.fn(async () => 0),
				releaseTerminalExposure: vi.fn(async () => undefined),
				loadLastSnapshot: vi.fn(async () => marketSnapshot),
				loadCohorts: vi.fn(async () => durableCohorts),
				activeReservationTotals: vi.fn(async () => ({
					budgetUsdc: 0,
					cashGuardAtomicForAccount: 0n,
				})),
				loadConfirmedCapacity: vi.fn(async () => ({
					dailyHeadroomUsdc: 100,
					perOrderUsdc: 100,
					remainingIntentCount: 8,
				})),
				loadAccountBuyExposure: vi.fn(async () => []),
				persistPlan,
				finishRun: vi.fn(async () => undefined),
			} as never,
			ledger: {
				forTenant: vi.fn(() => ({ recordDecision: vi.fn() })),
			} as never,
			getExecutionMode: vi.fn(async () => "paper" as const),
			executionForMode: () =>
				({
					placeBuy,
					getMarketConstraints: vi.fn(async () => ({
						minShares: 5,
						minUsdcNotional: 1,
						tickSize: 0.01,
					})),
					listOpenOrders: vi.fn(async () => []),
				}) as never,
			fillEvidence: {} as never,
			getWalletCashUsdc: vi.fn(async () => 100),
			getTargetCashUsdc: vi.fn(async () => ({
				pusdUsdc: 0,
				usdcEUsdc: 0,
				observedBlock: 1,
			})),
			getAuthoritativeHoldings: vi.fn(async () => ({
				holdings: [
					{ conditionId: "condition-entry", tokenId: "entry-yes", shares: 0 },
					{ conditionId: "condition-entry", tokenId: "entry-no", shares: 0 },
				],
				tokenAliases: [
					{
						conditionId: "condition-entry",
						sourceTokenId: "entry-yes",
						canonicalTokenId: "entry-yes",
					},
					{
						conditionId: "condition-entry",
						sourceTokenId: "entry-no",
						canonicalTokenId: "entry-no",
					},
				],
				observedBlock: 1,
			})),
			publishTargetSnapshot: vi.fn(async () => ({
				applied: true,
				positions: 1,
				snapshotId: "snapshot-entry",
			})),
			logger,
			now: () => Date.parse("2026-10-08T00:00:01.000Z"),
			setInterval: vi.fn(() => 1 as never),
			clearInterval: vi.fn(),
		});
		const marketLogs = () =>
			info.mock.calls
				.map(([fields]) => fields as { event?: string; reason?: string })
				.filter(
					(fields) => fields.event === "poly.position_gap.market_decision",
				)
				.map((fields) => fields.reason);

		await vi.waitFor(() => expect(persistPlan).toHaveBeenCalledTimes(1));
		const [entryPlan] = savedPlans;
		const entryKeys = (entryPlan?.cohortCreations ?? [])
			.filter((creation) => creation.sourceKind === "market_entry")
			.map((creation) => creation.cohortKey);
		// The entry rows travel in the same saved plan (one run transaction) as the
		// BUYs that spend them; nothing is placed before the store commits.
		expect(entryKeys).toHaveLength(1);
		expect(
			(
				(entryPlan as unknown as { plan: { intents: { cohortId: string }[] } })
					.plan.intents ?? []
			).map((intent) => intent.cohortId),
		).toEqual(entryKeys);
		expect(calls).toEqual(["persistPlan"]);
		expect(marketLogs()).toEqual(["market_entered"]);

		handle.wake("config");
		await vi.waitFor(() => expect(persistPlan).toHaveBeenCalledTimes(2));
		handle.wake("config");
		await vi.waitFor(() => expect(persistPlan).toHaveBeenCalledTimes(3));

		// The entered (and here fully acquired) market is followed: no second
		// entry row, no new BUY, and one more log line only for the change.
		for (const later of savedPlans.slice(1)) {
			expect(later.cohortCreations).toEqual([]);
			expect(
				(later as unknown as { plan: { intents: unknown[] } }).plan.intents,
			).toEqual([]);
		}
		expect(marketLogs()).toEqual(["market_entered", "market_followed"]);
		expect(placeBuy).not.toHaveBeenCalled();
		await handle.stop();
	});
});
