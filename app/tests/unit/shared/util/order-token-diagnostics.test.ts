// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
import { describe, expect, it } from "vitest";
import { diagnosticTokenId, ORDER_TOKEN_SAMPLE_LIMIT, summarizeOrderTokens } from "@/shared/util/order-token-diagnostics";

describe("bounded order token diagnostics", () => {
  it("bounds work and output without mutating or truncating action rows", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ token: String(i + 1) }));
    let reads = 0;
    const summary = summarizeOrderTokens(rows, row => { reads++; return row.token; });
    expect(reads).toBe(ORDER_TOKEN_SAMPLE_LIMIT);
    expect(summary).toMatchObject({ matched_count: 100, token_rows_sampled: 32, token_sample_truncated: true, malformed_tokens_sampled: 0 });
    expect(summary.matched_token_ids).toHaveLength(32);
    expect(rows).toHaveLength(100);
    expect(rows[99].token).toBe("100");
  });
  it("reports empty and complete exact-token populations honestly", () => {
    expect(summarizeOrderTokens([], String)).toEqual({ matched_count: 0, matched_token_ids: [], token_rows_sampled: 0, token_sample_truncated: false, malformed_tokens_sampled: 0 });
    expect(summarizeOrderTokens(["101", "101"], String)).toMatchObject({ matched_count: 2, matched_token_ids: ["101"], token_sample_truncated: false });
  });
  it("bounds legacy value length and marks malformed samples without serializing them", () => {
    expect(diagnosticTokenId("9".repeat(79))).toBeNull();
    expect(diagnosticTokenId("9".repeat(78))).toHaveLength(78);
    expect(summarizeOrderTokens([null, "01", " 1", "9".repeat(10000), "123"], value => value)).toMatchObject({ matched_token_ids: ["123"], malformed_tokens_sampled: 4, matched_count: 5 });
  });
});
