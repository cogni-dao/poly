// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/observability/server/polymarket-http-diagnostics`
 * Purpose: One process-level `diagnostics_channel` subscriber that counts every Polymarket HTTP response and WebSocket handshake into
 *   `poly_polymarket_http_responses_total{api,status_class}` (task.1791071155). It sees every caller without per-client wiring: `fetch`, ky
 *   (`@polymarket/client`) and the global `WebSocket` publish on the undici channels; axios (`@polymarket/clob-client-v2`) publishes on the
 *   `node:http` client channels.
 * Scope: Counting only. Started once from `instrumentation.node.ts`; never logs, never touches the request.
 * Invariants:
 *   - POLYMARKET_ONLY: hosts `polymarket.com` and `*.polymarket.com` count; every other host is ignored.
 *   - CLOSED_LABELS: `api` ∈ POLYMARKET_HTTP_APIS, `status_class` ∈ POLYMARKET_HTTP_STATUS_CLASSES. No URL, path, wallet, order id or body
 *     reaches a label.
 *   - ZEROED_AT_BOOT: start() creates every api × status_class series at 0, so the first error is visible to `increase`.
 *   - HANDSHAKE_ONCE: a WebSocket handshake counts once, from `undici:request:headers` (101 counts 2xx; a refusal counts its status) or
 *     `undici:request:error`; `undici:websocket:open` is not subscribed. Mid-stream drops are out of scope. Needs undici >= 7.30.0 (Node 24.22.1+).
 *   - EVERY_HOP: each undici dispatch and each follow-redirects hop counts its own response. An error after headers counts both its status and
 *     `network`; a caller abort counts `network`.
 *   - NEVER_THROWS: a subscriber exception would surface as an uncaught exception, so every handler swallows its own failure.
 * Side-effects: global (diagnostics_channel subscriptions, metric increments)
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-9c8a400d, work/items/task.1791071155
 * @public
 */

import dc from "node:diagnostics_channel";

import { polyPolymarketHttpResponsesTotal } from "./metrics";

export const POLYMARKET_HTTP_APIS = [
  "clob",
  "data",
  "gamma",
  "user_pnl",
  "ws",
  "web",
  "other",
] as const;
export type PolymarketHttpApi = (typeof POLYMARKET_HTTP_APIS)[number];

export const POLYMARKET_HTTP_STATUS_CLASSES = [
  "2xx",
  "3xx",
  "4xx",
  "429",
  "5xx",
  "network",
] as const;
export type PolymarketHttpStatusClass =
  (typeof POLYMARKET_HTTP_STATUS_CLASSES)[number];

const API_BY_HOST: Readonly<Record<string, PolymarketHttpApi>> = {
  "clob.polymarket.com": "clob",
  "data-api.polymarket.com": "data",
  "gamma-api.polymarket.com": "gamma",
  "user-pnl-api.polymarket.com": "user_pnl",
  "ws-subscriptions-clob.polymarket.com": "ws",
  "ws-live-data.polymarket.com": "ws",
  "polymarket.com": "web",
  "www.polymarket.com": "web",
};

/** The `api` label for a hostname, or null when the host is not Polymarket. A WebSocket upgrade is always `ws`. */
export function polymarketApiOf(
  hostname: string,
  websocket = false
): PolymarketHttpApi | null {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host !== "polymarket.com" && !host.endsWith(".polymarket.com"))
    return null;
  if (websocket) return "ws";
  return API_BY_HOST[host] ?? "other";
}

/** The `status_class` label for a response status; 101 (a WebSocket handshake) is 2xx; other 1xx are not responses. */
export function polymarketStatusClassOf(
  status: number
): Exclude<PolymarketHttpStatusClass, "network"> | null {
  if (!Number.isInteger(status)) return null;
  if (status === 101) return "2xx";
  if (status < 200) return null;
  if (status < 300) return "2xx";
  if (status < 400) return "3xx";
  if (status === 429) return "429";
  if (status < 500) return "4xx";
  return "5xx";
}

interface CounterLike {
  inc(
    labels: { api: PolymarketHttpApi; status_class: PolymarketHttpStatusClass },
    value?: number
  ): void;
}

export interface PolymarketHttpDiagnosticsOptions {
  /** Defaults to `poly_polymarket_http_responses_total`. */
  counter?: CounterLike;
  /**
   * Test seam: maps an observed hostname (for example a loopback test server) to the hostname it is classified as.
   * Production passes nothing.
   */
  hostMap?: ReadonlyMap<string, string>;
}

