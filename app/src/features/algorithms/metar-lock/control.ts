// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/control`
 * Purpose: Pure control capability descriptor for the `metar-lock` family.
 *   Slice 1 registers as `planner_only` (`supportsAccountWrite: false`) until
 *   Slice 1b (`risk.*` caps) and Slice 2 (runtime, DB CHECK, multi-family
 *   dispatch, and `>=30d` R2 replay) prove controllability.
 * Scope: Pure metadata only. Zero I/O, zero runtime/trading imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5073
 * @public
 */

import type { AlgorithmControlDescriptor } from "../contract";

export const METAR_LOCK_CONTROL: AlgorithmControlDescriptor = Object.freeze({
	family: "metar-lock",
	controlSurface: "planner_only",
	capabilityIds: [],
	targetMode: "independent",
	supportsAccountWrite: false,
});
