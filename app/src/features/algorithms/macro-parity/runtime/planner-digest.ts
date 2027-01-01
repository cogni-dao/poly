// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/runtime/planner-digest`
 * Purpose: The planner digest of `poly.macro-parity`: a SHA-256 content hash
 *   over the files that decide its quotes and market selection:
 *   `macro-parity/planner/*.ts` plus
 *   `selectors/macro-parity-ranker/rules/*.ts`, keyed by file name
 *   (`filename + "\0" + bytes + "\0"`, UTF-8 sorted).
 * Scope: A committed constant. Runtime images have no git or `.ts` sources;
 *   `app/tests/meta/algorithm-plugin-contract.test.ts` recomputes this digest
 *   and fails on drift.
 * Invariants: DIGEST_MATCHES_PLANNER_AND_SELECTOR_FILES — flat directories,
 *   unique file names, `sha256:<64-lowercase-hex>` format.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/story.5078
 * @public
 */

export const MACRO_PARITY_PLANNER_DIGEST =
	"sha256:cc59117e8d0075f2f6b299d563af46faadb12462c1956bdd16910b4a0e0d309a";
