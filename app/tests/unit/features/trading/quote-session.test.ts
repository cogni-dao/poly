// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Quote session (task.1791071054) with fake ledger, venue and decision ports:
 * cancel-then-replace ordering, one unresolved order per side, decision rows
 * only on change, fail-safe withdrawal, restart cleanup and stop; truthful
 * cancel status, own fills in the next plan, and the decision detail on logs.
 */

import {
	type CancelOrderOutcome,
	cancelOutcomeFromResponse,
	type GetOrderResult,
	type OrderIntent,
	type OrderReceipt,
} from "@cogni/poly-market-provider";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import { planTwoSidedQuotes } from "@/features/algorithms/market-maker/planner/plan";
import { createMarketMakerRuntime } from "@/features/algorithms/market-maker/runtime/runtime";
import {
	AlreadyRestingError,
	type DecisionBatchRow,
	type FillAccountingPending,
	type MakerExposureSnapshot,
	type MarketExposureRow,
	type OpenOrderRow,
	type OrderLedger,
	PendingCancelLivenessConflictError,
	type QuotePendingInput,
	type TenantOrderLedger,
} from "@/features/trading/order-ledger.types";
import {
	pendingAccountingFill,
	type QuoteDecision,
	type QuoteDecisionInput,
	type QuoteFrameInput,
	type QuoteOrderIntent,
	startQuoteSession,
	withSessionFillSnapshot,
	withSessionFills,
} from "@/features/trading/quote-session";

const A = "1001";
const B = "1002";
const TARGET = "7e0c3c2e-6a43-5f51-9d3a-0b8f3c1d2e4f";
const MARKET = "prediction-market:polymarket:0xc0ffee";
const SNAPSHOT = `sha256:${"a".repeat(64)}`;

function quote(tokenId: string, limitPrice: number): QuoteOrderIntent {
	return {
		tokenId,
		level: 0,
		outcome: tokenId === A ? "Lakers" : "Celtics",
		limitPrice,
		shares: 5,
		sizeUsdc: Number((limitPrice * 5).toFixed(6)),
	};
}

function decision(
	overrides: Partial<QuoteDecision> & { signature: string },
): QuoteDecision {
	return {
		status: "ready",
		reason: "quoted",
		quoting: true,
		orders: [],
		cancellations: [],
		lineage: {
			algorithm_id: "poly.market-maker.two-sided",
			algorithm_version_id: `sha256:${"b".repeat(64)}`,
			config_hash: `sha256:${"c".repeat(64)}`,
			input_snapshot_id: SNAPSHOT,
			assignment_id: "assignment-1",
			correlation_id: "session-1:1",
		},
		inputSnapshot: {
			input_snapshot_id: SNAPSHOT,
			algorithm_id: "poly.market-maker.two-sided",
			input_contract_version: "market-maker-facts-v1",
			canonical_input: {},
			quality: { validation: "validated" },
		},
		record: { planner_digest: "d".repeat(40) },
		...overrides,
	};
}

function harness(options: {
	decide: (input: QuoteDecisionInput) => QuoteDecision | Promise<QuoteDecision>;
	readSnapshot?: () => Promise<MakerExposureSnapshot>;
	readRecoverySnapshot?: () => Promise<MakerExposureSnapshot | null>;
	accountingRevision?: () => number;
	onMarkCanceled?: (params: Record<string, unknown>) => Promise<void>;
	onInsert?: (tokenId: string) => Promise<void>;
	initialBatch?: { allowsDispatch(): boolean };
	placeFailureToken?: string;
	beforeDispatch?: (token: string) => void;
	openRows?: OpenOrderRow[];
	placeReceiptOrderId?: string;
	placeReceiptStatus?: OrderReceipt["status"];
	onUpdateStatus?: (params: Record<string, unknown>) => Promise<void>;
	markCanceled?: Array<{
		client_order_id: string;
		reason: string;
		confirmed_cancel?: { order_id: string; observed_at: string };
		maker_cancel_ack?: Record<string, unknown>;
	}>;
	updateStatus?: Array<Record<string, unknown>>;
	failCancel?: Set<string>;
	/** Venue cancel answer per order id; default `canceled`. */
	cancelOutcomes?: Record<string, CancelOrderOutcome>;
	/** Venue order read per order id; default not found. */
	orderReads?: Record<string, GetOrderResult>;
	/** Optional dynamic venue `getOrder` override (e.g., to throw FillAccountingPendingError first, then return filled). */
	getOrder?: (orderId: string) => Promise<GetOrderResult>;
	/** Optional authenticated trade-history fill lookup (`bug.5135`). */
	getOrderFillsFromTrades?: (
		orderId: string,
		query: { market?: string; afterSec?: number },
	) => Promise<{
		orderId: string;
		filledShares: number;
		filledUsdc: number;
		fillPrice: number | null;
		tradeIds: readonly string[];
	}>;
	/** markOrderId rejects this many times before it succeeds. */
	markOrderIdFailures?: number;
	beforeReceiptAck?: () => Promise<void>;
	failPlace?: boolean;
	/** recordDecision rejects on these calls (1-based). */
	decisionFailAt?: readonly number[];
	/** The session's fixed execution mode (MODE_FIXED_PER_SESSION). */
	executionMode?: "live" | "paper";
	/** Optional cancel-ack ledger hook (PR #475). */
	recordMakerCancelAck?: () => Promise<void>;
	/** insertPending finds the slot of these token ids occupied. */
	restingTokens?: ReadonlySet<string>;
	/** FRAME_CANCELS per-frame planner. */
	frameCancels?: (input: QuoteFrameInput) => QuoteDecision | null;
	/** The session's account read (READS_OFF_THE_DRAIN); absent = admitted at start. */
	refreshAccount?: () => Promise<void>;
	/** Adopt resting venue orders at initial synchronize() (`bug.5165`). */
	adoptRestingOrders?: boolean;
	onOrderAcknowledged?: (id: string) => void;
	onOrdersAdopted?: (rows: readonly OpenOrderRow[]) => void;
	/** Replaces the ledger's open-row read (e.g. to hold a resync read open). */
	findOpen?: (tokenId: string) => Promise<OpenOrderRow[]>;
	/**
	 * The open-row read also shows every order the session owns, as the real
	 * ledger does for an acked quote whose cancel failed (a resync keeps it).
	 */
	ledgerShowsOwnedOpen?: boolean;
	/** Called inside the named port call (e.g. to stop the session mid-await). */
	hooks?: {
		decide?: () => void;
		decision?: () => void;
		cancel?: () => void;
		insert?: () => void;
	};
	/** Fake-clock cost (ms) of each port call. */
	delays?: {
		insert?: number;
		venue?: number;
		mark?: number;
		decision?: number;
		decide?: number;
		/** The venue cancel call. */
		cancel?: number;
		/** The ledger's cancel write. */
		cancelMark?: number;
		/** The venue order read after an unconfirmed cancel. */
		read?: number;
	};
}) {
	const delays = {
		insert: 0,
		venue: 40,
		mark: 0,
		decision: 0,
		decide: 0,
		cancel: 0,
		cancelMark: 0,
		read: 0,
		...options.delays,
	};
	const log: string[] = [];
	const lines: Record<string, unknown>[] = [];
	let clock = 1_000_000;
	let placed = 0;
	const intents: OrderIntent[] = [];
	const markFailures = { left: options.markOrderIdFailures ?? 0 };
	let decisionCalls = 0;
	/** `mode_override` of every tenant ledger write, in call order. */
	const writeModes: string[] = [];
	const recordMakerCancelAckCalls: Array<Record<string, unknown>> = [];
	const markCanceledCalls: Array<{
		client_order_id: string;
		reason: string;
		confirmed_cancel?: { order_id: string; observed_at: string };
		maker_cancel_ack?: Record<string, unknown>;
	}> = [];
	const updateStatusCalls: Array<Record<string, unknown>> = [];
	const openRows = [...(options.openRows ?? [])];
	/** Every pending row and decision-batch entry, with the tenant it carried. */
	const pendingRows: QuotePendingInput[] = [];
	const batchRows: DecisionBatchRow[] = [];
	/** Write order: `row` (decision flush), `snapshot` (snapshot-only flush), `insert`. */
	const sequence: string[] = [];
	const insertQuotePending = async (input: QuotePendingInput) => {
		pendingRows.push(input);
		sequence.push("insert");
		writeModes.push(`insert:${input.mode}`);
		if (options.restingTokens?.has(String(input.intent.attributes?.token_id))) {
			log.push(`resting:${input.intent.attributes?.token_id}`);
			throw new AlreadyRestingError("billing-1", TARGET, MARKET);
		}
		clock += delays.insert;
		options.hooks?.insert?.();
		await options.onInsert?.(String(input.intent.attributes?.token_id));
		log.push(
			`insert:${input.intent.attributes?.token_id}@${input.intent.limit_price}`,
		);
	};
	const decisionWriter = {
		write: async (row: DecisionBatchRow) => {
			batchRows.push(row);
			sequence.push(row.decision === null ? "snapshot" : "row");
			if (row.decision === null) return;
			writeModes.push(`decision:${row.mode}`);
			options.hooks?.decision?.();
			log.push(`decision:${row.decision.reason}:${row.decision.outcome}`);
			// A flush commits later: work dispatched alongside it (venue cancels)
			// finishes first on the fake clock.
			await new Promise((resolve) => setTimeout(resolve, 0));
			clock += delays.decision;
			decisionCalls += 1;
			if (options.decisionFailAt?.includes(decisionCalls)) {
				log.push("decision_failed");
				throw new Error("statement timeout");
			}
		},
	};
	const tenant = {
		findOpenForMarket: async (args: { token_id: string }) => {
			if (options.findOpen) return options.findOpen(args.token_id);
			const rows = openRows.filter((row) => row.token_id === args.token_id);
			if (!options.ledgerShowsOwnedOpen) return rows;
			return [
				...rows,
				...session
					.ownOrders()
					.filter((order) => order.tokenId === args.token_id)
					.map(
						(order): OpenOrderRow => ({
							token_id: order.tokenId,
							client_order_id: order.clientOrderId,
							order_id: order.orderId,
							status: "open",
							billing_account_id: "billing-1",
							target_id: TARGET,
							market_id: MARKET,
							created_at: new Date(order.placedAtMs),
							mode: "live",
							limit_price: order.limitPrice,
						}),
					),
			];
		},
		marketExposure: async () => [],
		...(options.readSnapshot
			? { marketExposureSnapshot: options.readSnapshot }
			: {}),
	} as unknown as TenantOrderLedger;
	const ledger = {
		forTenant: () => tenant,
		insertQuotePending,
		markOrderId: async (params: { receipt: OrderReceipt }) => {
			clock += delays.mark;
			if (options.beforeReceiptAck) await options.beforeReceiptAck();
			if ((markFailures.left ?? 0) > 0) {
				markFailures.left -= 1;
				log.push(`ack_failed:${params.receipt.order_id}`);
				throw new Error("statement timeout");
			}
			log.push(`ack:${params.receipt.order_id}`);
		},
		markError: async (params: { client_order_id: string; error: string }) => {
			log.push(`error:${params.error}`);
		},
		updateStatus: async (params: {
			status: string;
			total_shares?: number;
			reason?: string;
		}) => {
			updateStatusCalls.push(params as Record<string, unknown>);
			if (options.onUpdateStatus) {
				await options.onUpdateStatus(params as Record<string, unknown>);
			}
			log.push(
				`updated:${params.status}:${params.total_shares ?? 0}:${params.reason}`,
			);
		},
		recordMakerCancelAck: async (params: Record<string, unknown>) => {
			recordMakerCancelAckCalls.push(params);
		},
		markCanceled: async (params: {
			client_order_id: string;
			reason: string;
			confirmed_cancel?: { order_id: string; observed_at: string };
			maker_cancel_ack?: Record<string, unknown>;
		}) => {
			clock += delays.cancelMark;
			markCanceledCalls.push(params);
			await options.onMarkCanceled?.(params);
			log.push(`marked_canceled:${params.reason}`);
			const index = openRows.findIndex(
				(row) => row.client_order_id === params.client_order_id,
			);
			if (index >= 0) openRows.splice(index, 1);
		},
		...(options.recordMakerCancelAck
			? { recordMakerCancelAck: options.recordMakerCancelAck }
			: {}),
	} as unknown as OrderLedger;
	const venue = {
		placeOrder: async (
			intent: OrderIntent,
			fence?: () => boolean,
		): Promise<OrderReceipt> => {
			const token = String(intent.attributes?.token_id);
			options.beforeDispatch?.(token);
			if (options.placeFailureToken === token)
				throw new Error("network uncertainty");
			if (fence && !fence()) {
				const error = Object.assign(new Error("fenced"), {
					name: "PolyTradeExecutorError",
					code: "not_authorized",
					reason: "dispatch_fence",
				});
				throw error;
			}
			placed += 1;
			clock += delays.venue;
			intents.push(intent);
			log.push(`place:${intent.attributes?.token_id}@${intent.limit_price}`);
			if (options.failPlace) throw new Error("authorize_denied");
			return {
				order_id: options.placeReceiptOrderId ?? `ord-${placed}`,
				client_order_id: intent.client_order_id,
				status: options.placeReceiptStatus ?? "open",
				filled_size_usdc:
					options.placeReceiptStatus === "filled" ? intent.size_usdc : 0,
				...(options.placeReceiptStatus === "filled"
					? {
							total_shares: intent.size_usdc / (intent.limit_price ?? 1),
							fill_price: intent.limit_price ?? 1,
						}
					: {}),
				submitted_at: new Date(clock).toISOString(),
			} as OrderReceipt;
		},
		cancelOrder: async (orderId: string): Promise<CancelOrderOutcome> => {
			options.hooks?.cancel?.();
			clock += delays.cancel;
			if (options.failCancel?.has(orderId)) {
				log.push(`cancel_failed:${orderId}`);
				throw new Error("venue down");
			}
			log.push(`cancel:${orderId}`);
			return options.cancelOutcomes?.[orderId] ?? { status: "canceled" };
		},
		getOrder: async (orderId: string): Promise<GetOrderResult> => {
			clock += delays.read;
			log.push(`get_order:${orderId}`);
			if (options.getOrder) return options.getOrder(orderId);
			return options.orderReads?.[orderId] ?? { status: "not_found" };
		},
		...(options.getOrderFillsFromTrades
			? { getOrderFillsFromTrades: options.getOrderFillsFromTrades }
			: {}),
	};
	const logger = {
		debug: () => {},
		info: (obj: Record<string, unknown>) =>
			lines.push({ ...obj, logLevel: "info" }),
		warn: (obj: Record<string, unknown>) =>
			lines.push({ ...obj, logLevel: "warn" }),
		error: (obj: Record<string, unknown>) =>
			lines.push({ ...obj, logLevel: "error" }),
		child() {
			return logger;
		},
	};
	const inputs: QuoteDecisionInput[] = [];
	const timers: Array<() => void> = [];
	const session = startQuoteSession({
		sessionId: "session-1",
		tenant: { billing_account_id: "billing-1", created_by_user_id: "user-1" },
		targetId: TARGET,
		marketId: MARKET,
		conditionId: "0xc0ffee",
		tokenIds: [A, B],
		ledger,
		decisionWriter,
		venue,
		...(options.initialBatch ? { initialBatch: options.initialBatch } : {}),
		...(options.accountingRevision
			? { accountingRevision: options.accountingRevision }
			: {}),
		...(options.readRecoverySnapshot
			? { readRecoverySnapshot: options.readRecoverySnapshot }
			: {}),
		executionMode: options.executionMode ?? "paper",
		decide: async (input) => {
			clock += delays.decide;
			options.hooks?.decide?.();
			inputs.push(input);
			return options.decide(input);
		},
		now: () => clock,
		logger,
		...(options.frameCancels === undefined
			? {}
			: { frameCancels: options.frameCancels }),
		...(options.refreshAccount === undefined
			? {}
			: { refreshAccount: options.refreshAccount }),
		...(options.adoptRestingOrders === true
			? { adoptRestingOrders: true }
			: {}),
		...(options.onOrderAcknowledged
			? { onOrderAcknowledged: options.onOrderAcknowledged }
			: {}),
		...(options.onOrdersAdopted === undefined
			? {}
			: { onOrdersAdopted: options.onOrdersAdopted }),
		setInterval: ((fn: () => void) => {
			timers.push(fn);
			return 0;
		}) as unknown as typeof globalThis.setInterval,
		clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
	});
	return {
		session,
		log,
		lines,
		inputs,
		intents,
		openRows,
		writeModes,
		pendingRows,
		batchRows,
		sequence,
		decisionWriter,
		markCanceledCalls,
		updateStatusCalls,
		recordMakerCancelAckCalls,
		tick(ms: number) {
			clock += ms;
		},
		/** Fire the session's resync timer once. */
		fireTimer() {
			for (const fn of timers) fn();
		},
		now: () => clock,
	};
}

