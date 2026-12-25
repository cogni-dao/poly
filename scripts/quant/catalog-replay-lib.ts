// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Direct Nautilus AccountEngine catalog replay driver core (task.1791071267).
 *
 * Drives base + challenger maker configs in ONE single forward pass over a
 * `PAPER_FEED=catalog` paper-trader sidecar using isolated per-arm
 * `account_id`s (`arm-0`, `arm-1`, ...). All matching, queue position,
 * post-only refusal, cash checks, and fees come from NautilusTrader inside the
 * sidecar; this module only steps the simulated clock, runs the real
 * `planTwoSidedQuotes` planner, tracks rolling 5 s book history and fill
 * deltas, and formats results using `planner-replay-lib.ts` helpers.
 *
 * A replay may CHOOSE an experiment; it never JUDGES a preset.
 */

import type {
	MarketMakerAccountFacts,
	MarketMakerBookFrame,
	MarketMakerConfig,
	MarketMakerGameState,
	MarketMakerHoldingLot,
	MarketMakerOwnOrder,
	MarketMakerTokenFacts,
} from "../../app/src/features/algorithms/market-maker/planner/plan";
import {
	BOOK_WINDOW_MS,
	DEFAULT_REPLAY_OPTIONS,
	type EventNet,
	eventNet,
	type MarketResult,
	type ReplayFill,
	type ReplayPlanner,
	type ReplayResult,
	replayWarnings,
} from "./planner-replay-lib";

export const REPLAY_CHOOSES_NEVER_JUDGES =
	"REPLAY: CHOOSES AN EXPERIMENT, NEVER JUDGES A PRESET";

const MID_MAX_SPREAD = 0.1;
const HISTORY_LIMIT_MAX = 500;
const EPS = 1e-9;

export interface CatalogReplayTokenMeta {
	readonly tokenId: string;
	readonly outcome: string;
	/** Exact `BinaryOption.outcome` string from the tape (avoids Gamma wording mismatch on `_leg()`). */
	readonly tapeOutcome?: string;
}

export interface CatalogReplayTickChange {
	readonly atMs: number;
	readonly tickSize: number;
}

export interface CatalogReplayMarketMeta {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string;
	readonly question: string | null;
	readonly gameStartTime: string | null;
	readonly endDateIso: string | null;
	readonly tickSize: number;
	readonly minOrderShares: number;
	readonly minOrderUsdc: number | null;
	readonly winnerTokenId: string | null;
	readonly tokens: readonly [CatalogReplayTokenMeta, CatalogReplayTokenMeta];
	readonly feeRateBps?: number | null;
	readonly negRisk?: boolean;
	readonly acceptingOrders?: boolean;
	readonly closed?: boolean;
	readonly endedAtMs?: number | null;
	readonly tickChanges?: readonly CatalogReplayTickChange[];
}

export interface CatalogReplayMeta {
	readonly startMs: number | null;
	readonly endMs: number | null;
	readonly markets: readonly CatalogReplayMarketMeta[];
}

export interface CatalogAdvanceResponse {
	readonly now_ns: number;
	/** Exact decimal `now_ns` text extracted before `JSON.parse` (avoids float64 ULP loss above 2^53). */
	readonly now_ns_str?: string;
	readonly boot_id: string;
	readonly exhausted: boolean;
	readonly instrument_updates: number;
	readonly book_resets: number;
	readonly tape_gap_count: number;
	readonly read_error_count: number;
	/** Deterministic 12-hex boot id from `X-Paper-Boot-Id` header (distinguishes same-root restarts). */
	readonly paperBootId?: string | null;
}

export interface CatalogBookSnapshot {
	readonly bid: number | null;
	readonly ask: number | null;
	readonly bid_size: number | null;
	readonly ask_size: number | null;
	readonly bid_depth_2c?: number | null;
	readonly epoch: number;
}

function stripBidDepth(hist: MarketMakerBookFrame[]): void {
	for (let i = 0; i < hist.length; i += 1) {
		const frame = hist[i] as MarketMakerBookFrame;
		if (frame.bidDepthWithin2c !== undefined) {
			hist[i] = {
				bestBid: frame.bestBid,
				bestAsk: frame.bestAsk,
				observedAtMs: frame.observedAtMs,
			};
		}
	}
}

export interface CatalogStateResponse {
	readonly now_ns: number;
	/** Exact decimal `now_ns` text extracted before `JSON.parse` (avoids float64 ULP loss above 2^53). */
	readonly now_ns_str?: string;
	readonly boot_id: string;
	readonly exhausted: boolean;
	readonly subscribed: readonly string[];
	readonly books: Readonly<Record<string, CatalogBookSnapshot>>;
	readonly paperBootId?: string | null;
}

export interface PlaceMakerRequest {
	readonly account_id: string;
	readonly starting_balance_usdc: number;
	readonly client_order_id: string;
	readonly market_id: string;
	readonly token_id: string;
	readonly maker_post_only: true;
	readonly outcome: string;
	readonly side: "BUY";
	readonly size_usdc: number;
	readonly limit_price: number;
	readonly attributes: {
		readonly token_id: string;
		readonly orderType: "GTC";
		readonly placement: "limit";
	};
}

export interface PaperOrderReceipt {
	readonly order_id: string;
	readonly client_order_id: string;
	readonly status: string;
	readonly filled_size_usdc: number;
	readonly fill_price?: number;
	readonly total_shares?: number;
	readonly fees_usdc?: number;
	readonly submitted_at: string;
	readonly bootId?: string;
	readonly attributes: {
		readonly tokenId?: string;
		readonly price?: number;
		readonly originalSize?: number;
		readonly sizeMatched?: number;
		readonly side?: string;
		readonly outcome?: string;
		readonly maker_rebate_usdc?: number;
		readonly [k: string]: unknown;
	};
}

export interface PaperHistoryRow {
	readonly order_id: string;
	readonly client_order_id: string;
	readonly token_id: string;
	readonly side: string;
	readonly shares: number;
	readonly amount_usd: number;
	readonly avg_price: number | null;
	readonly fees_usdc: number;
	readonly maker_rebate_usdc: number;
	readonly liquidity: readonly string[];
}

