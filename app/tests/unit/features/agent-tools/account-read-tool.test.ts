// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/agent-tools/account-read-tool`
 * Purpose: Pin the envelope of the one account-read tool: the same shape for
 *   every operation, a catalog generated from the descriptors, and no value
 *   returned on any outcome other than a complete, in-budget read.
 * Scope: The tool contract and the runner's rendering in isolation. Dispatch
 *   order is pinned by `tests/unit/features/capability-plane/execute-account-read.test.ts`.
 * Invariants: ENVELOPE_IS_THE_CONTRACT; CATALOG_IS_GENERATED;
 *   SAME_INPUT_AS_REST; FAIL_CLOSED_NON_DISCLOSING; NO_FABRICATED_VALUES;
 *   NEVER_THROWS; PRINCIPAL_NEVER_IN_ARGS.
 * Side-effects: none
 * Links: task.1791071039, story.5006
 * @internal
 */

import { type ToolContract, toToolSpec } from "@cogni/ai-tools";
import {
  POLY_ACCOUNT_READ_ENVELOPE_VERSION,
  POLY_ACCOUNT_READ_MAX_DATA_BYTES,
  polyAccountReadBoundTool,
  polyAccountReadToolContract,
} from "@cogni/poly-graphs";
import {
  POLY_ACCOUNT_READ_OPERATIONS,
  polyAccountReadAlgorithmNetPnlOperation,
} from "@cogni/poly-node-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeAccountRead, resolveSubjectAccountId, withTenantScope } =
  vi.hoisted(() => ({
    executeAccountRead: vi.fn(),
    resolveSubjectAccountId: vi.fn(),
    withTenantScope: vi.fn(),
  }));

vi.mock("@/features/capability-plane", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/capability-plane")>();
  return { ...actual, executeAccountRead };
});
vi.mock("@/features/agent-grants/authorization", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/agent-grants/authorization")
    >();
  return { ...actual, resolveSubjectAccountId };
});
vi.mock("@cogni/db-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cogni/db-client")>();
  return { ...actual, withTenantScope };
});

import {
  type AccountReadToolBindings,
  runPolyAccountReadTool,
} from "@/features/agent-tools";

const NOW = "2026-12-18T00:00:00.000Z";
const PRINCIPAL = "00000000-0000-4000-a000-0000000a0001";
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const NET_PNL = polyAccountReadAlgorithmNetPnlOperation.id;

const bindingFactory = vi.fn(() => ({
  eventName: "poly.test.complete",
  handler: vi.fn(),
}));

const deps = {
  db: {} as never,
  principalId: PRINCIPAL,
  ctx: {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    reqId: "run-1",
    traceId: "0".repeat(32),
    routeId: "poly.agent.account_read",
    clock: { now: () => NOW },
  } as unknown as Parameters<typeof runPolyAccountReadTool>[0]["ctx"],
  // Every id resolves to the same observable factory.
  bindings: new Proxy(
    {},
    { get: () => bindingFactory }
  ) as unknown as AccountReadToolBindings,
};

beforeEach(() => {
  vi.clearAllMocks();
  withTenantScope.mockImplementation(async (_db, _actor, fn) => fn({}));
  resolveSubjectAccountId.mockResolvedValue({
    kind: "resolved",
    accountId: ACCOUNT,
  });
});

describe("tool contract", () => {
  it("can be called knowing nothing and never asks who is calling", () => {
    expect(polyAccountReadToolContract.inputSchema.safeParse({}).success).toBe(
      true
    );
    const { spec } = toToolSpec(
      polyAccountReadToolContract as unknown as ToolContract<
        string,
        unknown,
        unknown,
        unknown
      >
    );
    expect(Object.keys(
      (spec.inputSchema as { properties: Record<string, unknown> }).properties
    ).sort()).toEqual(["input", "operation", "select"]);
    expect(polyAccountReadToolContract.effect).toBe("read_only");
  });

  it("accepts `input` sent as a JSON string, as some models send nested objects", () => {
    const parsed = polyAccountReadToolContract.inputSchema.parse({
      operation: NET_PNL,
      input: JSON.stringify({ billing_account_id: ACCOUNT }),
    });
    expect(parsed.input).toEqual({ billing_account_id: ACCOUNT });
    expect(
      polyAccountReadToolContract.inputSchema.safeParse({ input: "not json" })
        .success
    ).toBe(false);
  });

  it("has no principal-free implementation", () => {
    expect(() =>
      polyAccountReadBoundTool.implementation.execute({}, {} as never)
    ).toThrow(/PRINCIPAL_NEVER_IN_ARGS/);
  });
});

