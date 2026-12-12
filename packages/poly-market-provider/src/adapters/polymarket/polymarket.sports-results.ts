// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/sports-results`
 * Purpose: Bounded read of official-final sports results (Polymarket Gamma)
 *   mapped to the exact moneyline winner token, plus a one-token CLOB book
 *   read. Feeds the late-settle dry-run scan (task.1791071059).
 * Scope: Public HTTP reads + pure translation. No auth, no writes, no orders.
 * Invariants:
 *   - FINAL_MEANS_SOURCE_FINAL — a game is final only when Gamma reports
 *     `ended: true`, a final `period` (FT/VFT), a `finishedTimestamp` and a
 *     two-number score. Book or UMA prices never make a final.
 *   - SCORE_DECIDES_ONLY_ALLOWLISTED — only sports where the final score alone
 *     decides the moneyline produce a fact: basketball (nba, wnba, cbb, cwbb;
 *     OT is in the score and in the moneyline), NHL (OT/SO decide the
 *     moneyline) and soccer (Gamma sport tag 100350; three-way regulation legs,
 *     refused when the game ran long enough to include extra time). Everything
 *     else (cricket — a multi-day draw can show unequal runs — tennis, NFL,
 *     esports, ...) is `sport_unsupported`.
 *   - EXACT_WINNER_MAPPING — a market maps only when its two outcomes are
 *     exactly the event's two team names, or it is a Yes/No "Will <team> win"
 *     leg whose groupItemTitle is exactly one team. Winner = higher score in
 *     `teams` order. Draws, the draw leg and any ambiguity refuse.
 *   - REVIEW_IS_DERIVED — `pendingReview` is true when any of the event's
 *     moneyline markets shows a UMA dispute, false when a UMA proposal exists
 *     with no dispute, and null when no UMA proposal exists yet. Late-settle
 *     entry allows null (a proposal arrives ~5 min after the final, past the
 *     edge) and refuses only true (late-settle-algorithm, inbox 7f522843, B2).
 *   - PROTOCOL_RECORDED — v1 and v2 (ExchangeV3) markets both map; the Gamma
 *     `version` rides on the candidate as `protocolVersion` (window 2 allows
 *     V2; settlement gap: task.1791071016, bug.5099). Missing or unknown
 *     versions refuse as `protocol_unsupported`, matching the CLOB registry.
 *   - BOUNDED_READS — one Gamma /markets page (moneyline only, ≤100) plus one
 *     /events call for ≤MAX_FINISHED_EVENTS finished games per scan; one /book
 *     per token; one closed-moneyline page (≤100, newest closedTime first) for
 *     the UMA wait (task.1791071067). Saturation is reported, never hidden.
 *   - CLOSED_AT_IS_GAMMA_CLOSED_TIME — a closed row's closed_at is Gamma
 *     `closedTime`, a proxy for settlement (not proven settlement); umaEndDate
 *     and the UMA status ride beside it, never substitute for it.
 *   - WAIT_NEVER_FABRICATED — wait = closedTime − event finishedTimestamp. A
 *     missing stamp or a negative interval is `unreadable` with a reason and
 *     null minutes, never zero or a negative number.
 *   - SERIES_NOT_SPORT — closed rows carry Gamma `seriesSlug`; the nested event
 *     has no sport object, so the sport allowlist is never claimed for them.
 *   - BAD_REPLY_THROWS — every reply is zod-validated; an unreadable reply
 *     throws, it never becomes "no events" or "no ask".
 *   - REQUESTED_EVENT_IDENTITY — absent or duplicate requested replies remain
 *     unavailable observations; unrequested events never supply result facts.
 *   - UNKNOWN_IS_NULL — an unreadable fee schedule is null, never 0.
 * Side-effects: IO (HTTP GET to gamma-api and clob public endpoints).
 * Links: task.1791071059, task.1791071067, story.5038
 * @public
 */

import { z } from "zod";

export const GAMMA_SPORTS_RESULT_SOURCE_ID = "polymarket-gamma-sports-events";
const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_CLOB_BASE_URL = "https://clob.polymarket.com";
/** Gamma sport tag shared by every soccer competition. */
export const GAMMA_SOCCER_TAG_ID = "100350";
/** Sports where the final score (incl. OT/SO) alone decides the moneyline. */
export const SCORE_DECIDES_SPORTS: ReadonlySet<string> = new Set([
  "nba",
  "wnba",
  "cbb",
  "cwbb",
  "nhl",
]);
/** Kick-off → finished longer than this may include extra time (regulation ≈ 1h55m). */
export const SOCCER_MAX_REGULATION_WALL_MS = 2 * 60 * 60 * 1000 + 15 * 60 * 1000;
export const MAX_FINISHED_EVENTS = 20;
export const MONEYLINE_PAGE_LIMIT = 100;
/** Trigger read bound: at most this many 100-market pages per tick. */
export const MAX_TRIGGER_PAGES = 5;
const FINAL_PERIODS: ReadonlySet<string> = new Set(["FT", "VFT"]);

