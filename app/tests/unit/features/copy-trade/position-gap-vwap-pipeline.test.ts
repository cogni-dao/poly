// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	type Fill,
	type LoggerPort,
	noopMetrics,
	type OrderReceipt,
} from "@cogni/poly-market-provider";
import { describe, expect, it, vi } from "vitest";
import { buildMirrorTargetConfig } from "@/bootstrap/jobs/copy-trade-mirror.job";
import { runMirrorTick } from "@/features/copy-trade/mirror-pipeline";
import type {
	TargetConditionPositionView,
	TargetPositionRead,
} from "@/features/copy-trade/types";
import { createOrderLedger } from "@/features/trading/order-ledger";
import type {
	OpenOrderRow,
	OrderLedger,
	TenantOrderLedger,
	TenantScopedRecordDecisionInput,
} from "@/features/trading/order-ledger.types";

const buyFill: Fill = {
	target_wallet: "0x2005d16a00000000000000000000000000000000",
	fill_id: "chain:position-gap-vwap",
	source: "chain",
	market_id: "prediction-market:polymarket:condition",
	outcome: "YES",
	side: "BUY",
	price: 0.5064,
	size_usdc: 50,
	observed_at: "2026-10-07T00:00:00.000Z",
	attributes: {
		asset: "101",
		condition_id: "condition",
		end_date: "2027-10-07T00:00:00.000Z",
	},
};

const target = buildMirrorTargetConfig({
	targetWallet: buyFill.target_wallet,
	billingAccountId: "billing-1",
	createdByUserId: "user-1",
	sizingPolicyKind: "position_gap",
});

const minBetTarget = buildMirrorTargetConfig({
	targetWallet: buyFill.target_wallet,
	billingAccountId: "billing-1",
	createdByUserId: "user-1",
	sizingPolicyKind: "min_bet",
});

const expiredFill: Fill = {
	...buyFill,
	attributes: { ...buyFill.attributes, end_date: "2026-10-06T00:00:00.000Z" },
};

/** A Data API fallback read of a condition view (the legacy per-fill path). */
function fallbackRead(view: TargetConditionPositionView): TargetPositionRead {
	return {
		view,
		source: "fallback",
		book_age_ms: null,
		book_rows_after_fill: null,
		book_unavailable_reason: null,
	};
}

function recordingLogger(entries: Record<string, unknown>[]) {
	const build = (bindings: Record<string, unknown>): LoggerPort => ({
		debug(obj) {
			entries.push({ ...bindings, ...obj });
		},
		info(obj) {
			entries.push({ ...bindings, ...obj });
		},
		warn(obj) {
			entries.push({ ...bindings, ...obj });
		},
		error(obj) {
			entries.push({ ...bindings, ...obj });
		},
		child(childBindings) {
			return build({ ...bindings, ...childBindings });
		},
	});
	return build({});
}

function ledgerHarness(openOrders: OpenOrderRow[] = []) {
	const decisions: TenantScopedRecordDecisionInput[] = [];
	// Use the actual persistence guard, with only the database writer stubbed.
	// Every pipeline decision retains its real canonical token-bearing snapshot.
	const writes: Record<string, unknown>[] = [];
	const decisionLedger = createOrderLedger({
		db: {
			insert: () => ({
				values: (value: Record<string, unknown>) => {
					writes.push(value);
					return { onConflictDoNothing: async () => undefined };
				},
			}),
			select: () => ({
				from: () => ({
					where: () => ({ limit: async () => [{}] }),
				}),
			}),
		} as unknown as Parameters<typeof createOrderLedger>[0]["db"],
		logger: recordingLogger([]) as unknown as Parameters<
			typeof createOrderLedger
		>[0]["logger"],
		resolveExecutionMode: async () => "paper",
	});
	const insertPending = vi.fn<TenantOrderLedger["insertPending"]>(async () =>
		Promise.resolve("paper"),
	);
	const markOrderId = vi.fn(async () => undefined);
	const markError = vi.fn(async () => undefined);
	const markCanceled = vi.fn(async () => undefined);
	const updateStatus = vi.fn(async () => undefined);
	const tenant: TenantOrderLedger = {
		snapshotState: async () => ({
			today_spent_usdc: 0,
			fills_last_hour: 0,
			already_placed_ids: [],
			placed_fill_ids: [],
			position_aggregates: [],
		}),
		cumulativeIntentForMarketToken: async () => 0,
		insertPending,
		claimPending: async () => ({ inserted: true, mode: "paper" }),
		readOperation: async () => null,
		markReceipt: async () => {},
		hasOpenForMarket: async () => false,
		findOpenForMarket: async (args) =>
			openOrders.filter(
				(row) =>
					row.target_id === args.target_id &&
					row.market_id === args.market_id &&
					(!("token_id" in args) || row.token_id === args.token_id),
			),
		findOpenForMarketSafetyCancellation: async () => openOrders,
		marketExposure: async () => [],
		recordDecision: async (decision) => {
			await decisionLedger.recordDecision({
				...decision,
				billing_account_id: "billing-1",
				created_by_user_id: "user-1",
			});
			decisions.push(decision);
		},
	};
	const ledger = {
		forTenant: () => tenant,
		markOrderId,
		markError,
		markCanceled,
		updateStatus,
	} as unknown as OrderLedger;
	return {
		decisions,
		decisionLedger,
		insertPending,
		ledger,
		markCanceled,
		markError,
		markOrderId,
		updateStatus,
		tenant,
		writes,
	};
}

function commonDeps(
	fill: Fill,
	ledger: OrderLedger,
	logger: LoggerPort,
	mirrorTarget = target,
) {
	return {
		implementationRevision: "0123456789abcdef0123456789abcdef01234567",
		targetRowId: "target-row-1",
		assignmentId: "target:2026-10-07T00:00:00.000Z",
		isAssignmentCurrent: async () => true,
		source: { fetchSince: async () => ({ fills: [fill], newSince: 1 }) },
		ledger,
		getExecutionMode: async () => "paper" as const,
		placeIntent: vi.fn<() => Promise<OrderReceipt>>(),
		target: mirrorTarget,
		getCursor: () => undefined,
		setCursor: () => undefined,
		logger,
		metrics: noopMetrics,
		clock: () => new Date("2026-10-07T00:00:01.000Z"),
		getMarketConstraints: async () => ({
			minShares: 1,
			minUsdcNotional: 1,
			tickSize: 0.001,
		}),
		getTargetConditionPosition: async () =>
			fallbackRead({
				condition_id: "condition",
				tokens: [
					{
						token_id: "101",
						size_shares: 100,
						cost_usdc: 50,
						current_value_usdc: 50,
					},
				],
			}),
		getTargetPortfolioCurrentValue: async () => ({
			valueUsdc: 100,
			observedAtMs: 0,
		}),
		getMirrorPortfolioSnapshot: async () => ({
			currentValueUsdc: 100,
			positions: [],
		}),
	};
}

