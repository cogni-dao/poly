// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/late-settle/control`
 * Purpose: Pure control capability descriptor for the `late-settle` family.
 * Scope: Pure metadata only. Zero I/O, zero trading/runtime imports.
 * @public
 */

import type { AlgorithmControlDescriptor } from "../contract";

export const LATE_SETTLE_CONTROL: AlgorithmControlDescriptor = Object.freeze({
	family: "late-settle",
	controlSurface: "lane_assignment",
	capabilityIds: [],
	targetMode: "independent",
	supportsAccountWrite: false,
});