describe("catalog", () => {
  it("lists every published operation with its input schema and the readable accounts", async () => {
    const out = await runPolyAccountReadTool(deps, {});

    expect(out).toMatchObject({
      envelope: POLY_ACCOUNT_READ_ENVELOPE_VERSION,
      status: "ok",
      operation: null,
      read_at: NOW,
      accounts: [ACCOUNT],
    });
    expect(out.operations?.map((entry) => entry.id)).toEqual(
      POLY_ACCOUNT_READ_OPERATIONS.map((operation) => operation.id)
    );
    for (const entry of out.operations ?? []) {
      expect(entry.summary.length).toBeGreaterThan(0);
      expect(entry.input_schema).toBeDefined();
    }
    // CATALOG_FITS_A_CONTEXT: no regular expressions, and well under the data limit.
    const catalogText = JSON.stringify(out.operations);
    expect(catalogText).not.toContain('"$schema"');
    expect(catalogText).not.toMatch(/"format":"[^"]+","pattern"/);
    expect(catalogText).toContain('"format":"uuid"');
    // A rule that no `format` states stays: a wallet address keeps its pattern.
    expect(catalogText).toContain("0x[a-fA-F0-9]{40}");
    // 8_500 since own-trades (task.1791071157) added one operation's input schema;
    // 9_000 since maker-order-lifecycle (task.1791071199) added another;
    // 10_000 since algorithm-failures (task.1791071228) added another;
    // 10_500 since maker-status (task.1791071233) added another;
    // 10_600 since active-market-trace (task.1791071374) added optional include_svg;
    // 10_900 since settlement (task.1791071379) added per-account settlement policy read.
    expect(catalogText.length).toBeLessThan(10_900);
    expect(executeAccountRead).not.toHaveBeenCalled();
    // The catalog itself has to fit a small model's context.
    expect(JSON.stringify(out).length).toBeLessThan(40_000);
    expect(polyAccountReadToolContract.outputSchema.safeParse(out).success).toBe(
      true
    );
  });

  it("lists several accounts, and none is an empty list rather than a failure", async () => {
    resolveSubjectAccountId.mockResolvedValueOnce({
      kind: "ambiguous",
      accountIds: [ACCOUNT, "22222222-2222-4222-8222-222222222222"],
    });
    expect((await runPolyAccountReadTool(deps, {})).accounts).toHaveLength(2);

    resolveSubjectAccountId.mockResolvedValueOnce({ kind: "none" });
    expect((await runPolyAccountReadTool(deps, {})).accounts).toEqual([]);
  });

  it("omits the account list when the lookup fails instead of calling it empty", async () => {
    withTenantScope.mockRejectedValueOnce(new Error("pool exhausted"));
    const out = await runPolyAccountReadTool(deps, {});

    expect(out.status).toBe("ok");
    expect(out.accounts).toBeUndefined();
    expect(out.message).toMatch(/could not be read/);
    expect(out.operations?.length).toBe(POLY_ACCOUNT_READ_OPERATIONS.length);
  });

  it("answers an unknown operation with the valid ids and runs nothing", async () => {
    const out = await runPolyAccountReadTool(deps, {
      operation: "poly.account.made-up.v9",
    });

    expect(out).toMatchObject({
      status: "unavailable",
      reason: "unknown_operation",
      operation: "poly.account.made-up.v9",
    });
    expect(out.operations?.length).toBe(POLY_ACCOUNT_READ_OPERATIONS.length);
    // Ids and summaries only; the schemas come from the no-argument call.
    for (const entry of out.operations ?? []) {
      expect(entry.input_schema).toBeUndefined();
    }
    expect(out.data).toBeUndefined();
    expect(executeAccountRead).not.toHaveBeenCalled();
  });
});

