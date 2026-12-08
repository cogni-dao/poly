// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Position-gap planner input fixture shared by the run-facts unit and component tests. */
import type { TargetBookSnapshotV1 } from "@cogni/poly-market-provider";

import type { PositionGapBookInputV1 } from "@/features/copy-trade/position-gap-v3/model";

export const TARGET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
export const REVISION = "0123456789abcdef0123456789abcdef01234567";
export const NOW = Date.parse("2026-10-08T02:30:00.000Z");
export const BLOCK = 95_148_252;

export function book(): TargetBookSnapshotV1 {
	return {
		version: 1,
		snapshotId: "snapshot-1",
		targetWallet: TARGET,
		fullRefreshAtMs: NOW - 1_000,
		updatedAtMs: NOW - 500,
		expiresAtMs: NOW + 30_000,
		complete: true,
		refreshStats: {
			kind: "full",
			discoveryRows: 2,
			conditionCount: 1,
			dataApiCalls: 2,
			sourceComputedAt: "2026-10-08T02:29:59.000Z",
			sourceMaxSyncedBlock: BLOCK,
		},
		conditions: [
			{
				conditionId: "condition-1",
				marketTitle: "Will it rain?",
				marketSlug: "will-it-rain",
				eventTitle: "Weather",
				eventSlug: "weather",
				status: "OPEN",
				redeemable: false,
				endDate: "2026-10-09",
				negativeRisk: false,
				tokens: [
					{
						tokenId: "condition-1-yes",
						oppositeTokenId: "condition-1-no",
						outcomeIndex: 0,
						outcome: "Yes",
						oppositeOutcome: "No",
						shares: 10,
						markPrice: 0.5,
						averagePrice: 0.5,
					},
					{
						tokenId: "condition-1-no",
						oppositeTokenId: "condition-1-yes",
						outcomeIndex: 1,
						outcome: "No",
						oppositeOutcome: "Yes",
						shares: 0,
						markPrice: 0.5,
						averagePrice: 0.5,
					},
				],
			},
		],
	};
}

export function input(): PositionGapBookInputV1 {
	return {
		nowMs: NOW,
		snapshot: book(),
		sleeveBudgetUsdc: 10,
		targetCashPusdUsdc: 0,
		targetCashUsdcEUsdc: 0,
		targetCashObservedBlock: BLOCK,
		actualWalletCashUsdc: 10,
		confirmedBuyNotionalCashHeadroomUsdc: 10,
		confirmedSleeveHeadroomUsdc: 10,
		confirmedStrategyCapHeadroomUsdc: 10,
		confirmedAccountCapHeadroomUsdc: 10,
		confirmedPerOrderCapUsdc: 2,
		confirmedRemainingIntentCount: 8,
		maxIntents: 8,
		venues: [
			{
				conditionId: "condition-1",
				status: "accepting_orders",
				quotes: [
					{
						tokenId: "condition-1-yes",
						bestAsk: 0.5,
						tickSize: 0.01,
						minOrderShares: 1,
						minOrderUsdc: 1,
					},
				],
			},
		],
		cohorts: [
			{
				cohortId: "activation:condition-1-yes",
				conditionId: "condition-1",
				tokenId: "condition-1-yes",
				kind: "activation",
				allowedMirrorShares: 10,
				acquiredMirrorShares: 0,
				availableNewBuyShares: 10,
				targetVwap: 0.5,
			},
		],
		holdings: [],
		openBuyOrders: [],
		unmanagedBuyExposure: [],
	};
}
