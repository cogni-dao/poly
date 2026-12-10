// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/sports-results`
 * Purpose: Bounded read of official-final sports results (Polymarket Gamma
 *   sports events) mapped to the exact two-team moneyline winner token, plus a
 *   one-token CLOB book read. Feeds the late-settle dry-run scan (task.1791071059).
 * Scope: Public HTTP reads + pure translation. No auth, no writes, no orders.
 * Invariants:
 *   - FINAL_MEANS_SOURCE_FINAL — an event is final only when Gamma reports
 *     `ended: true`, a final `period` (FT/VFT), a `finishedTimestamp` and a
 *     two-number score. Book or UMA prices never make a final.
 *   - EXACT_WINNER_MAPPING — only a moneyline market whose two outcomes are
 *     exactly the event's two team names maps; the winner is the team with the
 *     higher score (score order = `teams` order). Draws, ties, yes/no 3-way
 *     soccer legs, missing teams or any name ambiguity refuse with a reason.
 *   - BOUNDED_READS — one Gamma page (limit ≤ 100) per scan; one /book per token.
 *   - UNKNOWN_IS_NULL — an unreadable fee schedule is null, never 0.
 * Side-effects: IO (HTTP GET to gamma-api and clob public endpoints).
 * Links: task.1791071059, story.5038
 * @public
 */

export const GAMMA_SPORTS_RESULT_SOURCE_ID = "polymarket-gamma-sports-events";
const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_CLOB_BASE_URL = "https://clob.polymarket.com";
/** Gamma tag 100639 = "Sports" (game events carry it). */
export const GAMMA_SPORTS_TAG_ID = "100639";
const FINAL_PERIODS: ReadonlySet<string> = new Set(["FT", "VFT"]);

export type SportsFinalRefusal =
  | "not_final"
  | "no_finished_timestamp"
  | "score_unreadable"
  | "draw"
  | "teams_ambiguous"
  | "not_two_team_moneyline"
  | "token_mapping_invalid"
  | "market_closed"
  | "not_accepting_orders";

export interface SportsFinalFact {
  readonly sourceId: string;
  readonly sourceUri: string;
  readonly eventId: string;
  readonly gameId: string;
  readonly winnerTokenId: string;
  readonly winnerName: string;
  readonly score: string;
  readonly period: string;
  readonly status: "final";
  /** Gamma exposes no review/protest flag; FT/VFT is the only cleared status read. */
  readonly pendingReview: boolean;
  readonly publishedAtMs: number;
  readonly observedAtMs: number;
}

export interface SportsMoneylineCandidate {
  readonly eventSlug: string;
  readonly conditionId: string;
  readonly question: string;
  /** Winner token when a fact exists, else outcome[0] token (refused upstream). */
  readonly winningTokenId: string;
  readonly losingTokenId: string;
  readonly tickSize: number | null;
  readonly minOrderShares: number | null;
  /** Maker fee USDC/share: 0 when fees are off or the schedule is taker-only; null when unknown. */
  readonly makerFeePerShare: number | null;
  readonly umaResolutionStatus: string | null;
  readonly negRisk: boolean;
  readonly fact: SportsFinalFact | null;
  readonly refusal: SportsFinalRefusal | null;
}

export interface ClobBookTop {
  readonly tokenId: string;
  readonly bestAsk: number | null;
  readonly bestAskShares: number | null;
  readonly tickSize: number | null;
  readonly minOrderShares: number | null;
  readonly observedAtMs: number;
}

