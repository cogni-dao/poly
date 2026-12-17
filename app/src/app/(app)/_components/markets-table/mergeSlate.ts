// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/_components/markets-table/mergeSlate`
 * Purpose: Pure client join uniting `portfolio-snapshot` (`WalletExecutionMarketGroup[]`)
 *   with `account:algorithms` (`observation.slate`) and `maker_condition_stats`
 *   inside the single `Our markets` table (`MarketsTable`), sorting active
 *   held/quoting rows seamlessly into upcoming `prepared` -> `eligible` candidates.
 * Scope: Pure data-shaping helpers. Zero I/O, zero mutations, zero clocks.
 * Invariants:
 *   - ONE_TABLE_JOIN: matches slate items against live market groups by `conditionId`
 *     first, then normalized `eventSlug`, avoiding duplicate rows for the same event.
 *   - UNKNOWN_STAYS_NULL: slate-only markets keep null `ourEntryValueUsdc`,
 *     `ourValueUsdc`, and `pnlUsd` instead of fabricating zeros.
 * @public
 */

import type {
	PolyAlgorithmSlate,
	PolyAlgorithmSlateStage,
	WalletExecutionMakerConditionStats,
	WalletExecutionMarketGroup,
	WalletExecutionMarketLeg,
	WalletExecutionMarketLine,
} from "@cogni/poly-node-contracts";

export type MarketSlateRowStage = PolyAlgorithmSlateStage | "held";
export type OurMarketsStageFilter = "all" | "active" | "upcoming" | "closed";

export type MarketSlateRowMeta = {
	stage: MarketSlateRowStage;
	startsAt: string | null;
	sport: string | null;
	rank: number | null;
	score: number | null;
	spreadCents: number | null;
	liquidityUsd: number | null;
	conditionId: string;
	isTargetedTopK?: boolean | undefined;
};

export type MarketsTableRowGroup = WalletExecutionMarketGroup & {
	slate?: MarketSlateRowMeta;
	slateMakerStats?: WalletExecutionMakerConditionStats | null;
};

export type MergeMarketsWithSlateOptions = {
	makerStatsByCondition?:
		| ReadonlyMap<string, WalletExecutionMakerConditionStats>
		| undefined;
	maxTargetedMarkets?: number | null | undefined;
};

export type OurPositionSummary = {
	shares: number;
	vwap: number | null;
};

const STAGE_RANK: Readonly<Record<MarketSlateRowStage, number>> = {
	held: 0,
	quoting: 0,
	prepared: 1,
	eligible: 2,
};

