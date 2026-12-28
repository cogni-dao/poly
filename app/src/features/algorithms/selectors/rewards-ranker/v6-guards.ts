// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/rewards-ranker/v6-guards`
 * Purpose: Pure, zero-I/O `rewards-ranker/v6` guards and descriptive
 *   `MarketProfile` tagging layered outside `rules/` so all three planner
 *   digests (`MARKET_MAKER_PLANNER_DIGEST`, `MARKET_MAKER_REWARDS_PLANNER_DIGEST`,
 *   `REWARDS_MAKER_PLANNER_DIGEST`) and `v1`–`v5` stay byte-identical.
 * Scope: Relative imports within `selectors/` only. Zero I/O, no clock, no env,
 *   no randomness, no algorithm-family or assignment-guard imports.
 * Invariants:
 *   - FROZEN_VERSIONS — executable `v6` guard logic lives outside
 *     `*PLANNER_DIGEST`, so this module is immutable once shipped; future
 *     behavior changes must ship as `rewards-ranker/v7` (pinned by golden
 *     config + output hashes in `rewards-ranker.test.ts`).
 *   - DETERMINISTIC — `computeEventProbSums` sorts canonically by `conditionId`
 *     before deduplicating so shuffled inputs produce identical outputs.
 *   - UNKNOWN_REFUSES — invalid/missing sibling books omit the event from
 *     `computeEventProbSums` (never partial sums); `tagRewardsCandidateMarketProfile`
 *     omits unobserved classifier fields rather than fabricating them.
 *   - NO_BLEED — `MarketProfile` is pure descriptive metadata only and never
 *     feeds admission, ranking, pricing, or guard caps.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-versions,
 *   https://poly.cognidao.org/knowledge/poly-category-edge-scorecard,
 *   https://poly.cognidao.org/work/items/task.1791071396
 * @public
 */

import {
	classifyMarketAtVersion,
	type MarketClassifierInput,
	type MarketProfile,
	resolveMarketClassifierVersion,
} from "../market-classifier";
import type { RewardsPreselectSeed } from "./rules/preselect-seeds";
import type {
	RewardsCandidateInput,
	RewardsCandidateMetrics,
	RewardsExclusionCounts,
	RewardsRankedMarket,
} from "./rules/rank-rewards";

export const FLOAT_EPS = 1e-9;

export const REWARDS_V6_EXCLUSION_REASONS = [
	"event_incoherent",
	"ethics_or_dispute_blocked",
] as const;
export type RewardsV6ExclusionReason =
	(typeof REWARDS_V6_EXCLUSION_REASONS)[number];

export type RewardsV6ExclusionCounts = Readonly<
	RewardsExclusionCounts & {
		readonly event_incoherent?: number | undefined;
		readonly ethics_or_dispute_blocked?: number | undefined;
	}
>;

export interface RewardsV6CandidateInput extends RewardsCandidateInput {
	/** Optional passthrough NegRisk flag (`true` on mutually-exclusive brackets). */
	readonly negRisk?: boolean | null | undefined;
	/** Optional Gamma `umaResolutionStatus` scalar string. */
	readonly umaResolutionStatus?: string | null | undefined;
	/** Optional Gamma `umaResolutionStatuses` string (raw/JSON) or string array. */
	readonly umaResolutionStatuses?: string | readonly string[] | null | undefined;
	/** Optional precomputed event probability sum across active siblings (`>= 0`). */
	readonly eventProbSum?: number | null | undefined;
}

export interface RewardsV6PreselectSeed extends RewardsPreselectSeed {
	readonly marketSlug?: string | null | undefined;
	readonly question?: string | null | undefined;
	readonly umaResolutionStatus?: string | null | undefined;
	readonly umaResolutionStatuses?: string | readonly string[] | null | undefined;
}

export interface RewardsV6CandidateMetrics extends RewardsCandidateMetrics {
	/** Effective cross-bracket probability sum used for `v6` coherence check; null if standalone/unknown. */
	readonly eventProbSum?: number | null | undefined;
}

export interface RewardsV6RankedMarket
	extends Omit<RewardsRankedMarket, "metrics"> {
	readonly metrics: RewardsV6CandidateMetrics;
	/** Optional descriptive 3-axis `MarketProfile` (`market-classifier/v1`); omitted on `v1`–`v5`. */
	readonly marketProfile?: MarketProfile | undefined;
}

