// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/server/volatility-scanner-service`
 * Purpose: Orchestrate bounded, zero-DB impending-volatility scans across
 *   Class 1 (live sports/esports via shared `SportsUniverseSource`) and
 *   Class 2 (short-horizon crypto via CDN-cached Gamma keyset reads).
 * Scope: Feature service behind injected ports. ZERO imports from
 *   `@/adapters`, `@/bootstrap`, or `@/features/algorithms` (injected by
 *   `app/src/bootstrap/volatility.ts`). Zero Postgres connections.
 * Invariants:
 *   - BOUNDED_RING_BUFFERS — tracks at most `maxRingBufferConditions` (150)
 *     conditions, evicting deterministically by `(trackPriority DESC, conditionId ASC)`
 *     while retaining active `climax_hold` conditions. Prunes points >11 min old.
 *   - SINGLE_FLIGHT_TTL — concurrent callers share one in-flight scan; fresh
 *     snapshots within `refreshTtlMs` (30s) return from memory (<1ms).
 *   - HONEST_FAILURE — partial upstream failure or truncation returns
 *     `status: "degraded"` with explicit `warnings[]`; total failure (both
 *     classes throw) returns `upstream_unavailable` (HTTP 503). Never fabricates 0.
 *   - VERSION_REFUSAL — unknown or prototype `?version=` fails closed with
 *     `unknown_selector_version` (HTTP 400).
 * Side-effects: IO through injected universe readers and structured logger.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071329
 * @public
 */

import type {
	PolyVolatilityMarket as PolyVolatilityMarketDto,
	PolyVolatilitySnapshotResponse,
} from "@cogni/poly-node-contracts";

