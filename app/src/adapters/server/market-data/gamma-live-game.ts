// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/gamma-live-game`
 * Purpose: Read the live game state of sports moneyline markets from the public
 *   Gamma `/markets` endpoint (task.1791071054): the nested event's `startTime`,
 *   `ended` and `period`, translated into the shared `SportsEventState`.
 * Scope: Public HTTP reads plus a pure zod parse. No env, no logging, no DB.
 *   One condition read is about 6 KB; the moneyline list is one bounded page.
 * Invariants:
 *   - UNKNOWN_IS_UNAVAILABLE — a failed or malformed read throws; a market
 *     without a nested event has `state: null`, never a guessed start.
 *   - LIVE_RULE_IS_THE_CALLER'S — this adapter reports facts; "live" is
 *     decided downstream (`startedAt` past and `ended !== true`).
 * Side-effects: IO (HTTPS to gamma-api.polymarket.com).
 * Links: task.1791071054, https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @public
 */

import type { SportsEventState } from "@cogni/poly-market-provider/adapters/polymarket";
import { z } from "zod";

const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 5_000;
const MONEYLINE_PAGE_LIMIT = 100;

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

/** Pure: translate a Gamma `/markets` reply. Throws on a malformed reply. */
export function parseGammaMarketGames(body: unknown): GammaMarketGame[] {
	return GammaGameMarketsReplySchema.parse(body).map((market) => {
		const event = market.events?.[0];
		const eventSlug = event?.slug ?? null;
		return {
			conditionId: market.conditionId,
			marketSlug: market.slug ?? null,
			sportsMarketType: market.sportsMarketType ?? null,
			acceptingOrders: market.acceptingOrders ?? null,
			closed: market.closed ?? null,
			eventId: event?.id ?? null,
			eventSlug,
			tokens: outcomeTokens(market.outcomes, market.clobTokenIds),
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

	/** Open moneylines whose end date (the game start) falls in the window. */
	async listMoneylines(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaMarketGame[]> {
		const url = new URL("/markets", this.baseUrl);
		url.searchParams.set("sports_market_types", "moneyline");
		url.searchParams.set("closed", "false");
		url.searchParams.set("end_date_min", window.endDateMin.toISOString());
		url.searchParams.set("end_date_max", window.endDateMax.toISOString());
		url.searchParams.set("limit", String(MONEYLINE_PAGE_LIMIT));
		return this.read(url);
	}
}
