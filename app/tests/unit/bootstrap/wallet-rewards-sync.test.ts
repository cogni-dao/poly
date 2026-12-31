// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for shared `REWARD` Activity V2 fetcher, `payout_key`, DB adapter SQL
 * contracts, and `wallet-rewards-sync.job` (task.1791071340). No network or live DB.
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { PolymarketActivityV2 } from "@cogni/poly-market-provider/adapters/polymarket";
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
	listLiveRewardSyncTargets,
	persistRewardSyncBatch,
	readAttributedRewardsIncome,
} from "@/adapters/server/db/wallet-rewards-payouts";
import {
	buildRewardPayoutKey,
	fetchRewardActivityPages,
	toUsdcAtomic,
} from "@/bootstrap/capabilities/wallet-rewards-activity";
import {
	latestDailyRewardsCheckMs,
	syncWalletRewardsOnce,
} from "@/bootstrap/jobs/wallet-rewards-sync.job";

const WALLET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const TX = "0x75a30f6b4411da8b09aeda66952d01e2c76eccb102237a5d630e4d51f3118576";
const COND =
	"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const json = (body: unknown) =>
	new Response(JSON.stringify(body), { status: 200 });

function makeLogger(): LoggerPort {
	const log = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: () => log,
	};
	return log as unknown as LoggerPort;
}

function row(over: Partial<PolymarketActivityV2> = {}): PolymarketActivityV2 {
	return {
		proxy_wallet: WALLET,
		timestamp: 1_798_243_207,
		condition_id: COND,
		type: "REWARD",
		size: 12.345678,
		usdc_size: 12.345678,
		transaction_hash: TX,
		price: 0,
		token_id: "",
		side: "",
		...over,
	};
}

function stubSql(handler: (query: string, params: unknown[]) => unknown): Sql {
	const unsafe = vi.fn(async (query: string, params: unknown[] = []) =>
		handler(query, params),
	);
	const tx = { unsafe };
	return {
		unsafe,
		begin: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
	} as unknown as Sql;
}

describe("wallet-rewards-activity key & atomic helpers", () => {
	it("prioritizes log_index (preserving 0), then trimmed non-blank id, then fallback", () => {
		const li0 = buildRewardPayoutKey(
			row({
				log_index: 0,
				id: "ext-99",
				proxy_wallet: WALLET.toUpperCase().replace("0X", "0x"),
			}),
		);
		expect(li0).toEqual({
			payoutKey: `v1:li:${WALLET}:${TX}:0`,
			isFallbackKey: false,
			logIndex: 0,
			externalId: "ext-99",
		});

		const byId = buildRewardPayoutKey(row({ id: "  abc-42  " }));
		expect(byId).toEqual({
			payoutKey: `v1:id:${WALLET}:${TX}:abc-42`,
			isFallbackKey: false,
			logIndex: null,
			externalId: "abc-42",
		});

		const blankId = buildRewardPayoutKey(row({ id: "   " }));
		expect(blankId).toEqual({
			payoutKey: `v1:fb:${WALLET}:${TX}:${COND}:1798243207:12345678`,
			isFallbackKey: true,
			logIndex: null,
			externalId: null,
		});
	});

	it("converts USDC sizes to non-negative bigint atomic units and rejects invalid input", () => {
		expect(toUsdcAtomic(0)).toBe(0n);
		expect(toUsdcAtomic(234.9016)).toBe(234_901_600n);
		expect(() => toUsdcAtomic(-0.01)).toThrow(/invalid_usdc_size/);
		expect(() => toUsdcAtomic(Number.NaN)).toThrow(/invalid_usdc_size/);
	});

	it("returns exact empty complete page and rejects fallback-key collisions when enabled", async () => {
		const empty = await fetchRewardActivityPages({
			wallet: WALLET,
			queryStartSec: 1_798_200_000,
			queryEndSec: 1_798_300_000,
			maxSourceCalls: 4,
			maxRows: 100,
			perCallTimeoutMs: 5_000,
			fetch: vi.fn(async () =>
				json({
					data: [],
					pagination: {
						limit: 500,
						offset: 0,
						has_more: false,
						next_cursor: null,
					},
				}),
			) as unknown as typeof fetch,
		});
		expect(empty).toEqual({ complete: true, rows: [], scanned: 0, pages: 1 });

		const collision = await fetchRewardActivityPages({
			wallet: WALLET,
			queryStartSec: 1_798_200_000,
			queryEndSec: 1_798_300_000,
			maxSourceCalls: 4,
			maxRows: 100,
			perCallTimeoutMs: 5_000,
			failOnFallbackCollision: true,
			fetch: vi.fn(async () =>
				json({
					data: [row(), row()],
					pagination: {
						limit: 500,
						offset: 0,
						has_more: false,
						next_cursor: null,
					},
				}),
			) as unknown as typeof fetch,
		});
		expect(collision).toMatchObject({
			complete: false,
			reason: "fallback_key_collision",
			scanned: 2,
		});
	});
});

