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
import {
	applyBookOnFetch,
	createBookFirstTargetReads,
} from "@/features/copy-trade/target-book-reads";
import {
	BOOK_MAX_SNAPSHOT_AGE_MS,
	type BookRow,
	createTargetFillBook,
} from "@/features/copy-trade/target-fill-book";
import type { TargetConditionPositionView } from "@/features/copy-trade/types";
import type {
	OrderLedger,
	TenantOrderLedger,
	TenantScopedRecordDecisionInput,
} from "@/features/trading/order-ledger.types";

const WALLET = "0x2005d16a00000000000000000000000000000000";
const OBSERVED_AT = "2026-10-07T00:00:00.000Z";
const OBSERVED_S = Date.parse(OBSERVED_AT) / 1000;
const CAPTURED_MS = Date.parse("2026-10-07T00:00:00.500Z");

const target = buildMirrorTargetConfig({
	targetWallet: WALLET,
	billingAccountId: "billing-1",
	createdByUserId: "user-1",
	sizingPolicyKind: "min_bet",
});

function chainFill(over: {
	fill_id: string;
	token: string;
	block: number;
	size_usdc: number;
	end_date?: string;
}): Fill {
	return {
		target_wallet: WALLET,
		fill_id: over.fill_id,
		source: "chain",
		market_id: "prediction-market:polymarket:condition",
		outcome: "YES",
		side: "BUY",
		price: 0.5,
		size_usdc: over.size_usdc,
		observed_at: OBSERVED_AT,
		attributes: {
			asset: over.token,
			condition_id: "condition",
			end_date: over.end_date ?? "2027-10-07T00:00:00.000Z",
			transaction_hash: `0x${over.block}`,
			log_index: 0,
			block_number: String(over.block),
		},
	};
}

const rowOtherSide: BookRow = {
	token_id: "202",
	condition_id: "condition",
	size_shares: 200,
	cost_usdc: 90,
	current_value_usdc: 100,
	current_price: 0.5,
	last_event_at_s: OBSERVED_S - 100,
};

function recordingLogger(entries: Record<string, unknown>[]) {
	const build = (bindings: Record<string, unknown>): LoggerPort => {
		const sink = (obj: Record<string, unknown>) => {
			entries.push({ ...bindings, ...obj });
		};
		return {
			debug: sink,
			info: sink,
			warn: sink,
			error: sink,
			child: (b) => build({ ...bindings, ...b }),
		} as LoggerPort;
	};
	return build({});
}

function harness(args: {
	fills: Fill[];
	book: ReturnType<typeof createTargetFillBook>;
	now: { ms: number };
	readCondition: () => Promise<TargetConditionPositionView>;
	readPortfolio: () => Promise<number>;
	openRows?: Array<{
		order_id: string;
		client_order_id: string;
		token_id: string;
		mode: "paper";
		market_id: string;
	}>;
	lookupFails?: boolean;
}) {
	const decisions: TenantScopedRecordDecisionInput[] = [];
	const logs: Record<string, unknown>[] = [];
	const tenant = {
		snapshotState: async () => ({
			today_spent_usdc: 0,
			fills_last_hour: 0,
			already_placed_ids: [],
			placed_fill_ids: [],
			position_aggregates: [],
		}),
		cumulativeIntentForMarketToken: async () => 0,
		findOpenForMarket: vi.fn(async () => {
			if (args.lookupFails) throw new Error("lookup failed");
			return args.openRows ?? [];
		}),
		findOpenForMarketSafetyCancellation: async () => [],
		recordDecision: async (d: TenantScopedRecordDecisionInput) => {
			decisions.push(d);
		},
	} as unknown as TenantOrderLedger;
	const markCanceled = vi.fn(async () => {});
	const markOrderId = vi.fn(async () => {});
	const getOrder = vi.fn(async (order_id: string) => ({
		found: {
			order_id,
			client_order_id: `client-${order_id.slice(6)}`,
			status: "canceled" as const,
			filled_size_usdc: 0,
			total_shares: 0,
			submitted_at: new Date(args.now.ms).toISOString(),
		},
	}));
	const forTenant = vi.fn(() => tenant);
	const cancelOrder = vi.fn(async () => {});
	const ledger = {
		markCanceled,
		markOrderId,
		forTenant,
	} as unknown as OrderLedger;
	const reads = createBookFirstTargetReads({
		book: args.book,
		now_ms: () => args.now.ms,
		readConditionFallback: args.readCondition,
		readPortfolioFallback: args.readPortfolio,
	});
	const source = applyBookOnFetch(
		{ fetchSince: async () => ({ fills: args.fills, newSince: 1 }) },
		args.book,
		() => args.now.ms,
	);
	const placeIntent = vi.fn<() => Promise<OrderReceipt>>();
	const run = () =>
		runMirrorTick({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row-1",
			assignmentId: "target:2026-10-07T00:00:00.000Z",
			isAssignmentCurrent: async () => true,
			source,
			ledger,
			getExecutionMode: async () => "paper" as const,
			placeIntent,
			cancelOrder,
			getOrder,
			target,
			getCursor: () => undefined,
			setCursor: () => undefined,
			logger: recordingLogger(logs),
			metrics: noopMetrics,
			clock: () => new Date(args.now.ms),
			getMarketConstraints: async () => ({
				minShares: 1,
				minUsdcNotional: 1,
				tickSize: 0.001,
			}),
			getTargetConditionPosition: reads.getTargetConditionPosition,
			getTargetPortfolioCurrentValue: reads.getTargetPortfolioCurrentValue,
			getMirrorPortfolioSnapshot: async () => ({
				currentValueUsdc: 100,
				positions: [],
			}),
		});
	const decisionLog = (fill_id: string) =>
		logs.find(
			(l) => l.event === "poly.mirror.decision" && l.fill_id === fill_id,
		);
	return {
		run,
		decisions,
		decisionLog,
		placeIntent,
		logs,
		cancelOrder,
		markCanceled,
		markOrderId,
		getOrder,
		forTenant,
		tenant,
	};
}

