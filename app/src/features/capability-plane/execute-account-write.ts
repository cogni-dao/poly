// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/execute-account-write`
 * Purpose: The ONE app-local executor for every account WRITE in the capability plane (story.5037). The write peer of
 *   `executeAccountRead`: given a pure write descriptor, a principal and a feature handler, it validates input, opens an app-role tenant
 *   transaction, authorizes, applies the delegated environment allowlist, runs the handler, validates output, and emits exactly one
 *   terminal feature event. Owner sessions and approved agents reach the same handler; only the principal differs.
 * Scope: Orchestration only. Owns no business query and no HTTP object. The transport injects the app-role `Database` handle and the
 *   deploy environment (features never read `@/bootstrap` or env).
 * Invariants:
 *   - DISPATCH_ORDER_IS_THE_CONTRACT: input parse -> tenant transaction -> authorize (write scope, plus `account:read` for a delegate)
 *     -> environment allowlist for a delegate -> access-decision event -> handler -> output parse (inside the transaction) -> ONE terminal event.
 *   - ONE_DOOR: the credential never picks the route. A delegated caller gets the allowlist here and the capability's guards in its
 *     handler, on every route that calls this executor.
 *   - ENV_ALLOWLIST_FAILS_CLOSED: a delegated write runs only when the deploy environment is in `ACCOUNT_WRITE_ALLOWED_ENVIRONMENTS`.
 *     Unset or unknown denies. Owners are never environment-gated (their own account, their own routes).
 *   - FAIL_CLOSED_NON_DISCLOSING: no grant, revoked, wrong scope, wrong account and a disallowed environment all render the same
 *     `denied` (404). The terminal event carries no access kind on a denial and never an account id.
 *   - REFUSAL_ROLLS_BACK: a handler refusal (`invalid_input`, `conflict`, `not_found`) aborts the transaction, so a guard that fires
 *     after a partial write leaves nothing behind.
 *   - NO_PRIVILEGED_TRANSPORT: always `withTenantScope` over the injected app-role handle; RLS stays the backstop under every write.
 * Side-effects: IO (one Postgres transaction), logging.
 * Links: story.5037, task.1791071047, https://poly.cognidao.org/knowledge/copy-setup-write-capability, @features/agent-grants/authorization
 * @public
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import type { AccountWriteOperation } from "@cogni/poly-node-contracts";
import type { z } from "zod";

import {
  type AccountReadAccess,
  type AgentGrantTransaction,
  authorizeAccountWrite,
} from "@/features/agent-grants/authorization";
import {
  EVENT_NAMES,
  type EventName,
  logEvent,
  type RequestContext,
} from "@/shared/observability";

/** The deploy environments where a DELEGATED write may run. Unset or unknown denies. */
export const ACCOUNT_WRITE_ALLOWED_ENVIRONMENTS: readonly string[] = [
  "candidate-a",
];

/** True only for an allowlisted deploy environment. */
export function accountWriteEnvironmentAllowed(
  deployEnvironment: string | undefined
): boolean {
  return (
    deployEnvironment !== undefined &&
    ACCOUNT_WRITE_ALLOWED_ENVIRONMENTS.includes(deployEnvironment)
  );
}

/** What the handler learns about the caller after the allow. `grantId` is the write grant of a delegate. */
export type AccountWriteContext = {
  accountId: string;
  principalId: string;
  access: AccountReadAccess;
};

/** A handler's answer. A refusal rolls the whole transaction back. */
export type AccountWriteHandlerResult<TOutput> =
  | { status: "ok"; data: TOutput }
  | { status: "not_found" }
  | { status: "invalid_input"; code: string; message: string }
  | { status: "conflict"; code: string; message: string };

export type AccountWriteHandler<TInput, TOutput> = (
  tx: AgentGrantTransaction,
  input: TInput,
  context: AccountWriteContext
) => Promise<AccountWriteHandlerResult<TOutput>>;

export type AccountWriteStatus =
  | "ok"
  | "denied"
  | "not_found"
  | "invalid_input"
  | "conflict"
  | "invalid_output"
  | "failed";

/** HTTP status per outcome; the transport and the terminal event read this one table. */
export const ACCOUNT_WRITE_HTTP_STATUS: Record<AccountWriteStatus, number> = {
  ok: 200,
  denied: 404,
  not_found: 404,
  invalid_input: 400,
  conflict: 409,
  invalid_output: 500,
  failed: 500,
};

export type AccountWriteOutcome<TOutput> =
  | { status: "ok"; data: TOutput; access: AccountReadAccess }
  | { status: "denied" }
  | { status: "not_found" }
  | { status: "invalid_input"; code: string; message?: string }
  | { status: "conflict"; code: string; message: string }
  | { status: "invalid_output" }
  | { status: "failed" };

type InputOf<TOperation extends AccountWriteOperation> = z.infer<
  TOperation["input"]
>;
type OutputOf<TOperation extends AccountWriteOperation> = z.infer<
  TOperation["output"]
>;

export type ExecuteAccountWriteArgs<TOperation extends AccountWriteOperation> =
  {
    /** App-role database handle, injected by the transport. Never service-role. */
    db: Database;
    ctx: RequestContext;
    operation: TOperation;
    /** The authenticated principal (session user or agent bearer). */
    principalId: string;
    /** Unvalidated request input; parsed here against `operation.input`. */
    rawInput: unknown;
    /** `DEPLOY_ENVIRONMENT`, injected by the transport. */
    deployEnvironment: string | undefined;
    eventName: EventName;
    handler: AccountWriteHandler<InputOf<TOperation>, OutputOf<TOperation>>;
    /** Transport-specific terminal-event fields. Never allowed to suppress the event. */
    extra?: (context: {
      status: AccountWriteStatus;
      input: InputOf<TOperation> | null;
      data: OutputOf<TOperation> | null;
    }) => Record<string, unknown>;
  };