describe("position_gap legacy fill-pipeline boundary", () => {
	it("persists a skipped fill with the exact token and condition through the real ledger guard", async () => {
		const harness = ledgerHarness();
		await runMirrorTick(
			commonDeps(
				expiredFill,
				harness.ledger,
				recordingLogger([]),
				minBetTarget,
			),
		);

		expect(harness.decisions).toHaveLength(1);
		expect(harness.decisions[0]).toMatchObject({
			outcome: "skipped",
			reason: "market_past_end_date",
			intent: {
				market_id: buyFill.market_id,
				token_id: "101",
				condition_id: "condition",
			},
			input_snapshot: { canonical_input: { fill: expiredFill } },
		});
		expect(harness.writes).toContainEqual(
			expect.objectContaining({ outcome: "skipped", mode: "paper" }),
		);
	});

	it("keeps true token mismatches fail closed before any database write", async () => {
		const harness = ledgerHarness();
		await runMirrorTick(
			commonDeps(
				expiredFill,
				harness.ledger,
				recordingLogger([]),
				minBetTarget,
			),
		);
		const decision = harness.decisions[0];
		if (!decision) throw new Error("Expected canonical skipped decision");
		const writesBefore = harness.writes.length;

		await expect(
			harness.decisionLedger.recordDecision({
				...decision,
				billing_account_id: "billing-1",
				created_by_user_id: "user-1",
				intent: { ...decision.intent, token_id: "wrong-token" },
			}),
		).rejects.toThrow("lineage_identity_ambiguous");
		expect(harness.writes).toHaveLength(writesBefore);
	});

	it("persists an insertion error with canonical identity and never places", async () => {
		const harness = ledgerHarness();
		harness.insertPending.mockRejectedValueOnce(
			new Error("insert unavailable"),
		);
		const deps = commonDeps(
			{ ...buyFill, price: 0.5 },
			harness.ledger,
			recordingLogger([]),
		);

		await runMirrorTick({
			...deps,
			target: buildMirrorTargetConfig({
				targetWallet: buyFill.target_wallet,
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				sizingPolicyKind: "min_bet",
			}),
		});

		expect(deps.placeIntent).not.toHaveBeenCalled();
		expect(harness.decisions).toContainEqual(
			expect.objectContaining({
				outcome: "error",
				reason: "pending_insert_failed",
				intent: expect.objectContaining({
					token_id: "101",
					condition_id: "condition",
				}),
			}),
		);
	});

	it("places a ready fill only after insertion and persists its canonical audit", async () => {
		const harness = ledgerHarness();
		const deps = commonDeps(
			{ ...buyFill, price: 0.5 },
			harness.ledger,
			recordingLogger([]),
			minBetTarget,
		);
		const placeIntent = vi.fn(async (intent: { client_order_id: string }) => ({
			order_id: "ready-order",
			client_order_id: intent.client_order_id,
			status: "open" as const,
			filled_size_usdc: 0,
			submitted_at: "2026-10-07T00:00:01.000Z",
		}));

		await runMirrorTick({ ...deps, placeIntent });

		expect(harness.insertPending).toHaveBeenCalledOnce();
		expect(placeIntent).toHaveBeenCalledOnce();
		expect(harness.insertPending.mock.invocationCallOrder[0]).toBeLessThan(
			placeIntent.mock.invocationCallOrder[0] ?? 0,
		);
		expect(harness.decisions).toContainEqual(
			expect.objectContaining({
				outcome: "placed",
				intent: expect.objectContaining({
					token_id: "101",
					condition_id: "condition",
				}),
			}),
		);
	});

	it("logs a failed audit and continues subsequent fills without replay or placement", async () => {
		const harness = ledgerHarness();
		const entries: Record<string, unknown>[] = [];
		const recordDecision = harness.tenant.recordDecision;
		harness.tenant.recordDecision = async (decision) =>
			recordDecision(
				decision.fill_id === expiredFill.fill_id
					? {
							...decision,
							intent: { ...decision.intent, token_id: "wrong-token" },
						}
					: decision,
			);
		const nextFill = { ...expiredFill, fill_id: "chain:next-fill" };
		const deps = commonDeps(
			expiredFill,
			harness.ledger,
			recordingLogger(entries),
			minBetTarget,
		);
		const setCursor = vi.fn();

		await runMirrorTick({
			...deps,
			source: {
				fetchSince: async () => ({
					fills: [expiredFill, nextFill],
					newSince: 2,
				}),
			},
			setCursor,
		});

		expect(harness.decisions).toHaveLength(1);
		expect(harness.decisions[0]?.fill_id).toBe(nextFill.fill_id);
		expect(setCursor).toHaveBeenCalledOnce();
		expect(setCursor).toHaveBeenCalledWith(2);
		expect(deps.placeIntent).not.toHaveBeenCalled();
		expect(entries).toContainEqual(
			expect.objectContaining({
				event: "poly.mirror.poll.tick_error",
				errorCode: "fill_processing_failed",
				fill_id: buyFill.fill_id,
				err: "lineage_identity_ambiguous",
				assignment_id: deps.assignmentId,
			}),
		);
		expect(entries).not.toContainEqual(
			expect.objectContaining({
				fill_id: buyFill.fill_id,
				outcome: "skipped",
			}),
		);
	});

	it("fails closed before source reads when the assignment is retired", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(buyFill, harness.ledger, recordingLogger(entries));
		const fetchSince = vi.fn(deps.source.fetchSince);

		await runMirrorTick({
			...deps,
			source: { fetchSince },
			isAssignmentCurrent: async () => false,
		});

		expect(fetchSince).not.toHaveBeenCalled();
		expect(harness.decisions).toHaveLength(0);
		expect(entries).toContainEqual(
			expect.objectContaining({
				event: "poly.mirror.assignment_retired",
				outcome: "skipped",
				reason: "assignment_retired",
				billing_account_id: "billing-1",
				target_row_id: "target-row-1",
				assignment_id: "target:2026-10-07T00:00:00.000Z",
				algorithm_id: "poly.copy-mirror.position-gap",
			}),
		);
		expect(entries[0]).not.toHaveProperty("target_wallet");
	});

	it("reports liveness lookup failure as an error, not known retirement", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(buyFill, harness.ledger, recordingLogger(entries));
		const fetchSince = vi.fn(deps.source.fetchSince);

		await runMirrorTick({
			...deps,
			source: { fetchSince },
			isAssignmentCurrent: async () => {
				throw new Error("DB unavailable");
			},
		});

		expect(fetchSince).not.toHaveBeenCalled();
		expect(entries).toContainEqual(
			expect.objectContaining({
				event: "poly.mirror.assignment_retired",
				outcome: "error",
				reason: "assignment_liveness_unavailable",
				errorCode: "assignment_liveness_unavailable",
			}),
		);
		expect(entries).not.toContainEqual(
			expect.objectContaining({ reason: "assignment_retired" }),
		);
	});

	it("suppresses an old execution-mode error when the assignment retires", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(buyFill, harness.ledger, recordingLogger(entries));
		const fetchSince = vi.fn(deps.source.fetchSince);
		const isAssignmentCurrent = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);

		await runMirrorTick({
			...deps,
			source: { fetchSince },
			isAssignmentCurrent,
			getExecutionMode: async () => {
				throw new Error("mode unavailable");
			},
		});

		expect(isAssignmentCurrent).toHaveBeenCalledTimes(2);
		expect(fetchSince).not.toHaveBeenCalled();
		expect(
			entries.filter(
				(entry) => entry.event === "poly.mirror.assignment_retired",
			),
		).toHaveLength(1);
		expect(
			entries.filter((entry) => entry.event === "poly.mirror.decision"),
		).toHaveLength(0);
	});

	it("suppresses an old source error when the assignment retires", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(buyFill, harness.ledger, recordingLogger(entries));
		const fetchSince = vi.fn(async () => {
			throw new Error("source unavailable");
		});
		const isAssignmentCurrent = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);

		await runMirrorTick({
			...deps,
			source: { fetchSince },
			isAssignmentCurrent,
		});

		expect(isAssignmentCurrent).toHaveBeenCalledTimes(2);
		expect(fetchSince).toHaveBeenCalledOnce();
		expect(
			entries.filter(
				(entry) => entry.event === "poly.mirror.assignment_retired",
			),
		).toHaveLength(1);
		expect(
			entries.filter((entry) => entry.event === "poly.mirror.source_error"),
		).toHaveLength(0);
	});

	it("drops an old planner skip when the assignment retires mid-tick", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(buyFill, harness.ledger, recordingLogger(entries));
		const isAssignmentCurrent = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);

		await runMirrorTick({ ...deps, isAssignmentCurrent });

		expect(isAssignmentCurrent).toHaveBeenCalledTimes(2);
		expect(harness.decisions).toHaveLength(0);
		expect(harness.insertPending).not.toHaveBeenCalled();
		expect(
			entries.filter(
				(entry) => entry.event === "poly.mirror.assignment_retired",
			),
		).toHaveLength(1);
		expect(
			entries.filter((entry) => entry.event === "poly.mirror.decision"),
		).toHaveLength(0);
	});

	it("never cancels shared orders after a SELL assignment retires", async () => {
		const sellFill: Fill = {
			...buyFill,
			fill_id: "chain:retired-sell-cancel",
			side: "SELL",
		};
		const openOrder: OpenOrderRow = {
			token_id: "101",
			client_order_id: `0x${"1".repeat(64)}`,
			order_id: "shared-resting-order",
			status: "open",
			billing_account_id: "billing-1",
			target_id: target.target_id,
			market_id: sellFill.market_id,
			created_at: new Date("2026-10-07T00:00:00.000Z"),
			mode: "paper",
			limit_price: 0.5,
		};
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness([openOrder]);
		const deps = commonDeps(sellFill, harness.ledger, recordingLogger(entries));
		const isAssignmentCurrent = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const cancelOrder = vi.fn(async () => undefined);

		await runMirrorTick({
			...deps,
			isAssignmentCurrent,
			cancelOrder,
		});

		expect(cancelOrder).not.toHaveBeenCalled();
		expect(harness.markCanceled).not.toHaveBeenCalled();
		expect(harness.decisions).toHaveLength(0);
		expect(
			entries.filter(
				(entry) => entry.event === "poly.mirror.assignment_retired",
			),
		).toHaveLength(1);
		expect(
			entries.filter((entry) => entry.event === "poly.mirror.decision"),
		).toHaveLength(0);
	});

	it("adds complete lineage and durable assignment attribution to terminal decisions", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(buyFill, harness.ledger, recordingLogger(entries));

		await runMirrorTick(deps);

		const terminal = entries.find(
			(entry) =>
				entry.event === "poly.mirror.decision" && entry.outcome === "skipped",
		);
		expect(terminal).toMatchObject({
			billing_account_id: "billing-1",
			target_row_id: "target-row-1",
			assignment_id: "target:2026-10-07T00:00:00.000Z",
			algorithm_id: "poly.copy-mirror.position-gap",
			algorithm_version_id: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
			config_hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
			input_snapshot_id: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
			correlation_id: expect.stringMatching(/^0x[a-f0-9]{64}$/),
		});
		expect(terminal).not.toHaveProperty("target_wallet");
	});

	it("retires a pending intent when assignment changes before venue dispatch", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const eligibleFill = { ...buyFill, price: 0.5 };
		const deps = commonDeps(
			eligibleFill,
			harness.ledger,
			recordingLogger(entries),
		);
		const isAssignmentCurrent = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const placeIntent = vi.fn(async () => {
			throw new Error("retired assignment must not reach venue");
		});

		await runMirrorTick({
			...deps,
			isAssignmentCurrent,
			target: buildMirrorTargetConfig({
				targetWallet: eligibleFill.target_wallet,
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				sizingPolicyKind: "min_bet",
			}),
			placeIntent,
		});

		expect(isAssignmentCurrent).toHaveBeenCalledTimes(2);
		expect(harness.insertPending).toHaveBeenCalledOnce();
		expect(placeIntent).not.toHaveBeenCalled();
		expect(harness.markCanceled).toHaveBeenCalledWith({
			client_order_id: expect.stringMatching(/^0x[a-f0-9]{64}$/),
			reason: "assignment_retired",
		});
		expect(harness.decisions).toContainEqual(
			expect.objectContaining({
				outcome: "skipped",
				reason: "assignment_retired",
			}),
		);
		expect(entries).toContainEqual(
			expect.objectContaining({
				event: "poly.mirror.assignment_retired",
				outcome: "skipped",
				reason: "assignment_retired",
				algorithm_id: "poly.copy-mirror.min-bet",
				algorithm_version_id: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
				config_hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
				input_snapshot_id: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
				correlation_id: expect.stringMatching(/^0x[a-f0-9]{64}$/),
			}),
		);
	});

	it("does not place when the account venue changes after private facts are read", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		harness.insertPending.mockResolvedValueOnce("live");
		const deps = commonDeps(
			{ ...buyFill, price: 0.5 },
			harness.ledger,
			recordingLogger(entries),
		);
		const placeIntent = vi.fn(async () => {
			throw new Error("venue call must not run");
		});

		await runMirrorTick({
			...deps,
			target: buildMirrorTargetConfig({
				targetWallet: buyFill.target_wallet,
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				sizingPolicyKind: "min_bet",
			}),
			placeIntent,
		});

		expect(placeIntent).not.toHaveBeenCalled();
		expect(harness.markError).toHaveBeenCalledOnce();
		expect(harness.decisions).toContainEqual(
			expect.objectContaining({
				mode_override: "live",
				outcome: "error",
				reason: "placement_failed",
			}),
		);
		expect(entries).toContainEqual(
			expect.objectContaining({
				execution_mode: "live",
				outcome: "error",
				reason: "placement_failed",
			}),
		);
	});

	it("retires a pending intent when venue drift and replacement race", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		harness.insertPending.mockResolvedValueOnce("live");
		const deps = commonDeps(
			{ ...buyFill, price: 0.5 },
			harness.ledger,
			recordingLogger(entries),
		);
		const isAssignmentCurrent = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const placeIntent = vi.fn(async () => {
			throw new Error("retired assignment must not reach venue");
		});

		await runMirrorTick({
			...deps,
			isAssignmentCurrent,
			target: buildMirrorTargetConfig({
				targetWallet: buyFill.target_wallet,
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				sizingPolicyKind: "min_bet",
			}),
			placeIntent,
		});

		expect(isAssignmentCurrent).toHaveBeenCalledTimes(2);
		expect(placeIntent).not.toHaveBeenCalled();
		expect(harness.markError).toHaveBeenCalledWith(
			expect.objectContaining({
				non_execution_proof: expect.objectContaining({
					source: "pre_dispatch_retirement",
					reason: "assignment_retired",
				}),
			}),
		);
		expect(harness.markCanceled).toHaveBeenCalledWith({
			client_order_id: expect.stringMatching(/^0x[a-f0-9]{64}$/),
			reason: "assignment_retired",
		});
		expect(harness.decisions).toContainEqual(
			expect.objectContaining({
				mode_override: "live",
				outcome: "skipped",
				reason: "assignment_retired",
			}),
		);
		expect(entries).not.toContainEqual(
			expect.objectContaining({ reason: "placement_failed" }),
		);
		expect(
			entries.filter(
				(entry) => entry.event === "poly.mirror.assignment_retired",
			),
		).toHaveLength(1);
	});

	it("fails the legacy fill pipeline closed so the book actor is the only planner", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(buyFill, harness.ledger, recordingLogger(entries));

		await runMirrorTick(deps);

		expect(deps.placeIntent).not.toHaveBeenCalled();
		expect(harness.insertPending).not.toHaveBeenCalled();
		expect(harness.decisions).toHaveLength(1);
		expect(harness.decisions[0]).toMatchObject({
			outcome: "skipped",
			reason: "invalid_input",
			intent: {
				target_vwap_for_fill_token: 0.5,
				vwap_tolerance: 0.005,
				fill_price: 0.5064,
				evaluated_limit_price: 0.506,
				sizing_policy_kind: "position_gap",
				position_gap_version: 2,
				mirror_capital_budget_usdc: null,
				effective_mirror_capital_budget_usdc: 100,
				mirror_budget_allocation_status: "full",
				mirror_portfolio_current_value_usdc: 100,
			},
		});
		expect(entries).toContainEqual(
			expect.objectContaining({
				outcome: "skipped",
				reason: "invalid_input",
				target_vwap_for_fill_token: 0.5,
				vwap_tolerance: 0.005,
				fill_price: 0.5064,
				evaluated_limit_price: 0.506,
				sizing_policy_kind: "position_gap",
				position_gap_version: 2,
				mirror_capital_budget_usdc: null,
				effective_mirror_capital_budget_usdc: 100,
				mirror_budget_allocation_status: "full",
			}),
		);
	});

	it("records shared mirror facts for min_bet even when target NAV is unavailable", async () => {
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(buyFill, harness.ledger, recordingLogger(entries));
		const minBetTarget = buildMirrorTargetConfig({
			targetWallet: buyFill.target_wallet,
			billingAccountId: "billing-1",
			createdByUserId: "user-1",
			sizingPolicyKind: "min_bet",
		});

		await runMirrorTick({
			...deps,
			target: minBetTarget,
			getTargetPortfolioCurrentValue: async () => {
				throw new Error("target rate limited");
			},
			getMirrorPortfolioSnapshot: async () => ({
				currentValueUsdc: 321,
				positions: [{ asset: "101", size: 7, currentValue: 3.5 }],
			}),
		});

		expect(harness.decisions).toHaveLength(1);
		expect(harness.decisions[0]).toMatchObject({
			intent: {
				sizing_policy_kind: "min_bet",
				target_portfolio_current_value_usdc: null,
				mirror_portfolio_current_value_usdc: 321,
				mirror_token_qty_shares: 7,
			},
		});
		expect(entries).toContainEqual(
			expect.objectContaining({
				event: "poly.mirror.decision",
				target_portfolio_current_value_usdc: null,
				mirror_portfolio_current_value_usdc: 321,
				mirror_token_qty_shares: 7,
			}),
		);
	});

	it("fails legacy position-gap SELL closed so the book actor remains the only planner", async () => {
		const sellFill: Fill = {
			...buyFill,
			fill_id: "chain:position-gap-sell",
			side: "SELL",
			price: 0.5,
		};
		const entries: Record<string, unknown>[] = [];
		const harness = ledgerHarness();
		const deps = commonDeps(sellFill, harness.ledger, recordingLogger(entries));
		const closePosition = vi.fn(
			async (params: {
				client_order_id: `0x${string}`;
				max_size_usdc: number;
			}) => ({
				order_id: "sell-order-1",
				client_order_id: params.client_order_id,
				status: "filled" as const,
				filled_size_usdc: params.max_size_usdc,
				fill_price: 0.5,
				total_shares: params.max_size_usdc / 0.5,
				fees_usdc: 0,
				submitted_at: "2026-10-07T00:00:01.000Z",
			}),
		);

		await runMirrorTick({
			...deps,
			getTargetConditionPosition: async () =>
				fallbackRead({
					condition_id: "condition",
					tokens: [
						{
							token_id: "101",
							size_shares: 2,
							cost_usdc: 1,
							current_value_usdc: 1,
						},
					],
				}),
			getOperatorPositions: async () => [{ asset: "101", size: 10 }],
			closePosition,
		});

		expect(closePosition).not.toHaveBeenCalled();
		expect(harness.insertPending).not.toHaveBeenCalled();
		expect(harness.markOrderId).not.toHaveBeenCalled();
		expect(harness.decisions).toContainEqual(
			expect.objectContaining({
				outcome: "skipped",
				reason: "invalid_input",
			}),
		);
		expect(harness.decisions).not.toContainEqual(
			expect.objectContaining({ reason: "vwap_floor_breach" }),
		);
	});

	it.each(["BUY", "SELL"] as const)(
		"fails closed and cancels resting orders for %s with multiple position-gap targets",
		async (side) => {
			const fill: Fill = {
				...buyFill,
				fill_id: `chain:position-gap-multi-${side.toLowerCase()}`,
				side,
			};
			const blockedTarget = buildMirrorTargetConfig({
				targetWallet: fill.target_wallet,
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				sizingPolicyKind: "position_gap",
				positionGapBudgetGroup: {
					positionGapTargetCount: 2,
					explicitBudgetTotalUsdc: 0,
					automaticTargetCount: 2,
					unbudgetedTargetCount: 0,
				},
			});
			const openOrder: OpenOrderRow = {
				token_id: "101",
				client_order_id: `0x${"1".repeat(64)}`,
				order_id: "resting-order-1",
				status: "open",
				billing_account_id: "billing-1",
				target_id: blockedTarget.target_id,
				market_id: fill.market_id,
				created_at: new Date("2026-10-07T00:00:00.000Z"),
				mode: "paper",
				limit_price: 0.5,
			};
			const entries: Record<string, unknown>[] = [];
			const harness = ledgerHarness([openOrder]);
			const deps = commonDeps(fill, harness.ledger, recordingLogger(entries));
			const cancelOrder = vi.fn(async () => undefined);
			const closePosition = vi.fn(async () => {
				throw new Error("closePosition must not run");
			});
			const getOperatorPositions = vi.fn(async () => [
				{ asset: "101", size: 10 },
			]);

			await runMirrorTick({
				...deps,
				target: blockedTarget,
				cancelOrder,
				getOrder: async () => ({
					found: {
						order_id: "resting-order-1",
						client_order_id: openOrder.client_order_id,
						status: "canceled" as const,
						filled_size_usdc: 0,
						submitted_at: buyFill.observed_at,
					},
				}),
				closePosition,
				getOperatorPositions,
			});

			expect(deps.placeIntent).not.toHaveBeenCalled();
			expect(closePosition).not.toHaveBeenCalled();
			expect(getOperatorPositions).not.toHaveBeenCalled();
			expect(harness.insertPending).not.toHaveBeenCalled();
			expect(cancelOrder).toHaveBeenCalledWith("resting-order-1", "paper");
			expect(harness.markOrderId).toHaveBeenCalledWith({
				client_order_id: openOrder.client_order_id,
				observation: "venue_get_order",
				receipt: expect.objectContaining({
					order_id: openOrder.order_id,
					status: "canceled",
					filled_size_usdc: 0,
				}),
			});
			expect(harness.decisions).toContainEqual(
				expect.objectContaining({
					outcome: "skipped",
					reason: "multi_target_position_gap_unsupported",
					intent: expect.objectContaining({
						mirror_budget_allocation_status: "blocked_multi_target",
						position_gap_target_count: 2,
					}),
				}),
			);
		},
	);
});

