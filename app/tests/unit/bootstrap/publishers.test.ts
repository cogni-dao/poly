// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/publishers`
 * Purpose: Unit tests for startProcessHealthPublisher — event shape, error handling, abort.
 * Scope: Mocked NodeStreamPort and logger. No real Redis, no real timers.
 * Invariants:
 *   - PROCESS_HEALTH_ONLY: Publisher produces only ProcessHealthEvent
 * Side-effects: none (mocked port + fake timers)
 * Links: src/bootstrap/publishers.ts
 * @internal
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  parseCgroupCpuStat,
  startProcessHealthPublisher,
} from "@/bootstrap/publishers";
import { EVENT_NAMES } from "@/shared/observability/events";

// bug.5283: these tests read the event-loop line; the profiler has its own tests.
const NO_PROFILER = {
  last: () => null,
  captureAtBoot() {},
  onEventLoopMax() {},
  dispose() {},
};

function createMockPort() {
  return {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn(),
    streamLength: vi.fn(),
  };
}

function createMockLogger() {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
    level: "info" as const,
  };
}

describe("startProcessHealthPublisher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("publishes ProcessHealthEvent immediately on start", async () => {
    const port = createMockPort();
    const logger = createMockLogger();
    const controller = new AbortController();

    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: logger as never,
      environment: "test",
      cpuProfiler: NO_PROFILER,
    });

    // Flush the immediate void publish()
    await vi.advanceTimersByTimeAsync(0);

    expect(port.publish).toHaveBeenCalledTimes(1);
    const firstCall = port.publish.mock.calls[0];
    if (!firstCall) throw new Error("expected publish call");
    const event = firstCall[1];

    expect(event.type).toBe("process_health");
    expect(event.source).toBe("process-metrics");
    expect(event.environment).toBe("test");
    expect(typeof event.timestamp).toBe("string");
    expect(event.heapUsedMb).toBeGreaterThan(0);
    expect(event.rssMb).toBeGreaterThan(0);
    expect(typeof event.uptimeSeconds).toBe("number");
    expect(typeof event.eventLoopDelayMs).toBe("number");

    controller.abort();
  });

  it("logs the window event-loop delay max once per 60s (bug.5520)", async () => {
    const port = createMockPort();
    const logger = createMockLogger();
    const controller = new AbortController();

    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: logger as never,
      environment: "test",
      cpuProfiler: NO_PROFILER,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(logger.info).toHaveBeenCalledTimes(1);
    const fields = logger.info.mock.calls[0]?.[0];
    expect(fields).toMatchObject({
      event: EVENT_NAMES.PROCESS_EVENT_LOOP_DELAY,
      window_ms: 60_000,
    });
    expect(typeof fields.event_loop_delay_max_ms).toBe("number");
    expect(typeof fields.event_loop_delay_p99_ms).toBe("number");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(logger.info).toHaveBeenCalledTimes(2);

    controller.abort();
  });

  it("starts the boot capture once, reports each window's event-loop max to the profiler, and disposes on abort (bug.5283)", async () => {
    const port = createMockPort();
    const logger = createMockLogger();
    const controller = new AbortController();
    const profiler = {
      captureAtBoot: vi.fn(),
      onEventLoopMax: vi.fn(),
      dispose: vi.fn(),
    };

    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: logger as never,
      environment: "test",
      cpuProfiler: profiler,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(profiler.captureAtBoot).toHaveBeenCalledTimes(1);
    expect(profiler.onEventLoopMax).toHaveBeenCalledTimes(1);
    const line = logger.info.mock.calls[0]?.[0];
    expect(profiler.onEventLoopMax).toHaveBeenLastCalledWith(
      line.event_loop_delay_max_ms
    );
    // After the line that reports the same window.
    expect(logger.info.mock.invocationCallOrder[0]).toBeLessThan(
      profiler.onEventLoopMax.mock.invocationCallOrder[0] as number
    );

    await vi.advanceTimersByTimeAsync(60_000);
    expect(profiler.captureAtBoot).toHaveBeenCalledTimes(1);
    expect(profiler.onEventLoopMax).toHaveBeenCalledTimes(2);

    expect(profiler.dispose).not.toHaveBeenCalled();
    controller.abort();
    expect(profiler.dispose).toHaveBeenCalledTimes(1);
  });

  it("publishes again after 60s interval", async () => {
    const port = createMockPort();
    const logger = createMockLogger();
    const controller = new AbortController();

    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: logger as never,
      environment: "test",
      cpuProfiler: NO_PROFILER,
    });

    await vi.advanceTimersByTimeAsync(0); // initial publish
    expect(port.publish).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000); // 60s later
    expect(port.publish).toHaveBeenCalledTimes(2);

    controller.abort();
  });

  it("logs warning and continues on publish error", async () => {
    const port = createMockPort();
    port.publish.mockRejectedValueOnce(new Error("Redis down"));
    const logger = createMockLogger();
    const controller = new AbortController();

    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: logger as never,
      environment: "test",
      cpuProfiler: NO_PROFILER,
    });

    await vi.advanceTimersByTimeAsync(0); // initial publish (fails)
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const firstWarn = logger.warn.mock.calls[0];
    if (!firstWarn) throw new Error("expected warn call");
    expect(firstWarn[0]).toHaveProperty("err");

    // Next interval still fires
    port.publish.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(port.publish).toHaveBeenCalledTimes(2);

    controller.abort();
  });

  it("stops interval on abort signal", async () => {
    const port = createMockPort();
    const logger = createMockLogger();
    const controller = new AbortController();

    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: logger as never,
      environment: "test",
      cpuProfiler: NO_PROFILER,
    });

    await vi.advanceTimersByTimeAsync(0); // initial
    controller.abort();

    await vi.advanceTimersByTimeAsync(120_000); // two intervals
    // Should still be 1 (initial only, no interval fires after abort)
    expect(port.publish).toHaveBeenCalledTimes(1);
  });
});

