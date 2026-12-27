// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/rewards-ranker/rules/preselect-seeds`
 * Purpose: Pure, deterministic pre-enrichment seed selection rules moved out
 *   of `rewards-universe-source.ts` (`MOVE_THEN_CHANGE`, `task.1791071363`).
 *   Versioned under `rewards-ranker/v3` while leaving `v1`/`v2` frozen.
 * Scope: Pure. Zero I/O, no clock, no randomness, no adapter/family/guard imports.
 * Invariants:
 *   - DETERMINISTIC — identical input yields identical output order
 *     (`dailyRateUsd / max(minSizeShares, 10)` DESC, `conditionId ASC`).
 *   - EVENT_DIVERSITY — round-robins seeds by normalized `eventSlug` with a
 *     bounded non-weather reserve before backfilling remaining enrichment slots.
 *   - SAMPLING_WEATHER_EXEMPT — unhydrated sampling-only `weather_daily` seeds
 *     keep their enrichment slot despite Gamma's placeholder 12:00Z `endDateMs`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071363
 * @public
 */

import type { RewardsCandidateCategory } from "./rank-rewards";

export interface RewardsPreselectSeed {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly category: RewardsCandidateCategory;
	readonly isSports: boolean;
	readonly dailyRateUsd: number;
	readonly maxSpreadCents: number;
	readonly minSizeShares: number;
	readonly endDateMs: number | null;
	readonly gammaBestBid?: number | null | undefined;
	readonly gammaBestAsk?: number | null | undefined;
}

export interface RewardsPreselectConfig {
	readonly minMid: number;
	readonly maxMid: number;
	readonly spreadBufferUsd: number;
	readonly minHoursToExpiry: number;
	readonly nonWeatherReserveSlots: number;
	readonly reserveDivisor: number;
	readonly maxMinSizeShares: number;
	readonly minDailyRateUsd: number;
	readonly minSizeDenominatorFloor: number;
}

/**
 * Byte-identical move of pre-filter and round-robin constants from
 * `rewards-universe-source.ts` (`origin/main` `efe58f34d`, `MOVE_THEN_CHANGE`).
 */
export const REWARDS_PRESELECT_V3_CONFIG: RewardsPreselectConfig =
	Object.freeze({
		minMid: 0.08,
		maxMid: 0.92,
		spreadBufferUsd: 0.005,
		minHoursToExpiry: 1.5,
		nonWeatherReserveSlots: 8,
		reserveDivisor: 6,
		maxMinSizeShares: 100,
		minDailyRateUsd: 5,
		minSizeDenominatorFloor: 10,
	});

export function compareRewardsSeedsByScore(
	a: RewardsPreselectSeed,
	b: RewardsPreselectSeed,
	config: RewardsPreselectConfig = REWARDS_PRESELECT_V3_CONFIG,
): number {
	const denom = config.minSizeDenominatorFloor;
	const ra = a.dailyRateUsd / Math.max(a.minSizeShares, denom);
	const rb = b.dailyRateUsd / Math.max(b.minSizeShares, denom);
	if (rb !== ra) return rb - ra;
	return a.conditionId < b.conditionId
		? -1
		: a.conditionId > b.conditionId
			? 1
			: 0;
}

export function roundRobinRewardsSeedsByEvent<T extends RewardsPreselectSeed>(
	seeds: readonly T[],
	config: RewardsPreselectConfig = REWARDS_PRESELECT_V3_CONFIG,
): T[] {
	const sorted = seeds
		.slice()
		.sort((a, b) => compareRewardsSeedsByScore(a, b, config));
	const byEvent = new Map<string, T[]>();
	for (const seed of sorted) {
		const key = seed.eventSlug.trim().toLowerCase();
		let group = byEvent.get(key);
		if (!group) {
			group = [];
			byEvent.set(key, group);
		}
		group.push(seed);
	}
	const groups = [...byEvent.values()];
	const result: T[] = [];
	for (let round = 0; ; round += 1) {
		let added = false;
		for (const group of groups) {
			const item = group[round];
			if (item) {
				result.push(item);
				added = true;
			}
		}
		if (!added) break;
	}
	return result;
}

export function selectRewardsSeedsToEnrich<T extends RewardsPreselectSeed>(
	seeds: readonly T[],
	options: {
		readonly maxEnrich: number;
		readonly nowMs: number;
		readonly samplingOnlyIds?: ReadonlySet<string> | undefined;
	},
	config: RewardsPreselectConfig = REWARDS_PRESELECT_V3_CONFIG,
): T[] {
	const cap = Math.max(0, Math.floor(options.maxEnrich));
	if (cap === 0) return [];
	const minExpiryMs = config.minHoursToExpiry * 3_600_000;
	const weatherSeeds: T[] = [];
	const otherSeeds: T[] = [];

	for (const seed of seeds) {
		if (
			seed.isSports ||
			seed.minSizeShares > config.maxMinSizeShares ||
			seed.dailyRateUsd < config.minDailyRateUsd
		) {
			continue;
		}
		// Unhydrated sampling-only weather seeds carry Gamma's placeholder 12:00Z
		// endDateMs before condition_ids hydration resolves station-local dayEndUtcMs.
		const exemptSamplingWeatherExpiry =
			options.samplingOnlyIds?.has(seed.conditionId) === true &&
			seed.category === "weather_daily";
		if (
			!exemptSamplingWeatherExpiry &&
			seed.endDateMs !== null &&
			Number.isFinite(seed.endDateMs) &&
			seed.endDateMs - options.nowMs < minExpiryMs
		) {
			continue;
		}
		const bb = seed.gammaBestBid;
		const ba = seed.gammaBestAsk;
		if (
			typeof bb === "number" &&
			typeof ba === "number" &&
			Number.isFinite(bb) &&
			Number.isFinite(ba) &&
			bb > 0 &&
			ba < 1 &&
			ba > bb
		) {
			const mid = (bb + ba) / 2;
			const halfSpread = (ba - bb) / 2;
			if (
				mid < config.minMid ||
				mid > config.maxMid ||
				halfSpread >= seed.maxSpreadCents / 100 + config.spreadBufferUsd
			) {
				continue;
			}
		}
		if (seed.category === "weather_daily") {
			weatherSeeds.push(seed);
		} else {
			otherSeeds.push(seed);
		}
	}

	const weatherRR = roundRobinRewardsSeedsByEvent(weatherSeeds, config);
	const otherRR = roundRobinRewardsSeedsByEvent(otherSeeds, config);
	const reserveOther = Math.min(
		otherRR.length,
		Math.min(
			config.nonWeatherReserveSlots,
			Math.floor(cap / config.reserveDivisor),
		),
	);
	const weatherTake = Math.min(
		weatherRR.length,
		Math.max(0, cap - reserveOther),
	);
	const selectedWeather = weatherRR.slice(0, weatherTake);
	const reservedOther = otherRR.slice(0, reserveOther);
	const remaining = Math.max(
		0,
		cap - selectedWeather.length - reservedOther.length,
	);
	const backfillOther = otherRR.slice(reserveOther, reserveOther + remaining);
	return [...selectedWeather, ...reservedOther, ...backfillOther];
}