describe("accepted execution survives secondary failures (bug.5042)", () => {
	it.each(["audit", "receipt-persistence"] as const)(
		"%s failure retains reservation and blocks a distinct next fill",
		async (failure) => {
			const h = ledgerHarness();
			const logs: Record<string, unknown>[] = [];
			let reserved = 0;
			h.tenant.cumulativeIntentForMarketToken = async () => reserved;
			h.insertPending.mockImplementation(async (input) => {
				reserved += input.intent.size_usdc;
				return "paper";
			});
			const record = h.tenant.recordDecision;
			h.tenant.recordDecision = async (input) => {
				if (failure === "audit" && input.outcome === "placed")
					throw new Error("lineage audit failed");
				await record(input);
			};
			if (failure === "receipt-persistence") {
				h.markOrderId.mockRejectedValue(
					new Error("DB acknowledgement unavailable"),
				);
				h.updateStatus.mockRejectedValue(new Error("DB still unavailable"));
			}
			const fill = { ...buyFill, price: 0.5 };
			const second = { ...fill, fill_id: "chain:distinct-next-fill" };
			const capped = {
				...minBetTarget,
				sizing: { kind: "min_bet" as const, max_usdc_per_condition: 1 },
			};
			const deps = commonDeps(fill, h.ledger, recordingLogger(logs), capped);
			const placeIntent = vi.fn(
				async (intent: { client_order_id: string }) => ({
					order_id: "accepted-order",
					client_order_id: intent.client_order_id,
					status: "open" as const,
					filled_size_usdc: 0,
					submitted_at: fill.observed_at,
				}),
			);
			await runMirrorTick({
				...deps,
				placeIntent,
				source: {
					fetchSince: async () => ({ fills: [fill, second], newSince: 2 }),
				},
			});
			expect(placeIntent).toHaveBeenCalledOnce();
			expect(h.insertPending).toHaveBeenCalledOnce();
			expect(reserved).toBe(1);
			expect(h.markError).not.toHaveBeenCalled();
			expect(h.decisions).toContainEqual(
				expect.objectContaining({
					fill_id: second.fill_id,
					outcome: "skipped",
					reason: "position_cap_reached",
				}),
			);
			expect(logs).toContainEqual(
				expect.objectContaining({
					outcome: "placed",
					order_id: "accepted-order",
				}),
			);
			expect(logs).toContainEqual(
				expect.objectContaining({
					errorCode:
						failure === "audit"
							? "placement_audit_failed"
							: "receipt_persistence_failed",
				}),
			);
			expect(logs).not.toContainEqual(
				expect.objectContaining({ reason: "placement_failed" }),
			);
		},
	);

	it("retries receipt persistence through updateStatus without a second PLACE", async () => {
		const h = ledgerHarness();
		h.markOrderId.mockRejectedValue(new Error("DB race"));
		const fill = { ...buyFill, price: 0.5 };
		const deps = commonDeps(fill, h.ledger, recordingLogger([]), minBetTarget);
		const placeIntent = vi.fn(async (intent: { client_order_id: string }) => ({
			order_id: "known-order",
			client_order_id: intent.client_order_id,
			status: "partial" as const,
			filled_size_usdc: 1,
			fill_price: 0.5,
			total_shares: 2,
			submitted_at: fill.observed_at,
		}));
		await runMirrorTick({ ...deps, placeIntent });
		expect(placeIntent).toHaveBeenCalledOnce();
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "known-order",
				status: "partial",
				filled_size_usdc: 1,
				realized_fill_source: "paper_order_receipt",
			}),
		);
		expect(h.markError).not.toHaveBeenCalled();
	});

	it.each([true, false])(
		"only definite preflight denial=%s records nonexecution proof",
		async (denied) => {
			const h = ledgerHarness();
			const deps = commonDeps(
				{ ...buyFill, price: 0.5 },
				h.ledger,
				recordingLogger([]),
				minBetTarget,
			);
			const error = Object.assign(
				new Error(denied ? "not authorized" : "post-dispatch timeout"),
				denied
					? {
							details: {
								error_class: "PolyTradeExecutorError",
								error_code: "authorize_denied",
								reason: "cap_exceeded_per_order",
							},
						}
					: {},
			);
			await runMirrorTick({
				...deps,
				placeIntent: vi.fn(async () => {
					throw error;
				}),
			});
			expect(h.markError).toHaveBeenCalledOnce();
			const call = h.markError.mock.calls[0] as unknown as [
				Record<string, unknown>,
			];
			if (denied)
				expect(call[0].non_execution_proof).toMatchObject({
					source: "executor_authorize_denied",
				});
			else expect(call[0].non_execution_proof).toBeUndefined();
		},
	);

	it("risk SELECT failure forbids PLACE even after snapshot fallback returns empty facts", async () => {
		const h = ledgerHarness();
		const riskSelect = vi.fn(() => {
			throw new Error("risk SELECT unavailable");
		});
		const risk = createOrderLedger({
			db: { select: riskSelect } as unknown as Parameters<
				typeof createOrderLedger
			>[0]["db"],
			logger: recordingLogger([]) as unknown as Parameters<
				typeof createOrderLedger
			>[0]["logger"],
			resolveExecutionMode: async () => "paper",
		});
		h.tenant.cumulativeIntentForMarketToken = (market, token) =>
			risk.cumulativeIntentForMarketToken("billing-1", market, token);
		const deps = commonDeps(
			{ ...buyFill, price: 0.5 },
			h.ledger,
			recordingLogger([]),
			minBetTarget,
		);
		await runMirrorTick(deps);
		expect(riskSelect).toHaveBeenCalledOnce();
		expect(deps.placeIntent).not.toHaveBeenCalled();
		expect(h.insertPending).not.toHaveBeenCalled();
		expect(h.decisions).toContainEqual(
			expect.objectContaining({
				outcome: "skipped",
				reason: "invalid_input",
			}),
		);
	});
});