type Json = Record<string, unknown>;

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function jsonArray(v: unknown): unknown[] | null {
  if (Array.isArray(v)) return v;
  if (typeof v !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function makerFee(market: Json): number | null {
  if (market.feesEnabled === false) return 0;
  const schedule = market.feeSchedule;
  if (schedule && typeof schedule === "object") {
    if ((schedule as Json).takerOnly === true) return 0;
  }
  return null;
}

/**
 * Pure: translate Gamma sports events into moneyline candidates, each with an
 * official-final fact or a refusal. Every market with `sportsMarketType ===
 * "moneyline"` is returned so the scan can log refusals.
 */
export function translateSportsFinals(
  events: readonly unknown[],
  observedAtMs: number,
  gammaBaseUrl: string = DEFAULT_GAMMA_BASE_URL
): SportsMoneylineCandidate[] {
  const out: SportsMoneylineCandidate[] = [];
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const event = raw as Json;
    const markets = Array.isArray(event.markets) ? (event.markets as Json[]) : [];
    const eventSlug = str(event.slug) ?? "";
    const teams = Array.isArray(event.teams)
      ? (event.teams as Json[]).map((t) => str(t?.name))
      : [];
    const period = str(event.period) ?? "";
    const finishedMs = Date.parse(str(event.finishedTimestamp) ?? "");
    const scoreText = str(event.score) ?? "";
    const scoreMatch = /^(\d+)-(\d+)$/.exec(scoreText);

    let eventRefusal: SportsFinalRefusal | null = null;
    let winnerName: string | null = null;
    if (event.ended !== true || !FINAL_PERIODS.has(period)) {
      eventRefusal = "not_final";
    } else if (!Number.isFinite(finishedMs)) {
      eventRefusal = "no_finished_timestamp";
    } else if (!scoreMatch) {
      eventRefusal = "score_unreadable";
    } else if (
      teams.length !== 2 ||
      !teams[0] ||
      !teams[1] ||
      teams[0] === teams[1]
    ) {
      eventRefusal = "teams_ambiguous";
    } else {
      const a = Number(scoreMatch[1]);
      const b = Number(scoreMatch[2]);
      if (a === b) eventRefusal = "draw";
      else winnerName = a > b ? teams[0] : teams[1];
    }

    for (const market of markets) {
      if (market?.sportsMarketType !== "moneyline") continue;
      const conditionId = str(market.conditionId);
      const outcomes = jsonArray(market.outcomes)?.map(str) ?? [];
      const tokens = jsonArray(market.clobTokenIds)?.map(str) ?? [];
      if (!conditionId) continue;
      const base = {
        eventSlug,
        conditionId,
        question: str(market.question) ?? "",
        tickSize: num(market.orderPriceMinTickSize),
        minOrderShares: num(market.orderMinSize),
        makerFeePerShare: makerFee(market),
        umaResolutionStatus: str(market.umaResolutionStatus),
        negRisk: market.negRisk === true,
      };
      const fallback = {
        winningTokenId: tokens[0] ?? "",
        losingTokenId: tokens[1] ?? "",
      };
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
      // The draw leg and anything else stays refused.
      const legTeam = str(market.groupItemTitle);
      const teamLeg =
        !sameTeams &&
        outcomes.length === 2 &&
        outcomes[0] === "Yes" &&
        outcomes[1] === "No" &&
        legTeam !== null &&
        teams.filter((t) => t === legTeam).length === 1 &&
        (str(market.question) ?? "").startsWith(`Will ${legTeam} win`);
      if (refusal === null && !sameTeams && !teamLeg) {
        refusal = "not_two_team_moneyline";
      }
      if (refusal === null && market.closed === true) refusal = "market_closed";
      if (refusal === null && market.acceptingOrders !== true) {
        refusal = "not_accepting_orders";
      }
      if (refusal !== null || winnerName === null) {
        out.push({ ...base, ...fallback, fact: null, refusal: refusal ?? "not_final" });
        continue;
      }
      const winnerIndex = sameTeams
        ? outcomes.indexOf(winnerName)
        : legTeam === winnerName
          ? 0
          : 1;
      const winnerTokenId = tokens[winnerIndex] as string;
      const loserTokenId = tokens[1 - winnerIndex] as string;
      out.push({
        ...base,
        winningTokenId: winnerTokenId,
        losingTokenId: loserTokenId,
        refusal: null,
        fact: {
          sourceId: GAMMA_SPORTS_RESULT_SOURCE_ID,
          sourceUri: `${gammaBaseUrl}/events/slug/${eventSlug}`,
          eventId: String(event.id ?? ""),
          gameId: String(event.gameId ?? ""),
          winnerTokenId,
          winnerName,
          score: scoreText,
          period,
          status: "final",
          pendingReview: false,
          publishedAtMs: finishedMs,
          observedAtMs,
        },
      });
    }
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
    this.timeoutMs = config?.timeoutMs ?? 10_000;
    this.fetchImpl = config?.fetchImpl ?? fetch;
  }

  private async getJson(url: URL): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
        headers: { "Accept-Encoding": "gzip" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${url.pathname}`);
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One bounded Gamma page: unresolved (closed=false) sports events whose
   * endDate is in [endDateMin, endDateMax], translated at `observedAtMs`.
   */
  async listOfficialFinalMoneylines(params: {
    endDateMin: Date;
    endDateMax: Date;
    limit: number;
    observedAtMs: () => number;
  }): Promise<SportsMoneylineCandidate[]> {
    const url = new URL("/events", this.gammaBaseUrl);
    url.searchParams.set("closed", "false");
    url.searchParams.set("tag_id", GAMMA_SPORTS_TAG_ID);
    url.searchParams.set("end_date_min", params.endDateMin.toISOString());
    url.searchParams.set("end_date_max", params.endDateMax.toISOString());
    url.searchParams.set("limit", String(Math.min(100, Math.max(1, params.limit))));
    const body = await this.getJson(url);
    const observedAtMs = params.observedAtMs();
    return translateSportsFinals(
      Array.isArray(body) ? body : [],
      observedAtMs,
      this.gammaBaseUrl
    );
  }

  /** Best ask (lowest ask level) and its size for one token. */
  async getBookTop(tokenId: string, observedAtMs: () => number): Promise<ClobBookTop> {
    const url = new URL("/book", this.clobBaseUrl);
    url.searchParams.set("token_id", tokenId);
    const body = (await this.getJson(url)) as Json;
    const asks = Array.isArray(body?.asks) ? (body.asks as Json[]) : [];
    let bestAsk: number | null = null;
    let bestAskShares: number | null = null;
    for (const level of asks) {
      const price = num(level?.price);
      const size = num(level?.size);
      if (price === null || size === null || size <= 0) continue;
      if (bestAsk === null || price < bestAsk) {
        bestAsk = price;
        bestAskShares = size;
      }
    }
    return {
      tokenId,
      bestAsk,
      bestAskShares,
      tickSize: num(body?.tick_size),
      minOrderShares: num(body?.min_order_size),
      observedAtMs: observedAtMs(),
    };
  }
}
