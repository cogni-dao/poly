// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@/lib/paper-sidecar-readiness`
 * Purpose: A paper-mode pod is not ready until its paper sidecar has answered once
 *   since boot (bug.5235), so deploy qualification never calls a sidecar that is not
 *   listening yet.
 * Scope: Boot-time background probe + a cached, IO-free latch read for `/readyz`.
 *   Holds no bootstrap/container wiring (dep-cruiser forbids instrumentation → bootstrap);
 *   same shape as `@/lib/egress-geoblock`.
 * Invariants:
 *   - SIDECAR_ENVS_ONLY: required only when `DEPLOY_ENVIRONMENT` is candidate-a or
 *     preview (the envs `.cogni/repo-spec.yaml` deploys the paper-trader companion to)
 *     and `PAPER_SIDECAR_URL` is set. Production never waits. `PAPER_ENFORCE_MODE` is
 *     deliberately not read (declared but unread, see server-env.ts).
 *   - READYZ_READS_THE_LATCH: `/readyz` reads the latch only; the probe does the IO.
 *   - STICKY: the first 200 from `GET <url>/version` sets the latch for the life of the
 *     process. A later sidecar failure never clears it.
 *   - NO_APP_DEADLINE: the probe polls until it succeeds; the operator's boot window decides.
 * Side-effects: one background polling loop per process until the first 200; one log line.
 * Links: https://poly.cognidao.org/knowledge/poly-qualification-failure-diagnostics, https://poly.cognidao.org/work/items/bug.5235
 * @internal
 */

import pino from "pino";

const POLL_INTERVAL_MS = 500;
/** Mirrors the paper-trader service's `envs` in `.cogni/repo-spec.yaml`. */
const SIDECAR_ENVS = new Set(["candidate-a", "preview"]);
const REQUEST_TIMEOUT_MS = 1_000;

export interface PaperSidecarReadiness {
  /** The pod must see the sidecar answer before it is ready. */
  required: boolean;
  /** The sidecar has answered 200 at least once since boot. */
  seen: boolean;
}

export interface PaperSidecarProbeConfig {
  url: string | null;
}

const store = globalThis as typeof globalThis & {
  __polyPaperSidecarReadiness?: { state: PaperSidecarReadiness };
};
const latch = (store.__polyPaperSidecarReadiness ??= {
  state: { required: false, seen: false },
});

export function getPaperSidecarReadiness(): PaperSidecarReadiness {
  return { ...latch.state };
}

/** Reset module state between tests. */
export function _resetPaperSidecarReadinessForTest(): void {
  latch.state = { required: false, seen: false };
}

/** Resolve straight from process.env (this runs before the env framework). */
export function resolvePaperSidecarProbeConfig(
  env: Partial<NodeJS.ProcessEnv>,
): PaperSidecarProbeConfig {
  const url = env.PAPER_SIDECAR_URL?.trim();
  const sidecarEnv = SIDECAR_ENVS.has(env.DEPLOY_ENVIRONMENT ?? "");
  return { url: sidecarEnv && url ? url.replace(/\/+$/, "") : null };
}

/**
 * Poll the sidecar until it answers 200 once, then latch ready. Call once at boot,
 * fire-and-forget. A no-op when the pod is not in paper mode.
 */
export async function runPaperSidecarBootProbe(
  config: PaperSidecarProbeConfig,
  deps: {
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    log?: Pick<pino.Logger, "info">;
  } = {},
): Promise<void> {
  if (!config.url) return;
  latch.state = { required: true, seen: false };
  const doFetch = deps.fetch ?? fetch;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? pino({ name: "paper-sidecar-readiness" });
  const started = now();
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      const res = await doFetch(`${config.url}/version`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 200) {
        latch.state = { required: true, seen: true };
        log.info(
          {
            event: "adapter.paper_sidecar.boot_ready",
            wait_ms: now() - started,
            attempts,
          },
          "adapter.paper_sidecar.boot_ready",
        );
        return;
      }
    } catch {
      // Not listening yet (refused connection, timeout): keep polling.
    }
    await sleep(POLL_INTERVAL_MS);
  }
}
