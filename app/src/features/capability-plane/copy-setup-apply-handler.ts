// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/copy-setup-apply-handler`
 * Purpose: The ONE guarded handler of `poly.account.copy-setup-apply.v1` (story.5037 capability A). The new agent route and the owner's
 *   legacy POST, PATCH and DELETE target routes all reach it through `executeAccountWrite`; it branches on the access kind that
 *   `authorizeAccountWrite()` returned, never on the route or the credential.
 * Scope: SQL over `poly_copy_trade_targets`, `poly_copy_setup_audit` and a bounded read of the account's wallet grant caps, inside the
 *   executor's app-role tenant transaction. No HTTP, no env, no logging (the executor owns the terminal event).
 * Invariants:
 *   - ONE_DOOR: a delegated caller gets every guard on every route: only ceiling-bounded sizing kinds (400), the $5 per-trade ceiling
 *     and the wallet per-order cap (400), only
 *     rows it created (409 for an owner-created row), a lease of at most 7200 s, at most 5 active agent targets, and one audit row per
 *     change. The environment allowlist runs in the executor before this handler.
 *   - REVISION_GUARDS_CHANGES: changing an existing row needs the revision the caller read (`mirror_activated_at`); stale or missing is 409.
 *   - IDEMPOTENT_BY_KEY: a delegated write with a reused key replays the audited answer for the same parameters and is a 409 otherwise.
 *   - BEFORE_OR_ABORT: a change records the row before it; the audit CHECK refuses a change without `before`, aborting the write.
 *   - OWNER_TAKES_OVER: an owner change to an agent row clears its lease and creating grant; the owner's legacy create retires an agent
 *     row past its lease and adds its own.
 *   - WALLET_MATCH_IGNORES_CASE: the active row for a wallet is found by lower(address); a delegate cannot dodge the owner's row by case.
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
  polyWalletConnections,
  polyWalletGrants,
} from "@cogni/poly-db-schema";
import {
  COPY_SETUP_AGENT_MAX_ACTIVE_TARGETS,
  COPY_SETUP_AGENT_MAX_USDC_PER_TRADE,
  COPY_SETUP_AGENT_SIZING_KINDS,
  POLY_ACCOUNT_WRITE_SCOPE,
  type PolyAccountCopySetupApplyInput,
  type PolyAccountCopySetupApplyOutput,
  PolyAccountCopySetupApplyOutputSchema,
  type PolyCopyTradeTarget,
  type SizingPolicyKind,
} from "@cogni/poly-node-contracts";
import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";

import {
  type AgentGrantTransaction,
  resolveSubjectAccountId,
} from "@/features/agent-grants/authorization";
import { targetIdFromWallet } from "@/features/copy-trade/target-id";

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
  createdViaGrantId: polyCopyTradeTargets.createdViaGrantId,
  agentLeaseExpiresAt: polyCopyTradeTargets.agentLeaseExpiresAt,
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
  createdViaGrantId: string | null;
  agentLeaseExpiresAt: Date | null;
  /** Set only on the first read: the row is agent-created and its lease has ended (database clock). */
  leaseExpired?: boolean;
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
    created_via_grant_id: row.createdViaGrantId,
    agent_lease_expires_at: row.agentLeaseExpiresAt?.toISOString() ?? null,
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
    agent_lease_expires_at: row.agentLeaseExpiresAt?.toISOString() ?? null,
    created_via_grant_id: row.createdViaGrantId,
    disabled_at: row.disabledAt?.toISOString() ?? null,
    replayed: false,
  };
}

const conflict = (
  code: string,
  message: string
): AccountWriteHandlerResult<never> => ({ status: "conflict", code, message });

const invalid = (
  code: string,
  message: string
): AccountWriteHandlerResult<never> => ({
  status: "invalid_input",
  code,
  message,
});

/** `tx.execute()` returns a bare array on postgres-js and `{ rows }` on node-postgres. */
const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result)
    ? (result as T[])
    : (((result as { rows?: T[] }).rows ?? []) as T[]);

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
 * The guarded copy-setup handler. One instance per request; the owner and the delegate run the same code, and only a delegate takes
 * the guarded branches.
 */
export function copySetupApplyHandler(
  binding: CopySetupApplyBinding
): AccountWriteHandler<
  PolyAccountCopySetupApplyInput,
  PolyAccountCopySetupApplyOutput
