// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/control`
 * Purpose: Pure control capability descriptor for the `market-maker` family.
 * Scope: Pure metadata only. Runtime control loops and DB stores live in `./runtime/`.
 * @public
 */

import type { AlgorithmControlDescriptor } from "../contract";

export const MARKET_MAKER_CONTROL: AlgorithmControlDescriptor = Object.freeze({
	family: "market-maker",
	controlSurface: "account_algorithm_control",
	capabilityIds: [
		"poly.account.algorithms.v1",
		"poly.account.algorithms-apply.v1",
	],
	targetMode: "independent",
	supportsAccountWrite: true,
});
