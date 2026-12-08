// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-delta`
 * Purpose: Market-level return delta |Δ| between a Cogni wallet and its copy target
 *   over finished markets, plus how many of the target's markets we followed
 *   (story.5027). One pure function; the goal KPI calculator and quant research
 *   call it on the same Data API v2 CLOSED rows.
 * Scope: Pure math over position rows. No IO.
 * Invariants:
 *   - MARKET_GRAIN: a market is the event (`event_slug`, else condition). Every
 *     token a side held in it, hedges included, counts toward that side's return.
 *   - ONE_RETURN_FORMULA: market return = Σ (realized_pnl + unrealized_pnl) ÷
 *     Σ (avg_price × total_size + entry_fees_usdc), the same for both sides.
 *   - RESOLVED_INCLUDES_UNREDEEMED: callers pass CLOSED rows plus OPEN rows whose
 *     status is REDEEMABLE at price 0 or 1 (`isResolvedRow`). The CLOSED book omits
 *     unredeemed losers, which would inflate a return. `total_cost_usdc` is not used: on
 *     CLOSED rows it carries only the fees of an emptied position.
 *   - FINISHED_IN_WINDOW: a market counts when its latest leg `end_date` is inside
 *     [windowStart, windowEnd). Callers read rows with a lookback before the window,
 *     so a hedge leg that closed earlier still joins its market.
 *   - FINISHED_ONLY: a market counts only when every row of it on both sides has an
 *     `end_date` before the window end.
 *   - WHOLE_TARGET_BOOK: target rows must be the target's complete CLOSED book for
 *     the window, never a cohort of markets we hold, or the comparison is circular.
 *   - FOLLOW_RATE_GUARDS_THE_SHARE: entering fewer, easier markets raises the
 *     within-threshold share without better copying; follow rate exposes it.
 *   - UNKNOWN_IS_UNAVAILABLE: below MIN_COMPARABLE_MARKETS comparable markets, the
 *     share and the median are null, never a number.
 *
 * Calculator v2 (`summarizeMarketDeltaV2`, story.5031, design atom `market-delta-contract`):
 *   the ONE calculator behind the saved `poly_market_delta_rows`. v1 above is untouched
 *   and stays bound to `poly.market-delta@1` until that retires.
 *   - V2_LEG_RULES: a CLOSED leg earns `realized_pnl` and costs `100 x realized_pnl /
 *     percent_realized_pnl` when |percent_realized_pnl| >= 10, else `(avg_price + 0.00005) x
 *     total_size` (the vendor cost already holds the entry fee; `avg_price` is truncated to 4
 *     decimals, so `avg_price x total_size` alone misses a cheap winner by more than 0.1%). A REDEEMABLE leg costs
 *     `total_cost_usdc` and earns `current_size x settle price - total_cost_usdc`; its
 *     `realized_pnl` is never read (it carries the fee as a loss on most rows, not all).
 *   - V2_SETTLE_FROM_GAMMA: the settle price of a token is its Gamma final `outcomePrices`
 *     payout (0.5 on a void, split payouts too). Never a winner flag, never
 *     `poly_market_outcomes`.
 *   - V2_AMBIGUOUS_IS_UNAVAILABLE: a REDEEMABLE leg with `current_size != total_size`, a
 *     CLOSED leg that still holds shares, an unknown status, a non-finite number or a token
 *     without a settle price makes its whole market unavailable; the market gets no row.
 *   - V2_FINISHED: the Gamma EVENT is closed (a staged event, halftime closed and full game
 *     open, is not finished; an event still open `STUCK_EVENT_MS` after its last touched
 *     condition closed, with no OPEN leg on either wallet, finishes then), every condition either side touched is closed with settle
 *     prices, and the latest closedTime is at least `SETTLEMENT_GRACE_MS` old;
 *     `finishedAtMs` is the latest closedTime of the event and its touched conditions.
 *     An unfinished market has no row.
 *   - V2_ABS_GAP_IS_THE_MEASURE: the signed gap is kept for diagnosis only; every
 *     aggregate reads `|gap|`.
 *   - V2_ELIGIBLE_DENOMINATOR: the KPI share divides by eligible target markets (a market
 *     we did not enter is a miss); the share of comparable markets is a diagnostic.
 *   - V2_PERCENT_UNITS: every return, gap and share is in percent (0-100), never a ratio.
 * Side-effects: none
 * Links: https://poly.cognidao.org/work/items/story.5027, https://poly.cognidao.org/knowledge/market-delta-contract
 * @public
 */

