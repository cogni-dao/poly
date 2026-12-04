// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5080 V2_PLACEMENT_SWITCH wiring: the env flag parses safely (a blank
 * workload variable reads as the default "true"), and the ONE order-routing
 * config object every construction site reads mirrors it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { serverEnvMock } = vi.hoisted(() => ({ serverEnvMock: vi.fn() }));
vi.mock("@/shared/env/server-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/env/server-env")>()),
  serverEnv: serverEnvMock,
}));

import { getPolyOrderRoutingConfig } from "@/bootstrap/poly-order-routing";
import { serverSchema } from "@/shared/env/server-env";

describe("POLY_V2_PLACEMENT_ENABLED env parsing", () => {
  const parse = (value: unknown) =>
    serverSchema.shape.POLY_V2_PLACEMENT_ENABLED.parse(value);

  it("defaults to true when unset", () => {
    expect(parse(undefined)).toBe(true);
  });

  it("reads an empty string (a blank workload variable) as the default, not as an error", () => {
    expect(parse("")).toBe(true);
  });

  it("reads explicit values", () => {
    expect(parse("true")).toBe(true);
    expect(parse("false")).toBe(false);
  });

  it("rejects a malformed value rather than guessing", () => {
    expect(() => parse("yes")).toThrow();
  });
});

describe("getPolyOrderRoutingConfig", () => {
  beforeEach(() => serverEnvMock.mockReset());

  it("mirrors the env flag into one immutable routing object", () => {
    serverEnvMock.mockReturnValue({ POLY_V2_PLACEMENT_ENABLED: false });
    expect(getPolyOrderRoutingConfig()).toEqual({ v2PlacementEnabled: false });

    serverEnvMock.mockReturnValue({ POLY_V2_PLACEMENT_ENABLED: true });
    expect(getPolyOrderRoutingConfig()).toEqual({ v2PlacementEnabled: true });
  });
});
