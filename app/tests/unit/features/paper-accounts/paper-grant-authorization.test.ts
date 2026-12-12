// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/paper-accounts/paper-grant-authorization.test`
 * Purpose: Prove the paper venue runs a REAL authorization sequence. The build
 *   this replaces skipped `authorizeIntent` entirely and logged
 *   `authorize_bypassed: true`, so no grant cap was ever exercised on a paper
 *   deployment — the algorithm ran against caps that could not deny it.
 * Scope: Unit — the two pure evaluators. The DB wrapper around them is proven in
 *   `tests/component/db/execution-venue.int.test.ts`.
 * Invariants:
 *   - SAME_DECISION_SEQUENCE as the live adapter: approvals → grant → expiry →
 *     scope → per-order → daily → hourly
 *   - FAIL_CLOSED: every missing precondition denies
 * Side-effects: none
 * Links: src/features/paper-accounts/server/paper-venue.ts
 * @internal
 */

import { DatabaseSync } from "node:sqlite";
import type { OrderIntentSummary } from "@cogni/poly-wallet";
import { getContractConfig } from "@polymarket/clob-client-v2";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { maxUint256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import { PrivyPolyTraderWalletAdapter } from "@/adapters/server/wallet/privy-poly-trader-wallet.adapter";

import {
	evaluatePaperCapWindows,
	evaluatePaperGrantPreconditions,
	type PaperGrantFacts,
} from "@/features/paper-accounts";

const NOW = new Date("2026-10-07T12:00:00.000Z");
const READY_AT = new Date("2026-10-01T00:00:00.000Z");

const buy: OrderIntentSummary = {
	side: "BUY",
	usdcAmount: 5,
	marketConditionId: "0xcondition",
};

function grant(overrides: Partial<PaperGrantFacts> = {}): PaperGrantFacts {
	return {
		id: "grant-1",
		scopes: ["poly:trade:buy", "poly:trade:sell"],
		perOrderUsdcCap: 10,
		dailyUsdcCap: 50,
		hourlyFillsCap: 10,
		expiresAt: null,
		...overrides,
	};
}

describe("paper grant preconditions", () => {
	it("authorizes an intent inside its grant", () => {
		expect(
			evaluatePaperGrantPreconditions({
				intent: buy,
				tradingApprovalsReadyAt: READY_AT,
				grant: grant(),
				now: NOW,
			}),
		).toEqual({ ok: true, grantId: "grant-1" });
	});

	it("denies when the approvals stamp is missing", () => {
		expect(
			evaluatePaperGrantPreconditions({
				intent: buy,
				tradingApprovalsReadyAt: null,
				grant: grant(),
				now: NOW,
			}),
		).toEqual({ ok: false, reason: "trading_not_ready" });
	});

	it("denies when the account has no active grant", () => {
		expect(
			evaluatePaperGrantPreconditions({
				intent: buy,
				tradingApprovalsReadyAt: READY_AT,
				grant: null,
				now: NOW,
			}),
		).toEqual({ ok: false, reason: "no_active_grant" });
	});

	it("denies an expired grant", () => {
		expect(
			evaluatePaperGrantPreconditions({
				intent: buy,
				tradingApprovalsReadyAt: READY_AT,
				grant: grant({ expiresAt: new Date(NOW.getTime() - 1) }),
				now: NOW,
			}),
		).toEqual({ ok: false, reason: "grant_expired" });
	});

	it("denies a side the grant does not scope", () => {
		expect(
			evaluatePaperGrantPreconditions({
				intent: { ...buy, side: "SELL" },
				tradingApprovalsReadyAt: READY_AT,
				grant: grant({ scopes: ["poly:trade:buy"] }),
				now: NOW,
			}),
		).toEqual({ ok: false, reason: "scope_missing" });
	});

	it("enforces the per-order cap — the cap paper never used to feel", () => {
		expect(
			evaluatePaperGrantPreconditions({
				intent: { ...buy, usdcAmount: 10.01 },
				tradingApprovalsReadyAt: READY_AT,
				grant: grant({ perOrderUsdcCap: 10 }),
				now: NOW,
			}),
		).toEqual({ ok: false, reason: "cap_exceeded_per_order" });
	});
});

describe("paper cap windows", () => {
	it("counts in-flight spend against the daily cap", () => {
		expect(
			evaluatePaperCapWindows({
				intent: buy,
				grant: grant({ dailyUsdcCap: 50 }),
				spent24hUsdc: 45.01,
				fillsLastHour: 0,
			}),
		).toEqual({ ok: false, reason: "cap_exceeded_daily" });
	});

	it("allows an intent that exactly reaches the daily cap", () => {
		expect(
			evaluatePaperCapWindows({
				intent: buy,
				grant: grant({ dailyUsdcCap: 50 }),
				spent24hUsdc: 45,
				fillsLastHour: 0,
			}),
		).toEqual({ ok: true, grantId: "grant-1" });
	});

	it("enforces the hourly fill-count cap", () => {
		expect(
			evaluatePaperCapWindows({
				intent: buy,
				grant: grant({ hourlyFillsCap: 3 }),
				spent24hUsdc: 0,
				fillsLastHour: 3,
			}),
		).toEqual({ ok: false, reason: "cap_exceeded_hourly_fills" });
	});
});

// Live grant regression seam: evaluate the adapter's actual SELECT expressions
// over inline fixture rows. No tables, writes, wallet methods or network calls.
type GrantLedgerFixture = {
	status: string;
	order_id?: string | null;
	shares?: number;
	mode?: string;
	billing_account_id?: string;
	created_at?: string;
	observed_at?: string;
	attributes?: Record<string, unknown>;
};
async function liveGrantDecision(
	rows: GrantLedgerFixture[],
	daily = 9,
	hourly = 100,
) {
	const memory = new DatabaseSync(":memory:");
	memory.function("greatest", { varargs: true }, (...values) =>
		Math.max(...values.map(Number)),
	);
	memory.function("regexp", (pattern, value) =>
		value === null
			? null
			: Number(new RegExp(String(pattern)).test(String(value))),
	);
	const config = getContractConfig(137);
	const funder = "0x8ca45685c5827f7ACFdd890214180C4EA9d0Bf58";
	const fixture = rows.map((row) => ({
		billing_account_id: "tenant",
		mode: "live",
		created_at: "2026-10-07T11:30:00.000Z",
		observed_at: "2020-01-01T00:00:00.000Z",
		order_id: null,
		shares: 0,
		...row,
		attributes: JSON.stringify({ size_usdc: 5, ...row.attributes }),
	}));
	const serviceDb = {
		select(fields?: Record<string, SQL>) {
			let table: unknown;
			let predicate: SQL = sql`true`;
			const chain = {
				from(value: unknown) {
					table = value;
					return chain;
				},
				where(value: SQL) {
					predicate = value;
					return chain;
				},
				limit() {
					return chain;
				},
				orderBy() {
					return chain;
				},
				// biome-ignore lint/suspicious/noThenProperty: read-only Drizzle query mock
				then(
					resolve: (value: unknown) => unknown,
					reject: (error: unknown) => unknown,
				) {
					return Promise.resolve()
						.then(() => {
							if (!fields)
								return [
									{
										id: "grant",
										billingAccountId: "tenant",
										scopes: ["poly:trade:buy"],
										perOrderUsdcCap: 10,
										dailyUsdcCap: daily,
										hourlyFillsCap: hourly,
										expiresAt: null,
									},
								];
							if ("id" in fields)
								return [
									{
										id: "connection",
										billingAccountId: "tenant",
										funderAddress: funder,
										tradingApprovalsReadyAt: READY_AT,
										allowanceState: {
											kind: "polymarket_pusd_buy_allowances_v1",
											chainId: 137,
											funderAddress: funder,
											tokenAddress: config.collateral,
											spenders: [
												config.exchangeV2,
												config.negRiskExchangeV2,
												config.negRiskAdapter,
											].map((address) => ({
												address,
												allowanceAtomic: maxUint256.toString(),
											})),
										},
									},
								];
							const key = Object.keys(fields)[0];
							if (!key) throw new Error("missing aggregate projection");
							const query = new PgDialect().sqlToQuery(
								sql`SELECT ${fields[key]} AS result FROM ${table as SQL} WHERE ${predicate}`,
							);
							const columns = [
								"billing_account_id",
								"mode",
								"created_at",
								"observed_at",
								"status",
								"order_id",
								"client_order_id",
								"shares",
								"attributes",
							];
							// Only dialect syntax is translated; the production CASE/predicates run unchanged.
							const translated = query.sql
								.replace(
									/now\(\) - interval '24 hours'/g,
									"'2026-10-06T12:00:00.000Z'",
								)
								.replace(
									/now\(\) - interval '1 hour'/g,
									"'2026-10-07T11:00:00.000Z'",
								)
								.replace(/::numeric/g, " + 0")
								.replace(/ ~ /g, " REGEXP ")
								.replace(/\$\d+/g, "?");
							const cte = `WITH poly_copy_trade_fills AS (SELECT ${columns.map((c) => `json_extract(value, '$.${c}') AS ${c}`).join(", ")} FROM json_each(?)) `;
							const result = memory
								.prepare(cte + translated)
								.get(
									JSON.stringify(fixture),
									...(query.params as (string | number | null)[]),
								);
							return [{ [key]: result?.result ?? 0 }];
						})
						.then(resolve, reject);
				},
			};
			return chain;
		},
	};
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	};
	const adapter = new PrivyPolyTraderWalletAdapter({
		privyClient: {} as never,
		privySigningKey: "unused",
		serviceDb: serviceDb as never,
		encryptionKey: Buffer.alloc(32),
		encryptionKeyId: "unused",
		clobCredsFactory: async () => {
			throw new Error("wallet calls forbidden");
		},
		logger: { ...logger, child: () => logger } as never,
	});
	vi.spyOn(adapter, "resolve").mockResolvedValue({
		connectionId: "connection",
		funderAddress: funder,
	} as never);
	try {
		return await adapter.authorizeIntent("tenant", buy);
	} finally {
		memory.close();
	}
}
const refusal = {
	source: "pre_dispatch_retirement",
	observed_at: NOW.toISOString(),
	reason: "dispatch_deadline_exceeded",
};
const finalCancel = {
	source: "venue_get_order",
	order_id: "order",
	status: "canceled",
	observed_at: NOW.toISOString(),
	fill_evidence: "explicit_zero_size_matched",
	filled_size_usdc: 0,
};
describe("live grant commitments", () => {
	it.each([
		["error", 9, 100, "cap_exceeded_daily"],
		["canceled", 9, 100, "cap_exceeded_daily"],
		["error", 100, 1, "cap_exceeded_hourly_fills"],
		["canceled", 100, 1, "cap_exceeded_hourly_fills"],
	] as const)(
		"retains unknown %s with daily=%s hourly=%s",
		async (status, daily, hourly, reason) => {
			expect(
				await liveGrantDecision([{ status }], daily, hourly),
			).toMatchObject({ ok: false, reason });
		},
	);
	it.each([
		"executor_authorize_denied",
		"pre_dispatch_retirement",
		"venue_explicit_rejection",
	])("releases affirmative no-order proof %s", async (source) => {
		expect(
			await liveGrantDecision(
				[
					{
						status: "error",
						attributes: { non_execution_proof: { ...refusal, source } },
					},
				],
				5,
				1,
			),
		).toMatchObject({ ok: true });
	});
	it.each([
		{ non_execution_proof: { ...refusal, source: "timeout" } },
		{ non_execution_proof: { ...refusal, observed_at: "" } },
		{ non_execution_proof: { ...refusal, reason: "" } },
		{ non_execution_proof: refusal, filled_size_usdc: 2 },
	])(
		"retains invalid or contradictory refusal proof %j",
		async (attributes) => {
			expect(
				await liveGrantDecision([{ status: "error", attributes }]),
			).toMatchObject({ ok: false, reason: "cap_exceeded_daily" });
		},
	);
	it("retains an identified order despite a refusal label", async () => {
		expect(
			await liveGrantDecision([
				{
					status: "error",
					order_id: "order",
					attributes: { non_execution_proof: refusal },
				},
			]),
		).toMatchObject({ ok: false, reason: "cap_exceeded_daily" });
	});
	it("releases only an exact authenticated zero-fill cancellation", async () => {
		expect(
			await liveGrantDecision(
				[
					{
						status: "canceled",
						order_id: "order",
						attributes: { final_order_observation: finalCancel },
					},
				],
				5,
				1,
			),
		).toMatchObject({ ok: true });
		for (const patch of [
			{ order_id: "other" },
			{ source: "cancel_ack" },
			{ fill_evidence: "unknown" },
			{ observed_at: "" },
		]) {
			expect(
				await liveGrantDecision([
					{
						status: "canceled",
						order_id: "order",
						attributes: {
							final_order_observation: { ...finalCancel, ...patch },
						},
					},
				]),
			).toMatchObject({ ok: false, reason: "cap_exceeded_daily" });
		}
	});
	it("counts final partial cancellation once at actual decimal USDC spend", async () => {
		const row = {
			status: "canceled",
			order_id: "order",
			shares: 4.5,
			attributes: {
				filled_size_usdc: 2.25,
				final_order_observation: {
					...finalCancel,
					fill_evidence: "clob_associated_trades",
					filled_size_usdc: 2.25,
				},
			},
		};
		expect(await liveGrantDecision([row], 7.25)).toMatchObject({ ok: true });
		expect(await liveGrantDecision([row], 7.24)).toMatchObject({
			ok: false,
			reason: "cap_exceeded_daily",
		});
		expect(await liveGrantDecision([row], 100, 1)).toMatchObject({
			ok: false,
			reason: "cap_exceeded_hourly_fills",
		});
	});
	it("keeps actual final fill spend after redemption and counts one submitted intent", async () => {
		const row = {
			status: "filled",
			order_id: "order",
			shares: 4.5,
			attributes: {
				filled_size_usdc: 2.25,
				realized_fill_source: "clob_associated_trades",
				closed_at: NOW.toISOString(),
			},
		};
		expect(await liveGrantDecision([row], 7.25)).toMatchObject({ ok: true });
		expect(await liveGrantDecision([row], 7.24)).toMatchObject({
			ok: false,
			reason: "cap_exceeded_daily",
		});
		expect(await liveGrantDecision([row], 100, 1)).toMatchObject({
			ok: false,
			reason: "cap_exceeded_hourly_fills",
		});
		expect(
			await liveGrantDecision(
				[{ ...row, attributes: { filled_size_usdc: 2.25 } }],
				9,
			),
		).toMatchObject({ ok: false, reason: "cap_exceeded_daily" });
	});
	it.each([
		{ filled_size_usdc: 2, final_order_observation: finalCancel },
		{
			final_order_observation: {
				...finalCancel,
				fill_evidence: "paper_order_receipt",
			},
		},
		{
			final_order_observation: {
				...finalCancel,
				fill_evidence: "clob_associated_trades",
			},
		},
	])(
		"retains cancellation with contradictory final accounting %j",
		async (attributes) => {
			expect(
				await liveGrantDecision([
					{ status: "canceled", order_id: "order", shares: 4, attributes },
				]),
			).toMatchObject({ ok: false, reason: "cap_exceeded_daily" });
		},
	);
	it("never sums the pending intent and its cumulative partial fill", async () => {
		expect(
			await liveGrantDecision(
				[{ status: "partial", shares: 4, attributes: { filled_size_usdc: 2 } }],
				10,
			),
		).toMatchObject({ ok: true });
		expect(
			await liveGrantDecision(
				[{ status: "partial", shares: 4, attributes: { filled_size_usdc: 2 } }],
				9.99,
			),
		).toMatchObject({ ok: false, reason: "cap_exceeded_daily" });
	});
	it("uses created-at windows and isolates live tenant commitments", async () => {
		expect(
			await liveGrantDecision([{ status: "error", observed_at: "2020-01-01" }]),
		).toMatchObject({ ok: false, reason: "cap_exceeded_daily" });
		expect(
			await liveGrantDecision(
				[
					{
						status: "error",
						created_at: "2026-10-06T11:59:59.000Z",
						observed_at: NOW.toISOString(),
					},
					{ status: "error", mode: "paper" },
					{ status: "error", billing_account_id: "other" },
				],
				5,
				1,
			),
		).toMatchObject({ ok: true });
		expect(
			await liveGrantDecision(
				[{ status: "error", created_at: "2026-10-07T10:59:59.000Z" }],
				100,
				1,
			),
		).toMatchObject({ ok: true });
	});
});