/** Thrown inside the transaction so a refusal rolls back every statement the handler ran. */
class HandlerRefusal extends Error {
  constructor(
    readonly result: Exclude<
      AccountWriteHandlerResult<unknown>,
      { status: "ok" }
    >
  ) {
    super(`handler refused: ${result.status}`);
  }
}

/** Thrown inside the transaction when the handler's answer does not satisfy the descriptor. */
class InvalidOutput extends Error {}

export async function executeAccountWrite<
  TOperation extends AccountWriteOperation,
>(
  args: ExecuteAccountWriteArgs<TOperation>
): Promise<AccountWriteOutcome<OutputOf<TOperation>>> {
  type TInput = InputOf<TOperation>;
  type TOutput = OutputOf<TOperation>;

  const startedAt = performance.now();
  const state: {
    access: AccountReadAccess | null;
    input: TInput | null;
    data: TOutput | null;
    refusalCode: string | null;
  } = { access: null, input: null, data: null, refusalCode: null };

  const extraFields = (status: AccountWriteStatus): Record<string, unknown> => {
    try {
      return (
        args.extra?.({ status, input: state.input, data: state.data }) ?? {}
      );
    } catch {
      return { extraFieldsFailed: true };
    }
  };

  const emit = (status: AccountWriteStatus): void => {
    logEvent(args.ctx.log, args.eventName, {
      ...extraFields(status),
      reqId: args.ctx.reqId,
      routeId: args.ctx.routeId,
      operationId: args.operation.id,
      status: ACCOUNT_WRITE_HTTP_STATUS[status],
      durationMs: Math.round(performance.now() - startedAt),
      outcome: status === "ok" ? "success" : "error",
      authorizationOutcome:
        status === "denied"
          ? "denied"
          : state.access
            ? "allowed"
            : "not_evaluated",
      ...(state.access && status !== "denied"
        ? { accessKind: state.access.accessKind }
        : {}),
      ...(status === "ok" ? {} : { errorCode: state.refusalCode ?? status }),
    });
  };

  const parsedInput = args.operation.input.safeParse(args.rawInput);
  if (!parsedInput.success) {
    state.refusalCode = "invalid_input";
    emit("invalid_input");
    return {
      status: "invalid_input",
      code: "invalid_input",
      message: parsedInput.error.message,
    };
  }
  const input = parsedInput.data as TInput;
  state.input = input;
  const accountId = accountIdFromInput(input);

  let handled: { data: TOutput } | null = null;
  try {
    handled = await withTenantScope(
      args.db,
      userActor(toUserId(args.principalId)),
      async (tx) => {
        const granted = accountId
          ? await authorizeAccountWrite(tx, {
              principalId: args.principalId,
              accountId,
              requiredScope: args.operation.requiredScope,
            })
          : null;
        // ENV_ALLOWLIST_FAILS_CLOSED: a delegate outside the allowlist is denied exactly like a missing grant.
        const environmentAllowed =
          granted?.accessKind !== "delegated" ||
          accountWriteEnvironmentAllowed(args.deployEnvironment);
        const access = granted && environmentAllowed ? granted : null;
        state.access = access;

        logEvent(args.ctx.log, EVENT_NAMES.POLY_AGENT_GRANT_ACCESS_DECISION, {
          reqId: args.ctx.reqId,
          routeId: args.ctx.routeId,
          operationId: args.operation.id,
          outcome: access ? "allow" : "deny",
          requiredScope: args.operation.requiredScope,
          principalId: args.principalId,
          ...(accountId ? { billingAccountId: accountId } : {}),
          ...(granted && !environmentAllowed
            ? {
                denialReason: "environment_not_allowed",
                deployEnvironment: args.deployEnvironment ?? "unset",
              }
            : {}),
          ...(access
            ? {
                accessKind: access.accessKind,
                ...(access.grantId ? { grantId: access.grantId } : {}),
              }
            : {}),
        });

        if (!access || !accountId) return null;

        const result = await args.handler(tx, input, {
          accountId,
          principalId: args.principalId,
          access,
        });
        if (result.status !== "ok") throw new HandlerRefusal(result);
        // Output is validated INSIDE the transaction: a write whose answer breaks the descriptor rolls back.
        const parsedOutput = args.operation.output.safeParse(result.data);
        if (!parsedOutput.success) throw new InvalidOutput();
        return { data: parsedOutput.data as TOutput };
      }
    );
  } catch (error) {
    if (error instanceof InvalidOutput) {
      state.refusalCode = "response_validation_failed";
      emit("invalid_output");
      return { status: "invalid_output" };
    }
    if (error instanceof HandlerRefusal) {
      const refusal = error.result;
      if (refusal.status === "not_found") {
        state.refusalCode = "not_found";
        emit("not_found");
        return { status: "not_found" };
      }
      state.refusalCode = refusal.code;
      emit(refusal.status);
      return refusal.status === "conflict"
        ? { status: "conflict", code: refusal.code, message: refusal.message }
        : {
            status: "invalid_input",
            code: refusal.code,
            message: refusal.message,
          };
    }
    state.refusalCode = "service_failed";
    emit("failed");
    return { status: "failed" };
  }

  const access = state.access;
  if (!handled || !access) {
    state.refusalCode = "not_found";
    emit("denied");
    return { status: "denied" };
  }

  const data = handled.data;
  state.data = data;
  emit("ok");
  return { status: "ok", data, access };
}

function accountIdFromInput(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const candidate = (input as { billing_account_id?: unknown })
    .billing_account_id;
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : null;
}
