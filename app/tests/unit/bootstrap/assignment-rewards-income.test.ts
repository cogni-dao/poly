// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `createAssignmentRewardsIncomeDeps` (task.1791071369):
 * verifies shared `readAttributedRewardsIncome` guard wiring across
 * converged `poly.market-maker.two-sided` (`isRewardsUniverse = true`),
 * `ABSENT_IS_OLD` omission for sports lanes (`isRewardsUniverse = false`),
 * conservative `0` credit on read error, and per-closure 10-minute warning throttle.
 */

import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
	createAssignmentRewardsIncomeDeps,
	REWARDS_INCOME_CACHE_TTL_MS,
	REWARDS_INCOME_WARN_INTERVAL_MS,
} from "@/bootstrap/assignment-rewards-income";
import { createAssignmentRiskReader } from "@/features/assignment-guards";

const WALLET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const COND =
	"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NOW = Date.parse("2026-12-27T10:00:00Z");
const LIMITS = {
	nightLossStopUsd: 30,
	lossBudgetUsd: 100,
	maxOpenCostUsd: 100,
	startMs: NOW - 86_400_000,
};

function makeBaseReaderDeps() {
	const exposureRow = {
		market_id: `prediction-market:polymarket:${COND}`,
		executed_usdc: 40,
		executed_shares: 20,
		order_count: 1,
		token_id: "12345",
	};
	return {
		limits: LIMITS,
		algorithmId: "poly.market-maker.two-sided",
		now: () => NOW,
		exposureWindows: vi.fn(async () => ({
			total: [exposureRow],
			night: [exposureRow],
		})),
		readMarks: vi.fn(async () => [
			{
				conditionId: COND,
				closed: false,
				tokens: [{ tokenId: "12345" }],
				outcomePrices: [0.5],
			},
		]),
	};
}