export type SportsFinalRefusal =
  | "not_final"
  | "no_finished_timestamp"
  | "score_unreadable"
  | "draw"
  | "sport_unsupported"
  | "possible_extra_time"
  | "teams_ambiguous"
  | "not_two_team_moneyline"
  | "token_mapping_invalid"
  | "market_closed"
  | "not_accepting_orders"
  | "event_not_read"
  | "protocol_unsupported";

export interface SportsFinalFact {
  readonly sourceId: string;
  readonly sourceUri: string;
  readonly eventId: string;
  readonly gameId: string;
  readonly sport: string;
  readonly winnerTokenId: string;
  readonly winnerName: string;
  readonly score: string;
  readonly period: string;
  readonly status: "final";
  /** Derived from UMA dispute state; null = unknowable (planner refuses). */
  readonly pendingReview: boolean | null;
  readonly publishedAtMs: number;
  readonly observedAtMs: number;
}

export interface SportsMoneylineCandidate {
  readonly eventSlug: string;
  readonly conditionId: string;
  readonly question: string;
  /** Winner/loser tokens only when an official-final fact maps them; else null. */
  readonly winningTokenId: string | null;
  readonly losingTokenId: string | null;
  readonly tickSize: number | null;
  readonly minOrderShares: number | null;
  /** Maker fee USDC/share: 0 when fees are off or the schedule is taker-only; null when unknown. */
  readonly makerFeePerShare: number | null;
  readonly umaResolutionStatus: string | null;
  readonly fact: SportsFinalFact | null;
  readonly refusal: SportsFinalRefusal | null;
  /** Source fields as read (events read only), so a refusal can be explained. */
  readonly observed?: SportsObservedState | null;
  /** Gamma market `version` ("v1", "v2"); null when absent. */
  readonly protocolVersion?: string | null;
}

/** Event-level read failure: no condition, token or result was established. */
export interface SportsEventUnavailable {
  readonly kind: "unavailable";
  readonly sourceId: string;
  readonly sourceUri: string;
  readonly eventId: string;
  readonly observedAtMs: number;
  readonly refusal:
    | "event_not_read"
    | "event_id_duplicate"
    | "event_not_requested"
    | "event_read_limit"
    | "event_markets_empty"
    | "event_moneyline_unavailable";
}

export type SportsEventReadObservation =
  | SportsMoneylineCandidate
  | SportsEventUnavailable;

export interface SportsObservedState {
  readonly ended: boolean | null;
  readonly period: string | null;
  readonly score: string | null;
  readonly version: string | null;
  readonly acceptingOrders: boolean | null;
}

export interface SportsFinalsRead {
  readonly candidates: readonly SportsMoneylineCandidate[];
  /** Moneyline markets returned by the bounded /markets page. */
  readonly marketsReturned: number;
  /** True when the page was full — the window may hold more markets. */
  readonly pageSaturated: boolean;
  readonly finishedEvents: number;
  readonly eventsRead: number;
}

/** One moneyline game on the unresolved page: the cheap trigger read. */
export interface MoneylineEventState {
  readonly eventId: string;
  readonly eventSlug: string;
  readonly ended: boolean;
  readonly live: boolean;
  readonly sourceLive: boolean | null;
  readonly sourceEnded: boolean | null;
  readonly eventStartTime: string | null;
  readonly marketGameStartTime: string | null;
  readonly marketEndDate: string | null;
  readonly eventEndDate: string | null;
  readonly period: string | null;
  /** Outcome token ids of the event's moneyline markets (pre-warm input). */
  readonly tokenIds: readonly string[];
}

export interface MoneylineEventsRead {
  readonly events: readonly MoneylineEventState[];
  readonly marketsReturned: number;
  readonly pageSaturated: boolean;
}

export interface ClobBookTop {
  readonly tokenId: string;
  readonly bestAsk: number | null;
  readonly bestAskShares: number | null;
  readonly bestBid: number | null;
  readonly bestBidShares: number | null;
  readonly tickSize: number;
  readonly minOrderShares: number;
  readonly observedAtMs: number;
}

export type ResolutionUnreadable =
  | "missing_finished_timestamp"
  | "missing_closed_time"
  | "negative_interval";

