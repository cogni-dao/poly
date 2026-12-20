// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/component/observability/polymarket-http-diagnostics.int.test`
 * Purpose: Prove the process-level Polymarket response counter (task.1791071155) sees every client Poly uses — real `fetch`, ky (the copy
 *   `@polymarket/client` resolves), axios (the copy `@polymarket/clob-client-v2` resolves) and the global `WebSocket` handshake — through the
 *   real diagnostics channels against a loopback server. The host-map seam classifies the loopback host as `clob.polymarket.com`; any other
 *   host must be ignored.
 * Scope: Real Node HTTP stack and diagnostics channels; no MockAgent, no network beyond loopback. The WebSocket handshake runs in a child
 *   process on Node's bundled undici, because tests/setup.ts installs the npm `undici` Agent as this process's global dispatcher.
 * Invariants: each status class and a transport error count once per response; a WebSocket handshake counts once (101 → 2xx); the label
 *   set is closed; the runtime carries undici >= 7.30.0.
 * Side-effects: IO (loopback HTTP server, one child process)
 * Links: src/shared/observability/server/polymarket-http-diagnostics.ts, work/items/task.1791071155
 * @public
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { polyPolymarketHttpResponsesTotal } from "@/shared/observability/server/metrics";
import {
  POLYMARKET_HTTP_APIS,
  POLYMARKET_HTTP_STATUS_CLASSES,
  polymarketApiOf,
  polymarketStatusClassOf,
  startPolymarketHttpDiagnostics,
} from "@/shared/observability/server/polymarket-http-diagnostics";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CHILD = fileURLToPath(
  new URL("./fixtures/runtime-undici.child.ts", import.meta.url)
);

type Snapshot = Map<string, number>;
const key = (labels: Record<string, unknown>) =>
  `${labels.api}|${labels.status_class}`;

async function snapshot(): Promise<Snapshot> {
  const { values } = await polyPolymarketHttpResponsesTotal.get();
  return new Map(values.map((v) => [key(v.labels), v.value]));
}

/** Non-zero counter deltas while `run` executes, keyed `api|status_class`. */
async function measure(
  run: () => Promise<unknown>
): Promise<Record<string, number>> {
  const before = await snapshot();
  await run();
  // Let late diagnostics (an error after headers) land before reading.
  await new Promise((r) => setTimeout(r, 50));
  const out: Record<string, number> = {};
  for (const [k, v] of await snapshot()) {
    const d = v - (before.get(k) ?? 0);
    if (d !== 0) out[k] = d;
  }
  return out;
}

let server: http.Server;
const upgraded = new Set<{ destroy(): void }>();
let port: number;
let closedPort: number;
let stop: (() => void) | undefined;
let axios: {
  get(url: string, config?: Record<string, unknown>): Promise<unknown>;
};
let ky: {
  get(
    url: string,
    options?: Record<string, unknown>
  ): { text(): Promise<string> };
};

const polymarket = () => `http://127.0.0.1:${port}`;
const ignored = () => `http://localhost:${port}`;

