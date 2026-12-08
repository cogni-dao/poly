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
 *     tick deadline writes NO leg and NO row; its run row says why. A market without a Gamma
 *     resolution has no row.
 *   - STORED_LEGS_COMPLETE_THE_WINDOW: the calculator reads the walked legs plus the stored legs
 *     of the same markets that fell out of the windows (a CLOSED leg sold 10 days ago still
 *     belongs to a market that closes today). Legs are typed inputs, never the vendor payload.
 *   - NO_SILENT_DELETE: a leg in a walked window that a complete walk no longer returns is only
 *     TOMBSTONED (`absent_since`, `absent_runs`) and keeps counting. It is dropped on the third
 *     consecutive complete absence. A stored leg that a walked leg of another status (same
 *     condition and token) replaced is dropped at once: that is evidence, not absence. Every run
 *     records `tombstoned_legs`, `absent_legs` and `dropped_legs`.
 *   - CHANGED_ROWS_ONLY: a leg is written when its input hash changed or its absence ended; a
 *     resolution when a Gamma field changed; a row when its row hash changed. Unchanged data
 *     costs no write.
 *   - RUN_ROW_FIRST: the run row is written (complete=false, reason `running`) before the wallet
 *     is walked and closed in the wallet's final transaction. A tick that throws closes every
 *     open run as `tick_error`; one that dies leaves `running`, which retention closes as
 *     `abandoned`. A failure is visible through the capability without logs.
 *   - BOUNDED_FIRST_RUN: Gamma resolves the NEWEST windows first, flushes what it learned every
 *     20 calls, and a capped, cut-off or failed Gamma pass still writes the rows of every market
 *     that did resolve (a row exists only when every touched condition resolved). The run says
 *     `gamma_partial:<remaining>` and the next hour asks only for the remainder.
 *   - REBUILDABLE: markets that hold a row of an older `calculator_version` and none of the
 *     current one rejoin the tick (at most `rebuildMarketsPerTick`) and are recomputed from the
 *     retained legs and resolutions, with no HTTP.
 *   - RETENTION_BY_REFERENCE: a leg that a delta row names is never expired by age.
 *   - NO_CONNECTION_ACROSS_HTTP: all rows are computed before the first write. Each store call
 *     is its own short transaction, never open while a Data API or Gamma request is in flight.
 *   - RESOLUTION_FROM_GAMMA: batches of 40 conditions, `closed=true&limit=40`, hourly, newest
 *     first, for every condition with no stored resolution and for every condition of a market
 *     whose event is not known closed (a staged event closes later than its conditions;
 *     `end_date` never decides). Resolutions live once per condition in `poly_market_resolutions`.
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
	gammaTokenLists,
	MARKET_DELTA_V2_VERSION,
	type MarketDeltaRowV2,
	type PublicLeg,
	resolutionFromGamma,
} from "./market-delta";
import {
	type LegTombstone,
	type LegUpsert,
	legKey,
	type MarketDeltaPair,
	type MarketDeltaStore,
	type RetentionCounts,
	type RowUpsert,
	type RunRecord,
	type StoredLeg,
	type StoredLegKey,
	type StoredResolution,
} from "./market-delta-writer-store";

// ── ports ────────────────────────────────────────────────────────────────────

/** The Data API v2 position row fields the writer reads; the rest is never stored. */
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
	/**
	 * BACKGROUND_LANE: resolves when no foreground (mirror) request is in flight or queued, or after a
	 * short cap. The writer asks before each request and each 429 retry so it gives way to mirror reads.
	 */
	yieldToForeground?(signal?: AbortSignal): Promise<void>;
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
	/** Gamma calls between two saves of what Gamma returned (a cut-off tick keeps its progress). */
	gammaFlushEvery: number;
	pageGapMs: number;
	gammaGapMs: number;
	tickLimitMs: number;
	minTickGapMs: number;
	/** The smaller gap while any wallet's last attempt is incomplete (a catch-up tick may run sooner). */
	catchUpGapMs: number;
	/** A rate-limited page waits out the shared cooldown plus jitter, then retries (the tick limit bounds it too). */
	/** Retries of one page after a 429, and 429 waits in one wallet walk. */
	rateLimitPageRetries: number;
	rateLimitMaxWaits: number;
	/** Data API requests per hour for the whole writer, catch-up and retries included. */
	hourlyRequestBudget: number;
	/** Consecutive incomplete attempts of one wallet after which catch-up stops (hourly again). */
	catchUpMaxAttempts: number;
	rateLimitMinWaitMs: number;
	rateLimitMaxWaitMs: number;
	/** A leg that a complete walk did not return this many times in a row is dropped. */
	absentDropRuns: number;
	/** A leg no row names is released this long after its event closed. */
	unreferencedLegGraceDays: number;
	/** Retention reads the band of events closed between grace and grace + this many days. */
	retentionBandDays: number;
	/** A leg with no resolution row is released when its last trade is this many days old. */
	unresolvedLegDays: number;
	unresolvedBandDays: number;
	/** A leg that a finished row names drops on absence only after this long, besides 3 runs. */
	absentNamedLegMs: number;
	/** Disagreements with `poly_market_outcomes` logged per tick (the count is always logged). */
	disagreementSampleLimit: number;
	/** An older calculator version expires this long after the current version holds the row. */
	supersededRowDays: number;
	/** Run rows expire after this many days (except the newest complete and backfill runs). */
	runRetentionDays: number;
	/** A run still `running` after this long was left by a dead process. */
	abandonRunMs: number;
	/** Rows per retention delete batch, and batches per tick. */
	retentionBatch: number;
	retentionMaxBatches: number;
	/** Markets of an older calculator version that rejoin one tick for a rebuild. */
	rebuildMarketsPerTick: number;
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
	gammaFlushEvery: 20,
	pageGapMs: 250,
	gammaGapMs: 150,
	tickLimitMs: 25 * 60_000,
	minTickGapMs: 50 * 60_000,
	catchUpGapMs: 4 * 60_000,
	rateLimitPageRetries: 3,
	rateLimitMaxWaits: 10,
	hourlyRequestBudget: 160,
	catchUpMaxAttempts: 6,
	rateLimitMinWaitMs: 1_000,
	rateLimitMaxWaitMs: 30_000,
	absentDropRuns: 3,
	unreferencedLegGraceDays: 7,
	retentionBandDays: 14,
	unresolvedLegDays: 180,
	unresolvedBandDays: 30,
	absentNamedLegMs: DAY_MS,
	disagreementSampleLimit: 20,
	supersededRowDays: 30,
	runRetentionDays: 14,
	abandonRunMs: 60 * 60_000,
	retentionBatch: 2_000,
	retentionMaxBatches: 5,
	rebuildMarketsPerTick: 2_000,
	existingRowLookbackMs: 60 * DAY_MS,
	pendingLookbackDays: 30,
	pendingMarketLimit: 5_000,
};

