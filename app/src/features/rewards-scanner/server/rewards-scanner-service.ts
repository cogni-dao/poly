// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/rewards-scanner/server/rewards-scanner-service`
 * Purpose: Orchestrate bounded, zero-DB continuous scans of non-sports
 *   Polymarket Liquidity Rewards pools (daily airport-METAR weather primary
 *   supply + calm non-sports pools) behind injected ports.
 * Scope: Feature service only. ZERO imports from `@/adapters`, `@/bootstrap`,
 *   or `@/features/algorithms` (all injected from `bootstrap/rewards-scanner.ts`).
 *   Zero Postgres connections.
 * Invariants:
 *   - SINGLE_FLIGHT_TTL — concurrent callers share one in-flight scan; fresh
 *     universe reads within `refreshTtlMs` (60s) reuse memory (<1ms), while
 *     re-ranking cleanly per `(version, scoringSlotCapUsd, limit)`.
 *   - HONEST_FAILURE — partial upstream failures emit `status: "degraded"` with
 *     explicit `warnings[]`; total failure returns `upstream_unavailable` (503).
 *   - VERSION_REFUSAL — unknown or prototype `?version=` fails closed with
 *     `unknown_selector_version` (HTTP 400).
 * Side-effects: IO through injected universe reader and structured logger.
 * Links: https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap,
 *   https://poly.cognidao.org/knowledge/polymarket-liquidity-rewards-mm,
 *   work/items/task.1791071197
 * @public
 */

import type {
	PolyRewardsCandidateCategory,
	PolyRewardsCandidatesResponse,
	PolyRewardsExclusionReason,
	PolyRewardsMarketProfile,
} from "@cogni/poly-node-contracts";