/** |Δ| at or below this many percentage points counts as a faithful market. */
export const MARKET_DELTA_THRESHOLD_PP = 10;
export const MIN_COMPARABLE_MARKETS = 20;

export interface ClosedPositionRow {
  condition_id: string;
  event_slug?: string | null | undefined;
  end_date?: string | null | undefined;
  avg_price: number;
  total_size: number;
  realized_pnl: number;
  unrealized_pnl?: number | undefined;
  status?: string | undefined;
  current_price?: number | undefined;
  entry_fees_usdc?: number | undefined;
}

export interface MarketDelta {
  market: string;
  ourReturnPct: number;
  targetReturnPct: number;
  /** target − ours, percentage points; positive = target ahead. */
  signedGapPp: number;
  ourCostUsdc: number;
}

export interface MarketDeltaSummary {
  targetMarkets: number;
  ourMarkets: number;
  comparableMarkets: number;
  followRate: number | null;
  withinThresholdShare: number | null;
  medianAbsGapPp: number | null;
  meanAbsGapPp: number | null;
  markets: MarketDelta[];
}

/** CLOSED, or settled at a terminal price but not yet redeemed. */
export function isResolvedRow(row: ClosedPositionRow): boolean {
  return (
    row.status === "CLOSED" ||
    (row.status === "REDEEMABLE" && (row.current_price === 0 || row.current_price === 1))
  );
}

type Book = Map<string, { pnl: number; cost: number; finished: boolean; endMs: number }>;

function book(rows: readonly ClosedPositionRow[], windowEndMs: number): Book {
  const out: Book = new Map();
  for (const row of rows) {
    if (row.status !== undefined && !isResolvedRow(row)) continue;
    const market = row.event_slug || row.condition_id.toLowerCase();
    const endMs = row.end_date ? Date.parse(row.end_date) : Number.NaN;
    const entry = out.get(market) ?? { pnl: 0, cost: 0, finished: true, endMs: 0 };
    entry.pnl += row.realized_pnl + (row.unrealized_pnl ?? 0);
    entry.cost += row.avg_price * row.total_size + (row.entry_fees_usdc ?? 0);
    entry.finished &&= Number.isFinite(endMs) && endMs < windowEndMs;
    entry.endMs = Math.max(entry.endMs, Number.isFinite(endMs) ? endMs : 0);
    out.set(market, entry);
  }
  return out;
}

export function summarizeMarketDelta(input: {
  ours: readonly ClosedPositionRow[];
  target: readonly ClosedPositionRow[];
  windowEnd: Date;
  /** Markets whose latest leg end precedes this are lookback context only. */
  windowStart?: Date;
  minComparable?: number;
  /** |Δ| at or below this many percentage points counts as faithful; defaults to MARKET_DELTA_THRESHOLD_PP. */
  thresholdPp?: number;
}): MarketDeltaSummary {
  const end = input.windowEnd.getTime();
  const start = input.windowStart?.getTime() ?? Number.NEGATIVE_INFINITY;
  const ours = book(input.ours, end);
  const target = book(input.target, end);
  const inWindow = (m: { finished: boolean; cost: number; endMs: number }) =>
    m.finished && m.cost > 0 && m.endMs >= start;
  const finishedTarget = [...target].filter(([, t]) => inWindow(t));
  const finishedOurs = [...ours].filter(([, o]) => inWindow(o));
  const markets: MarketDelta[] = [];
  for (const [market, t] of finishedTarget) {
    const o = ours.get(market);
    if (!o || !o.finished || !(o.cost > 0)) continue;
    const ourReturnPct = (o.pnl / o.cost) * 100;
    const targetReturnPct = (t.pnl / t.cost) * 100;
    markets.push({
      market,
      ourReturnPct: round(ourReturnPct),
      targetReturnPct: round(targetReturnPct),
      signedGapPp: round(targetReturnPct - ourReturnPct),
      ourCostUsdc: round(o.cost),
    });
  }
  const abs = markets.map((m) => Math.abs(m.signedGapPp)).sort((a, b) => a - b);
  const valid = abs.length >= (input.minComparable ?? MIN_COMPARABLE_MARKETS);
  const mid = Math.floor(abs.length / 2);
  return {
    targetMarkets: finishedTarget.length,
    ourMarkets: finishedOurs.length,
    comparableMarkets: markets.length,
    followRate:
      finishedTarget.length > 0 ? round(markets.length / finishedTarget.length, 6) : null,
    withinThresholdShare: valid
      ? round(abs.filter((v) => v <= (input.thresholdPp ?? MARKET_DELTA_THRESHOLD_PP)).length / abs.length, 6)
      : null,
    medianAbsGapPp: valid
      ? round(abs.length % 2 ? (abs[mid] ?? 0) : ((abs[mid - 1] ?? 0) + (abs[mid] ?? 0)) / 2)
      : null,
    meanAbsGapPp: valid ? round(abs.reduce((s, v) => s + v, 0) / abs.length) : null,
    markets,
  };
}

