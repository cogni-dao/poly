// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/selector.ts
 * Purpose: Pure market selector for eligible Kalshi earnings mention contracts.
 * Scope: Component #2 (Market Selector) only. Imports zero planner or assignment-guard modules (NO_BLEED). Zero external dependencies.
 * Invariants:
 *   - NO_BLEED — imports only calendar.ts helpers; never touches planner pricing or guard risk caps.
 *   - COMPLETE_UNIVERSE — emits explicit rejectedByReason counts and universeComplete flag.
 *   - DUST_FILTERED — requires non-crossed book and visible NO bid depth >= minVisibleDepthShares.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/market-selector-contract
 * @internal
 */

import {
	type CallClockSource,
	isBinaryMentionMarket,
	isEthicsBlockedMention,
	type TopicFactor,
} from "./calendar";

export interface MentionSelectorConfig {
	readonly minHoursToCall: number;
	readonly maxHoursToCall: number;
	readonly maxSpreadCents: number;
	readonly minVisibleDepthShares: number;
	readonly maxMarkets: number;
	readonly requireQuadraticUnitFee: boolean;
	readonly allowUnverifiedClock: boolean;
}

const SELECTOR_CONFIG_KEYS = [
	"minHoursToCall",
	"maxHoursToCall",
	"maxSpreadCents",
	"minVisibleDepthShares",
	"maxMarkets",
	"requireQuadraticUnitFee",
	"allowUnverifiedClock",
] as const;

export function parseMentionSelectorConfig(
	value: unknown,
):
	| Readonly<{ success: true; data: MentionSelectorConfig }>
	| Readonly<{ success: false }> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return { success: false };
	}
	const rec = value as Record<string, unknown>;
	const allowed = new Set<string>(SELECTOR_CONFIG_KEYS);
	for (const k of Object.keys(rec)) {
		if (!allowed.has(k)) return { success: false };
	}
	const minHoursToCall = rec.minHoursToCall;
	const maxHoursToCall = rec.maxHoursToCall;
	const maxSpreadCents = rec.maxSpreadCents;
	const minVisibleDepthShares = rec.minVisibleDepthShares;
	const maxMarkets = rec.maxMarkets;
	const requireQuadraticUnitFee =
		rec.requireQuadraticUnitFee === undefined
			? true
			: rec.requireQuadraticUnitFee;
	const allowUnverifiedClock =
		rec.allowUnverifiedClock === undefined ? false : rec.allowUnverifiedClock;
	if (
		typeof minHoursToCall !== "number" ||
		!Number.isFinite(minHoursToCall) ||
		minHoursToCall < 0 ||
		minHoursToCall > 240 ||
		typeof maxHoursToCall !== "number" ||
		!Number.isFinite(maxHoursToCall) ||
		maxHoursToCall < 1 ||
		maxHoursToCall > 1_000 ||
		minHoursToCall >= maxHoursToCall ||
		typeof maxSpreadCents !== "number" ||
		!Number.isFinite(maxSpreadCents) ||
		maxSpreadCents <= 0 ||
		maxSpreadCents > 50 ||
		typeof minVisibleDepthShares !== "number" ||
		!Number.isFinite(minVisibleDepthShares) ||
		minVisibleDepthShares < 0 ||
		minVisibleDepthShares > 10_000 ||
		typeof maxMarkets !== "number" ||
		!Number.isInteger(maxMarkets) ||
		maxMarkets < 1 ||
		maxMarkets > 2_000 ||
		typeof requireQuadraticUnitFee !== "boolean" ||
		typeof allowUnverifiedClock !== "boolean"
	) {
		return { success: false };
	}
	return {
		success: true,
		data: {
			minHoursToCall,
			maxHoursToCall,
			maxSpreadCents,
			minVisibleDepthShares,
			maxMarkets,
			requireQuadraticUnitFee,
			allowUnverifiedClock,
		},
	};
}

export interface MentionSelectorCandidate {
	readonly ticker: string;
	readonly eventTicker: string;
	readonly symbol: string;
	readonly word: string;
	readonly topicFactor: TopicFactor;
	readonly marketType: string | null;
	readonly eventTitle: string;
	readonly rulesPrimary: string;
	readonly feeType: string | null;
	readonly feeMultiplier: number | null;
	readonly callStartMs: number | null;
	readonly clockSource: CallClockSource;
	readonly isZombie: boolean;
	readonly bestNoBid: number | null;
	readonly bestNoAsk: number | null;
	readonly visibleNoBidDepthShares: number;
	readonly rankEdgeCents: number;
}

