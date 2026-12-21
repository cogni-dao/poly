// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/service-pool-probe`
 * Purpose: task.1791071193 — the deep postgres verdict on a one-connection pool reads the pool, never a queued query alone.
 * Scope: Pure unit test with a fake query and fake snapshots; no database.
 * Links: app/src/bootstrap/healthchecks.ts, https://poly.cognidao.org/knowledge/poly-service-pool-statements
 * @internal
 */

import { describe, expect, it, vi } from "vitest";

import type { PoolSnapshot } from "@/adapters/server/db/pool-utilization";
import { createServicePoolProbe } from "@/bootstrap/healthchecks";

const snap = (over: Partial<PoolSnapshot> = {}): PoolSnapshot => ({
  pool: "service",
  max: 1,
  pending: 0,
  oldest_pending_ms: 0,
  last_success_age_ms: 1_000,
  ...over,
});

function harness(opts: {
  query: () => Promise<void>;
  snapshots: PoolSnapshot[];
  guarded?: boolean;
}) {
  const queue = [...opts.snapshots];
  const reads = { n: 0 };
  const onSaturated = vi.fn();
  const query = vi.fn(opts.query);
  const probe = createServicePoolProbe({
    query,
    snapshot: () => {
      reads.n += 1;
      return queue.shift() ?? null;
    },
    guarded: opts.guarded ?? true,
    onSaturated,
    queryMs: 20,
  });
  return { probe, query, onSaturated, reads };
}

describe("service pool deep probe", () => {
  it("an idle pool runs its query and passes when the query answers", async () => {
    const h = harness({ query: () => Promise.resolve(), snapshots: [snap()] });
    await expect(h.probe()).resolves.toBeUndefined();
    expect(h.query).toHaveBeenCalledTimes(1);
  });

  it("a rejecting query is failed and never consults the pool", async () => {
    const h = harness({
      query: () => Promise.reject(new Error("connection refused")),
      snapshots: [snap(), snap()],
    });
    await expect(h.probe()).rejects.toThrow("connection refused");
    expect(h.reads.n).toBe(1); // only the pre-check read the pool
  });

  it("units pending and a recent success: ok without adding a query", async () => {
    const h = harness({
      query: () => Promise.resolve(),
      snapshots: [snap({ pending: 5, oldest_pending_ms: 2_000, last_success_age_ms: 500 })],
    });
    await expect(h.probe()).resolves.toBeUndefined();
    expect(h.query).not.toHaveBeenCalled();
    expect(h.onSaturated).not.toHaveBeenCalled(); // 2 s is not over 3 s
  });

  it("a query that does not answer in time reads ok on a recent success and logs saturation once per episode", async () => {
    const never = () => new Promise<void>(() => {});
    const saturated = snap({ pending: 9, oldest_pending_ms: 8_000, last_success_age_ms: 4_000 });
    const h = harness({
      query: never,
      snapshots: [
        snap({ pending: 0, last_success_age_ms: 60_000 }), // pre-check 1: query runs
        saturated, // after timeout 1
        snap({ pending: 0, last_success_age_ms: 60_000 }), // pre-check 2
        saturated, // after timeout 2 (same episode)
      ],
    });
    await expect(h.probe()).resolves.toBeUndefined();
    await expect(h.probe()).resolves.toBeUndefined();
    expect(h.onSaturated).toHaveBeenCalledTimes(1);
  });

  it("logs again when the pool recovers and then saturates a second time", async () => {
    let calls = 0;
    const query = () => (++calls === 2 ? Promise.resolve() : new Promise<void>(() => {}));
    const saturated = snap({ pending: 9, oldest_pending_ms: 8_000, last_success_age_ms: 4_000 });
    const idle = snap({ pending: 0, last_success_age_ms: 60_000 });
    const h = harness({
      query,
      snapshots: [idle, saturated, idle, idle, saturated],
    });
    await h.probe(); // episode 1 logs
    await h.probe(); // healthy: query answers, episode ends
    await h.probe(); // episode 2 logs again
    expect(h.onSaturated).toHaveBeenCalledTimes(2);
  });

  it("a query that does not answer and no success in 30 s is failed", async () => {
    const h = harness({
      query: () => new Promise<void>(() => {}),
      snapshots: [
        snap({ pending: 0, last_success_age_ms: null }),
        snap({ pending: 3, oldest_pending_ms: 40_000, last_success_age_ms: 45_000 }),
      ],
    });
    await expect(h.probe()).rejects.toThrow("no progress");
  });

  it("an abandoned query that rejects later does not surface", async () => {
    let reject!: (e: Error) => void;
    const h = harness({
      query: () => new Promise<void>((_, r) => { reject = r; }),
      snapshots: [snap({ last_success_age_ms: 60_000 }), snap({ last_success_age_ms: 1_000, pending: 1, oldest_pending_ms: 10 })],
    });
    await expect(h.probe()).resolves.toBeUndefined();
    const unhandled = vi.fn();
    process.once("unhandledRejection", unhandled);
    reject(new Error("late"));
    await new Promise((r) => setTimeout(r, 10));
    expect(unhandled).not.toHaveBeenCalled();
    process.removeListener("unhandledRejection", unhandled);
  });

  it("an unguarded environment or a larger pool keeps the query only", async () => {
    const off = harness({ query: () => Promise.reject(new Error("down")), snapshots: [snap()], guarded: false });
    await expect(off.probe()).rejects.toThrow("down");
    const big = harness({
      query: () => Promise.resolve(),
      snapshots: [snap({ max: 3, pending: 4, last_success_age_ms: 100 })],
    });
    await expect(big.probe()).resolves.toBeUndefined();
    expect(big.query).toHaveBeenCalledTimes(1);
  });
});
