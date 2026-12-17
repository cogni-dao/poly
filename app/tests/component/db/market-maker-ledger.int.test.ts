// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real PostgreSQL proof of the market-maker ledger identity (task.1791071054):
 * the family passes the lineage CHECK, one open quote per (tenant, target,
 * token) through the market-token index (version 0 quotes one level), the resting sweep's 10-minute boundary, and the per-market
 * exposure read the planner's account facts come from.
 */
import { randomUUID } from "node:crypto";
import { FillAccountingPendingError } from "@cogni/poly-market-provider/adapters/polymarket";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	type OrderReconcilerDeps,
	runReconcileOnce,
} from "@/bootstrap/jobs/order-reconciler.job";
import { measureMarketMakerRisk } from "@/features/algorithms/market-maker/runtime/lane/risk";
import { recoverMakerOrders } from "@/features/algorithms/market-maker/runtime/maker-stop-recovery";
import { advanceFillAccountingPending } from "@/features/trading/fill-accounting-pending";
import { ledgerCountedIntentUsdc } from "@/features/trading/ledger-lifecycle";
import { createOrderLedger } from "@/features/trading/order-ledger";
import {
	AlreadyRestingError,
	type FillAccountingPending,
	type InsertPendingInput,
} from "@/features/trading/order-ledger.types";
import { recoverPendingOrderAccounting } from "@/features/trading/pending-order-recovery";
import {
	billingAccounts,
	polyAlgorithmInputSnapshots,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
	users,
} from "@/shared/db/schema";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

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
	const conditionId = `0x${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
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
		readDb: db as unknown as PostgresJsDatabase<Record<string, unknown>>,
		hotDb: db as unknown as PostgresJsDatabase<Record<string, unknown>>,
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
		positionLifecycle?: string;
		/** `null` = a row that never got a venue order id (e.g. a CLOB rejection). */
		orderId?: string | null;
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
			orderId: row.orderId === undefined ? `ord-${id}` : row.orderId,
			status: row.status,
			mode: "paper",
			attributes: {
				token_id: row.token ?? "101",
				size_usdc: 2.35,
				limit_price: 0.47,
				quote_level: "0",
			},
			...(row.shares ? { shares: row.shares, price: "0.47" } : {}),
			...(row.positionLifecycle
				? { positionLifecycle: row.positionLifecycle }
				: {}),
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
	return {
		db,
		account,
		userId,
		conditionId,
		market,
		target,
		ledger,
		tenant,
		quote,
		seed,
	};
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
		// story.5039: a cancel acknowledgement without exact venue proof no longer RESTS
		// (no already_resting skip, no repeated cancel) but its cash stays reserved.
		const token101 = {
			target_id: h.target,
			market_id: h.market,
			token_id: "101",
		};
		expect(await h.tenant.findOpenForMarket(token101)).toEqual([]);
		expect(await h.tenant.hasOpenForMarket(token101)).toBe(false);
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			2.35,
		);
		// The slot is free: a replacement quote on the same token inserts.
		const replacement = h.quote("101", "0");
		await h.ledger.insertPending(replacement);
		expect(await h.tenant.findOpenForMarket(token101)).toMatchObject([
			{ client_order_id: replacement.intent.client_order_id },
		]);
		expect(
			await h.tenant.cumulativeIntentForMarketToken(h.market, "101"),
		).toBeCloseTo(4.7, 6);
		// Exact venue proof of the cancel releases only the canceled row's reservation.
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
		expect(
			await h.tenant.cumulativeIntentForMarketToken(h.market, "101"),
		).toBeCloseTo(2.35, 6);
		expect(await h.tenant.findOpenForMarket(token101)).toMatchObject([
			{ client_order_id: replacement.intent.client_order_id },
		]);
	});

	it("an error row with no order id is reserved but never resting (story.5039)", async () => {
		const h = await harness();
		await h.seed({
			status: "error",
			ageMinutes: 1,
			token: "303",
			orderId: null,
		});
		const token303 = {
			target_id: h.target,
			market_id: h.market,
			token_id: "303",
		};
		// A rejected placement never resolves on its own: it must not skip its token
		// as already_resting, yet its cash stays reserved until recovery proves it.
		expect(await h.tenant.findOpenForMarket(token303)).toEqual([]);
		expect(await h.tenant.hasOpenForMarket(token303)).toBe(false);
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "303")).toBe(
			2.35,
		);
		const next = h.quote("303", "0");
		await h.ledger.insertPending(next);
		expect(await h.tenant.findOpenForMarket(token303)).toMatchObject([
			{ client_order_id: next.intent.client_order_id },
		]);
		expect(
			await h.tenant.cumulativeIntentForMarketToken(h.market, "303"),
		).toBeCloseTo(4.7, 6);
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
	it("reads one algorithm's executed fills since a time, by market and token (task.1791071078)", async () => {
		const h = await harness();
		await h.seed({ status: "filled", ageMinutes: 60, shares: "5" });
		// A redeemed position still carries its cost.
		await h.seed({
			status: "filled",
			ageMinutes: 10,
			token: "202",
			shares: "4",
			positionLifecycle: "redeemed",
		});
		await h.seed({ status: "open", ageMinutes: 5, token: "202" });
		await h.seed({
			status: "filled",
			ageMinutes: 5,
			family: false,
			target: randomUUID(),
			shares: "3",
		});
		const recent = await h.tenant.algorithmExposureSince({
			algorithm_id: FAMILY,
			since: new Date(Date.now() - 30 * 60_000),
		});
		expect(recent).toHaveLength(1);
		expect(recent[0]).toMatchObject({
			market_id: h.market,
			token_id: "202",
			executed_shares: 4,
		});
		expect(recent[0]?.executed_usdc).toBeCloseTo(1.88, 6);
		const all = await h.tenant.algorithmExposureSince({
			algorithm_id: FAMILY,
			since: new Date(Date.now() - 2 * 60 * 60_000),
		});
		expect(all.map((row) => row.token_id).sort()).toEqual(["101", "202"]);
	});
});

describe("quote family writes on the trading pool (task.1791071088, real PostgreSQL)", () => {
	const snapshot = (canonical: Record<string, unknown>) => ({
		input_snapshot_id: hash("c"),
		algorithm_id: FAMILY,
		input_contract_version: "market-maker-facts-v1",
		canonical_input: canonical,
		quality: { validation: "validated" },
	});

	it("one pending INSERT with the explicit tenant and mode; the (token, level) slot still raises AlreadyRestingError", async () => {
		const { db, account, target, ledger, quote } = await harness();
		const first = quote("101", "0");
		await ledger.insertQuotePending({ ...first, mode: "live" });
		await expect(
			ledger.insertQuotePending({ ...quote("101", "0"), mode: "live" }),
		).rejects.toBeInstanceOf(AlreadyRestingError);
		const rows = await db
			.select({
				billing: polyCopyTradeFills.billingAccountId,
				mode: polyCopyTradeFills.mode,
				status: polyCopyTradeFills.status,
			})
			.from(polyCopyTradeFills)
			.where(
				and(
					eq(polyCopyTradeFills.billingAccountId, account),
					eq(polyCopyTradeFills.targetId, target),
				),
			);
		expect(rows).toEqual([
			{ billing: account, mode: "live", status: "pending" },
		]);
	});

	it("writes one account's snapshot and decision rows in one statement, idempotent on the snapshot, and refuses a colliding snapshot", async () => {
		const { db, account, target, ledger } = await harness();
		const [owner] = await db
			.select({ id: billingAccounts.ownerUserId })
			.from(billingAccounts)
			.where(eq(billingAccounts.id, account));
		const tenant = {
			billing_account_id: account,
			created_by_user_id: owner?.id as string,
		};
		const decision = (n: number) => ({
			target_id: target,
			fill_id: `session-1:decision:${n}`,
			outcome: "placed" as const,
			reason: "quoted",
			intent: { session_id: "session-1" },
			receipt: null,
			decided_at: new Date(),
			lineage: lineage(`session-1:${n}`),
		});
		await ledger.writeDecisionBatch([
			{
				tenant,
				mode: "live",
				decision: decision(1),
				input_snapshot: snapshot({ n: 1 }),
			},
			{
				tenant,
				mode: "live",
				decision: decision(2),
				input_snapshot: snapshot({ n: 1 }),
			},
			{
				tenant,
				mode: "live",
				decision: null,
				input_snapshot: snapshot({ n: 1 }),
			},
		]);
		const written = await db
			.select({
				billing: polyCopyTradeDecisions.billingAccountId,
				mode: polyCopyTradeDecisions.mode,
				snapshot: polyCopyTradeDecisions.inputSnapshotId,
			})
			.from(polyCopyTradeDecisions)
			.where(eq(polyCopyTradeDecisions.billingAccountId, account));
		expect(written).toHaveLength(2);
		for (const row of written) {
			expect(row).toEqual({
				billing: account,
				mode: "live",
				snapshot: hash("c"),
			});
		}
		const snapshots = await db
			.select({ id: polyAlgorithmInputSnapshots.inputSnapshotId })
			.from(polyAlgorithmInputSnapshots)
			.where(eq(polyAlgorithmInputSnapshots.billingAccountId, account));
		expect(snapshots).toHaveLength(1);
		// Same id, same content: a no-op snapshot, one more decision row.
		await ledger.writeDecisionBatch([
			{
				tenant,
				mode: "live",
				decision: decision(3),
				input_snapshot: snapshot({ n: 1 }),
			},
		]);
		// Same id, other content across calls or within one batch: nothing of the batch is written.
		await expect(
			ledger.writeDecisionBatch([
				{
					tenant,
					mode: "live",
					decision: decision(4),
					input_snapshot: snapshot({ n: 2 }),
				},
			]),
		).rejects.toThrow("algorithm_input_snapshot_collision");
		await expect(
			ledger.writeDecisionBatch([
				{
					tenant,
					mode: "live",
					decision: decision(4),
					input_snapshot: snapshot({ n: 1 }),
				},
				{
					tenant,
					mode: "live",
					decision: decision(5),
					input_snapshot: snapshot({ n: 2 }),
				},
			]),
		).rejects.toThrow("algorithm_input_snapshot_collision");
		const after = await db
			.select({ fill: polyCopyTradeDecisions.fillId })
			.from(polyCopyTradeDecisions)
			.where(eq(polyCopyTradeDecisions.billingAccountId, account));
		expect(after.map((row) => row.fill).sort()).toEqual([
			"session-1:decision:1",
			"session-1:decision:2",
			"session-1:decision:3",
		]);
	});
});

describe("delayed matched-fill accounting (real PostgreSQL, bug.5167)", () => {
	it("discovers pre-marker canceled fills and corrects cumulative accounting once", async () => {
		const h = await harness();
		const {
			listMakerRecoveryPage,
			listUnresolvedMakerAccounts,
			readMakerAlgorithmExposureSince,
		} = h.ledger;
		if (
			!listMakerRecoveryPage ||
			!listUnresolvedMakerAccounts ||
			!readMakerAlgorithmExposureSince
		) {
			throw new Error("maker recovery ledger methods missing");
		}
		const observed = new Date("2026-12-17T05:00:00Z");
		const final = (orderId: string, cost: number) => ({
			source: "venue_get_order" as const,
			order_id: orderId,
			status: "canceled" as const,
			filled_size_usdc: cost,
			observed_at: observed.toISOString(),
			fill_evidence:
				cost === 0
					? ("explicit_zero_size_matched" as const)
					: ("clob_associated_trades" as const),
		});
		const seedLegacy = async (
			status: string,
			attributes: Record<string, unknown>,
			orderId: string,
			lifecycle?: string,
		) => {
			const id = await h.seed({
				status,
				ageMinutes: 60,
				orderId,
				...(lifecycle ? { positionLifecycle: lifecycle } : {}),
			});
			await h.db
				.update(polyCopyTradeFills)
				.set({
					mode: "live",
					createdAt: observed,
					observedAt: observed,
					attributes: {
						token_id: "101",
						size_usdc: 4,
						limit_price: 0.8,
						...attributes,
					},
				})
				.where(eq(polyCopyTradeFills.clientOrderId, id));
			return id;
		};
		// Sanitized replay: four complete buys and a live cancel acknowledgement
		// racing a partial match. No marker existed in the deployed writer.
		const fills = [
			{ shares: 5, cost: 1.15, token: "101" },
			{ shares: 5, cost: 1.1, token: "101" },
			{ shares: 5, cost: 1, token: "101" },
			{ shares: 5, cost: 1.05, token: "101" },
			{ shares: 2.592593, cost: 1.892593, token: "102" },
		];
		const rows = [];
		for (const [index, fill] of fills.entries()) {
			const order = `pre-marker-${h.account}-${index}`;
			const id = await seedLegacy(
				"canceled",
				{
					token_id: fill.token,
					// A raw terminal stamp with no valid evidence must stay discoverable.
					...(index === 0
						? {
								final_order_observation: {
									status: "canceled",
									order_id: order,
								},
							}
						: {}),
				},
				order,
			);
			if (index === 4) {
				await h.ledger.markCanceled({
					client_order_id: id,
					reason: "quote_replaced",
					confirmed_cancel: {
						order_id: order,
						observed_at: observed.toISOString(),
					},
				});
			}
			rows.push({ id, order, ...fill });
		}
		const completedOrder = `complete-${h.account}`;
		const proven = await seedLegacy(
			"canceled",
			{
				final_order_observation: final(completedOrder, 0),
			},
			completedOrder,
		);
		const filled = await seedLegacy(
			"filled",
			{ filled_size_usdc: 0 },
			`filled-${h.account}`,
			"closed",
		);
		await h.db
			.update(polyCopyTradeFills)
			.set({
				algorithmId: FAMILY,
				updatedAt: observed,
			})
			.where(eq(polyCopyTradeFills.billingAccountId, h.account));
		const global = await h.ledger.listOpenOrPending({
			olderThanMs: 0,
			limit: 10000,
		});
		const page = await listMakerRecoveryPage({
			billingAccountId: h.account,
			mode: "live",
		});
		expect(page.map((r) => r.client_order_id).sort()).toEqual(
			rows.map((r) => r.id).sort(),
		);
		for (const row of rows) {
			expect(global.some((r) => r.client_order_id === row.id)).toBe(true);
		}
		expect(
			global.some(
				(r) => r.client_order_id === proven || r.client_order_id === filled,
			),
		).toBe(false);
		expect(await listUnresolvedMakerAccounts()).toContainEqual({
			billingAccountId: h.account,
			mode: "live",
		});
		const other = await harness();
		const foreign = await other.seed({
			status: "filled",
			ageMinutes: 60,
			shares: "100",
		});
		await other.db
			.update(polyCopyTradeFills)
			.set({ marketId: h.market, createdAt: observed })
			.where(eq(polyCopyTradeFills.clientOrderId, foreign));
		const assertExposure = async (
			sharesA: number,
			costA: number,
			sharesB: number,
			costB: number,
		) => {
			const reads: Array<
				ReadonlyArray<{
					token_id: string | null;
					executed_shares: number;
					executed_usdc: number;
				}>
			> = [await h.tenant.marketExposure(h.market)];
			for (const since of [
				new Date(1797076800000),
				new Date("2026-12-16T12:00:00Z"),
			]) {
				const algorithm = await h.tenant.algorithmExposureSince({
					algorithm_id: FAMILY,
					since,
				});
				expect(algorithm.every((row) => row.market_id === h.market)).toBe(true);
				const root = await readMakerAlgorithmExposureSince({
					billing_account_id: h.account,
					created_by_user_id: h.userId,
					algorithm_id: FAMILY,
					since,
				});
				expect(root).toHaveLength(algorithm.length);
				expect(root).toEqual(expect.arrayContaining(algorithm));
				reads.push(algorithm, root);
				const risk = measureMarketMakerRisk({
					nightStartMs: since.getTime(),
					night: algorithm,
					total: root,
					marks: [
						{
							conditionId: h.conditionId,
							closed: false,
							tokens: [{ tokenId: "101" }, { tokenId: "102" }],
							outcomePrices: [0.5, 0.5],
						},
					],
				});
				expect(risk.openCostUsd).toBeCloseTo(costA + costB, 8);
				expect(risk.unmarkedShares).toBe(0);
			}
			for (const exposure of reads) {
				const totals = (token: string) =>
					exposure
						.filter((r) => r.token_id === token)
						.reduce(
							(sum, r) => ({
								shares: sum.shares + r.executed_shares,
								cost: sum.cost + r.executed_usdc,
							}),
							{ shares: 0, cost: 0 },
						);
				expect(totals("101").shares).toBeCloseTo(sharesA, 8);
				expect(totals("101").cost).toBeCloseTo(costA, 8);
				expect(totals("102").shares).toBeCloseTo(sharesB, 8);
				expect(totals("102").cost).toBeCloseTo(costB, 8);
				if (sharesA === 20)
					expect(totals("101").shares - totals("102").shares).toBeCloseTo(
						17.407407,
						8,
					);
			}
		};
		const later = [
			{ shares: 6, cost: 4.68, token: "102" },
			{ shares: 5, cost: 3.7, token: "102" },
			{ shares: 5, cost: 1.2, token: "101" },
			{ shares: 5, cost: 1, token: "101" },
		];
		for (let batch = 0; batch < 2; batch++) {
			if (batch === 1) {
				for (const [index, fill] of later.entries()) {
					const order = `later-${h.account}-${index}`;
					const id = await seedLegacy(
						"canceled",
						{ token_id: fill.token },
						order,
					);
					rows.push({ id, order, ...fill });
				}
			}
			for (let retry = 0; retry < 2; retry++) {
				for (const row of rows) {
					// These values model authenticated exact-order attributed trade receipts;
					// a cancel acknowledgement alone supplies none of them.
					await h.ledger.updateStatus({
						client_order_id: row.id,
						order_id: row.order,
						status: row.token === "102" ? "canceled" : "filled",
						total_shares: row.shares,
						fill_price: row.cost / row.shares,
						filled_size_usdc: row.cost,
						realized_fill_source: "clob_associated_trades",
						...(row.token === "102"
							? { final_order_observation: final(row.order, row.cost) }
							: {}),
					});
				}
				if (batch === 0) {
					await assertExposure(20, 4.3, 2.592593, 1.892593);
				} else {
					await assertExposure(30, 6.5, 13.592593, 10.272593);
				}
				expect(
					await listMakerRecoveryPage({
						billingAccountId: h.account,
						mode: "live",
					}),
				).toEqual([]);
				expect(await listUnresolvedMakerAccounts()).not.toContainEqual({
					billingAccountId: h.account,
					mode: "live",
				});
			}
		}
	});

	async function pendingOrder() {
		const h = await harness();
		const quote = h.quote("101", "0");
		await h.ledger.insertPending(quote);
		const clientOrderId = quote.intent.client_order_id;
		const orderId = `ord-${clientOrderId}`;
		await h.ledger.markOrderId({
			client_order_id: clientOrderId,
			receipt: {
				client_order_id: clientOrderId,
				order_id: orderId,
				status: "open",
				filled_size_usdc: 0,
				submitted_at: new Date().toISOString(),
			},
		});
		const marker: FillAccountingPending = {
			billingAccountId: h.account,
			mode: "paper",
			conditionId: h.conditionId,
			tokenId: "101",
			clientOrderId,
			orderId,
			matchedShares: 5,
			limitPrice: 0.47,
			firstPositiveAtMs: 1000,
			latestMatchedIncreaseAtMs: 1000,
		};
		const read = async () =>
			(
				await h.db
					.select()
					.from(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.clientOrderId, clientOrderId))
			)[0];
		const snapshot = () =>
			h.ledger.readMakerMarketExposureSnapshot?.({
				billing_account_id: h.account,
				created_by_user_id: h.userId,
				market_id: h.market,
				mode: "paper",
				orderIds: [clientOrderId],
			});
		return { ...h, clientOrderId, orderId, marker, read, snapshot };
	}

	it.each(["partial", "filled"] as const)(
		"persists authenticated %s receipt while resting ownership keeps stop incomplete",
		async (status) => {
			const h = await pendingOrder();
			await h.db
				.update(polyCopyTradeFills)
				.set({ mode: "live" })
				.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
			const marker: FillAccountingPending = { ...h.marker, mode: "live" };
			await h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: marker,
			});
			const resting = { ...marker, restingObservedAtMs: 5000 };
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "partial",
				fill_accounting_pending: resting,
			});
			const args = {
				ledger: h.ledger,
				billingAccountId: h.account,
				mode: "live" as const,
				cancel: async () => ({
					status: "not_canceled" as const,
					reason: "still live",
				}),
				read: async () => ({
					found: {
						client_order_id: h.clientOrderId,
						order_id: h.orderId,
						status,
						filled_size_usdc: 2,
						total_shares: 5,
						fill_price: 0.4,
						submitted_at: new Date(1000).toISOString(),
						attributes: { realizedFillSource: "clob_associated_trades" },
					},
				}),
				report: vi.fn(),
				clock: () => new Date(5000),
			};
			for (let attempt = 0; attempt < 2; attempt++) {
				expect(await recoverMakerOrders(args)).toBe(false);
				expect(await h.read()).toMatchObject({
					status: "canceled",
					shares: "5.00000000",
					attributes: {
						filled_size_usdc: 2,
						fill_accounting_pending: {
							matchedShares: 5,
							restingObservedAtMs: 5000,
						},
					},
				});
				expect(
					await h.tenant.findOpenForMarket({
						target_id: h.target,
						market_id: h.market,
						token_id: "101",
					}),
				).toEqual([]);
				for (const since of [new Date(0), new Date(Date.now() - 60 * 60_000)]) {
					const exposure = await h.tenant.algorithmExposureSince({
						algorithm_id: FAMILY,
						since,
					});
					expect(exposure).toHaveLength(1);
					expect(exposure[0]).toMatchObject({
						token_id: "101",
						executed_shares: 5,
						executed_usdc: 2,
					});
					const risk = measureMarketMakerRisk({
						nightStartMs: since.getTime(),
						night: exposure,
						total: exposure,
						marks: [
							{
								conditionId: h.conditionId,
								closed: false,
								tokens: [{ tokenId: "101" }, { tokenId: "102" }],
								outcomePrices: [0.5, 0.5],
							},
						],
					});
					expect(risk.openCostUsd).toBeCloseTo(2);
				}
			}
		},
	);

	it.each(["filled", "canceled"] as const)(
		"projects exact durable %s completion and placement time without releasing an unproven cancel",
		async (status) => {
			const h = await pendingOrder();
			const shares = status === "canceled" ? 3 : 5;
			const cost = status === "canceled" ? 1.41 : 2.35;
			const marker = {
				...h.marker,
				matchedShares: shares,
				quantityConflict: true,
			};
			await h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: marker,
			});
			const before = await h.read();
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				order_id: h.orderId,
				status,
				total_shares: shares,
				fill_price: 0.47,
				filled_size_usdc: cost,
				realized_fill_source: "paper_order_receipt",
				fill_accounting_resolution: {
					expectedPending: marker,
					matchedShares: shares,
					complete: true,
				},
				...(status === "canceled"
					? {
							final_order_observation: {
								source: "venue_get_order" as const,
								order_id: h.orderId,
								status: "canceled" as const,
								filled_size_usdc: cost,
								observed_at: new Date().toISOString(),
								fill_evidence: "paper_order_receipt" as const,
							},
						}
					: {}),
			});
			const complete = await h.snapshot();
			if (complete?.status !== "available")
				throw new Error("completion snapshot unavailable");
			expect(complete.pending).toEqual([]);
			expect(complete.orderContributions).toContainEqual(
				expect.objectContaining({
					clientOrderId: h.clientOrderId,
					orderId: h.orderId,
					unresolved: false,
					createdAtMs: before?.createdAt.getTime(),
					resolvedPending: marker,
					recordedShares: shares,
					recordedCostUsdc: cost,
					recordedFillSource: "paper_order_receipt",
				}),
			);
			const ordinary = await pendingOrder();
			await ordinary.ledger.markCanceled({
				client_order_id: ordinary.clientOrderId,
				reason: "quote_replaced",
			});
			const uncertain = await ordinary.snapshot();
			if (uncertain?.status !== "available")
				throw new Error("cancel snapshot unavailable");
			expect(uncertain.orderContributions).toContainEqual(
				expect.objectContaining({
					clientOrderId: ordinary.clientOrderId,
					unresolved: true,
					resolvedPending: null,
				}),
			);
			await ordinary.ledger.markCanceled({
				client_order_id: ordinary.clientOrderId,
				reason: "quote_replaced",
				confirmed_cancel: {
					order_id: ordinary.orderId,
					observed_at: new Date().toISOString(),
				},
			});
			const zero = await ordinary.snapshot();
			if (zero?.status !== "available")
				throw new Error("zero-proof snapshot unavailable");
			expect(zero.orderContributions).toContainEqual(
				expect.objectContaining({
					clientOrderId: ordinary.clientOrderId,
					unresolved: false,
					resolvedPending: null,
				}),
			);
			await h.db
				.update(polyCopyTradeFills)
				.set({
					attributes: {
						...(await h.read())?.attributes,
						fill_accounting_resolved: { ...marker, orderId: "another-order" },
					},
				})
				.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
			expect(await h.snapshot()).toMatchObject({
				status: "unavailable",
				reason: "inconsistent_data",
			});
		},
	);

	it.each([1000, 2000, 3000])(
		"bounds a deferred terminal read at %s against a concurrent durable resting observation",
		async (orderReadStartedAtMs) => {
			const h = await pendingOrder();
			await h.db
				.update(polyCopyTradeFills)
				.set({ mode: "live" })
				.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
			const base: FillAccountingPending = {
				...h.marker,
				mode: "live",
				restingObservedAtMs: 500,
			};
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "open",
				fill_accounting_pending: base,
			});
			const read = async () => {
				const row = (
					await h.ledger.listRecent({ billing_account_id: h.account })
				).find((row) => row.client_order_id === h.clientOrderId);
				if (!row) throw new Error("missing fixture");
				return row;
			};
			if (orderReadStartedAtMs === 3000)
				await h.ledger.updateStatus({
					client_order_id: h.clientOrderId,
					status: "open",
					fill_accounting_pending: { ...base, restingObservedAtMs: 2000 },
				});
			const observedRow = await read();
			let releaseRead: ((error: unknown) => void) | undefined;
			const deferred = new Promise<never>((_resolve, reject) => {
				releaseRead = reject;
			});
			const work = (async () => {
				try {
					await deferred;
				} catch (error) {
					await recoverPendingOrderAccounting(observedRow, error, {
						ledger: h.ledger,
						orderReadStartedAtMs,
						clock: () => new Date(5000),
						conditionId: h.conditionId,
						tradeReadSlackSec: 60,
						claimTradeRead: () => true,
						report() {},
						readTrades: async () => ({
							orderId: h.orderId,
							filledShares: 5,
							filledUsdc: 2.35,
							fillPrice: 0.47,
							tradeIds: ["exact-fixture-trade"],
						}),
					});
				}
			})();
			if (orderReadStartedAtMs !== 3000)
				await h.ledger.updateStatus({
					client_order_id: h.clientOrderId,
					status: "open",
					fill_accounting_pending: { ...base, restingObservedAtMs: 2000 },
				});
			if (!releaseRead) throw new Error("read not started");
			releaseRead({
				orderId: h.orderId,
				matchedShares: 5,
				limitPrice: 0.47,
				venueStatus: "filled",
			});
			if (orderReadStartedAtMs <= 2000) {
				await expect(work).rejects.toMatchObject({
					code: "pending_cancel_liveness_conflict",
				});
				expect(await h.read()).toMatchObject({
					status: "open",
					attributes: {
						fill_accounting_pending: {
							matchedShares: 5,
							restingObservedAtMs: 2000,
							nonRestingObservedAtMs: orderReadStartedAtMs,
						},
					},
				});
			} else {
				await work;
				expect(await h.read()).toMatchObject({
					status: "filled",
					shares: "5.00000000",
					attributes: { fill_accounting_pending: null },
				});
			}
		},
	);

	it("persists acknowledgement receipt time without allowing it to outrank stale or tied causal liveness", async () => {
		const h = await pendingOrder();
		await h.db
			.update(polyCopyTradeFills)
			.set({ mode: "live" })
			.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const marker: FillAccountingPending = {
			...h.marker,
			mode: "live",
			restingObservedAtMs: 3000,
		};
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "open",
			fill_accounting_pending: marker,
		});
		for (const start of [2500, 3000]) {
			await expect(
				h.ledger.markCanceled({
					client_order_id: h.clientOrderId,
					reason: "quote_replaced",
					fill_accounting_pending: { ...marker, nonRestingObservedAtMs: start },
					confirmed_cancel: {
						order_id: h.orderId,
						observed_at: new Date(start).toISOString(),
					},
					maker_cancel_ack: {
						billingAccountId: h.account,
						mode: "live",
						orderId: h.orderId,
						observedAt: new Date(start + 3000).toISOString(),
						observationStartedAtMs: start,
					},
				}),
			).rejects.toMatchObject({ code: "pending_cancel_liveness_conflict" });
			expect(await h.read()).toMatchObject({
				status: "open",
				attributes: {
					fill_accounting_pending: {
						restingObservedAtMs: 3000,
						nonRestingObservedAtMs: start,
					},
					maker_cancel_ack: {
						observation_started_at_ms: start,
						observed_at: new Date(start + 3000).toISOString(),
					},
				},
			});
		}
	});

	it("atomically retains an exact pending cancel acknowledgement through retries and open-market settled-zero recovery", async () => {
		const h = await pendingOrder();
		await h.db
			.update(polyCopyTradeFills)
			.set({ mode: "live" })
			.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const unknown: FillAccountingPending = {
			...h.marker,
			mode: "live",
			matchedShares: null,
			firstPositiveAtMs: null,
			latestMatchedIncreaseAtMs: null,
			nonRestingObservedAtMs: 500,
		};
		const write = {
			client_order_id: h.clientOrderId,
			reason: "quote_replaced" as const,
			fill_accounting_pending: unknown,
			confirmed_cancel: {
				order_id: h.orderId,
				observed_at: new Date(500).toISOString(),
			},
			maker_cancel_ack: {
				billingAccountId: h.account,
				mode: "live" as const,
				orderId: h.orderId,
				observedAt: new Date(1000).toISOString(),
				observationStartedAtMs: 500,
			},
		};
		await h.ledger.markCanceled(write);
		const initial = await h.read();
		expect(initial).toMatchObject({
			status: "canceled",
			attributes: {
				fill_accounting_pending: unknown,
				maker_cancel_ack: {
					source: "venue_cancel_ack",
					billing_account_id: h.account,
					mode: "live",
					order_id: h.orderId,
					observed_at: new Date(1000).toISOString(),
					observation_started_at_ms: 500,
				},
			},
		});
		await h.ledger.markCanceled(write);
		expect(await h.read()).toEqual(initial);
		const record = h.ledger.recordMakerCancelAck;
		if (!record) throw new Error("ack writer missing");
		await record({
			billingAccountId: h.account,
			mode: "live",
			clientOrderId: h.clientOrderId,
			orderId: h.orderId,
			observedAt: new Date(900).toISOString(),
			observationStartedAtMs: 400,
		});
		expect(await h.read()).toEqual(initial);
		await expect(
			h.ledger.markCanceled({
				...write,
				maker_cancel_ack: {
					...write.maker_cancel_ack,
					billingAccountId: randomUUID(),
				},
			}),
		).rejects.toThrow("maker_cancel_ack_identity_mismatch");
		let nowMs = 30999;
		const trades = vi.fn(async () => ({
			orderId: h.orderId,
			filledShares: 0,
			filledUsdc: 0,
			fillPrice: null,
			tradeIds: [],
		}));
		const deps = {
			ledger: {
				...h.ledger,
				listOpenOrPending: async () =>
					(
						await h.ledger.listOpenOrPending({ olderThanMs: 0, limit: 10000 })
					).filter((row) => row.client_order_id === h.clientOrderId),
			},
			getOrderForTenant: async () => ({ status: "not_found" as const }),
			readMarketClosed: async () => false,
			getOrderTradesForTenant: trades,
			logger: pino({ enabled: false }),
			metrics: { incr() {}, observe() {} },
			notFoundGraceMs: 1,
			clock: () => new Date(nowMs),
		} as unknown as OrderReconcilerDeps;
		await runReconcileOnce(deps);
		expect(trades).not.toHaveBeenCalled();
		expect((await h.read())?.attributes?.fill_accounting_pending).toMatchObject(
			{ matchedShares: null },
		);
		nowMs = 31000;
		await runReconcileOnce(deps);
		expect(await h.read()).toMatchObject({
			status: "canceled",
			attributes: {
				fill_accounting_pending: null,
				fill_accounting_resolved: unknown,
			},
		});
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			0,
		);
		const resolved = await h.read();
		await runReconcileOnce(deps);
		expect(await h.read()).toEqual(resolved);
		const repeated = await h.read();
		expect(Number(repeated?.shares ?? 0)).toBe(0);
		expect(Number(repeated?.attributes?.filled_size_usdc ?? 0)).toBe(0);
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			0,
		);
	});

	it.each([
		["receipt", "canceled"],
		["pending_error", "canceled"],
		["pending_error_larger_tape", "canceled"],
		["pending_error", "filled"],
	] as const)(
		"accepts %s accounting on a stored %s pending order while retaining its increased protection",
		async (observation, storedStatus) => {
			const h = await pendingOrder();
			await h.db
				.update(polyCopyTradeFills)
				.set({
					mode: "live",
					attributes: {
						...(await h.read())?.attributes,
						size_usdc: 7,
						limit_price: 0.7,
					},
				})
				.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
			const marker: FillAccountingPending = {
				...h.marker,
				mode: "live",
				limitPrice: 0.7,
				firstPositiveAtMs: 1000,
				latestMatchedIncreaseAtMs: 2000,
				nonRestingObservedAtMs: 3000,
			};
			await h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: marker,
			});
			if (storedStatus === "filled")
				await h.db
					.update(polyCopyTradeFills)
					.set({ status: storedStatus })
					.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
			const lookup = () =>
				h.ledger.findOpenForMakerMarket?.({
					billing_account_id: h.account,
					created_by_user_id: h.userId,
					target_id: h.target,
					market_id: h.market,
					token_id: "101",
				});
			expect(await lookup()).toEqual([]);
			const trades = async () => {
				if (observation === "receipt")
					throw new Error("partial receipt must not request zero resolution");
				return {
					orderId: h.orderId,
					filledShares: 7,
					filledUsdc: 4.2,
					fillPrice: 0.6,
					tradeIds: ["partial-trade"],
				};
			};
			const deps = {
				ledger: {
					...h.ledger,
					listOpenOrPending: async () =>
						(
							await h.ledger.listOpenOrPending({ olderThanMs: 0, limit: 10000 })
						).filter((row) => row.client_order_id === h.clientOrderId),
				},
				getOrderForTenant: async () => {
					if (observation !== "receipt")
						throw new FillAccountingPendingError(h.orderId, "awaiting tape", {
							matchedShares:
								observation === "pending_error_larger_tape" ? 5 : 7,
							limitPrice: 0.7,
							venueStatus: "partial",
						});
					return {
						found: {
							order_id: h.orderId,
							client_order_id: h.clientOrderId,
							status: "partial" as const,
							total_shares: 7,
							fill_price: 0.6,
							filled_size_usdc: 4.2,
							submitted_at: new Date(10000).toISOString(),
							attributes: {
								realizedFillSource: "clob_associated_trades" as const,
							},
						},
					};
				},
				getOrderTradesForTenant: trades,
				readMarketClosed: async () => false,
				logger: pino({ enabled: false }),
				metrics: { incr() {}, observe() {} },
				notFoundGraceMs: 1,
				clock: () => new Date(10000),
			} as unknown as OrderReconcilerDeps;
			for (let retry = 0; retry < 2; retry++) {
				await runReconcileOnce(deps);
				expect(await lookup()).toMatchObject([
					{ order_id: h.orderId, client_order_id: h.clientOrderId },
				]);
				expect(await h.read()).toMatchObject({
					status: storedStatus,
					shares: "7.00000000",
					price: "0.60000000",
					attributes: {
						filled_size_usdc: 4.2,
						realized_fill_source: "clob_associated_trades",
						fill_accounting_pending: {
							matchedShares: 7,
							limitPrice: 0.7,
							firstPositiveAtMs: 1000,
							latestMatchedIncreaseAtMs: 10000,
							restingObservedAtMs: 10000,
						},
					},
				});
				expect(
					(await h.read())?.attributes?.fill_accounting_resolved,
				).toBeUndefined();
				expect(
					(await h.read())?.attributes?.final_order_observation,
				).toBeUndefined();
				const snapshot = await h.ledger.readMakerMarketExposureSnapshot?.({
					billing_account_id: h.account,
					created_by_user_id: h.userId,
					market_id: h.market,
					mode: "live",
					orderIds: [h.clientOrderId],
				});
				if (snapshot?.status !== "available")
					throw new Error("partial accounting snapshot unavailable");
				expect(snapshot.pending).toContainEqual(
					expect.objectContaining({ matchedShares: 7 }),
				);
				expect(snapshot.orderContributions).toContainEqual(
					expect.objectContaining({
						clientOrderId: h.clientOrderId,
						unresolved: true,
						resolvedPending: null,
						recordedShares: 7,
						recordedCostUsdc: 4.2,
					}),
				);
			}
		},
	);

	it("resolves an exact unknown marker with gated zero history, projects its completion and suppresses stale retries", async () => {
		const h = await pendingOrder();
		await h.db
			.update(polyCopyTradeFills)
			.set({ mode: "live" })
			.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const unknown: FillAccountingPending = {
			...h.marker,
			mode: "live",
			matchedShares: null,
			firstPositiveAtMs: null,
			latestMatchedIncreaseAtMs: null,
			nonRestingObservedAtMs: 2000,
		};
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: unknown,
		});
		const zero = {
			client_order_id: h.clientOrderId,
			order_id: h.orderId,
			status: "canceled" as const,
			filled_size_usdc: 0,
			total_shares: 0,
			reason: "not_found_closed_market",
			final_order_observation: {
				source: "venue_trade_history" as const,
				order_id: h.orderId,
				status: "canceled" as const,
				filled_size_usdc: 0 as const,
				observed_at: new Date(3000).toISOString(),
				fill_evidence: "clob_order_trades_zero" as const,
			},
			fill_accounting_resolution: {
				matchedShares: 0,
				complete: true as const,
				expectedPending: unknown,
			},
		};
		// An explicit getOrder zero alone cannot clear unknown live accounting.
		await expect(
			h.ledger.updateStatus({
				...zero,
				final_order_observation: {
					...zero.final_order_observation,
					source: "venue_get_order",
					fill_evidence: "explicit_zero_size_matched",
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		await h.ledger.updateStatus(zero);
		const saved = await h.read();
		expect(saved).toMatchObject({
			status: "canceled",
			attributes: {
				fill_accounting_pending: null,
				fill_accounting_resolved: unknown,
			},
		});
		const snapshot = await h.ledger.readMakerMarketExposureSnapshot?.({
			billing_account_id: h.account,
			created_by_user_id: h.userId,
			market_id: h.market,
			mode: "live",
			orderIds: [h.clientOrderId],
		});
		if (snapshot?.status !== "available")
			throw new Error("zero completion snapshot unavailable");
		expect(snapshot.pending).toEqual([]);
		expect(snapshot.orderContributions).toContainEqual(
			expect.objectContaining({
				clientOrderId: h.clientOrderId,
				unresolved: false,
				resolvedPending: unknown,
				recordedShares: 0,
				recordedCostUsdc: 0,
				recordedFillSource: null,
			}),
		);
		expect(await h.tenant.cumulativeIntentForMarketToken(h.market, "101")).toBe(
			0,
		);
		await h.ledger.updateStatus(zero);
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "canceled",
			total_shares: 0,
			filled_size_usdc: 0,
			fill_accounting_pending: unknown,
		});
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: unknown,
		});
		expect(await h.read()).toEqual(saved);
		// A later authenticated resting observation must reacquire ownership.
		await expect(
			h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: { ...unknown, restingObservedAtMs: 4000 },
			}),
		).rejects.toMatchObject({ code: "pending_cancel_liveness_conflict" });
		expect((await h.read())?.attributes?.fill_accounting_pending).toMatchObject(
			{ restingObservedAtMs: 4000 },
		);
		await expect(h.ledger.updateStatus(zero)).rejects.toThrow(
			"ledger_final_accounting_unconfirmed",
		);
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: {
				...unknown,
				matchedShares: 2,
				firstPositiveAtMs: 4500,
				latestMatchedIncreaseAtMs: 4500,
				nonRestingObservedAtMs: 5000,
			},
		});
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "partial",
			total_shares: 1,
			fill_price: 0.5,
			filled_size_usdc: 0.5,
			realized_fill_source: "clob_associated_trades",
		});
		const rearmed = await h.ledger.readMakerMarketExposureSnapshot?.({
			billing_account_id: h.account,
			created_by_user_id: h.userId,
			market_id: h.market,
			mode: "live",
			orderIds: [h.clientOrderId],
		});
		if (rearmed?.status !== "available")
			throw new Error("rearmed positive snapshot unavailable");
		expect(rearmed.pending).toContainEqual(
			expect.objectContaining({ matchedShares: 2 }),
		);
		expect(rearmed.orderContributions).toContainEqual(
			expect.objectContaining({
				clientOrderId: h.clientOrderId,
				unresolved: true,
				resolvedPending: null,
				recordedShares: 1,
				recordedCostUsdc: 0.5,
			}),
		);
	});

	it.each([
		"concurrent_floor",
		"accepted_execution",
		"resting",
		"wrong_order",
		"positive_time",
		"raw_total",
		"positive_final",
	] as const)("refuses unknown zero completion after %s", async (conflict) => {
		const h = await pendingOrder();
		await h.db
			.update(polyCopyTradeFills)
			.set({ mode: "live" })
			.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const unknown: FillAccountingPending = {
			...h.marker,
			mode: "live",
			matchedShares: null,
			firstPositiveAtMs: null,
			latestMatchedIncreaseAtMs: null,
			nonRestingObservedAtMs: 2000,
		};
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: unknown,
		});
		if (conflict === "concurrent_floor")
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "canceled",
				fill_accounting_pending: {
					...unknown,
					matchedShares: 2,
					firstPositiveAtMs: 1000,
					latestMatchedIncreaseAtMs: 1000,
				},
			});
		if (conflict === "resting")
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "partial",
				fill_accounting_pending: { ...unknown, restingObservedAtMs: 4000 },
			});
		if (conflict === "accepted_execution")
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "partial",
				total_shares: 1,
				fill_price: 0.5,
				filled_size_usdc: 0.5,
				realized_fill_source: "clob_associated_trades",
			});
		if (conflict === "positive_time")
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "partial",
				fill_accounting_pending: {
					...unknown,
					firstPositiveAtMs: 1000,
					latestMatchedIncreaseAtMs: 1000,
				},
			});
		if (conflict === "raw_total" || conflict === "positive_final")
			await h.db
				.update(polyCopyTradeFills)
				.set({
					attributes: {
						...(await h.read())?.attributes,
						...(conflict === "raw_total"
							? { total_shares: 1 }
							: {
									final_order_observation: {
										source: "venue_get_order",
										order_id: h.orderId,
										status: "canceled",
										filled_size_usdc: 0.5,
										observed_at: new Date(1500).toISOString(),
										fill_evidence: "clob_associated_trades",
									},
								}),
					},
				})
				.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const before = await h.read();
		await expect(
			h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				order_id: h.orderId,
				status: "canceled",
				total_shares: 0,
				filled_size_usdc: 0,
				final_order_observation: {
					source: "venue_trade_history",
					order_id: conflict === "wrong_order" ? "another-order" : h.orderId,
					status: "canceled",
					filled_size_usdc: 0,
					observed_at: new Date(3000).toISOString(),
					fill_evidence: "clob_order_trades_zero",
				},
				fill_accounting_resolution: {
					matchedShares: 0,
					complete: true,
					expectedPending: unknown,
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		expect(await h.read()).toEqual(before);
	});

	it.each([
		"update_status",
		"pending_cancel",
		"plain_cancel",
		"confirmed_cancel",
	] as const)(
		"%s preserves resting ownership on stale/tied cancellation and commits the conflict marker",
		async (writer) => {
			const h = await pendingOrder();
			const resting = {
				...h.marker,
				restingObservedAtMs: 3000,
				nonRestingObservedAtMs: 2000,
			};
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "open",
				fill_accounting_pending: resting,
			});
			const writesMarker =
				writer === "update_status" || writer === "pending_cancel";
			for (const nonRestingObservedAtMs of [2500, 3000]) {
				const marker = {
					...h.marker,
					matchedShares: 6,
					latestMatchedIncreaseAtMs: 3500,
					nonRestingObservedAtMs,
				};
				const write =
					writer === "update_status"
						? h.ledger.updateStatus({
								client_order_id: h.clientOrderId,
								status: "canceled",
								fill_accounting_pending: marker,
							})
						: h.ledger.markCanceled({
								client_order_id: h.clientOrderId,
								reason: "quote_replaced",
								...(writer === "pending_cancel"
									? { fill_accounting_pending: marker }
									: {}),
								...(writer === "confirmed_cancel"
									? {
											confirmed_cancel: {
												order_id: h.orderId,
												observed_at: new Date(
													nonRestingObservedAtMs,
												).toISOString(),
											},
										}
									: {}),
							});
				await expect(write).rejects.toMatchObject({
					name: "PendingCancelLivenessConflictError",
					code: "pending_cancel_liveness_conflict",
					marker: {
						matchedShares: writesMarker ? 6 : 5,
						restingObservedAtMs: 3000,
					},
				});
				expect(await h.read()).toMatchObject({
					status: "open",
					attributes: {
						fill_accounting_pending: {
							matchedShares: writesMarker ? 6 : 5,
							restingObservedAtMs: 3000,
						},
					},
				});
				expect(
					(await h.read())?.attributes?.final_order_observation,
				).toBeUndefined();
			}
			await expect(
				h.ledger.updateStatus({
					client_order_id: h.clientOrderId,
					status: "canceled",
				}),
			).rejects.toMatchObject({ code: "pending_cancel_liveness_conflict" });
			expect(await h.read()).toMatchObject({ status: "open" });
			await expect(
				h.ledger.updateStatus({
					client_order_id: h.clientOrderId,
					order_id: h.orderId,
					status: "filled",
					total_shares: 5,
					fill_price: 0.47,
					filled_size_usdc: 2.35,
					realized_fill_source: "paper_order_receipt",
				}),
			).rejects.toMatchObject({ code: "pending_cancel_liveness_conflict" });
			expect(await h.read()).toMatchObject({
				status: "open",
				shares: "5.00000000",
				attributes: { filled_size_usdc: 2.35 },
			});
			// A strictly newer authenticated acknowledgement may release the slot,
			// retaining the pending quantity while recording its newer liveness fact.
			await h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				confirmed_cancel: {
					order_id: h.orderId,
					observed_at: new Date(4000).toISOString(),
				},
			});
			expect(await h.read()).toMatchObject({
				status: "canceled",
				attributes: {
					fill_accounting_pending: { nonRestingObservedAtMs: 4000 },
				},
			});
			await expect(
				h.ledger.markCanceled({
					client_order_id: h.clientOrderId,
					reason: "quote_replaced",
					fill_accounting_pending: { ...h.marker, restingObservedAtMs: 5000 },
				}),
			).rejects.toMatchObject({ code: "pending_cancel_liveness_conflict" });
			expect(await h.read()).toMatchObject({
				status: "canceled",
				attributes: { fill_accounting_pending: { restingObservedAtMs: 5000 } },
			});
		},
	);

	it("merges authenticated liveness observations monotonically in both ledger writers", async () => {
		const h = await pendingOrder();
		const first = {
			...h.marker,
			restingObservedAtMs: 2000,
			nonRestingObservedAtMs: 1000,
		};
		await expect(
			h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: first,
			}),
		).rejects.toMatchObject({ code: "pending_cancel_liveness_conflict" });
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "partial",
			fill_accounting_pending: { ...h.marker, restingObservedAtMs: 3000 },
		});
		await expect(
			h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: {
					...h.marker,
					restingObservedAtMs: 1500,
					nonRestingObservedAtMs: 2500,
				},
			}),
		).rejects.toMatchObject({ code: "pending_cancel_liveness_conflict" });
		expect((await h.read())?.attributes?.fill_accounting_pending).toMatchObject(
			{
				restingObservedAtMs: 3000,
				nonRestingObservedAtMs: 2500,
			},
		);
		await expect(
			h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "filled",
				total_shares: 5,
				fill_price: 0.47,
				filled_size_usdc: 2.35,
				realized_fill_source: "paper_order_receipt",
				fill_accounting_resolution: {
					expectedPending: first,
					matchedShares: 5,
					complete: true,
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		await expect(
			h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: { ...h.marker, restingObservedAtMs: -1 },
			}),
		).rejects.toThrow("fill_accounting_pending_invalid");
		const resting = {
			...h.marker,
			restingObservedAtMs: 3000,
			nonRestingObservedAtMs: 2500,
		};
		const complete = {
			client_order_id: h.clientOrderId,
			status: "filled" as const,
			total_shares: 5,
			fill_price: 0.47,
			filled_size_usdc: 2.35,
			realized_fill_source: "paper_order_receipt" as const,
		};
		await expect(
			h.ledger.updateStatus({
				...complete,
				fill_accounting_resolution: {
					expectedPending: resting,
					matchedShares: 5,
					complete: true,
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		const terminal = { ...resting, nonRestingObservedAtMs: 4000 };
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "canceled",
			fill_accounting_pending: terminal,
		});
		await h.ledger.updateStatus({
			...complete,
			fill_accounting_resolution: {
				expectedPending: terminal,
				matchedShares: 5,
				complete: true,
			},
		});
		// A duplicate terminal read may have a later liveness timestamp. It cannot
		// reacquire accounting ownership after the same authenticated fill resolved.
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: { ...terminal, nonRestingObservedAtMs: 5000 },
		});
		expect((await h.read())?.attributes?.fill_accounting_pending).toBeNull();
	});

	it("atomically releases the quote slot, preserves the matched floor through partial and zero evidence, and resolves exact complete accounting", async () => {
		const h = await pendingOrder();
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: h.marker,
		});
		expect(await h.read()).toMatchObject({
			status: "canceled",
			shares: null,
			attributes: { fill_accounting_pending: h.marker },
		});
		await h.ledger.insertPending(h.quote("101", "0"));
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "partial",
			total_shares: 3,
			fill_price: 0.4,
			filled_size_usdc: 1.2,
			realized_fill_source: "paper_order_receipt",
		});
		expect(await h.read()).toMatchObject({
			status: "canceled",
			shares: "3.00000000",
			attributes: { filled_size_usdc: 1.2, fill_accounting_pending: h.marker },
		});
		const snapshot = await h.snapshot();
		expect(snapshot?.status).toBe("available");
		if (snapshot?.status !== "available")
			throw new Error("snapshot unavailable");
		expect(snapshot.rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					token_id: "101",
					executed_shares: 3,
					executed_usdc: 1.2,
				}),
			]),
		);
		expect(snapshot.orderContributions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					clientOrderId: h.clientOrderId,
					shares: 3,
					costUsdc: 1.2,
				}),
			]),
		);
		expect(snapshot.pending).toEqual([h.marker]);
		expect(
			await h.tenant.marketExposureSnapshot?.(h.market, {
				mode: "paper",
				orderIds: [h.clientOrderId],
			}),
		).toEqual(snapshot);
		await expect(
			h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "canceled",
				filled_size_usdc: 0,
				final_order_observation: {
					source: "venue_cancel",
					order_id: h.orderId,
					status: "canceled",
					filled_size_usdc: 0,
					observed_at: new Date().toISOString(),
					fill_evidence: "paper_order_receipt",
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "canceled",
			total_shares: 3,
			fill_price: 0.5,
			filled_size_usdc: 1.5,
			realized_fill_source: "paper_order_receipt",
		});
		expect(await h.read()).toMatchObject({
			status: "canceled",
			attributes: { filled_size_usdc: 1.5, fill_accounting_pending: h.marker },
		});
		await expect(
			h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "filled",
				total_shares: 5,
				fill_price: 0.2,
				filled_size_usdc: 1,
				realized_fill_source: "paper_order_receipt",
				fill_accounting_resolution: {
					matchedShares: 5,
					complete: true,
					expectedPending: h.marker,
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		await expect(
			h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "partial",
				total_shares: 5,
				fill_price: 0.44,
				filled_size_usdc: 2.2,
				realized_fill_source: "paper_order_receipt",
				fill_accounting_resolution: {
					matchedShares: 5,
					complete: true,
					expectedPending: h.marker,
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		expect(await h.read()).toMatchObject({
			status: "canceled",
			attributes: { fill_accounting_pending: h.marker },
		});
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "filled",
			total_shares: 5,
			fill_price: 0.44,
			filled_size_usdc: 2.2,
			realized_fill_source: "paper_order_receipt",
			fill_accounting_resolution: {
				matchedShares: 5,
				complete: true,
				expectedPending: h.marker,
			},
		});
		expect(await h.read()).toMatchObject({
			status: "filled",
			shares: "5.00000000",
			attributes: { filled_size_usdc: 2.2, fill_accounting_pending: null },
		});
	});

	it("serializes marker writers, rejects identity substitution and retains absolute observation times", async () => {
		const h = await pendingOrder();
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: h.marker,
		});
		await Promise.all([
			h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "canceled",
				fill_accounting_pending: {
					...h.marker,
					matchedShares: 7,
					latestMatchedIncreaseAtMs: 2000,
				},
			}),
			h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: {
					...h.marker,
					matchedShares: 6,
					firstPositiveAtMs: 3000,
					latestMatchedIncreaseAtMs: 3000,
				},
			}),
		]);
		const current = await h.read();
		expect(current?.attributes).toMatchObject({
			fill_accounting_pending: { matchedShares: 7, firstPositiveAtMs: 1000 },
		});
		const savedMarker = current?.attributes?.fill_accounting_pending as
			| FillAccountingPending
			| undefined;
		if (!savedMarker) throw new Error("marker missing");
		const latest = savedMarker.latestMatchedIncreaseAtMs;
		expect(latest).toBeGreaterThanOrEqual(2000);
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: {
				...h.marker,
				limitPrice: 0.5,
				firstPositiveAtMs: 4000,
				latestMatchedIncreaseAtMs: 4000,
			},
		});
		expect((await h.read())?.attributes).toMatchObject({
			fill_accounting_pending: {
				matchedShares: 7,
				firstPositiveAtMs: 1000,
				latestMatchedIncreaseAtMs: latest,
				limitPrice: 0.5,
			},
		});
		await expect(
			h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "canceled",
				fill_accounting_pending: { ...h.marker, tokenId: "202" },
			}),
		).rejects.toThrow("fill_accounting_pending_identity_mismatch");
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_session_stopped",
			confirmed_cancel: {
				order_id: h.orderId,
				observed_at: new Date().toISOString(),
			},
		});
		expect((await h.read())?.attributes).toMatchObject({
			fill_accounting_pending: { matchedShares: 7 },
		});
		expect(
			(await h.read())?.attributes?.final_order_observation,
		).toBeUndefined();
	});

	it("recovers pending accounting through a terminal holding lifecycle and gives explicit zero inclusion", async () => {
		const h = await pendingOrder();
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: h.marker,
		});
		await h.db
			.update(polyCopyTradeFills)
			.set({
				status: "filled",
				shares: "3",
				price: "0.4",
				positionLifecycle: "redeemed",
			})
			.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const snapshot = await h.snapshot();
		expect(snapshot?.status).toBe("available");
		if (snapshot?.status !== "available")
			throw new Error("snapshot unavailable");
		expect(snapshot.pending).toEqual([h.marker]);
		expect(snapshot.orderContributions).toEqual([
			expect.objectContaining({
				clientOrderId: h.clientOrderId,
				status: "filled",
				positionLifecycle: "redeemed",
				positionIncluded: false,
				recordedShares: 3,
				recordedCostUsdc: 1.2,
				recordedFillSource: "paper_order_receipt",
				shares: 0,
				costUsdc: 0,
			}),
		]);
		expect(await h.ledger.listOpenOrPending({ olderThanMs: -1000 })).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ client_order_id: h.clientOrderId }),
			]),
		);
		expect(
			await h.ledger.listMakerRecoveryPage?.({
				billingAccountId: h.account,
				mode: "paper",
			}),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ client_order_id: h.clientOrderId }),
			]),
		);
	});

	it("retains recovery and reservation when final zero proof races durable pending release", async () => {
		const h = await pendingOrder();
		await Promise.all([
			h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				confirmed_cancel: {
					order_id: h.orderId,
					observed_at: new Date().toISOString(),
				},
			}),
			h.ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_replaced",
				fill_accounting_pending: h.marker,
			}),
		]);
		expect(await h.read()).toMatchObject({
			status: "canceled",
			shares: null,
			attributes: { fill_accounting_pending: h.marker },
		});
		expect(
			await h.tenant.cumulativeIntentForMarketToken(h.market, "101"),
		).toBeCloseTo(2.35);
		expect(await h.snapshot()).toMatchObject({
			status: "available",
			pending: [h.marker],
		});
		const [mapped] = (
			await h.ledger.listRecent({ billing_account_id: h.account })
		).filter((row) => row.client_order_id === h.clientOrderId);
		if (!mapped) throw new Error("row missing");
		expect(ledgerCountedIntentUsdc(mapped)).toBeCloseTo(
			await h.tenant.cumulativeIntentForMarketToken(h.market, "101"),
		);

		expect(
			await h.ledger.listMakerRecoveryPage?.({
				billingAccountId: h.account,
				mode: "paper",
			}),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ client_order_id: h.clientOrderId }),
			]),
		);
		await h.ledger.insertPending(h.quote("101", "0"));
	});

	it("requires the locked marker token, resolves increased and unknown floors, and accepts only equivalent completed retries", async () => {
		const h = await pendingOrder();
		const unknown = {
			...h.marker,
			matchedShares: null,
			firstPositiveAtMs: null,
			latestMatchedIncreaseAtMs: null,
		};
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: unknown,
		});
		const known = advanceFillAccountingPending(unknown, 2, 2000);
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "canceled",
			fill_accounting_pending: known,
		});
		// This six-decimal pair has a representable shortfall below 1e-6.
		const matchedFloor = 5.000004;
		const recordedShares = 5.000003;
		const recordedCost = recordedShares * 0.44;
		expect(matchedFloor - recordedShares).toBeLessThanOrEqual(1e-6);
		const advanced = advanceFillAccountingPending(known, matchedFloor, 3000);
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "canceled",
			fill_accounting_pending: advanced,
		});
		const settlement = {
			client_order_id: h.clientOrderId,
			order_id: h.orderId,
			status: "filled" as const,
			total_shares: recordedShares,
			fill_price: 0.44,
			filled_size_usdc: recordedCost,
			realized_fill_source: "paper_order_receipt" as const,
		};
		await expect(
			h.ledger.updateStatus({
				...settlement,
				fill_accounting_resolution: {
					matchedShares: recordedShares,
					complete: true,
					expectedPending: known,
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		expect((await h.read())?.attributes).toMatchObject({
			fill_accounting_pending: advanced,
		});
		await h.ledger.updateStatus({
			...settlement,
			fill_accounting_pending: advanced,
			fill_accounting_resolution: {
				matchedShares: recordedShares,
				complete: true,
				expectedPending: advanced,
			},
		});
		await h.ledger.updateStatus({
			...settlement,
			fill_accounting_pending: advanced,
			fill_accounting_resolution: {
				matchedShares: recordedShares,
				complete: true,
				expectedPending: advanced,
			},
		});
		expect(await h.read()).toMatchObject({
			status: "filled",
			attributes: {
				fill_accounting_pending: null,
				filled_size_usdc: recordedCost,
			},
		});
		const completed = await h.read();
		for (const status of ["partial", "open", "pending", "canceled"] as const) {
			await h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				order_id: h.orderId,
				status,
				fill_accounting_pending: advanced,
			});
			expect(await h.read()).toEqual(completed);
		}
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			order_id: h.orderId,
			status: "partial",
			fill_accounting_pending: advanced,
			total_shares: 2,
			fill_price: 0.44,
			filled_size_usdc: 0.88,
			realized_fill_source: "paper_order_receipt",
		});
		expect(await h.read()).toEqual(completed);
		await expect(
			h.ledger.updateStatus({
				client_order_id: h.clientOrderId,
				status: "partial",
				fill_accounting_pending: {
					...advanced,
					billingAccountId: randomUUID(),
				},
			}),
		).rejects.toThrow("fill_accounting_pending_identity_mismatch");
		await h.db
			.update(polyCopyTradeFills)
			.set({ positionLifecycle: "closed" })
			.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const closed = await h.snapshot();
		expect(closed).toMatchObject({
			status: "available",
			rows: [],
			pending: [],
			orderContributions: [
				{
					clientOrderId: h.clientOrderId,
					status: "filled",
					positionLifecycle: "closed",
					positionIncluded: false,
					shares: 0,
					costUsdc: 0,
					recordedShares,
					recordedCostUsdc: recordedCost,
					recordedFillSource: "paper_order_receipt",
				},
			],
		});
		await h.db
			.update(polyCopyTradeFills)
			.set({ positionLifecycle: "open" })
			.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const beforeRetry = await h.read();

		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: advanced,
		});
		expect(await h.read()).toEqual(beforeRetry);
		const increased = advanceFillAccountingPending(advanced, 7, 4000);
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "partial",
			fill_accounting_pending: increased,
		});
		expect((await h.read())?.attributes).toMatchObject({
			fill_accounting_pending: increased,
		});

		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: increased,
		});
		expect(await h.read()).toMatchObject({
			status: "filled",
			shares: recordedShares.toFixed(8),
			attributes: {
				fill_accounting_pending: increased,
				filled_size_usdc: recordedCost,
			},
		});
		await expect(
			h.ledger.updateStatus({
				...settlement,
				total_shares: 6,
				fill_price: 0.4,
				filled_size_usdc: 2.4,
				fill_accounting_pending: advanced,
				fill_accounting_resolution: {
					matchedShares: 6,
					complete: true,
					expectedPending: advanced,
				},
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
	});

	it("persists pending cancellation in one hot statement and leaves malformed durable state untouched", async () => {
		const h = await pendingOrder();
		let statements = 0;
		const hotDb = {
			update: () => {
				statements++;
				return h.db.update(polyCopyTradeFills);
			},
			transaction: () => {
				throw new Error("pending_cancel_must_autocommit");
			},
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const ledger = createOrderLedger({
			db: h.db as unknown as PostgresJsDatabase<Record<string, unknown>>,
			readDb: h.db as unknown as PostgresJsDatabase<Record<string, unknown>>,
			hotDb,
			logger: pino({ enabled: false }),
			resolveExecutionMode: async () => "paper",
		});
		await ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: h.marker,
		});
		expect(statements).toBe(1);
		expect(await h.read()).toMatchObject({
			status: "canceled",
			attributes: { fill_accounting_pending: h.marker },
		});
		const malformed = { ...h.marker, matchedShares: "invalid" };
		await h.db
			.update(polyCopyTradeFills)
			.set({
				attributes: { token_id: "101", fill_accounting_pending: malformed },
			})
			.where(eq(polyCopyTradeFills.clientOrderId, h.clientOrderId));
		const before = await h.read();
		await expect(
			ledger.markCanceled({
				client_order_id: h.clientOrderId,
				reason: "quote_session_stopped",
				fill_accounting_pending: h.marker,
			}),
		).rejects.toThrow("fill_accounting_pending_invalid");
		expect(await h.read()).toEqual(before);
		expect(statements).toBe(2);
	});

	it("projects a still-resting partial marker with authenticated cumulative facts from the same snapshot", async () => {
		const h = await pendingOrder();
		await h.ledger.updateStatus({
			client_order_id: h.clientOrderId,
			status: "partial",
			fill_accounting_pending: h.marker,
			total_shares: 2,
			fill_price: 0.44,
			filled_size_usdc: 0.88,
			realized_fill_source: "paper_order_receipt",
		});
		expect(await h.snapshot()).toMatchObject({
			status: "available",
			pending: [h.marker],
			orderContributions: [
				{
					clientOrderId: h.clientOrderId,
					status: "partial",
					positionLifecycle: "open",
					positionIncluded: true,
					shares: 2,
					costUsdc: 0.88,
					recordedShares: 2,
					recordedCostUsdc: 0.88,
					recordedFillSource: "paper_order_receipt",
				},
			],
		});
	});

	it("fails closed on missing identities and real projection overflow", async () => {
		const h = await pendingOrder();
		expect(
			await h.tenant.marketExposureSnapshot?.(h.market, {
				mode: "paper",
				orderIds: ["missing"],
			}),
		).toMatchObject({ status: "unavailable", reason: "missing_identity" });
		await h.ledger.markCanceled({
			client_order_id: h.clientOrderId,
			reason: "quote_replaced",
			fill_accounting_pending: h.marker,
		});
		const template = await h.read();
		if (!template) throw new Error("seed missing");
		await h.db.insert(polyCopyTradeFills).values(
			Array.from({ length: 256 }, () => {
				const id = randomUUID();
				return {
					...template,
					fillId: id,
					clientOrderId: id,
					orderId: `ord-${id}`,
					status: "canceled",
					attributes: { token_id: "101", size_usdc: 2.35, limit_price: 0.47 },
				};
			}),
		);
		expect(await h.snapshot()).toMatchObject({
			status: "unavailable",
			reason: "overflow",
		});
	});
});
