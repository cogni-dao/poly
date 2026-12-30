// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real PostgreSQL proof of the market-maker ledger identity (task.1791071054):
 * the family passes the lineage CHECK, one open quote per (tenant, target,
 * token) through the market-token index (version 0 quotes one level), the resting sweep's 10-minute boundary, and the per-market
 * exposure read the planner's account facts come from.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { polyMergeJobs } from "@cogni/db-schema/poly-merge-jobs";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { drizzle } from "drizzle-orm/postgres-js";
import pino, { type Logger } from "pino";
import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { createOrderLedger } from "@/features/trading/order-ledger";
import {
	AlreadyRestingError,
	type InsertPendingInput,
	REWARDS_MAKER_QUOTE_ALGORITHM_ID,
} from "@/features/trading/order-ledger.types";
import {
	billingAccounts,
	polyAlgorithmInputSnapshots,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
	users,
} from "@/shared/db/schema";
import { summarizeDbPlan } from "@/shared/observability/db-plan-summary";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";
import { prepareHydrationIndexes } from "../../../../scripts/db/poly-hydration-indexes.mjs";

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		log: pino({ enabled: false }),
		getBoundedPaperExecutor: vi.fn(),
	}),
}));

const FAMILY = "poly.market-maker.two-sided";
const condId64 = () =>
	`0x${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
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
	const conditionId = condId64();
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
		makerReadConcurrency: 1,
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
		price?: string;
		positionLifecycle?: string;
		/** `null` = a row that never got a venue order id (e.g. a CLOB rejection). */
		orderId?: string | null;
		/** Old copy-trade position-gap rows stamp this attribute (task.1791071283). */
		positionGapVersion?: string;
		positionBranch?: string;
		endDate?: string;
		algorithmId?: string | null;
		mode?: "live" | "paper";
		marketId?: string;
		filledSizeUsdc?: string;
		side?: "BUY" | "SELL";
	}) {
		const id = randomUUID();
		const createdAt = new Date(Date.now() - row.ageMinutes * 60_000);
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: account,
			createdByUserId: userId,
			targetId: row.target ?? target,
			fillId: id,
			marketId: row.marketId ?? market,
			observedAt: createdAt,
			clientOrderId: id,
			orderId: row.orderId === undefined ? `ord-${id}` : row.orderId,
			status: row.status,
			mode: row.mode ?? "paper",
			attributes: {
				token_id: row.token ?? "101",
				size_usdc: 2.35,
				limit_price: 0.47,
				quote_level: "0",
				...(row.filledSizeUsdc !== undefined
					? { filled_size_usdc: row.filledSizeUsdc }
					: {}),
				...(row.side ? { side: row.side } : {}),
				...(row.positionGapVersion
					? { position_gap_version: row.positionGapVersion }
					: {}),
				...(row.positionBranch ? { position_branch: row.positionBranch } : {}),
				...(row.endDate !== undefined ? { end_date: row.endDate } : {}),
			},
			...(row.shares ? { shares: row.shares, price: row.price ?? "0.47" } : {}),
			...(row.positionLifecycle
				? { positionLifecycle: row.positionLifecycle }
				: {}),
			...(row.family === false
				? {}
				: {
						algorithmId:
							row.algorithmId === undefined ? FAMILY : row.algorithmId,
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
	async function seedMergeJob(job: {
		billingAccountId?: string;
		funderAddress?: string;
		conditionId?: string;
		yesPositionId?: string;
		noPositionId?: string;
		mergeAmountAtomic: string;
		expectedUsdcAtomic?: string;
		status?: string;
		dryRun?: boolean;
		confirmedAt?: Date | null;
	}) {
		const id = randomUUID();
		await db.insert(polyMergeJobs).values({
			id,
			billingAccountId: job.billingAccountId ?? account,
			funderAddress: (job.funderAddress ?? `0x${"1".repeat(40)}`).toLowerCase(),
			conditionId: (job.conditionId ?? conditionId).toLowerCase(),
			yesPositionId: job.yesPositionId ?? "101",
			noPositionId: job.noPositionId ?? "102",
			protocol: "ctf",
			flavor: "ctf-standard",
			collateralToken: `0x${"2".repeat(40)}`,
			mergeAmountAtomic: job.mergeAmountAtomic,
			expectedUsdcAtomic: job.expectedUsdcAtomic ?? job.mergeAmountAtomic,
			status: job.status ?? "confirmed",
			dryRun: job.dryRun ?? false,
			confirmedAt: job.confirmedAt === undefined ? new Date() : job.confirmedAt,
		});
		return id;
	}
	return {
		db,
		userId,
		account,
		conditionId,
		market,
		target,
		ledger,
		tenant,
		quote,
		seed,
		seedMergeJob,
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

	it("stores a sha256 entry config hash on the pending row and keeps it through receipt and cancel; a malformed one is dropped (task.1791071163)", async () => {
		const h = await harness();
		const entry = hash("e");
		const stamped = h.quote("101", "0");
		stamped.intent.attributes = {
			...stamped.intent.attributes,
			entry_config_hash: entry,
		};
		await h.ledger.insertPending(stamped);
		const malformed = h.quote("202", "0");
		malformed.intent.attributes = {
			...malformed.intent.attributes,
			entry_config_hash: "not-a-hash",
		};
		await h.ledger.insertPending(malformed);
		const orderId = `quote-${stamped.intent.client_order_id}`;
		await h.ledger.markOrderId({
			client_order_id: stamped.intent.client_order_id,
			receipt: {
				order_id: orderId,
				client_order_id: stamped.intent.client_order_id,
				status: "open",
				filled_size_usdc: 0,
				submitted_at: new Date().toISOString(),
			},
		});
		await h.ledger.markCanceled({
			client_order_id: stamped.intent.client_order_id,
			reason: "quote_replaced",
		});
		const rows = await h.ledger.listRecent({ billing_account_id: h.account });
		const byClient = (id: string) =>
			rows.find((row) => row.client_order_id === id);
		expect(
			byClient(stamped.intent.client_order_id)?.attributes?.entry_config_hash,
		).toBe(entry);
		expect(
			byClient(malformed.intent.client_order_id)?.attributes,
		).not.toHaveProperty("entry_config_hash");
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

	it("selects an old open position_gap_version=3 row for the 2-minute TTL cancel (task.1791071283)", async () => {
		const h = await harness();
		const orphan = await h.seed({
			status: "open",
			ageMinutes: 5,
			family: false,
			target: randomUUID(),
			positionGapVersion: "3",
		});
		const fresh = await h.seed({
			status: "open",
			ageMinutes: 1,
			family: false,
			target: randomUUID(),
			positionGapVersion: "3",
		});
		const stale = (await h.ledger.findStaleOpen({ max_age_minutes: 2 }))
			.filter((row) => row.billing_account_id === h.account)
			.map((row) => row.client_order_id);
		expect(stale).toContain(orphan);
		expect(stale).not.toContain(fresh);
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
	it("returns one lot per filled order, oldest fill first, adding up to the row (bug.5273)", async () => {
		const h = await harness();
		// t5b W35 Pune: Desai 5 at 0.20, then 5 at 0.29; an open order and a canceled one add no lot.
		await h.seed({
			status: "filled",
			ageMinutes: 3,
			shares: "5",
			price: "0.20",
		});
		await h.seed({
			status: "filled",
			ageMinutes: 1,
			shares: "5",
			price: "0.29",
		});
		await h.seed({ status: "open", ageMinutes: 2 });
		const rows = await h.tenant.marketExposure(h.market, { with_lots: true });
		const row = rows.find(
			(candidate) =>
				candidate.target_id === h.target && candidate.token_id === "101",
		);
		expect(row?.executed_shares).toBe(10);
		expect(row?.executed_usdc).toBeCloseTo(2.45, 6);
		expect(
			row?.lots?.map(({ shares, costUsdc }) => [shares, costUsdc]),
		).toEqual([
			[5, 1],
			[5, 1.45],
		]);
		expect(row?.lots?.[0]?.atMs).toBeLessThan(row?.lots?.[1]?.atMs ?? 0);
		const sum = (row?.lots ?? []).reduce((acc, lot) => acc + lot.shares, 0);
		expect(sum).toBe(row?.executed_shares);
		// A token with only an open order has no lots.
		const openOnly = await h.seed({
			status: "open",
			ageMinutes: 1,
			token: "202",
		});
		expect(openOnly).toBeTruthy();
		const again = await h.tenant.marketExposure(h.market, { with_lots: true });
		expect(
			again.find((candidate) => candidate.token_id === "202")?.lots,
		).toBeUndefined();
		// Key absent (no option): no lots on any row.
		const plain = await h.tenant.marketExposure(h.market);
		expect(plain.some((candidate) => candidate.lots !== undefined)).toBe(false);
	});

	it("the exposure read is one grouped query with or without lots, and its text has no lots aggregate while the key is absent (bug.5273)", async () => {
		const h = await harness();
		await h.seed({
			status: "filled",
			ageMinutes: 2,
			shares: "5",
			price: "0.20",
		});
		const statements: string[] = [];
		const logged = drizzle(
			postgres(process.env.DATABASE_SERVICE_URL as string, { max: 1 }),
			{ logger: { logQuery: (query) => void statements.push(query) } },
		);
		const ledger = createOrderLedger({
			db: logged as unknown as PostgresJsDatabase<Record<string, unknown>>,
			makerReadConcurrency: 1,
			readDb: logged as unknown as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: logged as unknown as PostgresJsDatabase<Record<string, unknown>>,
			appDb: logged as unknown as PostgresJsDatabase<Record<string, unknown>>,
			logger: pino({ enabled: false }),
			resolveExecutionMode: async () => "paper",
		});
		const tenantArgs = {
			billing_account_id: h.account,
			created_by_user_id: (
				await h.db
					.select()
					.from(billingAccounts)
					.where(eq(billingAccounts.id, h.account))
			)[0]?.ownerUserId as string,
			market_id: h.market,
		};
		const grouped = () =>
			statements.filter(
				(statement) =>
					statement.includes("poly_copy_trade_fills") &&
					statement.toLowerCase().includes("group by"),
			);
		await ledger.readMakerMarketExposure?.(tenantArgs);
		const absent = grouped();
		expect(absent).toHaveLength(1);
		expect(absent[0]).not.toContain("jsonb_agg");
		statements.length = 0;
		await ledger.readMakerMarketExposure?.({ ...tenantArgs, with_lots: true });
		const set = grouped();
		expect(set).toHaveLength(1);
		expect(set[0]).toContain("jsonb_agg");
		// The same read otherwise: removing the lots clause leaves today's text.
		expect(set[0]?.length).toBeGreaterThan(absent[0]?.length ?? 0);
	});

	it("reads one algorithm's executed fills over both guard windows in one statement (task.1791071078, bug.5281)", async () => {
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
		// bug.5281: both windows in one statement; each equals its one-window read.
		const nightSince = new Date(Date.now() - 30 * 60_000);
		const since = new Date(Date.now() - 2 * 60 * 60_000);
		const windows = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
		});
		// Token 101 traded only before the night start: total only.
		expect(windows.night).toHaveLength(1);
		expect(windows.night[0]).toMatchObject({
			market_id: h.market,
			token_id: "202",
			executed_shares: 4,
		});
		expect(windows.night[0]?.executed_usdc).toBeCloseTo(1.88, 6);
		const all = windows.total;
		expect(all.find((row) => row.token_id === "202")?.executed_shares).toBe(4);
		const same = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: since,
		});
		expect(same.night).toEqual(same.total);
		await expect(
			h.tenant.algorithmExposureWindows({
				algorithm_id: FAMILY,
				since: nightSince,
				night_since: since,
			}),
		).rejects.toThrow("exposure_window_order");
		expect(all.map((row) => row.token_id).sort()).toEqual(["101", "202"]);
	});
});

describe("guard exposure plan probe on real PostgreSQL (bug.5281)", () => {
	it("explains the folded statement once after the first guard read and logs labels only", async () => {
		const h = await harness();
		await h.seed({ status: "filled", ageMinutes: 60, shares: "5" });
		await h.seed({
			status: "filled",
			ageMinutes: 10,
			token: "202",
			shares: "4",
		});
		const lines: Record<string, unknown>[] = [];
		const push = (fields: unknown) => {
			if (fields && typeof fields === "object")
				lines.push(fields as Record<string, unknown>);
		};
		const logger = {
			debug: push,
			info: push,
			warn: push,
			error: push,
			child: () => logger,
		};
		const db = h.db as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const ledger = createOrderLedger({
			db,
			makerReadConcurrency: 1,
			readDb: db,
			hotDb: db,
			logger: logger as unknown as Logger,
			resolveExecutionMode: async () => "paper",
		});
		const args = {
			billing_account_id: h.account,
			created_by_user_id: h.userId,
			algorithm_id: FAMILY,
			since: new Date(Date.now() - 2 * 60 * 60_000),
			night_since: new Date(Date.now() - 30 * 60_000),
		};
		const windows = await ledger.readMakerAlgorithmExposureWindows?.(args);
		expect(windows?.night.map((row) => row.token_id)).toEqual(["202"]);
		expect(windows?.total.map((row) => row.token_id).sort()).toEqual([
			"101",
			"202",
		]);
		const planLines = () =>
			lines.filter((line) => line.event === "poly.maker_guard_read.plan");
		for (let i = 0; i < 100 && planLines().length === 0; i += 1)
			await new Promise((resolve) => setTimeout(resolve, 20));
		await ledger.readMakerAlgorithmExposureWindows?.(args);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(planLines()).toHaveLength(1);
		const probe = planLines()[0]?.probe as {
			status: string;
			plan: { nodes: Array<{ relation: string | null; node: string | null }> };
		};
		expect(probe.status).toBe("captured");
		expect(
			probe.plan.nodes.some(
				(node) => node.relation === "poly_copy_trade_fills",
			),
		).toBe(true);
		const text = JSON.stringify(probe.plan);
		expect(text).not.toContain(h.account);
		expect(text).not.toContain(FAMILY);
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

	it("persists allowlisted position_branch and ISO end_date and drops invalid values (task.1791071363)", async () => {
		const h = await harness();
		const validIso = "2026-12-30T16:00:00.000Z";
		const validInput = h.quote("101", "1");
		await h.ledger.insertQuotePending({
			...validInput,
			mode: "paper",
			intent: {
				...validInput.intent,
				attributes: {
					...validInput.intent.attributes,
					position_branch: "rewards_maker",
					end_date: validIso,
				},
			},
		});
		const invalidInput = h.quote("202", "1");
		await h.ledger.insertQuotePending({
			...invalidInput,
			mode: "paper",
			intent: {
				...invalidInput.intent,
				attributes: {
					...invalidInput.intent.attributes,
					position_branch: "untrusted_branch",
					end_date: "not-a-timestamp",
				},
			},
		});
		const saved = await h.db
			.select({
				coid: polyCopyTradeFills.clientOrderId,
				attrs: polyCopyTradeFills.attributes,
			})
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.billingAccountId, h.account));
		const validRow = saved.find(
			(r) => r.coid === validInput.intent.client_order_id,
		);
		const invalidRow = saved.find(
			(r) => r.coid === invalidInput.intent.client_order_id,
		);
		expect(validRow?.attrs?.position_branch).toBe("rewards_maker");
		expect(validRow?.attrs?.end_date).toBe(validIso);
		expect(invalidRow?.attrs?.position_branch).toBeUndefined();
		expect(invalidRow?.attrs?.end_date).toBeUndefined();
	});

	it("bounds rewards_maker findStaleOpen by 24h ceiling, end_date+1h grace, and safe CASE WHEN regex (task.1791071363)", async () => {
		const h = await harness();
		const keep60m = await h.seed({
			status: "open",
			ageMinutes: 60,
			token: "101",
			positionBranch: "rewards_maker",
			endDate: new Date(Date.now() + 6 * 3_600_000).toISOString(),
		});
		const keepMalformed = await h.seed({
			status: "open",
			ageMinutes: 60,
			token: "102",
			positionBranch: "rewards_maker",
			endDate: "corrupt-date-string",
		});
		const sweep24h = await h.seed({
			status: "open",
			ageMinutes: 1_445,
			token: "103",
			positionBranch: "rewards_maker",
			endDate: new Date(Date.now() + 6 * 3_600_000).toISOString(),
		});
		const sweepExpired = await h.seed({
			status: "open",
			ageMinutes: 60,
			token: "104",
			positionBranch: "rewards_maker",
			endDate: new Date(Date.now() - 2 * 3_600_000).toISOString(),
		});
		const stale = (await h.ledger.findStaleOpen({ max_age_minutes: 2 }))
			.filter((row) => row.billing_account_id === h.account)
			.map((row) => row.client_order_id)
			.sort();
		expect(stale).toEqual([sweep24h, sweepExpired].sort());
		expect(stale).not.toContain(keep60m);
		expect(stale).not.toContain(keepMalformed);
	});

	it("includes pre-risk_start open rewards-maker rows and excludes settled rows under include_rewards_maker_open (task.1791071363)", async () => {
		const h = await harness();
		const rewardsTarget = randomUUID();
		await h.seed({
			status: "filled",
			ageMinutes: 120,
			target: rewardsTarget,
			algorithmId: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
			token: "301",
			shares: "10",
			price: "0.50",
		});
		await h.seed({
			status: "filled",
			ageMinutes: 120,
			target: rewardsTarget,
			algorithmId: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
			token: "302",
			shares: "20",
			price: "0.40",
			positionLifecycle: "closed",
		});
		const since = new Date(Date.now() - 30 * 60_000);
		const nightSince = new Date(Date.now() - 15 * 60_000);
		const baseline = await h.ledger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: h.account,
			created_by_user_id: h.userId,
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
		});
		expect(baseline?.total).toEqual([]);
		const cutover = await h.ledger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: h.account,
			created_by_user_id: h.userId,
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
			include_rewards_maker_open: true,
		});
		expect(cutover?.total.map((r) => r.token_id)).toEqual(["301"]);
	});

	it("includes partial-then-canceled rewards-maker fills, excludes zero-fill cancels, and reads normalized openAlgorithmConditions (task.1791071367)", async () => {
		const h = await harness();
		const rewardsTarget = randomUUID();
		await h.seed({
			status: "canceled",
			ageMinutes: 90,
			target: rewardsTarget,
			algorithmId: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
			token: "401",
			shares: "6",
			price: "0.45",
		});
		await h.seed({
			status: "canceled",
			ageMinutes: 90,
			target: rewardsTarget,
			algorithmId: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
			token: "402",
			shares: "0",
			price: "0.45",
		});
		const since = new Date(Date.now() - 30 * 60_000);
		const nightSince = new Date(Date.now() - 15 * 60_000);
		const cutover = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
			include_rewards_maker_open: true,
		});
		expect(cutover.total.map((r) => r.token_id)).toEqual(["401"]);

		const excluded = await h.tenant.openAlgorithmConditions({
			algorithm_id: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
		});
		expect(
			excluded.has(
				h.market.replace(/^prediction-market:polymarket:/, "").toLowerCase(),
			),
		).toBe(true);

		const readExcluded = await h.ledger.readOpenAlgorithmConditions?.({
			billing_account_id: h.account,
			created_by_user_id: h.userId,
			algorithm_id: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
		});
		expect(readExcluded).toEqual(excluded);
	});

	it("releases FIFO exposure caps for confirmed non-dry-run poly_merge_jobs on both appDb RLS and readDb, ignores non-confirmed/dry_run/cross-tenant/paper rows (task.1791071372)", async () => {
		const h = await harness();
		const otherAccount = randomUUID();
		const otherUserId = randomUUID();
		await h.db.insert(users).values({
			id: otherUserId,
			walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
		});
		await h.db.insert(billingAccounts).values({
			id: otherAccount,
			ownerUserId: otherUserId,
			balanceCredits: 0n,
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 30,
			token: "101",
			shares: "25",
			price: "0.45",
			filledSizeUsdc: "11.25",
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 25,
			token: "102",
			shares: "25",
			price: "0.52",
			filledSizeUsdc: "13.00",
		});
		// Ignored merge rows: dry_run=true, pending, submitted (distinct funder for active partial uq), abandoned, cross-tenant.
		await h.seedMergeJob({ mergeAmountAtomic: "5000000", dryRun: true });
		await h.seedMergeJob({
			funderAddress: `0x${"3".repeat(40)}`,
			mergeAmountAtomic: "5000000",
			status: "pending",
		});
		await h.seedMergeJob({
			funderAddress: `0x${"4".repeat(40)}`,
			mergeAmountAtomic: "5000000",
			status: "submitted",
		});
		await h.seedMergeJob({
			mergeAmountAtomic: "5000000",
			status: "abandoned",
			confirmedAt: null,
		});
		await h.seedMergeJob({
			billingAccountId: otherAccount,
			mergeAmountAtomic: "5000000",
		});
		const preFills = await h.db
			.select({ fillId: polyCopyTradeFills.fillId })
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.billingAccountId, h.account));
		// Valid sequential multi-merges: 10 sh + 10 sh = 20 sh retired, leaving 5 sh each.
		await h.seedMergeJob({
			mergeAmountAtomic: "10000000",
			confirmedAt: new Date(Date.now() - 10 * 60_000),
		});
		await h.seedMergeJob({
			mergeAmountAtomic: "10000000",
			confirmedAt: new Date(Date.now() - 5 * 60_000),
		});

		const rlsExposure = await h.tenant.marketExposure(h.market, {
			with_lots: true,
		});
		expect(rlsExposure).toHaveLength(2);
		for (const row of rlsExposure) {
			expect(row.executed_shares).toBeCloseTo(5, 6);
			expect(row.lots?.[0]?.shares).toBeCloseTo(5, 6);
		}
		const postFills = await h.db
			.select({ fillId: polyCopyTradeFills.fillId })
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.billingAccountId, h.account));
		expect(postFills).toHaveLength(preFills.length);

		// Batched readDb path with mixed merged + zero-merge markets.
		const unmergedCond = condId64();
		const unmergedMarket = `prediction-market:polymarket:${unmergedCond}`;
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: unmergedMarket,
			token: "201",
			shares: "7",
			price: "0.40",
			filledSizeUsdc: "2.80",
		});
		const [mergedRead, unmergedRead] = await Promise.all([
			h.ledger.readMakerMarketExposure({
				billing_account_id: h.account,
				created_by_user_id: h.userId,
				market_id: h.market,
				with_lots: true,
			}),
			h.ledger.readMakerMarketExposure({
				billing_account_id: h.account,
				created_by_user_id: h.userId,
				market_id: unmergedMarket,
				with_lots: false,
			}),
		]);
		expect(mergedRead.map((r) => r.executed_shares)).toEqual([5, 5]);
		expect(mergedRead.map((r) => r.executed_usdc)).toEqual([
			expect.closeTo(2.25, 6),
			expect.closeTo(2.6, 6),
		]);
		expect(mergedRead.every((r) => r.lots?.[0]?.shares === 5)).toBe(true);
		expect(unmergedRead.map((r) => r.executed_shares)).toEqual([7]);

		// Pre-minOpenLotCreatedAt merge must not erase a newer re-entry open lot.
		const reentryCond = condId64();
		const reentryMarket = `prediction-market:polymarket:${reentryCond}`;
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 10,
			marketId: reentryMarket,
			token: "251",
			shares: "15",
			price: "0.45",
			filledSizeUsdc: "6.75",
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 10,
			marketId: reentryMarket,
			token: "252",
			shares: "15",
			price: "0.52",
			filledSizeUsdc: "7.80",
		});
		await h.seedMergeJob({
			conditionId: reentryCond,
			yesPositionId: "251",
			noPositionId: "252",
			mergeAmountAtomic: "15000000",
			confirmedAt: new Date(Date.now() - 60 * 60_000),
		});
		const reentryRead = await h.tenant.marketExposure(reentryMarket);
		expect(reentryRead.map((r) => r.executed_shares)).toEqual([15, 15]);

		// Paper rows are never reduced (pure paper).
		const paperCond = condId64();
		const paperMarket = `prediction-market:polymarket:${paperCond}`;
		await h.seed({
			status: "filled",
			mode: "paper",
			ageMinutes: 20,
			marketId: paperMarket,
			token: "301",
			shares: "20",
			price: "0.45",
			filledSizeUsdc: "9.00",
		});
		await h.seed({
			status: "filled",
			mode: "paper",
			ageMinutes: 20,
			marketId: paperMarket,
			token: "302",
			shares: "20",
			price: "0.52",
			filledSizeUsdc: "10.40",
		});
		await h.seedMergeJob({
			conditionId: paperCond,
			yesPositionId: "301",
			noPositionId: "302",
			mergeAmountAtomic: "20000000",
			confirmedAt: new Date(Date.now() - 5 * 60_000),
		});
		const paperRead = await h.tenant.marketExposure(paperMarket);
		expect(paperRead.map((r) => r.executed_shares)).toEqual([20, 20]);

		// Mixed mode (paper + live on same market/token): retires live only and drops stale lots.
		const mixedCond = condId64();
		const mixedMarket = `prediction-market:polymarket:${mixedCond}`;
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: mixedMarket,
			token: "351",
			shares: "10",
			price: "0.45",
			filledSizeUsdc: "4.50",
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: mixedMarket,
			token: "352",
			shares: "10",
			price: "0.52",
			filledSizeUsdc: "5.20",
		});
		await h.seed({
			status: "filled",
			mode: "paper",
			ageMinutes: 15,
			marketId: mixedMarket,
			token: "351",
			shares: "6",
			price: "0.46",
			filledSizeUsdc: "2.76",
		});
		await h.seedMergeJob({
			conditionId: mixedCond,
			yesPositionId: "351",
			noPositionId: "352",
			mergeAmountAtomic: "10000000",
			confirmedAt: new Date(Date.now() - 5 * 60_000),
		});
		const mixedRead = await h.tenant.marketExposure(mixedMarket, {
			with_lots: true,
		});
		expect(mixedRead).toHaveLength(1);
		expect(mixedRead[0]?.token_id).toBe("351");
		expect(mixedRead[0]?.executed_shares).toBeCloseTo(6, 6);
		expect(mixedRead[0]?.lots).toBeUndefined();
	});

	it("preserves cross-midnight signed merged loss, >1.00 loss, temporal bounds, multi-algo ambiguity, and cutover attribution (task.1791071372)", async () => {
		const h = await harness();
		const since = new Date(Date.now() - 180 * 60_000);
		const nightSince = new Date(Date.now() - 60 * 60_000);

		// Cross-midnight profitable pair: YES @ 120m ago ($9.00), NO @ 30m ago ($10.40), merge 20 @ 20m ago -> -$0.60 both windows.
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 120,
			token: "101",
			shares: "20",
			price: "0.45",
			filledSizeUsdc: "9.00",
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 30,
			token: "102",
			shares: "20",
			price: "0.52",
			filledSizeUsdc: "10.40",
		});
		await h.seedMergeJob({
			mergeAmountAtomic: "20000000",
			expectedUsdcAtomic: "20000000",
			confirmedAt: new Date(Date.now() - 20 * 60_000),
		});
		// Pre-risk_start merge must be ignored.
		await h.seedMergeJob({
			mergeAmountAtomic: "20000000",
			confirmedAt: new Date(since.getTime() - 10 * 60_000),
		});

		const winRls = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
		});
		const winReadDb = await h.ledger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: h.account,
			created_by_user_id: h.userId,
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
		});
		for (const w of [winRls, winReadDb]) {
			expect(w?.total).toEqual([]);
			expect(w?.night).toEqual([]);
			expect(w?.merged_realized_loss_usd).toBeCloseTo(-0.6, 6);
			expect(w?.night_merged_realized_loss_usd).toBeCloseTo(-0.6, 6);
		}

		// > $1.00 losing merge ($9.00 + $11.40 = $20.40 vs $20.00 -> +$0.40 loss) on separate market.
		const lossCond = condId64();
		const lossMarket = `prediction-market:polymarket:${lossCond}`;
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 150,
			marketId: lossMarket,
			token: "501",
			shares: "20",
			price: "0.45",
			filledSizeUsdc: "9.00",
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 140,
			marketId: lossMarket,
			token: "502",
			shares: "20",
			price: "0.57",
			filledSizeUsdc: "11.40",
		});
		await h.seedMergeJob({
			conditionId: lossCond,
			yesPositionId: "501",
			noPositionId: "502",
			mergeAmountAtomic: "20000000",
			confirmedAt: new Date(nightSince.getTime() - 10 * 60_000),
		});
		const withLoss = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
		});
		expect(withLoss.merged_realized_loss_usd).toBeCloseTo(-0.2, 6);
		expect(withLoss.night_merged_realized_loss_usd).toBeCloseTo(-0.6, 6);

		// Multi-algo ambiguity (incl. legacy NULL algorithm_id) skips subtraction.
		const ambigCond = condId64();
		const ambigMarket = `prediction-market:polymarket:${ambigCond}`;
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: ambigMarket,
			token: "601",
			shares: "10",
			price: "0.45",
			filledSizeUsdc: "4.50",
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: ambigMarket,
			token: "602",
			shares: "10",
			price: "0.50",
			filledSizeUsdc: "5.00",
			algorithmId: null,
			family: false,
		});
		await h.seedMergeJob({
			conditionId: ambigCond,
			yesPositionId: "601",
			noPositionId: "602",
			mergeAmountAtomic: "10000000",
			confirmedAt: new Date(Date.now() - 5 * 60_000),
		});
		const ambigExp = await h.tenant.marketExposure(ambigMarket);
		expect(ambigExp.map((r) => r.executed_shares)).toEqual([10, 10]);

		// Cutover attribution allows pooled FAMILY + REWARDS_MAKER_QUOTE_ALGORITHM_ID under same target.
		const cutCond = condId64();
		const cutMarket = `prediction-market:polymarket:${cutCond}`;
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 240,
			marketId: cutMarket,
			token: "701",
			shares: "10",
			price: "0.45",
			filledSizeUsdc: "4.50",
			algorithmId: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: cutMarket,
			token: "702",
			shares: "10",
			price: "0.52",
			filledSizeUsdc: "5.20",
			algorithmId: FAMILY,
		});
		await h.seedMergeJob({
			conditionId: cutCond,
			yesPositionId: "701",
			noPositionId: "702",
			mergeAmountAtomic: "10000000",
			confirmedAt: new Date(Date.now() - 5 * 60_000),
		});
		const cutWin = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
			include_rewards_maker_open: true,
		});
		expect(cutWin.total.filter((r) => r.market_id === cutMarket)).toEqual([]);

		// Third algorithm alongside FAMILY + REWARDS_MAKER_QUOTE_ALGORITHM_ID rejects subtraction.
		const thirdCond = condId64();
		const thirdMarket = `prediction-market:polymarket:${thirdCond}`;
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 240,
			marketId: thirdMarket,
			token: "801",
			shares: "10",
			price: "0.45",
			filledSizeUsdc: "4.50",
			algorithmId: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: thirdMarket,
			token: "802",
			shares: "10",
			price: "0.52",
			filledSizeUsdc: "5.20",
			algorithmId: FAMILY,
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: thirdMarket,
			token: "801",
			shares: "5",
			price: "0.40",
			filledSizeUsdc: "2.00",
			algorithmId: "poly.late-settle",
		});
		await h.seedMergeJob({
			conditionId: thirdCond,
			yesPositionId: "801",
			noPositionId: "802",
			mergeAmountAtomic: "10000000",
			confirmedAt: new Date(Date.now() - 5 * 60_000),
		});
		const thirdWin = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
			include_rewards_maker_open: true,
		});
		expect(
			thirdWin.total
				.filter((r) => r.market_id === thirdMarket)
				.map((r) => r.executed_shares)
				.sort((a, b) => a - b),
		).toEqual([10, 10]);
	});
});

describe("bug.5377 — exposure window partial index (0145) and InitPlan", () => {
	type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
	const walkPlan = (node: PlanNode): PlanNode[] => [
		node,
		...(node.Plans ?? []).flatMap(walkPlan),
	];
	const containsRelation = (node: PlanNode, relation: string): boolean =>
		walkPlan(node).some((n) => n["Relation Name"] === relation);
	const extractDetail = (raw: unknown): Record<string, unknown> => {
		const detail = (
			raw as Array<{ "QUERY PLAN"?: Array<Record<string, unknown>> }>
		)[0]?.["QUERY PLAN"]?.[0];
		if (!detail?.Plan) throw new Error("missing EXPLAIN QUERY PLAN detail");
		return detail;
	};

	it("builds and verifies poly_copy_trade_fills_exposure_window_idx via prepareHydrationIndexes", async () => {
		const client = await getAppDb().$client.reserve();
		const folder = fileURLToPath(
			new URL("../../../src/adapters/server/db/migrations", import.meta.url),
		);
		const entries = JSON.parse(
			readFileSync(`${folder}/0145_hydration-indexes.json`, "utf8"),
		) as Array<{ name: string; definition: string; ddlHash: string }>;
		const statements = readFileSync(
			`${folder}/0145_fills_exposure_window_idx.sql`,
			"utf8",
		).split("--> statement-breakpoint");
		try {
			for (const entry of entries) {
				await client.unsafe(`DROP INDEX CONCURRENTLY public."${entry.name}"`);
			}
			await prepareHydrationIndexes(client, folder);
			for (const entry of entries) {
				const [state] = await client`
					SELECT i.indisvalid, i.indisready, i.indislive,
						pg_get_indexdef(i.indexrelid) AS definition,
						obj_description(i.indexrelid, 'pg_class') AS marker
					FROM pg_index i
					WHERE i.indexrelid = to_regclass(${`public.${entry.name}`})
				`;
				expect(state).toMatchObject({
					indisvalid: true,
					indisready: true,
					indislive: true,
					definition: entry.definition,
					marker: `poly-murmur:bug.5377:${entry.ddlHash}`,
				});
			}
			await prepareHydrationIndexes(client, folder);
		} finally {
			try {
				for (const statement of statements) {
					if (statement.trim()) await client.unsafe(statement);
				}
				await prepareHydrationIndexes(client, folder);
				await client`RESET lock_timeout`;
				await client`RESET statement_timeout`;
			} finally {
				client.release();
			}
		}
	}, 60_000);

	it("uses poly_copy_trade_fills_exposure_window_idx with InitPlan and no JIT across exposure windows (false/true), sellLotRows, and lotRows", async () => {
		const h = await harness();
		const sqlClient = postgres(process.env.DATABASE_SERVICE_URL as string, {
			max: 1,
		});
		const captured: Array<{ query: string; params: unknown[] }> = [];
		const logged = drizzle(sqlClient, {
			logger: {
				logQuery: (query, params) => {
					captured.push({ query, params });
				},
			},
		});
		const loggedLedger = createOrderLedger({
			db: logged as unknown as PostgresJsDatabase<Record<string, unknown>>,
			makerReadConcurrency: 1,
			readDb: logged as unknown as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: logged as unknown as PostgresJsDatabase<Record<string, unknown>>,
			appDb: logged as unknown as PostgresJsDatabase<Record<string, unknown>>,
			logger: pino({ enabled: false }),
			resolveExecutionMode: async () => "live",
		});

		const nowMs = Date.now();
		const since = new Date(nowMs - 2 * 60 * 60_000);
		const nightSince = new Date(nowMs - 30 * 60_000);
		const sellCond = condId64();
		const sellMarket = `prediction-market:polymarket:${sellCond}`;
		const mergeCond = condId64();
		const mergeMarket = `prediction-market:polymarket:${mergeCond}`;

		const bgUserId = randomUUID();
		const bgAccount = randomUUID();
		await h.db.insert(users).values({
			id: bgUserId,
			walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
		});
		await h.db
			.insert(billingAccounts)
			.values({ id: bgAccount, ownerUserId: bgUserId, balanceCredits: 0n });

		try {
			// Seed 4,500 interleaved pre-`since` rows spanning ~12.5 days across two accounts:
			// 300 historical filled rows for `h.account` (every 15th row, scattered across heap
			// pages -> ~6.7% fill rate) and 4,200 zero-fill canceled rows split 50/50 so planner
			// statistics mirror live multi-tenant selectivity without `enable_seqscan = off`.
			const bgTarget = marketMakerTargetId(condId64());
			const bgMarket = `prediction-market:polymarket:${condId64()}`;
			const totalBackground = 4_500;
			const chunkSize = 500;
			for (let offset = 0; offset < totalBackground; offset += chunkSize) {
				const batch = Array.from({ length: chunkSize }, (_, idx) => {
					const g = offset + idx + 1;
					const id = randomUUID();
					const isHistoricalFill = g % 15 === 0;
					const isTargetAccount = isHistoricalFill || g % 2 === 0;
					const createdAt = new Date(nowMs - 3 * 60 * 60_000 - g * 4 * 60_000);
					return {
						billingAccountId: isTargetAccount ? h.account : bgAccount,
						createdByUserId: isTargetAccount ? h.userId : bgUserId,
						targetId: bgTarget,
						fillId: id,
						marketId: bgMarket,
						observedAt: createdAt,
						clientOrderId: id,
						orderId: `ord-${id}`,
						status: isHistoricalFill ? "filled" : "canceled",
						...(isHistoricalFill ? { positionLifecycle: "redeemed" } : {}),
						mode: "live",
						attributes: isHistoricalFill
							? {
									token_id: "101",
									size_usdc: 2.25,
									limit_price: 0.45,
									quote_level: "0",
									filled_size_usdc: "2.25",
									side: "BUY",
								}
							: {
									token_id: "101",
									size_usdc: 2.35,
									limit_price: 0.47,
									quote_level: "0",
									filled_size_usdc: "0",
								},
						...(isHistoricalFill ? { shares: "5", price: "0.45" } : {}),
						algorithmId: FAMILY,
						algorithmVersionId: hash("a"),
						configHash: hash("b"),
						inputSnapshotId: hash("c"),
						assignmentId: "market-maker:candidate-a:test",
						correlationId: id,
						createdAt,
						updatedAt: createdAt,
					};
				});
				await h.db.insert(polyCopyTradeFills).values(batch);
			}

			// Seed ~50 filled rows covering BUY, SELL, live merge candidate, and rewards-maker open.
			const sellTarget = marketMakerTargetId(sellCond);
			for (let i = 0; i < 20; i += 1) {
				await h.seed({
					status: "filled",
					mode: "live",
					ageMinutes: 10 + i,
					marketId: sellMarket,
					target: sellTarget,
					token: "101",
					shares: "5",
					price: "0.45",
					filledSizeUsdc: "2.25",
					side: "BUY",
				});
			}
			for (let i = 0; i < 5; i += 1) {
				await h.seed({
					status: "filled",
					mode: "live",
					ageMinutes: 5 + i,
					marketId: sellMarket,
					target: sellTarget,
					token: "101",
					shares: "2",
					price: "0.52",
					filledSizeUsdc: "1.04",
					side: "SELL",
				});
			}
			const mergeTarget = marketMakerTargetId(mergeCond);
			for (let i = 0; i < 10; i += 1) {
				await h.seed({
					status: "filled",
					mode: "live",
					ageMinutes: 15 + i,
					marketId: mergeMarket,
					target: mergeTarget,
					token: i % 2 === 0 ? "201" : "202",
					shares: "10",
					price: "0.48",
					filledSizeUsdc: "4.80",
					side: "BUY",
				});
			}
			const rewardsTarget = randomUUID();
			for (let i = 0; i < 15; i += 1) {
				await h.seed({
					status: i % 2 === 0 ? "partial" : "canceled",
					mode: "live",
					ageMinutes: 180 + i,
					target: rewardsTarget,
					algorithmId: REWARDS_MAKER_QUOTE_ALGORITHM_ID,
					token: String(300 + i),
					shares: "4",
					price: "0.46",
					filledSizeUsdc: "1.84",
					side: "BUY",
				});
			}
			await h.seedMergeJob({
				conditionId: mergeCond,
				yesPositionId: "201",
				noPositionId: "202",
				mergeAmountAtomic: "10000000",
				confirmedAt: new Date(nowMs - 5 * 60_000),
			});
			// Table owner (`getAppDb()`) is required for ANALYZE; service role is skipped with WARNING.
			const ownerDb = getAppDb();
			await ownerDb.execute(sql`ANALYZE poly_copy_trade_fills`);
			await ownerDb.execute(sql`ANALYZE poly_merge_jobs`);

			const explainCaptured = async (stmt: {
				query: string;
				params: unknown[];
			}) => {
				const raw = await sqlClient.unsafe(
					`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${stmt.query}`,
					stmt.params as never[],
				);
				const detail = extractDetail(raw);
				const nodes = walkPlan(detail.Plan as PlanNode);
				const summary = summarizeDbPlan(detail);
				return { detail, nodes, summary };
			};

			const assertExposureWindowPlan = async (
				stmt: { query: string; params: unknown[] },
				label: string,
			) => {
				const { nodes, summary } = await explainCaptured(stmt);
				const planSummary = nodes.map((n) => ({
					node: n["Node Type"],
					rel: n["Relation Name"],
					idx: n["Index Name"],
					idxCond: n["Index Cond"],
					filter: n.Filter,
					parentRel: n["Parent Relationship"],
					loops: n["Actual Loops"],
					cost: n["Total Cost"],
					rows: n["Plan Rows"],
				}));
				const exposureIdxNodes = nodes.filter(
					(n) =>
						n["Index Name"] === "poly_copy_trade_fills_exposure_window_idx",
				);
				expect(
					exposureIdxNodes.length,
					`${label}: ${JSON.stringify(planSummary)}`,
				).toBeGreaterThan(0);
				expect(
					nodes.some(
						(n) =>
							n["Node Type"] === "Seq Scan" &&
							n["Relation Name"] === "poly_copy_trade_fills",
					),
					label,
				).toBe(false);
				expect(
					exposureIdxNodes.some(
						(n) =>
							typeof n["Index Cond"] === "string" &&
							n["Index Cond"].includes("created_at"),
					),
					`${label}: created_at in Index Cond`,
				).toBe(true);
				expect(summary.estimatedCost, label).toBeLessThan(100_000);
				expect(summary.estimatedJit, label).toBeNull();
				const initPlanNode = nodes.find(
					(n) =>
						n["Parent Relationship"] === "InitPlan" &&
						containsRelation(n, "poly_merge_jobs"),
				);
				expect(
					initPlanNode,
					`${label}: poly_merge_jobs InitPlan`,
				).toBeDefined();
				expect(initPlanNode?.["Actual Loops"], label).toBe(1);
				const mergeScanNode = nodes.find(
					(n) => n["Relation Name"] === "poly_merge_jobs",
				);
				expect(mergeScanNode?.["Actual Loops"], label).toBe(1);
			};

			const assertLotPlan = async (
				stmt: { query: string; params: unknown[] },
				label: string,
			) => {
				const { nodes, summary } = await explainCaptured(stmt);
				const planSummary = nodes.map((n) => ({
					node: n["Node Type"],
					rel: n["Relation Name"],
					idx: n["Index Name"],
					cost: n["Total Cost"],
					rows: n["Plan Rows"],
				}));
				expect(
					nodes.some(
						(n) =>
							n["Index Name"] === "poly_copy_trade_fills_exposure_window_idx",
					),
					`${label}: ${JSON.stringify(planSummary)}`,
				).toBe(true);
				expect(
					nodes.some(
						(n) =>
							n["Node Type"] === "Seq Scan" &&
							n["Relation Name"] === "poly_copy_trade_fills",
					),
					`${label}: ${JSON.stringify(planSummary)}`,
				).toBe(false);
				expect(summary.estimatedCost, label).toBeLessThan(100_000);
				expect(summary.estimatedJit, label).toBeNull();
			};

			// Pass 1: include_rewards_maker_open = false (captures main query + sellLotRows + lotRows).
			captured.length = 0;
			await loggedLedger.readMakerAlgorithmExposureWindows?.({
				billing_account_id: h.account,
				created_by_user_id: h.userId,
				algorithm_id: FAMILY,
				since,
				night_since: nightSince,
			});
			const isNonExplain = (s: { query: string }) =>
				!s.query.trimStart().toUpperCase().startsWith("EXPLAIN");
			const mainFalse = captured.find(
				(s) =>
					isNonExplain(s) &&
					s.query.includes("poly_copy_trade_fills") &&
					s.query.toLowerCase().includes("group by"),
			);
			const sellLotStmt = captured.find(
				(s) =>
					isNonExplain(s) &&
					s.query.includes("poly_copy_trade_fills") &&
					!s.query.toLowerCase().includes("group by") &&
					!s.query.includes("= 'live'"),
			);
			const mergeLotStmt = captured.find(
				(s) =>
					isNonExplain(s) &&
					s.query.includes("poly_copy_trade_fills") &&
					!s.query.toLowerCase().includes("group by") &&
					s.query.includes("= 'live'"),
			);
			if (!mainFalse || !sellLotStmt || !mergeLotStmt) {
				throw new Error(
					`missing captured statements: main=${Boolean(mainFalse)} sell=${Boolean(sellLotStmt)} merge=${Boolean(mergeLotStmt)}`,
				);
			}
			await assertExposureWindowPlan(
				mainFalse,
				"algorithmExposureWindowsQuery(false)",
			);
			await assertLotPlan(sellLotStmt, "sellLotRows");
			await assertLotPlan(mergeLotStmt, "lotRows");

			// Pass 2: include_rewards_maker_open = true.
			captured.length = 0;
			await loggedLedger.readMakerAlgorithmExposureWindows?.({
				billing_account_id: h.account,
				created_by_user_id: h.userId,
				algorithm_id: FAMILY,
				since,
				night_since: nightSince,
				include_rewards_maker_open: true,
			});
			const mainTrue = captured.find(
				(s) =>
					isNonExplain(s) &&
					s.query.includes("poly_copy_trade_fills") &&
					s.query.toLowerCase().includes("group by"),
			);
			if (!mainTrue) {
				throw new Error(
					"missing captured statement for include_rewards_maker_open=true",
				);
			}
			await assertExposureWindowPlan(
				mainTrue,
				"algorithmExposureWindowsQuery(true)",
			);
		} finally {
			try {
				await h.db
					.delete(polyMergeJobs)
					.where(eq(polyMergeJobs.billingAccountId, h.account));
				await h.db
					.delete(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.billingAccountId, h.account));
				await h.db
					.delete(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.billingAccountId, bgAccount));
				// Reset pg_statistic on the owner connection so later shared-DB tests don't plan against deleted bulk rows.
				const ownerDb = getAppDb();
				await ownerDb.execute(sql`ANALYZE poly_copy_trade_fills`);
				await ownerDb.execute(sql`ANALYZE poly_merge_jobs`);
			} finally {
				await sqlClient.end({ timeout: 5 });
			}
		}
	}, 60_000);

	it("preserves exposure and hasConfirmedMerge semantics for empty merge jobs, mixed-case/prefixed market_id, dry_run, pre-since, cross-account merges, and zero-fill rows", async () => {
		const h = await harness();
		const otherUserId = randomUUID();
		const otherAccount = randomUUID();
		await h.db.insert(users).values({
			id: otherUserId,
			walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
		});
		await h.db.insert(billingAccounts).values({
			id: otherAccount,
			ownerUserId: otherUserId,
			balanceCredits: 0n,
		});

		const nowMs = Date.now();
		const since = new Date(nowMs - 2 * 60 * 60_000);
		const nightSince = new Date(nowMs - 30 * 60_000);
		const mixedCondHex = condId64();
		const mixedCond = `0x${mixedCondHex.slice(2).toUpperCase()}`;
		const mixedMarket = `PREDICTION-MARKET:POLYMARKET:${mixedCond}`;
		const mixedTarget = marketMakerTargetId(mixedCondHex);
		const ignoredCond = condId64();
		const ignoredMarket = `prediction-market:polymarket:${ignoredCond}`;
		const ignoredTarget = marketMakerTargetId(ignoredCond);

		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 20,
			marketId: mixedMarket,
			target: mixedTarget,
			token: "501",
			shares: "10",
			price: "0.45",
			filledSizeUsdc: "4.50",
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 15,
			marketId: mixedMarket,
			target: mixedTarget,
			token: "502",
			shares: "10",
			price: "0.52",
			filledSizeUsdc: "5.20",
		});
		await h.seed({
			status: "filled",
			mode: "live",
			ageMinutes: 10,
			marketId: ignoredMarket,
			target: ignoredTarget,
			token: "601",
			shares: "8",
			price: "0.50",
			filledSizeUsdc: "4.00",
		});
		// Zero-fill rows across non-filled statuses must never affect any window or gross total.
		for (const [idx, status] of (
			["canceled", "open", "pending", "error"] as const
		).entries()) {
			await h.seed({
				status,
				mode: "live",
				ageMinutes: 5,
				marketId: ignoredMarket,
				target: ignoredTarget,
				token: String(610 + idx),
			});
		}

		// Empty poly_merge_jobs: `= ANY('{}')` returns false without error.
		const emptyJobs = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
		});
		expect(
			emptyJobs.total
				.map((r) => [r.token_id, r.executed_shares])
				.sort(([a], [b]) => String(a).localeCompare(String(b))),
		).toEqual([
			["501", 10],
			["502", 10],
			["601", 8],
		]);
		expect(emptyJobs.merged_realized_loss_usd).toBeUndefined();

		// Ignored merge jobs: dry_run=true, pre-since confirmed_at, and other billing_account_id.
		await h.seedMergeJob({
			conditionId: ignoredCond,
			yesPositionId: "601",
			noPositionId: "602",
			mergeAmountAtomic: "8000000",
			dryRun: true,
			confirmedAt: new Date(nowMs - 5 * 60_000),
		});
		await h.seedMergeJob({
			conditionId: ignoredCond,
			yesPositionId: "601",
			noPositionId: "602",
			mergeAmountAtomic: "8000000",
			confirmedAt: new Date(since.getTime() - 10 * 60_000),
		});
		await h.seedMergeJob({
			billingAccountId: otherAccount,
			conditionId: ignoredCond,
			yesPositionId: "601",
			noPositionId: "602",
			mergeAmountAtomic: "8000000",
			confirmedAt: new Date(nowMs - 5 * 60_000),
		});
		// Matching confirmed non-dry-run merge job (lowercase condition_id vs mixed-case prefixed market_id).
		await h.seedMergeJob({
			conditionId: mixedCondHex.toLowerCase(),
			yesPositionId: "501",
			noPositionId: "502",
			mergeAmountAtomic: "10000000",
			expectedUsdcAtomic: "10000000",
			confirmedAt: new Date(nowMs - 5 * 60_000),
		});

		const win = await h.tenant.algorithmExposureWindows({
			algorithm_id: FAMILY,
			since,
			night_since: nightSince,
		});
		// mixedMarket merged away (10+10 @ 4.50+5.20 vs 10.00 -> -0.30 profit); ignoredMarket untouched (8).
		expect(win.total.map((r) => [r.token_id, r.executed_shares])).toEqual([
			["601", 8],
		]);
		expect(win.night.map((r) => [r.token_id, r.executed_shares])).toEqual([
			["601", 8],
		]);
		expect(
			win.own_gross_total
				?.map((r) => [r.token_id, r.executed_shares])
				.sort(([a], [b]) => String(a).localeCompare(String(b))),
		).toEqual([
			["501", 10],
			["502", 10],
			["601", 8],
		]);
		expect(win.merged_realized_loss_usd).toBeCloseTo(-0.3, 6);
		expect(win.night_merged_realized_loss_usd).toBeCloseTo(-0.3, 6);
	});
});
