// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/account-read-tool-bindings`
 * Purpose: Pin the shape of the agent transport's handler registry: one
 *   buildable binding per published account read, each with its own event.
 * Scope: The registry alone. Handlers are built, never invoked.
 * Invariants: CAPABILITY_REACHES_THE_AGENT; BINDING_PER_CALL.
 * Side-effects: none
 * Links: task.1791071039
 * @internal
 */

import { POLY_ACCOUNT_READ_OPERATIONS } from "@cogni/poly-node-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { env } = vi.hoisted(() => ({
  env: { current: {} as Record<string, string | undefined> },
}));

vi.mock("@/shared/env/server-env", () => ({ serverEnv: () => env.current }));
vi.mock("@/bootstrap/jobs/copy-trade-mirror.job", () => ({
  sizingPolicyKindForTargetWallet: vi.fn(),
}));
vi.mock("@/bootstrap/poly-trader-wallet", () => ({
  isPolyTraderWalletConfigured: () => true,
}));
vi.mock("@/bootstrap/poly-venue-open-orders", () => ({
  readVenueOpenOrders: vi.fn(),
}));

import { ACCOUNT_READ_TOOL_BINDINGS } from "@/bootstrap/capabilities/account-read-tool-bindings";
import { ACCOUNT_READ_TERMINAL_EVENTS } from "@/features/capability-plane";

beforeEach(() => {
  env.current = { DEPLOY_ENVIRONMENT: "candidate-a", APP_BUILD_SHA: "abc123" };
});

describe("account read tool bindings", () => {
  it("binds exactly the published catalog", () => {
    expect(Object.keys(ACCOUNT_READ_TOOL_BINDINGS).sort()).toEqual(
      POLY_ACCOUNT_READ_OPERATIONS.map((operation) => operation.id).sort()
    );
  });

  it.each(
    POLY_ACCOUNT_READ_OPERATIONS.map((operation) => operation.id)
  )("%s builds a handler and reports on its own terminal event", (id) => {
    const binding = ACCOUNT_READ_TOOL_BINDINGS[id]();

    expect(binding.handler).toBeTypeOf("function");
    expect(binding.eventName).toBe(ACCOUNT_READ_TERMINAL_EVENTS[id]);
  });

  it("builds a fresh binding on every call", () => {
    const id = "poly.account.portfolio-snapshot.v1";
    expect(ACCOUNT_READ_TOOL_BINDINGS[id]()).not.toBe(
      ACCOUNT_READ_TOOL_BINDINGS[id]()
    );
  });

  it("refuses to build the algorithm inventory without a deploy environment", () => {
    env.current = { APP_BUILD_SHA: "abc123" };
    // The runner turns this throw into a typed `read_failed`.
    expect(() =>
      ACCOUNT_READ_TOOL_BINDINGS["poly.account.algorithms.v1"]()
    ).toThrow("deploy_environment_missing");
  });
});
