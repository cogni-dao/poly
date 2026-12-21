// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/twin`
 * Purpose: Pure barrel of the production twin (task.1791071152, hub atom `production-twin`):
 *   the confirmed version key, the public stamp builder, the follower plan and the skew fold.
 * Scope: Pure. No I/O.
 * @public
 */

export {
	planTwinFollow,
	TWIN_FOLLOW_KEY_PREFIX,
	type TwinControlFacts,
	type TwinFollowPlan,
	type TwinFollowStep,
	type TwinLastCommand,
	type TwinSideVersion,
	twinStateOf,
} from "./follow";
export {
	foldTwinSkew,
	TWIN_ROW_GRACE_MS,
	TWIN_ROW_REFRESH_MS,
	TWIN_STATE_REASONS,
	TWIN_STATES,
	type TwinSkewFold,
	type TwinState,
	type TwinStateReason,
	type TwinStateRow,
} from "./skew";
export {
	buildTwinSource,
	sourceSideOf,
	TWIN_SETTLED_WINDOW_DAYS,
	twinSettledOf,
	twinSettledWindow,
} from "./source";
export {
	followedPolicyOf,
	type MakerRunningFacts,
	type MakerVersionKey,
	type MakerVersionState,
	makerConfigHash,
	makerFollowedPolicyHash,
	makerPolicyHash,
	resolveMakerVersion,
	type Sha256Text,
	versionKeyText,
} from "./version-key";
