// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/gamma-live-game`
 * Purpose: Read the live game state of sports moneyline and total markets from
 *   the public Gamma `/markets` endpoint (task.1791071054, task.1791071078):
 *   the nested event's `startTime`, `ended` and `period`, translated into the
 *   shared `SportsEventState`, plus each market's volume and outcome prices.
 * Scope: Public HTTP reads plus a pure zod parse. No env, no logging, no DB.
 *   One condition read is about 6 KB; the moneyline list is one bounded page;
 *   the NBA totals list is at most four pages and each soccer list (moneylines,
 *   spreads) at most three, highest volume first.
 * Invariants:
 *   - UNKNOWN_IS_UNAVAILABLE — a failed or malformed read throws; a market
 *     without a nested event has `state: null`, never a guessed start.
 *   - LIVE_RULE_IS_THE_CALLER'S — this adapter reports facts; "live" is
 *     decided downstream (`startedAt` past and `ended !== true`).
 * Side-effects: IO (HTTPS to gamma-api.polymarket.com).
 * Links: task.1791071054, task.1791071078, https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @public
 */

import type { SportsEventState } from "@cogni/poly-market-provider/adapters/polymarket";
import { z } from "zod";

const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 5_000;
const MONEYLINE_PAGE_LIMIT = 100;
/** Gamma caps a `/markets` page at 100 rows. */
const PAGE_LIMIT = 100;
/** Gamma's NBA tag: bounds the totals list to NBA games. */
export const GAMMA_NBA_TAG_ID = "745";
/** Totals pages read per list, highest volume first (about 30 lines per game). */
const TOTALS_MAX_PAGES = 4;
/** Gamma's soccer tag: every league's games carry it. */
export const GAMMA_SOCCER_TAG_ID = "100350";
/** Soccer pages read per market type, highest volume first. */
const SOCCER_MAX_PAGES = 3;
/**
 * Untagged pages per market type for the ranked universe (task.1791071081):
 * every sport's moneylines, spreads and totals, highest volume first.
 */
const UNIVERSE_MAX_PAGES = Object.freeze({
	moneyline: 3,
	spreads: 2,
	totals: 4,
});

const GammaGameMarketSchema = z
	.object({
		conditionId: z.string().min(1),
		slug: z.string().nullish(),
		sportsMarketType: z.string().nullish(),
		/** JSON-encoded string arrays, index-aligned. */
		outcomes: z.string().nullish(),
		clobTokenIds: z.string().nullish(),
		acceptingOrders: z.boolean().nullish(),
		closed: z.boolean().nullish(),
		volumeNum: z.number().nullish(),
		orderPriceMinTickSize: z.number().nullish(),
		/** JSON-encoded string array of prices, index-aligned with the outcomes. */
		outcomePrices: z.string().nullish(),
		/** Top of book of the first outcome, and resting liquidity (task.1791071081). */
		bestBid: z.number().nullish(),
		bestAsk: z.number().nullish(),
		liquidityNum: z.number().nullish(),
		negRisk: z.boolean().nullish(),
		events: z
			.array(
				z
					.object({
						id: z.union([z.string(), z.number()]).transform(String),
						slug: z.string().nullish(),
						startTime: z.string().nullish(),
						ended: z.boolean().nullish(),
						period: z.string().nullish(),
						score: z.string().nullish(),
						finishedTimestamp: z.string().nullish(),
					})
					.passthrough(),
			)
			.nullish(),
	})
	.passthrough();

export const GammaGameMarketsReplySchema = z.array(GammaGameMarketSchema);

