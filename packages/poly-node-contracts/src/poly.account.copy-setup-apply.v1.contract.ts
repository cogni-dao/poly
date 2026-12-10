// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.copy-setup-apply.v1.contract`
 * Purpose: Capability A of story.5037, defined once: create, tune or disable one copy target on a named account. The owner's legacy
 *   target routes and an approved agent reach the same guarded handler through this one wire contract.
 * Scope: Pure metadata: zod schemas only. Transport coordinates and the scope are attached in `poly.account-write.v1.contract`.
 * Invariants:
 *   - ACTION_IS_EXPLICIT: `set` creates or changes the active row for (account, wallet); `disable` soft-deletes it.
 *   - REVISION_GUARDS_CHANGES: changing an existing row needs `expected_mirror_activated_at`; a stale or missing revision is a 409.
 *     `if_exists: "return_existing"` (the owner's legacy create) returns an existing row unchanged instead.
 *   - AGENT_KINDS_ARE_CEILING_BOUNDED: an agent may set only `COPY_SETUP_AGENT_SIZING_KINDS`; any other kind is a 400 for a delegate.
 *   - LEASE_IS_BOUNDED: `lease_seconds` defaults to 1800 and is at most 7200. Only a delegated write carries a lease; the mirror
 *     enumerator ignores a row past it.
 *   - IDEMPOTENT_BY_KEY: the same `idempotency_key` with the same parameters replays the first answer; with other parameters it is a 409.
 *   - POLICY_FIELDS_COMPOSED: the policy fields are the ones of `poly.copy-trade.targets.v1`, never retyped.
 * Side-effects: none
 * Links: story.5037, task.1791071047, https://poly.cognidao.org/knowledge/copy-setup-write-capability
 * @public
 */

import { z } from "zod";

import {
  PolyCopyTradeSizingPolicyKindSchema,
  PolyCopyTradeTargetPolicySchema,
  PolyCopyTradeTargetSchema,
} from "./poly.copy-trade.targets.v1.contract";

/** The longest lease an agent-created target may carry (2 hours). */
export const COPY_SETUP_MAX_LEASE_SECONDS = 7200;
/** The lease a delegated write gets when it names none (30 minutes). */
export const COPY_SETUP_DEFAULT_LEASE_SECONDS = 1800;
/** The per-trade ceiling on an agent-created target, in USDC. Migration 0109 repeats it in the delegated WITH CHECK. */
export const COPY_SETUP_AGENT_MAX_USDC_PER_TRADE = 5;
/** The most active agent-created targets one account may hold. */
export const COPY_SETUP_AGENT_MAX_ACTIVE_TARGETS = 5;
/**
 * The sizing kinds an agent may set. Each one sizes from `mirror_max_usdc_per_trade` (or the market minimum), so the $5 ceiling
 * bounds every order. `mirror_fill_exact` copies the target's own fill size and `position_gap` sizes from a capital budget inside the
 * owner's budget group: neither is bounded by the ceiling, so an agent may not set them. Migration 0109 repeats this list in the
 * delegated WITH CHECK.
 */
export const COPY_SETUP_AGENT_SIZING_KINDS = [
  "auto",
  "min_bet",
  "target_percentile_scaled",
] as const;

const isoTimestampSchema = z.string().datetime({ offset: true });
const policy = PolyCopyTradeTargetPolicySchema.shape;

export const PolyAccountCopySetupApplyInputSchema = z.object({
  /** The account the write is about. A delegate needs `poly.account:write` and `account:read` on it. */
  billing_account_id: z.string().min(1),
  target_wallet: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  action: z.enum(["set", "disable"]),
  /** Optional row pin (the legacy `/targets/:id` routes). When present, the active row for the wallet must have this id. */
  target_id: z.string().uuid().optional(),
  mirror_filter_percentile: policy.mirror_filter_percentile.optional(),
  mirror_max_usdc_per_trade: policy.mirror_max_usdc_per_trade.optional(),
  sizing_policy_kind: PolyCopyTradeSizingPolicyKindSchema.optional(),
  target_range_max_usdc: policy.target_range_max_usdc,
  mirror_max_alloc_per_condition_usdc:
    policy.mirror_max_alloc_per_condition_usdc,
  mirror_capital_budget_usdc: policy.mirror_capital_budget_usdc,
  min_entry_price: policy.min_entry_price,
  /** Lease of a delegated write, in seconds. Ignored for the owner. */
  lease_seconds: z
    .number()
    .int()
    .positive()
    .max(COPY_SETUP_MAX_LEASE_SECONDS)
    .default(COPY_SETUP_DEFAULT_LEASE_SECONDS),
  /** The revision (`mirror_activated_at`) the caller last read. Required to change an existing row. */
  expected_mirror_activated_at: isoTimestampSchema.optional(),
  /** What `set` does when an active row exists: change it (default) or return it unchanged. */
  if_exists: z.enum(["update", "return_existing"]).default("update"),
  /** Replays the first answer for the same parameters; a 409 for other parameters. */
  idempotency_key: z.string().min(1).max(128).optional(),
});

export const PolyAccountCopySetupApplyOutputSchema = z.object({
  action: z.enum(["set", "disable"]),
  outcome: z.enum(["created", "updated", "unchanged", "disabled"]),
  target: PolyCopyTradeTargetSchema,
  /** Null for an owner-created row. */
  agent_lease_expires_at: isoTimestampSchema.nullable(),
  /** The write grant that created the row; null for an owner-created row. */
  created_via_grant_id: z.string().uuid().nullable(),
  disabled_at: isoTimestampSchema.nullable(),
  /** True when the answer is the replay of an earlier write with the same idempotency key. */
  replayed: z.boolean(),
});

export const polyAccountCopySetupApplyOperation = {
  id: "poly.account.copy-setup-apply.v1",
  summary:
    "Create, tune or disable one copy target on an account (an agent: only targets it created, leased, at most $5 per trade)",
  input: PolyAccountCopySetupApplyInputSchema,
  output: PolyAccountCopySetupApplyOutputSchema,
} as const;

export type PolyAccountCopySetupApplyInput = z.infer<
  typeof PolyAccountCopySetupApplyInputSchema
>;
export type PolyAccountCopySetupApplyOutput = z.infer<
  typeof PolyAccountCopySetupApplyOutputSchema
>;