/** The undici `Request` fields we read (undici:request:headers / undici:request:error). */
interface UndiciRequestLike {
  origin?: unknown;
  upgrade?: unknown;
}
/** The `ClientRequest` fields we read (http.client.response.finish / http.client.request.error). */
interface HttpClientRequestLike {
  host?: unknown;
  getHeader?: (name: string) => unknown;
}

function undiciHostname(request: UndiciRequestLike): string | null {
  const origin = request.origin;
  const raw =
    typeof origin === "string"
      ? origin
      : origin instanceof URL
        ? origin.origin
        : null;
  if (!raw) return null;
  try {
    return new URL(raw).hostname;
  } catch {
    return null;
  }
}

function httpClientHostname(request: HttpClientRequestLike): string | null {
  if (typeof request.host === "string" && request.host !== "")
    return request.host;
  const header = request.getHeader?.("host");
  if (typeof header !== "string" || header === "") return null;
  try {
    return new URL(`http://${header}`).hostname;
  } catch {
    return null;
  }
}

const UNDICI_HEADERS = "undici:request:headers";
const UNDICI_ERROR = "undici:request:error";
const HTTP_RESPONSE_FINISH = "http.client.response.finish";
const HTTP_REQUEST_ERROR = "http.client.request.error";

type Stop = () => void;
const globalForDiagnostics = globalThis as typeof globalThis & {
  polymarketHttpDiagnosticsStop?: Stop;
};

/**
 * Subscribe once per process and zero every series. A second call returns the running subscription's stop function unchanged, so a hot
 * reload never double-counts. The returned function unsubscribes (tests).
 */
export function startPolymarketHttpDiagnostics(
  options: PolymarketHttpDiagnosticsOptions = {}
): Stop {
  const running = globalForDiagnostics.polymarketHttpDiagnosticsStop;
  if (running) return running;

  const counter = options.counter ?? polyPolymarketHttpResponsesTotal;
  const hostMap = options.hostMap;
  for (const api of POLYMARKET_HTTP_APIS)
    for (const status_class of POLYMARKET_HTTP_STATUS_CLASSES)
      counter.inc({ api, status_class }, 0);

  const count = (
    hostname: string | null,
    websocket: boolean,
    status_class: PolymarketHttpStatusClass | null
  ): void => {
    if (hostname === null || status_class === null) return;
    const api = polymarketApiOf(hostMap?.get(hostname) ?? hostname, websocket);
    if (api !== null) counter.inc({ api, status_class });
  };
  const guard =
    (handler: (message: never) => void) =>
    (message: unknown): void => {
      try {
        handler(message as never);
      } catch {
        // NEVER_THROWS: telemetry must not reach the caller's request.
      }
    };

  const handlers: ReadonlyArray<
    readonly [string, (message: unknown) => void]
  > = [
    [
      UNDICI_HEADERS,
      guard(
        (m: {
          request: UndiciRequestLike;
          response: { statusCode: number };
        }) =>
          count(
            undiciHostname(m.request),
            m.request.upgrade === "websocket",
            polymarketStatusClassOf(m.response.statusCode)
          )
      ),
    ],
    [
      UNDICI_ERROR,
      guard((m: { request: UndiciRequestLike }) =>
        count(
          undiciHostname(m.request),
          m.request.upgrade === "websocket",
          "network"
        )
      ),
    ],
    [
      HTTP_RESPONSE_FINISH,
      guard(
        (m: {
          request: HttpClientRequestLike;
          response: { statusCode?: number };
        }) =>
          count(
            httpClientHostname(m.request),
            false,
            polymarketStatusClassOf(Number(m.response.statusCode))
          )
      ),
    ],
    [
      HTTP_REQUEST_ERROR,
      guard((m: { request: HttpClientRequestLike }) =>
        count(httpClientHostname(m.request), false, "network")
      ),
    ],
  ];
  for (const [name, handler] of handlers) dc.subscribe(name, handler);

  const stop: Stop = () => {
    for (const [name, handler] of handlers) dc.unsubscribe(name, handler);
    if (globalForDiagnostics.polymarketHttpDiagnosticsStop === stop)
      delete globalForDiagnostics.polymarketHttpDiagnosticsStop;
  };
  globalForDiagnostics.polymarketHttpDiagnosticsStop = stop;
  return stop;
}
