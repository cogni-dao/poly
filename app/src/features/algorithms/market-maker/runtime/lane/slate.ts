// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/lane/slate`
 * Purpose: Build a bounded, deterministically sorted Market Maker scanner slate
 *   snapshot (`quoting` -> `prepared` -> `eligible`, ascending by `startsAt`)
 *   and its content-addressed `slateDigest` for write-on-change persistence
 *   on `poly_algorithm_observations` (task.1791071102).
 * Scope: Pure snapshot assembly inside `runtime/lane/`. Zero I/O, zero clocks.
 * Invariants:
 *   - BOUNDED_SLATE: at most `MARKET_MAKER_SLATE_ITEM_LIMIT` (24) items per row.
 *   - DIGEST_EXCLUDES_TIMESTAMP: `computeMarketMakerSlateDigest` hashes
 *     `{ counts, items }` without `changedAt` so steady-state scans skip writes.
 *   - UNKNOWN_IS_UNAVAILABLE: missing start times map to `startsAt: null` and
 *     sort last within a stage instead of inventing `nowMs`.
 * Side-effects: none
 * @public
 */

import { createHash } from "node:crypto";
import type {
	PolyAlgorithmSlate,
	PolyAlgorithmSlateItem,
	PolyAlgorithmSlateStage,
} from "@cogni/poly-node-contracts";
import type { MarketMakerGameMarket } from "./facts-feed";

export const MARKET_MAKER_SLATE_ITEM_LIMIT = 24;

export interface MarketMakerSlateCounts {
	readonly candidates: number;
	readonly eligible: number;
	readonly prepared: number;
	readonly active: number;
}

export interface MarketMakerSlateRankMeta {
	readonly rank: number;
	readonly score: number;
	readonly spreadCents: number | null;
	readonly liquidityUsd: number | null;
	readonly sport: string;
	readonly marketType: string;
}

export interface MarketMakerSlateSnapshot extends PolyAlgorithmSlate {
	readonly digest: string;
}

const STAGE_ORDER: Readonly<Record<PolyAlgorithmSlateStage, number>> = {
	quoting: 0,
	prepared: 1,
	eligible: 2,
};

const UPPER_TOKENS = new Set([
	"nba",
	"nfl",
	"nhl",
	"mlb",
	"mls",
	"epl",
	"ucl",
	"ufc",
	"atp",
	"wta",
	"kbl",
	"lol",
	"cs2",
]);

function humanizeSlugToken(token: string): string {
	const lower = token.toLowerCase();
	if (
		UPPER_TOKENS.has(lower) ||
		(token.length <= 3 && /^[a-z]+$/i.test(token))
	) {
		return token.toUpperCase();
	}
	return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Format a compact human label from `marketSlug` / `eventSlug` and `marketType`
 * because `GammaMarketGame` and `MarketMakerGameMarket` carry no `question` field.
 */
export function formatMarketSlateTitle(
	marketSlug: string | null | undefined,
	eventSlug: string | null | undefined,
	marketType: string | null | undefined,
	conditionId?: string,
): string {
	const raw = (marketSlug?.trim() || eventSlug?.trim() || "").replace(
		/-\d{4}-\d{2}-\d{2}(?:-more-markets)?$/i,
		"",
	);
	const parts = raw
		.split("-")
		.map((part) => part.trim())
		.filter((part) => part.length > 0 && part !== "more" && part !== "markets");
	const human = parts.map(humanizeSlugToken).join(" ").slice(0, 64).trim();
	const fallback = conditionId ? `${conditionId.slice(0, 12)}…` : "Market";
	const base = human || raw.slice(0, 64) || fallback;
	const suffix =
		marketType && marketType !== "unknown" ? ` · ${marketType}` : "";
	return `${base}${suffix}`;
}

export function computeMarketMakerSlateDigest(input: {
	readonly counts: MarketMakerSlateCounts;
	readonly items: readonly PolyAlgorithmSlateItem[];
	readonly selectorVersion?: string;
	readonly restore?: NonNullable<PolyAlgorithmSlate["restore"]>;
}): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				counts: input.counts,
				items: input.items,
				// No version keeps the old digest bytes. A ranked_universe lane always
				// names one, so its slate digest changes once at deploy (the slate
				// digest only; policy_hash and the witness hash do not move).
				...(input.selectorVersion
					? { selectorVersion: input.selectorVersion }
					: {}),
				// Absent keeps the old digest bytes; a decision changes it once.
				...(input.restore?.length ? { restore: input.restore } : {}),
			}),
		)
		.digest("hex");
}

function marketSportLabel(
	market: MarketMakerGameMarket | undefined,
	rankedMeta: MarketMakerSlateRankMeta | undefined,
	fallbackSport?: string,
): string {
	if (rankedMeta?.sport) return rankedMeta.sport;
	const tag = market?.sportTag?.trim().toLowerCase();
	if (tag) return tag;
	const prefix = market?.eventSlug?.split("-")[0]?.trim().toLowerCase();
	return prefix || fallbackSport || "sports";
}

