// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/features/copy-trade/late-settle-runtime`
 * Purpose: The late-settle trading tick against in-memory ports
 *   (task.1791071063): ledger-first post-only placement, duplicate-tick
 *   idempotency, no-assignment no-op, book-only refusal and cancel on close.
 * Side-effects: none
 * Links: task.1791071063, story.5038
 * @internal
 */

import type {
	GetOrderResult,
	OrderIntent,
	OrderReceipt,
} from "@cogni/poly-market-provider";
import type {
	ClobBookTop,
	SportsMoneylineCandidate,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	mapOpenOrderToReceipt,
	mapOrderResponseToReceipt,
	PolymarketClobAdapter,
	PolymarketSportsResultsClient,
	translateSportsFinals,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { buildHmacSignature } from "@polymarket/client";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
	LATE_SETTLE_LANE_ASSIGNMENTS,
	resolveLateSettleLane,
	startLateSettleJob,
} from "@/bootstrap/jobs/late-settle.job";
import { runReconcileOnce } from "@/bootstrap/jobs/order-reconciler.job";
import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/copy-trade/algorithm-registry";
import { joinLateSettleInput } from "@/features/copy-trade/late-settle/input-split";
import {
	cancelAllLateSettleBids,
	createLateSettleMemory,
	type LateSettleLedgerPort,
	type LateSettleTriggerClient,
	reconcileAmbiguousPlacements,
	rowCommittedUsdc,
	runLateSettleTick,
	summarizeLateSettleRows,
} from "@/features/copy-trade/late-settle/runtime";
import {
	createLateSettleStopReader,
	lateSettleStopExistsStatement,
} from "@/features/copy-trade/late-settle/stop-store";
import {
	createLateSettleTailHistoryReader,
	lateSettleTailHistoryStatement,
	summarizeLateSettleTailFacts,
	TAIL_WINDOW_MS,
} from "@/features/copy-trade/late-settle/tail-history";
import {
	finalCancellationObservation,
	isLedgerRestingOrder,
	type LedgerRow,
	ledgerCountedIntentUsdc,
} from "@/features/trading";
import { createOrderLedger } from "@/features/trading/order-ledger";
import { lateSettleTargetId } from "@/shared/util/poly-target-id";
import { PolymarketSportsResultsClient as SourceSportsResultsClient } from "../../../../../packages/poly-market-provider/src/adapters/polymarket/polymarket.sports-results";

const TEST_ADMISSION = {
	settlementCost: {
		fixedUsdc: 0,
		perShareUsdc: 0,
		provenance: "test-only cost estimate",
	},
	cashReturnForecast: {
		hours: 2,
		basis: "reservation_to_confirmed_cash_return" as const,
		provenance: "test-only cash-return forecast",
	},
	pricingLossProvenance: "test-only payout shortfall assumption",
	verifierProfile: {
		id: "gamma-sports-moneyline" as const,
		ruleRevision: "score-final-v1" as const,
	},
};

const NOW = 1_800_000_000_000;
const ACCOUNT = "acct-1";

function logger() {
	const lines: Record<string, unknown>[] = [];
	const l = {
		lines,
		info: (o: Record<string, unknown>) => lines.push(o),
		warn: (o: Record<string, unknown>) => lines.push(o),
		error: (o: Record<string, unknown>) => lines.push(o),
		debug: () => {},
		child: () => l,
	};
	return l;
}

function candidate(
	overrides: Partial<SportsMoneylineCandidate> = {},
): SportsMoneylineCandidate {
	return {
		eventSlug: "nba-a-b",
		conditionId: "0xcond",
		question: "A vs B",
		protocolVersion: "v2",
		winningTokenId: "111",
		losingTokenId: "222",
		tickSize: 0.001,
		minOrderShares: 5,
		makerFeePerShare: 0,
		umaResolutionStatus: null,
		refusal: null,
		fact: {
			sourceId: "polymarket-gamma-sports-events",
			sourceUri: "https://gamma-api.polymarket.com/events/slug/nba-a-b",
			eventId: "ev1",
			gameId: "g1",
			sport: "nba",
			winnerTokenId: "111",
			winnerName: "A",
			score: "100-90",
			period: "FT",
			status: "final",
			pendingReview: false,
			publishedAtMs: NOW - 8_000,
			observedAtMs: NOW,
		},
		...overrides,
	} as SportsMoneylineCandidate;
}

function client(
	observed: () => SportsMoneylineCandidate[],
	ask: number | null = null,
) {
	const calls = { events: 0, books: 0 };
	const c: LateSettleTriggerClient = {
		async listMoneylineEvents() {
			return {
				events: [
					{ eventId: "ev1", eventSlug: "nba-a-b", ended: true, live: false },
				],
				marketsReturned: 1,
				pageSaturated: false,
			};
		},
		async readSportsEvents() {
			calls.events += 1;
			return observed();
		},
		async getBookTop(tokenId: string): Promise<ClobBookTop> {
			calls.books += 1;
			return {
				tokenId,
				bestAsk: ask,
				bestAskShares: ask === null ? null : 100,
				bestBid: 0.999,
				bestBidShares: 5000,
				tickSize: 0.001,
				minOrderShares: 5,
				observedAtMs: NOW,
			};
		},
	};
	return { c, calls };
}

function memoryLedger() {
	const rows: LedgerRow[] = [];
	const ledger: LateSettleLedgerPort & { rows: LedgerRow[] } = {
		rows,
		async listRows(targetId) {
			return rows.filter(
				(r) => targetId === undefined || r.target_id === targetId,
			);
		},
		async claimPending(input) {
			if (
				rows.some(
					(r) => r.target_id === input.target_id && r.fill_id === input.fill_id,
				)
			) {
				return { inserted: false, mode: "live" };
			}
			rows.push({
				target_id: input.target_id,
				fill_id: input.fill_id,
				observed_at: input.observed_at,
				client_order_id: input.intent.client_order_id,
				order_id: null,
				status: "pending",
				position_lifecycle: null,
				attributes: {
					size_usdc: input.intent.size_usdc,
					limit_price: input.intent.limit_price,
					token_id: input.intent.attributes?.token_id,
				},
				synced_at: null,
				created_at: new Date(NOW),
				updated_at: new Date(NOW),
				billing_account_id: ACCOUNT,
				mode: "live",
			});
			return { inserted: true, mode: "live" };
		},
		async markOrderId(params) {
			const r = rows.find((x) => x.client_order_id === params.client_order_id);
			if (r) await writeProductionReceipt(r, params);
		},
		async markError({ client_order_id, non_execution_proof }) {
			const r = rows.find((x) => x.client_order_id === client_order_id);
			if (r) {
				r.status = "error";
				r.attributes = {
					...r.attributes,
					...(non_execution_proof ? { non_execution_proof } : {}),
				};
			}
		},
		async markCanceled({ client_order_id }) {
			const r = rows.find((x) => x.client_order_id === client_order_id);
			if (r) r.status = "canceled";
		},
		async recordDecision() {},
	};
	return ledger;
}

/** Runs the production receipt writer. This captures its UPDATE values, not SQL
 * execution: the JSON parameter is exactly what Postgres would merge. */
function productionLedger(row: LedgerRow) {
	const current = () => ({
		mode: row.mode,
		orderId: row.order_id,
		status: row.status,
		price: null,
		shares: row.executed_shares?.toString() ?? null,
		feesUsdc: null,
		attributes: row.attributes,
	});
	const db = {
		transaction: async (run: (tx: unknown) => Promise<void>) => run(db),
		execute: async () => [],
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => [current()] }) }),
		}),
		update: () => ({
			set: (patch: Record<string, unknown>) => ({
				where: async () => {
					if (patch.orderId !== undefined)
						row.order_id = patch.orderId as string;
					row.status = patch.status as LedgerRow["status"];
					if (patch.shares !== undefined)
						Object.assign(row, { executed_shares: Number(patch.shares) });
					if (patch.attributes) {
						const query = new PgDialect().sqlToQuery(patch.attributes as SQL);
						const json = query.params.find(
							(v) => typeof v === "string" && v.startsWith("{"),
						);
						if (typeof json !== "string")
							throw new Error("missing production attributes patch");
						row.attributes = { ...row.attributes, ...JSON.parse(json) };
					}
				},
			}),
		}),
	};
	const ledger = createOrderLedger({
		db: db as unknown as Parameters<typeof createOrderLedger>[0]["db"],
		logger: logger() as unknown as Parameters<
			typeof createOrderLedger
		>[0]["logger"],
		resolveExecutionMode: async () => row.mode,
	});
	return ledger;
}

async function writeProductionReceipt(
	row: LedgerRow,
	params: Parameters<ReturnType<typeof createOrderLedger>["markOrderId"]>[0],
) {
	await productionLedger(row).markOrderId(params);
}

function venue() {
	const placed: OrderIntent[] = [];
	const cancelled: string[] = [];
	const openOrders: {
		orderId: string;
		tokenId: string | null;
		side: "BUY" | "SELL" | null;
		price: number | null;
	}[] = [];
	return {
		placed,
		cancelled,
		openOrders,
		port: {
			async placeBuy(intent: OrderIntent): Promise<OrderReceipt> {
				placed.push(intent);
				return {
					order_id: `order-${placed.length}`,
					client_order_id: intent.client_order_id,
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date(NOW).toISOString(),
				};
			},
			async cancelOrder(orderId: string) {
				cancelled.push(orderId);
			},
			async listOpenOrders() {
				return openOrders;
			},
			async getOrder(orderId: string): Promise<GetOrderResult> {
				return {
					found: {
						order_id: orderId,
						client_order_id: "x",
						status: "canceled" as const,
						filled_size_usdc: 0,
						attributes: { sizeMatched: "0" },
						submitted_at: new Date(NOW).toISOString(),
					},
				};
			},
		},
	};
}

const assignment = {
	assignmentId: "late-settle:test:acct-1:v0",
	billingAccountId: ACCOUNT,
	createdByUserId: "user-1",
	config: { ...resolveLateSettleLaneConfig(), diagnosticCanary: true },
};

function resolveLateSettleLaneConfig() {
	const r = resolveLateSettleLane("test", {
		test: {
			billingAccountId: ACCOUNT,
			config: {
				...TEST_ADMISSION,
				allocatedCashUsdc: 100,
				perMarketFraction: 0.1,
				levels: [0.99, 0.995],
				tailStopRate: 0.005,
			},
		},
	});
	if (!r.ok) throw new Error("test assignment missing");
	return r.config;
}

function deps(
	c: LateSettleTriggerClient,
	ledger: LateSettleLedgerPort,
	v: ReturnType<typeof venue>,
	memory = createLateSettleMemory(),
) {
	const decisions: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] = [];
	const write = ledger.recordDecision.bind(ledger);
	ledger.recordDecision = async (input) => {
		await write(input);
		decisions.push(input);
	};
	return {
		// An explicitly complete authoritative execution/outcome cohort supplied by
		// the test port, independent of lifecycle labels on the execution fixtures.
		readTailHistory: async (_now: number) =>
			summarizeLateSettleTailFacts(
				[
					{
						conditionId: "historical-control",
						tokenId: "historical-token",
						payout: 1,
						resolvedAtMs: NOW - 1000,
						authoritative: true,
						protocol: "ctf",
					},
				],
				true,
				NOW,
			),
		readAssignmentStop: async (id: string) =>
			decisions.some(
				(d) => d.lineage?.assignment_id === id && d.reason === "tail_stop",
			),
		assignment,
		client: c,
		ledger,
		venueFor: async () => v.port,
		logger: logger() as never,
		implementationRevision: "a".repeat(40),
		now: () => NOW,
		memory,
	};
}

describe("late-settle lane assignment", () => {
	it("ships no automatic lane and accepts an explicit diagnostic assignment", () => {
		expect(Object.keys(LATE_SETTLE_LANE_ASSIGNMENTS)).toEqual([]);
		for (const lane of ["candidate-a", "preview", "production", undefined]) {
			expect(resolveLateSettleLane(lane)).toEqual({
				ok: false,
				reason: "lane_disabled",
			});
		}
		const lane = resolveLateSettleLane("test", {
			test: {
				assignmentId: "explicit-canary",
				billingAccountId: ACCOUNT,
				config: {
					diagnosticCanary: true,
					levels: [0.99],
					...TEST_ADMISSION,
					allocatedCashUsdc: 49.5,
					perMarketFraction: 0.1,
					tailStopRate: 0.005,
				},
			},
		});
		expect(lane.ok).toBe(true);
		if (!lane.ok) throw new Error("explicit lane disabled");
		expect(lane.assignmentId).toBe("explicit-canary");
		expect(lane.config).toMatchObject({
			diagnosticCanary: true,
			levels: [0.99],
			...TEST_ADMISSION,
			allocatedCashUsdc: 49.5,
			perMarketFraction: 0.1,
			tailStopRate: 0.005,
		});
	});
	it.each([true, false])(
		"explicit canary enters only with complete empty history: %s",
		async (complete) => {
			const resolved = resolveLateSettleLane("test", {
				test: {
					assignmentId: "explicit-canary",
					billingAccountId: ACCOUNT,
					config: {
						diagnosticCanary: true,
						levels: [0.99],
						...TEST_ADMISSION,
						allocatedCashUsdc: 49.5,
						perMarketFraction: 0.1,
						tailStopRate: 0.005,
					},
				},
			});
			if (!resolved.ok) throw new Error("explicit lane disabled");
			const { c } = client(() => [candidate()]);
			const ledger = memoryLedger();
			const v = venue();
			const d = deps(c, ledger, v);
			const result = await runLateSettleTick({
				...d,
				assignment: {
					...assignment,
					assignmentId: resolved.assignmentId,
					config: resolved.config,
				},
				readTailHistory: async () =>
					complete ? { entered: 0, toZero: 0 } : null,
			});
			expect(result.placed).toBe(complete ? 1 : 0);
			expect(v.placed).toHaveLength(complete ? 1 : 0);
		},
	);
});

