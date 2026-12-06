// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/db/pool-config`
 * Purpose: Verify the conservative app default preserves explicit runtime overrides.
 * Scope: Lazy client binding and nonsecret configuration evidence.
 * Invariants: App pool is not clamped; injected service/read limits are used exactly, absent ones default to 1/1 (bug.5064).
 * Side-effects: none (mocked factories/logger).
 * @internal
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { serverSchema } from "@/shared/env/server-env";

const fakes = vi.hoisted(() => ({
  app: vi.fn(() => ({ role: "app" })),
  info: vi.fn(),
}));
vi.mock("@cogni/db-client", () => ({ createAppDbClient: fakes.app }));
vi.mock("@/shared/config/repoSpec.server", () => ({
  getNodeId: () => "test-node",
}));
vi.mock("@/shared/observability", () => ({
  EVENT_NAMES: { DB_POOL_CONFIGURED: "adapter.db_pool.configured" },
  makeLogger: () => ({ info: fakes.info }),
}));
vi.mock("@/shared/env", () => ({
  serverEnv: () => ({ DATABASE_URL: "app-dsn", DB_POOL_MAX: 3 }),
}));

describe("app runtime pool configuration", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("preserves the explicit maximum and logs safe configuration once", async () => {
    const { getAppDb } = await import("@/adapters/server/db/drizzle.client");
    expect(getAppDb()).toBe(getAppDb());
    expect(fakes.app).toHaveBeenCalledExactlyOnceWith("app-dsn", { max: 3 });
    expect(fakes.info).toHaveBeenCalledExactlyOnceWith(
      {
        event: "adapter.db_pool.configured",
        role: "app",
        requestedMax: 3,
        max: 3,
        pid: process.pid,
      },
      "adapter.db_pool.configured"
    );
  });

  it("idle timeout: 2 s only where the app role is tight; an explicit override wins (bug.5093)", async () => {
    const { appPoolIdleTimeoutSeconds } = await import(
      "@/adapters/server/db/drizzle.client"
    );
    expect(appPoolIdleTimeoutSeconds({ DEPLOY_ENVIRONMENT: "candidate-a" })).toBe(2);
    expect(appPoolIdleTimeoutSeconds({ DEPLOY_ENVIRONMENT: "preview" })).toBe(2);
    expect(appPoolIdleTimeoutSeconds({ DEPLOY_ENVIRONMENT: "production" })).toBeUndefined();
    expect(appPoolIdleTimeoutSeconds({})).toBeUndefined();
    expect(
      appPoolIdleTimeoutSeconds({
        DEPLOY_ENVIRONMENT: "production",
        DB_POOL_IDLE_TIMEOUT_SECONDS: 5,
      })
    ).toBe(5);
  });

  it("leaves service/read unset (no injected limits), defaults the pod budget to 3, and carries injected values verbatim", () => {
    const schema = serverSchema.pick({
      DB_POOL_MAX: true,
      DB_SERVICE_POOL_MAX: true,
      DB_READ_POOL_MAX: true,
      DB_SERVICE_ROLE_BUDGET: true,
    });
    // bug.5064: absent service/read == "no runtimePoolLimits"; the resolver then uses
    // service 1 + read 1 + leader 1 = 3 (one spare under the shared-tier role of 4).
    expect(schema.parse({})).toEqual({
      DB_POOL_MAX: 1,
      DB_SERVICE_ROLE_BUDGET: 3,
    });
    expect(
      schema.parse({
        DB_POOL_MAX: "",
        DB_SERVICE_POOL_MAX: "",
        DB_READ_POOL_MAX: "",
        DB_SERVICE_ROLE_BUDGET: "",
      })
    ).toEqual({ DB_POOL_MAX: 1, DB_SERVICE_ROLE_BUDGET: 3 });
    expect(
      schema.parse({
        DB_POOL_MAX: "3",
        DB_SERVICE_POOL_MAX: "4",
        DB_READ_POOL_MAX: "2",
      })
    ).toMatchObject({
      DB_POOL_MAX: 3,
      DB_SERVICE_POOL_MAX: 4,
      DB_READ_POOL_MAX: 2,
    });
    // The per-pod budget cannot be set below leader + one connection per pool.
    expect(() => schema.parse({ DB_SERVICE_ROLE_BUDGET: "2" })).toThrow();
  });
});
