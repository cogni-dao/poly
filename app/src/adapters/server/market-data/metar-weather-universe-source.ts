// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/metar-weather-universe-source`
 * Purpose: Fetches active daily airport-METAR weather events from Gamma API
 *   and extracts `MetarWeatherCandidateInput` plus slot metadata for
 *   `poly.metar-lock`.
 * Scope: Adapter I/O only. Zero planner/selector/algorithm-family imports.
 * Side-effects: outbound HTTP GET to Gamma `/events`.
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5073
 * @public
 */

import { z } from "zod";
import {
	computeStationAfternoonUtcOffsetMin,
	parseMetarBracketBounds,
	parseWeatherLocalDayWindow,
	type WeatherTempUnit,
} from "./metar-weather-feed";

const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_EVENTS = 100;

const GammaWeatherMarketSchema = z.object({
	conditionId: z.string().optional(),
	question: z.string().optional(),
	groupItemTitle: z.string().optional(),
	resolutionSource: z.string().optional(),
	clobTokenIds: z.union([z.string(), z.array(z.string())]).optional(),
	orderPriceMinTickSize: z.union([z.number(), z.string()]).optional(),
	orderMinSize: z.union([z.number(), z.string()]).optional(),
	closed: z.boolean().optional(),
	acceptingOrders: z.boolean().optional(),
	umaResolutionStatus: z.string().optional(),
	umaResolutionStatuses: z.union([z.string(), z.array(z.string())]).optional(),
	bestBid: z.union([z.number(), z.string()]).optional(),
	bestAsk: z.union([z.number(), z.string()]).optional(),
	liquidityNum: z.union([z.number(), z.string()]).optional(),
	liquidity: z.union([z.number(), z.string()]).optional(),
});

const GammaWeatherEventSchema = z.object({
	id: z.union([z.string(), z.number()]).optional(),
	slug: z.string().optional(),
	resolutionSource: z.string().optional(),
	markets: z.array(GammaWeatherMarketSchema).optional(),
});

export interface MetarWeatherUniverseItem {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly stationIcao: string;
	readonly stationUtcOffsetMin: number;
	readonly bracketLabel: string;
	readonly unit: WeatherTempUnit;
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly closed: boolean | null;
	readonly acceptingOrders: boolean | null;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly liquidityUsd: number | null;
	readonly spreadCents: number | null;
	readonly question: string;
	readonly resolutionSource: string;
}

export interface MetarWeatherUniverseReadResult {
	readonly items: readonly MetarWeatherUniverseItem[];
	readonly scanComplete: boolean;
	readonly readAtMs: number;
	readonly warnings: readonly string[];
}

export interface MetarWeatherUniverseSource {
	read(): Promise<MetarWeatherUniverseReadResult>;
}

