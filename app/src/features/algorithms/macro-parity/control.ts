// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/control`
 * Purpose: Pure control capability descriptor for the `macro-parity` family.
 * Scope: Pure metadata only. Zero I/O, zero runtime/trading imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078
 * @public
 */

import type { AlgorithmControlDescriptor } from "../contract";

export const MACRO_PARITY_CONTROL: AlgorithmControlDescriptor = Object.freeze({
	family: "macro-parity",
	controlSurface: "account_algorithm_control",
	capabilityIds: [
		"poly.account.algorithms.v1",
		"poly.account.algorithms-apply.v1",
	],
	targetMode: "independent",
	supportsAccountWrite: true,
});