describe("quote session", () => {
	it("permits both initial legs and ordinary quoting after acceptance", async () => {
		let checks = 0;
		let replace = false;
		const h = harness({
			initialBatch: {
				allowsDispatch: () => {
					checks += 1;
					return true;
				},
			},
			decide: () =>
				replace
					? decision({
							signature: "replacement",
							orders: [quote(A, 0.48)],
							cancellations: [
								{ orderId: "ord-1", tokenId: A, reason: "replace" },
							],
						})
					: decision({
							signature: "first",
							orders: [quote(A, 0.47), quote(B, 0.52)],
						}),
		});
		await h.session.idle();
		expect(h.intents).toHaveLength(2);
		expect(checks).toBe(3);
		replace = true;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.intents).toHaveLength(3);
		expect(checks).toBe(3);
		expect(h.session.state()).toBe("resting");
	});

	it("keeps the first batch fence on both legs after one is accepted", async () => {
		let allowed = true;
		const h = harness({
			initialBatch: { allowsDispatch: () => allowed },
			beforeDispatch: (token) => {
				if (token === B) allowed = false;
			},
			decide: () =>
				decision({
					signature: "first",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
		});
		await h.session.idle();
		expect(h.intents.map((intent) => intent.attributes?.token_id)).toEqual([A]);
		expect(h.session.state()).toBe("resting");
	});

	it("blocks further placements when an initial leg has an uncertain outcome", async () => {
		const h = harness({
			initialBatch: { allowsDispatch: () => true },
			placeFailureToken: B,
			decide: () =>
				decision({
					signature: "first",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
		});
		await h.session.idle();
		expect(h.session.state()).toBe("blocked");
		h.tick(10_000);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.intents).toHaveLength(1);
		expect(h.session.state()).toBe("blocked");
	});

	it("stops after the first batch is refused at dispatch and never retries", async () => {
		let checks = 0;
		const h = harness({
			initialBatch: { allowsDispatch: () => ++checks === 1 },
			decide: () =>
				decision({
					signature: "first",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
		});
		await h.session.idle();
		expect(h.intents).toHaveLength(0);
		expect(h.session.state()).toBe("stopped");
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.intents).toHaveLength(0);
	});

	it("summarizes denied evaluations independently of venue acknowledgment", async () => {
		const h = harness({
			decide: () => decision({ orders: [quote(A, 0.47)] }),
			failPlace: true,
			delays: { decide: 100 },
		});
		await h.session.idle();
		await h.session.stop();
		const summaries = h.lines.filter(
			(line) => line.phase === "evaluation_timing_summary",
		);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({
			evaluations: 1,
			decide_samples: 1,
			decide_le_100_ms: 1,
			placement_failed: 1,
		});
		expect(
			h.lines.filter((line) => line.event === "poly.quote_session.latency"),
		).toHaveLength(0);
	});

	it("accounts for no-action and decision errors without inventing timing samples", async () => {
		let call = 0;
		const h = harness({
			delays: { decide: 101 },
			decide: () => {
				call++;
				if (call === 2) throw new Error("decision_failed");
				return decision({ quoting: false, orders: [] });
			},
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() - 150 });
		await h.session.idle();
		await h.session.stop();
		const summaries = h.lines.filter(
			(line) => line.phase === "evaluation_timing_summary",
		);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({
			evaluations: 2,
			decide_samples: 1,
			decide_le_100_ms: 0,
			decide_gt_100_ms: 1,
			no_action: 1,
			pre_decision: 1,
			error: 1,
			queue_le_100_ms: 1,
			queue_le_1000_ms: 1,
			queue_max_ms: 150,
		});
	});

	it("flushes each interval once and preserves acknowledged placement latency", async () => {
		const h = harness({
			delays: { decide: 100 },
			decide: () => decision({ orders: [quote(A, 0.47)] }),
		});
		await h.session.idle();
		h.fireTimer();
		await h.session.idle();
		await h.session.stop();
		const countAtStop = h.lines.filter(
			(line) => line.phase === "evaluation_timing_summary",
		).length;
		h.fireTimer(); // a callback queued before clearInterval cannot flush twice
		const summaries = h.lines.filter(
			(line) => line.phase === "evaluation_timing_summary",
		);
		expect(summaries).toHaveLength(countAtStop);
		expect(summaries.reduce((n, row) => n + Number(row.evaluations), 0)).toBe(
			h.inputs.length,
		);
		expect(summaries[0]).toMatchObject({
			decide_samples: 1,
			decide_le_100_ms: 1,
			completed: 1,
		});
		expect(
			h.lines.filter((line) => line.event === "poly.quote_session.latency"),
		).toHaveLength(1);
	});

	it("counts a blocked decision as measured but does not place", async () => {
		const h = harness({
			delays: { decide: 101 },
			decide: () =>
				decision({
					status: "blocked",
					reason: "stale_facts",
					quoting: false,
					orders: [],
				}),
		});
		await h.session.idle();
		await h.session.stop();
		expect(h.lines).toContainEqual(
			expect.objectContaining({
				phase: "evaluation_timing_summary",
				evaluations: 1,
				decide_samples: 1,
				decide_gt_100_ms: 1,
				blocked: 1,
			}),
		);
		expect(h.intents).toHaveLength(0);
	});

	it("cancels first, writes the changed decision alongside, and replaces after both", async () => {
		const plans = [
			decision({ signature: "s1", orders: [quote(A, 0.47), quote(B, 0.52)] }),
			decision({
				signature: "s2",
				orders: [quote(A, 0.48)],
				cancellations: [{ orderId: "ord-1", tokenId: A, reason: "replaced" }],
			}),
		];
		let call = 0;
		const h = harness({
			decide: () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision,
		});
		await h.session.idle();
		expect(h.session.state()).toBe("resting");
		h.log.length = 0;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.log).toEqual([
			"cancel:ord-1",
			"decision:quoted:placed",
			"marked_canceled:quote_replaced",
			"insert:1001@0.48",
			"place:1001@0.48",
			"ack:ord-3",
		]);
		expect(
			h.session.ownOrders().map((row) => [row.tokenId, row.limitPrice]),
		).toEqual([
			[B, 0.52],
			[A, 0.48],
		]);
	});

	it("leaves the side unreplaced and pending when its cancel fails", async () => {
		const plans = [
			decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			decision({
				signature: "s2",
				orders: [quote(A, 0.48)],
				cancellations: [{ orderId: "ord-1", tokenId: A, reason: "replaced" }],
			}),
		];
		let call = 0;
		const h = harness({
			decide: () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision,
			failCancel: new Set(["ord-1"]),
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.log).not.toContain("insert:1001@0.48");
		expect(h.session.state()).toBe("cancel_pending");
		expect(h.session.ownOrders().map((row) => row.orderId)).toEqual(["ord-1"]);
	});

	it("keeps at most one unresolved order per side", async () => {
		const h = harness({
			decide: () =>
				decision({ signature: "s1", orders: [quote(A, 0.47), quote(A, 0.46)] }),
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.log.filter((line) => line.startsWith("place:"))).toEqual([
			"place:1001@0.47",
		]);
	});

	it("writes a decision row only when the plan changes", async () => {
		let signature = "s1";
		const h = harness({
			decide: () =>
				decision({
					signature,
					quoting: false,
					reason: "pre_game",
					status: "skipped",
				}),
		});
		await h.session.idle();
		for (let i = 0; i < 3; i += 1) {
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
		}
		expect(h.log.filter((line) => line.startsWith("decision:"))).toHaveLength(
			1,
		);
		signature = "s2";
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.log.filter((line) => line.startsWith("decision:"))).toHaveLength(
			2,
		);
		expect(
			h.lines.some((line) => line.event === "poly.quote_session.refusal"),
		).toBe(true);
	});

	it("withdraws every owned order on a blocked decision", async () => {
		let blocked = false;
		const h = harness({
			decide: () =>
				blocked
					? decision({
							signature: "b",
							status: "blocked",
							reason: "stale_facts",
							quoting: false,
						})
					: decision({
							signature: "s1",
							orders: [quote(A, 0.47), quote(B, 0.52)],
						}),
		});
		await h.session.idle();
		blocked = true;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.log.filter((line) => line.startsWith("cancel:"))).toEqual([
			"cancel:ord-1",
			"cancel:ord-2",
		]);
		expect(h.log.filter((line) => line.startsWith("marked_canceled"))).toEqual([
			"marked_canceled:quote_facts_blocked",
			"marked_canceled:quote_facts_blocked",
		]);
		expect(h.session.state()).toBe("blocked");
		expect(h.session.ownOrders()).toEqual([]);
	});

	describe("cancel before the decision write (story.5036)", () => {
		const replaceThenPlace = () => {
			const plans = [
				decision({ signature: "s1", orders: [quote(A, 0.47), quote(B, 0.52)] }),
				decision({
					signature: "s2",
					orders: [quote(A, 0.48)],
					cancellations: [{ orderId: "ord-1", tokenId: A, reason: "stale" }],
				}),
			];
			let call = 0;
			return () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision;
		};

		it("acks a stale quote's cancel without waiting for a slow decision write; the placement still waits for it", async () => {
			const h = harness({
				decide: replaceThenPlace(),
				delays: { decision: 5_000, cancel: 60, venue: 40 },
			});
			await h.session.idle();
			const frameAtMs = h.now();
			h.session.wake({ reason: "book_change", observedAtMs: frameAtMs });
			await h.session.idle();
			const cancel = h.lines.find(
				(line) => line.event === "poly.quote_session.cancel_timing",
			);
			expect(cancel).toMatchObject({
				path: "replace",
				decision_write_ms: 0,
				venue_ms: 60,
				frame_to_ack_ms: 60,
				// Joins the cancel to the decision row that issued it.
				correlation_id: "session-1:1",
			});
			// The changed plan still has its row, and the replacement waited for it.
			expect(h.log.filter((line) => line.startsWith("decision:"))).toEqual([
				"decision:quoted:placed",
				"decision:quoted:placed",
			]);
			const replacement = h.lines.filter(
				(line) => line.event === "poly.quote_session.latency",
			)[2];
			expect(replacement).toMatchObject({
				limit_price: 0.48,
				stage_decision_write_ms: 5_000,
			});
			expect(replacement?.latency_ms).toBeGreaterThanOrEqual(5_000 + 40);
		});

		it("a blocked plan dispatches every cancel before its decision row, and still records the row", async () => {
			let blocked = false;
			const h = harness({
				decide: () =>
					blocked
						? decision({
								signature: "b",
								status: "blocked",
								reason: "stale_facts",
								quoting: false,
							})
						: decision({
								signature: "s1",
								orders: [quote(A, 0.47), quote(B, 0.52)],
							}),
			});
			await h.session.idle();
			blocked = true;
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			// Both venue cancels leave before the decision write and before any
			// cancel's ledger write: one order's cancel never waits on another's.
			expect(h.log.slice(0, 3)).toEqual([
				"cancel:ord-1",
				"cancel:ord-2",
				"decision:stale_facts:skipped",
			]);
			expect(
				h.log.filter((line) => line.startsWith("marked_canceled")),
			).toHaveLength(2);
			expect(h.session.state()).toBe("blocked");
			expect(h.session.ownOrders()).toEqual([]);
		});

		it("FAIL_SAFE: a decision write that fails alongside the cancel withdraws every owned order and places nothing; the next evaluation writes the row and places", async () => {
			const h = harness({ decide: replaceThenPlace(), decisionFailAt: [2] });
			await h.session.idle();
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log).toContain("cancel:ord-1");
			expect(h.log).toContain("decision_failed");
			expect(h.log).toContain("cancel:ord-2");
			expect(h.log.filter((line) => line.startsWith("insert:"))).toEqual([]);
			expect(h.session.ownOrders()).toEqual([]);
			expect(h.session.state()).toBe("blocked");
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log.filter((line) => line.startsWith("decision:"))).toEqual([
				"decision:quoted:placed",
			]);
			expect(h.log).toContain("place:1001@0.48");
		});
	});

	it("stamps the session's fixed execution mode on every ledger and decision write (no per-write venue read)", async () => {
		const plans = [
			decision({ signature: "s1", orders: [quote(A, 0.47), quote(B, 0.52)] }),
			decision({
				signature: "s2",
				orders: [quote(A, 0.48)],
				cancellations: [{ orderId: "ord-1", tokenId: A, reason: "stale" }],
			}),
		];
		let call = 0;
		const fixed = harness({
			decide: () => plans[Math.min(call++, 1)] as QuoteDecision,
			executionMode: "live",
		});
		await fixed.session.idle();
		fixed.session.wake({ reason: "book_change", observedAtMs: fixed.now() });
		await fixed.session.idle();
		expect(fixed.writeModes).toEqual([
			// First quotes: the row's flush commits before either pending row.
			"decision:live",
			"insert:live",
			"insert:live",
			// Re-quote: the row is written alongside the cancel.
			"decision:live",
			"insert:live",
		]);
	});

	it("QUOTE_PENDING_ON_THE_TRADING_POOL: every pending row and batched entry carries the session's own tenant (task.1791071088)", async () => {
		const plans = [
			decision({ signature: "s1", orders: [quote(A, 0.47), quote(B, 0.52)] }),
			decision({
				signature: "s2",
				orders: [quote(A, 0.48)],
				cancellations: [{ orderId: "ord-1", tokenId: A, reason: "stale" }],
			}),
			// Same plan again after the fill memory: an unchanged plan that places
			// writes its snapshot, never a row.
		];
		let call = 0;
		const h = harness({
			decide: () => plans[Math.min(call++, 1)] as QuoteDecision,
			executionMode: "live",
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.pendingRows.length).toBeGreaterThanOrEqual(3);
		for (const row of h.pendingRows) {
			expect(row).toMatchObject({
				billing_account_id: "billing-1",
				created_by_user_id: "user-1",
				target_id: TARGET,
				mode: "live",
			});
			expect(row.intent.attributes?.algorithm_id).toBe(
				"poly.market-maker.two-sided",
			);
		}
		expect(h.batchRows.length).toBeGreaterThan(0);
		for (const row of h.batchRows) {
			expect(row.tenant).toEqual({
				billing_account_id: "billing-1",
				created_by_user_id: "user-1",
			});
			expect(row.mode).toBe("live");
		}
	});

	describe("every cancel leaves on its frame (task.1791071082)", () => {
		const eagerOf =
			(armed: { on: boolean; orderIds: string[] }) =>
			(input: QuoteFrameInput): QuoteDecision | null => {
				if (!armed.on) return null;
				const stale = input.ownOrders.filter((order) =>
					armed.orderIds.includes(order.orderId),
				);
				if (stale.length === 0) return null;
				return decision({
					signature: `eager:${input.correlationId}`,
					status: "ready",
					reason: "stale_bid",
					quoting: false,
					cancellations: stale.map((order) => ({
						orderId: order.orderId,
						tokenId: order.tokenId,
						reason: "stale_bid",
						stale: true,
					})),
					lineage: {
						...decision({ signature: "x" }).lineage,
						correlation_id: input.correlationId,
					},
				});
			};

		it("cancels a stale bid inside the wake, before any queued evaluation, then writes its own row with the same correlation id", async () => {
			const armed = { on: false, orderIds: ["ord-1"] };
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
				frameCancels: eagerOf(armed),
			});
			await h.session.idle();
			armed.on = true;
			h.log.length = 0;
			const decidesBefore = h.inputs.length;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			// The venue cancel left synchronously, before the drain decided anything.
			expect(h.log).toEqual(["cancel:ord-1", "decision:stale_bid:skipped"]);
			expect(h.inputs).toHaveLength(decidesBefore);
			await h.session.idle();
			const line = h.lines.find(
				(row) =>
					row.event === "poly.quote_session.cancel_timing" &&
					row.path === "eager",
			);
			expect(line).toMatchObject({
				cancel_reason: "quote_stale",
				correlation_id: "session-1:frame:1",
				queue_ms: 0,
				decision_write_ms: 0,
				frame_to_ack_ms: 0,
				confirmed: true,
				settled: true,
			});
			expect(h.log).toContain("marked_canceled:quote_stale");
			// The evaluation queued by the same frame re-quotes the side once the
			// cancel settled (CANCEL_THEN_REPLACE).
			expect(h.log.filter((row) => row.startsWith("place:1001"))).toEqual([
				"place:1001@0.47",
			]);
		});

		const timingLines = (lines: Record<string, unknown>[]) =>
			lines.filter((row) => row.event === "poly.quote_session.cancel_timing");
		const twoSides = () =>
			decision({ signature: "s1", orders: [quote(A, 0.47), quote(B, 0.52)] });

		it("a changed price that is not adverse is a `replace` cancel, sent in the wake", async () => {
			let armed = false;
			const h = harness({
				decide: twoSides,
				frameCancels: (input) =>
					armed
						? decision({
								signature: "f",
								cancellations: [
									{ orderId: "ord-2", tokenId: B, reason: "replaced" },
								],
								lineage: {
									...decision({ signature: "x" }).lineage,
									correlation_id: input.correlationId,
								},
							})
						: null,
			});
			await h.session.idle();
			armed = true;
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			expect(h.log[0]).toBe("cancel:ord-2");
			await h.session.idle();
			expect(timingLines(h.lines)[0]).toMatchObject({
				path: "replace",
				cancel_reason: "quote_replaced",
				queue_ms: 0,
				correlation_id: "session-1:frame:1",
			});
			// Cancel-only frame ticks never place; even when frameCancels returns
			// desired replacement orders, the decision row must stamp "skipped".
			const frameBatch = h.batchRows.find(
				(row) => row.decision?.lineage?.correlation_id === "session-1:frame:1",
			);
			expect(frameBatch?.decision?.outcome).toBe("skipped");
		});

		it("a blocked frame withdraws every owned order in the wake (`blocked`) and records its row", async () => {
			let armed = false;
			const h = harness({
				decide: () =>
					armed
						? decision({
								signature: "b",
								status: "blocked",
								reason: "stale_facts",
								quoting: false,
							})
						: twoSides(),
				frameCancels: (input) =>
					armed
						? decision({
								signature: "b",
								status: "blocked",
								reason: "stale_facts",
								quoting: false,
								lineage: {
									...decision({ signature: "x" }).lineage,
									correlation_id: input.correlationId,
								},
							})
						: null,
			});
			await h.session.idle();
			armed = true;
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			expect(h.log.slice(0, 3)).toEqual([
				"cancel:ord-1",
				"cancel:ord-2",
				"decision:stale_facts:skipped",
			]);
			await h.session.idle();
			expect(timingLines(h.lines).map((row) => row.path)).toEqual([
				"blocked",
				"blocked",
			]);
			expect(h.lines.find((row) => row.phase === "frame_cancel")).toMatchObject(
				{
					cancelled_orders: ["ord-1", "ord-2"],
				},
			);
			expect(h.session.ownOrders()).toEqual([]);
		});

		it("an aged quote's refresh cancel also leaves on the frame (`refresh`)", async () => {
			const h = harness({ decide: twoSides, frameCancels: () => null });
			await h.session.idle();
			h.tick(5 * 60_000);
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			expect(h.log.slice(0, 2)).toEqual(["cancel:ord-1", "cancel:ord-2"]);
			await h.session.idle();
			expect(timingLines(h.lines).map((row) => row.path)).toEqual([
				"refresh",
				"refresh",
			]);
			expect(timingLines(h.lines)[0]?.frame_to_ack_ms).toBe(0);
		});

		it("CANCEL_EPOCH: a frame cancel during decide makes the queued plan re-plan, never re-place at the stale price", async () => {
			const ref: { wake?: () => void } = {};
			let stage = 0;
			const h = harness({
				decide: () => {
					if (stage === 0)
						return decision({ signature: "s1", orders: [quote(A, 0.47)] });
					if (stage === 1) {
						// Decided on the old book: keeps ord-1 and adds B at 0.52.
						stage = 2;
						ref.wake?.();
						return decision({ signature: "s2", orders: [quote(B, 0.52)] });
					}
					// The re-plan sees the frame cancel: both sides at the new prices.
					return decision({
						signature: "s3",
						orders: [quote(A, 0.46), quote(B, 0.51)],
					});
				},
				frameCancels: (input) =>
					stage === 2 &&
					input.ownOrders.some((order) => order.orderId === "ord-1")
						? decision({
								signature: "f",
								cancellations: [
									{
										orderId: "ord-1",
										tokenId: A,
										reason: "stale_bid",
										stale: true,
									},
								],
								lineage: {
									...decision({ signature: "x" }).lineage,
									correlation_id: input.correlationId,
								},
							})
						: null,
			});
			ref.wake = () =>
				h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			stage = 1;
			h.log.length = 0;
			h.session.wake({ reason: "resync", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log).toContain("cancel:ord-1");
			expect(h.log).not.toContain("place:1002@0.52");
			expect(h.log.filter((line) => line.startsWith("place:"))).toEqual([
				"place:1001@0.46",
				"place:1002@0.51",
			]);
			expect(
				h.lines.some((row) => row.phase === "replan_after_frame_cancel"),
			).toBe(true);
		});

		it("CANCEL_RETRY_COOLDOWN: a cancel that keeps failing across frames sends at most one venue retry and one row per cooldown", async () => {
			const armed = { on: false, orderIds: ["ord-1"] };
			const stale = eagerOf(armed);
			const h = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				// Same plan on every frame: one signature.
				frameCancels: (input) => {
					const plan = stale(input);
					return plan === null ? null : { ...plan, signature: "frame-plan" };
				},
				failCancel: new Set(["ord-1"]),
			});
			await h.session.idle();
			armed.on = true;
			h.log.length = 0;
			const frames = async (count: number) => {
				for (let i = 0; i < count; i += 1) {
					h.tick(100);
					h.session.wake({ reason: "book_change", observedAtMs: h.now() });
					await h.session.idle();
				}
			};
			await frames(10);
			const attempts = () =>
				h.log.filter((line) => line === "cancel_failed:ord-1").length;
			const rows = () =>
				h.log.filter((line) => line === "decision:stale_bid:skipped").length;
			expect(attempts()).toBe(1);
			expect(rows()).toBe(1);
			expect(h.session.ownOrders().map((order) => order.orderId)).toEqual([
				"ord-1",
			]);
			// After the cooldown: one retry, joined to the same row, no new row.
			h.tick(5_000);
			await frames(10);
			expect(attempts()).toBe(2);
			expect(rows()).toBe(1);
			const lines = h.lines.filter(
				(row) =>
					row.event === "poly.quote_session.cancel_timing" &&
					row.path === "eager",
			);
			expect(lines.map((row) => row.correlation_id)).toEqual([
				"session-1:frame:1",
				"session-1:frame:1",
			]);
		});

		it("never cancels one order twice when the planner also names it", async () => {
			const armed = { on: false, orderIds: ["ord-1"] };
			let call = 0;
			const plans = [
				decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				decision({
					signature: "s2",
					cancellations: [{ orderId: "ord-1", tokenId: A, reason: "stale" }],
				}),
			];
			const h = harness({
				decide: () => plans[Math.min(call++, 1)] as QuoteDecision,
				frameCancels: eagerOf(armed),
				delays: { cancelMark: 50 },
			});
			await h.session.idle();
			armed.on = true;
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log.filter((row) => row.startsWith("cancel:"))).toEqual([
				"cancel:ord-1",
			]);
			expect(
				h.lines.filter(
					(row) => row.event === "poly.quote_session.cancel_timing",
				),
			).toHaveLength(1);
		});

		it("FAIL_SAFE: a failed eager decision row withdraws every owned order and blocks", async () => {
			const armed = { on: false, orderIds: ["ord-1"] };
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
				frameCancels: eagerOf(armed),
				// Call 1 is the plan's row; call 2 is the eager row.
				decisionFailAt: [2],
			});
			await h.session.idle();
			armed.on = true;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(
				h.lines.some((row) => row.phase === "frame_decision_write_failed"),
			).toBe(true);
			// Fail safe: the evaluation fails and withdraws every owned order.
			expect(h.lines.some((row) => row.phase === "evaluation_failed")).toBe(
				true,
			);
			const failSafe = h.log.indexOf("decision_failed");
			expect(h.log.slice(failSafe)).toContain("cancel:ord-2");
			expect(h.log.slice(failSafe)).toContain(
				"marked_canceled:quote_facts_blocked",
			);
			expect(
				h.lines.some(
					(row) => row.phase === "transition" && row.to === "blocked",
				),
			).toBe(true);
		});

		it("re-plans before placing when an eager cancel finds a fill", async () => {
			const armed = { on: false, orderIds: ["ord-1"] };
			const h = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				frameCancels: eagerOf(armed),
				cancelOutcomes: {
					"ord-1": { status: "not_canceled", reason: "matched" },
				},
				orderReads: {
					"ord-1": {
						found: {
							order_id: "ord-1",
							client_order_id: "c",
							status: "filled",
							filled_size_usdc: 2.35,
							fill_price: 0.47,
							total_shares: 5,
							submitted_at: new Date(0).toISOString(),
						},
					},
				},
			});
			await h.session.idle();
			armed.on = true;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log).toContain("updated:filled:5:quote_stale");
			expect(
				h.inputs.some((input) =>
					(input.ownFills ?? []).some((fill) => fill.shares === 5),
				),
			).toBe(true);
		});
	});

	describe("decision rows go through the batched writer (task.1791071088)", () => {
		it("commits the row before any venue call: placements wait for the flush that holds it", async () => {
			let release: () => void = () => {};
			const flushed = new Promise<void>((resolve) => {
				release = resolve;
			});
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
			});
			// Hold every flush until released.
			const write = h.decisionWriter.write;
			h.decisionWriter.write = async (row) => {
				await flushed;
				return write(row);
			};
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(h.intents).toEqual([]);
			expect(h.log.filter((line) => line.startsWith("insert:"))).toEqual([]);
			release();
			await h.session.idle();
			const firstPlace = h.log.findIndex((line) => line.startsWith("place:"));
			const row = h.log.indexOf("decision:quoted:placed");
			expect(row).toBeGreaterThanOrEqual(0);
			expect(firstPlace).toBeGreaterThan(row);
			expect(h.intents).toHaveLength(2);
		});

		it("an evaluation that places without a changed row still writes its snapshot before the insert", async () => {
			const h = harness({
				// One plan throughout: the refresh re-places A under the same row.
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			});
			await h.session.idle();
			expect(h.sequence).toEqual(["row", "insert"]);
			h.tick(5 * 60_000);
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log).toContain("marked_canceled:quote_replaced");
			expect(h.sequence).toEqual(["row", "insert", "snapshot", "insert"]);
			expect(h.batchRows[1]).toMatchObject({
				decision: null,
				input_snapshot: expect.objectContaining({
					input_snapshot_id: SNAPSHOT,
				}),
			});
		});

		it("an occupied first slot: the row was written first, and the other side still places", async () => {
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
				restingTokens: new Set([A]),
			});
			await h.session.idle();
			expect(h.log).toEqual([
				"decision:quoted:placed",
				"resting:1001",
				"insert:1002@0.52",
				"place:1002@0.52",
				"ack:ord-1",
			]);
		});

		it("a failed flush places nothing and fails safe; the next evaluation writes the row and places", async () => {
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
				decisionFailAt: [1],
			});
			await h.session.idle();
			expect(h.intents).toEqual([]);
			expect(h.session.state()).toBe("blocked");
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log.filter((line) => line.startsWith("decision:"))).toHaveLength(
				2,
			);
			expect(h.intents).toHaveLength(2);
		});
	});

	it("samples latency from the book change to the resting ack", async () => {
		const h = harness({
			decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
		});
		await h.session.idle();
		const latency = h.lines.find(
			(line) => line.event === "poly.quote_session.latency",
		);
		expect(latency).toMatchObject({ latency_ms: 40, rests: true, token_id: A });
	});

	it("never logs a top-level `level` field (pino's level), so failures stay filterable", async () => {
		const h = harness({
			decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			failCancel: new Set(),
		});
		await h.session.idle();
		const sample = h.lines.find(
			(line) => line.event === "poly.quote_session.latency",
		);
		expect(sample).toMatchObject({ quote_level: 0 });
		for (const line of h.lines) expect(line).not.toHaveProperty("level");
	});

	it("reports per-stage spans on every latency sample, timed to the venue ack", async () => {
		const h = harness({
			decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			delays: { decide: 12, decision: 30, insert: 25, venue: 80, mark: 15 },
		});
		await h.session.idle();
		const sample = h.lines.find(
			(line) => line.event === "poly.quote_session.latency",
		);
		expect(sample).toMatchObject({
			stage_queue_ms: 0,
			stage_decide_ms: 12,
			// The row's flush, then one pending insert.
			stage_decision_write_ms: 30,
			stage_insert_ms: 25,
			stage_venue_ms: 80,
			stage_mark_ms: 15,
			latency_ms: 12 + 30 + 25 + 80,
			recorded_latency_ms: 12 + 30 + 25 + 80 + 15,
		});
	});

	it("issues both sides' placements together after every cancel settled", async () => {
		const h = harness({
			decide: () =>
				decision({ signature: "s1", orders: [quote(A, 0.47), quote(B, 0.52)] }),
			delays: { venue: 100 },
		});
		await h.session.idle();
		const samples = h.lines.filter(
			(line) => line.event === "poly.quote_session.latency",
		);
		expect(samples).toHaveLength(2);
		// The decision row rides in the first insert; the second side's insert
		// waits for that commit, not for the first side's venue call.
		expect(h.log[0]).toBe("decision:quoted:placed");
		const firstAck = h.log.findIndex((line) => line.startsWith("ack:"));
		expect(h.log.indexOf("insert:1001@0.47")).toBeLessThan(
			h.log.indexOf("insert:1002@0.52"),
		);
		expect(h.log.indexOf("insert:1002@0.52")).toBeLessThan(firstAck);
	});

	it("coalesces wakes behind a running evaluation into one, keeping the earliest stamp", async () => {
		const ref: { wake?: (at: number) => void; now?: () => number } = {};
		let call = 0;
		let firstStamp = 0;
		const h = harness({
			decide: () => {
				call += 1;
				if (call === 2) {
					// Three book changes land while evaluation 2 runs.
					const t = ref.now?.() ?? 0;
					firstStamp = t;
					ref.wake?.(t);
					ref.wake?.(t + 1);
					ref.wake?.(t + 2);
				}
				return call >= 3
					? decision({ signature: "q", orders: [quote(A, 0.47)] })
					: decision({ signature: `idle${call}`, quoting: false });
			},
		});
		ref.wake = (at) =>
			h.session.wake({ reason: "book_change", observedAtMs: at });
		ref.now = h.now;
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		// One evaluation absorbed all three wakes; nothing ran in parallel.
		expect(call).toBe(3);
		expect(h.log.filter((line) => line.startsWith("insert:"))).toHaveLength(1);
		const sample = h.lines.find(
			(line) => line.event === "poly.quote_session.latency",
		);
		expect(sample).toMatchObject({ coalesced_wakes: 2 });
		expect(sample?.latency_ms).toBe(h.now() - firstStamp);
	});

	it("summarizes how often each reason decided, refusals included", async () => {
		let reason = "market_cap";
		const h = harness({
			decide: () =>
				decision({
					signature: reason,
					reason,
					quoting: false,
					status: "skipped",
					spreadCents: reason === "pre_game" ? 12 : 3,
				}),
		});
		await h.session.idle();
		for (const next of ["market_cap", "market_cap", "pre_game"]) {
			reason = next;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
		}
		await h.session.stop();
		const summary = h.lines.find((line) => line.phase === "reason_summary");
		expect(summary).toMatchObject({
			reasons: { market_cap: 3, pre_game: 1 },
			spread_a_cents: { le_4c: 3, gt_10c: 1 },
			evaluations: 4,
		});
	});

	describe("a cancel the venue does not confirm (task.1791071054 finding 1)", () => {
		it("reads the venue's cancel body: listed, refused with its reason, or neither", () => {
			expect(
				cancelOutcomeFromResponse({ canceled: ["0xABC"] }, "0xabc"),
			).toEqual({ status: "canceled" });
			expect(
				cancelOutcomeFromResponse(
					{
						canceled: [],
						not_canceled: { "0xabc": "matched orders can't be canceled" },
					},
					"0xABC",
				),
			).toEqual({
				status: "not_canceled",
				reason: "matched orders can't be canceled",
			});
			// The V2 client camel-cases the refusal map.
			expect(
				cancelOutcomeFromResponse(
					{ canceled: [], notCanceled: { "0xabc": "" } },
					"0xabc",
				),
			).toEqual({ status: "not_canceled", reason: "unspecified" });
			expect(cancelOutcomeFromResponse(undefined, "0xabc")).toEqual({
				status: "unconfirmed",
			});
			expect(
				cancelOutcomeFromResponse({ canceled: ["0xother"] }, "0xabc"),
			).toEqual({ status: "unconfirmed" });
		});

		const replan = (input: QuoteDecisionInput) =>
			input.ownFills?.some((fill) => fill.tokenId === A)
				? // The inventory cap after the fill: quote only the other side.
					decision({
						signature: "capped",
						reason: "inventory_cap",
						orders: [quote(B, 0.52)],
					})
				: input.trigger.reason === "book_change"
					? decision({
							signature: "s2",
							orders: [quote(A, 0.48), quote(B, 0.52)],
							cancellations: [
								{ orderId: "ord-1", tokenId: A, reason: "replaced" },
							],
						})
					: decision({
							signature: "s1",
							orders: [quote(A, 0.47), quote(B, 0.52)],
						});

		it("writes a matched order filled, never canceled, and re-plans with the fill before placing", async () => {
			const h = harness({
				decide: replan,
				cancelOutcomes: {
					"ord-1": {
						status: "not_canceled",
						reason: "matched orders can't be canceled",
					},
				},
				orderReads: {
					"ord-1": {
						found: {
							order_id: "ord-1",
							client_order_id: "coid-1",
							status: "filled",
							filled_size_usdc: 2.35,
							fill_price: 0.47,
							total_shares: 5,
							submitted_at: new Date(0).toISOString(),
						},
					},
				},
			});
			await h.session.idle();
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log).toEqual([
				"cancel:ord-1",
				"decision:quoted:placed",
				"get_order:ord-1",
				"updated:filled:5:quote_replaced",
				"decision:inventory_cap:placed",
			]);
			expect(h.log).not.toContain("marked_canceled:quote_replaced");
			expect(h.log.some((line) => line.startsWith("place:1001"))).toBe(false);
			const replanned = h.inputs.at(-1);
			expect(replanned?.trigger.reason).toBe("own_fill");
			expect(replanned?.ownFills).toEqual([
				expect.objectContaining({ tokenId: A, shares: 5, costUsdc: 2.35 }),
			]);
			expect(
				h.lines.find((line) => line.phase === "cancel_settled"),
			).toMatchObject({
				order_id: "ord-1",
				venue_outcome: "not_canceled",
				not_canceled_reason: "matched orders can't be canceled",
				venue_status: "filled",
				filled_shares: 5,
			});
			expect(h.session.ownOrders().map((row) => row.orderId)).toEqual([
				"ord-2",
			]);
		});

		it("keeps the order owned when the venue refuses and the order still rests", async () => {
			const h = harness({
				decide: replan,
				ledgerShowsOwnedOpen: true,
				cancelOutcomes: {
					"ord-1": { status: "not_canceled", reason: "busy" },
				},
				orderReads: {
					"ord-1": {
						found: {
							order_id: "ord-1",
							client_order_id: "coid-1",
							status: "open",
							filled_size_usdc: 0,
							submitted_at: new Date(0).toISOString(),
						},
					},
				},
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log.some((line) => line.startsWith("updated:"))).toBe(false);
			expect(h.log).not.toContain("marked_canceled:quote_replaced");
			expect(h.session.state()).toBe("cancel_pending");
			expect(h.session.ownOrders().map((row) => row.orderId)).toContain(
				"ord-1",
			);
		});
	});

	describe("own fills reach the planner input at once (finding 2)", () => {
		const own = (token: string, shares: number): MarketExposureRow => ({
			target_id: TARGET,
			algorithm_id: "poly.market-maker.two-sided",
			token_id: token,
			executed_shares: shares,
			executed_usdc: shares * 0.5,
			open_orders: 0,
		});
		const fill = (
			token: string,
			shares: number,
			recordedAtMs: number | null,
		) => ({
			clientOrderId: `coid-${token}-${shares}`,
			tokenId: token,
			shares,
			costUsdc: shares * 0.6,
			observedAtMs: 900,
			recordedAtMs,
		});

		it("adds fills the exposure read cannot contain and skips ones it does", () => {
			const foreign: MarketExposureRow = {
				...own(A, 7),
				target_id: "other-target",
				algorithm_id: "poly.copy-mirror.position-gap",
			};
			const rows = withSessionFills(
				[own(A, 15), foreign],
				[
					fill(A, 5, null), // ledger write not yet committed
					fill(A, 3, 1_500), // committed after the read started
					fill(A, 4, 500), // committed before the read: already counted
					fill(B, 5, null), // no own row yet for this token
				],
				TARGET,
				1_000,
			);
			expect(rows).toEqual([
				{ ...own(A, 15), executed_shares: 23, executed_usdc: 7.5 + 4.8 },
				foreign,
				{
					target_id: TARGET,
					algorithm_id: null,
					token_id: B,
					executed_shares: 5,
					executed_usdc: 3,
					open_orders: 0,
				},
			]);
		});
	});

	it("names the decision detail on the refusal line and the reason summary (finding 3)", async () => {
		const detail = "book age_ms=6100/1100 stale_after_ms=5000";
		const h = harness({
			decide: () =>
				decision({
					signature: "b",
					status: "blocked",
					reason: "stale_facts",
					quoting: false,
					detail,
				}),
		});
		await h.session.idle();
		await h.session.stop();
		expect(
			h.lines.find((line) => line.event === "poly.quote_session.refusal"),
		).toMatchObject({ reason: "stale_facts", detail });
		expect(
			h.lines.find((line) => line.phase === "reason_summary"),
		).toMatchObject({ reason_details: { stale_facts: detail } });
	});

	describe("a receipt write that fails after the venue accepted", () => {
		it("cancels the venue order, owns nothing and records the cancel on retry", async () => {
			const h = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 1,
			});
			await h.session.idle();
			expect(h.log).toEqual(
				expect.arrayContaining([
					"place:1001@0.47",
					"ack_failed:ord-1",
					"cancel:ord-1",
					"ack:ord-1",
					"marked_canceled:quote_receipt_write_failed",
				]),
			);
			expect(h.session.ownOrders()).toEqual([]);
			expect(
				h.lines.some(
					(line) =>
						line.phase === "receipt_write_failed" && line.logLevel === "error",
				),
			).toBe(true);
		});

		it("still cancels at the venue when the ledger stays unreachable", async () => {
			const h = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 2,
			});
			await h.session.idle();
			expect(h.log).toContain("cancel:ord-1");
			expect(h.session.ownOrders()).toEqual([]);
			expect(
				h.lines.some((line) => line.phase === "receipt_write_retry_failed"),
			).toBe(true);
		});

		it("keeps the order owned when the venue cancel also fails, so stop cancels it", async () => {
			let cancelFails = true;
			const h = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 1,
				hooks: {
					cancel: () => {
						if (cancelFails) {
							cancelFails = false;
							throw new Error("venue down");
						}
					},
				},
			});
			await h.session.idle();
			expect(h.session.ownOrders().map((row) => row.orderId)).toEqual([
				"ord-1",
			]);
			// The owned order's row gets its order id on the retry.
			expect(h.log).toContain("ack:ord-1");
			await h.session.stop();
			expect(h.log).toContain("cancel:ord-1");
			expect(h.session.ownOrders()).toEqual([]);
		});
	});

	describe("a stop that lands mid-evaluation places nothing", () => {
		const both = () =>
			decision({
				signature: `s${Math.random()}`,
				orders: [quote(A, 0.47), quote(B, 0.52)],
			});

		it.each(["decide", "decision"] as const)(
			"stopped during %s",
			async (port) => {
				const ref: { stop?: () => Promise<void> } = {};
				let armed = false;
				const h = harness({
					// Nothing to place until armed, so the armed evaluation must place.
					decide: () =>
						armed ? both() : decision({ signature: "idle", quoting: false }),
					hooks: {
						[port]: () => {
							if (armed) void ref.stop?.();
						},
					},
				});
				let stopped: Promise<void> | undefined;
				ref.stop = () => {
					stopped = h.session.stop();
					return stopped;
				};
				await h.session.idle();
				const decisionsBefore = h.log.filter((line) =>
					line.startsWith("decision:"),
				).length;
				armed = true;
				h.session.wake({ reason: "book_change", observedAtMs: h.now() });
				// Only the hook stops the session, inside the named await.
				await h.session.idle();
				expect(stopped).toBeDefined();
				await stopped;
				expect(h.intents).toEqual([]);
				// Stopped in decide: nothing written. Stopped while the decision
				// row's flush commits (task.1791071088): the row lands, and no
				// pending row is inserted.
				expect(h.log.filter((line) => line.startsWith("insert:"))).toEqual([]);
				expect(
					h.log.filter((line) => line.startsWith("decision:")).length,
				).toBe(decisionsBefore + (port === "decision" ? 1 : 0));
				expect(h.session.state()).toBe("stopped");
			},
		);

		it("stopped while the cancels settle", async () => {
			const ref: { stop?: () => Promise<void> } = {};
			let call = 0;
			const plans = [
				decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				decision({
					signature: "s2",
					orders: [quote(A, 0.48)],
					cancellations: [{ orderId: "ord-1", tokenId: A, reason: "replaced" }],
				}),
			];
			const h = harness({
				decide: () => plans[Math.min(call++, 1)] as QuoteDecision,
				hooks: { cancel: () => void ref.stop?.() },
			});
			await h.session.idle();
			ref.stop = () => h.session.stop();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.stop();
			expect(h.log).not.toContain("insert:1001@0.48");
			expect(h.intents.map((intent) => intent.limit_price)).toEqual([0.47]);
		});

		it("stopped after the pending row: the row is retired, never sent", async () => {
			const ref: { stop?: () => Promise<void> } = {};
			const h = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				hooks: { insert: () => void ref.stop?.() },
			});
			let stopped: Promise<void> | undefined;
			ref.stop = () => {
				stopped = h.session.stop();
				return stopped;
			};
			await h.session.idle();
			await stopped;
			expect(h.intents).toEqual([]);
			expect(h.log).toContain("error:quote_session_stopped_before_place");
		});
	});

	it("cancels orphan open rows of its identity at start and marks unacked ones error", async () => {
		const row = (
			clientOrderId: string,
			orderId: string | null,
		): OpenOrderRow => ({
			client_order_id: clientOrderId,
			order_id: orderId,
			status: orderId ? "open" : "pending",
			billing_account_id: "billing-1",
			target_id: TARGET,
			market_id: MARKET,
			token_id: A,
			created_at: new Date(0),
			mode: "paper",
			limit_price: 0.47,
		});
		const h = harness({
			decide: () =>
				decision({
					signature: "s1",
					quoting: false,
					reason: "pre_game",
					status: "skipped",
				}),
			openRows: [row("coid-old", "ord-old"), row("coid-unacked", null)],
		});
		await h.session.idle();
		expect(h.log.slice(0, 3)).toEqual([
			"cancel:ord-old",
			"marked_canceled:quote_session_stopped",
			"error:quote_session_unacked_at_restart",
		]);
		expect(h.session.state()).toBe("ready");
	});

	it("re-places an owned order before it ages into the sweep window", async () => {
		const h = harness({
			decide: (input) =>
				decision({
					signature: "s1",
					orders: input.ownOrders.some((row) => row.tokenId === A)
						? []
						: [quote(A, 0.47)],
				}),
		});
		await h.session.idle();
		h.tick(5 * 60_000);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(
			h.log.filter(
				(line) => line.startsWith("cancel:") || line.startsWith("place:"),
			),
		).toEqual(["place:1001@0.47", "cancel:ord-1", "place:1001@0.47"]);
	});

	it("stop cancels every owned order and ignores later wakes", async () => {
		const h = harness({
			decide: () =>
				decision({ signature: "s1", orders: [quote(A, 0.47), quote(B, 0.52)] }),
		});
		await h.session.idle();
		await h.session.stop();
		expect(h.log.filter((line) => line.startsWith("marked_canceled"))).toEqual([
			"marked_canceled:quote_session_stopped",
			"marked_canceled:quote_session_stopped",
		]);
		expect(h.session.state()).toBe("stopped");
		const before = h.inputs.length;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.inputs.length).toBe(before);
	});

	it("stop cancels only open rows of its own session, never another session's", async () => {
		const h = harness({
			decide: () =>
				decision({
					signature: "s1",
					quoting: false,
					reason: "pre_game",
					status: "skipped",
				}),
		});
		await h.session.idle();
		const row = (fillId: string, orderId: string): OpenOrderRow => ({
			client_order_id: `coid-${orderId}`,
			order_id: orderId,
			fill_id: fillId,
			status: "open",
			billing_account_id: "billing-1",
			target_id: TARGET,
			market_id: MARKET,
			token_id: A,
			created_at: new Date(0),
			mode: "paper",
			limit_price: 0.47,
		});
		h.openRows.push(
			row("session-1:1001:0:9", "ord-mine"),
			row("session-2:1001:0:1", "ord-new-leader"),
		);
		await h.session.stop();
		expect(h.log).toContain("cancel:ord-mine");
		expect(h.log).not.toContain("cancel:ord-new-leader");
	});

	it("posts BUY limit orders with the ledger identity and never a taker flag", async () => {
		const h = harness({
			decide: () =>
				decision({ signature: "s1", orders: [quote(A, 0.47), quote(B, 0.52)] }),
		});
		await h.session.idle();
		expect(h.intents).toHaveLength(2);
		for (const intent of h.intents) {
			expect(intent.side).toBe("BUY");
			expect(intent.attributes).toMatchObject({
				placement: "limit",
				quote_level: "0",
			});
			expect(intent.attributes).not.toHaveProperty("allow_taker");
			expect(intent.attributes).not.toHaveProperty("post_only");
		}
		expect(
			new Set(h.intents.map((intent) => intent.client_order_id)).size,
		).toBe(2);
	});

	describe("cancel timing (task.1791071079)", () => {
		const cancelTiming = (lines: Record<string, unknown>[]) =>
			lines.filter((line) => line.event === "poly.quote_session.cancel_timing");
		const replacePlans = () => {
			const plans = [
				decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				decision({
					signature: "s2",
					cancellations: [{ orderId: "ord-1", tokenId: A, reason: "stale" }],
				}),
			];
			let call = 0;
			return () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision;
		};

		it("times a stale quote from the book frame to the venue cancel ack, apart from the ledger write", async () => {
			const h = harness({
				decide: replacePlans(),
				delays: { decide: 10, decision: 30, cancel: 60, cancelMark: 500 },
			});
			await h.session.idle();
			h.tick(1_000);
			const frameAtMs = h.now() - 100;
			h.session.wake({ reason: "book_change", observedAtMs: frameAtMs });
			await h.session.idle();
			const lines = cancelTiming(h.lines);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatchObject({
				path: "replace",
				cancel_reason: "quote_replaced",
				trigger_reason: "book_change",
				queue_ms: 100,
				decide_ms: 10,
				// The decision row is written alongside the cancel, never before it.
				decision_write_ms: 0,
				venue_ms: 60,
				frame_to_ack_ms: 100 + 10 + 60,
				order_read_ms: null,
				ledger_ms: 500,
				total_ms: 560,
				venue_outcome: "canceled",
				confirmed: true,
				settled: true,
				still_owned: false,
				frame_clamped: false,
				order_id: "ord-1",
				token_id: A,
				logLevel: "info",
			});
		});

		it("starts the exposure at the quote's own ack when the frame predates it", async () => {
			const h = harness({
				decide: replacePlans(),
				delays: { cancel: 60 },
			});
			await h.session.idle();
			const placedAtMs = h.now();
			h.tick(300);
			// A wake stamped before the quote rested (merged into a later evaluation).
			h.session.wake({
				reason: "book_change",
				observedAtMs: placedAtMs - 5_000,
			});
			await h.session.idle();
			expect(cancelTiming(h.lines)[0]).toMatchObject({
				frame_to_ack_ms: 300 + 60,
				frame_clamped: true,
			});
		});

		it("logs a failed venue cancel as unsettled with no ack and no ledger time", async () => {
			const h = harness({
				decide: replacePlans(),
				failCancel: new Set(["ord-1"]),
				delays: { cancel: 70 },
				ledgerShowsOwnedOpen: true,
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			const line = cancelTiming(h.lines).find((row) => row.path === "replace");
			expect(line).toMatchObject({
				venue_ms: 70,
				frame_to_ack_ms: null,
				ledger_ms: null,
				venue_outcome: "error",
				confirmed: false,
				settled: false,
				still_owned: true,
			});
			expect(h.session.ownOrders().map((row) => row.orderId)).toEqual([
				"ord-1",
			]);
		});

		it("splits the order read from the ledger write when the venue does not confirm", async () => {
			const h = harness({
				decide: replacePlans(),
				cancelOutcomes: {
					"ord-1": { status: "not_found" },
				},
				delays: { cancel: 50, read: 200, cancelMark: 300 },
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(cancelTiming(h.lines)[0]).toMatchObject({
				venue_ms: 50,
				order_read_ms: 200,
				ledger_ms: 300,
				total_ms: 550,
				venue_outcome: "not_found",
				confirmed: false,
				settled: true,
			});
		});

		it("times the withdrawal of an unrecorded order on the venue only", async () => {
			const h = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 1,
				delays: { cancel: 45 },
			});
			await h.session.idle();
			const lines = cancelTiming(h.lines);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatchObject({
				path: "withdraw",
				cancel_reason: "quote_receipt_write_failed",
				venue_ms: 45,
				ledger_ms: null,
				frame_to_ack_ms: null,
				venue_outcome: "canceled",
				settled: null,
				still_owned: false,
			});
		});

		it("marks a failed orphan cancel at start as possibly still resting", async () => {
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						quoting: false,
						reason: "pre_game",
						status: "skipped",
					}),
				openRows: [
					{
						client_order_id: "coid-old",
						order_id: "ord-old",
						status: "open",
						billing_account_id: "billing-1",
						target_id: TARGET,
						market_id: MARKET,
						token_id: A,
						created_at: new Date(0),
						mode: "paper",
						limit_price: 0.47,
					} as OpenOrderRow,
				],
				failCancel: new Set(["ord-old"]),
			});
			await h.session.idle();
			expect(
				cancelTiming(h.lines).find((line) => line.path === "sync"),
			).toMatchObject({
				order_id: "ord-old",
				settled: false,
				still_owned: true,
				venue_outcome: "error",
				frame_to_ack_ms: null,
			});
		});

		it("logs one line per venue cancel on the blocked and stop paths, with no frame outside an evaluation", async () => {
			let blocked = false;
			const h = harness({
				decide: () =>
					blocked
						? decision({
								signature: "b",
								status: "blocked",
								reason: "stale_facts",
								quoting: false,
							})
						: decision({
								signature: "s1",
								orders: [quote(A, 0.47), quote(B, 0.52)],
							}),
			});
			await h.session.idle();
			blocked = true;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			blocked = false;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			await h.session.stop();
			const venueCancels = h.log.filter((line) => line.startsWith("cancel:"));
			const lines = cancelTiming(h.lines);
			expect(lines).toHaveLength(venueCancels.length);
			expect(lines.map((line) => line.path)).toEqual([
				"blocked",
				"blocked",
				"stop",
				"stop",
			]);
			for (const line of lines.filter((row) => row.path === "stop")) {
				expect(line).toMatchObject({
					frame_to_ack_ms: null,
					trigger_reason: null,
					queue_ms: null,
					cancel_reason: "quote_session_stopped",
				});
			}
			for (const line of lines.filter((row) => row.path === "blocked")) {
				expect(line.frame_to_ack_ms).toEqual(expect.any(Number));
			}
		});

		it("formats not_canceled:<reason> on cancel_timing and routes unconfirmed cancels through getOrder (bug.5136)", async () => {
			const h = harness({
				decide: replacePlans(),
				cancelOutcomes: {
					"ord-1": { status: "not_canceled", reason: "too_late" },
				},
				orderReads: {
					"ord-1": {
						found: {
							order_id: "ord-1",
							client_order_id: "coid-1",
							status: "canceled",
							filled_size_usdc: 0,
							submitted_at: new Date(0).toISOString(),
							attributes: { sizeMatched: "0" },
						},
					},
				},
				executionMode: "live",
				delays: { cancel: 25, read: 40, cancelMark: 10 },
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();

			const line = cancelTiming(h.lines)[0];
			expect(line).toMatchObject({
				venue_outcome: "not_canceled:too_late",
				confirmed: false,
				order_read_ms: 40,
				settled: true,
			});
			expect(h.updateStatusCalls[0]).toMatchObject({
				order_id: "ord-1",
				status: "canceled",
				final_order_observation: expect.objectContaining({
					source: "venue_get_order",
					order_id: "ord-1",
					status: "canceled",
					fill_evidence: "explicit_zero_size_matched",
				}),
			});

			const unconfirmed = harness({
				decide: replacePlans(),
				cancelOutcomes: { "ord-1": { status: "unconfirmed" } },
				delays: { cancel: 15, read: 55, cancelMark: 10 },
			});
			await unconfirmed.session.idle();
			unconfirmed.session.wake({
				reason: "book_change",
				observedAtMs: unconfirmed.now(),
			});
			await unconfirmed.session.idle();
			expect(unconfirmed.log).toContain("get_order:ord-1");
			expect(cancelTiming(unconfirmed.lines)[0]).toMatchObject({
				venue_outcome: "unconfirmed",
				confirmed: false,
				order_read_ms: 55,
			});
		});

		it("passes confirmed_cancel and coalesced maker_cancel_ack to markCanceled (bug.5136, story.5041)", async () => {
			const paper = harness({
				decide: replacePlans(),
				executionMode: "paper",
			});
			await paper.session.idle();
			paper.session.wake({ reason: "book_change", observedAtMs: paper.now() });
			await paper.session.idle();
			expect(paper.markCanceledCalls[0]).toMatchObject({
				reason: "quote_replaced",
				confirmed_cancel: {
					order_id: "ord-1",
				},
				maker_cancel_ack: {
					mode: "paper",
					orderId: "ord-1",
				},
			});

			const live = harness({
				decide: replacePlans(),
				executionMode: "live",
			});
			await live.session.idle();
			live.session.wake({ reason: "book_change", observedAtMs: live.now() });
			await live.session.idle();
			expect(live.recordMakerCancelAckCalls).toHaveLength(0);
			expect(live.markCanceledCalls[0]).toMatchObject({
				reason: "quote_replaced",
				confirmed_cancel: {
					order_id: "ord-1",
				},
				maker_cancel_ack: {
					mode: "live",
					orderId: "ord-1",
				},
			});
		});

		it("keeps order owned on mismatched getOrder id and guards empty order_id in withdraw (bug.5136)", async () => {
			const h = harness({
				decide: replacePlans(),
				cancelOutcomes: { "ord-1": { status: "unconfirmed" } },
				orderReads: {
					"ord-1": {
						found: {
							order_id: "ord-other",
							client_order_id: "coid-1",
							status: "canceled",
							filled_size_usdc: 0,
							submitted_at: new Date(0).toISOString(),
						},
					},
				},
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.session.ownOrders().map((o) => o.orderId)).toEqual(["ord-1"]);
			expect(cancelTiming(h.lines)[0]).toMatchObject({
				settled: false,
				still_owned: true,
			});

			const withdrawPaper = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 1,
				executionMode: "paper",
			});
			await withdrawPaper.session.idle();
			expect(withdrawPaper.markCanceledCalls[0]).toMatchObject({
				reason: "quote_receipt_write_failed",
				confirmed_cancel: { order_id: "ord-1" },
			});
			expect(withdrawPaper.log.some((l) => l.startsWith("get_order:"))).toBe(
				false,
			);
			const emptyWithdraw = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 1,
				placeReceiptOrderId: "",
				executionMode: "paper",
			});
			await emptyWithdraw.session.idle();
			expect(emptyWithdraw.log.some((l) => l.startsWith("cancel:"))).toBe(
				false,
			);
			expect(emptyWithdraw.log.some((l) => l.startsWith("get_order:"))).toBe(
				false,
			);
			expect(emptyWithdraw.markCanceledCalls[0]).toEqual({
				client_order_id: expect.any(String),
				reason: "quote_receipt_write_failed",
			});

			// Paper 404 cancel -> getOrder -> found filled synthesizes paper_order_receipt for real OrderLedger
			const { createOrderLedger } = await import(
				"@/features/trading/order-ledger"
			);
			const writtenUpdates: Record<string, unknown>[] = [];
			const fakeDb = {
				transaction: async (run: (tx: unknown) => Promise<void>) => run(fakeDb),
				execute: async () => [],
				select: () => ({
					from: () => ({
						where: () => ({
							limit: async () => [
								{
									orderId: "ord-1",
									mode: "paper",
									price: null,
									shares: null,
									feesUsdc: null,
									attributes: {
										size_usdc: 2.35,
										submitted_at: "2026-12-15T00:00:00.000Z",
									},
									status: "open",
								},
							],
						}),
					}),
				}),
				update: () => ({
					set: (patch: Record<string, unknown>) => ({
						where: () => {
							writtenUpdates.push(patch);
							return Object.assign(Promise.resolve(undefined), {
								returning: async () => [{ execMs: 1 }],
							});
						},
					}),
				}),
			};
			const realLedger = createOrderLedger({
				db: fakeDb as never,
				readDb: fakeDb as never,
				hotDb: fakeDb as never,
				logger: {
					info() {},
					warn() {},
					error() {},
					debug() {},
					child() {
						return this;
					},
				} as never,
				resolveExecutionMode: async () => "paper",
			});
			const filledPaper = harness({
				decide: replacePlans(),
				executionMode: "paper",
				cancelOutcomes: { "ord-1": { status: "not_found" } },
				orderReads: {
					"ord-1": {
						found: {
							order_id: "ord-1",
							client_order_id: "coid-1",
							status: "filled",
							filled_size_usdc: 2.35,
							fill_price: 0.47,
							total_shares: 5,
							submitted_at: new Date(0).toISOString(),
						},
					},
				},
				onUpdateStatus: (params) => realLedger.updateStatus(params as never),
			});
			await filledPaper.session.idle();
			filledPaper.session.wake({
				reason: "book_change",
				observedAtMs: filledPaper.now(),
			});
			await filledPaper.session.idle();
			expect(filledPaper.updateStatusCalls[0]).toMatchObject({
				order_id: "ord-1",
				status: "filled",
				realized_fill_source: "paper_order_receipt",
			});
			expect(writtenUpdates[0]).toMatchObject({ status: "filled" });
		});
	});
});

