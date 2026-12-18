// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/agent-tools/account-read-tool.authz`
 * Purpose: Run the account-read tool over the REAL `executeAccountRead` and pin
 *   that an account id chosen by the model is only ever a question put to
 *   `authorize()`, never an authority of its own.
 * Scope: Tool runner + real executor, with the database, the authorization SQL
 *   and logging stubbed. Real grant SQL lives in the component lane.
 * Invariants: PRINCIPAL_NEVER_IN_ARGS; AUTHORIZE_BEFORE_CACHE (handler is
 *   unreachable before an allow); FAIL_CLOSED_NON_DISCLOSING.
 * Side-effects: none
 * Links: task.1791071039, capability-plane-contract
 * @internal
 */

import { polyAccountReadAlgorithmNetPnlOperation } from "@cogni/poly-node-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { authorize, resolveSubjectAccountId, logEvent } = vi.hoisted(() => ({
  authorize: vi.fn(),
  resolveSubjectAccountId: vi.fn(),
  logEvent: vi.fn(),
}));

vi.mock("@cogni/db-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cogni/db-client")>();
  return {
    ...actual,
    withTenantScope: async (
      _db: unknown,
      _actor: unknown,
      fn: (tx: unknown) => Promise<unknown>
    ) => fn({ execute: async () => [] }),
  };
});
vi.mock("@/features/agent-grants/authorization", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/agent-grants/authorization")
    >();
  return { ...actual, authorize, resolveSubjectAccountId };
});
vi.mock("@/shared/observability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/observability")>();
  return { ...actual, logEvent };
});

import {
  type AccountReadToolBindings,
  runPolyAccountReadTool,
} from "@/features/agent-tools";

const PRINCIPAL = "10000000-0000-4000-a000-000000000001";
const OWN = "20000000-0000-4000-b000-000000000001";
const FOREIGN = "30000000-0000-4000-b000-000000000009";
const NET_PNL = polyAccountReadAlgorithmNetPnlOperation.id;

/** A complete, valid query for the operation, minus the account. */
const QUERY = {
  algorithm_id: "poly.market-maker.two-sided",
  window_start: "2026-12-17T00:00:00.000Z",
  window_end: "2026-12-18T00:00:00.000Z",
};

const handler = vi.fn(async () => null);
const deps = {
  db: {} as never,
  principalId: PRINCIPAL,
  ctx: {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    reqId: "run-1",
    traceId: "0".repeat(32),
    routeId: "poly.agent.account_read",
    clock: { now: () => "2026-12-18T00:00:00.000Z" },
  } as unknown as Parameters<typeof runPolyAccountReadTool>[0]["ctx"],
  bindings: new Proxy(
    {},
    { get: () => () => ({ eventName: "poly.test.complete", handler }) }
  ) as unknown as AccountReadToolBindings,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("account read tool over the real executor", () => {
  it("cannot reach an account the run's principal is not authorized for", async () => {
    authorize.mockResolvedValue(null);

    const out = await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      input: { ...QUERY, billing_account_id: FOREIGN },
    });

    // The model's account id went to authorize() with the RUN's principal.
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize.mock.calls[0]?.[1]).toMatchObject({
      principalId: PRINCIPAL,
      accountId: FOREIGN,
      requiredScope: "account:read",
    });
    expect(handler).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      status: "unavailable",
      reason: "no_readable_account",
    });
    expect(out.data).toBeUndefined();
    // The answer names no account, so it cannot confirm the id exists.
    expect(JSON.stringify(out)).not.toContain(FOREIGN);
  });

  it("hands the handler the account authorize() allowed, and answers an absent fact like a denial", async () => {
    authorize.mockResolvedValue({ accessKind: "delegated", grantId: "g-1" });

    const allowedButAbsent = await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      input: { ...QUERY, billing_account_id: OWN },
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[2]).toBe(OWN);

    authorize.mockResolvedValue(null);
    const denied = await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      input: { ...QUERY, billing_account_id: OWN },
    });
    expect({ ...allowedButAbsent, read_at: "" }).toEqual({
      ...denied,
      read_at: "",
    });
  });

  it("fills in only an account the principal can already reach", async () => {
    resolveSubjectAccountId.mockResolvedValue({
      kind: "resolved",
      accountId: OWN,
    });
    authorize.mockResolvedValue({ accessKind: "owner", grantId: null });

    await runPolyAccountReadTool(deps, { operation: NET_PNL, input: QUERY });

    expect(resolveSubjectAccountId.mock.calls[0]?.[1]).toMatchObject({
      principalId: PRINCIPAL,
      requiredScope: "account:read",
    });
    expect(authorize.mock.calls[0]?.[1]).toMatchObject({
      principalId: PRINCIPAL,
      accountId: OWN,
    });
  });
});
