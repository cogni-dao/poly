// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for `poly.account.maker-status.v1` (task.1791071233, Amendment 2): the
 * ONE read statement runs under APP-role RLS through `executeAccountRead` with the real handler.
 *
 * Invariants proven:
 *   - ORDERS_PREDICATES: only in-window, `order_id` set, same-mode rows count; `post_only`
 *     'true' / 'false' / NULL give placed / taker / unproven exactly as the net read does.
 *   - SEVERAL_CONFIGS: three order rows with two hashes give `several_configs` and a null hash.
 *     (`unstamped_rows` cannot be seeded: the lineage CHECK forbids a NULL config_hash on an algorithm row.)
 *   - ABSENT_CONTROL: no maker control gives `no_maker_control` and null blocks.
 *   - NULL_MODE_IS_NOT_ZERO: a control with no active connection gives null orders, not zeros.
 *   - TIMINGS: the terminal-event extra carries readMs, statementMs and serverMs.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import {
	type PolyMakerStatus,
	polyAccountReadMakerStatusOperation,
} from "@cogni/poly-node-contracts";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	executeAccountRead,
	makerStatusAccountReadHandler,
	makerStatusExtra,
} from "@/features/capability-plane";
import {
	billingAccounts,
	polyAlgorithmControls,
	polyAlgorithmObservations,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
	polyWalletConnections,
	users,
} from "@/shared/db/schema";

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({ log: pino({ enabled: false }) }),
}));

const NOW = Date.now();
const MINUTE = 60_000;
const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const ALGO = "poly.market-maker.two-sided";
const ENVIRONMENT = "test";
const TOKEN_ID = `71321045679252212594626385532706912750332728571942532289631379312${Date.now()}`;
const sha = (n: string) => `sha256:${n.repeat(64).slice(0, 64)}`;

const OWNER_FULL = randomUUID();
const OWNER_ABSENT = randomUUID();
const OWNER_NO_CONN = randomUUID();
const ACCOUNT_FULL = randomUUID();
const ACCOUNT_ABSENT = randomUUID();
const ACCOUNT_NO_CONN = randomUUID();
const OWNERS = [OWNER_FULL, OWNER_ABSENT, OWNER_NO_CONN];
const ACCOUNTS = [ACCOUNT_FULL, ACCOUNT_ABSENT, ACCOUNT_NO_CONN];

async function seedFill(args: {
	postOnly?: "true" | "false" | null;
	configHash: string;
	observedAt: Date;
	orderId?: string | null;
	mode?: "paper" | "live";
}) {
	const orderId =
		args.orderId === undefined ? `0x-${randomUUID()}` : args.orderId;
	await getSeedDb()
		.insert(polyCopyTradeFills)
		.values({
			billingAccountId: ACCOUNT_FULL,
			createdByUserId: OWNER_FULL,
			targetId: randomUUID(),
			fillId: randomUUID(),
			marketId: "prediction-market:polymarket:0xabc",
			observedAt: args.observedAt,
			clientOrderId: randomUUID(),
			orderId,
			status: orderId === null ? "pending" : "open",
			mode: args.mode ?? "paper",
			algorithmId: ALGO,
			algorithmVersionId: sha("a"),
			configHash: args.configHash,
			inputSnapshotId: sha("c"),
			assignmentId: randomUUID(),
			correlationId: randomUUID(),
			attributes: {
				size_usdc: 5,
				limit_price: 0.5,
				token_id: TOKEN_ID,
				side: "BUY",
				placement: "limit",
				...(args.postOnly === null || args.postOnly === undefined
					? {}
					: { post_only: args.postOnly }),
			},
			createdAt: args.observedAt,
			updatedAt: args.observedAt,
		});
}

async function seedDecision(
	outcome: "placed" | "skipped",
	reason: string | null,
	decidedAt: Date,
) {
	await getSeedDb()
		.insert(polyCopyTradeDecisions)
		.values({
			billingAccountId: ACCOUNT_FULL,
			createdByUserId: OWNER_FULL,
			targetId: randomUUID(),
			fillId: randomUUID(),
			outcome,
			reason,
			intent: {},
			decidedAt,
			mode: "paper",
			algorithmId: ALGO,
			algorithmVersionId: sha("a"),
			configHash: sha("1"),
			inputSnapshotId: sha("c"),
			assignmentId: randomUUID(),
			correlationId: randomUUID(),
		});
}