describe("running an operation", () => {
  it("returns the operation's own response unchanged inside the envelope", async () => {
    const data = { summary: { net_pnl_usdc: "-43.77" }, markets: [{ a: 1 }] };
    executeAccountRead.mockResolvedValue({
      status: "ok",
      data,
      access: { accessKind: "delegated", grantId: "g" },
    });

    const out = await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      input: { billing_account_id: ACCOUNT },
    });

    expect(out).toEqual({
      envelope: POLY_ACCOUNT_READ_ENVELOPE_VERSION,
      status: "ok",
      operation: NET_PNL,
      read_at: NOW,
      data,
      bytes: Buffer.byteLength(JSON.stringify(data)),
    });
    expect(out.data).toBe(data);
  });

  it("dispatches the catalog's descriptor for the run's principal with query-string input", async () => {
    executeAccountRead.mockResolvedValue({
      status: "ok",
      data: {},
      access: { accessKind: "owner", grantId: null },
    });

    await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      input: {
        billing_account_id: ACCOUNT,
        limit: 25,
        include_markets: true,
        until: null,
      },
    });

    const [args] = executeAccountRead.mock.calls[0] ?? [];
    expect(args.operation).toBe(polyAccountReadAlgorithmNetPnlOperation);
    expect(args.principalId).toBe(PRINCIPAL);
    expect(args.eventName).toBe("poly.test.complete");
    // SAME_INPUT_AS_REST: what a GET query string would have carried.
    expect(args.rawInput).toEqual({
      billing_account_id: ACCOUNT,
      limit: "25",
      include_markets: "true",
    });
  });

  it("fills in the account when the principal can read exactly one", async () => {
    executeAccountRead.mockResolvedValue({
      status: "ok",
      data: {},
      access: { accessKind: "owner", grantId: null },
    });
    await runPolyAccountReadTool(deps, { operation: NET_PNL });

    const [args] = executeAccountRead.mock.calls[0] ?? [];
    expect(args.rawInput).toEqual({ billing_account_id: ACCOUNT });
  });

  it("hands back the choice of account instead of guessing or asking a person", async () => {
    const accountIds = [ACCOUNT, "22222222-2222-4222-8222-222222222222"];
    resolveSubjectAccountId.mockResolvedValueOnce({
      kind: "ambiguous",
      accountIds,
    });
    const out = await runPolyAccountReadTool(deps, { operation: NET_PNL });

    expect(out).toMatchObject({
      status: "unavailable",
      reason: "invalid_input",
      accounts: accountIds,
    });
    expect(out.message).toMatch(/Do not ask a person/);
    expect(executeAccountRead).not.toHaveBeenCalled();
  });

  it("runs nothing when no account is readable, and says so without numbers", async () => {
    resolveSubjectAccountId.mockResolvedValueOnce({ kind: "none" });
    const out = await runPolyAccountReadTool(deps, { operation: NET_PNL });

    expect(out).toMatchObject({
      status: "unavailable",
      reason: "no_readable_account",
    });
    expect(executeAccountRead).not.toHaveBeenCalled();
  });

  it("renders denial and absence identically, with no data", async () => {
    executeAccountRead.mockResolvedValueOnce({ status: "denied" });
    const denied = await runPolyAccountReadTool(deps, { operation: NET_PNL });
    executeAccountRead.mockResolvedValueOnce({
      status: "not_found",
      access: { accessKind: "owner", grantId: null },
    });
    const absent = await runPolyAccountReadTool(deps, { operation: NET_PNL });

    expect(denied).toEqual(absent);
    expect(denied).toMatchObject({
      status: "unavailable",
      reason: "no_readable_account",
    });
    expect(denied.data).toBeUndefined();
  });

  it("returns the rejection and the input schema when the input is invalid", async () => {
    executeAccountRead.mockResolvedValue({
      status: "invalid_input",
      message: "billing_account_id: Invalid uuid",
    });
    const out = await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      input: { billing_account_id: "nope" },
    });

    expect(out.reason).toBe("invalid_input");
    expect(out.message).toContain("Invalid uuid");
    expect(out.input_schema).toBeDefined();
    expect(out.data).toBeUndefined();
  });

  it.each([
    ["unavailable", "source_unavailable"],
    ["failed", "read_failed"],
    ["invalid_output", "read_failed"],
  ])("maps %s to %s with no data", async (status, reason) => {
    executeAccountRead.mockResolvedValue({ status });
    const out = await runPolyAccountReadTool(deps, { operation: NET_PNL });

    expect(out).toMatchObject({ status: "unavailable", reason });
    expect(out.data).toBeUndefined();
    expect(polyAccountReadToolContract.outputSchema.safeParse(out).success).toBe(
      true
    );
  });

  it("turns a binding or executor fault into a typed failure, never a throw", async () => {
    bindingFactory.mockImplementationOnce(() => {
      throw new Error("deploy_environment_missing");
    });
    await expect(
      runPolyAccountReadTool(deps, { operation: NET_PNL })
    ).resolves.toMatchObject({ status: "unavailable", reason: "read_failed" });

    executeAccountRead.mockRejectedValueOnce(new Error("no db handle"));
    await expect(
      runPolyAccountReadTool(deps, { operation: NET_PNL })
    ).resolves.toMatchObject({ status: "unavailable", reason: "read_failed" });
  });
});