export interface RewardsV6RankResult {
	readonly version: string;
	readonly scoringSlotCapUsd: number;
	readonly ranked: readonly RewardsV6RankedMarket[];
	readonly excludedByReason: RewardsV6ExclusionCounts;
}

// Hard ethics and regulatory block regexes aligned with `poly-category-edge-scorecard`.
const GEOPOLITICS_RE =
	/\b(?:ceasefire|cease fire|military strike|airstrike|air strike|missile strike|drone strike|nuclear strike|invasion|invade|armed conflict|declaration of war|geopolitics|geopolitical)\b|\b(?:iran|israel|russia|ukraine|gaza|lebanon|yemen|taiwan|syria|north korea|cuba)\b.{0,30}\bstrike\b|\bstrike\b.{0,30}\b(?:iran|israel|russia|ukraine|gaza|lebanon|yemen|taiwan|syria|north korea|cuba)\b/;

const REALITY_TV_RE =
	/\b(?:reality tv|bachelor|bachelorette|survivor winner|survivor season|big brother|love island|masked singer|drag race|american idol|the voice|dancing with the stars|hells kitchen|hell s kitchen|top chef|pre taped|pretaped)\b/;

const FDA_APPROVAL_RE =
	/\b(?:fda approval|fda approves|fda approve|fda approved|fda reject|fda rejects|fda clearance|fda clears|fda decision|fda panel|pdufa|new drug application|biologics license)\b/;

const MA_CEO_RE =
	/\b(?:acquisition|acquire|acquired|merger|merge with|buyout|takeover|spin off|spinoff|ceo resign|ceo resigns|ceo step down|ceo steps down|ceo fired|ceo ousted|ceo depart|ceo departs|ceo exit|ceo leaves|new ceo|appoints ceo|replace ceo|step down as ceo)\b/;

const INDICTMENT_SCOTUS_RE =
	/\b(?:indictment|indicted|indict|grand jury|arraigned|arraignment|felony charge|criminal charge|supreme court|scotus|certiorari|constitutionality)\b/;

