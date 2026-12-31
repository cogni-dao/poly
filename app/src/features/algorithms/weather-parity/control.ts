// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/control`
 * Purpose: Pure control capability descriptor for the `weather-parity` family.
 * Scope: Pure metadata only. Zero I/O, zero runtime/trading imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077
 * @public
 */

import type { AlgorithmControlDescriptor } from "../contract";

export const WEATHER_PARITY_CONTROL: AlgorithmControlDescriptor = Object.freeze(
	{
		family: "weather-parity",
		controlSurface: "account_algorithm_control",
		capabilityIds: [
			"poly.account.algorithms.v1",
			"poly.account.algorithms-apply.v1",
		],
		targetMode: "independent",
		supportsAccountWrite: true,
	},
);
