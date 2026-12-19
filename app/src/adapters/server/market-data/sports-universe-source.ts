// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/sports-universe-source`
 * Purpose: One shared Gamma sports-universe read per freshness window for every
 *   reader in the process (task.1791071173). A lane's read is about 58 keyset
 *   pages at lookahead up to 12 h and 118 at 24 h (design review, 2026-12-19);
 *   before this, every maker lane reread it every 60 s, so preview's ~26 lanes
 *   spent ~1,500 Gamma requests a minute.
 * Scope: An in-memory snapshot over `GammaLiveGameClient.readSportsUniverseBands`.
 *   No env, no DB. Build ONE per process (`processSingleton`).
 * Invariants:
 *   - SHARE_NEVER_CAP — the covering read pages every list to its end (or the
 *     adapter's existing safety bound); nothing here limits pages or rows.
 *   - FRESH_OR_READ — a snapshot is served only while
 *     `now - readStartedAtMs <= ttlMs`; an expired one is never served, even
 *     when Gamma fails.
 *   - BUCKETED_SHARING — a caller's window is snapped to a fixed grid (start
 *     down, end and now up, 15 min), and every lookahead up to the 12 h band-1
 *     floor counts as one horizon (1 h preset and 4 h default lanes share):
 *     callers in one bucket share one read; longer horizons read separately.
 *   - OWN_WINDOW_SLICE — each caller gets exactly the rows its own window's
 *     bands list (`sliceSportsUniverse`), never rows outside its lookahead.
 *   - OWN_TRUNCATION_ONLY — a read that truncates a list is served only to
 *     callers whose bands equal its own; any other caller reads its own
 *     bands (uncached: no other caller can reuse them), so a caller is
 *     truncated only when its own read truncates.
 *   - SINGLE_FLIGHT — callers of one bucket join one in-flight read started
 *     within the ttl (an older one is not joined: a fresh read starts); a
 *     failed read rejects its joiners and caches nothing.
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
} from "./gamma-live-game";

/** Default freshness window: at most two reads a minute per window bucket. */
export const SPORTS_UNIVERSE_TTL_MS = 30_000;
/** Window grid: callers whose snapped windows match share one read. */
export const SPORTS_UNIVERSE_GRID_MS = 15 * 60_000;
/**
 * Every lookahead up to this counts as one horizon: band 1 is already floored
 * at now + 12 h, so only band 2's end (the 7-day moneyline buffer) grows.
 */
export const SPORTS_UNIVERSE_MIN_HORIZON_MS = 12 * 3_600_000;

/** The window a caller asks for: Gamma `end_date_min` / `end_date_max`. */
export type SportsUniverseWindow = GammaEndDateWindow;

/**
 * One caller's view of the shared universe. Stable contract: features consume
 * it through an injected function (the lane's `listUniverse`), never by
 * importing this adapter module.
 */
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
	readonly gridMs?: number;
}

/**
 * Pure: the bucket bands of a caller's window — start snapped down; end
 * raised to at least now + 12 h, then end and now snapped up to the grid —
 * so they cover the caller's own bands.
 */
export function bucketSportsUniverseBands(
	window: SportsUniverseWindow,
	nowMs: number,
	gridMs: number = SPORTS_UNIVERSE_GRID_MS,
): SportsUniverseBands {
	const down = (ms: number) => Math.floor(ms / gridMs) * gridMs;
	const up = (ms: number) => Math.ceil(ms / gridMs) * gridMs;
	return sportsUniverseBands(
		{
			endDateMin: new Date(down(window.endDateMin.getTime())),
			endDateMax: new Date(
				up(
					Math.max(
						window.endDateMax.getTime(),
						nowMs + SPORTS_UNIVERSE_MIN_HORIZON_MS,
					),
				),
			),
		},
		up(nowMs),
	);
}

function bandsKey(bands: SportsUniverseBands): string {
	return [
		bands.band1.endDateMin,
		bands.band1.endDateMax,
		bands.band2.endDateMin,
		bands.band2.endDateMax,
	]
		.map((date) => date.getTime())
		.join("|");
}

interface Settled {
	readonly read: GammaSportsUniverseRead;
	readonly startedAtMs: number;
}

interface InFlight {
	readonly promise: Promise<Settled>;
	readonly startedAtMs: number;
	joined: number;
}

