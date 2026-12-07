// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Diagnostics only: never truncate the action/query population. */
export const ORDER_TOKEN_SAMPLE_LIMIT = 32;
const TOKEN_DIAGNOSTIC_MAX_LENGTH = 78;

/** Legacy/malformed values are represented by null, never copied unbounded. */
export function diagnosticTokenId(value: unknown): string | null {
  return typeof value === "string" && value.length <= TOKEN_DIAGNOSTIC_MAX_LENGTH && /^[1-9][0-9]*$/.test(value) ? value : null;
}

export function summarizeOrderTokens<T>(rows: readonly T[], tokenOf: (row: T) => unknown) {
  const sampleSize = Math.min(rows.length, ORDER_TOKEN_SAMPLE_LIMIT);
  const tokens = new Set<string>();
  let malformed = 0;
  for (const row of rows.slice(0, sampleSize)) {
    const token = diagnosticTokenId(tokenOf(row));
    if (token === null) malformed++;
    else tokens.add(token);
  }
  return {
    matched_count: rows.length,
    matched_token_ids: [...tokens],
    token_rows_sampled: sampleSize,
    token_sample_truncated: rows.length > sampleSize,
    malformed_tokens_sampled: malformed,
  };
}
