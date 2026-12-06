// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-delta-writer`
 * Purpose: The hourly leader writer of story.5031 (S2): walk both wallets' whole public
 *   Data API v2 books, resolve conditions through Gamma, run the ONE calculator
 *   (`computeMarketDeltaRowsV2`) and save one row per finished market of each copy pair
 *   (design atom `market-delta-contract` section 2, steps 1 to 6).
 * Scope: One tick. Ports in (`DataApiPositionsPort`, `GammaMarketsPort`, `MarketDeltaStore`),
 *   rows out. No timers (the bootstrap job owns the cadence), no pools, no SQL.
 * Invariants:
 *   - ONE_WALK_PER_WALLET_PER_HOUR: each distinct wallet is walked once per tick; every tenant
 *     that copies RN1 shares one RN1 walk. A tick that follows another by less than
 *     `minTickGapMs` does nothing (a leader change or a restart never doubles the load).
 *   - WALK_WINDOWS: CLOSED `last_event_at` 9 days, REDEEMABLE 30 days (asked by name: the OPEN
 *     status returns REDEEMABLE rows too). A wallet's one-time CLOSED backfill walks 3-day
 *     slices back to 30 days, resumes from the pending run row (`backfill_pending:<epochSec>`)
 *     and stops adding slices after `backfillLegBudget` legs.
 *   - UNKNOWN_IS_UNAVAILABLE: a walk that hits its page cap, a 429 cooldown, a bad row or the
 *     tick deadline writes NO leg and NO row; its run row says why. A Gamma failure writes no
 *     row either. A market without a Gamma resolution has no row.
 *   - STORED_LEGS_COMPLETE_THE_WINDOW: the calculator reads the walked legs plus the stored legs
 *     of the same markets that fell out of the windows (a CLOSED leg sold 10 days ago still
 *     belongs to a market that closes today). A leg in a walked window that the complete walk
 *     no longer returns is deleted (a redeemed REDEEMABLE row cannot count twice), and so is a
 *     stored leg that a walked leg of another status replaced.
 *   - CHANGED_ROWS_ONLY: a leg is written when its payload hash, settle price or closedTime
 *     changed; a row when its row hash changed. Unchanged data costs no write.
 *   - NO_CONNECTION_ACROSS_HTTP: all rows are computed before the first write. Each store call
 *     is its own short transaction, never open while a Data API or Gamma request is in flight.
 *   - RESOLUTION_FROM_GAMMA: batches of 40 conditions, `closed=true&limit=40`, hourly, for every
 *     condition with no stored settle price and for every condition of a market without a
 *     saved row (a staged event closes later than its conditions; `end_date` never decides).
 *   - STUCK_EVENT_OPEN_CHECK (design review C1): a stuck event is checked with one event-scoped
 *     read per wallet, `GET /v2/positions?user=<wallet>&event_id=<Gamma events[0].id>&status=OPEN`,
 *     counting only rows whose own status is OPEN. A failed or capped read counts as open.
 *   - PACED_AND_SHARED: every Data API request goes through the shared `PolymarketDataApiClient`
 *     gate (process-wide 429 cooldown, in-flight cap 2); pages are paced and yield the event loop.
 * Side-effects: IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract,
 *   https://poly.cognidao.org/knowledge/polymarket-data-api-v2, work/items/task.1791071009
 * @public
 */

import { createHash } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";
import { PolyDataApiRateLimitedError } from "@cogni/poly-market-provider/adapters/polymarket";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import {
	type ConditionResolution,
	computeMarketDeltaRowsV2,
	type EventResolution,
	eventResolutionFromGamma,
	type GammaEventLike,
	type GammaMarketLike,
	MARKET_DELTA_V2_VERSION,
	type MarketDeltaRowV2,
	type PublicLeg,
	resolutionFromGamma,
} from "./market-delta";
import {
	type LegSettleUpdate,
	type LegUpsert,
	legKey,
	type MarketDeltaPair,
	type MarketDeltaStore,
	type RowUpsert,
	type RunRecord,
	type StoredLegKey,
	type StoredLegState,
	type StoredLegWithPayload,
} from "./market-delta-writer-store";

// ── ports ────────────────────────────────────────────────────────────────────

/** The Data API v2 position row fields the writer reads; the rest rides along in the payload. */
export interface DataApiPositionRow {
	proxy_wallet: string;
	condition_id: string;
	token_id: string;
	status: "OPEN" | "CLOSED" | "REDEEMABLE";
	event_slug?: string | null | undefined;
	event_id?: string | null | undefined;
	end_date?: string | null | undefined;
	last_event_at?: number | null | undefined;
	avg_price: number;
	total_size: number;
	current_size: number;
	total_cost_usdc: number;
	entry_fees_usdc?: number | undefined;
	realized_pnl: number;
	percent_realized_pnl: number;
	[extra: string]: unknown;
}

export interface DataApiPositionsPort {
	/** One cursor page; every request goes through the shared Data API gate. */
	listPage(
		wallet: string,
		params: {
			status: "OPEN" | "CLOSED" | "REDEEMABLE";
			start?: number | undefined;
			end?: number | undefined;
			eventId?: string | undefined;
			cursor?: string | null | undefined;
			signal?: AbortSignal | undefined;
		},
	): Promise<{
		positions: readonly DataApiPositionRow[];
		rejectedRows: number;
		nextCursor: string | null;
	}>;
}