describe("createAssignmentRewardsIncomeDeps (task.1791071369)", () => {
	it("wires walletAddress, readRewardsIncome, and onRewardsIncomeError when isRewardsUniverse is true", async () => {
		const isRewardsUniverse = true;
		const sql = {} as Sql;
		const warn = vi.fn();
		const readAttributed = vi.fn(async () => ({
			hasSyncRow: true,
			totalUsd: 12.5,
			nightUsd: 4,
		}));
		const rewardsDeps = createAssignmentRewardsIncomeDeps({
			getSql: () => sql,
			billingAccountId: "acct-live",
			walletAddress: WALLET.toUpperCase().replace("0X", "0x"),
			logger: { warn },
			readAttributed,
		});
		expect(rewardsDeps.walletAddress).toBe(WALLET);
		expect(typeof rewardsDeps.readRewardsIncome).toBe("function");
		expect(typeof rewardsDeps.onRewardsIncomeError).toBe("function");

		const read = createAssignmentRiskReader({
			...makeBaseReaderDeps(),
			...(isRewardsUniverse ? rewardsDeps : {}),
		});
		const reading = await read();
		expect(readAttributed).toHaveBeenCalledWith(
			sql,
			expect.objectContaining({
				billingAccountId: "acct-live",
				walletAddress: WALLET,
				algorithmId: "poly.market-maker.two-sided",
			}),
		);
		expect(reading.totalLossUsd).toBeCloseTo(17.5, 6);
		expect(reading.nightLossUsd).toBeCloseTo(26, 6);
		expect(reading.openCostUsd).toBeCloseTo(40, 6);
		expect(warn).not.toHaveBeenCalled();
	});

	it("omits all three fields when isRewardsUniverse is false (ABSENT_IS_OLD)", async () => {
		const isRewardsUniverse = false;
		const readAttributed = vi.fn(async () => ({
			hasSyncRow: true,
			totalUsd: 25,
			nightUsd: 25,
		}));
		const rewardsDeps = isRewardsUniverse
			? createAssignmentRewardsIncomeDeps({
					getSql: () => ({}) as Sql,
					billingAccountId: "acct-sports",
					walletAddress: WALLET,
					logger: { warn: vi.fn() },
					readAttributed,
				})
			: {};
		expect(rewardsDeps).not.toHaveProperty("walletAddress");
		expect(rewardsDeps).not.toHaveProperty("readRewardsIncome");
		expect(rewardsDeps).not.toHaveProperty("onRewardsIncomeError");

		const read = createAssignmentRiskReader({
			...makeBaseReaderDeps(),
			...rewardsDeps,
		});
		const reading = await read();
		expect(readAttributed).not.toHaveBeenCalled();
		expect(reading.totalLossUsd).toBeCloseTo(30, 6);
		expect(reading.nightLossUsd).toBeCloseTo(30, 6);
		expect(reading.openCostUsd).toBeCloseTo(40, 6);
	});

	it("degrades to 0 on read failure and throttles warnings to 10 min per lane closure", async () => {
		let clockMs = 1_000;
		const warnA = vi.fn();
		const warnB = vi.fn();
		const failing = vi.fn(async () => {
			throw new Error("db_timeout");
		});
		const depsA = createAssignmentRewardsIncomeDeps({
			getSql: () => ({}) as Sql,
			billingAccountId: "acct-a",
			walletAddress: WALLET,
			logger: { warn: warnA },
			readAttributed: failing,
			now: () => clockMs,
		});
		const depsB = createAssignmentRewardsIncomeDeps({
			getSql: () => ({}) as Sql,
			billingAccountId: "acct-b",
			walletAddress: WALLET,
			logger: { warn: warnB },
			readAttributed: failing,
			now: () => clockMs,
		});

		const readA = createAssignmentRiskReader({
			...makeBaseReaderDeps(),
			...depsA,
		});
		const r1 = await readA();
		expect(r1.totalLossUsd).toBeCloseTo(30, 6);
		expect(r1.nightLossUsd).toBeCloseTo(30, 6);
		expect(warnA).toHaveBeenCalledTimes(1);
		expect(warnA).toHaveBeenCalledWith(
			{
				event: "poly.assignment_guard.rewards_income_failed",
				billing_account_id: "acct-a",
				err: "db_timeout",
			},
			"rewards income read failed; conservatively crediting 0",
		);

		// Within 10 min: lane A is suppressed, independent lane B still logs immediately
		clockMs += REWARDS_INCOME_WARN_INTERVAL_MS - 1;
		await readA();
		expect(warnA).toHaveBeenCalledTimes(1);
		depsB.onRewardsIncomeError?.(new Error("lane_b_timeout"));
		expect(warnB).toHaveBeenCalledTimes(1);

		// At 10 min: lane A logs again
		clockMs += 1;
		await readA();
		expect(warnA).toHaveBeenCalledTimes(2);
	});

	it("caches for 5 min, re-evaluates getSql per uncached call, rolls key on UTC midnight night_since, and never caches errors (bug.5382)", async () => {
		let clockMs = Date.parse("2026-12-27T23:58:00Z");
		const sqlV1 = { id: "v1" } as unknown as Sql;
		const sqlV2 = { id: "v2" } as unknown as Sql;
		let activeSql = sqlV1;
		const getSql = vi.fn(() => activeSql);
		const readAttributed = vi
			.fn()
			.mockResolvedValueOnce({ hasSyncRow: true, totalUsd: 10, nightUsd: 4 })
			.mockRejectedValueOnce(new Error("transient_read_error"))
			.mockResolvedValueOnce({ hasSyncRow: true, totalUsd: 15, nightUsd: 2 })
			.mockResolvedValueOnce({ hasSyncRow: true, totalUsd: 20, nightUsd: 5 });

		const deps = createAssignmentRewardsIncomeDeps({
			getSql,
			billingAccountId: "acct-live",
			walletAddress: WALLET,
			logger: { warn: vi.fn() },
			readAttributed,
			now: () => clockMs,
		});
		const since = new Date("2026-12-26T00:00:00Z");
		const nightDay1 = new Date("2026-12-27T00:00:00Z");
		const nightDay2 = new Date("2026-12-28T00:00:00Z");

		// First call misses cache, resolves getSql() -> sqlV1.
		const r1 = await deps.readRewardsIncome?.({
			algorithm_id: "poly.rewards-maker",
			wallet_address: WALLET,
			since,
			night_since: nightDay1,
		});
		expect(r1).toEqual({ totalUsd: 10, nightUsd: 4, complete: true });
		expect(getSql).toHaveBeenCalledTimes(1);
		expect(readAttributed).toHaveBeenNthCalledWith(
			1,
			sqlV1,
			expect.objectContaining({ nightSince: nightDay1 }),
		);

		// Within 5-min TTL: returns cached value without calling getSql() or DB.
		clockMs += REWARDS_INCOME_CACHE_TTL_MS - 1_000;
		const r2 = await deps.readRewardsIncome?.({
			algorithm_id: "poly.rewards-maker",
			wallet_address: WALLET,
			since,
			night_since: nightDay1,
		});
		expect(r2).toEqual({ totalUsd: 10, nightUsd: 4, complete: true });
		expect(getSql).toHaveBeenCalledTimes(1);
		expect(readAttributed).toHaveBeenCalledTimes(1);

		// UTC midnight rollover changes night_since.getTime() -> cache miss immediately.
		// Simulated recycle swaps activeSql -> sqlV2; error is NOT cached.
		activeSql = sqlV2;
		await expect(
			deps.readRewardsIncome?.({
				algorithm_id: "poly.rewards-maker",
				wallet_address: WALLET,
				since,
				night_since: nightDay2,
			}),
		).rejects.toThrow("transient_read_error");
		expect(getSql).toHaveBeenCalledTimes(2);
		expect(readAttributed).toHaveBeenNthCalledWith(
			2,
			sqlV2,
			expect.objectContaining({ nightSince: nightDay2 }),
		);

		// Immediate retry after error must hit DB again (errors are never cached).
		const r3 = await deps.readRewardsIncome?.({
			algorithm_id: "poly.rewards-maker",
			wallet_address: WALLET,
			since,
			night_since: nightDay2,
		});
		expect(r3).toEqual({ totalUsd: 15, nightUsd: 2, complete: true });
		expect(getSql).toHaveBeenCalledTimes(3);
		expect(readAttributed).toHaveBeenCalledTimes(3);

		// After 5-min TTL expires: re-queries with fresh getSql().
		clockMs += REWARDS_INCOME_CACHE_TTL_MS;
		const r4 = await deps.readRewardsIncome?.({
			algorithm_id: "poly.rewards-maker",
			wallet_address: WALLET,
			since,
			night_since: nightDay2,
		});
		expect(r4).toEqual({ totalUsd: 20, nightUsd: 5, complete: true });
		expect(getSql).toHaveBeenCalledTimes(4);
		expect(readAttributed).toHaveBeenCalledTimes(4);
	});
});
