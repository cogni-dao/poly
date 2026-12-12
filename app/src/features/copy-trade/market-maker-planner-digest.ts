// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-planner-digest`
 * Purpose: The planner digest of `poly.market-maker.two-sided`: the git tree
 *   hash of `app/src/features/copy-trade/market-maker/` (task.1791071054).
 *   The runtime stamps it on every decision row; a calibration window holds
 *   one digest (market-maker-pricing-engine §Calibration).
 * Scope: A committed constant. The runtime image has no git, so the value is
 *   fixed at commit time and CI proves it at the built head:
 *   `tests/unit/features/copy-trade/market-maker-plan.test.ts` recomputes the
 *   tree hash from the files (same algorithm as `git rev-parse HEAD:<dir>`)
 *   and fails on drift, printing the value to paste here.
 * Invariants: DIGEST_MATCHES_TREE — equals `git rev-parse HEAD:app/src/features/copy-trade/market-maker`.
 * Side-effects: none
 * @public
 */

export const MARKET_MAKER_PLANNER_DIGEST =
	"ae2e9ab176d2fcf35b030cef7ec57e8bcdc1a5b9";
