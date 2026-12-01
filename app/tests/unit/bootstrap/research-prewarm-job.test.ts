// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/research-prewarm-job`
 * Purpose: Prove the recurring comparison-snapshot refresh (bug.5070): each
 *   tick lists the stale (wallet, interval) snapshot targets for the two fixed
 *   research wallets and refreshes exactly those, one at a time; a refresh that
 *   does not persist counts as failed; the cadence stays below the cache's
 *   fresh window; each tick logs a tick-scoped completion event (prod Loki
 *   proof); stop() halts future ticks.
 * Scope: Job wiring tests with the snapshot service + research-read-cache
 *   modules mocked and fake timers. No DB, no HTTP.
 * Invariants under test: RECURRING_COMPARISON_SNAPSHOTS, ONE_SHOT_BOOT_REST,
 *   SERIALIZED_PLIMIT_1, TICK_NO_OVERLAP (job docstring).
 * Side-effects: none (fake timers)
 * Links: src/bootstrap/jobs/research-prewarm.job.ts,
 *        src/features/wallet-analysis/server/comparison-snapshot-service.ts
 * @internal
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPARISON_PREWARM_POLL_MS,
  PREWARM_WALLETS,
  startResearchPrewarm,
} from "@/bootstrap/jobs/research-prewarm.job";
import {
  listStaleComparisonSnapshotTargets,
  refreshComparisonSnapshot,
} from "@/features/wallet-analysis/server/comparison-snapshot-service";
import {
  getBenchmarkSliceCached,
  getSnapshotSliceCached,
  getTargetOverlapSliceCached,
  RESEARCH_READ_FRESH_MS,
} from "@/features/wallet-analysis/server/research-read-cache";

vi.mock("@/features/wallet-analysis/server/research-read-cache", async () => {
  const actual = await vi.importActual<
    typeof import("@/features/wallet-analysis/server/research-read-cache")
  >("@/features/wallet-analysis/server/research-read-cache");
  return {
    RESEARCH_READ_FRESH_MS: actual.RESEARCH_READ_FRESH_MS,
    getSnapshotSliceCached: vi.fn(async () => ({ kind: "ok", value: {} })),
    getBenchmarkSliceCached: vi.fn(async () => ({ kind: "ok", value: {} })),
    getTargetOverlapSliceCached: vi.fn(async () => ({})),
  };
});

vi.mock(
  "@/features/wallet-analysis/server/comparison-snapshot-service",
  () => ({
    listStaleComparisonSnapshotTargets: vi.fn(),
    refreshComparisonSnapshot: vi.fn(),
  })
);

const listMock = vi.mocked(listStaleComparisonSnapshotTargets);
const refreshMock = vi.mocked(refreshComparisonSnapshot);
const snapshotMock = vi.mocked(getSnapshotSliceCached);
const benchmarkMock = vi.mocked(getBenchmarkSliceCached);
const overlapMock = vi.mocked(getTargetOverlapSliceCached);

const RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const SWISSTONY = "0x204f72f35326db932158cba6adff0b9a1da95e14";

const STALE_TARGETS = [
  { address: RN1, interval: "1D" as const },
  { address: SWISSTONY, interval: "1D" as const },
  { address: RN1, interval: "ALL" as const },
];

