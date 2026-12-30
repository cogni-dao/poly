// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/planner/input-split`
 * Purpose: Splits a validated `RewardsMakerInput` into deterministic hashed
 *   economic `facts` and unhashed per-run observation timestamps (`runFacts`),
 *   enabling exact replay without clock churn in `input_snapshot_id`.
 * Scope: Pure. Relative imports only.
 * @public
 */

import type { RewardsMakerInput, RewardsMakerOpenOrder } from "./plan";

export const REWARDS_MAKER_INPUT_CONTRACT_V2 = "rewards-maker-input-v2";

export interface RewardsMakerSplitFacts {
	readonly conditionId: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number;
	readonly acceptingOrders: boolean;
	readonly minOrderUsdc: number | null;
	readonly rewardsMaxSpreadCents: number;
	readonly rewardsMinSizeShares: number;
	readonly weatherFloor: RewardsMakerInput["weatherFloor"];
	readonly yesBook: RewardsMakerInput["yesBook"];
	readonly noBook: RewardsMakerInput["noBook"];
	readonly holdings: RewardsMakerInput["holdings"];
	readonly openOrders: ReadonlyArray<Omit<RewardsMakerOpenOrder, "placedAtMs">>;
}

export interface RewardsMakerRunFacts {
	readonly nowMs: number;
	readonly endDateMs: number | null;
	readonly bookObservedAtMs: number | null;
	readonly metadataObservedAtMs: number | null;
	readonly accountObservedAtMs: number | null;
	readonly weatherObservedAtMs: number | null;
	readonly openOrderPlacedAtMs: readonly number[];
	readonly pricingRegime?: RewardsMakerInput["pricingRegime"];
}

export function splitRewardsMakerInput(input: RewardsMakerInput): {
	facts: RewardsMakerSplitFacts;
	runFacts: RewardsMakerRunFacts;
} {
	return {
		facts: {
			conditionId: input.conditionId,
			yesTokenId: input.yesTokenId,
			noTokenId: input.noTokenId,
			tickSize: input.tickSize,
			acceptingOrders: input.acceptingOrders,
			minOrderUsdc: input.minOrderUsdc,
			rewardsMaxSpreadCents: input.rewardsMaxSpreadCents,
			rewardsMinSizeShares: input.rewardsMinSizeShares,
			weatherFloor: input.weatherFloor,
			yesBook: input.yesBook,
			noBook: input.noBook,
			holdings: input.holdings,
			openOrders: input.openOrders.map(
				({ orderId, tokenId, side, price, shares }) => ({
					orderId,
					tokenId,
					side,
					price,
					shares,
				}),
			),
		},
		runFacts: {
			nowMs: input.nowMs,
			endDateMs: input.endDateMs,
			bookObservedAtMs: input.bookObservedAtMs,
			metadataObservedAtMs: input.metadataObservedAtMs,
			accountObservedAtMs: input.accountObservedAtMs,
			weatherObservedAtMs: input.weatherObservedAtMs,
			openOrderPlacedAtMs: input.openOrders.map((o) => o.placedAtMs),
			...(input.pricingRegime !== undefined
				? { pricingRegime: input.pricingRegime }
				: {}),
		},
	};
}

export function joinRewardsMakerInput(
	facts: RewardsMakerSplitFacts,
	runFacts: RewardsMakerRunFacts,
): RewardsMakerInput {
	return {
		conditionId: facts.conditionId,
		yesTokenId: facts.yesTokenId,
		noTokenId: facts.noTokenId,
		tickSize: facts.tickSize,
		acceptingOrders: facts.acceptingOrders,
		minOrderUsdc: facts.minOrderUsdc,
		rewardsMaxSpreadCents: facts.rewardsMaxSpreadCents,
		rewardsMinSizeShares: facts.rewardsMinSizeShares,
		weatherFloor: facts.weatherFloor,
		yesBook: facts.yesBook,
		noBook: facts.noBook,
		holdings: facts.holdings,
		openOrders: facts.openOrders.map((o, idx) => ({
			...o,
			placedAtMs: runFacts.openOrderPlacedAtMs[idx] ?? 0,
		})),
		nowMs: runFacts.nowMs,
		endDateMs: runFacts.endDateMs,
		bookObservedAtMs: runFacts.bookObservedAtMs,
		metadataObservedAtMs: runFacts.metadataObservedAtMs,
		accountObservedAtMs: runFacts.accountObservedAtMs,
		weatherObservedAtMs: runFacts.weatherObservedAtMs,
		...(runFacts.pricingRegime !== undefined
			? { pricingRegime: runFacts.pricingRegime }
			: {}),
	};
}