async function seedControl(accountId: string) {
	const seed = getSeedDb();
	await seed.insert(polyAlgorithmControls).values({
		billingAccountId: accountId,
		environment: ENVIRONMENT,
		algorithmId: ALGO,
		desiredEnabled: 1,
		revision: 1,
		config: {},
		riskStart: new Date(NOW - 24 * 60 * MINUTE),
	});
	await seed.insert(polyAlgorithmObservations).values({
		billingAccountId: accountId,
		environment: ENVIRONMENT,
		algorithmId: ALGO,
		observedRevision: 1,
		leaderEpoch: 1,
		buildSha: "abc123",
		stopStatus: "ENABLED",
		observedAt: new Date(NOW - 5_000),
		slate: null,
	});
}

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

async function read(owner: string, account: string) {
	let extra: Record<string, unknown> = {};
	const outcome = await executeAccountRead({
		db: getAppDb(),
		ctx: {
			log,
			reqId: randomUUID(),
			traceId: randomUUID(),
			routeId: "test.maker_status",
			clock: { now: () => new Date().toISOString() },
		},
		operation: polyAccountReadMakerStatusOperation,
		principalId: owner,
		rawInput: { billing_account_id: account, window_minutes: 120 },
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMakerStatusOperation.id],
		handler: makerStatusAccountReadHandler({ environment: ENVIRONMENT }),
		extra: (context) => {
			extra = makerStatusExtra(context);
			return extra;
		},
	});
	return { outcome, extra };
}