describe("runLateSettleTick", () => {
	it("only places translated supported protocols and refuses disputes", async () => {
		const event = {
			id: "ev1",
			slug: "nba-a-b",
			gameId: "g1",
			ended: true,
			period: "FT",
			score: "100-90",
			finishedTimestamp: new Date(NOW - 8_000).toISOString(),
			sport: { sport: "nba" },
			teams: [{ name: "A" }, { name: "B" }],
			markets: [
				{
					conditionId: "0xcond",
					question: "A vs B",
					sportsMarketType: "moneyline",
					outcomes: '["A","B"]',
					clobTokenIds: '["111","222"]',
					acceptingOrders: true,
					closed: false,
					orderPriceMinTickSize: 0.001,
					orderMinSize: 5,
					feesEnabled: false,
				},
			] as const,
		};
		for (const [version, status, expected] of [
			["v1", "proposed", 2],
			["v1", undefined, 2],
			["v1", "resolved", 0],
			["v2", "resolved", 0],
			["v2", undefined, 2],
			[undefined, undefined, 0],
			["v3", undefined, 0],
			["v2", "disputed", 0],
		] as const) {
			const translated = translateSportsFinals(
				[
					{
						...event,
						markets: [
							{ ...event.markets[0], version, umaResolutionStatus: status },
						],
					},
				],
				NOW,
			);
			if (version === undefined || version === "v3") {
				expect(translated[0]).toMatchObject({
					refusal: "protocol_unsupported",
					fact: null,
				});
			} else {
				expect(translated[0]?.refusal).toBeNull();
			}
			const { c } = client(() => translated);
			const v = venue();
			const ledger = memoryLedger();
			const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] =
				[];
			ledger.recordDecision = async (input) => {
				records.push(input);
			};
			const result = await runLateSettleTick(deps(c, ledger, v));
			expect(result.placed, `${version} ${status}`).toBe(expected);
			if (status === "resolved") {
				expect(ledger.rows).toHaveLength(0);
				expect(records).toContainEqual(
					expect.objectContaining({
						reason: "uma_resolved",
						outcome: "skipped",
						receipt: null,
						intent: expect.objectContaining({
							condition_id: "0xcond",
							token_id: "111",
							observed_at_ms: NOW,
							source_candidate: translated[0],
						}),
					}),
				);
			}
			if (status === "disputed")
				expect(records).toContainEqual(
					expect.objectContaining({
						reason: "not_eligible",
						intent: expect.objectContaining({ detail: "final_not_cleared" }),
					}),
				);
		}
	});
	it("reports source schedule and unknowns while future games remain ineligible", async () => {
		const futureStart = new Date(NOW + 30 * 60_000).toISOString();
		const requests: string[] = [];
		const provider = new PolymarketSportsResultsClient({
			fetchImpl: async (input) => {
				const url = new URL(String(input));
				requests.push(url.toString());
				const future =
					url.searchParams.get("end_date_min") === new Date(NOW).toISOString();
				const event = future
					? {
							id: "next",
							slug: "nba-next",
							startTime: futureStart,
							endDate: futureStart,
							live: false,
							ended: false,
						}
					: {
							id: "live",
							slug: "nba-live",
							live: true,
							ended: false,
							period: "Q2",
						};
				return new Response(
					JSON.stringify([
						{
							conditionId: future ? "next-cond" : "live-cond",
							sportsMarketType: "moneyline",
							gameStartTime: future ? futureStart : null,
							endDate: future ? futureStart : null,
							clobTokenIds: JSON.stringify([
								future ? "next-token" : "live-token",
							]),
							events: [event],
						},
						...(!future
							? [
									{
										conditionId: "unknown-cond",
										sportsMarketType: "moneyline",
										events: [{ id: "unknown", slug: "nba-unknown" }],
									},
								]
							: []),
					]),
				);
			},
		});
		const v = venue();
		const lg = logger();
		const warmed: string[] = [];
		const memory = createLateSettleMemory();
		const d = {
			...deps(provider, memoryLedger(), v, memory),
			logger: lg as never,
			warmMarket: async (token: string) => {
				warmed.push(token);
			},
		};
		await runLateSettleTick(d);
		await runLateSettleTick(d);
		const line = lg.lines.find((l) => l.phase === "watchlist");
		expect(line).toMatchObject({
			coverage_filter: "market_end_date",
			future_page_saturated: false,
			watchlist_total: 3,
			watchlist: [
				{
					event_id: "live",
					reason: "live_awaiting_final",
					event_start_time: null,
					expected_finish: null,
				},
				{
					event_id: "unknown",
					reason: "unknown",
					live: null,
					ended: null,
					event_start_time: null,
				},
				{
					event_id: "next",
					reason: "pending_kickoff",
					event_start_time: futureStart,
					market_game_start_time: futureStart,
					venue_resolution: null,
					cash_return: null,
				},
			],
		});
		expect(
			requests.filter(
				(r) =>
					new URL(r).searchParams.get("end_date_min") ===
					new Date(NOW).toISOString(),
			),
		).toHaveLength(1);
		expect(warmed).toEqual(["live-token", "next-token"]);
		expect(v.placed).toHaveLength(0);
	});

	it("places two post-only bids ledger-first on a fresh final; a duplicate tick places nothing new", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		const memory = createLateSettleMemory();
		const first = await runLateSettleTick(deps(c, ledger, v, memory));
		expect(first.placed).toBe(2);
		expect(v.placed.map((i) => i.limit_price)).toEqual([0.99, 0.995]);
		for (const intent of v.placed) {
			expect(intent.attributes?.post_only).toBe(true);
			expect(intent.attributes?.placement).toBe("limit");
			expect(intent.attributes?.allow_taker).toBeUndefined();
			expect(intent.attributes?.algorithm_id).toBe("poly.late-settle");
		}
		expect(ledger.rows).toHaveLength(2);
		// Fresh process memory, same ledger: the PK and placed levels hold.
		const second = await runLateSettleTick(
			deps(c, ledger, v, createLateSettleMemory()),
		);
		expect(second.placed).toBe(0);
		expect(v.placed).toHaveLength(2);
		expect(ledger.rows).toHaveLength(2);
	});

	it("rechecks result and final age after asynchronous waits before dispatch", async () => {
		for (const expired of ["observation", "final", "neither"] as const) {
			let now = NOW;
			const fact = candidate().fact!;
			const observedAtMs = expired === "observation" ? NOW - 59_000 : NOW;
			const publishedAtMs = expired === "final" ? NOW - 299_000 : observedAtMs;
			const { c } = client(() => [
				candidate({ fact: { ...fact, observedAtMs, publishedAtMs } }),
			]);
			const ledger = memoryLedger();
			const v = venue();
			const d = {
				...deps(c, ledger, v),
				now: () => now,
				venueFor: async () => {
					now = NOW + 2_000;
					return v.port;
				},
			};
			await runLateSettleTick(d);
			if (expired === "neither") {
				expect(v.placed.length).toBeGreaterThan(0);
			} else {
				expect(v.placed).toHaveLength(0);
				expect(ledger.rows.length).toBeGreaterThan(0);
				expect(ledger.rows.every((row) => row.status === "error")).toBe(true);
			}
		}
	});

	it("logs read_to_post_ms, finish_to_read_ms, warm_final and best_bid_at_post on every placed line", async () => {
		const { c } = client(() => [candidate()]);
		const memory = createLateSettleMemory();
		memory.seenLiveEvents.add("ev1");
		const d = { ...deps(c, memoryLedger(), venue(), memory), logger: logger() };
		await runLateSettleTick(d as never);
		const placed = d.logger.lines.filter(
			(l) => l.event === "poly.late_settle.placed",
		);
		expect(placed).toHaveLength(2);
		for (const l of placed) {
			expect(l).toMatchObject({
				finish_to_read_ms: 8_000,
				read_to_post_ms: 0,
				warm_final: true,
				best_bid_at_post: 0.999,
			});
		}
		const cold = { ...deps(c, memoryLedger(), venue()), logger: logger() };
		await runLateSettleTick(cold as never);
		expect(
			cold.logger.lines.find((l) => l.event === "poly.late_settle.placed"),
		).toMatchObject({ warm_final: false });
	});

	it("cancels the venue order when the post-venue ledger write fails, and never re-places the slot", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		ledger.markOrderId = async () => {
			throw new Error("db down");
		};
		const v = venue();
		const memory = createLateSettleMemory();
		const first = await runLateSettleTick(deps(c, ledger, v, memory));
		expect(first.placed).toBe(0);
		expect(v.placed).toHaveLength(2);
		expect(v.cancelled).toEqual(["order-1", "order-2"]);
		expect(memory.orphans.size).toBe(2);
		// Pending rows keep both slots: a later tick places nothing new.
		expect(ledger.rows.every((r) => r.status === "pending")).toBe(true);
		await runLateSettleTick(deps(c, ledger, v));
		expect(v.placed).toHaveLength(2);
	});

	it("keeps an orphan whose first cancel failed and retries its cancel on the next tick", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const markOrderId = ledger.markOrderId;
		ledger.markOrderId = async () => {
			throw new Error("db down");
		};
		const v = venue();
		let failCancels = true;
		const cancelOrder = v.port.cancelOrder;
		v.port.cancelOrder = async (orderId: string) => {
			if (failCancels) throw new Error("venue down");
			await cancelOrder(orderId);
		};
		const memory = createLateSettleMemory();
		await runLateSettleTick(deps(c, ledger, v, memory));
		expect([...memory.orphans.keys()]).toEqual(["order-1", "order-2"]);
		expect(v.cancelled).toEqual([]);
		failCancels = false;
		ledger.markOrderId = markOrderId;
		await runLateSettleTick(deps(c, ledger, v, memory));
		expect(v.cancelled).toEqual(["order-1", "order-2"]);
		expect(memory.orphans.size).toBe(0);
		expect(v.placed).toHaveLength(2);
	});

	it("does not free cash when the venue answers not_found after a cancel", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		await runLateSettleTick(deps(c, ledger, v));
		v.port.getOrder = async () => ({ status: "not_found" as const });
		state = [candidate({ refusal: "market_closed", fact: null })];
		const r = await runLateSettleTick(deps(c, ledger, v));
		expect(r.cancelled).toBe(0);
		expect(ledger.rows.every((row) => row.status === "open")).toBe(true);
	});

	it("keeps cash reserved when a closed market order is missing without fill evidence", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		const memory = createLateSettleMemory();
		await runLateSettleTick(deps(c, ledger, v, memory));
		v.port.getOrder = async () => ({ status: "not_found" as const });
		state = [candidate({ refusal: "market_closed", fact: null })];
		const lg = logger();
		// First not_found: inside the 5-min grace, nothing is freed yet.
		const early = await runLateSettleTick({
			...deps(c, ledger, v, memory),
			fills: async () => ({ shares: 0, usdc: 0 }),
		});
		expect(early.cancelled).toBe(0);
		expect(ledger.rows.every((row) => row.status === "open")).toBe(true);
		const r = await runLateSettleTick({
			...deps(c, ledger, v, memory),
			now: () => NOW + 5 * 60 * 1000 + 1,
			logger: lg as never,
			fills: async () => ({ shares: 0, usdc: 0 }),
		});
		expect(r.cancelled).toBe(0);
		expect(ledger.rows.every((row) => row.status === "open")).toBe(true);
		const again = await runLateSettleTick({
			...deps(c, ledger, v, memory),
			now: () => NOW + 6 * 60 * 1000,
			fills: async () => ({ shares: 0, usdc: 0 }),
		});
		expect(again.cancelled).toBe(0);
	});

	it("retains the remainder of a partially observed missing order", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		const memory = createLateSettleMemory();
		await runLateSettleTick(deps(c, ledger, v, memory));
		v.port.getOrder = async () => ({ status: "not_found" as const });
		state = [candidate({ refusal: "market_closed", fact: null })];
		await runLateSettleTick({
			...deps(c, ledger, v, memory),
			fills: async ({ price }) => ({ shares: 1, usdc: price }),
		});
		expect(ledger.rows.every((row) => row.status === "open")).toBe(true);
	});

	it("keeps a closed market's order committed when the trade read hits its page cap", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		const memory = createLateSettleMemory();
		await runLateSettleTick(deps(c, ledger, v, memory));
		v.port.getOrder = async () => ({ status: "not_found" as const });
		state = [candidate({ refusal: "market_closed", fact: null })];
		for (const at of [NOW, NOW + 10 * 60 * 1000]) {
			const r = await runLateSettleTick({
				...deps(c, ledger, v, memory),
				now: () => at,
				fills: async () => ({ shares: 0, usdc: 0, capped: true }),
			});
			expect(r.cancelled).toBe(0);
		}
		expect(ledger.rows.every((row) => row.status === "open")).toBe(true);
	});

	it("ignores earlier/manual aggregate BUYs when this exact order is missing", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		await runLateSettleTick(deps(c, ledger, v));
		v.port.getOrder = async () => ({ status: "not_found" as const });
		state = [candidate({ refusal: "market_closed", fact: null })];
		await runLateSettleTick({
			...deps(c, ledger, v),
			fills: async ({ price }) => ({ shares: 5, usdc: 5 * price }),
		});
		expect(ledger.rows.map((row) => row.status)).toEqual(["open", "open"]);
		expect(summarizeLateSettleRows(ledger.rows).openBids).toHaveLength(2);
		expect(summarizeLateSettleRows(ledger.rows).committedUsdc).toBe(9.925);
		const before = v.cancelled.length;
		await runLateSettleTick(deps(c, ledger, v));
		expect(v.cancelled.length).toBeGreaterThan(before);
	});

	it("logs an unconfirmed cancel once, not every tick", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		const memory = createLateSettleMemory();
		await runLateSettleTick(deps(c, ledger, v, memory));
		v.port.getOrder = async () => ({ status: "not_found" as const });
		state = [candidate({ refusal: "market_closed", fact: null })];
		const lg = logger();
		for (let i = 0; i < 3; i += 1) {
			await runLateSettleTick({
				...deps(c, ledger, v, memory),
				logger: lg as never,
			});
		}
		expect(
			lg.lines.filter((l) => l.event === "poly.late_settle.cancel_unconfirmed"),
		).toHaveLength(2);
	});

	it("cancels an owned bid when its market now reads Protocol V2", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		await runLateSettleTick(deps(c, ledger, v));
		state = [candidate({ refusal: "protocol_unsupported", fact: null })];
		const r = await runLateSettleTick(deps(c, ledger, v));
		expect(r.cancelled).toBe(2);
	});

	it("passes the tightest fact deadline and job stop signal to each dispatch", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		const stop = new AbortController();
		await runLateSettleTick({ ...deps(c, ledger, v), stopSignal: stop.signal });
		expect(v.placed.length).toBeGreaterThan(0);
		for (const intent of v.placed) {
			expect(intent.dispatch_deadline_at_ms).toBe(
				Math.min(
					NOW + assignment.config.bookMaxAgeSec * 1000,
					NOW + assignment.config.resultMaxAgeSec * 1000,
					NOW - 8000 + assignment.config.maxFinalAgeSec * 1000,
				),
			);
			expect(intent.dispatch_signal).toBe(stop.signal);
		}
	});

	it("places nothing once the job is stopping (stop wins)", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		const r = await runLateSettleTick({
			...deps(c, ledger, v),
			stopped: () => true,
		});
		expect(r.placed).toBe(0);
		expect(v.placed).toHaveLength(0);
	});

	it("cancels a receipt arriving after stop during submission", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		let stopped = false;
		const place = v.port.placeBuy;
		v.port.placeBuy = async (intent) => {
			stopped = true;
			return place(intent);
		};
		const result = await runLateSettleTick({
			...deps(c, ledger, v),
			stopped: () => stopped,
		});
		expect(result.placed).toBe(0);
		expect(v.cancelled).toHaveLength(1);
	});

	it("cancels known bids before waiting for a hung placement, then cleans up a late receipt", async () => {
		vi.useFakeTimers();
		try {
			const { c } = client(() => [candidate()]);
			const ledger = memoryLedger();
			const v = venue();
			const place = v.port.placeBuy;
			let resolveLate: ((receipt: OrderReceipt) => void) | undefined;
			let calls = 0;
			v.port.placeBuy = (intent) => {
				calls++;
				return calls === 1
					? place(intent)
					: new Promise((resolve) => {
							resolveLate = resolve;
						});
			};
			const stop = startLateSettleJob(deps(c, ledger, v));
			for (let i = 0; i < 100 && !resolveLate; i++) await Promise.resolve();
			expect(resolveLate).toBeDefined();
			const stopping = stop();
			await vi.advanceTimersByTimeAsync(45_000);
			expect(v.cancelled).toContain("order-1");
			expect(ledger.rows.some((row) => row.status === "pending")).toBe(true);
			resolveLate?.({
				order_id: "late",
				client_order_id: ledger.rows[1]?.client_order_id ?? "",
				status: "open",
				filled_size_usdc: 0,
				submitted_at: new Date(NOW).toISOString(),
			});
			await stopping;
			expect(v.cancelled).toContain("late");
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["placement", "claim", "venue", "ledger", "list"] as const)(
		"bounds stop despite hung %s and attempts known cancellation",
		async (hung) => {
			vi.useFakeTimers();
			try {
				const { c } = client(() => [candidate()]);
				const ledger = memoryLedger();
				const v = venue();
				const d = deps(c, ledger, v);
				let entered = false;
				let calls = 0;
				let claims = 0;
				let resolutions = 0;
				let writes = 0;
				let stoppingNow = false;
				const never = () => {
					entered = true;
					return new Promise<never>(() => {});
				};
				const place = v.port.placeBuy;
				v.port.placeBuy = (intent) =>
					++calls === 2 && hung === "placement" ? never() : place(intent);
				const claim = ledger.claimPending;
				ledger.claimPending = (input) =>
					++claims === 2 && hung === "claim" ? never() : claim(input);
				const venueFor = d.venueFor;
				d.venueFor = () =>
					++resolutions >= 2 && hung === "venue" ? never() : venueFor();
				const write = ledger.markOrderId;
				ledger.markOrderId = (input) =>
					++writes === 2 && hung === "ledger" ? never() : write(input);
				const list = ledger.listRows;
				ledger.listRows = (target, limit) =>
					stoppingNow && hung === "list" ? never() : list(target, limit);
				const lg = logger();
				const stop = startLateSettleJob({ ...d, logger: lg as never });
				for (let i = 0; i < 300; i++) await Promise.resolve();
				expect(v.placed.length).toBeGreaterThan(0);
				if (hung !== "list") expect(entered).toBe(true);
				stoppingNow = true;
				let returned = false;
				const stopping = stop().then(() => {
					returned = true;
				});
				await vi.advanceTimersByTimeAsync(60_000);
				expect(returned).toBe(true);
				await stopping;
				expect(v.cancelled).toContain("order-1");
				expect(lg.lines).toContainEqual(
					expect.objectContaining({ phase: "job_stop", unresolved: true }),
				);
				const count = calls;
				await vi.advanceTimersByTimeAsync(60_000);
				expect(calls).toBe(count);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each([
		"open",
		"partial",
		"filled",
		"canceled",
		"not_found",
		"unavailable",
	] as const)(
		"retains late receipt until terminal persistence: %s",
		async (status) => {
			const { c } = client(() => [candidate()]);
			const ledger = memoryLedger();
			const v = venue();
			const memory = createLateSettleMemory();
			let stopped = false;
			const place = v.port.placeBuy;
			v.port.placeBuy = async (intent) => {
				stopped = true;
				return place(intent);
			};
			const observed = vi.spyOn(ledger, "markOrderId");
			v.port.getOrder = async (orderId) => {
				if (status === "unavailable") throw new Error("venue unavailable");
				if (status === "not_found") return { status: "not_found" };
				return {
					found: {
						order_id: orderId,
						client_order_id: "venue-id",
						status,
						filled_size_usdc:
							status === "partial" || status === "filled" ? 2 : 0,
						...(status === "partial" || status === "filled"
							? {
									total_shares: 2 / 0.99,
									fill_price: 0.99,
									attributes: { realizedFillSource: "clob_associated_trades" },
								}
							: { attributes: { sizeMatched: "0" } }),
						submitted_at: new Date(NOW).toISOString(),
					},
				};
			};
			await runLateSettleTick({
				...deps(c, ledger, v, memory),
				stopped: () => stopped,
			});
			expect(v.cancelled).toHaveLength(1);
			expect(memory.orphans.size).toBe(
				status === "filled" || status === "canceled" ? 0 : 1,
			);
			if (status !== "not_found" && status !== "unavailable")
				expect(observed).toHaveBeenCalledWith(
					expect.objectContaining({
						receipt: expect.objectContaining({
							status,
							filled_size_usdc:
								status === "partial" || status === "filled" ? 2 : 0,
						}),
					}),
				);
			expect(ledger.rows[0]?.status === "canceled").toBe(status === "canceled");
			expect(v.placed).toHaveLength(1);
		},
	);

	it("owns and cancels receipts arriving after the placement timeout", async () => {
		vi.useFakeTimers();
		try {
			const { c } = client(() => [candidate()]);
			const ledger = memoryLedger();
			const v = venue();
			const memory = createLateSettleMemory();
			const resolve: Array<(receipt: OrderReceipt) => void> = [];
			v.port.placeBuy = () =>
				new Promise<OrderReceipt>((done) => resolve.push(done));
			const tick = runLateSettleTick(deps(c, ledger, v, memory));
			for (let i = 0; i < 50 && resolve.length < 2; i++)
				await Promise.resolve();
			expect(resolve).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(45_000);
			await tick;
			expect(memory.pendingPlacements.size).toBe(2);
			resolve.forEach((done, i) => {
				done({
					order_id: `late-${i}`,
					client_order_id: ledger.rows[i]?.client_order_id ?? "",
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date(NOW).toISOString(),
				});
			});
			await Promise.all([...memory.pendingPlacements]);
			expect(v.cancelled).toEqual(["late-0", "late-1"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("persists known partial fills even when late-receipt confirmation is unavailable", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		const memory = createLateSettleMemory();
		let stopped = false;
		const place = v.port.placeBuy;
		v.port.placeBuy = async (intent) => {
			stopped = true;
			return {
				...(await place(intent)),
				status: "partial",
				filled_size_usdc: 2,
			};
		};
		v.port.getOrder = async () => ({ status: "not_found" });
		const observed = vi.spyOn(ledger, "markOrderId");
		await runLateSettleTick({
			...deps(c, ledger, v, memory),
			stopped: () => stopped,
		});
		expect(observed).toHaveBeenCalledWith(
			expect.objectContaining({
				receipt: expect.objectContaining({
					status: "partial",
					filled_size_usdc: 2,
				}),
			}),
		);
		expect(memory.orphans.size).toBe(1);
		expect(ledger.rows[0]?.status).not.toBe("canceled");
		expect(v.placed).toHaveLength(1);
	});

	it("keeps removed-level obligations across a successor restart", async () => {
		let state = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		await runLateSettleTick(deps(c, ledger, v));
		const [held, oldBid] = ledger.rows;
		if (!held || !oldBid) throw new Error("missing predecessor orders");
		held.status = "partial";
		held.attributes = { ...held.attributes, filled_size_usdc: 2 };
		const oldHolding = {
			...oldBid,
			fill_id: "late-settle:ev1:other-condition:0.9950",
			client_order_id: "old-holding",
			order_id: null,
			status: "filled" as const,
			attributes: { ...oldBid.attributes, filled_size_usdc: 3 },
		};
		ledger.rows.push(oldHolding);
		const oldIdentity = {
			client: oldBid.client_order_id,
			order: oldBid.order_id,
			fill: oldBid.fill_id,
		};
		const successor = deps(c, ledger, v);
		successor.assignment = {
			...assignment,
			assignmentId: "successor",
			config: { ...assignment.config, levels: [0.99] },
		};
		successor.readTailHistory = async () =>
			summarizeLateSettleTailFacts([], true, NOW);
		const list = vi.spyOn(ledger, "listRows");
		await runLateSettleTick(successor);
		expect(list).toHaveBeenCalledWith(undefined, 500, "late-settle");
		const book = summarizeLateSettleRows(await ledger.listRows(undefined, 500));
		expect(book.committedUsdc).toBeCloseTo(
			rowCommittedUsdc(held) +
				rowCommittedUsdc(oldBid) +
				rowCommittedUsdc(oldHolding),
		);
		expect(book.heldByCondition.get("other-condition")).toBe(
			rowCommittedUsdc(oldHolding),
		);
		expect(book.heldByEvent.get("ev1")).toBe(book.committedUsdc);
		expect(book.openBids.map((b) => b.row.client_order_id)).toContain(
			oldIdentity.client,
		);
		expect(v.placed).toHaveLength(2);
		state = [candidate({ refusal: "market_closed", fact: null })];
		await runLateSettleTick(successor);
		expect(v.cancelled).toContain(oldIdentity.order);
		expect(oldBid.status).toBe("canceled");
		expect([oldBid.client_order_id, oldBid.order_id, oldBid.fill_id]).toEqual([
			oldIdentity.client,
			oldIdentity.order,
			oldIdentity.fill,
		]);
	});

	it("cancels a removed-level order on successor shutdown", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		await runLateSettleTick(deps(c, ledger, v));
		const oldBid = ledger.rows[1];
		if (!oldBid) throw new Error("missing predecessor order");
		const successor = deps(c, ledger, v);
		successor.assignment = {
			...assignment,
			config: { ...assignment.config, levels: [0.99] },
		};
		await cancelAllLateSettleBids(successor);
		expect(v.cancelled).toContain(oldBid.order_id);
		expect(oldBid.status).toBe("canceled");
	});

	it("restart and shutdown recover legacy family bids behind 501 unrelated rows", async () => {
		const { c } = client(() => [
			candidate({ refusal: "market_closed", fact: null }),
		]);
		for (const shutdown of [false, true]) {
			const ledger = memoryLedger();
			const oldBid = boundaryRow({
				fill_id: "late-settle:ev1:0xcond:0.9950",
				client_order_id: "old-family",
				order_id: "old-family-order",
				status: "open",
			});
			const all = [
				...Array.from({ length: 501 }, (_, i) => ({
					...oldBid,
					fill_id: `other-family:${i}`,
					client_order_id: `foreign-${i}`,
					order_id: `foreign-order-${i}`,
				})),
				oldBid,
			];
			ledger.rows.push(oldBid);
			const read = vi.fn(async (_target, limit, family) =>
				all
					.filter((r) =>
						family === "late-settle"
							? r.fill_id.startsWith("late-settle:")
							: true,
					)
					.slice(0, limit),
			);
			ledger.listRows = read;
			const v = venue();
			const d = deps(c, ledger, v);
			d.assignment = {
				...assignment,
				config: { ...assignment.config, levels: [0.99] },
			};
			if (shutdown) await cancelAllLateSettleBids(d);
			else await runLateSettleTick(d);
			expect(v.cancelled).toContain("old-family-order");
			expect(v.placed).toHaveLength(0);
			expect(read).toHaveBeenCalledWith(undefined, 500, "late-settle");
		}
	});

	it("failed family reconstruction blocks entry while known cleanup proceeds", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		const d = deps(c, ledger, v);
		await runLateSettleTick(d);
		const known = v.placed.length;
		expect(known).toBe(2);
		ledger.listRows = async () => {
			throw new Error("family read unavailable");
		};
		await expect(runLateSettleTick(d)).rejects.toThrow(
			"family read unavailable",
		);
		expect(v.placed).toHaveLength(known);
		expect(v.cancelled).toHaveLength(known);
	});

	it("refuses a saturated tenant page even when saturation is unrelated activity", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		await runLateSettleTick(deps(c, ledger, v));
		const oldBid = ledger.rows[1];
		if (!oldBid) throw new Error("missing predecessor order");
		const foreign = {
			...oldBid,
			fill_id: "other-family:fill",
			client_order_id: "foreign",
			order_id: "foreign-order",
		};
		ledger.listRows = async () => [
			oldBid,
			...Array.from({ length: 499 }, () => foreign),
		];
		const successor = deps(c, ledger, v);
		successor.assignment = {
			...assignment,
			config: { ...assignment.config, levels: [0.99] },
		};
		await expect(runLateSettleTick(successor)).rejects.toThrow(
			"ledger history saturated",
		);
		expect(v.placed).toHaveLength(2);
		await expect(cancelAllLateSettleBids(successor)).rejects.toThrow(
			"shutdown unresolved",
		);
		expect(v.cancelled).toContain(oldBid.order_id);
		expect(v.cancelled).not.toContain("foreign-order");
	});

	it("refuses planning when a ledger page reaches its limit", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		await runLateSettleTick(deps(c, ledger, v));
		const original = ledger.listRows;
		ledger.listRows = async (target, limit) => {
			const rows = await original(target, limit);
			const first = rows[0];
			return first ? Array.from({ length: 500 }, () => first) : rows;
		};
		await expect(runLateSettleTick(deps(c, ledger, v))).rejects.toThrow(
			"ledger history saturated",
		);
		expect(v.placed).toHaveLength(2);
	});

	it("recovers a persisted exact order ID, then cancels it on close", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		const placeBuy = v.port.placeBuy;
		v.port.placeBuy = async (intent) => {
			const receipt = await placeBuy(intent);
			v.openOrders.push({
				orderId: receipt.order_id,
				tokenId: "111",
				side: "BUY",
				price: intent.limit_price,
			});
			throw new Error("venue call timed out: placeBuy");
		};
		const get = v.port.getOrder;
		v.port.getOrder = async (orderId) => {
			const result = await get(orderId);
			return "found" in result
				? {
						found: {
							...result.found,
							status: v.cancelled.includes(orderId) ? "canceled" : "open",
						},
					}
				: result;
		};
		const first = await runLateSettleTick(deps(c, ledger, v));
		expect(first.placed).toBe(0);
		expect(
			ledger.rows.every((r) => r.status === "pending" && !r.order_id),
		).toBe(true);
		// Only the same attempt's known receipt can provide this durable identity.
		for (const [index, row] of ledger.rows.entries())
			row.order_id = `order-${index + 1}`;
		const lg = logger();
		await runLateSettleTick({ ...deps(c, ledger, v), logger: lg as never });
		expect(ledger.rows.map((r) => r.order_id).sort()).toEqual([
			"order-1",
			"order-2",
		]);
		const attached = lg.lines.filter(
			(l) =>
				l.event === "poly.late_settle.placement_reconciled" &&
				l.phase === "attached",
		);
		expect(attached).toHaveLength(2);
		expect(attached[0]).toHaveProperty("price_level");
		expect(attached[0]).not.toHaveProperty("level");
		expect(v.placed).toHaveLength(2);
		state = [candidate({ refusal: "market_closed", fact: null })];
		const closed = await runLateSettleTick(deps(c, ledger, v));
		expect(closed.cancelled).toBe(2);
	});

	it("re-reads an ended event that is not yet final (Q4) and places once it reads VFT", async () => {
		let state: SportsMoneylineCandidate[] = [
			candidate({
				fact: null,
				refusal: "not_final",
				winningTokenId: null,
				losingTokenId: null,
				observed: {
					ended: true,
					period: "Q4",
					score: "120-104",
					version: "v1",
					acceptingOrders: true,
				},
			} as Partial<SportsMoneylineCandidate>),
		];
		const { c, calls } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		const memory = createLateSettleMemory();
		const lg = logger();
		const first = await runLateSettleTick({
			...deps(c, ledger, v, memory),
			logger: lg as never,
		});
		expect(first.placed).toBe(0);
		expect(memory.processedEvents.has("ev1")).toBe(false);
		expect(lg.lines.find((l) => l.phase === "ended_not_final")).toMatchObject({
			refusal: "not_final",
			observed_period: "Q4",
			watching: true,
		});
		state = [candidate()];
		const second = await runLateSettleTick(deps(c, ledger, v, memory));
		expect(calls.events).toBe(2);
		expect(second.placed).toBe(2);
	});

	it("places on a V2 market and logs protocol and stage_ms on the placed line", async () => {
		const { c } = client(() => [
			candidate({ protocolVersion: "v2" } as Partial<SportsMoneylineCandidate>),
		]);
		const v = venue();
		const placeBuy = v.port.placeBuy;
		v.port.placeBuy = async (intent) => ({
			...(await placeBuy(intent)),
			attributes: { stage_ms: { sign_ms: 900, sdk_ms: 1200 } },
		});
		const lg = logger();
		const r = await runLateSettleTick({
			...deps(c, memoryLedger(), v),
			logger: lg as never,
		});
		expect(r.placed).toBe(2);
		const placed = lg.lines.find((l) => l.event === "poly.late_settle.placed");
		expect(placed).toMatchObject({
			protocol: "v2",
			stage_ms: { sign_ms: 900, sdk_ms: 1200 },
		});
	});

	it("pre-warms live games' tokens once, bounded per tick", async () => {
		const warmed: string[] = [];
		const { c } = client(() => []);
		c.listMoneylineEvents = async () => ({
			events: [
				{
					eventId: "live1",
					eventSlug: "nba-x-y",
					ended: false,
					live: true,
					tokenIds: ["a", "b"],
				},
				{
					eventId: "pre",
					eventSlug: "nba-p-q",
					ended: false,
					live: false,
					tokenIds: ["c"],
				},
			],
			marketsReturned: 2,
			pageSaturated: false,
		});
		const memory = createLateSettleMemory();
		const d = {
			...deps(c, memoryLedger(), venue(), memory),
			warmMarket: async (t: string) => {
				warmed.push(t);
			},
		};
		await runLateSettleTick(d);
		await runLateSettleTick(d);
		expect(warmed).toEqual(["a", "b"]);
	});

	it("warms upcoming games from both pages using current-page duplicate facts", async () => {
		const warmed: string[] = [];
		const { c } = client(() => []);
		const kickoff = new Date(NOW + 30 * 60_000).toISOString();
		const event = (eventId: string, token: string) => ({
			eventId,
			eventSlug: eventId,
			ended: false,
			live: false,
			eventStartTime: kickoff,
			tokenIds: [token],
		});
		let reads = 0;
		c.listMoneylineEvents = async () => ({
			events:
				reads++ === 0
					? [
							{
								...event("old-end", "current"),
								marketEndDate: new Date(NOW - 1).toISOString(),
							},
							event("duplicate", "authoritative"),
							{ ...event("ended", "do-not-warm"), ended: true },
							{ ...event("missing", "missing"), eventStartTime: undefined },
						]
					: [
							{ ...event("duplicate", "stale"), ended: true },
							event("ended", "stale-ended"),
							event("future", "future"),
						],
			marketsReturned: 4,
			pageSaturated: false,
		});
		await runLateSettleTick({
			...deps(c, memoryLedger(), venue()),
			warmMarket: async (token) => {
				warmed.push(token);
			},
		});
		expect(warmed).toEqual(["current", "authoritative", "future"]);
	});

	it("caps upcoming pre-warming at eight tokens and respects kickoff bounds", async () => {
		const warmed: string[] = [];
		const { c } = client(() => []);
		let reads = 0;
		c.listMoneylineEvents = async () => ({
			events:
				reads++ === 0
					? []
					: [
							...[-1, 0, 3_600_001].map((offset) => ({
								eventId: `outside-${offset}`,
								eventSlug: "outside",
								ended: false,
								live: false,
								eventStartTime: new Date(NOW + offset).toISOString(),
								tokenIds: [`outside-${offset}`],
							})),
							{
								eventId: "boundary",
								eventSlug: "boundary",
								ended: false,
								live: false,
								eventStartTime: new Date(NOW + 3_600_000).toISOString(),
								tokenIds: Array.from({ length: 10 }, (_, i) => `token-${i}`),
							},
						],
			marketsReturned: 4,
			pageSaturated: false,
		});
		await runLateSettleTick({
			...deps(c, memoryLedger(), venue()),
			warmMarket: async (token) => {
				warmed.push(token);
			},
		});
		expect(warmed).toEqual(Array.from({ length: 8 }, (_, i) => `token-${i}`));
	});

	it("skips the level that would cross a visible ask", async () => {
		const { c } = client(() => [candidate()], 0.995);
		const v = venue();
		await runLateSettleTick(deps(c, memoryLedger(), v));
		expect(v.placed.map((i) => i.limit_price)).toEqual([0.99]);
	});

	it("places nothing and reads no book for a market without an official final", async () => {
		const { c, calls } = client(() => [
			candidate({ fact: null, refusal: "not_final", winningTokenId: null }),
		]);
		const v = venue();
		const r = await runLateSettleTick(deps(c, memoryLedger(), v));
		expect(r.placed).toBe(0);
		expect(calls.books).toBe(0);
		expect(v.placed).toHaveLength(0);
	});

	it("cancels owned bids, confirmed, once the market closes; an unread event keeps them", async () => {
		let state: SportsMoneylineCandidate[] = [candidate()];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		await runLateSettleTick(deps(c, ledger, v));
		expect(ledger.rows.filter((r) => r.status === "open")).toHaveLength(2);
		state = [];
		const keep = await runLateSettleTick(deps(c, ledger, v));
		expect(keep.cancelled).toBe(0);
		state = [candidate({ refusal: "market_closed", fact: null })];
		const closed = await runLateSettleTick(deps(c, ledger, v));
		expect(closed.cancelled).toBe(2);
		expect(v.cancelled).toEqual(["order-1", "order-2"]);
		expect(ledger.rows.every((r) => r.status === "canceled")).toBe(true);
	});
});

describe("native dispatch fence", () => {
	it.each([
		"metadata",
		"signing",
		"signing_abort",
		"aborted",
		"fresh",
		"unguarded",
		"bad_post_only",
		"missing_id",
		"null_response",
		"malformed_response",
		"transport_unknown",
		"explicit_refusal",
		"invalid_post_quantity",
		"missing_post_quantity",
		"filled_post",
	])("handles %s without a real request", async (scenario) => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		try {
			const stop = new AbortController();
			const fetchImpl = vi.fn(async () => {
				if (scenario === "transport_unknown")
					throw new Error("post-only connection lost after POST");
				if (scenario === "malformed_response")
					return new Response("broken JSON", { status: 200 });
				if (scenario === "missing_id")
					return new Response("{}", { status: 200 });
				if (scenario === "null_response")
					return new Response("null", { status: 200 });
				if (scenario === "explicit_refusal")
					return new Response(
						JSON.stringify({
							success: false,
							orderID: "rejected-id",
							errorMsg: "post only would cross",
						}),
						{ status: 200 },
					);
				return new Response(
					JSON.stringify({
						success: true,
						orderID: "fake",
						status:
							scenario.endsWith("post_quantity") || scenario === "filled_post"
								? "matched"
								: "live",
						makingAmount:
							scenario === "invalid_post_quantity"
								? "0x1"
								: scenario === "missing_post_quantity"
									? undefined
									: scenario === "filled_post"
										? "1.98"
										: "0",
						takingAmount:
							scenario.endsWith("post_quantity") || scenario === "filled_post"
								? "2"
								: "0",
					}),
					{ status: 200 },
				);
			});
			const signed = {
				builder: "0x00",
				expiration: 0,
				maker: "0xmaker",
				makerAmount: "100",
				metadata: "0x00",
				salt: "1",
				side: "BUY" as const,
				signature: "0xsig",
				signatureType: 3,
				signer: "0xsigner",
				takerAmount: "100",
				timestamp: "1",
				tokenId: "111",
				orderType: "GTC",
				postOnly: true,
			};
			const signingClient = {
				account: { signer: "0xsigner" },
				createLimitOrder: vi.fn(async () => {
					if (scenario === "signing") vi.setSystemTime(NOW + 1001);
					if (scenario === "signing_abort") stop.abort();
					return scenario === "bad_post_only"
						? { ...signed, postOnly: false }
						: signed;
				}),
				placeLimitOrder: vi.fn(async () => ({
					ok: true as const,
					orderId: "legacy",
					status: "live",
					makingAmount: "0",
					takingAmount: "0",
				})),
				placeMarketOrder: vi.fn(),
			};
			const adapter = new PolymarketClobAdapter({
				signer: {} as never,
				funderAddress: "0x123" as never,
				creds: { key: "fake", secret: "ZmFrZQ==", passphrase: "fake" },
				v2OrderClient: signingClient as never,
				fetchImpl: fetchImpl as never,
			});
			const metadata = {
				getTickSize: async () => {
					if (scenario === "metadata") vi.setSystemTime(NOW + 1001);
					return "0.01";
				},
				getNegRisk: async () => false,
				getFeeRateBps: async () => 0,
				getOrderBook: async () => ({ min_order_size: "1" }),
			};
			Object.assign(
				(adapter as unknown as { client: object }).client,
				metadata,
			);
			const intent = {
				client_order_id: "fake",
				market_id: "fake",
				side: "BUY" as const,
				size_usdc: 10,
				limit_price: 0.99,
				attributes: { token_id: "111", placement: "limit" },
				...(scenario === "unguarded"
					? {}
					: {
							dispatch_deadline_at_ms: NOW + 1000,
							dispatch_signal: stop.signal,
						}),
			};
			if (scenario === "aborted") stop.abort();
			if (
				[
					"metadata",
					"signing",
					"signing_abort",
					"aborted",
					"bad_post_only",
				].includes(scenario)
			) {
				await expect(adapter.placeOrder(intent as never)).rejects.toThrow();
				expect(fetchImpl).not.toHaveBeenCalled();
			} else if (
				[
					"missing_id",
					"null_response",
					"malformed_response",
					"transport_unknown",
					"explicit_refusal",
				].includes(scenario)
			) {
				const error = await adapter
					.placeOrder(intent as never)
					.catch((err: Error) => err);
				expect(error).toBeInstanceOf(Error);
				expect((error as Error).name).toBe(
					scenario === "explicit_refusal"
						? "ClobRejectionError"
						: scenario === "missing_id" || scenario === "null_response"
							? "ClobSubmissionUnknownError"
							: scenario === "malformed_response"
								? "SyntaxError"
								: "Error",
				);
				expect(fetchImpl).toHaveBeenCalledTimes(1);
				const { c } = client(() => [candidate()]);
				const ledger = memoryLedger();
				const v = venue();
				v.port.placeBuy = async () => {
					throw error;
				};
				const d = deps(c, ledger, v);
				await runLateSettleTick(d);
				expect(ledger.rows).toHaveLength(2);
				expect(
					ledger.rows.every(
						(row) =>
							row.status ===
							(scenario === "explicit_refusal" ? "error" : "pending"),
					),
				).toBe(true);
				const reserved = ledger.rows.reduce(
					(sum, row) => sum + rowCommittedUsdc(row),
					0,
				);
				if (scenario === "explicit_refusal") expect(reserved).toBe(0);
				else expect(reserved).toBeGreaterThan(9);
				if (scenario !== "explicit_refusal") {
					v.openOrders.push({
						orderId: "reconciled",
						tokenId: "111",
						side: "BUY",
						price: 0.99,
					});
					await runLateSettleTick(d);
					expect(ledger.rows.every((row) => row.order_id === null)).toBe(true);
					expect(v.cancelled).toEqual([]);
				}
			} else {
				const posted = await adapter.placeOrder(intent as never);
				if (scenario.endsWith("post_quantity") || scenario === "filled_post") {
					const row = boundaryRow({ order_id: null });
					await writeProductionReceipt(row, {
						client_order_id: row.client_order_id,
						receipt: posted,
					});
					expect(row.order_id).toBe("fake");
					expect(row.status).toBe(
						scenario === "filled_post" ? "filled" : "open",
					);
					expect(ledgerCountedIntentUsdc(row)).toBe(
						scenario === "filled_post" ? 1.98 : 4.95,
					);
					expect(isLedgerRestingOrder(row)).toBe(scenario !== "filled_post");
				}
				expect(fetchImpl).toHaveBeenCalledTimes(
					scenario === "unguarded" ? 0 : 1,
				);
				expect(signingClient.placeLimitOrder).toHaveBeenCalledTimes(
					scenario === "unguarded" ? 1 : 0,
				);
				if (scenario === "fresh") {
					const [url, request] = fetchImpl.mock.calls[0] as unknown as [
						string,
						RequestInit,
					];
					expect(url).toMatch(/\/order$/);
					const body = request.body as string;
					expect(JSON.parse(body)).toEqual({
						deferExec: false,
						order: {
							builder: signed.builder,
							expiration: "0",
							maker: signed.maker,
							makerAmount: signed.makerAmount,
							metadata: signed.metadata,
							salt: 1,
							side: signed.side,
							signature: signed.signature,
							signatureType: signed.signatureType,
							signer: signed.signer,
							takerAmount: signed.takerAmount,
							timestamp: signed.timestamp,
							tokenId: signed.tokenId,
						},
						orderType: "GTC",
						owner: "fake",
						postOnly: true,
					});
					const headers = request.headers as Record<string, string>;
					expect(headers.POLY_SIGNATURE).toBe(
						await buildHmacSignature(
							"ZmFrZQ==",
							Math.floor(NOW / 1000),
							"POST",
							"/order",
							body,
						),
					);
				}
			}
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("causal lifecycle fences", () => {
	it("durably records replay plan and pending intent before dispatch", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		const facts = new Set<string>();
		const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] = [];
		ledger.recordDecision = async (input) => {
			records.push(input);
			if (input.reason === "planned") {
				expect(input.outcome).toBe("skipped");
				expect(input.receipt).toBeNull();
				expect(input.intent?.run_facts).toBeDefined();
				expect(input.input_snapshot).toBeDefined();
				facts.add(input.fill_id);
			}
		};
		const original = v.port.placeBuy;
		v.port.placeBuy = async (intent) => {
			const row = ledger.rows.find(
				(row) => row.client_order_id === intent.client_order_id,
			);
			expect(row?.status).toBe("pending");
			expect(facts.has(row?.fill_id ?? "")).toBe(true);
			expect(
				records.filter(
					(record) =>
						record.fill_id === row?.fill_id && record.outcome === "placed",
				),
			).toHaveLength(0);
			return original(intent);
		};
		expect((await runLateSettleTick(deps(c, ledger, v))).placed).toBe(2);
		expect(
			records.filter((record) => record.outcome === "placed"),
		).toHaveLength(2);
	});

	it("refuses every POST when immutable decision persistence fails", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		ledger.recordDecision = async () => {
			throw new Error("write unavailable");
		};
		await runLateSettleTick(deps(c, ledger, v));
		expect(v.placed).toHaveLength(0);
	});

	it.each(["claim", "venue", "decision"])(
		"fences late %s completion after its wait expired",
		async (phase) => {
			vi.useFakeTimers();
			try {
				const { c } = client(() => [candidate()]);
				const ledger = memoryLedger();
				const v = venue();
				const d = deps(c, ledger, v);
				let release = () => {};
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				if (phase === "claim") {
					const original = ledger.claimPending;
					ledger.claimPending = async (input) => {
						await gate;
						return original(input);
					};
				} else if (phase === "venue")
					d.venueFor = async () => {
						await gate;
						return v.port;
					};
				else
					ledger.recordDecision = async () => {
						await gate;
					};
				let finished = false;
				const tick = runLateSettleTick(d).finally(() => {
					finished = true;
				});
				await vi.advanceTimersByTimeAsync(10_001);
				expect(finished).toBe(true);
				await tick;
				if (phase === "claim") {
					expect(d.memory.pendingClaims.size).toBe(2);
					await expect(runLateSettleTick(d)).rejects.toThrow(
						"claim unresolved",
					);
				}
				release();
				await vi.advanceTimersByTimeAsync(1);
				expect(d.memory.pendingClaims.size).toBe(0);
				await runLateSettleTick(d);
				expect(v.placed).toHaveLength(0);
				expect(ledger.rows.every((row) => row.status === "pending")).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("native job recovers after a permanently pending ledger read", async () => {
		vi.useFakeTimers();
		try {
			const { c } = client(() => [candidate()]);
			const ledger = memoryLedger();
			const original = ledger.listRows;
			let hung = true;
			ledger.listRows = async (...args) =>
				hung ? new Promise(() => {}) : original(...args);
			const v = venue();
			const stop = startLateSettleJob(deps(c, ledger, v));
			await vi.advanceTimersByTimeAsync(20_001);
			expect(v.placed).toHaveLength(0);
			hung = false;
			await vi.advanceTimersByTimeAsync(10_000);
			expect(v.placed).toHaveLength(2);
			await stop();
		} finally {
			vi.useRealTimers();
		}
	});
});

it("retains cleanup ownership until a late receipt write cannot overwrite terminal state", async () => {
	vi.useFakeTimers();
	try {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		const d = deps(c, ledger, v);
		d.assignment = {
			...assignment,
			config: { ...assignment.config, levels: [0.99] },
		};
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const original = ledger.markOrderId;
		let writes = 0;
		ledger.markOrderId = async (p) => {
			if (++writes === 1) await gate;
			await original(p);
		};
		const tick = runLateSettleTick(d);
		await vi.advanceTimersByTimeAsync(31_000);
		await tick;
		expect(d.memory.orphans.size).toBe(1);
		release();
		await vi.advanceTimersByTimeAsync(1);
		await Promise.all([...d.memory.pendingPlacements]);
		expect(ledger.rows[0]?.status).toBe("canceled");
		expect(d.memory.orphans.size).toBe(0);
		expect(v.placed).toHaveLength(1);
	} finally {
		vi.useRealTimers();
	}
});

describe("runtime eligibility evidence", () => {
	it("saves an excluded old final before processing it, without reading a book or consuming slots", async () => {
		const old = candidate();
		const fact = old.fact;
		if (!fact) throw new Error("fixture needs final");
		const source = candidate({
			fact: { ...fact, publishedAtMs: NOW - 301_000 },
		});
		const { c, calls } = client(() => [source]);
		const ledger = memoryLedger();
		const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] = [];
		const v = venue();
		const d = deps(c, ledger, v);
		ledger.recordDecision = async (input) => {
			expect(d.memory.processedEvents.has("ev1")).toBe(false);
			records.push(input);
		};
		const result = await runLateSettleTick(d);
		expect(calls.books).toBe(0);
		expect(v.placed).toHaveLength(0);
		expect(ledger.rows).toHaveLength(0);
		expect(result.refused).toBe(1);
		expect(records).toContainEqual(
			expect.objectContaining({
				reason: "final_too_old",
				outcome: "skipped",
				receipt: null,
				intent: expect.objectContaining({
					condition_id: "0xcond",
					token_id: "111",
					event_slug: "nba-a-b",
					observed_at_ms: NOW,
					detail: "final_too_old",
					source_candidate: source,
				}),
			}),
		);
		const saved = records.find((r) => r.reason === "final_too_old");
		expect(saved?.input_snapshot?.input_snapshot_id).toBe(
			saved?.lineage?.input_snapshot_id,
		);
		expect(saved?.intent.planner_row).toBeUndefined();
		expect(d.memory.processedEvents.has("ev1")).toBe(true);
		// Fresh memory reuses the untouched durable level keys at the inclusive age boundary.
		ledger.recordDecision = async (input) => {
			records.push(input);
		};
		c.readSportsEvents = async () => [
			candidate({ fact: { ...fact, publishedAtMs: NOW - 300_000 } }),
		];
		expect((await runLateSettleTick(deps(c, ledger, v))).placed).toBe(2);
		expect(ledger.rows.map((r) => r.fill_id)).toEqual([
			"late-settle:ev1:0xcond:0.9900",
			"late-settle:ev1:0xcond:0.9950",
		]);
	});

	it("retries an old final when saving its refusal fails before processed marking", async () => {
		const fact = candidate().fact;
		if (!fact) throw new Error("fixture needs final");
		const source = candidate({
			fact: { ...fact, publishedAtMs: NOW - 301_000 },
		});
		const { c } = client(() => [source]);
		const ledger = memoryLedger();
		const v = venue();
		const d = deps(c, ledger, v);
		ledger.recordDecision = async () => {
			throw new Error("exclusion store unavailable");
		};
		await expect(runLateSettleTick(d)).rejects.toThrow(
			"exclusion store unavailable",
		);
		expect(d.memory.processedEvents.has("ev1")).toBe(false);
		expect(ledger.rows).toHaveLength(0);
		expect(v.placed).toHaveLength(0);
		const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] = [];
		ledger.recordDecision = async (input) => {
			records.push(input);
		};
		expect((await runLateSettleTick(d)).refused).toBe(1);
		expect(records).toContainEqual(
			expect.objectContaining({ reason: "final_too_old" }),
		);
		expect(d.memory.processedEvents.has("ev1")).toBe(true);
	});

	it.each(["resolved", "ReSoLvEd"])(
		"cancels the owned level without entering the unused level on %s",
		async (status) => {
			let state = [candidate()];
			const { c, calls } = client(() => state);
			const ledger = memoryLedger();
			const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] =
				[];
			ledger.recordDecision = async (input) => {
				records.push(input);
			};
			const v = venue();
			const d = deps(c, ledger, v);
			d.assignment = {
				...assignment,
				config: { ...assignment.config, levels: [0.99] },
			};
			expect((await runLateSettleTick(d)).placed).toBe(1);
			const prior = ledger.rows[0];
			if (!prior) throw new Error("missing owned order");
			d.assignment = assignment;
			state = [
				candidate({
					umaResolutionStatus: status,
					observed: {
						ended: true,
						period: "FT",
						score: "100-90",
						version: "v2",
						acceptingOrders: true,
					},
				}),
			];
			records.length = 0;
			const result = await runLateSettleTick(d);
			expect(v.cancelled).toEqual([prior.order_id]);
			expect(prior.status).toBe("canceled");
			expect(result.cancelled).toBe(1);
			expect(result.placed).toBe(0);
			expect(v.placed).toHaveLength(1);
			expect(ledger.rows).toHaveLength(1);
			expect(calls.books).toBe(1); // only the earlier unresolved observation
			expect(result.refused).toBe(1);
			expect(records).toContainEqual(
				expect.objectContaining({
					reason: "uma_resolved",
					intent: expect.objectContaining({ source_candidate: state[0] }),
				}),
			);
		},
	);

	it.each([
		"market_closed",
		"not_accepting_orders",
		"protocol_unsupported",
		"event_not_read",
	] as const)(
		"preserves the provider's %s refusal rather than an anonymous empty scan",
		async (reason) => {
			const source = candidate({
				fact: null,
				refusal: reason,
				winningTokenId: null,
				losingTokenId: null,
			});
			const { c, calls } = client(() => [source]);
			const ledger = memoryLedger();
			const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] =
				[];
			ledger.recordDecision = async (input) => {
				records.push(input);
			};
			const v = venue();
			const result = await runLateSettleTick(deps(c, ledger, v));
			expect(result.refused).toBe(1);
			expect(calls.books).toBe(0);
			expect(ledger.rows).toHaveLength(0);
			expect(v.placed).toHaveLength(0);
			expect(records).toContainEqual(
				expect.objectContaining({
					reason,
					intent: expect.objectContaining({
						condition_id: "0xcond",
						token_id: null,
						observed_at_ms: NOW,
						source_candidate: source,
					}),
				}),
			);
		},
	);

	it("retains missing-winner exclusion and consumed-level bookkeeping without counting it as a new refusal", async () => {
		let state = [candidate({ winningTokenId: null })];
		const { c } = client(() => state);
		const ledger = memoryLedger();
		const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] = [];
		ledger.recordDecision = async (input) => {
			records.push(input);
		};
		const v = venue();
		const d = deps(c, ledger, v);
		expect((await runLateSettleTick(d)).refused).toBe(1);
		expect(records).toContainEqual(
			expect.objectContaining({ reason: "token_mapping_invalid" }),
		);
		expect(ledger.rows).toHaveLength(0);
		state = [candidate()];
		expect((await runLateSettleTick(d)).placed).toBe(2);
		records.length = 0;
		const repeat = await runLateSettleTick(d);
		expect(repeat.placed).toBe(0);
		expect(repeat.refused).toBe(0);
		expect(ledger.rows).toHaveLength(2);
		expect(records).toContainEqual(
			expect.objectContaining({ reason: "already_placed" }),
		);
	});

	it("persists exclusions beside real fresh planner inputs and fails closed if exclusion saving fails", async () => {
		const fresh = candidate();
		if (!fresh.fact) throw new Error("fixture needs final");
		const old = candidate({
			conditionId: "old",
			winningTokenId: "333",
			losingTokenId: "444",
			fact: {
				...fresh.fact,
				winnerTokenId: "333",
				publishedAtMs: NOW - 301_000,
			},
		});
		for (const failWrite of [true, false]) {
			const { c, calls } = client(() => [old, fresh]);
			const ledger = memoryLedger();
			const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] =
				[];
			ledger.recordDecision = async (input) => {
				if (failWrite && input.reason === "final_too_old")
					throw new Error("exclusion store unavailable");
				records.push(input);
			};
			const v = venue();
			const d = deps(c, ledger, v);
			if (failWrite) {
				await expect(runLateSettleTick(d)).rejects.toThrow(
					"exclusion store unavailable",
				);
				expect(v.placed).toHaveLength(0);
				expect(ledger.rows).toHaveLength(0);
				expect(d.memory.processedEvents.has("ev1")).toBe(false);
			} else {
				const result = await runLateSettleTick(d);
				expect(result.placed).toBe(2);
				expect(result.refused).toBe(1);
				const saved = records.find((r) => r.reason === "final_too_old");
				if (!saved?.input_snapshot)
					throw new Error("missing excluded source evidence");
				const rebuilt = joinLateSettleInput(
					saved.input_snapshot.canonical_input as Parameters<
						typeof joinLateSettleInput
					>[0],
					saved.intent.run_facts as Parameters<typeof joinLateSettleInput>[1],
				);
				expect(rebuilt.candidates.map((c) => c.conditionId)).toEqual([
					"0xcond",
				]);
				expect(saved.intent.source_candidate).toEqual(old);
				expect(saved.intent.planner_row).toBeUndefined();
			}
			expect(calls.books).toBe(1);
		}
	});
});