describe("reads off the serial drain (task.1791071087, maker-ledger-lane decision 1)", () => {
	/** A promise the test resolves or rejects by hand. */
	function deferred<T = void>() {
		let resolve!: (value: T) => void;
		let reject!: (error: unknown) => void;
		const promise = new Promise<T>((ok, fail) => {
			resolve = ok;
			reject = fail;
		});
		return { promise, resolve, reject };
	}
	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
	const microtasks = async () => {
		for (let i = 0; i < 60; i += 1) await Promise.resolve();
	};
	const warmRow = (shares = 0): OpenOrderRow => ({
		client_order_id: "coid-warm-partial",
		fill_id: "old-session:1001:0:1",
		order_id: "ord-warm-partial",
		status: shares > 0 ? "partial" : "open",
		billing_account_id: "billing-1",
		target_id: TARGET,
		market_id: MARKET,
		token_id: A,
		created_at: new Date(900_000),
		mode: "live",
		limit_price: 0.48,
		quote_level: "0",
		size_usdc: 2.4,
		executed_shares: shares,
		executed_usdc: shares * 0.45,
	});
	const warmReceipt = (
		shares: number,
		status: "partial" | "filled" = "partial",
	): OrderReceipt => ({
		order_id: "ord-warm-partial",
		client_order_id: "venue-order-id",
		status,
		submitted_at: new Date(900_000).toISOString(),
		total_shares: shares,
		filled_size_usdc: shares * 0.45,
		fill_price: 0.45,
		attributes: {
			realizedFillSource: "clob_associated_trades",
			venueFillRole: "maker",
		},
	});
	const exposureRow = (shares: number): MarketExposureRow => ({
		target_id: TARGET,
		algorithm_id: "poly.market-maker.two-sided",
		token_id: A,
		executed_shares: shares,
		executed_usdc: shares * 0.45,
		open_orders: 1,
	});

	it.each(["filled", "canceled"] as const)(
		"keeps the first %s matched hint at the original request time on warm restart",
		async (venueStatus) => {
			const ack = vi.fn();
			const read = deferred<GetOrderResult>();
			const h = harness({
				executionMode: "live",
				adoptRestingOrders: true,
				openRows: [warmRow()],
				onOrderAcknowledged: ack,
				getOrder: async () => read.promise,
				decide: () => decision({ signature: "hold", orders: [] }),
			});
			await microtasks();
			expect(ack).toHaveBeenCalledWith("coid-warm-partial");
			const started = h.now();
			h.tick(500);
			read.reject(
				Object.assign(new Error("delayed tape"), {
					code: "fill_accounting_pending",
					orderId: "ord-warm-partial",
					venueStatus,
					matchedShares: 3,
				}),
			);
			await h.session.idle();
			expect(h.markCanceledCalls[0]).toMatchObject({
				client_order_id: "coid-warm-partial",
				fill_accounting_pending: {
					matchedShares: 3,
					limitPrice: 0.48,
					nonRestingObservedAtMs: started,
				},
			});
			expect(h.log.filter((x) => x.startsWith("cancel:"))).toEqual([]);
			expect(h.intents).toHaveLength(0);
			await h.session.stop("handover");
		},
	);

	it("blocks warm admission when another writer retains a resting marker during a missing-order read", async () => {
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [warmRow()],
			getOrder: async () => ({ status: "not_found" as const }),
			onMarkCanceled: async () => {
				throw new PendingCancelLivenessConflictError({
					billingAccountId: "billing-1",
					mode: "live",
					conditionId: "0xc0ffee",
					tokenId: A,
					orderId: "ord-warm-partial",
					clientOrderId: "coid-warm-partial",
					matchedShares: 2,
					limitPrice: 0.48,
					firstPositiveAtMs: 900001,
					latestMatchedIncreaseAtMs: 900001,
					restingObservedAtMs: 1000000,
				});
			},
			decide: () =>
				decision({ signature: "would-replace", orders: [quote(A, 0.4)] }),
		});
		await h.session.idle();
		expect(h.markCanceledCalls).toHaveLength(1);
		expect(h.session.state()).toBe("blocked");
		expect(h.inputs).toHaveLength(0);
		expect(h.intents).toHaveLength(0);
		await h.session.stop("handover");
	});

	it("reconciles warm partial receipts before the first exposure read and delays admission until that read lands", async () => {
		const receiptRead = deferred<GetOrderResult>();
		const write = deferred();
		const accountRead = deferred();
		let accounted = 1;
		let readStartedAtMs = 0;
		let rows: MarketExposureRow[] = [];
		const refreshAccount = vi.fn(async () => {
			readStartedAtMs = h.now();
			rows = [exposureRow(accounted)];
			await accountRead.promise;
		});
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [warmRow(1)],
			getOrder: () => receiptRead.promise,
			onUpdateStatus: async () => {
				await write.promise;
				accounted = 2;
			},
			refreshAccount,
			decide: () => decision({ signature: "pause", orders: [] }),
		});
		await microtasks();
		expect(refreshAccount).not.toHaveBeenCalled();
		h.tick(10);
		receiptRead.resolve({ found: warmReceipt(2) });
		await microtasks();
		expect(h.updateStatusCalls[0]).toMatchObject({
			client_order_id: "coid-warm-partial",
			order_id: "ord-warm-partial",
			status: "partial",
			total_shares: 2,
			filled_size_usdc: 0.9,
			fill_price: 0.45,
			realized_fill_source: "clob_associated_trades",
			venue_fill_role: "maker",
		});
		expect(refreshAccount).not.toHaveBeenCalled();
		expect(h.inputs).toHaveLength(0);
		write.resolve();
		await microtasks();
		expect(refreshAccount).toHaveBeenCalledTimes(1);
		expect(h.session.ownOrders()[0]).toMatchObject({
			shares: 5,
			placedAtMs: 900_000,
		});
		h.tick(500);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.inputs).toHaveLength(0);
		accountRead.resolve();
		await microtasks();
		await h.session.idle();
		const fills = h.inputs[0]?.ownFills ?? [];
		expect(fills).toEqual([
			expect.objectContaining({
				shares: 2,
				priorShares: 1,
				observedAtMs: 1_000_010,
			}),
		]);
		expect(
			withSessionFills(rows, fills, TARGET, readStartedAtMs)[0],
		).toMatchObject({ executed_shares: 2, executed_usdc: 0.9 });
		expect(h.log.some((line) => line.startsWith("cancel:"))).toBe(false);
		await h.session.stop("handover");
	});

	it("does not report an unchanged warm partial as a new fill, and counts a later final increase once", async () => {
		let readStartedAtMs = 0;
		let cancel = false;
		let receipt = warmReceipt(2);
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [warmRow(2)],
			getOrder: async () => ({ found: receipt }),
			refreshAccount: async () => {
				readStartedAtMs = h.now();
			},
			cancelOutcomes: {
				"ord-warm-partial": { status: "not_canceled", reason: "matched" },
			},
			decide: (input) =>
				decision({
					signature: cancel ? "cancel" : "keep",
					orders: [],
					cancellations: cancel
						? input.ownOrders.map((order) => ({
								orderId: order.orderId,
								tokenId: A,
								level: 0,
								reason: "quote_changed" as const,
							}))
						: [],
				}),
		});
		await microtasks();
		await h.session.idle();
		expect(h.inputs[0]?.ownFills).toEqual([]);
		expect(h.lines.filter((line) => line.phase === "own_fill")).toHaveLength(0);
		h.tick(1_000);
		receipt = warmReceipt(3, "filled");
		cancel = true;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		h.session.wake({ reason: "fill", observedAtMs: h.now() });
		await h.session.idle();
		const fills = h.inputs.at(-1)?.ownFills ?? [];
		expect(fills).toEqual([
			expect.objectContaining({
				shares: 3,
				priorShares: 2,
				observedAtMs: 1_001_000,
			}),
		]);
		expect(
			withSessionFills([exposureRow(2)], fills, TARGET, readStartedAtMs)[0],
		).toMatchObject({ executed_shares: 3, executed_usdc: 1.35 });
		expect(fills[0]?.ledgerCheckpoints?.length).toBeLessThanOrEqual(3);
		expect(h.lines.filter((line) => line.phase === "own_fill")).toHaveLength(1);
		await h.session.stop("handover");
	});

	it("does not carry warm confirmed fills as debt into a later unrelated ledger fill", async () => {
		let nowMs = 1_000_000;
		let rows = [exposureRow(2)];
		const observed: number[] = [];
		const runtime = createMarketMakerRuntime({
			assignment: {
				assignmentId: "assignment-1",
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				conditionId: "0xc0ffee",
				tokens: [
					{ tokenId: A, outcome: "A" },
					{ tokenId: B, outcome: "B" },
				],
				config: {
					...DEFAULT_MARKET_MAKER_CONFIG,
					engineVersion: "v1",
					cancelP95Ms: 1_000,
				},
			},
			targetId: TARGET,
			implementationRevision: "f".repeat(40),
			plannerDigest: "e".repeat(40),
			facts: {
				current: () => ({
					conditionId: "0xc0ffee",
					tokens: [A, B].map((tokenId) => ({
						tokenId,
						outcome: tokenId,
						book: {
							bestBid: 0.48,
							bestAsk: 0.52,
							bestBidShares: 100,
							bestAskShares: 100,
							observedAtMs: nowMs,
						},
						metadata: {
							tickSize: 0.01,
							minOrderShares: 5,
							minOrderUsdc: 1,
							feeRateBps: 0,
							negRisk: false,
							acceptingOrders: true,
							observedAtMs: nowMs,
						},
					})),
					game: {
						startedAtMs: nowMs - 60_000,
						ended: false,
						period: "Q2",
						observedAtMs: nowMs,
					},
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => rows,
			now: () => nowMs,
			onFillObserved: (_tokenId, atMs) => observed.push(atMs),
		});
		await runtime.refreshAccount();
		const paused = await runtime.decide({
			nowMs,
			correlationId: "warm",
			trigger: { reason: "sync", observedAtMs: nowMs },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "warm",
					tokenId: A,
					shares: 2,
					costUsdc: 0.9,
					priorShares: 1,
					observedAtMs: nowMs - 20,
					recordedAtMs: nowMs - 10,
				},
			],
		});
		expect(observed).toEqual([nowMs - 20]);
		expect(paused.orders.map((order) => order.tokenId)).toEqual([B]);
		nowMs += 1_000;
		rows = [exposureRow(3)];
		await runtime.refreshAccount();
		expect(observed).toEqual([999_980, nowMs]);
	});

	it("keeps the included warm total while a delayed exposure read overlaps a final fill", async () => {
		const delayedRead = deferred();
		let readCount = 0;
		let readStartedAtMs = 0;
		let rows: MarketExposureRow[] = [];
		let accounted = 2;
		let cancel = false;
		let receipt = warmReceipt(3);
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [warmRow(2)],
			getOrder: async () => ({ found: receipt }),
			onUpdateStatus: async (params) => {
				accounted = Number(params.total_shares);
			},
			refreshAccount: async () => {
				readCount += 1;
				const startedAtMs = h.now();
				const snapshot = [exposureRow(accounted)];
				if (readCount === 2) await delayedRead.promise;
				readStartedAtMs = startedAtMs;
				rows = snapshot;
			},
			cancelOutcomes: {
				"ord-warm-partial": { status: "not_canceled", reason: "matched" },
			},
			decide: (input) =>
				decision({
					signature: cancel ? "cancel" : "keep",
					orders: [],
					cancellations: cancel
						? input.ownOrders.map((order) => ({
								orderId: order.orderId,
								tokenId: A,
								reason: "quote_changed",
							}))
						: [],
				}),
		});
		await microtasks();
		await h.session.idle();
		h.tick(1_000);
		h.fireTimer();
		await microtasks();
		expect(readCount).toBe(2);
		h.tick(1_000);
		receipt = warmReceipt(4, "filled");
		cancel = true;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		h.session.wake({ reason: "fill", observedAtMs: h.now() });
		await h.session.idle();
		const beforeReadFills = h.inputs.at(-1)?.ownFills ?? [];
		expect(
			withSessionFills(rows, beforeReadFills, TARGET, readStartedAtMs)[0],
		).toMatchObject({ executed_shares: 4, executed_usdc: 1.8 });
		delayedRead.resolve();
		await microtasks();
		await h.session.idle();
		const fills = h.inputs.at(-1)?.ownFills ?? [];
		expect(
			withSessionFills(rows, fills, TARGET, readStartedAtMs)[0],
		).toMatchObject({ executed_shares: 4, executed_usdc: 1.8 });
		expect(fills[0]?.ledgerCheckpoints?.length).toBeLessThanOrEqual(3);
		expect(h.lines.filter((line) => line.phase === "own_fill")).toHaveLength(2);
		await h.session.stop("handover");
	});

	it("withdraws a recovered partial when its accounting write fails and never admits stale exposure", async () => {
		const refreshAccount = vi.fn(async () => {});
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [warmRow(1)],
			getOrder: async () => ({ found: warmReceipt(2) }),
			onUpdateStatus: async () => {
				throw new Error("ledger unavailable");
			},
			refreshAccount,
			decide: () => decision({ signature: "unsafe", orders: [quote(A, 0.48)] }),
		});
		await h.session.idle();
		expect(refreshAccount).not.toHaveBeenCalled();
		expect(h.inputs).toHaveLength(0);
		expect(h.intents).toHaveLength(0);
		expect(h.log).toContain("cancel:ord-warm-partial");
		expect(h.markCanceledCalls[0]).toMatchObject({
			client_order_id: "coid-warm-partial",
		});
		await h.session.stop("handover");
	});

	it("keeps old live submissions fenced across bounded retries until reconciliation supplies identity", async () => {
		const row: OpenOrderRow = {
			...warmRow(),
			order_id: null,
			status: "pending",
			created_at: new Date(400_000),
		};
		const adopted = vi.fn();
		const getOrder = vi.fn(async () => ({
			found: {
				...warmReceipt(0),
				status: "open" as const,
				total_shares: undefined,
				fill_price: undefined,
			},
		}));
		const refreshAccount = vi.fn(async () => {});
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [row],
			getOrder,
			refreshAccount,
			onOrdersAdopted: adopted,
			decide: () => decision({ signature: "idle", orders: [] }),
		});
		await h.session.idle();
		for (let retry = 0; retry < 3; retry += 1) {
			h.tick(15_000);
			h.fireTimer();
			await microtasks();
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
		}
		expect(
			h.lines.filter((line) => line.phase === "synchronization_deferred"),
		).toHaveLength(4);
		expect(h.log.some((line) => line.startsWith("error:"))).toBe(false);
		expect(h.inputs).toHaveLength(0);
		expect(h.intents).toHaveLength(0);
		expect(refreshAccount).not.toHaveBeenCalled();
		expect(getOrder).not.toHaveBeenCalled();
		expect(adopted).not.toHaveBeenCalled();
		row.order_id = "ord-warm-partial";
		row.status = "open";
		h.tick(15_000);
		h.fireTimer();
		await microtasks();
		await h.session.idle();
		expect(getOrder).toHaveBeenCalledTimes(1);
		expect(adopted).toHaveBeenCalledTimes(1);
		expect(adopted.mock.calls[0]?.[0]).toEqual([row]);
		expect(refreshAccount).toHaveBeenCalledTimes(1);
		expect(h.inputs.length).toBeGreaterThan(0);
		await h.session.stop("handover");
	});

	it("retains paper warm recovery handling for a missing order ID", async () => {
		const h = harness({
			executionMode: "paper",
			adoptRestingOrders: true,
			openRows: [
				{ ...warmRow(), mode: "paper", order_id: null, status: "pending" },
			],
			decide: () => decision({ signature: "idle", orders: [] }),
		});
		await h.session.idle();
		expect(h.log).toContain("error:quote_session_unacked_at_restart");
		expect(h.inputs).toHaveLength(1);
		await h.session.stop("handover");
	});

	it("refuses a grown warm quantity whose cumulative cost regresses saved execution", async () => {
		const refreshAccount = vi.fn(async () => {});
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [warmRow(2)],
			getOrder: async () => ({
				found: { ...warmReceipt(3), filled_size_usdc: 0.6, fill_price: 0.2 },
			}),
			refreshAccount,
			decide: () => decision({ signature: "unsafe", orders: [quote(A, 0.48)] }),
		});
		await h.session.idle();
		expect(h.updateStatusCalls).toHaveLength(0);
		expect(refreshAccount).not.toHaveBeenCalled();
		expect(h.inputs).toHaveLength(0);
		expect(h.log).toContain("cancel:ord-warm-partial");
		await h.session.stop("handover");
	});

	it("RESYNC_DROP_RULE: a read drops an order acked before it started, and keeps one acked while it ran", async () => {
		const plans = [
			decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			decision({ signature: "s2", orders: [quote(A, 0.47), quote(B, 0.52)] }),
		];
		let call = 0;
		let held: ReturnType<typeof deferred<OpenOrderRow[]>> | null = null;
		const h = harness({
			decide: () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision,
			findOpen: (tokenId) => {
				// The start-up sync reads no rows; the timer's read is held open.
				if (held === null) return Promise.resolve([]);
				return tokenId === A ? held.promise : Promise.resolve([]);
			},
		});
		await h.session.idle();
		expect(h.session.ownOrders().map((row) => row.orderId)).toEqual(["ord-1"]);
		held = deferred<OpenOrderRow[]>();
		h.tick(1_000);
		h.fireTimer();
		await flush();
		// The read is open; an evaluation runs beside it and B is acked during it.
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.log).toContain("ack:ord-2");
		expect(h.session.ownOrders().map((row) => row.orderId)).toEqual([
			"ord-1",
			"ord-2",
		]);
		// Neither row is in the read: ord-1 was acked before it, ord-2 during it.
		held.resolve([]);
		await flush();
		await flush();
		await h.session.idle();
		// ord-1 is gone (the timer's wake may re-place side A as a new order).
		const ownedAfter = h.session.ownOrders().map((row) => row.orderId);
		expect(ownedAfter).toContain("ord-2");
		expect(ownedAfter).not.toContain("ord-1");
		expect(h.lines).toContainEqual(
			expect.objectContaining({
				phase: "resynced",
				dropped_orders: 1,
				kept_acked_during_read: 1,
			}),
		);
	});

	it("FIRST_READ_ADMITS: nothing is decided or placed until the first account read lands", async () => {
		const reads: Array<ReturnType<typeof deferred>> = [];
		const h = harness({
			decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			refreshAccount: () => {
				const read = deferred();
				reads.push(read);
				return read.promise;
			},
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(reads).toHaveLength(1);
		expect(h.inputs).toHaveLength(0);
		// A failed first read admits nothing.
		reads[0]?.reject(new Error("statement timeout"));
		await flush();
		await h.session.idle();
		expect(h.inputs).toHaveLength(0);
		expect(h.log).toEqual([]);
		expect(h.lines).toContainEqual(
			expect.objectContaining({
				phase: "account_read_failed",
				admitted: false,
			}),
		);
		// The next timer read lands: the session syncs, decides and places.
		h.fireTimer();
		expect(reads).toHaveLength(2);
		reads[1]?.resolve();
		await flush();
		await h.session.idle();
		expect(h.inputs.length).toBeGreaterThan(0);
		expect(h.log).toContain("place:1001@0.47");
		expect(h.lines).toContainEqual(
			expect.objectContaining({ phase: "admitted" }),
		);
	});

	it("the restart orphan sync runs before admission; the first sample's queue starts at admission", async () => {
		const reads: Array<ReturnType<typeof deferred>> = [];
		const h = harness({
			decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			openRows: [
				{
					client_order_id: "coid-old",
					order_id: "ord-old",
					status: "open",
					billing_account_id: "billing-1",
					target_id: TARGET,
					market_id: MARKET,
					token_id: A,
					created_at: new Date(0),
					mode: "paper",
					limit_price: 0.47,
				},
			],
			refreshAccount: () => {
				const read = deferred();
				reads.push(read);
				return read.promise;
			},
		});
		await h.session.idle();
		// The orphan is cancelled while the first read is still open.
		expect(h.log).toEqual([
			"cancel:ord-old",
			"marked_canceled:quote_session_stopped",
		]);
		expect(h.inputs).toHaveLength(0);
		h.tick(9_000);
		reads[0]?.resolve();
		await flush();
		await h.session.idle();
		const sample = h.lines.find(
			(line) => line.event === "poly.quote_session.latency",
		);
		expect(sample).toMatchObject({ stage_queue_ms: 0 });
	});

	it("admitted while the orphan sync runs: the first sample's queue still starts at admission", async () => {
		const read = deferred();
		let clockRef: { tick(ms: number): void } | null = null;
		const h = harness({
			decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			openRows: [
				{
					client_order_id: "coid-old",
					order_id: "ord-old",
					status: "open",
					billing_account_id: "billing-1",
					target_id: TARGET,
					market_id: MARKET,
					token_id: A,
					created_at: new Date(0),
					mode: "paper",
					limit_price: 0.47,
				},
			],
			refreshAccount: () => read.promise,
			hooks: {
				// The first read lands while the sync cancels the orphan, 9 s in.
				cancel: () => {
					clockRef?.tick(9_000);
					read.resolve();
				},
			},
		});
		clockRef = h;
		await flush();
		await h.session.idle();
		await flush();
		await h.session.idle();
		const sample = h.lines.find(
			(line) => line.event === "poly.quote_session.latency",
		);
		expect(sample).toMatchObject({ stage_queue_ms: 0 });
	});

	it("no evaluation awaits a database read: decide runs while the account and resync reads are open", async () => {
		const reads: Array<ReturnType<typeof deferred>> = [];
		let rowsHeld = false;
		const h = harness({
			decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			refreshAccount: () => {
				const read = deferred();
				reads.push(read);
				// The first read lands at once; later ones stay open.
				if (reads.length === 1) read.resolve();
				return read.promise;
			},
			findOpen: () =>
				rowsHeld ? new Promise<OpenOrderRow[]>(() => {}) : Promise.resolve([]),
		});
		await flush();
		await h.session.idle();
		expect(h.log).toContain("place:1001@0.47");
		rowsHeld = true;
		h.fireTimer();
		await flush();
		expect(reads).toHaveLength(2);
		const before = h.inputs.length;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.inputs.length).toBe(before + 1);
		h.fireTimer();
		expect(h.lines).toContainEqual(
			expect.objectContaining({
				phase: "evaluation_timing_summary",
				overlap: 1,
			}),
		);
		const latency = h.lines.filter(
			(line) => line.event === "poly.quote_session.latency",
		);
		expect(latency.length).toBeGreaterThan(0);
	});

	it("LEDGER_TIMING: every ledger operation logs one ledger_timing line with its op and outcome", async () => {
		let call = 0;
		const plans = [
			decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			decision({
				signature: "s2",
				orders: [quote(A, 0.48)],
				cancellations: [{ orderId: "ord-1", tokenId: A, reason: "replace" }],
			}),
		];
		const h = harness({
			executionMode: "paper",
			decide: () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision,
			refreshAccount: async () => {},
		});
		await flush();
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.markCanceledCalls[0]?.maker_cancel_ack).toMatchObject({
			mode: "paper",
			orderId: "ord-1",
		});
		const ops = h.lines
			.filter((line) => line.event === "poly.quote_session.ledger_timing")
			.map((line) => `${line.op}:${line.outcome}`);
		expect(ops).toEqual(
			expect.arrayContaining([
				"account_read:ok",
				"find_open_rows:ok",
				"insert_pending:ok",
				"mark_order_id:ok",
				"mark_canceled:ok",
			]),
		);
		for (const line of h.lines.filter(
			(row) => row.event === "poly.quote_session.ledger_timing",
		)) {
			expect(line.ledger_ms).toEqual(expect.any(Number));
			expect(line.pools).toEqual(expect.any(Array));
		}
	});

	it("keeps session alive on not_canceled FillAccountingPendingError and settles filled on tick", async () => {
		let call = 0;
		let readCount = 0;
		const plans = [
			decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			decision({
				signature: "s2",
				orders: [],
				cancellations: [{ orderId: "ord-1", tokenId: A, reason: "replace" }],
			}),
		];
		const h = harness({
			executionMode: "live",
			decide: () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision,
			cancelOutcomes: {
				"ord-1": {
					status: "not_canceled",
					reason: "order can't be found - already canceled or matched",
				},
			},
			getOrder: async (orderId) => {
				readCount += 1;
				if (readCount === 1) {
					throw Object.assign(new Error("clob matched trade pending"), {
						code: "fill_accounting_pending",
					});
				}
				if (readCount === 2) {
					return {
						found: {
							order_id: orderId,
							client_order_id: "coid-1",
							status: "partial",
							filled_size_usdc: 0.94,
							fill_price: 0.47,
							total_shares: 2,
							submitted_at: new Date(0).toISOString(),
							attributes: { realizedFillSource: "clob_associated_trades" },
						},
					};
				}
				return {
					found: {
						order_id: orderId,
						client_order_id: "coid-1",
						status: "filled",
						filled_size_usdc: 2.35,
						fill_price: 0.47,
						total_shares: 5,
						submitted_at: new Date(0).toISOString(),
						attributes: { realizedFillSource: "clob_associated_trades" },
					},
				};
			},
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.session.state()).not.toBe("blocked");
		expect(
			h.lines.some((line) => line.phase === "cancel_pending_fill_accounting"),
		).toBe(true);
		expect(h.markCanceledCalls[0]).toMatchObject({ reason: "quote_replaced" });

		// A resting partial persists its matched-increase time; the ledger retains canceled slot state.
		h.fireTimer();
		await flush();
		await h.session.idle();
		expect(h.updateStatusCalls[0]).toMatchObject({
			status: "partial",
			fill_accounting_pending: { matchedShares: 2 },
		});
		expect(
			h.lines.some(
				(line) => line.phase === "own_fill" && line.filled_shares === 2,
			),
		).toBe(true);

		// Terminal filled receipt promotes DB row on hot pool after newer liveness evidence.
		h.tick(1);
		h.fireTimer();
		await flush();
		await h.session.idle();
		expect(
			h.updateStatusCalls.find((row) => row.status === "filled"),
		).toMatchObject({
			order_id: "ord-1",
			status: "filled",
			total_shares: 5,
			hot: true,
		});
		await h.session.stop();
	});

	it("reconciles live not_found cancel via getOrderFillsFromTrades on background tick and never fabricates zero-fill observation on empty trades (bug.5135)", async () => {
		let call = 0;
		const tradeQueries: Array<{ orderId: string; afterSec?: number }> = [];
		let nextShares = 0;
		const plans = [
			decision({ signature: "s1", orders: [quote(A, 0.47)] }),
			decision({
				signature: "s2",
				orders: [],
				cancellations: [{ orderId: "ord-1", tokenId: A, reason: "replace" }],
			}),
		];
		const h = harness({
			executionMode: "live",
			decide: () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision,
			cancelOutcomes: {
				"ord-1": { status: "not_canceled", reason: "already canceled" },
			},
			orderReads: { "ord-1": { status: "not_found" } },
			getOrderFillsFromTrades: async (orderId, query) => {
				tradeQueries.push({
					orderId,
					...(query.afterSec !== undefined ? { afterSec: query.afterSec } : {}),
				});
				return {
					orderId,
					filledShares: nextShares,
					filledUsdc: nextShares * 0.47,
					fillPrice: nextShares > 0 ? 0.47 : null,
					tradeIds: nextShares > 0 ? ["t-1"] : [],
				};
			},
		});
		await h.session.idle();
		const placedAtMs = h.now();
		h.tick(200_000);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(tradeQueries).toHaveLength(0);
		expect(h.markCanceledCalls[0]).toMatchObject({ reason: "quote_replaced" });

		// First background tick finds 0 trades: must NOT certify clob_order_trades_zero (reconciler owns zero-fill proof).
		h.tick(15_000);
		h.fireTimer();
		await flush();
		await h.session.idle();
		expect(tradeQueries).toHaveLength(1);
		expect(tradeQueries[0]?.afterSec).toBe(Math.floor(placedAtMs / 1000) - 300);
		expect(h.updateStatusCalls).toHaveLength(0);

		// Two cumulative reads for one order. Neither establishes finality.
		for (nextShares of [2, 5]) {
			h.tick(15_000);
			h.fireTimer();
			await flush();
			await h.session.idle();
			const write = h.updateStatusCalls.at(-1);
			expect(write).toMatchObject({
				order_id: "ord-1",
				status: "canceled",
				total_shares: nextShares,
				filled_size_usdc: nextShares * 0.47,
				fill_accounting_pending: { matchedShares: nextShares },
				realized_fill_source: "clob_associated_trades",
				hot: true,
			});
			expect(write).not.toHaveProperty("fill_accounting_resolution");
		}
		await h.session.stop();
	});

	it("does not withdraw a successor's adopted order when a committed receipt loses its acknowledgement", async () => {
		const saved = deferred();
		const ack = deferred();
		const writer = harness({
			executionMode: "live",
			decide: () => decision({ signature: "post", orders: [quote(A, 0.48)] }),
			beforeReceiptAck: vi.fn().mockImplementationOnce(() => {
				saved.resolve();
				return ack.promise;
			}),
		});
		await saved.promise;
		const [order] = writer.session.ownOrders();
		if (!order) throw new Error("expected a resting order");
		const drain = writer.session.stop("handover");
		const successor = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [
				{
					client_order_id: order.clientOrderId,
					fill_id: order.fillId,
					order_id: order.orderId,
					status: "open",
					billing_account_id: "billing-1",
					target_id: TARGET,
					market_id: MARKET,
					token_id: A,
					created_at: new Date(order.placedAtMs),
					mode: "live",
					limit_price: 0.48,
					quote_level: "0",
					size_usdc: 2.4,
				},
			],
			orderReads: {
				[order.orderId]: {
					found: {
						status: "open",
						order_id: order.orderId,
						client_order_id: order.clientOrderId,
						filled_size_usdc: 0,
					},
				} as never,
			},
			decide: () => decision({ signature: "hold", orders: [] }),
		});
		await successor.session.idle();
		expect(successor.session.ownOrders().map((o) => o.orderId)).toEqual([
			order.orderId,
		]);
		ack.reject(new Error("lost receipt acknowledgement"));
		await drain;
		expect(writer.log).not.toContain(`cancel:${order.orderId}`);
		expect(writer.markCanceledCalls).toEqual([]);
		expect(writer.log).toContain(`ack:${order.orderId}`);
		await successor.session.stop("cancel_orders");
		expect(successor.log).toContain(`cancel:${order.orderId}`);
	});

	it("preserves resting orders on stop('handover'), adopts live orders on next boot, and cancels adopted orders on stop('cancel_orders')", async () => {
		const h1 = harness({
			decide: (input) =>
				decision({
					signature: input.ownOrders.length === 0 ? "q" : "hold",
					orders:
						input.ownOrders.length === 0
							? [
									{
										...quote(A, 0.48),
										placementMeta: {
											fairAtPlacement: 0.5,
											gameStateKeyAtPlacement: "g1",
										},
									},
								]
							: [],
				}),
		});
		await h1.session.idle();
		expect(h1.session.ownOrders()).toHaveLength(1);
		expect(h1.intents[0]?.attributes?.placement_meta).toEqual({
			fairAtPlacement: 0.5,
			gameStateKeyAtPlacement: "g1",
		});
		await h1.session.stop("handover");
		expect(h1.log.filter((l) => l.startsWith("cancel:"))).toHaveLength(0);

		const adoptedBatches: OpenOrderRow[][] = [];
		const openRows: OpenOrderRow[] = [
			{
				client_order_id: "coid-live",
				fill_id: "old-session:1001:0:1",
				order_id: "ord-live",
				status: "open",
				billing_account_id: "billing-1",
				target_id: TARGET,
				market_id: MARKET,
				token_id: A,
				created_at: new Date(900_000),
				mode: "live",
				limit_price: 0.48,
				quote_level: "0",
				size_usdc: 2.4,
				placement_meta: { fairAtPlacement: 0.5, gameStateKeyAtPlacement: "g1" },
			},
			{
				client_order_id: "coid-filled",
				fill_id: "old-session:1002:0:3",
				order_id: "ord-filled",
				status: "open",
				billing_account_id: "billing-1",
				target_id: TARGET,
				market_id: MARKET,
				token_id: B,
				created_at: new Date(900_000),
				mode: "live",
				limit_price: 0.5,
				quote_level: "0",
				size_usdc: 2.5,
			},
		];
		const h2 = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			onOrdersAdopted: (rows) => adoptedBatches.push([...rows]),
			openRows,
			orderReads: {
				"ord-live": {
					found: {
						status: "open",
						order_id: "ord-live",
						client_order_id: "coid-live",
						filled_size_usdc: 0,
					},
				} as never,
				"ord-filled": {
					found: {
						status: "filled",
						order_id: "ord-filled",
						client_order_id: "coid-filled",
						filled_size_usdc: 2.5,
						fill_price: 0.5,
						total_shares: 5,
					},
				} as never,
			},
			decide: () => decision({ signature: "adopted", orders: [] }),
		});
		await h2.session.idle();
		expect(h2.session.ownOrders()).toEqual([
			expect.objectContaining({
				clientOrderId: "coid-live",
				orderId: "ord-live",
				tokenId: A,
				level: 0,
				shares: 5,
				placedAtMs: 900_000,
			}),
		]);
		expect(adoptedBatches[0]).toHaveLength(1);
		expect(adoptedBatches[0]?.[0]?.placement_meta).toEqual({
			fairAtPlacement: 0.5,
			gameStateKeyAtPlacement: "g1",
		});
		expect(h2.updateStatusCalls[0]).toMatchObject({
			client_order_id: "coid-filled",
			status: "filled",
			total_shares: 5,
		});
		expect(h2.log.filter((l) => l.startsWith("cancel:"))).toHaveLength(0);

		await h2.session.stop("cancel_orders");
		expect(h2.log).toContain("cancel:ord-live");
	});

	it("handles live & paper not_found on warm synchronize without writing clob_order_trades_zero", async () => {
		const liveTrades = vi.fn(async (orderId: string) => ({
			orderId,
			filledShares: 5,
			filledUsdc: 2.4,
			fillPrice: 0.48,
			tradeIds: ["t-sync"],
		}));
		const hLive = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [
				{
					client_order_id: "coid-nf-live",
					fill_id: "old:1001:0:1",
					order_id: "ord-nf-live",
					status: "open",
					billing_account_id: "billing-1",
					target_id: TARGET,
					market_id: MARKET,
					token_id: A,
					created_at: new Date(900_000),
					mode: "live",
					limit_price: 0.48,
					quote_level: "0",
					size_usdc: 2.4,
				},
			],
			orderReads: { "ord-nf-live": { status: "not_found" } },
			getOrderFillsFromTrades: liveTrades,
			decide: () => decision({ signature: "idle", orders: [] }),
		});
		await hLive.session.idle();
		expect(hLive.markCanceledCalls[0]).toMatchObject({
			client_order_id: "coid-nf-live",
			reason: "quote_session_stopped",
		});
		expect(
			hLive.updateStatusCalls.some(
				(u) =>
					(u.final_order_observation as { reason?: string } | undefined)
						?.reason === "clob_order_trades_zero",
			),
		).toBe(false);
		hLive.tick(15_000);
		hLive.fireTimer();
		await Promise.resolve();
		await hLive.session.idle();
		expect(liveTrades).toHaveBeenCalledTimes(1);
		expect(hLive.updateStatusCalls[0]).toMatchObject({
			order_id: "ord-nf-live",
			status: "canceled",
			fill_accounting_pending: { matchedShares: 5 },
		});
		await hLive.session.stop();

		const hPaper = harness({
			executionMode: "paper",
			adoptRestingOrders: true,
			openRows: [
				{
					client_order_id: "coid-nf-paper",
					fill_id: "old:1001:0:1",
					order_id: "ord-nf-paper",
					status: "open",
					billing_account_id: "billing-1",
					target_id: TARGET,
					market_id: MARKET,
					token_id: A,
					created_at: new Date(900_000),
					mode: "paper",
					limit_price: 0.48,
					quote_level: "0",
					size_usdc: 2.4,
				},
			],
			orderReads: { "ord-nf-paper": { status: "not_found" } },
			decide: () => decision({ signature: "idle", orders: [] }),
		});
		await hPaper.session.idle();
		expect(hPaper.markCanceledCalls[0]).toMatchObject({
			client_order_id: "coid-nf-paper",
			reason: "quote_session_stopped",
		});
		expect(hPaper.updateStatusCalls).toHaveLength(0);
		await hPaper.session.stop();
	});

	it("does not fire frameCancels on adopted orders before first refreshAccount admits (FIRST_READ_ADMITS)", async () => {
		const accountRead = deferred();
		const frameCancels = vi.fn(
			({ ownOrders }: { ownOrders: readonly { orderId: string }[] }) =>
				ownOrders.length > 0
					? decision({
							signature: "frame-cancel",
							orders: [],
						})
					: null,
		);
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: true,
			openRows: [
				{
					client_order_id: "coid-adopt-guard",
					fill_id: "old:1001:0:1",
					order_id: "ord-adopt-guard",
					status: "open",
					billing_account_id: "billing-1",
					target_id: TARGET,
					market_id: MARKET,
					token_id: A,
					created_at: new Date(900_000),
					mode: "live",
					limit_price: 0.48,
					quote_level: "0",
					size_usdc: 2.4,
				},
			],
			orderReads: {
				"ord-adopt-guard": {
					found: {
						status: "open",
						order_id: "ord-adopt-guard",
						client_order_id: "coid-adopt-guard",
						filled_size_usdc: 0,
						total_shares: 0,
					},
				} as never,
			},
			refreshAccount: () => accountRead.promise,
			frameCancels,
			decide: () => decision({ signature: "keep", orders: [quote(A, 0.48)] }),
		});
		await h.session.idle();
		// synchronize() completed and adopted ord-adopt-guard, while refreshAccount is still pending.
		expect(h.session.ownOrders().map((o) => o.orderId)).toEqual([
			"ord-adopt-guard",
		]);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await flush();
		expect(frameCancels).not.toHaveBeenCalled();
		expect(h.log.some((entry) => entry.startsWith("cancel:"))).toBe(false);

		accountRead.resolve();
		await flush();
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await flush();
		expect(frameCancels).toHaveBeenCalledTimes(1);
		await h.session.stop("handover");
	});
});

