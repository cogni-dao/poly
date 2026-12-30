// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/metar-weather-universe-source`
 * Purpose: Fetches active daily airport-METAR weather events from Gamma API
 *   and extracts `MetarWeatherCandidateInput` plus slot metadata for
 *   `poly.metar-lock`.
 * Scope: Adapter I/O only. Zero planner/selector/algorithm-family imports.
 * Side-effects: outbound HTTP GET to Gamma `/events/keyset`.
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5073
 * @public
 */

import { z } from "zod";
import {
	classifyMetarTemperatureContract,
	computeStationAfternoonUtcOffsetMin,
	getVerifiedIcaoUtcOffsetMin,
	parseMetarBracketBounds,
	parseWeatherLocalDayWindow,
	type WeatherTempUnit,
} from "./metar-weather-feed";

const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 25_000;
const MAX_GAMMA_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_MAX_PAGE_BYTES = 16 * 1024 * 1024;
const NON_NEG_INT_RE = /^[0-9]+$/;

const GammaWeatherMarketSchema = z.object({
	conditionId: z.string().optional(),
	slug: z.string().optional(),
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
	bestBid: z.union([z.number(), z.string()]).nullish(),
	bestAsk: z.union([z.number(), z.string()]).nullish(),
	liquidityNum: z.union([z.number(), z.string()]).optional(),
	liquidity: z.union([z.number(), z.string()]).optional(),
});