describe("exact-token resting order isolation (bug.5054)", () => {
	it.each([" 101", "101 ", "0101", "abc", "101\n"])(
		"malformed BUY and SELL asset %j never cancel or place",
		async (asset) => {
			for (const side of ["BUY", "SELL"] as const) {
				const h = ledgerHarness([resting("101")]);
				const logs: Record<string, unknown>[] = [];
				const fill: Fill = {
					...buyFill,
					side,
					attributes: { ...buyFill.attributes, asset },
				};
				const cancelOrder = vi.fn(),
					placeIntent = vi.fn();
				await runMirrorTick({
					...commonDeps(fill, h.ledger, recordingLogger(logs), minBetTarget),
					cancelOrder,
					placeIntent,
				});
				expect(cancelOrder).not.toHaveBeenCalled();
				expect(placeIntent).not.toHaveBeenCalled();
				expect(
					h.decisions.some(
						(d) => d.outcome === "error" && d.reason === "execution_failed",
					),
				).toBe(true);
				expect(logs.some((e) => e.detail === "invalid_token_identity")).toBe(
					true,
				);
			}
		},
	);
	function resting(token: string, price = 0.5): OpenOrderRow {
		return {
			client_order_id: token === "101" ? "cid-A" : "cid-B",
			order_id: token === "101" ? "order-A" : "order-B",
			status: "open",
			billing_account_id: "billing-1",
			target_id: minBetTarget.target_id,
			market_id: buyFill.market_id,
			token_id: token,
			created_at: new Date(buyFill.observed_at),
			mode: "paper",
			limit_price: price,
		};
	}
	it.each([0.5, 0.1])(
		"BUY B leaves A untouched at resting price %s",
		async (price) => {
			const h = ledgerHarness([resting("101", price)]);
			const fill = {
				...buyFill,
				price: 0.5,
				attributes: { ...buyFill.attributes, asset: "202" },
			};
			const deps = commonDeps(
				fill,
				h.ledger,
				recordingLogger([]),
				minBetTarget,
			);
			const canceled: string[] = [];
			const placed: string[] = [];
			await runMirrorTick({
				...deps,
				getTargetConditionPosition: async () =>
					fallbackRead({
						condition_id: "condition",
						tokens: [
							{
								token_id: "202",
								size_shares: 100,
								cost_usdc: 50,
								current_value_usdc: 50,
							},
						],
					}),
				cancelOrder: async (id) => {
					canceled.push(id);
				},
				placeIntent: async (intent) => {
					placed.push(String(intent.attributes?.token_id));
					return {
						order_id: "new-B",
						client_order_id: intent.client_order_id,
						status: "open",
						filled_size_usdc: 0,
						submitted_at: fill.observed_at,
					};
				},
			});
			expect(canceled).toEqual([]);
			expect(placed).toEqual(["202"]);
			expect(h.decisions.some((d) => d.reason === "already_resting")).toBe(
				false,
			);
		},
	);
	it.each(["101", "202"])(
		"SELL %s cancels only its own rest",
		async (token) => {
			const h = ledgerHarness([resting("101"), resting("202")]);
			const fill: Fill = {
				...buyFill,
				side: "SELL",
				attributes: { ...buyFill.attributes, asset: token },
			};
			const deps = commonDeps(
				fill,
				h.ledger,
				recordingLogger([]),
				minBetTarget,
			);
			const canceled: string[] = [];
			await runMirrorTick({
				...deps,
				cancelOrder: async (id) => {
					canceled.push(id);
				},
				getOrder: async (id) => ({
					found: {
						order_id: id,
						client_order_id: "cid-test",
						status: "canceled",
						filled_size_usdc: 0,
						submitted_at: buyFill.observed_at,
					},
				}),
			});
			expect(canceled).toEqual([token === "101" ? "order-A" : "order-B"]);
		},
	);
	it.each([
		[0.5, "open", "order-A", false],
		[0.46, "open", "order-A", true],
		[0.5, "pending", null, false],
		[null, "open", "order-A", false],
	] as const)(
		"same-token price=%s status=%s keeps existing stale policy",
		async (price, status, orderId, stale) => {
			const row = {
				...resting("101"),
				limit_price: price,
				status,
				order_id: orderId,
			};
			const h = ledgerHarness([row]);
			const deps = commonDeps(
				{ ...buyFill, price: 0.5 },
				h.ledger,
				recordingLogger([]),
				minBetTarget,
			);
			const canceled: string[] = [];
			await runMirrorTick({
				...deps,
				cancelOrder: async (id) => {
					canceled.push(id);
				},
				getOrder: async (id) => ({
					found: {
						order_id: id,
						client_order_id: "cid-test",
						status: "canceled",
						filled_size_usdc: 0,
						submitted_at: buyFill.observed_at,
					},
				}),
			});
			expect(canceled).toEqual(stale ? ["order-A"] : []);
			if (!stale)
				expect(h.decisions.some((d) => d.reason === "already_resting")).toBe(
					true,
				);
		},
	);
});