export const BACKFILL_PENDING_PREFIX = "backfill_pending:";
export const BACKFILL_DONE_PREFIX = "backfill_done:";
/** The reason of a run row that is open. */
export const RUN_OPEN_REASON = "running";

export type WalkIncompleteReason =
	| "page_cap"
	| "rate_limited"
	| "bad_row"
	| "data_api_error"
	| "cursor_cycle"
	| "request_budget"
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
	/** Jitter source in [0, 1). Injected so tests are deterministic. */
	random?: () => number;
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
	tombstonedLegs: number;
	absentLegs: number;
	droppedLegs: number;
	/** Gamma payouts of this wallet's conditions that `poly_market_outcomes` disagrees with. */
	resolutionDisagreements: number;
	/** Computed rows the writer refused because they would break a table constraint. */
	invalidRows?: number;
	durationMs: number;
}

export interface MarketDeltaTickResult {
	skipped: "ran_recently" | "no_pairs" | "budget_spent" | null;
	/** Some wallet's attempt is incomplete (a rate limit, a pending backfill, a Gamma remainder): run again soon. */
	catchUp?: boolean;
	wallets: WalletRefreshResult[];
	gammaCalls: number;
	/** Conditions Gamma was asked about and did not get to (a capped, cut-off or failed pass). */
	gammaRemaining?: number;
	/** Gamma payouts written this tick that `poly_market_outcomes` disagrees with. */
	resolutionDisagreements?: number;
	retention?: RetentionCounts;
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

/** The typed calculator inputs of a leg: what the table stores instead of the vendor row. */
interface LegInputs {
	avgPrice: number;
	totalSize: number;
	currentSize: number;
	totalCostUsdc: number;
	entryFeesUsdc: number | null;
	realizedPnl: number;
	percentRealizedPnl: number | null;
}

const isFiniteNumber = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v);

/** Null when a required input is not a finite number: a leg we cannot score is unknown, not zero. */
function inputsOf(p: DataApiPositionRow): LegInputs | null {
	if (
		!isFiniteNumber(p.avg_price) ||
		!isFiniteNumber(p.total_size) ||
		!isFiniteNumber(p.current_size) ||
		!isFiniteNumber(p.total_cost_usdc) ||
		!isFiniteNumber(p.realized_pnl)
	) {
		return null;
	}
	return {
		avgPrice: p.avg_price,
		totalSize: p.total_size,
		currentSize: p.current_size,
		totalCostUsdc: p.total_cost_usdc,
		entryFeesUsdc: isFiniteNumber(p.entry_fees_usdc) ? p.entry_fees_usdc : null,
		realizedPnl: p.realized_pnl,
		percentRealizedPnl: isFiniteNumber(p.percent_realized_pnl)
			? p.percent_realized_pnl
			: null,
	};
}

function legHash(
	key: StoredLegKey,
	eventSlug: string | null,
	lastEventAtMs: number | null,
	i: LegInputs,
): string {
	return sha256(
		canonicalJson({
			conditionId: key.conditionId,
			tokenId: key.tokenId,
			status: key.status,
			eventSlug,
			lastEventAtMs,
			...i,
		}),
	);
}

/** The calculator leg of typed inputs. Walked and stored legs take the same path. */
function publicLegOf(
	key: StoredLegKey,
	eventSlug: string | null,
	i: LegInputs,
): PublicLeg {
	return {
		condition_id: key.conditionId,
		token_id: key.tokenId,
		event_slug: eventSlug,
		status: key.status,
		avg_price: i.avgPrice,
		total_size: i.totalSize,
		current_size: i.currentSize,
		total_cost_usdc: i.totalCostUsdc,
		entry_fees_usdc: i.entryFeesUsdc ?? undefined,
		realized_pnl: i.realizedPnl,
		percent_realized_pnl: i.percentRealizedPnl,
	};
}

const inputsOfStored = (s: StoredLeg): LegInputs => ({
	avgPrice: s.avgPrice,
	totalSize: s.totalSize,
	currentSize: s.currentSize,
	totalCostUsdc: s.totalCostUsdc,
	entryFeesUsdc: s.entryFeesUsdc,
	realizedPnl: s.realizedPnl,
	percentRealizedPnl: s.percentRealizedPnl,
});

const publicLegOfStored = (s: StoredLeg): PublicLeg =>
	publicLegOf(s, s.eventSlug, inputsOfStored(s));

interface WalkedLeg extends StoredLegKey {
	eventSlug: string | null;
	lastEventAtMs: number | null;
	endDateMs: number | null;
	inputs: LegInputs;
	payloadHash: string;
	stored: StoredLeg | undefined;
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
	/** Stored legs of this status and window that this complete walk did not return. */
	absent: StoredLeg[];
	pages: number;
}

type UnitFailure = { ok: false; reason: WalkIncompleteReason; pages: number };

interface WalletWalk {
	wallet: string;
	/** Catch-up tick: a settled wallet is not walked again; its stored legs stand in. */
	skipped?: boolean;
	runId: string;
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
	/** Stored legs counted but not walked this tick (outside the windows, or tombstoned). */
	retained: StoredLeg[];
	supersededDeletes: StoredLegKey[];
	tombstones: LegTombstone[];
	absentDrops: StoredLegKey[];
}

/** `absent_runs` is a smallint; a leg named by a row can stay absent for days. */
const MAX_ABSENT_RUNS = 1_000;

