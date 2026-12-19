// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/sports-universe-source`
 * Purpose: One shared Gamma sports-universe read per freshness window for every
 *   reader in the process (task.1791071173). A Gamma read is about 70 keyset
 *   pages (6,368 rows, 10.5 s, bug.5213); before this, every maker lane reread
 *   it every 60 s, so preview's ~26 lanes spent ~1,800 Gamma requests a minute.
 * Scope: An in-memory snapshot over `GammaLiveGameClient.readSportsUniverseBands`.
 *   No env, no DB. Build ONE per process (`processSingleton`).
 * Invariants:
 *   - SHARE_NEVER_CAP — the covering read pages every list to its end (or the
 *     adapter's existing safety bound); nothing here limits pages or rows.
 *   - FRESH_OR_READ — a snapshot is served only while
 *     `now - readStartedAtMs <= ttlMs`; an expired one is never served, even
 *     when Gamma fails.
 *   - OWN_WINDOW_SLICE — each caller gets exactly the rows its own window's
 *     bands list (`sliceSportsUniverse`), never rows outside its lookahead.
 *   - COVERING_READ — a miss reads the widest lookback and lookahead requested
 *     in the last `demandWindowMs`, padded by the ttl, so every caller in the
 *     next ttl is covered by that one read.
 *   - SINGLE_FLIGHT — a miss joins the in-flight read when it covers the
 *     caller; a failed read rejects its joiners and caches nothing.
 *   - TRUNCATION_REACHES_EVERY_CALLER — a list truncated in the covering read
 *     is reported truncated in every slice.
 * Side-effects: IO through the client; one `poly.market_universe.read` log line
 *   per Gamma read.
 * Links: task.1791071173, bug.5213,
 *   https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-8cb8f7fb
 * @public
 */

import { EVENT_NAMES } from "@/shared/observability/events";

import {
	type GammaEndDateWindow,
	type GammaLiveGameClient,
	type GammaSportsUniverse,
	type GammaSportsUniverseRead,
	type SportsUniverseBands,
	sliceSportsUniverse,
	sportsUniverseBands,
	sportsUniverseBandsCover,
} from "./gamma-live-game";

/** Default freshness window: at most two Gamma universe reads a minute per process. */
export const SPORTS_UNIVERSE_TTL_MS = 30_000;
/** How long a caller's lookback and lookahead keep widening the covering read. */
export const SPORTS_UNIVERSE_DEMAND_WINDOW_MS = 10 * 60_000;

/** The window a caller asks for: Gamma `end_date_min` / `end_date_max`. */
export type SportsUniverseWindow = GammaEndDateWindow;

/** One caller's view of the shared universe. Stable contract (story.5052 consumes it). */
export interface SportsUniverseSnapshot extends GammaSportsUniverse {
	/** When the Gamma read that supplied these rows began (epoch ms); rows are no older. */
	readonly readStartedAtMs: number;
}

/** Every reader of the Gamma sports universe in the process reads through this. */
export interface SportsUniverseSource {
	read(window: SportsUniverseWindow): Promise<SportsUniverseSnapshot>;
}

export interface SportsUniverseSourceLogger {
	info(obj: Record<string, unknown>, msg?: string): void;
	warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface SportsUniverseSourceDeps {
	readonly client: Pick<GammaLiveGameClient, "readSportsUniverseBands">;
	readonly logger: SportsUniverseSourceLogger;
	readonly now?: () => number;
	readonly ttlMs?: number;
	readonly demandWindowMs?: number;
}

interface Demand {
	readonly atMs: number;
	readonly lookbackMs: number;
	readonly lookaheadMs: number;
}

interface Settled {
	readonly read: GammaSportsUniverseRead;
	readonly startedAtMs: number;
}

interface InFlight {
	readonly bands: SportsUniverseBands;
	readonly startedAtMs: number;
	readonly promise: Promise<Settled>;
	joined: number;
}

export function createSportsUniverseSource(
	deps: SportsUniverseSourceDeps,
): SportsUniverseSource {
	const now = deps.now ?? Date.now;
	const ttlMs = Math.max(0, deps.ttlMs ?? SPORTS_UNIVERSE_TTL_MS);
	const demandWindowMs = deps.demandWindowMs ?? SPORTS_UNIVERSE_DEMAND_WINDOW_MS;
	let snapshot: Settled | null = null;
	let inFlight: InFlight | null = null;
	let servedSinceRead = 0;
	const demands: Demand[] = [];

	function view(settled: Settled, bands: SportsUniverseBands): SportsUniverseSnapshot {
		return {
			...sliceSportsUniverse(settled.read, bands),
			readStartedAtMs: settled.startedAtMs,
		};
	}

	function coveringBands(nowMs: number): {
		bands: SportsUniverseBands;
		lookbackMs: number;
		lookaheadMs: number;
	} {
		while (demands.length > 0 && nowMs - (demands[0]?.atMs ?? nowMs) > demandWindowMs)
			demands.shift();
		let lookbackMs = 0;
		let lookaheadMs = 0;
		for (const demand of demands) {
			lookbackMs = Math.max(lookbackMs, demand.lookbackMs);
			lookaheadMs = Math.max(lookaheadMs, demand.lookaheadMs);
		}
		// Padding the end by the ttl (and the band-1 floor by evaluating it at
		// now + ttl) covers every caller that asks again before this read expires.
		const bands = sportsUniverseBands(
			{
				endDateMin: new Date(nowMs - lookbackMs),
				endDateMax: new Date(nowMs + lookaheadMs + ttlMs),
			},
			nowMs + ttlMs,
		);
		return { bands, lookbackMs, lookaheadMs };
	}

	function startRead(nowMs: number): InFlight {
		const { bands, lookbackMs, lookaheadMs } = coveringBands(nowMs);
		const served = servedSinceRead;
		servedSinceRead = 0;
		const flight: InFlight = {
			bands,
			startedAtMs: nowMs,
			joined: 0,
			promise: deps.client.readSportsUniverseBands(bands).then(
				(read) => {
					const settled = { read, startedAtMs: nowMs };
					if (snapshot === null || snapshot.startedAtMs <= nowMs)
						snapshot = settled;
					if (inFlight === flight) inFlight = null;
					deps.logger.info(
						{
							event: EVENT_NAMES.POLY_MARKET_UNIVERSE_READ,
							outcome: "ok",
							pages: read.pages,
							rows: read.markets.length,
							duration_ms: now() - nowMs,
							served_since_last_read: served,
							joined: flight.joined,
							lookback_ms: lookbackMs,
							lookahead_ms: lookaheadMs,
							ttl_ms: ttlMs,
							truncated_lists: Object.keys(read.truncatedByType),
						},
						"shared sports universe read",
					);
					return settled;
				},
				(error: unknown) => {
					if (inFlight === flight) inFlight = null;
					deps.logger.warn(
						{
							event: EVENT_NAMES.POLY_MARKET_UNIVERSE_READ,
							outcome: "error",
							error: error instanceof Error ? error.message : String(error),
							duration_ms: now() - nowMs,
							served_since_last_read: served,
							joined: flight.joined,
							lookback_ms: lookbackMs,
							lookahead_ms: lookaheadMs,
							ttl_ms: ttlMs,
						},
						"shared sports universe read failed",
					);
					throw error;
				},
			),
		};
		inFlight = flight;
		return flight;
	}

	return {
		async read(window) {
			const nowMs = now();
			const want = sportsUniverseBands(window, nowMs);
			const fresh = snapshot;
			if (
				fresh !== null &&
				nowMs - fresh.startedAtMs <= ttlMs &&
				sportsUniverseBandsCover(fresh.read.bands, want)
			) {
				servedSinceRead++;
				return view(fresh, want);
			}
			const pending = inFlight;
			if (pending !== null && sportsUniverseBandsCover(pending.bands, want)) {
				pending.joined++;
				return view(await pending.promise, want);
			}
			demands.push({
				atMs: nowMs,
				lookbackMs: Math.max(0, nowMs - window.endDateMin.getTime()),
				lookaheadMs: Math.max(0, window.endDateMax.getTime() - nowMs),
			});
			return view(await startRead(nowMs).promise, want);
		},
	};
}
