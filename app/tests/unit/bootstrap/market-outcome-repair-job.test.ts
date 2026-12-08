// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/market-outcome-repair-job`
 * Purpose: Prove the bug.5086 repair schedule: a bounded first pass, a
 *   follow-up pass after the old leader retires, no follow-up once leadership
 *   is lost or the job is stopped, and a hung first pass never blocks boot.
 * Scope: Unit — fake timers and a scripted db.execute; no Postgres.
 * Side-effects: none
 * Links: src/bootstrap/jobs/market-outcome-repair.job.ts
 * @internal
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMarketOutcomeRepairJob } from "@/bootstrap/jobs/market-outcome-repair.job";

function makeLogger() {
  const info = vi.fn();
  const warn = vi.fn();
  const logger = { child: () => logger, info, warn, error: vi.fn() };
  return { logger, info, warn };
}

/** Every call answers `matched` (count) then no rows (no UPDATE needed at 0). */
function countingDb() {
  const execute = vi.fn(async () => ({ rows: [{ matched: 0 }] }));
  return { db: { execute }, execute };
}

describe("startMarketOutcomeRepairJob", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs a boot pass now and a follow-up pass after the delay, each logged with its pass", async () => {
    const { db, execute } = countingDb();
    const { logger, info } = makeLogger();
    await startMarketOutcomeRepairJob({
      db: db as never,
      logger: logger as never,
      isCurrent: () => true,
      followupDelayMs: 1_000,
    });
    expect(execute).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(execute).toHaveBeenCalledTimes(2);
    const passes = info.mock.calls.map(([fields]) => fields.pass);
    expect(passes).toEqual(["boot", "followup"]);
    expect(info.mock.calls[1]?.[0]).toMatchObject({ matched: 0, updated: 0 });
  });

  it("skips the follow-up when leadership was lost", async () => {
    const { db, execute } = countingDb();
    const { logger } = makeLogger();
    let current = true;
    await startMarketOutcomeRepairJob({
      db: db as never,
      logger: logger as never,
      isCurrent: () => current,
      followupDelayMs: 1_000,
    });
    current = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("clears the follow-up timer on stop", async () => {
    const { db, execute } = countingDb();
    const { logger } = makeLogger();
    const stop = await startMarketOutcomeRepairJob({
      db: db as never,
      logger: logger as never,
      isCurrent: () => true,
      followupDelayMs: 1_000,
    });
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("abandons a hung first pass after the timeout and still resolves", async () => {
    const db = { execute: () => new Promise(() => undefined) };
    const { logger, warn } = makeLogger();
    const started = startMarketOutcomeRepairJob({
      db: db as never,
      logger: logger as never,
      isCurrent: () => true,
      firstPassTimeoutMs: 60_000,
      followupDelayMs: 1_000_000,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const stop = await started;
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "timeout", pass: "boot" }),
      expect.any(String)
    );
    stop();
  });
});
