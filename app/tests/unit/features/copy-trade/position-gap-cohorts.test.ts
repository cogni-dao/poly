// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";

import {
	enteredPositionGapMarkets,
	isEnteredMarketCohort,
	marketEntryCohortCreations,
	type PositionGapCohortState,
	type PositionGapEnteredMarket,
	type ProjectPositionGapCohortsInput,
	projectPositionGapCohorts,
} from "@/features/copy-trade/position-gap-cohorts";

const leg = {
	conditionId: "condition-1",
	tokenId: "token-yes",
	marketId: "prediction-market:polymarket:condition-1",
	outcome: "YES",
	shares: 100,
	marketKey: "event-1",
};

const entered: ReadonlyMap<string, PositionGapEnteredMarket> = new Map([
	["event-1", { ratio: 0.1, enteredAtMs: 1_000 }],
]);

function cohort(
	overrides: Partial<PositionGapCohortState>,
): PositionGapCohortState {
	return {
		id: "cohort-1",
		cohortKey: "cohort-1",
		sourceKind: "market_entry",
		conditionId: leg.conditionId,
		tokenId: leg.tokenId,
		marketId: leg.marketId,
		outcome: leg.outcome,
		targetDeltaShares: 100,
		scaleAtCreation: 0.1,
		allowedMirrorShares: 10,
		benchmarkTargetVwap: 0.4,
		acquiredShares: 0,
		openOrderShares: 0,
		remainingShares: 10,
		createdAtMs: 1_000,
		marketKey: "event-1",
		...overrides,
	};
}

function base(
	overrides: Partial<ProjectPositionGapCohortsInput> = {},
): ProjectPositionGapCohortsInput {
	return {
		existing: [],
		targetLegs: [leg],
		enteredMarkets: entered,
		activity: [],
		snapshotId: "snapshot-1",
		snapshotHash: "hash-1",
		configRevision: "revision-1",
		nowMs: 5_000,
		...overrides,
	};
}

function buy(overrides: Partial<{ observedAtMs: number; tokenId: string }>) {
	return {
		fillId: "data-api:trade-1",
		side: "BUY" as const,
		conditionId: leg.conditionId,
		tokenId: leg.tokenId,
		marketId: leg.marketId,
		outcome: leg.outcome,
		shares: 20,
		price: 0.35,
		observedAtMs: 2_000,
		...overrides,
	};
}

