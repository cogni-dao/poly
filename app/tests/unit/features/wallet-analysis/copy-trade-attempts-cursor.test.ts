// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/wallet-analysis/copy-trade-attempts-cursor`
 * Purpose: Pin the attempt tape's frozen keyset cursor and its hard bounds.
 * Scope: Pure functions and schema validation. No DB.
 * Invariants:
 *   - CURSOR_IS_OPAQUE_AND_ROUND_TRIPS — base64url of the `(decided_at, id)`
 *     tuple; anything else raises `InvalidAttemptCursorError`, which the
 *     capability plane renders as a 400 rather than a 500.
 *   - BOUNDS_ARE_NOT_NEGOTIABLE — max 200 per page, enforced by the contract.
 * Side-effects: none
 * Links: task.1791070959
 * @internal
 */

import {
  POLY_COPY_ATTEMPTS_DEFAULT_LIMIT,
  POLY_COPY_ATTEMPTS_MAX_LIMIT,
  PolyAccountRecentAttemptsQuerySchema,
} from "@cogni/poly-node-contracts";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
  copyTradeAttemptsSelect,
  decodeAttemptCursor,
  encodeAttemptCursor,
  getRecentAttemptsForAccount,
  InvalidAttemptCursorError,
} from "@/features/wallet-analysis/server/copy-trade-attempts-read";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ATTEMPT = "22222222-2222-4222-8222-222222222222";

