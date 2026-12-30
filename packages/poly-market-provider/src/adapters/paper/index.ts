// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/paper`
 * Purpose: Barrel export for the paper-trading adapter.
 * Scope: Re-exports only. Does not contain runtime logic.
 * Invariants: PACKAGES_NO_ENV.
 * Side-effects: none
 * @public
 */

export {
	PaperAdapter,
	type PaperAdapterConfig,
	PaperAdapterError,
	type PaperCarryOverPositionResolver,
	type PaperCarryOverRead,
	PaperDispatchFenceError,
	type PaperPositionReconciledEvent,
	type PaperReconciledPositions,
	type PaperSimulatorLostSegment,
} from "./paper.adapter.js";
