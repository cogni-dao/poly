// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/planner-digest.ts
 * Purpose: Committed SHA-256 content digest over the pure planner, fair-value, calendar, and selector modules.
 * Scope: Lives outside the hashed pure files (matching app/src/features/algorithms/*\/runtime/planner-digest.ts). Verified in kalshi-earnings.test.ts.
 * Invariants:
 *   - NON_CIRCULAR_DIGEST — hashes calendar.ts, fair-value.ts, planner.ts, and selector.ts without including itself.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @internal
 */

export const PASSIVE_NO_MENTION_PLANNER_DIGEST =
	"sha256:14a3e6e0e980ee40d2f974d34abb6d8c5be772429c4c90115ee87f387a7a3ff7";
