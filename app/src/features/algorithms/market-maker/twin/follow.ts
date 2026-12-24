// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/twin/follow`
 * Purpose: Decide what the twin follower does on one tick: which account-control commands
 *   bring the twin to the source's maker policy, and which journal state the tick records
 *   (task.1791071152, hub atom `production-twin`).
 * Scope: Pure. The job reads the stamp and the twin, calls this, and runs the commands through
 *   `executeAccountWrite` as `node-ai`.
 * Invariants:
 *   - FOLLOW_SELECTOR_AND_ALGORITHM: the twin gets the source's `market`, `config` and `maxMarkets`,
 *     compared by canonical hash. `risk` is the assignment guard's and stays the twin owner's:
 *     a configure carries the twin's own current `risk` (the source's only when the twin has
 *     none readable), so a risk-only difference writes nothing and the guard is never asked to
 *     take the source's cap (bug.5244).
 *   - KEEP_THE_OWNERS_CHOICE: an enabled twin is disabled, configured and enabled again; a
 *     disabled twin is written only to finish a cycle this follower started: its latest command is a
 *     follower `disable` or `configure`. A twin the owner disabled, or never configured, gets no
 *     write.
 *   - NO_WRITE_ON_DOUBT: an unreadable source, an invalid source policy or a missing twin control
 *     yields no command.
 *   - SOURCE_IS_READ_ONLY: nothing here addresses the source account.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @public
 */

import type { TwinState, TwinStateReason } from "./skew";
import {
	type MakerVersionState,
	makerFollowedPolicyHash,
	type Sha256Text,
} from "./version-key";

/** Every follower command carries this key prefix; it marks the follower's own commands. */
export const TWIN_FOLLOW_KEY_PREFIX = "twin-follow:";

export interface TwinControlFacts {
	readonly revision: number;
	readonly desiredEnabled: boolean | null;
	readonly effectiveConfig: Readonly<Record<string, unknown>> | null;
}

export interface TwinLastCommand {
	readonly actorIsFollower: boolean;
	readonly action: string | null;
	readonly idempotencyKey: string;
}

export type TwinFollowStep = {
	readonly action: "disable" | "configure" | "enable";
	readonly expectedRevision: number;
	readonly idempotencyKey: string;
};

export type TwinFollowPlan =
	| {
			readonly kind: "none";
			readonly reason:
				| "in_sync"
				| "source_unreadable"
				| "source_policy_unavailable"
				| "source_revision_backwards"
				| "twin_control_missing"
				| "twin_off_by_owner";
	  }
	| {
			readonly kind: "apply";
			readonly reason: "policy_changed" | "resume_enable" | "resume_cycle";
			readonly policy: Readonly<Record<string, unknown>>;
			readonly steps: readonly TwinFollowStep[];
	  };

function stepKey(
	sourceRevision: number,
	twinRevision: number,
	action: TwinFollowStep["action"],
): string {
	return `${TWIN_FOLLOW_KEY_PREFIX}${sourceRevision}:${twinRevision}:${action}`;
}

function startedByFollower(last: TwinLastCommand | null): boolean {
	return (
		last?.actorIsFollower === true &&
		last.action !== "enable" &&
		last.idempotencyKey.startsWith(TWIN_FOLLOW_KEY_PREFIX)
	);
}

/** The source's followed fields with the twin's own `risk`; the source's only when the twin has none. */
function configurePolicyOf(
	source: Readonly<Record<string, unknown>>,
	twin: Readonly<Record<string, unknown>> | null,
): Readonly<Record<string, unknown>> {
	const risk = twin?.risk;
	return risk === undefined || risk === null ? source : { ...source, risk };
}