export interface GammaMarketPayload extends GammaMarketLike {
	events?:
		| readonly (GammaEventLike & {
				id?: string | number | null | undefined;
				slug?: string | null | undefined;
		  })[]
		| null
		| undefined;
}

export interface GammaMarketsPort {
	/** `GET /markets?condition_ids=..&closed=true&limit=<n>`; both params are required. */
	listClosedMarkets(
		conditionIds: readonly string[],
		signal?: AbortSignal,
	): Promise<readonly GammaMarketPayload[]>;
}

// ── limits ───────────────────────────────────────────────────────────────────

const DAY_S = 86_400;
const DAY_MS = 86_400_000;

export interface MarketDeltaWriterLimits {
	closedWindowDays: number;
	redeemableWindowDays: number;
	backfillDays: number;
	backfillSliceDays: number;
	/** Walked legs after which a tick adds no further backfill slice. */
	backfillLegBudget: number;
	hourlyMaxPages: number;
	sliceMaxPages: number;
	openReadMaxPages: number;
	gammaBatchSize: number;
	/** Gamma calls per tick; the first run of a whale needs about 310. */
	gammaMaxCalls: number;
	pageGapMs: number;
	gammaGapMs: number;
	tickLimitMs: number;
	minTickGapMs: number;
	/** Legs stay this long after their condition closed. */
	legRetentionMs: number;
	/** Existing rows younger than this are compared by hash. */
	existingRowLookbackMs: number;
	/** Stored legs last traded within this many days keep their unfinished markets in the tick. */
	pendingLookbackDays: number;
	pendingMarketLimit: number;
}

export const DEFAULT_MARKET_DELTA_LIMITS: MarketDeltaWriterLimits = {
	closedWindowDays: 9,
	redeemableWindowDays: 30,
	backfillDays: 30,
	backfillSliceDays: 3,
	backfillLegBudget: 15_000,
	hourlyMaxPages: 40,
	sliceMaxPages: 20,
	openReadMaxPages: 5,
	gammaBatchSize: 40,
	gammaMaxCalls: 600,
	pageGapMs: 250,
	gammaGapMs: 150,
	tickLimitMs: 25 * 60_000,
	minTickGapMs: 50 * 60_000,
	legRetentionMs: 35 * DAY_MS,
	existingRowLookbackMs: 60 * DAY_MS,
	pendingLookbackDays: 30,
	pendingMarketLimit: 5_000,
};

export const BACKFILL_PENDING_PREFIX = "backfill_pending:";

export type WalkIncompleteReason =
	| "page_cap"
	| "rate_limited"
	| "bad_row"
	| "data_api_error"
	| "cursor_cycle"
	| "tick_deadline";

export interface MarketDeltaWriterDeps {
	store: MarketDeltaStore;
	dataApi: DataApiPositionsPort;
	gamma: GammaMarketsPort;
	logger: LoggerPort;
	/** Wall clock in epoch ms. Injected so tests control time. */
	nowMs?: () => number;
	/** Pause between pages. Default yields the event loop after a real delay. */
	sleep?: (ms: number) => Promise<void>;
	signal?: AbortSignal | undefined;
	limits?: Partial<MarketDeltaWriterLimits>;
	randomId?: () => string;
}

export interface WalletRefreshResult {
	runId: string;
	wallet: string;
	complete: boolean;
	reason: string | null;
	pages: number;
	changedLegs: number;
	changedRows: number;
	stuckEvents: number;
	/** Computed rows the writer refused because they would break a table constraint. */
	invalidRows?: number;
	durationMs: number;
}

