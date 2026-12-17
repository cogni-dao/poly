// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/maker-risk-exposure-handler`
 * Purpose: Read bounded maker ledger exposure in both risk windows.
 * Scope: Authorized account and one condition on the executor's transaction.
 * Invariants: Use the configured control, one snapshot, a statement timeout and no truncated result.
 * Side-effects: PostgreSQL reads.
 * Links: https://poly.cognidao.org/work/items/task.1791071122
 * @public
 */
import {
	MarketMakerControlPolicySchema,
	type PolyAccountMakerRiskExposureQuery,
	type PolyAccountMakerRiskExposureResponse,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import { computeMakerNightStartMs } from "@/features/algorithms/market-maker";
import { readMakerConditionExposure } from "@/features/trading";
import {
	type AccountReadHandler,
	AccountReadUnavailableError,
} from "./execute-account-read";

function isStatementTimeout(error: unknown): boolean {
	let current: unknown = error;
	for (
		let i = 0;
		i < 5 && typeof current === "object" && current !== null;
		i++
	) {
		if ("code" in current && current.code === "57014") return true;
		current = "cause" in current ? current.cause : undefined;
	}
	return false;
}

export const makerRiskExposureAccountReadHandler =
	(
		environment: string | undefined,
	): AccountReadHandler<
		PolyAccountMakerRiskExposureQuery,
		PolyAccountMakerRiskExposureResponse
	> =>
	async (tx, input, accountId) => {
		if (!environment) throw new AccountReadUnavailableError();
		try {
			await tx.execute(sql`SET LOCAL statement_timeout = '1500ms'`);
			const now = new Date();
			const controls = await tx.execute(
				sql`select risk_start, revision, config from poly_algorithm_controls where billing_account_id = ${accountId} and environment = ${environment} and algorithm_id = 'poly.market-maker.two-sided' limit 1`,
			);
			const control = (
				controls as unknown as Array<{
					risk_start: Date | string | null;
					revision: number;
					config: unknown;
				}>
			)[0];
			if (
				!control?.risk_start ||
				!MarketMakerControlPolicySchema.safeParse(control.config).success
			)
				throw new AccountReadUnavailableError();
			const start = new Date(control.risk_start);
			if (!Number.isFinite(start.getTime()))
				throw new AccountReadUnavailableError();
			const nightStart = new Date(
				Math.max(start.getTime(), computeMakerNightStartMs(now.getTime())),
			);
			const total = await readMakerConditionExposure(tx, {
				billingAccountId: accountId,
				conditionId: input.condition_id,
				since: start,
			});
			const night = await readMakerConditionExposure(tx, {
				billingAccountId: accountId,
				conditionId: input.condition_id,
				since: nightStart,
			});
			if (total.length > 16 || night.length > 16)
				throw new AccountReadUnavailableError();
			return {
				as_of: now.toISOString(),
				risk_start: start.toISOString(),
				night_start: nightStart.toISOString(),
				control_revision: control.revision,
				total,
				night,
			};
		} catch (error) {
			if (isStatementTimeout(error)) throw new AccountReadUnavailableError();
			throw error;
		}
	};
