// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/assignment-guards/limits`
 * Purpose: An algorithm assignment's money limits (story.5046): a nightly loss
 *   stop, a total loss budget and an open-cost cap, measured from the
 *   assignment's own executed fills in the order ledger and marked at Gamma's
 *   outcome prices. Generic over the algorithm: no algorithm reads or owns them.
 * Scope: Pure measurement, stop rule and per-slot capacity. No I/O.
 * Invariants:
 *   - LOSS_IS_REALIZED_PLUS_MARKED — a window's loss is the cost of the
 *     assignment's fills in it minus their shares at today's outcome price (1
 *     or 0 once a market resolves); a share with no usable price counts at 0,
 *     so an unknown mark can only raise the loss.
 *   - NIGHT_STARTS_AT_NOON_UTC — a night runs from 12:00Z to 12:00Z, so one
 *     NBA slate (tips 23:00Z to 03:30Z) never spans two nights. A soccer game
 *     kicking off 10:00-12:00Z can: its fills split across two nights (at most
 *     one market cap each).
 *   - OPEN_COST_IS_UNRESOLVED_COST — the open cost is the cost of the
 *     assignment's fills in markets Gamma does not report closed; a market the
 *     read cannot find counts as open.
 *   - ONE_STOP_REASON — the stop rule returns the first limit reached, in the
 *     order total budget, night stop, open cost.
 *   - FINAL_IS_CLOSED_AND_SETTLED — only a closed mark whose every price is 0
 *     or 1 is final (bug.5289); the guard owns what a mark means.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/work/items/story.5046
 * @public
 */

import type { AlgorithmExposureRow } from "@/features/trading";
import {
	type AssignmentEProcessConfig,
	type AssignmentEProcessReading,
	computeSettledEventReturns,
	evaluateSequentialEProcess,
} from "./e-process";

/** One assignment's authorized money limits (the policy's `risk` object plus its start). */
export interface AssignmentGuardLimits {
	/** Halt for the rest of the night once tonight's loss reaches this, USD. */
	readonly nightLossStopUsd: number;
	/** Halt for good once the loss since `startMs` reaches this, USD. */
	readonly lossBudgetUsd: number;
	/** Halt while the cost held in unresolved markets is at or above this, USD. */
	readonly maxOpenCostUsd: number;
	/** Optional per-market open-cost cap (`risk.maxMarketCostUsd`, `ABSENT_IS_OLD`, `story.5073`). */
	readonly maxMarketCostUsd?: number | undefined;
	/** Optional correlated event-level open-cost cap (`risk.maxEventCostUsd`, `ABSENT_IS_OLD`, `story.5073`). */
	readonly maxEventCostUsd?: number | undefined;
	/** The assignment's risk start (control `risk_start`); the total budget counts fills from here. */
	readonly startMs: number;
	/** Optional opt-in P5 anytime-valid sequential e-process kill switch (`ABSENT_IS_OLD`). */
	readonly eProcess?: AssignmentEProcessConfig | undefined;
}

/** One market's mark: its tokens' outcome prices and whether it closed. */
export interface AssignmentMarketMark {
	readonly conditionId: string;
	readonly closed: boolean | null;
	readonly tokens: readonly { tokenId: string }[] | null;
	readonly outcomePrices: readonly number[] | null;
	/** Optional Gamma event id for event-level e-process independence grouping (`task.1791071403`). */
	readonly eventId?: string | null | undefined;
	/** Optional Gamma event slug fallback for event-level e-process grouping. */
	readonly eventSlug?: string | null | undefined;
}

/**
 * Pure: a mark that can never change again, so it may be kept for the
 * process's life (bug.5289): the market closed, it has its tokens, and every
 * outcome price is exactly 0 or 1. A void or unpriced closed market is not
 * final and is read again.
 */
