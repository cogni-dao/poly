// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Exact decimal asset identity; never coerce through Number or repair unknown input. */
export function isCanonicalTokenId(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && /^(0|[1-9][0-9]*)$/.test(value);
}
export function assertCanonicalTokenId(value: unknown): asserts value is string {
  if (!isCanonicalTokenId(value)) throw new Error("Invalid order token identity");
}
