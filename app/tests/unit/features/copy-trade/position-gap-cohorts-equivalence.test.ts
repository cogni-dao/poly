// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/copy-trade/position-gap-cohorts-equivalence`
 * Purpose: Property and scale checks for the cohort projection on randomized
 *   production-shaped and adversarial-id fixtures.
 * Scope: Pure.
 * Invariants: DETERMINISTIC (input order does not change output), NO_MUTATION,
 *   LEGACY_ROWS_ARE_INERT, ALLOWANCE_NEVER_INCREASES_IN_PLACE, and the
 *   bug.5520 linear grouping stays fast on 20k cohorts.
 * Notes: story.5035 changed the projection's semantics (market entry, pinned
 *   ratio), so the verbatim pre-bug.5520 oracle that proved the old refactor
 *   output-identical no longer describes the contract and was retired.
 * Side-effects: console timing output only
 * Links: bug.5520, story.5035, src/features/copy-trade/position-gap-cohorts.ts
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
	isEnteredMarketCohort,
	type PositionGapCohortState,
	type PositionGapEnteredMarket,
	type PositionGapTargetActivity,
	type PositionGapTargetLeg,
	type ProjectPositionGapCohortsInput,
	projectPositionGapCohorts,
} from "@/features/copy-trade/position-gap-cohorts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

type IdStyle = "production" | "adversarial";

interface FixtureShape {
	seed: number;
	conditions: number;
	cohorts: number;
	activity: number;
	style: IdStyle;
}

