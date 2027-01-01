// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/runtime/post-trough-digest`
 * Purpose: The planner digest of the isolated `daily_low` morning post-trough
 *   lock path: a SHA-256 content hash over `metar-lock/post-trough.ts`,
 *   `metar-lock/planner/*.ts`, `selectors/metar-weather-ranker/rules/*.ts`, and
 *   `selectors/metar-weather-ranker/daily-low-guard.ts`, keyed by file name
 *   (`filename + "\0" + bytes + "\0"`, UTF-8 sorted).
 * Scope: A committed constant. Lives outside `planner-digest.ts` during Slice 1
 *   to avoid overlapping PR #1020 and keep `METAR_LOCK_PLANNER_DIGEST` untouched.
 *   `app/tests/meta/algorithm-plugin-contract.test.ts` recomputes this digest
 *   and fails on drift.
 * Invariants: DIGEST_MATCHES_POST_TROUGH_AND_SELECTOR_FILES — flat directories,
 *   unique file names, `sha256:<64-lowercase-hex>` format.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/story.5076
 * @public
 */

export const METAR_LOCK_POST_TROUGH_PLANNER_DIGEST =
	"sha256:7c79d18e496a66c3c534b7f342fe60f2ac117cbea3257a536ae2cc184a0aa9da";