describe("complete evaluation and recovery lifecycle", () => {
	it.each([
		"capacity",
		"stale_book",
		"edge",
		"crossing",
		"empty",
		"invalid",
	] as const)(
		"saves replayable refusal-only evaluation without consuming an action slot: %s",
		async (scenario) => {
			const { c } = client(
				() => (scenario === "empty" ? [] : [candidate()]),
				scenario === "crossing" ? 0.99 : null,
			);
			const ledger = memoryLedger();
			const v = venue();
			const d = deps(c, ledger, v);
			const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] =
				[];
			ledger.recordDecision = async (input) => {
				records.push(input);
			};
			if (scenario === "capacity")
				d.assignment = {
					...assignment,
					config: { ...assignment.config, allocatedCashUsdc: 1 },
				};
			if (scenario === "edge")
				d.assignment = {
					...assignment,
					config: { ...assignment.config, marginPerShare: 0.02 },
				};
			if (scenario === "invalid")
				d.assignment = {
					...assignment,
					config: { ...assignment.config, tailStopRate: -1 },
				};
			const book = c.getBookTop;
			if (scenario === "stale_book")
				c.getBookTop = async (...args) => ({
					...(await book(...args)),
					observedAtMs: NOW - 6_000,
				});
			const result = await runLateSettleTick(d);
			expect(result.placed).toBe(0);
			expect(v.placed).toHaveLength(0);
			expect(ledger.rows).toHaveLength(0);
			const expected =
				scenario === "empty" || scenario === "invalid"
					? 1
					: result.plan?.rows.length;
			expect(records.length).toBe(expected);
			expect(records.length).toBeGreaterThan(0);
			for (const record of records) {
				expect(record.outcome).toBe("skipped");
				expect(record.receipt).toBeNull();
				expect(record.mode_override).toBeUndefined(); // tenant writer resolves mode, never a fake live mode
				expect(record.lineage).toEqual(
					expect.objectContaining({
						algorithm_id: "poly.late-settle",
						assignment_id: assignment.assignmentId,
						correlation_id: `late-settle:${ACCOUNT}:${NOW}`,
					}),
				);
				expect(record.input_snapshot?.input_snapshot_id).toBe(
					record.lineage?.input_snapshot_id,
				);
				expect(record.intent.run_id).toBe(record.lineage?.correlation_id);
				if (!record.input_snapshot) throw new Error("missing durable input");
				if (scenario !== "invalid") {
					const rebuilt = joinLateSettleInput(
						record.input_snapshot.canonical_input as Parameters<
							typeof joinLateSettleInput
						>[0],
						record.intent.run_facts as Parameters<
							typeof joinLateSettleInput
						>[1],
					);
					expect(rebuilt.nowMs).toBe(NOW);
					const replay = evaluateAlgorithm({
						definition: ALGORITHM_DEFINITIONS["poly.late-settle"],
						input: rebuilt,
						config: d.assignment.config,
						implementationRevision: d.implementationRevision,
						assignmentId: assignment.assignmentId,
						correlationId: record.intent.run_id as string,
					});
					expect(replay.inputSnapshot).toEqual(record.input_snapshot);
					expect(replay.decision.diagnostics.source_plan).toEqual(result.plan);
				}
			}
			if (result.plan?.rows.length)
				expect(records.map((r) => r.intent.planner_row)).toEqual(
					result.plan.rows,
				);
			// A later valid evaluation can use the same level keys: skips reserve nothing.
			d.assignment = assignment;
			c.getBookTop = async (...args) => ({
				...(await book(...args)),
				bestAsk: null,
			});
			c.readSportsEvents = async () => [candidate()];
			expect((await runLateSettleTick(d)).placed).toBe(2);
		},
	);

	it("saves both refusal and execution meanings in a mixed evaluation", async () => {
		const { c } = client(() => [candidate()], 0.995);
		const ledger = memoryLedger();
		const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] = [];
		ledger.recordDecision = async (input) => {
			records.push(input);
		};
		const v = venue();
		const result = await runLateSettleTick(deps(c, ledger, v));
		expect(result.placed).toBe(1);
		expect(result.refused).toBe(1);
		expect(records.filter((r) => r.reason === "not_eligible")).toEqual([
			expect.objectContaining({
				outcome: "skipped",
				receipt: null,
				intent: expect.objectContaining({
					planner_row: expect.objectContaining({
						level: 0.995,
						detail: "would_cross",
					}),
				}),
			}),
		]);
		expect(records.filter((r) => r.reason === "planned")).toHaveLength(1);
		expect(records.filter((r) => r.outcome === "placed")).toHaveLength(1);
		expect(ledger.rows).toHaveLength(1);
	});

	it("fails closed before claims when a mixed evaluation's refusal cannot be saved", async () => {
		const { c } = client(() => [candidate()], 0.995);
		const ledger = memoryLedger();
		ledger.recordDecision = async (input) => {
			if (input.reason === "not_eligible")
				throw new Error("refusal store unavailable");
		};
		const v = venue();
		await expect(runLateSettleTick(deps(c, ledger, v))).rejects.toThrow(
			"refusal store unavailable",
		);
		expect(v.placed).toHaveLength(0);
		expect(ledger.rows).toHaveLength(0);
	});

	async function recovery() {
		const ledger = memoryLedger();
		const v = venue();
		const { c } = client(() => []);
		const d = deps(c, ledger, v);
		d.assignment = {
			...assignment,
			config: { ...assignment.config, levels: [0.99] },
		};
		await ledger.claimPending({
			target_id: lateSettleTargetId("0.9900"),
			fill_id: "late-settle:ev1:0xcond:0.9900",
			observed_at: new Date(NOW),
			intent: {
				provider: "polymarket",
				market_id: "prediction-market:polymarket:0xcond",
				outcome: "A",
				side: "BUY",
				size_usdc: 4.95,
				limit_price: 0.99,
				client_order_id: "pending-client",
				attributes: { token_id: "111" },
			},
		});
		v.openOrders.push({
			orderId: "recovered",
			tokenId: "111",
			side: "BUY",
			price: 0.99,
		});
		const pending = ledger.rows[0];
		if (!pending) throw new Error("missing attempt");
		pending.order_id = "recovered";
		return { ledger, v, d };
	}
	const receipt = (
		status: OrderReceipt["status"] = "open",
		filled = 0,
	): OrderReceipt => ({
		order_id: "recovered",
		client_order_id: "pending-client",
		status,
		filled_size_usdc: filled,
		...(filled > 0
			? {
					total_shares: filled / 0.99,
					fill_price: 0.99,
					attributes: { realizedFillSource: "clob_associated_trades" },
				}
			: { attributes: { sizeMatched: "0" } }),
		submitted_at: new Date(NOW).toISOString(),
	});

	it.each(["lookup", "write"] as const)(
		"stop owns the durable order during delayed %s and fences late state",
		async (phase) => {
			vi.useFakeTimers();
			try {
				const { ledger, v, d } = await recovery();
				let release = () => {};
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				let entered = false;
				let stopped = false;
				let reads = 0;
				v.port.getOrder = async () => {
					if (++reads === 1 && phase === "lookup") {
						entered = true;
						await gate;
						return { found: receipt("open") };
					}
					return {
						found: receipt(stopped ? "canceled" : "open", stopped ? 1.98 : 0),
					};
				};
				const write = ledger.markOrderId;
				let writes = 0;
				ledger.markOrderId = async (p) => {
					if (++writes === 1 && phase === "write") {
						entered = true;
						await gate;
					}
					await write(p);
				};
				const tick = runLateSettleTick({ ...d, stopped: () => stopped }).catch(
					() => undefined,
				);
				await vi.advanceTimersByTimeAsync(0);
				expect(entered).toBe(true);
				stopped = true;
				// The resolved venue must survive an unavailable resolver and history.
				d.venueFor = async () => {
					throw new Error("resolver unavailable after stop");
				};
				ledger.listRows = async () => {
					throw new Error("ledger unavailable after stop");
				};
				const stopping = cancelAllLateSettleBids(d).catch(() => undefined);
				await vi.advanceTimersByTimeAsync(phase === "write" ? 31_000 : 0);
				await stopping;
				expect(v.cancelled).toContain("recovered");
				release();
				await vi.advanceTimersByTimeAsync(1);
				await tick;
				await Promise.all([...d.memory.pendingPlacements]);
				expect(ledger.rows[0]?.status).toBe("canceled");
				expect(ledger.rows[0] && rowCommittedUsdc(ledger.rows[0])).toBe(1.98);
				expect(d.memory.orphans.size).toBe(0);
				expect(v.placed).toHaveLength(0);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("native stop cancels the durable order while its receipt write outlives shutdown", async () => {
		vi.useFakeTimers();
		try {
			const { ledger, v, d } = await recovery();
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered = false;
			let writes = 0;
			let stopping = false;
			const write = ledger.markOrderId;
			ledger.markOrderId = async (p) => {
				if (++writes === 1) {
					entered = true;
					await gate;
				}
				await write(p);
			};
			v.port.getOrder = async () => ({
				found: receipt(stopping ? "canceled" : "partial", 1.98),
			});
			const lg = logger();
			const stop = startLateSettleJob({ ...d, logger: lg as never });
			await vi.advanceTimersByTimeAsync(0);
			expect(entered).toBe(true);
			stopping = true;
			const stopped = stop();
			await vi.advanceTimersByTimeAsync(60_000);
			await stopped;
			expect(v.cancelled).toContain("recovered");
			expect(lg.lines).toContainEqual(
				expect.objectContaining({ phase: "job_stop", unresolved: true }),
			);
			expect(rowCommittedUsdc(ledger.rows[0] as LedgerRow)).toBe(4.95);
			release();
			await vi.advanceTimersByTimeAsync(1);
			expect(ledger.rows[0]?.status).toBe("canceled");
			expect(rowCommittedUsdc(ledger.rows[0] as LedgerRow)).toBe(1.98);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(v.placed).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		"not_found",
		"unavailable",
		"partial",
		"canceled",
		"filled",
	] as const)(
		"keeps reconciliation ownership and cash until terminal persistence: %s",
		async (status) => {
			const { ledger, v, d } = await recovery();
			const write = ledger.markOrderId;
			let failed = false;
			ledger.markOrderId = async (p) => {
				if (!failed) {
					failed = true;
					throw new Error("receipt write failed");
				}
				await write(p);
			};
			v.port.getOrder = async () => {
				if (status === "not_found") return { status: "not_found" };
				if (status === "unavailable") throw new Error("lookup unavailable");
				return {
					found: receipt(
						status,
						status === "partial" || status === "canceled"
							? 1.98
							: status === "filled"
								? 4.95
								: 0,
					),
				};
			};
			await reconcileAmbiguousPlacements(d, ledger.rows, d.logger);
			expect(v.cancelled).toContain("recovered");
			const terminal = status === "filled" || status === "canceled";
			expect(d.memory.orphans.size).toBe(terminal ? 0 : 1);
			expect(rowCommittedUsdc(ledger.rows[0] as LedgerRow)).toBe(
				status === "canceled" ? 1.98 : 4.95,
			);
			expect(v.placed).toHaveLength(0);
		},
	);

	it("restart recovers the durable order once and never resubmits a consumed level", async () => {
		const { ledger, v, d } = await recovery();
		v.port.getOrder = async () => ({ found: receipt("partial", 1.98) });
		expect(await reconcileAmbiguousPlacements(d, ledger.rows, d.logger)).toBe(
			1,
		);
		expect(d.memory.ownedOrders.has("recovered")).toBe(true);
		const { c } = client(() => [candidate()]);
		await runLateSettleTick({
			...d,
			client: c,
			memory: createLateSettleMemory(),
		});
		expect(v.placed).toHaveLength(0);
		expect(rowCommittedUsdc(ledger.rows[0] as LedgerRow)).toBe(4.95);
	});
});

// One real ledger shape; order and holding writers can update these axes independently.
function boundaryRow(overrides: Partial<LedgerRow> = {}): LedgerRow {
	return {
		target_id: lateSettleTargetId("0.9900"),
		fill_id: "late-settle:ev1:0xcond:0.9900",
		observed_at: new Date(NOW),
		client_order_id: "boundary-client",
		order_id: "boundary-order",
		status: "open",
		position_lifecycle: null,
		attributes: { size_usdc: 4.95, token_id: "111" },
		synced_at: null,
		created_at: new Date(NOW),
		updated_at: new Date(NOW),
		billing_account_id: ACCOUNT,
		mode: "live",
		...overrides,
	};
}

function boundaryEvent(id = "ev1", conditionId = "0xcond", tokenId = "111") {
	return {
		id,
		slug: `nba-${id}`,
		ended: true,
		period: "FT",
		score: "100-90",
		finishedTimestamp: new Date(NOW - 8_000).toISOString(),
		sport: { sport: "nba" },
		teams: [{ name: "A" }, { name: "B" }],
		markets: [
			{
				conditionId,
				question: "A vs B",
				sportsMarketType: "moneyline",
				outcomes: '["A","B"]',
				clobTokenIds: JSON.stringify([tokenId, `${tokenId}-loser`]),
				acceptingOrders: true,
				closed: false,
				orderPriceMinTickSize: 0.001,
				orderMinSize: 5,
				feesEnabled: false,
				version: "v2",
			},
		],
	};
}

// The actual HTTP adapter, including schema validation and event translation.
function boundaryProvider(reply: () => unknown, source = false) {
	const one = boundaryEvent();
	const two = boundaryEvent("ev2", "0xsecond", "333");
	const requested: string[][] = [];
	const Provider = source
		? SourceSportsResultsClient
		: PolymarketSportsResultsClient;
	const provider = new Provider({
		fetchImpl: async (input) => {
			const url = new URL(String(input));
			let body: unknown;
			if (url.pathname === "/markets") {
				body = [one, two].map((e) => ({
					...e.markets[0],
					events: [
						{
							id: e.id,
							slug: e.slug,
							ended: true,
							live: false,
						},
					],
				}));
			} else if (url.pathname === "/events") {
				requested.push(url.searchParams.getAll("id"));
				body = reply();
			} else if (url.pathname === "/book") {
				body = { asks: [], bids: [], tick_size: "0.001", min_order_size: "5" };
			} else throw new Error(`unexpected fake transport path: ${url.pathname}`);
			return new Response(JSON.stringify(body), { status: 200 });
		},
	});
	return { provider, requested, one, two };
}

describe("provider reply completeness at the runtime boundary", () => {
	it.each([
		"empty",
		"partial",
		"wrong",
		"duplicate",
		"unrequested",
		"complete",
	] as const)(
		"preserves requested identity and owned orders for a %s HTTP 200 reply",
		async (kind) => {
			const one = boundaryEvent();
			const two = boundaryEvent("ev2", "0xsecond", "333");
			// Same condition as the owned order: ignoring wrong IDs is safety critical.
			const foreign = {
				...one,
				id: "foreign",
				markets: [{ ...one.markets[0], closed: true }],
			};
			const duplicate = {
				...one,
				markets: [{ ...one.markets[0], closed: true }],
			};
			const replies = {
				empty: [],
				partial: [two],
				wrong: [foreign, two],
				duplicate: [one, duplicate, two],
				unrequested: [one, two, foreign],
				complete: [two, one],
			};
			const { provider, requested } = boundaryProvider(() => replies[kind]);
			const ledger = memoryLedger();
			ledger.rows.push(boundaryRow());
			const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] =
				[];
			ledger.recordDecision = async (input) => {
				records.push(input);
			};
			const v = venue();
			const d = deps(provider, ledger, v);
			d.assignment = {
				...assignment,
				config: { ...assignment.config, levels: [0.99] },
			};
			const result = await runLateSettleTick(d);
			expect(requested[0]).toEqual(["ev1", "ev2"]);
			expect(v.cancelled).toEqual([]);
			expect(ledger.rows[0]?.status).toBe("open");
			expect(result.placed).toBe(
				kind === "complete" || kind === "unrequested" ? 1 : 0,
			);
			const missing = records.filter((r) => r.reason === "event_not_read");
			const expectedMissing =
				kind === "empty"
					? ["ev1", "ev2"]
					: kind === "partial" || kind === "wrong"
						? ["ev1"]
						: [];
			expect(missing.map((r) => r.intent.event_id)).toEqual(expectedMissing);
			const unavailable = records.filter((r) =>
				[
					"event_not_read",
					"event_id_duplicate",
					"event_not_requested",
				].includes(r.reason ?? ""),
			);
			expect(unavailable).toHaveLength(
				kind === "complete" ? 0 : kind === "empty" || kind === "wrong" ? 2 : 1,
			);
			if (kind === "duplicate")
				expect(unavailable[0]?.reason).toBe("event_id_duplicate");
			if (kind === "unrequested" || kind === "wrong") {
				expect(unavailable).toContainEqual(
					expect.objectContaining({
						reason: "event_not_requested",
						intent: expect.objectContaining({ event_id: "foreign" }),
					}),
				);
			}
			for (const r of unavailable) {
				expect(r).toMatchObject({ outcome: "skipped", receipt: null });
				expect(r.intent).toMatchObject({
					observed_at_ms: NOW,
					source_observation: {
						sourceId: "polymarket-gamma-sports-events",
						observedAtMs: NOW,
						refusal: r.reason,
					},
				});
				expect(r.intent.condition_id).toBeUndefined();
				expect(r.intent.token_id).toBeUndefined();
				expect(r.intent.source_candidate).toBeUndefined();
				expect(r.intent.source_observation).not.toHaveProperty("fact");
				expect(r.input_snapshot?.input_snapshot_id).toBe(
					r.lineage?.input_snapshot_id,
				);
			}
			expect(result.refused).toBe(
				unavailable.length +
					(["partial", "wrong", "duplicate"].includes(kind) ? 1 : 0),
			);
			if (
				kind === "empty" ||
				kind === "partial" ||
				kind === "wrong" ||
				kind === "duplicate"
			) {
				// Missing/ambiguous replies must not age out, even past SETTLE_WATCH_MS.
				await runLateSettleTick({ ...d, now: () => NOW + 601_000 });
				expect(d.memory.processedEvents.has("ev1")).toBe(false);
				expect(v.cancelled).toEqual([]);
			}
		},
	);

	it("retries missing event evidence and permits a later complete reply", async () => {
		let reply: unknown = [];
		const { provider, one, two } = boundaryProvider(() => reply);
		const ledger = memoryLedger();
		const v = venue();
		const d = deps(provider, ledger, v);
		expect((await runLateSettleTick(d)).refused).toBe(2);
		expect(ledger.rows).toHaveLength(0);
		reply = [one, two];
		expect((await runLateSettleTick(d)).placed).toBe(4);
		expect(ledger.rows).toHaveLength(4);
		expect((await runLateSettleTick(d)).placed).toBe(0);
	});

	it("saves missing-event refusals before any valid candidate dispatch and retries a failed save", async () => {
		const { provider, two } = boundaryProvider(() => [two]);
		const ledger = memoryLedger();
		const v = venue();
		const d = deps(provider, ledger, v);
		ledger.recordDecision = async (input) => {
			if (input.reason === "event_not_read")
				throw new Error("missing-event store unavailable");
		};
		await expect(runLateSettleTick(d)).rejects.toThrow(
			"missing-event store unavailable",
		);
		expect(ledger.rows).toHaveLength(0);
		expect(v.placed).toHaveLength(0);
		expect(d.memory.processedEvents.has("ev1")).toBe(false);
		ledger.recordDecision = async () => {};
		expect((await runLateSettleTick(d)).placed).toBe(2);
	});

	it.each(["closed", "disabled", "disputed", "protocol"] as const)(
		"still cancels on an actual translated %s observation",
		async (kind) => {
			const one = boundaryEvent();
			const market = {
				...one.markets[0],
				...(kind === "closed" ? { closed: true } : {}),
				...(kind === "disabled" ? { acceptingOrders: false } : {}),
				...(kind === "disputed" ? { umaResolutionStatus: "disputed" } : {}),
				...(kind === "protocol" ? { version: "unknown" } : {}),
			};
			const { provider } = boundaryProvider(() => [
				{ ...one, markets: [market] },
			]);
			const ledger = memoryLedger();
			ledger.rows.push(boundaryRow());
			const v = venue();
			const result = await runLateSettleTick(deps(provider, ledger, v));
			expect(result.cancelled).toBe(1);
			expect(v.cancelled).toEqual(["boundary-order"]);
			expect(result.placed).toBe(0);
			expect(ledger.rows[0]?.status).toBe("canceled");
		},
	);

	it("deduplicates requested IDs, bounds the request, and keeps an empty request successful", async () => {
		const { provider, requested, one } = boundaryProvider(() => [one]);
		expect(
			await provider.readSportsEvents({
				eventIds: [],
				observedAtMs: () => NOW,
			}),
		).toEqual([]);
		expect(requested).toEqual([]);
		await provider.readSportsEvents({
			eventIds: ["ev1", "ev1"],
			observedAtMs: () => NOW,
		});
		expect(requested).toEqual([["ev1"]]);
		const read = await provider.readSportsEvents({
			eventIds: ["ev1", ...Array.from({ length: 20 }, (_, i) => `extra-${i}`)],
			observedAtMs: () => NOW,
		});
		expect(requested[1]).toHaveLength(20);
		expect(read).toContainEqual(
			expect.objectContaining({
				eventId: "extra-19",
				refusal: "event_read_limit",
			}),
		);
	});
});

describe("independent order reservation and holding value", () => {
	it.each(["pending", "open", "partial"] as const)(
		"%s retains its reservation across every holding state",
		(status) => {
			for (const position_lifecycle of [
				null,
				"unresolved",
				"open",
				"closing",
				"resolving",
				"winner",
				"redeem_pending",
				"redeemed",
				"closed",
				"loser",
				"dust",
				"abandoned",
			] as const) {
				const row = boundaryRow({
					status,
					position_lifecycle,
					attributes: {
						size_usdc: 4.95,
						filled_size_usdc: 1.98,
						token_id: "111",
					},
				});
				expect(rowCommittedUsdc(row), String(position_lifecycle)).toBe(4.95);
				const book = summarizeLateSettleRows([row]);
				expect(book.committedUsdc).toBe(4.95);
				expect(book.heldByCondition.get("0xcond")).toBe(4.95);
				expect(book.heldByEvent.get("ev1")).toBe(4.95);
				expect(book.openBids.map((b) => b.row.order_id)).toEqual([
					"boundary-order",
				]);
			}
			const closed = boundaryRow({
				status,
				attributes: {
					size_usdc: "4.95",
					filled_size_usdc: "1.98",
					closed_at: new Date(NOW).toISOString(),
				},
			});
			expect(rowCommittedUsdc(closed)).toBe(4.95);
			expect(summarizeLateSettleRows([closed]).openBids).toHaveLength(1);
		},
	);

	it.each(["filled", "canceled"] as const)(
		"%s keeps acquired cost until the holding writer reports terminal",
		(status) => {
			for (const lifecycle of [
				null,
				"unresolved",
				"open",
				"closing",
				"resolving",
				"winner",
				"redeem_pending",
			] as const) {
				const row = boundaryRow({
					status,
					order_id: "boundary-order",
					position_lifecycle: lifecycle,
					attributes: { size_usdc: 4.95, filled_size_usdc: 1.98 },
				});
				if (status === "canceled")
					row.attributes = {
						...row.attributes,
						final_order_observation: finalCancellationObservation(
							row,
							{
								order_id: "boundary-order",
								client_order_id: "boundary-client",
								status: "canceled",
								filled_size_usdc: 1.98,
								total_shares: 2,
								fill_price: 0.99,
								attributes: { realizedFillSource: "clob_associated_trades" },
								submitted_at: new Date(NOW).toISOString(),
							},
							new Date(NOW).toISOString(),
						),
					};
				expect(rowCommittedUsdc(row), String(lifecycle)).toBe(1.98);
				for (const terminal of [
					"redeemed",
					"closed",
					"loser",
					"dust",
					"abandoned",
				] as const) {
					expect(
						rowCommittedUsdc({ ...row, position_lifecycle: terminal }),
					).toBe(0);
				}
				expect(
					rowCommittedUsdc({
						...row,
						attributes: {
							...row.attributes,
							closed_at: new Date(NOW).toISOString(),
						},
					}),
				).toBe(1.98);
			}
		},
	);

	it.each([
		undefined,
		null,
		"",
		" ",
		"unknown",
		0,
		-1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
	])(
		"fails closed for unresolved reservation amount %s, even with a redeemed holding",
		(size) => {
			for (const status of ["pending", "open", "partial"] as const) {
				const row = boundaryRow({
					status,
					position_lifecycle: "redeemed",
					attributes: { size_usdc: size, filled_size_usdc: 1.98 },
				});
				expect(() => rowCommittedUsdc(row)).toThrow("commitment unavailable");
			}
		},
	);

	it("preserves conservative amount fallbacks and definitive no-order release", () => {
		expect(
			rowCommittedUsdc(
				boundaryRow({ status: "filled", attributes: { size_usdc: 4.95 } }),
			),
		).toBe(4.95);
		expect(
			rowCommittedUsdc(
				boundaryRow({ status: "canceled", attributes: { size_usdc: 4.95 } }),
			),
		).toBe(4.95);
		expect(
			rowCommittedUsdc(
				boundaryRow({
					status: "canceled",
					attributes: { size_usdc: 4.95, filled_size_usdc: 0 },
				}),
			),
		).toBe(4.95);
		expect(
			rowCommittedUsdc(boundaryRow({ status: "error", order_id: null })),
		).toBe(4.95);
		expect(
			rowCommittedUsdc(
				boundaryRow({
					status: "error",
					order_id: null,
					attributes: {
						size_usdc: 4.95,
						non_execution_proof: {
							source: "executor_authorize_denied",
							reason: "grant_denied",
							observed_at: new Date(NOW).toISOString(),
						},
					},
				}),
			),
		).toBe(0);
		expect(
			rowCommittedUsdc(
				boundaryRow({ status: "error", position_lifecycle: "redeemed" }),
			),
		).toBe(4.95);
		expect(
			rowCommittedUsdc(
				boundaryRow({
					attributes: { size_usdc: 4.95, filled_size_usdc: 5.94 },
				}),
			),
		).toBe(5.94);
	});

	it.each(["redeemed", "closed_at"] as const)(
		"partial + %s + not_found keeps capacity and ownership until a confirmed cancel",
		async (terminal) => {
			const { c } = client(() => [
				candidate({ refusal: "market_closed", fact: null }),
			]);
			const ledger = memoryLedger();
			const row = boundaryRow({
				status: "partial",
				position_lifecycle: terminal === "redeemed" ? "redeemed" : "closed",
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 1.98,
					token_id: "111",
					...(terminal === "closed_at"
						? { closed_at: new Date(NOW).toISOString() }
						: {}),
				},
			});
			ledger.rows.push(row);
			const v = venue();
			let confirmed = false;
			v.port.getOrder = async () =>
				confirmed
					? {
							found: {
								order_id: "boundary-order",
								client_order_id: "boundary-client",
								status: "canceled",
								filled_size_usdc: 1.98,
								total_shares: 2,
								fill_price: 0.99,
								attributes: { realizedFillSource: "clob_associated_trades" },
								submitted_at: new Date(NOW).toISOString(),
							},
						}
					: { status: "not_found" };
			const d = deps(c, ledger, v);
			expect((await runLateSettleTick(d)).cancelled).toBe(0);
			expect(row.status).toBe("partial");
			expect(rowCommittedUsdc(row)).toBe(4.95);
			expect(d.memory.ownedOrders.has("boundary-order")).toBe(true);
			expect(v.cancelled).toEqual(["boundary-order"]);
			confirmed = true;
			expect((await runLateSettleTick(d)).cancelled).toBe(1);
			expect(row.status).toBe("canceled");
			expect(rowCommittedUsdc(row)).toBe(0);
			expect(v.placed).toHaveLength(0);
		},
	);
});

