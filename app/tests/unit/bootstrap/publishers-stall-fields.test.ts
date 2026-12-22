// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/publishers-stall-fields`
 * Purpose: bug.5283 — the CPU, GC and wall-time fields on the event-loop delay line have the right units and reset each window.
 * Scope: Mocked GC observer, mocked process.cpuUsage, fake timers. No real Redis.
 * Side-effects: none
 * Links: src/bootstrap/publishers.ts
 * @internal
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startProcessHealthPublisher } from "@/bootstrap/publishers";

const gc = vi.hoisted(() => ({
  callback: null as null | ((list: { getEntries(): { duration: number }[] }) => void),
}));

vi.mock("node:perf_hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:perf_hooks")>();
  class FakeObserver {
    constructor(
      cb: (list: { getEntries(): { duration: number }[] }) => void
    ) {
      gc.callback = cb;
    }
    observe() {}
    disconnect() {}
  }
  // Fake timers do not move node's performance clock; follow the faked Date.
  const fakeClock = { ...actual.performance, now: () => Date.now() };
  return {
    ...actual,
    performance: fakeClock,
    PerformanceObserver: FakeObserver,
  };
});

// bug.5283: these tests read the event-loop line; the profiler has its own tests.
const NO_PROFILER = {
  last: () => null,
  captureAtBoot() {},
  onEventLoopMax() {},
  dispose() {},
};

function setup(readCpuStat?: () => string | null) {
  const port = {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn(),
    streamLength: vi.fn(),
  };
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
    level: "info" as const,
  };
  const controller = new AbortController();
  startProcessHealthPublisher({
    port: port as never,
    streamKey: "node:test:events",
    signal: controller.signal,
    logger: logger as never,
    environment: "test",
    cpuProfiler: NO_PROFILER,
    ...(readCpuStat ? { readCpuStat } : {}),
  });
  return { logger, controller };
}

describe("event-loop delay line stall fields (bug.5283)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reports CPU ms, wall ms and GC totals per window, and resets them", async () => {
    let user = 0;
    let system = 0;
    vi.spyOn(process, "cpuUsage").mockImplementation(() => ({ user, system }));
    const { logger, controller } = setup();
    await vi.advanceTimersByTimeAsync(0);

    user = 5_000_000; // 5 s of user CPU in the next window, in microseconds
    system = 1_500_000;
    gc.callback?.({ getEntries: () => [{ duration: 40 }, { duration: 120.4 }] });
    await vi.advanceTimersByTimeAsync(60_000);
    const second = logger.info.mock.calls[1]?.[0];
    expect(second.cpu_user_ms).toBe(5000);
    expect(second.cpu_system_ms).toBe(1500);
    expect(second.window_elapsed_ms).toBe(60_000);
    expect(second.gc_pause_total_ms).toBe(160);
    expect(second.gc_pause_max_ms).toBe(120);
    expect(second.gc_count).toBe(2);

    await vi.advanceTimersByTimeAsync(60_000);
    const third = logger.info.mock.calls[2]?.[0];
    expect(third.cpu_user_ms).toBe(0);
    expect(third.gc_pause_total_ms).toBe(0);
    expect(third.gc_count).toBe(0);
    controller.abort();
  });

  it("gives no throttle delta when the counter goes backwards, then resumes from the new value", async () => {
    const reads = [
      "nr_throttled 10\nthrottled_usec 9000000\n",
      "nr_throttled 1\nthrottled_usec 100000\n",
      "nr_throttled 3\nthrottled_usec 600000\n",
    ];
    let i = 0;
    const { logger, controller } = setup(() => reads[i++] ?? null);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logger.info.mock.calls[1]?.[0]).toMatchObject({
      cgroup_throttled_periods: null,
      cgroup_throttled_ms: null,
    });
    expect(logger.info.mock.calls[2]?.[0]).toMatchObject({
      cgroup_throttled_periods: 2,
      cgroup_throttled_ms: 500,
    });
    controller.abort();
  });

  it("reports null counters when cpu.stat is missing or unparsable", async () => {
    const { logger, controller } = setup(() => "not a cpu.stat");
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.info.mock.calls[0]?.[0]).toMatchObject({
      cgroup_cpu_stat: null,
      cgroup_throttled_periods: null,
      cgroup_throttled_ms: null,
    });
    controller.abort();
  });
});
