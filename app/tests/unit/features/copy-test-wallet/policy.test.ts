// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/copy-test-wallet/policy`
 * Purpose: Pin the copy_test_wallet bounds: candidate-a only, BUY at most $2,
 *   FOK price inside (0, 1), strict body, and the UTC daily cap.
 * Scope: Pure policy; the signer and route are proven live on candidate-a.
 * Invariants: CANDIDATE_A_ONLY; CAPPED.
 * Side-effects: none
 * Links: story.5037
 * @internal
 */

import { describe, expect, it } from "vitest";
import {
  copyTestOrderRequestSchema,
  copyTestWalletAllowed,
  dailyCapReached,
  MAX_ORDERS_PER_UTC_DAY,
  utcDayStartSeconds,
} from "@/features/copy-test-wallet/policy";

const TOKEN = "75219721190812345678901234567890";

describe("copy_test_wallet policy", () => {
  it("allows candidate-a and refuses every other environment", () => {
    expect(copyTestWalletAllowed("candidate-a")).toBe(true);
    for (const env of [undefined, "", "preview", "production", "local"]) {
      expect(copyTestWalletAllowed(env)).toBe(false);
    }
  });

  it("accepts a $1 BUY and a SELL", () => {
    expect(
      copyTestOrderRequestSchema.safeParse({
        side: "BUY",
        token_id: TOKEN,
        usdc: 1,
        max_price: 0.6,
      }).success
    ).toBe(true);
    expect(
      copyTestOrderRequestSchema.safeParse({
        side: "SELL",
        token_id: TOKEN,
        shares: 1.5,
        min_price: 0.4,
      }).success
    ).toBe(true);
  });

  it("refuses a BUY above $2, a price outside (0, 1), and unknown fields", () => {
    const base = { side: "BUY", token_id: TOKEN, usdc: 1, max_price: 0.6 };
    for (const bad of [
      { ...base, usdc: 2.01 },
      { ...base, max_price: 1 },
      { ...base, max_price: 0 },
      { ...base, token_id: "0xabc" },
      { ...base, to: "0x0000000000000000000000000000000000000001" },
    ]) {
      expect(copyTestOrderRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("caps orders per UTC day", () => {
    expect(dailyCapReached(MAX_ORDERS_PER_UTC_DAY - 1)).toBe(false);
    expect(dailyCapReached(MAX_ORDERS_PER_UTC_DAY)).toBe(true);
    expect(utcDayStartSeconds(new Date("2026-12-10T23:59:59Z"))).toBe(
      Date.UTC(2026, 11, 10) / 1000
    );
  });
});
