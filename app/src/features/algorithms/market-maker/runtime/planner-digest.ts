// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/planner-digest`
 * Purpose: The planner digest of `poly.market-maker.two-sided`: the git tree
 *   hash of `app/src/features/algorithms/market-maker/planner/` (task.1791071054).
 *   The runtime stamps it on every decision row; a calibration window holds
 *   one digest (market-maker-pricing-engine §Calibration).
 * Scope: A committed constant. The runtime image has no git, so the value is
 *   fixed at commit time and CI proves it at the built head:
 *   `tests/unit/features/algorithms/market-maker-plan.test.ts` recomputes the
 *   tree hash from the files (same algorithm as `git rev-parse HEAD:<dir>`)
 *   and fails on drift, printing the value to paste here.
 * Invariants: DIGEST_MATCHES_TREE — equals `git rev-parse HEAD:app/src/features/algorithms/market-maker/planner`.
 * Side-effects: none
 * @public
 */

export const MARKET_MAKER_PLANNER_DIGEST =
	"3739137dbbc372ab13c09691b1d1edbde6c20d7c";
