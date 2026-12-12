// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomUUID } from "node:crypto";
/**
 * Real PostgreSQL proof of the market-maker ledger identity (task.1791071054):
 * the family passes the lineage CHECK, one open quote per (tenant, target,
 * token) through the market-token index (version 0 quotes one level), the resting sweep's 10-minute boundary, and the per-market
 * exposure read the planner's account facts come from.
 */
import { ClobRejectionError } from "@cogni/poly-market-provider/adapters/polymarket";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { createOrderLedger } from "@/features/trading/order-ledger";
import {
	AlreadyRestingError,
	type InsertPendingInput,
	PositionCapReachedError,
} from "@/features/trading/order-ledger.types";
import {
	type QuoteDecision,
	startQuoteSession,
} from "@/features/trading/quote-session";
import { billingAccounts, polyCopyTradeFills, users } from "@/shared/db/schema";
import {
	lateSettleTargetId,
	marketMakerTargetId,
} from "@/shared/util/poly-target-id";

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		log: pino({ enabled: false }),
		getBoundedPaperExecutor: vi.fn(),
	}),
}));

const FAMILY = "poly.market-maker.two-sided";
const hash = (c: string) => `sha256:${c.repeat(64)}`;
const lineage = (correlation: string) => ({
	algorithm_id: FAMILY,
	algorithm_version_id: hash("a"),
	config_hash: hash("b"),
	input_snapshot_id: hash("c"),
	assignment_id: "market-maker:candidate-a:test",
	correlation_id: correlation,
});

async function harness() {
	const db = getSeedDb();
	const userId = randomUUID();
	const account = randomUUID();
	const conditionId = `0x${randomUUID().replaceAll("-", "")}`;
	const market = `prediction-market:polymarket:${conditionId}`;
	const target = marketMakerTargetId(conditionId);
	await db.insert(users).values({
		id: userId,
		walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
	});
	await db
		.insert(billingAccounts)
		.values({ id: account, ownerUserId: userId, balanceCredits: 0n });
	const ledger = createOrderLedger({
		db: db as unknown as PostgresJsDatabase<Record<string, unknown>>,
		appDb: getAppDb() as unknown as PostgresJsDatabase<Record<string, unknown>>,
		logger: pino({ enabled: false }),
		resolveExecutionMode: async () => "paper",
	});
	const tenant = ledger.forTenant({
		billing_account_id: account,
		created_by_user_id: userId,
	});
	const quote = (
		token: string,
		level: string,
		fillId = randomUUID(),
	): InsertPendingInput => ({
		billing_account_id: account,
		created_by_user_id: userId,
		target_id: target,
		fill_id: fillId,
		observed_at: new Date(),
		intent: {
			provider: "polymarket",
			market_id: market,
			outcome: "Lakers",
			side: "BUY",
			size_usdc: 2.35,
			limit_price: 0.47,
			client_order_id: randomUUID(),
			attributes: {
				token_id: token,
				condition_id: conditionId,
				placement: "limit",
				quote_level: level,
				...lineage(fillId),
			},
		},
	});
	async function seed(row: {
		target?: string;
		family?: boolean;
		status: string;
		ageMinutes: number;
		token?: string;
		shares?: string;
	}) {
		const id = randomUUID();
		const createdAt = new Date(Date.now() - row.ageMinutes * 60_000);
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: account,
			createdByUserId: userId,
			targetId: row.target ?? target,
			fillId: id,
			marketId: market,
			observedAt: createdAt,
			clientOrderId: id,
			orderId: `ord-${id}`,
			status: row.status,
			mode: "paper",
			attributes: {
				token_id: row.token ?? "101",
				size_usdc: 2.35,
				limit_price: 0.47,
				quote_level: "0",
			},
			...(row.shares ? { shares: row.shares, price: "0.47" } : {}),
			...(row.family === false
				? {}
				: {
						algorithmId: FAMILY,
						algorithmVersionId: hash("a"),
						configHash: hash("b"),
						inputSnapshotId: hash("c"),
						assignmentId: "market-maker:candidate-a:test",
						correlationId: id,
					}),
			createdAt,
			updatedAt: createdAt,
		});
		return id;
	}
	return { db, account, market, target, ledger, tenant, quote, seed };
}

