// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/polymarket-market-protocol-resolver`
 * Purpose: Prove the per-condition market-protocol resolver (cache, 4,096 cap, coalescing, error behaviour, fail-closed mismatch) and its two reads (`/clob-markets` field `v`, `/v2/tokens` batch) against a fake fetch.
 * Scope: Injected fetch only — no network, no persistence, no credentials.
 * Invariants: EXCHANGE_FROM_MARKET, UNKNOWN_PROTOCOL_IS_UNAVAILABLE, PROTOCOL_MISMATCH_FAILS_CLOSED, lookup failure never throws.
 * Side-effects: none
 * Links: src/adapters/polymarket/polymarket.protocol.ts, https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption, work/items/task.1791071013
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createPolymarketMarketProtocolResolver,
  findLedgerMismatches,
  POLY_DATA_API_TOKENS_MAX_IDS,
  POLYMARKET_MARKET_PROTOCOL_CACHE_MAX,
  POLYMARKET_MARKET_PROTOCOL_EVENTS,
  PolymarketClobPublicClient,
  PolymarketDataApiClient,
} from "../src/adapters/polymarket/index.js";
import { __polyDataApiSlotsForTests, __resetPolyDataApiCooldownForTests } from "../src/adapters/polymarket/polymarket.data-api.client.js";

// Real ids (2026-12-04): a v2 market and a v1 market, both 66 chars.
const V2_CONDITION = "0x016e676cf13746d5612e086eb1aa25dfe5000000000000000000000000000000";
const V1_CONDITION = "0x024b68f77bfc019341ee3db8f57c103334e4b9430bba4746d8c94aafd8b36fee";
// Trading ids: v2 market -> PositionManager id; v1 market -> CTF id.
const PM_TOKEN = "647379842659849949820748992162186332118865734853244060971916626525534814208";
const CTF_TOKEN = "9894510651052373088408067031031513212801618531203062911959630395716258202132";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "ERR",
    json: async () => body,
  } as unknown as Response;
}

/** `/clob-markets/<cid>` fake keyed by condition id; unknown ids 404 like the real CLOB. */
function clobFetch(versions: Record<string, unknown>) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const cid = url.pathname.replace("/clob-markets/", "");
    if (!url.pathname.startsWith("/clob-markets/") || !(cid in versions)) {
      return jsonResponse({ error: "market not found" }, false, 404);
    }
    return jsonResponse({ c: cid, v: versions[cid] });
  });
}

function resolverWith(fetchImpl: ReturnType<typeof clobFetch>, extra?: { maxEntries?: number }) {
  const client = new PolymarketClobPublicClient({ fetch: fetchImpl as unknown as typeof fetch });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const resolver = createPolymarketMarketProtocolResolver({ client, logger, ...extra });
  return { resolver, logger };
}

