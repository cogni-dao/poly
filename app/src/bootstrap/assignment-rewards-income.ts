// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/assignment-rewards-income`
 * Purpose: Shared guard-wiring helper attaching DB-only attributed Liquidity
 *   Rewards income (`readAttributedRewardsIncome`) to `createAssignmentRiskReader`
 *   for both converged `poly.market-maker.two-sided` (`isRewardsUniverse`) and
 *   `poly.rewards-maker` lanes (task.1791071369, task.1791071340).
 * Scope: Runtime wiring only. Zero planner/selector/guard threshold logic.
 * Invariants:
 *   - PER_LANE_THROTTLE: `lastWarnMs` lives inside each returned closure so one
 *     lane never suppresses another lane's error log.
 *   - NO_ENV_FORK: zero `=== "live"` / `=== "paper"` branches; attribution runs
 *     strictly on `mode = 'live'` SQL inside `readAttributedRewardsIncome`.
 *   - CONSERVATIVE_INCOME_CREDIT: `readRewardsIncome` never calls HTTP upstream
 *     and relies on `reader.ts` to credit `0` on failure or invalid data.
 * Side-effects: lazy dynamic import of `@/adapters/server/db/wallet-rewards-payouts`
 *   and rate-limited warning logs via injected logger.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   work/items/task.1791071369, work/items/task.1791071340
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { Sql } from "postgres";
import type { AttributedRewardsIncomeResult } from "@/adapters/server/db/wallet-rewards-payouts";
import type { AssignmentRiskReaderDeps } from "@/features/assignment-guards";

export const REWARDS_INCOME_WARN_INTERVAL_MS = 10 * 60_000;

export type ReadAttributedRewardsIncomeFn = (
	sql: Sql,
	args: {
		readonly billingAccountId: string;
		readonly walletAddress: string;
		readonly algorithmId: string;
		readonly since: Date;
		readonly nightSince: Date;
	},
) => Promise<AttributedRewardsIncomeResult>;

export interface CreateAssignmentRewardsIncomeDepsInput {
	readonly sql: Sql;
	readonly billingAccountId: string;
	readonly walletAddress: string;
	readonly logger: Pick<LoggerPort, "warn">;
	/** Test seam: defaults to lazy import of `readAttributedRewardsIncome`. */
	readonly readAttributed?: ReadAttributedRewardsIncomeFn;
	/** Test seam: defaults to `Date.now`. */
	readonly now?: () => number;
}

export type AssignmentRewardsIncomeGuardDeps = Pick<
	AssignmentRiskReaderDeps,
	"walletAddress" | "readRewardsIncome" | "onRewardsIncomeError"
>;

export function createAssignmentRewardsIncomeDeps(
	input: CreateAssignmentRewardsIncomeDepsInput,
): AssignmentRewardsIncomeGuardDeps {
	const now = input.now ?? Date.now;
	let lastWarnMs: number | null = null;

	return {
		walletAddress: input.walletAddress.toLowerCase(),
		readRewardsIncome: async ({
			algorithm_id,
			wallet_address,
			since,
			night_since,
		}) => {
			const readFn =
				input.readAttributed ??
				(await import("@/adapters/server/db/wallet-rewards-payouts"))
					.readAttributedRewardsIncome;
			const income = await readFn(input.sql, {
				billingAccountId: input.billingAccountId,
				walletAddress: wallet_address,
				algorithmId: algorithm_id,
				since,
				nightSince: night_since,
			});
			return {
				totalUsd: income.totalUsd,
				nightUsd: income.nightUsd,
				complete: true,
			};
		},
		onRewardsIncomeError: (error) => {
			const nowMs = now();
			if (
				lastWarnMs !== null &&
				nowMs - lastWarnMs < REWARDS_INCOME_WARN_INTERVAL_MS
			) {
				return;
			}
			lastWarnMs = nowMs;
			input.logger.warn(
				{
					event: "poly.assignment_guard.rewards_income_failed",
					billing_account_id: input.billingAccountId,
					err: error instanceof Error ? error.message : String(error),
				},
				"rewards income read failed; conservatively crediting 0",
			);
		},
	};
}