it.each([0, 1.98])(
	"uses unresolved reservations until authoritative cancellation at %s USDC filled",
	async (filled) => {
		const { c } = client(() => [
			candidate({
				conditionId: "0xprior",
				refusal: "market_closed",
				fact: null,
			}),
			candidate(),
		]);
		const ledger = memoryLedger();
		const prior = boundaryRow({
			fill_id: "late-settle:ev1:0xprior:0.9900",
			status: "partial",
			position_lifecycle: "redeemed",
			attributes: {
				size_usdc: 4.95,
				...(filled > 0 ? { filled_size_usdc: filled } : {}),
				token_id: "prior-token",
			},
		});
		ledger.rows.push(prior);
		const v = venue();
		let confirmed = false;
		v.port.getOrder = async () =>
			confirmed
				? {
						found: {
							order_id: "boundary-order",
							client_order_id: "boundary-client",
							status: "canceled",
							filled_size_usdc: filled,
							...(filled > 0
								? {
										total_shares: 2,
										fill_price: 0.99,
										attributes: {
											realizedFillSource: "clob_associated_trades",
										},
									}
								: { attributes: { sizeMatched: "0" } }),
							submitted_at: new Date(NOW).toISOString(),
						},
					}
				: { status: "not_found" };
		const d = deps(c, ledger, v);
		const first = await runLateSettleTick(d);
		expect(first.cancelled).toBe(0);
		expect(first.placed).toBe(1);
		expect(first.plan?.rows).toContainEqual(
			expect.objectContaining({
				reason: "no_capacity",
				level: 0.995,
			}),
		);
		expect(rowCommittedUsdc(prior)).toBe(4.95);
		confirmed = true;
		const next = await runLateSettleTick(d);
		expect(next.cancelled).toBe(1);
		expect(next.placed).toBe(1);
		expect(rowCommittedUsdc(prior)).toBe(0);
		expect(v.placed.map((intent) => intent.size_usdc)).toEqual([4.95, 4.975]);
	},
);