> {
  return async (tx, input, { accountId, principalId, access }) => {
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

    // A plain read, never FOR UPDATE: row-level security filters a locking read through the UPDATE policies too, which would hide an
    // owner-created row from a delegate and turn "read-only to agents" into "absent". Every change below is revision-guarded instead.
    // WALLET_MATCH_IGNORES_CASE: an address in other letter case is the same wallet (the mirror keys polls by lower(wallet)), so a
    // delegate cannot miss the owner's row by changing case and add a second row that takes over its poll. An exact match wins.
    const [found] = (await tx
      .select({
        ...targetColumns,
        leaseExpired: sql<boolean>`(${polyCopyTradeTargets.agentLeaseExpiresAt} IS NOT NULL AND ${polyCopyTradeTargets.agentLeaseExpiresAt} <= now())`,
      })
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

    let current: TargetRow | undefined = found;

    if (input.target_id !== undefined && current?.id !== input.target_id) {
      return { status: "not_found" };
    }

    // An agent row past its lease no longer mirrors. The owner's legacy create retires it and adds its own row, so "add this wallet"
    // never answers with a target that silently does not trade.
    if (
      !delegated &&
      current?.leaseExpired === true &&
      input.action === "set" &&
      input.if_exists === "return_existing" &&
      input.target_id === undefined
    ) {
      await tx
        .update(polyCopyTradeTargets)
        .set({ disabledAt: new Date() })
        .where(
          and(
            eq(polyCopyTradeTargets.id, current.id),
            eq(polyCopyTradeTargets.billingAccountId, accountId),
            isNull(polyCopyTradeTargets.disabledAt)
          )
        );
      current = undefined;
    }

    // The owner's legacy create returns an existing row unchanged: a read, not a change, so no guard and no audit.
    if (input.action === "set" && current && input.if_exists === "return_existing") {
      return {
        status: "ok",
        data: outputFor(binding, current, "set", "unchanged"),
      };
    }

    // Agents change only rows created through one of their own grants. `agent_roles` shows this connection only its own rows.
    if (delegated && current) {
      const owned =
        current.createdViaGrantId !== null &&
        rowsOf<{ one: number }>(
          await tx.execute(
            sql`SELECT 1 AS one FROM agent_roles r WHERE r.id = ${current.createdViaGrantId}::uuid LIMIT 1`
          )
        ).length > 0;
      if (!owned) {
        return conflict(
          "target_not_agent_created",
          "This target was not created by this agent; it is read-only to agents"
        );
      }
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
      if (delegated) {
        // AGENT_KINDS_ARE_CEILING_BOUNDED: only kinds that size from the per-trade max (or the market minimum).
        if (
          input.sizing_policy_kind !== undefined &&
          !(COPY_SETUP_AGENT_SIZING_KINDS as readonly string[]).includes(
            input.sizing_policy_kind
          )
        ) {
          return invalid(
            "sizing_kind_not_allowed",
            `An agent may set only ${COPY_SETUP_AGENT_SIZING_KINDS.join(", ")}; ${input.sizing_policy_kind} is not bounded by the per-trade ceiling`
          );
        }
        const ceilingResult = await delegatedCeiling(tx, accountId, input, current);
        if (ceilingResult) return ceilingResult;
        // A new agent target, or reviving one past its lease, counts against the active-target cap.
        if (
          (!current || current.leaseExpired === true) &&
          (await agentTargetCapReached(tx, accountId))
        ) {
          return conflict(
            "active_target_limit",
            `An account holds at most ${COPY_SETUP_AGENT_MAX_ACTIVE_TARGETS} active agent targets`
          );
        }
      }
      const lease = delegated
        ? {
            agentLeaseExpiresAt: sql`now() + make_interval(secs => ${input.lease_seconds})`,
          }
        : {};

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
            ...lease,
            // The owner writing an agent row takes it over: no lease, no creating grant, read-only to agents from now on.
            ...(!delegated && current.createdViaGrantId !== null
              ? { createdViaGrantId: null, agentLeaseExpiresAt: null }
              : {}),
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
        // A position-gap baseline belongs to the previous activation; clear it in the same transaction (owner rows; a delegate's
        // RLS sees none, and agent-created targets start with none).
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
            ...(delegated ? { createdViaGrantId: grantId, ...lease } : {}),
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
 * True when the account already holds the most active agent targets. A transaction-scoped advisory lock on the account serializes
 * concurrent agent creates, so two writes cannot both read four and both insert a fifth and sixth.
 */
async function agentTargetCapReached(
  tx: AgentGrantTransaction,
  accountId: string
): Promise<boolean> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${accountId}))`);
  const [active] = rowsOf<{ n: number }>(
    await tx.execute(sql`
      SELECT count(*)::int AS n FROM poly_copy_trade_targets t
      WHERE t.billing_account_id = ${accountId}
        AND t.disabled_at IS NULL
        AND t.created_via_grant_id IS NOT NULL
        AND t.agent_lease_expires_at > now()
    `)
  );
  return (active?.n ?? 0) >= COPY_SETUP_AGENT_MAX_ACTIVE_TARGETS;
}

/** The delegated ceilings: $5 per trade (the agent cap) and the account's live wallet per-order cap. Both refuse with 400. */
async function delegatedCeiling(
  tx: AgentGrantTransaction,
  accountId: string,
  input: PolyAccountCopySetupApplyInput,
  current: TargetRow | undefined
): Promise<AccountWriteHandlerResult<never> | null> {
  const requested =
    input.mirror_max_usdc_per_trade ??
    (current ? Number(current.mirrorMaxUsdcPerTrade) : COPY_SETUP_AGENT_MAX_USDC_PER_TRADE);
  if (requested > COPY_SETUP_AGENT_MAX_USDC_PER_TRADE) {
    return invalid(
      "ceiling_exceeded",
      `An agent-created target mirrors at most $${COPY_SETUP_AGENT_MAX_USDC_PER_TRADE} per trade`
    );
  }
  const caps = await tx
    .select({ perOrderUsdcCap: polyWalletGrants.perOrderUsdcCap })
    .from(polyWalletGrants)
    .innerJoin(
      polyWalletConnections,
      eq(polyWalletConnections.id, polyWalletGrants.walletConnectionId)
    )
    .where(
      and(
        eq(polyWalletGrants.billingAccountId, accountId),
        isNull(polyWalletGrants.revokedAt),
        or(
          isNull(polyWalletGrants.expiresAt),
          gt(polyWalletGrants.expiresAt, sql`now()`)
        ),
        isNull(polyWalletConnections.revokedAt),
        isNotNull(polyWalletGrants.perOrderUsdcCap)
      )
    )
    .limit(10);
  const walletCap = caps.reduce<number | null>((min, row) => {
    const cap = Number(row.perOrderUsdcCap);
    return Number.isFinite(cap) && (min === null || cap < min) ? cap : min;
  }, null);
  if (walletCap !== null && requested > walletCap) {
    return invalid(
      "wallet_cap_exceeded",
      `The account's wallet grant allows at most $${walletCap} per order`
    );
  }
  return null;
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