function round(value: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

// ─── Calculator v2 ──────────────────────────────────────────────────────────

/** Calculator version stored with every saved row. */
export const MARKET_DELTA_V2_VERSION = 2;
/** A market is finished only when its latest Gamma `closedTime` is at least this old. */
export const SETTLEMENT_GRACE_MS = 60 * 60 * 1000;
/** An event still open this long after its last touched condition closed is "stuck" (design atom section 2 step 4). */
export const STUCK_EVENT_MS = 24 * 60 * 60 * 1000;
/** |gap| at or below this many percent counts as faithful. */
export const MARKET_DELTA_THRESHOLD_PCT = 10;
/** Below this |percent_realized_pnl| the ratio cost is too noisy; use the avg_price midpoint. */
const RATIO_COST_MIN_PCT = 10;
/** The vendor truncates `avg_price` to 4 decimals; half a unit puts the cost in the middle of the error range. */
const AVG_PRICE_TRUNCATION_MIDPOINT = 0.00005;

/** One Data API v2 position row of one wallet: condition x token x status. */
export interface PublicLeg {
  condition_id: string;
  token_id: string;
  event_slug?: string | null | undefined;
  /** `CLOSED` or `REDEEMABLE`; any other status makes the market unavailable. */
  status: string;
  avg_price: number;
  total_size: number;
  current_size: number;
  total_cost_usdc: number;
  entry_fees_usdc?: number | undefined;
  realized_pnl: number;
  /** Vendor `percent_realized_pnl` (percent). Prices a cheap CLOSED winner exactly; see `closedLegCost`. */
  percent_realized_pnl?: number | null | undefined;
}

/** What Gamma says about one closed condition. Absent from the map = not resolved. */
export interface ConditionResolution {
  /** Gamma `closedTime`, epoch ms. */
  closedAtMs: number;
  /** token id -> payout per share. */
  settlePriceByToken: Readonly<Record<string, number>>;
}

/** The Gamma market fields the calculator reads. */
export interface GammaMarketLike {
  conditionId: string;
  closed?: boolean | null | undefined;
  closedTime?: string | null | undefined;
  /** Array, or the JSON-encoded string Gamma returns. */
  clobTokenIds?: readonly string[] | string | null | undefined;
  /** Array, or the JSON-encoded string Gamma returns; aligned with `clobTokenIds`. */
  outcomePrices?: readonly (string | number)[] | string | null | undefined;
  /** Present on V2 markets; anything but `resolved` is not final. */
  resolutionStatus?: string | null | undefined;
  /** Display only: the market question. */
  question?: string | null | undefined;
  /** Display only: array, or the JSON-encoded string Gamma returns; aligned with `clobTokenIds`. */
  outcomes?: readonly string[] | string | null | undefined;
}

/** A market's payouts must sum to 1 within this slack, or the prices are not final. */
const SETTLE_SUM_TOLERANCE = 0.001;

function decodeList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Gamma market timestamps are not ISO: `2026-12-03 05:16:33.676557+00` (space, a two-digit
 * offset, six fractional digits); event timestamps are ISO (`...Z`). Normalise, then parse;
 * anything that still does not parse is null, never a guess.
 */
function parseGammaTime(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return null;
  let iso = text
    .replace(" ", "T")
    .replace(/([+-]\d{2})$/, "$1:00")
    .replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
    .replace(/(\.\d{3})\d+/, "$1");
  // A date-time with no offset is UTC. Date.parse would read it as the machine's local time.
  if (/T\d{2}:\d{2}/.test(iso) && !/(Z|[+-]\d{2}:\d{2})$/i.test(iso)) iso = `${iso}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Resolution of one Gamma market, or null while it is not final: not closed, no
 * `closedTime`, a V2 `resolutionStatus` other than `resolved`, or prices that do not
 * line up with the tokens or do not sum to 1. Null means "ask again later", never a guess.
 */
export function resolutionFromGamma(market: GammaMarketLike): ConditionResolution | null {
  if (market.closed !== true) return null;
  if (market.resolutionStatus != null && market.resolutionStatus !== "resolved") return null;
  const closedAtMs = parseGammaTime(market.closedTime);
  const tokens = decodeList(market.clobTokenIds);
  const prices = decodeList(market.outcomePrices);
  if (closedAtMs === null || !tokens || !prices || tokens.length === 0) return null;
  if (tokens.length !== prices.length) return null;
  const settlePriceByToken: Record<string, number> = {};
  let sum = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const entry = prices[i];
    // An empty or null payout is not a 0 payout: Number("") and Number(null) are both 0.
    if (typeof entry === "string" ? entry.trim() === "" : typeof entry !== "number") return null;
    const price = Number(entry);
    if (typeof token !== "string" || token === "") return null;
    if (!Number.isFinite(price) || price < 0 || price > 1) return null;
    settlePriceByToken[token] = price;
    sum += price;
  }
  if (Math.abs(sum - 1) > SETTLE_SUM_TOLERANCE) return null;
  return { closedAtMs, settlePriceByToken };
}

/**
 * The ordered token ids of a Gamma market and its outcome labels (display only), exactly as
 * Gamma lists them. `resolutionFromGamma` keys payouts by token; this keeps the order that the
 * stored `poly_market_resolutions` arrays need.
 */
export function gammaTokenLists(market: GammaMarketLike): {
  tokenIds: string[];
  outcomes: string[] | null;
} | null {
  const tokens = decodeList(market.clobTokenIds);
  if (!tokens || tokens.length === 0 || tokens.some((t) => typeof t !== "string" || t === "")) {
    return null;
  }
  const labels = decodeList(market.outcomes);
  const outcomes =
    labels && labels.length === tokens.length && labels.every((l) => typeof l === "string")
      ? (labels as string[])
      : null;
  return { tokenIds: tokens as string[], outcomes };
}

/** What Gamma says about one event (the market grain). */
export interface EventResolution {
  closed: boolean;
  /** Gamma event `closedTime`, epoch ms; null when Gamma gives none. */
  closedAtMs: number | null;
}

/** The Gamma event fields the calculator reads. */
export interface GammaEventLike {
  closed?: boolean | null | undefined;
  closedTime?: string | null | undefined;
}

/** `closed` is strict: only `true` closes an event, so an absent field never finishes a market. */
export function eventResolutionFromGamma(event: GammaEventLike): EventResolution {
  return {
    closed: event.closed === true,
    closedAtMs: parseGammaTime(event.closedTime),
  };
}

export interface MarketSideV2 {
  legs: number;
  costUsdc: number;
  pnlUsdc: number;
  /** Percent; null when the side has no cost. */
  returnPct: number | null;
  /** Σ `entry_fees_usdc` of the side's legs. */
  feesUsdc: number;
}

export interface MarketDeltaRowV2 {
  market: string;
  /** Latest Gamma `closedTime` over every condition either side touched, epoch ms. */
  finishedAtMs: number;
  ours: MarketSideV2;
  target: MarketSideV2;
  /** Our cost is above 0. */
  entered: boolean;
  /** target return - our return, percent. Diagnosis only; null when not entered. */
  signedGapPct: number | null;
  /** The measure: |signed gap|. Null when not entered. */
  absGapPct: number | null;
}

export type MarketUnavailableReason =
  | "unresolved"
  | "event_open"
  | "event_stuck"
  | "settlement_grace"
  | "no_target_legs"
  | "target_without_cost"
  | "ambiguous_current_size"
  | "unsupported_status"
  | "invalid_number"
  | "missing_settle_price";

export interface MarketSkippedV2 {
  market: string;
  reason: MarketUnavailableReason;
}

export interface MarketDeltaRowsV2 {
  /** Finished, unambiguous markets of the target: one saved row each. */
  rows: MarketDeltaRowV2[];
  /** Markets in `rows` that finished by the 24 h stuck-event fallback; the run reports the count. */
  stuckEventMarkets: string[];
  /** Markets that have no row, and why. Readers report them; they never show a zero. */
  skipped: MarketSkippedV2[];
}

export interface MarketDeltaSummaryV2 extends MarketDeltaRowsV2 {
  /** Target markets that finished in the window. */
  eligibleMarkets: number;
  /** Eligible markets where our cost is above 0. */
  comparableMarkets: number;
  /** 100 x comparable / eligible. */
  followRatePct: number | null;
  /** KPI: 100 x (comparable with |gap| <= threshold) / eligible. */
  withinThresholdSharePct: number | null;
  /** Diagnostic only: the same count over comparable markets. */
  withinThresholdShareOfComparablePct: number | null;
  /** Over comparable markets; null below `minComparable`. */
  medianAbsGapPct: number | null;
  meanAbsGapPct: number | null;
}

interface LegAccumulator {
  legs: number;
  cost: number;
  pnl: number;
  fees: number;
}

const marketKey = (leg: PublicLeg): string => leg.event_slug || leg.condition_id.toLowerCase();

const finiteNumbers = (leg: PublicLeg): boolean =>
  [leg.avg_price, leg.total_size, leg.current_size, leg.total_cost_usdc, leg.realized_pnl].every(
    Number.isFinite,
  ) &&
  (leg.entry_fees_usdc === undefined || Number.isFinite(leg.entry_fees_usdc));

/**
 * Cost of a CLOSED leg. The vendor cost already holds the entry fee, but the row only shows
 * it through `avg_price`, which is TRUNCATED to 4 decimals (not rounded). So a cheap
 * winner misses by more than 0.1% if cost = `avg_price x total_size`.
 *   - |percent_realized_pnl| >= 10: cost = 100 x realized_pnl / percent_realized_pnl (exact
 *     to the vendor's own rounding, and independent of the price truncation).
 *   - otherwise: (avg_price + 0.00005) x total_size, the middle of the truncation range.
 */
function closedLegCost(leg: PublicLeg): number {
  const pct = leg.percent_realized_pnl;
  if (typeof pct === "number" && Number.isFinite(pct) && Math.abs(pct) >= RATIO_COST_MIN_PCT) {
    return (100 * leg.realized_pnl) / pct;
  }
  return (leg.avg_price + AVG_PRICE_TRUNCATION_MIDPOINT) * leg.total_size;
}

/** Fold one wallet's legs into per-market cost, P&L and fees; flag what cannot be scored. */
function foldSide(
  legs: readonly PublicLeg[],
  resolutions: ReadonlyMap<string, ConditionResolution>,
  bad: Map<string, MarketUnavailableReason>,
): { side: Map<string, LegAccumulator>; conditions: Map<string, Set<string>> } {
  const side = new Map<string, LegAccumulator>();
  const conditions = new Map<string, Set<string>>();
  const flag = (market: string, reason: MarketUnavailableReason) => {
    if (!bad.has(market)) bad.set(market, reason);
  };
  for (const leg of legs) {
    const market = marketKey(leg);
    const condition = leg.condition_id.toLowerCase();
    const touched = conditions.get(market) ?? new Set<string>();
    touched.add(condition);
    conditions.set(market, touched);
    if (!finiteNumbers(leg)) {
      flag(market, "invalid_number");
      continue;
    }
    let cost: number;
    let pnl: number;
    if (leg.status === "CLOSED") {
      // A CLOSED leg is emptied; shares left on it make the leg ambiguous.
      if (leg.current_size !== 0) {
        flag(market, "ambiguous_current_size");
        continue;
      }
      cost = closedLegCost(leg);
      if (!Number.isFinite(cost) || cost < 0) {
        flag(market, "invalid_number");
        continue;
      }
      pnl = leg.realized_pnl;
    } else if (leg.status === "REDEEMABLE") {
      if (leg.current_size !== leg.total_size) {
        flag(market, "ambiguous_current_size");
        continue;
      }
      // Dust rows can carry a negative cost; an unusable cost makes the market unavailable.
      if (!(leg.total_cost_usdc >= 0)) {
        flag(market, "invalid_number");
        continue;
      }
      const resolution = resolutions.get(condition);
      // An unresolved condition is reported by the finished check, not here.
      if (!resolution) continue;
      const settle = resolution.settlePriceByToken[leg.token_id];
      if (settle === undefined) {
        flag(market, "missing_settle_price");
        continue;
      }
      cost = leg.total_cost_usdc;
      pnl = leg.current_size * settle - leg.total_cost_usdc;
    } else {
      flag(market, "unsupported_status");
      continue;
    }
    const acc = side.get(market) ?? { legs: 0, cost: 0, pnl: 0, fees: 0 };
    acc.legs += 1;
    acc.cost += cost;
    acc.pnl += pnl;
    acc.fees += leg.entry_fees_usdc ?? 0;
    side.set(market, acc);
  }
  return { side, conditions };
}

const EMPTY_SIDE: LegAccumulator = { legs: 0, cost: 0, pnl: 0, fees: 0 };

function sideResult(acc: LegAccumulator): MarketSideV2 {
  return {
    legs: acc.legs,
    costUsdc: round(acc.cost, 6),
    pnlUsdc: round(acc.pnl, 6),
    // Decide on the stored (rounded) cost, so a cost the row stores as 0 never carries a return.
    returnPct: round(acc.cost, 6) > 0 ? round((100 * acc.pnl) / acc.cost, 6) : null,
    feesUsdc: round(acc.fees, 6),
  };
}

/**
 * One row per finished market of the target: the only place a return, a gap or a fee
 * share is computed. Pure; the caller supplies both wallets' whole public books, the
 * Gamma resolutions of conditions and events, and the clock.
 */
export function computeMarketDeltaRowsV2(input: {
  ours: readonly PublicLeg[];
  target: readonly PublicLeg[];
  /** Lowercased condition id -> resolution. A missing condition is unresolved. */
  resolutions: ReadonlyMap<string, ConditionResolution>;
  /** Event slug (the market key) -> Gamma event state. A missing event is unresolved. */
  events: ReadonlyMap<string, EventResolution>;
  now: Date;
  graceMs?: number;
  /**
   * Market keys where either wallet holds an `OPEN` leg. Undefined means the `OPEN` read was
   * not done, so the stuck-event fallback is off; an empty set means "read, none open".
   */
  openLegMarkets?: ReadonlySet<string>;
}): MarketDeltaRowsV2 {
  const graceMs = input.graceMs ?? SETTLEMENT_GRACE_MS;
  const bad = new Map<string, MarketUnavailableReason>();
  const eventKeyed = new Set<string>(
    [...input.ours, ...input.target].filter((l) => l.event_slug).map(marketKey),
  );
  const ours = foldSide(input.ours, input.resolutions, bad);
  const target = foldSide(input.target, input.resolutions, bad);
  const rows: MarketDeltaRowV2[] = [];
  const skipped: MarketSkippedV2[] = [];
  const stuckEventMarkets: string[] = [];
  const markets = new Set<string>([...target.conditions.keys(), ...ours.conditions.keys()]);
  for (const market of [...markets].sort()) {
    if (!target.conditions.has(market)) {
      skipped.push({ market, reason: "no_target_legs" });
      continue;
    }
    const touched = new Set<string>([
      ...(target.conditions.get(market) ?? []),
      ...(ours.conditions.get(market) ?? []),
    ]);
    if ([...touched].some((c) => !input.resolutions.has(c))) {
      skipped.push({ market, reason: "unresolved" });
      continue;
    }
    // A market keyed by an event slug is finished only when Gamma closed the EVENT too:
    // a staged event (halftime closed, full game open) is not finished. A market keyed by
    // a bare condition id has no event to ask.
    let eventClosedAtMs = 0;
    let stuck = false;
    if (eventKeyed.has(market)) {
      const event = input.events.get(market);
      if (!event) {
        skipped.push({ market, reason: "unresolved" });
        continue;
      }
      if (event.closed) {
        // A closed event with no parsable closedTime has no finish time: never treat it as 0.
        if (event.closedAtMs === null || !Number.isFinite(event.closedAtMs)) {
          skipped.push({ market, reason: "unresolved" });
          continue;
        }
        eventClosedAtMs = event.closedAtMs;
      } else {
        // Stuck event: every touched market closed, the event never did. It counts as finished
        // 24 h after its last touched condition closed, only when the OPEN read was done and
        // neither wallet holds an OPEN leg in it.
        const lastConditionMs = Math.max(
          ...[...touched].map((c) => input.resolutions.get(c)?.closedAtMs ?? 0),
        );
        const old = input.now.getTime() - lastConditionMs >= STUCK_EVENT_MS;
        const noOpenLeg = input.openLegMarkets !== undefined && !input.openLegMarkets.has(market);
        if (!(old && noOpenLeg)) {
          skipped.push({ market, reason: old ? "event_stuck" : "event_open" });
          continue;
        }
        stuck = true;
        eventClosedAtMs = lastConditionMs + STUCK_EVENT_MS;
      }
    }
    const reason = bad.get(market);
    if (reason) {
      skipped.push({ market, reason });
      continue;
    }
    const finishedAtMs = Math.max(
      eventClosedAtMs,
      ...[...touched].map((c) => input.resolutions.get(c)?.closedAtMs ?? 0),
    );
    if (!stuck && input.now.getTime() - finishedAtMs < graceMs) {
      skipped.push({ market, reason: "settlement_grace" });
      continue;
    }
    const t = target.side.get(market) ?? EMPTY_SIDE;
    const o = ours.side.get(market) ?? EMPTY_SIDE;
    // Presence is decided on the costs as the row stores them (6 decimals), so the saved row
    // satisfies its own CHECKs: `entered` is exactly "our stored cost > 0".
    if (!(round(t.cost, 6) > 0)) {
      skipped.push({ market, reason: "target_without_cost" });
      continue;
    }
    const entered = round(o.cost, 6) > 0;
    const gap = entered ? (100 * t.pnl) / t.cost - (100 * o.pnl) / o.cost : null;
    const signedGapPct = gap === null ? null : round(gap, 6);
    if (stuck) stuckEventMarkets.push(market);
    rows.push({
      market,
      finishedAtMs,
      ours: sideResult(o),
      target: sideResult(t),
      entered,
      signedGapPct,
      // |stored signed gap|, so abs_gap_pct = abs(signed_gap_pct) holds on the stored values.
      absGapPct: signedGapPct === null ? null : Math.abs(signedGapPct),
    });
  }
  return { rows, skipped, stuckEventMarkets };
}

/**
 * `computeMarketDeltaRowsV2` plus the window aggregates a reader shows. Eligible markets
 * are the target's finished markets with `finishedAt` in [windowStart, windowEnd).
 */
export function summarizeMarketDeltaV2(input: {
  ours: readonly PublicLeg[];
  target: readonly PublicLeg[];
  resolutions: ReadonlyMap<string, ConditionResolution>;
  events: ReadonlyMap<string, EventResolution>;
  now: Date;
  graceMs?: number;
  openLegMarkets?: ReadonlySet<string>;
  windowStart?: Date;
  windowEnd?: Date;
  minComparable?: number;
  /** |gap| at or below this many percent counts as faithful. */
  thresholdPct?: number;
}): MarketDeltaSummaryV2 {
  const { rows: all, skipped, stuckEventMarkets } = computeMarketDeltaRowsV2(input);
  const from = input.windowStart?.getTime() ?? Number.NEGATIVE_INFINITY;
  const to = input.windowEnd?.getTime() ?? Number.POSITIVE_INFINITY;
  const rows = all.filter((r) => r.finishedAtMs >= from && r.finishedAtMs < to);
  const comparable = rows.filter((r) => r.entered);
  const abs = comparable.map((r) => r.absGapPct ?? 0).sort((a, b) => a - b);
  const within = abs.filter((v) => v <= (input.thresholdPct ?? MARKET_DELTA_THRESHOLD_PCT)).length;
  const valid = abs.length >= (input.minComparable ?? MIN_COMPARABLE_MARKETS);
  const mid = Math.floor(abs.length / 2);
  return {
    rows,
    skipped,
    stuckEventMarkets: stuckEventMarkets.filter((m) => rows.some((r) => r.market === m)),
    eligibleMarkets: rows.length,
    comparableMarkets: comparable.length,
    followRatePct: rows.length > 0 ? round((100 * comparable.length) / rows.length, 6) : null,
    withinThresholdSharePct: rows.length > 0 ? round((100 * within) / rows.length, 6) : null,
    withinThresholdShareOfComparablePct:
      abs.length > 0 ? round((100 * within) / abs.length, 6) : null,
    medianAbsGapPct: valid
      ? round(abs.length % 2 ? (abs[mid] ?? 0) : ((abs[mid - 1] ?? 0) + (abs[mid] ?? 0)) / 2, 6)
      : null,
    meanAbsGapPct: valid ? round(abs.reduce((s, v) => s + v, 0) / abs.length, 6) : null,
  };
}