describe("attempt tape cursor", () => {
  it("round-trips the keyset tuple", () => {
    const cursor = {
      decidedAt: "2026-10-05T00:00:00.000Z",
      attemptId: ATTEMPT,
    };
    expect(decodeAttemptCursor(encodeAttemptCursor(cursor))).toEqual(cursor);
  });

  it("is opaque — it does not leak the tuple in plain text", () => {
    const encoded = encodeAttemptCursor({
      decidedAt: "2026-10-05T00:00:00.000Z",
      attemptId: ATTEMPT,
    });
    expect(encoded).not.toContain(ATTEMPT);
    expect(encoded).not.toContain("2026-10-05");
    // base64url only: no padding and no +/ characters, so it is URL-safe.
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it.each([
    ["not base64", "!!!not-a-cursor!!!"],
    ["not JSON", Buffer.from("plain text", "utf8").toString("base64url")],
    [
      "missing attemptId",
      Buffer.from(
        JSON.stringify({ decidedAt: "2026-10-05T00:00:00.000Z" }),
        "utf8"
      ).toString("base64url"),
    ],
    [
      "empty attemptId",
      Buffer.from(
        JSON.stringify({
          decidedAt: "2026-10-05T00:00:00.000Z",
          attemptId: "",
        }),
        "utf8"
      ).toString("base64url"),
    ],
    [
      "unparseable timestamp",
      Buffer.from(
        JSON.stringify({ decidedAt: "never", attemptId: ATTEMPT }),
        "utf8"
      ).toString("base64url"),
    ],
  ])("rejects a cursor that is %s", (_label, value) => {
    // Must be this specific error: the handler classifier maps it to a 400.
    // Any other throw would surface as a 500 and read as an outage.
    expect(() => decodeAttemptCursor(value)).toThrow(InvalidAttemptCursorError);
  });
});

describe("attempt tape bounds", () => {
  const parse = (input: Record<string, unknown>) =>
    PolyAccountRecentAttemptsQuerySchema.parse({
      billing_account_id: ACCOUNT,
      ...input,
    });

  it("defaults to a bounded page with both filters wide open", () => {
    const query = parse({});
    expect(query.limit).toBe(POLY_COPY_ATTEMPTS_DEFAULT_LIMIT);
    expect(query.mode).toBe("all");
    expect(query.outcome).toBe("all");
    // Page 1 omits the cutoff; the server freezes it.
    expect(query.captured_at).toBeUndefined();
  });

  it("coerces a query-string limit, because every GET param is a string", () => {
    expect(parse({ limit: "25" }).limit).toBe(25);
  });

  it(`refuses a page larger than ${POLY_COPY_ATTEMPTS_MAX_LIMIT}`, () => {
    expect(() => parse({ limit: String(POLY_COPY_ATTEMPTS_MAX_LIMIT + 1) })).toThrow();
    expect(parse({ limit: String(POLY_COPY_ATTEMPTS_MAX_LIMIT) }).limit).toBe(
      POLY_COPY_ATTEMPTS_MAX_LIMIT
    );
  });

  it.each([["0"], ["-1"]])("refuses a non-positive limit (%s)", (value) => {
    expect(() => parse({ limit: value })).toThrow();
  });

  it("refuses an inverted since/until window", () => {
    expect(() =>
      parse({
        since: "2026-10-05T00:00:00.000Z",
        until: "2026-10-04T00:00:00.000Z",
      })
    ).toThrow();
  });

  it("requires a billing account — the tape is never account-blind", () => {
    expect(() =>
      PolyAccountRecentAttemptsQuerySchema.parse({ limit: "10" })
    ).toThrow();
  });

  it("projects resolution outcome, payout, and resolved_at in the lateral seek", () => {
    const query = PolyAccountRecentAttemptsQuerySchema.parse({
      billing_account_id: ACCOUNT,
      limit: "10",
    });
    const sqlText = new PgDialect().sqlToQuery(
      copyTradeAttemptsSelect(query, "2026-10-05T00:00:00.000Z", null, 10)
    ).sql;
    expect(sqlText).toContain("SELECT o.outcome, o.payout, o.resolved_at");
    expect(sqlText).toContain("AND p.fidelity = '1h'");
    expect(sqlText).toContain("AND p.fidelity = '1d'");
  });

  it("projects maker plan fields and resolves condition titles + correlated child fills (bug.5146)", async () => {
    const cidA = `0x${"a1".repeat(32)}`;
    const cidB = `0x${"b2".repeat(32)}`;
    const cutoff = "2026-10-05T12:00:00.000Z";
    const execute = vi.fn(async (stmt: unknown) => {
      const sqlText = new PgDialect().sqlToQuery(stmt as never).sql;
      if (sqlText.includes("SET LOCAL statement_timeout")) return [];
      if (sqlText.includes("SELECT clock_timestamp()")) return [{ now: cutoff }];
      if (sqlText.includes("max(d.decided_at)") || sqlText.includes("AS most_recent")) {
        return [{ most_recent: "2026-10-05T11:59:00.000Z" }];
      }
      if (sqlText.includes("FROM poly_copy_trade_decisions d")) {
        return [
          {
            attempt_id: "att-1",
            decided_at: "2026-10-05T11:59:00.000Z",
            target_id: "00000000-0000-0000-0000-000000000000",
            target_wallet: null,
            fill_id: "sess-1:decision:1",
            market_id: `prediction-market:polymarket:${cidA}`,
            market_title: null,
            outcome_label: null,
            mode: "live",
            algorithm_id: "poly.market-maker.two-sided",
            algorithm_version_id: "1",
            config_hash: "cfg-1",
            input_snapshot_id: "snap-1",
            input_snapshot_present: true,
            assignment_id: "market-maker:local",
            correlation_id: "corr-1",
            outcome: "placed",
            reason: "quoted",
            intended_side: null,
            intended_token_id: null,
            intended_limit_price: null,
            intended_size_usdc: null,
            intended_detail: "2 quotes @ 99c",
            intended_quotes: [
              { tokenId: "tok-yes", outcome: "Yes", level: 0, limitPrice: 0.48, shares: 10, sizeUsdc: 4.8 },
              { tokenId: "tok-no", outcome: "No", level: 0, limitPrice: 0.5, shares: 10, sizeUsdc: 5.0 },
            ],
            intended_cancels: [{ orderId: "old-1" }],
            position_branch: null,
            target_position_usdc: null,
            exec_status: null,
            exec_order_id: null,
            exec_observed_at: null,
            exec_position_lifecycle: null,
            exec_price: null,
            exec_shares: null,
            exec_fees_usdc: null,
            exec_filled_size_usdc: null,
            exec_position_gap_version: null,
            exec_realized_fill_source: null,
            exec_synced_at: null,
            exec_terminal_reason: null,
            mark_price: null,
            mark_observed_at: null,
            resolution: null,
            resolution_payout: null,
            resolution_resolved_at: null,
          },
          {
            attempt_id: "att-2",
            decided_at: "2026-10-05T11:58:00.000Z",
            target_id: "00000000-0000-0000-0000-000000000000",
            target_wallet: null,
            fill_id: "sess-1:decision:0",
            market_id: `prediction-market:polymarket:${cidB}`,
            market_title: null,
            outcome_label: null,
            mode: "live",
            algorithm_id: "poly.market-maker.two-sided",
            algorithm_version_id: "1",
            config_hash: "cfg-1",
            input_snapshot_id: "snap-1",
            input_snapshot_present: true,
            assignment_id: "market-maker:local",
            correlation_id: "corr-skip",
            outcome: "skipped",
            reason: "spread_too_wide",
            intended_side: null,
            intended_token_id: null,
            intended_limit_price: null,
            intended_size_usdc: null,
            intended_detail: "spread 18c > 10c",
            intended_quotes: [],
            intended_cancels: [],
            position_branch: null,
            target_position_usdc: null,
            exec_status: null,
            exec_order_id: null,
            exec_observed_at: null,
            exec_position_lifecycle: null,
            exec_price: null,
            exec_shares: null,
            exec_fees_usdc: null,
            exec_filled_size_usdc: null,
            exec_position_gap_version: null,
            exec_realized_fill_source: null,
            exec_synced_at: null,
            exec_terminal_reason: null,
            mark_price: null,
            mark_observed_at: null,
            resolution: null,
            resolution_payout: null,
            resolution_resolved_at: null,
          },
          {
            attempt_id: "att-3",
            decided_at: "2026-10-05T11:57:00.000Z",
            target_id: "00000000-0000-0000-0000-000000000000",
            target_wallet: null,
            fill_id: "sess-1:decision:miss",
            market_id: `prediction-market:polymarket:${cidB}`,
            market_title: null,
            outcome_label: null,
            mode: "live",
            algorithm_id: "poly.market-maker.two-sided",
            algorithm_version_id: "1",
            config_hash: "cfg-1",
            input_snapshot_id: "snap-1",
            input_snapshot_present: true,
            assignment_id: "market-maker:local",
            correlation_id: "corr-missing",
            outcome: "placed",
            reason: "quoted",
            intended_side: null,
            intended_token_id: null,
            intended_limit_price: null,
            intended_size_usdc: null,
            intended_detail: "missing fill",
            intended_quotes: [],
            intended_cancels: [],
            position_branch: null,
            target_position_usdc: null,
            exec_status: null,
            exec_order_id: null,
            exec_observed_at: null,
            exec_position_lifecycle: null,
            exec_price: null,
            exec_shares: null,
            exec_fees_usdc: null,
            exec_filled_size_usdc: null,
            exec_position_gap_version: null,
            exec_realized_fill_source: null,
            exec_synced_at: null,
            exec_terminal_reason: null,
            mark_price: null,
            mark_observed_at: null,
            resolution: null,
            resolution_payout: null,
            resolution_resolved_at: null,
          },
        ];
      }
      if (sqlText.includes("FROM poly_market_metadata")) {
        return [
          { condition_id_lower: cidA, market_title: "Celtics vs Heat" },
          { condition_id_lower: cidB, market_title: "Lakers vs Nuggets" },
        ];
      }
      if (sqlText.includes("FROM poly_copy_trade_fills f")) {
        return [
          {
            correlation_id: "corr-1",
            status: "filled",
            order_id: "ord-1",
            observed_at: "2026-10-05T11:59:01.000Z",
            position_lifecycle: "open",
            token_id: "tok-yes",
            price: "0.48",
            shares: "10",
            fees_usdc: "0.02",
            filled_size_usdc: "4.80",
            synced_at: "2026-10-05T11:59:02.000Z",
            terminal_reason: null,
          },
          {
            correlation_id: "corr-1",
            status: "open",
            order_id: "ord-2",
            observed_at: "2026-10-05T11:59:03.000Z",
            position_lifecycle: "open",
            token_id: "tok-no",
            price: "0.50",
            shares: null,
            fees_usdc: null,
            filled_size_usdc: null,
            synced_at: "2026-10-05T11:59:04.000Z",
            terminal_reason: null,
          },
        ];
      }
      return [];
    });

    const query = PolyAccountRecentAttemptsQuerySchema.parse({
      billing_account_id: ACCOUNT,
      algorithm_id: "poly.market-maker.two-sided",
      limit: "10",
    });
    const res = await getRecentAttemptsForAccount({ execute } as never, query, ACCOUNT);
    expect(res?.attempts[0]).toMatchObject({
      market_title: "Celtics vs Heat",
      intended: {
        side: "BUY",
        limit_price: null,
        size_usdc: 9.8,
        detail: "2 quotes @ 99c",
        cancel_count: 1,
        quotes: [
          { token_id: "tok-yes", outcome: "Yes", side: "BUY", limit_price: 0.48, shares: 10, size_usdc: 4.8 },
          { token_id: "tok-no", outcome: "No", side: "BUY", limit_price: 0.5, shares: 10, size_usdc: 5 },
        ],
      },
      executed: {
        availability: "observed",
        status: "partial",
        fill_count: 2,
        shares: 10,
        filled_size_usdc: 4.8,
        fees_usdc: 0.02,
        price: null,
        order_id: null,
        position_lifecycle: "open",
      },
    });
    expect(res?.attempts[1]).toMatchObject({
      market_title: "Lakers vs Nuggets",
      intended: { detail: "spread 18c > 10c" },
      executed: { availability: "no_order_placed", reason: "decision_skipped" },
    });
    expect(res?.attempts[2]?.executed).toEqual({
      availability: "ledger_row_missing",
      reason: "placed_decision_without_ledger_row",
    });
  });
});
