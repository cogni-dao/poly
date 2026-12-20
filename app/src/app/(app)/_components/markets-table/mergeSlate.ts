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
 *   - ONE_ROW_PER_EVENT (bug.5209): every market (held line, slate item, or
 *     orders-only `maker_condition_stats` row) gets one event key — the first
 *     non-empty lowercased slug of slate item, held group, stored order
 *     `event_slug` (a slate slug equal to its conditionId counts as empty),
 *     else the conditionId. A row is one key; each market is one `marketLines`
 *     entry in exactly one row, so no market or event sits on two rows.
 *   - ROW_OPEN_IS_MARKET_SUM: row `openOrdersCount` / `fillsCount` = Σ over its
 *     distinct markets' stats; a covered market with no stats row counts 0;
 *     stats unavailable (`makerStatsByCondition` undefined) → null on every row.
 *   - STAGE_ORDER: row stage = best line, quoting > held > closing > unknown >
 *     prepared > eligible.
 *   - UNKNOWN_STAYS_NULL: slate-only markets keep null `ourEntryValueUsdc`,
 *     `ourValueUsdc`, and `pnlUsd` instead of fabricating zeros.
 * Links: bug.5209, knowledge:dashboard-maker-control-design
 * @public
 */

import type {
	PolyAlgorithmSlate,
	PolyAlgorithmSlateItem,
	PolyAlgorithmSlateStage,
	WalletExecutionMakerConditionStats,
	WalletExecutionMarketGroup,
	WalletExecutionMarketLeg,
	WalletExecutionMarketLine,
} from "@cogni/poly-node-contracts";

/**
 * `closing` = open maker orders, no shares, not in the slate preview.
 * `unknown` = same, but the preview is full and more markets quote than it
 * shows (paper lanes), so the line may be quoting: rendered as `—`.
 */
export type MarketSlateRowStage =
	| PolyAlgorithmSlateStage
	| "held"
	| "closing"
	| "unknown";
export type OurMarketsStageFilter =
	| "all"
	| "active"
	| "holding"
	| "upcoming"
	| "closed";

/** Contract cap of `observation.slate.items` (poly.capability-plane.v1 `.max(24)`). */
export const OUR_MARKETS_SLATE_PREVIEW_LIMIT = 24;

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

/** One market inside an event row (bug.5209): its own stage, Open and stats. */
export type MarketsTableMarketLine = {
	/** Lowercased conditionId. */
	conditionId: string;
	stage: MarketSlateRowStage;
	marketTitle: string | null;
	/** Held position line, when the market holds shares. */
	line: WalletExecutionMarketLine | null;
	slateItem: PolyAlgorithmSlateItem | null;
	makerStats: WalletExecutionMakerConditionStats | null;
	/** Null when maker stats are unavailable. */
	openOrdersCount: number | null;
	isTargetedTopK?: boolean | undefined;
};

