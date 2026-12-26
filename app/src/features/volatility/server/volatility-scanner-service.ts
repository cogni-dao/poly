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
	PolyVolatilityAdmissionThresholds,
	PolyVolatilityMarket as PolyVolatilityMarketDto,
	PolyVolatilitySnapshotResponse,
	PredictionVenueQuoteEnvelope,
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
	readonly elapsed?: string | null;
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
	readonly clock?: string | null;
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
		readonly clock?: string | null;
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
	readonly resolveVenueEnvelopes?: (
		markets: readonly PolyVolatilityMarketDto[],
		nowMs: number,
	) => Promise<ReadonlyMap<string, readonly PredictionVenueQuoteEnvelope[]>>;
	readonly readCachedSnapshot?: (
		versionId: string,
	) => Promise<PolyVolatilitySnapshotResponse | null>;
	readonly writeCachedSnapshot?: (
		versionId: string,
		snapshot: PolyVolatilitySnapshotResponse,
	) => Promise<void>;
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

function buildPolymarketUrl(
	eventSlug: string,
	marketSlug?: string | null,
): string {
	const trimmedMarket = marketSlug?.trim() ?? "";
	if (trimmedMarket.length > 0) {
		return `https://polymarket.com/event/${encodeURIComponent(eventSlug)}/${encodeURIComponent(trimmedMarket)}`;
	}
	return `https://polymarket.com/event/${encodeURIComponent(eventSlug)}`;
}