const GammaWeatherEventSchema = z.object({
	id: z.union([z.string(), z.number()]).optional(),
	slug: z.string().optional(),
	title: z.string().optional(),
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
	readonly contractKind?: "daily_high" | "daily_low" | undefined;
	readonly eventTitle?: string | undefined;
	readonly marketSlug?: string | undefined;
}

export interface MetarWeatherUniverseReadResult {
	readonly items: readonly MetarWeatherUniverseItem[];
	readonly scanComplete: boolean;
	readonly readAtMs: number;
	readonly warnings: readonly string[];
	readonly pagesFetched?: number;
	readonly eventsScanned?: number;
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

function normalizePositiveInt(
	raw: number | undefined,
	fallback: number,
): number {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
		return fallback;
	}
	return Math.max(1, Math.floor(raw));
}

async function readResponseTextBounded(
	res: Response,
	maxBytes: number,
): Promise<string | null> {
	const contentLength = res.headers.get("content-length");
	if (contentLength !== null && NON_NEG_INT_RE.test(contentLength.trim())) {
		const declared = Number(contentLength.trim());
		if (Number.isFinite(declared) && declared > maxBytes) {
			await res.body?.cancel().catch(() => undefined);
			return null;
		}
	}
	if (!res.body) {
		const buf = await res.arrayBuffer();
		if (buf.byteLength > maxBytes) return null;
		return Buffer.from(buf).toString("utf8");
	}
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

export function createMetarWeatherUniverseSource(args?: {
	readonly fetchFn?: typeof fetch;
	readonly gammaBaseUrl?: string;
	readonly timeoutMs?: number;
	readonly totalTimeoutMs?: number;
	readonly pageSize?: number;
	readonly maxPages?: number;
	readonly maxEvents?: number;
	readonly maxPageBytes?: number;
	readonly contractKind?: "daily_high" | "daily_low" | "all";
	readonly now?: () => number;
}): MetarWeatherUniverseSource {
	const fetchFn = args?.fetchFn ?? fetch;
	const allowedKind = args?.contractKind ?? "daily_high";
	const gammaBaseUrl = (args?.gammaBaseUrl ?? DEFAULT_GAMMA_BASE_URL).replace(
		/\/+$/,
		"",
	);
	const timeoutMs = normalizePositiveInt(args?.timeoutMs, DEFAULT_TIMEOUT_MS);
	const totalTimeoutMs =
		args?.totalTimeoutMs !== undefined &&
		Number.isFinite(args.totalTimeoutMs) &&
		args.totalTimeoutMs > 0
			? Math.max(1, Math.floor(args.totalTimeoutMs))
			: Math.max(DEFAULT_TOTAL_TIMEOUT_MS, timeoutMs);
	const pageSize = Math.min(
		MAX_GAMMA_PAGE_SIZE,
		normalizePositiveInt(args?.pageSize, DEFAULT_PAGE_SIZE),
	);
	const maxPages = normalizePositiveInt(args?.maxPages, DEFAULT_MAX_PAGES);
	const maxEvents =
		args?.maxEvents !== undefined &&
		Number.isFinite(args.maxEvents) &&
		args.maxEvents > 0
			? Math.max(1, Math.floor(args.maxEvents))
			: pageSize * maxPages;
	const maxPageBytes = normalizePositiveInt(
		args?.maxPageBytes,
		DEFAULT_MAX_PAGE_BYTES,
	);
	const now = args?.now ?? Date.now;

	return {
		async read(): Promise<MetarWeatherUniverseReadResult> {
			const readAtMs = now();
			const deadlineMs = readAtMs + totalTimeoutMs;
			const warnings: string[] = [];
			const items: MetarWeatherUniverseItem[] = [];
			const seen = new Set<string>();
			const seenEventKeys = new Set<string>();
			const seenCursors = new Set<string>();
			let afterCursor: string | null = null;
			let fetchedEvents = 0;
			let pagesFetched = 0;
			let scanComplete = false;

			for (let page = 0; page < maxPages; page += 1) {
				const remainingEvents = maxEvents - fetchedEvents;
				if (remainingEvents <= 0) {
					warnings.push("gamma_weather_truncated");
					break;
				}
				const remainingMs = deadlineMs - now();
				if (remainingMs <= 0) {
					warnings.push("gamma_weather_timeout");
					break;
				}
				const pageLimit = Math.min(pageSize, remainingEvents);
				const pageTimeoutMs = Math.max(1, Math.min(timeoutMs, remainingMs));
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), pageTimeoutMs);
				let raw: unknown;
				try {
					const params = new URLSearchParams({
						active: "true",
						closed: "false",
						limit: String(pageLimit),
						order: "id",
						ascending: "true",
						tag_slug: "weather",
					});
					if (afterCursor !== null) {
						params.set("after_cursor", afterCursor);
					}
					const url = `${gammaBaseUrl}/events/keyset?${params.toString()}`;
					const res = await fetchFn(url, {
						method: "GET",
						signal: controller.signal,
						headers: {
							accept: "application/json",
							"accept-encoding": "gzip",
						},
					});
					if (!res.ok) {
						await res.body?.cancel().catch(() => undefined);
						warnings.push(`gamma_weather_http_${res.status}`);
						break;
					}
					const bodyText = await readResponseTextBounded(res, maxPageBytes);
					if (bodyText === null) {
						warnings.push("gamma_weather_page_too_large");
						break;
					}
					try {
						raw = JSON.parse(bodyText);
					} catch {
						warnings.push("gamma_weather_invalid_json");
						break;
					}
				} catch (err) {
					warnings.push(
						`gamma_weather_${err instanceof Error ? err.name : "error"}`,
					);
					break;
				} finally {
					clearTimeout(timer);
				}
				if (
					raw === null ||
					typeof raw !== "object" ||
					Array.isArray(raw) ||
					!Array.isArray((raw as { events?: unknown }).events)
				) {
					warnings.push("gamma_weather_invalid_envelope");
					break;
				}
				const rawEvents = (raw as { events: unknown[] }).events;
				const rawNextCursor = (raw as { next_cursor?: unknown }).next_cursor;
				if (
					rawNextCursor !== undefined &&
					rawNextCursor !== null &&
					typeof rawNextCursor !== "string"
				) {
					warnings.push("gamma_weather_invalid_cursor");
					break;
				}
				const nextCursor =
					typeof rawNextCursor === "string" && rawNextCursor.trim().length > 0
						? rawNextCursor.trim()
						: null;

				pagesFetched += 1;
				fetchedEvents += rawEvents.length;
				let newEventKeysOnPage = 0;

				for (const entry of rawEvents) {
					const evParsed = GammaWeatherEventSchema.safeParse(entry);
					if (!evParsed.success) continue;
					const ev = evParsed.data;
					const eventId =
						ev.id !== undefined
							? String(ev.id).trim()
							: (ev.slug?.trim() ?? "");
					const eventSlug = ev.slug?.trim() ?? "";
					const eventKey = eventId || eventSlug;
					if (eventKey && !seenEventKeys.has(eventKey)) {
						seenEventKeys.add(eventKey);
						newEventKeysOnPage += 1;
					}
					if (!eventId || !eventSlug) continue;

					for (const m of ev.markets ?? []) {
						const conditionId = m.conditionId?.trim() ?? "";
						if (!conditionId || seen.has(conditionId)) continue;
						const resolutionSource =
							m.resolutionSource?.trim() || ev.resolutionSource?.trim() || "";
						const dayWindow = parseWeatherLocalDayWindow(resolutionSource);
						if (!dayWindow) continue;
						const contractKind = classifyMetarTemperatureContract({
							eventSlug,
							eventTitle: ev.title,
							marketSlug: m.slug,
							question: m.question,
						});
						if (contractKind === "unknown") continue;
						if (allowedKind !== "all" && contractKind !== allowedKind) {
							continue;
						}
						const offsetMin =
							contractKind === "daily_low"
								? getVerifiedIcaoUtcOffsetMin(
										dayWindow.icao,
										dayWindow.dayEndUtcMs - 12 * 3_600_000,
									)
								: computeStationAfternoonUtcOffsetMin(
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
						if (
							bestBid === null ||
							bestAsk === null ||
							bestBid <= 0 ||
							bestBid >= 1 ||
							bestAsk <= 0 ||
							bestAsk >= 1 ||
							bestAsk <= bestBid + 1e-9
						) {
							continue;
						}
						const spreadCents = Math.round((bestAsk - bestBid) * 10_000) / 100;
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
							contractKind,
							...(ev.title?.trim() ? { eventTitle: ev.title.trim() } : {}),
							...(m.slug?.trim() ? { marketSlug: m.slug.trim() } : {}),
						});
					}
				}

				if (nextCursor === null) {
					scanComplete = true;
					break;
				}
				if (
					seenCursors.has(nextCursor) ||
					rawEvents.length === 0 ||
					newEventKeysOnPage === 0
				) {
					warnings.push("gamma_weather_pagination_stalled");
					break;
				}
				if (page + 1 >= maxPages || fetchedEvents >= maxEvents) {
					warnings.push("gamma_weather_truncated");
					break;
				}
				seenCursors.add(nextCursor);
				afterCursor = nextCursor;
			}

			return {
				items,
				scanComplete,
				readAtMs,
				warnings,
				pagesFetched,
				eventsScanned: fetchedEvents,
			};
		},
	};
}