it("refuses runtime allocation against an unknown unresolved reservation amount", async () => {
	const { c } = client(() => [candidate()]);
	const ledger = memoryLedger();
	ledger.rows.push(
		boundaryRow({
			position_lifecycle: "redeemed",
			attributes: { size_usdc: "", token_id: "111" },
		}),
	);
	const v = venue();
	await expect(runLateSettleTick(deps(c, ledger, v))).rejects.toThrow(
		"commitment unavailable",
	);
	expect(v.placed).toHaveLength(0);
	expect(ledger.rows).toHaveLength(1);
});

describe("terminal cancellation through production writer", () => {
	it.each([
		"zero",
		"partial",
		"full",
		"unknown",
		"wrong_id",
		"wrong_source",
		"positive_then_zero",
	] as const)(
		"preserves the authoritative %s observation and capacity",
		async (kind) => {
			const row = boundaryRow({
				attributes: { size_usdc: 4.95, token_id: "111" },
			});
			const receipt = mapOpenOrderToReceipt(
				{
					id: kind === "wrong_id" ? "another-order" : "boundary-order",
					status: "CANCELED",
					side: "BUY",
					original_size: "5",
					price: "0.99",
					size_matched:
						kind === "unknown"
							? "unavailable"
							: kind === "partial"
								? "2"
								: kind === "full"
									? "5"
									: "0",
					created_at: NOW / 1000,
				},
				kind === "partial" || kind === "full"
					? {
							filledSizeUsdc: kind === "partial" ? 1.98 : 4.95,
							totalShares: kind === "partial" ? 2 : 5,
							fillPrice: 0.99,
							tradeIds: ["authenticated-trade"],
						}
					: undefined,
			);
			if (kind === "positive_then_zero") {
				await writeProductionReceipt(row, {
					client_order_id: row.client_order_id,
					receipt: {
						...receipt,
						status: "partial",
						filled_size_usdc: 1.98,
						total_shares: 2,
						fill_price: 0.99,
						attributes: { realizedFillSource: "clob_associated_trades" },
					},
				});
			}
			const v = venue();
			v.port.getOrder = async () => ({ found: receipt });
			const ledger = memoryLedger();
			ledger.rows.push(row);
			const { c } = client(() => [
				candidate({ refusal: "market_closed", fact: null }),
			]);
			if (kind === "wrong_source") {
				// A placement/cancel acknowledgement is not an authenticated order read.
				await writeProductionReceipt(row, {
					client_order_id: row.client_order_id,
					receipt,
				});
			} else await runLateSettleTick(deps(c, ledger, v));
			const expected = kind === "zero" ? 0 : kind === "partial" ? 1.98 : 4.95;
			expect(rowCommittedUsdc(row)).toBe(expected);
			if (kind === "wrong_id") {
				expect(row.order_id).toBe("boundary-order");
				expect(row.status).toBe("open");
			}
			if (kind === "zero")
				expect(row.attributes?.filled_size_usdc).toBeUndefined();
			if (
				["unknown", "wrong_id", "wrong_source", "positive_then_zero"].includes(
					kind,
				)
			) {
				expect(row.attributes?.final_order_observation).toBeUndefined();
			} else {
				expect(row.attributes?.final_order_observation).toMatchObject({
					source: "venue_get_order",
					order_id: "boundary-order",
					status: "canceled",
					filled_size_usdc: expected,
				});
				row.position_lifecycle = "redeemed";
				expect(rowCommittedUsdc(row)).toBe(0);
			}
			if (kind === "positive_then_zero")
				expect(row.attributes?.filled_size_usdc).toBe(1.98);
		},
	);
	it.each([
		{ source: "data_api" },
		{ order_id: "another-order" },
		{ status: "open" },
		{ fill_evidence: "arbitrary_json" },
		{ observed_at: "" },
		{ filled_size_usdc: null },
		{ filled_size_usdc: -1 },
	])("does not trust malformed saved final JSON %j", async (patch) => {
		const row = boundaryRow({ attributes: { size_usdc: 4.95 } });
		await writeProductionReceipt(row, {
			client_order_id: row.client_order_id,
			observation: "venue_get_order",
			receipt: mapOpenOrderToReceipt({
				id: "boundary-order",
				status: "CANCELED",
				side: "BUY",
				original_size: "5",
				size_matched: "0",
				price: "0.99",
				created_at: NOW / 1000,
			}),
		});
		expect(rowCommittedUsdc(row)).toBe(0);
		row.attributes = {
			...row.attributes,
			final_order_observation: {
				...(row.attributes?.final_order_observation as Record<string, unknown>),
				...patch,
			},
		};
		for (const lifecycle of [null, "redeemed"] as const) {
			row.position_lifecycle = lifecycle;
			expect(rowCommittedUsdc(row)).toBe(4.95);
		}
	});
});

