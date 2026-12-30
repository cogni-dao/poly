// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/control`
 * Purpose: Pure control capability descriptor for the `metar-lock` family.
 *   Slice 2 registers `account_algorithm_control` for multi-family control
 *   dispatch; preview paper activation remains gated on `>=30d` R2 replay
 *   and live `diagnostic_cross` stays hard-blocked outside paper/non-prod.
 * Scope: Pure metadata only. Zero I/O, zero runtime/trading imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5073
 * @public
 */

import type { AlgorithmControlDescriptor } from "../contract";

export const METAR_LOCK_CONTROL: AlgorithmControlDescriptor = Object.freeze({
	family: "metar-lock",
	controlSurface: "account_algorithm_control",
	capabilityIds: [
		"poly.account.algorithms.v1",
		"poly.account.algorithms-apply.v1",
	],
	targetMode: "independent",
	supportsAccountWrite: true,
});