function isNonNegativeFinite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function extractAdmissionThresholds(
	config: unknown,
): PolyVolatilityAdmissionThresholds | undefined {
	if (typeof config !== "object" || config === null) return undefined;
	const c = config as Record<string, unknown>;
	const minLiq = c.minLiquidityByClass as Record<string, unknown> | undefined;
	const minVol = c.minVolumeByClass as Record<string, unknown> | undefined;
	if (
		typeof minLiq !== "object" ||
		minLiq === null ||
		typeof minVol !== "object" ||
		minVol === null
	) {
		return undefined;
	}
	const liqSports = minLiq.sports_esports;
	const liqCrypto = minLiq.crypto_short;
	const volSports = minVol.sports_esports;
	const volCrypto = minVol.crypto_short;
	const maxSpreadCents = c.maxSpreadCents;
	const minMid = c.minMid;
	const maxMid = c.maxMid;
	const climaxHoldMs = c.climaxHoldMs;
	const dedupeMode = c.dedupeMode;
	if (
		!isNonNegativeFinite(liqSports) ||
		!isNonNegativeFinite(liqCrypto) ||
		!isNonNegativeFinite(volSports) ||
		!isNonNegativeFinite(volCrypto) ||
		!isNonNegativeFinite(maxSpreadCents) ||
		maxSpreadCents <= 0 ||
		!isNonNegativeFinite(minMid) ||
		minMid > 1 ||
		!isNonNegativeFinite(maxMid) ||
		maxMid > 1 ||
		minMid > maxMid ||
		!isNonNegativeFinite(climaxHoldMs) ||
		(dedupeMode !== "event" && dedupeMode !== "event_and_type")
	) {
		return undefined;
	}
	return {
		minLiquidityByClass: {
			sports_esports: liqSports,
			crypto_short: liqCrypto,
		},
		minVolumeByClass: {
			sports_esports: volSports,
			crypto_short: volCrypto,
		},
		maxSpreadCents,
		minMid,
		maxMid,
		climaxHoldSec: Math.round((climaxHoldMs / 1_000) * 10) / 10,
		dedupeMode,
	};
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
		clock:
			typeof row.elapsed === "string" && row.elapsed.trim().length > 0
				? row.elapsed.trim()
				: null,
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
		clock: null,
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

	interface UpstreamScanData {
		readonly candidates: readonly VolatilityCandidatePort[];
		readonly sportsCount: number | null;
		readonly cryptoCount: number | null;
		readonly warnings: readonly string[];
		readonly fetchedAtMs: number;
	}

	type UpstreamOutcome =
		| { readonly ok: true; readonly data: UpstreamScanData }
		| {
				readonly ok: false;
				readonly error: "upstream_unavailable";
				readonly warnings: readonly string[];
		  };

	interface VersionState {
		readonly ringBuffers: Map<string, VolatilityPricePointPort[]>;
		rankState: VolatilityRankStatePort;
		heroState: VolatilityHeroStatePort;
		cachedSnapshot: PolyVolatilitySnapshotResponse | null;
		cachedAtMs: number;
		inFlight: Promise<VolatilitySnapshotOutcome> | null;
	}

	let upstreamCache: UpstreamScanData | null = null;
	let upstreamInFlight: Promise<UpstreamOutcome> | null = null;
	const versionStates = new Map<string, VersionState>();

	function getVersionState(versionId: string): VersionState {
		let state = versionStates.get(versionId);
		if (!state) {
			state = {
				ringBuffers: new Map<string, VolatilityPricePointPort[]>(),
				rankState: {
					priorTopIds: [],
					climaxHoldEnteredAtMs: {},
				},
				heroState: {
					heroConditionId: null,
					challengerConditionId: null,
					challengerSinceMs: null,
				},
				cachedSnapshot: null,
				cachedAtMs: Number.NEGATIVE_INFINITY,
				inFlight: null,
			};
			versionStates.set(versionId, state);
		}
		return state;
	}

	function updateRingBuffers(
		state: VersionState,
		candidates: readonly VolatilityCandidatePort[],
		nowMs: number,
		version: VolatilityResolvedVersionPort,
	): void {
		const cutoffMs = nowMs - retentionMs;
		const climaxKeys = new Set([
			...state.rankState.priorTopIds,
			...Object.keys(state.rankState.climaxHoldEnteredAtMs),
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

		for (const existingKey of [...state.ringBuffers.keys()]) {
			if (!retainedIds.has(existingKey)) {
				state.ringBuffers.delete(existingKey);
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
			const prev = state.ringBuffers.get(candidate.conditionId) ?? [];
			const pruned = prev.filter((point) => point.tsMs >= cutoffMs);
			const last = pruned[pruned.length - 1];
			if (!last || nowMs - last.tsMs >= 1_000) {
				pruned.push({ tsMs: nowMs, mid });
			}
			state.ringBuffers.set(candidate.conditionId, pruned);
		}
	}

	function buildWarmingSnapshot(
		versionId: string,
		nowMs: number,
		admissionThresholds?: PolyVolatilityAdmissionThresholds,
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
			...(admissionThresholds ? { admissionThresholds } : {}),
			warnings: ["initial_scan_in_progress"],
		};
	}

	async function fetchUpstream(): Promise<UpstreamOutcome> {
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

		const data: UpstreamScanData = {
			candidates,
			sportsCount,
			cryptoCount,
			warnings,
			fetchedAtMs: now(),
		};
		upstreamCache = data;
		return { ok: true, data };
	}

	async function getOrFetchUpstream(): Promise<{
		readonly outcome: UpstreamOutcome;
		readonly cacheHit: boolean;
	}> {
		const nowMs = now();
		if (
			upstreamCache !== null &&
			nowMs - upstreamCache.fetchedAtMs <= refreshTtlMs
		) {
			return { outcome: { ok: true, data: upstreamCache }, cacheHit: true };
		}
		if (upstreamInFlight !== null) {
			return { outcome: await upstreamInFlight, cacheHit: true };
		}
		const flight = fetchUpstream().finally(() => {
			if (upstreamInFlight === flight) upstreamInFlight = null;
		});
		upstreamInFlight = flight;
		return { outcome: await flight, cacheHit: false };
	}

	async function runScanForVersion(
		version: VolatilityResolvedVersionPort,
		state: VersionState,
	): Promise<VolatilitySnapshotOutcome> {
		const startedMs = now();
		const { outcome, cacheHit } = await getOrFetchUpstream();
		if (!outcome.ok) {
			return outcome;
		}
		const { candidates, sportsCount, cryptoCount, warnings } = outcome.data;
		const scanNowMs = now();
		updateRingBuffers(state, candidates, scanNowMs, version);
		const enriched = candidates.map((candidate) => ({
			...candidate,
			series: state.ringBuffers.get(candidate.conditionId) ?? [],
		}));

		const rankResult = deps.rankMarkets(version, {
			markets: enriched,
			nowMs: scanNowMs,
			prevState: state.rankState,
		});
		state.rankState = rankResult.nextState;

		const heroResolution = deps.resolveHero(
			rankResult.ranked,
			state.heroState,
			scanNowMs,
			version,
		);
		state.heroState = heroResolution.nextState;

		const markets: PolyVolatilityMarketDto[] = rankResult.ranked
			.slice(0, maxReturnedMarkets)
			.map((entry) => ({
				conditionId: entry.conditionId,
				rank: entry.rank,
				eventSlug: entry.eventSlug,
				marketSlug: entry.marketSlug,
				question: entry.question,
				polymarketUrl: buildPolymarketUrl(entry.eventSlug, entry.marketSlug),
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
				clock: entry.clock ?? null,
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
				series: [...(state.ringBuffers.get(entry.conditionId) ?? [])],
			}));

		if (deps.resolveVenueEnvelopes && markets.length > 0) {
			try {
				const envelopeMap = await deps.resolveVenueEnvelopes(
					markets,
					scanNowMs,
				);
				for (const market of markets) {
					const envs = envelopeMap.get(market.conditionId);
					if (envs && envs.length > 0) {
						market.venues = [...envs];
					}
				}
			} catch {
				deps.logger.warn(
					{ event: deps.scanEventName, outcome: "venue_envelopes_degraded" },
					"venue envelope resolution failed; returning core polymarket snapshot",
				);
			}
		}

		const admissionThresholds = extractAdmissionThresholds(version.config);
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
			...(admissionThresholds ? { admissionThresholds } : {}),
			warnings: [...warnings],
		};

		state.cachedSnapshot = snapshot;
		state.cachedAtMs = scanNowMs;
		if (snapshot.markets.length > 0 && deps.writeCachedSnapshot) {
			void deps
				.writeCachedSnapshot(rankResult.version, snapshot)
				.catch(() => {});
		}

		deps.logger.info(
			{
				event: deps.scanEventName,
				outcome: status,
				selector_version: rankResult.version,
				upstream_cache_hit: cacheHit,
				sports_count: sportsCount,
				crypto_count: cryptoCount,
				eligible_count: rankResult.ranked.length,
				returned_count: markets.length,
				ring_buffer_count: state.ringBuffers.size,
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
		const requestedId = versionParam ?? deps.defaultVersionId;
		const resolved = deps.resolveVersion(requestedId);
		if (!resolved) {
			return { ok: false, error: "unknown_selector_version" };
		}

		const state = getVersionState(resolved.id);
		const nowMs = now();
		if (
			state.cachedSnapshot !== null &&
			nowMs - state.cachedAtMs <= refreshTtlMs
		) {
			return { ok: true, snapshot: state.cachedSnapshot };
		}

		if (state.inFlight !== null) {
			return state.inFlight;
		}

		const flight = runScanForVersion(resolved, state).finally(() => {
			if (state.inFlight === flight) state.inFlight = null;
		});
		state.inFlight = flight;
		return flight;
	}

	async function peekOrWarmSnapshot(
		timeoutMs = 2_500,
	): Promise<PolyVolatilitySnapshotResponse> {
		const effectiveTimeoutMs = Math.max(0, timeoutMs);
		const defaultState = getVersionState(deps.defaultVersionId);
		const nowMs = now();
		if (
			defaultState.cachedSnapshot !== null &&
			nowMs - defaultState.cachedAtMs <= refreshTtlMs
		) {
			return defaultState.cachedSnapshot;
		}
		const defaultThresholds = extractAdmissionThresholds(
			deps.resolveVersion(deps.defaultVersionId)?.config,
		);
		const liveFlight = getSnapshot();
		void liveFlight.catch(() => {});

		let cancelCacheLookup: (() => void) | undefined;
		const cacheLookup =
			defaultState.cachedSnapshot === null && deps.readCachedSnapshot
				? Promise.race<PolyVolatilitySnapshotResponse | null>([
						deps.readCachedSnapshot(deps.defaultVersionId).catch(() => null),
						new Promise<null>((resolve) => {
							const cacheTimer = setTimeout(
								() => resolve(null),
								Math.min(400, effectiveTimeoutMs),
							);
							cacheTimer.unref?.();
							cancelCacheLookup = () => {
								clearTimeout(cacheTimer);
								resolve(null);
							};
						}),
					]).finally(() => {
						cancelCacheLookup?.();
					})
				: null;

		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const result = await Promise.race<VolatilitySnapshotOutcome | "timeout">([
				liveFlight,
				new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => resolve("timeout"), effectiveTimeoutMs);
					timer.unref?.();
				}),
			]);
			if (result !== "timeout" && result.ok) {
				return result.snapshot;
			}
			const cachedFromStore = cacheLookup ? await cacheLookup : null;
			let redisCachedSnapshot: PolyVolatilitySnapshotResponse | null = null;
			if (
				cachedFromStore !== null &&
				cachedFromStore.status !== "warming" &&
				cachedFromStore.markets.length > 0
			) {
				redisCachedSnapshot = cachedFromStore;
				if (defaultState.cachedSnapshot === null) {
					defaultState.cachedSnapshot = cachedFromStore;
					defaultState.cachedAtMs = Number.NEGATIVE_INFINITY;
				}
			}
			return (
				defaultState.cachedSnapshot ??
				redisCachedSnapshot ??
				buildWarmingSnapshot(deps.defaultVersionId, now(), defaultThresholds)
			);
		} finally {
			if (timer) clearTimeout(timer);
			cancelCacheLookup?.();
		}
	}

	return { getSnapshot, peekOrWarmSnapshot };
}