export interface PaperBalanceResponse {
	readonly cash: number;
	readonly free?: number;
	readonly locked?: number;
	readonly starting_balance: number;
}

export interface CatalogReplayClient {
	advance(untilMs: number): Promise<CatalogAdvanceResponse>;
	state(): Promise<CatalogStateResponse>;
	placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt>;
	cancel(accountId: string, orderId: string): Promise<boolean>;
	orders(accountId: string): Promise<PaperOrderReceipt[]>;
	history(accountId: string, limit: number): Promise<PaperHistoryRow[]>;
	balance(accountId: string): Promise<PaperBalanceResponse | null>;
}

export class CatalogHttpError extends Error {
	readonly status: number;
	readonly detail: unknown;

	constructor(status: number, detail: unknown, message?: string) {
		super(
			message ??
				`sidecar HTTP ${status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
		);
		this.name = "CatalogHttpError";
		this.status = status;
		this.detail = detail;
	}
}

export interface HttpCatalogReplayClientOptions {
	readonly startingBalanceUsdc: number;
	readonly fetchFn?: typeof fetch;
}

function detailFromBody(text: string): unknown {
	if (!text) return "";
	try {
		const parsed = JSON.parse(text) as { detail?: unknown };
		return parsed && typeof parsed === "object" && "detail" in parsed
			? parsed.detail
			: parsed;
	} catch {
		return text;
	}
}

const NOW_NS_RE = /"now_ns"\s*:\s*(\d+)/;

function extractNowNsStr(text: string): string | undefined {
	const match = NOW_NS_RE.exec(text);
	return match?.[1];
}

function nowNsToBigInt(nowNs: number, nowNsStr?: string): bigint {
	if (nowNsStr && /^\d+$/.test(nowNsStr)) return BigInt(nowNsStr);
	return BigInt(Math.round(nowNs));
}

function ceilNsToMs(ns: bigint): number {
	return Number((ns + 999_999n) / 1_000_000n);
}

function floorNsToMs(ns: bigint): number {
	return Number(ns / 1_000_000n);
}

export function createHttpCatalogReplayClient(
	baseUrl: string,
	options: HttpCatalogReplayClientOptions,
): CatalogReplayClient {
	const root = baseUrl.replace(/\/+$/, "");
	const fetchImpl = options.fetchFn ?? fetch;
	const starting = String(options.startingBalanceUsdc);

	async function requestJson<T>(
		path: string,
		init?: RequestInit,
	): Promise<{ body: T; paperBootId: string | null; nowNsStr?: string }> {
		const res = await fetchImpl(`${root}${path}`, init);
		const paperBootId = res.headers.get("x-paper-boot-id");
		const text = await res.text();
		if (!res.ok) {
			throw new CatalogHttpError(res.status, detailFromBody(text));
		}
		const body = JSON.parse(text) as T;
		return { body, paperBootId, nowNsStr: extractNowNsStr(text) };
	}

	return {
		async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
			const { body, paperBootId, nowNsStr } =
				await requestJson<CatalogAdvanceResponse>("/replay/advance-v1", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ until_ms: Math.floor(untilMs) }),
				});
			return {
				...body,
				paperBootId,
				...(nowNsStr ? { now_ns_str: nowNsStr } : {}),
			};
		},
		async state(): Promise<CatalogStateResponse> {
			const { body, paperBootId, nowNsStr } =
				await requestJson<CatalogStateResponse>("/replay/state-v1");
			return {
				...body,
				paperBootId,
				...(nowNsStr ? { now_ns_str: nowNsStr } : {}),
			};
		},
		async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
			const { body } = await requestJson<PaperOrderReceipt>(
				"/place-maker-order-v1",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(req),
				},
			);
			return body;
		},
		async cancel(accountId: string, orderId: string): Promise<boolean> {
			const q = new URLSearchParams({
				account_id: accountId,
				starting_balance_usdc: starting,
			});
			const res = await fetchImpl(
				`${root}/orders/${encodeURIComponent(orderId)}/cancel?${q.toString()}`,
				{ method: "POST" },
			);
			if (res.status === 204) return true;
			if (res.status === 404) return false;
			throw new CatalogHttpError(res.status, detailFromBody(await res.text()));
		},
		async orders(accountId: string): Promise<PaperOrderReceipt[]> {
			const q = new URLSearchParams({
				account_id: accountId,
				starting_balance_usdc: starting,
			});
			const { body } = await requestJson<PaperOrderReceipt[]>(
				`/orders?${q.toString()}`,
			);
			return body;
		},
		async history(
			accountId: string,
			limit: number,
		): Promise<PaperHistoryRow[]> {
			const clamped = Math.min(
				HISTORY_LIMIT_MAX,
				Math.max(1, Math.floor(limit)),
			);
			const q = new URLSearchParams({
				account_id: accountId,
				limit: String(clamped),
			});
			const { body } = await requestJson<PaperHistoryRow[]>(
				`/history?${q.toString()}`,
			);
			return body;
		},
		async balance(accountId: string): Promise<PaperBalanceResponse | null> {
			const q = new URLSearchParams({ account_id: accountId });
			const res = await fetchImpl(`${root}/balance?${q.toString()}`);
			if (res.status === 404) return null;
			if (!res.ok) {
				throw new CatalogHttpError(
					res.status,
					detailFromBody(await res.text()),
				);
			}
			return (await res.json()) as PaperBalanceResponse;
		},
	};
}

export interface CatalogArmSpec {
	readonly spec: string;
	readonly config: MarketMakerConfig;
	readonly hash: string;
	readonly overrides?: Readonly<Record<string, unknown>>;
	readonly accountId?: string;
}

export interface CatalogReplayOptions {
	readonly cycleMs: number;
	readonly startingBalanceUsdc: number;
	readonly markoutsMs: readonly number[];
}

export const DEFAULT_CATALOG_REPLAY_OPTIONS: CatalogReplayOptions =
	Object.freeze({
		cycleMs: DEFAULT_REPLAY_OPTIONS.cycleMs,
		startingBalanceUsdc: 1_000,
		markoutsMs: DEFAULT_REPLAY_OPTIONS.markoutsMs,
	});

export interface CatalogHealthStats {
	readonly bootChanges: number;
	readonly tapeGaps: number;
	readonly feedGapUnknownEvents: number;
	readonly readErrors: number;
	readonly instrumentUpdates: number;
	readonly bookResets: number;
	readonly stateLostEvents: number;
	readonly accountFaults: number;
	readonly placeRefused: number;
	readonly placeRefusedByReason: Readonly<Record<string, number>>;
	readonly historyTruncated: boolean;
}

export interface CatalogArmResult {
	readonly accountId: string;
	readonly spec: string;
	readonly hash: string;
	readonly result: ReplayResult;
	readonly feesUsdc: number;
	readonly makerRebateUsdc: number;
	readonly finalBalance: PaperBalanceResponse | null;
	readonly unpricedMarkets: readonly string[];
	readonly eventNets: readonly EventNet[];
}

export interface CatalogReplayReport {
	readonly banner: typeof REPLAY_CHOOSES_NEVER_JUDGES;
	readonly startMs: number;
	readonly endMs: number;
	readonly cycles: number;
	readonly warnings: readonly string[];
	readonly health: CatalogHealthStats;
	readonly arms: readonly CatalogArmResult[];
}

interface TrackedOrder {
	orderId: string;
	conditionId: string;
	tokenId: string;
	level: number;
	limitPrice: number;
	shares: number;
	placedAtMs: number;
	fairAtPlacement: number | null;
	gameStateKeyAtPlacement: string | null;
}

interface HoldingState {
	shares: number;
	costUsdc: number;
	feesUsdc: number;
	rebateUsdc: number;
	lots: MarketMakerHoldingLot[];
}

interface OrderFillTotals {
	shares: number;
	amountUsd: number;
	feesUsdc: number;
	rebateUsdc: number;
}

interface RawFill {
	t: number;
	conditionId: string;
	tokenId: string;
	price: number;
	shares: number;
	queueAheadAtPlacement: number;
}

interface ArmState {
	readonly accountId: string;
	readonly spec: string;
	readonly hash: string;
	readonly config: MarketMakerConfig;
	hasInteracted: boolean;
	faulted: boolean;
	gapUnknown: boolean;
	seq: number;
	ownOrders: TrackedOrder[];
	holdings: Map<string, HoldingState>;
	lastFillAt: Map<string, number>;
	seenOrderTotals: Map<string, OrderFillTotals>;
	fills: RawFill[];
	refusedByReason: Record<string, number>;
	postOnlyRejects: number;
	plans: number;
	hedgeCapBound: number;
	hedgeLotsUnknown: number;
	feesUsdc: number;
	makerRebateUsdc: number;
	finalBalance: PaperBalanceResponse | null;
	historyTruncated: boolean;
}

function lastAtOrBefore<T extends { t: number }>(
	series: readonly T[],
	t: number,
): T | null {
	let lo = 0;
	let hi = series.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((series[mid] as T).t <= t) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return ans < 0 ? null : (series[ans] as T);
}

function parseStartMs(iso: string | null): number | null {
	if (!iso) return null;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : null;
}

function validMid(snap: CatalogBookSnapshot | undefined): number | null {
	if (
		!snap ||
		snap.bid === null ||
		snap.ask === null ||
		!Number.isFinite(snap.bid) ||
		!Number.isFinite(snap.ask) ||
		snap.ask <= snap.bid ||
		snap.ask - snap.bid > MID_MAX_SPREAD + EPS
	) {
		return null;
	}
	return (snap.bid + snap.ask) / 2;
}

function lookupBook(
	books: Readonly<Record<string, CatalogBookSnapshot>>,
	booksLower: Map<string, CatalogBookSnapshot>,
	conditionId: string,
	tokenId: string,
): CatalogBookSnapshot | undefined {
	const exact = `${conditionId}-${tokenId}.POLYMARKET`;
	return books[exact] ?? booksLower.get(exact.toLowerCase());
}

function tickSizeAt(meta: CatalogReplayMarketMeta, tMs: number): number {
	const changes = meta.tickChanges;
	if (!changes || changes.length === 0) return meta.tickSize;
	let active = meta.tickSize;
	for (const c of changes) {
		if (c.atMs <= tMs) active = c.tickSize;
		else break;
	}
	return active;
}

function gameStateAt(
	meta: CatalogReplayMarketMeta,
	startedAtMs: number | null,
	tMs: number,
): MarketMakerGameState {
	if (meta.closed === true && meta.endedAtMs != null && tMs >= meta.endedAtMs) {
		return {
			startedAtMs,
			ended: true,
			endedConfirmed: true,
			lifecyclePhase: "terminal",
			period: null,
			observedAtMs: tMs,
		};
	}
	if (startedAtMs !== null) {
		return {
			startedAtMs,
			ended: false,
			endedConfirmed: true,
			lifecyclePhase: tMs >= startedAtMs ? "live" : "pre_start",
			period: null,
			observedAtMs: tMs,
		};
	}
	return {
		startedAtMs: null,
		ended: false,
		period: null,
		observedAtMs: tMs,
	};
}

function cmpStr(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function sortMarkets(
	markets: readonly CatalogReplayMarketMeta[],
): CatalogReplayMarketMeta[] {
	return [...markets].sort(
		(a, b) =>
			cmpStr(a.eventSlug, b.eventSlug) ||
			cmpStr(a.marketSlug, b.marketSlug) ||
			cmpStr(a.conditionId, b.conditionId),
	);
}

function detailCode(err: CatalogHttpError): string {
	if (typeof err.detail === "string" && err.detail.length > 0)
		return err.detail;
	if (
		err.detail &&
		typeof err.detail === "object" &&
		"code" in err.detail &&
		typeof (err.detail as { code?: unknown }).code === "string"
	) {
		return (err.detail as { code: string }).code;
	}
	if (Array.isArray(err.detail) && err.detail.length > 0) {
		const first = err.detail[0] as { msg?: unknown };
		if (typeof first?.msg === "string" && first.msg.length > 0) {
			return `http_${err.status}:${first.msg}`;
		}
	}
	return `http_${err.status}`;
}

export async function runCatalogReplay(
	client: CatalogReplayClient,
	meta: CatalogReplayMeta,
	armsInput: readonly CatalogArmSpec[],
	planner: ReplayPlanner,
	options: CatalogReplayOptions = DEFAULT_CATALOG_REPLAY_OPTIONS,
): Promise<CatalogReplayReport> {
	if (armsInput.length === 0) {
		throw new Error("at least one config arm is required");
	}
	if (
		!Number.isFinite(options.cycleMs) ||
		!Number.isInteger(options.cycleMs) ||
		options.cycleMs < 1
	) {
		throw new Error("cycleMs must be a positive integer >= 1");
	}
	if (
		!(options.startingBalanceUsdc > 0) ||
		!Number.isFinite(options.startingBalanceUsdc)
	) {
		throw new Error("startingBalanceUsdc must be a positive finite number");
	}

	const markets = sortMarkets(meta.markets);
	const tokenMeta = new Map<
		string,
		{ market: CatalogReplayMarketMeta; outcome: string; tapeOutcome?: string }
	>();
	const startByCond = new Map<string, number | null>();
	for (const m of markets) {
		if (m.tokens.length !== 2) {
			throw new Error(`market ${m.conditionId} must have exactly 2 tokens`);
		}
		if (m.tokens[0].tokenId === m.tokens[1].tokenId) {
			throw new Error(`market ${m.conditionId} has duplicate token ids`);
		}
		startByCond.set(m.conditionId, parseStartMs(m.gameStartTime));
		for (const tok of m.tokens) {
			tokenMeta.set(tok.tokenId, {
				market: m,
				outcome: tok.outcome,
				...(tok.tapeOutcome ? { tapeOutcome: tok.tapeOutcome } : {}),
			});
		}
	}

	const initialState = await client.state();
	// Use exact BigInt decimal ns so float64 ULP (~256 ns in 2026) never floors `now_ns` backwards.
	let lastNowNsBig = nowNsToBigInt(
		initialState.now_ns,
		initialState.now_ns_str,
	);
	const stateMinMs = ceilNsToMs(lastNowNsBig);
	const startMs = Math.max(meta.startMs ?? stateMinMs, stateMinMs);
	const hasExplicitEnd = meta.endMs !== null;
	const endMs = hasExplicitEnd
		? Math.max(meta.endMs as number, startMs)
		: startMs;
	if (
		meta.startMs !== null &&
		meta.endMs !== null &&
		meta.endMs < meta.startMs
	) {
		throw new Error(
			`meta endMs (${meta.endMs}) precedes startMs (${meta.startMs})`,
		);
	}

	const arms: ArmState[] = armsInput.map((a, i) => ({
		accountId: a.accountId ?? `arm-${i}`,
		spec: a.spec,
		hash: a.hash,
		config: a.config,
		hasInteracted: false,
		faulted: false,
		gapUnknown: false,
		seq: 0,
		ownOrders: [],
		holdings: new Map(),
		lastFillAt: new Map(),
		seenOrderTotals: new Map(),
		fills: [],
		refusedByReason: {},
		postOnlyRejects: 0,
		plans: 0,
		hedgeCapBound: 0,
		hedgeLotsUnknown: 0,
		feesUsdc: 0,
		makerRebateUsdc: 0,
		finalBalance: null,
		historyTruncated: false,
	}));

	const seenAccounts = new Set<string>();
	for (const arm of arms) {
		if (seenAccounts.has(arm.accountId)) {
			throw new Error(`duplicate arm accountId "${arm.accountId}"`);
		}
		seenAccounts.add(arm.accountId);
	}

	const midsByToken = new Map<string, { t: number; m: number | null }[]>();
	const lastBidByToken = new Map<string, number>();
	const lastEpochByToken = new Map<string, number>();
	const historyByToken = new Map<string, MarketMakerBookFrame[]>();
	const placementQueueByOrder = new Map<string, number>();
	for (const tokId of tokenMeta.keys()) {
		midsByToken.set(tokId, []);
		historyByToken.set(tokId, []);
	}

	let bootKey: string | null =
		initialState.paperBootId || initialState.boot_id || null;
	let bootGen = 0;
	let bootChanges = 0;
	let tapeGaps = 0;
	let feedGapUnknownEvents = 0;
	let readErrors = 0;
	let instrumentUpdates = 0;
	let bookResets = 0;
	let stateLostEvents = 0;
	let accountFaults = 0;
	let placeRefused = 0;
	const placeRefusedByReason: Record<string, number> = {};
	let cycles = 0;
	let lastNowMs = startMs;

	const handleBootTransition = (
		nextBootKey: string | null,
		tMs: number,
	): void => {
		if (!nextBootKey) return;
		if (bootKey !== null && nextBootKey !== bootKey) {
			bootChanges += 1;
			bootGen += 1;
			// Previous boot's Venue is gone; drop resting orders and reset epoch-indexed book histories
			// (a new _BootState restarts token epochs from 0, so stale frames would otherwise survive).
			for (const arm of arms) {
				arm.ownOrders = [];
				arm.gapUnknown = false;
			}
			for (const tokId of tokenMeta.keys()) {
				const hist = historyByToken.get(tokId);
				if (hist) hist.length = 0;
				lastEpochByToken.delete(tokId);
				const series = midsByToken.get(tokId);
				if (
					series &&
					series.length > 0 &&
					series[series.length - 1]?.m !== null
				) {
					series.push({ t: tMs, m: null });
				}
			}
		}
		bootKey = nextBootKey;
	};

	const recordFillDelta = (
		arm: ArmState,
		k: string,
		tokenId: string,
		totalShares: number,
		totalAmountUsd: number,
		totalFeesUsdc: number,
		totalRebateUsdc: number,
		fallbackPrice: number,
		tMs: number,
	): void => {
		const prev = arm.seenOrderTotals.get(k) ?? {
			shares: 0,
			amountUsd: 0,
			feesUsdc: 0,
			rebateUsdc: 0,
		};
		const dShares = totalShares - prev.shares;
		const dAmount = totalAmountUsd - prev.amountUsd;
		const dFees = totalFeesUsdc - prev.feesUsdc;
		const dRebate = totalRebateUsdc - prev.rebateUsdc;
		if (dShares <= EPS && Math.abs(dFees) <= EPS && Math.abs(dRebate) <= EPS) {
			return;
		}
		arm.seenOrderTotals.set(k, {
			shares: totalShares,
			amountUsd: totalAmountUsd,
			feesUsdc: totalFeesUsdc,
			rebateUsdc: totalRebateUsdc,
		});
		const info = tokenMeta.get(tokenId);
		if (!info) return;
		const h = arm.holdings.get(tokenId) ?? {
			shares: 0,
			costUsdc: 0,
			feesUsdc: 0,
			rebateUsdc: 0,
			lots: [],
		};
		const addShares = Math.max(0, dShares);
		const addCost = Math.max(0, dAmount);
		h.shares += addShares;
		h.costUsdc += addCost;
		h.feesUsdc += dFees;
		h.rebateUsdc += dRebate;
		if (addShares > EPS) {
			h.lots.push({ shares: addShares, costUsdc: addCost });
			arm.lastFillAt.set(tokenId, tMs);
			const fillPx = addCost > 0 ? addCost / addShares : fallbackPrice;
			arm.fills.push({
				t: tMs,
				conditionId: info.market.conditionId,
				tokenId,
				price: fillPx,
				shares: addShares,
				queueAheadAtPlacement: placementQueueByOrder.get(k) ?? Number.NaN,
			});
		}
		arm.feesUsdc += dFees;
		arm.makerRebateUsdc += dRebate;
		arm.holdings.set(tokenId, h);
	};

	const syncArm = async (arm: ArmState, tMs: number): Promise<void> => {
		if (!arm.hasInteracted) return;
		let openReceipts: PaperOrderReceipt[] = [];
		try {
			const open = await client.orders(arm.accountId);
			arm.gapUnknown = false;
			openReceipts = open;
			const prevById = new Map(arm.ownOrders.map((o) => [o.orderId, o]));
			arm.ownOrders = open
				.map((r) => {
					const prev = prevById.get(r.order_id);
					const orig = Number(r.attributes.originalSize ?? prev?.shares ?? 0);
					const matched = Number(r.attributes.sizeMatched ?? 0);
					const remaining = orig - matched;
					return {
						orderId: r.order_id,
						conditionId: prev?.conditionId ?? "",
						tokenId: String(r.attributes.tokenId ?? prev?.tokenId ?? ""),
						level: prev?.level ?? 0,
						limitPrice: Number(r.attributes.price ?? prev?.limitPrice ?? 0),
						shares: remaining,
						placedAtMs: prev?.placedAtMs ?? tMs,
						fairAtPlacement: prev?.fairAtPlacement ?? null,
						gameStateKeyAtPlacement: prev?.gameStateKeyAtPlacement ?? null,
					};
				})
				.filter((o) => o.shares > EPS);
		} catch (err) {
			if (err instanceof CatalogHttpError && err.status === 410) {
				stateLostEvents += 1;
				arm.ownOrders = [];
				arm.gapUnknown = false;
				return;
			}
			if (err instanceof CatalogHttpError && err.status === 404) {
				arm.ownOrders = [];
				arm.gapUnknown = false;
				return;
			}
			if (err instanceof CatalogHttpError && err.status === 503) {
				const code = detailCode(err);
				if (code === "paper_account_faulted") {
					arm.faulted = true;
					accountFaults += 1;
					arm.ownOrders = [];
					return;
				}
				if (code === "feed_gap_unknown") {
					// UNKNOWN_NOT_ZERO: never pretend open orders are []. Mark this arm gap-unknown,
					// attempt best-effort cancel on tracked orders, and skip new placements this cycle.
					feedGapUnknownEvents += 1;
					arm.gapUnknown = true;
					let sawStateLost = false;
					const remainingOrders: TrackedOrder[] = [];
					for (const o of arm.ownOrders) {
						try {
							await client.cancel(arm.accountId, o.orderId);
						} catch (cancelErr) {
							if (
								cancelErr instanceof CatalogHttpError &&
								cancelErr.status === 410
							) {
								stateLostEvents += 1;
								sawStateLost = true;
								remainingOrders.length = 0;
								break;
							}
							if (
								cancelErr instanceof CatalogHttpError &&
								cancelErr.status === 503 &&
								detailCode(cancelErr) === "paper_account_faulted"
							) {
								arm.faulted = true;
								accountFaults += 1;
								remainingOrders.length = 0;
								break;
							}
							remainingOrders.push(o);
						}
					}
					arm.ownOrders = remainingOrders;
					if (arm.faulted || sawStateLost) {
						if (sawStateLost) arm.gapUnknown = false;
						return;
					}
					// Proceed to history() so fills recorded before the gap are still captured.
				} else {
					throw err;
				}
			} else {
				throw err;
			}
		}

		let rows: PaperHistoryRow[];
		try {
			rows = await client.history(arm.accountId, HISTORY_LIMIT_MAX);
		} catch (err) {
			if (err instanceof CatalogHttpError && err.status === 404) return;
			throw err;
		}
		if (rows.length >= HISTORY_LIMIT_MAX) {
			arm.historyTruncated = true;
		}

		const genPrefix = bootKey ?? `g${bootGen}`;
		const seenInHistory = new Set<string>();
		for (const row of rows) {
			const k = `${genPrefix}:${row.order_id}`;
			seenInHistory.add(row.order_id);
			recordFillDelta(
				arm,
				k,
				row.token_id,
				row.shares,
				row.amount_usd,
				row.fees_usdc,
				row.maker_rebate_usdc,
				row.avg_price ?? 0,
				tMs,
			);
		}
		// AccountEngine.history() sorts closed_ns desc (0 for open), so open partial fills
		// can drop past limit=500 once 500 closed filled orders exist.
		if (rows.length >= HISTORY_LIMIT_MAX) {
			for (const r of openReceipts) {
				if (seenInHistory.has(r.order_id)) continue;
				const matched = Number(r.attributes.sizeMatched ?? 0);
				if (matched <= EPS) continue;
				const tokId = String(r.attributes.tokenId ?? "");
				const px = Number(r.fill_price ?? r.attributes.price ?? 0);
				const k = `${genPrefix}:${r.order_id}`;
				const prev = arm.seenOrderTotals.get(k);
				if (prev && matched <= prev.shares + EPS) continue;
				recordFillDelta(
					arm,
					k,
					tokId,
					matched,
					matched * px,
					prev?.feesUsdc ?? 0,
					prev?.rebateUsdc ?? 0,
					px,
					tMs,
				);
			}
		}
	};

	let exhausted = false;
	for (let stepMs = startMs; ; stepMs += options.cycleMs) {
		const minNextMs = ceilNsToMs(lastNowNsBig);
		const targetMs = hasExplicitEnd
			? Math.max(Math.min(stepMs, endMs), minNextMs)
			: Math.max(stepMs, minNextMs);
		const adv = await client.advance(targetMs);
		lastNowNsBig =
			nowNsToBigInt(adv.now_ns, adv.now_ns_str) > lastNowNsBig
				? nowNsToBigInt(adv.now_ns, adv.now_ns_str)
				: lastNowNsBig;
		const nowMs = floorNsToMs(lastNowNsBig);
		lastNowMs = Math.max(lastNowMs, nowMs);
		handleBootTransition(adv.paperBootId || adv.boot_id || null, nowMs);
		tapeGaps = adv.tape_gap_count;
		readErrors = adv.read_error_count;
		instrumentUpdates = adv.instrument_updates;
		bookResets = adv.book_resets;
		exhausted = adv.exhausted;

		const snap = await client.state();
		handleBootTransition(snap.paperBootId || snap.boot_id || null, nowMs);
		cycles += 1;

		const booksLower = new Map<string, CatalogBookSnapshot>();
		for (const [k, v] of Object.entries(snap.books)) {
			booksLower.set(k.toLowerCase(), v);
		}

		// Record 5 s book history and markout mid series per token.
		for (const m of markets) {
			for (const tok of m.tokens) {
				const b = lookupBook(
					snap.books,
					booksLower,
					m.conditionId,
					tok.tokenId,
				);
				const series = midsByToken.get(tok.tokenId) as {
					t: number;
					m: number | null;
				}[];
				const hist = historyByToken.get(tok.tokenId) as MarketMakerBookFrame[];
				if (!b) {
					hist.length = 0;
					lastEpochByToken.delete(tok.tokenId);
					const prev =
						series.length > 0 ? series[series.length - 1]?.m : undefined;
					if (prev !== null) series.push({ t: nowMs, m: null });
					continue;
				}
				const prevEpoch = lastEpochByToken.get(tok.tokenId);
				if (prevEpoch !== undefined && prevEpoch !== b.epoch) {
					hist.length = 0;
				}
				lastEpochByToken.set(tok.tokenId, b.epoch);
				if (b.bid !== null && Number.isFinite(b.bid)) {
					lastBidByToken.set(tok.tokenId, b.bid);
				}
				const mid = validMid(b);
				const prev =
					series.length > 0 ? series[series.length - 1]?.m : undefined;
				if (prev !== mid) series.push({ t: nowMs, m: mid });
				if (
					hist.length > 0 &&
					nowMs < (hist[hist.length - 1] as MarketMakerBookFrame).observedAtMs
				) {
					stripBidDepth(hist);
				}
				const rawDepth = b.bid_depth_2c;
				const validDepth =
					typeof rawDepth === "number" &&
					Number.isFinite(rawDepth) &&
					rawDepth >= 0
						? rawDepth
						: null;
				if (
					b.bid !== null &&
					b.ask !== null &&
					Number.isFinite(b.bid) &&
					Number.isFinite(b.ask) &&
					b.ask > b.bid
				) {
					// Exact 2-way facts-feed.ts RESET_ON_INVALID parity (undefined, null, negative, NaN, Infinity).
					if (validDepth === null) stripBidDepth(hist);
					hist.push({
						bestBid: b.bid,
						bestAsk: b.ask,
						observedAtMs: nowMs,
						...(validDepth !== null ? { bidDepthWithin2c: validDepth } : {}),
					});
					while (
						hist.length > 0 &&
						nowMs - (hist[0] as MarketMakerBookFrame).observedAtMs >
							BOOK_WINDOW_MS
					) {
						hist.shift();
					}
				} else {
					stripBidDepth(hist);
				}
			}
		}

		for (const arm of arms) {
			if (arm.faulted) continue;
			await syncArm(arm, nowMs);
			if (arm.faulted || arm.gapUnknown) continue;

			let sawBootLost = false;
			for (const m of markets) {
				const tickSize = tickSizeAt(m, nowMs);
				const feeRateBps = m.feeRateBps ?? 0;
				const tokens: MarketMakerTokenFacts[] = m.tokens.map((tok) => {
					const b = lookupBook(
						snap.books,
						booksLower,
						m.conditionId,
						tok.tokenId,
					);
					const hist = historyByToken.get(
						tok.tokenId,
					) as MarketMakerBookFrame[];
					return {
						tokenId: tok.tokenId,
						outcome: tok.outcome,
						book: b
							? {
									bestBid: b.bid,
									bestBidShares: b.bid_size,
									bestAsk: b.ask,
									bestAskShares: b.ask_size,
									observedAtMs: nowMs,
								}
							: null,
						...(hist.length > 0 ? { bookHistory: [...hist] } : {}),
						metadata: {
							tickSize,
							minOrderShares: m.minOrderShares,
							minOrderUsdc: m.minOrderUsdc,
							feeRateBps,
							negRisk: m.negRisk ?? false,
							acceptingOrders: m.acceptingOrders ?? true,
							observedAtMs: nowMs,
						},
					};
				});

				const ownOrders: MarketMakerOwnOrder[] = arm.ownOrders
					.filter(
						(o) =>
							o.conditionId === m.conditionId ||
							o.tokenId === m.tokens[0].tokenId ||
							o.tokenId === m.tokens[1].tokenId,
					)
					.map((o) => ({
						orderId: o.orderId,
						tokenId: o.tokenId,
						level: o.level,
						limitPrice: o.limitPrice,
						shares: o.shares,
						placedAtMs: o.placedAtMs,
						...(o.fairAtPlacement !== null
							? { fairAtPlacement: o.fairAtPlacement }
							: {}),
						gameStateKeyAtPlacement: o.gameStateKeyAtPlacement,
					}));

				const account: MarketMakerAccountFacts = {
					holdings: m.tokens
						.filter((tok) => arm.holdings.has(tok.tokenId))
						.map((tok) => {
							const h = arm.holdings.get(tok.tokenId) as HoldingState;
							return {
								tokenId: tok.tokenId,
								shares: h.shares,
								costUsdc: h.costUsdc,
								...(arm.config.hedgeCapBasis !== undefined
									? { lots: h.lots }
									: {}),
							};
						}),
					foreignExposure: [],
					observedAtMs: nowMs,
					lastFillAtByToken: Object.fromEntries(
						m.tokens
							.filter((tok) => arm.lastFillAt.has(tok.tokenId))
							.map((tok) => [
								tok.tokenId,
								arm.lastFillAt.get(tok.tokenId) as number,
							]),
					),
				};

				const game = gameStateAt(
					m,
					startByCond.get(m.conditionId) ?? null,
					nowMs,
				);
				const plan = planner.plan(
					{
						nowMs,
						conditionId: m.conditionId,
						tokens,
						game,
						account,
						ownOrders,
					},
					arm.config,
				);
				const rk = plan.detail ? `${plan.reason}:${plan.detail}` : plan.reason;
				arm.refusedByReason[rk] = (arm.refusedByReason[rk] ?? 0) + 1;
				arm.plans += 1;
				if (plan.diagnostics.hedgeCapBound) arm.hedgeCapBound += 1;
				if (plan.diagnostics.hedgeLotsUnknown) arm.hedgeLotsUnknown += 1;

				for (const c of plan.cancels) {
					try {
						await client.cancel(arm.accountId, c.orderId);
					} catch (err) {
						if (err instanceof CatalogHttpError && err.status === 410) {
							stateLostEvents += 1;
							sawBootLost = true;
							arm.ownOrders = [];
							break;
						}
						if (err instanceof CatalogHttpError && err.status === 503) {
							if (detailCode(err) === "paper_account_faulted") {
								arm.faulted = true;
								accountFaults += 1;
								arm.ownOrders = [];
								break;
							}
						}
						throw err;
					}
					arm.ownOrders = arm.ownOrders.filter((o) => o.orderId !== c.orderId);
				}
				if (arm.faulted || sawBootLost) break;

				const fairA = plan.diagnostics.fairA;
				const gameKey = planner.gameStateKey(game);
				for (const q of plan.intents) {
					arm.seq += 1;
					arm.hasInteracted = true;
					const clientOrderId = `${arm.accountId}-b${bootGen}-${arm.seq}`;
					const tokBook = lookupBook(
						snap.books,
						booksLower,
						m.conditionId,
						q.tokenId,
					);
					const queueAtPlacement =
						tokBook &&
						tokBook.bid !== null &&
						Math.abs(q.limitPrice - tokBook.bid) <= EPS &&
						tokBook.bid_size !== null
							? tokBook.bid_size
							: Number.NaN;
					const outcome =
						tokenMeta.get(q.tokenId)?.tapeOutcome || q.outcome || "0";
					let receipt: PaperOrderReceipt;
					try {
						receipt = await client.placeMaker({
							account_id: arm.accountId,
							starting_balance_usdc: options.startingBalanceUsdc,
							client_order_id: clientOrderId,
							market_id: `prediction-market:polymarket:${m.conditionId}`,
							token_id: q.tokenId,
							maker_post_only: true,
							outcome,
							side: "BUY",
							size_usdc: q.sizeUsdc,
							limit_price: q.limitPrice,
							attributes: {
								token_id: q.tokenId,
								orderType: "GTC",
								placement: "limit",
							},
						});
					} catch (err) {
						if (err instanceof CatalogHttpError && err.status === 422) {
							const code = detailCode(err);
							placeRefused += 1;
							placeRefusedByReason[code] =
								(placeRefusedByReason[code] ?? 0) + 1;
							arm.postOnlyRejects += 1;
							continue;
						}
						if (err instanceof CatalogHttpError && err.status === 410) {
							stateLostEvents += 1;
							sawBootLost = true;
							arm.ownOrders = [];
							break;
						}
						if (err instanceof CatalogHttpError && err.status === 503) {
							if (detailCode(err) === "paper_account_faulted") {
								arm.faulted = true;
								accountFaults += 1;
								arm.ownOrders = [];
								break;
							}
						}
						throw err;
					}
					if (receipt.bootId && receipt.bootId !== bootKey) {
						handleBootTransition(receipt.bootId, nowMs);
						sawBootLost = true;
						break;
					}
					const genPrefix = bootKey ?? `g${bootGen}`;
					placementQueueByOrder.set(
						`${genPrefix}:${receipt.order_id}`,
						queueAtPlacement,
					);
					if (receipt.status === "open" || receipt.status === "partial") {
						const orig = Number(receipt.attributes.originalSize ?? q.shares);
						const matched = Number(receipt.attributes.sizeMatched ?? 0);
						const remaining = orig - matched;
						if (remaining > EPS) {
							arm.ownOrders.push({
								orderId: receipt.order_id,
								conditionId: m.conditionId,
								tokenId: q.tokenId,
								level: q.level,
								limitPrice: q.limitPrice,
								shares: remaining,
								placedAtMs: nowMs,
								fairAtPlacement:
									fairA === null
										? null
										: q.tokenId === m.tokens[0].tokenId
											? fairA
											: Number((1 - fairA).toFixed(8)),
								gameStateKeyAtPlacement: gameKey,
							});
						}
					}
				}
				if (arm.faulted || sawBootLost) break;
			}
		}

		if (exhausted || (hasExplicitEnd && targetMs >= endMs)) {
			break;
		}
	}

	// Final sync of fills and Nautilus balances for every arm that interacted.
	for (const arm of arms) {
		if (!arm.hasInteracted) continue;
		if (!arm.faulted) {
			await syncArm(arm, lastNowMs);
		}
		try {
			arm.finalBalance = await client.balance(arm.accountId);
		} catch (err) {
			if (err instanceof CatalogHttpError && err.status === 410) {
				stateLostEvents += 1;
			} else {
				throw err;
			}
		}
	}

	const warnings = armsInput.flatMap((a) =>
		replayWarnings(a.spec, a.config, a.overrides ?? {}),
	);
	if (bootChanges > 0) {
		warnings.push(
			`catalog crossed ${bootChanges} boot boundary/boundaries: open orders were dropped on each Venue reset, fills inside the final sub-cycle before reset cannot be recovered, and finalBalance reflects only the final boot's Venue`,
		);
	}
	if (tapeGaps > 0) {
		warnings.push(`catalog reported ${tapeGaps} recorder tape gap(s)`);
	}
	if (feedGapUnknownEvents > 0) {
		warnings.push(
			`encountered ${feedGapUnknownEvents} GET /orders 503 feed_gap_unknown response(s); best-effort cancels were attempted and placements skipped while gap-unknown`,
		);
	}
	if (readErrors > 0) {
		warnings.push(`catalog reported ${readErrors} read error(s)`);
	}
	if (arms.some((a) => a.historyTruncated)) {
		warnings.push(
			`at least one arm hit GET /history cap (${HISTORY_LIMIT_MAX}); oldest closed orders may have been truncated and open partial fills were supplemented from GET /orders without per-fill fee/rebate updates until close`,
		);
	}