export function createSportsUniverseSource(
	deps: SportsUniverseSourceDeps,
): SportsUniverseSource {
	const now = deps.now ?? Date.now;
	const ttlMs = Math.max(0, deps.ttlMs ?? SPORTS_UNIVERSE_TTL_MS);
	const gridMs = Math.max(1, deps.gridMs ?? SPORTS_UNIVERSE_GRID_MS);
	const snapshots = new Map<string, Settled>();
	const inFlight = new Map<string, InFlight>();
	/**
	 * Callers served from each bucket's snapshot since that bucket's last read
	 * (logged on the next read). A bucket re-keys at each grid edge, so an
	 * untouched counter is dropped after a grid cell plus the ttl.
	 */
	const servedSinceRead = new Map<
		string,
		{ count: number; touchedAtMs: number }
	>();

	function startRead(
		key: string | null,
		bands: SportsUniverseBands,
		nowMs: number,
		exact: boolean,
	): InFlight {
		const served =
			key === null ? 0 : (servedSinceRead.get(key)?.count ?? 0);
		if (key !== null) servedSinceRead.delete(key);
		const window = {
			lookback_ms: nowMs - bands.band1.endDateMin.getTime(),
			band1_end_ms: bands.band1.endDateMax.getTime() - nowMs,
			band2_end_ms: bands.band2.endDateMax.getTime() - nowMs,
			exact,
			ttl_ms: ttlMs,
		};
		const flight: InFlight = {
			joined: 0,
			startedAtMs: nowMs,
			promise: deps.client.readSportsUniverseBands(bands).then(
				(read) => {
					const settled = { read, startedAtMs: nowMs };
					if (key !== null) {
						const prior = snapshots.get(key);
						if (prior === undefined || prior.startedAtMs <= nowMs)
							snapshots.set(key, settled);
						if (inFlight.get(key) === flight) inFlight.delete(key);
					}
					deps.logger.info(
						{
							event: EVENT_NAMES.POLY_MARKET_UNIVERSE_READ,
							outcome: "ok",
							pages: read.pages,
							rows: read.markets.length,
							duration_ms: now() - nowMs,
							served_since_last_read: served,
							joined: flight.joined,
							truncated_lists: Object.keys(read.truncatedByType),
							...window,
						},
						"shared sports universe read",
					);
					return settled;
				},
				(error: unknown) => {
					if (key !== null && inFlight.get(key) === flight)
						inFlight.delete(key);
					deps.logger.warn(
						{
							event: EVENT_NAMES.POLY_MARKET_UNIVERSE_READ,
							outcome: "error",
							error: error instanceof Error ? error.message : String(error),
							duration_ms: now() - nowMs,
							served_since_last_read: served,
							joined: flight.joined,
							...window,
						},
						"shared sports universe read failed",
					);
					throw error;
				},
			),
		};
		if (key !== null) inFlight.set(key, flight);
		return flight;
	}

	/** A fresh snapshot of these bucket bands, or the in-flight / a new read of them. */
	async function obtain(
		bands: SportsUniverseBands,
		nowMs: number,
	): Promise<Settled> {
		const key = bandsKey(bands);
		const fresh = snapshots.get(key);
		if (fresh !== undefined && nowMs - fresh.startedAtMs <= ttlMs) {
			servedSinceRead.set(key, {
				count: (servedSinceRead.get(key)?.count ?? 0) + 1,
				touchedAtMs: nowMs,
			});
			return fresh;
		}
		const pending = inFlight.get(key);
		if (pending !== undefined && nowMs - pending.startedAtMs <= ttlMs) {
			pending.joined++;
			return pending.promise;
		}
		return startRead(key, bands, nowMs, false).promise;
	}

	return {
		async read(window) {
			const nowMs = now();
			for (const [key, settled] of snapshots)
				if (nowMs - settled.startedAtMs > ttlMs) snapshots.delete(key);
			for (const [key, served] of servedSinceRead)
				if (nowMs - served.touchedAtMs > gridMs + ttlMs)
					servedSinceRead.delete(key);
			const want = sportsUniverseBands(window, nowMs);
			const bucket = await obtain(
				bucketSportsUniverseBands(window, nowMs, gridMs),
				nowMs,
			);
			// A truncated shared read reaches only callers with its exact bands;
			// any other caller reads its own bands, uncached (no one can reuse them).
			const settled =
				Object.keys(bucket.read.truncatedByType).length > 0 &&
				bandsKey(bucket.read.bands) !== bandsKey(want)
					? await startRead(null, want, nowMs, true).promise
					: bucket;
			return {
				...sliceSportsUniverse(settled.read, want),
				readStartedAtMs: settled.startedAtMs,
			};
		},
	};
}
