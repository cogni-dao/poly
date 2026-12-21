// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/twin/bindings`
 * Purpose: The code-named accounts of the production twin per deploy environment
 *   (task.1791071152, hub atom `production-twin`): which account publishes the public
 *   twin-source stamp, and which twin follows which stamp; plus the paper arms each environment
 *   publishes by alias and the lane origins another environment may read them from
 *   (task.1791071166).
 * Scope: Constants and lookups. No I/O.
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
/**
 * The preview paper fleet (task.1791071190): four keyed paper accounts that one fleet operator
 * principal reads and switches. The six keyless legacy arms (reference-01, hedge-100-01,
 * rank1217-*) were stopped and are no longer named here.
 */
const PREVIEW_FLEET_T0B_ACCOUNT_ID = "ea50fc8f-e918-45f5-a939-857a14404a2b";
const PREVIEW_FLEET_T5B_ACCOUNT_ID = "8cd920df-5f7b-463e-b607-fe9a7bd81f07";
const PREVIEW_FLEET_03_ACCOUNT_ID = "6ff6ea71-3a86-4a65-b3ed-435df1e27b0d";
const PREVIEW_FLEET_04_ACCOUNT_ID = "e7b20f9a-27b7-43cb-be9d-61f784e318d8";
/**
 * The preview twin (the "R arm"): fleet-03. RESERVED_TWIN: the follower owns its `market`, `config`
 * and `maxMarkets`, so the fleet operator may enable or disable it and never configures those (an
 * operator rule, not enforced in code). Its `risk` stays its owner's: the owner raises it through
 * `poly.account:write`, and the follower writes it back unchanged (bug.5244).
 */
const PREVIEW_TWIN_ACCOUNT_ID = PREVIEW_FLEET_03_ACCOUNT_ID;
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
		twinBillingAccountId: PREVIEW_TWIN_ACCOUNT_ID,
		algorithmId: MARKET_MAKER_ALGORITHM_ID,
	},
	"candidate-a": {
		sourceEnvironment: "candidate-a",
		sourceUrl: `https://poly-test.cognidao.org${TWIN_SOURCE_PATH}`,
		twinBillingAccountId: CANDIDATE_PROOF_TWIN_ACCOUNT_ID,
		algorithmId: MARKET_MAKER_ALGORITHM_ID,
	},
};

/**
 * Paper arms each environment publishes one stamp for (task.1791071166), by public alias. The ids
 * stay in code and never reach a stamp body (a stated deviation from preview-paper-experiments,
 * as for the twin above). The legacy owners approved publication on task.1791071166; the fleet
 * owners are this node's own paper principals and publish on task.1791071190. Removing an alias
 * withdraws its stamp: the route 404s with no database read.
 */
const ARMS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	preview: {
		"fleet-t0b": PREVIEW_FLEET_T0B_ACCOUNT_ID,
		"fleet-t5b": PREVIEW_FLEET_T5B_ACCOUNT_ID,
		"fleet-03": PREVIEW_FLEET_03_ACCOUNT_ID,
		"fleet-04": PREVIEW_FLEET_04_ACCOUNT_ID,
	},
	"candidate-a": {
		"proof-source-01": CANDIDATE_PROOF_SOURCE_ACCOUNT_ID,
	},
};

/** Lanes another environment may read arm stamps from, with their public origin. No other URL. */
export const ARM_LANES: Readonly<Record<string, string>> = {
	preview: "https://poly-preview.cognidao.org",
	"candidate-a": "https://poly-test.cognidao.org",
};

/** The public aliases an environment names, in code order. */
export function armAliasesFor(environment: string): readonly string[] {
	return Object.keys(ARMS[environment] ?? {});
}

/** The account behind one published alias in this environment, or null. */
export function armAccountFor(
	environment: string | undefined,
	alias: string,
): string | null {
	if (!environment) return null;
	const arms = ARMS[environment];
	return arms && Object.hasOwn(arms, alias) ? (arms[alias] ?? null) : null;
}

/** The public stamp URL of one arm on one lane, or null when the lane or alias is not named. */
export function armStampUrl(lane: string, alias: string): string | null {
	const origin = Object.hasOwn(ARM_LANES, lane) ? ARM_LANES[lane] : undefined;
	if (!origin || !armAliasesFor(lane).includes(alias)) return null;
	return `${origin}${TWIN_SOURCE_PATH}?arm=${encodeURIComponent(alias)}&settled=1`;
}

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
