// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/paper-accounts`
 * Purpose: Canonical entry point for the paper-trading-account feature slice.
 * Scope: Re-exports only. Defines no behavior.
 * Invariants: Callers import from here, not from internal paths.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/capability-plane-contract, migration 0082
 * @public
 */

export { derivePaperAccountAddress } from "./paper-account-address";
export {
	createExecutionVenueResolver,
	createPaperTenantUserResolver,
	type ExecutionVenue,
	type ExecutionVenueResolver,
	ExecutionVenueUnresolvedError,
	type ExecutionVenueUnresolvedReason,
	LIVE_CONNECTION_KIND,
	type PaperTenantUserResolver,
} from "./server/execution-venue";
export {
	computePaperCarryOverPosition,
	createPaperVenue,
	evaluatePaperCapWindows,
	evaluatePaperGrantPreconditions,
	evaluatePaperRunawayFuse,
	type PaperAccountIdentity,
	PaperAccountUnavailableError,
	type PaperAuthorizeResult,
	type PaperCarryOverFillRow,
	type PaperGrantFacts,
	type PaperVenuePort,
} from "./server/paper-venue";
export {
	PAPER_CONNECTION_KIND,
	type ProvisionPaperAccountInput,
	type ProvisionPaperAccountResult,
	provisionPaperAccount,
	readPaperExperiment,
} from "./server/provision-paper-account";