/** One recently closed moneyline market, for the UMA-wait measurement. */
export interface ClosedMoneyline {
  readonly conditionId: string;
  readonly eventSlug: string;
  readonly seriesSlug: string | null;
  readonly question: string;
  /** Gamma event `finishedTimestamp` (official final); null when absent. */
  readonly finishedAtMs: number | null;
  /** Gamma market `closedTime`; null when absent or unparseable. */
  readonly closedAtMs: number | null;
  readonly umaEndDateMs: number | null;
  readonly umaResolutionStatus: string | null;
  /** closedAt − finishedAt in minutes (2 dp); null whenever `unreadable` is set. */
  readonly waitMinutes: number | null;
  readonly unreadable: ResolutionUnreadable | null;
}

export interface ClosedMoneylinesRead {
  readonly markets: readonly ClosedMoneyline[];
  readonly marketsReturned: number;
  readonly pageSaturated: boolean;
}

const idSchema = z.union([z.string(), z.number()]).transform(String);

const GammaMarketSchema = z
  .object({
    conditionId: z.string().min(1),
    question: z.string().nullish(),
    gameStartTime: z.string().nullish(),
    endDate: z.string().nullish(),
    sportsMarketType: z.string().nullish(),
    outcomes: z.string().nullish(),
    clobTokenIds: z.string().nullish(),
    acceptingOrders: z.boolean().nullish(),
    closed: z.boolean().nullish(),
    groupItemTitle: z.string().nullish(),
    orderPriceMinTickSize: z.union([z.number(), z.string()]).nullish(),
    orderMinSize: z.union([z.number(), z.string()]).nullish(),
    feesEnabled: z.boolean().nullish(),
    feeSchedule: z
      .object({ takerOnly: z.boolean().nullish() })
      .passthrough()
      .nullish(),
    umaResolutionStatus: z.string().nullish(),
    umaResolutionStatuses: z.union([z.string(), z.array(z.string())]).nullish(),
    /** Polymarket protocol version ("v1" UMA, "v2"). */
    version: z.string().nullish(),
  })
  .passthrough();

type GammaMarket = z.infer<typeof GammaMarketSchema>;

const NestedEventSchema = z
  .object({
    id: idSchema,
    slug: z.string().nullish(),
    ended: z.boolean().nullish(),
    live: z.boolean().nullish(),
    period: z.string().nullish(),
    startTime: z.string().nullish(),
    endDate: z.string().nullish(),
  })
  .passthrough();

export const GammaMoneylinePageSchema = z.array(
  GammaMarketSchema.extend({ events: z.array(NestedEventSchema).nullish() })
);

export const GammaClosedMoneylinePageSchema = z.array(
  GammaMarketSchema.extend({
    closedTime: z.string().nullish(),
    umaEndDate: z.string().nullish(),
    events: z
      .array(
        NestedEventSchema.extend({
          finishedTimestamp: z.string().nullish(),
          seriesSlug: z.string().nullish(),
        })
      )
      .nullish(),
  })
);
type GammaClosedMarket = z.infer<typeof GammaClosedMoneylinePageSchema>[number];

const GammaEventSchema = z
  .object({
    id: idSchema,
    slug: z.string().min(1),
    gameId: z.union([z.string(), z.number()]).nullish(),
    ended: z.boolean().nullish(),
    period: z.string().nullish(),
    score: z.string().nullish(),
    startTime: z.string().nullish(),
    finishedTimestamp: z.string().nullish(),
    teams: z
      .array(z.object({ name: z.string().nullish() }).passthrough())
      .nullish(),
    sport: z
      .object({ sport: z.string().nullish(), tags: z.string().nullish() })
      .passthrough()
      .nullish(),
    markets: z.array(GammaMarketSchema),
  })
  .passthrough();

export const GammaEventsReplySchema = z.array(GammaEventSchema);
type GammaEvent = z.infer<typeof GammaEventSchema>;

export const ClobBookReplySchema = z
  .object({
    asks: z.array(z.object({ price: z.string(), size: z.string() }).passthrough()),
    bids: z.array(z.object({ price: z.string(), size: z.string() }).passthrough()),
    tick_size: z.string(),
    min_order_size: z.string(),
  })
  .passthrough();

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function strings(v: string | null | undefined): (string | null)[] {
  if (typeof v !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed)
      ? parsed.map((x) => (typeof x === "string" && x.length > 0 ? x : null))
      : [];
  } catch {
    return [];
  }
}

function makerFee(market: GammaMarket): number | null {
  if (market.feesEnabled === false) return 0;
  if (market.feeSchedule?.takerOnly === true) return 0;
  return null;
}

