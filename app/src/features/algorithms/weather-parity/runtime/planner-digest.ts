// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/runtime/planner-digest`
 * Purpose: The planner digest of `poly.weather-parity`: a SHA-256 content hash
 *   over the files that decide its quotes and market selection:
 *   `weather-parity/planner/*.ts` plus
 *   `selectors/weather-parity-ranker/rules/*.ts`, keyed by file name
 *   (`filename + "\0" + bytes + "\0"`, UTF-8 sorted).
 * Scope: A committed constant. Runtime images have no git or `.ts` sources;
 *   `app/tests/meta/algorithm-plugin-contract.test.ts` recomputes this digest
 *   and fails on drift.
 * Invariants: DIGEST_MATCHES_PLANNER_AND_SELECTOR_FILES — flat directories,
 *   unique file names, `sha256:<64-lowercase-hex>` format.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/story.5077
 * @public
 */

export const WEATHER_PARITY_PLANNER_DIGEST =
	"sha256:5604a49efa96bf3dd5fe678fcc1a25048bc116df0ee1925d982b2ce0a539d99f";
