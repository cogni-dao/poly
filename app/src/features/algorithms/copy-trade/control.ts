// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/copy-trade/control`
 * Purpose: Pure control capability descriptor for the `copy-trade` family.
 * Scope: Pure metadata only. Zero I/O, zero trading/runtime imports.
 * @public
 */

import type { AlgorithmControlDescriptor } from "../contract";

export const COPY_TRADE_CONTROL: AlgorithmControlDescriptor = Object.freeze({
	family: "copy-trade",
	controlSurface: "copy_setup_target",
	capabilityIds: [
		"poly.account.copy-setup.v1",
		"poly.account.copy-setup-apply.v1",
	],
	targetMode: "copy_target",
	supportsAccountWrite: true,
});