function toFiniteNumber(value: unknown): number | null {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const n = Number(value);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function parseTokenIds(
	raw: string | readonly string[] | undefined,
): readonly [string, string] | null {
	let list: unknown = raw;
	if (typeof raw === "string") {
		try {
			list = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (!Array.isArray(list) || list.length < 2) return null;
	const yes = typeof list[0] === "string" ? list[0].trim() : "";
	const no = typeof list[1] === "string" ? list[1].trim() : "";
	if (!yes || !no || yes === no) return null;
	return [yes, no];
}

function parseUmaStatuses(raw: unknown): readonly string[] {
	if (Array.isArray(raw)) {
		return raw
			.filter((s): s is string => typeof s === "string")
			.map((s) => s.trim().toLowerCase())
			.filter((s) => s.length > 0);
	}
	if (typeof raw === "string" && raw.trim().length > 0) {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				return parsed
					.filter((s): s is string => typeof s === "string")
					.map((s) => s.trim().toLowerCase())
					.filter((s) => s.length > 0);
			}
		} catch {
			return [raw.trim().toLowerCase()];
		}
	}
	return [];
}

function isDisputedStatus(
	single: string | undefined,
	many: readonly string[],
): boolean {
	const all = single ? [single.trim().toLowerCase(), ...many] : many;
	return all.some((s) => s.includes("disput") || s.includes("escalat"));
}

function isPendingReviewStatus(
	single: string | undefined,
	many: readonly string[],
): boolean {
	const all = single ? [single.trim().toLowerCase(), ...many] : many;
	return all.some(
		(s) =>
			s.includes("pending_review") ||
			s.includes("review") ||
			s.includes("challenge"),
	);
}

export function createMetarWeatherUniverseSource(args?: {
	readonly fetchFn?: typeof fetch;
	readonly gammaBaseUrl?: string;
	readonly timeoutMs?: number;
	readonly maxEvents?: number;
	readonly now?: () => number;
}): MetarWeatherUniverseSource {
	const fetchFn = args?.fetchFn ?? fetch;
	const gammaBaseUrl = (args?.gammaBaseUrl ?? DEFAULT_GAMMA_BASE_URL).replace(
		/\/+$/,
		"",
	);
	const timeoutMs = args?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxEvents = Math.max(1, args?.maxEvents ?? DEFAULT_MAX_EVENTS);
	const now = args?.now ?? Date.now;

	return {
		async read(): Promise<MetarWeatherUniverseReadResult> {
			const readAtMs = now();
			const warnings: string[] = [];
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			let raw: unknown;
			try {
				const url = `${gammaBaseUrl}/events?active=true&closed=false&limit=${maxEvents}&order=volume24hr&ascending=false&tag_slug=weather`;
				const res = await fetchFn(url, {
					method: "GET",
					signal: controller.signal,
					headers: { accept: "application/json" },
				});
				if (!res.ok) {
					warnings.push(`gamma_weather_http_${res.status}`);
					return { items: [], scanComplete: false, readAtMs, warnings };
				}
				raw = await res.json();
			} catch (err) {
				warnings.push(
					`gamma_weather_${err instanceof Error ? err.name : "error"}`,
				);
				return { items: [], scanComplete: false, readAtMs, warnings };
			} finally {
				clearTimeout(timer);
			}
			if (!Array.isArray(raw)) {
				warnings.push("gamma_weather_not_array");
				return { items: [], scanComplete: false, readAtMs, warnings };
			}

			const items: MetarWeatherUniverseItem[] = [];
			const seen = new Set<string>();
			for (const entry of raw) {
				const evParsed = GammaWeatherEventSchema.safeParse(entry);
				if (!evParsed.success) continue;
				const ev = evParsed.data;
				const eventId =
					ev.id !== undefined ? String(ev.id).trim() : (ev.slug?.trim() ?? "");
				const eventSlug = ev.slug?.trim() ?? "";
				if (!eventId || !eventSlug) continue;

				for (const m of ev.markets ?? []) {
					const conditionId = m.conditionId?.trim() ?? "";
					if (!conditionId || seen.has(conditionId)) continue;
					const resolutionSource =
						m.resolutionSource?.trim() || ev.resolutionSource?.trim() || "";
					const dayWindow = parseWeatherLocalDayWindow(resolutionSource);
					if (!dayWindow) continue;
					const offsetMin = computeStationAfternoonUtcOffsetMin(
						dayWindow.icao,
						dayWindow.dayEndUtcMs,
					);
					if (offsetMin === null) continue;
					const bracketLabel =
						m.groupItemTitle?.trim() || m.question?.trim() || "";
					const bounds = parseMetarBracketBounds(bracketLabel);
					if (!bounds) continue;
					const tokenIds = parseTokenIds(m.clobTokenIds);
					if (!tokenIds) continue;

					const bestBid = toFiniteNumber(m.bestBid);
					const bestAsk = toFiniteNumber(m.bestAsk);
					const spreadCents =
						bestBid !== null && bestAsk !== null && bestAsk >= bestBid
							? Math.round((bestAsk - bestBid) * 10_000) / 100
							: null;
					const umaMany = parseUmaStatuses(m.umaResolutionStatuses);
					const disputed = isDisputedStatus(m.umaResolutionStatus, umaMany);
					const pendingReview = isPendingReviewStatus(
						m.umaResolutionStatus,
						umaMany,
					);
					seen.add(conditionId);
					items.push({
						conditionId,
						eventId,
						eventSlug,
						stationIcao: dayWindow.icao,
						stationUtcOffsetMin: offsetMin,
						bracketLabel,
						unit: bounds.unit,
						bracketMinInclusive: bounds.minInclusive,
						bracketMaxInclusive: bounds.maxInclusive,
						yesTokenId: tokenIds[0],
						noTokenId: tokenIds[1],
						tickSize: toFiniteNumber(m.orderPriceMinTickSize),
						minOrderShares: toFiniteNumber(m.orderMinSize),
						closed: m.closed ?? null,
						acceptingOrders: m.acceptingOrders ?? null,
						umaDisputed: disputed,
						pendingReview,
						dayStartUtcMs: dayWindow.dayStartUtcMs,
						dayEndUtcMs: dayWindow.dayEndUtcMs,
						liquidityUsd:
							toFiniteNumber(m.liquidityNum) ?? toFiniteNumber(m.liquidity),
						spreadCents,
						question: m.question?.trim() || bracketLabel,
						resolutionSource,
					});
				}
			}

			return {
				items,
				scanComplete: raw.length < maxEvents,
				readAtMs,
				warnings,
			};
		},
	};
}
