// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Database } from "@cogni/db-client";
import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared/constants";
import type { OrderIntent, OrderReceipt } from "@cogni/poly-market-provider";
import type { PolyTraderWalletPort } from "@cogni/poly-wallet";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPolyTradeExecutorFactory } from "@/bootstrap/capabilities/poly-trade-executor";
import type { MakerRuntimeControl } from "@/features/algorithms/market-maker/runtime/maker-control-runtime";
import { createAlgorithmApplyHandler } from "@/features/capability-plane/algorithm-control-handler";
import { createPaperVenue } from "@/features/paper-accounts";
import {
	createPreviewPaperExperimentExecution,
	paperExperimentCountedUsdc,
} from "@/features/paper-accounts/server/experiment-execution";
import { provisionPaperAccount } from "@/features/paper-accounts/server/provision-paper-account";
import { billingAccounts, users } from "@/shared/db/schema";

const ALGORITHM = "poly.market-maker.two-sided";
const CONDITION = `0x${"a".repeat(64)}`;
const MARKET = `prediction-market:polymarket:${CONDITION}`;
const HASH = `sha256:${"1".repeat(64)}`;
const POLICY = {
	market: { kind: "condition" as const, conditionId: CONDITION },
	config: {
		pairSum: 0.99,
		levels: 1 as const,
		sizeShares: 5,
		maxSpreadCents: 10,
		inventoryCapShares: 10,
		marketCapUsd: 20,
		realizedLegCap: false,
	},
	maxMarkets: 1,
	risk: { nightLossStopUsd: 30, lossBudgetUsd: 100, maxOpenCostUsd: 100 },
};
const logger = {
	info() {},
	warn() {},
	error() {},
	debug() {},
	child() {
		return logger;
	},
} as unknown as Logger;

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function fixture(policy: "first_order" | "continuous", daily = 10000) {
	const db = getSeedDb();
	const owner = randomUUID(),
		account = randomUUID();
	await db
		.insert(users)
		.values({
			id: COGNI_SYSTEM_PRINCIPAL_USER_ID,
			name: "system safety actor",
			walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
		})
		.onConflictDoNothing({ target: users.id });
	await db.insert(users).values({
		id: owner,
		name: "paper safety fixture",
		walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
	});
	await db
		.insert(billingAccounts)
		.values({ id: account, ownerUserId: owner, balanceCredits: 0n });
	const transactionScope = new AsyncLocalStorage<boolean>();
	const trackedDb = Object.create(db) as Database;
	trackedDb.transaction = ((callback: Parameters<Database["transaction"]>[0]) =>
		db.transaction(async (tx) =>
			transactionScope.run(true, () => callback(tx)),
		)) as Database["transaction"];
	const execution = () =>
		createPreviewPaperExperimentExecution({
			db: trackedDb,
			readDb: db,
			environment: "local",
			systemPrincipalId: COGNI_SYSTEM_PRINCIPAL_USER_ID,
		});
	const experiments = execution();
	const stopAt = new Date(Date.now() + 600000).toISOString();
	const provision = await db.transaction((tx) =>
		provisionPaperAccount(tx, {
			billingAccountId: account,
			createdByUserId: owner,
			actorKind: "agent",
			actorId: owner,
			seedUsdc: 10000,
			defaultGrant: { perOrderUsdcCap: 8, dailyUsdcCap: daily },
			experiment: {
				experimentId: randomUUID(),
				arm: "safety",
				stopPolicy: policy,
				stopAt,
				credentialExpiresAtMs: Date.parse(stopAt),
				environment: "local",
			},
		}),
	);
	const command = createAlgorithmApplyHandler("local");
	const apply = (action: "configure" | "enable", revision: number) =>
		db.transaction((tx) =>
			command(
				tx,
				{
					billing_account_id: account,
					algorithm_id: ALGORITHM,
					expected_revision: revision,
					idempotency_key: randomUUID(),
					...(action === "configure" ? { action, config: POLICY } : { action }),
				},
				{
					accountId: account,
					principalId: owner,
					access: { accessKind: "owner", grantId: null },
				},
			),
		);
	expect(await apply("configure", 0)).toMatchObject({
		status: "ok",
		data: { revision: 1 },
	});
	expect(await apply("enable", 1)).toMatchObject({
		status: "ok",
		data: { revision: 2 },
	});
	const control = async (): Promise<MakerRuntimeControl> => {
		const result = await db.execute(
			sql`select * from poly_algorithm_controls where billing_account_id=${account}`,
		);
		const row = (
			result as unknown as Array<{
				desired_enabled: number;
				revision: number;
				config: unknown;
				risk_start: Date;
				updated_at: Date;
			}>
		)[0];
		if (!row) throw new Error("fixture control missing");
		return {
			billingAccountId: account,
			environment: "local",
			algorithmId: ALGORITHM,
			desiredEnabled: row.desired_enabled === 1,
			revision: row.revision,
			config: row.config,
			riskStart: new Date(row.risk_start),
			updatedAt: new Date(row.updated_at),
		};
	};
	const pending = async (
		size = 5,
		overrides: Record<string, unknown> = {},
	): Promise<OrderIntent> => {
		const client = randomUUID();
		const attrs = {
			condition_id: CONDITION,
			token_id: "123",
			market_id: MARKET,
			size_usdc: size,
			placement: "limit",
			orderType: "GTC",
			quote_level: "0",
			preview_control_revision: 2,
			...overrides,
		};
		await db.execute(sql`insert into poly_copy_trade_fills(billing_account_id,created_by_user_id,target_id,fill_id,observed_at,client_order_id,status,market_id,mode,algorithm_id,algorithm_version_id,config_hash,input_snapshot_id,assignment_id,correlation_id,attributes)
			values (${account},${owner},${randomUUID()},${randomUUID()},now(),${client},'pending',${MARKET},'paper',${ALGORITHM},${HASH},${HASH},${HASH},${`market-maker:local:r1:${CONDITION}`},${randomUUID()},${JSON.stringify(attrs)}::jsonb)`);
		return {
			provider: "polymarket",
			market_id: MARKET,
			outcome: "YES",
			side: "BUY",
			size_usdc: size,
			limit_price: 0.5,
			client_order_id: client,
			attributes: attrs,
		};
	};
	const liveResolve = vi.fn(async () => null);
	const liveAuthorize = vi.fn();
	const wire: Array<{ url: string; body?: Record<string, unknown> }> = [];
	let beforeVersion: (() => Promise<void>) | undefined;
	const receipts = new Map<string, OrderReceipt>();
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			expect(
				transactionScope.getStore(),
				"network must never hold the trading transaction",
			).not.toBe(true);
			const url = String(input);
			const body =
				typeof init?.body === "string"
					? (JSON.parse(init.body) as Record<string, unknown>)
					: undefined;
			wire.push({ url, body });
			if (url.endsWith("/version")) {
				await beforeVersion?.();
				return Response.json({ makerAdmission: "exact-token-post-only-v1" });
			}
			if (url.endsWith("/place-maker-order-v1")) {
				if (!body) throw new Error("missing request");
				expect(Number(body.action_deadline_at_ms)).toBeLessThanOrEqual(
					Date.parse(stopAt),
				);
				expect(Number(body.action_deadline_at_ms)).toBeLessThanOrEqual(
					Date.now() + 10000,
				);
				const receipt: OrderReceipt = {
					order_id: randomUUID(),
					client_order_id: String(body.client_order_id),
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date().toISOString(),
					attributes: { tokenId: "123", post_only: true },
				};
				receipts.set(receipt.order_id, receipt);
				return Response.json(receipt);
			}
			if (url.includes("/cancel?")) return new Response(null, { status: 204 });
			const orderId = new URL(url).pathname.split("/").at(-1);
			const receipt = orderId ? receipts.get(orderId) : undefined;
			return receipt
				? Response.json(receipt)
				: new Response(null, { status: 404 });
		}),
	);
	const factory = (scope = experiments) =>
		createPolyTradeExecutorFactory({
			logger,
			metrics: { incr() {}, observe() {}, observeDurationMs() {} } as never,
			walletPort: {
				resolve: liveResolve,
				authorizeIntent: liveAuthorize,
			} as unknown as PolyTraderWalletPort,
			resolveExecutionVenue: async () => "paper",
			paperSidecarUrl: "http://paper-safety.invalid",
			paperVenue: createPaperVenue({ db, hotPathDb: db, experiments: scope }),
		});
	return {
		db,
		owner,
		account,
		connection: provision.connectionId,
		experiments,
		execution,
		factory,
		control,
		apply,
		pending,
		wire,
		liveResolve,
		liveAuthorize,
		setPreflight: (fn: () => Promise<void>) => {
			beforeVersion = fn;
		},
	};
}

