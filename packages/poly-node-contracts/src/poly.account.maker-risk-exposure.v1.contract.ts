// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.maker-risk-exposure.v1.contract`
 * Purpose: Define one condition's maker risk ledger groups in both configured windows.
 * Scope: Pure request, response and operation schemas.
 * Invariants: Callers cannot select the algorithm, environment or windows; groups are bounded.
 * Side-effects: none
 * Links: https://poly.cognidao.org/work/items/task.1791071122
 * @public
 */
import { z } from "zod";

export const PolyAccountMakerRiskExposureQuerySchema = z.strictObject({
	billing_account_id: z.string().uuid(),
	condition_id: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
});
export type PolyAccountMakerRiskExposureQuery = z.infer<
	typeof PolyAccountMakerRiskExposureQuerySchema
>;

const group = z.object({
	market_id: z.string(),
	token_id: z.string().nullable(),
	executed_shares: z.number().positive(),
	executed_usdc: z.number(),
});
export const PolyAccountMakerRiskExposureResponseSchema = z.object({
	as_of: z.string().datetime(),
	risk_start: z.string().datetime(),
	night_start: z.string().datetime(),
	control_revision: z.number().int().positive(),
	total: z.array(group).max(16),
	night: z.array(group).max(16),
});
export type PolyAccountMakerRiskExposureResponse = z.infer<
	typeof PolyAccountMakerRiskExposureResponseSchema
>;
export const polyAccountMakerRiskExposureOperation = {
	id: "poly.account.maker-risk-exposure.v1",
	summary:
		"Maker risk ledger groups for one condition in both configured windows",
	input: PolyAccountMakerRiskExposureQuerySchema,
	output: PolyAccountMakerRiskExposureResponseSchema,
} as const;
