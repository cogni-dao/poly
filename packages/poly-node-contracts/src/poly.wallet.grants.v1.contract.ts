// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@contracts/poly.wallet.grants.v1.contract`
 * Purpose: Contract for reading the calling user's active `polyWalletGrants` row (GET only).
 * Scope: Schema-only. TENANT_SCOPED via session auth; routes never accept billing_account_id from the wire. Does not provision, edit, or revoke grants, and does not move funds.
 * Invariants:
 *   - READ_ONLY: no grant number is editable through this surface. A grant carries custody; money limits are the assignment guard `risk` set through `poly.account:write` (grant-custody-limit-homes, subtask.5014).
 *   - CAPS_POSITIVE — both caps > 0 on read.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/grant-custody-limit-homes,
 *        nodes/poly/packages/db-schema/src/wallet-grants.ts,
 *        task.1791071196
 * @public
 */

import { z } from "zod";

const usdcCap = z.number().positive().finite();

export const polyWalletGrantsGetOperation = {
  id: "poly.wallet.grants.get.v1",
  summary: "Read the calling user's active wallet-grants row",
  description:
    "Returns the active grant row for the calling user's tenant (RLS-clamped). `connected=false` when the user has no active grant — the Money page falls back to the onboarding CTA in that case.",
  input: z.object({}),
  output: z.object({
    configured: z.boolean(),
    connected: z.boolean(),
    grant: z
      .object({
        id: z.string().uuid(),
        per_order_usdc_cap: usdcCap,
        daily_usdc_cap: usdcCap,
        hourly_fills_cap: z.number().int().positive(),
      })
      .nullable(),
  }),
} as const;

export type PolyWalletGrantsGetOutput = z.infer<
  typeof polyWalletGrantsGetOperation.output
>;