describe("mirror pipeline reads the target position from the chain-fed book (bug.5074)", () => {
	it("decides a fill from the book with zero Data API calls, as-of the fill, and logs provenance", async () => {
		const book = createTargetFillBook();
		const now = { ms: CAPTURED_MS + 4_000 };
		book.adoptSnapshot({
			rows: [rowOtherSide],
			captured_ms: CAPTURED_MS,
			now_ms: CAPTURED_MS,
		});
		const readCondition = vi.fn(async () => {
			throw new Error("Data API must not be called");
		});
		const readPortfolio = vi.fn(async () => {
			throw new Error("Data API must not be called");
		});
		const fill = chainFill({
			fill_id: "chain:a:0:BUY",
			token: "101",
			block: 1001,
			size_usdc: 5,
		});
		const h = harness({
			fills: [fill],
			book,
			now,
			readCondition,
			readPortfolio,
		});

		await h.run();

		expect(
			h.logs.filter((l) => l.event === "poly.order.token_scope"),
		).toHaveLength(0);
		expect(readCondition).not.toHaveBeenCalled();
		expect(readPortfolio).not.toHaveBeenCalled();
		// The decision itself depends on book data: the fill's token holds $5 of
		// a $95 condition, so it is the non-dominant side.
		expect(h.decisions).toHaveLength(1);
		expect(h.decisions[0]).toMatchObject({
			outcome: "skipped",
			reason: "target_dominant_other_side",
		});
		expect(h.decisionLog(fill.fill_id)).toMatchObject({
			order_identity_policy: "tenant_target_market_exact_token",
			fill_token_id: "101",
			target_position_source: "book",
			target_book_age_ms: 4_000,
			target_book_rows_after_fill: 0,
			target_book_unavailable_reason: null,
			target_token_size: 10,
			target_value_observed_at: new Date(CAPTURED_MS).toISOString(),
			target_token_cost_usdc: 5,
			target_dominant_token_id: "202",
			target_portfolio_current_value_usdc: 100,
		});
	});

	it("applies drained fills on arrival even when an earlier fill returns early, so a later decision sees them", async () => {
		const book = createTargetFillBook();
		const now = { ms: CAPTURED_MS + 1_000 };
		// A complete snapshot that holds nothing on this condition.
		book.adoptSnapshot({
			rows: [],
			captured_ms: CAPTURED_MS,
			now_ms: CAPTURED_MS,
		});
		const expired = chainFill({
			fill_id: "chain:expired:0:BUY",
			token: "202",
			block: 1001,
			size_usdc: 50,
			end_date: "2026-10-06T00:00:00.000Z",
		});
		const next = chainFill({
			fill_id: "chain:next:0:BUY",
			token: "101",
			block: 1002,
			size_usdc: 5,
		});
		const readCondition = vi.fn(async () => {
			throw new Error("Data API must not be called");
		});
		const h = harness({
			fills: [expired, next],
			book,
			now,
			readCondition,
			readPortfolio: async () => 100,
		});

		await h.run();

		expect(readCondition).not.toHaveBeenCalled();
		// The first fill decided and skipped without touching the book itself;
		// the second sees its $50 on the other token.
		expect(h.decisionLog(next.fill_id)).toMatchObject({
			target_position_source: "book",
			target_token_cost_usdc: 5,
			target_dominant_token_id: "202",
		});
		expect(h.decisions.at(-1)).toMatchObject({
			reason: "target_dominant_other_side",
		});
	});

	it("falls back to the existing per-fill Data API read when the snapshot is older than 180s", async () => {
		const book = createTargetFillBook();
		const now = { ms: CAPTURED_MS + BOOK_MAX_SNAPSHOT_AGE_MS + 1 };
		book.adoptSnapshot({
			rows: [rowOtherSide],
			captured_ms: CAPTURED_MS,
			now_ms: CAPTURED_MS,
		});
		const view: TargetConditionPositionView = {
			condition_id: "condition",
			tokens: [
				{
					token_id: "101",
					size_shares: 100,
					cost_usdc: 50,
					current_value_usdc: 50,
				},
			],
		};
		const readCondition = vi.fn(async () => view);
		const readPortfolio = vi.fn(async () => 77);
		const fill = chainFill({
			fill_id: "chain:stale:0:BUY",
			token: "101",
			block: 1001,
			size_usdc: 5,
		});
		const h = harness({
			fills: [fill],
			book,
			now,
			readCondition,
			readPortfolio,
		});

		await h.run();

		expect(readCondition).toHaveBeenCalledTimes(1);
		expect(readPortfolio).toHaveBeenCalledTimes(1);
		expect(h.decisionLog(fill.fill_id)).toMatchObject({
			target_position_source: "fallback",
			target_book_age_ms: null,
			target_book_unavailable_reason: "snapshot_stale",
			target_value_observed_at: new Date(now.ms).toISOString(),
			target_token_cost_usdc: 50,
			target_portfolio_current_value_usdc: 77,
		});
	});

	it("fails closed when the book is unavailable and the fallback read fails (never zero)", async () => {
		const book = createTargetFillBook(); // no snapshot yet
		const now = { ms: CAPTURED_MS };
		const fill = chainFill({
			fill_id: "chain:cold:0:BUY",
			token: "101",
			block: 1001,
			size_usdc: 5,
		});
		const h = harness({
			fills: [fill],
			book,
			now,
			readCondition: async () => {
				throw new Error("rate-limit cooldown active");
			},
			readPortfolio: async () => 100,
		});

		await h.run();

		expect(h.decisions).toHaveLength(1);
		expect(h.decisions[0]).toMatchObject({
			outcome: "skipped",
			reason: "target_position_unavailable",
		});
		// The reason survives a failed fallback read, so a weak window is diagnosable.
		expect(h.decisionLog(fill.fill_id)).toMatchObject({
			target_position_source: "fallback",
			target_book_unavailable_reason: "no_snapshot",
		});
		expect(h.placeIntent).not.toHaveBeenCalled();
	});
});