describe("projectPositionGapCohorts (story.5035 market entry)", () => {
	it("never creates entry rows itself: entry belongs to the planner", () => {
		const result = projectPositionGapCohorts(
			base({ enteredMarkets: new Map() }),
		);

		expect(result.creations).toEqual([]);
		expect(result.reductions).toEqual([]);
	});

	it("writes a plan's entries as market_entry cohorts that pin the ratio", () => {
		const creations = marketEntryCohortCreations({
			entries: [
				{
					marketKey: "event-1",
					ratio: 0.1,
					entryNeedUsdc: 4,
					legs: [
						{
							cohortId: "entry-key",
							conditionId: leg.conditionId,
							tokenId: leg.tokenId,
							targetShares: 100,
							allowedMirrorShares: 10,
							benchmarkTargetVwap: 0.4,
						},
					],
				},
			],
			marketIdFor: () => leg.marketId,
			outcomeFor: () => "0",
			snapshotId: "snapshot-1",
			snapshotHash: "hash-1",
			configRevision: "revision-1",
			nowMs: 1_000,
		});

		expect(creations).toEqual([
			expect.objectContaining({
				cohortKey: "entry-key",
				sourceKind: "market_entry",
				sourceEventId: null,
				scaleAtCreation: 0.1,
				allowedMirrorShares: 10,
				remainingShares: 10,
				benchmarkTargetVwap: 0.4,
				createdAtMs: 1_000,
				provenance: expect.objectContaining({
					market_key: "event-1",
					entry_need_usdc: 4,
				}),
			}),
		]);
		const projected = projectPositionGapCohorts(
			base({
				existing: [cohort({ cohortKey: "entry-key", id: "entry-key" })],
			}),
		);
		expect(enteredPositionGapMarkets(projected.cohorts)).toEqual(
			new Map([["event-1", { ratio: 0.1, enteredAtMs: 1_000 }]]),
		);
	});

	it("does not manufacture entitlement when the configured ratio changes", () => {
		const result = projectPositionGapCohorts(
			base({
				existing: [cohort({})],
				configRevision: "revision-2",
			}),
		);

		expect(result.creations).toEqual([]);
		expect(result.cohorts[0]?.allowedMirrorShares).toBe(10);
	});

	it("follows a target BUY after entry at the pinned ratio and dedupes replay", () => {
		const activity = [buy({})];
		const first = projectPositionGapCohorts(base({ activity }));
		const replay = projectPositionGapCohorts(
			base({
				activity,
				existing: [
					cohort({
						id: "persisted",
						cohortKey: first.creations[0]?.cohortKey ?? "missing",
						sourceKind: "target_buy",
						allowedMirrorShares: 2,
						remainingShares: 2,
					}),
				],
			}),
		);

		expect(first.creations).toEqual([
			expect.objectContaining({
				sourceKind: "target_buy",
				targetDeltaShares: 20,
				scaleAtCreation: 0.1,
				allowedMirrorShares: 2,
				benchmarkTargetVwap: 0.35,
				provenance: expect.objectContaining({ market_key: "event-1" }),
			}),
		]);
		expect(
			first.cohorts.find(
				(entry) => entry.cohortKey === first.creations[0]?.cohortKey,
			)?.marketKey,
		).toBe("event-1");
		expect(replay.creations).toEqual([]);
	});

	it("ignores a BUY at or before entry and a BUY in a market not entered", () => {
		const atEntry = projectPositionGapCohorts(
			base({ activity: [buy({ observedAtMs: 1_000 })] }),
		);
		const notEntered = projectPositionGapCohorts(
			base({
				targetLegs: [{ ...leg, marketKey: "event-2" }],
				activity: [buy({})],
			}),
		);

		expect(atEntry.creations).toEqual([]);
		expect(notEntered.creations).toEqual([]);
	});

	it("reduces highest benchmark then newest to the pinned ratio and never reduces acquired shares", () => {
		const result = projectPositionGapCohorts(
			base({
				targetLegs: [{ ...leg, shares: 50 }],
				existing: [
					cohort({
						id: "low",
						cohortKey: "low",
						benchmarkTargetVwap: 0.3,
						createdAtMs: 1_000,
					}),
					cohort({
						id: "high-old",
						cohortKey: "high-old",
						sourceKind: "target_buy",
						benchmarkTargetVwap: 0.7,
						allowedMirrorShares: 4,
						remainingShares: 4,
						createdAtMs: 2_000,
					}),
					cohort({
						id: "high-new",
						cohortKey: "high-new",
						sourceKind: "target_buy",
						benchmarkTargetVwap: 0.7,
						allowedMirrorShares: 3,
						acquiredShares: 2,
						remainingShares: 1,
						createdAtMs: 3_000,
					}),
				],
			}),
		);

		expect(result.reductions.map((entry) => entry.cohortId)).toEqual([
			"high-new",
			"high-old",
			"low",
		]);
		expect(
			result.cohorts.find((entry) => entry.id === "high-new"),
		).toMatchObject({ allowedMirrorShares: 2, acquiredShares: 2 });
		expect(result.cohorts.find((entry) => entry.id === "low")).toMatchObject({
			allowedMirrorShares: 3,
		});
	});

	it("leaves rows of earlier versions inert: never reduced, never followed", () => {
		const legacy = cohort({
			id: "legacy",
			cohortKey: "legacy",
			sourceKind: "activation",
			marketKey: null,
			allowedMirrorShares: 50,
			remainingShares: 50,
		});
		const result = projectPositionGapCohorts(
			base({ targetLegs: [{ ...leg, shares: 10 }], existing: [legacy] }),
		);

		expect(result.reductions).toEqual([]);
		expect(result.cohorts).toEqual([legacy]);
		expect(isEnteredMarketCohort(legacy, entered)).toBe(false);
		expect(isEnteredMarketCohort(cohort({}), entered)).toBe(true);
	});

	it("reduces a leg that left the target book to its acquired shares", () => {
		const result = projectPositionGapCohorts(
			base({
				targetLegs: [],
				existing: [cohort({ acquiredShares: 4, remainingShares: 6 })],
			}),
		);

		expect(result.reductions).toEqual([
			expect.objectContaining({
				cohortId: "cohort-1",
				allowedMirrorShares: 4,
				remainingShares: 0,
			}),
		]);
	});

	it("counts fully acquired (resolved-like) rows in the per-token allowance, so live cohorts shrink (bug.5051 behavior pin)", () => {
		// loadCohorts must keep returning resolved rows: dropping them would leave
		// the live cohort at 8 instead of shrinking it to 2.
		const result = projectPositionGapCohorts(
			base({
				targetLegs: [{ ...leg, shares: 120 }],
				existing: [
					cohort({
						id: "resolved-like",
						cohortKey: "resolved-like",
						allowedMirrorShares: 10,
						acquiredShares: 10,
						remainingShares: 0,
						createdAtMs: 1_000,
					}),
					cohort({
						id: "live",
						cohortKey: "live",
						sourceKind: "target_buy",
						allowedMirrorShares: 8,
						remainingShares: 8,
						createdAtMs: 2_000,
					}),
				],
			}),
		);

		expect(result.reductions.map((entry) => entry.cohortId)).toEqual(["live"]);
		expect(result.cohorts.map((entry) => entry.id).sort()).toEqual([
			"live",
			"resolved-like",
		]);
		expect(result.cohorts.find((entry) => entry.id === "live")).toMatchObject({
			allowedMirrorShares: 2,
		});
	});
});