export function planTwinFollow(input: {
	readonly source: {
		readonly revision: number;
		readonly effectiveConfig: Readonly<Record<string, unknown>> | null;
	} | null;
	readonly twin: TwinControlFacts | null;
	readonly lastTwinCommand: TwinLastCommand | null;
	/** Highest source revision this process has seen; a lower one is never followed. */
	readonly lastSourceRevision: number | null;
}): TwinFollowPlan {
	const { source, twin } = input;
	if (!source) return { kind: "none", reason: "source_unreadable" };
	if (!source.effectiveConfig)
		return { kind: "none", reason: "source_policy_unavailable" };
	if (
		input.lastSourceRevision !== null &&
		source.revision < input.lastSourceRevision
	)
		return { kind: "none", reason: "source_revision_backwards" };
	if (!twin) return { kind: "none", reason: "twin_control_missing" };

	const sourceFollowedHash = makerFollowedPolicyHash(source.effectiveConfig);
	if (!sourceFollowedHash)
		return { kind: "none", reason: "source_policy_unavailable" };
	const policy = configurePolicyOf(
		source.effectiveConfig,
		twin.effectiveConfig,
	);
	const resume = startedByFollower(input.lastTwinCommand);
	const r = twin.revision;
	const same =
		makerFollowedPolicyHash(twin.effectiveConfig) === sourceFollowedHash;

	if (same) {
		if (twin.desiredEnabled === false && !resume)
			return { kind: "none", reason: "twin_off_by_owner" };
		return twin.desiredEnabled === false && resume
			? {
					kind: "apply",
					reason: "resume_enable",
					policy,
					steps: [
						{
							action: "enable",
							expectedRevision: r,
							idempotencyKey: stepKey(source.revision, r, "enable"),
						},
					],
				}
			: { kind: "none", reason: "in_sync" };
	}

	if (twin.desiredEnabled === true) {
		return {
			kind: "apply",
			reason: "policy_changed",
			policy,
			steps: [
				{
					action: "disable",
					expectedRevision: r,
					idempotencyKey: stepKey(source.revision, r, "disable"),
				},
				{
					action: "configure",
					expectedRevision: r + 1,
					idempotencyKey: stepKey(source.revision, r + 1, "configure"),
				},
				{
					action: "enable",
					expectedRevision: r + 2,
					idempotencyKey: stepKey(source.revision, r + 2, "enable"),
				},
			],
		};
	}

	// Disabled: only a cycle this follower started may continue (KEEP_THE_OWNERS_CHOICE).
	if (twin.desiredEnabled !== false || !resume)
		return { kind: "none", reason: "twin_off_by_owner" };
	return {
		kind: "apply",
		reason: "resume_cycle",
		policy,
		steps: [
			{
				action: "configure",
				expectedRevision: r,
				idempotencyKey: stepKey(source.revision, r, "configure"),
			},
			{
				action: "enable",
				expectedRevision: r + 1,
				idempotencyKey: stepKey(source.revision, r + 1, "enable"),
			},
		],
	};
}

export interface TwinSideVersion {
	readonly version: MakerVersionState;
	/** Hash of the followed policy (`market`, `config`, `maxMarkets`); null when unavailable. */
	readonly followedPolicyHash: Sha256Text | null;
}

/**
 * The journal state of one tick. Match needs the same version key and the same followed policy
 * hash (`market`, `config`, `maxMarkets` — never assignment-guard `risk`); missing followed
 * hashes fail closed as `unknown`. Every other reading names the first part that differs.
 */
export function twinStateOf(input: {
	readonly source: TwinSideVersion | null;
	readonly twin: TwinSideVersion | null;
}): { readonly state: TwinState; readonly reason: TwinStateReason | null } {
	const { source, twin } = input;
	if (!source || source.version.state === "unknown")
		return { state: "unknown", reason: "source_unknown" };
	if (source.version.state === "off")
		return { state: "source_off", reason: null };
	if (!twin || twin.version.state === "unknown")
		return { state: "unknown", reason: "twin_unknown" };
	if (twin.version.state === "off")
		return { state: "skew", reason: "twin_off" };
	const s = source.version.key;
	const t = twin.version.key;
	if (s.planner_digest !== t.planner_digest)
		return { state: "skew", reason: "planner" };
	if (s.algorithm_id !== t.algorithm_id || s.config_hash !== t.config_hash)
		return { state: "skew", reason: "config" };
	if (!source.followedPolicyHash)
		return { state: "unknown", reason: "source_unknown" };
	if (!twin.followedPolicyHash)
		return { state: "unknown", reason: "twin_unknown" };
	if (source.followedPolicyHash !== twin.followedPolicyHash)
		return { state: "skew", reason: "policy" };
	return { state: "match", reason: null };
}
