// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/runtime/planner-digest`
 * Purpose: The planner digest of `poly.metar-lock`: a SHA-256 content hash
 *   over the files that decide its quotes and market selection:
 *   `metar-lock/planner/*.ts` plus `selectors/metar-weather-ranker/rules/*.ts`,
 *   keyed by file name (`filename + "\0" + bytes + "\0"`, UTF-8 sorted).
 * Scope: A committed constant. Runtime images have no git or `.ts` sources;
 *   `app/tests/meta/algorithm-plugin-contract.test.ts` recomputes this digest
 *   and fails on drift.
 * Invariants: DIGEST_MATCHES_PLANNER_AND_SELECTOR_FILES — flat directories,
 *   unique file names, `sha256:<64-lowercase-hex>` format.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/story.5073
 * @public
 */

export const METAR_LOCK_PLANNER_DIGEST =
	"sha256:95318b2f24963dbfe404bdd375744fcd52121c876191f51e7b61ca264ebcb9c7";