export function isFinalMark(mark: AssignmentMarketMark): boolean {
	return (
		mark.closed === true &&
		mark.tokens !== null &&
		mark.outcomePrices !== null &&
		mark.outcomePrices.length > 0 &&
		mark.outcomePrices.length === mark.tokens.length &&
		mark.outcomePrices.every((price) => price === 0 || price === 1)
	);
}

export interface AssignmentRiskReading {
	readonly nightStartMs: number;
	/** Tonight's fills: cost minus marked value, USD (negative = profit). */
	readonly nightLossUsd: number;
	/** Fills since the risk start: cost minus marked value, USD. */
	readonly totalLossUsd: number;
	/** Cost of fills since the risk start in markets not yet closed, USD. */
	readonly openCostUsd: number;
	/** Shares held with no usable price (marked at 0). */
	readonly unmarkedShares: number;
	/** Optional open cost grouped by lowercase `conditionId`; populated only when scoped caps are configured. */
	readonly openCostByConditionUsd?:
		| Readonly<Record<string, number>>
		| undefined;
	/** Optional open cost grouped by normalized explicit Gamma `eventId`/`eventSlug`. */
	readonly openCostByEventUsd?: Readonly<Record<string, number>> | undefined;
	/** Optional equivalence-group root per event alias key so `eventId` and `eventSlug` never bypass or double-count. */
	readonly eventGroupByKey?: Readonly<Record<string, string>> | undefined;
	/** Optional open cost from rows lacking explicit `eventId`/`eventSlug` (counted fail-closed against `maxEventCostUsd`). */
	readonly unmappedEventOpenCostUsd?: number | undefined;
	/** Optional sequential e-process evaluation; omitted when `risk.eProcess` is unset. */
	readonly eProcess?: AssignmentEProcessReading | undefined;
}

export type AssignmentRiskStopReason =
	| "loss_budget_spent"
	| "e_process_kill"
	| "night_loss_stop"
	| "open_cost_cap";

/** Hour (UTC) at which one night ends and the next begins. */
export const GUARD_NIGHT_ROLLOVER_UTC_HOUR = 12;
const DAY_MS = 24 * 60 * 60_000;
const ROLLOVER_MS = GUARD_NIGHT_ROLLOVER_UTC_HOUR * 60 * 60_000;

/** Pure: the start of the night that contains `nowMs` (12:00Z on or before it). */
export function guardNightStartMs(nowMs: number): number {
	return Math.floor((nowMs - ROLLOVER_MS) / DAY_MS) * DAY_MS + ROLLOVER_MS;
}

/** The ledger's `market_id` is `prediction-market:polymarket:<conditionId>`. */
export function conditionIdOfMarketId(marketId: string): string {
	return marketId.replace(/^prediction-market:polymarket:/, "");
}

/** Pure: normalized correlated-event key (`eventId` -> `eventSlug` -> `conditionId`). */
export function eventKeyOfMark(
	conditionId: string,
	mark: AssignmentMarketMark | undefined,
): string {
	const explicit =
		mark?.eventId?.trim().toLowerCase() ||
		mark?.eventSlug?.trim().toLowerCase();
	return explicit || conditionId.trim().toLowerCase();
}

