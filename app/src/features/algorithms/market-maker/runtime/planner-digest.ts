// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/planner-digest`
 * Purpose: The planner digest of `poly.market-maker.two-sided`: one git tree
 *   hash over the files that decide its quotes and its market selection
 *   (task.1791071054, story.5052): `market-maker/planner/*.ts` plus the
 *   `market-ranker` selector's `selectors/market-ranker/rules/*.ts`, keyed by
 *   file name, not path. The runtime stamps it on every decision row; a
 *   calibration window holds one digest (market-maker-pricing-engine §Calibration).
 * Scope: A committed constant. The runtime image has no git, so the value is
 *   fixed at commit time and CI proves it at the built head:
 *   `tests/unit/features/algorithms/market-selector.test.ts` recomputes the
 *   tree hash from the files and fails on drift, printing the value to paste here.
 * Invariants: DIGEST_MATCHES_LOGICAL_TREE — equals the git tree hash of one
 *   flat tree holding both directories' files by name (`git mktree`); file
 *   names are unique across them, so a byte-identical move between them keeps
 *   the value (the ranker's move out of `planner/` kept 3739137d).
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract
 * Side-effects: none
 * @public
 */

export const MARKET_MAKER_PLANNER_DIGEST =
	"df6d0fe1b891d34602b95c466595ae9c9e4713b2";