export interface MarketDeltaTickResult {
	skipped: "ran_recently" | "no_pairs" | null;
	wallets: WalletRefreshResult[];
	gammaCalls: number;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object")
		return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.filter((k) => record[k] !== undefined)
		.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
		.join(",")}}`;
}

const sha256 = (text: string): string =>
	createHash("sha256").update(text).digest("hex");

const marketKeyOf = (leg: PublicLeg): string =>
	leg.event_slug || leg.condition_id.toLowerCase();

function toPublicLeg(p: Record<string, unknown>): PublicLeg {
	return {
		condition_id: String(p.condition_id ?? "").toLowerCase(),
		token_id: String(p.token_id ?? ""),
		event_slug: (p.event_slug as string | null | undefined) ?? null,
		status: String(p.status ?? ""),
		avg_price: p.avg_price as number,
		total_size: p.total_size as number,
		current_size: p.current_size as number,
		total_cost_usdc: p.total_cost_usdc as number,
		entry_fees_usdc: p.entry_fees_usdc as number | undefined,
		realized_pnl: p.realized_pnl as number,
		percent_realized_pnl: p.percent_realized_pnl as number | null | undefined,
	};
}

interface WalkedLeg extends StoredLegKey {
	eventSlug: string | null;
	lastEventAtMs: number | null;
	endDateMs: number | null;
	payload: Record<string, unknown>;
	payloadHash: string;
	stored: StoredLegState | undefined;
	leg: PublicLeg;
}

interface WalkUnit {
	status: "CLOSED" | "REDEEMABLE";
	startSec: number;
	endSec: number;
	maxPages: number;
	backfill: boolean;
}

interface UnitWalk {
	ok: true;
	unit: WalkUnit;
	legs: Map<string, WalkedLeg>;
	stale: StoredLegKey[];
	pages: number;
}

type UnitFailure = { ok: false; reason: WalkIncompleteReason; pages: number };

interface WalletWalk {
	wallet: string;
	startedAtMs: number;
	complete: boolean;
	reason: WalkIncompleteReason | null;
	pages: number;
	openPages: number;
	windowStartSec: number;
	windowEndSec: number;
	/** Units that finished and whose legs the tick may write. */
	units: UnitWalk[];
	legs: Map<string, WalkedLeg>;
	/** CLOSED backfill state before and after this tick. */
	backfillCursorBefore: number | null;
	backfillCursorAfter: number | null;
	backfillDoneAfter: boolean;
}

interface EffectiveLegs {
	legs: PublicLeg[];
	/** Retained stored legs by key (not walked this tick, still inside the books). */
	retained: StoredLegWithPayload[];
	supersededDeletes: StoredLegKey[];
}

const defaultSleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(() => setImmediate(resolve), ms);
		timer.unref?.();
	});

/** numeric(20,8) holds |v| < 1e12; the pct columns are numeric(24,8) and hold |v| < 1e16. */
const USDC_BOUND = 1e12;
const PCT_BOUND = 1e16;

function isRowShapeValid(row: RowUpsert): boolean {
	const bounded = (v: number | null, bound: number): boolean =>
		v === null || (Number.isFinite(v) && Math.abs(v) < bound);
	const nonNegativeUsdc = (v: number): boolean =>
		Number.isFinite(v) && v >= 0 && v < USDC_BOUND;
	return (
		row.ourLegs >= 0 &&
		row.targetLegs > 0 &&
		nonNegativeUsdc(row.ourCostUsdc) &&
		nonNegativeUsdc(row.targetCostUsdc) &&
		nonNegativeUsdc(row.ourFeesUsdc) &&
		nonNegativeUsdc(row.targetFeesUsdc) &&
		row.targetCostUsdc > 0 &&
		row.targetReturnPct !== null &&
		[row.ourPnlUsdc, row.targetPnlUsdc].every((v) => bounded(v, USDC_BOUND)) &&
		[
			row.ourReturnPct,
			row.targetReturnPct,
			row.signedGapPct,
			row.absGapPct,
		].every((v) => bounded(v, PCT_BOUND)) &&
		row.entered === row.ourCostUsdc > 0
	);
}

function toRowUpsert(pair: MarketDeltaPair, row: MarketDeltaRowV2): RowUpsert {
	const content = {
		v: MARKET_DELTA_V2_VERSION,
		account: pair.billingAccountId,
		market: row.market,
		finishedAtMs: row.finishedAtMs,
		ours: row.ours,
		target: row.target,
		entered: row.entered,
		signedGapPct: row.signedGapPct,
		absGapPct: row.absGapPct,
	};
	return {
		ourWallet: pair.ourWallet,
		targetWallet: pair.targetWallet,
		market: row.market,
		calculatorVersion: MARKET_DELTA_V2_VERSION,
		billingAccountId: pair.billingAccountId,
		finishedAtMs: row.finishedAtMs,
		ourLegs: row.ours.legs,
		ourCostUsdc: row.ours.costUsdc,
		ourPnlUsdc: row.ours.pnlUsdc,
		ourReturnPct: row.ours.returnPct,
		ourFeesUsdc: row.ours.feesUsdc,
		targetLegs: row.target.legs,
		targetCostUsdc: row.target.costUsdc,
		targetPnlUsdc: row.target.pnlUsdc,
		targetReturnPct: row.target.returnPct,
		targetFeesUsdc: row.target.feesUsdc,
		entered: row.entered,
		signedGapPct: row.signedGapPct,
		absGapPct: row.absGapPct,
		rowHash: sha256(canonicalJson(content)),
	};
}

// ── the tick ─────────────────────────────────────────────────────────────────

export async function runMarketDeltaRefreshTick(
	deps: MarketDeltaWriterDeps,
): Promise<MarketDeltaTickResult> {
	const limits: MarketDeltaWriterLimits = {
		...DEFAULT_MARKET_DELTA_LIMITS,
		...deps.limits,
	};
	const clock = deps.nowMs ?? Date.now;
	const sleep = deps.sleep ?? defaultSleep;
	const newId = deps.randomId ?? (() => crypto.randomUUID());
	const log = deps.logger.child({ component: "market-delta-writer" });
	const startedAtMs = clock();
	const deadlineMs = startedAtMs + limits.tickLimitMs;
	const nowSec = Math.floor(startedAtMs / 1000);
	const overDeadline = (): boolean =>
		clock() >= deadlineMs || deps.signal?.aborted === true;

	const newest = await deps.store.newestRunStartedAtMs();
	if (newest !== null && startedAtMs - newest < limits.minTickGapMs) {
		return { skipped: "ran_recently", wallets: [], gammaCalls: 0 };
	}
	const pairs = await deps.store.listPairs();
	if (pairs.length === 0)
		return { skipped: "no_pairs", wallets: [], gammaCalls: 0 };

	const targets = [...new Set(pairs.map((p) => p.targetWallet))].sort();
	const ours = [...new Set(pairs.map((p) => p.ourWallet))]
		.filter((w) => !targets.includes(w))
		.sort();
	const wallets = [...targets, ...ours];

	// ── step 2: walk each distinct wallet once ────────────────────────────────
	const walks = new Map<string, WalletWalk>();
	for (const wallet of wallets) {
		walks.set(wallet, await walkWallet(wallet));
	}

	async function walkUnit(
		wallet: string,
		unit: WalkUnit,
	): Promise<UnitWalk | UnitFailure> {
		const stored = new Map<string, StoredLegState>();
		for (const s of await deps.store.loadStoredLegStates(
			wallet,
			unit.status,
			unit.startSec,
			unit.endSec,
		)) {
			stored.set(legKey(s), s);
		}
		const legs = new Map<string, WalkedLeg>();
		let cursor: string | null = null;
		const seenCursors = new Set<string>();
		let pages = 0;
		for (;;) {
			if (overDeadline()) return { ok: false, reason: "tick_deadline", pages };
			if (pages >= unit.maxPages)
				return { ok: false, reason: "page_cap", pages };
			let page: Awaited<ReturnType<DataApiPositionsPort["listPage"]>>;
			try {
				page = await deps.dataApi.listPage(wallet, {
					status: unit.status,
					start: unit.startSec,
					end: unit.endSec,
					cursor,
					signal: deps.signal,
				});
			} catch (err) {
				return {
					ok: false,
					reason: isRateLimit(err) ? "rate_limited" : "data_api_error",
					pages,
				};
			}
			pages += 1;
			// A row the client could not validate is a leg we cannot score: unknown, not zero.
			if (page.rejectedRows > 0) return { ok: false, reason: "bad_row", pages };
			for (const p of page.positions) {
				if (
					p.proxy_wallet.toLowerCase() !== wallet ||
					p.status !== unit.status
				) {
					return { ok: false, reason: "bad_row", pages };
				}
				const conditionId = p.condition_id.toLowerCase();
				const key = legKey({
					conditionId,
					tokenId: p.token_id,
					status: unit.status,
				});
				const payload = p as Record<string, unknown>;
				const payloadHash = sha256(canonicalJson(payload));
				const endDateMs = p.end_date ? Date.parse(p.end_date) : Number.NaN;
				// Last read wins: a moving sort can return a row twice.
				legs.set(key, {
					conditionId,
					tokenId: p.token_id,
					status: unit.status,
					eventSlug: p.event_slug || null,
					lastEventAtMs:
						typeof p.last_event_at === "number" ? p.last_event_at * 1000 : null,
					endDateMs: Number.isFinite(endDateMs) ? endDateMs : null,
					payload,
					payloadHash,
					stored: stored.get(key),
					leg: toPublicLeg(payload),
				});
			}
			if (page.nextCursor === null) break;
			if (seenCursors.has(page.nextCursor)) {
				return { ok: false, reason: "cursor_cycle", pages };
			}
			seenCursors.add(page.nextCursor);
			cursor = page.nextCursor;
			await sleep(limits.pageGapMs);
		}
		const stale: StoredLegKey[] = [];
		for (const [key, s] of stored) {
			if (!legs.has(key)) stale.push(s);
		}
		return { ok: true, unit, legs, stale, pages };
	}

	async function walkWallet(wallet: string): Promise<WalletWalk> {
		const walkStarted = clock();
		const horizonSec = nowSec - limits.backfillDays * DAY_S;
		const hourlyClosedStart = nowSec - limits.closedWindowDays * DAY_S;
		const marker = await deps.store.latestBackfillMarker(wallet);
		let cursorBefore: number | null;
		let backfillDone: boolean;
		if (marker?.complete) {
			cursorBefore = null;
			backfillDone = true;
		} else if (marker?.reason?.startsWith(BACKFILL_PENDING_PREFIX)) {
			const parsed = Number(
				marker.reason.slice(BACKFILL_PENDING_PREFIX.length),
			);
			cursorBefore = Number.isFinite(parsed) ? parsed : hourlyClosedStart;
			backfillDone = false;
		} else {
			cursorBefore = hourlyClosedStart;
			backfillDone = false;
		}
		const walk: WalletWalk = {
			wallet,
			startedAtMs: walkStarted,
			complete: false,
			reason: null,
			pages: 0,
			openPages: 0,
			windowStartSec: hourlyClosedStart,
			windowEndSec: nowSec,
			units: [],
			legs: new Map(),
			backfillCursorBefore: cursorBefore,
			backfillCursorAfter: cursorBefore,
			backfillDoneAfter: backfillDone,
		};
		const hourly: WalkUnit[] = [
			{
				status: "CLOSED",
				startSec: hourlyClosedStart,
				endSec: nowSec,
				maxPages: limits.hourlyMaxPages,
				backfill: false,
			},
			{
				status: "REDEEMABLE",
				startSec: nowSec - limits.redeemableWindowDays * DAY_S,
				endSec: nowSec,
				maxPages: limits.hourlyMaxPages,
				backfill: false,
			},
		];
		walk.windowStartSec = Math.min(...hourly.map((u) => u.startSec));
		for (const unit of hourly) {
			const result = await walkUnit(wallet, unit);
			walk.pages += result.pages;
			if (!result.ok) {
				walk.reason = result.reason;
				return walk;
			}
			walk.units.push(result);
		}
		// One-time CLOSED backfill, newest slice first, bounded per tick and resumable.
		// The budget counts backfill-slice legs only: the hourly walks of a large book
		// (RN1 is about 24k legs) must never starve the backfill.
		let backfillLegs = 0;
		let cursor = cursorBefore;
		while (
			!backfillDone &&
			cursor !== null &&
			backfillLegs < limits.backfillLegBudget &&
			!overDeadline()
		) {
			if (cursor <= horizonSec) {
				backfillDone = true;
				break;
			}
			const sliceStart = Math.max(
				horizonSec,
				cursor - limits.backfillSliceDays * DAY_S,
			);
			const unit: WalkUnit = {
				status: "CLOSED",
				startSec: sliceStart,
				endSec: cursor,
				maxPages: limits.sliceMaxPages,
				backfill: true,
			};
			const result = await walkUnit(wallet, unit);
			walk.pages += result.pages;
			// A failed optional slice leaves the hourly walk complete and the cursor where it was.
			if (!result.ok) break;
			walk.units.push(result);
			walk.windowStartSec = Math.min(walk.windowStartSec, sliceStart);
			backfillLegs += result.legs.size;
			cursor = sliceStart;
			if (cursor <= horizonSec) backfillDone = true;
		}
		walk.backfillCursorAfter = cursor;
		walk.backfillDoneAfter = backfillDone;
		for (const unitWalk of walk.units) {
			for (const [key, leg] of unitWalk.legs) walk.legs.set(key, leg);
		}
		walk.complete = true;
		return walk;
	}

	const completeWallets = wallets.filter((w) => walks.get(w)?.complete);

	// ── step 2b: stored legs of the touched markets complete each wallet's book ──
	const touchedMarkets = new Set<string>();
	for (const w of completeWallets) {
		for (const leg of walks.get(w)?.legs.values() ?? []) {
			touchedMarkets.add(marketKeyOf(leg.leg));
		}
	}
	// A market whose legs all left the walk windows still finishes later (a CLOSED leg sold 12
	// days ago on a market that closes today): keep asking about the stored legs not yet finished.
	for (const w of completeWallets) {
		for (const market of await deps.store.loadPendingMarkets(
			w,
			startedAtMs - limits.pendingLookbackDays * DAY_MS,
			limits.pendingMarketLimit,
		)) {
			touchedMarkets.add(market);
		}
	}
	const effective = new Map<string, EffectiveLegs>();
	for (const w of completeWallets) {
		const walk = walks.get(w) as WalletWalk;
		const stored = await deps.store.loadStoredLegsForMarkets(w, [
			...touchedMarkets,
		]);
		const retained: StoredLegWithPayload[] = [];
		const supersededDeletes: StoredLegKey[] = [];
		const walkedTokens = new Set<string>();
		for (const leg of walk.legs.values()) {
			walkedTokens.add(`${leg.conditionId}|${leg.tokenId}`);
		}
		for (const s of stored) {
			const key = legKey(s);
			if (walk.legs.has(key)) continue;
			const lastSec =
				s.lastEventAtMs === null ? null : Math.floor(s.lastEventAtMs / 1000);
			const inWalkedWindow = walk.units.some(
				(u) =>
					u.unit.status === s.status &&
					lastSec !== null &&
					lastSec >= u.unit.startSec &&
					lastSec <= u.unit.endSec,
			);
			// In a walked window and not returned: stale, deleted by the unit's own stale list.
			if (inWalkedWindow) continue;
			if (walkedTokens.has(`${s.conditionId}|${s.tokenId}`)) {
				supersededDeletes.push(s);
				continue;
			}
			retained.push(s);
		}
		const legs: PublicLeg[] = [
			...[...walk.legs.values()].map((l) => l.leg),
			...retained.map((s) => toPublicLeg(s.payload)),
		];
		effective.set(w, { legs, retained, supersededDeletes });
	}

	// ── existing rows per our wallet: which markets already have a saved row ──
	const existingByOur = new Map<
		string,
		Map<string, { rowHash: string; finishedAtMs: number }>
	>();
	for (const o of [...new Set(pairs.map((p) => p.ourWallet))]) {
		const map = new Map<string, { rowHash: string; finishedAtMs: number }>();
		for (const r of await deps.store.loadExistingRows(
			o,
			MARKET_DELTA_V2_VERSION,
			startedAtMs - limits.existingRowLookbackMs,
		)) {
			map.set(`${r.targetWallet}|${r.market}`, {
				rowHash: r.rowHash,
				finishedAtMs: r.finishedAtMs,
			});
		}
		existingByOur.set(o, map);
	}

	// ── step 3: resolve through Gamma ─────────────────────────────────────────
	const resolutions = new Map<string, ConditionResolution>();
	const storedSettle = (
		conditionId: string,
		tokenId: string,
		settle: number | null,
		closedMs: number | null,
	): boolean => {
		if (settle === null || closedMs === null) return false;
		const entry = resolutions.get(conditionId) ?? {
			closedAtMs: closedMs,
			settlePriceByToken: {},
		};
		(entry.settlePriceByToken as Record<string, number>)[tokenId] = settle;
		resolutions.set(conditionId, {
			closedAtMs: Math.max(entry.closedAtMs, closedMs),
			settlePriceByToken: entry.settlePriceByToken,
		});
		return true;
	};
	const ask = new Map<string, number | null>(); // condition -> end_date ordering hint
	const hint = (c: string, endDateMs: number | null) => {
		const prior = ask.get(c);
		if (prior === undefined || (prior === null && endDateMs !== null)) {
			ask.set(c, endDateMs);
		}
	};
	// Event state known from storage: an event is closed for good once stored closed.
	const events = new Map<string, EventResolution>();
	const storedEvent = (
		slug: string | null,
		closed: boolean | null,
		closedMs: number | null,
	): boolean => {
		if (!slug || closed !== true) return false;
		const prior = events.get(slug);
		events.set(slug, {
			closed: true,
			closedAtMs:
				prior?.closedAtMs == null
					? closedMs
					: Math.max(prior.closedAtMs, closedMs ?? 0),
		});
		return true;
	};
	for (const w of completeWallets) {
		const walk = walks.get(w) as WalletWalk;
		for (const leg of walk.legs.values()) {
			const s = leg.stored;
			const resolved =
				!!s &&
				storedSettle(
					leg.conditionId,
					leg.tokenId,
					s.settlePrice,
					s.closedTimeMs,
				);
			const eventKnown =
				!leg.eventSlug ||
				(!!s && storedEvent(leg.eventSlug, s.eventClosed, s.eventClosedTimeMs));
			if (!resolved || !eventKnown) hint(leg.conditionId, leg.endDateMs);
		}
		for (const s of effective.get(w)?.retained ?? []) {
			const resolved = storedSettle(
				s.conditionId,
				s.tokenId,
				s.settlePrice,
				s.closedTimeMs,
			);
			const eventKnown =
				!s.eventSlug ||
				storedEvent(s.eventSlug, s.eventClosed, s.eventClosedTimeMs);
			if (!resolved || !eventKnown) hint(s.conditionId, null);
		}
	}
	const eventIds = new Map<string, string>();
	/** Fresh Gamma event state per condition, as read this tick. */
	const freshEventByCondition = new Map<
		string,
		{ closed: boolean; closedAtMs: number | null }
	>();
	let gammaCalls = 0;
	let gammaFailed = false;
	const askIds = [...ask.entries()]
		.sort(
			(a, b) =>
				(a[1] ?? Number.POSITIVE_INFINITY) -
					(b[1] ?? Number.POSITIVE_INFINITY) || a[0].localeCompare(b[0]),
		)
		.map(([id]) => id);
	for (let i = 0; i < askIds.length; i += limits.gammaBatchSize) {
		if (overDeadline() || gammaCalls >= limits.gammaMaxCalls) {
			gammaFailed = true;
			break;
		}
		const batch = askIds.slice(i, i + limits.gammaBatchSize);
		try {
			const markets = await deps.gamma.listClosedMarkets(batch, deps.signal);
			gammaCalls += 1;
			for (const market of markets) {
				const resolution = resolutionFromGamma(market);
				if (resolution)
					resolutions.set(String(market.conditionId).toLowerCase(), resolution);
				const ev = market.events?.[0];
				if (ev && typeof ev.slug === "string" && ev.slug !== "") {
					const state = eventResolutionFromGamma(ev);
					events.set(ev.slug, state);
					freshEventByCondition.set(
						String(market.conditionId).toLowerCase(),
						state,
					);
					if (ev.id !== null && ev.id !== undefined)
						eventIds.set(ev.slug, String(ev.id));
				}
			}
		} catch (err) {
			gammaCalls += 1;
			gammaFailed = true;
			log.warn(
				{
					event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
					phase: "gamma_failed",
					...safeErrorDimensions(err),
				},
				"market-delta Gamma batch failed",
			);
			break;
		}
		await sleep(limits.gammaGapMs);
	}

	// ── step 4: rows (stuck-event fallback reads the OPEN legs of the event) ──
	const openCache = new Map<string, { hasOpen: boolean; pages: number }>();
	const openPagesByWallet = new Map<string, number>();
	async function eventHasOpenLeg(
		wallet: string,
		market: string,
	): Promise<boolean> {
		const eventId = eventIds.get(market);
		if (eventId === undefined) return true; // unknown is open
		const cacheKey = `${wallet}|${eventId}`;
		const cached = openCache.get(cacheKey);
		if (cached) return cached.hasOpen;
		let cursor: string | null = null;
		let pages = 0;
		let hasOpen = false;
		for (;;) {
			if (overDeadline() || pages >= limits.openReadMaxPages) {
				hasOpen = true; // a capped or cut-off read is unknown, so open
				break;
			}
			try {
				const page: Awaited<ReturnType<DataApiPositionsPort["listPage"]>> =
					await deps.dataApi.listPage(wallet, {
						status: "OPEN",
						eventId,
						cursor,
						signal: deps.signal,
					});
				pages += 1;
				// OPEN also returns REDEEMABLE rows; only a row whose own status is OPEN counts.
				if (
					page.rejectedRows > 0 ||
					page.positions.some((p) => p.status === "OPEN")
				) {
					hasOpen = true;
					break;
				}
				if (page.nextCursor === null) break;
				cursor = page.nextCursor;
				await sleep(limits.pageGapMs);
			} catch {
				pages += 1;
				hasOpen = true;
				break;
			}
		}
		openCache.set(cacheKey, { hasOpen, pages });
		openPagesByWallet.set(wallet, (openPagesByWallet.get(wallet) ?? 0) + pages);
		return hasOpen;
	}

	interface PairRows {
		pair: MarketDeltaPair;
		rows: RowUpsert[];
		stuck: number;
		invalid: number;
	}
	const pairRows: PairRows[] = [];
	const tickHealthy = completeWallets.length === wallets.length && !gammaFailed;
	if (!gammaFailed) {
		for (const pair of pairs) {
			const o = effective.get(pair.ourWallet);
			const t = effective.get(pair.targetWallet);
			if (!o || !t) continue;
			const base = {
				ours: o.legs,
				target: t.legs,
				resolutions,
				events,
				now: new Date(startedAtMs),
			};
			let result = computeMarketDeltaRowsV2(base);
			const stuck = result.skipped.filter((s) => s.reason === "event_stuck");
			if (stuck.length > 0) {
				const openMarkets = new Set<string>();
				for (const { market } of stuck) {
					for (const [wallet, eff] of [
						[pair.targetWallet, t],
						[pair.ourWallet, o],
					] as const) {
						if (!eff.legs.some((l) => marketKeyOf(l) === market)) continue;
						if (await eventHasOpenLeg(wallet, market)) {
							openMarkets.add(market);
							break;
						}
					}
				}
				result = computeMarketDeltaRowsV2({
					...base,
					openLegMarkets: openMarkets,
				});
			}
			const rows: RowUpsert[] = [];
			let invalid = 0;
			for (const row of result.rows) {
				const upsert = toRowUpsert(pair, row);
				if (isRowShapeValid(upsert)) rows.push(upsert);
				else invalid += 1;
			}
			pairRows.push({
				pair,
				rows,
				stuck: result.stuckEventMarkets.length,
				invalid,
			});
		}
	}

	// ── steps 5 and 6: change-only, write-only, one transaction per wallet ────
	const results: WalletRefreshResult[] = [];
	const bothComplete = (pair: MarketDeltaPair): boolean =>
		walks.get(pair.ourWallet)?.complete === true &&
		walks.get(pair.targetWallet)?.complete === true;

	for (const wallet of wallets) {
		const walk = walks.get(wallet) as WalletWalk;
		const runId = newId();
		const stuckEvents = pairRows
			.filter((p) => p.pair.ourWallet === wallet)
			.reduce((n, p) => n + p.stuck, 0);
		const finishRun = (
			complete: boolean,
			reason: string | null,
			changedLegs: number,
			changedRows: number,
		): RunRecord => ({
			id: runId,
			walletAddress: wallet,
			calculatorVersion: MARKET_DELTA_V2_VERSION,
			windowStartMs: walk.windowStartSec * 1000,
			windowEndMs: Math.max(
				walk.windowEndSec * 1000,
				walk.windowStartSec * 1000,
			),
			startedAtMs: walk.startedAtMs,
			endedAtMs: clock(),
			complete,
			reason,
			pages: walk.pages,
			requests: walk.pages + (openPagesByWallet.get(wallet) ?? 0),
			changedLegs,
			changedRows,
			stuckEvents,
		});

		if (!walk.complete) {
			const run = finishRun(false, walk.reason, 0, 0);
			await deps.store.writeRunOnly(run);
			results.push(summary(run));
			continue;
		}

		const eff = effective.get(wallet) as EffectiveLegs;
		/** What the store should hold for a leg now: Gamma settle price, condition and event state. */
		const desiredOf = (
			conditionId: string,
			tokenId: string,
			stored: StoredLegState | undefined,
		) => {
			const r = resolutions.get(conditionId);
			const price = r?.settlePriceByToken[tokenId];
			const fresh = freshEventByCondition.get(conditionId);
			return {
				settlePrice: r && price !== undefined ? price : null,
				closedTimeMs: r && price !== undefined ? r.closedAtMs : null,
				eventClosed: fresh ? fresh.closed : (stored?.eventClosed ?? null),
				eventClosedTimeMs: fresh
					? fresh.closedAtMs
					: (stored?.eventClosedTimeMs ?? null),
			};
		};
		const differs = (
			s: StoredLegState,
			d: ReturnType<typeof desiredOf>,
		): boolean =>
			s.settlePrice !== d.settlePrice ||
			s.closedTimeMs !== d.closedTimeMs ||
			s.eventClosed !== d.eventClosed ||
			s.eventClosedTimeMs !== d.eventClosedTimeMs;
		const legUpserts: LegUpsert[] = [];
		const legSettleUpdates: LegSettleUpdate[] = [];
		for (const leg of walk.legs.values()) {
			const s = leg.stored;
			const desired = desiredOf(leg.conditionId, leg.tokenId, s);
			if (!s || s.payloadHash !== leg.payloadHash) {
				legUpserts.push({
					conditionId: leg.conditionId,
					tokenId: leg.tokenId,
					status: leg.status,
					eventSlug: leg.eventSlug,
					lastEventAtMs: leg.lastEventAtMs,
					payload: leg.payload,
					payloadHash: leg.payloadHash,
					...desired,
				});
			} else if (differs(s, desired)) {
				legSettleUpdates.push({
					conditionId: leg.conditionId,
					tokenId: leg.tokenId,
					status: leg.status,
					...desired,
				});
			}
		}
		for (const s of eff.retained) {
			const desired = desiredOf(s.conditionId, s.tokenId, s);
			// Gamma only ever adds a resolution here; never null out a stored one.
			if (
				(desired.settlePrice !== null || desired.eventClosed !== null) &&
				differs(s, {
					...desired,
					settlePrice: desired.settlePrice ?? s.settlePrice,
					closedTimeMs: desired.closedTimeMs ?? s.closedTimeMs,
				})
			) {
				legSettleUpdates.push({
					conditionId: s.conditionId,
					tokenId: s.tokenId,
					status: s.status,
					...desired,
					settlePrice: desired.settlePrice ?? s.settlePrice,
					closedTimeMs: desired.closedTimeMs ?? s.closedTimeMs,
				});
			}
		}
		const legDeletes: StoredLegKey[] = [
			...walk.units.flatMap((u) => u.stale),
			...eff.supersededDeletes,
		];

		const existing = existingByOur.get(wallet);
		const rows: RowUpsert[] = [];
		let invalidRows = 0;
		for (const pr of pairRows) {
			if (pr.pair.ourWallet !== wallet || !bothComplete(pr.pair)) continue;
			invalidRows += pr.invalid;
			for (const row of pr.rows) {
				const prior = existing?.get(`${row.targetWallet}|${row.market}`);
				if (!prior || prior.rowHash !== row.rowHash) rows.push(row);
			}
		}

		let complete = false;
		let reason: string | null = null;
		if (gammaFailed) {
			reason = "gamma_unavailable";
		} else if (!tickHealthy) {
			reason = "peer_walk_incomplete";
		} else if (!walk.backfillDoneAfter && walk.backfillCursorAfter !== null) {
			reason = `${BACKFILL_PENDING_PREFIX}${walk.backfillCursorAfter}`;
		} else {
			complete = true;
		}
		const changedLegs = legUpserts.length + legSettleUpdates.length;
		const run = finishRun(complete, reason, changedLegs, rows.length);
		try {
			await deps.store.writeWallet({
				run,
				runId,
				walletAddress: wallet,
				legUpserts,
				legSettleUpdates,
				legDeletes,
				rows,
			});
		} catch (err) {
			// One wallet's failed write (22003, FK race, 57014) must not abort the tick.
			log.warn(
				{
					event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
					phase: "write_failed",
					wallet,
					...safeErrorDimensions(err),
				},
				"market-delta wallet write failed",
			);
			const failed = finishRun(false, "write_failed", 0, 0);
			try {
				await deps.store.writeRunOnly(failed);
			} catch (runErr) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
						phase: "write_failed_run_unrecorded",
						wallet,
						...safeErrorDimensions(runErr),
					},
					"market-delta failed-run record write failed",
				);
			}
			results.push(summary(failed));
			continue;
		}
		results.push({ ...summary(run), invalidRows });
		try {
			await deps.store.deleteExpiredLegs(
				wallet,
				startedAtMs - limits.legRetentionMs,
			);
		} catch (err) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
					phase: "retention_failed",
					...safeErrorDimensions(err),
				},
				"market-delta leg retention failed",
			);
		}
	}

	for (const r of results) {
		log.info(
			{
				event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
				phase: "wallet",
				run_id: r.runId,
				wallet: r.wallet,
				complete: r.complete,
				reason: r.reason,
				pages: r.pages,
				changed_legs: r.changedLegs,
				changed_rows: r.changedRows,
				stuck_events: r.stuckEvents,
				invalid_rows: r.invalidRows ?? 0,
				duration_ms: r.durationMs,
			},
			"market-delta wallet refresh",
		);
	}
	log.info(
		{
			event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
			phase: "tick",
			wallets: results.length,
			complete_wallets: results.filter((r) => r.complete).length,
			gamma_calls: gammaCalls,
			duration_ms: clock() - startedAtMs,
		},
		"market-delta tick finished",
	);
	return { skipped: null, wallets: results, gammaCalls };

	function summary(run: RunRecord): WalletRefreshResult {
		return {
			runId: run.id,
			wallet: run.walletAddress,
			complete: run.complete,
			reason: run.reason,
			pages: run.pages,
			changedLegs: run.changedLegs,
			changedRows: run.changedRows,
			stuckEvents: run.stuckEvents,
			durationMs: run.endedAtMs - run.startedAtMs,
		};
	}
}

function isRateLimit(err: unknown): boolean {
	return (
		err instanceof PolyDataApiRateLimitedError ||
		(typeof err === "object" &&
			err !== null &&
			(err as { status?: unknown }).status === 429)
	);
}