export type SelectorRejectionReason =
	| "non_binary_market"
	| "zombie_past_event"
	| "unverified_clock"
	| "fee_schedule_mismatch"
	| "ethics_blocked"
	| "outside_call_window"
	| "book_unavailable_or_crossed"
	| "spread_too_wide"
	| "insufficient_visible_depth"
	| "capacity_ranked_out";

export interface SelectedMentionMarket {
	readonly candidate: MentionSelectorCandidate;
	readonly hoursToCallStart: number;
	readonly spreadCents: number;
}

export interface MentionSelectorResult {
	readonly eligible: readonly SelectedMentionMarket[];
	readonly rejectedByReason: Readonly<Record<SelectorRejectionReason, number>>;
	readonly universeComplete: boolean;
}

function emptyRejections(): Record<SelectorRejectionReason, number> {
	return {
		non_binary_market: 0,
		zombie_past_event: 0,
		unverified_clock: 0,
		fee_schedule_mismatch: 0,
		ethics_blocked: 0,
		outside_call_window: 0,
		book_unavailable_or_crossed: 0,
		spread_too_wide: 0,
		insufficient_visible_depth: 0,
		capacity_ranked_out: 0,
	};
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function selectEligibleMentionMarkets(args: {
	readonly candidates: readonly MentionSelectorCandidate[];
	readonly config: MentionSelectorConfig;
	readonly nowMs: number;
	readonly universeComplete: boolean;
}): MentionSelectorResult {
	const rejected = emptyRejections();
	const admitted: SelectedMentionMarket[] = [];

	for (const c of args.candidates) {
		if (!isBinaryMentionMarket({ market_type: c.marketType })) {
			rejected.non_binary_market += 1;
			continue;
		}
		if (c.isZombie || c.clockSource === "zombie_past_event") {
			rejected.zombie_past_event += 1;
			continue;
		}
		if (
			c.callStartMs === null ||
			!Number.isFinite(c.callStartMs) ||
			(!args.config.allowUnverifiedClock && c.clockSource === "unverified")
		) {
			rejected.unverified_clock += 1;
			continue;
		}
		if (
			args.config.requireQuadraticUnitFee &&
			(c.feeType !== "quadratic" || c.feeMultiplier !== 1)
		) {
			rejected.fee_schedule_mismatch += 1;
			continue;
		}
		if (isEthicsBlockedMention(c.eventTitle, c.rulesPrimary, c.word)) {
			rejected.ethics_blocked += 1;
			continue;
		}
		const hoursToCallStart = (c.callStartMs - args.nowMs) / 3_600_000;
		if (
			hoursToCallStart < args.config.minHoursToCall ||
			hoursToCallStart > args.config.maxHoursToCall
		) {
			rejected.outside_call_window += 1;
			continue;
		}
		if (
			c.bestNoBid === null ||
			c.bestNoAsk === null ||
			!Number.isFinite(c.bestNoBid) ||
			!Number.isFinite(c.bestNoAsk) ||
			!(c.bestNoBid > 0 && c.bestNoBid < c.bestNoAsk && c.bestNoAsk < 1)
		) {
			rejected.book_unavailable_or_crossed += 1;
			continue;
		}
		const spreadCents = (c.bestNoAsk - c.bestNoBid) * 100;
		if (spreadCents > args.config.maxSpreadCents + 1e-9) {
			rejected.spread_too_wide += 1;
			continue;
		}
		if (c.visibleNoBidDepthShares < args.config.minVisibleDepthShares) {
			rejected.insufficient_visible_depth += 1;
			continue;
		}
		admitted.push({
			candidate: c,
			hoursToCallStart,
			spreadCents,
		});
	}

	admitted.sort((a, b) => {
		if (b.candidate.rankEdgeCents !== a.candidate.rankEdgeCents) {
			return b.candidate.rankEdgeCents - a.candidate.rankEdgeCents;
		}
		if (a.hoursToCallStart !== b.hoursToCallStart) {
			return a.hoursToCallStart - b.hoursToCallStart;
		}
		return compareStrings(a.candidate.ticker, b.candidate.ticker);
	});

	if (admitted.length > args.config.maxMarkets) {
		rejected.capacity_ranked_out = admitted.length - args.config.maxMarkets;
		admitted.length = args.config.maxMarkets;
	}

	return {
		eligible: admitted,
		rejectedByReason: rejected,
		universeComplete: args.universeComplete,
	};
}