function makeFixture(shape: FixtureShape): ProjectPositionGapCohortsInput {
	const rand = mulberry32(shape.seed);
	const pick = <T>(values: readonly T[]): T =>
		values[Math.floor(rand() * values.length)] as T;
	const hex = (length: number): string => {
		let out = "";
		for (let index = 0; index < length; index += 1) {
			out += "0123456789abcdef"[Math.floor(rand() * 16)];
		}
		return out;
	};
	const decimal = (): string => {
		// Polymarket ERC-1155 token ids: up to 78 decimal digits, variable length.
		let out = String(1 + Math.floor(rand() * 9));
		const length = 60 + Math.floor(rand() * 18);
		for (let index = 0; index < length; index += 1) {
			out += String(Math.floor(rand() * 10));
		}
		return out;
	};
	// Adversarial ids exercise the localeCompare fallback: mixed case, punctuation,
	// accents, and digit runs where locale and code-unit order disagree.
	const weird = (): string =>
		pick(["Cond", "cond", "COND", "c-o", "c_o", "c:o", "é", "e", "Z", "a"]) +
		pick(["", "-", ":", "_", " ", "."]) +
		pick(["10", "9", "x", "X", "ab", "AB", "aa", "ä", ""]);
	const conditionId = (): string =>
		shape.style === "production" ? `0x${hex(64)}` : weird();
	const tokenId = (): string =>
		shape.style === "production" ? decimal() : weird() + weird();
	const cohortKey = (): string =>
		shape.style === "production" ? hex(64) : weird() + weird() + weird();
	const fillId = (): string =>
		shape.style === "production"
			? `data-api:0x${hex(64)}:${Math.floor(rand() * 1_000)}`
			: weird() + weird();

	const tokens: Array<{
		conditionId: string;
		tokenId: string;
		marketId: string;
		outcome: string;
	}> = [];
	const conditionIds: string[] = [];
	for (let index = 0; index < shape.conditions; index += 1) {
		const condition = conditionId();
		conditionIds.push(condition);
		for (const outcome of ["YES", "NO"]) {
			tokens.push({
				conditionId: condition,
				tokenId: tokenId(),
				marketId: `prediction-market:polymarket:${condition}`,
				outcome,
			});
		}
	}

	// Coarse price + time grids force comparator ties down to the key level.
	const prices = [0.1, 0.25, 0.4, 0.4, 0.55, 0.7, 0.9];
	const times = [1_000, 2_000, 2_000, 3_000, 4_000];

	// Markets group two conditions; one in ten has no event slug.
	const marketKeyOf = (conditionId: string): string | null => {
		const index = conditionIds.indexOf(conditionId);
		return index % 10 === 9 ? null : `event-${Math.floor(index / 2)}`;
	};
	const targetLegs: PositionGapTargetLeg[] = tokens
		.filter(() => rand() < 0.75)
		.map((token) => ({
			...token,
			shares: Math.floor(rand() * 500) + rand(),
			marketKey: marketKeyOf(token.conditionId),
		}));
	const enteredMarkets = new Map<string, PositionGapEnteredMarket>();
	for (const leg of targetLegs) {
		if (leg.marketKey !== null && rand() < 0.6) {
			enteredMarkets.set(leg.marketKey, {
				ratio: pick([0.01, 0.05, 0.1, 0.2]),
				enteredAtMs: pick(times),
			});
		}
	}

	const existing: PositionGapCohortState[] = [];
	for (let index = 0; index < shape.cohorts; index += 1) {
		const token = pick(tokens);
		const allowedMirrorShares = rand() * 60;
		const acquiredShares = rand() < 0.4 ? rand() * allowedMirrorShares : 0;
		const openOrderShares =
			rand() < 0.3 ? rand() * (allowedMirrorShares - acquiredShares) : 0;
		const key = cohortKey();
		const sourceKind = pick([
			"activation",
			"target_buy",
			"config_increase",
			"market_entry",
		] as const);
		existing.push({
			id: `${index}`,
			cohortKey: key,
			sourceKind,
			...token,
			marketKey:
				sourceKind === "activation" || sourceKind === "config_increase"
					? null
					: marketKeyOf(token.conditionId),
			targetDeltaShares: rand() * 500,
			scaleAtCreation: 0.1,
			allowedMirrorShares,
			benchmarkTargetVwap: pick(prices),
			acquiredShares,
			openOrderShares,
			remainingShares: Math.max(
				0,
				allowedMirrorShares - acquiredShares - openOrderShares,
			),
			createdAtMs: pick(times),
		});
	}

	const activity: PositionGapTargetActivity[] = [];
	for (let index = 0; index < shape.activity; index += 1) {
		const token = pick(tokens);
		activity.push({
			fillId: fillId(),
			side: rand() < 0.7 ? "BUY" : "SELL",
			...token,
			shares: rand() * 300,
			price: pick(prices),
			observedAtMs: pick(times),
		});
	}

	return {
		existing,
		targetLegs,
		enteredMarkets,
		activity,
		snapshotId: `snapshot-${shape.seed}`,
		snapshotHash: `hash-${shape.seed}`,
		configRevision: `revision-${shape.seed % 3}`,
		nowMs: 5_000,
	};
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

const EPSILON = 1e-9;

function fixtures(style: IdStyle, from: number, count: number) {
	return Array.from({ length: count }, (_, offset) => {
		const seed = from + offset;
		return makeFixture({
			seed,
			conditions: 1 + (seed % 25),
			cohorts: seed % 400,
			activity: seed % 40,
			style,
		});
	});
}

describe("projectPositionGapCohorts properties (story.5035)", () => {
	it("is independent of target-leg and activity order", () => {
		// Production-shaped ids are unique; adversarial ids may collide, and two
		// rows with one key are ordered by input, by design.
		for (const input of fixtures("production", 1, 100)) {
			const shuffled = {
				...input,
				targetLegs: [...input.targetLegs].reverse(),
				activity: [...input.activity].reverse(),
			};
			const forward = projectPositionGapCohorts(input);
			const reversed = projectPositionGapCohorts(shuffled);
			expect(reversed.creations).toStrictEqual(forward.creations);
			expect(reversed.cohorts).toStrictEqual(forward.cohorts);
			expect(
				[...reversed.reductions].sort((a, b) =>
					a.cohortKey < b.cohortKey ? -1 : 1,
				),
			).toStrictEqual(
				[...forward.reductions].sort((a, b) =>
					a.cohortKey < b.cohortKey ? -1 : 1,
				),
			);
		}
	});

	it("never raises an allowance, never touches rows outside entered markets, and only grows by target BUYs", () => {
		let reductions = 0;
		for (const input of [
			...fixtures("production", 1, 200),
			...fixtures("adversarial", 1_001, 100),
		]) {
			const result = projectPositionGapCohorts(input);
			reductions += result.reductions.length;
			// Existing rows carry unique ids; creations take id = cohort key.
			const before = new Map(
				input.existing.map((cohort) => [cohort.id, cohort]),
			);
			for (const cohort of result.cohorts) {
				const prior = before.get(cohort.id);
				if (prior) {
					expect(cohort.allowedMirrorShares).toBeLessThanOrEqual(
						prior.allowedMirrorShares + EPSILON,
					);
					expect(cohort.allowedMirrorShares + EPSILON).toBeGreaterThanOrEqual(
						Math.min(prior.allowedMirrorShares, prior.acquiredShares),
					);
					if (!isEnteredMarketCohort(prior, input.enteredMarkets)) {
						expect(cohort).toStrictEqual(prior);
					}
				}
			}
			for (const creation of result.creations) {
				expect(creation.sourceKind).toBe("target_buy");
			}
		}
		// Guard against a vacuous fixture: the reduction path must be exercised.
		expect(reductions).toBeGreaterThan(100);
	});

	it("does not mutate its input", () => {
		const input = makeFixture({
			seed: 7,
			conditions: 20,
			cohorts: 300,
			activity: 30,
			style: "production",
		});
		const before = structuredClone(input);
		projectPositionGapCohorts(input);
		expect(input).toStrictEqual(before);
	});
});

// ---------------------------------------------------------------------------
// Scale (bug.5520): 20k cohorts across 2k tokens, the order of magnitude a
// long-lived prod target loads.
// ---------------------------------------------------------------------------

describe("projectPositionGapCohorts scale (bug.5520)", () => {
	it("projects 20k cohorts across 2k tokens in linear time", () => {
		const small = makeFixture({
			seed: 5_520,
			conditions: 100,
			cohorts: 2_000,
			activity: 50,
			style: "production",
		});
		const large = makeFixture({
			seed: 5_520,
			conditions: 1_000,
			cohorts: 20_000,
			activity: 500,
			style: "production",
		});
		const time = (input: ProjectPositionGapCohortsInput) => {
			projectPositionGapCohorts(input);
			const started = performance.now();
			projectPositionGapCohorts(input);
			return performance.now() - started;
		};
		const smallMs = time(small);
		const largeMs = time(large);
		console.info(
			`[bug.5520 scale] small_ms=${smallMs.toFixed(1)} large_ms=${largeMs.toFixed(1)}`,
		);
		// 10x the rows; a tokens x cohorts pass would be ~100x.
		expect(largeMs).toBeLessThan(Math.max(50, smallMs * 40));
	});
});