function versionAtLeast(version: string, min: readonly number[]): boolean {
  const parts = version.split(".").map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < min.length; i++) {
    const a = parts[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/reset") {
      res.writeHead(200, { "content-length": "100" });
      res.write("x");
      setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    const status = Number(req.url?.slice(1)) || 200;
    res.writeHead(status, status === 302 ? { location: "/200" } : {});
    res.end("ok");
  });
  server.on("upgrade", (req, socket) => {
    upgraded.add(socket);
    if (req.url === "/refuse") {
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}${WS_GUID}`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
  });
  // Default host: dual-stack, so both 127.0.0.1 and localhost reach it.
  await new Promise<void>((r) => server.listen(0, r));
  port = (server.address() as AddressInfo).port;

  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  closedPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));

  // The exact axios and ky copies the Polymarket SDKs load.
  const appRequire = createRequire(import.meta.url);
  axios = createRequire(appRequire.resolve("@polymarket/clob-client-v2"))(
    "axios"
  );
  const kyPath = createRequire(
    appRequire.resolve("@polymarket/client")
  ).resolve("ky");
  ky = (await import(pathToFileURL(kyPath).href)).default;

  polyPolymarketHttpResponsesTotal.reset();
  stop = startPolymarketHttpDiagnostics({
    hostMap: new Map([["127.0.0.1", "clob.polymarket.com"]]),
  });
});

afterAll(async () => {
  stop?.();
  // Keep-alive and upgraded sockets would hold close() open.
  server.closeAllConnections();
  for (const socket of upgraded) socket.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("Polymarket response counter (diagnostics_channel)", () => {
  it("runs on undici >= 7.30.0, so the WebSocket 101 reaches the channel", () => {
    expect(process.versions.undici).toBeDefined();
    expect(versionAtLeast(process.versions.undici ?? "0", [7, 30, 0])).toBe(
      true
    );
  });

  it("zeroes every api × status_class series at boot and keeps the label set closed", async () => {
    const { values } = await polyPolymarketHttpResponsesTotal.get();
    expect(new Set(values.map((v) => key(v.labels))).size).toBe(
      POLYMARKET_HTTP_APIS.length * POLYMARKET_HTTP_STATUS_CLASSES.length
    );
    for (const v of values) {
      expect(Object.keys(v.labels).sort()).toEqual(["api", "status_class"]);
      expect(POLYMARKET_HTTP_APIS).toContain(v.labels.api);
      expect(POLYMARKET_HTTP_STATUS_CLASSES).toContain(v.labels.status_class);
      expect(v.value).toBe(0);
    }
  });

  it("fetch: counts each status class once", async () => {
    const got = await measure(async () => {
      for (const s of [200, 302, 404, 429, 503]) {
        const res = await fetch(`${polymarket()}/${s}`, {
          redirect: "manual",
        });
        await res.text();
      }
    });
    expect(got).toEqual({
      "clob|2xx": 1,
      "clob|3xx": 1,
      "clob|4xx": 1,
      "clob|429": 1,
      "clob|5xx": 1,
    });
  });

  it("fetch: a followed redirect counts each hop", async () => {
    const got = await measure(async () => {
      await (await fetch(`${polymarket()}/302`)).text();
    });
    expect(got).toEqual({ "clob|3xx": 1, "clob|2xx": 1 });
  });

  it("fetch: a refused connection is network; an error after headers counts the status and network", async () => {
    const refused = await measure(() =>
      fetch(`http://127.0.0.1:${closedPort}/`).catch(() => undefined)
    );
    expect(refused).toEqual({ "clob|network": 1 });
    const reset = await measure(async () => {
      const res = await fetch(`${polymarket()}/reset`);
      await res.text().catch(() => undefined);
    });
    expect(reset).toEqual({ "clob|2xx": 1, "clob|network": 1 });
  });

  it("ky (the @polymarket/client copy): counts through fetch", async () => {
    const got = await measure(async () => {
      await ky.get(`${polymarket()}/200`, { retry: 0 }).text();
      await ky
        .get(`${polymarket()}/404`, { retry: 0 })
        .text()
        .catch(() => undefined);
    });
    expect(got).toEqual({ "clob|2xx": 1, "clob|4xx": 1 });
  });

  it("axios (the @polymarket/clob-client-v2 copy): http.client channels count each status class and a transport error", async () => {
    const got = await measure(async () => {
      for (const s of [200, 404, 429, 503])
        await axios.get(`${polymarket()}/${s}`).catch(() => undefined);
      await axios
        .get(`${polymarket()}/302`, { maxRedirects: 0 })
        .catch(() => undefined);
      await axios
        .get(`http://127.0.0.1:${closedPort}/`)
        .catch(() => undefined);
    });
    expect(got).toEqual({
      "clob|2xx": 1,
      "clob|3xx": 1,
      "clob|4xx": 1,
      "clob|429": 1,
      "clob|5xx": 1,
      "clob|network": 1,
    });
  });

  it("global WebSocket on Node's bundled undici: the handshake counts once as ws (101 → 2xx), a refusal counts its status, a refused connection is network, another host is ignored", async () => {
    const tsx = createRequire(import.meta.url).resolve("tsx");
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(tsx).href,
        CHILD,
        String(port),
        String(closedPort),
      ],
      { timeout: 30_000 }
    );
    const child = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
    expect(child.undici).toBe(process.versions.undici);
    expect(child.outcome).toEqual({
      open: "open",
      refuse: "error",
      unreachable: "error",
      ignored: "open",
    });
    expect(child.results).toEqual({
      fetch: { "clob|5xx": 1 },
      open: { "ws|2xx": 1 },
      refuse: { "ws|4xx": 1 },
      unreachable: { "ws|network": 1 },
      ignored: {},
    });
  });

  it("ignores every non-Polymarket host on every client", async () => {
    const got = await measure(async () => {
      await (await fetch(`${ignored()}/503`)).text();
      await ky
        .get(`${ignored()}/404`, { retry: 0 })
        .text()
        .catch(() => undefined);
      await axios.get(`${ignored()}/500`).catch(() => undefined);
      await axios
        .get(`http://localhost:${closedPort}/`)
        .catch(() => undefined);
    });
    expect(got).toEqual({});
  });

  it("maps hosts to the closed api set and statuses to the closed class set", () => {
    expect(polymarketApiOf("clob.polymarket.com")).toBe("clob");
    expect(polymarketApiOf("data-api.polymarket.com")).toBe("data");
    expect(polymarketApiOf("GAMMA-API.polymarket.com.")).toBe("gamma");
    expect(polymarketApiOf("user-pnl-api.polymarket.com")).toBe("user_pnl");
    expect(
      polymarketApiOf("ws-subscriptions-clob.polymarket.com", true)
    ).toBe("ws");
    expect(polymarketApiOf("polymarket.com")).toBe("web");
    expect(polymarketApiOf("relayer-v2.polymarket.com")).toBe("other");
    expect(polymarketApiOf("evilpolymarket.com")).toBeNull();
    expect(polymarketApiOf("polymarket.com.attacker.io")).toBeNull();
    expect(polymarketApiOf("localhost")).toBeNull();
    expect(polymarketStatusClassOf(101)).toBe("2xx");
    expect(polymarketStatusClassOf(100)).toBeNull();
    expect(polymarketStatusClassOf(429)).toBe("429");
    expect(polymarketStatusClassOf(451)).toBe("4xx");
    expect(polymarketStatusClassOf(599)).toBe("5xx");
  });
});
