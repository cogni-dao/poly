// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account-settlement.v1.contract`
 * Purpose: Pure capability descriptors and Zod wire schemas for per-account
 *   on-chain settlement merge controls (task.1791071379). Separate from
 *   algorithm policy (`poly.account-algorithms.v1.contract`) and wallet
 *   custody secrets.
 * Scope: Pure metadata and Zod schemas only. No handler, DB, env, or container.
 * Invariants:
 *   - DEFAULT_OFF: absent control row means `merge_mode: "off"`,
 *     `merge_allow_pm_v2: true`, `merge_min_shares: 5`, `revision: 0`.
 *   - LIVE_ONLY: paper wallets refuse `merge_mode !== "off"` at the handler
 *     with `409 paper_account_unsupported`.
 *   - SAME_AS_OWNER: owner sessions and `poly.account:write` delegates hit the
 *     exact same descriptor, input schema, and handler.
 * Side-effects: none
 * Links: work/items/task.1791071379, https://poly.cognidao.org/knowledge/algorithm-account-lifecycle
 * @public
 */

import { z } from "zod";

export const PolyAccountSettlementMergeModeSchema = z.enum([
	"off",
	"dry_run",
	"live",
]);
export type PolyAccountSettlementMergeMode = z.infer<
	typeof PolyAccountSettlementMergeModeSchema
>;

export const PolyAccountSettlementActorKindSchema = z.enum(["user", "agent"]);
export type PolyAccountSettlementActorKind = z.infer<
	typeof PolyAccountSettlementActorKindSchema
>;

export const PolyAccountSettlementQuerySchema = z.strictObject({
	billing_account_id: z.string().min(1).max(128),
});

export const PolyAccountSettlementOwnerQuerySchema = z.strictObject({});

export const PolyAccountSettlementResponseSchema = z.strictObject({
	billing_account_id: z.string(),
	environment: z.string(),
	merge_mode: PolyAccountSettlementMergeModeSchema,
	merge_allow_pm_v2: z.boolean(),
	merge_min_shares: z.number().int().min(1),
	revision: z.number().int().nonnegative(),
	updated_by_actor_kind: PolyAccountSettlementActorKindSchema.nullable(),
	updated_by_actor_id: z.string().nullable(),
	updated_at: z.string().nullable(),
	has_live_wallet: z.boolean(),
	has_paper_wallet: z.boolean(),
});
export type PolyAccountSettlementResponse = z.infer<
	typeof PolyAccountSettlementResponseSchema
>;

export const PolyAccountSettlementApplyInputSchema = z.strictObject({
	billing_account_id: z.string().min(1).max(128),
	expected_revision: z.number().int().nonnegative(),
	idempotency_key: z.string().min(1).max(128),
	merge_mode: PolyAccountSettlementMergeModeSchema,
	merge_allow_pm_v2: z.boolean(),
	merge_min_shares: z.number().int().min(1).max(2_147_483_647),
});
export type PolyAccountSettlementApplyInput = z.infer<
	typeof PolyAccountSettlementApplyInputSchema
>;

export const PolyAccountSettlementApplyOutputSchema = z.strictObject({
	billing_account_id: z.string(),
	environment: z.string(),
	merge_mode: PolyAccountSettlementMergeModeSchema,
	merge_allow_pm_v2: z.boolean(),
	merge_min_shares: z.number().int().min(1),
	revision: z.number().int().nonnegative(),
	updated_by_actor_kind: PolyAccountSettlementActorKindSchema,
	updated_by_actor_id: z.string(),
	updated_at: z.string(),
});
export type PolyAccountSettlementApplyOutput = z.infer<
	typeof PolyAccountSettlementApplyOutputSchema
>;

export const polyAccountReadSettlementOperation = {
	id: "poly.account.settlement.v1",
	summary: "Read per-account on-chain settlement merge policy",
	input: PolyAccountSettlementQuerySchema,
	output: PolyAccountSettlementResponseSchema,
	requiredScope: "account:read",
	method: "GET",
	path: "/api/v1/poly/account/settlement",
	readOnly: true,
	accountFrom: "input",
} as const;

export const polyAccountReadSettlementOwnerOperation = {
	...polyAccountReadSettlementOperation,
	input: PolyAccountSettlementOwnerQuerySchema,
	accountFrom: "principal",
} as const;

export const polyAccountWriteSettlementOperation = {
	id: "poly.account.settlement-apply.v1",
	summary:
		"Update per-account on-chain settlement merge policy (live-only; default off)",
	input: PolyAccountSettlementApplyInputSchema,
	output: PolyAccountSettlementApplyOutputSchema,
	requiredScope: "poly.account:write",
	method: "POST",
	path: "/api/v1/poly/account/settlement",
	readOnly: false,
	accountFrom: "input",
} as const;