/** Distinct valid 66-char condition ids. */
function cid(n: number): string {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

describe("PolymarketClobPublicClient.getMarketVersion", () => {
  it("requests /clob-markets/<66-char condition id> and returns field v", async () => {
    const fetchImpl = clobFetch({ [V2_CONDITION]: "v2", [V1_CONDITION]: "v1" });
    const client = new PolymarketClobPublicClient({ fetch: fetchImpl as unknown as typeof fetch });

    await expect(client.getMarketVersion(V2_CONDITION)).resolves.toEqual({ ok: true, version: "v2" });
    await expect(client.getMarketVersion(V1_CONDITION)).resolves.toEqual({ ok: true, version: "v1" });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      `https://clob.polymarket.com/clob-markets/${V2_CONDITION}`
    );
  });

  it.each([
    ["HTTP 404", jsonResponse({ error: "market not found" }, false, 404), "http_error"],
    ["HTTP 500", jsonResponse({}, false, 500), "http_error"],
    ["body without v", jsonResponse({ c: V2_CONDITION }), "unparseable"],
    ["unrecognised v", jsonResponse({ v: "v3" }), "unknown_version"],
    ["numeric v", jsonResponse({ v: 2 }), "unknown_version"],
    ["null body", jsonResponse(null), "unparseable"],
  ] as const)("%s -> typed failure, never a defaulted version", async (_label, response, reason) => {
    const client = new PolymarketClobPublicClient({
      fetch: vi.fn().mockResolvedValue(response) as unknown as typeof fetch,
    });
    await expect(client.getMarketVersion(V2_CONDITION)).resolves.toEqual({ ok: false, reason });
  });

  it("a transport throw is a typed failure, not an exception", async () => {
    const client = new PolymarketClobPublicClient({
      fetch: vi.fn().mockRejectedValue(new Error("ECONNRESET")) as unknown as typeof fetch,
    });
    await expect(client.getMarketVersion(V2_CONDITION)).resolves.toEqual({ ok: false, reason: "network" });
  });

  it("rejects a non-66-char key without any request", async () => {
    const fetchImpl = vi.fn();
    const client = new PolymarketClobPublicClient({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(client.getMarketVersion("0xabc")).resolves.toEqual({ ok: false, reason: "unparseable" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("createPolymarketMarketProtocolResolver", () => {
  it("pins the cache cap to 4,096 conditions", () => {
    expect(POLYMARKET_MARKET_PROTOCOL_CACHE_MAX).toBe(4096);
  });

  it("maps v2 -> pm_v2 and v1 -> ctf, and logs the protocol it resolved", async () => {
    const { resolver, logger } = resolverWith(clobFetch({ [V2_CONDITION]: "v2", [V1_CONDITION]: "v1" }));

    await expect(resolver.resolve(V2_CONDITION)).resolves.toEqual({
      ok: true,
      protocol: "pm_v2",
      conditionId: V2_CONDITION,
      source: "clob",
    });
    await expect(resolver.resolve(V1_CONDITION)).resolves.toMatchObject({ ok: true, protocol: "ctf" });
    expect(logger.info).toHaveBeenCalledWith({
      event: POLYMARKET_MARKET_PROTOCOL_EVENTS.resolved,
      condition_id: V2_CONDITION,
      market_version: "v2",
      protocol: "pm_v2",
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ condition_id: V1_CONDITION, protocol: "ctf" })
    );
  });

  it("at most one /clob-markets call per condition: later resolves are cache hits (no expiry)", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = clobFetch({ [V2_CONDITION]: "v2" });
      const { resolver, logger } = resolverWith(fetchImpl);
      await resolver.resolve(V2_CONDITION);
      vi.advanceTimersByTime(365 * 24 * 3600 * 1000);
      await expect(resolver.resolve(V2_CONDITION)).resolves.toMatchObject({
        ok: true,
        protocol: "pm_v2",
        source: "cache",
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      // Cache hits do not re-log `resolved`.
      expect(logger.info).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keys by the lower-cased 66-char condition id", async () => {
    const fetchImpl = clobFetch({ [V2_CONDITION]: "v2" });
    const { resolver } = resolverWith(fetchImpl);
    const upper = `0x${V2_CONDITION.slice(2).toUpperCase()}`;
    await resolver.resolve(upper);
    await expect(resolver.resolve(V2_CONDITION)).resolves.toMatchObject({ source: "cache" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(resolver.peek(upper)).toBe("pm_v2");
  });

  it("coalesces concurrent lookups of one condition into one call", async () => {
    const fetchImpl = clobFetch({ [V2_CONDITION]: "v2" });
    const { resolver } = resolverWith(fetchImpl);
    const results = await Promise.all([
      resolver.resolve(V2_CONDITION),
      resolver.resolve(V2_CONDITION),
      resolver.resolve(V2_CONDITION),
    ]);
    expect(results.every((r) => r.ok && r.protocol === "pm_v2")).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("peek is cache-only: no IO for an uncached or malformed key", async () => {
    const fetchImpl = clobFetch({ [V2_CONDITION]: "v2" });
    const { resolver } = resolverWith(fetchImpl);
    expect(resolver.peek(V2_CONDITION)).toBeNull();
    expect(resolver.peek("nope")).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  describe("LRU cap", () => {
    it("never holds more than maxEntries conditions and evicts the least recently used", async () => {
      const versions = Object.fromEntries([1, 2, 3, 4].map((n) => [cid(n), "v1"]));
      const fetchImpl = clobFetch(versions);
      const { resolver } = resolverWith(fetchImpl, { maxEntries: 3 });

      await resolver.resolve(cid(1));
      await resolver.resolve(cid(2));
      await resolver.resolve(cid(3));
      await resolver.resolve(cid(1)); // refresh 1 -> 2 is now least recent
      await resolver.resolve(cid(4)); // evicts 2

      expect(resolver.size).toBe(3);
      expect(resolver.peek(cid(2))).toBeNull();
      expect(resolver.peek(cid(1))).toBe("ctf");
      expect(resolver.peek(cid(3))).toBe("ctf");
      expect(resolver.peek(cid(4))).toBe("ctf");

      const before = fetchImpl.mock.calls.length;
      await resolver.resolve(cid(2)); // evicted -> one fresh call
      expect(fetchImpl.mock.calls.length).toBe(before + 1);
    });

    it("the default cap is 4,096: the 4,097th distinct condition evicts the first", async () => {
      const n = POLYMARKET_MARKET_PROTOCOL_CACHE_MAX;
      const fetchImpl = vi.fn(async () => jsonResponse({ v: "v1" }));
      const client = new PolymarketClobPublicClient({ fetch: fetchImpl as unknown as typeof fetch });
      const resolver = createPolymarketMarketProtocolResolver({ client });

      for (let i = 1; i <= n; i++) await resolver.resolve(cid(i));
      expect(resolver.size).toBe(n);
      expect(resolver.peek(cid(1))).toBe("ctf");

      await resolver.resolve(cid(n + 1));
      expect(resolver.size).toBe(n);
      expect(resolver.peek(cid(1))).toBeNull();
      expect(resolver.peek(cid(n + 1))).toBe("ctf");
    });
  });

  describe("lookup error behaviour", () => {
    it.each([
      ["HTTP 404", clobFetch({}), "lookup_failed"],
      [
        "network failure",
        vi.fn().mockRejectedValue(new Error("boom")) as unknown as ReturnType<typeof clobFetch>,
        "lookup_failed",
      ],
      ["unrecognised v", clobFetch({ [V2_CONDITION]: "v9" }), "unknown_version"],
      ["missing v", clobFetch({ [V2_CONDITION]: undefined }), "lookup_failed"],
    ] as const)("%s resolves to unavailable and never throws", async (_label, fetchImpl, reason) => {
      const { resolver, logger } = resolverWith(fetchImpl);
      await expect(resolver.resolve(V2_CONDITION)).resolves.toEqual({
        ok: false,
        reason,
        conditionId: V2_CONDITION,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: POLYMARKET_MARKET_PROTOCOL_EVENTS.lookupFailed,
          condition_id: V2_CONDITION,
        })
      );
    });

    it("a client that throws (contract breach) still resolves to unavailable", async () => {
      const resolver = createPolymarketMarketProtocolResolver({
        client: {
          getMarketVersion: vi.fn().mockRejectedValue(new Error("unexpected")),
        },
      });
      await expect(resolver.resolve(V2_CONDITION)).resolves.toMatchObject({
        ok: false,
        reason: "lookup_failed",
      });
    });

    it("a failure is not cached: the next resolve retries and can succeed", async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({}, false, 503))
        .mockResolvedValueOnce(jsonResponse({ v: "v2" }));
      const client = new PolymarketClobPublicClient({ fetch: fetchImpl as unknown as typeof fetch });
      const resolver = createPolymarketMarketProtocolResolver({ client });

      await expect(resolver.resolve(V2_CONDITION)).resolves.toMatchObject({ ok: false });
      expect(resolver.size).toBe(0);
      await expect(resolver.resolve(V2_CONDITION)).resolves.toMatchObject({ ok: true, protocol: "pm_v2" });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it.each(["", "0xabc", `0x${"g".repeat(64)}`, V2_CONDITION.slice(2)])(
      "invalid condition id %j is rejected with no request",
      async (bad) => {
        const fetchImpl = clobFetch({});
        const { resolver } = resolverWith(fetchImpl);
        await expect(resolver.resolve(bad)).resolves.toEqual({
          ok: false,
          reason: "invalid_condition_id",
          conditionId: null,
        });
        expect(fetchImpl).not.toHaveBeenCalled();
      }
    );
  });

  describe("PROTOCOL_MISMATCH_FAILS_CLOSED (token id shape cross-check)", () => {
    it("agreeing shapes resolve (v2 market + PositionManager id, v1 market + CTF id)", async () => {
      const { resolver } = resolverWith(clobFetch({ [V2_CONDITION]: "v2", [V1_CONDITION]: "v1" }));
      await expect(resolver.resolve(V2_CONDITION, { tokenId: PM_TOKEN })).resolves.toMatchObject({
        ok: true,
        protocol: "pm_v2",
      });
      await expect(resolver.resolve(V1_CONDITION, { tokenId: CTF_TOKEN })).resolves.toMatchObject({
        ok: true,
        protocol: "ctf",
      });
    });

    it("a v1 market asked to trade a V2-shaped id (migration family) fails closed and logs protocol_mismatch", async () => {
      const { resolver, logger } = resolverWith(clobFetch({ [V1_CONDITION]: "v1" }));
      await expect(resolver.resolve(V1_CONDITION, { tokenId: PM_TOKEN })).resolves.toEqual({
        ok: false,
        reason: "protocol_mismatch",
        conditionId: V1_CONDITION,
      });
      expect(logger.warn).toHaveBeenCalledWith({
        event: POLYMARKET_MARKET_PROTOCOL_EVENTS.protocolMismatch,
        condition_id: V1_CONDITION,
        market_protocol: "ctf",
        token_layout: "pm_v2",
      });
    });

    it("also fails closed on a cache hit, and the market protocol stays cached", async () => {
      const fetchImpl = clobFetch({ [V2_CONDITION]: "v2" });
      const { resolver } = resolverWith(fetchImpl);
      await resolver.resolve(V2_CONDITION);
      await expect(resolver.resolve(V2_CONDITION, { tokenId: CTF_TOKEN })).resolves.toMatchObject({
        ok: false,
        reason: "protocol_mismatch",
      });
      expect(resolver.peek(V2_CONDITION)).toBe("pm_v2");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("an unusable token id is a mismatch (unavailable), not a pass", async () => {
      const { resolver } = resolverWith(clobFetch({ [V2_CONDITION]: "v2" }));
      await expect(resolver.resolve(V2_CONDITION, { tokenId: "oops" })).resolves.toMatchObject({
        ok: false,
        reason: "protocol_mismatch",
      });
    });
  });
});

describe("PolymarketDataApiClient.listTokenModulesV2 (batched /v2/tokens cross-check)", () => {
  beforeEach(() => {
    __resetPolyDataApiCooldownForTests();
  });

  const row = (tokenId: string, module: string, conditionId = V2_CONDITION) => ({
    token_id: tokenId,
    condition_id: conditionId,
    module,
    resolved: false,
  });

  it("sends ONE call with comma-joined distinct ids and returns token -> module rows", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({ data: [row(PM_TOKEN, "binary"), row(CTF_TOKEN, "v1_ctf", V1_CONDITION)] })
    );
    const client = new PolymarketDataApiClient({ fetch: fetchImpl as unknown as typeof fetch });

    const rows = await client.listTokenModulesV2([PM_TOKEN, CTF_TOKEN, PM_TOKEN]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.pathname).toBe("/v2/tokens");
    expect(url.searchParams.get("token_id")).toBe(`${PM_TOKEN},${CTF_TOKEN}`);
    expect(rows).toEqual([
      { tokenId: PM_TOKEN, conditionId: V2_CONDITION, module: "binary" },
      { tokenId: CTF_TOKEN, conditionId: V1_CONDITION, module: "v1_ctf" },
    ]);
    // Real ledger-vs-module agreement on the sampled ids.
    expect(findLedgerMismatches(rows)).toEqual([]);
  });

  it("admits non-trading samples only on spare capacity without queueing", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ data: [] }));
    const client = new PolymarketDataApiClient({ fetch: fetchImpl as unknown as typeof fetch });
    await __polyDataApiSlotsForTests.acquire();
    try {
      await expect(client.listTokenModulesV2([PM_TOKEN], { priority: "non_trading" })).rejects.toThrow();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      __polyDataApiSlotsForTests.release();
    }
    await expect(client.listTokenModulesV2([PM_TOKEN], { priority: "non_trading" })).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("allows exactly 50 distinct ids and refuses 51 before any request", async () => {
    expect(POLY_DATA_API_TOKENS_MAX_IDS).toBe(50);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => String(1000 + i));
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ data: [] }));
    const client = new PolymarketDataApiClient({ fetch: fetchImpl as unknown as typeof fetch });

    await expect(client.listTokenModulesV2(ids(50))).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(client.listTokenModulesV2(ids(51))).rejects.toThrow(/at most 50/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("makes no call for an empty list or a non-decimal id", async () => {
    const fetchImpl = vi.fn();
    const client = new PolymarketDataApiClient({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(client.listTokenModulesV2([])).resolves.toEqual([]);
    await expect(client.listTokenModulesV2(["0xabc"])).rejects.toThrow(/decimal/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces a mismatch so the caller can log protocol_mismatch", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ data: [row(PM_TOKEN, "v1_ctf")] }));
    const client = new PolymarketDataApiClient({ fetch: fetchImpl as unknown as typeof fetch });
    const rows = await client.listTokenModulesV2([PM_TOKEN]);
    expect(findLedgerMismatches(rows)).toHaveLength(1);
  });
});
