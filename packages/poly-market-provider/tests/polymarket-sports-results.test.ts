// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/polymarket-sports-results`
 * Purpose: The sports-results adapter over a faked fetch: bad /events, /markets
 *   and /book replies throw; best ask/bid selection; the closed-moneyline read
 *   and its UMA-wait translation, each refusal paired with a valid control.
 * Scope: Injected fetchImpl only. No network.
 * Invariants:
 *   - BAD_REPLY_THROWS — an unreadable reply never becomes "no markets".
 *   - WAIT_NEVER_FABRICATED — missing stamps and negative intervals are
 *     unreadable with null minutes.
 * Side-effects: none
 * Links: task.1791071059, task.1791071067
 * @internal
 */

import { describe, expect, it, vi } from "vitest";
import {
  PolymarketSportsResultsClient,
  parseGammaTimestamp,
  resolutionWait,
  translateClosedMoneylines,
} from "../src/adapters/polymarket/index.js";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "ERR",
    json: async () => body,
  } as unknown as Response;
}

function fakeFetch(...bodies: Array<{ body: unknown; ok?: boolean; status?: number }>) {
  const fn = vi.fn();
  for (const b of bodies) {
    fn.mockResolvedValueOnce(jsonResponse(b.body, b.ok ?? true, b.status ?? 200));
  }
  return fn;
}

const window = {
  endDateMin: new Date("2026-12-10T00:00:00Z"),
  endDateMax: new Date("2026-12-10T12:00:00Z"),
  observedAtMs: () => 1,
};

const endedMarket = {
  conditionId: "0xc1",
  question: "A vs B",
  sportsMarketType: "moneyline",
  outcomes: '["A","B"]',
  clobTokenIds: '["1","2"]',
  events: [{ id: 7, slug: "cbb-a-b", ended: true, period: "VFT" }],
};

function book(over: Record<string, unknown> = {}) {
  return {
    asks: [
      { price: "0.99", size: "10" },
      { price: "0.97", size: "0" },
      { price: "0.98", size: "40" },
    ],
    bids: [
      { price: "0.95", size: "5" },
      { price: "0.96", size: "12" },
      { price: "0.97", size: "0" },
    ],
    tick_size: "0.01",
    min_order_size: "5",
    ...over,
  };
}

describe("PolymarketSportsResultsClient reads", () => {
  it("throws on an unreadable /events reply instead of reporting no finals", async () => {
    const fetchImpl = fakeFetch(
      { body: [endedMarket] },
      { body: [{ id: 7, slug: "cbb-a-b" /* markets missing */ }] }
    );
    const client = new PolymarketSportsResultsClient({ fetchImpl });
    await expect(client.listOfficialFinalMoneylines(window)).rejects.toThrow(
      "unreadable reply /events"
    );
  });

  it("reads a valid /events reply (control)", async () => {
    const fetchImpl = fakeFetch(
      { body: [endedMarket] },
      { body: [{ id: 7, slug: "cbb-a-b", markets: [] }] }
    );
    const client = new PolymarketSportsResultsClient({ fetchImpl });
    const read = await client.listOfficialFinalMoneylines(window);
    expect(read).toMatchObject({ marketsReturned: 1, finishedEvents: 1, eventsRead: 1 });
    // the event returned no moneyline for the market: refused visibly, never dropped
    expect(read.candidates).toEqual([
      expect.objectContaining({ conditionId: "0xc1", refusal: "event_not_read" }),
    ]);
  });

  it("throws on an unreadable or failed /markets reply", async () => {
    const bad = new PolymarketSportsResultsClient({
      fetchImpl: fakeFetch({ body: { error: "nope" } }),
    });
    await expect(bad.listOfficialFinalMoneylines(window)).rejects.toThrow(
      "unreadable reply /markets"
    );
    const down = new PolymarketSportsResultsClient({
      fetchImpl: fakeFetch({ body: {}, ok: false, status: 503 }),
    });
    await expect(down.listOfficialFinalMoneylines(window)).rejects.toThrow("HTTP 503");
  });

  it("selects the lowest live ask and highest live bid, skipping zero-size levels", async () => {
    const client = new PolymarketSportsResultsClient({
      fetchImpl: fakeFetch({ body: book() }),
    });
    await expect(client.getBookTop("1", () => 42)).resolves.toEqual({
      tokenId: "1",
      bestAsk: 0.98,
      bestAskShares: 40,
      bestBid: 0.96,
      bestBidShares: 12,
      tickSize: 0.01,
      minOrderShares: 5,
      observedAtMs: 42,
    });
  });

  it("reports an empty side as null, never 0", async () => {
    const client = new PolymarketSportsResultsClient({
      fetchImpl: fakeFetch({ body: book({ asks: [], bids: [] }) }),
    });
    await expect(client.getBookTop("1", () => 1)).resolves.toMatchObject({
      bestAsk: null,
      bestAskShares: null,
      bestBid: null,
      bestBidShares: null,
    });
  });

  it.each([
    ["missing tick size", book({ tick_size: undefined }), "unreadable reply /book"],
    ["zero tick size", book({ tick_size: "0" }), "unreadable reply /book constraints"],
    [
      "non-numeric level",
      book({ asks: [{ price: "abc", size: "1" }] }),
      "unreadable reply /book level",
    ],
  ])("throws on a bad /book reply: %s", async (_name, body, message) => {
    const client = new PolymarketSportsResultsClient({ fetchImpl: fakeFetch({ body }) });
    await expect(client.getBookTop("1", () => 1)).rejects.toThrow(message);
  });
});