export type MarketsTableRowGroup = WalletExecutionMarketGroup & {
	slate?: MarketSlateRowMeta;
	/** Live Our-markets rows only; closed and copy rows render `lines`. */
	marketLines?: MarketsTableMarketLine[];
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
	quoting: 0,
	held: 1,
	closing: 2,
	unknown: 3,
	prepared: 4,
	eligible: 5,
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
	// bug.5209: live Our-markets rows carry the per-market sum (or null when
	// stats are unavailable); never fall back to a partial line sum.
	if (group.marketLines !== undefined) {
		return {
			fillsCount: group.fillsCount ?? null,
			openOrdersCount: group.openOrdersCount ?? null,
		};
	}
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

function nullableSum(
	values: ReadonlyArray<number | null | undefined>,
): number | null {
	let total = 0;
	for (const value of values) {
		if (value === null || value === undefined || !Number.isFinite(value)) {
			return null;
		}
		total += value;
	}
	return total;
}

function normalizedSlug(
	slug: string | null | undefined,
	conditionId: string,
): string | null {
	const normalized = slug?.trim().toLowerCase() ?? "";
	// slate.ts falls back to the conditionId when Gamma has no event slug.
	if (normalized.length === 0 || normalized === conditionId) return null;
	return normalized;
}

/** True when the slate preview is full and the ranked universe is larger. */
export function isUpcomingPreviewCapped(
	slate: PolyAlgorithmSlate | null | undefined,
): boolean {
	if (!slate || slate.items.length < OUR_MARKETS_SLATE_PREVIEW_LIMIT) {
		return false;
	}
	const previewUpcoming = slate.items.filter(
		(item) => item.stage === "prepared" || item.stage === "eligible",
	).length;
	return slate.counts.prepared + slate.counts.eligible > previewUpcoming;
}

/**
 * Tab count labels for `Active` / `Holding` / `Upcoming` (bug.5209):
 * Active = `slate.counts.active` (markets quoting now, `—` without a slate);
 * Holding = live `market_groups` (`—` on `market_exposure_unavailable`, `M+`
 * only on `market_groups_truncated`, i.e. the 200-group cap dropped groups;
 * `market_exposure_preview_truncated` also fires on closed-position and
 * copy-target bounds and never marks Holding); Upcoming = upcoming row count,
 * `k+` when the 24-item slate preview hides more prepared/eligible markets.
 */
export function ourMarketsTabCounts(input: {
	slate: PolyAlgorithmSlate | null | undefined;
	groups: readonly WalletExecutionMarketGroup[];
	warnings: readonly { code: string }[];
	upcomingRowCount: number;
}): { active: string; holding: string; upcoming: string } {
	const holdingCount = input.groups.filter(
		(group) => group.status === "live",
	).length;
	const exposureUnavailable = input.warnings.some(
		(warning) => warning.code === "market_exposure_unavailable",
	);
	const groupsTruncated = input.warnings.some(
		(warning) => warning.code === "market_groups_truncated",
	);
	return {
		active: input.slate ? String(input.slate.counts.active) : "—",
		holding: exposureUnavailable
			? "—"
			: `${holdingCount}${groupsTruncated ? "+" : ""}`,
		upcoming: `${input.upcomingRowCount}${isUpcomingPreviewCapped(input.slate) ? "+" : ""}`,
	};
}

type MarketSource = {
	conditionId: string;
	eventKey: string;
	line: WalletExecutionMarketLine | null;
	group: WalletExecutionMarketGroup | null;
	slateItem: PolyAlgorithmSlateItem | null;
	orderStats: WalletExecutionMakerConditionStats | null;
};

function rowMatchesFilter(
	row: MarketsTableRowGroup,
	filter: Exclude<OurMarketsStageFilter, "closed">,
): boolean {
	const lines = row.marketLines ?? [];
	const hasQuoting = lines.some((line) => line.stage === "quoting");
	if (filter === "active") return hasQuoting;
	if (filter === "holding") return lines.some((line) => line.line !== null);
	if (filter === "upcoming") {
		return (
			!hasQuoting &&
			lines.some(
				(line) =>
					line.slateItem !== null &&
					(line.slateItem.stage === "prepared" ||
						line.slateItem.stage === "eligible"),
			)
		);
	}
	return true;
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
	const statsAvailable = makerStatsByCondition !== undefined;
	const targetedConditions = buildTargetedConditionSet(
		slate,
		liveGroups,
		options?.maxTargetedMarkets,
	);
	const previewQuotingCount = slateItems.filter(
		(item) => item.stage === "quoting",
	).length;
	const ordersOnlyStage: MarketSlateRowStage =
		slate &&
		slateItems.length >= OUR_MARKETS_SLATE_PREVIEW_LIMIT &&
		slate.counts.active > previewQuotingCount
			? "unknown"
			: "closing";

	// 1. Collect every market once: held lines, then slate items, then
	//    orders-only stats rows (open orders, no shares, not in the slate).
	const heldByCondition = new Map<
		string,
		{ line: WalletExecutionMarketLine; group: WalletExecutionMarketGroup }
	>();
	for (const group of liveGroups) {
		for (const line of group.lines) {
			const cid = line.conditionId.toLowerCase();
			if (!heldByCondition.has(cid)) heldByCondition.set(cid, { line, group });
		}
	}
	const slateByCondition = new Map<string, PolyAlgorithmSlateItem>();
	for (const item of slateItems) {
		const cid = item.conditionId.toLowerCase();
		if (!slateByCondition.has(cid)) slateByCondition.set(cid, item);
	}
	const marketOrder: string[] = [
		...heldByCondition.keys(),
		...[...slateByCondition.keys()].filter((cid) => !heldByCondition.has(cid)),
	];
	const seen = new Set(marketOrder);
	for (const stats of makerStatsByCondition?.values() ?? []) {
		const cid = stats.conditionId.toLowerCase();
		if (seen.has(cid) || stats.openOrdersCount <= 0) continue;
		seen.add(cid);
		marketOrder.push(cid);
	}

	// 2. One event key per market.
	const sources: MarketSource[] = marketOrder.map((cid) => {
		const held = heldByCondition.get(cid) ?? null;
		const slateItem = slateByCondition.get(cid) ?? null;
		const orderStats =
			lookupMakerStats(makerStatsByCondition, cid) ??
			held?.line.makerStats ??
			null;
		const slug =
			normalizedSlug(slateItem?.eventSlug, cid) ??
			normalizedSlug(held?.group.eventSlug, cid) ??
			normalizedSlug(orderStats?.eventSlug, cid);
		return {
			conditionId: cid,
			eventKey: slug !== null ? `event:${slug}` : `condition:${cid}`,
			line: held?.line ?? null,
			group: held?.group ?? null,
			slateItem,
			orderStats,
		};
	});

	const sourcesByKey = new Map<string, MarketSource[]>();
	for (const source of sources) {
		const bucket = sourcesByKey.get(source.eventKey);
		if (bucket) bucket.push(source);
		else sourcesByKey.set(source.eventKey, [source]);
	}

	// 3. Build one row per event key.
	const merged: MarketsTableRowGroup[] = [];
	for (const [eventKey, bucket] of sourcesByKey) {
		const marketLines: MarketsTableMarketLine[] = bucket.map((source) => {
			const makerStats = statsAvailable
				? (lookupMakerStats(makerStatsByCondition, source.conditionId) ??
					source.line?.makerStats ??
					null)
				: null;
			const stage: MarketSlateRowStage =
				source.slateItem?.stage === "quoting"
					? "quoting"
					: source.line
						? "held"
						: source.slateItem
							? source.slateItem.stage
							: ordersOnlyStage;
			return {
				conditionId: source.conditionId,
				stage,
				marketTitle:
					source.line?.marketTitle ??
					source.slateItem?.title ??
					source.orderStats?.marketTitle ??
					null,
				line: source.line,
				slateItem: source.slateItem,
				makerStats,
				openOrdersCount: statsAvailable
					? (makerStats?.openOrdersCount ?? 0)
					: null,
				isTargetedTopK:
					targetedConditions && source.slateItem
						? targetedConditions.has(source.conditionId)
						: undefined,
			};
		});
		marketLines.sort((a, b) => STAGE_RANK[a.stage] - STAGE_RANK[b.stage]);

		const heldSources = bucket.filter((source) => source.line !== null);
		const heldLines = heldSources.map(
			(source) => source.line as WalletExecutionMarketLine,
		);
		const sourceGroups = [
			...new Set(heldSources.map((source) => source.group)),
		].filter((group): group is WalletExecutionMarketGroup => group !== null);
		const wholeGroup =
			sourceGroups.length === 1 &&
			sourceGroups[0] !== undefined &&
			sourceGroups[0].lines.length === heldLines.length
				? sourceGroups[0]
				: null;
		const firstSlateItem =
			bucket.find((source) => source.slateItem !== null)?.slateItem ?? null;
		const firstGroup = sourceGroups[0] ?? null;
		const slugSlateItem =
			bucket.find(
				(source) =>
					source.slateItem !== null &&
					normalizedSlug(source.slateItem.eventSlug, source.conditionId) !==
						null,
			)?.slateItem ?? null;
		const eventSlug =
			firstGroup?.eventSlug ??
			slugSlateItem?.eventSlug ??
			bucket.find((source) => source.orderStats?.eventSlug)?.orderStats
				?.eventSlug ??
			null;

		// Row key = event key, unique by construction (server groupKeys could
		// collide once a group's markets re-key onto a slate event).
		const base: WalletExecutionMarketGroup = wholeGroup
			? { ...wholeGroup, groupKey: eventKey }
			: {
					groupKey: eventKey,
					eventTitle: firstGroup?.eventTitle ?? firstSlateItem?.title ?? null,
					eventSlug,
					marketCount: heldLines.length,
					status: "live",
					ourValueUsdc:
						heldLines.length > 0
							? nullableSum(heldLines.map((line) => line.ourValueUsdc))
							: null,
					targetValueUsdc:
						heldLines.length > 0
							? nullableSum(heldLines.map((line) => line.targetValueUsdc))
							: null,
					ourEntryValueUsdc:
						heldLines.length > 0
							? nullableSum(heldLines.map((line) => line.ourEntryValueUsdc))
							: null,
					targetEntryValueUsdc:
						heldLines.length > 0
							? nullableSum(heldLines.map((line) => line.targetEntryValueUsdc))
							: null,
					ourGrossBuyNotionalUsdc: heldLines.reduce(
						(sum, line) => sum + line.ourGrossBuyNotionalUsdc,
						0,
					),
					targetGrossBuyNotionalUsdc:
						heldLines.length > 0
							? nullableSum(
									heldLines.map((line) => line.targetGrossBuyNotionalUsdc),
								)
							: null,
					pnlUsd:
						heldLines.length > 0
							? nullableSum(heldLines.map((line) => line.pnlUsd ?? null))
							: null,
					edgeGapUsdc: null,
					edgeGapPct: null,
					hedgeCount: heldLines.reduce((sum, line) => sum + line.hedgeCount, 0),
					lines: heldLines,
				};

		const best = marketLines[0];
		const bestSlateLine =
			marketLines.find((line) => line.slateItem !== null) ?? null;
		const bestSlateItem = bestSlateLine?.slateItem ?? null;
		const anyTargeted = marketLines.some(
			(line) => line.isTargetedTopK === true,
		);
		const anyTargetable = marketLines.some(
			(line) => line.isTargetedTopK !== undefined,
		);

		merged.push({
			...base,
			lines: wholeGroup ? wholeGroup.lines : heldLines,
			fillsCount: statsAvailable
				? marketLines.reduce(
						(sum, line) => sum + (line.makerStats?.fillsCount ?? 0),
						0,
					)
				: null,
			openOrdersCount: statsAvailable
				? marketLines.reduce(
						(sum, line) => sum + (line.openOrdersCount ?? 0),
						0,
					)
				: null,
			marketLines,
			slate: {
				stage: best?.stage ?? "held",
				startsAt: bestSlateItem?.startsAt ?? null,
				sport: bestSlateItem?.sport ?? null,
				rank: bestSlateItem?.rank ?? null,
				score: bestSlateItem?.score ?? null,
				spreadCents: bestSlateItem?.spreadCents ?? null,
				liquidityUsd: bestSlateItem?.liquidityUsd ?? null,
				conditionId:
					bestSlateItem?.conditionId ?? best?.conditionId ?? eventKey,
				isTargetedTopK: anyTargetable ? anyTargeted : undefined,
			},
		});
	}

	const filtered = merged.filter((row) => rowMatchesFilter(row, filter));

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