export interface VolatilityScannerLogger {
	info(obj: Record<string, unknown>, msg?: string): void;
	warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface VolatilitySportsMarketRow {
	readonly conditionId: string;
	readonly marketTitle?: string | null;
	readonly marketSlug: string | null;
	readonly sportsMarketType: string | null;
	readonly acceptingOrders: boolean | null;
	readonly closed: boolean | null;
	readonly endDate: string | null;
	readonly eventSlug: string | null;
	readonly tokens: readonly { tokenId: string; outcome: string }[] | null;
	readonly state: {
		readonly period: string | null;
		readonly ended: boolean | null;
		readonly score: string | null;
		readonly startedAt: string | null;
		readonly sport?: string | null;
	} | null;
	readonly volumeUsd: number | null;
	readonly sportTag: string | null;
	readonly lifecyclePhase?: "pre_start" | "live" | "terminal";
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly liquidityUsd: number | null;
}

export interface VolatilityCryptoMarketRow {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly sportOrAsset: string;
	readonly marketType: string;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly closed: boolean | null;
	readonly endDateMs: number | null;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
}

export interface VolatilityPricePointPort {
	readonly tsMs: number;
	readonly mid: number;
}

export interface VolatilityCandidatePort {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly marketClass: "sports_esports" | "crypto_short";
	readonly sportOrAsset: string;
	readonly marketType: string;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly closed: boolean | null;
	readonly ended: boolean | null;
	readonly lifecyclePhase?: "pre_start" | "live" | "terminal" | null;
	readonly period: string | null;
	readonly score: string | null;
	readonly startedAtMs: number | null;
	readonly endDateMs: number | null;
	readonly series: readonly VolatilityPricePointPort[];
}

export interface VolatilityRankStatePort {
	readonly priorTopIds: readonly string[];
	readonly climaxHoldEnteredAtMs: Readonly<Record<string, number>>;
}

export interface VolatilityHeroStatePort {
	readonly heroConditionId: string | null;
	readonly challengerConditionId: string | null;
	readonly challengerSinceMs: number | null;
}

export interface VolatilityResolvedVersionPort {
	readonly id: string;
	readonly config: unknown;
}

export interface VolatilityRankResultPort {
	readonly version: string;
	readonly ranked: readonly {
		readonly conditionId: string;
		readonly rank: number;
		readonly eventSlug: string;
		readonly marketSlug: string | null;
		readonly question: string;
		readonly marketClass: "sports_esports" | "crypto_short";
		readonly sportOrAsset: string;
		readonly marketType: string;
		readonly outcomes: readonly [string, string];
		readonly tokenIds: readonly [string, string];
		readonly mid: number;
		readonly bestBid: number;
		readonly bestAsk: number;
		readonly volumeUsd: number;
		readonly liquidityUsd: number;
		readonly phase: "live" | "climax_hold";
		readonly climaxRemainingSec: number | null;
		readonly period: string | null;
		readonly score: string | null;
		readonly startedAtMs: number | null;
		readonly endDateMs: number | null;
		readonly metrics: PolyVolatilityMarketDto["metrics"];
	}[];
	readonly excludedCounts: Readonly<Record<string, number | undefined>>;
	readonly nextState: VolatilityRankStatePort;
}

export interface VolatilityHeroResolutionPort {
	readonly heroConditionId: string | null;
	readonly challenger: PolyVolatilitySnapshotResponse["challenger"];
	readonly nextState: VolatilityHeroStatePort;
}

export interface VolatilityScannerDeps {
	readonly readSportsUniverse: (window: {
		endDateMin: Date;
		endDateMax: Date;
	}) => Promise<{
		readonly markets: readonly VolatilitySportsMarketRow[];
		readonly truncatedByType: Readonly<Record<string, number>>;
	}>;
	readonly readCryptoUniverse: () => Promise<{
		readonly markets: readonly VolatilityCryptoMarketRow[];
		readonly truncated: boolean;
	}>;
	readonly resolveVersion: (
		version: string | undefined,
	) => VolatilityResolvedVersionPort | null;
	readonly defaultVersionId: string;
	readonly rankMarkets: (
		version: VolatilityResolvedVersionPort,
		request: {
			readonly markets: readonly VolatilityCandidatePort[];
			readonly nowMs: number;
			readonly prevState: VolatilityRankStatePort;
		},
	) => VolatilityRankResultPort;
	readonly resolveHero: (
		ranked: VolatilityRankResultPort["ranked"],
		prevState: VolatilityHeroStatePort,
		nowMs: number,
		version: VolatilityResolvedVersionPort,
	) => VolatilityHeroResolutionPort;
	readonly computeTrackPriority: (
		candidate: VolatilityCandidatePort,
		nowMs: number,
		version: VolatilityResolvedVersionPort,
	) => number;
	readonly logger: VolatilityScannerLogger;
	readonly scanEventName: string;
	readonly now?: () => number;
	readonly refreshTtlMs?: number;
	readonly maxRingBufferConditions?: number;
	readonly maxReturnedMarkets?: number;
	readonly ringBufferRetentionMs?: number;
}

export type VolatilitySnapshotOutcome =
	| { readonly ok: true; readonly snapshot: PolyVolatilitySnapshotResponse }
	| { readonly ok: false; readonly error: "unknown_selector_version" }
	| {
			readonly ok: false;
			readonly error: "upstream_unavailable";
			readonly warnings: readonly string[];
	  };

export interface VolatilityScannerService {
	getSnapshot(versionParam?: string): Promise<VolatilitySnapshotOutcome>;
	peekOrWarmSnapshot(
		timeoutMs?: number,
	): Promise<PolyVolatilitySnapshotResponse>;
}

const DEFAULT_REFRESH_TTL_MS = 30_000;
const DEFAULT_MAX_RING_BUFFER_CONDITIONS = 150;
const DEFAULT_MAX_RETURNED_MARKETS = 25;
const DEFAULT_RING_BUFFER_RETENTION_MS = 11 * 60_000;
const SPORTS_LOOKBACK_MS = 4 * 3_600_000;
const SPORTS_LOOKAHEAD_MS = 12 * 3_600_000;

function compareIds(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function buildPolymarketUrl(eventSlug: string): string {
	return `https://polymarket.com/event/${encodeURIComponent(eventSlug)}`;
}

function errorLabel(err: unknown): string {
	if (err instanceof Error) {
		const msg = err.message;
		if (/^gamma_crypto_http_\d{3}$/.test(msg)) return msg;
		if (err.name === "AbortError" || /timeout|timed out|abort/i.test(msg)) {
			return "timeout";
		}
	}
	return "upstream_error";
}

function mapSportsRow(
	row: VolatilitySportsMarketRow,
	series: readonly VolatilityPricePointPort[],
): VolatilityCandidatePort | null {
	if (row.closed === true || row.acceptingOrders === false) return null;
	if (row.tokens?.length !== 2) return null;
	const firstToken = row.tokens[0];
	const secondToken = row.tokens[1];
	if (!firstToken || !secondToken) return null;
	const eventSlug = row.eventSlug?.trim() ?? "";
	if (!eventSlug) return null;
	const startedAtMs = row.state?.startedAt
		? Date.parse(row.state.startedAt)
		: Number.NaN;
	const endDateMs = row.endDate ? Date.parse(row.endDate) : Number.NaN;
	const sportOrAsset =
		row.sportTag?.trim().toLowerCase() ||
		row.state?.sport?.trim().toLowerCase() ||
		eventSlug.split("-")[0]?.trim().toLowerCase() ||
		"sports";
	return {
		conditionId: row.conditionId,
		eventSlug,
		marketSlug: row.marketSlug,
		question: row.marketTitle?.trim() || eventSlug,
		marketClass: "sports_esports",
		sportOrAsset,
		marketType: row.sportsMarketType?.trim().toLowerCase() || "moneyline",
		outcomes: [firstToken.outcome, secondToken.outcome],
		tokenIds: [firstToken.tokenId, secondToken.tokenId],
		bestBid: row.bestBid,
		bestAsk: row.bestAsk,
		volumeUsd: row.volumeUsd,
		liquidityUsd: row.liquidityUsd,
		closed: row.closed,
		ended: row.state?.ended ?? null,
		lifecyclePhase: row.lifecyclePhase ?? null,
		period: row.state?.period ?? null,
		score: row.state?.score ?? null,
		startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
		endDateMs: Number.isFinite(endDateMs) ? endDateMs : null,
		series,
	};
}

function mapCryptoRow(
	row: VolatilityCryptoMarketRow,
	series: readonly VolatilityPricePointPort[],
): VolatilityCandidatePort {
	return {
		conditionId: row.conditionId,
		eventSlug: row.eventSlug,
		marketSlug: row.marketSlug,
		question: row.question,
		marketClass: "crypto_short",
		sportOrAsset: row.sportOrAsset,
		marketType: row.marketType,
		outcomes: row.outcomes,
		tokenIds: row.tokenIds,
		bestBid: row.bestBid,
		bestAsk: row.bestAsk,
		volumeUsd: row.volumeUsd,
		liquidityUsd: row.liquidityUsd,
		closed: row.closed,
		ended: null,
		lifecyclePhase: null,
		period: null,
		score: null,
		startedAtMs: null,
		endDateMs: row.endDateMs,
		series,
	};
}

export function createVolatilityScannerService(
	deps: VolatilityScannerDeps,
): VolatilityScannerService {
	const now = deps.now ?? Date.now;
	const refreshTtlMs = Math.max(0, deps.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS);
	const maxConditions = Math.max(
		1,
		deps.maxRingBufferConditions ?? DEFAULT_MAX_RING_BUFFER_CONDITIONS,
	);
	const maxReturnedMarkets = Math.max(
		1,
		deps.maxReturnedMarkets ?? DEFAULT_MAX_RETURNED_MARKETS,
	);
	const retentionMs = Math.max(
		60_000,
		deps.ringBufferRetentionMs ?? DEFAULT_RING_BUFFER_RETENTION_MS,
	);

	const ringBuffers = new Map<string, VolatilityPricePointPort[]>();
	let rankState: VolatilityRankStatePort = {
		priorTopIds: [],
		climaxHoldEnteredAtMs: {},
	};
	let heroState: VolatilityHeroStatePort = {
		heroConditionId: null,
		challengerConditionId: null,
		challengerSinceMs: null,
	};
	let cachedSnapshot: PolyVolatilitySnapshotResponse | null = null;
	let cachedAtMs = -1;
	let inFlight: Promise<VolatilitySnapshotOutcome> | null = null;

	function updateRingBuffers(
		candidates: readonly VolatilityCandidatePort[],
		nowMs: number,
		version: VolatilityResolvedVersionPort,
	): void {
		const cutoffMs = nowMs - retentionMs;
		const climaxKeys = new Set([
			...rankState.priorTopIds,
			...Object.keys(rankState.climaxHoldEnteredAtMs),
		]);

		// Deterministic retention: keep all active climax_hold conditions plus
		// top-N by (trackPriority DESC, conditionId ASC).
		const prioritized = candidates
			.map((candidate) => ({
				candidate,
				priority: deps.computeTrackPriority(candidate, nowMs, version),
			}))
			.filter(
				(entry) =>
					entry.priority >= 0 || climaxKeys.has(entry.candidate.conditionId),
			)
			.sort(
				(a, b) =>
					b.priority - a.priority ||
					compareIds(a.candidate.conditionId, b.candidate.conditionId),
			);

		const retainedIds = new Set<string>(climaxKeys);
		for (const entry of prioritized) {
			if (retainedIds.size >= maxConditions) break;
			retainedIds.add(entry.candidate.conditionId);
		}

		for (const existingKey of [...ringBuffers.keys()]) {
			if (!retainedIds.has(existingKey)) {
				ringBuffers.delete(existingKey);
			}
		}

		for (const { candidate } of prioritized) {
			if (!retainedIds.has(candidate.conditionId)) continue;
			if (
				candidate.bestBid === null ||
				candidate.bestAsk === null ||
				!Number.isFinite(candidate.bestBid) ||
				!Number.isFinite(candidate.bestAsk) ||
				candidate.bestAsk <= candidate.bestBid
			) {
				continue;
			}
			const mid = Math.min(
				1,
				Math.max(0, (candidate.bestBid + candidate.bestAsk) / 2),
			);
			const prev = ringBuffers.get(candidate.conditionId) ?? [];
			const pruned = prev.filter((point) => point.tsMs >= cutoffMs);
			const last = pruned[pruned.length - 1];
			if (!last || nowMs - last.tsMs >= 1_000) {
				pruned.push({ tsMs: nowMs, mid });
			}
			ringBuffers.set(candidate.conditionId, pruned);
		}
	}

	function buildWarmingSnapshot(
		versionId: string,
		nowMs: number,
	): PolyVolatilitySnapshotResponse {
		return {
			version: "poly.volatility.v1",
			selectorVersion: versionId,
			asOfMs: nowMs,
			status: "warming",
			staleAfterMs: refreshTtlMs * 2,
			heroConditionId: null,
			challenger: null,
			markets: [],
			universeCounts: {
				sportsEsports: null,
				cryptoShort: null,
				eligible: null,
			},
			warnings: ["initial_scan_in_progress"],
		};
	}

	async function runScan(
		defaultVersion: VolatilityResolvedVersionPort,
	): Promise<VolatilitySnapshotOutcome> {
		const startedMs = now();
		const window = {
			endDateMin: new Date(startedMs - SPORTS_LOOKBACK_MS),
			endDateMax: new Date(startedMs + SPORTS_LOOKAHEAD_MS),
		};

		const [sportsSettled, cryptoSettled] = await Promise.allSettled([
			deps.readSportsUniverse(window),
			deps.readCryptoUniverse(),
		]);

		const warnings: string[] = [];
		const candidates: VolatilityCandidatePort[] = [];
		let sportsCount: number | null = null;
		let cryptoCount: number | null = null;
		let failedClasses = 0;

		if (sportsSettled.status === "fulfilled") {
			sportsCount = sportsSettled.value.markets.length;
			if (Object.keys(sportsSettled.value.truncatedByType).length > 0) {
				warnings.push(
					`sports_universe_truncated:${Object.keys(sportsSettled.value.truncatedByType).sort().join(",")}`,
				);
			}
			for (const row of sportsSettled.value.markets) {
				const mapped = mapSportsRow(row, []);
				if (mapped) candidates.push(mapped);
			}
		} else {
			failedClasses += 1;
			warnings.push(
				`sports_universe_error:${errorLabel(sportsSettled.reason)}`,
			);
		}

		if (cryptoSettled.status === "fulfilled") {
			cryptoCount = cryptoSettled.value.markets.length;
			if (cryptoSettled.value.truncated) {
				warnings.push("crypto_universe_truncated");
			}
			for (const row of cryptoSettled.value.markets) {
				candidates.push(mapCryptoRow(row, []));
			}
		} else {
			failedClasses += 1;
			warnings.push(
				`crypto_universe_error:${errorLabel(cryptoSettled.reason)}`,
			);
		}

		if (failedClasses === 2) {
			deps.logger.warn(
				{
					event: deps.scanEventName,
					outcome: "error",
					duration_ms: now() - startedMs,
					warnings,
				},
				"volatility scan failed for all upstream classes",
			);
			return {
				ok: false,
				error: "upstream_unavailable",
				warnings,
			};
		}

		const scanNowMs = now();
		updateRingBuffers(candidates, scanNowMs, defaultVersion);
		const enriched = candidates.map((candidate) => ({
			...candidate,
			series: ringBuffers.get(candidate.conditionId) ?? [],
		}));

		const rankResult = deps.rankMarkets(defaultVersion, {
			markets: enriched,
			nowMs: scanNowMs,
			prevState: rankState,
		});
		rankState = rankResult.nextState;

		const heroResolution = deps.resolveHero(
			rankResult.ranked,
			heroState,
			scanNowMs,
			defaultVersion,
		);
		heroState = heroResolution.nextState;

		const markets: PolyVolatilityMarketDto[] = rankResult.ranked
			.slice(0, maxReturnedMarkets)
			.map((entry) => ({
				conditionId: entry.conditionId,
				rank: entry.rank,
				eventSlug: entry.eventSlug,
				marketSlug: entry.marketSlug,
				question: entry.question,
				polymarketUrl: buildPolymarketUrl(entry.eventSlug),
				marketClass: entry.marketClass,
				sportOrAsset: entry.sportOrAsset,
				marketType: entry.marketType,
				outcomes: [entry.outcomes[0], entry.outcomes[1]],
				tokenIds: [entry.tokenIds[0], entry.tokenIds[1]],
				mid: entry.mid,
				bestBid: entry.bestBid,
				bestAsk: entry.bestAsk,
				volumeUsd: entry.volumeUsd,
				liquidityUsd: entry.liquidityUsd,
				phase: entry.phase,
				climaxRemainingSec: entry.climaxRemainingSec,
				period: entry.period,
				score: entry.score,
				endDateIso:
					entry.endDateMs !== null
						? new Date(entry.endDateMs).toISOString()
						: null,
				startedAtIso:
					entry.startedAtMs !== null
						? new Date(entry.startedAtMs).toISOString()
						: null,
				metrics: entry.metrics,
				series: [...(ringBuffers.get(entry.conditionId) ?? [])],
			}));

		const status: PolyVolatilitySnapshotResponse["status"] =
			warnings.length > 0 ? "degraded" : "ok";
		const snapshot: PolyVolatilitySnapshotResponse = {
			version: "poly.volatility.v1",
			selectorVersion: rankResult.version,
			asOfMs: scanNowMs,
			status,
			staleAfterMs: refreshTtlMs * 2,
			heroConditionId: heroResolution.heroConditionId,
			challenger: heroResolution.challenger,
			markets,
			universeCounts: {
				sportsEsports: sportsCount,
				cryptoShort: cryptoCount,
				eligible: rankResult.ranked.length,
			},
			warnings,
		};

		cachedSnapshot = snapshot;
		cachedAtMs = scanNowMs;

		deps.logger.info(
			{
				event: deps.scanEventName,
				outcome: status,
				selector_version: rankResult.version,
				sports_count: sportsCount,
				crypto_count: cryptoCount,
				eligible_count: rankResult.ranked.length,
				returned_count: markets.length,
				ring_buffer_count: ringBuffers.size,
				hero_condition_id: heroResolution.heroConditionId,
				top_score: markets[0]?.metrics.score ?? null,
				duration_ms: now() - startedMs,
				warnings,
			},
			"volatility radar scan completed",
		);

		return { ok: true, snapshot };
	}

	async function getSnapshot(
		versionParam?: string,
	): Promise<VolatilitySnapshotOutcome> {
		const resolved = deps.resolveVersion(versionParam);
		if (!resolved) {
			return { ok: false, error: "unknown_selector_version" };
		}

		const nowMs = now();
		if (
			resolved.id === deps.defaultVersionId &&
			cachedSnapshot !== null &&
			nowMs - cachedAtMs <= refreshTtlMs
		) {
			return { ok: true, snapshot: cachedSnapshot };
		}

		if (inFlight !== null) {
			return inFlight;
		}

		const defaultVersion = deps.resolveVersion(deps.defaultVersionId);
		if (!defaultVersion) {
			return { ok: false, error: "unknown_selector_version" };
		}

		const flight = runScan(defaultVersion).finally(() => {
			if (inFlight === flight) inFlight = null;
		});
		inFlight = flight;
		return flight;
	}

	async function peekOrWarmSnapshot(
		timeoutMs = 1_500,
	): Promise<PolyVolatilitySnapshotResponse> {
		const nowMs = now();
		if (cachedSnapshot !== null && nowMs - cachedAtMs <= refreshTtlMs) {
			return cachedSnapshot;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const result = await Promise.race<VolatilitySnapshotOutcome | "timeout">([
				getSnapshot(),
				new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => resolve("timeout"), timeoutMs);
					timer.unref?.();
				}),
			]);
			if (result === "timeout") {
				return (
					cachedSnapshot ?? buildWarmingSnapshot(deps.defaultVersionId, now())
				);
			}
			if (result.ok) {
				return result.snapshot;
			}
			return (
				cachedSnapshot ?? buildWarmingSnapshot(deps.defaultVersionId, now())
			);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	return { getSnapshot, peekOrWarmSnapshot };
}