function sortedRecordFromMap<T>(
	map: ReadonlyMap<string, T>,
): Readonly<Record<string, T>> {
	const keys = [...map.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const out: Record<string, T> = {};
	for (const key of keys) {
		const value = map.get(key);
		if (value === undefined) continue;
		Object.defineProperty(out, key, {
			value,
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return out;
}

function readRecordUsd(
	record: Readonly<Record<string, number>> | undefined,
	key: string,
): number {
	if (!record || !Object.hasOwn(record, key)) return 0;
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

function readStrictRecordUsd(
	record: Readonly<Record<string, number>> | undefined,
	key: string,
): number | null {
	if (record === undefined) return null;
	if (!Object.hasOwn(record, key)) return 0;
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value)
		? Math.max(0, value)
		: null;
}

function eventKeysOfMark(mark: AssignmentMarketMark | undefined): {
	readonly idKey: string;
	readonly slugKey: string;
} {
	return {
		idKey: mark?.eventId?.trim().toLowerCase() || "",
		slugKey: mark?.eventSlug?.trim().toLowerCase() || "",
	};
}

function priceOf(
	marks: ReadonlyMap<string, AssignmentMarketMark>,
	row: AlgorithmExposureRow,
): number | null {
	const mark = marks.get(
		conditionIdOfMarketId(row.market_id).trim().toLowerCase(),
	);
	if (!mark?.tokens || !mark.outcomePrices || row.token_id === null) {
		return null;
	}
	const index = mark.tokens.findIndex((t) => t.tokenId === row.token_id);
	return index < 0 ? null : (mark.outcomePrices[index] ?? null);
}

/**
 * Pure: tonight's loss, the total loss and the open cost from the ledger's
 * grouped fills (`night` since the night start, `total` since the risk
 * start) and each market's mark.
 */
export function measureAssignmentRisk(input: {
	readonly nightStartMs: number;
	readonly night: readonly AlgorithmExposureRow[];
	readonly total: readonly AlgorithmExposureRow[];
	readonly marks: readonly AssignmentMarketMark[];
	/** Optional verified Liquidity Rewards income since `risk_start` (default 0, `ABSENT_IS_OLD`, task.1791071363). */
	readonly rewardsIncomeUsd?: number | undefined;
	/** Optional verified Liquidity Rewards income since `nightStartMs` (default 0, `ABSENT_IS_OLD`). */
	readonly nightRewardsIncomeUsd?: number | undefined;
	/** Optional signed realized loss from confirmed non-dry-run merges since `risk_start` (positive = loss, negative = profit; default 0, task.1791071372). */
	readonly mergedRealizedLossUsd?: number | undefined;
	/** Optional signed realized loss from confirmed non-dry-run merges since `nightStartMs` (default 0). */
	readonly nightMergedRealizedLossUsd?: number | undefined;
	/** Optional opt-in P5 sequential e-process config (`ABSENT_IS_OLD`, `task.1791071403`). */
	readonly eProcess?: AssignmentEProcessConfig | undefined;
	/** Optional pre-merge own-fill rows strictly scoped to `algorithm_id` and `>= risk_start`. */
	readonly eProcessRows?: readonly AlgorithmExposureRow[] | undefined;
	/** Optional opt-in per-market / correlated-event open-cost tracking (`ABSENT_IS_OLD`, `story.5073`). */
	readonly trackScopedOpenCost?: boolean | undefined;
}): AssignmentRiskReading {
	const marks = new Map(
		input.marks.map((mark) => [mark.conditionId.trim().toLowerCase(), mark]),
	);
	let unmarkedShares = 0;
	const loss = (rows: readonly AlgorithmExposureRow[], count: boolean) =>
		rows.reduce((sum, row) => {
			const price = priceOf(marks, row);
			if (price === null && count) unmarkedShares += row.executed_shares;
			return sum + row.executed_usdc - row.executed_shares * (price ?? 0);
		}, 0);
	const totalRewardsUsd =
		typeof input.rewardsIncomeUsd === "number" &&
		Number.isFinite(input.rewardsIncomeUsd) &&
		input.rewardsIncomeUsd > 0
			? input.rewardsIncomeUsd
			: 0;
	const nightRewardsUsd =
		typeof input.nightRewardsIncomeUsd === "number" &&
		Number.isFinite(input.nightRewardsIncomeUsd) &&
		input.nightRewardsIncomeUsd > 0
			? input.nightRewardsIncomeUsd
			: 0;
	const totalMergedLossUsd =
		typeof input.mergedRealizedLossUsd === "number" &&
		Number.isFinite(input.mergedRealizedLossUsd)
			? input.mergedRealizedLossUsd
			: 0;
	const nightMergedLossUsd =
		typeof input.nightMergedRealizedLossUsd === "number" &&
		Number.isFinite(input.nightMergedRealizedLossUsd)
			? input.nightMergedRealizedLossUsd
			: 0;
	const totalLossUsd =
		loss(input.total, true) + totalMergedLossUsd - totalRewardsUsd;
	const nightLossUsd =
		loss(input.night, false) + nightMergedLossUsd - nightRewardsUsd;
	const condOpenMap = input.trackScopedOpenCost
		? new Map<string, number>()
		: null;
	const groupOpenMap = input.trackScopedOpenCost
		? new Map<string, number>()
		: null;
	const parent = new Map<string, string>();
	const findRoot = (key: string): string => {
		if (!parent.has(key)) parent.set(key, key);
		let root = key;
		while (true) {
			const next = parent.get(root);
			if (next === undefined || next === root) break;
			root = next;
		}
		let cur = key;
		while (cur !== root) {
			const next = parent.get(cur);
			parent.set(cur, root);
			if (next === undefined) break;
			cur = next;
		}
		return root;
	};
	const unionKeys = (a: string, b: string): void => {
		const rootA = findRoot(a);
		const rootB = findRoot(b);
		if (rootA === rootB) return;
		if (rootA < rootB) parent.set(rootB, rootA);
		else parent.set(rootA, rootB);
	};
	if (input.trackScopedOpenCost) {
		for (const mark of input.marks) {
			const { idKey, slugKey } = eventKeysOfMark(mark);
			if (idKey.length > 0 && slugKey.length > 0) {
				unionKeys(idKey, slugKey);
			} else if (idKey.length > 0) {
				findRoot(idKey);
			} else if (slugKey.length > 0) {
				findRoot(slugKey);
			}
		}
	}
	let unmappedEventOpenCostUsd = 0;
	const openCostUsd = input.total.reduce((sum, row) => {
		const condKey = conditionIdOfMarketId(row.market_id).trim().toLowerCase();
		const mark = marks.get(condKey);
		if (mark?.closed === true) return sum;
		if (condOpenMap && groupOpenMap) {
			condOpenMap.set(
				condKey,
				(condOpenMap.get(condKey) ?? 0) + row.executed_usdc,
			);
			const { idKey, slugKey } = eventKeysOfMark(mark);
			const anyKey = idKey.length > 0 ? idKey : slugKey;
			if (anyKey.length > 0) {
				const root = findRoot(anyKey);
				groupOpenMap.set(
					root,
					(groupOpenMap.get(root) ?? 0) + row.executed_usdc,
				);
			} else {
				unmappedEventOpenCostUsd += row.executed_usdc;
			}
		}
		return sum + row.executed_usdc;
	}, 0);
	const eventOpenMap =
		condOpenMap !== null && groupOpenMap !== null
			? new Map<string, number>()
			: null;
	const eventGroupMap =
		condOpenMap !== null && groupOpenMap !== null
			? new Map<string, string>()
			: null;
	if (
		eventOpenMap !== null &&
		eventGroupMap !== null &&
		groupOpenMap !== null
	) {
		for (const key of parent.keys()) {
			const root = findRoot(key);
			const totalUsd = groupOpenMap.get(root);
			if (totalUsd === undefined) continue;
			eventOpenMap.set(key, totalUsd);
			eventGroupMap.set(key, root);
		}
	}
	const eProcessReading = input.eProcess
		? evaluateSequentialEProcess(
				computeSettledEventReturns(
					input.eProcessRows ?? input.total,
					input.marks,
				),
				input.eProcess,
			)
		: undefined;
	return {
		nightStartMs: input.nightStartMs,
		nightLossUsd,
		totalLossUsd,
		openCostUsd,
		unmarkedShares,
		...(condOpenMap !== null && eventOpenMap !== null && eventGroupMap !== null
			? {
					openCostByConditionUsd: sortedRecordFromMap(condOpenMap),
					openCostByEventUsd: sortedRecordFromMap(eventOpenMap),
					eventGroupByKey: sortedRecordFromMap(eventGroupMap),
					unmappedEventOpenCostUsd,
				}
			: {}),
		...(eProcessReading !== undefined ? { eProcess: eProcessReading } : {}),
	};
}

/** Pure: the first limit the reading reaches, or null while all hold. Permanent stops precede night stop. */
export function assignmentRiskStop(
	reading: AssignmentRiskReading,
	limits: AssignmentGuardLimits,
): AssignmentRiskStopReason | null {
	if (reading.totalLossUsd >= limits.lossBudgetUsd) return "loss_budget_spent";
	if (reading.eProcess?.triggered === true) return "e_process_kill";
	if (reading.nightLossUsd >= limits.nightLossStopUsd) return "night_loss_stop";
	if (reading.openCostUsd >= limits.maxOpenCostUsd) return "open_cost_cap";
	return null;
}

/**
 * Pure: cap a newly admitted slot's per-market cost to its share of
 * remaining `maxOpenCostUsd` headroom across concurrent live slots, bounded
 * above by the configured per-market cap. Allocation only ever shrinks it.
 */
export function slotCapacityUsd(input: {
	readonly configuredMarketCapUsd: number;
	readonly maxOpenCostUsd: number;
	readonly openCostUsd: number;
	readonly targetLiveSlots: number;
}): number {
	if (
		!Number.isFinite(input.configuredMarketCapUsd) ||
		input.configuredMarketCapUsd <= 0 ||
		!Number.isFinite(input.maxOpenCostUsd) ||
		input.maxOpenCostUsd <= 0 ||
		!Number.isFinite(input.openCostUsd) ||
		!Number.isFinite(input.targetLiveSlots) ||
		input.targetLiveSlots <= 0
	) {
		return 0;
	}
	const remainingUsd = Math.max(
		0,
		input.maxOpenCostUsd - Math.max(0, input.openCostUsd),
	);
	const slots = Math.max(1, Math.floor(input.targetLiveSlots));
	return Math.min(input.configuredMarketCapUsd, remainingUsd / slots);
}

export type AssignmentScopedCapReason =
	| "reading_unavailable"
	| "open_cost_cap"
	| "market_cost_cap"
	| "event_cost_cap"
	| "event_id_missing";

export interface AssignmentScopedCapacityTarget {
	readonly conditionId: string;
	readonly eventId?: string | null | undefined;
	readonly eventSlug?: string | null | undefined;
	readonly configuredMarketCapUsd?: number | undefined;
	readonly targetLiveSlots?: number | undefined;
}

export interface AssignmentScopedCapacity {
	readonly allowed: boolean;
	readonly remainingUsd: number;
	readonly reason: AssignmentScopedCapReason | null;
	readonly marketOpenCostUsd: number;
	readonly eventOpenCostUsd: number;
	readonly assignmentRemainingUsd: number;
}

/**
 * Pure: evaluate remaining USD admission capacity for one candidate market
 * under assignment-wide `maxOpenCostUsd` plus optional `maxMarketCostUsd` and
 * correlated city-day `maxEventCostUsd` (`story.5073` Slice 1b, `BOUNDED_LOSS_FIRST`).
 * Fails closed when no reading exists, `conditionId` is blank, or `maxEventCostUsd`
 * is configured without an explicit `eventId`/`eventSlug`.
 */
export function scopedExposureCapacityUsd(
	input: AssignmentScopedCapacityTarget & {
		readonly reading: AssignmentRiskReading | null;
		readonly limits: AssignmentGuardLimits;
	},
): AssignmentScopedCapacity {
	if (input.reading === null) {
		return {
			allowed: false,
			remainingUsd: 0,
			reason: "reading_unavailable",
			marketOpenCostUsd: 0,
			eventOpenCostUsd: 0,
			assignmentRemainingUsd: 0,
		};
	}
	const condKey = conditionIdOfMarketId(input.conditionId).trim().toLowerCase();
	if (condKey.length === 0) {
		return {
			allowed: false,
			remainingUsd: 0,
			reason: "market_cost_cap",
			marketOpenCostUsd: 0,
			eventOpenCostUsd: 0,
			assignmentRemainingUsd: 0,
		};
	}
	const { limits, reading } = input;
	const assignmentRemainingUsd =
		Number.isFinite(limits.maxOpenCostUsd) &&
		limits.maxOpenCostUsd > 0 &&
		Number.isFinite(reading.openCostUsd)
			? Math.max(0, limits.maxOpenCostUsd - Math.max(0, reading.openCostUsd))
			: 0;
	const idKey = input.eventId?.trim().toLowerCase() || "";
	const slugKey = input.eventSlug?.trim().toLowerCase() || "";
	const hasEventKey = idKey.length > 0 || slugKey.length > 0;

	let marketOpenCostUsd = 0;
	if (limits.maxMarketCostUsd !== undefined) {
		const strictMarket = readStrictRecordUsd(
			reading.openCostByConditionUsd,
			condKey,
		);
		if (strictMarket === null) {
			return {
				allowed: false,
				remainingUsd: 0,
				reason: "reading_unavailable",
				marketOpenCostUsd: 0,
				eventOpenCostUsd: 0,
				assignmentRemainingUsd,
			};
		}
		marketOpenCostUsd = strictMarket;
	} else {
		marketOpenCostUsd = readRecordUsd(reading.openCostByConditionUsd, condKey);
	}

	let eventOpenCostUsd = 0;
	if (limits.maxEventCostUsd !== undefined) {
		if (
			reading.openCostByEventUsd === undefined ||
			typeof reading.unmappedEventOpenCostUsd !== "number" ||
			!Number.isFinite(reading.unmappedEventOpenCostUsd)
		) {
			return {
				allowed: false,
				remainingUsd: 0,
				reason: "reading_unavailable",
				marketOpenCostUsd,
				eventOpenCostUsd: 0,
				assignmentRemainingUsd,
			};
		}
		if (!hasEventKey) {
			return {
				allowed: false,
				remainingUsd: 0,
				reason: "event_id_missing",
				marketOpenCostUsd,
				eventOpenCostUsd: Math.max(0, reading.unmappedEventOpenCostUsd),
				assignmentRemainingUsd,
			};
		}
		const idCost =
			idKey.length > 0
				? readStrictRecordUsd(reading.openCostByEventUsd, idKey)
				: 0;
		const slugCost =
			slugKey.length > 0
				? readStrictRecordUsd(reading.openCostByEventUsd, slugKey)
				: 0;
		if (idCost === null || slugCost === null) {
			return {
				allowed: false,
				remainingUsd: 0,
				reason: "reading_unavailable",
				marketOpenCostUsd,
				eventOpenCostUsd: 0,
				assignmentRemainingUsd,
			};
		}
		const unmapped = Math.max(0, reading.unmappedEventOpenCostUsd);
		let mappedEventUsd = 0;
		if (idKey.length > 0 && slugKey.length > 0) {
			const groupMap = reading.eventGroupByKey;
			const sameGroup =
				idKey === slugKey ||
				(groupMap !== undefined &&
					Object.hasOwn(groupMap, idKey) &&
					Object.hasOwn(groupMap, slugKey) &&
					groupMap[idKey] === groupMap[slugKey]);
			mappedEventUsd = sameGroup
				? Math.max(idCost, slugCost)
				: idCost + slugCost;
		} else {
			mappedEventUsd = idKey.length > 0 ? idCost : slugCost;
		}
		eventOpenCostUsd = mappedEventUsd + unmapped;
	} else {
		const fallbackEventKey = idKey || slugKey;
		const fallbackUnmapped =
			typeof reading.unmappedEventOpenCostUsd === "number" &&
			Number.isFinite(reading.unmappedEventOpenCostUsd) &&
			reading.unmappedEventOpenCostUsd > 0
				? reading.unmappedEventOpenCostUsd
				: 0;
		eventOpenCostUsd =
			(fallbackEventKey.length > 0
				? readRecordUsd(reading.openCostByEventUsd, fallbackEventKey)
				: 0) + fallbackUnmapped;
	}

	if (assignmentRemainingUsd <= 0) {
		return {
			allowed: false,
			remainingUsd: 0,
			reason: "open_cost_cap",
			marketOpenCostUsd,
			eventOpenCostUsd,
			assignmentRemainingUsd,
		};
	}

	let marketRemainingUsd: number | null = null;
	if (limits.maxMarketCostUsd !== undefined) {
		if (
			!Number.isFinite(limits.maxMarketCostUsd) ||
			limits.maxMarketCostUsd <= 0
		) {
			return {
				allowed: false,
				remainingUsd: 0,
				reason: "market_cost_cap",
				marketOpenCostUsd,
				eventOpenCostUsd,
				assignmentRemainingUsd,
			};
		}
		marketRemainingUsd = Math.max(
			0,
			limits.maxMarketCostUsd - marketOpenCostUsd,
		);
		if (marketRemainingUsd <= 0) {
			return {
				allowed: false,
				remainingUsd: 0,
				reason: "market_cost_cap",
				marketOpenCostUsd,
				eventOpenCostUsd,
				assignmentRemainingUsd,
			};
		}
	}

	let eventRemainingUsd: number | null = null;
	if (limits.maxEventCostUsd !== undefined) {
		if (
			!Number.isFinite(limits.maxEventCostUsd) ||
			limits.maxEventCostUsd <= 0
		) {
			return {
				allowed: false,
				remainingUsd: 0,
				reason: "event_cost_cap",
				marketOpenCostUsd,
				eventOpenCostUsd,
				assignmentRemainingUsd,
			};
		}
		eventRemainingUsd = Math.max(0, limits.maxEventCostUsd - eventOpenCostUsd);
		if (eventRemainingUsd <= 0) {
			return {
				allowed: false,
				remainingUsd: 0,
				reason: "event_cost_cap",
				marketOpenCostUsd,
				eventOpenCostUsd,
				assignmentRemainingUsd,
			};
		}
	}

	let remainingUsd: number;
	if (
		input.configuredMarketCapUsd !== undefined &&
		input.targetLiveSlots !== undefined
	) {
		remainingUsd = slotCapacityUsd({
			configuredMarketCapUsd: input.configuredMarketCapUsd,
			maxOpenCostUsd: limits.maxOpenCostUsd,
			openCostUsd: reading.openCostUsd,
			targetLiveSlots: input.targetLiveSlots,
		});
	} else if (input.configuredMarketCapUsd !== undefined) {
		remainingUsd =
			Number.isFinite(input.configuredMarketCapUsd) &&
			input.configuredMarketCapUsd > 0
				? Math.min(input.configuredMarketCapUsd, assignmentRemainingUsd)
				: 0;
	} else {
		remainingUsd = assignmentRemainingUsd;
	}
	if (marketRemainingUsd !== null) {
		remainingUsd = Math.min(remainingUsd, marketRemainingUsd);
	}
	if (eventRemainingUsd !== null) {
		remainingUsd = Math.min(remainingUsd, eventRemainingUsd);
	}
	remainingUsd = Math.max(0, remainingUsd);
	return {
		allowed: remainingUsd > 0,
		remainingUsd,
		reason: remainingUsd > 0 ? null : "open_cost_cap",
		marketOpenCostUsd,
		eventOpenCostUsd,
		assignmentRemainingUsd,
	};
}
