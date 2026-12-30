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
  PolyAccountRecentAttemptsResponseSchema,
} from "@cogni/poly-node-contracts";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
  computeValidMid,
  copyTradeAttemptsSelect,
  decodeAttemptCursor,
  encodeAttemptCursor,
  foldCorrelatedFillStatus,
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
    const cidC = `0x${"c3".repeat(32)}`;
    const cutoff = "2026-10-05T12:00:00.000Z";
    const algoVersion = `sha256:${"a".repeat(64)}`;
    const cfgHash = `sha256:${"b".repeat(64)}`;
    const snapId = `sha256:${"c".repeat(64)}`;
    const attId1 = "11111111-1111-4111-8111-111111111101";
    const attId2 = "11111111-1111-4111-8111-111111111102";
    const attId3 = "11111111-1111-4111-8111-111111111103";
    const attId4 = "11111111-1111-4111-8111-111111111104";
    let corrSqlObserved = "";
    let metaSqlObserved = "";

    const selectSql = new PgDialect().sqlToQuery(
      copyTradeAttemptsSelect(
        PolyAccountRecentAttemptsQuerySchema.parse({
          billing_account_id: ACCOUNT,
          algorithm_id: "poly.market-maker.two-sided",
          limit: "10",
        }),
        cutoff,
        null,
        10
      )
    ).sql;
    expect(selectSql).toContain("AS intended_detail");
    expect(selectSql).toContain("AS intended_quotes");
    expect(selectSql).toContain("AS intended_cancels");
    expect(selectSql).toContain("jsonb_array_length(d.intent->'plan'->'quotes') = 1");

    const execute = vi.fn(async (stmt: unknown) => {
      const sqlText = new PgDialect().sqlToQuery(stmt as never).sql;
      if (sqlText.includes("SET LOCAL statement_timeout")) return [];
      if (sqlText.includes("SELECT clock_timestamp()")) return [{ now: cutoff }];
      if (sqlText.includes("AS most_recent")) {
        return [{ most_recent: "2026-10-05T11:59:00.000Z" }];
      }
      if (sqlText.includes("FROM poly_copy_trade_decisions d")) {
        return [
          {
            attempt_id: attId1,
            decided_at: "2026-10-05T11:59:00.000Z",
            target_id: "00000000-0000-0000-0000-000000000000",
            target_wallet: null,
            fill_id: "sess-1:decision:1",
            market_id: `prediction-market:polymarket:${cidA}`,
            market_title: "Market 0xa1a1...",
            outcome_label: null,
            mode: "live",
            algorithm_id: "poly.market-maker.two-sided",
            algorithm_version_id: algoVersion,
            config_hash: cfgHash,
            input_snapshot_id: snapId,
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
            attempt_id: attId2,
            decided_at: "2026-10-05T11:58:00.000Z",
            target_id: "00000000-0000-0000-0000-000000000000",
            target_wallet: null,
            fill_id: "sess-1:decision:0",
            market_id: `prediction-market:polymarket:${cidB}`,
            market_title: null,
            outcome_label: null,
            mode: "live",
            algorithm_id: "poly.market-maker.two-sided",
            algorithm_version_id: algoVersion,
            config_hash: cfgHash,
            input_snapshot_id: snapId,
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
            attempt_id: attId3,
            decided_at: "2026-10-05T11:57:00.000Z",
            target_id: "00000000-0000-0000-0000-000000000000",
            target_wallet: null,
            fill_id: "sess-1:decision:miss",
            market_id: `prediction-market:polymarket:${cidB}`,
            market_title: null,
            outcome_label: null,
            mode: "live",
            algorithm_id: "poly.market-maker.two-sided",
            algorithm_version_id: algoVersion,
            config_hash: cfgHash,
            input_snapshot_id: snapId,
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
          {
            attempt_id: attId4,
            decided_at: "2026-10-05T11:56:00.000Z",
            target_id: "00000000-0000-0000-0000-000000000000",
            target_wallet: null,
            fill_id: "sess-1:decision:single",
            market_id: `prediction-market:polymarket:${cidC}`,
            market_title: null,
            outcome_label: null,
            mode: "live",
            algorithm_id: "poly.market-maker.two-sided",
            algorithm_version_id: algoVersion,
            config_hash: cfgHash,
            input_snapshot_id: snapId,
            input_snapshot_present: true,
            assignment_id: "market-maker:local",
            correlation_id: "corr-single",
            outcome: "placed",
            reason: "quoted",
            intended_side: null,
            intended_token_id: null,
            intended_limit_price: null,
            intended_size_usdc: null,
            intended_detail: "1 quote @ 44c",
            intended_quotes: [
              { tokenId: "tok-single", outcome: "Yes", level: 0, limitPrice: 0.44, shares: 10, sizeUsdc: 4.4 },
            ],
            intended_cancels: [],
            position_branch: null,
            target_position_usdc: null,
            exec_status: null,
            exec_order_id: null,
            exec_observed_at: null,
            exec_position_gap_version: null,
            exec_realized_fill_source: null,
            exec_position_lifecycle: null,
            exec_price: null,
            exec_shares: null,
            exec_fees_usdc: null,
            exec_filled_size_usdc: null,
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
        metaSqlObserved = sqlText;
        return [
          { condition_id_lower: cidA, market_title: "Celtics vs Heat" },
          { condition_id_lower: cidB, market_title: "Lakers vs Nuggets" },
          { condition_id_lower: cidC, market_title: "Knicks vs 76ers" },
        ];
      }
      if (sqlText.includes("FROM poly_copy_trade_fills f")) {
        corrSqlObserved = sqlText;
        return [
          {
            correlation_id: "corr-1",
            mode: "live",
            fill_count: 2,
            statuses: ["filled", "open"],
            any_positive_filled_shares: true,
            order_id: null,
            observed_at: "2026-10-05T11:59:03.000Z",
            synced_at: "2026-10-05T11:59:04.000Z",
            position_lifecycle: "open",
            shares: "10",
            filled_size_usdc: "4.8",
            fees_usdc: "0.02",
            single_token_id: "tok-no",
            token_count: 2,
            null_token_count: 0,
            single_price: null,
            terminal_reason: null,
          },
          {
            correlation_id: "corr-single",
            mode: "live",
            fill_count: 2,
            statuses: ["filled", "filled"],
            any_positive_filled_shares: true,
            order_id: null,
            observed_at: "2026-10-05T11:56:03.000Z",
            synced_at: "2026-10-05T11:56:04.000Z",
            position_lifecycle: "open",
            shares: "10",
            filled_size_usdc: "4.4",
            fees_usdc: "0",
            single_token_id: "tok-single",
            token_count: 1,
            null_token_count: 0,
            single_price: null,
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
    expect(metaSqlObserved).toContain("ORDER BY m.fetched_at DESC, m.condition_id");
    expect(corrSqlObserved).toContain("CROSS JOIN LATERAL");
    expect(corrSqlObserved).toContain("AND f.correlation_id = k.cid");
    expect(corrSqlObserved).toContain("AND f.mode = k.mode");
    expect(PolyAccountRecentAttemptsResponseSchema.safeParse(res).success).toBe(true);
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
    expect(res?.attempts[3]).toMatchObject({
      market_title: "Knicks vs 76ers",
      intended: {
        side: "BUY",
        token_id: "tok-single",
        limit_price: 0.44,
        size_usdc: 4.4,
      },
      executed: {
        availability: "observed",
        status: "filled",
        fill_count: 2,
        price: 0.44,
        shares: 10,
        filled_size_usdc: 4.4,
      },
    });
  });

  it("folds multi-fill ledger statuses deterministically without masking errors or non-filled legs (bug.5146)", () => {
    expect(foldCorrelatedFillStatus(["filled", "filled"], true)).toBe("filled");
    expect(foldCorrelatedFillStatus(["filled", "canceled"], false)).toBe("partial");
    expect(foldCorrelatedFillStatus(["filled", "open"], false)).toBe("partial");
    expect(foldCorrelatedFillStatus(["filled", "error"], true)).toBe("partial");
    expect(foldCorrelatedFillStatus(["filled", "error"], false)).toBe("error");
    expect(foldCorrelatedFillStatus(["open", "error"], false)).toBe("error");
    expect(foldCorrelatedFillStatus(["open", "pending"], false)).toBe("open");
    expect(foldCorrelatedFillStatus(["pending", "canceled"], false)).toBe("pending");
  });

  it("computes valid two-sided mid and refuses crossed, one-sided, boundary, or null prices", () => {
    expect(computeValidMid(0.405, 0.42)).toBeCloseTo(0.4125, 8);
    expect(computeValidMid("0.49", "0.51")).toBeCloseTo(0.5, 8);
    expect(computeValidMid(0.5, 0.5)).toBeNull();
    expect(computeValidMid(0.6, 0.5)).toBeNull();
    expect(computeValidMid(0, 0.5)).toBeNull();
    expect(computeValidMid(0.5, 1)).toBeNull();
    expect(computeValidMid(null, 0.5)).toBeNull();
    expect(computeValidMid(0.5, undefined)).toBeNull();
  });

  it("hydrates 2-leg 1-filled/1-canceled without coalescing intended_token_id and covers BUY/SELL markout_60s + all unavailable reasons", async () => {
    const cid = `0x${"d4".repeat(32)}`;
    const marketId = `prediction-market:polymarket:${cid}`;
    const cutoff = "2026-10-05T12:10:00.000Z";
    const algoVersion = `sha256:${"a".repeat(64)}`;
    const cfgHash = `sha256:${"b".repeat(64)}`;
    const snapId = `sha256:${"c".repeat(64)}`;
    let markoutSqlObserved = "";

    const baseRow = (overrides: Record<string, unknown>) => ({
      target_id: "00000000-0000-0000-0000-000000000000",
      target_wallet: null,
      market_id: marketId,
      market_title: "Test Market",
      outcome_label: null,
      mode: "paper",
      algorithm_id: "poly.market-maker.two-sided",
      algorithm_version_id: algoVersion,
      config_hash: cfgHash,
      input_snapshot_id: snapId,
      input_snapshot_present: true,
      assignment_id: "market-maker:local",
      outcome: "placed",
      reason: "quoted",
      intended_side: null,
      intended_token_id: null,
      intended_limit_price: null,
      intended_size_usdc: null,
      intended_detail: "2 quotes",
      intended_quotes: [
        { tokenId: "tok-yes", outcome: "Yes", level: 0, limitPrice: 0.45, shares: 10, sizeUsdc: 4.5 },
        { tokenId: "tok-no", outcome: "No", level: 0, limitPrice: 0.52, shares: 10, sizeUsdc: 5.2 },
      ],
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
      exec_side: null,
      exec_token_id: null,
      exec_fill_at: null,
      mark_price: null,
      mark_observed_at: null,
      resolution: null,
      resolution_payout: null,
      resolution_resolved_at: null,
      ...overrides,
    });

    const rows = [
      // 1: 2-leg quote, 1 BUY filled (tok-yes @ 0.45) + 1 canceled (tok-no) -> markout BUY +5c
      baseRow({ attempt_id: "11111111-1111-4111-8111-111111111201", decided_at: "2026-10-05T12:00:00.000Z", fill_id: "f:1", correlation_id: "corr-buy" }),
      // 2: 2-leg quote, 1 SELL filled (tok-no @ 0.60) -> markout SELL +10c when mid=0.50
      baseRow({ attempt_id: "11111111-1111-4111-8111-111111111202", decided_at: "2026-10-05T12:00:00.000Z", fill_id: "f:2", correlation_id: "corr-sell" }),
      // 2b: 2-leg quote, 1 SELL filled (tok-no @ 0.50) -> markout SELL 0 (no -0) when mid=0.50
      baseRow({ attempt_id: "11111111-1111-4111-8111-111111111208", decided_at: "2026-10-05T12:00:00.000Z", fill_id: "f:2b", correlation_id: "corr-sell-flat" }),
      // 3: no filled leg
      baseRow({ attempt_id: "11111111-1111-4111-8111-111111111203", decided_at: "2026-10-05T12:00:00.000Z", fill_id: "f:3", correlation_id: "corr-nofill", outcome: "skipped" }),
      // 4: multi-token fill ambiguous
      baseRow({ attempt_id: "11111111-1111-4111-8111-111111111204", decided_at: "2026-10-05T12:00:00.000Z", fill_id: "f:4", correlation_id: "corr-multi" }),
      // 5: horizon incomplete (fill_at at 12:09:30, cutoff 12:10:00)
      baseRow({ attempt_id: "11111111-1111-4111-8111-111111111205", decided_at: "2026-10-05T12:09:20.000Z", fill_id: "f:5", correlation_id: "corr-horizon" }),
      // 6: snapshot expired
      baseRow({ attempt_id: "11111111-1111-4111-8111-111111111206", decided_at: "2026-10-05T12:00:00.000Z", fill_id: "f:6", correlation_id: "corr-expired" }),
      // 7: no mid at 60s
      baseRow({ attempt_id: "11111111-1111-4111-8111-111111111207", decided_at: "2026-10-05T12:00:00.000Z", fill_id: "f:7", correlation_id: "corr-nomid" }),
    ];

    const execute = vi.fn(async (stmt: unknown) => {
      const sqlText = new PgDialect().sqlToQuery(stmt as never).sql;
      if (sqlText.includes("SET LOCAL statement_timeout")) return [];
      if (sqlText.includes("SELECT clock_timestamp()")) return [{ now: cutoff }];
      if (sqlText.includes("AS most_recent")) return [{ most_recent: "2026-10-05T12:09:20.000Z" }];
      if (sqlText.includes("FROM poly_copy_trade_decisions d\n")) return rows;
      if (sqlText.includes("FROM poly_copy_trade_fills f")) {
        const makeAgg = (corr: string, extra: Record<string, unknown>) => ({
          correlation_id: corr,
          mode: "paper",
          fill_count: 2,
          statuses: ["filled", "canceled"],
          any_positive_filled_shares: true,
          order_id: null,
          observed_at: "2026-10-05T12:00:01.000Z",
          synced_at: "2026-10-05T12:00:02.000Z",
          position_lifecycle: "open",
          shares: "10",
          filled_size_usdc: "4.5",
          fees_usdc: "0",
          single_token_id: "tok-no",
          token_count: 2, // canceled sibling leg makes unfiltered token_count=2
          null_token_count: 0,
          single_price: null,
          terminal_reason: "stale_bid",
          filled_token_id: "tok-yes",
          filled_token_count: 1,
          filled_null_token_count: 0,
          filled_side: "BUY",
          filled_side_count: 1,
          filled_null_side_count: 0,
          filled_shares: "10",
          filled_notional_usdc: "4.5",
          filled_null_notional_count: 0,
          filled_at: "2026-10-05T12:01:00.000Z",
          ...extra,
        });
        return [
          makeAgg("corr-buy", {}),
          makeAgg("corr-sell", { filled_token_id: "tok-no", filled_side: "SELL", filled_notional_usdc: "6.0" }),
          makeAgg("corr-sell-flat", { filled_token_id: "tok-no", filled_side: "SELL", filled_notional_usdc: "5.0" }),
          makeAgg("corr-multi", { filled_token_count: 2 }),
          makeAgg("corr-horizon", { filled_at: "2026-10-05T12:09:30.000Z" }),
          makeAgg("corr-expired", {}),
          makeAgg("corr-nomid", {}),
        ];
      }
      if (sqlText.includes("FROM (VALUES") && sqlText.includes("poly_market_price_history")) {
        return [
          {
            token_id: "tok-yes",
            cid_lower: cid,
            mark_price: "0.51",
            mark_observed_at: "2026-10-05T12:05:00.000Z",
            resolution: "winner",
            resolution_payout: "1",
            resolution_resolved_at: "2026-10-05T12:09:00.000Z",
          },
          {
            token_id: "tok-no",
            cid_lower: cid,
            mark_price: "0.49",
            mark_observed_at: "2026-10-05T12:05:00.000Z",
            resolution: null,
            resolution_payout: null,
            resolution_resolved_at: null,
          },
        ];
      }
      if (sqlText.includes("poly_algorithm_input_snapshots s")) {
        markoutSqlObserved = sqlText;
        return [
          {
            attempt_id: "11111111-1111-4111-8111-111111111201",
            decided_at: "2026-10-05T12:02:05.000Z",
            input_snapshot_id: snapId,
            snapshot_present: true,
            best_bid: 0.49,
            best_ask: 0.51,
          },
          {
            attempt_id: "11111111-1111-4111-8111-111111111202",
            decided_at: "2026-10-05T12:02:05.000Z",
            input_snapshot_id: snapId,
            snapshot_present: true,
            best_bid: 0.49,
            best_ask: 0.51,
          },
          {
            attempt_id: "11111111-1111-4111-8111-111111111208",
            decided_at: "2026-10-05T12:02:05.000Z",
            input_snapshot_id: snapId,
            snapshot_present: true,
            best_bid: 0.49,
            best_ask: 0.51,
          },
          {
            attempt_id: "11111111-1111-4111-8111-111111111206",
            decided_at: "2026-10-05T12:02:05.000Z",
            input_snapshot_id: snapId,
            snapshot_present: false,
            best_bid: null,
            best_ask: null,
          },
        ];
      }
      return [];
    });

    const query = PolyAccountRecentAttemptsQuerySchema.parse({
      billing_account_id: ACCOUNT,
      algorithm_id: "poly.market-maker.two-sided",
      limit: "20",
    });
    const res = await getRecentAttemptsForAccount({ execute } as never, query, ACCOUNT);
    expect(PolyAccountRecentAttemptsResponseSchema.safeParse(res).success).toBe(true);
    expect(markoutSqlObserved).toContain("AND d2.mode = k.mode");
    expect(markoutSqlObserved).toContain("AND (d2.intent->>'market_id') = k.market_id");
    expect(markoutSqlObserved).toContain("jsonb_array_elements");
    expect(markoutSqlObserved).toContain("WITH ORDINALITY");
    expect(markoutSqlObserved).toContain("ORDER BY k.attempt_id, m.decided_at ASC, m.id ASC");

    const byId = new Map(res?.attempts.map((a) => [a.attempt_id, a]));
    const buy = byId.get("11111111-1111-4111-8111-111111111201");
    // INTENDED_VS_EXECUTED_NEVER_COALESCE: intended.token_id remains null on 2-leg quote.
    expect(buy?.intended.token_id).toBeNull();
    expect(buy?.intended.quotes?.[0]?.mark).toEqual({
      availability: "available",
      price: 0.51,
      observed_at: "2026-10-05T12:05:00.000Z",
    });
    expect(buy?.intended.quotes?.[1]?.outcome_resolution).toEqual({
      availability: "unavailable",
      reason: "market_unresolved",
    });
    expect(buy?.mark).toEqual({
      availability: "available",
      price: 0.51,
      observed_at: "2026-10-05T12:05:00.000Z",
    });
    expect(buy?.markout_60s).toEqual({
      availability: "available",
      horizon_sec: 60,
      side: "BUY",
      fill_price: 0.45,
      mid_60s: 0.5,
      markout_cents: 5,
      observed_at: "2026-10-05T12:02:05.000Z",
      source: "decision_book_top",
    });

    const sell = byId.get("11111111-1111-4111-8111-111111111202");
    expect(sell?.markout_60s).toMatchObject({
      availability: "available",
      side: "SELL",
      fill_price: 0.6,
      mid_60s: 0.5,
      markout_cents: 10,
    });
    const sellFlat = byId.get("11111111-1111-4111-8111-111111111208");
    expect(sellFlat?.markout_60s).toMatchObject({
      availability: "available",
      side: "SELL",
      fill_price: 0.5,
      mid_60s: 0.5,
      markout_cents: 0,
    });
    if (sellFlat?.markout_60s?.availability === "available") {
      expect(Object.is(sellFlat.markout_60s.markout_cents, 0)).toBe(true);
    }

    expect(byId.get("11111111-1111-4111-8111-111111111203")?.markout_60s).toEqual({ availability: "unavailable", reason: "no_filled_leg" });
    expect(byId.get("11111111-1111-4111-8111-111111111204")?.markout_60s).toEqual({ availability: "unavailable", reason: "multi_token_fill_ambiguous" });
    expect(byId.get("11111111-1111-4111-8111-111111111205")?.markout_60s).toEqual({ availability: "unavailable", reason: "horizon_incomplete" });
    expect(byId.get("11111111-1111-4111-8111-111111111206")?.markout_60s).toEqual({ availability: "unavailable", reason: "snapshot_expired" });
    expect(byId.get("11111111-1111-4111-8111-111111111207")?.markout_60s).toEqual({ availability: "unavailable", reason: "no_mid_at_60s" });
  });
});
