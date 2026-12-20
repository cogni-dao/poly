// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/lib/paper-sidecar-readiness`
 * Purpose: bug.5235 — the boot probe latches ready on the paper sidecar's first 200, only in paper mode, and never unlatches.
 * Scope: Probe and latch only; fetch and sleep are fakes.
 * Links: app/src/lib/paper-sidecar-readiness.ts
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  _resetPaperSidecarReadinessForTest,
  getPaperSidecarReadiness,
  resolvePaperSidecarProbeConfig,
  runPaperSidecarBootProbe,
} from "@/lib/paper-sidecar-readiness";

const log = { info: vi.fn() };

describe("paper sidecar boot readiness (bug.5235)", () => {
  beforeEach(() => {
    _resetPaperSidecarReadinessForTest();
    log.info.mockClear();
  });

  it("is required only in the sidecar envs with a sidecar URL", () => {
    const url = "http://paper-trader:9100/";
    for (const env of ["candidate-a", "preview"]) {
      expect(
        resolvePaperSidecarProbeConfig({ DEPLOY_ENVIRONMENT: env, PAPER_SIDECAR_URL: url }),
      ).toEqual({ url: "http://paper-trader:9100" });
    }
    expect(
      resolvePaperSidecarProbeConfig({ DEPLOY_ENVIRONMENT: "production", PAPER_SIDECAR_URL: url }),
    ).toEqual({ url: null });
    expect(resolvePaperSidecarProbeConfig({ PAPER_SIDECAR_URL: url })).toEqual({ url: null });
    expect(resolvePaperSidecarProbeConfig({ DEPLOY_ENVIRONMENT: "candidate-a" })).toEqual({
      url: null,
    });
  });

  it("a live pod never requires the sidecar", async () => {
    const fetch = vi.fn();
    await runPaperSidecarBootProbe({ url: null }, { fetch, log });
    expect(fetch).not.toHaveBeenCalled();
    expect(getPaperSidecarReadiness()).toEqual({ required: false, seen: false });
  });

  it("stays not-seen through refused connections, then latches on the first 200", async () => {
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw new TypeError("fetch failed");
      if (calls === 3) return new Response("", { status: 503 });
      return new Response("{}", { status: 200 });
    });
    const seenDuring: boolean[] = [];
    const sleep = vi.fn(async () => {
      seenDuring.push(getPaperSidecarReadiness().seen);
    });

    await runPaperSidecarBootProbe(
      { url: "http://paper-trader:9100" },
      { fetch: fetch as never, sleep, log, now: () => 0 },
    );

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls[0]?.[0]).toBe("http://paper-trader:9100/version");
    expect(seenDuring).toEqual([false, false, false]);
    expect(getPaperSidecarReadiness()).toEqual({ required: true, seen: true });
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[0]).toMatchObject({
      event: "adapter.paper_sidecar.boot_ready",
      attempts: 4,
    });
  });
});