const ETHICS_BLOCK_PATTERNS = [
	GEOPOLITICS_RE,
	REALITY_TV_RE,
	FDA_APPROVAL_RE,
	MA_CEO_RE,
	INDICTMENT_SCOTUS_RE,
] as const;

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeText(parts: readonly (string | null | undefined)[]): string {
	return parts
		.filter((part): part is string => typeof part === "string")
		.join(" ")
		.toLowerCase()
		.replace(/['’]+/g, "")
		.replace(/[-_]+/g, " ");
}

/**
 * True when Gamma UMA resolution status fields indicate an active or prior
 * dispute (substring `"disput"`, case-insensitive — matches
 * `polymarket.sports-results.ts` convention across scalar and JSON/array forms).
 */
export function hasUmaDispute(input: {
	readonly umaResolutionStatus?: string | null | undefined;
	readonly umaResolutionStatuses?: string | readonly string[] | null | undefined;
}): boolean {
	if (
		typeof input.umaResolutionStatus === "string" &&
		input.umaResolutionStatus.toLowerCase().includes("disput")
	) {
		return true;
	}
	const many = input.umaResolutionStatuses;
	if (typeof many === "string") {
		return many.toLowerCase().includes("disput");
	}
	if (Array.isArray(many)) {
		for (const item of many) {
			if (typeof item === "string" && item.toLowerCase().includes("disput")) {
				return true;
			}
		}
	}
	return false;
}

/**
 * True when a non-weather market matches one of the 5 hard ethics/regulatory
 * block categories in `poly-category-edge-scorecard`. Weather markets skip
 * these regexes to avoid false positives; UMA disputes still block weather.
 */
export function isEthicsBlockedMarket(input: {
	readonly category?: string | null | undefined;
	readonly eventSlug?: string | null | undefined;
	readonly marketSlug?: string | null | undefined;
	readonly question?: string | null | undefined;
}): boolean {
	if (input.category === "weather_daily") {
		return false;
	}
	const text = normalizeText([
		input.eventSlug,
		input.marketSlug,
		input.question,
	]);
	if (text.trim().length === 0) {
		return false;
	}
	return ETHICS_BLOCK_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Combined `rewards-ranker/v6` reserve-slot ethics and UMA-dispute block:
 * UMA disputes block all categories (including `weather_daily`); ethics
 * regexes apply strictly to non-`weather_daily` markets.
 */
export function isEthicsOrDisputeBlocked(input: {
	readonly category?: string | null | undefined;
	readonly eventSlug?: string | null | undefined;
	readonly marketSlug?: string | null | undefined;
	readonly question?: string | null | undefined;
	readonly umaResolutionStatus?: string | null | undefined;
	readonly umaResolutionStatuses?: string | readonly string[] | null | undefined;
}): boolean {
	return hasUmaDispute(input) || isEthicsBlockedMarket(input);
}

function extractBookMidInclusive(
	candidate: RewardsV6CandidateInput,
): number | null {
	if (candidate.bids.length === 0 || candidate.asks.length === 0) {
		return null;
	}
	let bestBid = -Infinity;
	for (const level of candidate.bids) {
		if (
			Number.isFinite(level.price) &&
			Number.isFinite(level.size) &&
			level.size > 0 &&
			level.price > bestBid
		) {
			bestBid = level.price;
		}
	}
	let bestAsk = Infinity;
	for (const level of candidate.asks) {
		if (
			Number.isFinite(level.price) &&
			Number.isFinite(level.size) &&
			level.size > 0 &&
			level.price < bestAsk
		) {
			bestAsk = level.price;
		}
	}
	if (
		!Number.isFinite(bestBid) ||
		!Number.isFinite(bestAsk) ||
		bestBid < 0 ||
		bestAsk > 1 ||
		bestAsk < bestBid
	) {
		return null;
	}
	return (bestBid + bestAsk) / 2;
}

/**
 * Pure pre-filter event probability sum across `>= 2` unique non-closed
 * `conditionId`s per normalized `eventSlug`. Sorts by `conditionId` prior to
 * deduplicating for order independence. Omits any event where even one active
 * bracket lacks a valid `[0, 1]` inclusive two-sided book (never partial sums).
 */
export function computeEventProbSums(
	markets: readonly RewardsV6CandidateInput[],
): ReadonlyMap<string, number> {
	const ordered = markets
		.slice()
		.sort((a, b) => compareStrings(a.conditionId, b.conditionId));
	const byEvent = new Map<string, Map<string, RewardsV6CandidateInput>>();
	for (const market of ordered) {
		if (market.closed === true) continue;
		const eventKey = market.eventSlug.trim().toLowerCase();
		const condId = market.conditionId.trim();
		if (eventKey.length === 0 || condId.length === 0) continue;
		let group = byEvent.get(eventKey);
		if (!group) {
			group = new Map();
			byEvent.set(eventKey, group);
		}
		if (!group.has(condId)) {
			group.set(condId, market);
		}
	}

	const sums = new Map<string, number>();
	for (const [eventKey, group] of byEvent) {
		if (group.size < 2) continue;
		let sum = 0;
		let valid = true;
		for (const market of group.values()) {
			const mid = extractBookMidInclusive(market);
			if (mid === null) {
				valid = false;
				break;
			}
			sum += mid;
		}
		if (valid && Number.isFinite(sum)) {
			sums.set(eventKey, sum);
		}
	}
	return sums;
}

/**
 * Pure descriptive `MarketProfile` tagger using `classifyMarketAtVersion`.
 * Passes only directly observed facts — intentionally omits `anchor`,
 * `anchors`, `anchorFresh`, `takerFeeRate`, `outcomeCount`, `oscillationBv`,
 * `jumpShare`, `tags`, `sport`, and `sportsMarketType` rather than fabricating.
 */
export function tagRewardsCandidateMarketProfile(
	classifierVersion: string | undefined,
	candidate: RewardsV6CandidateInput,
	ranked: RewardsRankedMarket,
): MarketProfile | undefined {
	if (classifierVersion === undefined) return undefined;
	const resolved = resolveMarketClassifierVersion(classifierVersion);
	if (!resolved) return undefined;
	const input: MarketClassifierInput = {
		eventSlug: candidate.eventSlug,
		marketSlug: candidate.marketSlug,
		question: candidate.question,
		category: candidate.category,
		isSports: candidate.isSports,
		negRisk: candidate.negRisk ?? null,
		feesEnabled: candidate.feesEnabled,
		rewardsEligible: true,
		rewardsDailyRateUsd: candidate.dailyRateUsd,
		rewardsMaxSpreadCents: candidate.maxSpreadCents,
		bestBid: ranked.bestBid,
		bestAsk: ranked.bestAsk,
		mid: ranked.mid,
		max1mJumpCents: ranked.metrics.max1mJumpCents,
		minutesToExpiry:
			ranked.metrics.hoursToExpiry !== null
				? ranked.metrics.hoursToExpiry * 60
				: null,
	};
	return classifyMarketAtVersion(resolved, input);
}