describe("wallet-rewards-sync.job", () => {
	it("computes the latest 00:05Z daily check boundary", () => {
		expect(
			new Date(
				latestDailyRewardsCheckMs(Date.parse("2026-12-27T00:04:59Z")),
			).toISOString(),
		).toBe("2026-12-26T00:05:00.000Z");
		expect(
			new Date(
				latestDailyRewardsCheckMs(Date.parse("2026-12-27T00:05:00Z")),
			).toISOString(),
		).toBe("2026-12-27T00:05:00.000Z");
	});

	it("skips fresh wallets, bounds initial backfill, and records truncated/failed runs without advancing", async () => {
		const now = Date.parse("2026-12-27T09:00:00Z");
		const fresh = { billingAccountId: "acct-fresh", walletAddress: WALLET };
		const trunc = {
			billingAccountId: "acct-trunc",
			walletAddress: "0x1111111111111111111111111111111111111111",
		};
		const ok = {
			billingAccountId: "acct-ok",
			walletAddress: "0x2222222222222222222222222222222222222222",
		};
		const fail = {
			billingAccountId: "acct-fail",
			walletAddress: "0x3333333333333333333333333333333333333333",
		};

		const persisted: Array<{
			billingAccountId: string;
			status: string;
			lastCursor: string | null;
			payouts: number;
		}> = [];
		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			const u = new URL(String(input));
			const user = u.searchParams.get("user");
			if (user === trunc.walletAddress) {
				return json({
					data: [
						row({
							proxy_wallet: trunc.walletAddress,
							log_index: 1,
							timestamp: Math.floor(now / 1000) - 60,
						}),
					],
					pagination: {
						limit: 500,
						offset: 0,
						has_more: true,
						next_cursor: "cur-2",
					},
				});
			}
			if (user === ok.walletAddress) {
				return json({
					data: [
						row({
							proxy_wallet: ok.walletAddress,
							log_index: 0,
							timestamp: Math.floor(now / 1000) - 60,
						}),
						row({
							proxy_wallet: ok.walletAddress,
							log_index: 1,
							timestamp: Math.floor(now / 1000) - 60,
						}),
					],
					pagination: {
						limit: 500,
						offset: 0,
						has_more: false,
						next_cursor: null,
					},
				});
			}
			return new Response("boom", { status: 503 });
		});

		const summary = await syncWalletRewardsOnce({
			listTargets: async () => [fresh, trunc, ok, fail],
			readState: async (t) =>
				t.billingAccountId === "acct-fresh"
					? {
							...t,
							syncedFrom: new Date(now - 90 * 86_400_000),
							syncedThrough: new Date("2026-12-27T01:00:00Z"),
							lastCursor: null,
							lastRunStatus: "complete",
							lastCompleteAt: new Date("2026-12-27T01:00:00Z"),
							sourceComplete: true,
							rowsScanned: 0,
							updatedAt: new Date("2026-12-27T01:00:00Z"),
						}
					: null,
			persistBatch: async (p) => {
				persisted.push({
					billingAccountId: p.billingAccountId,
					status: p.status,
					lastCursor: p.lastCursor,
					payouts: p.payouts.length,
				});
				return { insertedCount: p.payouts.length };
			},
			logger: makeLogger(),
			fetch: fetchFn as unknown as typeof fetch,
			now: () => now,
			maxSourceCalls: 1,
		});

		expect(summary).toEqual({
			targets: 4,
			synced: 1,
			skippedFresh: 1,
			truncated: 1,
			failed: 1,
			insertedPayouts: 2,
		});
		expect(persisted).toEqual([
			{
				billingAccountId: "acct-trunc",
				status: "truncated",
				lastCursor: "cur-2",
				payouts: 0,
			},
			{
				billingAccountId: "acct-ok",
				status: "complete",
				lastCursor: null,
				payouts: 2,
			},
			{
				billingAccountId: "acct-fail",
				status: "failed",
				lastCursor: null,
				payouts: 0,
			},
		]);
	});
});

describe("wallet-rewards-payouts SQL invariants", () => {
	it("filters sync targets strictly by kind = 'privy_live' and 7d revoked_at tail", async () => {
		const queries: string[] = [];
		const sql = stubSql((q) => {
			queries.push(q);
			return [{ billing_account_id: "acct-1", wallet_address: WALLET }];
		});
		const targets = await listLiveRewardSyncTargets(sql);
		expect(targets).toEqual([
			{ billingAccountId: "acct-1", walletAddress: WALLET },
		]);
		const selectSql = queries.join("\n");
		expect(selectSql).toContain("kind = 'privy_live'");
		expect(selectSql).toContain("revoked_at IS NULL OR revoked_at >= now()");
		expect(selectSql).not.toContain("privy_wallet_id IS NOT NULL");
	});

	it("keeps watermarks unchanged on truncated/failed persists and scopes guard reads to mode = 'live'", async () => {
		const queries: string[] = [];
		const sql = stubSql((q) => {
			queries.push(q);
			if (q.includes("has_sync_row")) {
				return [{ has_sync_row: false, total_atomic: "0", night_atomic: "0" }];
			}
			return [];
		});

		await persistRewardSyncBatch(sql, {
			billingAccountId: "acct-1",
			walletAddress: WALLET,
			windowStart: new Date("2026-12-26T00:00:00Z"),
			windowEnd: new Date("2026-12-27T00:00:00Z"),
			status: "truncated",
			rowsScanned: 100,
			lastCursor: "next-1",
			payouts: [],
		});
		const failSql = queries.at(-1) ?? "";
		expect(failSql).not.toContain("synced_through = EXCLUDED");
		expect(failSql).toContain("source_complete = false");

		const beginBefore = vi.mocked(sql.begin).mock.calls.length;
		const noSync = await readAttributedRewardsIncome(sql, {
			billingAccountId: "acct-paper",
			walletAddress: WALLET,
			algorithmId: "poly.rewards-maker",
			since: new Date("2026-12-26T00:00:00Z"),
			nightSince: new Date("2026-12-26T12:00:00Z"),
		});
		expect(noSync).toEqual({ hasSyncRow: false, totalUsd: 0, nightUsd: 0 });
		expect(vi.mocked(sql.begin).mock.calls.length).toBe(beginBefore);
		expect(queries.at(-1)).toContain("mode = 'live'");
	});
});
