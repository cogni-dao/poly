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
	"sha256:3aa9e5f42881f28ac43ef3829dda9599e0528e3a79893bf35c68d024a90320d7";
