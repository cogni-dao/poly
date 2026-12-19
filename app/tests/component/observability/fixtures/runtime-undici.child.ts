// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/component/observability/fixtures/runtime-undici.child`
 * Purpose: Child process for polymarket-http-diagnostics.int.test.ts. Drives `fetch` and the global `WebSocket` through Node's bundled
 *   undici (the production runtime). Vitest's setup installs the npm `undici` Agent as the global dispatcher in the test process, so the
 *   bundled runtime is only reachable from a clean process.
 * Scope: Test fixture. argv: <server port> <closed port>. Prints one JSON line: the runtime undici version and per-scenario counter deltas.
 * Side-effects: IO (loopback HTTP and WebSocket), stdout
 * Links: src/shared/observability/server/polymarket-http-diagnostics.ts, work/items/task.1791071155
 * @internal
 */

import { polyPolymarketHttpResponsesTotal } from "../../../../src/shared/observability/server/metrics";
import { startPolymarketHttpDiagnostics } from "../../../../src/shared/observability/server/polymarket-http-diagnostics";

const [port, closedPort] = process.argv.slice(2);

async function snapshot(): Promise<Map<string, number>> {
  const { values } = await polyPolymarketHttpResponsesTotal.get();
  return new Map(
    values.map((v) => [`${v.labels.api}|${v.labels.status_class}`, v.value])
  );
}

async function measure(
  run: () => Promise<unknown>
): Promise<Record<string, number>> {
  const before = await snapshot();
  await run();
  await new Promise((r) => setTimeout(r, 50));
  const out: Record<string, number> = {};
  for (const [k, v] of await snapshot()) {
    const d = v - (before.get(k) ?? 0);
    if (d !== 0) out[k] = d;
  }
  return out;
}

function openWebSocket(url: string): Promise<"open" | "error"> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    ws.onopen = () => {
      ws.close();
      resolve("open");
    };
    ws.onerror = () => resolve("error");
  });
}

async function main(): Promise<void> {
  startPolymarketHttpDiagnostics({
    hostMap: new Map([["127.0.0.1", "clob.polymarket.com"]]),
  });
  const results: Record<string, unknown> = {};
  const outcome: Record<string, string> = {};
  results.fetch = await measure(async () => {
    await (await fetch(`http://127.0.0.1:${port}/503`)).text();
  });
  results.open = await measure(async () => {
    outcome.open = await openWebSocket(`ws://127.0.0.1:${port}/ws`);
  });
  results.refuse = await measure(async () => {
    outcome.refuse = await openWebSocket(`ws://127.0.0.1:${port}/refuse`);
  });
  results.unreachable = await measure(async () => {
    outcome.unreachable = await openWebSocket(
      `ws://127.0.0.1:${closedPort}/ws`
    );
  });
  results.ignored = await measure(async () => {
    outcome.ignored = await openWebSocket(`ws://localhost:${port}/ws`);
  });
  process.stdout.write(
    `${JSON.stringify({ undici: process.versions.undici, outcome, results })}\n`
  );
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    process.stderr.write(`${String(error)}\n`);
    process.exit(1);
  }
);