export interface RewardsScannerLogger {
	info(obj: Record<string, unknown>, msg?: string): void;
	warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface RewardsBookLevelPort {
	readonly price: number;
	readonly size: number;
}

export interface RewardsPricePointPort {
	readonly tsMs: number;
	readonly price: number;
}

export interface RewardsCandidatePort {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly category: PolyRewardsCandidateCategory;
	readonly isSports: boolean;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly dailyRateUsd: number | null;
	readonly maxSpreadCents: number | null;
	readonly minSizeShares: number | null;
	readonly feesEnabled: boolean | null;
	readonly closed: boolean | null;
	readonly endDateMs: number | null;
	readonly resolutionSource?: string | null;
	readonly groupItemTitle?: string | null;
	readonly negRisk?: boolean | null | undefined;
	readonly umaResolutionStatus?: string | null | undefined;
	readonly umaResolutionStatuses?: string | readonly string[] | null | undefined;
	readonly eventProbSum?: number | null | undefined;
	readonly volume24hUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly bids: readonly RewardsBookLevelPort[];
	readonly asks: readonly RewardsBookLevelPort[];
	readonly priceHistory: readonly RewardsPricePointPort[];
}

export interface RewardsUniverseReadResult {
	readonly candidates: readonly RewardsCandidatePort[];
	readonly scannedCount: number;
	readonly scoredWithBookCount: number;
	readonly warnings: readonly string[];
}

export interface RewardsRankedMarketPort {
	readonly conditionId: string;
	readonly rank: number;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly category: PolyRewardsCandidateCategory;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly mid: number;
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly feesEnabled: boolean | null;
	readonly endDateMs: number | null;
	readonly resolutionSource?: string | null;
	readonly groupItemTitle?: string | null;
	readonly negRisk?: boolean | null | undefined;
	readonly umaResolutionStatus?: string | null | undefined;
	readonly umaResolutionStatuses?: string | readonly string[] | null | undefined;
	readonly eventProbSum?: number | null | undefined;
	readonly volume24hUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly metrics: {
		readonly dailyRateUsd: number;
		readonly maxSpreadCents: number;
		readonly minSizeShares: number;
		readonly poolScoreProxy: number;
		readonly quoteOffsetCents: number;
		readonly modeledSharesPerSide: number;
		readonly grossDailyRewardUsd: number;
		readonly max1mJumpCents: number | null;
		readonly jumps3cPerDay: number | null;
		readonly jumpAdverseCostUsd: number | null;
		readonly netExpectedDailyUsd: number;
		readonly spreadCents: number;
		readonly hoursToExpiry: number | null;
		readonly turnoverAdverseCostUsd?: number | undefined;
		readonly evSlotNetDailyUsd?: number | undefined;
		readonly breakEvenCapturePct?: number | null | undefined;
		readonly eventProbSum?: number | null | undefined;
	};
	readonly marketProfile?: PolyRewardsMarketProfile | undefined;
}

export interface RewardsResolvedVersionPort {
	readonly id: string;
	readonly config: unknown;
}

export interface RewardsRankResultPort {
	readonly version: string;
	readonly scoringSlotCapUsd: number;
	readonly ranked: readonly RewardsRankedMarketPort[];
	readonly excludedByReason: Readonly<
		Record<
			Exclude<
				PolyRewardsExclusionReason,
				| "book_imbalanced"
				| "turnover_ev_negative"
				| "event_incoherent"
				| "ethics_or_dispute_blocked"
			>,
			number
		> & {
			readonly book_imbalanced?: number | undefined;
			readonly turnover_ev_negative?: number | undefined;
			readonly event_incoherent?: number | undefined;
			readonly ethics_or_dispute_blocked?: number | undefined;
		}
	>;
}

export interface RewardsScannerDeps {
	readonly readUniverse: () => Promise<RewardsUniverseReadResult>;
	readonly resolveVersion: (
		version?: string,
	) => RewardsResolvedVersionPort | null;
	readonly defaultVersionId: string;
	readonly rankMarkets: (
		version: RewardsResolvedVersionPort,
		request: {
			readonly markets: readonly RewardsCandidatePort[];
			readonly nowMs: number;
			readonly scoringSlotCapUsd: number;
		},
	) => RewardsRankResultPort;
	readonly logger: RewardsScannerLogger;
	readonly scanEventName: string;
	readonly now?: () => number;
	readonly refreshTtlMs?: number;
	readonly defaultSlotCapUsd?: number;
	readonly defaultLimit?: number;
	readonly maxLimit?: number;
}

export type RewardsCandidatesOutcome =
	| { readonly ok: true; readonly snapshot: PolyRewardsCandidatesResponse }
	| { readonly ok: false; readonly error: "unknown_selector_version" }
	| {
			readonly ok: false;
			readonly error: "upstream_unavailable";
			readonly warnings: readonly string[];
	  };

export interface RewardsCandidatesQuery {
	readonly version?: string | undefined;
	readonly slotCapUsd?: number | undefined;
	readonly limit?: number | undefined;
}

export interface RewardsScannerService {
	getCandidates(
		query?: RewardsCandidatesQuery,
	): Promise<RewardsCandidatesOutcome>;
}

const DEFAULT_REFRESH_TTL_MS = 60_000;
const DEFAULT_SLOT_CAP_USD = 50;
const MIN_SLOT_CAP_USD = 0.01;
const MAX_SLOT_CAP_USD = 1_000_000;
const DEFAULT_LIMIT = 20;
const DEFAULT_MAX_LIMIT = 50;

function buildPolymarketUrl(
	eventSlug: string,
	marketSlug: string | null,
): string {
	const ev = eventSlug.trim();
	const trimmed = marketSlug?.trim() ?? "";
	if (trimmed.length > 0 && trimmed !== ev) {
		return `https://polymarket.com/event/${encodeURIComponent(ev)}/${encodeURIComponent(trimmed)}`;
	}
	return `https://polymarket.com/event/${encodeURIComponent(ev)}`;
}

interface CachedUniverse {
	readonly asOfMs: number;
	readonly result: RewardsUniverseReadResult;
}

export function createRewardsScannerService(
	deps: RewardsScannerDeps,
): RewardsScannerService {
	const now = deps.now ?? Date.now;
	const refreshTtlMs = Math.max(0, deps.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS);
	const defaultSlotCapUsd = deps.defaultSlotCapUsd ?? DEFAULT_SLOT_CAP_USD;
	const defaultLimit = deps.defaultLimit ?? DEFAULT_LIMIT;
	const maxLimit = deps.maxLimit ?? DEFAULT_MAX_LIMIT;

	let cached: CachedUniverse | null = null;
	let inFlight: Promise<CachedUniverse> | null = null;

	async function loadUniverse(): Promise<CachedUniverse> {
		const ts = now();
		if (cached && ts - cached.asOfMs < refreshTtlMs) {
			return cached;
		}
		if (inFlight) return inFlight;

		const startedAt = ts;
		inFlight = (async () => {
			try {
				const result = await deps.readUniverse();
				const entry: CachedUniverse = { asOfMs: now(), result };
				cached = entry;
				deps.logger.info(
					{
						event: deps.scanEventName,
						scanned: result.scannedCount,
						scored_with_book: result.scoredWithBookCount,
						candidates: result.candidates.length,
						warning_count: result.warnings.length,
						durationMs: Math.max(0, entry.asOfMs - startedAt),
					},
					"rewards universe scan complete",
				);
				return entry;
			} catch (err) {
				deps.logger.warn(
					{
						event: deps.scanEventName,
						err: err instanceof Error ? err.message : String(err),
					},
					"rewards universe scan failed",
				);
				throw err;
			} finally {
				inFlight = null;
			}
		})();

		return inFlight;
	}

	return {
		async getCandidates(
			query: RewardsCandidatesQuery = {},
		): Promise<RewardsCandidatesOutcome> {
			const resolved = deps.resolveVersion(
				query.version ?? deps.defaultVersionId,
			);
			if (!resolved) {
				return { ok: false, error: "unknown_selector_version" };
			}

			const slotCapUsd =
				query.slotCapUsd !== undefined &&
				Number.isFinite(query.slotCapUsd) &&
				query.slotCapUsd >= MIN_SLOT_CAP_USD &&
				query.slotCapUsd <= MAX_SLOT_CAP_USD
					? query.slotCapUsd
					: defaultSlotCapUsd;
			const limit = Math.min(
				maxLimit,
				Math.max(
					1,
					query.limit !== undefined && Number.isFinite(query.limit)
						? Math.floor(query.limit)
						: defaultLimit,
				),
			);

			let entry: CachedUniverse;
			try {
				entry = await loadUniverse();
			} catch {
				return {
					ok: false,
					error: "upstream_unavailable",
					warnings: ["rewards_universe_fetch_failed"],
				};
			}

			const rankedResult = deps.rankMarkets(resolved, {
				markets: entry.result.candidates,
				nowMs: entry.asOfMs,
				scoringSlotCapUsd: slotCapUsd,
			});

			const metaByConditionId = new Map(
				entry.result.candidates.map((c) => [
					c.conditionId,
					{
						resolutionSource: c.resolutionSource ?? null,
						groupItemTitle: c.groupItemTitle ?? null,
					},
				]),
			);
			const slice = rankedResult.ranked.slice(0, limit);
			const candidates = slice.map((m) => {
				const meta = metaByConditionId.get(m.conditionId);
				return {
					conditionId: m.conditionId,
					rank: m.rank,
					eventSlug: m.eventSlug,
					marketSlug: m.marketSlug,
					question: m.question,
					category: m.category,
					polymarketUrl: buildPolymarketUrl(m.eventSlug, m.marketSlug),
					outcomes: [m.outcomes[0], m.outcomes[1]] as [string, string],
					tokenIds: [m.tokenIds[0], m.tokenIds[1]] as [string, string],
					mid: m.mid,
					bestBid: m.bestBid,
					bestAsk: m.bestAsk,
					feesEnabled: m.feesEnabled,
					endDateIso:
						m.endDateMs !== null ? new Date(m.endDateMs).toISOString() : null,
					resolutionSource: meta?.resolutionSource ?? null,
					groupItemTitle: meta?.groupItemTitle ?? null,
					volume24hUsd: m.volume24hUsd,
					liquidityUsd: m.liquidityUsd,
					metrics: m.metrics,
					...(m.marketProfile !== undefined
						? { marketProfile: m.marketProfile }
						: {}),
				};
			});

			const status = entry.result.warnings.length > 0 ? "degraded" : "ok";

			return {
				ok: true,
				snapshot: {
					version: "poly.rewards-candidates.v1",
					selectorVersion: rankedResult.version,
					asOfMs: entry.asOfMs,
					status,
					staleAfterMs: Math.max(refreshTtlMs * 2, 120_000),
					scoringSlotCapUsd: rankedResult.scoringSlotCapUsd,
					universeCounts: {
						scanned: entry.result.scannedCount,
						scoredWithBook: entry.result.scoredWithBookCount,
						eligible: rankedResult.ranked.length,
						returned: candidates.length,
						excludedByReason: rankedResult.excludedByReason,
					},
					candidates,
					warnings: [...entry.result.warnings],
				},
			};
		},
	};
}
