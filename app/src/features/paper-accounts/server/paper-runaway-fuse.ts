// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/paper-accounts/server/paper-runaway-fuse`
 * Purpose: The one numeric spend ceiling code keeps on an ordinary paper account.
 * Invariants:
 *   - ONE_CAP_LAYER: every real loss, capital or spend limit is the account's
 *     assignment guard `risk` policy ([bug.5197]). This fuse sits far above any
 *     limit an owner would set; it only stops a runaway loop and is never shown
 *     to a model or an algorithm.
 *   - Fits the `numeric(10,2)` grant columns and `daily >= per_order`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate
 * @internal
 */

/** USDC spent in any rolling 24 h on one ordinary paper account. */
export const PAPER_RUNAWAY_FUSE_USDC_24H = 1_000_000;