describe("poly maker status (real PostgreSQL)", () => {
	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values(
			OWNERS.map((id) => ({
				id,
				name: `maker-status-${id}`,
				walletAddress: hex40(),
			})),
		);
		await seed.insert(billingAccounts).values(
			ACCOUNTS.map((id, i) => ({
				id,
				ownerUserId: OWNERS[i] as string,
				balanceCredits: 0n,
			})),
		);
		await seedControl(ACCOUNT_FULL);
		await seedControl(ACCOUNT_NO_CONN);
		const paperAddress = hex40();
		await seed.insert(polyWalletConnections).values({
			billingAccountId: ACCOUNT_FULL,
			createdByUserId: OWNER_FULL,
			kind: "paper",
			address: paperAddress,
			funderAddress: paperAddress,
			paperSeedUsdc: "1000",
			custodialConsentAcceptedAt: new Date("2026-10-01T00:00:00.000Z"),
			custodialConsentActorKind: "user",
			custodialConsentActorId: OWNER_FULL,
			tradingApprovalsReadyAt: new Date("2026-10-01T00:00:00.000Z"),
		});

		const inWindow = new Date(NOW - 30 * MINUTE);
		await seedFill({
			postOnly: "true",
			configHash: sha("1"),
			observedAt: inWindow,
		});
		await seedFill({
			postOnly: "false",
			configHash: sha("1"),
			observedAt: inWindow,
		});
		// The lineage CHECK forbids a NULL config_hash on an algorithm row, so a third hash gives several_configs.
		await seedFill({
			postOnly: null,
			configHash: sha("5"),
			observedAt: inWindow,
		});
		// Not counted: outside the window, no order id, other mode.
		await seedFill({
			postOnly: "true",
			configHash: sha("2"),
			observedAt: new Date(NOW - 5 * 60 * MINUTE),
		});
		await seedFill({
			postOnly: "true",
			configHash: sha("3"),
			observedAt: inWindow,
			orderId: null,
		});
		await seedFill({
			postOnly: "true",
			configHash: sha("4"),
			observedAt: inWindow,
			mode: "live",
		});
		await seedDecision("placed", null, new Date(NOW - 20 * MINUTE));
		await seedDecision("skipped", "reason_a", new Date(NOW - 21 * MINUTE));
		await seedDecision("skipped", "reason_a", new Date(NOW - 22 * MINUTE));
		await seedDecision("skipped", "reason_b", new Date(NOW - 23 * MINUTE));
		await seedDecision(
			"skipped",
			"reason_old",
			new Date(NOW - 5 * 60 * MINUTE),
		);
	});

	afterAll(async () => {
		const seed = getSeedDb();
		await seed
			.delete(polyCopyTradeDecisions)
			.where(inArray(polyCopyTradeDecisions.billingAccountId, ACCOUNTS));
		await seed
			.delete(polyCopyTradeFills)
			.where(inArray(polyCopyTradeFills.billingAccountId, ACCOUNTS));
		await seed
			.delete(polyWalletConnections)
			.where(inArray(polyWalletConnections.billingAccountId, ACCOUNTS));
		await seed
			.delete(polyAlgorithmObservations)
			.where(inArray(polyAlgorithmObservations.billingAccountId, ACCOUNTS));
		await seed
			.delete(polyAlgorithmControls)
			.where(inArray(polyAlgorithmControls.billingAccountId, ACCOUNTS));
		await seed
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, ACCOUNTS));
		await seed.delete(users).where(inArray(users.id, OWNERS));
	});

	it("reads one paper maker account: exact order counts, several configs, decisions, timings", async () => {
		const { outcome, extra } = await read(OWNER_FULL, ACCOUNT_FULL);
		expect(outcome.status).toBe("ok");
		if (outcome.status !== "ok") return;
		const status: PolyMakerStatus = outcome.data;
		expect(status.errors).toEqual([]);
		expect(status.account).toMatchObject({
			billing_account_id: ACCOUNT_FULL,
			access: "owner",
		});
		expect(status.mode?.value).toBe("paper");
		expect(status.quoting_now?.value).toBe(true);
		expect(status.orders).toMatchObject({ placed: 3, taker: 1, unproven: 1 });
		expect(status.algorithm).toMatchObject({
			control_state: "enabled",
			control_revision: 1,
			config_hash: null,
			config_hash_basis: "several_configs",
			build_sha: "abc123",
			stop_status: "ENABLED",
		});
		expect(status.net_pnl_read).toMatchObject({
			mode: "paper",
			billing_account_id: ACCOUNT_FULL,
		});
		expect(status.decisions).toMatchObject({
			place_decided: 1,
			skip_decided: 3,
			complete: true,
			scanned_since: null,
			top_skip_reasons: [
				{ reason: "reason_a", n: 2 },
				{ reason: "reason_b", n: 1 },
			],
		});
		expect(Number.isInteger(extra.readMs)).toBe(true);
		expect(Number.isInteger(extra.statementMs)).toBe(true);
		expect(Number.isInteger(extra.serverMs)).toBe(true);
		expect(JSON.stringify(status)).not.toMatch(/readMs|statementMs|serverMs/);
	});

	it("an account with no maker control reads no_maker_control with null blocks", async () => {
		const { outcome } = await read(OWNER_ABSENT, ACCOUNT_ABSENT);
		expect(outcome.status).toBe("ok");
		if (outcome.status !== "ok") return;
		const status = outcome.data;
		expect(status.algorithm?.control_state).toBe("absent");
		expect(status.errors).toEqual([
			{ source: "algorithm", code: "no_maker_control" },
		]);
		for (const block of [
			"mode",
			"orders",
			"quoting_now",
			"decisions",
			"slate",
			"net_pnl_read",
		] as const)
			expect(status[block]).toBeNull();
	});

	it("a control with no active connection gives mode_unavailable and null orders, not zeros", async () => {
		const { outcome } = await read(OWNER_NO_CONN, ACCOUNT_NO_CONN);
		expect(outcome.status).toBe("ok");
		if (outcome.status !== "ok") return;
		const status = outcome.data;
		expect(status.algorithm?.control_state).toBe("enabled");
		expect(status.mode).toBeNull();
		expect(status.orders).toBeNull();
		expect(status.quoting_now).toBeNull();
		expect(status.algorithm?.config_hash).toBeNull();
		expect(status.algorithm?.config_hash_basis).toBeNull();
		expect(status.errors).toEqual([
			{ source: "mode", code: "mode_unavailable" },
			{ source: "orders", code: "no_mode" },
		]);
		expect(status.decisions).toMatchObject({ complete: true });
	});
});
