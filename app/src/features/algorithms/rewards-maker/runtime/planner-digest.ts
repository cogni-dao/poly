// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/runtime/planner-digest`
 * Purpose: The planner digest of `poly.rewards-maker`: a SHA-256 content hash
 *   over the files that decide its quotes and market selection:
 *   `rewards-maker/planner/*.ts` plus `selectors/rewards-ranker/rules/*.ts`,
 *   keyed by file name (`filename + "\0" + bytes + "\0"`, UTF-8 sorted).
 * Scope: A committed constant. Runtime images have no git or `.ts` sources;
 *   `app/tests/meta/algorithm-plugin-contract.test.ts` recomputes this digest
 *   and fails on drift.
 * Invariants: DIGEST_MATCHES_PLANNER_AND_SELECTOR_FILES — flat directories,
 *   unique file names, `sha256:<64-lowercase-hex>` format (matches
 *   `hashCanonical` and `rewards-maker.test.ts`).
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/task.1791071362
 * Side-effects: none
 * @public
 */

export const REWARDS_MAKER_PLANNER_DIGEST =
	"sha256:e80ca2a07ca1b8f8300dc253149361190374955a45e361a935026ea9ef52e8e6";