function makeLogger() {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

/** The (address, interval) pairs the refresh was invoked with. */
function refreshCalls(): Array<[string, string]> {
  return refreshMock.mock.calls.map((call) => [call[1], call[2]]);
}

describe("research prewarm job: recurring comparison snapshot refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    listMock.mockResolvedValue(STALE_TARGETS);
    refreshMock.mockResolvedValue({ status: "written", computeMs: 5 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("cadence is below the cache fresh window", () => {
    expect(COMPARISON_PREWARM_POLL_MS).toBeLessThan(RESEARCH_READ_FRESH_MS);
  });

  it("boot pass lists stale targets for the two fixed wallets, refreshes each, plus the one-shot entries", async () => {
    const stop = startResearchPrewarm({
      db: {} as never,
      logger: makeLogger() as never,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(listMock).toHaveBeenCalledTimes(1);
    expect(listMock.mock.calls[0]?.[1]).toEqual({
      fixedAddresses: [RN1, SWISSTONY],
    });
    expect(refreshCalls()).toEqual(
      STALE_TARGETS.map((t) => [t.address, t.interval])
    );
    // One-shot boot entries fire once each (ONE_SHOT_BOOT_REST).
    expect(overlapMock).toHaveBeenCalledTimes(1);
    expect(snapshotMock).toHaveBeenCalledTimes(PREWARM_WALLETS.length);
    expect(benchmarkMock).toHaveBeenCalledTimes(PREWARM_WALLETS.length);
    stop();
  });

  it("each tick refreshes only what is stale at that moment and never re-runs the one-shot entries", async () => {
    const stop = startResearchPrewarm({
      db: {} as never,
      logger: makeLogger() as never,
    });
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();

    // Next tick: only RN1 ALL is still stale.
    listMock.mockResolvedValueOnce([{ address: RN1, interval: "ALL" }]);
    refreshMock.mockResolvedValue({ status: "written", computeMs: 5 });
    await vi.advanceTimersByTimeAsync(COMPARISON_PREWARM_POLL_MS);
    expect(refreshCalls()).toEqual([[RN1, "ALL"]]);
    expect(overlapMock).not.toHaveBeenCalled();
    expect(snapshotMock).not.toHaveBeenCalled();
    expect(benchmarkMock).not.toHaveBeenCalled();

    // Nothing stale: the tick lists but computes nothing.
    listMock.mockResolvedValueOnce([]);
    await vi.advanceTimersByTimeAsync(COMPARISON_PREWARM_POLL_MS);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    stop();
  });

  it("refreshes run one at a time (SERIALIZED_PLIMIT_1)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    refreshMock.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return { status: "written", computeMs: 10 };
    });
    const stop = startResearchPrewarm({
      db: {} as never,
      logger: makeLogger() as never,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshMock).toHaveBeenCalledTimes(STALE_TARGETS.length);
    expect(maxInFlight).toBe(1);
    stop();
  });

  it("a refresh that does not persist is logged as failed, not ok", async () => {
    refreshMock.mockResolvedValue({
      status: "not_persisted",
      computeMs: 9,
      reason: "wallet_budget_exceeded",
    });
    const logger = makeLogger();
    const stop = startResearchPrewarm({
      db: {} as never,
      logger: logger as never,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "poly.research-prewarm.entry_failed",
        entry: `comparison-snapshot:${RN1}:1D`,
      }),
      expect.any(String)
    );
    stop();
  });

  it("each tick logs a tick-scoped completion event (prod Loki proof the loop is alive)", async () => {
    const logger = makeLogger();
    const stop = startResearchPrewarm({
      db: {} as never,
      logger: logger as never,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.info).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "poly.research-prewarm.tick_complete" }),
      expect.any(String)
    );

    await vi.advanceTimersByTimeAsync(COMPARISON_PREWARM_POLL_MS);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "poly.research-prewarm.tick_complete",
        ok: STALE_TARGETS.length,
        failed: 0,
      }),
      expect.any(String)
    );
    stop();
  });

  it("a failing target listing logs and does not throw out of the tick", async () => {
    listMock.mockRejectedValue(new Error("relation does not exist"));
    const logger = makeLogger();
    const stop = startResearchPrewarm({
      db: {} as never,
      logger: logger as never,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "poly.research-prewarm.snapshot_list_failed",
      }),
      expect.any(String)
    );
    expect(refreshMock).not.toHaveBeenCalled();
    stop();
  });

  it("stop() halts future ticks", async () => {
    const stop = startResearchPrewarm({
      db: {} as never,
      logger: makeLogger() as never,
    });
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();

    stop();
    await vi.advanceTimersByTimeAsync(COMPARISON_PREWARM_POLL_MS * 3);
    expect(listMock).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("a tick still running when the next fires is skipped (TICK_NO_OVERLAP)", async () => {
    // Make every refresh hang until released.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    refreshMock.mockImplementation(async () => {
      await gate;
      return { status: "written", computeMs: 1 };
    });

    const logger = makeLogger();
    const stop = startResearchPrewarm({
      db: {} as never,
      logger: logger as never,
    });
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();

    // First tick starts (hangs); second interval fire must skip, not stack.
    await vi.advanceTimersByTimeAsync(COMPARISON_PREWARM_POLL_MS * 2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "poly.research-prewarm.tick_skipped_running",
      }),
      expect.any(String)
    );
    release();
    stop();
  });
});