function umaStatuses(market: GammaMarket): string[] {
  const raw = market.umaResolutionStatuses;
  const list = Array.isArray(raw)
    ? raw
    : strings(raw ?? null).filter((s): s is string => s !== null);
  return market.umaResolutionStatus ? [...list, market.umaResolutionStatus] : list;
}

/** REVIEW_IS_DERIVED — dispute → true; undisputed proposal → false; else null. */
export function deriveSportsPendingReview(
  markets: readonly GammaMarket[]
): boolean | null {
  const statuses = markets
    .filter((m) => m.sportsMarketType === "moneyline")
    .flatMap(umaStatuses)
    .map((s) => s.toLowerCase());
  if (statuses.some((s) => s.includes("disput"))) return true;
  if (statuses.some((s) => s === "proposed" || s === "resolved")) return false;
  return null;
}

function sportAllowed(event: GammaEvent): string | null {
  const code = event.sport?.sport ?? null;
  if (!code) return null;
  if (SCORE_DECIDES_SPORTS.has(code)) return code;
  const tags = (event.sport?.tags ?? "").split(",");
  return tags.includes(GAMMA_SOCCER_TAG_ID) ? code : null;
}

function baseOf(market: GammaMarket, eventSlug: string) {
  return {
    eventSlug,
    conditionId: market.conditionId,
    question: market.question ?? "",
    tickSize: num(market.orderPriceMinTickSize),
    minOrderShares: num(market.orderMinSize),
    makerFeePerShare: makerFee(market),
    umaResolutionStatus: latestUmaStatus(market),
    protocolVersion: market.version ?? null,
  };
}

/** `umaResolutionStatus`, else the last of `umaResolutionStatuses`, else null. */
function latestUmaStatus(market: GammaMarket): string | null {
  return market.umaResolutionStatus ?? umaStatuses(market).at(-1) ?? null;
}

function refusedCandidate(
  market: GammaMarket,
  eventSlug: string,
  refusal: SportsFinalRefusal
): SportsMoneylineCandidate {
  return {
    ...baseOf(market, eventSlug),
    winningTokenId: null,
    losingTokenId: null,
    fact: null,
    refusal,
  };
}

/** Minimal game state the winner rule reads. */
export interface SportsEventState {
  readonly teams: readonly (string | null)[];
  readonly period: string | null;
  readonly ended: boolean | null;
  readonly score: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  /** Allowlisted sport code, or null when the sport is unsupported. */
  readonly sport: string | null;
}

export type OfficialFinalVerdict =
  | Readonly<{ kind: "final"; winnerName: string; finishedAtMs: number }>
  | Readonly<{ kind: "refused"; refusal: SportsFinalRefusal }>;

/**
 * Pure winner rule: the higher score in `teams` order wins, only for a final,
 * allowlisted game with a readable score, distinct teams and no draw.
 */
export function officialFinalWinner(state: SportsEventState): OfficialFinalVerdict {
  const refuse = (refusal: SportsFinalRefusal): OfficialFinalVerdict => ({
    kind: "refused",
    refusal,
  });
  if (state.ended !== true || !FINAL_PERIODS.has(state.period ?? "")) {
    return refuse("not_final");
  }
  if (state.sport === null) return refuse("sport_unsupported");
  const finishedAtMs = Date.parse(state.finishedAt ?? "");
  if (!Number.isFinite(finishedAtMs)) return refuse("no_finished_timestamp");
  if (!SCORE_DECIDES_SPORTS.has(state.sport)) {
    const startMs = Date.parse(state.startedAt ?? "");
    if (
      !Number.isFinite(startMs) ||
      finishedAtMs - startMs > SOCCER_MAX_REGULATION_WALL_MS
    ) {
      return refuse("possible_extra_time");
    }
  }
  const match = /^(\d+)-(\d+)$/.exec(state.score ?? "");
  if (!match) return refuse("score_unreadable");
  const [first, second] = state.teams;
  if (state.teams.length !== 2 || !first || !second || first === second) {
    return refuse("teams_ambiguous");
  }
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (a === b) return refuse("draw");
  return { kind: "final", winnerName: a > b ? first : second, finishedAtMs };
}

/**
 * Pure: translate full Gamma sports events into moneyline candidates, each with
 * an official-final fact or a refusal.
 */
