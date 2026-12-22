// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/publishers`
 * Purpose: Node-local process metrics publisher (heap, RSS, event loop delay).
 * Scope: Bootstrap-only exception for node-internal data. Does not poll external sources.
 *   External source monitoring uses ingestion-core + Temporal. See data-streams.md.
 * Invariants:
 *   - PROCESS_HEALTH_ONLY: No external source polling from bootstrap
 * Side-effects: IO (Redis publish via NodeStreamPort; one info log per window)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/data-streams.md, @cogni/node-streams, bug.5520
 * @internal
 */

import { readFileSync } from "node:fs";
import {
  monitorEventLoopDelay,
  PerformanceObserver,
  performance,
} from "node:perf_hooks";
import type { NodeStreamPort, ProcessHealthEvent } from "@cogni/node-streams";
import type { Logger } from "pino";

import { EVENT_NAMES } from "@/shared/observability/events";

import { type CpuProfiler, createCpuProfiler } from "./cpu-profile";

const HEALTH_INTERVAL_MS = 60_000;

interface PublisherDeps {
  port: NodeStreamPort;
  streamKey: string;
  signal: AbortSignal;
  logger: Logger;
  environment: string;
  /** Test seam: the cgroup cpu.stat text, or null when unreadable. */
  readCpuStat?: () => string | null;
  /** Test seam: the bug.5283 CPU profiler. */
  cpuProfiler?: CpuProfiler;
}

/** bug.5283 — the container's CPU throttle counters, cumulative. */
export interface CgroupCpuStat {
  readonly source: "v2" | "v1";
  readonly throttledPeriods: number;
  readonly throttledMs: number;
}

/**
 * Parse a cgroup `cpu.stat`. v2 reports `throttled_usec`, v1 `throttled_time`
 * (ns); both report `nr_throttled`. Null when the counters are absent.
 */
export function parseCgroupCpuStat(text: string): CgroupCpuStat | null {
  const values = new Map<string, number>();
  for (const line of text.split("\n")) {
    const [key, raw] = line.trim().split(/\s+/);
    const value = Number(raw);
    if (key && Number.isFinite(value)) values.set(key, value);
  }
  const periods = values.get("nr_throttled");
  if (periods === undefined) return null;
  const usec = values.get("throttled_usec");
  if (usec !== undefined) {
    return { source: "v2", throttledPeriods: periods, throttledMs: usec / 1e3 };
  }
  const nsec = values.get("throttled_time");
  if (nsec !== undefined) {
    return { source: "v1", throttledPeriods: periods, throttledMs: nsec / 1e6 };
  }
  return null;
}

const CGROUP_CPU_STAT_PATHS = [
  "/sys/fs/cgroup/cpu.stat",
  "/sys/fs/cgroup/cpu/cpu.stat",
] as const;

function readCgroupCpuStatText(): string | null {
  for (const path of CGROUP_CPU_STAT_PATHS) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      // Not mounted here (local dev, tests): try the next path, then null.
    }
  }
  return null;
}

/**
 * Start process health publisher. Call once after container wiring.
 * Publishes heap/RSS/uptime/event-loop-delay every 60s, and logs the window's
 * event-loop delay max/p99 (bug.5520). The histogram resets each window so
 * both figures describe the last 60s, not process lifetime. The same line
 * carries the window's CPU time, GC pauses and container CPU-throttle delta
 * (bug.5283), so a stalled minute says whether the cause was synchronous work,
 * a GC pause, CPU throttling, or none of them (blocked on I/O).
 *
 * This is the ONLY acceptable bootstrap publisher pattern.
 * External sources (GitHub, Polymarket, etc.) flow through
 * ingestion-core + Temporal, not setInterval.
 */