describe("token scope diagnostics preserve cancellation work", () => {
	function sellHarness(count: number, lookupFails = false) {
		const fill = {
			...chainFill({
				fill_id: "chain:scope:0:SELL",
				token: "101",
				block: 1001,
				size_usdc: 5,
			}),
			side: "SELL" as const,
		};
		return harness({
			fills: [fill],
			book: createTargetFillBook(),
			now: { ms: CAPTURED_MS },
			readCondition: async () => ({ condition_id: "condition", tokens: [] }),
			readPortfolio: async () => 100,
			lookupFails,
			openRows: Array.from({ length: count }, (_, i) => ({
				order_id: `order-${i}`,
				client_order_id: `client-${i}`,
				token_id: "101",
				mode: "paper" as const,
				market_id: fill.market_id,
			})),
		});
	}
	it("logs a bounded sample while canceling all40 matched rows", async () => {
		const h = sellHarness(40);
		await h.run();
		expect(h.cancelOrder).toHaveBeenCalledTimes(40);
		expect(h.markCanceled).not.toHaveBeenCalled();
		expect(h.getOrder).toHaveBeenCalledTimes(40);
		expect(h.markOrderId).toHaveBeenCalledTimes(40);
		for (let i = 0; i < 40; i++) {
			expect(h.cancelOrder).toHaveBeenCalledWith(`order-${i}`, "paper");
			expect(h.markOrderId).toHaveBeenCalledWith({
				client_order_id: `client-${i}`,
				receipt: {
					order_id: `order-${i}`,
					client_order_id: `client-${i}`,
					status: "canceled",
					filled_size_usdc: 0,
					total_shares: 0,
					submitted_at: new Date(CAPTURED_MS).toISOString(),
				},
				observation: "venue_get_order",
			});
		}
		expect(h.forTenant).toHaveBeenCalledWith({
			billing_account_id: target.billing_account_id,
			created_by_user_id: target.created_by_user_id,
		});
		expect(h.tenant.findOpenForMarket).toHaveBeenCalledWith({
			target_id: target.target_id,
			market_id: expect.any(String),
			token_id: "101",
		});
		const marker = h.logs.find((l) => l.event === "poly.order.token_scope");
		expect(marker).toMatchObject({
			phase: "cancel_lookup_completed",
			token_scope: "exact_token",
			requested_token_id: "101",
			matched_count: 40,
			token_rows_sampled: 32,
			token_sample_truncated: true,
			matched_token_ids: ["101"],
		});
	});
	it("logs a complete empty lookup without a cancellation", async () => {
		const h = sellHarness(0);
		await h.run();
		expect(h.cancelOrder).not.toHaveBeenCalled();
		expect(
			h.logs.find((l) => l.event === "poly.order.token_scope"),
		).toMatchObject({
			matched_count: 0,
			token_sample_truncated: false,
			matched_token_ids: [],
		});
	});
	it("does not log completed scope or cancel after a failed lookup", async () => {
		const h = sellHarness(40, true);
		await h.run();
		expect(h.cancelOrder).not.toHaveBeenCalled();
		expect(
			h.logs.filter((l) => l.event === "poly.order.token_scope"),
		).toHaveLength(0);
	});
});