/** One moneyline market with the game state of its event. */
export interface GammaMarketGame {
	readonly conditionId: string;
	readonly marketSlug: string | null;
	readonly sportsMarketType: string | null;
	readonly acceptingOrders: boolean | null;
	readonly closed: boolean | null;
	readonly eventId: string | null;
	readonly eventSlug: string | null;
	/** Outcome tokens in venue order; null when Gamma's arrays are missing or misaligned. */
	readonly tokens: readonly { tokenId: string; outcome: string }[] | null;
	/** null when the market carries no nested event. */
	readonly state: SportsEventState | null;
	/** Lifetime traded volume, USD; null when Gamma omits it. */
	readonly volumeUsd: number | null;
	/** Gamma's minimum price tick; null when omitted. */
	readonly tickSize: number | null;
	/** The sport tag the list read it under (`soccer`, `nba`); null on a condition read. */
	readonly sportTag: string | null;
	/**
	 * Gamma's outcome prices in token order (a resolved market reads 1 and 0);
	 * null when missing, misaligned with the tokens or not numbers in [0, 1].
	 */
	readonly outcomePrices: readonly number[] | null;
	/** Gamma's best bid and ask of the first outcome; null when omitted. */
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	/** Gamma's resting book liquidity, USD; null when omitted. */
	readonly liquidityUsd: number | null;
	/** A neg-risk market (one outcome of a multi-outcome event); null when omitted. */
	readonly negRisk: boolean | null;
	/** Outcome tokens listed; null when Gamma's arrays are missing or misaligned. */
	readonly outcomeCount: number | null;
}

function stringArray(raw: string | null | undefined): string[] | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) && parsed.every((v) => typeof v === "string")
			? (parsed as string[])
			: null;
	} catch {
		return null;
	}
}

/** Index-aligned outcome tokens, or null when the arrays disagree. */
function outcomeTokens(
	outcomes: string | null | undefined,
	clobTokenIds: string | null | undefined,
): { tokenId: string; outcome: string }[] | null {
	const names = stringArray(outcomes);
	const ids = stringArray(clobTokenIds);
	if (!names || !ids || names.length !== ids.length || ids.length === 0) {
		return null;
	}
	return ids.map((tokenId, index) => ({
		tokenId,
		outcome: names[index] as string,
	}));
}

/** Index-aligned outcome prices in [0, 1], or null when unusable. */
function outcomePriceList(
	raw: string | null | undefined,
	tokens: readonly unknown[] | null,
): number[] | null {
	const prices = stringArray(raw)?.map(Number) ?? null;
	if (!prices || !tokens || prices.length !== tokens.length) return null;
	return prices.every((p) => Number.isFinite(p) && p >= 0 && p <= 1)
		? prices
		: null;
}

/** Pure: translate a Gamma `/markets` reply. Throws on a malformed reply. */
export function parseGammaMarketGames(body: unknown): GammaMarketGame[] {
	return GammaGameMarketsReplySchema.parse(body).map((market) => {
		const event = market.events?.[0];
		const eventSlug = event?.slug ?? null;
		const tokens = outcomeTokens(market.outcomes, market.clobTokenIds);
		return {
			conditionId: market.conditionId,
			marketSlug: market.slug ?? null,
			sportsMarketType: market.sportsMarketType ?? null,
			acceptingOrders: market.acceptingOrders ?? null,
			closed: market.closed ?? null,
			eventId: event?.id ?? null,
			eventSlug,
			tokens,
			volumeUsd: market.volumeNum ?? null,
			tickSize: market.orderPriceMinTickSize ?? null,
			sportTag: null,
			outcomePrices: outcomePriceList(market.outcomePrices, tokens),
			bestBid: market.bestBid ?? null,
			bestAsk: market.bestAsk ?? null,
			liquidityUsd: market.liquidityNum ?? null,
			negRisk: market.negRisk ?? null,
			outcomeCount: tokens?.length ?? null,
			state: event
				? {
						teams: [],
						period: event.period ?? null,
						ended: event.ended ?? null,
						score: event.score ?? null,
						startedAt: event.startTime ?? null,
						finishedAt: event.finishedTimestamp ?? null,
						sport: eventSlug?.split("-")[0] ?? null,
					}
				: null,
		};
	});
}

