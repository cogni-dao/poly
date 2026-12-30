// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/planner-digest`
 * Purpose: The planner digest of `poly.market-maker.two-sided`: one git tree
 *   hash over the files that decide its quotes and its market selection
 *   (task.1791071054, story.5052): `market-maker/planner/*.ts` plus the
 *   `market-ranker` selector's `selectors/market-ranker/rules/*.ts`, keyed by
 *   file name, not path. The runtime stamps it on every decision row; a
 *   calibration window holds one digest (market-maker-pricing-engine §Calibration).
 * Scope: A committed constant. The runtime image has no git, so the value is
 *   fixed at commit time and CI proves it at the built head:
 *   `tests/unit/features/algorithms/market-selector.test.ts` recomputes the
 *   tree hash from the files and fails on drift, printing the value to paste here.
 * Invariants: DIGEST_MATCHES_LOGICAL_TREE — equals the git tree hash of one
 *   flat tree holding both directories' files by name (`git mktree`); file
 *   names are unique across them, so a byte-identical move between them keeps
 *   the value (the ranker's move out of `planner/` kept 3739137d).
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract
 * Side-effects: none
 * @public
 */

export const MARKET_MAKER_PLANNER_DIGEST =
	"fffc2272a650cf86236268a423902737dba1333d";

/**
 * Planner digest when `config.rewardsBand` is active (`task.1791071363`):
 * flat git tree hash over `market-maker/planner/*.ts`,
 * `market-maker/rewards-overlay.ts`, and `selectors/rewards-ranker/rules/*.ts`.
 * Verified by `app/tests/unit/features/algorithms/market-maker-rewards-overlay.test.ts`.
 */
export const MARKET_MAKER_REWARDS_PLANNER_DIGEST =
	"329e5ab2856a8b9dfd3b3aba9747e23d9f63b9b1";

/**
 * Planner digest when `config.engineVersion === "v3"` (`task.1791071405`):
 * flat git tree hash over `market-maker/planner/*.ts`,
 * `market-maker/v3-intelligent.ts`, and `selectors/market-ranker/rules/*.ts`.
 * Verified by `app/tests/unit/features/algorithms/market-maker-v3-intelligent.test.ts`
 * and `app/tests/meta/algorithm-plugin-contract.test.ts`.
 */
export const MARKET_MAKER_V3_PLANNER_DIGEST =
	"3e1996d5333ccd139c47a88704cbd10395aded78";

/**
 * Planner digest when `config.engineVersion === "v3"` and
 * `config.cycleMode === "logit_oscillator"` (`spike.5039`):
 * flat git tree hash over `market-maker/planner/*.ts`,
 * `market-maker/v3-intelligent.ts`,
 * `market-maker/logit-oscillator-cycle-maker.ts`, and
 * `selectors/market-ranker/rules/*.ts`.
 * Verified by `app/tests/unit/features/algorithms/logit-oscillator-cycle-maker.test.ts`
 * and `app/tests/meta/algorithm-plugin-contract.test.ts`.
 */
export const MARKET_MAKER_OSCILLATOR_CYCLE_PLANNER_DIGEST =
	"a55c4bbf3210c99d4e004c55b2a74ade797ba297";

/** Select the active planner digest without changing sports `RN1_V2` identity. */
export function plannerDigestForPolicy(config: unknown): string {
	if (config !== null && typeof config === "object") {
		if (
			"engineVersion" in config &&
			(config as { engineVersion?: unknown }).engineVersion === "v3"
		) {
			if (
				"cycleMode" in config &&
				(config as { cycleMode?: unknown }).cycleMode === "logit_oscillator"
			) {
				return MARKET_MAKER_OSCILLATOR_CYCLE_PLANNER_DIGEST;
			}
			return MARKET_MAKER_V3_PLANNER_DIGEST;
		}
		if (
			"rewardsBand" in config &&
			(config as { rewardsBand?: unknown }).rewardsBand !== undefined
		) {
			return MARKET_MAKER_REWARDS_PLANNER_DIGEST;
		}
	}
	return MARKET_MAKER_PLANNER_DIGEST;
}
