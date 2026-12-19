// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/twin/bindings`
 * Purpose: The code-named accounts of the production twin per deploy environment
 *   (task.1791071152, hub atom `production-twin`): which account publishes the public
 *   twin-source stamp, and which twin follows which stamp.
 * Scope: Constants and one lookup. No I/O.
 * Invariants:
 *   - NAMED_IN_CODE: a source publishes only while it is named here. Removing the name withdraws
 *     the stamp (the route answers 404 with no database read).
 *   - PRODUCTION_RUNS_NO_FOLLOWER: production publishes and never follows.
 *   - TWINS_ARE_PAPER: every twin here is a paper account; the follower refuses a twin that
 *     resolves to the live venue.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @internal
 */

import { MARKET_MAKER_ALGORITHM_ID } from "@cogni/poly-node-contracts";

/** The production maker account; its owner approves publication on task.1791071152. */
const PRODUCTION_MAKER_ACCOUNT_ID = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
/** Preview reference-01 (paper). */
const PREVIEW_REFERENCE_01_ACCOUNT_ID = "4d8118c7-aaa5-478b-9bce-687c8ab12dbf";
/** Candidate-a throwaway paper owners that prove the loop before merge. */
const CANDIDATE_PROOF_SOURCE_ACCOUNT_ID =
	"edf5393f-5bec-49ad-8972-00bc8dc8434b";
const CANDIDATE_PROOF_TWIN_ACCOUNT_ID = "ff249be7-edb3-4118-84f0-29b81c213a1c";

export const TWIN_SOURCE_PATH = "/api/v1/public/poly/maker-twin-source";

export interface TwinFollowBinding {
	readonly sourceEnvironment: string;
	readonly sourceUrl: string;
	readonly twinBillingAccountId: string;
	readonly algorithmId: typeof MARKET_MAKER_ALGORITHM_ID;
}

const SOURCES: Readonly<Record<string, string>> = {
	production: PRODUCTION_MAKER_ACCOUNT_ID,
	"candidate-a": CANDIDATE_PROOF_SOURCE_ACCOUNT_ID,
};

const FOLLOWERS: Readonly<Record<string, TwinFollowBinding>> = {
	preview: {
		sourceEnvironment: "production",
		sourceUrl: `https://poly.cognidao.org${TWIN_SOURCE_PATH}`,
		twinBillingAccountId: PREVIEW_REFERENCE_01_ACCOUNT_ID,
		algorithmId: MARKET_MAKER_ALGORITHM_ID,
	},
	"candidate-a": {
		sourceEnvironment: "candidate-a",
		sourceUrl: `https://poly-test.cognidao.org${TWIN_SOURCE_PATH}`,
		twinBillingAccountId: CANDIDATE_PROOF_TWIN_ACCOUNT_ID,
		algorithmId: MARKET_MAKER_ALGORITHM_ID,
	},
};

/** The account this environment publishes, or null (route 404s). */
export function twinSourceAccountFor(
	environment: string | undefined,
): string | null {
	return environment ? (SOURCES[environment] ?? null) : null;
}

/** The twin this environment follows, or null (no follower job). */
export function twinFollowBindingFor(
	environment: string | undefined,
): TwinFollowBinding | null {
	if (!environment || environment === "production") return null;
	return FOLLOWERS[environment] ?? null;
}
