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
import { ClobRejectionError } from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it } from "vitest";
import { finalCancellationObservation } from "@/features/trading/ledger-lifecycle";

import type {
	MarketExposureRow,
	OpenOrderRow,
	OrderLedger,
	TenantOrderLedger,
} from "@/features/trading/order-ledger.types";
import {
	type QuoteDecision,
	type QuoteDecisionInput,
	type QuoteOrderIntent,
	startQuoteSession,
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
	decide: (input: QuoteDecisionInput) => QuoteDecision;
	openRows?: OpenOrderRow[];
	failCancel?: Set<string>;
	/** Venue cancel answer per order id; default `canceled`. */
	cancelOutcomes?: Record<string, CancelOrderOutcome>;
	/** Authenticated order read; default is a proved zero cancellation. */
	orderReads?: Record<string, GetOrderResult>;
	/** markOrderId rejects this many times before it succeeds. */
	markOrderIdFailures?: number;
	terminalError?: boolean;
	readError?: boolean;
	placeError?: Error;
	terminalGate?: Promise<void>;
	terminalStarted?: () => void;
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
	};
}) {
	const delays = {
		insert: 0,
		venue: 40,
		mark: 0,
		decision: 0,
		decide: 0,
		...options.delays,
	};
	const log: string[] = [];
	const lines: Record<string, unknown>[] = [];
	let clock = 1_000_000;
	let placed = 0;
	const intents: OrderIntent[] = [];
	const markFailures = { left: options.markOrderIdFailures ?? 0 };
	const openRows = [...(options.openRows ?? [])];
	const receipts: OrderReceipt[] = [];
	const errors: Parameters<OrderLedger["markError"]>[0][] = [];
	const placedRows = new Map<string, OpenOrderRow>();
	const tenant = {
		insertPending: async (input: { intent: OrderIntent }) => {
			placedRows.set(input.intent.client_order_id, {
				client_order_id: input.intent.client_order_id,
				order_id: null,
				status: "pending",
				billing_account_id: "billing-1",
				target_id: TARGET,
				market_id: MARKET,
				token_id: String(input.intent.attributes?.token_id),
				created_at: new Date(clock),
				mode: "live",
				limit_price: input.intent.limit_price,
			});
			clock += delays.insert;
			options.hooks?.insert?.();
			log.push(
				`insert:${input.intent.attributes?.token_id}@${input.intent.limit_price}`,
			);
			return "live" as const;
		},
		findOpenForMarket: async (args: { token_id: string }) =>
			[...openRows, ...placedRows.values()].filter(
				(row) => row.token_id === args.token_id,
			),
		recordDecision: async (input: {
			reason: string | null;
			outcome: string;
		}) => {
			clock += delays.decision;
			options.hooks?.decision?.();
			log.push(`decision:${input.reason}:${input.outcome}`);
		},
		marketExposure: async () => [],
	} as unknown as TenantOrderLedger;
	const ledger = {
		forTenant: () => tenant,
		markOrderId: async (params: {
			receipt: OrderReceipt;
			observation?: "venue_get_order";
		}) => {
			if (params.observation) {
				options.terminalStarted?.();
				await options.terminalGate;
				if (options.terminalError) throw new Error("terminal write failed");
				if (
					params.receipt.status === "canceled" &&
					!finalCancellationObservation(
						{ mode: "live", order_id: params.receipt.order_id },
						params.receipt,
						new Date(clock).toISOString(),
					)
				)
					throw new Error("unproved cancel");
			}
			clock += delays.mark;
			if ((markFailures.left ?? 0) > 0) {
				markFailures.left -= 1;
				log.push(`ack_failed:${params.receipt.order_id}`);
				throw new Error("statement timeout");
			}
			if (params.observation) {
				receipts.push(params.receipt);
				if (
					params.receipt.status === "filled" ||
					params.receipt.status === "canceled"
				)
					placedRows.delete(params.receipt.client_order_id);
			} else {
				const row = placedRows.get(params.receipt.client_order_id);
				if (row)
					placedRows.set(params.receipt.client_order_id, {
						...row,
						order_id: params.receipt.order_id,
						status: "open",
					});
			}
			log.push(`ack:${params.receipt.order_id}`);
		},
		markError: async (params: Parameters<OrderLedger["markError"]>[0]) => {
			errors.push(params);
			log.push(`error:${params.error}`);
		},
		updateStatus: async (params: {
			status: string;
			total_shares?: number;
			reason?: string;
		}) => {
			log.push(
				`updated:${params.status}:${params.total_shares ?? 0}:${params.reason}`,
			);
		},
		markCanceled: async (params: {
			client_order_id: string;
			reason: string;
		}) => {
			log.push(`marked_canceled:${params.reason}`);
			const index = openRows.findIndex(
				(row) => row.client_order_id === params.client_order_id,
			);
			if (index >= 0) openRows.splice(index, 1);
		},
	} as unknown as OrderLedger;
	const venue = {
		placeOrder: async (intent: OrderIntent): Promise<OrderReceipt> => {
			if (options.placeError) throw options.placeError;
			placed += 1;
			clock += delays.venue;
			intents.push(intent);
			log.push(`place:${intent.attributes?.token_id}@${intent.limit_price}`);
			return {
				order_id: `ord-${placed}`,
				client_order_id: intent.client_order_id,
				status: "open",
				filled_size_usdc: 0,
				submitted_at: new Date(clock).toISOString(),
			} as OrderReceipt;
		},
		cancelOrder: async (orderId: string): Promise<CancelOrderOutcome> => {
			options.hooks?.cancel?.();
			if (options.failCancel?.has(orderId)) {
				log.push(`cancel_failed:${orderId}`);
				throw new Error("venue down");
			}
			log.push(`cancel:${orderId}`);
			return options.cancelOutcomes?.[orderId] ?? { status: "canceled" };
		},
		getOrder: async (orderId: string): Promise<GetOrderResult> => {
			log.push(`get_order:${orderId}`);
			if (options.readError) throw new Error("read failed");
			const read = options.orderReads?.[orderId] ?? {
				found: {
					order_id: orderId,
					client_order_id: "coid",
					status: "canceled",
					filled_size_usdc: 0,
					attributes: { sizeMatched: 0 },
					submitted_at: new Date(clock).toISOString(),
				},
			};
			if ("found" in read) {
				const client = intents.find(
					(_intent, index) => `ord-${index + 1}` === orderId,
				)?.client_order_id;
				return {
					found: {
						...read.found,
						client_order_id: client ?? read.found.client_order_id,
					},
				};
			}
			return read;
		},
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
	const session = startQuoteSession({
		sessionId: "session-1",
		tenant: { billing_account_id: "billing-1", created_by_user_id: "user-1" },
		targetId: TARGET,
		marketId: MARKET,
		conditionId: "0xc0ffee",
		tokenIds: [A, B],
		ledger,
		venue,
		decide: async (input) => {
			clock += delays.decide;
			options.hooks?.decide?.();
			inputs.push(input);
			return options.decide(input);
		},
		now: () => clock,
		logger,
		setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
		clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
	});
	return {
		session,
		log,
		lines,
		inputs,
		intents,
		openRows,
		receipts,
		errors,
		tick(ms: number) {
			clock += ms;
		},
		now: () => clock,
	};
}

describe("quote session", () => {
	describe("durable terminal cancellation compatibility", () => {
		const replace = (input: QuoteDecisionInput) =>
			decision({
				signature: input.trigger.reason,
				orders: [
					quote(A, input.trigger.reason === "session_start" ? 0.47 : 0.48),
				],
				cancellations: input.ownOrders.map((o) => ({
					orderId: o.orderId,
					tokenId: o.tokenId,
					reason: "replaced",
				})),
			});
		it.each([
			"unconfirmed",
			"not_found",
			"read_error",
			"write_error",
			"unknown_cancel",
			"wrong_order",
			"error_status",
		])("keeps %s owned without a replacement POST", async (kind) => {
			const h = harness({
				decide: replace,
				terminalError: kind === "write_error",
				readError: kind === "read_error",
				cancelOutcomes: { "ord-1": { status: "unconfirmed" } },
				orderReads: {
					"ord-1":
						kind === "not_found"
							? { status: "not_found" }
							: {
									found: {
										order_id: kind === "wrong_order" ? "other" : "ord-1",
										client_order_id: "coid",
										status:
											kind === "unconfirmed"
												? "open"
												: kind === "error_status"
													? "error"
													: "canceled",
										filled_size_usdc: 0,
										attributes:
											kind === "unknown_cancel" ? {} : { sizeMatched: 0 },
										submitted_at: new Date(0).toISOString(),
									},
								},
				},
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.session.ownOrders().map((o) => o.orderId)).toEqual(["ord-1"]);
			expect(h.intents.map((i) => i.limit_price)).toEqual([0.47]);
			expect(h.receipts).toEqual([]);
			h.session.wake({ reason: "retry", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.session.ownOrders().map((o) => o.orderId)).toEqual(["ord-1"]);
			expect(h.intents).toHaveLength(1);
		});

		it("retries terminal persistence successfully on a later wake", async () => {
			const options = { decide: replace, terminalError: true };
			const h = harness(options);
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.session.ownOrders().map((o) => o.orderId)).toEqual(["ord-1"]);
			expect(h.intents).toHaveLength(1);
			options.terminalError = false;
			h.session.wake({ reason: "retry", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.intents.map((i) => i.limit_price)).toEqual([0.47, 0.48]);
			expect(h.receipts).toHaveLength(1);
		});
		it.each([false, true])(
			"keeps positive fills immediate when terminal persistence fails (%s)",
			async (terminal) => {
				const h = harness({
					decide: replace,
					terminalError: true,
					orderReads: {
						"ord-1": {
							found: {
								order_id: "ord-1",
								client_order_id: "coid",
								status: terminal ? "canceled" : "partial",
								filled_size_usdc: 0.94,
								fill_price: 0.47,
								total_shares: 2,
								attributes: { realizedFillSource: "clob_associated_trades" },
								submitted_at: new Date(0).toISOString(),
							},
						},
					},
				});
				await h.session.idle();
				h.session.wake({ reason: "book_change", observedAtMs: h.now() });
				await h.session.idle();
				h.session.wake({ reason: "retry", observedAtMs: h.now() });
				await h.session.idle();
				expect(h.inputs.at(-1)?.ownFills).toMatchObject([
					{ shares: 2, costUsdc: 0.94, recordedAtMs: null },
				]);
				expect(h.session.ownOrders().map((o) => o.orderId)).toEqual(["ord-1"]);
				expect(h.intents).toHaveLength(1);
				expect(h.receipts).toEqual([]);
			},
		);
		it("releases a proved zero cancellation and permits replacement", async () => {
			const h = harness({ decide: replace });
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.intents.map((i) => i.limit_price)).toEqual([0.47, 0.48]);
			expect(h.receipts).toMatchObject([
				{
					status: "canceled",
					filled_size_usdc: 0,
					attributes: { sizeMatched: 0 },
				},
			]);
		});
		it("keeps ownership while terminal persistence is pending", async () => {
			let finish: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				finish = resolve;
			});
			let started: () => void = () => {};
			const pending = new Promise<void>((resolve) => {
				started = resolve;
			});
			const h = harness({
				decide: replace,
				terminalGate: gate,
				terminalStarted: started,
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await Promise.race([pending, h.session.idle()]);
			expect(h.session.ownOrders().map((o) => o.orderId)).toEqual(["ord-1"]);
			expect(h.intents).toHaveLength(1);
			finish();
			await h.session.idle();
			expect(h.intents).toHaveLength(2);
		});
		it("preserves a partial canceled fill in inventory and its exact durable receipt", async () => {
			const receipt: OrderReceipt = {
				order_id: "ord-1",
				client_order_id: "coid",
				status: "canceled",
				filled_size_usdc: 0.94,
				fill_price: 0.47,
				total_shares: 2,
				attributes: { realizedFillSource: "clob_associated_trades" },
				submitted_at: new Date(0).toISOString(),
			};
			const h = harness({
				decide: (input) =>
					input.ownFills?.length
						? decision({ signature: "inventory", orders: [] })
						: replace(input),
				orderReads: { "ord-1": { found: receipt } },
			});
			await h.session.idle();
			h.session.wake({ reason: "book_change", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.inputs.at(-1)?.ownFills).toMatchObject([
				{ shares: 2, costUsdc: 0.94 },
			]);
			expect(h.receipts).toMatchObject([
				{ ...receipt, client_order_id: h.intents[0]?.client_order_id },
			]);
			expect(h.session.ownOrders()).toEqual([]);
			expect(h.intents).toHaveLength(1);
		});
	});

	it("cancels before it replaces, and records the changed decision first", async () => {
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
			"decision:quoted:placed",
			"cancel:ord-1",
			"get_order:ord-1",
			"ack:ord-1",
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
		// Both inserts are issued before either venue call returns.
		expect(h.log.slice(1, 3)).toEqual(["insert:1001@0.47", "insert:1002@0.52"]);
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
							attributes: { realizedFillSource: "clob_associated_trades" },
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
				"decision:quoted:placed",
				"cancel:ord-1",
				"get_order:ord-1",
				"ack:ord-1",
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

		it("retains ownership after cancelling when terminal persistence still fails", async () => {
			const h = harness({
				decide: () => decision({ signature: "s1", orders: [quote(A, 0.47)] }),
				markOrderIdFailures: 2,
			});
			await h.session.idle();
			expect(h.log).toContain("cancel:ord-1");
			expect(h.session.ownOrders().map((row) => row.orderId)).toEqual([
				"ord-1",
			]);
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
				expect(h.log.filter((line) => line.startsWith("insert:"))).toEqual([]);
				// Stopped in decide: no decision row. Stopped in the decision write:
				// only that in-flight row, and nothing after it.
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
		expect(h.log.slice(0, 5)).toEqual([
			"cancel:ord-old",
			"get_order:ord-old",
			"ack:ord-old",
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
});

describe("quote refusal evidence", () => {
	it.each([
		[
			"venue rejection",
			new ClobRejectionError("post-only refused", {
				error_code: "taker_refused",
				response_keys: ["error"],
			}),
			"venue_explicit_rejection",
		],
		[
			"authorization denial",
			Object.assign(new Error("denied"), {
				name: "PolyTradeExecutorError",
				code: "not_authorized",
			}),
			"executor_authorize_denied",
		],
		[
			"pre-dispatch stop",
			new ClobRejectionError("stopped", {
				error_code: "dispatch_aborted",
				response_keys: [],
			}),
			"pre_dispatch_retirement",
		],
		[
			"below minimum before dispatch",
			Object.assign(new Error("below minimum"), { code: "BELOW_MARKET_MIN" }),
			"pre_dispatch_retirement",
		],
		[
			"cross-bundle rejection",
			Object.assign(new Error("explicit rejection"), {
				name: "ClobRejectionError",
				details: { error_code: "taker_refused", response_keys: ["error"] },
			}),
			"venue_explicit_rejection",
		],
		[
			"classified transport error",
			Object.assign(new Error("timeout"), {
				details: { error_code: "http_error", response_keys: [] },
			}),
			undefined,
		],
		[
			"structured executor denial",
			Object.assign(new Error("denied"), {
				details: { error_class: "PolyTradeExecutorError", error_code: "authorize_denied", reason: "scope_missing" },
			}),
			"executor_authorize_denied",
		],
		["transport timeout", new Error("transport timeout"), undefined],
		["generic rejection text", new Error("CLOB rejected order"), undefined],
	] as const)(
		"persists only typed no-order evidence: %s",
		async (_label, error, source) => {
			const h = harness({
				placeError: error,
				decide: () =>
					decision({ signature: "refusal", orders: [quote(A, 0.47)] }),
			});
			h.session.wake({ reason: "book", observedAtMs: h.now() });
			await h.session.idle();
			expect(h.errors).toHaveLength(1);
			expect(h.errors[0]?.non_execution_proof?.source).toBe(source);
			if (source)
				expect(
					Date.parse(h.errors[0]?.non_execution_proof?.observed_at ?? ""),
				).toBe(h.now());
			await h.session.stop();
		},
	);
});