/** A wallet whose newest attempt has not completed, or whose one-time backfill is still running. */
export function isIncompleteAttempt(run: {
	complete: boolean;
	reason: string | null;
}): boolean {
	return !run.complete || run.reason?.startsWith(BACKFILL_PENDING_PREFIX) === true;
}

/**
 * What a wallet's newest attempt says about the next tick:
 *  - `settled`: its hourly walk is whole (complete, or only its peer was incomplete): do not walk it
 *    again on a catch-up tick;
 *  - `progress`: the next attempt moves forward (a pending backfill, a Gamma remainder, a rate limit,
 *    a spent tick): catch up soon, a bounded number of times;
 *  - `stuck`: the same failure repeats (page cap, bad row, Data API error, a failed write, a dead
 *    tick, a spent request budget): wait for the hourly tick.
 */
export function attemptKind(run: {
	complete: boolean;
	reason: string | null;
}): "settled" | "progress" | "stuck" {
	const reason = run.reason ?? "";
	if (reason.startsWith(BACKFILL_PENDING_PREFIX)) return "progress";
	if (run.complete) return "settled";
	if (reason.startsWith(`${BACKFILL_DONE_PREFIX}peer_walk_incomplete`)) {
		return "settled";
	}
	if (
		reason.startsWith(`${BACKFILL_DONE_PREFIX}gamma_partial`) ||
		reason === "rate_limited" ||
		reason === "tick_deadline"
	) {
		return "progress";
	}
	return "stuck";
}