describe("returned event applicability at the real HTTP boundary", () => {
	it.each(["empty", "unsupported", "valid"] as const)(
		"persists and retries %s markets",
		async (kind) => {
			const one = boundaryEvent();
			let reply: unknown = [
				{
					...one,
					markets:
						kind === "empty"
							? []
							: kind === "unsupported"
								? [{ ...one.markets[0], sportsMarketType: "spread" }]
								: one.markets,
				},
			];
			const { provider } = boundaryProvider(() => reply);
			const observations = await provider.readSportsEvents({
				eventIds: ["ev1"],
				observedAtMs: () => NOW,
			});
			if (kind === "valid") {
				expect(observations[0]).toMatchObject({
					conditionId: "0xcond",
					refusal: null,
				});
				return;
			}
			const reason =
				kind === "empty"
					? "event_markets_empty"
					: "event_moneyline_unavailable";
			expect(observations).toEqual([
				expect.objectContaining({
					kind: "unavailable",
					eventId: "ev1",
					refusal: reason,
				}),
			]);
			expect(observations[0]).not.toHaveProperty("conditionId");
			expect(observations[0]).not.toHaveProperty("fact");
			const ledger = memoryLedger();
			ledger.rows.push(boundaryRow());
			const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] =
				[];
			ledger.recordDecision = async (input) => {
				records.push(input);
			};
			const v = venue();
			const d = deps(provider, ledger, v);
			await runLateSettleTick(d);
			await runLateSettleTick({ ...d, now: () => NOW + 601_000 });
			const refusals = records.filter((r) => r.reason === reason);
			expect(refusals).toHaveLength(2);
			expect(refusals[0]?.intent.source_observation).toMatchObject({
				kind: "unavailable",
				eventId: "ev1",
				refusal: reason,
				sourceId: "polymarket-gamma-sports-events",
			});
			expect(refusals[0]?.intent).not.toHaveProperty("condition_id");
			expect(d.memory.processedEvents.has("ev1")).toBe(false);
			expect(v.cancelled).toEqual([]);
			expect(v.placed).toEqual([]);
			reply = [one];
			await runLateSettleTick(d);
			expect(v.placed.length).toBeGreaterThan(0);
		},
	);
	it.each([
		{},
		null,
		[null],
		[{ id: "ev1", slug: "nba", markets: null }],
		[{ ...boundaryEvent(), markets: [{}] }],
		[{ ...boundaryEvent(), score: {} }],
	])(
		"rejects malformed result/market payload %j without an empty success",
		async (reply) => {
			const { provider } = boundaryProvider(() => reply);
			await expect(
				provider.readSportsEvents({
					eventIds: ["ev1"],
					observedAtMs: () => NOW,
				}),
			).rejects.toThrow();
		},
	);
});

describe("ownership repair", () => {
	const canceled = (matched: unknown = "0"): OrderReceipt =>
		mapOpenOrderToReceipt({
			id: "boundary-order",
			status: "CANCELED",
			side: "BUY",
			original_size: "5",
			size_matched: matched as string,
			price: "0.99",
			created_at: NOW / 1000,
		});
	function adapterFor(wire: () => unknown) {
		const adapter = new PolymarketClobAdapter({
			signer: {} as never,
			funderAddress: "0x123" as never,
			creds: { key: "fake", secret: "ZmFrZQ==", passphrase: "fake" },
		});
		Object.assign((adapter as unknown as { client: object }).client, {
			getOrder: async () => wire(),
		});
		return adapter;
	}
	it.each([
		null,
		undefined,
		"",
		" ",
		false,
		[],
		-1,
		"NaN",
		"0x0",
		"0b0",
		"0e0",
	])(
		"refuses absent or malformed wire matched quantity %j",
		async (matched) => {
			const adapter = adapterFor(() => ({
				id: "boundary-order",
				status: "CANCELED",
				side: "BUY",
				original_size: "5",
				size_matched: matched,
				price: "0.99",
			}));
			await expect(adapter.getOrder("boundary-order")).rejects.toThrow();
		},
	);
	it.each([null, "", "bad", "NaN", -1, Number.POSITIVE_INFINITY, "0x1"])(
		"retains canceled recovery for invalid saved positive cost %j",
		(cost) => {
			const row = boundaryRow({
				status: "canceled",
				position_lifecycle: "redeemed",
				attributes: {
					size_usdc: 4.95,
					final_order_observation: {
						source: "venue_get_order",
						order_id: "boundary-order",
						status: "canceled",
						filled_size_usdc: cost,
						observed_at: new Date(NOW).toISOString(),
						fill_evidence: "clob_associated_trades",
					},
				},
			});
			expect(isLedgerRestingOrder(row)).toBe(true);
			expect(rowCommittedUsdc(row)).toBe(4.95);
		},
	);

	it.each(["zero", "partial"] as const)(
		"recovers malformed cancellation through real wire translation then %s",
		async (kind) => {
			let matched: unknown = null;
			const adapter = adapterFor(() => ({
				id: "boundary-order",
				status: "CANCELED",
				side: "BUY",
				original_size: "5",
				size_matched: matched,
				price: "0.99",
				associate_trades: ["trade-1"],
			}));
			Object.assign((adapter as unknown as { client: object }).client, {
				getTrades: async () => [
					{
						id: "trade-1",
						status: "CONFIRMED",
						taker_order_id: "boundary-order",
						size: "2",
						price: "0.99",
						maker_orders: [],
					},
				],
			});
			const ledger = memoryLedger();
			const row = boundaryRow();
			ledger.rows.push(row);
			const v = venue();
			v.port.getOrder = (orderId) => adapter.getOrder(orderId);
			const { c } = client(() => [
				candidate({ refusal: "market_closed", fact: null }),
			]);
			const d = deps(c, ledger, v);
			expect((await runLateSettleTick(d)).cancelled).toBe(0);
			expect(row.status).toBe("open");
			expect(rowCommittedUsdc(row)).toBe(4.95);
			expect(d.memory.ownedOrders.has("boundary-order")).toBe(true);
			await expect(cancelAllLateSettleBids(d)).rejects.toThrow(
				"shutdown unresolved",
			);
			matched = kind === "zero" ? "0" : "2";
			await runLateSettleTick(d);
			expect(row.status).toBe("canceled");
			expect(rowCommittedUsdc(row)).toBe(kind === "zero" ? 0 : 1.98);
			expect(d.memory.orphans.size).toBe(0);
			expect(v.placed).toEqual([]);
		},
	);
	it("rejects a contradictory saved final zero after accepted positive execution", async () => {
		const row = boundaryRow();
		await writeProductionReceipt(row, {
			client_order_id: row.client_order_id,
			receipt: {
				...canceled("2"),
				status: "partial",
				filled_size_usdc: 1.98,
				total_shares: 2,
				fill_price: 0.99,
				attributes: { realizedFillSource: "clob_associated_trades" },
			},
		});
		row.status = "canceled";
		row.attributes = {
			...row.attributes,
			final_order_observation: finalCancellationObservation(
				row,
				canceled(),
				new Date(NOW).toISOString(),
			),
		};
		expect(rowCommittedUsdc(row)).toBe(4.95);
		expect(ledgerCountedIntentUsdc(row)).toBe(4.95);
		expect(isLedgerRestingOrder(row)).toBe(true);
	});

	it("rejects a wire response for another order", async () => {
		const adapter = adapterFor(() => ({
			id: "another-order",
			status: "CANCELED",
			side: "BUY",
			original_size: "5",
			size_matched: "0",
			price: "0.99",
		}));
		await expect(adapter.getOrder("boundary-order")).rejects.toThrow();
	});
	it.each([undefined, "venue_get_order"] as const)(
		"keeps durable identity on a different receipt (%s)",
		async (observation) => {
			const row = boundaryRow();
			await expect(
				writeProductionReceipt(row, {
					client_order_id: row.client_order_id,
					receipt: { ...canceled(), order_id: "another-order" },
					...(observation ? { observation } : {}),
				}),
			).rejects.toThrow();
			expect(row.order_id).toBe("boundary-order");
			await expect(
				productionLedger(row).updateStatus({
					client_order_id: row.client_order_id,
					order_id: "another-order",
					status: "open",
				}),
			).rejects.toThrow();
			expect(row.order_id).toBe("boundary-order");
		},
	);
	it.each(["receipt", "update"] as const)(
		"refuses filled status without final quantity at the %s writer",
		async (path) => {
			const row = boundaryRow();
			const ledger = productionLedger(row);
			if (path === "receipt")
				await expect(
					ledger.markOrderId({
						client_order_id: row.client_order_id,
						receipt: { ...canceled(), status: "filled" },
						observation: "venue_get_order",
					}),
				).rejects.toThrow();
			else
				await expect(
					ledger.updateStatus({
						client_order_id: row.client_order_id,
						status: "canceled",
						final_order_observation: {
							source: "venue_get_order",
							order_id: "another-order",
							status: "canceled",
							filled_size_usdc: 0,
							observed_at: new Date(NOW).toISOString(),
							fill_evidence: "explicit_zero_size_matched",
						},
					}),
				).rejects.toThrow();
			expect(row.status).toBe("open");
			expect(rowCommittedUsdc(row)).toBe(4.95);
		},
	);

	it("accepts explicit wire zero through the actual adapter and writer", async () => {
		const adapter = adapterFor(() => ({
			id: "boundary-order",
			status: "CANCELED",
			side: "BUY",
			original_size: "5",
			size_matched: "0",
			price: "0.99",
		}));
		const result = await adapter.getOrder("boundary-order");
		expect("found" in result).toBe(true);
		if (!("found" in result)) throw new Error("expected exact order");
		const row = boundaryRow({ position_lifecycle: "redeemed" });
		await writeProductionReceipt(row, {
			client_order_id: row.client_order_id,
			receipt: result.found,
			observation: "venue_get_order",
		});
		expect(ledgerCountedIntentUsdc(row)).toBe(0);
	});
	it.each(["unknown", "non_decimal", "regression", "missing_row"] as const)(
		"does not acknowledge durable final accounting on %s",
		async (kind) => {
			const row = boundaryRow({
				attributes: {
					size_usdc: 4.95,
					...(kind === "regression"
						? {
								filled_size_usdc: 1.98,
								realized_fill_source: "clob_associated_trades",
							}
						: {}),
				},
				...(kind === "regression" ? { executed_shares: 2 } : {}),
			});
			if (kind === "missing_row") {
				const db = {
					transaction: async (run: (tx: unknown) => Promise<void>) => run(db),
					execute: async () => [],
					select: () => ({
						from: () => ({ where: () => ({ limit: async () => [] }) }),
					}),
				};
				const ledger = createOrderLedger({
					db: db as never,
					logger: logger() as never,
					resolveExecutionMode: async () => "live",
				});
				await expect(
					ledger.markOrderId({
						client_order_id: row.client_order_id,
						receipt: canceled(),
						observation: "venue_get_order",
					}),
				).rejects.toThrow();
			} else {
				await expect(
					writeProductionReceipt(row, {
						client_order_id: row.client_order_id,
						receipt: canceled(
							kind === "unknown" ? null : kind === "non_decimal" ? "0x0" : "0",
						),
						observation: "venue_get_order",
					}),
				).rejects.toThrow();
				expect(row.status).toBe("open");
				expect(rowCommittedUsdc(row)).toBe(4.95);
			}
		},
	);
	it.each(["native", "shared", "shutdown"] as const)(
		"keeps canceled-without-proof recoverable through %s then accepts exact zero",
		async (path) => {
			const ledger = memoryLedger();
			const row = boundaryRow({
				status: "canceled",
				position_lifecycle: "redeemed",
			});
			ledger.rows.push(row);
			const v = venue();
			let matched: unknown = null;
			v.port.getOrder = async () => ({ found: canceled(matched) });
			const { c } = client(() => []);
			const d = deps(c, ledger, v);
			if (path === "native") {
				await runLateSettleTick(d);
				expect(d.memory.ownedOrders.has("boundary-order")).toBe(true);
				matched = "0";
				await runLateSettleTick(d);
			} else if (path === "shared") {
				// Use the real receipt writer for this public job seam; do not emulate final accounting.
				const run = () =>
					runReconcileOnce({
						ledger: {
							listOpenOrPending: async () => [row],
							markReconcileAttempted: async () => {},
							markSynced: async () => {},
							updateStatus: productionLedger(row).updateStatus,
						} as never,
						getOrderForTenant: async () => ({ found: canceled(matched) }),
						logger: logger() as never,
						metrics: { incr() {} } as never,
						notFoundGraceMs: 0,
					});
				await run();
				expect(rowCommittedUsdc(row)).toBe(4.95);
				matched = "0";
				await run();
			} else {
				await expect(cancelAllLateSettleBids(d)).rejects.toThrow(
					"shutdown unresolved",
				);
				expect(d.memory.orphans.has("boundary-order")).toBe(true);
				matched = "0";
				await expect(cancelAllLateSettleBids(d)).resolves.toBe(1);
			}
			expect(rowCommittedUsdc(row)).toBe(0);
			expect(ledgerCountedIntentUsdc(row)).toBe(0);
			expect(d.memory.orphans.size).toBe(0);
		},
	);
	it.each([1, 2])(
		"never associates %i matching account orders with an unknown submission",
		async (count) => {
			const ledger = memoryLedger();
			const row = boundaryRow({
				status: "pending",
				order_id: null,
				attributes: { size_usdc: 4.95, token_id: "111", limit_price: 0.99 },
			});
			ledger.rows.push(row);
			const v = venue();
			for (let i = 0; i < count; i++)
				v.openOrders.push({
					orderId: `unrelated-${i}`,
					tokenId: "111",
					side: "BUY",
					price: 0.99,
				});
			const { c } = client(() => []);
			const d = deps(c, ledger, v);
			expect(await reconcileAmbiguousPlacements(d, ledger.rows, d.logger)).toBe(
				0,
			);
			await runLateSettleTick({ ...d, memory: createLateSettleMemory() });
			expect(row.order_id).toBeNull();
			expect(rowCommittedUsdc(row)).toBe(4.95);
			expect(v.cancelled).toEqual([]);
			await expect(cancelAllLateSettleBids(d)).rejects.toThrow(
				"shutdown unresolved",
			);
			expect(v.cancelled).toEqual([]);
		},
	);
	it.each(["open", "partial", "error", "canceled"] as const)(
		"keeps %s order recovery independent of closed holding",
		(status) => {
			const row = boundaryRow({
				status,
				position_lifecycle: "redeemed",
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 1.98,
					closed_at: "confirmed",
				},
			});
			expect(ledgerCountedIntentUsdc(row)).toBe(4.95);
			expect(isLedgerRestingOrder(row)).toBe(true);
			expect(summarizeLateSettleRows([row]).openBids).toHaveLength(1);
		},
	);
	it("uses order predicates in actual shared reads and the atomic cap query", async () => {
		const selected: {
			projection: Record<string, unknown> | undefined;
			predicate: SQL;
		}[] = [];
		const db = {
			transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
			execute: async () => [],
			select: (projection?: Record<string, unknown>) => ({
				from: () => ({
					where: (predicate: SQL) => {
						selected.push({ projection, predicate });
						const result = Promise.resolve(
							projection && "sum" in projection ? [{ sum: "0" }] : [],
						);
						return Object.assign(result, {
							orderBy: () => ({ limit: async () => [] }),
							limit: async () => [],
						});
					},
				}),
			}),
			insert: () => ({
				values: () => ({
					onConflictDoNothing: () => ({
						returning: async () => [{ fillId: "new" }],
					}),
				}),
			}),
		};
		const ledger = createOrderLedger({
			db: db as never,
			logger: logger() as never,
			resolveExecutionMode: async () => "live",
		});
		await ledger.listOpenOrPending();
		await ledger.cumulativeIntentForMarketToken(ACCOUNT, "market", "111");
		await ledger.insertPending({
			billing_account_id: ACCOUNT,
			created_by_user_id: "user-1",
			target_id: lateSettleTargetId("0.9900"),
			fill_id: "new",
			observed_at: new Date(NOW),
			intent: {
				provider: "polymarket",
				market_id: "market",
				outcome: "A",
				side: "BUY",
				size_usdc: 4.95,
				limit_price: 0.99,
				client_order_id: "new",
				attributes: { token_id: "111" },
			},
			max_market_intent_usdc: 10,
		});
		await ledger.hasOpenForMarket({
			billing_account_id: ACCOUNT,
			target_id: "target",
			market_id: "market",
			token_id: "111",
		});
		await ledger.findOpenForMarket({
			billing_account_id: ACCOUNT,
			target_id: "target",
			market_id: "market",
			token_id: "111",
		});
		// Exact operation lookup and unresolved-slot admission now share the
		// existing lock with capacity. No holding lifecycle can bypass them.
		const slot = selected.find(
			(query) =>
				query.projection &&
				"fillId" in query.projection &&
				new PgDialect()
					.sqlToQuery(query.predicate)
					.sql.includes("final_order_observation"),
		);
		expect(slot).toBeDefined();
		if (!slot) throw new Error("missing unresolved slot query");
		const admission = new PgDialect().sqlToQuery(slot.predicate);
		expect(admission.params).toContain(ACCOUNT);
		expect(admission.params).toContain(lateSettleTargetId("0.9900"));
		expect(admission.params).toContain("market");
		expect(admission.params).toContain("111");
		expect(admission.sql).toContain("'canceled'");
		expect(admission.sql).toContain("non_execution_proof");
		for (const query of selected) {
			const sql = new PgDialect().sqlToQuery(query.predicate).sql;
			expect(sql).not.toContain('"position_lifecycle"');
			expect(sql).not.toContain("closed_at");
			if (query.projection && "sum" in query.projection) {
				const amount = new PgDialect().sqlToQuery(
					query.projection.sum as SQL,
				).sql;
				expect(amount).toContain('"position_lifecycle"');
				expect(amount).not.toContain("closed_at");
			}
		}
	});
});

