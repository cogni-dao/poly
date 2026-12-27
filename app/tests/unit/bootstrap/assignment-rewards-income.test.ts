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
			sql,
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
					sql: {} as Sql,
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
			sql: {} as Sql,
			billingAccountId: "acct-a",
			walletAddress: WALLET,
			logger: { warn: warnA },
			readAttributed: failing,
			now: () => clockMs,
		});
		const depsB = createAssignmentRewardsIncomeDeps({
			sql: {} as Sql,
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
});