describe("parseCgroupCpuStat (bug.5283)", () => {
  it("reads cgroup v2 throttle counters in ms", () => {
    expect(
      parseCgroupCpuStat(
        "usage_usec 100\nnr_periods 50\nnr_throttled 7\nthrottled_usec 2500000\n"
      )
    ).toEqual({ source: "v2", throttledPeriods: 7, throttledMs: 2500 });
  });

  it("reads cgroup v1 throttle counters (ns) in ms", () => {
    expect(
      parseCgroupCpuStat("nr_periods 50\nnr_throttled 3\nthrottled_time 4000000\n")
    ).toEqual({ source: "v1", throttledPeriods: 3, throttledMs: 4 });
  });

  it("is null when the counters are absent", () => {
    expect(parseCgroupCpuStat("usage_usec 100\n")).toBeNull();
    expect(parseCgroupCpuStat("")).toBeNull();
  });
});

describe("process health stall attribution fields (bug.5283)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("puts CPU, GC and wall time on the event-loop line and the throttle delta from the second window", async () => {
    const port = createMockPort();
    const logger = createMockLogger();
    const controller = new AbortController();
    const stats = [
      "nr_periods 10\nnr_throttled 2\nthrottled_usec 1000000\n",
      "nr_periods 20\nnr_throttled 5\nthrottled_usec 4500000\n",
    ];
    let reads = 0;
    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: logger as never,
      environment: "test",
      cpuProfiler: NO_PROFILER,
      readCpuStat: () => stats[Math.min(reads++, stats.length - 1)] ?? null,
    });

    await vi.advanceTimersByTimeAsync(0);
    const first = logger.info.mock.calls[0]?.[0];
    expect(first).toMatchObject({
      event: EVENT_NAMES.PROCESS_EVENT_LOOP_DELAY,
      cgroup_cpu_stat: "v2",
      cgroup_throttled_periods: null,
      cgroup_throttled_ms: null,
    });
    for (const key of [
      "window_elapsed_ms",
      "cpu_user_ms",
      "cpu_system_ms",
      "gc_pause_total_ms",
      "gc_pause_max_ms",
      "gc_count",
    ]) {
      expect(typeof first[key]).toBe("number");
    }

    await vi.advanceTimersByTimeAsync(60_000);
    const second = logger.info.mock.calls[1]?.[0];
    expect(second).toMatchObject({
      cgroup_cpu_stat: "v2",
      cgroup_throttled_periods: 3,
      cgroup_throttled_ms: 3500,
    });

    controller.abort();
  });

  it("still logs the line when the cgroup counters are unreadable or throw", async () => {
    const port = createMockPort();
    const logger = createMockLogger();
    const controller = new AbortController();
    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: logger as never,
      environment: "test",
      cpuProfiler: NO_PROFILER,
      readCpuStat: () => {
        throw new Error("no cgroup here");
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.info.mock.calls[0]?.[0]).toMatchObject({
      event: EVENT_NAMES.PROCESS_EVENT_LOOP_DELAY,
      cgroup_cpu_stat: null,
      cgroup_throttled_ms: null,
    });
    controller.abort();
  });

  it("carries the newest cpu capture on the process_health event, and omits it before the first", async () => {
    const summary = {
      trigger: "boot" as const,
      at: "2026-12-22T12:00:00.000Z",
      window_ms: 45_000,
      samples: 9000,
      total_ms: 45_000,
      top: [{ frame: "hot app/x.ts:10", self_ms: 900, pct: 2 }],
    };
    let current: typeof summary | null = null;
    const port = createMockPort();
    const controller = new AbortController();
    startProcessHealthPublisher({
      port: port as never,
      streamKey: "node:test:events",
      signal: controller.signal,
      logger: createMockLogger() as never,
      environment: "test",
      cpuProfiler: { ...NO_PROFILER, last: () => current },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(port.publish.mock.calls[0]?.[1]).not.toHaveProperty("cpuProfile");
    current = summary;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(port.publish.mock.calls[1]?.[1]).toMatchObject({
      type: "process_health",
      cpuProfile: summary,
    });
    controller.abort();
  });
});