	const armResults: CatalogArmResult[] = arms.map((arm) => {
		const filled: ReplayFill[] = arm.fills.map((f) => ({
			t: f.t,
			conditionId: f.conditionId,
			tokenId: f.tokenId,
			price: f.price,
			shares: f.shares,
			queueAheadAtPlacement: f.queueAheadAtPlacement,
			markoutCents: options.markoutsMs.map((h) => {
				if (f.t + h > lastNowMs) return null;
				const hit = lastAtOrBefore(
					midsByToken.get(f.tokenId) as { t: number; m: number | null }[],
					f.t + h,
				);
				return hit === null || hit.m === null ? null : 100 * (hit.m - f.price);
			}),
		}));

		const unpricedMarkets: string[] = [];
		const marketResults: MarketResult[] = markets.map((m) => {
			const winnerKnown =
				m.winnerTokenId !== null &&
				(m.winnerTokenId === m.tokens[0].tokenId ||
					m.winnerTokenId === m.tokens[1].tokenId);
			let costUsdc = 0;
			let valueUsdc = 0;
			let unpriced = false;
			const held: MarketResult["held"][number][] = [];
			for (const tok of m.tokens) {
				const h = arm.holdings.get(tok.tokenId);
				if (!h || h.shares <= EPS) continue;
				const effectiveCost = h.costUsdc + h.feesUsdc - h.rebateUsdc;
				costUsdc += effectiveCost;
				held.push({
					tokenId: tok.tokenId,
					outcome: tok.outcome,
					shares: h.shares,
					costUsdc: effectiveCost,
				});
				if (winnerKnown) {
					const payoff = tok.tokenId === m.winnerTokenId ? 1 : 0;
					valueUsdc += h.shares * payoff;
				} else {
					const lastMid = (
						midsByToken.get(tok.tokenId) as { m: number | null }[]
					)
						.filter((x) => x.m !== null)
						.pop()?.m;
					const mark = lastMid ?? lastBidByToken.get(tok.tokenId);
					if (mark === undefined || !Number.isFinite(mark)) {
						// UNKNOWN_NOT_ZERO: never fabricate a missing mark as 0.
						unpriced = true;
					} else {
						valueUsdc += h.shares * mark;
					}
				}
			}
			if (unpriced) {
				unpricedMarkets.push(m.conditionId);
			}
			return {
				conditionId: m.conditionId,
				slug: m.marketSlug || m.conditionId,
				fills: filled.filter((f) => f.conditionId === m.conditionId).length,
				costUsdc,
				valueUsdc: unpriced ? Number.NaN : valueUsdc,
				netUsdc: unpriced ? Number.NaN : valueUsdc - costUsdc,
				settled: winnerKnown,
				held,
			};
		});

		const result: ReplayResult = {
			fills: filled,
			markets: marketResults,
			cycles,
			refusedByReason: arm.refusedByReason,
			postOnlyRejects: arm.postOnlyRejects,
			endMs: lastNowMs,
			plans: arm.plans,
			hedgeCapBound: arm.hedgeCapBound,
			hedgeLotsUnknown: arm.hedgeLotsUnknown,
		};

		// Group per-event nets using planner-replay-lib's eventNet().
		const byEvent = new Map<string, MarketResult[]>();
		for (let i = 0; i < markets.length; i++) {
			const slug = (markets[i] as CatalogReplayMarketMeta).eventSlug;
			const mr = marketResults[i] as MarketResult;
			const list = byEvent.get(slug) ?? [];
			list.push(mr);
			byEvent.set(slug, list);
		}
		const eventNets: EventNet[] = [...byEvent.entries()]
			.sort(([a], [b]) => cmpStr(a, b))
			.map(([eventSlug, mrs]) =>
				eventNet(eventSlug, { ...result, markets: mrs }),
			);

		return {
			accountId: arm.accountId,
			spec: arm.spec,
			hash: arm.hash,
			result,
			feesUsdc: arm.feesUsdc,
			makerRebateUsdc: arm.makerRebateUsdc,
			finalBalance: arm.finalBalance,
			unpricedMarkets,
			eventNets,
		};
	});

	for (const ar of armResults) {
		if (ar.unpricedMarkets.length > 0) {
			warnings.push(
				`arm ${ar.spec} (${ar.accountId}) has ${ar.unpricedMarkets.length} held market(s) with no winnerTokenId and no observed book mark; netUsdc reported as NaN`,
			);
		}
	}

	return {
		banner: REPLAY_CHOOSES_NEVER_JUDGES,
		startMs,
		endMs: lastNowMs,
		cycles,
		warnings,
		health: {
			bootChanges,
			tapeGaps,
			feedGapUnknownEvents,
			readErrors,
			instrumentUpdates,
			bookResets,
			stateLostEvents,
			accountFaults,
			placeRefused,
			placeRefusedByReason,
			historyTruncated: arms.some((a) => a.historyTruncated),
		},
		arms: armResults,
	};
}
