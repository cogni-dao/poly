// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/control`
 * Purpose: Pure control capability descriptor for the `rewards-maker` family.
 * Scope: Pure metadata only. Zero I/O, zero runtime/trading imports.
 * @public
 */

import type { AlgorithmControlDescriptor } from "../contract";

export const REWARDS_MAKER_CONTROL: AlgorithmControlDescriptor = Object.freeze({
	family: "rewards-maker",
	controlSurface: "account_algorithm_control",
	capabilityIds: [
		"poly.account.algorithms.v1",
		"poly.account.algorithms-apply.v1",
	],
	targetMode: "independent",
	supportsAccountWrite: true,
});
