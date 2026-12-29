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
	"sha256:5c33bc6aacfa791efbe448ad500d48fadc03bbbb20361ccbbe9072b8f3bea791";