export interface GammaLiveGameClientConfig {
	readonly baseUrl?: string;
	readonly timeoutMs?: number;
	readonly fetchImpl?: typeof fetch;
}

export class GammaLiveGameClient {
	private readonly baseUrl: string;
	private readonly timeoutMs: number;
	private readonly fetchImpl: typeof fetch;

	constructor(config?: GammaLiveGameClientConfig) {
		this.baseUrl = config?.baseUrl ?? DEFAULT_GAMMA_BASE_URL;
		this.timeoutMs = config?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.fetchImpl = config?.fetchImpl ?? fetch;
	}

	private async read(url: URL): Promise<GammaMarketGame[]> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const response = await this.fetchImpl(url.toString(), {
				signal: controller.signal,
				headers: { accept: "application/json" },
			});
			if (!response.ok) {
				throw new Error(`gamma_http_${response.status}`);
			}
			return parseGammaMarketGames(await response.json());
		} finally {
			clearTimeout(timer);
		}
	}

	/** The game state of one condition's market; null when Gamma has no such market. */
	async readMarket(conditionId: string): Promise<GammaMarketGame | null> {
		const url = new URL("/markets", this.baseUrl);
		url.searchParams.set("condition_ids", conditionId);
		const games = await this.read(url);
		return (
			games.find(
				(game) => game.conditionId.toLowerCase() === conditionId.toLowerCase(),
			) ?? null
		);
	}

	/**
	 * The market rows of these conditions, open and closed (Gamma's default
	 * list hides closed markets, so this reads both). Batches of 50 ids.
	 */
	async readMarkets(
		conditionIds: readonly string[],
	): Promise<GammaMarketGame[]> {
		const out: GammaMarketGame[] = [];
		const unique = [...new Set(conditionIds)];
		for (let i = 0; i < unique.length; i += 50) {
			const batch = unique.slice(i, i + 50);
			for (const closed of ["false", "true"]) {
				const url = new URL("/markets", this.baseUrl);
				for (const id of batch) url.searchParams.append("condition_ids", id);
				url.searchParams.set("closed", closed);
				url.searchParams.set("limit", String(PAGE_LIMIT));
				out.push(...(await this.read(url)));
			}
		}
		return out;
	}

	/**
	 * Open NBA total lines whose end date (the game start) falls in the window,
	 * highest volume first, up to `TOTALS_MAX_PAGES` pages. Each NBA game lists
	 * about 30 total lines; the busiest line of every live game sits in the
	 * first pages.
	 */
	async listNbaTotals(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaMarketGame[]> {
		return this.listTagged(
			window,
			GAMMA_NBA_TAG_ID,
			"totals",
			TOTALS_MAX_PAGES,
		);
	}

	/**
	 * Open NBA moneylines and NBA total lines in the window (the canary's
	 * list). Both reads carry the NBA tag, so a busy multi-sport window cannot
	 * push an NBA game out of the 100-row moneyline page.
	 */
	async listMoneylinesAndNbaTotals(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaMarketGame[]> {
		const [moneylines, totals] = await Promise.all([
			this.listMoneylines(window, { tagId: GAMMA_NBA_TAG_ID }),
			this.listNbaTotals(window),
		]);
		return [...moneylines, ...totals];
	}

	/**
	 * Open markets of one Gamma tag and sports market type whose end date (the
	 * game start) falls in the window, highest volume first, up to `maxPages`.
	 */
	private async listTagged(
		window: { endDateMin: Date; endDateMax: Date },
		tagId: string | null,
		sportsMarketType: string,
		maxPages: number,
	): Promise<GammaMarketGame[]> {
		const out: GammaMarketGame[] = [];
		for (let page = 0; page < maxPages; page++) {
			const url = new URL("/markets", this.baseUrl);
			url.searchParams.set("sports_market_types", sportsMarketType);
			if (tagId !== null) url.searchParams.set("tag_id", tagId);
			url.searchParams.set("closed", "false");
			url.searchParams.set("end_date_min", window.endDateMin.toISOString());
			url.searchParams.set("end_date_max", window.endDateMax.toISOString());
			url.searchParams.set("order", "volumeNum");
			url.searchParams.set("ascending", "false");
			url.searchParams.set("limit", String(PAGE_LIMIT));
			url.searchParams.set("offset", String(page * PAGE_LIMIT));
			const rows = await this.read(url);
			out.push(...rows);
			if (rows.length < PAGE_LIMIT) break;
		}
		return out;
	}

	/**
	 * The canary's list (task.1791071078): open soccer moneylines and spreads
	 * (every league, by the soccer tag, highest volume first, three pages each)
	 * plus NBA moneylines and totals, each row stamped with its sport tag.
	 */
	async listCanaryMarkets(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaMarketGame[]> {
		const [soccerMoneylines, soccerSpreads, nba] = await Promise.all([
			this.listTagged(
				window,
				GAMMA_SOCCER_TAG_ID,
				"moneyline",
				SOCCER_MAX_PAGES,
			),
			this.listTagged(window, GAMMA_SOCCER_TAG_ID, "spreads", SOCCER_MAX_PAGES),
			this.listMoneylinesAndNbaTotals(window),
		]);
		return [
			...[...soccerMoneylines, ...soccerSpreads].map((game) => ({
				...game,
				sportTag: "soccer",
			})),
			...nba.map((game) => ({ ...game, sportTag: "nba" })),
		];
	}

	/**
	 * The ranked universe's list (task.1791071081): every sport's open
	 * moneylines, spreads and totals in the window (untagged, highest volume
	 * first, bounded pages per type), plus the soccer-tagged moneylines and
	 * spreads. A soccer-tagged row carries `sportTag: "soccer"`; every other
	 * row carries its event slug's league prefix (`nba`, `nhl`, ...). A
	 * condition read twice keeps its soccer-tagged row.
	 */
	async listSportsUniverse(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaMarketGame[]> {
		const [soccerMoneylines, soccerSpreads, ...untagged] = await Promise.all([
			this.listTagged(
				window,
				GAMMA_SOCCER_TAG_ID,
				"moneyline",
				SOCCER_MAX_PAGES,
			),
			this.listTagged(window, GAMMA_SOCCER_TAG_ID, "spreads", SOCCER_MAX_PAGES),
			...Object.entries(UNIVERSE_MAX_PAGES).map(([type, pages]) =>
				this.listTagged(window, null, type, pages),
			),
		]);
		const out = new Map<string, GammaMarketGame>();
		for (const game of [...soccerMoneylines, ...soccerSpreads]) {
			out.set(game.conditionId, { ...game, sportTag: "soccer" });
		}
		for (const game of untagged.flat()) {
			if (out.has(game.conditionId)) continue;
			out.set(game.conditionId, {
				...game,
				sportTag: game.eventSlug?.split("-")[0] ?? null,
			});
		}
		return [...out.values()];
	}

	/**
	 * Open moneylines whose end date (the game start) falls in the window,
	 * optionally only one Gamma tag's (one bounded page either way).
	 */
	async listMoneylines(
		window: {
			endDateMin: Date;
			endDateMax: Date;
		},
		options: { tagId?: string } = {},
	): Promise<GammaMarketGame[]> {
		const url = new URL("/markets", this.baseUrl);
		url.searchParams.set("sports_market_types", "moneyline");
		if (options.tagId) url.searchParams.set("tag_id", options.tagId);
		url.searchParams.set("closed", "false");
		url.searchParams.set("end_date_min", window.endDateMin.toISOString());
		url.searchParams.set("end_date_max", window.endDateMax.toISOString());
		url.searchParams.set("limit", String(MONEYLINE_PAGE_LIMIT));
		return this.read(url);
	}
}
