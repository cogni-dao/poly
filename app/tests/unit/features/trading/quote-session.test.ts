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

import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/algorithms";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerTokenFacts,
} from "@/features/algorithms/market-maker";
import { createMarketMakerRuntime } from "@/features/algorithms/market-maker/runtime";
import {
	AlreadyRestingError,
	type DecisionBatchRow,
	type MarketExposureRow,
	type OpenOrderRow,
	type OrderLedger,
	type QuotePendingInput,
	type TenantOrderLedger,
} from "@/features/trading/order-ledger.types";
import {
	flooredSellSizeUsdc,
	type QuoteDecision,
	type QuoteDecisionInput,
	type QuoteFrameInput,
	type QuoteOrderIntent,
	slimMakerDecisionRecord,
	startQuoteSession,
	withSessionFills,
} from "@/features/trading/quote-session";

/** bug.5283 oracle: the planner input of each decision, captured at the planner call. */
const plannerCapture = vi.hoisted(() => ({ inputs: [] as unknown[] }));

vi.mock("@/features/algorithms/market-maker/planner/plan", async (original) => {
	const actual =
		await original<
			typeof import("@/features/algorithms/market-maker/planner/plan")
		>();
	return {
		...actual,
		planTwoSidedQuotes: (
			input: MarketMakerInput,
			config: MarketMakerConfig,
		) => {
			plannerCapture.inputs.push(input);
			return actual.planTwoSidedQuotes(input, config);
		},
	};
});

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
	const correlationId = overrides.correlation_id ?? "session-1:1";
	return {
		status: "ready",
		reason: "quoted",
		quoting: true,
		orders: [],
		cancellations: [],
		correlation_id: correlationId,
		carry: () => ({
			lineage: {
				algorithm_id: "poly.market-maker.two-sided",
				algorithm_version_id: `sha256:${"b".repeat(64)}`,
				config_hash: `sha256:${"c".repeat(64)}`,
				input_snapshot_id: SNAPSHOT,
				assignment_id: "assignment-1",
				correlation_id: correlationId,
			},
			inputSnapshot: {
				input_snapshot_id: SNAPSHOT,
				algorithm_id: "poly.market-maker.two-sided",
				input_contract_version: "market-maker-facts-v1",
				canonical_input: {},
				quality: { validation: "validated" },
			},
			runFacts: null,
		}),
		record: { planner_digest: "d".repeat(40) },
		...overrides,
	};
}