export function startProcessHealthPublisher({
  port,
  streamKey,
  signal,
  logger,
  environment,
  readCpuStat: readCpuStatDep,
  cpuProfiler,
}: PublisherDeps): void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  signal.addEventListener("abort", () => histogram.disable());

  // bug.5283 — what the process was doing in a stalled minute, on the same
  // line as the stall: CPU time against wall time, GC pauses, container CPU
  // throttling. Observation only; it changes no read, write or timer.
  // Limits: window_elapsed_ms includes reporter lateness and the first line
  // covers ~0 ms; cpu_user + cpu_system can exceed wall time (helper threads);
  // a GC entry can be delivered after the window it happened in, so it lands in
  // the next line.
  let gcPauseTotalMs = 0;
  let gcPauseMaxMs = 0;
  let gcCount = 0;
  try {
    const gcObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        gcPauseTotalMs += entry.duration;
        gcPauseMaxMs = Math.max(gcPauseMaxMs, entry.duration);
        gcCount += 1;
      }
    });
    gcObserver.observe({ entryTypes: ["gc"] });
    signal.addEventListener("abort", () => gcObserver.disconnect());
  } catch {
    // GC entries unavailable on this runtime: the fields read 0, the rest stay.
  }
  // bug.5283 — where the CPU goes: one bounded capture per boot, one after a minute
  // whose event-loop max is over a second (rate-limited), each one log line.
  const profiler = cpuProfiler ?? createCpuProfiler({ logger });
  signal.addEventListener("abort", () => profiler.dispose());
  profiler.captureAtBoot();
  const readCpuStat = readCpuStatDep ?? readCgroupCpuStatText;
  let lastCpu = process.cpuUsage();
  let lastWallMs = performance.now();
  let lastThrottle: CgroupCpuStat | null = null;

  const publish = async () => {
    const eventLoopDelayMaxMs = Math.round(histogram.max / 1e6);
    const eventLoopDelayP99Ms = Math.round(histogram.percentile(99) / 1e6);
    histogram.reset();
    const nowMs = performance.now();
    const cpu = process.cpuUsage();
    const cpuUserMs = Math.round((cpu.user - lastCpu.user) / 1e3);
    const cpuSystemMs = Math.round((cpu.system - lastCpu.system) / 1e3);
    const elapsedMs = Math.round(nowMs - lastWallMs);
    lastCpu = cpu;
    lastWallMs = nowMs;
    let throttledPeriods: number | null = null;
    let throttledMs: number | null = null;
    let cgroupSource: "v2" | "v1" | null = null;
    try {
      const text = readCpuStat();
      const stat = text === null ? null : parseCgroupCpuStat(text);
      if (stat) {
        cgroupSource = stat.source;
        // A counter that moves backwards (cgroup reset, container restart
        // inside the same process) gives a null delta for that window, never
        // a negative one; the next window resumes from the new baseline.
        if (
          lastThrottle?.source === stat.source &&
          stat.throttledPeriods >= lastThrottle.throttledPeriods &&
          stat.throttledMs >= lastThrottle.throttledMs
        ) {
          throttledPeriods =
            stat.throttledPeriods - lastThrottle.throttledPeriods;
          throttledMs = Math.round(stat.throttledMs - lastThrottle.throttledMs);
        }
        lastThrottle = stat;
      }
    } catch {
      // The counters are best effort; the line still goes out.
    }
    const gcTotalMs = Math.round(gcPauseTotalMs);
    const gcMaxMs = Math.round(gcPauseMaxMs);
    const gcWindowCount = gcCount;
    gcPauseTotalMs = 0;
    gcPauseMaxMs = 0;
    gcCount = 0;
    logger.info(
      {
        event: EVENT_NAMES.PROCESS_EVENT_LOOP_DELAY,
        event_loop_delay_max_ms: eventLoopDelayMaxMs,
        event_loop_delay_p99_ms: eventLoopDelayP99Ms,
        window_ms: HEALTH_INTERVAL_MS,
        window_elapsed_ms: elapsedMs,
        cpu_user_ms: cpuUserMs,
        cpu_system_ms: cpuSystemMs,
        gc_pause_total_ms: gcTotalMs,
        gc_pause_max_ms: gcMaxMs,
        gc_count: gcWindowCount,
        cgroup_cpu_stat: cgroupSource,
        cgroup_throttled_periods: throttledPeriods,
        cgroup_throttled_ms: throttledMs,
      },
      "event loop delay"
    );
    profiler.onEventLoopMax(eventLoopDelayMaxMs);
    try {
      const mem = process.memoryUsage();
      const event: ProcessHealthEvent = {
        type: "process_health",
        timestamp: new Date().toISOString(),
        source: "process-metrics",
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        rssMb: Math.round(mem.rss / 1024 / 1024),
        uptimeSeconds: Math.round(process.uptime()),
        eventLoopDelayMs: eventLoopDelayP99Ms,
        environment,
      };
      const lastProfile = profiler.last();
      if (lastProfile) {
        event.cpuProfile = { ...lastProfile, top: [...lastProfile.top] };
      }
      await port.publish(streamKey, event);
    } catch (err) {
      logger.warn(
        { err, event: "publisher.process_health.error" },
        "Process health publish failed"
      );
    }
  };

  void publish();
  const id = setInterval(() => void publish(), HEALTH_INTERVAL_MS);
  signal.addEventListener("abort", () => clearInterval(id));
}