export function translateSportsFinals(
  events: readonly GammaEvent[],
  observedAtMs: number,
  gammaBaseUrl: string = DEFAULT_GAMMA_BASE_URL
): SportsMoneylineCandidate[] {
  const out: SportsMoneylineCandidate[] = [];
  for (const event of events) {
    const eventSlug = event.slug;
    const teams = (event.teams ?? []).map((t) => t.name ?? null);
    const sport = sportAllowed(event);
    const verdict = officialFinalWinner({
      teams,
      period: event.period ?? null,
      ended: event.ended ?? null,
      score: event.score ?? null,
      startedAt: event.startTime ?? null,
      finishedAt: event.finishedTimestamp ?? null,
      sport,
    });
    const eventRefusal = verdict.kind === "refused" ? verdict.refusal : null;
    const winnerName = verdict.kind === "final" ? verdict.winnerName : null;
    const finishedMs = verdict.kind === "final" ? verdict.finishedAtMs : NaN;
    const scoreText = event.score ?? "";
    const period = event.period ?? "";
    const pendingReview = deriveSportsPendingReview(event.markets);

    for (const market of event.markets) {
      if (market.sportsMarketType !== "moneyline") continue;
      const outcomes = strings(market.outcomes);
      const tokens = strings(market.clobTokenIds);
      let refusal: SportsFinalRefusal | null = eventRefusal;
      if (
        refusal === null &&
        (tokens.length !== 2 || !tokens[0] || !tokens[1] || tokens[0] === tokens[1])
      ) {
        refusal = "token_mapping_invalid";
      }
      const sameTeams =
        outcomes.length === 2 &&
        teams.length === 2 &&
        new Set(outcomes).size === 2 &&
        outcomes.every((o) => o !== null && teams.includes(o));
      // Three-way leg "Will <team> win ...?" (Yes/No) whose groupItemTitle is
      // exactly one team: Yes wins iff that team won (draws already refused).
      const legTeam = market.groupItemTitle ?? null;
      const teamLeg =
        !sameTeams &&
        outcomes.length === 2 &&
        outcomes[0] === "Yes" &&
        outcomes[1] === "No" &&
        legTeam !== null &&
        teams.filter((t) => t === legTeam).length === 1 &&
        (market.question ?? "").startsWith(`Will ${legTeam} win`);
      if (refusal === null && !sameTeams && !teamLeg) {
        refusal = "not_two_team_moneyline";
      }
      if (refusal === null && market.version !== "v1" && market.version !== "v2") {
        refusal = "protocol_unsupported";
      }
      const observed: SportsObservedState = {
        ended: event.ended ?? null,
        period: event.period ?? null,
        score: event.score ?? null,
        version: market.version ?? null,
        acceptingOrders: market.acceptingOrders ?? null,
      };
      if (refusal !== null || winnerName === null || sport === null) {
        out.push({
          ...refusedCandidate(market, eventSlug, refusal ?? "not_final"),
          observed,
        });
        continue;
      }
      const winnerIndex = sameTeams
        ? outcomes.indexOf(winnerName)
        : legTeam === winnerName
          ? 0
          : 1;
      const winnerTokenId = tokens[winnerIndex] as string;
      const loserTokenId = tokens[1 - winnerIndex] as string;
      // Trading eligibility must not erase a verified final used to detect corrections.
      const entryRefusal = market.closed === true
        ? "market_closed"
        : market.acceptingOrders !== true
          ? "not_accepting_orders"
          : null;
      out.push({
        ...baseOf(market, eventSlug),
        winningTokenId: entryRefusal === null ? winnerTokenId : null,
        losingTokenId: entryRefusal === null ? loserTokenId : null,
        refusal: entryRefusal,
        observed,
        fact: {
          sourceId: GAMMA_SPORTS_RESULT_SOURCE_ID,
          sourceUri: `${gammaBaseUrl}/events/slug/${eventSlug}`,
          eventId: event.id,
          gameId: String(event.gameId ?? ""),
          sport,
          winnerTokenId,
          winnerName,
          score: scoreText,
          period,
          status: "final",
          pendingReview,
          publishedAtMs: finishedMs,
          observedAtMs,
        },
      });
    }
  }
  return out;
}

const GAMMA_TIME =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?(?::\d{2})?)$/;

/**
 * Parse a Gamma timestamp: ISO (`2026-12-10T19:51:09Z`) or the Postgres forms
 * Gamma also returns (`2026-12-10 19:51:13.85+00`, `...+00:00:00`). A value
 * without a zone, or with nonzero seconds in the offset, is null.
 */