describe("market-maker ledger identity (real PostgreSQL)", () => {
	it("accepts the family in the lineage CHECK and keeps one open quote per token (version 0: one level)", async () => {
		const h = await harness();
		const first = h.quote("101", "0");
		await h.ledger.insertPending(first);
		await expect(
			h.ledger.insertPending(h.quote("101", "0")),
		).rejects.toBeInstanceOf(AlreadyRestingError);
		await h.ledger.insertPending(h.quote("202", "0"));
		const orderId = `quote-${first.intent.client_order_id}`;
		await h.ledger.markOrderId({
			client_order_id: first.intent.client_order_id,
			receipt: {
				order_id: orderId,
				client_order_id: first.intent.client_order_id,
				status: "open",
				filled_size_usdc: 0,
				submitted_at: new Date().toISOString(),
			},
		});
		await h.ledger.markCanceled({
			client_order_id: first.intent.client_order_id,
			reason: "quote_replaced",
		});
		// A cancel acknowledgement still owns the slot until exact venue proof.
		expect(
			await h.tenant.findOpenForMarket({
				target_id: h.target,
				market_id: h.market,
				token_id: "101",
			}),
		).toMatchObject([
			{
				client_order_id: first.intent.client_order_id,
				order_id: orderId,
				status: "canceled",
			},
		]);
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			2.35,
		);
		await expect(
			h.ledger.insertPending(h.quote("101", "0")),
		).rejects.toBeInstanceOf(AlreadyRestingError);
		await expect(
			h.tenant.insertPending(h.quote("101", "0")),
		).rejects.toBeInstanceOf(AlreadyRestingError);
		// Repeating the operation grants no new insertion ownership.
		expect(await h.tenant.claimPending(first)).toEqual({
			inserted: false,
			mode: "paper",
		});
		await h.ledger.markOrderId({
			client_order_id: first.intent.client_order_id,
			observation: "venue_get_order",
			receipt: {
				order_id: orderId,
				client_order_id: first.intent.client_order_id,
				status: "canceled",
				filled_size_usdc: 0,
				submitted_at: new Date().toISOString(),
				attributes: { sizeMatched: 0 },
			},
		});
		expect(
			await h.tenant.findOpenForMarket({
				target_id: h.target,
				market_id: h.market,
				token_id: "101",
			}),
		).toEqual([]);
		const canceled = (
			await h.ledger.listRecent({ billing_account_id: h.account })
		).find((row) => row.client_order_id === first.intent.client_order_id);
		expect(canceled).toMatchObject({
			order_id: orderId,
			status: "canceled",
			attributes: {
				final_order_observation: {
					source: "venue_get_order",
					order_id: orderId,
					status: "canceled",
					filled_size_usdc: 0,
					fill_evidence: "paper_order_receipt",
				},
			},
		});
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			0,
		);
		const replacement = h.quote("101", "0");
		await h.ledger.insertPending(replacement);
		const open = await h.tenant.findOpenForMarket({
			target_id: h.target,
			market_id: h.market,
			token_id: "101",
		});
		expect(open).toMatchObject([
			{ client_order_id: replacement.intent.client_order_id },
		]);
	});

	it("serializes uncapped same-slot attempts but preserves distinct late-settle level targets", async () => {
		const h = await harness();
		const results = await Promise.allSettled(
			Array.from({ length: 4 }, () =>
				h.tenant.claimPending(h.quote("101", "0")),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		for (const result of results)
			if (result.status === "rejected")
				expect(result.reason).toBeInstanceOf(AlreadyRestingError);
		const levels = ["0.9900", "0.9950"].map((level) => {
			const input = h.quote("202", level);
			input.target_id = lateSettleTargetId(level);
			input.intent = {
				...input.intent,
				attributes: {
					...input.intent.attributes,
					algorithm_id: "poly.late-settle",
				},
			};
			return input;
		});
		expect(
			await Promise.all(levels.map((input) => h.tenant.claimPending(input))),
		).toEqual([
			{ inserted: true, mode: "paper" },
			{ inserted: true, mode: "paper" },
		]);
		const firstLevel = levels[0];
		if (!firstLevel) throw new Error("missing level fixture");
		await expect(
			h.tenant.claimPending({
				...firstLevel,
				fill_id: randomUUID(),
				intent: { ...firstLevel.intent, client_order_id: randomUUID() },
			}),
		).rejects.toBeInstanceOf(AlreadyRestingError);
	});

	it("keeps exact acquired exposure after terminal partial cancellation before replacement", async () => {
		const h = await harness();
		const first = h.quote("101", "0");
		await h.ledger.insertPending(first);
		await h.ledger.markOrderId({
			client_order_id: first.intent.client_order_id,
			observation: "venue_get_order",
			receipt: {
				order_id: "partial-order",
				client_order_id: first.intent.client_order_id,
				status: "canceled",
				filled_size_usdc: 0.94,
				fill_price: 0.47,
				total_shares: 2,
				attributes: { realizedFillSource: "paper_order_receipt" },
				submitted_at: new Date().toISOString(),
			},
		});
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			0.94,
		);
		await h.tenant.insertPending(h.quote("101", "0"));
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			3.29,
		);
		const row = (
			await h.ledger.listRecent({ billing_account_id: h.account })
		).find((row) => row.client_order_id === first.intent.client_order_id);
		expect(row).toMatchObject({
			status: "canceled",
			executed_shares: 2,
			attributes: { filled_size_usdc: 0.94 },
		});
	});

	it("admits a SELL only after exact partial-cancel accounting commits", async () => {
		const h = await harness();
		const buy = h.quote("101", "0");
		await h.ledger.insertPending(buy);
		await h.ledger.markOrderId({
			client_order_id: buy.intent.client_order_id,
			receipt: {
				order_id: "mirror-partial",
				client_order_id: buy.intent.client_order_id,
				status: "partial",
				filled_size_usdc: 0.94,
				total_shares: 2,
				fill_price: 0.47,
				submitted_at: new Date().toISOString(),
				attributes: { realizedFillSource: "paper_order_receipt" },
			},
		});
		const sellBase = h.quote("101", "sell");
		const sell = {
			...sellBase,
			intent: { ...sellBase.intent, side: "SELL" as const },
		};
		await h.ledger.markCanceled({
			client_order_id: buy.intent.client_order_id,
			reason: "target_exited_market",
		});
		await expect(h.tenant.insertPending(sell)).rejects.toBeInstanceOf(
			AlreadyRestingError,
		);
		await expect(
			h.ledger.markOrderId({
				client_order_id: buy.intent.client_order_id,
				observation: "venue_get_order",
				receipt: {
					order_id: "mirror-partial",
					client_order_id: buy.intent.client_order_id,
					status: "canceled",
					filled_size_usdc: 0,
					submitted_at: new Date().toISOString(),
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		await expect(h.tenant.insertPending(sell)).rejects.toBeInstanceOf(
			AlreadyRestingError,
		);
		await h.ledger.markOrderId({
			client_order_id: buy.intent.client_order_id,
			observation: "venue_get_order",
			receipt: {
				order_id: "mirror-partial",
				client_order_id: buy.intent.client_order_id,
				status: "canceled",
				filled_size_usdc: 0.94,
				total_shares: 2,
				fill_price: 0.47,
				submitted_at: new Date().toISOString(),
				attributes: { realizedFillSource: "paper_order_receipt" },
			},
		});
		await expect(h.tenant.insertPending(sell)).resolves.toBe("paper");
		const saved = (
			await h.ledger.listRecent({ billing_account_id: h.account })
		).find((row) => row.client_order_id === buy.intent.client_order_id);
		expect(saved).toMatchObject({
			status: "canceled",
			executed_shares: 2,
			attributes: {
				filled_size_usdc: 0.94,
				final_order_observation: {
					order_id: "mirror-partial",
					filled_size_usdc: 0.94,
				},
			},
		});
	});

	it("sweeps the family's open rows only after 10 minutes; other rows keep the 2-minute TTL", async () => {
		const h = await harness();
		const young = await h.seed({ status: "open", ageMinutes: 5 });
		const old = await h.seed({ status: "open", ageMinutes: 11, token: "202" });
		const mirror = await h.seed({
			status: "open",
			ageMinutes: 5,
			family: false,
			target: randomUUID(),
		});
		const stale = (await h.ledger.findStaleOpen({ max_age_minutes: 2 }))
			.filter((row) => row.billing_account_id === h.account)
			.map((row) => row.client_order_id)
			.sort();
		expect(stale).toEqual([old, mirror].sort());
		expect(stale).not.toContain(young);
	});

	it("reads realized holdings and foreign exposure in one market", async () => {
		const h = await harness();
		await h.seed({ status: "filled", ageMinutes: 1, shares: "5" });
		await h.seed({ status: "open", ageMinutes: 1, token: "202" });
		const foreign = randomUUID();
		await h.seed({
			status: "filled",
			ageMinutes: 1,
			family: false,
			target: foreign,
			shares: "3",
		});
		const rows = await h.tenant.marketExposure(h.market);
		const own = rows.filter((row) => row.target_id === h.target);
		expect(own.find((row) => row.token_id === "101")).toMatchObject({
			algorithm_id: FAMILY,
			executed_shares: 5,
			open_orders: 0,
		});
		expect(own.find((row) => row.token_id === "202")).toMatchObject({
			executed_shares: 0,
			open_orders: 1,
		});
		expect(rows.find((row) => row.target_id === foreign)).toMatchObject({
			algorithm_id: null,
			executed_shares: 3,
		});
	});
});

describe("cohort admission and refusal durability (real PostgreSQL)", () => {
	it("admits distinct v3 cohorts, refuses the same cohort, preserves duplicate authority and sums the token cap", async () => {
		const h = await harness();
		const cohort = (key: string) => {
			const input = h.quote("101", "0");
			input.max_market_intent_usdc = 5;
			input.intent.attributes = {
				...input.intent.attributes,
				algorithm_id: "poly.copy-mirror.position-gap",
				position_gap_version: "3",
				position_gap_cohort_key: key,
			};
			return input;
		};
		const a = cohort("A"),
			b = cohort("B");
		expect(
			await Promise.all([h.tenant.claimPending(a), h.tenant.claimPending(b)]),
		).toEqual([
			{ inserted: true, mode: "paper" },
			{ inserted: true, mode: "paper" },
		]);
		await h.ledger.markError({
			client_order_id: a.intent.client_order_id,
			error: "transport timeout",
		});
		expect(await h.tenant.claimPending(a)).toEqual({
			inserted: false,
			mode: "paper",
		});
		await expect(h.tenant.claimPending(cohort("A"))).rejects.toBeInstanceOf(
			AlreadyRestingError,
		);
		await expect(h.tenant.claimPending(cohort("C"))).rejects.toBeInstanceOf(
			PositionCapReachedError,
		);
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			4.7,
		);
		const rows = await h.ledger.listRecent({ billing_account_id: h.account });
		expect(rows).toHaveLength(2);
		expect(
			rows.map((row) => row.attributes?.position_gap_cohort_key).sort(),
		).toEqual(["A", "B"]);
	});
	it.each([
		{ version: undefined, key: undefined },
		{ version: "3", key: undefined },
		{ version: "3", key: "" },
		{ version: "3", key: "  " },
	])(
		"keeps legacy/unknown cohort %j conservative in both admission directions",
		async ({ version, key }) => {
			for (const unknownFirst of [true, false]) {
				const h = await harness();
				const known = h.quote("101", "0"),
					unknown = h.quote("101", "0");
				known.intent.attributes = {
					...known.intent.attributes,
					position_gap_version: "3",
					position_gap_cohort_key: "known",
				};
				unknown.intent.attributes = {
					...unknown.intent.attributes,
					...(version === undefined ? {} : { position_gap_version: version }),
					...(key === undefined ? {} : { position_gap_cohort_key: key }),
				};
				await h.tenant.claimPending(unknownFirst ? unknown : known);
				await expect(
					h.tenant.claimPending(unknownFirst ? known : unknown),
				).rejects.toBeInstanceOf(AlreadyRestingError);
				expect(
					await h.ledger.listRecent({ billing_account_id: h.account }),
				).toHaveLength(1);
			}
		},
	);
	it.each([
		[
			"rejection",
			() =>
				new ClobRejectionError("post-only refused", {
					error_code: "taker_refused",
					response_keys: ["error"],
				}),
			"venue_explicit_rejection",
		],
		[
			"authorization",
			() =>
				Object.assign(new Error("denied"), {
					name: "PolyTradeExecutorError",
					code: "not_authorized",
				}),
			"executor_authorize_denied",
		],
		[
			"pre-dispatch stop",
			() =>
				new ClobRejectionError("stop", {
					error_code: "dispatch_aborted",
					response_keys: [],
				}),
			"pre_dispatch_retirement",
		],
		["transport timeout", () => new Error("transport timeout"), undefined],
		[
			"generic rejection text",
			() => new Error("CLOB rejected order"),
			undefined,
		],
	] as const)(
		"persists actual quote-session %s and permits only proven retry",
		async (_label, error, source) => {
			const h = await harness();
			let clock = 1800000000000,
				posts = 0;
			const receipts = new Map<
				string,
				{ client_order_id: string; submitted_at: string }
			>();
			const session = startQuoteSession({
				sessionId: randomUUID(),
				tenant: {
					billing_account_id: h.account,
					created_by_user_id: h.quote("101", "0").created_by_user_id,
				},
				targetId: h.target,
				marketId: h.market,
				conditionId: "condition",
				tokenIds: ["101"],
				ledger: h.ledger,
				now: () => clock,
				logger: pino({ enabled: false }),
				setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
				clearInterval: () => {},
				decide: async (): Promise<QuoteDecision> => ({
					status: "ready",
					reason: "quoted",
					quoting: true,
					signature: "retry",
					orders: [
						{
							tokenId: "101",
							level: 0,
							outcome: "Lakers",
							limitPrice: 0.47,
							shares: 5,
							sizeUsdc: 2.35,
						},
					],
					cancellations: [],
					lineage: lineage("quote-retry"),
					inputSnapshot: {
						input_snapshot_id: hash("c"),
						algorithm_id: FAMILY,
						input_contract_version: "market-maker-facts-v1",
						canonical_input: {},
						quality: { validation: "validated" },
					},
					record: {},
				}),
				venue: {
					placeOrder: async (intent) => {
						posts++;
						if (posts === 1) throw error();
						const orderId = randomUUID();
						const receipt = {
							order_id: orderId,
							client_order_id: intent.client_order_id,
							status: "open" as const,
							filled_size_usdc: 0,
							submitted_at: new Date(clock).toISOString(),
						};
						receipts.set(orderId, receipt);
						return receipt;
					},
					cancelOrder: async () => ({ status: "canceled" }),
					getOrder: async (id) => {
						const receipt = receipts.get(id);
						if (!receipt) throw new Error("missing owned order fixture");
						return {
							found: {
								...receipt,
								order_id: id,
								status: "canceled",
								filled_size_usdc: 0,
								attributes: { realizedFillSource: "paper_order_receipt" },
							},
						};
					},
				},
			});
			try {
				session.wake({ reason: "book", observedAtMs: clock });
				await session.idle();
				const first = (
					await h.ledger.listRecent({ billing_account_id: h.account })
				)[0];
				expect(first).toMatchObject({ status: "error", order_id: null });
				expect(
					(
						first?.attributes?.non_execution_proof as
							| { source?: string }
							| undefined
					)?.source,
				).toBe(source);
				expect(
					await h.tenant.cumulativeIntentForMarketToken(h.market, "101"),
				).toBe(source ? 0 : 2.35);
				clock += 6000;
				session.wake({ reason: "book", observedAtMs: clock });
				await session.idle();
				expect(posts).toBe(source ? 2 : 1);
				const rows = await h.ledger.listRecent({
					billing_account_id: h.account,
				});
				expect(rows).toHaveLength(source ? 2 : 1);
				if (source)
					expect(
						rows.some((row) => row.status === "open" && row.order_id !== null),
					).toBe(true);
			} finally {
				await session.stop();
			}
		},
	);
});
