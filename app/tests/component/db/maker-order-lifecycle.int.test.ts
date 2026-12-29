// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for `poly.account.maker-order-lifecycle.v1` (task.1791071199) through
 * `executeAccountRead` under APP-role RLS.
 *
 * Invariants proven:
 *   - ORDER_ROWS_ONLY: a ledger row with no order id is counted, never listed.
 *   - LIVE_AND_ALGORITHM_ONLY: paper rows, other algorithms and other accounts are not returned.
 *   - SIZE_AND_CONDITION_SHAPING: `size_shares` is `size_usdc / limit_price`; the ledger's
 *     prefixed market id becomes the canonical condition id.
 *   - KEYSET_PAGING: pages cross equal `observed_at` values without a gap or a duplicate.
 *   - ACCOUNT_IS_EXPLICIT: a stranger is denied; a bad cursor is `invalid_input`.
 *   - PLAN: the page statement reads through an index with seqscan off after ANALYZE (bug.5241).
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import {
	type PolyAccountMakerOrderLifecycleResponse,
	polyAccountReadMakerOrderLifecycleOperation,
} from "@cogni/poly-node-contracts";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	classifyMakerOrderLifecycleError,
	executeAccountRead,
	makerOrderLifecycleAccountReadHandler,
} from "@/features/capability-plane";
import {
	makerOrderLifecyclePlannerDigestsSelect,
	makerOrderLifecycleSelect,
	makerOrderLifecycleSessionPlannerDigestsSelect,
} from "@/features/wallet-analysis/server/maker-order-lifecycle-read";
import {
	billingAccounts,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
	users,
} from "@/shared/db/schema";

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({ log: pino({ enabled: false }) }),
}));