describe("terminal authority regression controls", () => {
	it.each([
		undefined,
		null,
		"",
		" ",
		"0x1",
		"1e0",
		"NaN",
		"Infinity",
		-1,
		{},
		"0",
	])(
		"keeps malformed matched POST accounting recoverable: %s",
		async (makingAmount) => {
			const row = boundaryRow({ order_id: null });
			const receipt = mapOrderResponseToReceipt(
				{
					success: true,
					orderID: "boundary-order",
					status: "matched",
					makingAmount,
					takingAmount: "2",
				},
				{ client_order_id: row.client_order_id, side: "BUY" } as OrderIntent,
			);
			expect(receipt.order_id).toBe("boundary-order");
			expect(receipt.status).toBe("open");
			expect(receipt.filled_size_usdc).toBe(0);
			await writeProductionReceipt(row, {
				client_order_id: row.client_order_id,
				receipt,
			});
			expect(row.order_id).toBe("boundary-order");
			expect(isLedgerRestingOrder(row)).toBe(true);
			expect(ledgerCountedIntentUsdc(row)).toBe(4.95);
		},
	);
	it.each([false, true])(
		"accepts coherent POST accounting; filled=%s",
		async (filled) => {
			const row = boundaryRow({ order_id: null });
			const receipt = mapOrderResponseToReceipt(
				{
					success: true,
					orderID: "boundary-order",
					status: filled ? "matched" : "live",
					makingAmount: filled ? "1.98" : "0",
					takingAmount: filled ? "2" : "0",
				},
				{ client_order_id: row.client_order_id, side: "BUY" } as OrderIntent,
			);
			await writeProductionReceipt(row, {
				client_order_id: row.client_order_id,
				receipt,
			});
			expect(row.status).toBe(filled ? "filled" : "open");
			expect(ledgerCountedIntentUsdc(row)).toBe(filled ? 1.98 : 4.95);
		},
	);
	it.each(
		(["filled", "canceled"] as const).flatMap((status) =>
			(["shared", "native", "shutdown"] as const).flatMap((path) =>
				(
					[
						"decreasing",
						"missing",
						"incoherent",
						"corrected_spend_higher",
						"corrected_spend_lower",
						"increasing_lower_spend",
						"wrong_identity",
						"wrong_fill_source",
						"zero",
						"unknown",
						"identical",
						"increasing",
					] as const
				).map((kind) => ({ status, path, kind })),
			),
		),
	)(
		"validates locked $status accounting through $path: $kind",
		async ({ status, path, kind }) => {
			const row = boundaryRow({
				status: "partial",
				executed_shares: 2,
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 0.98,
					realized_fill_source: "clob_associated_trades",
				},
			});
			const accepted = [
				"identical",
				"increasing",
				"corrected_spend_higher",
				"corrected_spend_lower",
			].includes(kind);
			const shares =
				kind === "zero"
					? 0
					: kind === "decreasing"
						? 1
						: kind === "increasing" || kind === "increasing_lower_spend"
							? 3
							: 2;
			const cost =
				kind === "zero" || kind === "unknown"
					? 0
					: kind === "corrected_spend_lower" ||
							kind === "increasing_lower_spend"
						? 0.97
						: kind === "identical"
							? 0.98
							: kind === "increasing"
								? 1.47
								: 0.99;
			const receipt: OrderReceipt = {
				order_id:
					kind === "wrong_identity" ? "another-order" : "boundary-order",
				client_order_id: row.client_order_id,
				status,
				filled_size_usdc: cost,
				...(kind === "missing" || kind === "unknown"
					? {}
					: {
							total_shares: shares,
							fill_price:
								kind === "zero"
									? 0.49
									: kind === "incoherent"
										? 0.1
										: cost / shares,
						}),
				submitted_at: new Date(NOW).toISOString(),
				attributes: {
					realizedFillSource:
						kind === "wrong_fill_source" ? "unknown" : "clob_associated_trades",
					...(kind === "zero" ? { sizeMatched: "0" } : {}),
				},
			};
			const ledger = memoryLedger();
			ledger.rows.push(row);
			const v = venue();
			v.port.getOrder = async () => ({ found: receipt });
			const { c } = client(() => [
				candidate({ refusal: "market_closed", fact: null }),
			]);
			const d = deps(c, ledger, v);
			if (path === "shared") {
				await runReconcileOnce({
					ledger: {
						listOpenOrPending: async () => [row],
						markReconcileAttempted: async () => {},
						markSynced: async () => {},
						updateStatus: productionLedger(row).updateStatus,
					} as never,
					getOrderForTenant: async () => ({ found: receipt }),
					logger: logger() as never,
					metrics: { incr() {} } as never,
					notFoundGraceMs: 0,
				});
			} else if (path === "native") {
				await runLateSettleTick(d);
				await runLateSettleTick(d);
				expect(d.memory.ownedOrders.has("boundary-order")).toBe(!accepted);
			} else {
				if (accepted) await expect(cancelAllLateSettleBids(d)).resolves.toBe(1);
				else
					await expect(cancelAllLateSettleBids(d)).rejects.toThrow(
						"shutdown unresolved",
					);
				expect(d.memory.orphans.has("boundary-order")).toBe(!accepted);
			}
			expect(row.order_id).toBe("boundary-order");
			expect(row.status).toBe(accepted ? status : "partial");
			expect(row.executed_shares).toBe(accepted ? shares : 2);
			expect(row.attributes?.filled_size_usdc).toBe(accepted ? cost : 0.98);
			expect(ledgerCountedIntentUsdc(row)).toBe(accepted ? cost : 4.95);
			expect(isLedgerRestingOrder(row)).toBe(!accepted);
			if (!accepted)
				expect(row.attributes?.final_order_observation).toBeUndefined();
		},
	);
	it.each(["filled", "canceled"] as const)(
		"rechecks cumulative shares inside the locked writer after a stale caller read: %s",
		async (status) => {
			const row = boundaryRow({
				status: "partial",
				executed_shares: 2,
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 0.98,
					realized_fill_source: "clob_associated_trades",
				},
			});
			await runReconcileOnce({
				ledger: {
					listOpenOrPending: async () => [row],
					markReconcileAttempted: async () => {},
					markSynced: async () => {},
					updateStatus: async (
						input: Parameters<
							ReturnType<typeof productionLedger>["updateStatus"]
						>[0],
					) => {
						// A newer accepted fill lands after getOrder but before FOR UPDATE.
						Object.assign(row, { executed_shares: 3 });
						row.attributes = { ...row.attributes, filled_size_usdc: 1.47 };
						await productionLedger(row).updateStatus(input);
					},
				} as never,
				getOrderForTenant: async () => ({
					found: {
						order_id: "boundary-order",
						client_order_id: row.client_order_id,
						status,
						total_shares: 2,
						filled_size_usdc: 0.97,
						fill_price: 0.485,
						submitted_at: new Date(NOW).toISOString(),
						attributes: { realizedFillSource: "clob_associated_trades" },
					},
				}),
				logger: logger() as never,
				metrics: { incr() {} } as never,
				notFoundGraceMs: 0,
			});
			expect(row.status).toBe("partial");
			expect(row.executed_shares).toBe(3);
			expect(row.attributes?.filled_size_usdc).toBe(1.47);
			expect(row.attributes?.final_order_observation).toBeUndefined();
			expect(ledgerCountedIntentUsdc(row)).toBe(4.95);
		},
	);
	it("refuses an unaccounted filled update at the public writer", async () => {
		const row = boundaryRow();
		await expect(
			productionLedger(row).updateStatus({
				client_order_id: row.client_order_id,
				order_id: "boundary-order",
				status: "filled",
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		expect(row.status).toBe("open");
		expect(ledgerCountedIntentUsdc(row)).toBe(4.95);
	});
});

// Preserved causal regression: stop state survives a recovering outcome ratio.
it.each([false, true])(
	"cont-tail-latch-required restart=%s",
	async (restart) => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const decisions: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] =
			[];
		ledger.recordDecision = async (input) => {
			decisions.push(input);
		};
		const resolvedRow = (i: number) =>
			boundaryRow({
				fill_id: `late-settle:old-${i}:condition-${i}:0.9900`,
				client_order_id: `old-client-${i}`,
				order_id: `old-order-${i}`,
				status: "filled",
				position_lifecycle: i === 0 ? "loser" : "redeemed",
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 4.95,
					token_id: `old-token-${i}`,
				},
			});
		for (let i = 0; i < 199; i++) ledger.rows.push(resolvedRow(i));
		const v = venue();
		const d = deps(c, ledger, v);
		d.readTailHistory = async () => ({
			entered: ledger.rows.length,
			toZero: 1,
		});
		const first = await runLateSettleTick(d);
		expect(first.placed).toBe(0);
		expect(first.plan?.rows.some((r) => r.reason === "tail_stop")).toBe(true);
		ledger.rows.push(resolvedRow(199), resolvedRow(200));
		const next = await runLateSettleTick({
			...d,
			memory: restart ? createLateSettleMemory() : d.memory,
		});
		console.log(
			"CONT_TAIL_OBSERVED",
			JSON.stringify({
				restart,
				assignment: d.assignment.assignmentId,
				firstPlaced: first.placed,
				ratioBefore: 1 / 199,
				ratioAfter: 1 / 201,
				secondPlaced: next.placed,
				durableTailDecisions: decisions.filter((r) => r.reason === "tail_stop")
					.length,
			}),
		);
		expect(next.placed).toBe(0);
	},
);

describe("assignment stop storage boundary", () => {
	it("preserves native identity and requires an explicit configured successor", () => {
		const native = resolveLateSettleLane("candidate-a", {
			"candidate-a": {
				billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
				config: { allocatedCashUsdc: 100, tailStopRate: 0.005 },
			},
		});
		expect(native.ok && native.assignmentId).toBe(
			"late-settle:candidate-a:cbc751e0-e86f-48bb-9655-891e2be67ba5:v0",
		);
		const next = resolveLateSettleLane("test", {
			test: {
				billingAccountId: ACCOUNT,
				assignmentId: "explicit-successor",
				config: { allocatedCashUsdc: 100, tailStopRate: 0.005 },
			},
		});
		expect(next.ok && next.assignmentId).toBe("explicit-successor");
		// This proves identity selection, not human deployment approval.
	});

	it("bounds storage and clamps historical evidence to tenant, owner, algorithm and assignment", async () => {
		const query = new PgDialect().sqlToQuery(
			lateSettleStopExistsStatement(
				{ billingAccountId: ACCOUNT, createdByUserId: "user-1" },
				"assignment-1",
			),
		);
		expect(query.sql).toContain("EXISTS");
		expect(query.sql).not.toContain("decided_at");
		expect(query.sql).not.toContain("canonical_input");
		expect(query.params).toContain(ACCOUNT);
		expect(query.params).toContain("user-1");
		expect(query.params).toContain("assignment-1");
		const calls: string[] = [];
		const db = {
			transaction: async (run: (tx: unknown) => unknown) =>
				run({
					execute: async (statement: SQL) => {
						calls.push(new PgDialect().sqlToQuery(statement).sql);
						return [{ stopped: true }];
					},
				}),
		};
		const read = createLateSettleStopReader(db as never, {
			billingAccountId: ACCOUNT,
			createdByUserId: "user-1",
		});
		expect(await read("assignment-1")).toBe(true);
		expect(calls).toHaveLength(2);
		expect(calls[0]).toContain("1000ms");
	});
});

describe("durable assignment entry stop", () => {
	function history(ledger: ReturnType<typeof memoryLedger>, count: number) {
		for (let i = 0; i < count; i++)
			ledger.rows.push(
				boundaryRow({
					fill_id: `late-settle:history-${i}:condition-${i}:0.9900`,
					client_order_id: `history-${i}`,
					order_id: `history-order-${i}`,
					status: "filled",
					position_lifecycle: i === 0 ? "loser" : "redeemed",
					attributes: {
						size_usdc: 4.95,
						filled_size_usdc: 4.95,
						token_id: `history-token-${i}`,
					},
				}),
			);
	}

	it("latches an empty scan with full lineage, then refuses after restart and ratio recovery", async () => {
		let found = false;
		const { c } = client(() => (found ? [candidate()] : []));
		const ledger = memoryLedger();
		history(ledger, 199);
		const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] = [];
		ledger.recordDecision = async (input) => {
			records.push(input);
		};
		const v = venue();
		const d = deps(c, ledger, v);
		d.readTailHistory = async () => ({
			entered: ledger.rows.length,
			toZero: 1,
		});
		await runLateSettleTick(d);
		const marker = records.find(
			(r) => r.fill_id === `late-settle:tail-stop:${assignment.assignmentId}`,
		);
		expect(marker?.reason).toBe("tail_stop");
		expect(marker?.lineage?.assignment_id).toBe(assignment.assignmentId);
		expect(marker?.input_snapshot).toBeDefined();
		expect(marker?.intent?.run_facts).toBeDefined();
		ledger.rows.push(
			...[199, 200].map((i) =>
				boundaryRow({
					fill_id: `late-settle:history-${i}:condition-${i}:0.9900`,
					client_order_id: `history-${i}`,
					status: "filled",
					position_lifecycle: "redeemed",
					attributes: { size_usdc: 0, filled_size_usdc: 0 },
				}),
			),
		);
		found = true;
		expect(
			(await runLateSettleTick({ ...d, memory: createLateSettleMemory() }))
				.placed,
		).toBe(0);
		expect(v.placed).toHaveLength(0);
	});

	it.each(["missing", "failed", "malformed"])(
		"holds entries closed on %s read and keeps fill observation",
		async (kind) => {
			const { c } = client(() => [candidate()]);
			const ledger = memoryLedger();
			ledger.rows.push(
				boundaryRow({
					status: "filled",
					position_lifecycle: "redeemed",
					attributes: { size_usdc: 0, filled_size_usdc: 0 },
				}),
			);
			const v = venue();
			const d = deps(c, ledger, v);
			const readAssignmentStop =
				kind === "missing"
					? undefined
					: async () => {
							if (kind === "failed") throw new Error("read down");
							return undefined as unknown as boolean;
						};
			const { readAssignmentStop: _read, ...withoutRead } = d;
			const result = await runLateSettleTick({
				...withoutRead,
				...(readAssignmentStop ? { readAssignmentStop } : {}),
			});
			expect(result.placed).toBe(0);
			expect(result.fillsObserved).toBeGreaterThan(0);
			expect(v.placed).toHaveLength(0);
		},
	);

	it("retries a failed first marker even when the ratio later falls, then survives restart", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		history(ledger, 199);
		let fail = true;
		const records: Parameters<LateSettleLedgerPort["recordDecision"]>[0][] = [];
		ledger.recordDecision = async (input) => {
			if (fail && input.fill_id.includes(":tail-stop:"))
				throw new Error("write down");
			records.push(input);
		};
		const v = venue();
		const d = deps(c, ledger, v);
		d.readTailHistory = async () => ({
			entered: ledger.rows.length,
			toZero: 1,
		});
		expect((await runLateSettleTick(d)).placed).toBe(0);
		expect(d.memory.pendingAssignmentStops.has(assignment.assignmentId)).toBe(
			true,
		);
		// These are real extra resolved conditions in the port's ledger, not invented counts.
		ledger.rows.push(
			...[199, 200].map((i) =>
				boundaryRow({
					fill_id: `late-settle:history-${i}:condition-${i}:0.9900`,
					client_order_id: `history-${i}`,
					status: "filled",
					position_lifecycle: "redeemed",
					attributes: { size_usdc: 0, filled_size_usdc: 0 },
				}),
			),
		);
		fail = false;
		expect((await runLateSettleTick(d)).placed).toBe(0);
		expect(
			records.some(
				(r) => r.fill_id.includes(":tail-stop:") && r.reason === "tail_stop",
			),
		).toBe(true);
		expect(
			(await runLateSettleTick({ ...d, memory: createLateSettleMemory() }))
				.placed,
		).toBe(0);
	});

	it("a historical non-marker stop blocks entry and still reconciles an owned order", async () => {
		const source = candidate();
		const { c } = client(() => [{ ...source, refusal: "market_closed" }]);
		const ledger = memoryLedger();
		ledger.rows.push(
			boundaryRow({
				target_id: lateSettleTargetId("0.9900"),
				fill_id: "late-settle:ev1:0xcond:0.9900",
				status: "open",
				order_id: "old-order",
				attributes: {
					size_usdc: 4.95,
					token_id: source.winningTokenId,
					limit_price: 0.99,
				},
			}),
		);
		const v = venue();
		const d = deps(c, ledger, v);
		await ledger.recordDecision({
			target_id: lateSettleTargetId("evaluation"),
			fill_id: "historical-decision",
			reason: "tail_stop",
			outcome: "skipped",
			intent: {},
			receipt: null,
			decided_at: new Date(NOW),
			lineage: { assignment_id: assignment.assignmentId } as never,
		});
		v.port.getOrder = async () => ({
			found: {
				order_id: "old-order",
				client_order_id: ledger.rows[0]?.client_order_id ?? "old-client",
				status: "canceled",
				total_shares: 0,
				filled_size_usdc: 0,
				submitted_at: new Date(NOW).toISOString(),
				attributes: { sizeMatched: "0" },
			},
		});
		const result = await runLateSettleTick({
			...d,
			memory: createLateSettleMemory(),
		});
		expect(result.placed).toBe(0);
		expect(v.cancelled).toContain("old-order");
		expect(result.cancelled).toBe(1);
	});

	it("successor identity clears only predecessor scope, keeps current risk and executor grants", async () => {
		const { c } = client(() => [candidate()]);
		const ledger = memoryLedger();
		const v = venue();
		const d = deps(c, ledger, v);
		const readAssignmentStop = async (id: string) =>
			id === assignment.assignmentId;
		expect((await runLateSettleTick({ ...d, readAssignmentStop })).placed).toBe(
			0,
		);
		const successor = {
			...assignment,
			assignmentId: "explicit-reviewed-config-successor",
		};
		expect(
			(
				await runLateSettleTick({
					...d,
					readAssignmentStop,
					assignment: successor,
					memory: createLateSettleMemory(),
				})
			).placed,
		).toBe(2);
		const risky = memoryLedger();
		history(risky, 199);
		const riskVenue = venue();
		const riskDeps = deps(c, risky, riskVenue);
		riskDeps.readTailHistory = async () => ({ entered: 199, toZero: 1 });
		expect(
			(
				await runLateSettleTick({
					...riskDeps,
					assignment: successor,
					readAssignmentStop: async () => false,
				})
			).placed,
		).toBe(0);
		const deniedLedger = memoryLedger();
		const deniedVenue = venue();
		let authorizationCalls = 0;
		deniedVenue.port.placeBuy = async () => {
			authorizationCalls += 1;
			const error = new Error("scope_missing");
			error.name = "TradeAuthorizationError";
			throw error;
		};
		const denied = deps(c, deniedLedger, deniedVenue);
		expect(
			(await runLateSettleTick({ ...denied, assignment: successor })).placed,
		).toBe(0);
		expect(deniedVenue.placed).toHaveLength(0);
		expect(authorizationCalls).toBe(2);
		// Identity independence is runtime proof only; this test cannot approve a deployment.
	});
});