function parseStartsMs(startsAt: string | null | undefined): number {
	if (!startsAt) return Number.MAX_SAFE_INTEGER;
	const ms = Date.parse(startsAt);
	return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function buildTargetedConditionSet(
	slate: PolyAlgorithmSlate | null | undefined,
	liveGroups: readonly WalletExecutionMarketGroup[],
	maxTargetedMarkets: number | null | undefined,
): ReadonlySet<string> | null {
	if (
		maxTargetedMarkets == null ||
		!Number.isFinite(maxTargetedMarkets) ||
		maxTargetedMarkets <= 0 ||
		!slate
	) {
		return null;
	}
	const targeted = new Set<string>();
	const quotingConditions = new Set<string>();

	for (const item of slate.items) {
		if (item.stage === "quoting") {
			const cid = item.conditionId.toLowerCase();
			targeted.add(cid);
			quotingConditions.add(cid);
		}
	}

	const matchedQuotingGroupCount = liveGroups.filter((group) =>
		group.lines.some((line) =>
			quotingConditions.has(line.conditionId.toLowerCase()),
		),
	).length;
	const activeCount = Math.max(
		slate.counts.active,
		quotingConditions.size,
		matchedQuotingGroupCount,
	);
	let remainingSlots = Math.max(0, maxTargetedMarkets - activeCount);

	if (remainingSlots > 0) {
		// Target only up to remaining active capacity (`maxMarkets - active`),
		// preferring `prepared` over `eligible`, then lookahead start/rank/score order.
		const upcomingInPriorityOrder = slate.items
			.filter(
				(item) => item.stage === "prepared" || item.stage === "eligible",
			)
			.sort((a, b) => {
				const aStage = STAGE_RANK[a.stage] ?? 2;
				const bStage = STAGE_RANK[b.stage] ?? 2;
				if (aStage !== bStage) return aStage - bStage;
				const aStart = parseStartsMs(a.startsAt);
				const bStart = parseStartsMs(b.startsAt);
				if (aStart !== bStart) return aStart < bStart ? -1 : 1;
				const aRank = a.rank ?? Number.MAX_SAFE_INTEGER;
				const bRank = b.rank ?? Number.MAX_SAFE_INTEGER;
				if (aRank !== bRank) return aRank - bRank;
				const aScore = a.score ?? Number.NEGATIVE_INFINITY;
				const bScore = b.score ?? Number.NEGATIVE_INFINITY;
				if (aScore !== bScore) return bScore - aScore;
				return a.conditionId.localeCompare(b.conditionId);
			});
		for (const item of upcomingInPriorityOrder) {
			if (remainingSlots <= 0) break;
			const cid = item.conditionId.toLowerCase();
			if (targeted.has(cid)) continue;
			targeted.add(cid);
			remainingSlots -= 1;
		}
	}

	return targeted;
}

function lookupMakerStats(
	makerStatsByCondition:
		| ReadonlyMap<string, WalletExecutionMakerConditionStats>
		| undefined,
	conditionId: string,
): WalletExecutionMakerConditionStats | undefined {
	if (!makerStatsByCondition || makerStatsByCondition.size === 0) {
		return undefined;
	}
	return (
		makerStatsByCondition.get(conditionId) ??
		makerStatsByCondition.get(conditionId.toLowerCase())
	);
}

function enrichGroupLinesWithMakerStats(
	group: WalletExecutionMarketGroup,
	makerStatsByCondition:
		| ReadonlyMap<string, WalletExecutionMakerConditionStats>
		| undefined,
): WalletExecutionMarketGroup {
	if (!makerStatsByCondition || makerStatsByCondition.size === 0) {
		return group;
	}
	let changed = false;
	const nextLines = group.lines.map((line) => {
		if (line.makerStats !== undefined && line.makerStats !== null) {
			return line;
		}
		const stats = lookupMakerStats(makerStatsByCondition, line.conditionId);
		if (!stats) return line;
		changed = true;
		return { ...line, makerStats: stats };
	});
	return changed ? { ...group, lines: nextLines } : group;
}

/**
 * Attach saved `maker_condition_stats` onto closed market lines that didn't
 * carry inline `makerStats` yet so closed Trades / Pair Economics render consistently.
 */
export function enrichClosedMarketGroups(
	groups: readonly WalletExecutionMarketGroup[],
	makerStatsByCondition:
		| ReadonlyMap<string, WalletExecutionMakerConditionStats>
		| undefined,
): MarketsTableRowGroup[] {
	return groups
		.filter((group) => group.status === "closed")
		.map((group) =>
			enrichGroupLinesWithMakerStats(group, makerStatsByCondition),
		);
}

function collectOurLegs(group: WalletExecutionMarketGroup): Array<{
	leg: WalletExecutionMarketLeg;
	fallbackVwap: number | null;
}> {
	const collected: Array<{
		leg: WalletExecutionMarketLeg;
		fallbackVwap: number | null;
	}> = [];
	for (const line of group.lines) {
		for (const participant of line.participants) {
			if (participant.side !== "our_wallet") continue;
			const legs =
				participant.legs ??
				[participant.primary, participant.hedge].filter(
					(item): item is WalletExecutionMarketLeg => item !== null,
				);
			for (const leg of legs) {
				collected.push({ leg, fallbackVwap: line.ourVwap });
			}
		}
	}
	return collected;
}

export function summarizeOurPosition(
	group: WalletExecutionMarketGroup,
): OurPositionSummary | null {
	const legs = collectOurLegs(group);
	if (legs.length === 0) return null;
	let totalShares = 0;
	let weightedPrice = 0;
	let pricedShares = 0;
	for (const { leg, fallbackVwap } of legs) {
		if (!Number.isFinite(leg.shares) || leg.shares <= 0) continue;
		totalShares += leg.shares;
		const px = leg.vwap ?? fallbackVwap;
		if (px !== null && Number.isFinite(px)) {
			weightedPrice += leg.shares * px;
			pricedShares += leg.shares;
		}
	}
	if (totalShares <= 0) return null;
	return {
		shares: totalShares,
		vwap: pricedShares > 0 ? weightedPrice / pricedShares : null,
	};
}

export function groupFillsAndOpen(group: MarketsTableRowGroup): {
	fillsCount: number | null;
	openOrdersCount: number | null;
} {
	if (group.fillsCount != null || group.openOrdersCount != null) {
		return {
			fillsCount: group.fillsCount ?? null,
			openOrdersCount: group.openOrdersCount ?? null,
		};
	}
	const statsRows = group.lines
		.map((line) => line.makerStats)
		.filter(
			(s): s is WalletExecutionMakerConditionStats =>
				s !== null && s !== undefined,
		);
	if (statsRows.length > 0) {
		return {
			fillsCount: statsRows.reduce((sum, s) => sum + s.fillsCount, 0),
			openOrdersCount: statsRows.reduce((sum, s) => sum + s.openOrdersCount, 0),
		};
	}
	if (group.slateMakerStats) {
		return {
			fillsCount: group.slateMakerStats.fillsCount,
			openOrdersCount: group.slateMakerStats.openOrdersCount,
		};
	}
	return { fillsCount: null, openOrdersCount: null };
}

export function computeLineLockedPairEdge(
	line: WalletExecutionMarketLine,
): number | null {
	const ourParticipant = line.participants.find(
		(participant) => participant.side === "our_wallet",
	);
	if (!ourParticipant) return null;
	const legs = (
		ourParticipant.legs ??
		[ourParticipant.primary, ourParticipant.hedge].filter(
			(item): item is WalletExecutionMarketLeg => item !== null,
		)
	).filter(
		(leg) => leg.vwap !== null && Number.isFinite(leg.vwap) && leg.vwap >= 0,
	);
	if (legs.length < 2) return null;
	const [sideA, sideB] = legs;
	if (!sideA || !sideB || sideA.vwap === null || sideB.vwap === null) {
		return null;
	}
	return 1 - (sideA.vwap + sideB.vwap);
}

export function computeGroupLockedPairEdge(
	group: WalletExecutionMarketGroup,
): number | null {
	let weightedSum = 0;
	let totalWeight = 0;
	for (const line of group.lines) {
		const edge = computeLineLockedPairEdge(line);
		if (edge === null) continue;
		const weight =
			line.ourGrossBuyNotionalUsdc > 0 ? line.ourGrossBuyNotionalUsdc : 1;
		weightedSum += edge * weight;
		totalWeight += weight;
	}
	return totalWeight > 0 ? weightedSum / totalWeight : null;
}

export function mergeMarketsWithSlate(
	groups: readonly WalletExecutionMarketGroup[],
	slate: PolyAlgorithmSlate | null | undefined,
	filter: Exclude<OurMarketsStageFilter, "closed"> = "all",
	options?: MergeMarketsWithSlateOptions,
): MarketsTableRowGroup[] {
	const liveGroups = groups.filter((group) => group.status === "live");
	const slateItems = slate?.items ?? [];
	const makerStatsByCondition = options?.makerStatsByCondition;
	const targetedConditions = buildTargetedConditionSet(
		slate,
		liveGroups,
		options?.maxTargetedMarkets,
	);

	const byConditionId = new Map<string, (typeof slateItems)[number]>();
	const byEventSlug = new Map<string, (typeof slateItems)[number]>();
	for (const item of slateItems) {
		byConditionId.set(item.conditionId.toLowerCase(), item);
		if (item.eventSlug) {
			const normalized = item.eventSlug.toLowerCase();
			if (!byEventSlug.has(normalized)) byEventSlug.set(normalized, item);
		}
	}

	const matchedConditionIds = new Set<string>();
	const merged: MarketsTableRowGroup[] = liveGroups.map((rawGroup) => {
		const group = enrichGroupLinesWithMakerStats(
			rawGroup,
			makerStatsByCondition,
		);
		let matched =
			group.lines
				.map((line) => byConditionId.get(line.conditionId.toLowerCase()))
				.find((item) => item !== undefined) ?? undefined;
		if (!matched && group.eventSlug) {
			matched = byEventSlug.get(group.eventSlug.toLowerCase());
		}
		if (matched) {
			matchedConditionIds.add(matched.conditionId.toLowerCase());
			return {
				...group,
				slateMakerStats:
					lookupMakerStats(makerStatsByCondition, matched.conditionId) ?? null,
				slate: {
					stage: matched.stage,
					startsAt: matched.startsAt,
					sport: matched.sport,
					rank: matched.rank,
					score: matched.score ?? null,
					spreadCents: matched.spreadCents,
					liquidityUsd: matched.liquidityUsd,
					conditionId: matched.conditionId,
					isTargetedTopK: targetedConditions
						? targetedConditions.has(matched.conditionId.toLowerCase())
						: undefined,
				},
			};
		}
		const fallbackConditionId = group.lines[0]?.conditionId ?? group.groupKey;
		return {
			...group,
			slateMakerStats:
				lookupMakerStats(makerStatsByCondition, fallbackConditionId) ?? null,
			slate: {
				stage: "held",
				startsAt: null,
				sport: null,
				rank: null,
				score: null,
				spreadCents: null,
				liquidityUsd: null,
				conditionId: fallbackConditionId,
			},
		};
	});

	for (const item of slateItems) {
		if (matchedConditionIds.has(item.conditionId.toLowerCase())) continue;
		merged.push({
			groupKey: `slate:${item.conditionId}`,
			eventTitle: item.title,
			eventSlug: item.eventSlug || null,
			marketCount: 0,
			status: "live",
			ourValueUsdc: null,
			targetValueUsdc: null,
			ourEntryValueUsdc: null,
			targetEntryValueUsdc: null,
			ourGrossBuyNotionalUsdc: 0,
			targetGrossBuyNotionalUsdc: null,
			pnlUsd: null,
			edgeGapUsdc: null,
			edgeGapPct: null,
			hedgeCount: 0,
			lines: [],
			slateMakerStats:
				lookupMakerStats(makerStatsByCondition, item.conditionId) ?? null,
			slate: {
				stage: item.stage,
				startsAt: item.startsAt,
				sport: item.sport,
				rank: item.rank,
				score: item.score ?? null,
				spreadCents: item.spreadCents,
				liquidityUsd: item.liquidityUsd,
				conditionId: item.conditionId,
				isTargetedTopK: targetedConditions
					? targetedConditions.has(item.conditionId.toLowerCase())
					: undefined,
			},
		});
	}

	const filtered = merged.filter((row) => {
		const stage = row.slate?.stage ?? "held";
		if (filter === "active") return stage === "held" || stage === "quoting";
		if (filter === "upcoming") {
			return stage === "prepared" || stage === "eligible";
		}
		return true;
	});

	filtered.sort((a, b) => {
		const aStage = a.slate?.stage ?? "held";
		const bStage = b.slate?.stage ?? "held";
		const aTop = a.slate?.isTargetedTopK === true ? 0 : 1;
		const bTop = b.slate?.isTargetedTopK === true ? 0 : 1;

		if (filter === "upcoming") {
			if (aTop !== bTop) return aTop - bTop;

			const aRank = a.slate?.rank ?? Number.MAX_SAFE_INTEGER;
			const bRank = b.slate?.rank ?? Number.MAX_SAFE_INTEGER;
			if (aRank !== bRank) return aRank - bRank;

			const aScore = a.slate?.score ?? Number.NEGATIVE_INFINITY;
			const bScore = b.slate?.score ?? Number.NEGATIVE_INFINITY;
			if (aScore !== bScore) return bScore - aScore;

			const aStart = parseStartsMs(a.slate?.startsAt);
			const bStart = parseStartsMs(b.slate?.startsAt);
			if (aStart !== bStart) return aStart < bStart ? -1 : 1;

			return STAGE_RANK[aStage] - STAGE_RANK[bStage];
		}

		const stageDiff = STAGE_RANK[aStage] - STAGE_RANK[bStage];
		if (stageDiff !== 0) return stageDiff;

		if (aTop !== bTop) return aTop - bTop;

		const aStart = parseStartsMs(a.slate?.startsAt);
		const bStart = parseStartsMs(b.slate?.startsAt);
		if (aStart !== bStart) return aStart < bStart ? -1 : 1;

		const aRank = a.slate?.rank ?? Number.MAX_SAFE_INTEGER;
		const bRank = b.slate?.rank ?? Number.MAX_SAFE_INTEGER;
		if (aRank !== bRank) return aRank - bRank;

		const aScore = a.slate?.score ?? Number.NEGATIVE_INFINITY;
		const bScore = b.slate?.score ?? Number.NEGATIVE_INFINITY;
		if (aScore !== bScore) return bScore - aScore;

		return (b.ourValueUsdc ?? -1) - (a.ourValueUsdc ?? -1);
	});

	return filtered;
}

export function formatStartsLabel(
	startsAt: string | null | undefined,
	nowMs: number | null,
	mounted: boolean,
): string {
	if (!startsAt) return "—";
	const ms = Date.parse(startsAt);
	if (!Number.isFinite(ms)) return "—";
	const date = new Date(ms);
	const timeStr = mounted
		? date.toLocaleTimeString(undefined, {
				hour: "numeric",
				minute: "2-digit",
			})
		: `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;
	if (nowMs === null) return timeStr;
	const diffMin = Math.round((ms - nowMs) / 60_000);
	if (diffMin <= 0) return `${timeStr} · live`;
	if (diffMin < 60) return `${timeStr} · in ${diffMin}m`;
	const hours = Math.floor(diffMin / 60);
	const mins = diffMin % 60;
	return mins > 0
		? `${timeStr} · in ${hours}h ${mins}m`
		: `${timeStr} · in ${hours}h`;
}

export function summarizeGroupVwap(
	group: WalletExecutionMarketGroup,
): number | null {
	const openVwap = summarizeOurPosition(group)?.vwap ?? null;
	if (openVwap !== null) return openVwap;
	let weighted = 0;
	let totalWeight = 0;
	for (const line of group.lines) {
		if (line.ourVwap === null || !Number.isFinite(line.ourVwap)) continue;
		const weight =
			line.ourGrossBuyNotionalUsdc > 0 ? line.ourGrossBuyNotionalUsdc : 1;
		weighted += line.ourVwap * weight;
		totalWeight += weight;
	}
	return totalWeight > 0 ? weighted / totalWeight : null;
}

export function formatSharesCell(shares: number | null | undefined): string {
	if (
		shares === null ||
		shares === undefined ||
		!Number.isFinite(shares) ||
		shares <= 0
	) {
		return "—";
	}
	return `${shares.toLocaleString(undefined, { maximumFractionDigits: 1 })} sh`;
}

export function formatVwapCents(vwap: number | null | undefined): string {
	if (vwap === null || vwap === undefined || !Number.isFinite(vwap)) {
		return "—";
	}
	return `${(vwap * 100).toFixed(1)}¢`;
}
