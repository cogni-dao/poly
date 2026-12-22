// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for `poly.account.algorithm-failures.v1` (task.1791071228) through
 * `executeAccountRead` under APP-role RLS.
 *
 * Invariants proven:
 *   - CLASS_FROM_CODE: maker reasons class by the family map; failures rank first.
 *   - CLOSED_TIME_ONLY: time in state sums only intervals whose both ends are rows of the same
 *     market and quote session; a session change or a last row is an open tail.
 *   - SCOPE: other algorithms, other accounts and rows outside the window are not read.
 *   - ACCOUNT_IS_EXPLICIT: a stranger is denied.
 *   - PLAN: the statement reads through an index with seqscan off after ANALYZE.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import {
	type PolyAccountAlgorithmFailuresResponse,
	polyAccountReadAlgorithmFailuresOperation,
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
	algorithmFailuresAccountReadHandler,
	executeAccountRead,
} from "@/features/capability-plane";
import { algorithmFailuresSelect } from "@/features/wallet-analysis/server/algorithm-failures-read";
import {
	billingAccounts,
	polyCopyTradeDecisions,
	users,
} from "@/shared/db/schema";

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({ log: pino({ enabled: false }) }),
}));

const MINUTE = 60_000;
const BASE = Date.now() - 3 * 60 * MINUTE;
const at = (minutes: number) => new Date(BASE + minutes * MINUTE);
const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const hex64 = () =>
	`0x${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
const sha = (n: string) => `sha256:${n.repeat(64).slice(0, 64)}`;

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const DELEGATE = randomUUID();
const STRANGER = randomUUID();
const ACCOUNT_A = randomUUID();
const ACCOUNT_B = randomUUID();
const MARKET_1 = hex64();
const MARKET_2 = hex64();
const ALGO = "poly.market-maker.two-sided";
const OTHER_ALGO = "poly.copy-mirror.position-gap";

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

async function seedDecision(args: {
	market: string;
	session: string;
	minute: number;
	reason: string;
	outcome?: "placed" | "skipped" | "error";
	account?: string;
	owner?: string;
	algorithm?: string;
}): Promise<void> {
	await getSeedDb()
		.insert(polyCopyTradeDecisions)
		.values({
			billingAccountId: args.account ?? ACCOUNT_A,
			createdByUserId: args.owner ?? OWNER_A,
			targetId: randomUUID(),
			fillId: `${args.session}:decision:${randomUUID()}`,
			outcome: args.outcome ?? "skipped",
			reason: args.reason,
			intent: {
				market_id: `prediction-market:polymarket:${args.market}`,
				session_id: args.session,
			},
			decidedAt: at(args.minute),
			mode: "live",
			algorithmId: args.algorithm ?? ALGO,
			algorithmVersionId: sha("a"),
			configHash: sha("b"),
			inputSnapshotId: sha("c"),
			assignmentId: randomUUID(),
			correlationId: randomUUID(),
		});
}

async function read(
	principalId: string,
	input: Record<string, unknown>,
): Promise<
	| { status: "ok"; data: PolyAccountAlgorithmFailuresResponse }
	| { status: string }
> {
	const outcome = await executeAccountRead({
		db: getAppDb(),
		ctx: {
			log,
			reqId: randomUUID(),
			traceId: randomUUID(),
			routeId: "test.algorithm_failures",
			clock: { now: () => new Date().toISOString() },
		},
		operation: polyAccountReadAlgorithmFailuresOperation,
		principalId,
		rawInput: input,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadAlgorithmFailuresOperation.id
			],
		handler: algorithmFailuresAccountReadHandler,
	});
	return outcome.status === "ok"
		? { status: "ok", data: outcome.data }
		: { status: outcome.status };
}

const window = (extra: Record<string, unknown> = {}) => ({
	billing_account_id: ACCOUNT_A,
	algorithm_id: ALGO,
	since: at(0).toISOString(),
	until: at(120).toISOString(),
	...extra,
});

describe("poly algorithm failures (real PostgreSQL)", () => {
	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values(
			[OWNER_A, OWNER_B, DELEGATE, STRANGER].map((id) => ({
				id,
				name: `algorithm-failures-${id}`,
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
		// Market 1, session S1: missing_facts 10 min, quoted 20 min, then a session change.
		await seedDecision({
			market: MARKET_1,
			session: "s1",
			minute: 10,
			reason: "missing_facts",
		});
		await seedDecision({
			market: MARKET_1,
			session: "s1",
			minute: 20,
			reason: "quoted",
			outcome: "placed",
		});
		await seedDecision({
			market: MARKET_1,
			session: "s1",
			minute: 40,
			reason: "pair_too_dear",
		});
		// Session S2 on the same market: its first row does not close S1's last row.
		await seedDecision({
			market: MARKET_1,
			session: "s2",
			minute: 50,
			reason: "missing_facts",
		});
		await seedDecision({
			market: MARKET_1,
			session: "s2",
			minute: 55,
			reason: "pair_too_dear",
		});
		// Market 2: stale_facts left open (no closing row).
		await seedDecision({
			market: MARKET_2,
			session: "s3",
			minute: 30,
			reason: "stale_facts",
		});
		// Not read: outside the window, another algorithm, another account.
		await seedDecision({
			market: MARKET_2,
			session: "s3",
			minute: 130,
			reason: "missing_facts",
		});
		await seedDecision({
			market: MARKET_1,
			session: "s1",
			minute: 15,
			reason: "missing_facts",
			algorithm: OTHER_ALGO,
		});
		await seedDecision({
			market: MARKET_1,
			session: "s9",
			minute: 15,
			reason: "missing_facts",
			account: ACCOUNT_B,
			owner: OWNER_B,
		});
		await getSeedDb().execute(sql`ANALYZE poly_copy_trade_decisions`);
	});

	afterAll(async () => {
		const seed = getSeedDb();
		const accounts = [ACCOUNT_A, ACCOUNT_B];
		await deleteAccountGrants(seed, accounts);
		await seed
			.delete(polyCopyTradeDecisions)
			.where(inArray(polyCopyTradeDecisions.billingAccountId, accounts));
		await seed
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, accounts));
		await seed
			.delete(users)
			.where(inArray(users.id, [OWNER_A, OWNER_B, DELEGATE, STRANGER]));
	});

	it("classes reasons, ranks failures first and counts closed time only", async () => {
		const result = await read(DELEGATE, window());
		expect(result.status).toBe("ok");
		if (result.status !== "ok") return;
		const data = result.data;
		expect(data.complete).toBe(true);
		expect(data.scanned_rows).toBe(6);
		expect(data.omitted_reasons).toBe(0);

		const byReason = Object.fromEntries(data.reasons.map((r) => [r.reason, r]));
		// missing_facts: S1 10→20 closed (600 s); S2 50→55 closed (300 s).
		expect(byReason.missing_facts).toMatchObject({
			class: "failure",
			decisions: 2,
			markets: 1,
			seconds_in_state: 900,
			open_markets: 0,
		});
		// stale_facts: one open row, no closed time.
		expect(byReason.stale_facts).toMatchObject({
			class: "failure",
			decisions: 1,
			seconds_in_state: 0,
			open_markets: 1,
			sample_condition_ids: [MARKET_2],
		});
		// pair_too_dear: both rows are the last of their session.
		expect(byReason.pair_too_dear).toMatchObject({
			class: "expected_hold",
			decisions: 2,
			seconds_in_state: 0,
			open_markets: 1,
		});
		// quoted: S1 20→40 closed (1200 s).
		expect(byReason.quoted).toMatchObject({
			class: "acting",
			seconds_in_state: 1200,
		});
		expect(data.reasons.map((r) => r.reason)).toEqual([
			"missing_facts",
			"stale_facts",
			"pair_too_dear",
			"quoted",
		]);
		expect(data.totals.map((t) => t.class)).toEqual([
			"failure",
			"expected_hold",
			"acting",
		]);
	});

	it("denies a stranger", async () => {
		const denied = await read(STRANGER, window());
		expect(denied.status).not.toBe("ok");
	});

	it("plans the statement through an index with seqscan off after ANALYZE", async () => {
		const compiled = new PgDialect().sqlToQuery(
			algorithmFailuresSelect({
				accountId: ACCOUNT_A,
				algorithmId: ALGO,
				since: at(0),
				until: at(120),
				scanCap: 20_000,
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
		expect(plan).toContain("poly_copy_trade_decisions");
	});
});
