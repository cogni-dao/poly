// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/twin/version-key`
 * Purpose: The maker version key `(algorithm_id, planner_digest, config_hash)` and the
 *   `policy_hash` of one account, as its runtime confirms them (task.1791071152, hub atom
 *   `production-twin`).
 * Scope: Pure. No I/O, no clock. Outside `planner/`, so the planner digest is untouched.
 * Invariants:
 *   - CONFIG_HASH_IS_THE_ENTRY_CONFIG: `config_hash` is `hashCanonical` of the resolved entry
 *     config (`resolveMarketMakerEntryConfig`, parsed by the definition): the input
 *     `evaluateAlgorithm` hashes before any session change. Never the decision hash: a lane
 *     rewrites `marketCapUsd` from live open cost before the quote job hashes it (bug.5187).
 *   - POLICY_HASH_IS_THE_WHOLE_POLICY: `policy_hash` hashes `market`, `config`, `maxMarkets` and
 *     `risk`, so two revisions with one `config_hash` but different slots or risk differ.
 *   - FOLLOWED_POLICY: the follower and `twinStateOf` compare `market`, `config` and `maxMarkets`
 *     only (`makerFollowedPolicyHash`); `risk` is the assignment guard's and stays its owner's, so
 *     the twin keeps its own without skew (bug.5244, bug.5339). The journal columns and the public
 *     stamp still store the whole `policy_hash` for audit.
 *   - DIGEST_FROM_THE_RUNTIME: `planner_digest` is what the leader that runs the account wrote on
 *     its observation row. It is never inferred from a build SHA.
 *   - UNKNOWN_IS_NOT_A_MATCH: a key is `known` only while the runtime confirms the control
 *     revision (fresh, same revision, status ENABLED). Everything else is `unknown` or `off`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/production-twin, https://poly.cognidao.org/knowledge/paper-metric-set
 * @public
 */

import { hashCanonical } from "../../contract";
import { marketMakerDefinition } from "../definition";

export type Sha256Text = `sha256:${string}`;

export interface MakerVersionKey {
	readonly algorithm_id: string;
	readonly planner_digest: string;
	readonly config_hash: Sha256Text;
}

/** The runtime facts the key needs, as `poly.account.algorithms.v1` returns them. */
export interface MakerRunningFacts {
	readonly algorithmId: string;
	readonly revision: number;
	readonly desiredEnabled: boolean | null;
	/**
	 * The resolved entry config of the control policy for this account's venue, or null when the
	 * policy does not resolve. The bootstrap caller runs `resolveMarketMakerEntryConfig`.
	 */
	readonly entryConfig: unknown;
	readonly observation: {
		readonly observedRevision: number | null;
		readonly status: string | null;
		readonly availabilityReason: string | null;
		readonly plannerDigest: string | null;
	} | null;
}

export type MakerVersionState =
	| { readonly state: "known"; readonly key: MakerVersionKey }
	| { readonly state: "off" }
	| { readonly state: "unknown"; readonly reason: string };

/** Canonical hash of the parsed entry config; null when it does not parse. */
export function makerConfigHash(entryConfig: unknown): Sha256Text | null {
	if (entryConfig === null || entryConfig === undefined) return null;
	const parsed = marketMakerDefinition.parseConfig(entryConfig);
	return parsed.success ? hashCanonical(parsed.data) : null;
}

/** Canonical hash of the whole control policy; null when there is none. */
export function makerPolicyHash(
	policy: Readonly<Record<string, unknown>> | null,
): Sha256Text | null {
	return policy ? hashCanonical(policy) : null;
}

/**
 * The part of a control policy the twin follower mirrors: the selector (`market`, `maxMarkets`)
 * and the algorithm (`config`). `risk` is the assignment guard's, set by its owner through
 * `poly.account:write`, and is never followed.
 */
export function followedPolicyOf(
	policy: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
	return {
		market: policy.market,
		config: policy.config,
		maxMarkets: policy.maxMarkets,
	};
}

/**
 * Canonical hash of the followed part of a control policy (`market`, `config`, `maxMarkets`);
 * null when the policy or any followed field is missing.
 */
export function makerFollowedPolicyHash(
	policy: Readonly<Record<string, unknown>> | null,
): Sha256Text | null {
	if (!policy) return null;
	if (
		policy.market === undefined ||
		policy.market === null ||
		policy.config === undefined ||
		policy.config === null ||
		policy.maxMarkets === undefined ||
		policy.maxMarkets === null
	) {
		return null;
	}
	return hashCanonical(followedPolicyOf(policy));
}

/** One stable text form, so two keys compare by string equality. */
export function versionKeyText(key: MakerVersionKey): string {
	return `${key.algorithm_id}|${key.planner_digest}|${key.config_hash}`;
}

export function resolveMakerVersion(
	facts: MakerRunningFacts,
): MakerVersionState {
	const o = facts.observation;
	if (!o || o.observedRevision === null || o.status === null)
		return { state: "unknown", reason: "observation_missing" };
	if (o.observedRevision !== facts.revision)
		return { state: "unknown", reason: "revision_unconfirmed" };
	if (facts.desiredEnabled === false) {
		return o.status === "STOPPED"
			? { state: "off" }
			: { state: "unknown", reason: "stop_unconfirmed" };
	}
	if (facts.desiredEnabled !== true)
		return { state: "unknown", reason: "desired_unavailable" };
	if (o.availabilityReason !== null)
		return { state: "unknown", reason: `observation_${o.availabilityReason}` };
	if (o.status !== "ENABLED")
		return { state: "unknown", reason: "not_running" };
	if (!o.plannerDigest)
		return { state: "unknown", reason: "planner_digest_missing" };
	const configHash = makerConfigHash(facts.entryConfig);
	if (!configHash) return { state: "unknown", reason: "config_invalid" };
	return {
		state: "known",
		key: {
			algorithm_id: facts.algorithmId,
			planner_digest: o.plannerDigest,
			config_hash: configHash,
		},
	};
}
