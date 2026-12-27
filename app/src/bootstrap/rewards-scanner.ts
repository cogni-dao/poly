// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/rewards-scanner`
 * Purpose: Process-singleton wiring for the MM-A Liquidity Rewards continuous
 *   pool scanner (`task.1791071197`, `liquidity-rewards-roadmap` R1a).
 * Scope: Bootstrap composition root only. Zero Postgres connections.
 * Side-effects: creates processSingletons (`globalThis` registry).
 * Links: https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap,
 *   work/items/task.1791071197
 * @public
 */

import {
	createRewardsUniverseSource,
	type RewardsUniverseSource,
} from "@/adapters/server/market-data/rewards-universe-source";
import {
	REWARDS_RANKER_ABSENT_VERSION,
	REWARDS_RANKER_V3_VERSION,
	type RewardsRankerVersion,
	rankRewardsAtVersion,
	resolveRewardsRankerVersion,
	selectRewardsSeedsAtVersion,
} from "@/features/algorithms/selectors";
import {
	createRewardsScannerService,
	type RewardsScannerService,
} from "@/features/rewards-scanner/server/rewards-scanner-service";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";
import { processSingleton } from "@/shared/util/process-singleton";

export const POLY_REWARDS_UNIVERSE_SOURCE_KEY =
	"poly.market-data.rewards-universe-source";
export const POLY_REWARDS_SCANNER_SERVICE_KEY = "poly.rewards.scanner-service";

export function getRewardsScannerService(): RewardsScannerService {
	const log = makeLogger({ component: "rewards-scanner" });
	const preselectVersion = resolveRewardsRankerVersion(
		REWARDS_RANKER_V3_VERSION,
	);
	if (!preselectVersion) {
		throw new Error("rewards-scanner: rewards-ranker/v3 unavailable");
	}
	const universe: RewardsUniverseSource = processSingleton(
		POLY_REWARDS_UNIVERSE_SOURCE_KEY,
		() =>
			createRewardsUniverseSource({
				selectSeeds: (seeds, options) =>
					selectRewardsSeedsAtVersion(preselectVersion, seeds, options),
			}),
	);

	return processSingleton(POLY_REWARDS_SCANNER_SERVICE_KEY, () =>
		createRewardsScannerService({
			readUniverse: () => universe.read(),
			resolveVersion: (version) => resolveRewardsRankerVersion(version),
			defaultVersionId: REWARDS_RANKER_ABSENT_VERSION,
			rankMarkets: (version, request) =>
				rankRewardsAtVersion(version as RewardsRankerVersion, {
					markets: request.markets as unknown as Parameters<
						typeof rankRewardsAtVersion
					>[1]["markets"],
					nowMs: request.nowMs,
					scoringSlotCapUsd: request.scoringSlotCapUsd,
				}),
			logger: log,
			scanEventName: EVENT_NAMES.POLY_REWARDS_SCAN,
		}),
	);
}