export function parseGammaTimestamp(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const m = GAMMA_TIME.exec(raw.trim());
  if (!m) return null;
  const [, date, time, frac, zone] = m as unknown as [
    string,
    string,
    string,
    string | undefined,
    string,
  ];
  const ms = (frac ?? "").padEnd(3, "0").slice(0, 3);
  let tz = zone;
  if (tz !== "Z") {
    const digits = tz.slice(1).replace(/:/g, "");
    const ss = digits.slice(4, 6);
    if (ss !== "" && ss !== "00") return null;
    tz = `${tz[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || "00"}`;
  }
  const t = Date.parse(`${date}T${time}.${ms}${tz}`);
  return Number.isFinite(t) ? t : null;
}

/** Pure: the UMA wait between two source stamps, or why it is unreadable. */
export function resolutionWait(
  finishedAtMs: number | null,
  closedAtMs: number | null
): { waitMinutes: number | null; unreadable: ResolutionUnreadable | null } {
  if (finishedAtMs === null) {
    return { waitMinutes: null, unreadable: "missing_finished_timestamp" };
  }
  if (closedAtMs === null) {
    return { waitMinutes: null, unreadable: "missing_closed_time" };
  }
  const ms = closedAtMs - finishedAtMs;
  if (ms < 0) return { waitMinutes: null, unreadable: "negative_interval" };
  return { waitMinutes: Math.round(ms / 600) / 100, unreadable: null };
}

/** Pure: translate one closed-moneyline page into UMA-wait rows. */
export function translateClosedMoneylines(
  page: readonly GammaClosedMarket[]
): ClosedMoneyline[] {
  const out: ClosedMoneyline[] = [];
  for (const market of page) {
    if (market.sportsMarketType !== "moneyline" || market.closed !== true) continue;
    const event = market.events?.[0];
    const finishedAtMs =
      event?.ended === true ? parseGammaTimestamp(event.finishedTimestamp) : null;
    const closedAtMs = parseGammaTimestamp(market.closedTime);
    out.push({
      conditionId: market.conditionId,
      eventSlug: event?.slug ?? "",
      seriesSlug: event?.seriesSlug ?? null,
      question: market.question ?? "",
      finishedAtMs,
      closedAtMs,
      umaEndDateMs: parseGammaTimestamp(market.umaEndDate),
      umaResolutionStatus: latestUmaStatus(market),
      ...resolutionWait(finishedAtMs, closedAtMs),
    });
  }
  return out;
}

export interface SportsResultsClientConfig {
  readonly gammaBaseUrl?: string;
  readonly clobBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class PolymarketSportsResultsClient {
  private readonly gammaBaseUrl: string;
  private readonly clobBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config?: SportsResultsClientConfig) {
    this.gammaBaseUrl = config?.gammaBaseUrl ?? DEFAULT_GAMMA_BASE_URL;
    this.clobBaseUrl = config?.clobBaseUrl ?? DEFAULT_CLOB_BASE_URL;
    this.timeoutMs = config?.timeoutMs ?? 5_000;
    this.fetchImpl = config?.fetchImpl ?? fetch;
  }