/** Consecutive incomplete attempts, newest first. */
function incompleteStreak(
	runs: readonly { complete: boolean; reason: string | null }[],
): number {
	let n = 0;
	for (const r of runs) {
		if (!isIncompleteAttempt(r)) break;
		n += 1;
	}
	return n;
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

const sameList = (
	a: readonly unknown[] | null,
	b: readonly unknown[] | null,
): boolean => JSON.stringify(a) === JSON.stringify(b);

function sameResolution(a: StoredResolution, b: StoredResolution): boolean {
	return (
		a.eventSlug === b.eventSlug &&
		a.eventId === b.eventId &&
		a.title === b.title &&
		sameList(a.tokenIds, b.tokenIds) &&
		sameList(a.outcomes, b.outcomes) &&
		sameList(a.payouts, b.payouts) &&
		a.closedTimeMs === b.closedTimeMs &&
		a.eventClosed === b.eventClosed &&
		a.eventClosedTimeMs === b.eventClosedTimeMs
	);
}

function conditionResolutionOf(r: StoredResolution): ConditionResolution {
	const settlePriceByToken: Record<string, number> = {};
	r.tokenIds.forEach((token, i) => {
		settlePriceByToken[token] = r.payouts[i] ?? 0;
	});
	return { closedAtMs: r.closedTimeMs, settlePriceByToken };
}

/** A resolution row from one closed Gamma market, or null while it is not final. */
function storedResolutionOf(market: GammaMarketPayload): StoredResolution | null {
	const resolution = resolutionFromGamma(market);
	const lists = gammaTokenLists(market);
	if (!resolution || !lists) return null;
	const ev = market.events?.[0];
	const slug =
		ev && typeof ev.slug === "string" && ev.slug !== "" ? ev.slug : null;
	const state = slug && ev ? eventResolutionFromGamma(ev) : null;
	return {
		conditionId: String(market.conditionId).toLowerCase(),
		eventSlug: slug,
		eventId:
			ev && ev.id !== null && ev.id !== undefined ? String(ev.id) : null,
		title:
			typeof market.question === "string" && market.question !== ""
				? market.question
				: null,
		tokenIds: lists.tokenIds,
		outcomes: lists.outcomes,
		payouts: lists.tokenIds.map((t) => resolution.settlePriceByToken[t] ?? 0),
		closedTimeMs: resolution.closedAtMs,
		eventClosed: state ? state.closed : null,
		eventClosedTimeMs: state ? state.closedAtMs : null,
	};
}

/**
 * Event state by market key: closed when any stored condition of the event says so; open when
 * Gamma said so and none closed it; absent when Gamma sent no event (unresolved, never a guess).
 */
function eventsOf(
	resolutions: Iterable<StoredResolution>,
): Map<string, EventResolution> {
	const events = new Map<string, EventResolution>();
	for (const r of resolutions) {
		if (!r.eventSlug || r.eventClosed === null) continue;
		const prior = events.get(r.eventSlug);
		if (r.eventClosed !== true) {
			if (!prior) events.set(r.eventSlug, { closed: false, closedAtMs: null });
			continue;
		}
		events.set(r.eventSlug, {
			closed: true,
			closedAtMs:
				prior?.closed !== true || prior.closedAtMs == null
					? r.eventClosedTimeMs
					: Math.max(prior.closedAtMs, r.eventClosedTimeMs ?? 0),
		});
	}
	return events;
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
	const random = deps.random ?? Math.random;
	/** 429 waits spent in one wallet walk. */
	const walkWaits = new Map<string, number>();
	const log = deps.logger.child({ component: "market-delta-writer" });
	const startedAtMs = clock();
	const deadlineMs = startedAtMs + limits.tickLimitMs;
	const nowSec = Math.floor(startedAtMs / 1000);
	const overDeadline = (): boolean =>
		clock() >= deadlineMs || deps.signal?.aborted === true;

	const pairs = await deps.store.listPairs();
	if (pairs.length === 0)
		return { skipped: "no_pairs", wallets: [], gammaCalls: 0 };

	// Small wallets first: ours before the targets, so the rate-limit cooldown that a whale walk
	// (RN1 is about 50 pages) leaves behind cannot starve our own small walk.
	const targets = [...new Set(pairs.map((p) => p.targetWallet))].sort();
	const ours = [...new Set(pairs.map((p) => p.ourWallet))]
		.filter((w) => !targets.includes(w))
		.sort();
	const wallets = [...ours, ...targets];

	// Catch-up, bounded. A wallet whose newest attempt made progress (a pending backfill, a Gamma
	// remainder, a rate limit) is caught up on the short gap, at most `catchUpMaxAttempts` incomplete
	// attempts in a row; a wallet that repeats one failure waits for the hourly tick.
	const history = await deps.store.latestRuns(wallets, limits.catchUpMaxAttempts);
	const runsOf = (w: string) => history.filter((h) => h.walletAddress === w);
	const streakBefore = new Map<string, number>();
	const catchUpWallets = new Set<string>();
	for (const w of wallets) {
		const mine = runsOf(w);
		streakBefore.set(w, incompleteStreak(mine));
		const newestRun = mine[0];
		if (!newestRun || attemptKind(newestRun) !== "progress") continue;
		if ((streakBefore.get(w) ?? 0) >= limits.catchUpMaxAttempts) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
					phase: "catchup_exhausted",
					wallet: w,
					attempts: streakBefore.get(w),
					reason: newestRun.reason,
				},
				"market-delta catch-up exhausted; back to the hourly tick",
			);
			continue;
		}
		catchUpWallets.add(w);
	}
	const catchUpBefore = catchUpWallets.size > 0;
	const newest = await deps.store.newestRunStartedAtMs();
	const gapMs = catchUpBefore ? limits.catchUpGapMs : limits.minTickGapMs;
	if (newest !== null && startedAtMs - newest < gapMs) {
		return {
			skipped: "ran_recently",
			wallets: [],
			gammaCalls: 0,
			catchUp: catchUpBefore,
		};
	}
	// The hourly request budget of the whole writer. Once it is spent, wait for the next hour.
	const requestsLastHour = await deps.store.requestsSince(
		startedAtMs - 60 * 60_000,
	);
	if (requestsLastHour >= limits.hourlyRequestBudget) {
		log.info(
			{
				event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
				phase: "budget_spent",
				requests_last_hour: requestsLastHour,
				budget: limits.hourlyRequestBudget,
			},
			"market-delta request budget spent; waiting for the next hour",
		);
		return { skipped: "budget_spent", wallets: [], gammaCalls: 0, catchUp: false };
	}
	/** Data API requests used by this tick (pages, retries, event reads), across wallets. */
	let usedRequests = 0;
	const requestsByWallet = new Map<string, number>();
	const spend = (wallet: string): void => {
		usedRequests += 1;
		requestsByWallet.set(wallet, (requestsByWallet.get(wallet) ?? 0) + 1);
	};
	const budgetSpent = (): boolean =>
		requestsLastHour + usedRequests >= limits.hourlyRequestBudget;
	// On a catch-up tick only the wallets that are not settled walk; a settled wallet stands in
	// with its stored legs. A wallet with no run yet always walks.
	const skipWalk = new Set<string>();
	if (catchUpBefore) {
		for (const w of wallets) {
			const newestRun = runsOf(w)[0];
			if (newestRun && attemptKind(newestRun) === "settled") skipWalk.add(w);
		}
	}

	/** Run rows opened and not yet closed. A throw closes each as `tick_error`. */
	const openRuns = new Map<string, RunRecord>();
	try {
		return await runTick();
	} catch (err) {
		for (const run of openRuns.values()) {
			try {
				await deps.store.writeRunOnly({
					...run,
					complete: false,
					reason: "tick_error",
					endedAtMs: clock(),
				});
			} catch {
				// The store itself is down; `abandoned` retention closes the row later.
			}
		}
		log.warn(
			{
				event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
				phase: "tick_error",
				open_runs: openRuns.size,
				...safeErrorDimensions(err),
			},
			"market-delta tick failed",
		);
		throw err;
	}

	async function runTick(): Promise<MarketDeltaTickResult> {
		// ── step 2: walk each distinct wallet once ────────────────────────────────
		const walks = new Map<string, WalletWalk>();
		// A run left `running` by a dead process is closed first, even on a tick that ends early.
		let abandonedRuns = 0;
		try {
			abandonedRuns = await deps.store.abandonStaleRuns(
				startedAtMs - limits.abandonRunMs,
			);
		} catch (err) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
					phase: "abandon_failed",
					...safeErrorDimensions(err),
				},
				"market-delta abandon of stale runs failed",
			);
		}
		// Every wallet's run row exists before the first request, all with the tick's start time,
		// so a tick that never ends is visible for each wallet and the minimum tick gap counts
		// from the tick start.
		const hourlyClosedStart = nowSec - limits.closedWindowDays * DAY_S;
		for (const wallet of wallets) {
			if (skipWalk.has(wallet)) continue;
			const opened: RunRecord = {
				id: newId(),
				walletAddress: wallet,
				calculatorVersion: MARKET_DELTA_V2_VERSION,
				windowStartMs: hourlyClosedStart * 1000,
				windowEndMs: nowSec * 1000,
				startedAtMs,
				endedAtMs: null,
				complete: false,
				reason: RUN_OPEN_REASON,
				pages: 0,
				requests: 0,
				changedLegs: 0,
				changedRows: 0,
				stuckEvents: 0,
				tombstonedLegs: 0,
				absentLegs: 0,
				droppedLegs: 0,
				resolutionDisagreements: 0,
			};
			await deps.store.openRun(opened);
			openRuns.set(wallet, opened);
		}
		for (const wallet of wallets) {
			walks.set(
				wallet,
				skipWalk.has(wallet) ? settledWalk(wallet) : await walkWallet(wallet),
			);
		}

		const completeWallets = wallets.filter((w) => walks.get(w)?.complete);

		// ── step 2b: stored legs of the touched markets complete each wallet's book ──
		const touchedMarkets = new Set<string>();
		for (const w of completeWallets) {
			const walk = walks.get(w) as WalletWalk;
			for (const leg of walk.legs.values()) {
				touchedMarkets.add(marketKeyOf(leg.leg));
			}
			// A leg this complete walk did not return changes its market: recompute it.
			for (const unit of walk.units) {
				for (const s of unit.absent) touchedMarkets.add(s.eventSlug || s.conditionId);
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
		// A calculator version bump: markets that hold only an older row rejoin, in bounded batches.
		let rebuildMarkets = 0;
		for (const o of [...new Set(pairs.map((p) => p.ourWallet))]) {
			if (!completeWallets.includes(o)) continue;
			for (const market of await deps.store.loadRebuildMarkets(
				o,
				MARKET_DELTA_V2_VERSION,
				limits.rebuildMarketsPerTick,
			)) {
				if (!touchedMarkets.has(market)) rebuildMarkets += 1;
				touchedMarkets.add(market);
			}
		}
		const effective = new Map<string, EffectiveLegs>();
		for (const w of completeWallets) {
			const walk = walks.get(w) as WalletWalk;
			const stored = await deps.store.loadStoredLegsForMarkets(w, [
				...touchedMarkets,
			]);
			const absentByKey = new Map<string, StoredLeg>();
			for (const unit of walk.units) {
				for (const s of unit.absent) absentByKey.set(legKey(s), s);
			}
			const walkedTokens = new Set<string>();
			for (const leg of walk.legs.values()) {
				walkedTokens.add(`${leg.conditionId}|${leg.tokenId}`);
			}
			const retained: StoredLeg[] = [];
			const supersededDeletes: StoredLegKey[] = [];
			const tombstones: LegTombstone[] = [];
			const absentDrops: StoredLegKey[] = [];
			const handled = new Set<string>();
			// A leg that a finished row names must not vanish on a vendor glitch that looks complete.
			const absentMarkets = [
				...new Set([...absentByKey.values()].map((s) => s.eventSlug || s.conditionId)),
			];
			const referenced =
				absentMarkets.length > 0
					? await deps.store.loadReferencedMarkets(w, absentMarkets)
					: new Set<string>();
			const consider = (s: StoredLeg): void => {
				const key = legKey(s);
				if (handled.has(key)) return;
				handled.add(key);
				if (walk.legs.has(key)) return;
				// A walked leg of another status on the same token replaced this one: evidence.
				if (walkedTokens.has(`${s.conditionId}|${s.tokenId}`)) {
					supersededDeletes.push(s);
					return;
				}
				if (absentByKey.has(key)) {
					const next = Math.min(s.absentRuns + 1, MAX_ABSENT_RUNS);
					const since = s.absentSinceMs ?? startedAtMs;
					const named = referenced.has(s.eventSlug || s.conditionId);
					// Unnamed leg: 3 complete absences. Named by a finished row: also 24 hours of
					// absence. A redeem (a walked leg of another status) is handled above.
					if (
						next >= limits.absentDropRuns &&
						(!named || startedAtMs - since >= limits.absentNamedLegMs)
					) {
						absentDrops.push(s);
						return;
					}
					tombstones.push({
						conditionId: s.conditionId,
						tokenId: s.tokenId,
						status: s.status,
						absentRuns: next,
						absentSinceMs: since,
					});
				}
				retained.push(s);
			};
			for (const s of stored) consider(s);
			// An absent leg of a market no walked leg touched is already in `touchedMarkets`.
			for (const s of absentByKey.values()) consider(s);
			const legs: PublicLeg[] = [
				...[...walk.legs.values()].map((l) => l.leg),
				...retained.map(publicLegOfStored),
			];
			effective.set(w, {
				legs,
				retained,
				supersededDeletes,
				tombstones,
				absentDrops,
			});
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

		// ── step 3: resolve through Gamma, newest first, saving as it goes ────────
		const seenConditions = new Set<string>();
		const endHint = new Map<string, number | null>(); // condition -> end_date ordering hint
		const hint = (c: string, endDateMs: number | null) => {
			const prior = endHint.get(c);
			if (prior === undefined || (prior === null && endDateMs !== null)) {
				endHint.set(c, endDateMs);
			}
		};
		for (const w of completeWallets) {
			const walk = walks.get(w) as WalletWalk;
			for (const leg of walk.legs.values()) {
				seenConditions.add(leg.conditionId);
			}
			for (const s of effective.get(w)?.retained ?? []) {
				seenConditions.add(s.conditionId);
			}
		}
		/** Every stored or fresh resolution of the conditions this tick touches. */
		const resByCondition = new Map<string, StoredResolution>();
		for (const r of await deps.store.loadResolutions([...seenConditions])) {
			resByCondition.set(r.conditionId, r);
		}
		let events = eventsOf(resByCondition.values());
		const eventKnownClosed = (slug: string | null): boolean =>
			!slug || events.get(slug)?.closed === true;
		for (const w of completeWallets) {
			const walk = walks.get(w) as WalletWalk;
			for (const leg of walk.legs.values()) {
				if (
					!resByCondition.has(leg.conditionId) ||
					!eventKnownClosed(leg.eventSlug)
				) {
					hint(leg.conditionId, leg.endDateMs);
				}
			}
			for (const s of effective.get(w)?.retained ?? []) {
				if (!resByCondition.has(s.conditionId) || !eventKnownClosed(s.eventSlug)) {
					hint(s.conditionId, null);
				}
			}
		}
		const eventIds = new Map<string, string>();
		for (const r of resByCondition.values()) {
			if (r.eventSlug && r.eventId) eventIds.set(r.eventSlug, r.eventId);
		}
		let gammaCalls = 0;
		let gammaError = false;
		const pendingSave = new Map<string, StoredResolution>();
		/** Resolutions written or rewritten this tick (the only ones checked against the outcomes store). */
		const changedResolutions = new Map<string, StoredResolution>();
		const flush = async (): Promise<void> => {
			if (pendingSave.size === 0) return;
			const batch = [...pendingSave.values()];
			pendingSave.clear();
			await deps.store.upsertResolutions(batch);
		};
		// Newest first: the windows the KPI reads (1W, 1M) fill before the old tail.
		const askIds = [...endHint.entries()]
			.sort(
				(a, b) =>
					(b[1] ?? Number.NEGATIVE_INFINITY) -
						(a[1] ?? Number.NEGATIVE_INFINITY) || a[0].localeCompare(b[0]),
			)
			.map(([id]) => id);
		let asked = 0;
		for (let i = 0; i < askIds.length; i += limits.gammaBatchSize) {
			if (overDeadline() || gammaCalls >= limits.gammaMaxCalls) break;
			const batch = askIds.slice(i, i + limits.gammaBatchSize);
			try {
				const markets = await deps.gamma.listClosedMarkets(batch, deps.signal);
				gammaCalls += 1;
				asked += batch.length;
				for (const market of markets) {
					const fresh = storedResolutionOf(market);
					if (!fresh) continue;
					const prior = resByCondition.get(fresh.conditionId);
					resByCondition.set(fresh.conditionId, fresh);
					if (!prior || !sameResolution(prior, fresh)) {
						pendingSave.set(fresh.conditionId, fresh);
						changedResolutions.set(fresh.conditionId, fresh);
					}
					if (fresh.eventSlug && fresh.eventId) {
						eventIds.set(fresh.eventSlug, fresh.eventId);
					}
				}
			} catch (err) {
				gammaCalls += 1;
				gammaError = true;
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
			if (gammaCalls % limits.gammaFlushEvery === 0) await flush();
			await sleep(limits.gammaGapMs);
		}
		await flush();
		const gammaRemaining = askIds.length - asked;
		// Two stores answer 'what did this condition pay' for different readers: Gamma's
		// `poly_market_resolutions` (the delta calculator only) and `poly_market_outcomes` (the
		// held-position lifecycle and chain/CLOB state). Gamma wins for the delta rows; the
		// lifecycle store keeps what its own writers wrote. A disagreement is logged, never
		// reconciled by a write, so a human or the lifecycle owner can look at it.
		let resolutionDisagreements = 0;
		const disagreeingConditions = new Set<string>();
		if (changedResolutions.size > 0) {
			try {
				const outcomes = await deps.store.loadOutcomePayouts([
					...changedResolutions.keys(),
				]);
				for (const o of outcomes) {
					const r = changedResolutions.get(o.conditionId);
					if (!r || o.payout === null) continue;
					const i = r.tokenIds.indexOf(o.tokenId);
					const gammaPayout = r.payouts[i];
					if (i < 0 || gammaPayout === undefined) continue;
					if (Math.abs(gammaPayout - o.payout) <= 0.001) continue;
					resolutionDisagreements += 1;
					disagreeingConditions.add(o.conditionId);
					if (resolutionDisagreements <= limits.disagreementSampleLimit) {
						log.warn(
							{
								event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
								phase: "resolution_disagreement",
								condition_id: o.conditionId,
								token_id: o.tokenId,
								gamma_payout: gammaPayout,
								outcomes_payout: o.payout,
								winner: "gamma_for_delta_rows",
							},
							"market-delta resolution disagrees with poly_market_outcomes",
						);
					}
				}
			} catch (err) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
						phase: "disagreement_check_failed",
						...safeErrorDimensions(err),
					},
					"market-delta outcome comparison failed",
				);
			}
		}
		events = eventsOf(resByCondition.values());
		const resolutions = new Map<string, ConditionResolution>();
		for (const [c, r] of resByCondition) {
			resolutions.set(c, conditionResolutionOf(r));
		}

		// ── step 4: rows (stuck-event fallback reads the OPEN legs of the event) ──
		const openCache = new Map<string, { hasOpen: boolean; pages: number }>();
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
				if (
					overDeadline() ||
					pages >= limits.openReadMaxPages ||
					budgetSpent()
				) {
					hasOpen = true; // a capped, cut-off or unaffordable read is unknown, so open
					break;
				}
				await deps.dataApi.yieldToForeground?.(deps.signal);
				spend(wallet);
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
			return hasOpen;
		}

		interface PairRows {
			pair: MarketDeltaPair;
			rows: RowUpsert[];
			stuck: number;
			invalid: number;
		}
		const pairRows: PairRows[] = [];
		const tickHealthy = completeWallets.length === wallets.length;
		// A row exists only when every touched condition resolved, so a Gamma pass that was
		// capped, cut off or failed still yields the rows of the markets that did resolve.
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

		// ── steps 5 and 6: change-only, write-only, one transaction per wallet ────
		const results: WalletRefreshResult[] = [];
		const bothComplete = (pair: MarketDeltaPair): boolean =>
			walks.get(pair.ourWallet)?.complete === true &&
			walks.get(pair.targetWallet)?.complete === true;
		const gammaReason: string | null = gammaError
			? "gamma_unavailable"
			: gammaRemaining > 0
				? `gamma_partial:${gammaRemaining}`
				: null;

		// Rows are written by the run of our wallet. When a catch-up tick did not walk our wallet,
		// the walked target's run writes them instead.
		const ownerOf = (pair: MarketDeltaPair): string =>
			skipWalk.has(pair.ourWallet) ? pair.targetWallet : pair.ourWallet;

		for (const wallet of wallets) {
			const walk = walks.get(wallet) as WalletWalk;
			if (walk.skipped) continue;
			const runId = walk.runId;
			const stuckEvents = pairRows
				.filter((p) => ownerOf(p.pair) === wallet)
				.reduce((n, p) => n + p.stuck, 0);
			const eff = effective.get(wallet);
			const finishRun = (
				complete: boolean,
				reason: string | null,
				counts: {
					changedLegs: number;
					changedRows: number;
					tombstonedLegs: number;
					absentLegs: number;
					droppedLegs: number;
					resolutionDisagreements: number;
				},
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
				requests: requestsByWallet.get(wallet) ?? 0,
				stuckEvents,
				...counts,
			});
			const zero = {
				changedLegs: 0,
				changedRows: 0,
				tombstonedLegs: 0,
				absentLegs: 0,
				droppedLegs: 0,
				resolutionDisagreements: 0,
			};

			if (!walk.complete || !eff) {
				const run = finishRun(false, walk.reason, zero);
				await deps.store.writeRunOnly(run);
				openRuns.delete(wallet);
				results.push(summary(run));
				continue;
			}

			const legUpserts: LegUpsert[] = [];
			for (const leg of walk.legs.values()) {
				const s = leg.stored;
				// Written when new, when an input changed, or when an absence ended.
				if (!s || s.payloadHash !== leg.payloadHash || s.absentRuns > 0) {
					legUpserts.push({
						conditionId: leg.conditionId,
						tokenId: leg.tokenId,
						status: leg.status,
						eventSlug: leg.eventSlug,
						lastEventAtMs: leg.lastEventAtMs,
						...leg.inputs,
						payloadHash: leg.payloadHash,
					});
				}
			}
			const legDeletes: StoredLegKey[] = [
				...eff.absentDrops,
				...eff.supersededDeletes,
			];
			const tombstonedLegs = eff.tombstones.filter(
				(t) => t.absentRuns === 1,
			).length;

			const rows: RowUpsert[] = [];
			let invalidRows = 0;
			for (const pr of pairRows) {
				if (ownerOf(pr.pair) !== wallet || !bothComplete(pr.pair)) continue;
				const existing = existingByOur.get(pr.pair.ourWallet);
				invalidRows += pr.invalid;
				for (const row of pr.rows) {
					const prior = existing?.get(`${row.targetWallet}|${row.market}`);
					if (!prior || prior.rowHash !== row.rowHash) rows.push(row);
				}
			}

			// Rows depend on the hourly windows (CLOSED 9 days, REDEEMABLE 30 days) of both wallets,
			// not on the one-time backfill. A run whose hourly windows and Gamma pass are whole is
			// complete even while the backfill is pending; its reason keeps the resume cursor.
			const backfillPending =
				!walk.backfillDoneAfter && walk.backfillCursorAfter !== null;
			const incomplete =
				gammaReason ?? (!tickHealthy ? "peer_walk_incomplete" : null);
			const complete = incomplete === null;
			const reason: string | null = backfillPending
				? `${BACKFILL_PENDING_PREFIX}${walk.backfillCursorAfter}`
				: incomplete
					? `${BACKFILL_DONE_PREFIX}${incomplete}`
					: null;
			const counts = {
				changedLegs: legUpserts.length + eff.tombstones.length,
				changedRows: rows.length,
				tombstonedLegs,
				absentLegs: eff.tombstones.length,
				droppedLegs: eff.absentDrops.length,
				// The disagreeing conditions that this wallet's legs touch.
				resolutionDisagreements: [
					...new Set([
						...[...walk.legs.values()].map((l) => l.conditionId),
						...eff.retained.map((l) => l.conditionId),
					]),
				].filter((c) => disagreeingConditions.has(c)).length,
			};
			const run = finishRun(complete, reason, counts);
			try {
				await deps.store.writeWallet({
					run,
					runId,
					walletAddress: wallet,
					legUpserts,
					legTombstones: eff.tombstones,
					legDeletes,
					rows,
				});
				openRuns.delete(wallet);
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
				const failed = finishRun(false, "write_failed", zero);
				try {
					await deps.store.writeRunOnly(failed);
					openRuns.delete(wallet);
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
			results.push({
				...summary(run),
				invalidRows,
			});
		}

		// ── retention: bounded, by reference, never aborts the tick ───────────────
		let retention: RetentionCounts | undefined;
		let retentionMs: number | null = null;
		const retentionStarted = clock();
		if (!overDeadline()) {
			try {
				const total: RetentionCounts = {
					abandonedRuns,
					supersededRows: 0,
					unreferencedLegs: 0,
					orphanResolutions: 0,
					unresolvedLegs: 0,
					expiredRuns: 0,
				};
				for (let i = 0; i < limits.retentionMaxBatches; i += 1) {
					const part = await deps.store.retain({
						nowMs: clock(),
						calculatorVersion: MARKET_DELTA_V2_VERSION,
						wallets: completeWallets,
						batch: limits.retentionBatch,
						eventClosedBeforeMs:
							clock() - limits.unreferencedLegGraceDays * DAY_MS,
						eventClosedAfterMs:
							clock() -
							(limits.unreferencedLegGraceDays + limits.retentionBandDays) *
								DAY_MS,
						unresolvedLegBeforeMs: clock() - limits.unresolvedLegDays * DAY_MS,
						unresolvedLegAfterMs:
							clock() -
							(limits.unresolvedLegDays + limits.unresolvedBandDays) * DAY_MS,
						supersededRowsBeforeMs:
							clock() - limits.supersededRowDays * DAY_MS,
						runsBeforeMs: clock() - limits.runRetentionDays * DAY_MS,
					});
					total.supersededRows += part.supersededRows;
					total.unreferencedLegs += part.unreferencedLegs;
					total.orphanResolutions += part.orphanResolutions;
					total.unresolvedLegs += part.unresolvedLegs;
					total.expiredRuns += part.expiredRuns;
					const full = [
						part.supersededRows,
						part.unreferencedLegs,
						part.orphanResolutions,
						part.unresolvedLegs,
						part.expiredRuns,
					].some((n) => n >= limits.retentionBatch);
					if (!full || overDeadline()) break;
				}
				retention = total;
				retentionMs = clock() - retentionStarted;
				log.info(
					{
						event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
						phase: "retention",
						duration_ms: retentionMs,
						abandoned_runs: total.abandonedRuns,
						superseded_rows: total.supersededRows,
						unreferenced_legs: total.unreferencedLegs,
						orphan_resolutions: total.orphanResolutions,
						unresolved_legs: total.unresolvedLegs,
						expired_runs: total.expiredRuns,
					},
					"market-delta retention",
				);
			} catch (err) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
						phase: "retention_failed",
						...safeErrorDimensions(err),
					},
					"market-delta retention failed",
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
					tombstoned_legs: r.tombstonedLegs,
					absent_legs: r.absentLegs,
					dropped_legs: r.droppedLegs,
					resolution_disagreements: r.resolutionDisagreements,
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
				gamma_remaining: gammaRemaining,
				resolution_disagreements: resolutionDisagreements,
				rebuild_markets: rebuildMarkets,
				retention_ms: retentionMs,
				duration_ms: clock() - startedAtMs,
			},
			"market-delta tick finished",
		);
		// Catch up again soon only for a wallet whose attempt made progress and has not used up its
		// attempts; otherwise the hourly tick. Log the wallet that used them up.
		let catchUpAfter = false;
		for (const r of results) {
			if (attemptKind(r) !== "progress") continue;
			const attempts = (streakBefore.get(r.wallet) ?? 0) + 1;
			if (attempts >= limits.catchUpMaxAttempts) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
						phase: "catchup_exhausted",
						wallet: r.wallet,
						attempts,
						reason: r.reason,
					},
					"market-delta catch-up exhausted; back to the hourly tick",
				);
			} else {
				catchUpAfter = true;
			}
		}
		return {
			skipped: null,
			wallets: results,
			catchUp: catchUpAfter,
			gammaCalls,
			gammaRemaining,
			resolutionDisagreements,
			...(retention ? { retention } : {}),
		};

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
				tombstonedLegs: run.tombstonedLegs,
				absentLegs: run.absentLegs,
				droppedLegs: run.droppedLegs,
				resolutionDisagreements: run.resolutionDisagreements,
				durationMs: (run.endedAtMs ?? run.startedAtMs) - run.startedAtMs,
			};
		}
	}

	/** A catch-up tick does not walk a settled wallet: its stored legs stand in, and it gets no run row. */
	function settledWalk(wallet: string): WalletWalk {
		return {
			wallet,
			skipped: true,
			runId: "",
			startedAtMs,
			complete: true,
			reason: null,
			pages: 0,
			openPages: 0,
			windowStartSec: nowSec,
			windowEndSec: nowSec,
			units: [],
			legs: new Map(),
			backfillCursorBefore: null,
			backfillCursorAfter: null,
			backfillDoneAfter: true,
		};
	}

	async function walkUnit(
		wallet: string,
		unit: WalkUnit,
	): Promise<UnitWalk | UnitFailure> {
		const stored = new Map<string, StoredLeg>();
		for (const s of await deps.store.loadLegs(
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
		let pageRetries = 0;
		for (;;) {
			if (overDeadline()) return { ok: false, reason: "tick_deadline", pages };
			if (pages >= unit.maxPages)
				return { ok: false, reason: "page_cap", pages };
			if (budgetSpent()) return { ok: false, reason: "request_budget", pages };
			// Give way to mirror reads before every request.
			await deps.dataApi.yieldToForeground?.(deps.signal);
			let page: Awaited<ReturnType<DataApiPositionsPort["listPage"]>>;
			spend(wallet);
			try {
				page = await deps.dataApi.listPage(wallet, {
					status: unit.status,
					start: unit.startSec,
					end: unit.endSec,
					cursor,
					signal: deps.signal,
				});
			} catch (err) {
				// A 429 (or the shared cooldown that follows one) is a wait, not the end of the walk:
				// wait out the shared cooldown plus jitter, then ask for the same page again, at most
				// `rateLimitPageRetries` times for this page and `rateLimitMaxWaits` in this walk.
				if (
					isRateLimit(err) &&
					pageRetries < limits.rateLimitPageRetries &&
					(walkWaits.get(wallet) ?? 0) < limits.rateLimitMaxWaits &&
					!overDeadline()
				) {
					pageRetries += 1;
					walkWaits.set(wallet, (walkWaits.get(wallet) ?? 0) + 1);
					await sleep(rateLimitWaitMs(err, limits, random));
					continue;
				}
				return {
					ok: false,
					reason: isRateLimit(err) ? "rate_limited" : "data_api_error",
					pages,
				};
			}
			pageRetries = 0;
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
				const inputs = inputsOf(p);
				if (inputs === null) return { ok: false, reason: "bad_row", pages };
				const conditionId = p.condition_id.toLowerCase();
				const key = legKey({
					conditionId,
					tokenId: p.token_id,
					status: unit.status,
				});
				const eventSlug = p.event_slug || null;
				const lastEventAtMs =
					typeof p.last_event_at === "number" ? p.last_event_at * 1000 : null;
				const endDateMs = p.end_date ? Date.parse(p.end_date) : Number.NaN;
				const legKeyOf: StoredLegKey = {
					conditionId,
					tokenId: p.token_id,
					status: unit.status,
				};
				// Last read wins: a moving sort can return a row twice.
				legs.set(key, {
					...legKeyOf,
					eventSlug,
					lastEventAtMs,
					endDateMs: Number.isFinite(endDateMs) ? endDateMs : null,
					inputs,
					payloadHash: legHash(legKeyOf, eventSlug, lastEventAtMs, inputs),
					stored: stored.get(key),
					leg: publicLegOf(legKeyOf, eventSlug, inputs),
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
		const absent: StoredLeg[] = [];
		for (const [key, s] of stored) {
			if (!legs.has(key)) absent.push(s);
		}
		return { ok: true, unit, legs, absent, pages };
	}

	async function walkWallet(wallet: string): Promise<WalletWalk> {
		const horizonSec = nowSec - limits.backfillDays * DAY_S;
		const hourlyClosedStart = nowSec - limits.closedWindowDays * DAY_S;
		const marker = await deps.store.latestBackfillMarker(wallet);
		let cursorBefore: number | null;
		let backfillDone: boolean;
		// A run can be complete (its hourly windows were read) and still carry a pending backfill, so
		// the reason decides before the flag does.
		if (marker?.reason?.startsWith(BACKFILL_PENDING_PREFIX)) {
			const parsed = Number(
				marker.reason.slice(BACKFILL_PENDING_PREFIX.length),
			);
			cursorBefore = Number.isFinite(parsed) ? parsed : hourlyClosedStart;
			backfillDone = false;
		} else if (
			marker?.complete ||
			marker?.reason?.startsWith(BACKFILL_DONE_PREFIX)
		) {
			cursorBefore = null;
			backfillDone = true;
		} else {
			cursorBefore = hourlyClosedStart;
			backfillDone = false;
		}
		const walk: WalletWalk = {
			wallet,
			runId: (openRuns.get(wallet) as RunRecord).id,
			startedAtMs,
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
}

/** The wait before a retry: the cooldown the client reports, kept inside the configured bounds. */
function rateLimitWaitMs(
	err: unknown,
	limits: MarketDeltaWriterLimits,
	random: () => number,
): number {
	const hinted = (err as { retryAfterMs?: unknown }).retryAfterMs;
	const ms = typeof hinted === "number" && Number.isFinite(hinted) ? hinted : 0;
	// The cooldown the client reports, plus jitter so the retry does not land with a herd.
	return (
		Math.min(
			Math.max(ms, limits.rateLimitMinWaitMs),
			limits.rateLimitMaxWaitMs,
		) + Math.floor(random() * 1_000)
	);
}

function isRateLimit(err: unknown): boolean {
	return (
		err instanceof PolyDataApiRateLimitedError ||
		(typeof err === "object" &&
			err !== null &&
			(err as { status?: unknown }).status === 429)
	);
}