describe("large results", () => {
  const markets = Array.from({ length: 600 }, (_, index) => ({
    condition_id: `0x${String(index).padStart(64, "0")}`,
    net_pnl_usdc: "1.25",
    title: "A long market title that pads every row of the response",
  }));
  const data = { summary: { net_pnl_usdc: "750" }, markets };
  const ok = {
    status: "ok",
    data,
    access: { accessKind: "owner", grantId: null },
  };

  it("refuses an oversize result with an outline instead of cutting it short", async () => {
    executeAccountRead.mockResolvedValue(ok);
    const out = await runPolyAccountReadTool(deps, { operation: NET_PNL });

    expect(out).toMatchObject({ status: "unavailable", reason: "too_large" });
    expect(out.data).toBeUndefined();
    expect(out.bytes).toBeGreaterThan(POLY_ACCOUNT_READ_MAX_DATA_BYTES);
    expect(out.outline?.markets).toMatchObject({
      type: "array",
      items: 600,
      keys: ["condition_id", "net_pnl_usdc", "title"],
    });
    expect(out.outline?.summary?.type).toBe("object");
  });

  it("keeps only the selected paths, through every item of a list", async () => {
    executeAccountRead.mockResolvedValue(ok);
    const out = await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      select: ["summary", "markets.net_pnl_usdc", "markets.missing"],
    });

    expect(out.status).toBe("ok");
    expect(out.selected).toEqual(["markets.net_pnl_usdc", "summary"]);
    expect(out.data).toEqual({
      summary: { net_pnl_usdc: "750" },
      markets: markets.map(() => ({ net_pnl_usdc: "1.25" })),
    });
    // `bytes` stays the size of the full result, so the cut is visible.
    expect(out.bytes).toBe(Buffer.byteLength(JSON.stringify(data)));
  });

  it("treats a path through an empty list as valid, not as a wrong path", async () => {
    executeAccountRead.mockResolvedValue({
      ...ok,
      data: { summary: { net_pnl_usdc: "0" }, markets: [] },
    });
    const out = await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      select: ["markets.net_pnl_usdc"],
    });

    expect(out.status).toBe("ok");
    expect(out.data).toEqual({ markets: [] });
    expect(out.selected).toEqual(["markets.net_pnl_usdc"]);
  });

  it("rejects a selection that matches nothing rather than returning an empty object", async () => {
    executeAccountRead.mockResolvedValue(ok);
    const out = await runPolyAccountReadTool(deps, {
      operation: NET_PNL,
      select: ["nothing.here"],
    });

    expect(out).toMatchObject({ status: "unavailable", reason: "invalid_input" });
    expect(out.data).toBeUndefined();
    expect(out.outline?.markets?.items).toBe(600);
  });
});
