// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/capability-plane/account-write-route`
 * Purpose: The ONE REST transport for account writes (story.5037). Turns a write descriptor plus its handler into a JSON POST handler,
 *   and renders every non-ok write outcome for the legacy owner routes that call the same executor.
 * Scope: Transport only. No query, no authorization and no logging of its own: `executeAccountWrite` owns the single terminal event.
 * Invariants:
 *   - TRANSPORT_NEVER_GRANTS_AUTHORITY: it forwards the authenticated principal (session or bearer), nothing else.
 *   - FAIL_CLOSED_NON_DISCLOSING: denied and not-found render the identical `{"error":"not_found"}` 404.
 *   - STATUS_FROM_ONE_TABLE: HTTP statuses come from `ACCOUNT_WRITE_HTTP_STATUS`.
 * Side-effects: IO, via the executor.
 * Links: story.5037, task.1791071047, @features/capability-plane
 * @public
 */

import type { Database } from "@cogni/db-client";
import type { AccountWriteOperation } from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import type { z } from "zod";

import {
  ACCOUNT_WRITE_HTTP_STATUS,
  type AccountWriteHandler,
  type AccountWriteOutcome,
  executeAccountWrite,
} from "@/features/capability-plane";
import type { EventName, RequestContext } from "@/shared/observability";

type SessionLike = { id: string } | null | undefined;

/** Render a non-ok write outcome. Denied and not-found are one body (non-disclosing). */
export function accountWriteRefusalResponse(
  outcome: Exclude<AccountWriteOutcome<unknown>, { status: "ok" }>
): NextResponse {
  switch (outcome.status) {
    case "denied":
    case "not_found":
      return NextResponse.json(
        { error: "not_found" },
        { status: ACCOUNT_WRITE_HTTP_STATUS.not_found }
      );
    case "invalid_input":
      return NextResponse.json(
        {
          error: "invalid_input",
          code: outcome.code,
          ...(outcome.message ? { message: outcome.message } : {}),
        },
        { status: ACCOUNT_WRITE_HTTP_STATUS.invalid_input }
      );
    case "conflict":
      return NextResponse.json(
        { error: outcome.message, code: outcome.code },
        { status: ACCOUNT_WRITE_HTTP_STATUS.conflict }
      );
    default:
      return NextResponse.json(
        { error: "Internal server error" },
        { status: ACCOUNT_WRITE_HTTP_STATUS.failed }
      );
  }
}

type AccountWritePostConfig<TOperation extends AccountWriteOperation> = {
  operation: TOperation;
  /** Pass `resolveAppDb`; never a service-role handle. */
  resolveDb: () => Database;
  eventName: EventName;
  writeExternal?: (
    input: z.infer<TOperation["input"]>,
    accountId: string,
    verify: () => Promise<void>,
    reqId: string
  ) => Promise<z.infer<TOperation["output"]>>;
  guard?: AccountWriteHandler<z.infer<TOperation["input"]>, undefined>;
  handler?: AccountWriteHandler<
    z.infer<TOperation["input"]>,
    z.infer<TOperation["output"]>
  >;
};

/**
 * Build the POST body for one account write. Wrap the result in `wrapRouteHandlerWithLogging({ auth: { mode: "required" } })`.
 */
export function accountWritePostHandler<
  TOperation extends AccountWriteOperation,
>(config: AccountWritePostConfig<TOperation>) {
  return async (
    ctx: RequestContext,
    request: Request,
    sessionUser: SessionLike
  ): Promise<NextResponse> => {
    if (!sessionUser) throw new Error("sessionUser required");
    let rawInput: unknown;
    try {
      rawInput = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_input", code: "invalid_json" },
        { status: ACCOUNT_WRITE_HTTP_STATUS.invalid_input }
      );
    }
    const outcome = await executeAccountWrite({
      db: config.resolveDb(),
      ctx,
      operation: config.operation,
      principalId: sessionUser.id,
      rawInput,
      eventName: config.eventName,
      ...(config.handler ? { handler: config.handler } : {}),
      ...(config.guard ? { guard: config.guard } : {}),
      ...(config.writeExternal ? { writeExternal: config.writeExternal } : {}),
    });
    if (outcome.status === "ok") {
      return NextResponse.json(outcome.data, {
        status: ACCOUNT_WRITE_HTTP_STATUS.ok,
      });
    }
    return accountWriteRefusalResponse(outcome);
  };
}