describe("closed-moneyline read (UMA wait)", () => {
  const finished = "2026-12-10T17:53:17.559768Z";
  function closedMarket(over: Record<string, unknown> = {}, event: Record<string, unknown> = {}) {
    return {
      conditionId: "0xclosed",
      question: "A vs B",
      sportsMarketType: "moneyline",
      closed: true,
      closedTime: "2026-12-10 19:51:13.85268+00",
      umaEndDate: "2026-12-10 19:51:13.85268+00:00:00",
      umaResolutionStatus: "resolved",
      events: [
        {
          id: 9,
          slug: "cwbb-bryant-boscol-2026-12-10",
          seriesSlug: "cwbb",
          ended: true,
          finishedTimestamp: finished,
          ...event,
        },
      ],
      ...over,
    };
  }

  it("requests one bounded newest-closed page and translates the wait", async () => {
    const fetchImpl = fakeFetch({ body: [closedMarket()] });
    const client = new PolymarketSportsResultsClient({ fetchImpl });
    const read = await client.listRecentlyClosedMoneylines({});
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.pathname).toBe("/markets");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      sports_market_types: "moneyline",
      closed: "true",
      order: "closedTime",
      ascending: "false",
      limit: "100",
    });
    expect(read).toMatchObject({ marketsReturned: 1, pageSaturated: false });
    expect(read.markets[0]).toEqual({
      conditionId: "0xclosed",
      eventSlug: "cwbb-bryant-boscol-2026-12-10",
      seriesSlug: "cwbb",
      question: "A vs B",
      finishedAtMs: Date.parse(finished),
      closedAtMs: Date.parse("2026-12-10T19:51:13.852Z"),
      umaEndDateMs: Date.parse("2026-12-10T19:51:13.852Z"),
      umaResolutionStatus: "resolved",
      waitMinutes: 117.94,
      unreadable: null,
    });
  });

  it("throws on an unreadable closed page", async () => {
    const client = new PolymarketSportsResultsClient({
      fetchImpl: fakeFetch({ body: [{ conditionId: 5 }] }),
    });
    await expect(client.listRecentlyClosedMoneylines({})).rejects.toThrow(
      "unreadable reply /markets"
    );
  });

  it("missing finishedTimestamp is unreadable; a finished game is the control", () => {
    const [missing, control] = translateClosedMoneylines([
      closedMarket({}, { finishedTimestamp: null }),
      closedMarket(),
    ]);
    expect(missing).toMatchObject({ waitMinutes: null, unreadable: "missing_finished_timestamp" });
    expect(control).toMatchObject({ waitMinutes: 117.94, unreadable: null });
  });

  it("a game not reported ended has no official final to measure from", () => {
    const [notEnded] = translateClosedMoneylines([closedMarket({}, { ended: false })]);
    expect(notEnded).toMatchObject({ finishedAtMs: null, unreadable: "missing_finished_timestamp" });
  });

  it("missing closedTime is unreadable even when umaEndDate is present", () => {
    const [missing] = translateClosedMoneylines([closedMarket({ closedTime: null })]);
    expect(missing).toMatchObject({
      closedAtMs: null,
      umaEndDateMs: Date.parse("2026-12-10T19:51:13.852Z"),
      waitMinutes: null,
      unreadable: "missing_closed_time",
    });
  });

  it("a negative interval (cricket-style) is unreadable, never negative minutes", () => {
    const [negative, control] = translateClosedMoneylines([
      closedMarket({ closedTime: "2026-12-08T16:59:00Z" }),
      closedMarket({ closedTime: "2026-12-10T18:53:17.559Z" }),
    ]);
    expect(negative).toMatchObject({ waitMinutes: null, unreadable: "negative_interval" });
    expect(control).toMatchObject({ waitMinutes: 60, unreadable: null });
  });

  it("skips rows that are not closed moneylines", () => {
    expect(
      translateClosedMoneylines([
        closedMarket({ closed: false }),
        closedMarket({ sportsMarketType: "totals" }),
      ])
    ).toEqual([]);
  });

  it("resolutionWait never returns 0 for missing stamps", () => {
    expect(resolutionWait(null, 5)).toEqual({
      waitMinutes: null,
      unreadable: "missing_finished_timestamp",
    });
    expect(resolutionWait(5, null)).toEqual({
      waitMinutes: null,
      unreadable: "missing_closed_time",
    });
    expect(resolutionWait(0, 90_000)).toEqual({ waitMinutes: 1.5, unreadable: null });
  });

  it.each([
    ["2026-12-10T19:51:09Z", Date.parse("2026-12-10T19:51:09Z")],
    ["2026-12-10 19:51:13.85268+00", Date.parse("2026-12-10T19:51:13.852Z")],
    ["2026-12-10 19:51:13.85268+00:00:00", Date.parse("2026-12-10T19:51:13.852Z")],
    ["2026-12-10 21:51:13+02:00", Date.parse("2026-12-10T19:51:13Z")],
    ["2026-12-10 19:51:13", null],
    ["2026-12-10 19:51:13+00:00:30", null],
    ["yesterday", null],
    [null, null],
  ])("parseGammaTimestamp(%s)", (raw, expected) => {
    expect(parseGammaTimestamp(raw)).toBe(expected);
  });
});