  private async getJson<T>(
    url: URL,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) throw new Error(`aborted ${url.pathname}`);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
        headers: { "Accept-Encoding": "gzip" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${url.pathname}`);
      }
      const parsed = schema.safeParse(await response.json());
      if (!parsed.success) {
        throw new Error(`unreadable reply ${url.pathname}`);
      }
      return parsed.data;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Two bounded Gamma reads: (1) one page of unresolved moneyline markets whose
   * endDate is in the window; (2) the full events (teams, sport, finish time)
   * for ≤MAX_FINISHED_EVENTS of those games already reported ended. Markets of
   * unfinished games are returned refused (`not_final`) without an event read.
   */
  async listOfficialFinalMoneylines(params: {
    endDateMin: Date;
    endDateMax: Date;
    observedAtMs: () => number;
    signal?: AbortSignal;
  }): Promise<SportsFinalsRead> {
    const marketsUrl = new URL("/markets", this.gammaBaseUrl);
    marketsUrl.searchParams.set("sports_market_types", "moneyline");
    marketsUrl.searchParams.set("closed", "false");
    marketsUrl.searchParams.set("end_date_min", params.endDateMin.toISOString());
    marketsUrl.searchParams.set("end_date_max", params.endDateMax.toISOString());
    marketsUrl.searchParams.set("limit", String(MONEYLINE_PAGE_LIMIT));
    const page = await this.getJson(
      marketsUrl,
      GammaMoneylinePageSchema,
      params.signal
    );

    const finishedIds: string[] = [];
    const unfinished: SportsMoneylineCandidate[] = [];
    for (const market of page) {
      if (market.sportsMarketType !== "moneyline") continue;
      const event = market.events?.[0];
      if (event?.ended === true) {
        if (!finishedIds.includes(event.id)) finishedIds.push(event.id);
      } else {
        unfinished.push(refusedCandidate(market, event?.slug ?? "", "not_final"));
      }
    }
    finishedIds.sort();
    const readIds = finishedIds.slice(0, MAX_FINISHED_EVENTS);
    let events: GammaEvent[] = [];
    if (readIds.length > 0) {
      const eventsUrl = new URL("/events", this.gammaBaseUrl);
      for (const id of readIds) eventsUrl.searchParams.append("id", id);
      eventsUrl.searchParams.set("limit", String(readIds.length));
      events = await this.getJson(eventsUrl, GammaEventsReplySchema, params.signal);
    }
    const observedAtMs = params.observedAtMs();
    const finished = translateSportsFinals(events, observedAtMs, this.gammaBaseUrl);
    const seen = new Set(finished.map((c) => c.conditionId));
    const unread: SportsMoneylineCandidate[] = [];
    for (const market of page) {
      const event = market.events?.[0];
      // Any ended market without a translated row — over the read cap, or an
      // id /events did not return — is refused visibly, never dropped.
      if (
        event?.ended === true &&
        market.sportsMarketType === "moneyline" &&
        !seen.has(market.conditionId)
      ) {
        unread.push(refusedCandidate(market, event.slug ?? "", "event_not_read"));
      }
    }
    return {
      candidates: [...finished, ...unread, ...unfinished],
      marketsReturned: page.length,
      pageSaturated: page.length >= MONEYLINE_PAGE_LIMIT,
      finishedEvents: finishedIds.length,
      eventsRead: events.length,
    };
  }

  /**
   * The trigger read (task.1791071063): one Gamma /markets page of unresolved
   * moneylines whose endDate (about the start time) is in the window, reduced
   * to one row per event with its `ended` / `live` flags. No /events call.
   */
  async listMoneylineEvents(params: {
    endDateMin: Date;
    endDateMax: Date;
    signal?: AbortSignal;
  }): Promise<MoneylineEventsRead> {
    // Pages until a short page, at most MAX_TRIGGER_PAGES: one call when the
    // window holds fewer than 100 moneylines; saturation is reported, never hidden.
    const page: z.infer<typeof GammaMoneylinePageSchema> = [];
    let saturated = false;
    for (let i = 0; i < MAX_TRIGGER_PAGES; i += 1) {
      const url = new URL("/markets", this.gammaBaseUrl);
      url.searchParams.set("sports_market_types", "moneyline");
      url.searchParams.set("closed", "false");
      url.searchParams.set("end_date_min", params.endDateMin.toISOString());
      url.searchParams.set("end_date_max", params.endDateMax.toISOString());
      url.searchParams.set("limit", String(MONEYLINE_PAGE_LIMIT));
      url.searchParams.set("offset", String(i * MONEYLINE_PAGE_LIMIT));
      const chunk = await this.getJson(url, GammaMoneylinePageSchema, params.signal);
      page.push(...chunk);
      saturated = chunk.length >= MONEYLINE_PAGE_LIMIT;
      if (!saturated) break;
    }
    const byId = new Map<string, MoneylineEventState>();
    for (const market of page) {
      if (market.sportsMarketType !== "moneyline") continue;
      const event = market.events?.[0];
      if (!event) continue;
      const tokens = strings(market.clobTokenIds).filter(
        (t): t is string => t !== null
      );
      const prior = byId.get(event.id);
      byId.set(event.id, {
        eventId: event.id,
        eventSlug: event.slug ?? "",
        ended: event.ended === true,
        live: event.live === true,
        sourceLive: event.live ?? null,
        sourceEnded: event.ended ?? null,
        eventStartTime: event.startTime ?? null,
        marketGameStartTime: market.gameStartTime ?? null,
        marketEndDate: market.endDate ?? null,
        eventEndDate: event.endDate ?? null,
        period: event.period ?? null,
        tokenIds: [...new Set([...(prior?.tokenIds ?? []), ...tokens])],
      });
    }
    return {
      events: [...byId.values()],
      marketsReturned: page.length,
      pageSaturated: saturated,
    };
  }

  /**
   * One bounded Gamma /events read for at most MAX_FINISHED_EVENTS ids,
   * translated to moneyline candidates (official-final fact or refusal).
   * Closed markets are included, so an owned bid's market is seen closing.
   * Missing, duplicate, unrequested and over-limit event IDs remain explicit
   * unavailable observations, without fabricated market/result identities.
   */
  async readSportsEvents(params: {
    eventIds: readonly string[];
    observedAtMs: () => number;
    signal?: AbortSignal;
  }): Promise<SportsEventReadObservation[]> {
    const requestedIds = [...new Set(params.eventIds)];
    const ids = requestedIds.slice(0, MAX_FINISHED_EVENTS);
    if (ids.length === 0) return [];
    const url = new URL("/events", this.gammaBaseUrl);
    for (const id of ids) url.searchParams.append("id", id);
    url.searchParams.set("limit", String(ids.length));
    const events = await this.getJson(
      url,
      GammaEventsReplySchema,
      params.signal,
    );
    const observedAtMs = params.observedAtMs();
    const byId = new Map<string, GammaEvent[]>();
    for (const event of events) {
      byId.set(event.id, [...(byId.get(event.id) ?? []), event]);
    }
    const unavailable = (
      eventId: string,
      refusal: SportsEventUnavailable["refusal"],
    ): SportsEventUnavailable => ({
      kind: "unavailable",
      sourceId: GAMMA_SPORTS_RESULT_SOURCE_ID,
      sourceUri: url.toString(),
      eventId,
      observedAtMs,
      refusal,
    });
    const out: SportsEventReadObservation[] = [];
    for (const id of ids) {
      const replies = byId.get(id) ?? [];
      if (replies.length !== 1) {
        out.push(
          unavailable(
            id,
            replies.length === 0 ? "event_not_read" : "event_id_duplicate",
          ),
        );
      } else {
        const candidates = translateSportsFinals(replies, observedAtMs, this.gammaBaseUrl);
        if (candidates.length === 0) {
          out.push(unavailable(id, replies[0]?.markets.length === 0
            ? "event_markets_empty" : "event_moneyline_unavailable"));
        } else out.push(...candidates);
      }
    }
    const readIds = new Set(ids);
    for (const id of byId.keys()) {
      if (!readIds.has(id)) out.push(unavailable(id, "event_not_requested"));
    }
    for (const id of requestedIds.slice(MAX_FINISHED_EVENTS)) {
      out.push(unavailable(id, "event_read_limit"));
    }
    return out;
  }

  /**
   * One bounded Gamma read: the newest-closed moneyline markets, newest
   * closedTime first (≤MONEYLINE_PAGE_LIMIT). Throws on a bad reply.
   */
  async listRecentlyClosedMoneylines(params: {
    signal?: AbortSignal;
  }): Promise<ClosedMoneylinesRead> {
    const url = new URL("/markets", this.gammaBaseUrl);
    url.searchParams.set("sports_market_types", "moneyline");
    url.searchParams.set("closed", "true");
    url.searchParams.set("order", "closedTime");
    url.searchParams.set("ascending", "false");
    url.searchParams.set("limit", String(MONEYLINE_PAGE_LIMIT));
    const page = await this.getJson(url, GammaClosedMoneylinePageSchema, params.signal);
    return {
      markets: translateClosedMoneylines(page),
      marketsReturned: page.length,
      pageSaturated: page.length >= MONEYLINE_PAGE_LIMIT,
    };
  }

  /** Best ask (lowest ask level) and its size for one token. Throws on a bad reply. */
  async getBookTop(
    tokenId: string,
    observedAtMs: () => number,
    signal?: AbortSignal
  ): Promise<ClobBookTop> {
    const url = new URL("/book", this.clobBaseUrl);
    url.searchParams.set("token_id", tokenId);
    const body = await this.getJson(url, ClobBookReplySchema, signal);
    const tickSize = num(body.tick_size);
    const minOrderShares = num(body.min_order_size);
    if (tickSize === null || tickSize <= 0 || minOrderShares === null || minOrderShares <= 0) {
      throw new Error("unreadable reply /book constraints");
    }
    let bestAsk: number | null = null;
    let bestAskShares: number | null = null;
    for (const level of body.asks) {
      const price = num(level.price);
      const size = num(level.size);
      if (price === null || size === null) {
        throw new Error("unreadable reply /book level");
      }
      if (size <= 0) continue;
      if (bestAsk === null || price < bestAsk) {
        bestAsk = price;
        bestAskShares = size;
      }
    }
    let bestBid: number | null = null;
    let bestBidShares: number | null = null;
    for (const level of body.bids) {
      const price = num(level.price);
      const size = num(level.size);
      if (price === null || size === null) {
        throw new Error("unreadable reply /book level");
      }
      if (size <= 0) continue;
      if (bestBid === null || price > bestBid) {
        bestBid = price;
        bestBidShares = size;
      }
    }
    return {
      tokenId,
      bestAsk,
      bestAskShares,
      bestBid,
      bestBidShares,
      tickSize,
      minOrderShares,
      observedAtMs: observedAtMs(),
    };
  }
}