describe("preview paper execution boundary against PostgreSQL and recording paper HTTP", () => {
	it.each([
		{
			label: "unchanged grant",
			mutation: sql`daily_usdc_cap=10`,
			allowed: true,
		},
		{
			label: "increased budget",
			mutation: sql`daily_usdc_cap=200`,
			allowed: false,
		},
		{
			label: "reduced budget",
			mutation: sql`daily_usdc_cap=8`,
			allowed: false,
		},
		{
			label: "reduced order cap",
			mutation: sql`per_order_usdc_cap=1`,
			allowed: false,
		},
		{
			label: "changed hourly cap",
			mutation: sql`hourly_fills_cap=1`,
			allowed: false,
		},
		{
			label: "changed scopes",
			mutation: sql`scopes=array_append(scopes,'poly:extra')`,
			allowed: false,
		},
		{
			label: "changed grant identity",
			mutation: sql`id=gen_random_uuid()`,
			allowed: false,
		},
	])(
		"rechecks $label after preflight against the frozen enrollment",
		async ({ mutation, allowed }) => {
			const f = await fixture("continuous", 10);
			// Both pending commitments fit the original budget; nine exceeds a reduced eight.
			await f.pending(4);
			f.setPreflight(async () => {
				await f.db.execute(
					sql`update poly_wallet_grants set ${mutation} where billing_account_id=${f.account}`,
				);
			});
			const executor = await f.factory().getPolyTradeExecutorFor(f.account);
			const attempt = executor.placeIntent(await f.pending(5), () => true);
			if (allowed)
				await expect(attempt).resolves.toMatchObject({ status: "open" });
			else
				await expect(attempt).rejects.toThrow(
					"preview_paper_authority_changed",
				);
			expect(
				f.wire.filter((call) => call.url.endsWith("/version")),
			).toHaveLength(1);
			expect(
				f.wire.filter((call) => call.url.endsWith("/place-maker-order-v1")),
			).toHaveLength(allowed ? 1 : 0);
			expect(f.liveResolve).not.toHaveBeenCalled();
			expect(f.liveAuthorize).not.toHaveBeenCalled();
			expect((await f.control()).desiredEnabled).toBe(allowed);
		},
	);

	it.each([
		{ label: "increased budget", mutation: sql`daily_usdc_cap=200` },
		{ label: "replacement grant", mutation: sql`id=gen_random_uuid()` },
	])(
		"refuses $label at control writes, reservation and adoption while allowing system stop",
		async ({ mutation }) => {
			const f = await fixture("continuous", 10);
			await f.db.execute(
				sql`update poly_wallet_grants set ${mutation} where billing_account_id=${f.account}`,
			);
			expect(await f.apply("enable", 2)).toMatchObject({
				status: "conflict",
				code: "paper_experiment_fenced",
			});
			await expect(
				f.experiments.reserve(f.account, await f.pending(), {
					makerOnly: true,
				}),
			).rejects.toThrow();
			expect(await f.experiments.checkControls([await f.control()])).toEqual(
				[],
			);
			expect((await f.control()).desiredEnabled).toBe(false);
			expect(f.wire).toHaveLength(0);
		},
	);

	it("admits exactly one first-order leg, blocks replay/live builders, and supports cold cleanup after connection revocation", async () => {
		const f = await fixture("first_order");
		expect(await f.experiments.checkControls([await f.control()])).toHaveLength(
			1,
		);
		const factory = f.factory();
		await expect(
			factory.getPolyTradeExecutorForVenue(f.account, "live"),
		).rejects.toThrow("preview_paper_venue_required");
		const executor = await factory.getPolyTradeExecutorFor(f.account);
		const first = await f.pending();
		const intents = [first, await f.pending()];
		const placed = await Promise.allSettled(
			intents.map((intent) => executor.placeIntent(intent, () => true)),
		);
		expect(
			placed.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			f.wire.filter((call) => call.url.endsWith("/place-maker-order-v1")),
		).toHaveLength(1);
		expect(f.liveResolve).not.toHaveBeenCalled();
		expect(f.liveAuthorize).not.toHaveBeenCalled();
		const accepted = placed.find((result) => result.status === "fulfilled");
		if (accepted?.status !== "fulfilled")
			throw new Error("missing resting acceptance");
		await expect(executor.placeIntent(first, () => true)).rejects.toThrow();
		const commands = await f.db.execute(
			sql`select actor_id from poly_algorithm_commands where billing_account_id=${f.account} and request->>'action'='disable'`,
		);
		expect(commands.length).toBeGreaterThan(0);
		expect(
			(commands as unknown as Array<{ actor_id: string }>).every(
				(row) => row.actor_id === COGNI_SYSTEM_PRINCIPAL_USER_ID,
			),
		).toBe(true);
		await f.db.execute(
			sql`update poly_wallet_connections set revoked_at=now() where id=${f.connection}`,
		);
		const cold = await f
			.factory(f.execution())
			.getPolyTradeExecutorForVenue(f.account, "paper");
		expect(await cold.getOrder(accepted.value.order_id)).toMatchObject({
			found: { order_id: accepted.value.order_id },
		});
		expect(await cold.cancelOrderWithOutcome(accepted.value.order_id)).toEqual({
			status: "canceled",
		});
		const cleanup = f.wire.filter((call) => call.url.includes("/orders/"));
		expect(
			cleanup.every(
				(call) =>
					new URL(call.url).searchParams.get("account_id") === f.connection,
			),
		).toBe(true);
		await expect(
			cold.placeIntent(await f.pending(), () => true),
		).rejects.toThrow();
		expect(
			f.wire.filter((call) => call.url.endsWith("/place-maker-order-v1")),
		).toHaveLength(1);
	});

	it.each([
		{ label: "missing marker", attributes: { quote_level: undefined } },
		{ label: "empty marker", attributes: { quote_level: "" } },
		{ label: "numeric marker", attributes: { quote_level: 0 } },
		{ label: "noncanonical marker", attributes: { quote_level: "00" } },
		{ label: "unsupported level", attributes: { quote_level: "1" } },
		{ label: "unsupported order type", attributes: { orderType: "FOK" } },
		{ label: "missing order type", attributes: { orderType: undefined } },
	])(
		"refuses $label before either paper placement endpoint",
		async ({ attributes }) => {
			const f = await fixture("continuous");
			const executor = await f.factory().getPolyTradeExecutorFor(f.account);
			await expect(
				executor.placeIntent(await f.pending(5, attributes), () => true),
			).rejects.toThrow("preview_paper_intent_denied");
			expect(
				f.wire.filter(
					(call) =>
						call.url.endsWith("/place-order") ||
						call.url.endsWith("/place-maker-order-v1"),
				),
			).toHaveLength(0);
			expect(f.wire).toHaveLength(0);
			expect(f.liveResolve).not.toHaveBeenCalled();
			expect(f.liveAuthorize).not.toHaveBeenCalled();
		},
	);

	it("refuses a light-leg take when the enrolled config sets no take band (task.1791071183)", async () => {
		const f = await fixture("continuous");
		const executor = await f.factory().getPolyTradeExecutorFor(f.account);
		await expect(
			executor.placeIntent(
				await f.pending(5, {
					placement: "market_fok",
					orderType: "FOK",
					quote_level: undefined,
					allow_taker: true,
					light_leg_take: true,
				}),
				() => true,
			),
		).rejects.toThrow("preview_paper_market_denied");
		expect(f.wire).toHaveLength(0);
	});

	it.each([
		{ label: "a venue-killed take", proven: true, eligible: 1 },
		{ label: "an unproven take error", proven: false, eligible: 0 },
	])(
		"treats $label as safe only with a fok_no_match proof (task.1791071183)",
		async ({ proven, eligible }) => {
			const f = await fixture("continuous");
			const take = await f.pending(5, {
				placement: "market_fok",
				orderType: "FOK",
				quote_level: undefined,
			});
			const proof = proven
				? {
						non_execution_proof: {
							source: "venue_explicit_rejection",
							reason: "fok_no_match",
							observed_at: new Date().toISOString(),
						},
					}
				: {};
			await f.db.execute(
				sql`update poly_copy_trade_fills set status='error', attributes=attributes || ${JSON.stringify({ preview_dispatch_reserved: true, ...proof })}::jsonb where client_order_id=${take.client_order_id}`,
			);
			expect(
				await f.experiments.checkControls([await f.control()]),
			).toHaveLength(eligible);
		},
	);

	it("rechecks revoked authority after slow preflight, without a shared DB transaction or native POST", async () => {
		const f = await fixture("continuous");
		let enter!: () => void, release!: () => void;
		const entered = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.setPreflight(async () => {
			enter();
			await gate;
		});
		const executor = await f.factory().getPolyTradeExecutorFor(f.account);
		const attempt = executor.placeIntent(await f.pending(), () => true);
		const outcome = attempt.catch((error) => error);
		await entered;
		await f.db.execute(
			sql`update poly_wallet_grants set revoked_at=now() where billing_account_id=${f.account}`,
		);
		release();
		expect(await outcome).toBeInstanceOf(Error);
		expect(
			f.wire.filter((call) => call.url.endsWith("/place-maker-order-v1")),
		).toHaveLength(0);
		expect(f.liveResolve).not.toHaveBeenCalled();
		expect(f.liveAuthorize).not.toHaveBeenCalled();
		expect((await f.control()).desiredEnabled).toBe(false);
	});

	it("allows repeated continuous actions and counts each pending/uncertain commitment once at the rolling cap", async () => {
		const f = await fixture("continuous", 10);
		const executor = await f.factory().getPolyTradeExecutorFor(f.account);
		const first = await f.pending();
		first.dispatch_deadline_at_ms = Date.now() + 5000;
		const second = await f.pending();
		await executor.placeIntent(first, () => true);
		expect(
			f.wire.find((call) => call.url.endsWith("/place-maker-order-v1"))?.body
				?.action_deadline_at_ms,
		).toBe(first.dispatch_deadline_at_ms);
		await executor.placeIntent(second, () => true);
		expect((await f.control()).desiredEnabled).toBe(true);
		expect(
			f.wire.filter((call) => call.url.endsWith("/place-maker-order-v1")),
		).toHaveLength(2);
		await f.db.execute(
			sql`update poly_copy_trade_fills set status='error' where client_order_id=${first.client_order_id}`,
		);
		const totals = await f.db.execute(
			sql`select sum(${paperExperimentCountedUsdc}) as total from poly_copy_trade_fills where billing_account_id=${f.account}`,
		);
		expect(
			Number((totals as unknown as Array<{ total: string }>)[0]?.total),
		).toBe(10);
		await expect(
			executor.placeIntent(await f.pending(1), () => true),
		).rejects.toThrow();
		expect(
			f.wire.filter((call) => call.url.endsWith("/place-maker-order-v1")),
		).toHaveLength(2);
	});

	it("refuses stale revision/changed token and aborts enabled enrollment on restart", async () => {
		const f = await fixture("continuous");
		const intent = await f.pending();
		await expect(
			f.experiments.reserve(
				f.account,
				{
					...intent,
					attributes: { ...intent.attributes, preview_control_revision: 1 },
				},
				{ makerOnly: true },
			),
		).rejects.toThrow("assignment");
		await expect(
			f.experiments.reserve(
				f.account,
				{
					...intent,
					attributes: { ...intent.attributes, token_id: "foreign-token" },
				},
				{ makerOnly: true },
			),
		).rejects.toThrow("reserved");
		await f.db.execute(
			sql`update poly_algorithm_controls set updated_at=now()-interval '1 second' where billing_account_id=${f.account}`,
		);
		expect(await f.execution().checkControls([await f.control()])).toEqual([]);
		expect((await f.control()).desiredEnabled).toBe(false);
		expect(f.wire).toHaveLength(0);
		expect(f.liveResolve).not.toHaveBeenCalled();
	});

	it("expires the control through the system writer while retaining frozen cleanup identity", async () => {
		const f = await fixture("continuous");
		const deadlines = await f.db.execute(
			sql`select stop_at from poly_paper_experiments where billing_account_id=${f.account}`,
		);
		const stopAt = new Date(
			(deadlines as unknown as Array<{ stop_at: Date }>)[0]?.stop_at ?? 0,
		).getTime();
		vi.spyOn(Date, "now").mockReturnValue(stopAt + 1);
		expect(await f.experiments.checkControls([await f.control()])).toEqual([]);
		expect((await f.control()).desiredEnabled).toBe(false);
		expect(await f.experiments.resolveCleanupIdentity(f.account)).toMatchObject(
			{ connectionId: f.connection },
		);
		expect(f.wire).toHaveLength(0);
		expect(f.liveResolve).not.toHaveBeenCalled();
	});

	it("uses one batch read and leaves production controls untouched without reads", async () => {
		const db = getSeedDb();
		const read = vi.spyOn(db, "execute");
		const statements: Array<{ sql: string; params: unknown[] }> = [];
		const dialect = new PgDialect();
		const transact = db.transaction.bind(db);
		const transactions = vi.spyOn(db, "transaction").mockImplementation(((
			callback,
			config,
		) =>
			transact(async (tx) => {
				const execute = tx.execute.bind(tx);
				const observed = vi.spyOn(tx, "execute").mockImplementation((query) => {
					statements.push(
						dialect.sqlToQuery(
							typeof query === "string" ? sql.raw(query) : query.getSQL(),
						),
					);
					return execute(query);
				});
				try {
					return await callback(tx);
				} finally {
					observed.mockRestore();
				}
			}, config)) as Database["transaction"]);
		// bug.5180: only enabled controls consult enrollment.
		const controls = Array.from(
			{ length: 100 },
			(_, i) =>
				({
					billingAccountId: `ordinary-${i}`,
					desiredEnabled: i % 4 === 0,
				}) as MakerRuntimeControl,
		);
		const enabledIds = controls
			.filter((control) => control.desiredEnabled)
			.map((control) => control.billingAccountId);
		const local = createPreviewPaperExperimentExecution({
			db,
			readDb: db,
			environment: "local",
			systemPrincipalId: COGNI_SYSTEM_PRINCIPAL_USER_ID,
		});
		expect(await local.checkControls(controls)).toHaveLength(100);
		expect(transactions).toHaveBeenCalledTimes(1);
		expect(read).not.toHaveBeenCalled();
		expect(statements).toHaveLength(2);
		expect(statements[0]?.sql).toContain("set_config('statement_timeout'");
		expect(statements[0]?.sql).toContain("set_config('lock_timeout'");
		const enrollmentReads = statements.filter((query) =>
			query.sql.includes("select e.*"),
		);
		expect(enrollmentReads).toHaveLength(1);
		expect(enrollmentReads[0]?.params).toEqual(enabledIds);
		read.mockClear();
		transactions.mockClear();
		statements.length = 0;
		// All disabled: no enrollment transaction at all.
		const disabled = controls.map(
			(control) => ({ ...control, desiredEnabled: false }) as MakerRuntimeControl,
		);
		expect(await local.checkControls(disabled)).toHaveLength(100);
		expect(transactions).not.toHaveBeenCalled();
		expect(statements).toEqual([]);
		read.mockClear();
		transactions.mockClear();
		statements.length = 0;
		const production = createPreviewPaperExperimentExecution({
			db,
			environment: "production",
			systemPrincipalId: COGNI_SYSTEM_PRINCIPAL_USER_ID,
		});
		expect(await production.checkControls(controls)).toHaveLength(100);
		expect(read).not.toHaveBeenCalled();
		expect(transactions).not.toHaveBeenCalled();
		expect(statements).toEqual([]);
	});
});