describe("maker-only-placement through the real pipeline (task.1791071040)", () => {
	function levelLogger(entries: Array<Record<string, unknown>>): LoggerPort {
		const build = (bindings: Record<string, unknown>): LoggerPort => {
			const at =
				(level: string) => (obj: Record<string, unknown>, msg?: string) => {
					entries.push({ level, msg, ...bindings, ...obj });
				};
			return {
				debug: at("debug"),
				info: at("info"),
				warn: at("warn"),
				error: at("error"),
				child: (childBindings) => build({ ...bindings, ...childBindings }),
			} as LoggerPort;
		};
		return build({});
	}

	it("places a BUY one tick below the best ask read with the market constraints", async () => {
		const harness = ledgerHarness();
		const deps = commonDeps(
			{ ...buyFill, price: 0.5 },
			harness.ledger,
			recordingLogger([]),
			minBetTarget,
		);
		const placeIntent = vi.fn(
			async (intent: { client_order_id: string; limit_price: number }) => ({
				order_id: "maker-order",
				client_order_id: intent.client_order_id,
				status: "open" as const,
				filled_size_usdc: 0,
				submitted_at: "2026-10-07T00:00:01.000Z",
			}),
		);

		await runMirrorTick({
			...deps,
			placeIntent,
			getMarketConstraints: async () => ({
				minShares: 1,
				minUsdcNotional: 1,
				tickSize: 0.001,
				topOfBook: { bestBid: 0.44, bestAsk: 0.45 },
			}),
		});

		expect(placeIntent).toHaveBeenCalledOnce();
		const placed = placeIntent.mock.calls[0]?.[0];
		expect(placed?.limit_price).toBeCloseTo(0.449, 10);
		expect(placed?.limit_price).toBeLessThan(0.45);
	});

	it("logs a refused taker order at info as a clean skip, never as an error", async () => {
		const harness = ledgerHarness();
		const logs: Array<Record<string, unknown>> = [];
		const deps = commonDeps(
			{ ...buyFill, price: 0.5 },
			harness.ledger,
			levelLogger(logs),
			minBetTarget,
		);
		const placeIntent = vi.fn(async () => {
			throw Object.assign(new Error("post-only order would cross"), {
				details: { error_code: "taker_refused", reason: "post_only_cross" },
			});
		});

		await runMirrorTick({ ...deps, placeIntent });

		expect(placeIntent).toHaveBeenCalledOnce();
		const refusal = logs.find(
			(l) =>
				l.event === "poly.mirror.decision" && l.errorCode === "taker_refused",
		);
		expect(refusal).toMatchObject({ level: "info" });
		expect(
			logs.filter(
				(l) => l.level === "error" && l.event === "poly.mirror.decision",
			),
		).toEqual([]);
	});
});

