// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Writer-side `non_execution_proof` at position-gap `markError` sites that
 * provably never reached the venue (pending insert failed, assignment retired
 * before dispatch, a known no-order placement refusal, runtime teardown of a
 * reserved or ledgered action). Every other failure keeps today's unproven error.
 */

import { ClobRejectionError } from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";

import {
	placementFailureNonExecutionProof,
	retireBuyAction,
	startPositionGapActor,
} from "@/features/algorithms/copy-trade/runtime";

const AT = "2026-12-23T03:00:00.000Z";

function executorRefusal(code: string, reason?: string): Error {
	return Object.assign(new Error(`refused (${reason})`), {
		name: "PolyTradeExecutorError",
		code,
		reason,
	});
}

function clobRejection(error_code: string): ClobRejectionError {
	return new ClobRejectionError(`rejected: ${error_code}`, {
		error_code: error_code as never,
		reason: error_code,
		response_keys: [],
	});
}

describe("placementFailureNonExecutionProof (site: knownNoOrder placement failure)", () => {
	it("an executor authorize denial is executor_authorize_denied with its reason", () => {
		expect(
			placementFailureNonExecutionProof(
				executorRefusal("not_authorized", "cap_exceeded_daily"),
				AT,
			),
		).toEqual({
			source: "executor_authorize_denied",
			reason: "cap_exceeded_daily",
			observed_at: AT,
		});
	});

	it("an executor dispatch-fence refusal is a pre-dispatch retirement", () => {
		expect(
			placementFailureNonExecutionProof(
				executorRefusal("not_authorized", "dispatch_fence"),
				AT,
			),
		).toEqual({
			source: "pre_dispatch_retirement",
			reason: "dispatch_fence",
			observed_at: AT,
		});
	});

	it("a not_authorized refusal without a reason, or another executor code, proves nothing", () => {
		expect(
			placementFailureNonExecutionProof(executorRefusal("not_authorized"), AT),
		).toBeNull();
		expect(
			placementFailureNonExecutionProof(
				executorRefusal("no_position_to_close", "x"),
				AT,
			),
		).toBeNull();
	});

	it.each(["fok_no_match", "taker_refused"])(
		"a structured CLOB %s is a venue explicit rejection",
		(code) => {
			expect(
				placementFailureNonExecutionProof(clobRejection(code), AT),
			).toEqual({
				source: "venue_explicit_rejection",
				reason: code,
				observed_at: AT,
			});
		},
	);

	it("every other CLOB rejection and any transport error stay unproven", () => {
		for (const code of [
			"insufficient_balance",
			"insufficient_allowance",
			"below_min_order_size",
			"unknown",
		])
			expect(
				placementFailureNonExecutionProof(clobRejection(code), AT),
			).toBeNull();
		expect(
			placementFailureNonExecutionProof(new TypeError("fetch failed"), AT),
		).toBeNull();
		expect(placementFailureNonExecutionProof("boom", AT)).toBeNull();
	});
});

describe("retireBuyAction (sites: pending insert failed, assignment retired, knownNoOrder, runtime teardown)", () => {
	const proof = {
		source: "pre_dispatch_retirement" as const,
		reason: "assignment_retired",
		observed_at: AT,
	};
	const retire = async (
		from: string | null,
		withProof: typeof proof | null,
		requireUnsubmitted: boolean,
	) => {
		const calls: string[] = [];
		const markKnownRejectedFrom = vi.fn(async () => {
			calls.push("markKnownRejectedFrom");
			return from;
		});
		const markError = vi.fn(async () => {
			calls.push("markError");
		});
		await retireBuyAction(
			{ store: { markKnownRejectedFrom }, ledger: { markError } as never },
			{ id: "action-1", clientOrderId: "coid-1" },
			"assignment retired before venue dispatch",
			withProof,
			requireUnsubmitted,
		);
		expect(calls).toEqual(["markKnownRejectedFrom", "markError"]);
		expect(markKnownRejectedFrom).toHaveBeenCalledWith(
			"action-1",
			"assignment retired before venue dispatch",
		);
		return markError.mock.calls[0]?.[0];
	};
	const unproven = {
		client_order_id: "coid-1",
		error: "assignment retired before venue dispatch",
	};

	it.each(["reserved", "ledgered"])(
		"a pre-dispatch site writes the proof when the action moved from %s",
		async (from) => {
			expect(await retire(from, proof, true)).toEqual({
				...unproven,
				non_execution_proof: proof,
			});
		},
	);

	it("a pre-dispatch site writes no proof when the action moved from submitting (another process may have dispatched it)", async () => {
		expect(await retire("submitting", proof, true)).toEqual(unproven);
	});

	it("an error-derived proof (knownNoOrder) holds from submitting", async () => {
		expect(await retire("submitting", proof, false)).toEqual({
			...unproven,
			non_execution_proof: proof,
		});
	});

	it("keeps today's unproven error when the action did not move", async () => {
		expect(await retire(null, proof, true)).toEqual(unproven);
		expect(await retire(null, proof, false)).toEqual(unproven);
	});

	it("keeps today's unproven error when the failure has no proof", async () => {
		expect(await retire("ledgered", null, true)).toEqual(unproven);
		expect(await retire("submitting", null, false)).toEqual(unproven);
	});
});