function marketSpreadCents(
	conditionId: string,
	market: MarketMakerGameMarket | undefined,
	rankedMeta: MarketMakerSlateRankMeta | undefined,
	activeBookSpreadsById?: ReadonlyMap<string, number>,
): number | null {
	const liveSpread = activeBookSpreadsById?.get(conditionId);
	if (liveSpread !== undefined && Number.isFinite(liveSpread)) {
		return Math.round(liveSpread * 10) / 10;
	}
	if (
		rankedMeta?.spreadCents !== undefined &&
		rankedMeta.spreadCents !== null &&
		Number.isFinite(rankedMeta.spreadCents)
	) {
		return rankedMeta.spreadCents;
	}
	if (
		market?.bestBid !== undefined &&
		market.bestBid !== null &&
		market.bestAsk !== undefined &&
		market.bestAsk !== null &&
		Number.isFinite(market.bestBid) &&
		Number.isFinite(market.bestAsk)
	) {
		return Math.round((market.bestAsk - market.bestBid) * 1000) / 10;
	}
	return null;
}

export function buildMarketMakerSlateSnapshot(input: {
	readonly nowMs: number;
	readonly candidatesCount: number;
	readonly rankedIds: readonly string[];
	readonly marketsById: ReadonlyMap<string, MarketMakerGameMarket>;
	readonly rankedMeta?: ReadonlyMap<string, MarketMakerSlateRankMeta>;
	readonly preparedIds: ReadonlySet<string>;
	readonly activeIds: ReadonlySet<string>;
	readonly activeStartMsById?: ReadonlyMap<string, number>;
	readonly activeBookSpreadsById?: ReadonlyMap<string, number>;
	/** The market-ranker version that ranked this slate (task.1791071176). */
	readonly selectorVersion?: string;
	/** bug.5288: what the boot restore did with each prior active game. */
	readonly restore?: NonNullable<PolyAlgorithmSlate["restore"]>;
}): MarketMakerSlateSnapshot {
	const candidateIds = new Set<string>([
		...input.activeIds,
		...input.preparedIds,
		...input.rankedIds,
	]);

	const unsorted: Array<{
		readonly item: PolyAlgorithmSlateItem;
		readonly startMs: number;
	}> = [];

	for (const conditionId of candidateIds) {
		const market = input.marketsById.get(conditionId);
		const meta = input.rankedMeta?.get(conditionId);
		const stage: PolyAlgorithmSlateStage = input.activeIds.has(conditionId)
			? "quoting"
			: input.preparedIds.has(conditionId)
				? "prepared"
				: "eligible";
		const rawStartMs = market?.state?.startedAt
			? Date.parse(market.state.startedAt)
			: Number.NaN;
		const fallbackStartMs = input.activeStartMsById?.get(conditionId);
		const resolvedStartMs = Number.isFinite(rawStartMs)
			? rawStartMs
			: fallbackStartMs !== undefined && Number.isFinite(fallbackStartMs)
				? fallbackStartMs
				: Number.NaN;
		const startsAt = Number.isFinite(resolvedStartMs)
			? new Date(resolvedStartMs).toISOString()
			: null;
		const sortStartMs = Number.isFinite(resolvedStartMs)
			? resolvedStartMs
			: Number.MAX_SAFE_INTEGER;
		const eventSlug = market?.eventSlug?.trim() || conditionId;
		const sport = marketSportLabel(market, meta);
		const marketType =
			meta?.marketType ?? market?.sportsMarketType?.trim() ?? "unknown";
		const liquidityUsd =
			meta?.liquidityUsd ??
			(market?.liquidityUsd !== undefined &&
			market.liquidityUsd !== null &&
			Number.isFinite(market.liquidityUsd)
				? market.liquidityUsd
				: null);

		unsorted.push({
			startMs: sortStartMs,
			item: {
				conditionId,
				eventSlug,
				title: formatMarketSlateTitle(
					market?.marketSlug,
					market?.eventSlug,
					marketType,
					conditionId,
				),
				sport,
				marketType,
				stage,
				startsAt,
				rank: meta?.rank ?? null,
				score:
					meta?.score !== undefined && Number.isFinite(meta.score)
						? Math.round(meta.score * 100) / 100
						: null,
				liquidityUsd,
				spreadCents: marketSpreadCents(
					conditionId,
					market,
					meta,
					input.activeBookSpreadsById,
				),
			},
		});
	}

	unsorted.sort((a, b) => {
		const stageDiff = STAGE_ORDER[a.item.stage] - STAGE_ORDER[b.item.stage];
		if (stageDiff !== 0) return stageDiff;
		if (a.startMs !== b.startMs) return a.startMs - b.startMs;
		const aRank = a.item.rank ?? Number.MAX_SAFE_INTEGER;
		const bRank = b.item.rank ?? Number.MAX_SAFE_INTEGER;
		if (aRank !== bRank) return aRank - bRank;
		return a.item.conditionId < b.item.conditionId
			? -1
			: a.item.conditionId > b.item.conditionId
				? 1
				: 0;
	});

	const counts: MarketMakerSlateCounts = {
		candidates: Math.max(0, input.candidatesCount),
		eligible: input.rankedIds.length,
		prepared: input.preparedIds.size,
		active: input.activeIds.size,
	};
	const items = unsorted
		.slice(0, MARKET_MAKER_SLATE_ITEM_LIMIT)
		.map((entry) => entry.item);

	const selectorVersion = input.selectorVersion
		? { selectorVersion: input.selectorVersion }
		: {};
	const restore = input.restore?.length ? { restore: input.restore } : {};
	return {
		changedAt: new Date(input.nowMs).toISOString(),
		counts,
		items,
		...selectorVersion,
		...restore,
		digest: computeMarketMakerSlateDigest({
			counts,
			items,
			...selectorVersion,
			...restore,
		}),
	};
}