describe("matched maker accounting protection", () => {
	const marker = (
		overrides: Partial<FillAccountingPending> = {},
	): FillAccountingPending => ({
		billingAccountId: "billing-1",
		mode: "live",
		conditionId: "0xc0ffee",
		tokenId: A,
		orderId: "ord-1",
		clientOrderId: "coid",
		matchedShares: 5,
		limitPrice: 0.36,
		firstPositiveAtMs: 0,
		latestMatchedIncreaseAtMs: 20_000,
		...overrides,
	});
	const snapshot = (
		included: number,
		pending = marker(),
	): MakerExposureSnapshot => ({
		billingAccountId: "billing-1",
		mode: "live",
		conditionId: "0xc0ffee",
		status: "available",
		complete: true,
		rows: [
			{
				target_id: TARGET,
				algorithm_id: "poly.market-maker.two-sided",
				token_id: A,
				executed_shares: included,
				executed_usdc: included * 0.34,
				open_orders: 0,
			},
		],
		pending: [pending],
		orderContributions: [
			{
				clientOrderId: "coid",
				orderId: "ord-1",
				tokenId: A,
				targetId: TARGET,
				algorithmId: "poly.market-maker.two-sided",
				shares: included,
				costUsdc: included * 0.34,
				createdAtMs: 900_000,
				unresolved: true,
				resolvedPending: null,
				status: "canceled",
				positionLifecycle: "open",
				positionIncluded: true,
				recordedShares: included,
				recordedCostUsdc: included * 0.34,
				recordedFillSource: "clob_associated_trades",
			},
		],
	});
	it("persists a warm matched increase once across a conflicting snapshot and peer completion", async () => {
		const observed = vi.fn();
		let now = 1_000_000;
		const pending = marker({
			firstPositiveAtMs: 950000,
			latestMatchedIncreaseAtMs: 990000,
			quantityConflict: true,
		});
		const state = snapshot(2, pending);
		if (state.status !== "available")
			throw new Error("expected available fixture");
		const runtime = createMarketMakerRuntime({
			assignment: {
				assignmentId: "assignment-1",
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				conditionId: "0xc0ffee",
				tokens: [
					{ tokenId: A, outcome: "A" },
					{ tokenId: B, outcome: "B" },
				],
				config: DEFAULT_MARKET_MAKER_CONFIG,
			},
			targetId: TARGET,
			implementationRevision: "f".repeat(40),
			plannerDigest: "e".repeat(40),
			facts: { current: () => null, subscribe: () => () => {}, stop: () => {} },
			requireRecoverySnapshot: true,
			executionMode: "live",
			initialLastFillAtByToken: { [A]: 950000 },
			now: () => now,
			onFillObserved: observed,
			readMarketExposure: async () => state,
		});
		await runtime.refreshAccount();
		expect(observed.mock.calls).toEqual([[A, 990000]]);
		now += 8000;
		const completed = marker({
			firstPositiveAtMs: 950000,
			latestMatchedIncreaseAtMs: 990000,
		});
		state.pending = [];
		state.orderContributions = state.orderContributions.map((row) => ({
			...row,
			unresolved: false,
			status: "filled",
			resolvedPending: completed,
			shares: 5,
			costUsdc: 1.7,
			recordedShares: 5,
			recordedCostUsdc: 1.7,
		}));
		state.rows = state.rows.map((row) => ({
			...row,
			executed_shares: 5,
			executed_usdc: 1.7,
		}));
		await runtime.refreshAccount();
		now += 5000;
		await runtime.refreshAccount();
		expect(observed.mock.calls).toEqual([[A, 990000]]);
	});

	it.each([0, 2, 5])(
		"replaces only the included %s-share contribution",
		(included) => {
			const pending = marker();
			const fill = pendingAccountingFill(pending);
			expect(fill).not.toBeNull();
			const rows = withSessionFillSnapshot(
				snapshot(included),
				fill ? [fill] : [],
				TARGET,
			);
			expect(rows?.[0]?.executed_shares).toBe(5);
			expect(rows?.[0]?.executed_usdc).toBeCloseTo(
				included * 0.34 + (5 - included) * 0.36,
			);
		},
	);
	it("restores the latest increase, and blocks missing or conflicting quantity", () => {
		expect(pendingAccountingFill(marker())?.observedAtMs).toBe(20_000);
		expect(
			withSessionFillSnapshot(
				snapshot(2, marker({ matchedShares: null })),
				[],
				TARGET,
			),
		).toBeNull();
		expect(
			withSessionFillSnapshot(
				snapshot(2, marker({ quantityConflict: true })),
				[],
				TARGET,
			),
		).toBeNull();
	});
	it("accepts equal-share authoritative cost corrections without moving the fill clock", () => {
		const pending = marker();
		const original = pendingAccountingFill(pending);
		expect(original).not.toBeNull();
		if (!original) return;
		const fill = {
			...original,
			provisional: false,
			costUsdc: 1.9,
			verifiedShares: 5,
			verifiedCostUsdc: 1.9,
		};
		const rows = withSessionFillSnapshot(snapshot(5), [fill], TARGET);
		expect(rows?.[0]?.executed_usdc).toBeCloseTo(1.9);
		expect(fill.observedAtMs + 30_000).toBe(50_000);
	});
	it.each([
		{ price: 0.36, delay: 7163 },
		{ price: 0.34, delay: 6012 },
		{ price: 0.31, delay: 6920 },
	])(
		"Georgia $price delayed-tape replay refuses same-side replacement after $delay ms",
		async ({ price, delay }) => {
			// Independent counterfactual episodes at the recorded replacement delays.
			let moved = false;
			const decide = (input: QuoteDecisionInput): QuoteDecision => {
				const now = input.nowMs;
				const mid = moved ? price : price + 0.02;
				const fills = input.ownFills ?? [];
				const lastFill = fills
					.filter((fill) => fill.tokenId === A)
					.reduce((max, fill) => Math.max(max, fill.observedAtMs), -1);
				const plan = planTwoSidedQuotes(
					{
						nowMs: now,
						conditionId: "0xc0ffee",
						tokens: [
							{
								tokenId: A,
								outcome: "Georgia",
								book: {
									bestBid: mid - 0.02,
									bestAsk: mid + 0.02,
									bestBidShares: 100,
									bestAskShares: 100,
									observedAtMs: now,
								},
								metadata: {
									tickSize: 0.01,
									minOrderShares: 5,
									minOrderUsdc: 1,
									feeRateBps: 0,
									negRisk: false,
									acceptingOrders: true,
									observedAtMs: now,
								},
							},
							{
								tokenId: B,
								outcome: "West Georgia",
								book: {
									bestBid: 1 - mid - 0.02,
									bestAsk: 1 - mid + 0.02,
									bestBidShares: 100,
									bestAskShares: 100,
									observedAtMs: now,
								},
								metadata: {
									tickSize: 0.01,
									minOrderShares: 5,
									minOrderUsdc: 1,
									feeRateBps: 0,
									negRisk: false,
									acceptingOrders: true,
									observedAtMs: now,
								},
							},
						],
						game: {
							startedAtMs: now - 100_000,
							ended: false,
							period: "2H",
							observedAtMs: now,
						},
						account: {
							holdings: fills.map((fill) => ({
								tokenId: fill.tokenId,
								shares: fill.shares,
								costUsdc: fill.costUsdc,
							})),
							foreignExposure: [],
							observedAtMs: now,
							...(lastFill >= 0
								? { lastFillAtByToken: { [A]: lastFill } }
								: {}),
						},
						ownOrders: input.ownOrders,
					},
					{
						...DEFAULT_MARKET_MAKER_CONFIG,
						engineVersion: "v1",
						pairSum: 0.96,
						inventoryCapShares: 10,
						filledLegPauseMs: 30_000,
						cancelP95Ms: 120,
						minHalfSpreadCents: 2,
						maxHedgePairSum: 1.01,
						maxUnhedgedCostUsd: 15,
					},
				);
				return decision({
					signature: JSON.stringify(plan),
					status: plan.status === "no_action" ? "skipped" : plan.status,
					reason: plan.reason,
					orders: plan.intents,
					cancellations: plan.cancels,
					quoting: plan.intents.length > 0,
				});
			};
			const h = harness({
				executionMode: "live",
				decide,
				cancelOutcomes: {
					"ord-1": { status: "not_canceled", reason: "already matched" },
				},
				getOrder: async (orderId) => {
					if (orderId !== "ord-1") return { status: "not_found" };
					throw Object.assign(new Error("trade tape delayed"), {
						code: "fill_accounting_pending",
						orderId,
						matchedShares: 5,
						limitPrice: price,
					});
				},
				getOrderFillsFromTrades: async (orderId) => ({
					orderId,
					filledShares: 0,
					filledUsdc: 0,
					fillPrice: null,
					tradeIds: [],
				}),
			});
			await h.session.idle();
			expect(
				h.intents.filter((intent) => intent.attributes?.token_id === A),
			).toHaveLength(1);
			moved = true;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			h.tick(delay);
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(
				h.inputs.some((input) =>
					input.ownFills?.some((fill) => fill.provisional && fill.shares === 5),
				),
			).toBe(true);
			expect(
				h.intents.filter((intent) => intent.attributes?.token_id === A),
			).toHaveLength(1);
			const afterFill = h.inputs[h.inputs.length - 1];
			expect(afterFill).toBeDefined();
			if (afterFill) {
				const hedge = decide({ ...afterFill, ownOrders: [] });
				expect(hedge.status).toBe("ready");
				expect(hedge.orders.some((order) => order.tokenId === B)).toBe(true);
				expect(hedge.orders.some((order) => order.tokenId === A)).toBe(false);
				const expired = {
					...afterFill,
					nowMs: h.now() + 31_000,
					ownOrders: [],
				};
				const atCap = decide({
					...expired,
					ownFills: [
						{
							clientOrderId: "cap",
							tokenId: A,
							shares: 10,
							costUsdc: price * 10,
							observedAtMs: h.now() - 31_000,
							recordedAtMs: null,
						},
					],
				});
				expect(atCap.orders.some((order) => order.tokenId === A)).toBe(false);
				expect(atCap.orders.some((order) => order.tokenId === B)).toBe(true);
				const balanced = decide({
					...expired,
					ownFills: [
						{
							clientOrderId: "balanced-a",
							tokenId: A,
							shares: 50,
							costUsdc: price * 50,
							observedAtMs: h.now() - 31_000,
							recordedAtMs: null,
						},
						{
							clientOrderId: "balanced-b",
							tokenId: B,
							shares: 50,
							costUsdc: (0.96 - price) * 50,
							observedAtMs: h.now() - 31_000,
							recordedAtMs: null,
						},
					],
				});
				expect(balanced.orders.map((order) => order.tokenId).sort()).toEqual([
					A,
					B,
				]);
			}
			await h.session.stop();
		},
	);
	it("merges a delayed smaller snapshot without replacing the five-share local floor", async () => {
		let incoming = marker({
			matchedShares: 5,
			firstPositiveAtMs: 900_000,
			latestMatchedIncreaseAtMs: 950_000,
		});
		let defer = false;
		let release: (() => void) | undefined;
		const written: FillAccountingPending[] = [];
		const read = async () => {
			if (defer) {
				defer = false;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			}
			return snapshot(2, incoming);
		};
		const h = harness({
			executionMode: "live",
			refreshAccount: async () => {},
			readSnapshot: read,
			decide: () => decision({ signature: "hold", orders: [] }),
			onMarkCanceled: async (params) => {
				if (params.fill_accounting_pending)
					written.push(params.fill_accounting_pending as FillAccountingPending);
			},
			getOrder: async (orderId) => {
				throw Object.assign(new Error("pending"), {
					code: "fill_accounting_pending",
					orderId,
				});
			},
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(h.inputs[h.inputs.length - 1]?.ownFills?.[0]?.shares).toBe(5);
		incoming = marker({
			matchedShares: 2,
			firstPositiveAtMs: 970_000,
			latestMatchedIncreaseAtMs: 990_000,
		});
		defer = true;
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		release?.();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(h.inputs[h.inputs.length - 1]?.ownFills?.[0]?.shares).toBe(5);
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(written.some((value) => value.matchedShares === 5)).toBe(true);
		expect(
			h.inputs.every(
				(input) => !input.ownFills?.length || input.ownFills[0]?.shares === 5,
			),
		).toBe(true);
		await h.session.stop();
	});
	it.each(["receipt", "pending_hint"] as const)(
		"dates delayed resting %s at read start without moving matched-increase time backward",
		async (kind) => {
			const initial = marker({
				matchedShares: 2,
				firstPositiveAtMs: 900_000,
				latestMatchedIncreaseAtMs: 950_000,
				nonRestingObservedAtMs: 980_000,
			});
			let phase = false;
			const h = harness({
				executionMode: "live",
				refreshAccount: async () => {},
				readSnapshot: async () =>
					snapshot(
						2,
						phase ? { ...initial, nonRestingObservedAtMs: 1_005_000 } : initial,
					),
				decide: () => decision({ signature: "hold", orders: [] }),
				delays: { read: 10_000 },
				getOrder: async (orderId) => {
					if (kind === "pending_hint")
						throw Object.assign(new Error("pending"), {
							code: "fill_accounting_pending",
							orderId,
							venueStatus: "partial",
							matchedShares: 5,
						});
					return {
						found: {
							order_id: orderId,
							client_order_id: "coid",
							status: "partial",
							total_shares: 5,
							filled_size_usdc: 1.7,
							fill_price: 0.34,
							submitted_at: new Date(900_000).toISOString(),
							attributes: { realizedFillSource: "clob_associated_trades" },
						},
					};
				},
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			phase = true;
			const startedAt = h.now();
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			const recorded = h.updateStatusCalls
				.map(
					(write) =>
						write.fill_accounting_pending as FillAccountingPending | undefined,
				)
				.find((pending) => pending?.matchedShares === 5);
			expect(recorded?.restingObservedAtMs).toBe(startedAt);
			expect(recorded?.nonRestingObservedAtMs).toBe(1_005_000);
			expect(recorded?.latestMatchedIncreaseAtMs).toBe(startedAt + 10_000);
			await h.session.stop();
		},
	);
	it("retains separate cancel request and receipt times through a failed pending write and snapshot retry", async () => {
		const unknown = marker({
			matchedShares: null,
			firstPositiveAtMs: null,
			latestMatchedIncreaseAtMs: null,
			restingObservedAtMs: 990_000,
			nonRestingObservedAtMs: 980_000,
		});
		let failed = false;
		const proofs: Array<{ request: string; receipt: string }> = [];
		const h = harness({
			executionMode: "live",
			refreshAccount: async () => {},
			readSnapshot: async () => snapshot(0, unknown),
			decide: () => decision({ signature: "hold", orders: [] }),
			delays: { cancel: 40_000 },
			onMarkCanceled: async (write) => {
				const confirmed = write.confirmed_cancel as
					| { observed_at: string }
					| undefined;
				const ack = write.maker_cancel_ack as
					| { observedAt: string }
					| undefined;
				if (confirmed && ack) {
					proofs.push({
						request: confirmed.observed_at,
						receipt: ack.observedAt,
					});
					if (!failed) {
						failed = true;
						throw new Error("persistence unavailable");
					}
				}
			},
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(proofs).toHaveLength(1);
		const firstProof = proofs[0];
		if (!firstProof) throw new Error("fixture");
		expect(
			Date.parse(firstProof.receipt) - Date.parse(firstProof.request),
		).toBe(40_000);
		expect(h.intents).toHaveLength(0);
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(proofs).toHaveLength(2);
		expect(proofs[1]).toEqual(proofs[0]);
		await h.session.stop();
	});
	it.each([
		{ name: "smaller", quantity: 2 },
		{ name: "missing", quantity: undefined },
		{ name: "zero", quantity: 0 },
		{ name: "negative", quantity: -1 },
		{ name: "nonfinite", quantity: Number.NaN },
	])(
		"retains confirmed quantity, cost and pause through a failed write and $name pending hint, stale snapshot and restart",
		async ({ quantity }) => {
			let phase = 0;
			let reads = 0;
			let confirmedAt = 0;
			let saved: FillAccountingPending | undefined;
			let delayedPeer = false;
			const readSnapshot = async (): Promise<MakerExposureSnapshot> => {
				const pending =
					saved && delayedPeer
						? {
								...saved,
								matchedShares: 2,
								latestMatchedIncreaseAtMs:
									(saved.latestMatchedIncreaseAtMs ?? 0) + 500,
							}
						: saved;
				const value = snapshot(0, pending ?? marker());
				if (value.status !== "available") throw new Error("fixture");
				if (!pending) value.pending = [];
				else {
					const included = value.orderContributions[0];
					if (!included) throw new Error("fixture");
					included.clientOrderId = pending.clientOrderId;
				}
				return value;
			};
			const pendingError = (orderId: string) =>
				Object.assign(new Error("pending"), {
					code: "fill_accounting_pending",
					orderId,
					venueStatus: "filled",
					matchedShares: quantity,
					limitPrice: 0.36,
				});
			const h = harness({
				executionMode: "live",
				refreshAccount: async () => {},
				readSnapshot,
				decide: () =>
					decision({
						signature: String(phase),
						orders:
							phase === 0
								? [quote(A, 0.36)]
								: phase === 2
									? [quote(B, 0.6)]
									: [],
						cancellations:
							phase === 1
								? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
								: [],
					}),
				cancelOutcomes: {
					"ord-1": { status: "not_canceled", reason: "matched" },
				},
				getOrder: async (orderId) => {
					if (++reads === 1) {
						confirmedAt = h.now();
						return {
							found: {
								order_id: orderId,
								client_order_id: "ignored",
								status: "filled",
								total_shares: 5,
								filled_size_usdc: 1.7,
								fill_price: 0.34,
								submitted_at: new Date(900_000).toISOString(),
								attributes: { realizedFillSource: "clob_associated_trades" },
							},
						};
					}
					h.tick(1000);
					throw pendingError(orderId);
				},
				onUpdateStatus: async (write) => {
					if (write.status === "filled") throw new Error("write unavailable");
				},
				onMarkCanceled: async (write) => {
					if (write.fill_accounting_pending)
						saved = write.fill_accounting_pending as FillAccountingPending;
				},
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			phase = 1;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(saved).toMatchObject({
				matchedShares: 5,
				quantityConflict: true,
				latestMatchedIncreaseAtMs: confirmedAt,
			});
			expect((saved?.limitPrice ?? 0) * 5).toBeGreaterThanOrEqual(1.7);
			phase = 2;
			delayedPeer = true;
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			const retained = h.inputs.at(-1)?.ownFills?.[0];
			expect(retained).toMatchObject({
				shares: 5,
				verifiedShares: 5,
				verifiedCostUsdc: 1.7,
				observedAtMs: confirmedAt,
				accountingConflict: true,
			});
			expect(retained?.costUsdc).toBeGreaterThanOrEqual(1.7);
			expect(
				h.intents.some((intent) => intent.attributes?.token_id === B),
			).toBe(false);
			await h.session.stop();
			delayedPeer = false;
			const restarted = harness({
				executionMode: "live",
				refreshAccount: async () => {},
				readSnapshot,
				decide: () =>
					decision({ signature: "restart", orders: [quote(B, 0.6)] }),
				getOrder: async (orderId) => {
					throw pendingError(orderId);
				},
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await restarted.session.idle();
			expect(restarted.inputs.at(-1)?.ownFills?.[0]).toMatchObject({
				shares: 5,
				observedAtMs: confirmedAt,
			});
			expect(
				restarted.inputs.at(-1)?.ownFills?.[0]?.costUsdc,
			).toBeGreaterThanOrEqual(1.7);
			expect(restarted.intents).toHaveLength(0);
			await restarted.session.stop();
		},
	);
	it("refuses an overlay whose verified subset exceeds its total", () => {
		const value = snapshot(0);
		if (value.status !== "available") throw new Error("fixture");
		value.pending = [];
		expect(
			withSessionFillSnapshot(
				value,
				[
					{
						clientOrderId: "coid",
						orderId: "ord-1",
						tokenId: A,
						shares: 2,
						costUsdc: 1.7,
						verifiedShares: 5,
						verifiedCostUsdc: 1.7,
						provisional: true,
						observedAtMs: 950_000,
						recordedAtMs: null,
					},
				],
				TARGET,
			),
		).toBeNull();
	});
	it("persists a two-to-five resting increase and restores it despite a stale canceled row", async () => {
		let saved = marker({
			matchedShares: 2,
			firstPositiveAtMs: 900_000,
			latestMatchedIncreaseAtMs: 950_000,
			nonRestingObservedAtMs: 960_000,
		});
		const read = async () => snapshot(2, saved);
		const capture = async (params: Record<string, unknown>) => {
			if (params.fill_accounting_pending)
				saved = params.fill_accounting_pending as FillAccountingPending;
		};
		const receipt = (
			orderId: string,
			status: "partial" | "filled",
		): GetOrderResult => ({
			found: {
				order_id: orderId,
				client_order_id: "ignored",
				status,
				total_shares: 5,
				filled_size_usdc: 1.7,
				fill_price: 0.34,
				submitted_at: new Date(0).toISOString(),
				attributes: {
					realizedFillSource: "clob_associated_trades",
					venueFillRole: "maker",
				},
			},
		});
		const h = harness({
			executionMode: "live",
			refreshAccount: async () => {},
			readSnapshot: read,
			decide: () => decision({ signature: "hold", orders: [] }),
			onUpdateStatus: capture,
			onMarkCanceled: capture,
			getOrder: async (orderId) => receipt(orderId, "partial"),
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		h.tick(20_000);
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(saved.matchedShares).toBe(5);
		expect(saved.latestMatchedIncreaseAtMs).toBeGreaterThanOrEqual(1_020_000);
		expect(saved.restingObservedAtMs).toBeGreaterThan(
			saved.nonRestingObservedAtMs ?? 0,
		);
		const latest = saved.latestMatchedIncreaseAtMs;
		await h.session.stop();
		let terminal = false;
		const outcomes: Record<string, CancelOrderOutcome> = {
			"ord-1": { status: "not_canceled", reason: "order still live" },
		};
		const restarted = harness({
			executionMode: "live",
			refreshAccount: async () => {},
			readSnapshot: read,
			decide: () => decision({ signature: "hold", orders: [] }),
			onUpdateStatus: capture,
			onMarkCanceled: capture,
			cancelOutcomes: outcomes,
			getOrder: async (orderId) =>
				receipt(orderId, terminal ? "filled" : "partial"),
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await restarted.session.idle();
		expect(restarted.inputs[0]?.ownFills?.[0]?.shares).toBe(5);
		expect(restarted.inputs[0]?.ownFills?.[0]?.observedAtMs).toBe(latest);
		restarted.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await restarted.session.idle();
		expect(restarted.markCanceledCalls).toHaveLength(0);
		expect(
			restarted.updateStatusCalls.some((value) => value.status === "filled"),
		).toBe(false);
		terminal = true;
		restarted.tick(21_000);
		outcomes["ord-1"] = { status: "canceled" };
		restarted.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await restarted.session.idle();
		expect(
			restarted.updateStatusCalls.some((value) => value.status === "filled"),
		).toBe(true);
		expect(saved.latestMatchedIncreaseAtMs).toBe(latest);
		await restarted.session.stop();
	});

	it.each([
		"covered",
		"positive",
		"newer_resting",
		"unresolved",
		"missing_certificate",
	] as const)(
		"adopts certified peer zero only for covered unknown accounting: %s",
		async (kind) => {
			const unknown = marker({
				matchedShares: null,
				firstPositiveAtMs: null,
				latestMatchedIncreaseAtMs: null,
				nonRestingObservedAtMs: 960_000,
			});
			const local =
				kind === "positive"
					? marker({
							quantityConflict: true,
							firstPositiveAtMs: 900_000,
							latestMatchedIncreaseAtMs: 950_000,
						})
					: kind === "newer_resting"
						? { ...unknown, restingObservedAtMs: 990_000 }
						: unknown;
			let phase = 0;
			const read = async (): Promise<MakerExposureSnapshot> => {
				const value = snapshot(0, local);
				if (value.status !== "available") throw new Error("fixture");
				if (phase === 1) {
					value.pending = kind === "unresolved" ? [local] : [];
					const included = value.orderContributions[0];
					if (!included) throw new Error("fixture");
					Object.assign(included, {
						status: "canceled",
						unresolved: kind === "unresolved",
						resolvedPending:
							kind === "missing_certificate"
								? null
								: { ...unknown, nonRestingObservedAtMs: 980_000 },
						recordedShares: 0,
						recordedCostUsdc: 0,
						recordedFillSource: null,
					});
				}
				return value;
			};
			const h = harness({
				executionMode: "live",
				refreshAccount: async () => {},
				readSnapshot: read,
				decide: () =>
					decision({ signature: String(phase), orders: [quote(B, 0.6)] }),
				getOrder: async (orderId) => ({
					found: {
						order_id: orderId,
						client_order_id: "coid",
						status: "canceled",
						total_shares: 0,
						filled_size_usdc: 0,
						submitted_at: new Date(900_000).toISOString(),
						attributes: {
							sizeMatched: "0",
							realizedFillSource: "explicit_zero_size_matched",
						},
					},
				}),
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			// The venue zero alone cannot certify completion of local uncertainty.
			expect(h.intents).toHaveLength(0);
			phase = 1;
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			expect(
				h.intents.some((intent) => intent.attributes?.token_id === B),
			).toBe(kind === "covered");
			if (kind === "covered") {
				const writes = h.markCanceledCalls.filter(
					(write) => write.client_order_id === "coid",
				).length;
				phase = 2;
				h.fireTimer();
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				await h.session.idle();
				expect(
					h.markCanceledCalls.filter(
						(write) => write.client_order_id === "coid",
					),
				).toHaveLength(writes);
				expect(
					h.lines.some((line) => line.phase === "account_read_failed"),
				).toBe(true);
				phase = 1;
				h.fireTimer();
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				await h.session.idle();
			}
			await h.session.stop();
		},
	);
	it.each(["resting", "positive"] as const)(
		"retains a newer %s observation arriving after a peer zero completion",
		async (kind) => {
			const unknown = marker({
				matchedShares: null,
				firstPositiveAtMs: null,
				latestMatchedIncreaseAtMs: null,
				nonRestingObservedAtMs: 960_000,
			});
			let peerDone = false;
			let rejectRead: ((error: Error) => void) | undefined;
			let deferred = false;
			const h = harness({
				executionMode: "live",
				refreshAccount: async () => {},
				readSnapshot: async () => {
					const value = snapshot(0, unknown);
					if (value.status !== "available") throw new Error("fixture");
					if (peerDone) {
						value.pending = [];
						const included = value.orderContributions[0];
						if (!included) throw new Error("fixture");
						Object.assign(included, {
							unresolved: false,
							resolvedPending: { ...unknown, nonRestingObservedAtMs: 980_000 },
							recordedShares: 0,
							recordedCostUsdc: 0,
							recordedFillSource: null,
						});
					}
					return value;
				},
				decide: () =>
					decision({ signature: String(peerDone), orders: [quote(B, 0.6)] }),
				getOrder: async () => {
					if (deferred) return { status: "not_found" };
					deferred = true;
					return new Promise<GetOrderResult>((_resolve, reject) => {
						rejectRead = reject;
					});
				},
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			peerDone = true;
			h.tick(1000);
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(rejectRead).toBeDefined();
			rejectRead?.(
				Object.assign(new Error("pending"), {
					code: "fill_accounting_pending",
					orderId: "ord-1",
					venueStatus: kind === "resting" ? "partial" : "filled",
					...(kind === "positive"
						? { matchedShares: 5, limitPrice: 0.36 }
						: {}),
				}),
			);
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			if (kind === "resting") {
				expect(h.intents).toHaveLength(0);
				expect(
					h.updateStatusCalls.some(
						(write) =>
							(
								write.fill_accounting_pending as
									| FillAccountingPending
									| undefined
							)?.restingObservedAtMs === h.now(),
					),
				).toBe(true);
			} else expect(h.inputs.at(-1)?.ownFills?.[0]?.shares).toBe(5);
			await h.session.stop();
		},
	);
	it.each([
		{ delta: -0.000005, conflict: false, authoritative: 10000, complete: true },
		{ delta: 0.000005, conflict: false, authoritative: 10000, complete: true },
		{ delta: -0.000005, conflict: true, authoritative: 10000, complete: true },
		{ delta: 0.000005, conflict: true, authoritative: 10000, complete: true },
		{ delta: -0.00002, conflict: false, authoritative: 10000, complete: false },
		{ delta: 0.00002, conflict: false, authoritative: 10000, complete: false },
		// Each read agrees with the old floor, but the reads disagree with each other.
		{
			delta: 0.000009,
			conflict: false,
			authoritative: 9999.999991,
			complete: false,
		},
	])(
		"matches adapter tolerance for tape recovery $delta / conflict $conflict / authoritative $authoritative",
		async ({ delta, conflict, authoritative, complete }) => {
			const pending = marker({
				matchedShares: 10000,
				quantityConflict: conflict,
				firstPositiveAtMs: 900_000,
				latestMatchedIncreaseAtMs: 950_000,
			});
			const h = harness({
				executionMode: "live",
				refreshAccount: async () => {},
				readSnapshot: async () => snapshot(0, pending),
				decide: () => decision({ signature: "hold", orders: [] }),
				getOrder: async (orderId) => {
					throw Object.assign(new Error("pending"), {
						code: "fill_accounting_pending",
						orderId,
						venueStatus: "filled",
						matchedShares: authoritative,
						limitPrice: 0.36,
					});
				},
				getOrderFillsFromTrades: async (orderId) => ({
					orderId,
					filledShares: 10000 + delta,
					filledUsdc: 3400,
					fillPrice: 3400 / (10000 + delta),
					tradeIds: ["trade"],
				}),
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			const write = h.updateStatusCalls.at(-1);
			expect(write).toMatchObject({
				status: complete ? "filled" : "canceled",
				total_shares: 10000 + delta,
				filled_size_usdc: 3400,
			});
			if (complete) {
				expect(write?.fill_accounting_resolution).toMatchObject({
					matchedShares: 10000,
					complete: true,
				});
				expect(write?.fill_accounting_pending).toMatchObject({
					latestMatchedIncreaseAtMs: 950_000,
				});
			} else expect(write?.fill_accounting_resolution).toBeUndefined();
			await h.session.stop();
		},
	);
	it.each([-0.00002, -0.000005, 0.000005, 0.00002])(
		"adopts peer completion only within the relative quantity tolerance: %s",
		(delta) => {
			const pending = marker({ matchedShares: 10000, quantityConflict: true });
			const local = {
				clientOrderId: "coid",
				orderId: "ord-1",
				tokenId: A,
				shares: 10000,
				costUsdc: 3600,
				verifiedShares: 2,
				verifiedCostUsdc: 0.68,
				observedAtMs: 20_000,
				recordedAtMs: null,
				provisional: true,
				accountingConflict: true,
				recovery: pending,
			};
			const value = snapshot(10000 + delta, pending);
			if (value.status !== "available") throw new Error("fixture");
			value.pending = [];
			const included = value.orderContributions[0];
			if (!included) throw new Error("fixture");
			Object.assign(included, {
				status: "filled",
				unresolved: false,
				resolvedPending: pending,
			});
			const rows = withSessionFillSnapshot(value, [local], TARGET);
			if (Math.abs(delta) < 0.00001) {
				expect(rows?.[0]?.executed_shares).toBe(10000 + delta);
				expect(rows?.[0]?.executed_usdc).toBe((10000 + delta) * 0.34);
			} else expect(rows).toBeNull();
		},
	);
	it.each([-0.000005, 0.000005])(
		"retains verified consideration for tolerated quantity corrections: %s",
		(delta) => {
			const pending = marker({ matchedShares: 10000 });
			const fill = pendingAccountingFill(pending);
			if (!fill) throw new Error("fixture");
			const rows = withSessionFillSnapshot(
				snapshot(10000 + delta, pending),
				[
					{
						...fill,
						verifiedShares: 10000,
						verifiedCostUsdc: 3500,
					},
				],
				TARGET,
			);
			expect(rows?.[0]?.executed_usdc).toBeGreaterThanOrEqual(3500);
			expect(rows?.[0]?.executed_shares).toBeGreaterThanOrEqual(10000);
		},
	);
	it.each([-0.000005, 0.000005, -0.00002])(
		"resolves terminal receipts only within the relative matched floor: %s",
		async (delta) => {
			const pending = marker({
				matchedShares: 10000,
				firstPositiveAtMs: 900_000,
				latestMatchedIncreaseAtMs: 950_000,
				nonRestingObservedAtMs: 950_000,
			});
			const h = harness({
				executionMode: "live",
				refreshAccount: async () => {},
				readSnapshot: async () => snapshot(0, pending),
				decide: () => decision({ signature: "hold", orders: [] }),
				getOrder: async (orderId) => ({
					found: {
						order_id: orderId,
						client_order_id: "coid",
						status: "filled",
						total_shares: 10000 + delta,
						filled_size_usdc: 3400,
						fill_price: 3400 / (10000 + delta),
						submitted_at: new Date(900_000).toISOString(),
						attributes: { realizedFillSource: "clob_associated_trades" },
					},
				}),
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			if (delta > -0.00001)
				expect(
					h.updateStatusCalls.at(-1)?.fill_accounting_resolution,
				).toMatchObject({ complete: true, matchedShares: 10000 + delta });
			else {
				expect(
					h.updateStatusCalls.some(
						(row) =>
							row.total_shares === 10000 + delta &&
							row.filled_size_usdc === 3400,
					),
				).toBe(true);
				expect(
					h.updateStatusCalls.every(
						(row) => row.fill_accounting_resolution === undefined,
					),
				).toBe(true);
			}
			await h.session.stop();
		},
	);
	it("adopts exact peer completion without another venue quantity read or another pause", async () => {
		const conflicted = marker({
			quantityConflict: true,
			firstPositiveAtMs: 900_000,
			latestMatchedIncreaseAtMs: 950_000,
			nonRestingObservedAtMs: 960_000,
		});
		let peerDone = false;
		const read = async (): Promise<MakerExposureSnapshot> => {
			const value = snapshot(peerDone ? 5 : 2, conflicted);
			if (value.status !== "available") throw new Error("fixture");
			if (peerDone) {
				value.pending = [];
				const included = value.orderContributions[0];
				if (!included) throw new Error("fixture");
				Object.assign(included, {
					status: "filled",
					unresolved: false,
					resolvedPending: conflicted,
					recordedShares: 5,
					recordedCostUsdc: 1.7,
				});
			}
			return value;
		};
		const h = harness({
			executionMode: "live",
			refreshAccount: async () => {},
			readSnapshot: read,
			decide: () =>
				decision({ signature: String(peerDone), orders: [quote(B, 0.6)] }),
			getOrder: async () => ({ status: "not_found" }),
			getOrderFillsFromTrades: async (orderId) => ({
				orderId,
				filledShares: 5,
				filledUsdc: 1.7,
				fillPrice: 0.34,
				tradeIds: ["trade"],
			}),
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(h.intents).toHaveLength(0);
		peerDone = true;
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(h.intents.some((intent) => intent.attributes?.token_id === B)).toBe(
			true,
		);
		const adopted = h.inputs[h.inputs.length - 1]?.ownFills?.[0];
		expect(adopted).toMatchObject({
			shares: 5,
			costUsdc: 1.7,
			provisional: false,
			accountingConflict: false,
			observedAtMs: 950_000,
		});
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(h.inputs[h.inputs.length - 1]?.ownFills?.[0]?.observedAtMs).toBe(
			950_000,
		);
		await h.session.stop();
	});
	it("does not adopt absent, stale or quantity-incomplete peer completion evidence", () => {
		const pending = marker({
			quantityConflict: true,
			firstPositiveAtMs: 900_000,
			latestMatchedIncreaseAtMs: 950_000,
			nonRestingObservedAtMs: 960_000,
		});
		const local = {
			clientOrderId: "coid",
			orderId: "ord-1",
			tokenId: A,
			shares: 5,
			costUsdc: 1.76,
			verifiedShares: 2,
			verifiedCostUsdc: 0.68,
			observedAtMs: 950_000,
			recordedAtMs: null,
			provisional: true,
			accountingConflict: true,
			recovery: pending,
		};
		const value = snapshot(5, pending);
		if (value.status !== "available") throw new Error("fixture");
		value.pending = [];
		const included = value.orderContributions[0];
		if (!included) throw new Error("fixture");
		Object.assign(included, {
			unresolved: false,
			status: "filled",
			recordedShares: 5,
			recordedCostUsdc: 1.7,
		});
		expect(withSessionFillSnapshot(value, [local], TARGET)).toBeNull();
		included.resolvedPending = pending;
		expect(
			withSessionFillSnapshot(value, [local], TARGET)?.[0]?.executed_usdc,
		).toBeCloseTo(1.7);
		expect(
			withSessionFillSnapshot(
				value,
				[{ ...local, shares: 6, recovery: { ...pending, matchedShares: 6 } }],
				TARGET,
			),
		).toBeNull();
		expect(
			withSessionFillSnapshot(
				value,
				[{ ...local, recovery: { ...pending, restingObservedAtMs: 970_000 } }],
				TARGET,
			),
		).toBeNull();
	});
	it("bounds restored history reads by the persisted creation time", async () => {
		const pending = marker({
			firstPositiveAtMs: 900_000,
			latestMatchedIncreaseAtMs: 950_000,
		});
		const queries: { market?: string; afterSec?: number }[] = [];
		const h = harness({
			executionMode: "live",
			refreshAccount: async () => {},
			readSnapshot: async () => snapshot(2, pending),
			decide: () => decision({ signature: "hold", orders: [] }),
			getOrder: async () => ({ status: "not_found" }),
			getOrderFillsFromTrades: async (orderId, query) => {
				queries.push(query);
				return {
					orderId,
					filledShares: 2,
					filledUsdc: 0.68,
					fillPrice: 0.34,
					tradeIds: ["trade"],
				};
			},
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(queries.length).toBeGreaterThan(0);
		expect(queries.every((query) => query.afterSec === 600)).toBe(true);
		await h.session.stop();
	});
	it.each(["closed", "dust"] as const)(
		"keeps fully recorded %s holdings excluded while retaining only unindexed pending exposure",
		(lifecycle) => {
			const pending = marker();
			const fill = pendingAccountingFill(pending);
			if (!fill) throw new Error("fixture");
			const value = snapshot(0, pending);
			if (value.status !== "available") throw new Error("fixture");
			const included = value.orderContributions[0];
			if (!included) throw new Error("fixture");
			Object.assign(included, {
				positionLifecycle: lifecycle,
				positionIncluded: false,
				status: "filled",
				recordedShares: 5,
				recordedCostUsdc: 1.8,
				recordedFillSource: "clob_associated_trades",
			});
			value.pending = [];
			expect(
				withSessionFillSnapshot(
					value,
					[
						{
							...fill,
							provisional: false,
							verifiedShares: 5,
							verifiedCostUsdc: 1.8,
							recordedAtMs: 10,
						},
					],
					TARGET,
				)?.[0]?.executed_shares,
			).toBe(0);
			expect(
				withSessionFillSnapshot(
					value,
					[
						{
							...fill,
							provisional: false,
							verifiedShares: 5,
							verifiedCostUsdc: 1.8,
							recordedAtMs: 10,
						},
					],
					TARGET,
				)?.[0]?.executed_usdc,
			).toBe(0);
			value.pending = [pending];
			included.recordedShares = 2;
			included.recordedCostUsdc = 0.68;
			const remaining = withSessionFillSnapshot(value, [fill], TARGET);
			expect(remaining?.[0]?.executed_shares).toBe(3);
			expect(remaining?.[0]?.executed_usdc).toBeCloseTo(3 * 0.36);
		},
	);
	it("keeps a reconciler partial marker owned through resync until a real venue cancellation", async () => {
		let phase = 0;
		let hideOpen = false;
		let pending: FillAccountingPending | undefined;
		let historyReads = 0;
		const h = harness({
			executionMode: "live",
			refreshAccount: async () => {},
			readSnapshot: async () => {
				const value = snapshot(pending ? 2 : 0, pending ?? marker());
				if (value.status !== "available") return value;
				if (!pending) {
					value.pending = [];
					value.orderContributions = [];
					value.rows = [];
					return value;
				}
				value.pending = [pending];
				const contribution = value.orderContributions[0];
				if (!contribution) throw new Error("fixture");
				Object.assign(contribution, {
					clientOrderId: pending.clientOrderId,
					orderId: pending.orderId,
					status: "partial",
					recordedShares: 2,
				});
				return value;
			},
			findOpen: async (tokenId) =>
				hideOpen
					? []
					: h.session
							.ownOrders()
							.filter((order) => order.tokenId === tokenId)
							.map((order) => ({
								token_id: tokenId,
								client_order_id: order.clientOrderId,
								order_id: order.orderId,
								status: "partial" as const,
								billing_account_id: "billing-1",
								target_id: TARGET,
								market_id: MARKET,
								created_at: new Date(order.placedAtMs),
								mode: "live" as const,
								limit_price: order.limitPrice,
							})),
			decide: () =>
				decision({
					signature: String(phase),
					orders: [quote(phase === 0 ? A : B, 0.36)],
				}),
			cancelOutcomes: {
				"ord-1": { status: "not_canceled", reason: "order still live" },
			},
			getOrder: async (orderId) => ({
				found: {
					order_id: orderId,
					client_order_id: "ignored",
					status: "partial",
					total_shares: 2,
					filled_size_usdc: 0.68,
					fill_price: 0.34,
					submitted_at: new Date(0).toISOString(),
				},
			}),
			getOrderFillsFromTrades: async (orderId) => {
				historyReads += 1;
				return {
					orderId,
					filledShares: 2,
					filledUsdc: 0.68,
					fillPrice: 0.34,
					tradeIds: ["trade"],
				};
			},
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		const original = h.session.ownOrders()[0];
		expect(original).toBeDefined();
		if (!original) throw new Error("fixture");
		pending = marker({
			clientOrderId: original.clientOrderId,
			orderId: original.orderId,
			matchedShares: 2,
			firstPositiveAtMs: h.now(),
			latestMatchedIncreaseAtMs: h.now(),
		});
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		phase = 1;
		hideOpen = true;
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(
			h.session.ownOrders().some((order) => order.orderId === original.orderId),
		).toBe(true);
		expect(h.markCanceledCalls).toHaveLength(0);
		expect(h.updateStatusCalls.some((row) => row.status === "filled")).toBe(
			false,
		);
		expect(historyReads).toBe(0);
		expect(h.intents).toHaveLength(1);
		await h.session.stop();
	});

	it("retains accepted local consideration when later tapes regress before a stale snapshot refresh", async () => {
		let phase = 0;
		let tapeShares = 2;
		let tapeCost = 1.2;
		const h = harness({
			executionMode: "live",
			decide: () =>
				decision({
					signature: String(phase),
					orders: phase === 0 ? [quote(A, 0.6)] : [],
					cancellations:
						phase === 1
							? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
							: [],
				}),
			cancelOutcomes: {
				"ord-1": { status: "not_canceled", reason: "matched" },
			},
			getOrder: async (orderId) => {
				throw Object.assign(new Error("pending"), {
					code: "fill_accounting_pending",
					orderId,
					matchedShares: 5,
					limitPrice: 0.6,
				});
			},
			getOrderFillsFromTrades: async (orderId) => ({
				orderId,
				filledShares: tapeShares,
				filledUsdc: tapeCost,
				fillPrice: tapeCost / tapeShares,
				tradeIds: ["trade"],
			}),
		});
		await h.session.idle();
		phase = 1;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(h.updateStatusCalls).toHaveLength(1);
		tapeCost = 0.8;
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(h.updateStatusCalls).toHaveLength(1);
		let retained = h.inputs[h.inputs.length - 1]?.ownFills?.[0];
		expect(retained).toMatchObject({
			shares: 5,
			verifiedShares: 2,
			verifiedCostUsdc: 1.2,
			costUsdc: 3,
			accountingConflict: true,
		});
		tapeShares = 3;
		tapeCost = 0.9;
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		retained = h.inputs[h.inputs.length - 1]?.ownFills?.[0];
		expect(retained).toMatchObject({
			shares: 5,
			verifiedShares: 2,
			verifiedCostUsdc: 1.2,
			costUsdc: 3,
			accountingConflict: true,
		});
		expect(h.updateStatusCalls).toHaveLength(1);
		if (retained)
			expect(
				withSessionFillSnapshot(
					snapshot(0, marker({ limitPrice: 0.6 })),
					[retained],
					TARGET,
				),
			).toBeNull();
		await h.session.stop();
	});
	it("blocks non-monotone verified quantity/cost pairs without treating provisional estimates as accepted cost", () => {
		const pending = marker({ limitPrice: 0.6 });
		const fill = pendingAccountingFill(pending);
		expect(fill).not.toBeNull();
		if (!fill) return;
		const local = {
			...fill,
			costUsdc: 3,
			verifiedShares: 2,
			verifiedCostUsdc: 1.2,
		};
		const inconsistent = snapshot(3, pending);
		if (inconsistent.status !== "available") return;
		const included = inconsistent.orderContributions[0];
		const row = inconsistent.rows[0];
		if (!included || !row) return;
		included.costUsdc = 0.9;
		row.executed_usdc = 0.9;
		expect(withSessionFillSnapshot(inconsistent, [local], TARGET)).toBeNull();
		included.shares = 1;
		row.executed_shares = 1;
		included.costUsdc = 1.4;
		row.executed_usdc = 1.4;
		expect(withSessionFillSnapshot(inconsistent, [local], TARGET)).toBeNull();
		included.shares = 5;
		row.executed_shares = 5;
		included.costUsdc = 2;
		row.executed_usdc = 2;
		inconsistent.pending = [];
		expect(
			withSessionFillSnapshot(inconsistent, [fill], TARGET)?.[0]?.executed_usdc,
		).toBe(2);
	});

	it("keeps upward equal-quantity ledger corrections for partial and complete fills", () => {
		const pending = marker({ limitPrice: 0.5 });
		const fill = pendingAccountingFill(pending);
		expect(fill).not.toBeNull();
		if (!fill) return;
		const partial = snapshot(2, pending);
		if (partial.status !== "available") return;
		const partialRow = partial.rows[0];
		const partialContribution = partial.orderContributions[0];
		expect(partialRow).toBeDefined();
		expect(partialContribution).toBeDefined();
		if (!partialRow || !partialContribution) return;
		partialRow.executed_usdc = 0.8;
		partialContribution.costUsdc = 0.8;
		const local = {
			...fill,
			costUsdc: 2.1,
			verifiedShares: 2,
			verifiedCostUsdc: 0.6,
		};
		expect(
			withSessionFillSnapshot(partial, [local], TARGET)?.[0]?.executed_usdc,
		).toBeCloseTo(2.3);
		// An older lower snapshot must not erase a newer local correction either.
		partialRow.executed_usdc = 0.6;
		partialContribution.costUsdc = 0.6;
		expect(
			withSessionFillSnapshot(
				partial,
				[{ ...local, costUsdc: 2.3, verifiedCostUsdc: 0.8 }],
				TARGET,
			)?.[0]?.executed_usdc,
		).toBeCloseTo(2.3);
		const complete = snapshot(5, pending);
		if (complete.status !== "available") return;
		complete.pending = [];
		const completeRow = complete.rows[0];
		const completeContribution = complete.orderContributions[0];
		expect(completeRow).toBeDefined();
		expect(completeContribution).toBeDefined();
		if (!completeRow || !completeContribution) return;
		completeRow.executed_usdc = 1.9;
		completeContribution.costUsdc = 1.9;
		expect(
			withSessionFillSnapshot(
				complete,
				[
					{
						...fill,
						provisional: false,
						costUsdc: 1.7,
						verifiedShares: 5,
						verifiedCostUsdc: 1.7,
					},
				],
				TARGET,
			)?.[0]?.executed_usdc,
		).toBeCloseTo(1.9);
		expect(
			withSessionFillSnapshot(complete, [fill], TARGET)?.[0]?.executed_usdc,
		).toBeCloseTo(1.9);
	});
	it("retains a five-share floor when a successful two-share order read disagrees with five-share history", async () => {
		let phase = 0;
		let reads = 0;
		let indexed = false;
		const h = harness({
			executionMode: "live",
			decide: () =>
				decision({
					signature: String(phase),
					orders: phase === 0 ? [quote(A, 0.36)] : [],
					cancellations:
						phase === 1
							? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
							: [],
				}),
			cancelOutcomes: {
				"ord-1": { status: "not_canceled", reason: "matched" },
			},
			getOrder: async (orderId) => {
				reads += 1;
				if (reads === 1)
					throw Object.assign(new Error("pending"), {
						code: "fill_accounting_pending",
						orderId,
						matchedShares: 5,
						limitPrice: 0.36,
					});
				const shares = reads === 2 ? 2 : 5;
				return {
					found: {
						order_id: orderId,
						client_order_id: "ignored",
						status: "filled",
						total_shares: shares,
						filled_size_usdc: shares * 0.36,
						fill_price: 0.36,
						submitted_at: new Date(0).toISOString(),
						attributes: { realizedFillSource: "clob_associated_trades" },
					},
				};
			},
			getOrderFillsFromTrades: async (orderId) => ({
				orderId,
				filledShares: indexed ? 5 : 0,
				filledUsdc: indexed ? 1.8 : 0,
				fillPrice: indexed ? 0.36 : null,
				tradeIds: ["trade"],
			}),
		});
		await h.session.idle();
		phase = 1;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		indexed = true;
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(
			h.updateStatusCalls.find((row) => row.total_shares === 2),
		).toMatchObject({
			status: "partial",
			filled_size_usdc: 0.72,
			fill_accounting_pending: { matchedShares: 5, quantityConflict: true },
		});
		expect(
			h.updateStatusCalls.every(
				(row) => row.fill_accounting_resolution === undefined,
			),
		).toBe(true);
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(h.updateStatusCalls.at(-1)).toMatchObject({
			status: "filled",
			fill_accounting_resolution: {
				matchedShares: 5,
				expectedPending: { matchedShares: 5 },
			},
		});
		await h.session.stop();
	});

	it("restores a later matched increase after restart without restarting it for cost correction", async () => {
		let saved: FillAccountingPending | undefined;
		let phase = 0;
		let matched = 2;
		let indexed = false;
		const readSnapshot = async (): Promise<MakerExposureSnapshot> => {
			const pending = saved;
			if (!pending)
				return {
					billingAccountId: "billing-1",
					mode: "live",
					conditionId: "0xc0ffee",
					status: "available",
					complete: true,
					rows: [],
					orderContributions: [],
					pending: [],
				};
			const value = snapshot(2, pending);
			if (value.status === "available")
				value.orderContributions[0] = {
					clientOrderId: pending.clientOrderId,
					orderId: pending.orderId,
					tokenId: A,
					targetId: TARGET,
					algorithmId: "poly.market-maker.two-sided",
					shares: 2,
					costUsdc: 0.68,
					createdAtMs: 900_000,
					unresolved: true,
					resolvedPending: null,
					status: "canceled",
					positionLifecycle: "open",
					positionIncluded: true,
					recordedShares: 2,
					recordedCostUsdc: 0.68,
					recordedFillSource: "clob_associated_trades",
				};
			return value;
		};
		const venueRead = async (orderId: string): Promise<GetOrderResult> => {
			throw Object.assign(new Error("pending"), {
				code: "fill_accounting_pending",
				orderId,
				matchedShares: matched,
				limitPrice: 0.36,
			});
		};
		const capture = async (params: Record<string, unknown>) => {
			if (params.fill_accounting_pending)
				saved = params.fill_accounting_pending as FillAccountingPending;
		};
		const h = harness({
			executionMode: "live",
			readSnapshot,
			onMarkCanceled: capture,
			decide: () =>
				decision({
					signature: String(phase),
					orders: phase === 0 ? [quote(A, 0.36)] : [],
					cancellations:
						phase === 1
							? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
							: [],
				}),
			cancelOutcomes: {
				"ord-1": { status: "not_canceled", reason: "matched" },
			},
			getOrder: venueRead,
			getOrderFillsFromTrades: async (orderId) => ({
				orderId,
				filledShares: indexed ? 2 : 0,
				filledUsdc: indexed ? 0.68 : 0,
				fillPrice: indexed ? 0.34 : null,
				tradeIds: ["trade-1"],
			}),
		});
		await h.session.idle();
		phase = 1;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		indexed = true;
		const first = saved?.firstPositiveAtMs;
		matched = 5;
		h.tick(20_000);
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(saved?.matchedShares).toBe(5);
		expect(
			(saved?.latestMatchedIncreaseAtMs ?? 0) - (first ?? 0),
		).toBeGreaterThanOrEqual(20_000);
		const latest = saved?.latestMatchedIncreaseAtMs;
		await h.session.stop();
		const restarted = harness({
			executionMode: "live",
			readSnapshot,
			onMarkCanceled: capture,
			decide: () => decision({ signature: "restored", orders: [] }),
			getOrder: venueRead,
			getOrderFillsFromTrades: async (orderId) => ({
				orderId,
				filledShares: 2,
				filledUsdc: 0.7,
				fillPrice: 0.35,
				tradeIds: ["trade-1"],
			}),
		});
		await restarted.session.idle();
		expect(restarted.inputs[0]?.ownFills?.[0]?.shares).toBe(5);
		expect(restarted.inputs[0]?.ownFills?.[0]?.observedAtMs).toBe(latest);
		restarted.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await restarted.session.idle();
		expect(saved?.firstPositiveAtMs).toBe(first);
		expect(saved?.latestMatchedIncreaseAtMs).toBe(latest);
		await restarted.session.stop();
	});

	it("invalidates an already computed batch while its pending insert awaits", async () => {
		let invalidate = false;
		let count = 0;
		const h = harness({
			decide: () =>
				decision({ signature: String(count++), orders: [quote(A, 0.36)] }),
			initialBatch: { allowsDispatch: () => !invalidate },
			hooks: {
				insert: () => {
					invalidate = true;
				},
			},
		});
		await h.session.idle();
		expect(h.intents).toHaveLength(0);
		expect(invalidate).toBe(true);
		expect(h.session.ownOrders()).toHaveLength(0);
		await h.session.stop();
	});
});

describe("pending fill interleavings", () => {
	it.each([false, true])(
		"persists successful resting accounting cumulatively across retry (failed first write=%s)",
		async (failFirstWrite) => {
			let phase = 0;
			let rejected = false;
			const accepted: Record<string, unknown>[] = [];
			const h = harness({
				executionMode: "live",
				decide: () =>
					decision({
						signature: String(phase),
						orders: phase === 0 ? [quote(A, 0.36)] : [quote(B, 0.6)],
						cancellations:
							phase > 0
								? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
								: [],
					}),
				cancelOutcomes: {
					"ord-1": { status: "not_canceled", reason: "matched" },
				},
				getOrder: async (orderId) => ({
					found: {
						order_id: orderId,
						client_order_id: "ignored",
						status: "partial",
						total_shares: 5,
						fill_price: 0.33,
						filled_size_usdc: 1.65,
						submitted_at: new Date(900_000).toISOString(),
						attributes: {
							realizedFillSource: "clob_associated_trades",
							venueFillRole: "maker",
						},
					},
				}),
				onUpdateStatus: async (row) => {
					if (row.total_shares === undefined) return;
					if (failFirstWrite && !rejected) {
						rejected = true;
						throw new Error("receipt write failed");
					}
					accepted.push(row);
				},
			});
			await h.session.idle();
			phase = 1;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			h.tick(1);
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			await h.session.idle();
			expect(accepted.length).toBeGreaterThan(0);
			for (const row of accepted)
				expect(row).toMatchObject({
					status: "partial",
					total_shares: 5,
					filled_size_usdc: 1.65,
					fill_price: 0.33,
					realized_fill_source: "clob_associated_trades",
					venue_fill_role: "maker",
					fill_accounting_pending: { matchedShares: 5 },
				});
			expect(
				h.updateStatusCalls.every(
					(row) => row.fill_accounting_resolution === undefined,
				),
			).toBe(true);
			expect(h.session.ownOrders().map((row) => row.orderId)).toContain(
				"ord-1",
			);
			expect(h.intents).toHaveLength(1);
			expect(h.inputs.at(-1)?.ownFills?.[0]).toMatchObject({
				shares: 5,
				costUsdc: 1.65,
				verifiedShares: 5,
				verifiedCostUsdc: 1.65,
			});
			await h.session.stop();
		},
	);

	it.each([undefined, 5])(
		"protects a live pending hint with %s matched shares after an unconfirmed cancel and retries indexed history while retaining ownership",
		async (matchedShares) => {
			let phase = 0;
			let historyAvailable = false;
			let indexed = false;
			const h = harness({
				executionMode: "live",
				decide: () =>
					decision({
						signature: String(phase),
						orders:
							phase === 0
								? [quote(A, 0.36)]
								: phase === 2
									? [quote(B, 0.6)]
									: [],
						cancellations:
							phase === 1
								? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
								: [],
					}),
				cancelOutcomes: { "ord-1": { status: "unconfirmed" } },
				getOrder: async (orderId) => {
					throw Object.assign(new Error("invalid matched shares"), {
						code: "fill_accounting_pending",
						orderId,
						...(matchedShares !== undefined
							? { matchedShares, venueStatus: "partial" }
							: {}),
					});
				},
				getOrderFillsFromTrades: async (orderId) => {
					historyAvailable = true;
					return {
						orderId,
						filledShares: indexed ? 2 : 0,
						filledUsdc: indexed ? 0.68 : 0,
						fillPrice: indexed ? 0.34 : null,
						tradeIds: [],
					};
				},
			});
			await h.session.idle();
			phase = 1;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(historyAvailable).toBe(true);
			expect(h.updateStatusCalls[0]).toMatchObject({
				status: "partial",
				fill_accounting_pending: { matchedShares: matchedShares ?? null },
			});
			expect(
				h.updateStatusCalls[0]?.fill_accounting_resolution,
			).toBeUndefined();
			expect(
				h.session.ownOrders().some((order) => order.orderId === "ord-1"),
			).toBe(true);
			phase = 2;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.intents).toHaveLength(1);
			indexed = true;
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(
				h.updateStatusCalls.find((row) => row.filled_size_usdc === 0.68),
			).toMatchObject({ status: "partial", total_shares: 2 });
			expect(
				h.updateStatusCalls.every(
					(row) => row.fill_accounting_resolution === undefined,
				),
			).toBe(true);
			expect(
				h.session.ownOrders().some((order) => order.orderId === "ord-1"),
			).toBe(true);
			await h.session.stop();
		},
	);
	it.each(["filled", "partial"] as const)(
		"recovers authenticated cost immediately for a %s pending hint without rereading the order",
		async (venueStatus) => {
			let phase = 0;
			let reads = 0;
			const h = harness({
				executionMode: "live",
				decide: () =>
					decision({
						signature: String(phase),
						orders: phase === 0 ? [quote(A, 0.36)] : [],
						cancellations:
							phase === 1
								? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
								: [],
					}),
				cancelOutcomes: {
					"ord-1": { status: "not_canceled", reason: "matched" },
				},
				getOrder: async (orderId) => {
					if (reads++ > 0) throw new Error("order read unavailable");
					throw Object.assign(new Error("pending"), {
						code: "fill_accounting_pending",
						orderId,
						venueStatus,
						matchedShares: 5,
						limitPrice: 0.36,
					});
				},
				getOrderFillsFromTrades: async (orderId) => ({
					orderId,
					filledShares: 5,
					filledUsdc: 1.7,
					fillPrice: 0.34,
					tradeIds: ["trade"],
				}),
			});
			await h.session.idle();
			phase = 1;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(
				h.updateStatusCalls.find((row) => row.filled_size_usdc === 1.7),
			).toMatchObject({
				order_id: "ord-1",
				total_shares: 5,
				status: venueStatus,
				...(venueStatus === "filled"
					? { fill_accounting_resolution: { complete: true, matchedShares: 5 } }
					: {}),
			});
			if (venueStatus === "partial")
				expect(
					h.session.ownOrders().some((order) => order.orderId === "ord-1"),
				).toBe(true);
			h.fireTimer();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(
				h.updateStatusCalls.filter((row) => row.filled_size_usdc === 1.7),
			).toHaveLength(1);
			await h.session.stop();
		},
	);

	it("keeps prompt and timer history single-flight and leaves durable protection when stopped during the read", async () => {
		let phase = 0;
		let release: (() => void) | undefined;
		let entered = false;
		let overlapping = false;
		const h = harness({
			executionMode: "live",
			decide: () =>
				decision({
					signature: String(phase),
					orders: phase === 0 ? [quote(A, 0.36)] : [],
					cancellations:
						phase === 1
							? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
							: [],
				}),
			cancelOutcomes: {
				"ord-1": { status: "not_canceled", reason: "matched" },
			},
			getOrder: async (orderId) => {
				throw Object.assign(new Error("pending"), {
					code: "fill_accounting_pending",
					orderId,
					matchedShares: 5,
					limitPrice: 0.36,
				});
			},
			getOrderFillsFromTrades: async (orderId) => {
				if (entered) {
					overlapping = true;
					throw new Error("overlapping history read");
				}
				entered = true;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return {
					orderId,
					filledShares: 5,
					filledUsdc: 1.7,
					fillPrice: 0.34,
					tradeIds: ["trade"],
				};
			},
		});
		await h.session.idle();
		phase = 1;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(entered).toBe(true);
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.stop();
		expect(h.markCanceledCalls[0]).toMatchObject({
			fill_accounting_pending: { matchedShares: 5 },
		});
		release?.();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(h.updateStatusCalls).toEqual([]);
		expect(overlapping).toBe(false);
	});

	it("retains the placement bound when a terminal acknowledgment has no owned or local recovery entry", async () => {
		let conflict = true;
		const queries: { afterSec?: number }[] = [];
		const h = harness({
			executionMode: "live",
			placeReceiptStatus: "filled",
			markOrderIdFailures: 1,
			decide: () => decision({ signature: "one", orders: [quote(A, 0.36)] }),
			onMarkCanceled: async (params) => {
				if (!conflict) return;
				conflict = false;
				throw new PendingCancelLivenessConflictError({
					billingAccountId: "billing-1",
					mode: "live",
					conditionId: "0xc0ffee",
					tokenId: A,
					orderId: "ord-1",
					clientOrderId: String(params.client_order_id),
					matchedShares: 5,
					limitPrice: 0.36,
					firstPositiveAtMs: h.now(),
					latestMatchedIncreaseAtMs: h.now(),
					nonRestingObservedAtMs: h.now(),
					restingObservedAtMs: h.now() + 1,
				});
			},
			getOrderFillsFromTrades: async (orderId, query) => {
				queries.push(query);
				return {
					orderId,
					filledShares: 0,
					filledUsdc: 0,
					fillPrice: null,
					tradeIds: [],
				};
			},
		});
		await h.session.idle();
		expect(h.session.ownOrders()).toEqual([]);
		expect(
			h.lines.some((line) => line.phase === "cancel_liveness_conflict"),
		).toBe(true);
		h.tick(1_000);
		h.fireTimer();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await h.session.idle();
		expect(queries.length).toBeGreaterThan(0);
		expect(queries.every((query) => query.afterSec === 700)).toBe(true);
		await h.session.stop();
	});
	it.each([
		{ path: "ack", tie: false },
		{ path: "ack", tie: true },
		{ path: "not_found", tie: false },
		{ path: "not_found", tie: true },
		{ path: "pending", tie: false },
		{ path: "pending", tie: true },
	])(
		"retains ownership when $path cancellation loses merged liveness (tie=$tie)",
		async ({ path, tie }) => {
			let phase = 0;
			let conflict = true;
			const outcomes: Record<string, CancelOrderOutcome> = {
				"ord-1":
					path === "ack"
						? { status: "canceled" }
						: path === "not_found"
							? { status: "not_found" }
							: { status: "not_canceled", reason: "matched" },
			};
			const h = harness({
				executionMode: "live",
				cancelOutcomes: outcomes,
				decide: () =>
					decision({
						signature: String(phase),
						orders:
							phase === 0
								? [quote(A, 0.36)]
								: phase === 2
									? [quote(B, 0.6)]
									: [],
						cancellations:
							phase === 1 || phase === 3
								? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
								: [],
					}),
				getOrder: async (orderId) => {
					if (path === "not_found") return { status: "not_found" };
					throw Object.assign(new Error("pending"), {
						code: "fill_accounting_pending",
						orderId,
						venueStatus: "filled",
						matchedShares: 5,
						limitPrice: 0.36,
					});
				},
				onMarkCanceled: async (params) => {
					if (!conflict) return;
					const incoming = params.fill_accounting_pending as
						| FillAccountingPending
						| undefined;
					const terminalAt = incoming?.nonRestingObservedAtMs ?? h.now();
					throw new PendingCancelLivenessConflictError({
						billingAccountId: "billing-1",
						mode: "live",
						conditionId: "0xc0ffee",
						tokenId: A,
						orderId: "ord-1",
						clientOrderId: String(params.client_order_id),
						matchedShares: 6,
						limitPrice: 0.36,
						firstPositiveAtMs: terminalAt - 100,
						latestMatchedIncreaseAtMs: terminalAt,
						nonRestingObservedAtMs: terminalAt,
						restingObservedAtMs: terminalAt + (tie ? 0 : 1),
					});
				},
			});
			await h.session.idle();
			phase = 1;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(
				h.session.ownOrders().some((order) => order.orderId === "ord-1"),
			).toBe(true);
			phase = 2;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.inputs[h.inputs.length - 1]?.ownFills?.[0]?.shares).toBe(6);
			expect(
				h.intents.some((intent) => intent.attributes?.token_id === B),
			).toBe(false);
			expect(
				h.lines.some((line) => line.phase === "cancel_liveness_conflict"),
			).toBe(true);
			conflict = false;
			outcomes["ord-1"] = { status: "canceled" };
			h.tick(6_000);
			phase = 3;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(
				h.session.ownOrders().some((order) => order.orderId === "ord-1"),
			).toBe(false);
			await h.session.stop();
		},
	);
	it("exposes provisional shares on a frame before the canceled-row write resolves", async () => {
		let release: (() => void) | undefined;
		let entered = false;
		let phase = 0;
		const frames: QuoteDecisionInput[] = [];
		const h = harness({
			executionMode: "live",
			decide: () =>
				decision({
					signature: String(phase),
					orders: phase === 0 ? [quote(A, 0.36), quote(B, 0.6)] : [],
					cancellations:
						phase === 1
							? [{ orderId: "ord-1", tokenId: A, reason: "replace" }]
							: [],
				}),
			frameCancels: (input) => {
				frames.push(input);
				return null;
			},
			cancelOutcomes: {
				"ord-1": { status: "not_canceled", reason: "matched" },
			},
			getOrder: async (orderId) => {
				throw Object.assign(new Error("pending"), {
					code: "fill_accounting_pending",
					orderId,
					matchedShares: 5,
					limitPrice: 0.36,
				});
			},
			onMarkCanceled: async () => {
				if (entered) return;
				entered = true;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			},
		});
		await h.session.idle();
		phase = 1;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(entered).toBe(true);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		expect(
			frames.some((input) =>
				input.ownFills?.some((fill) => fill.provisional && fill.shares === 5),
			),
		).toBe(true);
		phase = 2;
		release?.();
		await h.session.idle();
		await h.session.stop();
	});
	it("fences an inserted replacement when an eager cancel discovers a fill", async () => {
		let phase = 0;
		let eager = false;
		const h = harness({
			executionMode: "live",
			decide: (input) =>
				decision({
					signature: String(phase) + String(input.ownFills?.length),
					orders: input.ownFills?.length
						? []
						: [quote(phase === 0 ? A : B, 0.36)],
				}),
			frameCancels: () =>
				eager
					? decision({
							signature: "eager",
							orders: [],
							cancellations: [
								{ orderId: "ord-1", tokenId: A, reason: "replace" },
							],
						})
					: null,
			cancelOutcomes: {
				"ord-1": { status: "not_canceled", reason: "matched" },
			},
			getOrder: async (orderId) => {
				throw Object.assign(new Error("pending"), {
					code: "fill_accounting_pending",
					orderId,
					matchedShares: 5,
					limitPrice: 0.36,
				});
			},
			onInsert: async (tokenId) => {
				if (tokenId !== B) return;
				eager = true;
				h.session.wake({ reason: "book_change", observedAtMs: h.now() });
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				eager = false;
			},
		});
		await h.session.idle();
		phase = 1;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(
			h.pendingRows.some((row) => row.intent.attributes?.token_id === B),
		).toBe(true);
		expect(h.intents.some((intent) => intent.attributes?.token_id === B)).toBe(
			false,
		);
		expect(h.lines.some((line) => line.phase === "fill_protected")).toBe(true);
		await h.session.stop();
	});
});

describe("maker recovery snapshot consumers", () => {
	it("retains acknowledged canceled identities through missing projections and late ordinary completion, pauses once, and prunes terminal rows", async () => {
		let now = 1_000_000;
		let shares = 0;
		let unitCost = 0.36;
		let unavailable = false;
		let wrongMode = false;
		let readDelayMs = 0;
		let orderPresent = false;
		let unresolved = true;
		const requests: (readonly string[] | undefined)[] = [];
		const runtimeDeps: Parameters<typeof createMarketMakerRuntime>[0] = {
			targetId: TARGET,
			implementationRevision: "a".repeat(40),
			plannerDigest: "b".repeat(40),
			requireRecoverySnapshot: true,
			executionMode: "live",
			now: () => now,
			assignment: {
				assignmentId: "recovery-test",
				billingAccountId: "billing-1",
				createdByUserId: "user-1",
				conditionId: "0xc0ffee",
				tokens: [
					{ tokenId: A, outcome: "Georgia" },
					{ tokenId: B, outcome: "West Georgia" },
				],
				config: {
					...DEFAULT_MARKET_MAKER_CONFIG,
					engineVersion: "v1",
					cancelP95Ms: 120,
					minHalfSpreadCents: 2,
					inventoryCapShares: 10,
					filledLegPauseMs: 30_000,
					maxUnhedgedCostUsd: 3.7,
				},
			},
			facts: {
				subscribe: () => () => {},
				stop: () => {},
				current: () => ({
					conditionId: "0xc0ffee",
					game: {
						startedAtMs: now - 100_000,
						ended: false,
						period: "2H",
						observedAtMs: now,
					},
					tokens: [
						{ tokenId: A, outcome: "Georgia", mid: 0.38 },
						{ tokenId: B, outcome: "West Georgia", mid: 0.62 },
					].map((token) => ({
						tokenId: token.tokenId,
						outcome: token.outcome,
						book: {
							bestBid: token.mid - 0.02,
							bestAsk: token.mid + 0.02,
							bestBidShares: 100,
							bestAskShares: 100,
							observedAtMs: now,
						},
						metadata: {
							tickSize: 0.01,
							minOrderShares: 5,
							minOrderUsdc: 1,
							feeRateBps: 0,
							negRisk: false,
							acceptingOrders: true,
							observedAtMs: now,
						},
					})),
				}),
			},
			readMarketExposure: async (orderIds) => {
				requests.push(orderIds);
				now += readDelayMs;
				const identity = {
					billingAccountId: "billing-1",
					conditionId: "0xc0ffee",
					mode: wrongMode ? ("paper" as const) : ("live" as const),
				};
				if (unavailable)
					return { ...identity, status: "unavailable", reason: "read_failure" };
				return {
					...identity,
					status: "available",
					complete: true,
					pending: [],
					rows:
						shares > 0
							? [
									{
										target_id: TARGET,
										algorithm_id: "poly.market-maker.two-sided",
										token_id: A,
										executed_shares: shares,
										executed_usdc: shares * unitCost,
										open_orders: 0,
									},
								]
							: [],
					orderContributions:
						orderPresent && (unresolved || orderIds?.includes("coid"))
							? [
									{
										clientOrderId: "coid",
										createdAtMs: 999_000,
										resolvedPending: null,
										unresolved,
										orderId: "ord-1",
										tokenId: A,
										targetId: TARGET,
										algorithmId: "poly.market-maker.two-sided",
										shares,
										costUsdc: shares * unitCost,
										status: shares > 0 ? "filled" : "open",
										positionLifecycle: "open",
										positionIncluded: true,
										recordedShares: shares,
										recordedCostUsdc: shares * unitCost,
										recordedFillSource: "clob_associated_trades",
									},
								]
							: [],
				};
			},
		};
		const runtime = createMarketMakerRuntime(runtimeDeps);
		const input = (
			ownOrders: QuoteDecisionInput["ownOrders"] = [],
		): QuoteDecisionInput => ({
			nowMs: now,
			correlationId: "test",
			trigger: { reason: "book_change", observedAtMs: now },
			ownOrders,
		});
		const owned = {
			clientOrderId: "coid",
			fillId: "fill",
			orderId: "ord-1",
			tokenId: A,
			level: 0,
			shares: 5,
			limitPrice: 0.36,
			placedAtMs: now,
		};
		await runtime.refreshAccount();
		// The venue acknowledges after evaluation. Its identity must be tracked
		// immediately, even if cancellation removes it before the next planner call.
		runtime.noteOrderAcknowledged(owned.clientOrderId);
		orderPresent = true;
		await runtime.refreshAccount();
		expect(requests.at(-1)).toContain("coid");
		await runtime.decide(input());
		await runtime.refreshAccount();
		expect(requests.at(-1)).toContain("coid");
		await runtime.decide(input());
		orderPresent = false;
		await runtime.refreshAccount();
		expect(runtime.getRecoverySnapshot()).toMatchObject({
			status: "unavailable",
			reason: "inconsistent_data",
		});
		expect((await runtime.decide(input())).status).toBe("blocked");
		orderPresent = true;
		await runtime.refreshAccount();
		expect(requests.at(-1)).toContain("coid");
		shares = 5;
		unresolved = false;
		now += 1000;
		await runtime.refreshAccount();
		const paused = await runtime.decide(input());
		expect(paused.orders.some((order) => order.tokenId === A)).toBe(false);
		expect(paused.orders.some((order) => order.tokenId === B)).toBe(true);
		now += 31_000;
		await runtime.refreshAccount();
		const expired = await runtime.decide(input());
		expect(expired.orders.some((order) => order.tokenId === A)).toBe(true);
		await runtime.refreshAccount();
		expect(requests[requests.length - 1]).toEqual([]);
		let correctedDuringInsert = false;
		const session = harness({
			executionMode: "live",
			refreshAccount: runtime.refreshAccount,
			readRecoverySnapshot: async () => runtime.getRecoverySnapshot(),
			accountingRevision: runtime.getAccountingRevision,
			decide: runtime.decide,
			onInsert: async (tokenId) => {
				if (tokenId === A && !correctedDuringInsert) {
					correctedDuringInsert = true;
					unitCost = 0.42;
					await runtime.refreshAccount();
				}
			},
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await session.session.idle();
		expect(correctedDuringInsert).toBe(true);
		expect(
			session.pendingRows.some((row) => row.intent.attributes?.token_id === A),
		).toBe(true);
		expect(
			session.intents.some((order) => order.attributes?.token_id === A),
		).toBe(false);
		const corrected = await runtime.decide(input());
		expect(corrected.orders.some((order) => order.tokenId === A)).toBe(false);
		expect(corrected.orders.some((order) => order.tokenId === B)).toBe(true);
		await session.session.stop();
		unavailable = true;
		await runtime.refreshAccount();
		expect((await runtime.decide(input())).status).toBe("blocked");
		expect(runtime.frameCancels(input([owned]))?.status).toBe("blocked");
		unavailable = false;
		wrongMode = true;
		await runtime.refreshAccount();
		expect((await runtime.decide(input())).status).toBe("blocked");
		expect(runtime.frameCancels(input([owned]))?.status).toBe("blocked");
		wrongMode = false;
		readDelayMs = 60_001;
		await runtime.refreshAccount();
		const stale = await runtime.decide(input());
		expect(stale.status).toBe("blocked");
		expect(stale.reason).toBe("stale_facts");
		expect(stale.detail).toContain("account");
		expect(runtime.frameCancels(input([owned]))?.status).toBe("blocked");
		// The identity registry shares the snapshot projection's hard bound.
		// Refuse further planning rather than silently dropping an unseen fill.
		readDelayMs = 0;
		unitCost = 0.36;
		const bounded = createMarketMakerRuntime(runtimeDeps);
		await bounded.refreshAccount();
		expect(
			(await bounded.decide(input())).orders.some(
				(order) => order.tokenId === A,
			),
		).toBe(true);
		for (let index = 0; index < 257; index++)
			bounded.noteOrderAcknowledged(`overflow-${index}`);
		expect((await bounded.decide(input())).status).toBe("blocked");
		const legacyRequests: (readonly string[] | undefined)[] = [];
		const legacy = createMarketMakerRuntime({
			...runtimeDeps,
			requireRecoverySnapshot: false,
			readMarketExposure: async (ids) => {
				legacyRequests.push(ids);
				return [];
			},
		});
		await legacy.refreshAccount();
		for (let index = 0; index < 300; index++)
			legacy.noteOrderAcknowledged(`legacy-${index}`);
		expect(
			(await legacy.decide(input())).orders.some(
				(order) => order.tokenId === A,
			),
		).toBe(true);
		await legacy.refreshAccount();
		expect(legacyRequests.at(-1)).toEqual([]);
	});
});