describe("authenticated mirror cancellation", () => {
	it("refuses SELL-close after a cancellation acknowledgement without a final receipt", async () => {
		const row: OpenOrderRow = {
			token_id: "101",
			client_order_id: `0x${"8".repeat(64)}`,
			order_id: "uncertain-buy",
			status: "partial",
			billing_account_id: "billing-1",
			target_id: minBetTarget.target_id,
			market_id: buyFill.market_id,
			created_at: new Date(buyFill.observed_at),
			mode: "paper",
			limit_price: 0.5,
		};
		const h = ledgerHarness([row]);
		const deps = commonDeps(
			{ ...buyFill, side: "SELL" },
			h.ledger,
			recordingLogger([]),
			minBetTarget,
		);
		const positions = vi.fn(async () => [{ asset: "101", size: 4 }]);
		await runMirrorTick({
			...deps,
			cancelOrder: async () => {},
			getOperatorPositions: positions,
			closePosition: vi.fn(),
		});
		expect(positions).not.toHaveBeenCalled();
		expect(h.markCanceled).not.toHaveBeenCalled();
		expect(h.insertPending).not.toHaveBeenCalled();
	});
});

describe("mirror final partial-fill accounting", () => {
	it("persists an exact canceled partial fill before admitting the held-share SELL", async () => {
		const row: OpenOrderRow = {
			token_id: "101",
			client_order_id: `0x${"7".repeat(64)}`,
			order_id: "partial-buy",
			status: "partial",
			billing_account_id: "billing-1",
			target_id: minBetTarget.target_id,
			market_id: buyFill.market_id,
			created_at: new Date(buyFill.observed_at),
			mode: "paper",
			limit_price: 0.5,
		};
		const receipt: OrderReceipt = {
			order_id: "partial-buy",
			client_order_id: row.client_order_id,
			status: "canceled",
			filled_size_usdc: 2,
			total_shares: 4,
			fill_price: 0.5,
			submitted_at: buyFill.observed_at,
		};
		const h = ledgerHarness([row]);
		const deps = commonDeps(
			{ ...buyFill, side: "SELL" },
			h.ledger,
			recordingLogger([]),
			minBetTarget,
		);
		const closed: number[] = [];
		await runMirrorTick({
			...deps,
			cancelOrder: async () => {},
			getOrder: async (_id, mode) => {
				expect(mode).toBe("paper");
				return { found: receipt };
			},
			getOperatorPositions: async () => [{ asset: "101", size: 4 }],
			closePosition: async (input) => {
				closed.push(input.max_size_usdc);
				return {
					order_id: "sell",
					client_order_id: input.client_order_id,
					status: "filled",
					filled_size_usdc: 2,
					total_shares: 4,
					fill_price: 0.5,
					submitted_at: buyFill.observed_at,
				};
			},
		});
		expect(h.markOrderId).toHaveBeenCalledWith({
			client_order_id: row.client_order_id,
			receipt,
			observation: "venue_get_order",
		});
		expect(h.insertPending).toHaveBeenCalledWith(
			expect.objectContaining({
				intent: expect.objectContaining({ side: "SELL" }),
			}),
		);
		// The close port receives the configured 5 USD ceiling; the held 4 shares fill for 2 USD.
		expect(closed).toEqual([5]);
		expect(h.markOrderId).toHaveBeenCalledWith(
			expect.objectContaining({
				receipt: expect.objectContaining({
					order_id: "sell",
					filled_size_usdc: 2,
					total_shares: 4,
				}),
			}),
		);
	});
	it("replaces a stale BUY only after its exact partial cancellation is saved", async () => {
		const row: OpenOrderRow = {
			token_id: "101",
			client_order_id: `0x${"5".repeat(64)}`,
			order_id: "stale-buy",
			status: "partial",
			billing_account_id: "billing-1",
			target_id: minBetTarget.target_id,
			market_id: buyFill.market_id,
			created_at: new Date(buyFill.observed_at),
			mode: "paper",
			limit_price: 0.46,
		};
		const h = ledgerHarness([row]);
		const deps = commonDeps(
			{ ...buyFill, price: 0.5 },
			h.ledger,
			recordingLogger([]),
			minBetTarget,
		);
		const placed = vi.fn(async (intent: { client_order_id: string }) => ({
			order_id: "replacement-buy",
			client_order_id: intent.client_order_id,
			status: "open" as const,
			filled_size_usdc: 0,
			submitted_at: buyFill.observed_at,
		}));
		await runMirrorTick({
			...deps,
			cancelOrder: async () => {},
			getOrder: async () => ({
				found: {
					order_id: "stale-buy",
					client_order_id: "stale-buy",
					status: "canceled",
					filled_size_usdc: 0.92,
					total_shares: 2,
					fill_price: 0.46,
					submitted_at: buyFill.observed_at,
				},
			}),
			placeIntent: placed,
		});
		expect(h.markOrderId).toHaveBeenCalledWith(
			expect.objectContaining({
				client_order_id: row.client_order_id,
				observation: "venue_get_order",
				receipt: expect.objectContaining({
					total_shares: 2,
					filled_size_usdc: 0.92,
				}),
			}),
		);
		expect(placed).toHaveBeenCalledWith(
			expect.objectContaining({ side: "BUY" }),
			"paper",
		);
		expect(h.decisions.some((d) => d.outcome === "placed")).toBe(true);
	});

	it.each([
		"read_open",
		"not_found",
		"wrong_order",
		"incomplete",
		"ledger_rejects",
		"cancel_error",
	])("keeps exposure on %s", async (failure) => {
		const row: OpenOrderRow = {
			token_id: "101",
			client_order_id: `0x${"6".repeat(64)}`,
			order_id: "partial-buy",
			status: "partial",
			billing_account_id: "billing-1",
			target_id: minBetTarget.target_id,
			market_id: buyFill.market_id,
			created_at: new Date(buyFill.observed_at),
			mode: "live",
			limit_price: 0.5,
		};
		const h = ledgerHarness([row]);
		if (failure === "ledger_rejects")
			h.markOrderId.mockRejectedValue(
				new Error("ledger_final_accounting_unconfirmed"),
			);
		const deps = commonDeps(
			{ ...buyFill, side: "SELL" },
			h.ledger,
			recordingLogger([]),
			minBetTarget,
		);
		const closed = vi.fn();
		await runMirrorTick({
			...deps,
			cancelOrder: async () => {
				if (failure === "cancel_error") throw new Error("cancel failed");
			},
			getOrder: async () =>
				failure === "not_found"
					? { status: "not_found" as const }
					: {
							found: {
								order_id:
									failure === "wrong_order" ? "another-order" : "partial-buy",
								client_order_id: row.client_order_id,
								status: failure === "read_open" ? "open" : "canceled",
								filled_size_usdc: 2,
								...(failure === "incomplete"
									? {}
									: {
											total_shares: 4,
											fill_price: 0.5,
											attributes: {
												realizedFillSource: "clob_associated_trades",
											},
										}),
								submitted_at: buyFill.observed_at,
							},
						},
			getOperatorPositions: async () => [{ asset: "101", size: 4 }],
			closePosition: closed,
		});
		expect(closed).not.toHaveBeenCalled();
		expect(h.insertPending).not.toHaveBeenCalled();
		expect(h.markCanceled).not.toHaveBeenCalled();
	});
});