describe("live3 causal tail repair", () => {
	it.each([false, true])(
		"filled disagreement survives processed event and restart=%s",
		async (restart) => {
			const source = candidate();
			const other = candidate({
				conditionId: "other",
				fact: { ...source.fact!, eventId: "other-event", winnerTokenId: "333" },
				winningTokenId: "333",
			});
			let changed = false;
			const { c } = client(() =>
				changed
					? [
							{ ...source, fact: { ...source.fact!, winnerTokenId: "222" } },
							other,
						]
					: [source],
			);
			const reads: string[][] = [];
			const read = c.readSportsEvents;
			c.readSportsEvents = async (p) => {
				reads.push([...p.eventIds]);
				return (await read(p)).filter(
					(o) =>
						"fact" in o &&
						o.fact !== null &&
						p.eventIds.includes(o.fact.eventId),
				);
			};
			c.listMoneylineEvents = async () => ({
				events: [
					{ eventId: "ev1", eventSlug: "nba-a-b", ended: true, live: false },
					{
						eventId: "other-event",
						eventSlug: "other",
						ended: true,
						live: false,
					},
				],
				marketsReturned: 2,
				pageSaturated: false,
			});
			const ledger = memoryLedger();
			ledger.rows.push(
				boundaryRow({
					target_id: lateSettleTargetId("0.9900"),
					fill_id: "late-settle:ev1:0xcond:0.9900",
					status: "filled",
					position_lifecycle: "open",
					attributes: {
						size_usdc: 4.95,
						filled_size_usdc: 4.95,
						token_id: "111",
					},
				}),
			);
			const v = venue();
			const d = deps(c, ledger, v);
			d.memory.processedEvents.add("ev1");
			changed = true;
			const result = await runLateSettleTick({
				...d,
				memory: restart ? createLateSettleMemory() : d.memory,
			});
			expect(reads[0]).toContain("ev1");
			expect(result.placed).toBe(0);
			expect(await d.readAssignmentStop(assignment.assignmentId)).toBe(true);
		},
	);
	it.each([0, 1])(
		"200 old wins cannot dilute today's payout=%s (matched control)",
		async (payout) => {
			const { c } = client(() => [candidate()]);
			const ledger = memoryLedger();
			for (let i = 0; i < 201; i++)
				ledger.rows.push(
					boundaryRow({
						target_id: lateSettleTargetId("0.9900"),
						fill_id: `late-settle:old-${i}:condition-${i}:0.9900`,
						status: "filled",
						position_lifecycle: i === 200 ? "loser" : "redeemed",
						attributes: {
							size_usdc: 4.95,
							filled_size_usdc: 4.95,
							token_id: `token-${i}`,
						},
					}),
				);
			const v = venue();
			const d = deps(c, ledger, v);
			const result = await runLateSettleTick({
				...d,
				readTailHistory: async () =>
					summarizeLateSettleTailFacts(
						Array.from({ length: 201 }, (_, i) => ({
							conditionId: `condition-${i}`,
							tokenId: `token-${i}`,
							payout: i === 200 ? payout : 1,
							resolvedAtMs: i === 200 ? NOW - 1000 : NOW - TAIL_WINDOW_MS - 1,
							authoritative: true,
							protocol: "ctf",
						})),
						true,
						NOW,
					),
			});
			expect(result.placed).toBe(payout === 0 ? 0 : 2);
			expect(await d.readAssignmentStop(assignment.assignmentId)).toBe(
				payout === 0,
			);
		},
	);
});

describe("live3 complete trailing history", () => {
	const fact = (
		overrides: Partial<
			Parameters<typeof summarizeLateSettleTailFacts>[0][number]
		> = {},
	) => ({
		conditionId: "condition",
		tokenId: "token",
		payout: 1,
		resolvedAtMs: NOW - 1000,
		authoritative: true,
		protocol: "ctf" as const,
		...overrides,
	});
	it("deduplicates duplicate executions and two levels; old wins do not dilute today's loss", () => {
		const old = Array.from({ length: 200 }, (_, i) =>
			fact({ conditionId: `old-${i}`, resolvedAtMs: NOW - TAIL_WINDOW_MS - 1 }),
		);
		const loss = fact({ payout: 0 });
		expect(
			summarizeLateSettleTailFacts([...old, loss, loss], true, NOW),
		).toEqual({ entered: 1, toZero: 1 });
		expect(summarizeLateSettleTailFacts([fact(), fact()], true, NOW)).toEqual({
			entered: 1,
			toZero: 0,
		});
		expect(
			summarizeLateSettleTailFacts(
				[fact(), fact({ tokenId: "other", payout: 0.5 })],
				true,
				NOW,
			),
		).toEqual({ entered: 1, toZero: 1 });
	});
	it.each([
		[-1, 0],
		[0, 1],
		[1, 1],
	])("30-day lower boundary offset %s ms counts %s", (offset, count) => {
		expect(
			summarizeLateSettleTailFacts(
				[fact({ resolvedAtMs: NOW - TAIL_WINDOW_MS + offset })],
				true,
				NOW,
			),
		).toEqual({ entered: count, toZero: 0 });
	});
	it.each([0, 0.5, 1])(
		"actual payout %s controls loss, not lifecycle",
		(payout) => {
			expect(
				summarizeLateSettleTailFacts([fact({ payout })], true, NOW),
			).toEqual({ entered: 1, toZero: payout < 1 ? 1 : 0 });
		},
	);
	it.each([
		{ payout: null },
		{ resolvedAtMs: null },
		{ resolvedAtMs: NOW + 1 },
		{ resolvedAtMs: NaN },
		{ payout: NaN },
		{ payout: -1 },
		{ payout: 1.1 },
		{ authoritative: false },
		{ protocol: null },
	])("unknown or unsupported outcome refuses: %j", (override) => {
		expect(
			summarizeLateSettleTailFacts([fact(override)], true, NOW),
		).toBeNull();
		expect(summarizeLateSettleTailFacts([fact()], true, NOW)).toEqual({
			entered: 1,
			toZero: 0,
		});
	});
	it("refuses incomplete, saturated and conflicting history", () => {
		expect(summarizeLateSettleTailFacts([], false, NOW)).toBeNull();
		expect(
			summarizeLateSettleTailFacts(
				Array.from({ length: 1001 }, () => fact()),
				true,
				NOW,
			),
		).toBeNull();
		expect(
			summarizeLateSettleTailFacts([fact(), fact({ payout: 0 })], true, NOW),
		).toBeNull();
		expect(
			summarizeLateSettleTailFacts(
				[fact(), fact({ tokenId: "other", resolvedAtMs: NOW - 1 })],
				true,
				NOW,
			),
		).toBeNull();
	});
	it("SQL clamps actual execution history to account, owner and family across assignments", () => {
		const query = new PgDialect().sqlToQuery(
			lateSettleTailHistoryStatement({
				billingAccountId: ACCOUNT,
				createdByUserId: "user-1",
			}),
		);
		expect(query.params).toContain(ACCOUNT);
		expect(query.params).toContain("user-1");
		expect(query.sql).toContain("algorithm_id = 'poly.late-settle'");
		expect(query.sql).toContain("shares,0) > 0");
		expect(query.sql).not.toContain("position_lifecycle");
		expect(query.sql).not.toContain("assignment_id");
		expect(query.sql).toContain("GROUP BY");
		expect(query.params).toContain(1001);
	});
	it("production translation never promotes cached observation time or lifecycle to payout history", async () => {
		let returned: unknown[] = [];
		const statements: string[] = [];
		const db = {
			transaction: async (run: (tx: unknown) => unknown) =>
				run({
					execute: async (statement: SQL) => {
						statements.push(new PgDialect().sqlToQuery(statement).sql);
						return returned;
					},
				}),
		};
		const read = createLateSettleTailHistoryReader(db as never, {
			billingAccountId: ACCOUNT,
			createdByUserId: "user-1",
		});
		expect(await read(NOW)).toEqual({ entered: 0, toZero: 0 });
		returned = [
			{
				condition_id: "condition",
				token_id: "token",
				payout: "1",
				physical_rows: 1,
				resolved_at: new Date(NOW - 1),
			},
		];
		expect(await read(NOW)).toBeNull();
		returned = [
			{
				condition_id: "condition",
				token_id: "token",
				payout: "0.5",
				physical_rows: 2,
			},
		];
		expect(await read(NOW)).toBeNull();
		expect(statements[0]).toContain("1000ms");
	});
	it.each([
		"missing",
		"failed",
		"incomplete",
		"malformed",
		"empty-noncanary",
		"empty-canary",
		"healthy",
	])("runtime history %s retains reconciliation", async (kind) => {
		const source = candidate();
		const { c } = client(() => [
			{ ...source, refusal: "market_closed" },
			candidate({
				conditionId: "other",
				winningTokenId: "333",
				fact: { ...source.fact!, eventId: "other-event", winnerTokenId: "333" },
			}),
		]);
		const ledger = memoryLedger();
		ledger.rows.push(
			boundaryRow({
				target_id: lateSettleTargetId("0.9900"),
				fill_id: "late-settle:ev1:0xcond:0.9900",
				status: "open",
				order_id: "boundary-order",
				attributes: { size_usdc: 4.95, token_id: "111", limit_price: 0.99 },
			}),
		);
		const v = venue();
		const d = deps(c, ledger, v);
		const lg = logger();
		const { readTailHistory: _, ...without } = d;
		const result = await runLateSettleTick({
			...without,
			logger: lg as never,
			assignment: {
				...assignment,
				config: {
					...assignment.config,
					diagnosticCanary: kind === "empty-canary",
				},
			},
			...(kind === "missing"
				? {}
				: {
						readTailHistory: async () => {
							if (kind === "failed") throw new Error("history down");
							if (kind === "incomplete") return null;
							if (kind === "malformed") return { entered: 1, toZero: 2 };
							return kind.startsWith("empty")
								? { entered: 0, toZero: 0 }
								: { entered: 1, toZero: 0 };
						},
					}),
		});
		const tick = lg.lines.find((line) => "tail_entered" in line);
		expect(tick).toMatchObject({
			tail_entered: kind.startsWith("empty")
				? 0
				: kind === "healthy"
					? 1
					: null,
			tail_to_zero: kind.startsWith("empty") || kind === "healthy" ? 0 : null,
		});
		if (kind === "empty-noncanary")
			expect(tick).toMatchObject({
				decision_status: "blocked",
				decision_reason: "empty_tail_history_requires_canary",
			});
		expect(v.cancelled).toContain("boundary-order");
		expect(result.cancelled).toBe(1);
		expect(result.placed).toBe(
			kind === "healthy" || kind === "empty-canary" ? 2 : 0,
		);
	});
	it.each(["filled", "partial", "canceled"] as const)(
		"durable %s execution monitors changed winner before unrelated entry",
		async (status) => {
			const source = candidate();
			const changed = {
				...source,
				winningTokenId: "222",
				fact: { ...source.fact!, winnerTokenId: "222" },
			};
			const { c } = client(() => [
				changed,
				candidate({
					conditionId: "other",
					winningTokenId: "333",
					fact: {
						...source.fact!,
						eventId: "other-event",
						winnerTokenId: "333",
					},
				}),
			]);
			const ledger = memoryLedger();
			const row = boundaryRow({
				target_id: lateSettleTargetId("0.9900"),
				fill_id: "late-settle:ev1:0xcond:0.9900",
				status,
				position_lifecycle: "open",
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 1.98,
					token_id: "111",
				},
			});
			if (status === "canceled")
				row.attributes = {
					...row.attributes,
					final_order_observation: finalCancellationObservation(
						row,
						{
							order_id: row.order_id!,
							client_order_id: row.client_order_id,
							status: "canceled",
							filled_size_usdc: 1.98,
							total_shares: 2,
							fill_price: 0.99,
							attributes: { realizedFillSource: "clob_associated_trades" },
							submitted_at: new Date(NOW).toISOString(),
						},
						new Date(NOW).toISOString(),
					),
				};
			ledger.rows.push(row);
			const v = venue();
			const d = deps(c, ledger, v);
			d.memory.processedEvents.add("ev1");
			expect((await runLateSettleTick(d)).placed).toBe(0);
			expect(await d.readAssignmentStop(assignment.assignmentId)).toBe(true);
			expect(
				(await runLateSettleTick({ ...d, memory: createLateSettleMemory() }))
					.placed,
			).toBe(0);
		},
	);
	it("rejected non-entry is not an entered identity; healthy filled identity still admits unrelated entry", async () => {
		for (const entered of [false, true]) {
			const source = candidate();
			const { c } = client(() => [
				source,
				candidate({
					conditionId: "other",
					winningTokenId: "333",
					fact: {
						...source.fact!,
						eventId: "other-event",
						winnerTokenId: "333",
					},
				}),
			]);
			const ledger = memoryLedger();
			ledger.rows.push(
				boundaryRow({
					target_id: lateSettleTargetId("0.9900"),
					fill_id: "late-settle:ev1:0xcond:0.9900",
					status: entered ? "filled" : "error",
					order_id: entered ? "boundary-order" : null,
					position_lifecycle: entered ? "open" : null,
					attributes: {
						size_usdc: 4.95,
						filled_size_usdc: entered ? 1.98 : 0,
						token_id: entered ? "111" : "222",
						...(!entered
							? {
									non_execution_proof: {
										source: "venue_explicit_rejection",
										observed_at: new Date(NOW).toISOString(),
										reason: "rejected",
									},
								}
							: {}),
					},
				}),
			);
			const v = venue();
			const d = deps(c, ledger, v);
			expect(summarizeLateSettleRows(ledger.rows).monitored.length).toBe(
				entered ? 1 : 0,
			);
			expect((await runLateSettleTick(d)).placed).toBeGreaterThan(0);
			expect(await d.readAssignmentStop(assignment.assignmentId)).toBe(false);
		}
	});
});

describe("live3 monitor completeness", () => {
	it("bounds durable monitoring and refuses incomplete coverage before other entry", async () => {
		const source = candidate();
		const { c } = client(() => []);
		const ledger = memoryLedger();
		for (let i = 0; i < 21; i++)
			ledger.rows.push(
				boundaryRow({
					target_id: lateSettleTargetId("0.9900"),
					fill_id: `late-settle:owned-${i}:condition-${i}:0.9900`,
					status: "filled",
					position_lifecycle: "open",
					attributes: {
						size_usdc: 0.99,
						filled_size_usdc: 0.99,
						token_id: `token-${i}`,
					},
				}),
			);
		let requested: readonly string[] = [];
		c.readSportsEvents = async (p) => {
			requested = p.eventIds;
			return p.eventIds.map((eventId) => {
				if (eventId.startsWith("owned-")) {
					const i = eventId.slice(6);
					return candidate({
						conditionId: `condition-${i}`,
						winningTokenId: `token-${i}`,
						fact: { ...source.fact!, eventId, winnerTokenId: `token-${i}` },
					});
				}
				return source;
			});
		};
		const v = venue();
		const d = deps(c, ledger, v);
		expect((await runLateSettleTick(d)).placed).toBe(0);
		expect(requested).toHaveLength(20);
		expect(await d.readAssignmentStop(assignment.assignmentId)).toBe(false); // Unavailable monitoring is a refusal, not a fabricated breach.
	});
});

function boundaryMoneylineState(event: ReturnType<typeof boundaryEvent>) {
	return {
		eventId: event.id,
		eventSlug: event.slug,
		ended: true,
		live: false,
		sourceLive: false,
		sourceEnded: true,
		eventStartTime: null,
		marketGameStartTime: null,
		marketEndDate: null,
		eventEndDate: null,
		period: null,
		tokenIds: [],
	};
}

describe("translated final corrections when trading stops", () => {
	it("never enters an old translated final", async () => {
		const first = {
			...boundaryEvent(),
			finishedTimestamp: new Date(NOW - 86_400_000).toISOString(),
		};
		const { provider } = boundaryProvider(() => [first], true);
		provider.listMoneylineEvents = async () => ({
			events: [boundaryMoneylineState(first)],
			marketsReturned: 1,
			pageSaturated: false,
		});
		const ledger = memoryLedger();
		const v = venue();
		expect((await runLateSettleTick(deps(provider, ledger, v))).placed).toBe(0);
		expect(v.placed).toHaveLength(0);
	});

	it.each(["closed", "suspended"] as const)(
		"stops after actual entry and zero-fill release on %s",
		async (stop) => {
			let corrected = false;
			const first = boundaryEvent();
			const other = boundaryEvent("ev2", "0xsecond", "333");
			const { provider } = boundaryProvider(
				() =>
					corrected
						? [
								{
									...first,
									score: "90-100",
									markets: [
										{
											...first.markets[0],
											...(stop === "closed"
												? { closed: true }
												: { acceptingOrders: false }),
										},
									],
								},
								other,
							]
						: [first],
				true,
			);
			provider.listMoneylineEvents = async () => ({
				events: corrected
					? [boundaryMoneylineState(first), boundaryMoneylineState(other)]
					: [boundaryMoneylineState(first)],
				marketsReturned: corrected ? 2 : 1,
				pageSaturated: false,
			});
			const ledger = memoryLedger();
			const v = venue();
			const d = deps(provider, ledger, v);
			d.readTailHistory = async () => ({ entered: 0, toZero: 0 });
			expect((await runLateSettleTick(d)).placed).toBe(2);
			corrected = true;
			const next = await runLateSettleTick(d);
			expect(next.cancelled).toBe(2);
			expect(next.placed).toBe(0);
			expect(await d.readAssignmentStop(assignment.assignmentId)).toBe(true);
			expect(
				(await runLateSettleTick({ ...d, memory: createLateSettleMemory() }))
					.placed,
			).toBe(0);
		},
	);
	it.each([
		["unsupported protocol", { version: "unknown" }, {}],
		["ambiguous teams", {}, { teams: [{ name: "A" }, { name: "A" }] }],
		["malformed score", {}, { score: "bad" }],
		["unsupported sport", {}, { sport: { sport: "unknown" } }],
		["invalid mapping", { clobTokenIds: '["111","111"]' }, {}],
	] as const)(
		"does not manufacture a fact for %s",
		async (_name, marketChange, eventChange) => {
			const first = boundaryEvent();
			const { provider } = boundaryProvider(
				() => [
					{
						...first,
						...eventChange,
						markets: [{ ...first.markets[0], closed: true, ...marketChange }],
					},
				],
				true,
			);
			const [observation] = await provider.readSportsEvents({
				eventIds: ["ev1"],
				observedAtMs: () => NOW,
			});
			expect(observation).toMatchObject({ fact: null, winningTokenId: null });
		},
	);

	it.each(["closed", "suspended"] as const)(
		"latches %s corrections across fills and restart",
		async (stop) => {
			for (const status of ["open", "partial", "filled"] as const) {
				const first = boundaryEvent();
				const other = boundaryEvent("ev2", "0xsecond", "333");
				const corrected = {
					...first,
					score: "90-100",
					markets: [
						{
							...first.markets[0],
							...(stop === "closed"
								? { closed: true }
								: { acceptingOrders: false }),
						},
					],
				};
				const { provider } = boundaryProvider(() => [corrected, other], true);
				const ledger = memoryLedger();
				ledger.rows.push(
					boundaryRow({
						status,
						position_lifecycle: status === "open" ? null : "open",
						attributes: {
							size_usdc: 4.95,
							token_id: "111",
							...(status === "open"
								? {}
								: { filled_size_usdc: status === "partial" ? 1.98 : 4.95 }),
						},
					}),
				);
				const v = venue();
				const d = deps(provider, ledger, v);
				const result = await runLateSettleTick(d);
				expect(await d.readAssignmentStop(assignment.assignmentId)).toBe(true);
				expect(result.placed).toBe(0);
				if (status !== "filled")
					expect(v.cancelled).toContain("boundary-order");
				expect(
					(await runLateSettleTick({ ...d, memory: createLateSettleMemory() }))
						.placed,
				).toBe(0);
			}
		},
	);
	it.each(["closed", "suspended"] as const)(
		"does not latch an unchanged %s winner",
		async (stop) => {
			const first = boundaryEvent();
			const unchanged = {
				...first,
				markets: [
					{
						...first.markets[0],
						...(stop === "closed"
							? { closed: true }
							: { acceptingOrders: false }),
					},
				],
			};
			const { provider } = boundaryProvider(
				() => [unchanged, boundaryEvent("ev2", "0xsecond", "333")],
				true,
			);
			const ledger = memoryLedger();
			ledger.rows.push(boundaryRow());
			const v = venue();
			const d = deps(provider, ledger, v);
			await runLateSettleTick(d);
			expect(await d.readAssignmentStop(assignment.assignmentId)).toBe(false);
			expect(v.cancelled).toContain("boundary-order");
		},
	);
});

describe("missing admission settings preserve reconciliation", () => {
	it("scans and cancels owned bids with zero allocation and unavailable estimates", async () => {
		let state = [candidate()];
		const { c, calls } = client(() => state);
		const ledger = memoryLedger();
		const v = venue();
		const d = deps(c, ledger, v);
		await runLateSettleTick(d);
		expect(v.placed.length).toBeGreaterThan(0);
		state = [candidate({ refusal: "market_closed", fact: null })];
		const result = await runLateSettleTick({
			...d,
			assignment: {
				...assignment,
				config: {
					...assignment.config,
					allocatedCashUsdc: 0,
					diagnosticCanary: false,
					settlementCost: null,
					cashReturnForecast: null,
					verifierProfile: null,
				},
			},
		});
		expect(result.placed).toBe(0);
		expect(result.cancelled).toBeGreaterThan(0);
		expect(calls.events).toBe(2);
	});
});
