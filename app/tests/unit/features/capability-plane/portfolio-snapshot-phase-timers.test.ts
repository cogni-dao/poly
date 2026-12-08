// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Every untimed snapshot read reports its wall time on the terminal event (task.1791071032). */
import { describe, expect, it } from "vitest";
import { portfolioSnapshotExtra } from "@/features/capability-plane/portfolio-snapshot";
import { portfolioSnapshotFixture } from "./portfolio-snapshot.fixture";

describe("portfolioSnapshotExtra phase timers", () => {
  it("carries each phase and nulls the unmeasured ones", () => {
    const extra = portfolioSnapshotExtra(
      { status: "ok", data: portfolioSnapshotFixture() },
      "sha-test",
      { phaseMs: { orders: 12, activity: 7 } }
    );
    expect(extra).toMatchObject({
      phaseConnectionMs: null,
      phaseBalanceMs: null,
      phaseOrdersMs: 12,
      phaseOriginMs: null,
      phaseActivityMs: 7,
      phasePnlMs: null,
    });
  });
});
