// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/copy-setup-apply-handler`
 * Purpose: The ONE handler of `poly.account.copy-setup-apply.v1` (story.5037 capability A). The new agent route and the owner's
 *   legacy POST, PATCH and DELETE target routes all reach it through `executeAccountWrite`.
 * Scope: SQL over `poly_copy_trade_targets`, `poly_copy_target_condition_baseline` and `poly_copy_setup_audit`, inside the executor's
 *   app-role tenant transaction. No HTTP, no env, no logging (the executor owns the terminal event).
 * Invariants:
 *   - SAME_AS_OWNER: `poly.account:write` means "change this account's settings the way the owner can". A delegate runs exactly the
 *     owner's code path: the same fields, sizing kinds, amounts and rows. The only delegate-specific step is the audit row, a record of
 *     who changed what, not a gate. Money is bounded where every order is: `authorizeIntent` and the account's wallet grant caps.
 *   - REVISION_GUARDS_CHANGES: changing an existing row needs the revision the caller read (`mirror_activated_at`); stale or missing is 409.
 *   - IDEMPOTENT_BY_KEY: a delegated write with a reused key replays the audited answer for the same parameters and is a 409 otherwise.
 *   - BEFORE_OR_ABORT: a change records the row before it; the audit CHECK refuses a change without `before`, aborting the write.
 *   - WALLET_MATCH_IGNORES_CASE: the active row for a wallet is found by lower(address), so a second row cannot shadow an existing one by case.
 *   - ACCOUNT_IS_EXPLICIT: every query filters by the authorized account id; RLS is the backstop (migration 0109), not the selector.
 *   - PAPER_IS_A_TENANT: nothing here reads the connection kind; paper and live accounts behave the same.
 * Side-effects: IO (Postgres reads and writes inside the caller's transaction)
 * Links: story.5037, task.1791071047, https://poly.cognidao.org/knowledge/copy-setup-write-capability
 * @public
 */

import { createHash } from "node:crypto";
import { type Database, withTenantScope } from "@cogni/db-client";
import { billingAccounts } from "@cogni/db-schema";
import { toUserId, userActor } from "@cogni/ids";
import {
  polyCopySetupAudit,
  polyCopyTargetConditionBaseline,
  polyCopyTradeTargets,
} from "@cogni/poly-db-schema";
import {
  POLY_ACCOUNT_WRITE_SCOPE,
  type PolyAccountCopySetupApplyInput,
  type PolyAccountCopySetupApplyOutput,
  PolyAccountCopySetupApplyOutputSchema,
  type PolyCopyTradeTarget,
  type SizingPolicyKind,
} from "@cogni/poly-node-contracts";
import { and, eq, isNull, sql } from "drizzle-orm";

import { resolveSubjectAccountId } from "@/features/agent-grants/authorization";
import { targetIdFromWallet } from "@/shared/util/poly-target-id";

import type {
  AccountWriteHandler,
  AccountWriteHandlerResult,
} from "./execute-account-write";

type StoredKind = SizingPolicyKind;
type EffectiveKind = PolyCopyTradeTarget["sizing_policy_kind"];

export type CopySetupApplyBinding = {
  /** The mirror job's own resolver, so the returned `sizing_policy_kind` is the kind the planner runs. */
  resolveEffectiveKind: (
    targetWallet: `0x${string}`,
    storedKind: StoredKind
  ) => EffectiveKind;
};

const targetColumns = {
  id: polyCopyTradeTargets.id,
  billingAccountId: polyCopyTradeTargets.billingAccountId,
  createdByUserId: polyCopyTradeTargets.createdByUserId,
  targetWallet: polyCopyTradeTargets.targetWallet,
  mirrorFilterPercentile: polyCopyTradeTargets.mirrorFilterPercentile,
  mirrorMaxUsdcPerTrade: polyCopyTradeTargets.mirrorMaxUsdcPerTrade,
  sizingPolicyKind: polyCopyTradeTargets.sizingPolicyKind,
  targetRangeMaxUsdc: polyCopyTradeTargets.targetRangeMaxUsdc,
  mirrorMaxAllocPerConditionUsdc:
    polyCopyTradeTargets.mirrorMaxAllocPerConditionUsdc,
  mirrorCapitalBudgetUsdc: polyCopyTradeTargets.mirrorCapitalBudgetUsdc,
  minEntryPrice: polyCopyTradeTargets.minEntryPrice,
  mirrorActivatedAt: polyCopyTradeTargets.mirrorActivatedAt,
  disabledAt: polyCopyTradeTargets.disabledAt,
};

type TargetRow = {
  id: string;
  billingAccountId: string;
  createdByUserId: string;
  targetWallet: string;
  mirrorFilterPercentile: number;
  mirrorMaxUsdcPerTrade: string;
  sizingPolicyKind: string;
  targetRangeMaxUsdc: string | null;
  mirrorMaxAllocPerConditionUsdc: string | null;
  mirrorCapitalBudgetUsdc: string | null;
  minEntryPrice: string | null;
  mirrorActivatedAt: Date;
  disabledAt: Date | null;
};

const STORED_KINDS: readonly StoredKind[] = [
  "auto",
  "min_bet",
  "target_percentile_scaled",
  "position_gap",
  "mirror_fill_exact",
];

/** The DB CHECK enforces the enum; an unknown value is schema drift and fails closed to `auto`. */
function storedKind(value: string): StoredKind {
  return (STORED_KINDS as readonly string[]).includes(value)
    ? (value as StoredKind)
    : "auto";
}

const numberOrNull = (value: string | null): number | null =>
  value === null ? null : Number(value);

/** Canonical JSON (sorted keys), so a hash never depends on key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const sha256 = (value: unknown): string =>
  `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;

function rowSnapshot(row: TargetRow): Record<string, unknown> {
  return {
    target_id: row.id,
    target_wallet: row.targetWallet,
    created_by_user_id: row.createdByUserId,
    mirror_filter_percentile: row.mirrorFilterPercentile,
    mirror_max_usdc_per_trade: Number(row.mirrorMaxUsdcPerTrade),
    sizing_policy_kind: storedKind(row.sizingPolicyKind),
    target_range_max_usdc: numberOrNull(row.targetRangeMaxUsdc),
    mirror_max_alloc_per_condition_usdc: numberOrNull(
      row.mirrorMaxAllocPerConditionUsdc
    ),
    mirror_capital_budget_usdc: numberOrNull(row.mirrorCapitalBudgetUsdc),
    min_entry_price: numberOrNull(row.minEntryPrice),
    mirror_activated_at: row.mirrorActivatedAt.toISOString(),
    disabled_at: row.disabledAt?.toISOString() ?? null,
  };
}

/** The policy a row mirrors with, hashed into the audit's `config_hash`. */
function configHash(row: TargetRow): string {
  return sha256({
    mirror_filter_percentile: row.mirrorFilterPercentile,
    mirror_max_usdc_per_trade: Number(row.mirrorMaxUsdcPerTrade),
    sizing_policy_kind: storedKind(row.sizingPolicyKind),
    target_range_max_usdc: numberOrNull(row.targetRangeMaxUsdc),
    mirror_max_alloc_per_condition_usdc: numberOrNull(
      row.mirrorMaxAllocPerConditionUsdc
    ),
    mirror_capital_budget_usdc: numberOrNull(row.mirrorCapitalBudgetUsdc),
    min_entry_price: numberOrNull(row.minEntryPrice),
    active: row.disabledAt === null,
  });
}

function outputFor(
  binding: CopySetupApplyBinding,
  row: TargetRow,
  action: PolyAccountCopySetupApplyInput["action"],
  outcome: PolyAccountCopySetupApplyOutput["outcome"]
): PolyAccountCopySetupApplyOutput {
  const maxPerTrade = Number(row.mirrorMaxUsdcPerTrade);
  return {
    action,
    outcome,
    target: {
      target_id: row.id,
      target_wallet: row.targetWallet,
      mirror_usdc: maxPerTrade,
      mirror_filter_percentile: row.mirrorFilterPercentile,
      mirror_max_usdc_per_trade: maxPerTrade,
      sizing_policy_kind: binding.resolveEffectiveKind(
        row.targetWallet as `0x${string}`,
        storedKind(row.sizingPolicyKind)
      ),
      target_range_max_usdc: numberOrNull(row.targetRangeMaxUsdc),
      mirror_max_alloc_per_condition_usdc: numberOrNull(
        row.mirrorMaxAllocPerConditionUsdc
      ),
      mirror_capital_budget_usdc: numberOrNull(row.mirrorCapitalBudgetUsdc),
      min_entry_price: numberOrNull(row.minEntryPrice),
      mirror_activated_at: row.mirrorActivatedAt.toISOString(),
      source: "db",
    },
    disabled_at: row.disabledAt?.toISOString() ?? null,
    replayed: false,
  };
}

const conflict = (
  code: string,
  message: string
): AccountWriteHandlerResult<never> => ({ status: "conflict", code, message });

/** The policy fields of a `set`, as column values; an omitted field keeps the stored value (or the column default on create). */
type TargetInsert = typeof polyCopyTradeTargets.$inferInsert;

function policyColumns(
  input: PolyAccountCopySetupApplyInput
): Partial<TargetInsert> {
  const set: Partial<TargetInsert> = {};
  if (input.mirror_filter_percentile !== undefined)
    set.mirrorFilterPercentile = input.mirror_filter_percentile;
  if (input.mirror_max_usdc_per_trade !== undefined)
    set.mirrorMaxUsdcPerTrade = input.mirror_max_usdc_per_trade.toFixed(2);
  if (input.sizing_policy_kind !== undefined)
    set.sizingPolicyKind = input.sizing_policy_kind;
  if (input.target_range_max_usdc !== undefined)
    set.targetRangeMaxUsdc = input.target_range_max_usdc.toFixed(2);
  if (input.mirror_max_alloc_per_condition_usdc !== undefined)
    set.mirrorMaxAllocPerConditionUsdc =
      input.mirror_max_alloc_per_condition_usdc.toFixed(2);
  if (input.mirror_capital_budget_usdc !== undefined)
    set.mirrorCapitalBudgetUsdc =
      input.mirror_capital_budget_usdc === null
        ? null
        : input.mirror_capital_budget_usdc.toFixed(2);
  if (input.min_entry_price !== undefined)
    set.minEntryPrice =
      input.min_entry_price === null
        ? null
        : input.min_entry_price.toFixed(4);
  return set;
}

/**
 * The copy-setup handler. One instance per request; the owner and the delegate run the same code. A delegate's change also writes
 * one audit row.
 */
export function copySetupApplyHandler(
  binding: CopySetupApplyBinding
): AccountWriteHandler<
  PolyAccountCopySetupApplyInput,
  PolyAccountCopySetupApplyOutput
> {
  return async (tx, input, { accountId, principalId, access }) => {
    // A publication opens `paper-metrics:read` only; no write accepts it.
    if (access.accessKind === "published") {
      throw new Error("copy-setup apply: a publication authorizes no write");
    }
    const delegated = access.accessKind === "delegated";
    const grantId = access.grantId;
    if (delegated && !grantId) {
      throw new Error("copy-setup apply: a delegated allow carries no grant");
    }
    const { idempotency_key: idempotencyKey, ...parameters } = input;
    const paramsHash = sha256(parameters);

    // IDEMPOTENT_BY_KEY: the audit is the ledger of delegated answers.
    if (delegated && idempotencyKey) {
      const [prior] = await tx
        .select({
          paramsHash: polyCopySetupAudit.paramsHash,
          after: polyCopySetupAudit.after,
        })
        .from(polyCopySetupAudit)
        .where(
          and(
            eq(polyCopySetupAudit.billingAccountId, accountId),
            eq(polyCopySetupAudit.principalUserId, principalId),
            eq(polyCopySetupAudit.idempotencyKey, idempotencyKey)
          )
        )
        .limit(1);
      if (prior) {
        if (prior.paramsHash !== paramsHash) {
          return conflict(
            "idempotency_key_reused",
            "This idempotency key was used with other parameters"
          );
        }
        const replay = PolyAccountCopySetupApplyOutputSchema.parse(
          prior.after
        );
        return { status: "ok", data: { ...replay, replayed: true } };
      }
    }

    // A plain read; every change below is revision-guarded instead of locked.
    // WALLET_MATCH_IGNORES_CASE: an address in other letter case is the same wallet (the mirror keys polls by lower(wallet)), so a
    // write in other case finds the existing row instead of adding a second row that takes over its poll. An exact match wins.
    const [current] = (await tx
      .select(targetColumns)
      .from(polyCopyTradeTargets)
      .where(
        and(
          eq(polyCopyTradeTargets.billingAccountId, accountId),
          sql`lower(${polyCopyTradeTargets.targetWallet}) = lower(${input.target_wallet})`,
          isNull(polyCopyTradeTargets.disabledAt)
        )
      )
      .orderBy(
        sql`(${polyCopyTradeTargets.targetWallet} = ${input.target_wallet}) DESC`,
        polyCopyTradeTargets.createdAt
      )
      .limit(1)) as TargetRow[];

    if (input.target_id !== undefined && current?.id !== input.target_id) {
      return { status: "not_found" };
    }

    // The legacy create returns an existing row unchanged: a read, not a change, so no audit.
    if (input.action === "set" && current && input.if_exists === "return_existing") {
      return {
        status: "ok",
        data: outputFor(binding, current, "set", "unchanged"),
      };
    }

    let written: TargetRow;
    let outcome: PolyAccountCopySetupApplyOutput["outcome"];

    if (input.action === "disable") {
      if (!current) return { status: "not_found" };
      const [disabled] = (await tx
        .update(polyCopyTradeTargets)
        .set({ disabledAt: new Date() })
        .where(
          and(
            eq(polyCopyTradeTargets.id, current.id),
            eq(polyCopyTradeTargets.billingAccountId, accountId),
            // The row is still the one recorded as `before`; a concurrent change makes this a 409, not a silent overwrite.
            sql`date_trunc('milliseconds', ${polyCopyTradeTargets.mirrorActivatedAt}) = ${current.mirrorActivatedAt.toISOString()}::timestamptz`,
            isNull(polyCopyTradeTargets.disabledAt)
          )
        )
        .returning(targetColumns)) as TargetRow[];
      if (!disabled) {
        return conflict(
          "stale_target_policy",
          "Target changed since it was loaded; refresh and retry"
        );
      }
      written = disabled;
      outcome = "disabled";
    } else {
      if (current) {
        if (input.expected_mirror_activated_at === undefined) {
          return conflict(
            "revision_required",
            "Read the target first and send expected_mirror_activated_at"
          );
        }
        if (
          current.mirrorActivatedAt.getTime() !==
          new Date(input.expected_mirror_activated_at).getTime()
        ) {
          return conflict(
            "stale_target_policy",
            "Target policy changed since it was loaded; refresh and retry"
          );
        }
        const [updated] = (await tx
          .update(polyCopyTradeTargets)
          .set({
            ...policyColumns(input),
            // The activation timestamp doubles as the config revision token (millisecond precision, strictly increasing).
            mirrorActivatedAt: sql`greatest(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', ${polyCopyTradeTargets.mirrorActivatedAt}) + interval '1 millisecond')`,
          })
          .where(
            and(
              eq(polyCopyTradeTargets.id, current.id),
              eq(polyCopyTradeTargets.billingAccountId, accountId),
              sql`date_trunc('milliseconds', ${polyCopyTradeTargets.mirrorActivatedAt}) = ${input.expected_mirror_activated_at}::timestamptz`,
              isNull(polyCopyTradeTargets.disabledAt)
            )
          )
          .returning(targetColumns)) as TargetRow[];
        if (!updated) {
          return conflict(
            "stale_target_policy",
            "Target policy changed since it was loaded; refresh and retry"
          );
        }
        // A position-gap baseline belongs to the previous activation; clear it in the same transaction (a delegate holds the same
        // delete through migration 0109's delegated baseline policies).
        await tx
          .delete(polyCopyTargetConditionBaseline)
          .where(
            and(
              eq(polyCopyTargetConditionBaseline.billingAccountId, accountId),
              eq(
                polyCopyTargetConditionBaseline.targetId,
                targetIdFromWallet(current.targetWallet as `0x${string}`)
              )
            )
          );
        written = updated;
        outcome = "updated";
      } else {
        const ownerUserId = delegated
          ? (
              await tx
                .select({ ownerUserId: billingAccounts.ownerUserId })
                .from(billingAccounts)
                .where(eq(billingAccounts.id, accountId))
                .limit(1)
            )[0]?.ownerUserId
          : principalId;
        if (!ownerUserId) return { status: "not_found" };
        const [inserted] = (await tx
          .insert(polyCopyTradeTargets)
          .values({
            billingAccountId: accountId,
            createdByUserId: ownerUserId,
            targetWallet: input.target_wallet,
            ...policyColumns(input),
          })
          // A concurrent create of the same (account, wallet) loses here instead of raising.
          .onConflictDoNothing()
          .returning(targetColumns)) as TargetRow[];
        if (!inserted) {
          return conflict(
            "stale_target_policy",
            "The target was created concurrently; refresh and retry"
          );
        }
        written = inserted;
        outcome = "created";
      }
    }

    const data = outputFor(binding, written, input.action, outcome);

    if (delegated && grantId) {
      // BEFORE_OR_ABORT: a change without a `before` row is refused by the audit CHECK and rolls the write back.
      await tx.insert(polyCopySetupAudit).values({
        billingAccountId: accountId,
        principalUserId: principalId,
        grantId,
        targetId: written.id,
        targetWallet: written.targetWallet,
        action: input.action,
        outcome,
        before: current ? rowSnapshot(current) : null,
        after: data,
        configHash: configHash(written),
        paramsHash,
        idempotencyKey: idempotencyKey ?? null,
      });
    }

    return { status: "ok", data };
  };
}

/**
 * The account and wallet of one active target, as the principal sees it (RLS-clamped): what the legacy `/targets/:id` routes need to
 * name the account before the executor authorizes. A row the principal cannot see is null, the same as an absent row.
 */
export async function resolveCopyTargetForPrincipal(
  db: Database,
  principalId: string,
  targetId: string
): Promise<{ billingAccountId: string; targetWallet: string } | null> {
  const rows = await withTenantScope(
    db,
    userActor(toUserId(principalId)),
    async (tx) =>
      tx
        .select({
          billingAccountId: polyCopyTradeTargets.billingAccountId,
          targetWallet: polyCopyTradeTargets.targetWallet,
        })
        .from(polyCopyTradeTargets)
        .where(
          and(
            eq(polyCopyTradeTargets.id, targetId),
            isNull(polyCopyTradeTargets.disabledAt)
          )
        )
        .limit(1)
  );
  return rows[0] ?? null;
}

/**
 * The account the owner's legacy create is about (SUBJECT_IS_NOT_CALLER): the single account the principal can reach for
 * `poly.account:write` (owned ∪ granted). Several reachable accounts are ambiguous: the caller must use the new route and name one.
 */
export async function resolveCopyTargetCreateAccount(
  db: Database,
  principalId: string
): Promise<
  | { kind: "resolved"; accountId: string }
  | { kind: "ambiguous" }
  | { kind: "none" }
> {
  const subject = await withTenantScope(
    db,
    userActor(toUserId(principalId)),
    async (tx) =>
      resolveSubjectAccountId(tx, {
        principalId,
        requiredScope: POLY_ACCOUNT_WRITE_SCOPE,
      })
  );
  if (subject.kind === "resolved")
    return { kind: "resolved", accountId: subject.accountId };
  return { kind: subject.kind };
}