function harness(options: {
	decide: (input: QuoteDecisionInput) => QuoteDecision;
	adoptRestingOrders?: ReadonlySet<string>;
	isMakerOrderSettled?: (args: { order_id: string }) => Promise<boolean>;
	initialBatch?: {
		allowsDispatch(): boolean;
		waitsForControl?(): boolean;
		committed?: Promise<boolean>;
		onAccepted?(): Promise<boolean>;
	};
	/** bug.5291: tokens whose dispatch-fence refusal the control runtime tagged as a stale read. */
	staleFenceTokens?: readonly string[];
	/** The paper sidecar refuses the maker admission for this token (bug.5320). */
	makerRefused?: (token: string) => boolean;
	placeFailureToken?: string;
	/** What a failed placement throws; defaults to an ambiguous network error. */
	placeFailureError?: Error;
	/** Venue answer for a light-leg take (`market_fok`): a receipt or a thrown error. */
	takeResult?: (intent: OrderIntent) => Partial<OrderReceipt> | Error;
	beforeDispatch?: (token: string) => void;
	openRows?: OpenOrderRow[];
	placeReceiptOrderId?: string;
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
	/** bug.5167 — durable pending-fill markers the ledger returns at sync. */
	pendingMarkers?: Array<Record<string, unknown>>;
	/** markOrderId rejects this many times before it succeeds. */
	markOrderIdFailures?: number;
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
	/** Optional hook awaited at the start of `venue.cancelOrder`. */
	beforeCancelOrder?: (orderId: string) => Promise<void>;
	/** Optional batch cancel handler wired onto `venue.cancelOrders`. */
	cancelOrders?: (
		orderIds: readonly string[],
	) => Promise<ReadonlyMap<string, CancelOrderOutcome>>;
	/** Optional hook run inside `ledger.markCanceled` (can inspect state or throw). */
	onMarkCanceled?: (params: {
		client_order_id: string;
		reason: string;
		confirmed_cancel?: { order_id: string; observed_at: string };
	}) => Promise<void>;
	/** Optional cancel retry base backoff override (ms). */
	cancelRetryMs?: number;
	/** Optional order refresh interval override (ms). */
	orderRefreshMs?: number;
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
	const markErrorCalls: Array<Record<string, unknown>> = [];
	const markCanceledCalls: Array<{
		client_order_id: string;
		reason: string;
		confirmed_cancel?: { order_id: string; observed_at: string };
		maker_cancel_ack?: Record<string, unknown>;
		pending_fill?: Record<string, unknown>;
		cancel_pending_fill_accounting?: boolean;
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
	} as unknown as TenantOrderLedger;
	const ledger = {
		...(options.isMakerOrderSettled
			? { isMakerOrderSettled: options.isMakerOrderSettled }
			: {}),
		forTenant: () => tenant,
		...(options.pendingMarkers
			? { findPendingFillMarkers: async () => options.pendingMarkers }
			: {}),
		insertQuotePending,
		markOrderId: async (params: { receipt: OrderReceipt }) => {
			clock += delays.mark;
			if ((markFailures.left ?? 0) > 0) {
				markFailures.left -= 1;
				log.push(`ack_failed:${params.receipt.order_id}`);
				throw new Error("statement timeout");
			}
			log.push(`ack:${params.receipt.order_id}`);
		},
		markError: async (params: { client_order_id: string; error: string }) => {
			markErrorCalls.push(params as Record<string, unknown>);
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
			pending_fill?: Record<string, unknown>;
			cancel_pending_fill_accounting?: boolean;
		}) => {
			clock += delays.cancelMark;
			if (options.onMarkCanceled) {
				await options.onMarkCanceled(params);
			}
			markCanceledCalls.push(params);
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
			if (intent.attributes?.placement === "market_fok" && options.takeResult) {
				intents.push(intent);
				log.push(`take:${token}@${intent.limit_price}:${intent.size_usdc}`);
				const result = options.takeResult(intent);
				if (result instanceof Error) throw result;
				return {
					client_order_id: intent.client_order_id,
					submitted_at: new Date(clock).toISOString(),
					filled_size_usdc: 0,
					...result,
				} as OrderReceipt;
			}
			options.beforeDispatch?.(token);
			if (options.placeFailureToken === token)
				throw options.placeFailureError ?? new Error("network uncertainty");
			if (options.makerRefused?.(token))
				throw Object.assign(
					new Error("paper sidecar place-order failed: 422"),
					{
						name: "PaperAdapterError",
						details: { error_code: "paper_maker_admission_refused" },
					},
				);
			if (fence && !fence()) {
				const error = Object.assign(new Error("fenced"), {
					name: "PolyTradeExecutorError",
					code: "not_authorized",
					reason: "dispatch_fence",
					...(options.staleFenceTokens?.includes(token)
						? { fenceCause: "control_stale" }
						: {}),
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
				status: "open",
				filled_size_usdc: 0,
				submitted_at: new Date(clock).toISOString(),
			} as OrderReceipt;
		},
		cancelOrder: async (orderId: string): Promise<CancelOrderOutcome> => {
			options.hooks?.cancel?.();
			if (options.beforeCancelOrder) {
				await options.beforeCancelOrder(orderId);
			}
			clock += delays.cancel;
			if (options.failCancel?.has(orderId)) {
				log.push(`cancel_failed:${orderId}`);
				throw new Error("venue down");
			}
			log.push(`cancel:${orderId}`);
			return options.cancelOutcomes?.[orderId] ?? { status: "canceled" };
		},
		...(options.cancelOrders
			? (() => {
					const cancelOrders = options.cancelOrders;
					return {
						cancelOrders: async (
							orderIds: readonly string[],
						): Promise<ReadonlyMap<string, CancelOrderOutcome>> => {
							options.hooks?.cancel?.();
							clock += delays.cancel;
							log.push(`cancel_batch:${orderIds.join(",")}`);
							return cancelOrders(orderIds);
						},
					};
				})()
			: {}),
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
		...(options.adoptRestingOrders
			? {
					adoptRestingOrders: new Map(
						[...options.adoptRestingOrders].map((id) => [
							id,
							{ clientOrderId: `coid-${id}`, tokenId: id, createdAtMs: 999990 },
						]),
					),
				}
			: {}),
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
		...(options.cancelRetryMs === undefined
			? {}
			: { cancelRetryMs: options.cancelRetryMs }),
		...(options.orderRefreshMs === undefined
			? {}
			: { orderRefreshMs: options.orderRefreshMs }),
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
		markErrorCalls,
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
	it.each([A, B])(
		"withdraws retained orders if the ledger lookup for %s fails",
		async (failed) => {
			const h = harness({
				executionMode: "live",
				adoptRestingOrders: new Set([A, B]),
				findOpen: async (token) => {
					if (token === failed) throw new Error("ledger down");
					return [];
				},
				decide: () => decision({ signature: "hold", orders: [] }),
			});
			await h.session.idle();
			expect(h.log.filter((x) => x.startsWith("cancel:"))).toEqual([
				`cancel:${A}`,
				`cancel:${B}`,
			]);
			expect(h.inputs).toHaveLength(0);
			expect(h.intents).toHaveLength(0);
			await h.session.stop("handover");
			expect(h.session.stopReason?.()).toBe("handover");
			expect(
				h.lines.find(
					(line) => line.phase === "transition" && line.to === "stopped",
				),
			).toMatchObject({ reason: "handover" });
		},
	);
	it.each([A, B])(
		"withdraws both matched IDs when retained token %s cannot be read",
		async (missing) => {
			const h = harness({
				executionMode: "live",
				adoptRestingOrders: new Set([A, B]),
				openRows: [A, B].map((token) => ({
					client_order_id: `coid-${token}`,
					order_id: token,
					fill_id: `prior:${token}:0:1`,
					token_id: token,
					mode: "live" as const,
					status: "open" as const,
					billing_account_id: "billing-1",
					target_id: TARGET,
					market_id: MARKET,
					created_at: new Date(999990),
					quote_level: 0,
					limit_price: 0.47,
					size_usdc: 2.35,
				})),
				getOrder: async (id) => {
					if (id === missing) throw new Error("receipt unavailable");
					return {
						found: {
							order_id: id,
							status: "open",
							filled_size_usdc: 0,
						} as OrderReceipt,
					};
				},
				decide: () => decision({ signature: "hold", orders: [] }),
			});
			await h.session.idle();
			expect(h.log.filter((x) => x.startsWith("cancel:"))).toEqual([
				`cancel:${missing}`,
				`cancel:${missing === A ? B : A}`,
			]);
			expect(h.inputs).toHaveLength(0);
			expect(h.intents).toHaveLength(0);
			await h.session.stop("handover");
		},
	);
	it("rechecks inventory after durable settlement even if getOrder stays absent", async () => {
		let settled = false;
		const reads: string[] = [];
		const h = harness({
			executionMode: "live",
			adoptRestingOrders: new Set(["old"]),
			getOrder: async () => ({ status: "not_found" }),
			isMakerOrderSettled: async ({ order_id }) => {
				reads.push(order_id);
				return settled && order_id === "old";
			},
			refreshAccount: async () => {
				reads.push("inventory");
			},
			decide: () => decision({ signature: "resume", orders: [] }),
		});
		await h.session.idle();
		expect(h.inputs).toHaveLength(0);
		settled = true;
		h.tick(1100);
		h.session.wake({ reason: "resync", observedAtMs: h.now() });
		await h.session.idle();
		expect(reads.slice(-2)).toEqual(["old", "inventory"]);
		expect(h.inputs).toHaveLength(1);
		await h.session.stop();
	});
	it.each(["handover", "off", "missing", "partial", "inventory"])(
		"checks inherited venue identity before a new send and honors %s",
		async (kind) => {
			const h = harness({
				executionMode: "live",
				adoptRestingOrders: new Set(["old"]),
				openRows: [
					{
						client_order_id: "coid",
						order_id: "old",
						fill_id: "prior:1001:0:1",
						token_id: A,
						mode: "live",
						status: "open",
						billing_account_id: "billing-1",
						target_id: TARGET,
						market_id: MARKET,
						created_at: new Date(999990),
						quote_level: 0,
						limit_price: 0.47,
						size_usdc: 2.35,
					},
				],
				refreshAccount: async () => {
					if (kind === "inventory") throw new Error("inventory unavailable");
				},
				isMakerOrderSettled: async () => false,
				getOrder: async () =>
					kind === "missing"
						? { status: "not_found" }
						: {
								found: {
									order_id: "old",
									status: kind === "partial" ? "partial" : "open",
									filled_size_usdc: kind === "partial" ? 0.94 : 0,
									...(kind === "partial"
										? {
												total_shares: 2,
												fill_price: 0.47,
												attributes: {
													realizedFillSource: "clob_associated_trades",
												},
											}
										: {}),
								} as OrderReceipt,
							},
				decide: () => decision({ signature: "hold", orders: [quote(A, 0.47)] }),
			});
			await h.session.idle();
			expect(h.intents).toHaveLength(0);
			if (kind === "partial") {
				expect(h.inputs).toHaveLength(0);
				expect(h.updateStatusCalls[0]).toMatchObject({
					order_id: "old",
					total_shares: 2,
					filled_size_usdc: 0.94,
				});
				expect(h.log).toContain("cancel:old");
			} else if (kind === "missing" || kind === "inventory")
				expect(h.inputs).toHaveLength(0);
			else
				expect(h.inputs[0]?.ownOrders[0]).toMatchObject({
					orderId: "old",
					level: 0,
					shares: 5,
				});
			await h.session.stop(kind === "off" ? undefined : "handover");
			expect(h.log.includes("cancel:old")).toBe(
				kind === "off" || kind === "partial" || kind === "inventory",
			);
		},
	);
	it("requires a committed first batch and blocks another wake on failed acceptance", async () => {
		for (const committed of [false, true]) {
			let calls = 0;
			const h = harness({
				initialBatch: {
					allowsDispatch: () => true,
					committed: Promise.resolve(committed),
					onAccepted: async () => {
						calls++;
						return false;
					},
				},
				decide: () =>
					decision({ signature: "first", orders: [quote(A, 0.47)] }),
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(calls).toBe(committed ? 1 : 0);
			expect(h.intents).toHaveLength(committed ? 1 : 0);
			await h.session.stop();
			expect(h.session.stopReason?.()).toBe(
				committed ? "stop" : "first_batch_not_committed",
			);
			expect(
				h.lines.find(
					(line) => line.phase === "transition" && line.to === "stopped",
				),
			).toMatchObject({
				reason: committed ? "stop" : "first_batch_not_committed",
			});
		}
	});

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
		let accepted = false;
		const h = harness({
			initialBatch: {
				allowsDispatch: () => true,
				onAccepted: async () => {
					accepted = true;
					return true;
				},
			},
			placeFailureToken: B,
			decide: () =>
				decision({
					signature: "first",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
		});
		await h.session.idle();
		expect(h.session.state()).toBe("blocked");
		expect(accepted).toBe(false);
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

	it("waits, neither stopped nor latched, while the first batch gate answers a stale control read (bug.5291)", async () => {
		let stale = true;
		const h = harness({
			initialBatch: {
				allowsDispatch: () => !stale,
				waitsForControl: () => stale,
			},
			decide: () =>
				decision({
					signature: "first",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
		});
		await h.session.idle();
		expect(h.intents).toHaveLength(0);
		expect(h.session.state()).toBe("ready");
		expect(h.session.firstBatchPending()).toBe(true);
		stale = false;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.intents).toHaveLength(2);
		expect(h.session.firstBatchPending()).toBe(false);
	});

	it("returns a first batch to pending when every leg is refused by a stale control read, and retries after the cooldown (bug.5291)", async () => {
		let refusing = false;
		let released = false;
		const h = harness({
			initialBatch: { allowsDispatch: () => !refusing },
			staleFenceTokens: [A, B],
			beforeDispatch: () => {
				if (!released) refusing = true;
			},
			decide: () =>
				decision({
					signature: "first",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
		});
		await h.session.idle();
		expect(h.intents).toHaveLength(0);
		expect(h.session.state()).toBe("ready");
		expect(h.session.firstBatchPending()).toBe(true);
		refusing = false;
		released = true;
		h.tick(6_000);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.intents).toHaveLength(2);
		expect(h.session.state()).toBe("resting");
	});

	it("proves non-execution for a sidecar maker refusal and retries the first batch after the cooldown (bug.5320)", async () => {
		let refusing = true;
		const h = harness({
			initialBatch: { allowsDispatch: () => true },
			makerRefused: () => refusing,
			decide: () =>
				decision({
					signature: "first",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
		});
		await h.session.idle();
		expect(h.intents).toHaveLength(0);
		expect(h.session.state()).toBe("ready");
		expect(h.session.firstBatchPending()).toBe(true);
		expect(h.markErrorCalls).toHaveLength(2);
		for (const call of h.markErrorCalls) {
			expect(call).toMatchObject({
				error: "paper_maker_admission_refused",
				non_execution_proof: {
					source: "venue_explicit_rejection",
					reason: "paper_maker_admission_refused",
				},
			});
		}
		refusing = false;
		h.tick(6_000);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.intents).toHaveLength(2);
		expect(h.session.state()).toBe("resting");
	});

	describe("the decision row says placed only for orders the session sends", () => {
		const outcomes = (log: readonly string[]) =>
			log.filter((line) => line.startsWith("decision:"));

		it("stamps placed when every planned order is sent", async () => {
			const h = harness({
				decide: () =>
					decision({
						signature: "first",
						reason: "quoted",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
			});
			await h.session.idle();
			expect(h.intents).toHaveLength(2);
			expect(outcomes(h.log)).toEqual(["decision:quoted:placed"]);
		});

		it("stamps skipped when every planned order is on a side that already rests", async () => {
			let plan = 0;
			const h = harness({
				decide: () =>
					decision({
						signature: `plan-${plan}`,
						reason: plan++ === 0 ? "quoted" : "requoted",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.intents).toHaveLength(2);
			expect(outcomes(h.log)).toEqual([
				"decision:quoted:placed",
				"decision:requoted:skipped",
			]);
		});

		it("stamps placed when only some planned orders are filtered out", async () => {
			let plan = 0;
			const h = harness({
				decide: () =>
					plan++ === 0
						? decision({
								signature: "a-only",
								reason: "quoted",
								orders: [quote(A, 0.47)],
							})
						: decision({
								signature: "both",
								reason: "widened",
								orders: [quote(A, 0.47), quote(B, 0.52)],
							}),
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			// A still rests; only B is new.
			expect(h.intents).toHaveLength(2);
			expect(outcomes(h.log)).toEqual([
				"decision:quoted:placed",
				"decision:widened:placed",
			]);
		});

		it("counts a side whose resting order this plan cancels as sent", async () => {
			let plan = 0;
			const h = harness({
				decide: () =>
					plan++ === 0
						? decision({
								signature: "first",
								reason: "quoted",
								orders: [quote(A, 0.47)],
							})
						: decision({
								signature: "moved",
								reason: "requoted",
								orders: [quote(A, 0.48)],
								cancellations: [
									{ orderId: "ord-1", tokenId: A, reason: "replaced" },
								],
							}),
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.intents).toHaveLength(2);
			expect(outcomes(h.log)).toEqual([
				"decision:quoted:placed",
				"decision:requoted:placed",
			]);
		});

		it("stamps skipped when every planned side is cooling down after a refused placement", async () => {
			let plan = 0;
			const h = harness({
				initialBatch: { allowsDispatch: () => true },
				makerRefused: () => true,
				decide: () =>
					decision({
						signature: `plan-${plan}`,
						reason: plan++ === 0 ? "first" : "retry",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
			});
			await h.session.idle();
			// Both legs were refused and now cool down; a re-plan inside the cooldown
			// sends nothing.
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.intents).toHaveLength(0);
			expect(outcomes(h.log)).toEqual([
				"decision:first:placed",
				"decision:retry:skipped",
			]);
		});
	});

	it("leaves an unknown-outcome place failure without a non-execution proof (bug.5320)", async () => {
		const h = harness({
			initialBatch: { allowsDispatch: () => true },
			placeFailureToken: A,
			decide: () => decision({ signature: "first", orders: [quote(A, 0.47)] }),
		});
		await h.session.idle();
		expect(h.markErrorCalls).toHaveLength(1);
		expect(h.markErrorCalls[0]).not.toHaveProperty("non_execution_proof");
		expect(h.session.state()).toBe("blocked");
	});

	it("stops, as before, when only some legs are refused by a stale read (bug.5291)", async () => {
		let refusing = false;
		const h = harness({
			initialBatch: { allowsDispatch: () => !refusing },
			staleFenceTokens: [A],
			beforeDispatch: () => {
				refusing = true;
			},
			decide: () =>
				decision({
					signature: "first",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
		});
		await h.session.idle();
		// Leg B was refused with no stale cause: the batch is not all fence_refused.
		expect(h.session.state()).toBe("stopped");
		expect(h.session.firstBatchPending()).toBe(false);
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

	describe("ids on demand: carry() runs only for a record that carries the snapshot id (bug.5283)", () => {
		/** A decision whose carry() is counted. */
		function counted(make: () => QuoteDecision) {
			const calls = { n: 0 };
			return {
				calls,
				make: (): QuoteDecision => {
					const base = make();
					return {
						...base,
						carry: () => {
							calls.n += 1;
							return base.carry();
						},
					};
				},
			};
		}
		const wakeOnce = async (h: ReturnType<typeof harness>) => {
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
		};

		it("carries the first plan (its row), then nothing while the plan is unchanged and sends nothing", async () => {
			const c = counted(() => decision({ signature: "same" }));
			const h = harness({ decide: c.make });
			await h.session.idle();
			expect(c.calls.n).toBe(1);
			const decides = h.inputs.length;
			await wakeOnce(h);
			await wakeOnce(h);
			await wakeOnce(h);
			expect(h.inputs.length).toBeGreaterThan(decides);
			expect(c.calls.n).toBe(1);
			await h.session.stop();
		});

		it("carries once on each changed plan", async () => {
			let version = 0;
			const c = counted(() => decision({ signature: `plan-${version}` }));
			const h = harness({ decide: c.make });
			await h.session.idle();
			expect(c.calls.n).toBe(1);
			version = 1;
			await wakeOnce(h);
			expect(c.calls.n).toBe(2);
			await wakeOnce(h);
			expect(c.calls.n).toBe(2);
			version = 2;
			await wakeOnce(h);
			expect(c.calls.n).toBe(3);
			await h.session.stop();
		});

		it("carries an unchanged plan that places an order (the pending row carries the snapshot id)", async () => {
			let orders: QuoteOrderIntent[] = [];
			const c = counted(() => decision({ signature: "same", orders }));
			const h = harness({ decide: c.make });
			await h.session.idle();
			expect(c.calls.n).toBe(1);
			orders = [quote(A, 0.47)];
			await wakeOnce(h);
			expect(h.log.some((line) => line.startsWith("place:1001"))).toBe(true);
			// Unchanged signature, but an order was placed: exactly one more carry.
			expect(c.calls.n).toBe(2);
			await h.session.stop();
		});

		it("carries a blocked plan only when its row changes", async () => {
			const c = counted(() =>
				decision({
					signature: "blocked",
					status: "blocked",
					reason: "stale_facts",
					quoting: false,
				}),
			);
			const h = harness({ decide: c.make });
			await h.session.idle();
			expect(c.calls.n).toBe(1);
			await wakeOnce(h);
			await wakeOnce(h);
			expect(c.calls.n).toBe(1);
			await h.session.stop();
		});

		it("a frame decision with cancels carries once, and a frame with no decision carries nothing", async () => {
			const frames = { calls: 0, armed: false };
			const c = counted(() =>
				decision({
					signature: "s1",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
			);
			const frameDecision = counted(() =>
				decision({
					signature: "frame-1",
					status: "ready",
					reason: "stale_bid",
					quoting: false,
					cancellations: [
						{ orderId: "ord-1", tokenId: A, reason: "stale_bid", stale: true },
					],
				}),
			);
			const h = harness({
				decide: c.make,
				frameCancels: (input) => {
					frames.calls += 1;
					if (!frames.armed) return null;
					const made = frameDecision.make();
					return { ...made, correlation_id: input.correlationId };
				},
			});
			await h.session.idle();
			const evaluationCarries = c.calls.n;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(frames.calls).toBeGreaterThan(0);
			expect(frameDecision.calls.n).toBe(0);
			frames.armed = true;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(frameDecision.calls.n).toBe(1);
			expect(c.calls.n).toBeGreaterThanOrEqual(evaluationCarries);
			await h.session.stop();
		});
		it("a frame whose plan equals the last frame row reuses that row and carries nothing more", async () => {
			const frameDecision = counted(() =>
				decision({
					signature: "frame-same",
					status: "ready",
					reason: "stale_bid",
					quoting: false,
				}),
			);
			let frameCalls = 0;
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
				frameCancels: (input) => {
					frameCalls += 1;
					if (input.ownOrders.length === 0) return null;
					const made = frameDecision.make();
					return {
						...made,
						correlation_id: input.correlationId,
						cancellations: input.ownOrders.map((order) => ({
							orderId: order.orderId,
							tokenId: order.tokenId,
							reason: "stale_bid",
							stale: true,
						})),
					};
				},
			});
			await h.session.idle();
			h.log.length = 0;
			await wakeOnce(h);
			expect(h.log.filter((row) => row.startsWith("cancel:")).length).toBe(2);
			expect(frameDecision.calls.n).toBe(1);
			// The evaluation re-quotes; the next frame has the same plan: its cancels
			// leave but it writes no new row and derives nothing.
			await wakeOnce(h);
			const cancels = h.log.filter((row) => row.startsWith("cancel:")).length;
			expect(cancels).toBeGreaterThan(2);
			expect(frameCalls).toBeGreaterThan(1);
			expect(frameDecision.calls.n).toBe(1);
			await h.session.stop();
		});

		it("a frame decision that names no owned order carries nothing and cancels nothing", async () => {
			const frameDecision = counted(() =>
				decision({
					signature: "frame-none",
					status: "ready",
					reason: "stale_bid",
					quoting: false,
					cancellations: [
						{
							orderId: "not-owned",
							tokenId: A,
							reason: "stale_bid",
							stale: true,
						},
					],
				}),
			);
			let frameCalls = 0;
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
				frameCancels: (input) => {
					frameCalls += 1;
					return {
						...frameDecision.make(),
						correlation_id: input.correlationId,
					};
				},
			});
			await h.session.idle();
			h.log.length = 0;
			await wakeOnce(h);
			expect(frameCalls).toBeGreaterThan(0);
			expect(h.log.some((row) => row.startsWith("cancel:"))).toBe(false);
			expect(frameDecision.calls.n).toBe(0);
			await h.session.stop();
		});

		it("a throwing carry() fails the evaluation before any decision cancel leaves", async () => {
			let call = 0;
			const h = harness({
				decide: () => {
					call += 1;
					if (call === 1) {
						return decision({
							signature: "s1",
							orders: [quote(A, 0.47), quote(B, 0.52)],
						});
					}
					return {
						...decision({
							signature: "s2",
							status: "ready",
							reason: "stale_bid",
							quoting: false,
							cancellations: [
								{
									orderId: "ord-1",
									tokenId: A,
									reason: "stale_bid",
									stale: true,
								},
							],
						}),
						carry: () => {
							throw new Error("carry exploded");
						},
					};
				},
			});
			await h.session.idle();
			h.log.length = 0;
			h.markCanceledCalls.length = 0;
			await wakeOnce(h);
			expect(h.lines.some((row) => row.phase === "evaluation_failed")).toBe(
				true,
			);
			// The decision's own cancel (`quote_replaced`) never left; only the fail-safe
			// withdrawal did, once per owned order.
			expect(
				h.markCanceledCalls.some((row) => row.reason === "quote_replaced"),
			).toBe(false);
			expect(h.markCanceledCalls.map((row) => row.reason)).toEqual([
				"quote_facts_blocked",
				"quote_facts_blocked",
			]);
			expect(h.log.filter((row) => row.startsWith("cancel:"))).toEqual([
				"cancel:ord-1",
				"cancel:ord-2",
			]);
		});

		it("an unchanged plan that takes carries once and sends the take with the carried lineage", async () => {
			const TAKE = {
				tokenId: B,
				outcome: "Celtics",
				limitPrice: 0.53,
				shares: 7,
				sizeUsdc: 3.71,
			};
			let takes: (typeof TAKE)[] = [];
			const c = counted(() =>
				decision({ signature: "same", reason: "light_leg_take", takes }),
			);
			const h = harness({
				decide: c.make,
				takeResult: () => ({
					order_id: "take-ord",
					status: "filled",
					filled_size_usdc: 3.64,
					fill_price: 0.52,
					total_shares: 7,
					fees_usdc: 0.09,
				}),
				refreshAccount: async () => {},
			});
			await h.session.idle();
			expect(c.calls.n).toBe(1);
			await wakeOnce(h);
			await wakeOnce(h);
			expect(c.calls.n).toBe(1);
			takes = [TAKE];
			await wakeOnce(h);
			expect(c.calls.n).toBe(2);
			const take = h.intents.find(
				(intent) => intent.attributes?.placement === "market_fok",
			);
			expect(take?.attributes?.input_snapshot_id).toBe(SNAPSHOT);
			expect(take?.attributes?.config_hash).toBe(`sha256:${"c".repeat(64)}`);
			await h.session.stop();
		});
		describe("bug.5283 oracle: a session over the real maker runtime writes what the old evaluateAlgorithm path returns", () => {
			const DEFINITION = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];
			const REVISION = "0123456789abcdef0123456789abcdef01234567";
			const NOW = Date.parse("2026-12-10T23:00:00.000Z");
			const tokenFacts = (
				tokenId: string,
				outcome: string,
				bid: number,
				ask: number,
			): MarketMakerTokenFacts => ({
				tokenId,
				outcome,
				book: {
					bestBid: bid,
					bestBidShares: 120,
					bestAsk: ask,
					bestAskShares: 80,
					observedAtMs: NOW - 200,
				},
				metadata: {
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: NOW - 30_000,
				},
			});
			const GAME = {
				startedAtMs: NOW - 20 * 60_000,
				ended: false,
				period: "Q2",
				observedAtMs: NOW - 5_000,
			};

			it("every decision row, snapshot row and pending-row attribute equals the old path for the planner input it was decided on", async () => {
				const facts = {
					tokens: [
						tokenFacts(A, "Lakers", 0.47, 0.49),
						tokenFacts(B, "Celtics", 0.51, 0.53),
					],
				};
				const runtime = createMarketMakerRuntime({
					assignment: {
						assignmentId: "assignment-1",
						billingAccountId: "billing-1",
						createdByUserId: "user-1",
						conditionId: "0xc0ffee",
						tokens: [
							{ tokenId: A, outcome: "Lakers" },
							{ tokenId: B, outcome: "Celtics" },
						],
						config: DEFAULT_MARKET_MAKER_CONFIG,
					},
					targetId: TARGET,
					implementationRevision: REVISION,
					plannerDigest: "f".repeat(40),
					facts: {
						current: () => ({
							conditionId: "0xc0ffee",
							tokens: facts.tokens,
							game: GAME,
						}),
						subscribe: () => () => {},
						stop: () => {},
					},
					readMarketExposure: async (): Promise<[]> => [],
					now: () => NOW,
				});
				await runtime.refreshAccount();
				const plannedBy = new Map<string, unknown>();
				const h = harness({
					refreshAccount: () => runtime.refreshAccount(),
					decide: ((input: QuoteDecisionInput) => {
						plannerCapture.inputs.length = 0;
						const pending = runtime.decide({ ...input, nowMs: NOW });
						return pending.then((made) => {
							plannedBy.set(input.correlationId, plannerCapture.inputs.at(-1));
							return made;
						});
					}) as unknown as (input: QuoteDecisionInput) => QuoteDecision,
					frameCancels: (input) => {
						plannerCapture.inputs.length = 0;
						const made = runtime.frameCancels({ ...input, nowMs: NOW });
						if (made !== null) {
							plannedBy.set(input.correlationId, plannerCapture.inputs.at(-1));
						}
						return made;
					},
				});
				await h.session.idle();
				const script: [number, number, number, number][] = [
					[0.47, 0.49, 0.51, 0.53],
					[0.47, 0.49, 0.51, 0.53],
					[0.46, 0.48, 0.52, 0.54],
					[0.4, 0.6, 0.4, 0.6],
					[0.47, 0.49, 0.51, 0.53],
				];
				for (const [aBid, aAsk, bBid, bAsk] of script) {
					facts.tokens = [
						tokenFacts(A, "Lakers", aBid, aAsk),
						tokenFacts(B, "Celtics", bBid, bAsk),
					];
					h.session.wake({ reason: "book_change", observedAtMs: h.now() });
					await h.session.idle();
				}
				await h.session.stop();

				const expectedFor = (correlationId: string) => {
					const planned = plannedBy.get(correlationId);
					expect(planned, `planner input for ${correlationId}`).toBeDefined();
					return evaluateAlgorithm({
						definition: DEFINITION,
						input: planned,
						config: DEFAULT_MARKET_MAKER_CONFIG,
						implementationRevision: REVISION,
						assignmentId: "assignment-1",
						correlationId,
					});
				};
				const decisionRows = h.batchRows.flatMap((row) =>
					row.decision === null ? [] : [row.decision],
				);
				expect(decisionRows.length).toBeGreaterThan(0);
				expect(decisionRows.length).toBeLessThanOrEqual(h.inputs.length);
				for (const row of decisionRows) {
					const lineage = row.lineage;
					expect(lineage).toBeDefined();
					const expected = expectedFor(String(lineage?.correlation_id));
					expect(lineage).toStrictEqual(expected.lineage);
					expect(
						(row.intent as Record<string, unknown>).run_facts,
					).toStrictEqual(expected.runFacts);
				}
				const snapshots = h.batchRows.flatMap((row) =>
					row.input_snapshot === null ? [] : [row.input_snapshot],
				);
				expect(snapshots.length).toBeGreaterThan(0);
				for (const row of decisionRows) {
					const expected = expectedFor(String(row.lineage?.correlation_id));
					expect(
						snapshots.some(
							(snap) =>
								snap.input_snapshot_id === expected.lineage.input_snapshot_id,
						),
					).toBe(true);
					expect(
						snapshots.find(
							(snap) =>
								snap.input_snapshot_id === expected.lineage.input_snapshot_id,
						),
					).toStrictEqual(expected.inputSnapshot);
				}
				expect(h.pendingRows.length).toBeGreaterThan(0);
				for (const pending of h.pendingRows) {
					const attributes = pending.intent.attributes as Record<
						string,
						unknown
					>;
					const expected = expectedFor(String(attributes.correlation_id));
					expect(attributes.config_hash).toBe(expected.lineage.config_hash);
					expect(attributes.algorithm_version_id).toBe(
						expected.lineage.algorithm_version_id,
					);
					expect(attributes.input_snapshot_id).toBe(
						expected.lineage.input_snapshot_id,
					);
				}
				// The log lineage matches too.
				for (const line of h.lines) {
					const id = line.input_snapshot_id;
					if (
						typeof id === "string" &&
						typeof line.correlation_id === "string"
					) {
						const planned = plannedBy.get(line.correlation_id);
						if (planned !== undefined) {
							expect(id).toBe(
								expectedFor(line.correlation_id).lineage.input_snapshot_id,
							);
						}
					}
				}
			});
		});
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

	it("stamps the entry config hash on a pending quote row only when the decision carries one (task.1791071163)", async () => {
		const entryConfigHash = `sha256:${"e".repeat(64)}`;
		const stamped = harness({
			decide: () =>
				decision({
					signature: "plan-stamped",
					orders: [quote(A, 0.47)],
					entryConfigHash,
				}),
		});
		await stamped.session.idle();
		expect(stamped.pendingRows.length).toBeGreaterThan(0);
		for (const row of stamped.pendingRows) {
			expect(row.intent.attributes?.entry_config_hash).toBe(entryConfigHash);
			expect(row.intent.attributes?.config_hash).toBe(
				`sha256:${"c".repeat(64)}`,
			);
		}
		await stamped.session.stop();
		const bare = harness({
			decide: () =>
				decision({ signature: "plan-bare", orders: [quote(A, 0.47)] }),
		});
		await bare.session.idle();
		expect(bare.pendingRows.length).toBeGreaterThan(0);
		for (const row of bare.pendingRows) {
			expect(row.intent.attributes).not.toHaveProperty("entry_config_hash");
		}
		await bare.session.stop();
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
					correlation_id: input.correlationId,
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
								correlation_id: input.correlationId,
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
								correlation_id: input.correlationId,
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
								correlation_id: input.correlationId,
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

		it("bug.5283: a frame decision whose carry() throws sends its cancels, then takes the row-write fail-safe", async () => {
			const armed = { on: false, orderIds: ["ord-1"] };
			const h = harness({
				decide: () =>
					decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					}),
				frameCancels: (input) => {
					const base = eagerOf(armed)(input);
					return base === null
						? null
						: {
								...base,
								carry: () => {
									throw new Error("carry exploded");
								},
							};
				},
			});
			await h.session.idle();
			armed.on = true;
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			// The cancel left in the wake, before carry() ran.
			expect(h.log[0]).toBe("cancel:ord-1");
			await h.session.idle();
			expect(
				h.lines.some((row) => row.phase === "frame_decision_write_failed"),
			).toBe(true);
			expect(h.lines.some((row) => row.phase === "frame_check_failed")).toBe(
				false,
			);
			expect(h.lines.some((row) => row.phase === "evaluation_failed")).toBe(
				true,
			);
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
				// Side B already rests, so the capped plan sends nothing: not `placed`.
				"decision:inventory_cap:skipped",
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
					lots: [{ shares: 5, costUsdc: 3, atMs: 1_000, clientOrderId: "" }],
				},
			]);
		});

		it("adds each overlay fill as one lot, newest last (bug.5273)", () => {
			const withLots: MarketExposureRow = {
				...own(A, 5),
				lots: [{ shares: 5, costUsdc: 2.5, atMs: 400, clientOrderId: "old" }],
			};
			const rows = withSessionFills(
				[withLots],
				[fill(A, 3, 1_500), fill(B, 2, null), fill(B, 4, 1_700)],
				TARGET,
				1_000,
			);
			expect(rows[0]?.lots).toEqual([
				{ shares: 5, costUsdc: 2.5, atMs: 400, clientOrderId: "old" },
				{ shares: 3, costUsdc: 3 * 0.6, atMs: 1_500, clientOrderId: "" },
			]);
			// Two overlay fills on a token with no ledger row both count, in order.
			const second = rows.find((row) => row.token_id === B);
			expect(second?.executed_shares).toBe(6);
			expect(second?.lots).toEqual([
				{ shares: 2, costUsdc: 2 * 0.6, atMs: 1_000, clientOrderId: "" },
				{ shares: 4, costUsdc: 4 * 0.6, atMs: 1_700, clientOrderId: "" },
			]);
		});

		it("a row that holds shares but carries no lots keeps none (the planner treats them as unknown)", () => {
			const rows = withSessionFills(
				[own(A, 5)],
				[fill(A, 3, null)],
				TARGET,
				1_000,
			);
			expect(rows[0]?.executed_shares).toBe(8);
			expect(rows[0]).not.toHaveProperty("lots");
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
							limit: () => {
								const rows = [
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
								];
								return Object.assign(Promise.resolve(rows), {
									for: async () => rows,
								});
							},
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
				makerReadConcurrency: 1,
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

	describe("confirmed live cancel reads the order once off the cancel path (bug.5319)", () => {
		const cancelPlans = () => {
			let call = 0;
			const plans = [
				decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				decision({
					signature: "s2",
					orders: [],
					cancellations: [{ orderId: "ord-1", tokenId: A, reason: "replace" }],
				}),
			];
			return () => plans[Math.min(call++, plans.length - 1)] as QuoteDecision;
		};
		const canceledReceipt = (orderId: string, shares: number) => ({
			found: {
				order_id: orderId,
				client_order_id: "coid-1",
				status: "canceled" as const,
				filled_size_usdc: shares * 0.46,
				...(shares > 0 ? { fill_price: 0.46, total_shares: shares } : {}),
				submitted_at: new Date(0).toISOString(),
				attributes: { realizedFillSource: "clob_associated_trades" },
			},
		});

		it("settles a fill matched before the venue confirmed the cancel within one tick", async () => {
			const h = harness({
				executionMode: "live",
				decide: cancelPlans(),
				getOrder: async (orderId) => canceledReceipt(orderId, 3.703704),
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			// The cancel path itself never reads the order.
			expect(h.log).toContain("cancel:ord-1");
			expect(h.log).not.toContain("get_order:ord-1");
			expect(h.markCanceledCalls[0]).toMatchObject({
				confirmed_cancel: { order_id: "ord-1" },
			});
			expect(h.session.holdings().unsettledOrders).toBe(1);

			h.fireTimer();
			await flush();
			await h.session.idle();
			expect(h.log).toContain("get_order:ord-1");
			expect(h.updateStatusCalls[0]).toMatchObject({
				order_id: "ord-1",
				status: "canceled",
				total_shares: 3.703704,
				realized_fill_source: "clob_associated_trades",
				hot: true,
			});
			expect(
				h.lines.some(
					(line) =>
						line.phase === "own_fill" && line.filled_shares === 3.703704,
				),
			).toBe(true);
			expect(h.session.holdings().unsettledOrders).toBe(0);
			expect(h.session.holdings().recentFills).toBe(1);
			await h.session.stop();
		});

		it("writes nothing more for a zero-fill cancel and stops reading it", async () => {
			let reads = 0;
			const h = harness({
				executionMode: "live",
				decide: cancelPlans(),
				getOrder: async (orderId) => {
					reads += 1;
					return canceledReceipt(orderId, 0);
				},
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			for (let i = 0; i < 3; i += 1) {
				h.fireTimer();
				await flush();
				await h.session.idle();
			}
			expect(reads).toBe(1);
			expect(h.updateStatusCalls).toHaveLength(0);
			expect(h.markCanceledCalls).toHaveLength(1);
			expect(h.session.holdings().unsettledOrders).toBe(0);
			expect(h.session.holdings().recentFills).toBe(0);
			await h.session.stop();
		});

		it("drops an order the venue no longer knows without inferring zero fill", async () => {
			const h = harness({
				executionMode: "live",
				decide: cancelPlans(),
				getOrder: async () => ({ status: "not_found" }),
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			h.fireTimer();
			await flush();
			await h.session.idle();
			expect(h.updateStatusCalls).toHaveLength(0);
			expect(h.session.holdings().unsettledOrders).toBe(0);
			await h.session.stop();
		});

		it("protects a matched order whose trades lag with its provisional floor", async () => {
			const h = harness({
				executionMode: "live",
				decide: cancelPlans(),
				getOrder: async (orderId) => {
					throw Object.assign(new Error("clob matched trade pending"), {
						name: "FillAccountingPendingError",
						code: "fill_accounting_pending",
						orderId,
						matchedShares: 3.703704,
						limitPrice: 0.46,
					});
				},
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			h.fireTimer();
			await flush();
			await h.session.idle();
			expect(
				h.lines.some(
					(line) =>
						line.phase === "own_fill" && line.filled_shares === 3.703704,
				),
			).toBe(true);
			expect(h.markCanceledCalls[1]).toMatchObject({
				client_order_id: h.markCanceledCalls[0]?.client_order_id,
				pending_fill: { matched_shares: 3.703704, limit_price: 0.46 },
			});
			// It stays owned as a known match, never abandoned.
			expect(h.session.holdings().unsettledOrders).toBe(1);
			await h.session.stop();
		});

		it("drops an unreadable zero-knowledge cancel after the retry budget without holding the session owned", async () => {
			const h = harness({
				executionMode: "live",
				decide: cancelPlans(),
				getOrder: async () => {
					throw new Error("venue down");
				},
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.session.holdings().unsettledOrders).toBe(1);
			for (let i = 0; i < 12; i += 1) {
				h.fireTimer();
				await flush();
				await h.session.idle();
			}
			expect(
				h.lines.some(
					(line) =>
						line.phase === "pending_settlement_dropped" &&
						line.kind === "cancel_confirmed",
				),
			).toBe(true);
			expect(h.session.holdings().unsettledOrders).toBe(0);
			expect(h.updateStatusCalls).toHaveLength(0);
			await h.session.stop();
		});

		it("never reads after a paper cancel: the paper row already carries its fill", async () => {
			const h = harness({
				executionMode: "paper",
				decide: cancelPlans(),
				getOrder: async (orderId) => canceledReceipt(orderId, 3.703704),
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			h.fireTimer();
			await flush();
			await h.session.idle();
			expect(h.log).not.toContain("get_order:ord-1");
			expect(h.session.holdings().unsettledOrders).toBe(0);
			await h.session.stop();
		});
	});

	it("bug.5202: a settlement dropped after its retry budget still counts as owned", async () => {
		let call = 0;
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
			getOrder: async () => {
				throw Object.assign(new Error("clob matched trade pending"), {
					code: "fill_accounting_pending",
				});
			},
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.session.holdings().unsettledOrders).toBe(1);
		for (let i = 0; i < 12; i += 1) {
			h.fireTimer();
			await flush();
			await h.session.idle();
		}
		expect(
			h.lines.some((line) => line.phase === "pending_settlement_dropped"),
		).toBe(true);
		expect(h.session.holdings().ownedOrders).toBe(0);
		expect(h.session.holdings().unsettledOrders).toBe(1);
		await h.session.stop();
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
		expect(h.markCanceledCalls[0]).toMatchObject({
			reason: "quote_replaced",
			cancel_pending_fill_accounting: true,
		});

		// Transient partial receipt updates in-memory ownFills without reopening DB row as partial.
		h.fireTimer();
		await flush();
		await h.session.idle();
		expect(h.updateStatusCalls).toHaveLength(0);
		expect(
			h.lines.some(
				(line) => line.phase === "own_fill" && line.filled_shares === 2,
			),
		).toBe(true);

		// Terminal filled receipt promotes DB row on hot pool.
		h.fireTimer();
		await flush();
		await h.session.idle();
		expect(h.updateStatusCalls[0]).toMatchObject({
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
					filledUsdc: nextShares > 0 ? 2.35 : 0,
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

		// Late-indexed trade arrives on next tick -> promotes to filled on hot pool.
		nextShares = 5;
		h.tick(15_000);
		h.fireTimer();
		await flush();
		await h.session.idle();
		expect(h.updateStatusCalls[0]).toMatchObject({
			order_id: "ord-1",
			status: "filled",
			total_shares: 5,
			realized_fill_source: "clob_associated_trades",
			hot: true,
		});
		await h.session.stop();
	});

	it("protects a matched order at t=0 and settles from the trade tape when getOrder keeps lagging (bug.5167)", async () => {
		let call = 0;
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
			getOrder: async () => {
				throw Object.assign(new Error("matched order has no trades"), {
					code: "fill_accounting_pending",
					matchedShares: 3,
					limitPrice: 0.47,
				});
			},
			getOrderFillsFromTrades: async (orderId) => ({
				orderId,
				filledShares: 3,
				filledUsdc: 1.38,
				fillPrice: 0.46,
				tradeIds: ["t-1"],
			}),
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		// t=0: matched shares and conservative limit cost are visible, nothing settled.
		const replanned = h.inputs.at(-1);
		expect(replanned?.ownFills).toEqual([
			expect.objectContaining({ tokenId: A, shares: 3, costUsdc: 3 * 0.47 }),
		]);
		expect(h.updateStatusCalls).toHaveLength(0);

		h.fireTimer();
		await flush();
		await h.session.idle();
		expect(h.updateStatusCalls[0]).toMatchObject({
			order_id: "ord-1",
			status: "filled",
			total_shares: 3,
			filled_size_usdc: 1.38,
			realized_fill_source: "clob_associated_trades",
		});
		expect(
			h.lines.some((line) => line.phase === "pending_settlement_dropped"),
		).toBe(false);
		await h.session.stop();
	});

	it("keeps the matched floor when the tape shows only a subset (bug.5167)", async () => {
		let call = 0;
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
					reason: "matched orders can't be canceled",
				},
			},
			getOrder: async () => {
				throw Object.assign(new Error("incomplete trades"), {
					code: "fill_accounting_pending",
					matchedShares: 5,
					limitPrice: 0.47,
				});
			},
			getOrderFillsFromTrades: async (orderId) => ({
				orderId,
				filledShares: 2,
				filledUsdc: 0.92,
				fillPrice: 0.46,
				tradeIds: ["t-1"],
			}),
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		h.fireTimer();
		await flush();
		await h.session.idle();
		// Never settled on a subset, never lowered below the matched five.
		expect(h.updateStatusCalls).toHaveLength(0);
		const last = h.inputs.at(-1);
		expect(last?.ownFills).toEqual([
			expect.objectContaining({ tokenId: A, shares: 5 }),
		]);
		await h.session.stop();
	});

	it("keeps a matched floor past fill memory and retry exhaustion, with a durable marker (bug.5167)", async () => {
		let call = 0;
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
					reason: "matched orders can't be canceled",
				},
			},
			getOrder: async () => {
				throw Object.assign(new Error("no trades"), {
					code: "fill_accounting_pending",
					matchedShares: 5,
					limitPrice: 0.47,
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
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		// The pending transition and the marker are one ledger write.
		expect(h.markCanceledCalls[0]).toMatchObject({
			pending_fill: { matched_shares: 5, limit_price: 0.47 },
		});
		for (let i = 0; i < 14; i += 1) {
			h.tick(15_000);
			h.fireTimer();
			await flush();
			await h.session.idle();
		}
		// > 3 minutes and > 10 polls later the floor is still protected.
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.inputs.at(-1)?.ownFills).toEqual([
			expect.objectContaining({ tokenId: A, shares: 5 }),
		]);
		expect(
			h.lines.some((line) => line.phase === "pending_settlement_dropped"),
		).toBe(false);
		expect(h.updateStatusCalls).toHaveLength(0);
		await h.session.stop();
	});

	it("stops overlaying a slow-polled provisional fill within one tick once the reconciler settles it in the ledger (bug.5167)", async () => {
		let call = 0;
		let ledgerSettled = false;
		let tapeReads = 0;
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
					reason: "matched orders can't be canceled",
				},
			},
			isMakerOrderSettled: async ({ order_id }) =>
				ledgerSettled && order_id === "ord-1",
			getOrder: async () => {
				throw Object.assign(new Error("no trades"), {
					code: "fill_accounting_pending",
					matchedShares: 5,
					limitPrice: 0.47,
				});
			},
			getOrderFillsFromTrades: async (orderId) => {
				tapeReads += 1;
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
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		// Past the 10-attempt budget: the entry is in slow poll.
		for (let i = 0; i < 12; i += 1) {
			h.tick(15_000);
			h.fireTimer();
			await flush();
			await h.session.idle();
		}
		const tapeReadsInSlowPoll = tapeReads;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.inputs.at(-1)?.ownFills).toEqual([
			expect.objectContaining({ tokenId: A, shares: 5, recordedAtMs: null }),
		]);
		// The reconciler writes the ledger fill between two slow-poll tape reads.
		ledgerSettled = true;
		h.tick(15_000);
		h.fireTimer();
		await flush();
		await h.session.idle();
		const settledAtMs = h.now();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		// One tick later the fill is stamped recorded, so exposure reads that
		// start after it no longer add it on top of the ledger row.
		expect(h.inputs.at(-1)?.ownFills).toEqual([
			expect.objectContaining({
				tokenId: A,
				shares: 5,
				recordedAtMs: settledAtMs,
			}),
		]);
		expect(
			h.lines.some((line) => line.phase === "pending_fill_settled_in_ledger"),
		).toBe(true);
		// Settled entries leave the queue: no further tape reads.
		const afterSettle = tapeReads;
		for (let i = 0; i < 10; i += 1) {
			h.tick(15_000);
			h.fireTimer();
			await flush();
			await h.session.idle();
		}
		expect(tapeReads).toBe(afterSettle);
		expect(tapeReadsInSlowPoll).toBeGreaterThan(0);
		await h.session.stop();
	});

	it("rehydrates a matched-but-untraded order from its durable marker on a new session (bug.5167)", async () => {
		const h = harness({
			executionMode: "live",
			decide: () => decision({ signature: "s1", orders: [] }),
			pendingMarkers: [
				{
					client_order_id: "coid-old",
					order_id: "ord-old",
					token_id: A,
					matched_shares: 4,
					limit_price: 0.5,
					latest_at_ms: 1_000,
					first_at_ms: 500,
					created_at_ms: 400,
				},
			],
			getOrder: async () => {
				throw Object.assign(new Error("no trades"), {
					code: "fill_accounting_pending",
					matchedShares: 4,
					limitPrice: 0.5,
				});
			},
			getOrderFillsFromTrades: async (orderId) => ({
				orderId,
				filledShares: 4,
				filledUsdc: 1.8,
				fillPrice: 0.45,
				tradeIds: ["t-1"],
			}),
		});
		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(h.inputs.at(-1)?.ownFills).toEqual([
			expect.objectContaining({
				tokenId: A,
				shares: 4,
				costUsdc: 2,
				observedAtMs: 1_000,
			}),
		]);
		// The restored order keeps settling from the tape.
		h.fireTimer();
		await flush();
		await h.session.idle();
		expect(h.updateStatusCalls[0]).toMatchObject({
			order_id: "ord-old",
			status: "filled",
			total_shares: 4,
		});
		await h.session.stop();
	});

	describe("light-leg take (task.1791071183, maker-light-leg-take)", () => {
		const TAKE = {
			tokenId: B,
			outcome: "Celtics",
			limitPrice: 0.53,
			shares: 7,
			sizeUsdc: 3.71,
		};
		const filled = (): Partial<OrderReceipt> => ({
			order_id: "take-ord",
			status: "filled",
			filled_size_usdc: 3.64,
			fill_price: 0.52,
			total_shares: 7,
			fees_usdc: 0.09,
		});
		const killed = () =>
			Object.assign(new Error("fok"), {
				details: { error_code: "fok_no_match" },
			});
		function takeHarness(
			result: () => Partial<OrderReceipt> | Error,
			firstDecision: QuoteDecision = decision({
				signature: "take",
				reason: "light_leg_take",
				quoting: false,
				takes: [TAKE],
			}),
		) {
			let calls = 0;
			let reads = 0;
			const h = harness({
				takeResult: () => result(),
				refreshAccount: async () => {
					reads += 1;
				},
				decide: () => {
					calls += 1;
					return calls === 1
						? firstDecision
						: decision({ signature: `hold-${calls}`, orders: [] });
				},
			});
			return { h, reads: () => reads };
		}

		it("stamps the entry config hash on the take row beside the lineage (task.1791071163)", async () => {
			const entryConfigHash = `sha256:${"e".repeat(64)}`;
			const { h } = takeHarness(
				filled,
				decision({
					signature: "take",
					reason: "light_leg_take",
					quoting: false,
					takes: [TAKE],
					entryConfigHash,
				}),
			);
			h.fireTimer();
			await h.session.idle();
			const take = h.intents.find(
				(intent) => intent.attributes?.placement === "market_fok",
			);
			expect(take?.attributes?.entry_config_hash).toBe(entryConfigHash);
			expect(take?.attributes?.config_hash).toBe(`sha256:${"c".repeat(64)}`);
			await h.session.stop();
		});

		it("sends one fill-or-kill BUY with the opt-in, amount floored to the cent", async () => {
			const { h } = takeHarness(filled);
			h.fireTimer();
			await h.session.idle();
			const take = h.intents.find(
				(intent) => intent.attributes?.placement === "market_fok",
			);
			expect(take?.attributes).toMatchObject({
				token_id: B,
				placement: "market_fok",
				orderType: "FOK",
				allow_taker: true,
				light_leg_take: true,
			});
			expect(take?.attributes?.quote_level).toBeUndefined();
			expect(take?.size_usdc).toBe(3.71);
			expect(take?.limit_price).toBe(0.53);
			expect(h.pendingRows).toHaveLength(1);
			expect(h.log.filter((line) => line.startsWith("place:"))).toEqual([]);
			await h.session.stop();
		});

		it("TAKE_RESOLVES_ON_READ: unresolved until an account read started after the fill lands", async () => {
			const { h } = takeHarness(filled);
			h.fireTimer();
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.inputs.at(-1)?.takeUnresolved).toBe(true);
			expect(h.inputs.at(-1)?.ownFills?.some((f) => f.shares === 7)).toBe(true);
			h.tick(1_000);
			h.fireTimer();
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.inputs.at(-1)?.takeUnresolved).toBe(false);
			expect(h.inputs.at(-1)?.lastTakeNoFillAtMs).toBeUndefined();
			await h.session.stop();
		});

		it("a killed take is a known no-fill: retry pause stamped, ledger proof, resolves on the next read", async () => {
			const { h } = takeHarness(killed);
			h.fireTimer();
			await h.session.idle();
			expect(h.log).toContain("error:fok_no_match");
			h.tick(1_000);
			h.fireTimer();
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			const last = h.inputs.at(-1);
			expect(last?.lastTakeNoFillAtMs).toBeTypeOf("number");
			expect(last?.takeUnresolved).toBe(false);
			await h.session.stop();
		});

		it("an uncertain take keeps takes off after later reads", async () => {
			const { h } = takeHarness(() => new Error("network uncertainty"));
			h.fireTimer();
			await h.session.idle();
			for (let i = 0; i < 3; i += 1) {
				h.tick(1_000);
				h.fireTimer();
				await h.session.idle();
				h.session.wake({ reason: "book_change", observedAtMs: h.now() });
				await h.session.idle();
			}
			expect(h.inputs.at(-1)?.takeUnresolved).toBe(true);
			expect(h.inputs.at(-1)?.lastTakeNoFillAtMs).toBeUndefined();
			await h.session.stop();
		});

		it("CANCEL_THEN_TAKE: no take while an order is still owned", async () => {
			let calls = 0;
			const h = harness({
				takeResult: filled,
				decide: () => {
					calls += 1;
					return calls === 1
						? decision({ signature: "q", orders: [quote(A, 0.46)] })
						: decision({
								signature: "take-no-cancel",
								reason: "light_leg_take",
								quoting: false,
								takes: [TAKE],
							});
				},
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log.some((line) => line.startsWith("take:"))).toBe(false);
			await h.session.stop();
		});

		it("CANCEL_THEN_TAKE: cancels resolve before the take is sent", async () => {
			let calls = 0;
			const h = harness({
				takeResult: filled,
				decide: (input) => {
					calls += 1;
					return calls === 1
						? decision({ signature: "q", orders: [quote(A, 0.46)] })
						: decision({
								signature: "take",
								reason: "light_leg_take",
								quoting: false,
								cancellations: input.ownOrders.map((order) => ({
									orderId: order.orderId,
									tokenId: order.tokenId,
									reason: "light_leg_take",
								})),
								takes: [TAKE],
							});
				},
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			const cancelAt = h.log.findIndex((line) => line.startsWith("cancel:"));
			const takeAt = h.log.findIndex((line) => line.startsWith("take:"));
			expect(cancelAt).toBeGreaterThanOrEqual(0);
			expect(takeAt).toBeGreaterThan(cancelAt);
			await h.session.stop();
		});
		it("frame cancels see the take facts (no cancel-all churn during the retry pause)", async () => {
			const frames: QuoteFrameInput[] = [];
			let calls = 0;
			const h = harness({
				takeResult: () =>
					Object.assign(new Error("fok"), {
						details: { error_code: "fok_no_match" },
					}),
				refreshAccount: async () => {},
				frameCancels: (input) => {
					frames.push(input);
					return null;
				},
				decide: () => {
					calls += 1;
					return calls === 1
						? decision({
								signature: "take",
								reason: "light_leg_take",
								quoting: false,
								takes: [TAKE],
							})
						: decision({ signature: `q-${calls}`, orders: [quote(A, 0.46)] });
				},
			});
			h.fireTimer();
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			const last = frames.at(-1);
			expect(last?.lastTakeNoFillAtMs).toBeTypeOf("number");
			expect(last).toHaveProperty("takeUnresolved");
			await h.session.stop();
		});

		it("holds a take behind the first-batch gate", async () => {
			const h = harness({
				takeResult: filled,
				initialBatch: { allowsDispatch: () => true },
				decide: () =>
					decision({
						signature: "take",
						reason: "light_leg_take",
						quoting: false,
						takes: [TAKE],
					}),
			});
			await h.session.idle();
			expect(h.log.some((line) => line.startsWith("take:"))).toBe(false);
			await h.session.stop();
		});
	});
});

describe("placement failure ledger proof", () => {
	const failureOf = (error: Error) => {
		const h = harness({
			placeFailureToken: A,
			placeFailureError: error,
			decide: () => decision({ signature: "first", orders: [quote(A, 0.47)] }),
		});
		return h;
	};

	it("proves a below-floor refusal never reached the venue", async () => {
		const h = failureOf(
			Object.assign(new Error("below floor"), {
				name: "BelowMarketMinError",
				code: "BELOW_MARKET_MIN",
				details: { error_code: "below_min_order_size" },
			}),
		);
		await h.session.idle();
		expect(h.markErrorCalls).toHaveLength(1);
		expect(h.markErrorCalls[0]).toMatchObject({
			error: "below_min_order_size",
			non_execution_proof: {
				source: "pre_dispatch_retirement",
				reason: "intent_below_market_floor",
			},
		});
	});

	it("proves a post-only cross the venue refused with a 4xx", async () => {
		const h = failureOf(
			Object.assign(new Error("crosses book"), {
				details: { error_code: "taker_refused", http_status: 400 },
			}),
		);
		await h.session.idle();
		expect(h.markErrorCalls[0]).toMatchObject({
			error: "taker_refused",
			non_execution_proof: {
				source: "venue_explicit_rejection",
				reason: "taker_refused",
			},
		});
	});

	it("proves a taker_refused thrown as a venue rejection", async () => {
		const h = failureOf(
			Object.assign(new Error("refused"), {
				name: "ClobRejectionError",
				details: { error_code: "taker_refused" },
			}),
		);
		await h.session.idle();
		expect(h.markErrorCalls[0]?.non_execution_proof).toMatchObject({
			source: "venue_explicit_rejection",
		});
	});

	it.each([
		["a 5xx taker_refused", { error_code: "taker_refused", http_status: 503 }],
		["a taker_refused with no status", { error_code: "taker_refused" }],
		[
			"a 4xx with another code",
			{ error_code: "invalid_signature", http_status: 400 },
		],
		["an unclassified error", { error_code: "unknown" }],
	])("leaves %s ambiguous", async (_label, details) => {
		const h = failureOf(Object.assign(new Error("failed"), { details }));
		await h.session.idle();
		expect(h.markErrorCalls).toHaveLength(1);
		expect(h.markErrorCalls[0]?.non_execution_proof).toBeUndefined();
	});

	it("leaves a network error with no details ambiguous", async () => {
		const h = failureOf(new Error("network uncertainty"));
		await h.session.idle();
		expect(h.markErrorCalls[0]?.non_execution_proof).toBeUndefined();
	});
});

describe("cancel backoff and paper feed_gap_unknown (bug.5300)", () => {
	const paperFeedGapError = () =>
		Object.assign(new Error("paper sidecar get-order failed: 503"), {
			name: "PaperAdapterError",
			details: {
				error_code: "paper_feed_gap_unknown",
				http_status: 503,
				operation: "getOrder",
			},
		});

	const paperHttp503Error = () =>
		Object.assign(new Error("paper sidecar get-order failed: 503"), {
			name: "PaperAdapterError",
			details: {
				error_code: "paper_sidecar_http_error",
				http_status: 503,
				operation: "getOrder",
			},
		});

	it("backs off exponentially up to 30_000 ms across evaluation retries and resets on success", async () => {
		let phase: "place" | "cancel" = "place";
		let readSucceeds = false;
		let sig = 0;
		const h = harness({
			executionMode: "paper",
			cancelRetryMs: 1_000,
			ledgerShowsOwnedOpen: true,
			placeReceiptOrderId: "ord-1",
			cancelOutcomes: { "ord-1": { status: "not_found" } },
			getOrder: async () => {
				if (readSucceeds) return { status: "not_found" };
				throw paperHttp503Error();
			},
			decide: () => {
				sig += 1;
				if (phase === "place") {
					return decision({
						signature: `place-${sig}`,
						orders: [quote(A, 0.47)],
					});
				}
				return decision({
					signature: "cancel-loop",
					cancellations: [{ orderId: "ord-1", tokenId: A, reason: "stale" }],
				});
			},
		});
		const wakeAndIdle = async () => {
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
		};
		const cancelCalls = () =>
			h.log.filter((line) => line === "cancel:ord-1").length;

		await h.session.idle();
		expect(h.session.ownOrders().map((order) => order.orderId)).toEqual([
			"ord-1",
		]);
		phase = "cancel";
		h.log.length = 0;

		// Attempt 1 fails -> 1_000 ms cooldown.
		await wakeAndIdle();
		expect(cancelCalls()).toBe(1);
		expect(h.session.state()).toBe("cancel_pending");

		// Repeated wakes inside cooldown do not spin the venue or emit evaluation_failed.
		for (let i = 0; i < 5; i += 1) {
			h.tick(100);
			await wakeAndIdle();
		}
		expect(cancelCalls()).toBe(1);
		expect(
			h.lines.filter((line) => line.phase === "evaluation_failed"),
		).toHaveLength(1);

		// Exponential delays: 1s -> 2s -> 4s -> 8s -> 16s -> 30s (capped from 32s).
		const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
		let expectedCalls = 1;
		let elapsedSinceLastFail = 500;
		for (const delay of expectedDelays) {
			h.tick(delay - elapsedSinceLastFail - 1);
			await wakeAndIdle();
			expect(cancelCalls()).toBe(expectedCalls);
			h.tick(1);
			await wakeAndIdle();
			expectedCalls += 1;
			expect(cancelCalls()).toBe(expectedCalls);
			elapsedSinceLastFail = 0;
		}
		// At 30_000 ms cap: still held at +29_999 ms, allowed (and succeeds) at +30_000 ms.
		h.tick(29_999);
		await wakeAndIdle();
		expect(cancelCalls()).toBe(expectedCalls);
		readSucceeds = true;
		h.tick(1);
		await wakeAndIdle();
		expectedCalls += 1;
		expect(cancelCalls()).toBe(expectedCalls);
		expect(h.session.ownOrders()).toEqual([]);

		// Re-place ord-1 and fail again: backoff must have reset to base 1_000 ms.
		phase = "place";
		await wakeAndIdle();
		expect(h.session.ownOrders().map((order) => order.orderId)).toEqual([
			"ord-1",
		]);
		phase = "cancel";
		readSucceeds = false;
		await wakeAndIdle();
		expectedCalls += 1;
		expect(cancelCalls()).toBe(expectedCalls);
		h.tick(999);
		await wakeAndIdle();
		expect(cancelCalls()).toBe(expectedCalls);
		h.tick(1);
		await wakeAndIdle();
		expectedCalls += 1;
		expect(cancelCalls()).toBe(expectedCalls);
		expect(
			h.lines.filter((line) => line.phase === "cancel_gap_unknown_terminal"),
		).toHaveLength(0);
	});

	it("respects cancel cooldown in the refresh loop and blocked cancelAll path", async () => {
		let blocked = false;
		const h = harness({
			executionMode: "paper",
			cancelRetryMs: 5_000,
			orderRefreshMs: 5_000,
			ledgerShowsOwnedOpen: true,
			failCancel: new Set(["ord-1"]),
			decide: () =>
				blocked
					? decision({
							signature: "blocked",
							status: "blocked",
							quoting: false,
							reason: "stale_book",
						})
					: decision({ signature: "quote", orders: [quote(A, 0.47)] }),
		});
		const attempts = () =>
			h.log.filter((line) => line === "cancel_failed:ord-1").length;

		await h.session.idle();
		h.log.length = 0;

		// Refresh attempt fails -> 5_000 ms cooldown.
		h.tick(5_000);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		expect(attempts()).toBe(1);

		// Subsequent refresh and blocked wakes stay suppressed and never report blocked.
		for (let i = 0; i < 3; i += 1) {
			h.tick(100);
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
		}
		blocked = true;
		for (let i = 0; i < 3; i += 1) {
			h.tick(100);
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
		}
		expect(attempts()).toBe(1);
		expect(h.session.state()).toBe("cancel_pending");
	});

	it("stops a tainted paper session on feed_gap_unknown without calling markCanceled or deadlocking", async () => {
		let cancelPhase = false;
		let taintedClientOrderId: string | null = null;
		const h = harness({
			executionMode: "paper",
			cancelOutcomes: {
				"ord-1": { status: "not_found" },
				"ord-2": { status: "canceled" },
			},
			findOpen: async () => {
				if (!taintedClientOrderId) return [];
				return [
					{
						token_id: A,
						client_order_id: taintedClientOrderId,
						order_id: "ord-1",
						status: "open",
						billing_account_id: "billing-1",
						target_id: TARGET,
						market_id: MARKET,
						created_at: new Date(1_000_000),
						mode: "paper",
						limit_price: 0.47,
						fill_id: "session-1:1",
					},
				];
			},
			getOrder: async (orderId) => {
				if (orderId === "ord-1") throw paperFeedGapError();
				return { status: "not_found" };
			},
			decide: () =>
				cancelPhase
					? decision({
							signature: "cancel-tainted",
							cancellations: [
								{ orderId: "ord-1", tokenId: A, reason: "stale" },
							],
						})
					: decision({
							signature: "place-both",
							orders: [quote(A, 0.47), quote(B, 0.48)],
						}),
		});

		await h.session.idle();
		taintedClientOrderId =
			h.session.ownOrders().find((order) => order.orderId === "ord-1")
				?.clientOrderId ?? null;
		const siblingClientOrderId =
			h.session.ownOrders().find((order) => order.orderId === "ord-2")
				?.clientOrderId ?? null;
		expect(taintedClientOrderId).not.toBeNull();
		expect(siblingClientOrderId).not.toBeNull();

		cancelPhase = true;
		h.log.length = 0;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		// Allow the deferred stopSession() microtask to finish.
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(h.session.state()).toBe("stopped");
		expect(h.session.stopReason?.()).toBe("paper_feed_gap_unknown");
		expect(h.session.ownOrders().map((order) => order.orderId)).toEqual([
			"ord-1",
		]);
		expect(
			h.markCanceledCalls.some(
				(call) => call.client_order_id === taintedClientOrderId,
			),
		).toBe(false);
		expect(
			h.markCanceledCalls.some(
				(call) => call.client_order_id === siblingClientOrderId,
			),
		).toBe(true);
		expect(
			h.lines.filter((line) => line.phase === "cancel_gap_unknown_terminal"),
		).toHaveLength(1);
		expect(h.log.filter((line) => line === "get_order:ord-1")).toHaveLength(1);
		expect(h.log.filter((line) => line === "cancel:ord-2")).toHaveLength(1);
		expect(
			h.lines.find(
				(line) => line.phase === "transition" && line.to === "stopped",
			),
		).toMatchObject({
			reason: "paper_feed_gap_unknown",
			cancel_failures: 1,
			gap_unknown_orders: 1,
		});
		expect(
			h.lines.filter((line) => line.phase === "evaluation_failed"),
		).toHaveLength(0);
	});

	it.each([
		{
			label: "live mode with paper_feed_gap_unknown",
			executionMode: "live" as const,
			makeError: paperFeedGapError,
		},
		{
			label: "paper mode with non-gap_unknown 503",
			executionMode: "paper" as const,
			makeError: paperHttp503Error,
		},
	])(
		"keeps $label on the unresolved backoff path without stopping",
		async ({ executionMode, makeError }) => {
			let cancelPhase = false;
			const h = harness({
				executionMode,
				cancelRetryMs: 5_000,
				ledgerShowsOwnedOpen: true,
				cancelOutcomes: { "ord-1": { status: "not_found" } },
				getOrder: async () => {
					throw makeError();
				},
				decide: () =>
					cancelPhase
						? decision({
								signature: "cancel-1",
								cancellations: [
									{ orderId: "ord-1", tokenId: A, reason: "stale" },
								],
							})
						: decision({ signature: "place-1", orders: [quote(A, 0.47)] }),
			});

			await h.session.idle();
			cancelPhase = true;
			h.log.length = 0;
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(h.session.state()).toBe("cancel_pending");
			expect(h.session.ownOrders().map((order) => order.orderId)).toEqual([
				"ord-1",
			]);
			expect(h.markCanceledCalls).toHaveLength(0);
			expect(
				h.lines.filter((line) => line.phase === "cancel_gap_unknown_terminal"),
			).toHaveLength(0);
			expect(
				h.lines.filter((line) => line.phase === "cancel_unresolved"),
			).toHaveLength(1);

			// Backoff suppresses follow-up wakes until cooldown expires.
			h.tick(1_000);
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.log.filter((line) => line === "get_order:ord-1")).toHaveLength(
				1,
			);
		},
	);
});

describe("slimMakerDecisionRecord (task.1791071279)", () => {
	it("strips all 7 Tier 1 keys without mutating input or dropping read/frame fields", () => {
		const plan = {
			status: "ready",
			reason: "quoted",
			detail: "two_sided",
			quotes: [{ tokenId: A, price: 0.47, shares: 5 }],
			cancels: [{ orderId: "ord-1" }],
			takes: [{ tokenId: A, shares: 2 }],
			diagnostics: { fairA: 0.5, hedgeCapBound: false },
		};
		const record = {
			planner_digest: "d".repeat(40),
			code_version: "market-maker/two-sided-v1",
			trigger_kind: "book_change",
			trigger_reason: "book_change",
			trigger_observed_at_ms: 1_766_200_000_000,
			frame_cancel: true,
			stale_check: "v1",
			stale_order_ids: ["ord-2"],
			plan,
			book_quality: { [A]: null },
		};
		const snapshotBefore = structuredClone(record);

		const slim = slimMakerDecisionRecord(record);

		expect(record).toStrictEqual(snapshotBefore);
		expect(slim).toStrictEqual({
			planner_digest: "d".repeat(40),
			frame_cancel: true,
			stale_check: "v1",
			stale_order_ids: ["ord-2"],
			plan: {
				status: "ready",
				detail: "two_sided",
				quotes: [{ tokenId: A, price: 0.47, shares: 5 }],
				cancels: [{ orderId: "ord-1" }],
				takes: [{ tokenId: A, shares: 2 }],
			},
		});
		expect(slimMakerDecisionRecord({ planner_digest: "x" })).toStrictEqual({
			planner_digest: "x",
		});
		expect(
			slimMakerDecisionRecord({ planner_digest: "x", plan: null }),
		).toStrictEqual({
			planner_digest: "x",
			plan: null,
		});
		expect(
			slimMakerDecisionRecord({ planner_digest: "x", plan: [1, 2] }),
		).toStrictEqual({
			planner_digest: "x",
			plan: [1, 2],
		});
		expect(
			slimMakerDecisionRecord({ planner_digest: "x", plan: "raw" }),
		).toStrictEqual({
			planner_digest: "x",
			plan: "raw",
		});
	});

	it("persists slimmed intent on both placed and skipped rows while preserving read keys and run_facts", async () => {
		const runFacts = {
			market: { conditionId: "cond-1" },
		} as unknown as NonNullable<ReturnType<QuoteDecision["carry"]>["runFacts"]>;
		const makeRichRecord = (detail: string) => ({
			planner_digest: "e".repeat(40),
			code_version: "market-maker/two-sided-v1",
			trigger_kind: "book_change",
			trigger_reason: "book_change",
			trigger_observed_at_ms: 1_766_200_000_000,
			plan: {
				status: detail === "blocked_reason" ? "blocked" : "ready",
				reason: detail === "blocked_reason" ? "missing_facts" : "quoted",
				detail,
				quotes: [{ tokenId: A, price: 0.47, shares: 5 }],
				cancels: [{ orderId: "ord-9" }],
				diagnostics: { fairA: 0.51 },
			},
			book_quality: { [A]: "crossed" },
		});
		const placedRecord = makeRichRecord("placed_detail");
		const skippedRecord = makeRichRecord("blocked_reason");
		const placedBefore = structuredClone(placedRecord);
		const skippedBefore = structuredClone(skippedRecord);

		let step = 0;
		const h = harness({
			decide: () => {
				step += 1;
				if (step === 1) {
					const base = decision({
						signature: "slim-placed",
						orders: [quote(A, 0.47)],
						record: placedRecord,
					});
					return {
						...base,
						carry: () => ({ ...base.carry(), runFacts }),
					};
				}
				const base = decision({
					signature: "slim-skipped",
					status: "blocked",
					reason: "missing_facts",
					quoting: false,
					orders: [],
					record: skippedRecord,
				});
				return {
					...base,
					carry: () => ({ ...base.carry(), runFacts }),
				};
			},
		});

		await h.session.idle();
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();
		await h.session.stop();

		expect(placedRecord).toStrictEqual(placedBefore);
		expect(skippedRecord).toStrictEqual(skippedBefore);

		const rows = h.batchRows.flatMap((row) =>
			row.decision === null ? [] : [row.decision],
		);
		const placedRow = rows.find((row) => row.outcome === "placed");
		const skippedRow = rows.find((row) => row.outcome === "skipped");
		expect(placedRow).toBeDefined();
		expect(skippedRow).toBeDefined();

		for (const row of [placedRow, skippedRow]) {
			const intent = row?.intent as Record<string, unknown>;
			expect(intent).not.toHaveProperty("book_quality");
			expect(intent).not.toHaveProperty("code_version");
			expect(intent).not.toHaveProperty("trigger_kind");
			expect(intent).not.toHaveProperty("trigger_reason");
			expect(intent).not.toHaveProperty("trigger_observed_at_ms");
			expect(intent).toHaveProperty("market_id");
			expect(intent).toHaveProperty("condition_id");
			expect(intent).toHaveProperty("session_id");
			expect(intent).toHaveProperty("status");
			expect(intent.planner_digest).toBe("e".repeat(40));
			expect(intent.run_facts).toStrictEqual(runFacts);
			const plan = intent.plan as Record<string, unknown>;
			expect(plan).not.toHaveProperty("diagnostics");
			expect(plan).not.toHaveProperty("reason");
			expect(plan).toHaveProperty("status");
			expect(plan).toHaveProperty("detail");
			expect(plan).toHaveProperty("quotes");
			expect(plan).toHaveProperty("cancels");
		}
	});
});

describe("refresh dedup and cancel lag probe (bug.5342)", () => {
	function deferred<T = void>() {
		let resolve!: (value: T | PromiseLike<T>) => void;
		let reject!: (reason?: unknown) => void;
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	}

	const cancelTiming = (lines: Record<string, unknown>[]) =>
		lines.filter((line) => line.event === "poly.quote_session.cancel_timing");

	it("dispatches aged-order refreshes concurrently and prevents mid-refresh double-cancel", async () => {
		const cancelStarts: string[] = [];
		const gate1 = deferred();
		const gate2 = deferred();
		const gates: Record<string, ReturnType<typeof deferred>> = {
			"ord-1": gate1,
			"ord-2": gate2,
		};
		let frameCandidatesDuringRefresh: string[] = [];
		let armFrameCancel = false;

		const h = harness({
			orderRefreshMs: 5_000,
			decide: () =>
				decision({
					signature: "two-sides",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
			beforeCancelOrder: async (orderId) => {
				cancelStarts.push(orderId);
				const gate = gates[orderId];
				if (gate) await gate.promise;
			},
			frameCancels: (input) => {
				if (!armFrameCancel) return null;
				frameCandidatesDuringRefresh = input.ownOrders.map(
					(order) => order.orderId,
				);
				return decision({
					signature: "mid-refresh-frame",
					cancellations: input.ownOrders.map((order) => ({
						orderId: order.orderId,
						tokenId: order.tokenId,
						reason: "replaced",
					})),
					correlation_id: input.correlationId,
				});
			},
		});

		await h.session.idle();
		h.log.length = 0;

		// Advance past refreshMs and wake: both cancelOrder calls start before either resolves.
		h.tick(5_000);
		h.session.wake({ reason: "timer", observedAtMs: h.now() });
		await Promise.resolve();
		await Promise.resolve();
		expect(cancelStarts).toEqual(["ord-1", "ord-2"]);
		expect(h.session.state()).toBe("cancel_pending");

		// A book frame arriving mid-refresh sees neither order as eligible (both are in-flight).
		armFrameCancel = true;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		expect(frameCandidatesDuringRefresh).toEqual([]);
		expect(cancelStarts).toEqual(["ord-1", "ord-2"]);

		gate1.resolve();
		gate2.resolve();
		await h.session.idle();

		expect(cancelStarts.filter((id) => id === "ord-1")).toHaveLength(1);
		expect(cancelStarts.filter((id) => id === "ord-2")).toHaveLength(1);
	});

	it("joins an in-flight frame cancel instead of calling cancelOrder twice during refresh", async () => {
		const cancelStarts: string[] = [];
		const gate1 = deferred();
		const gate2 = deferred();
		const gates: Record<string, ReturnType<typeof deferred>> = {
			"ord-1": gate1,
			"ord-2": gate2,
		};
		let armFrameCancel = false;
		let decidesAfterRefresh = 0;
		let refreshPhase = false;

		const h = harness({
			orderRefreshMs: 5_000,
			decide: () => {
				if (refreshPhase) decidesAfterRefresh += 1;
				return decision({
					signature: "two-sides",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				});
			},
			beforeCancelOrder: async (orderId) => {
				cancelStarts.push(orderId);
				const gate = gates[orderId];
				if (gate) await gate.promise;
			},
			frameCancels: (input) => {
				if (!armFrameCancel) return null;
				const first = input.ownOrders.find(
					(order) => order.orderId === "ord-1",
				);
				if (!first) return null;
				return decision({
					signature: "frame-ord-1",
					cancellations: [
						{ orderId: first.orderId, tokenId: first.tokenId, reason: "stale" },
					],
					correlation_id: input.correlationId,
				});
			},
		});

		await h.session.idle();
		h.log.length = 0;

		// runFrameCancels starts ord-1 synchronously inside wake; evaluateBody then
		// joins ord-1's in-flight cancel and starts ord-2 concurrently.
		refreshPhase = true;
		armFrameCancel = true;
		h.tick(5_000);
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await Promise.resolve();
		await Promise.resolve();
		expect(cancelStarts).toEqual(["ord-1", "ord-2"]);

		// Even after ord-2 settles, evaluateBody still awaits the joined ord-1 cancel.
		gate2.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(decidesAfterRefresh).toBe(0);

		gate1.resolve();
		await h.session.idle();

		expect(decidesAfterRefresh).toBeGreaterThanOrEqual(1);
		expect(cancelStarts.filter((id) => id === "ord-1")).toHaveLength(1);
		expect(cancelStarts.filter((id) => id === "ord-2")).toHaveLength(1);
	});

	it("keeps CancelFailedError on cancel_pending with cooldown and prefers non-CancelFailedError", async () => {
		// Case 1: CancelFailedError only -> stays cancel_pending, logs cancel_failed, respects cooldown.
		const onlyCancelFailed = harness({
			executionMode: "paper",
			cancelRetryMs: 5_000,
			orderRefreshMs: 5_000,
			ledgerShowsOwnedOpen: true,
			failCancel: new Set(["ord-1"]),
			decide: () => decision({ signature: "one", orders: [quote(A, 0.47)] }),
		});
		await onlyCancelFailed.session.idle();
		onlyCancelFailed.log.length = 0;

		onlyCancelFailed.tick(5_000);
		onlyCancelFailed.session.wake({
			reason: "timer",
			observedAtMs: onlyCancelFailed.now(),
		});
		await onlyCancelFailed.session.idle();

		expect(onlyCancelFailed.session.state()).toBe("cancel_pending");
		expect(
			onlyCancelFailed.lines.find((line) => line.phase === "evaluation_failed"),
		).toMatchObject({ errorCode: "cancel_failed" });
		expect(
			cancelTiming(onlyCancelFailed.lines).filter(
				(line) => line.cancel_reason === "quote_facts_blocked",
			),
		).toHaveLength(0);

		onlyCancelFailed.tick(100);
		onlyCancelFailed.session.wake({
			reason: "timer",
			observedAtMs: onlyCancelFailed.now(),
		});
		await onlyCancelFailed.session.idle();
		expect(
			onlyCancelFailed.log.filter((line) => line === "cancel_failed:ord-1"),
		).toHaveLength(1);

		// Case 2: ord-1 rejects with CancelFailedError, ord-2 rejects with a non-CancelFailedError
		// ledger error -> non-CancelFailedError wins and triggers cancelAll("quote_facts_blocked")
		// on the remaining non-aged order (ord-3).
		let step = 0;
		const ledgerError = Object.assign(new Error("ledger boom"), {
			details: { error_code: "ledger_write_failed" },
		});
		const mixed = harness({
			executionMode: "paper",
			cancelRetryMs: 5_000,
			orderRefreshMs: 5_000,
			ledgerShowsOwnedOpen: true,
			failCancel: new Set(["ord-1"]),
			onMarkCanceled: async (params) => {
				if (params.confirmed_cancel?.order_id === "ord-2") {
					throw ledgerError;
				}
			},
			decide: () => {
				step += 1;
				if (step === 1) {
					return decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					});
				}
				return decision({
					signature: "s2",
					orders: [
						quote(A, 0.47),
						quote(B, 0.52),
						{ ...quote(A, 0.45), level: 1 },
					],
				});
			},
		});
		await mixed.session.idle();
		// Place ord-3 after 3s so at t+5s ord-1 and ord-2 are aged while ord-3 is not.
		mixed.tick(3_000);
		mixed.session.wake({ reason: "book_change", observedAtMs: mixed.now() });
		await mixed.session.idle();
		mixed.log.length = 0;

		mixed.tick(2_000);
		mixed.session.wake({ reason: "timer", observedAtMs: mixed.now() });
		await mixed.session.idle();

		expect(
			mixed.lines.find((line) => line.phase === "evaluation_failed"),
		).toMatchObject({ errorCode: "ledger_write_failed" });
		expect(
			cancelTiming(mixed.lines).find((line) => line.order_id === "ord-3"),
		).toMatchObject({ cancel_reason: "quote_facts_blocked" });
	});

	it("emits event_loop_lag_max_ms on venue cancel success and failure, stops probe before settle, and emits null on withdraw", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const baselineTimers = vi.getTimerCount();
			let timersDuringMarkCanceled = -1;
			let step = 0;
			const successAndFail = harness({
				decide: () => {
					step += 1;
					if (step === 1) {
						return decision({
							signature: "s1",
							orders: [quote(A, 0.47), quote(B, 0.52)],
						});
					}
					if (step === 2) {
						return decision({
							signature: "s2",
							cancellations: [
								{ orderId: "ord-1", tokenId: A, reason: "stale" },
							],
						});
					}
					return decision({
						signature: "s3",
						cancellations: [{ orderId: "ord-2", tokenId: B, reason: "stale" }],
					});
				},
				failCancel: new Set(["ord-2"]),
				onMarkCanceled: async (params) => {
					if (params.confirmed_cancel?.order_id === "ord-1") {
						timersDuringMarkCanceled = vi.getTimerCount();
					}
				},
			});

			await successAndFail.session.idle();
			successAndFail.session.wake({
				reason: "book_change",
				observedAtMs: successAndFail.now(),
			});
			await successAndFail.session.idle();

			// Probe interval stopped inside inner try/finally before ledger markCanceled ran.
			expect(timersDuringMarkCanceled).toBe(baselineTimers);
			expect(vi.getTimerCount()).toBe(baselineTimers);

			successAndFail.session.wake({
				reason: "book_change",
				observedAtMs: successAndFail.now(),
			});
			await successAndFail.session.idle();

			const lines = cancelTiming(successAndFail.lines);
			const okLine = lines.find((line) => line.order_id === "ord-1");
			const failLine = lines.find((line) => line.order_id === "ord-2");
			expect(okLine?.confirmed).toBe(true);
			expect(Number.isInteger(okLine?.event_loop_lag_max_ms)).toBe(true);
			expect(okLine?.event_loop_lag_max_ms as number).toBeGreaterThanOrEqual(0);
			expect(failLine?.still_owned).toBe(true);
			expect(Number.isInteger(failLine?.event_loop_lag_max_ms)).toBe(true);
			expect(failLine?.event_loop_lag_max_ms as number).toBeGreaterThanOrEqual(
				0,
			);
			expect(vi.getTimerCount()).toBe(baselineTimers);

			const withdrawOk = harness({
				decide: () => decision({ signature: "w-ok", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 1,
			});
			await withdrawOk.session.idle();
			expect(cancelTiming(withdrawOk.lines)[0]).toMatchObject({
				path: "withdraw",
				event_loop_lag_max_ms: null,
			});

			const withdrawFail = harness({
				decide: () =>
					decision({ signature: "w-fail", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 1,
				failCancel: new Set(["ord-1"]),
			});
			await withdrawFail.session.idle();
			expect(cancelTiming(withdrawFail.lines)[0]).toMatchObject({
				path: "withdraw",
				still_owned: true,
				event_loop_lag_max_ms: null,
			});
			expect(vi.getTimerCount()).toBe(baselineTimers);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("batch cancels (task.1791071295)", () => {
	function deferred<T = void>() {
		let resolve!: (value: T | PromiseLike<T>) => void;
		let reject!: (reason?: unknown) => void;
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	}

	const cancelTiming = (lines: Record<string, unknown>[]) =>
		lines.filter((line) => line.event === "poly.quote_session.cancel_timing");

	it("batches dual-leg runFrameCancels preserving per-entry path and reason", async () => {
		let arm = false;
		const batches: string[][] = [];
		const h = harness({
			orderRefreshMs: 5_000,
			decide: () =>
				decision({
					signature: "two-sides",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
			cancelOrders: async (orderIds) => {
				batches.push([...orderIds]);
				return new Map(
					orderIds.map((id) => [id, { status: "canceled" as const }]),
				);
			},
			frameCancels: (input) => {
				if (!arm) return null;
				return decision({
					signature: "eager-ord-1",
					cancellations: [
						{ orderId: "ord-1", tokenId: A, reason: "stale", stale: true },
					],
					correlation_id: input.correlationId,
				});
			},
		});

		await h.session.idle();
		// Advance past refreshMs so ord-2 is eligible for `refresh` while ord-1 is `eager`.
		h.tick(5_000);
		h.log.length = 0;
		arm = true;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();

		expect(batches).toEqual([["ord-1", "ord-2"]]);
		expect(h.log.filter((entry) => entry.startsWith("cancel:"))).toEqual([]);
		const lines = cancelTiming(h.lines);
		expect(lines.find((line) => line.order_id === "ord-1")).toMatchObject({
			path: "eager",
			cancel_reason: "quote_stale",
			batch_size: 2,
		});
		expect(lines.find((line) => line.order_id === "ord-2")).toMatchObject({
			path: "refresh",
			cancel_reason: "quote_replaced",
			batch_size: 2,
			correlation_id: null,
		});
	});

	it("batches dual-leg blocked cancelAll, evaluateBody cancellations, and aged refresh", async () => {
		// Case 1: blocked cancelAll
		let blockedStep = 0;
		const blockedBatches: string[][] = [];
		const blocked = harness({
			decide: () => {
				blockedStep += 1;
				if (blockedStep === 1) {
					return decision({
						signature: "s1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					});
				}
				return decision({
					signature: "s2",
					status: "blocked",
					reason: "stale_book",
					quoting: false,
				});
			},
			cancelOrders: async (orderIds) => {
				blockedBatches.push([...orderIds]);
				return new Map(
					orderIds.map((id) => [id, { status: "canceled" as const }]),
				);
			},
		});
		await blocked.session.idle();
		blocked.session.wake({
			reason: "book_change",
			observedAtMs: blocked.now(),
		});
		await blocked.session.idle();
		expect(blockedBatches).toEqual([["ord-1", "ord-2"]]);
		expect(
			cancelTiming(blocked.lines).every(
				(line) =>
					line.path === "blocked" &&
					line.cancel_reason === "quote_facts_blocked" &&
					line.batch_size === 2,
			),
		).toBe(true);

		// Case 2: evaluateBody decision.cancellations (replace)
		let replaceStep = 0;
		const replaceBatches: string[][] = [];
		const replace = harness({
			decide: () => {
				replaceStep += 1;
				if (replaceStep === 1) {
					return decision({
						signature: "r1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					});
				}
				return decision({
					signature: "r2",
					cancellations: [
						{ orderId: "ord-1", tokenId: A, reason: "price" },
						{ orderId: "ord-2", tokenId: B, reason: "price" },
					],
				});
			},
			cancelOrders: async (orderIds) => {
				replaceBatches.push([...orderIds]);
				return new Map(
					orderIds.map((id) => [id, { status: "canceled" as const }]),
				);
			},
		});
		await replace.session.idle();
		replace.session.wake({
			reason: "book_change",
			observedAtMs: replace.now(),
		});
		await replace.session.idle();
		expect(replaceBatches).toEqual([["ord-1", "ord-2"]]);
		expect(
			cancelTiming(replace.lines).every(
				(line) =>
					line.path === "replace" &&
					line.cancel_reason === "quote_replaced" &&
					line.batch_size === 2,
			),
		).toBe(true);

		// Case 3: evaluateBody aged-order refresh
		const refreshBatches: string[][] = [];
		const refresh = harness({
			orderRefreshMs: 5_000,
			decide: () =>
				decision({
					signature: "f1",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
			cancelOrders: async (orderIds) => {
				refreshBatches.push([...orderIds]);
				return new Map(
					orderIds.map((id) => [id, { status: "canceled" as const }]),
				);
			},
		});
		await refresh.session.idle();
		refresh.tick(5_000);
		refresh.session.wake({ reason: "timer", observedAtMs: refresh.now() });
		await refresh.session.idle();
		expect(refreshBatches).toEqual([["ord-1", "ord-2"]]);
		expect(
			cancelTiming(refresh.lines).every(
				(line) =>
					line.path === "refresh" &&
					line.cancel_reason === "quote_replaced" &&
					line.batch_size === 2,
			),
		).toBe(true);
	});

	it("handles mixed canceled/not_canceled and missing IDs via getOrder recovery", async () => {
		let step = 0;
		const h = harness({
			decide: () => {
				step += 1;
				if (step === 1) {
					return decision({
						signature: "m1",
						orders: [
							quote(A, 0.47),
							quote(B, 0.52),
							{ ...quote(A, 0.45), level: 1 },
						],
					});
				}
				return decision({
					signature: "m2",
					cancellations: [
						{ orderId: "ord-1", tokenId: A, reason: "price" },
						{ orderId: "ord-2", tokenId: B, reason: "price" },
						{ orderId: "ord-3", tokenId: A, reason: "price" },
					],
				});
			},
			cancelOrders: async () =>
				new Map<string, CancelOrderOutcome>([
					["ord-1", { status: "canceled" }],
					["ord-2", { status: "not_canceled", reason: "already matched" }],
					// ord-3 intentionally omitted -> treated as unconfirmed
				]),
			orderReads: {
				"ord-2": {
					found: {
						order_id: "ord-2",
						client_order_id: "coid-2",
						status: "filled",
						filled_size_usdc: 2.6,
						total_shares: 5,
						fill_price: 0.52,
						submitted_at: new Date(1_000_000).toISOString(),
					},
				},
				"ord-3": { status: "not_found" },
			},
		});

		await h.session.idle();
		h.log.length = 0;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();

		expect(h.log).toContain("get_order:ord-2");
		expect(h.log).toContain("get_order:ord-3");
		expect(h.log).not.toContain("get_order:ord-1");
		const lines = cancelTiming(h.lines);
		expect(lines.find((line) => line.order_id === "ord-1")).toMatchObject({
			confirmed: true,
			venue_outcome: "canceled",
			batch_size: 3,
		});
		expect(lines.find((line) => line.order_id === "ord-2")).toMatchObject({
			confirmed: false,
			venue_outcome: "not_canceled:already matched",
			batch_size: 3,
		});
		expect(lines.find((line) => line.order_id === "ord-3")).toMatchObject({
			confirmed: false,
			venue_outcome: "unconfirmed",
			batch_size: 3,
		});
	});

	it("joins an in-flight batch cancel without sending a second HTTP cancel", async () => {
		const gate = deferred<ReadonlyMap<string, CancelOrderOutcome>>();
		const batches: string[][] = [];
		let arm = false;
		let step = 0;
		const h = harness({
			decide: () => {
				step += 1;
				if (step === 1) {
					return decision({
						signature: "j1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					});
				}
				return decision({
					signature: "j2",
					cancellations: [
						{ orderId: "ord-1", tokenId: A, reason: "price" },
						{ orderId: "ord-2", tokenId: B, reason: "price" },
					],
				});
			},
			frameCancels: (input) => {
				if (!arm) return null;
				return decision({
					signature: "frame-batch",
					cancellations: input.ownOrders.map((o) => ({
						orderId: o.orderId,
						tokenId: o.tokenId,
						reason: "stale",
					})),
					correlation_id: input.correlationId,
				});
			},
			cancelOrders: async (orderIds) => {
				batches.push([...orderIds]);
				return gate.promise;
			},
		});

		await h.session.idle();
		h.log.length = 0;
		arm = true;
		// runFrameCancels starts the batch synchronously; evaluateBody joins both IDs.
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await Promise.resolve();
		await Promise.resolve();
		expect(batches).toEqual([["ord-1", "ord-2"]]);
		expect(h.log.filter((entry) => entry.startsWith("cancel:"))).toEqual([]);

		gate.resolve(
			new Map([
				["ord-1", { status: "canceled" }],
				["ord-2", { status: "canceled" }],
			]),
		);
		await h.session.idle();
		expect(batches).toHaveLength(1);
	});

	it("keeps orders owned, records backoff, logs batch_size, and clears inflightCancels on batch throw", async () => {
		const batches: string[][] = [];
		let shouldFail = true;
		let step = 0;
		const h = harness({
			orderRefreshMs: 5_000,
			cancelRetryMs: 5_000,
			ledgerShowsOwnedOpen: true,
			decide: () => {
				step += 1;
				return decision({
					signature: step === 1 ? "e1" : "e2",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				});
			},
			cancelOrders: async (orderIds) => {
				batches.push([...orderIds]);
				if (shouldFail) throw new Error("upstream 503");
				return new Map(
					orderIds.map((id) => [id, { status: "canceled" as const }]),
				);
			},
		});

		await h.session.idle();
		h.tick(5_000);
		h.session.wake({ reason: "timer", observedAtMs: h.now() });
		await h.session.idle();

		expect(batches).toEqual([["ord-1", "ord-2"]]);
		expect(h.session.state()).toBe("cancel_pending");
		expect(h.session.holdings().ownedOrders).toBe(2);
		const failLines = cancelTiming(h.lines);
		expect(failLines).toHaveLength(2);
		expect(
			failLines.every(
				(line) =>
					line.still_owned === true &&
					line.venue_outcome === "error" &&
					line.batch_size === 2,
			),
		).toBe(true);

		// Within cooldown: retry is suppressed.
		h.tick(100);
		h.session.wake({ reason: "timer", observedAtMs: h.now() });
		await h.session.idle();
		expect(batches).toHaveLength(1);

		// After cooldown expires, inflightCancels was cleaned so the batch retries and succeeds.
		shouldFail = false;
		h.tick(5_000);
		h.session.wake({ reason: "timer", observedAtMs: h.now() });
		await h.session.idle();
		expect(batches).toEqual([
			["ord-1", "ord-2"],
			["ord-1", "ord-2"],
		]);
	});

	it("keeps mayRest false and does not increment cancel backoff on ledger failure after venue canceled", async () => {
		const batches: string[][] = [];
		let failLedger = true;
		const ledgerError = Object.assign(new Error("ledger boom"), {
			details: { error_code: "ledger_write_failed" },
		});
		const h = harness({
			orderRefreshMs: 5_000,
			cancelRetryMs: 5_000,
			decide: () =>
				decision({
					signature: "l1",
					orders: [quote(A, 0.47), quote(B, 0.52)],
				}),
			cancelOrders: async (orderIds) => {
				batches.push([...orderIds]);
				return new Map(
					orderIds.map((id) => [id, { status: "canceled" as const }]),
				);
			},
			onMarkCanceled: async (params) => {
				if (failLedger && params.confirmed_cancel?.order_id === "ord-1") {
					throw ledgerError;
				}
			},
		});

		await h.session.idle();
		h.tick(5_000);
		h.session.wake({ reason: "timer", observedAtMs: h.now() });
		await h.session.idle();

		expect(batches).toEqual([["ord-1", "ord-2"]]);
		const line1 = cancelTiming(h.lines).find(
			(line) => line.order_id === "ord-1",
		);
		expect(line1).toMatchObject({
			confirmed: true,
			still_owned: false,
			settled: false,
			batch_size: 2,
		});
		failLedger = false;
	});

	it("falls back to single cancelOrder when venue.cancelOrders is absent", async () => {
		let step = 0;
		const h = harness({
			executionMode: "paper",
			decide: () => {
				step += 1;
				if (step === 1) {
					return decision({
						signature: "p1",
						orders: [quote(A, 0.47), quote(B, 0.52)],
					});
				}
				return decision({
					signature: "p2",
					cancellations: [
						{ orderId: "ord-1", tokenId: A, reason: "price" },
						{ orderId: "ord-2", tokenId: B, reason: "price" },
					],
				});
			},
		});

		await h.session.idle();
		h.log.length = 0;
		h.session.wake({ reason: "book_change", observedAtMs: h.now() });
		await h.session.idle();

		expect(h.log).toContain("cancel:ord-1");
		expect(h.log).toContain("cancel:ord-2");
		expect(h.log.filter((entry) => entry.startsWith("cancel_batch:"))).toEqual(
			[],
		);
		expect(cancelTiming(h.lines).every((line) => line.batch_size === 1)).toBe(
			true,
		);
	});
});

describe("post-only SELL execution (task.1791071408 Slice A)", () => {
	it("floors SELL size_usdc IEEE-754 safely without exceeding maxShares or dipping below minShares", () => {
		expect(flooredSellSizeUsdc(5, 0.57, 5)).toBe(2.85);
		expect(flooredSellSizeUsdc(10, 0.57, 10)).toBe(5.7);
		expect(flooredSellSizeUsdc(100, 0.57, 100)).toBe(57);
		expect(flooredSellSizeUsdc(1000, 0.57, 1000)).toBe(570);
		expect(flooredSellSizeUsdc(5, 0.14, 5)).toBe(0.7);
		expect(flooredSellSizeUsdc(5.123456, 0.37, 5.123456)).toBe(1.895678);
		expect(2.85 / 0.57).toBeLessThanOrEqual(5 + 1e-9);
		expect(2.85 / 0.57).toBeGreaterThanOrEqual(5 - 1e-6);
		expect(5.7 / 0.57).toBeLessThanOrEqual(10 + 1e-9);
		expect(5.7 / 0.57).toBeGreaterThanOrEqual(10 - 1e-6);
		expect(57 / 0.57).toBeLessThanOrEqual(100 + 1e-9);
		expect(57 / 0.57).toBeGreaterThanOrEqual(100 - 1e-6);
		expect(1.895678 / 0.37).toBeLessThanOrEqual(5.123456 + 1e-9);
		expect(flooredSellSizeUsdc(0.001, 0.0001, 0.001)).toBe(0);
		expect(flooredSellSizeUsdc(Number.NaN, 0.5, 5)).toBe(0);
		expect(flooredSellSizeUsdc(5, 0, 5)).toBe(0);
	});

	it("withSessionFills retires SELL fills chronologically FIFO, dedupes applied_sell_client_order_ids, and clamps >= 0", () => {
		const initialLots = [
			{ shares: 4, costUsdc: 1.6, atMs: 100, clientOrderId: "b1" },
			{ shares: 4, costUsdc: 2.4, atMs: 200, clientOrderId: "b2" },
		];
		const baseRow: MarketExposureRow = {
			target_id: TARGET,
			algorithm_id: "poly.market-maker.two-sided",
			token_id: A,
			executed_shares: 8,
			executed_usdc: 4,
			open_orders: 0,
			lots: initialLots,
			applied_sell_client_order_ids: ["s-already-applied"],
		};
		// Supplied out of order: SELL(t=1500) must retire b1(4) + 1 of b2 before BUY(t=2000) appends.
		const out = withSessionFills(
			[baseRow],
			[
				{
					clientOrderId: "b3",
					tokenId: A,
					shares: 3,
					costUsdc: 1.5,
					observedAtMs: 2_000,
					recordedAtMs: null,
				},
				{
					clientOrderId: "s-already-applied",
					tokenId: A,
					shares: 5,
					costUsdc: 3,
					observedAtMs: 1_200,
					recordedAtMs: null,
					side: "SELL",
				},
				{
					clientOrderId: "s-recorded",
					tokenId: A,
					shares: 2,
					costUsdc: 1.2,
					observedAtMs: 1_300,
					recordedAtMs: 900,
					side: "SELL",
				},
				{
					clientOrderId: "s-live",
					tokenId: A,
					shares: 5,
					costUsdc: 2.85,
					observedAtMs: 1_500,
					recordedAtMs: null,
					side: "SELL",
				},
			],
			TARGET,
			1_000,
		);
		expect(out[0]?.executed_shares).toBeCloseTo(6, 9);
		expect(out[0]?.executed_usdc).toBeCloseTo(3.3, 9);
		expect(out[0]?.lots).toHaveLength(2);
		expect(out[0]?.lots?.[0]).toMatchObject({
			shares: 3,
			costUsdc: expect.closeTo(1.8, 9),
			clientOrderId: "b2",
		});
		expect(out[0]?.lots?.[1]).toMatchObject({
			shares: 3,
			costUsdc: 1.5,
			clientOrderId: "",
		});
		// Input lots array must not be mutated.
		expect(initialLots).toHaveLength(2);

		// Oversell clamps cleanly to 0 shares / 0 usdc.
		const zeroed = withSessionFills(
			[baseRow],
			[
				{
					clientOrderId: "s-huge",
					tokenId: A,
					shares: 99,
					costUsdc: 50,
					observedAtMs: 1_500,
					recordedAtMs: null,
					side: "SELL",
				},
			],
			TARGET,
			1_000,
		);
		expect(zeroed[0]?.executed_shares).toBe(0);
		expect(zeroed[0]?.executed_usdc).toBe(0);
		expect(zeroed[0]?.lots).toEqual([]);

		// Missing lots uses proportional subtraction and preserves lots: undefined.
		const noLots = withSessionFills(
			[
				{
					target_id: TARGET,
					algorithm_id: null,
					token_id: A,
					executed_shares: 10,
					executed_usdc: 4,
					open_orders: 0,
				},
			],
			[
				{
					clientOrderId: "s-no-lots",
					tokenId: A,
					shares: 4,
					costUsdc: 2.4,
					observedAtMs: 1_500,
					recordedAtMs: null,
					side: "SELL",
				},
			],
			TARGET,
			1_000,
		);
		expect(noLots[0]?.executed_shares).toBeCloseTo(6, 9);
		expect(noLots[0]?.executed_usdc).toBeCloseTo(2.4, 9);
		expect(noLots[0]).not.toHaveProperty("lots");
		// ABSENT_IS_OLD: without trackSellRetirements, no retirement metadata is emitted.
		expect(out[0]).not.toHaveProperty("retired_sell_shares");
		expect(out[0]).not.toHaveProperty("retired_sell_cost_usdc");
		expect(out[0]).not.toHaveProperty("last_sell_at_ms");

		// trackSellRetirements: true emits exact FIFO BUY cost basis (never SELL proceeds),
		// works when provisional costUsdc is 0, and dedupes applied_sell_client_order_ids on 0-share rows.
		const tracked = withSessionFills(
			[baseRow],
			[
				{
					clientOrderId: "s-already-applied",
					tokenId: A,
					shares: 5,
					costUsdc: 3.5,
					observedAtMs: 1_200,
					recordedAtMs: null,
					side: "SELL",
				},
				{
					clientOrderId: "s-tp-proceeds",
					tokenId: A,
					shares: 5,
					costUsdc: 4.9, // SELL proceeds, NOT FIFO BUY cost basis (4*0.40 + 1*0.60 = 2.20)
					observedAtMs: 1_500,
					recordedAtMs: null,
					side: "SELL",
				},
			],
			TARGET,
			1_000,
			{ trackSellRetirements: true },
		);
		expect(tracked[0]?.retired_sell_shares).toBeCloseTo(5, 9);
		expect(tracked[0]?.retired_sell_cost_usdc).toBeCloseTo(2.2, 9);
		expect(tracked[0]?.last_sell_at_ms).toBe(1_500);

		const provisionalZeroCost = withSessionFills(
			[baseRow],
			[
				{
					clientOrderId: "s-provisional",
					tokenId: A,
					shares: 4,
					costUsdc: 0,
					observedAtMs: 1_600,
					recordedAtMs: null,
					side: "SELL",
				},
			],
			TARGET,
			1_000,
			{ trackSellRetirements: true },
		);
		expect(provisionalZeroCost[0]?.retired_sell_shares).toBeCloseTo(4, 9);
		expect(provisionalZeroCost[0]?.retired_sell_cost_usdc).toBeCloseTo(1.6, 9);
		expect(provisionalZeroCost[0]?.last_sell_at_ms).toBe(1_600);

		// Already-flattened ledger row dedupes applied_sell_client_order_ids BEFORE checking executed_shares > 0.
		const flatDeduped = withSessionFills(
			[
				{
					target_id: TARGET,
					algorithm_id: "poly.market-maker.two-sided",
					token_id: A,
					executed_shares: 0,
					executed_usdc: 0,
					open_orders: 0,
					applied_sell_client_order_ids: ["s-flat-done"],
					retired_sell_shares: 5,
					retired_sell_cost_usdc: 2.0,
					last_sell_at_ms: 1_400,
				},
			],
			[
				{
					clientOrderId: "s-flat-done",
					tokenId: A,
					shares: 5,
					costUsdc: 3.0,
					observedAtMs: 1_450,
					recordedAtMs: null,
					side: "SELL",
				},
			],
			TARGET,
			1_000,
			{ trackSellRetirements: true },
		);
		expect(flatDeduped[0]?.retired_sell_shares).toBeCloseTo(5, 9);
		expect(flatDeduped[0]?.retired_sell_cost_usdc).toBeCloseTo(2.0, 9);
		expect(flatDeduped[0]?.last_sell_at_ms).toBe(1_400);
	});

	it("placeCounted sends post-only GTC SELL with floored size_usdc, matching resting shares, and logs floored size on failure", async () => {
		const sellIntent: QuoteOrderIntent = {
			tokenId: A,
			level: 0,
			outcome: "Yes",
			limitPrice: 0.57,
			shares: 5,
			sizeUsdc: 2.849999,
			side: "SELL",
			positionBranch: "market_maker_unwind",
		};
		const buyIntent: QuoteOrderIntent = {
			...quote(A, 0.45),
			side: "BUY",
		};
		// Note: concurrent BUY+SELL on (A, level 0) verifies in-memory executor slot
		// semantics only; the PG partial unique index `poly_copy_trade_fills_one_open_per_market_token`
		// still omits `side` until Slice B suppresses BUY(heavyIdx) when emitting SELL(heavyIdx)
		// (or a future schema migration includes `side`).
		const h = harness({
			decide: () =>
				decision({ signature: "s-buy-sell", orders: [buyIntent, sellIntent] }),
		});
		await h.session.idle();

		expect(h.intents).toHaveLength(2);
		const placedBuy = h.intents[0];
		const placedSell = h.intents[1];
		expect(placedBuy?.side).toBe("BUY");
		expect(placedBuy?.attributes?.post_only).toBeUndefined();
		expect(placedSell?.side).toBe("SELL");
		expect(placedSell?.size_usdc).toBe(2.85);
		expect(placedSell?.attributes).toMatchObject({
			placement: "limit",
			orderType: "GTC",
			post_only: true,
			position_branch: "market_maker_unwind",
		});
		expect(placedSell?.attributes?.allow_taker).toBeUndefined();
		// ownedOrder shares match synchronize's size_usdc / limit_price derivation.
		const ownedSell = h.session.ownOrders().find((o) => o.side === "SELL");
		expect(ownedSell?.shares).toBe(Number((2.85 / 0.57).toFixed(8)));
		await h.session.stop();

		// place_failed logs the floored size_usdc, resting shares, and side.
		const failH = harness({
			placeFailureToken: A,
			placeFailureError: new Error("venue_reject"),
			decide: () =>
				decision({
					signature: "s-fail",
					orders: [{ ...sellIntent, shares: 5.000001 }],
				}),
		});
		await failH.session.idle();
		expect(
			failH.lines.find((line) => line.phase === "place_failed"),
		).toMatchObject({
			side: "SELL",
			shares: Number((2.85 / 0.57).toFixed(8)),
			size_usdc: 2.85,
		});
		await failH.session.stop();

		// Below-floor SELL skips insertQuotePending cleanly.
		const zeroH = harness({
			decide: () =>
				decision({
					signature: "s-zero",
					orders: [
						{ ...sellIntent, shares: 0.001, limitPrice: 0.0001, sizeUsdc: 0 },
					],
				}),
		});
		await zeroH.session.idle();
		expect(zeroH.pendingRows).toHaveLength(0);
		expect(
			zeroH.lines.find((line) => line.phase === "sell_unwind_below_floor"),
		).toBeDefined();
		await zeroH.session.stop();
	});

	it("preserves SELL side across rehydratePendingFills, synchronize adoption, and stopSession", async () => {
		const rehydrateH = harness({
			pendingMarkers: [
				{
					client_order_id: "coid-sell-m",
					order_id: "ord-sell-m",
					token_id: A,
					matched_shares: 5,
					limit_price: null,
					latest_at_ms: 999_500,
					first_at_ms: 999_400,
					created_at_ms: 999_300,
					side: "SELL",
				},
			],
			decide: () => decision({ signature: "s-rehydrate" }),
		});
		await rehydrateH.session.idle();
		expect(rehydrateH.inputs[0]?.ownFills).toMatchObject([
			{
				clientOrderId: "coid-sell-m",
				tokenId: A,
				shares: 5,
				costUsdc: 0, // SELL missing price defaults 0, never 1.
				side: "SELL",
			},
		]);
		await rehydrateH.session.stop();

		const sellRow: OpenOrderRow = {
			client_order_id: "coid-ord-sell-1",
			fill_id: "session-1:tok-a:0:1",
			order_id: "ord-sell-1",
			status: "open",
			billing_account_id: "billing-1",
			target_id: TARGET,
			market_id: MARKET,
			token_id: A,
			created_at: new Date(999_990),
			mode: "paper",
			limit_price: 0.57,
			quote_level: 0,
			size_usdc: 2.85,
			side: "SELL",
		};
		const buyRow: OpenOrderRow = {
			...sellRow,
			client_order_id: "coid-ord-buy-1",
			fill_id: "session-1:tok-a:0:2",
			order_id: "ord-buy-1",
			limit_price: 0.45,
			size_usdc: 2.25,
			side: "BUY",
		};
		const syncH = harness({
			adoptRestingOrders: new Set(["ord-sell-1", "ord-buy-1"]),
			openRows: [sellRow, buyRow],
			orderReads: {
				"ord-sell-1": {
					found: {
						order_id: "ord-sell-1",
						client_order_id: "coid-ord-sell-1",
						status: "open",
						filled_size_usdc: 0,
						total_shares: 0,
						submitted_at: new Date(999_990).toISOString(),
					},
				},
				"ord-buy-1": {
					found: {
						order_id: "ord-buy-1",
						client_order_id: "coid-ord-buy-1",
						status: "open",
						filled_size_usdc: 0,
						total_shares: 0,
						submitted_at: new Date(999_990).toISOString(),
					},
				},
			},
			decide: () => decision({ signature: "s-sync", orders: [] }),
		});
		await syncH.session.idle();
		// Both resting BUY and SELL on (A, level 0) adopt side-by-side in memory without
		// clobbering. (PG index `poly_copy_trade_fills_one_open_per_market_token` still omits
		// `side`; Slice B prevents concurrent same-token live placement until migrated.)
		expect(syncH.inputs[0]?.ownOrders).toHaveLength(2);
		expect(
			syncH.inputs[0]?.ownOrders.find((o) => o.orderId === "ord-sell-1"),
		).toMatchObject({
			side: "SELL",
			shares: Number((2.85 / 0.57).toFixed(8)),
		});
		expect(
			syncH.inputs[0]?.ownOrders.find((o) => o.orderId === "ord-buy-1"),
		).toMatchObject({
			shares: 5,
		});
		expect(
			syncH.inputs[0]?.ownOrders.find((o) => o.orderId === "ord-buy-1")?.side,
		).toBeUndefined();
		await syncH.session.stop();
	});

	it("stopSession carries side=SELL on provisional cancel fills", async () => {
		const sellRow: OpenOrderRow = {
			client_order_id: "coid-stop-sell",
			fill_id: "session-1:tok-a:0:1",
			order_id: "ord-stop-sell",
			status: "open",
			billing_account_id: "billing-1",
			target_id: TARGET,
			market_id: MARKET,
			token_id: A,
			created_at: new Date(999_990),
			mode: "live",
			limit_price: 0.57,
			quote_level: 0,
			size_usdc: 2.85,
			side: "SELL",
		};
		let reads = 0;
		const stopH = harness({
			executionMode: "live",
			adoptRestingOrders: new Set(["ord-stop-sell"]),
			openRows: [sellRow],
			cancelOutcomes: {
				"ord-stop-sell": {
					status: "not_canceled",
					reason: "order already matched",
				},
			},
			getOrder: async (orderId) => {
				reads += 1;
				if (reads === 1) {
					return {
						found: {
							order_id: orderId,
							client_order_id: "coid-stop-sell",
							status: "open",
							filled_size_usdc: 0,
							total_shares: 0,
							submitted_at: new Date(999_990).toISOString(),
						},
					};
				}
				throw Object.assign(new Error("clob matched trade pending"), {
					name: "FillAccountingPendingError",
					code: "fill_accounting_pending",
					orderId,
					matchedShares: 3,
				});
			},
			decide: () => decision({ signature: "s-stop" }),
		});
		await stopH.session.idle();
		await stopH.session.stop();
		expect(stopH.log).toContain("cancel:ord-stop-sell");
		expect(stopH.lines.find((line) => line.phase === "own_fill")).toMatchObject(
			{
				side: "SELL",
				order_id: "ord-stop-sell",
				filled_shares: 3,
				filled_usdc: 3 * 0.57,
			},
		);
		expect(stopH.markCanceledCalls[0]).toMatchObject({
			client_order_id: "coid-stop-sell",
			cancel_pending_fill_accounting: true,
			pending_fill: { matched_shares: 3, limit_price: 0.57 },
		});
	});

	it("noteProvisionalFill defaults missing SELL price to 0 (never 1) and feeds costUsdc=0 into ownFills", async () => {
		const provH = harness({
			executionMode: "live",
			openRows: [
				{
					client_order_id: "coid-prov-sell",
					fill_id: "session-1:tok-a:0:1",
					order_id: "ord-prov-sell",
					status: "open",
					billing_account_id: "billing-1",
					target_id: TARGET,
					market_id: MARKET,
					token_id: A,
					created_at: new Date(999_990),
					mode: "live",
					limit_price: null,
					quote_level: 0,
					size_usdc: 2,
					side: "SELL",
				},
			],
			cancelOutcomes: {
				"ord-prov-sell": {
					status: "not_canceled",
					reason: "order already matched",
				},
			},
			getOrder: async (orderId) => {
				throw Object.assign(new Error("clob matched trade pending"), {
					name: "FillAccountingPendingError",
					code: "fill_accounting_pending",
					orderId,
					matchedShares: 4,
					limitPrice: Number.NaN,
				});
			},
			decide: () => decision({ signature: "s-prov-cancel", orders: [] }),
		});
		await provH.session.idle();
		expect(provH.lines.find((line) => line.phase === "own_fill")).toMatchObject(
			{
				side: "SELL",
				order_id: "ord-prov-sell",
				filled_shares: 4,
				filled_usdc: 0,
			},
		);
		expect(provH.inputs[0]?.ownFills).toMatchObject([
			{
				clientOrderId: "coid-prov-sell",
				tokenId: A,
				shares: 4,
				costUsdc: 0,
				side: "SELL",
			},
		]);
		expect(provH.markCanceledCalls[0]).toMatchObject({
			client_order_id: "coid-prov-sell",
			cancel_pending_fill_accounting: true,
			pending_fill: { matched_shares: 4, limit_price: null },
		});
		await provH.session.stop();
	});
});