describe("runtime teardown (site: cancelAll on a reserved or ledgered action)", () => {
	it("a retired assignment retires a ledgered, never-submitted BUY with pre_dispatch_retirement runtime_disabled", async () => {
		const ledgered = {
			id: "action-ledgered",
			runId: "run-1",
			clientOrderId: "coid-ledgered",
			orderId: null,
			conditionId: "condition",
			tokenId: "token",
			cohortKey: "cohort",
			marketId: "prediction-market:polymarket:condition",
			outcome: "0",
			shares: 2,
			filledShares: 0,
			notionalUsdc: 1,
			limitPrice: 0.5,
			status: "ledgered",
		};
		const markKnownRejectedFrom = vi.fn(async () => "ledgered");
		const markError = vi.fn(async () => undefined);
		const placeBuy = vi.fn();
		const logger = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
			child() {
				return this;
			},
		};
		const handle = startPositionGapActor({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row",
			isAssignmentCurrent: vi.fn(async () => false),
			scope: {
				billingAccountId: "billing-account",
				createdByUserId: "user",
				targetId: "wallet-derived-target",
			},
			targetWallet: "0x1111111111111111111111111111111111111111",
			configRevision: "revision",
			configuredBudgetUsdc: 10,
			positionGapBudgetGroup: {
				positionGapTargetCount: 1,
				explicitBudgetTotalUsdc: 10,
				automaticTargetCount: 0,
				unbudgetedTargetCount: 0,
			},
			source: { fetchSince: vi.fn() },
			refresh: { refreshFull: vi.fn(), readFresh: vi.fn() } as never,
			store: {
				recoverSubmittingAsAmbiguous: vi.fn(async () => 0),
				loadPlannerState: vi.fn(async () => ({
					cohorts: [],
					openBuyOrders: [],
					activeBuys: [ledgered],
				})),
				markKnownRejectedFrom,
			} as never,
			ledger: { markError } as never,
			getExecutionMode: vi.fn(async () => "paper" as const),
			executionForMode: () => ({ placeBuy }) as never,
			fillEvidence: {} as never,
			getWalletCashUsdc: vi.fn(),
			getTargetCashUsdc: vi.fn(),
			getAuthoritativeHoldings: vi.fn(),
			publishTargetSnapshot: vi.fn(),
			logger,
			now: () => Date.parse(AT),
			setInterval: vi.fn(() => 1 as never),
			clearInterval: vi.fn(),
		});

		await vi.waitFor(() => expect(markError).toHaveBeenCalled());
		expect(markKnownRejectedFrom).toHaveBeenCalledWith(
			"action-ledgered",
			"runtime_disabled",
		);
		expect(markError).toHaveBeenCalledWith({
			client_order_id: "coid-ledgered",
			error: "runtime_disabled",
			non_execution_proof: {
				source: "pre_dispatch_retirement",
				reason: "runtime_disabled",
				observed_at: AT,
			},
		});
		expect(placeBuy).not.toHaveBeenCalled();
		void handle;
	});
});