const NOW = Date.now();
const MINUTE = 60_000;
const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const hex64 = () =>
	`0x${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const DELEGATE = randomUUID();
const STRANGER = randomUUID();
const ACCOUNT_A = randomUUID();
const ACCOUNT_B = randomUUID();
const CONDITION = hex64();
const ALGO = "poly.market-maker.two-sided";
const OTHER_ALGO = "poly.copy-mirror.position-gap";
const sha = (n: string) => `sha256:${n.repeat(64).slice(0, 64)}`;
const tag = randomUUID().slice(0, 8);
const TOKEN_ID = `7132104567925221259462638553270691275033272857194253228963137931${Date.now()}`;
const TIED_AT = new Date(NOW - 30 * MINUTE);

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

type Seeded = { orderId: string | null; clientOrderId: string };

const VALID_ENTRY_HASH = sha("d");
const VALID_MM_DIGEST = "e".repeat(40);
const VALID_ACK_AT = new Date(NOW - 5 * MINUTE).toISOString();
const ASSIGNMENT_ID = randomUUID();

async function seedRow(args: {
	account?: string;
	owner?: string;
	algorithm?: string;
	mode?: "live" | "paper";
	orderId?: string | null;
	observedAt: Date;
	sizeUsdc?: number;
	limitPrice?: number;
	shares?: string;
	correlationId?: string;
	entryConfigHash?: string;
	cancelAck?: Record<string, unknown>;
}): Promise<Seeded> {
	const clientOrderId = randomUUID();
	const orderId =
		args.orderId === undefined ? `0x${tag}-${randomUUID()}` : args.orderId;
	await getSeedDb()
		.insert(polyCopyTradeFills)
		.values({
			billingAccountId: args.account ?? ACCOUNT_A,
			createdByUserId: args.owner ?? OWNER_A,
			targetId: randomUUID(),
			fillId: randomUUID(),
			marketId: `prediction-market:polymarket:${CONDITION.toUpperCase().replace("0X", "0x")}`,
			observedAt: args.observedAt,
			clientOrderId,
			orderId,
			status: orderId === null ? "pending" : "open",
			mode: args.mode ?? "live",
			algorithmId: args.algorithm ?? ALGO,
			algorithmVersionId: sha("a"),
			configHash: sha("b"),
			inputSnapshotId: sha("c"),
			assignmentId: ASSIGNMENT_ID,
			correlationId: args.correlationId ?? randomUUID(),
			shares: args.shares ?? null,
			attributes: {
				size_usdc: args.sizeUsdc ?? 5,
				limit_price: args.limitPrice ?? 0.5,
				token_id: TOKEN_ID,
				side: "BUY",
				placement: "limit",
				quote_level: "2",
				...(args.entryConfigHash
					? { entry_config_hash: args.entryConfigHash }
					: {}),
				...(args.cancelAck ? { maker_cancel_ack: args.cancelAck } : {}),
			},
			createdAt: args.observedAt,
			updatedAt: args.observedAt,
		});
	return { orderId, clientOrderId };
}

async function read(
	principalId: string,
	input: Record<string, unknown>,
): Promise<
	| { status: "ok"; data: PolyAccountMakerOrderLifecycleResponse }
	| { status: string }
> {
	const outcome = await executeAccountRead({
		db: getAppDb(),
		ctx: {
			log,
			reqId: randomUUID(),
			traceId: randomUUID(),
			routeId: "test.maker_order_lifecycle",
			clock: { now: () => new Date().toISOString() },
		},
		operation: polyAccountReadMakerOrderLifecycleOperation,
		principalId,
		rawInput: input,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadMakerOrderLifecycleOperation.id
			],
		handler: makerOrderLifecycleAccountReadHandler,
		classifyError: classifyMakerOrderLifecycleError,
	});
	return outcome.status === "ok"
		? { status: "ok", data: outcome.data }
		: { status: outcome.status };
}

const window = (extra: Record<string, unknown> = {}) => ({
	billing_account_id: ACCOUNT_A,
	algorithm_id: ALGO,
	since: new Date(NOW - 6 * 60 * MINUTE).toISOString(),
	until: new Date(NOW + 60 * MINUTE).toISOString(),
	...extra,
});

describe("poly maker order lifecycle (real PostgreSQL)", () => {
	const placed: Seeded[] = [];

	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values(
			[OWNER_A, OWNER_B, DELEGATE, STRANGER].map((id) => ({
				id,
				name: `maker-order-lifecycle-${id}`,
				walletAddress: hex40(),
			})),
		);
		await seed.insert(billingAccounts).values([
			{ id: ACCOUNT_A, ownerUserId: OWNER_A, balanceCredits: 0n },
			{ id: ACCOUNT_B, ownerUserId: OWNER_B, balanceCredits: 0n },
		]);
		await seedAccountGrant(seed, {
			principalId: DELEGATE,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		});
		// Three orders at one instant (ties), then two later ones.
		for (let i = 0; i < 3; i += 1) {
			const seededOrderId = `0x${tag}-${randomUUID()}`;
			placed.push(
				await seedRow({
					orderId: seededOrderId,
					observedAt: TIED_AT,
					sizeUsdc: 5,
					limitPrice: 0.5,
					shares: i === 0 ? "4" : undefined,
					correlationId: i === 0 ? `sess-primary-${tag}:1` : undefined,
					entryConfigHash: i === 0 ? VALID_ENTRY_HASH : undefined,
					cancelAck:
						i === 0
							? {
									source: "venue_cancel_ack",
									billing_account_id: ACCOUNT_A,
									mode: "live",
									order_id: seededOrderId,
									observed_at: VALID_ACK_AT,
								}
							: {
									source: "venue_cancel_ack",
									billing_account_id: ACCOUNT_B,
									mode: "live",
									order_id: seededOrderId,
									observed_at: VALID_ACK_AT,
								},
				}),
			);
		}
		placed.push(
			await seedRow({
				observedAt: new Date(NOW - 20 * MINUTE),
				correlationId: `sess-fb-${tag}:2`,
			}),
		);
		placed.push(
			await seedRow({
				observedAt: new Date(NOW - 10 * MINUTE),
				correlationId: `sess-future-${tag}:2`,
			}),
		);
		const marketId = `prediction-market:polymarket:${CONDITION.toUpperCase().replace("0X", "0x")}`;
		await getSeedDb()
			.insert(polyCopyTradeDecisions)
			.values([
				{
					billingAccountId: ACCOUNT_A,
					createdByUserId: OWNER_A,
					targetId: randomUUID(),
					fillId: `${tag}:d1`,
					outcome: "placed",
					decidedAt: new Date(NOW - 31 * MINUTE),
					mode: "live",
					algorithmId: ALGO,
					algorithmVersionId: sha("a"),
					configHash: sha("b"),
					inputSnapshotId: sha("c"),
					assignmentId: ASSIGNMENT_ID,
					correlationId: `sess-primary-${tag}:1`,
					intent: {
						market_id: marketId,
						session_id: `sess-primary-${tag}`,
						planner_digest: VALID_MM_DIGEST,
					},
				},
				{
					billingAccountId: ACCOUNT_A,
					createdByUserId: OWNER_A,
					targetId: randomUUID(),
					fillId: `${tag}:d2`,
					outcome: "placed",
					decidedAt: new Date(NOW - 25 * MINUTE),
					mode: "live",
					algorithmId: ALGO,
					algorithmVersionId: sha("a"),
					configHash: sha("b"),
					inputSnapshotId: sha("c"),
					assignmentId: ASSIGNMENT_ID,
					correlationId: `sess-fb-${tag}:1`,
					intent: {
						market_id: marketId,
						session_id: `sess-fb-${tag}`,
						planner_digest: VALID_MM_DIGEST,
					},
				},
				{
					billingAccountId: ACCOUNT_A,
					createdByUserId: OWNER_A,
					targetId: randomUUID(),
					fillId: `${tag}:d3`,
					outcome: "placed",
					decidedAt: new Date(NOW - 1 * MINUTE),
					mode: "live",
					algorithmId: ALGO,
					algorithmVersionId: sha("a"),
					configHash: sha("b"),
					inputSnapshotId: sha("c"),
					assignmentId: ASSIGNMENT_ID,
					correlationId: `sess-future-${tag}:1`,
					intent: {
						market_id: marketId,
						session_id: `sess-future-${tag}`,
						planner_digest: VALID_MM_DIGEST,
					},
				},
			]);
		// Rows that must not appear: no order id, paper, other algorithm, other account.
		await seedRow({ observedAt: TIED_AT, orderId: null });
		await seedRow({ observedAt: TIED_AT, mode: "paper" });
		await seedRow({ observedAt: TIED_AT, algorithm: OTHER_ALGO });
		await seedRow({
			account: ACCOUNT_B,
			owner: OWNER_B,
			observedAt: TIED_AT,
		});
		await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);
		await getAppDb().execute(sql`ANALYZE poly_copy_trade_decisions`);
	});

	afterAll(async () => {
		const seed = getSeedDb();
		const accounts = [ACCOUNT_A, ACCOUNT_B];
		await deleteAccountGrants(seed, accounts);
		await seed
			.delete(polyCopyTradeDecisions)
			.where(inArray(polyCopyTradeDecisions.billingAccountId, accounts));
		await seed
			.delete(polyCopyTradeFills)
			.where(inArray(polyCopyTradeFills.billingAccountId, accounts));
		await seed
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, accounts));
		await seed
			.delete(users)
			.where(inArray(users.id, [OWNER_A, OWNER_B, DELEGATE, STRANGER]));
	});

	it("lists placed live orders of the algorithm only and counts the unplaced row", async () => {
		const result = await read(DELEGATE, window());
		expect(result.status).toBe("ok");
		if (result.status !== "ok") return;
		const ids = result.data.orders.map((o) => o.order_id).sort();
		expect(ids).toEqual(placed.map((p) => p.orderId as string).sort());
		expect(result.data.complete).toBe(true);
		expect(result.data.next_cursor).toBeNull();
		expect(result.data.unplaced_row_count).toBe(1);
		expect(result.data.unplaced_row_count_capped).toBe(false);
	});

	it("shapes size_shares, the canonical condition id and the decision hash", async () => {
		const result = await read(DELEGATE, window());
		if (result.status !== "ok") throw new Error("expected ok");
		const withFill = result.data.orders.find(
			(o) => o.ledger_filled_shares === 4,
		);
		expect(withFill).toBeDefined();
		expect(withFill?.size_shares).toBe(10);
		expect(withFill?.limit_price).toBe(0.5);
		expect(withFill?.condition_id).toBe(CONDITION);
		expect(withFill?.token_id).toBe(TOKEN_ID);
		expect(withFill?.side).toBe("BUY");
		expect(withFill?.placement).toBe("limit");
		expect(withFill?.quote_level).toBe(2);
		expect(withFill?.decision_config_hash).toBe(sha("b"));
		expect(withFill?.algorithm_version_id).toBe(sha("a"));
		expect(withFill?.entry_config_hash).toBe(VALID_ENTRY_HASH);
		expect(withFill?.planner_digest).toBe(VALID_MM_DIGEST);
		expect(withFill?.cancel_ack_at).toBe(VALID_ACK_AT);
		const unfilled = result.data.orders.find(
			(o) => o.ledger_filled_shares === null,
		);
		expect(unfilled).toBeDefined();
		expect(unfilled?.cancel_ack_at).toBeNull();
		const fbOrder = result.data.orders.find(
			(o) => o.order_id === placed[3]?.orderId,
		);
		const futureOrder = result.data.orders.find(
			(o) => o.order_id === placed[4]?.orderId,
		);
		expect(fbOrder?.planner_digest).toBe(VALID_MM_DIGEST);
		expect(futureOrder?.planner_digest).toBeNull();
	});

	it("pages across equal observed_at values without a gap or a duplicate", async () => {
		const seen: string[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 6; page += 1) {
			const result = await read(
				DELEGATE,
				window({ limit: 2, ...(cursor ? { cursor } : {}) }),
			);
			if (result.status !== "ok") throw new Error("expected ok");
			seen.push(...result.data.orders.map((o) => o.order_id));
			if (!result.data.next_cursor) {
				expect(result.data.complete).toBe(true);
				break;
			}
			expect(result.data.complete).toBe(false);
			cursor = result.data.next_cursor;
		}
		expect(seen).toHaveLength(placed.length);
		expect(new Set(seen).size).toBe(placed.length);
	});

	it("denies a stranger and renders a bad cursor as invalid_input", async () => {
		const denied = await read(STRANGER, window());
		expect(denied.status).not.toBe("ok");
		const bad = await read(DELEGATE, window({ cursor: "not-a-cursor" }));
		expect(bad.status).toBe("invalid_input");
	});

	it("plans the page statement through an index with seqscan off after ANALYZE", async () => {
		const compiled = new PgDialect().sqlToQuery(
			makerOrderLifecycleSelect({
				accountId: ACCOUNT_A,
				algorithmId: ALGO,
				since: new Date(NOW - 6 * 60 * MINUTE),
				until: new Date(NOW + 60 * MINUTE),
				cursor: null,
				limit: 101,
			}),
		);
		const rows = await getAppDb().$client.begin(async (tx) => {
			await tx`SELECT set_config('app.current_user_id', ${OWNER_A}, true)`;
			await tx`SET LOCAL enable_seqscan = off`;
			return tx.unsafe(
				`EXPLAIN (FORMAT JSON) ${compiled.sql}`,
				compiled.params as never[],
			);
		});
		const plan = JSON.stringify(rows);
		expect(plan).not.toContain("Seq Scan");
		expect(plan).toContain("poly_copy_trade_fills");

		const planOwner = randomUUID();
		const planBgOwner = randomUUID();
		const planAccount = randomUUID();
		const planBgAccount = randomUUID();
		const planTargetId = randomUUID();
		const mmBaseIso = new Date(NOW - 20 * 86_400_000).toISOString();
		const nullBaseIso = new Date(NOW - 10 * 86_400_000).toISOString();
		const bgBaseIso = new Date(NOW - 2 * 86_400_000).toISOString();
		const seed = getSeedDb();
		try {
			await seed.insert(users).values([
				{
					id: planOwner,
					name: `maker-order-lifecycle-plan-${tag}`,
					walletAddress: hex40(),
				},
				{
					id: planBgOwner,
					name: `maker-order-lifecycle-plan-bg-${tag}`,
					walletAddress: hex40(),
				},
			]);
			await seed.insert(billingAccounts).values([
				{ id: planAccount, ownerUserId: planOwner, balanceCredits: 0n },
				{ id: planBgAccount, ownerUserId: planBgOwner, balanceCredits: 0n },
			]);
			await seed.execute(sql`
				INSERT INTO poly_copy_trade_decisions (
					billing_account_id, created_by_user_id, target_id, fill_id,
					outcome, reason, intent, decided_at, mode,
					algorithm_id, algorithm_version_id, config_hash,
					input_snapshot_id, assignment_id, correlation_id
				)
				SELECT
					${planBgAccount}::text,
					${planBgOwner}::text,
					${planTargetId}::uuid,
					'plan-bg-' || ${tag}::text || '-' || n,
					'placed',
					NULL,
					'{}'::jsonb,
					${bgBaseIso}::timestamptz + n * INTERVAL '1 second',
					'live',
					${ALGO}::text,
					${sha("a")}::text,
					${sha("b")}::text,
					${sha("c")}::text,
					'plan-bg',
					'plan-bg-corr-' || ${tag}::text || ':' || n
				FROM generate_series(1, 15000) AS n
				UNION ALL
				SELECT
					${planAccount}::text,
					${planOwner}::text,
					${planTargetId}::uuid,
					'plan-null-' || ${tag}::text || '-' || n,
					'skipped',
					'plan_noise',
					'{}'::jsonb,
					${nullBaseIso}::timestamptz + n * INTERVAL '1 second',
					'live',
					NULL,
					NULL,
					NULL,
					NULL,
					NULL,
					NULL
				FROM generate_series(1, 10000) AS n
				UNION ALL
				SELECT
					${planAccount}::text,
					${planOwner}::text,
					${planTargetId}::uuid,
					'plan-mm-' || ${tag}::text || '-' || n,
					'placed',
					NULL,
					'{}'::jsonb,
					${mmBaseIso}::timestamptz + n * INTERVAL '1 second',
					'live',
					${ALGO}::text,
					${sha("a")}::text,
					${sha("b")}::text,
					${sha("c")}::text,
					${ASSIGNMENT_ID}::text,
					'plan-corr-' || ${tag}::text || ':' || n
				FROM generate_series(1, 5000) AS n
			`);
			await getAppDb().execute(sql`ANALYZE poly_copy_trade_decisions`);

			const corrCompiled = new PgDialect().sqlToQuery(
				makerOrderLifecyclePlannerDigestsSelect({
					accountId: planAccount,
					correlationIds: [`plan-corr-${tag}:1`],
				}),
			);
			const corrRows = await getAppDb().$client.begin(async (tx) => {
				await tx`SELECT set_config('app.current_user_id', ${planOwner}, true)`;
				await tx`SET LOCAL enable_seqscan = off`;
				return tx.unsafe(
					`EXPLAIN (FORMAT JSON) ${corrCompiled.sql}`,
					corrCompiled.params as never[],
				);
			});
			const corrPlan = JSON.stringify(corrRows);
			expect(corrPlan).not.toContain("Seq Scan");
			expect(corrPlan).toContain("poly_copy_trade_decisions_correlation_idx");

			const fbCompiled = new PgDialect().sqlToQuery(
				makerOrderLifecycleSessionPlannerDigestsSelect({
					accountId: planAccount,
					algorithmId: ALGO,
					maxObservedAt: new Date(NOW),
				}),
			);
			const fbRows = await getAppDb().$client.begin(async (tx) => {
				await tx`SELECT set_config('app.current_user_id', ${planOwner}, true)`;
				await tx`SET LOCAL enable_seqscan = off`;
				return tx.unsafe(
					`EXPLAIN (FORMAT JSON) ${fbCompiled.sql}`,
					fbCompiled.params as never[],
				);
			});
			const fbPlan = JSON.stringify(fbRows);
			expect(fbPlan).not.toContain("Seq Scan");
			expect(fbPlan).toContain(
				"poly_copy_trade_decisions_account_algorithm_tape_idx",
			);
		} finally {
			const planAccounts = [planAccount, planBgAccount];
			await seed
				.delete(polyCopyTradeDecisions)
				.where(inArray(polyCopyTradeDecisions.billingAccountId, planAccounts));
			await seed
				.delete(billingAccounts)
				.where(inArray(billingAccounts.id, planAccounts));
			await seed
				.delete(users)
				.where(inArray(users.id, [planOwner, planBgOwner]));
			await getAppDb().execute(sql`ANALYZE poly_copy_trade_decisions`);
		}
	}, 60_000);
});
