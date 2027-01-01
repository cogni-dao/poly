// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/macro-parity-scanner`
 * Purpose: Process-singleton cached scanner paginating active Polymarket
 *   macro events from Gamma (`limit <= 50` with array guard), classifying
 *   strictly the 7 whitelisted BLS/BEA series (`KXCPIYOY`, `KXCPI`,
 *   `KXCPICOREYOY`, `KXCPICORE`, `KXPAYROLLS`, `KXPCECORE`, `KXU3`),
 *   hard-rejecting `KXGDP`/`KXFED`/foreign/non-NFP/ethics-banned topics,
 *   pairing with open Kalshi events by `series|ym`, fetching + caching live
 *   CLOB `/clob-markets/{conditionId}` `fd` fee descriptors (fail-closed on
 *   missing/error), and ranking complete universe snapshots strictly via
 *   `@/features/algorithms/selectors` (`rankMacroParityAtVersion`).
 * Scope: Bootstrap composition root only. Zero Postgres connections. Zero
 *   direct imports of `@/features/algorithms/macro-parity/planner`.
 * Side-effects: outbound HTTP GET to Gamma `/events` and CLOB `/clob-markets`,
 *   creates processSingletons (`globalThis` registry).
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5078, work/items/subtask.5026
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { z } from "zod";
import {
	createKalshiMacroFeed,
	isAllowedKalshiMacroSeries,
	type KalshiMacroCurveSnapshot,
	type KalshiMacroFeed,
	type KalshiMacroSeriesTicker,
	kalshiMacroPairKey,
} from "@/adapters/server/market-data/kalshi-macro-feed";
import {
	isMacroEthicsBanned,
	MACRO_PARITY_RANKER_ABSENT_VERSION,
	type MacroParityHeldMarket,
	type ParsedMacroBracket,
	parseMacroBracketOp,
	rankMacroParityAtVersion,
	resolveMacroParityRankerVersion,
} from "@/features/algorithms/selectors";
import { processSingleton } from "@/shared/util/process-singleton";

export const POLY_KALSHI_MACRO_FEED_KEY = "poly.market-data.kalshi-macro-feed";
export const POLY_MACRO_PARITY_SCANNER_SERVICE_KEY =
	"poly.macro-parity.scanner-service";

const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_CLOB_BASE_URL = "https://clob.polymarket.com";
const DEFAULT_TAG_SLUGS = ["economy", "jobs-report"] as const;
const MAX_GAMMA_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_PAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_FEE_CACHE_TTL_MS = 5 * 60_000;
const NON_NEG_INT_RE = /^[0-9]+$/;
const CONDITION_ID_RE = /^0x[0-9a-fA-F]{64}$/;

const BLOCKED_TOPIC_RE =
	/\b(?:kxgdp|gdp|kxfed|fed|fomc|federal\s+reserve|rate\s+cuts?|rate\s+hikes?|canada|canadian|uk|britain|british|euro|eurozone|europe|european|germany|german|france|french|italy|italian|spain|spanish|netherlands|dutch|switzerland|swiss|sweden|swedish|norway|norwegian|poland|polish|china|chinese|japan|japanese|south\s+korea|korea|korean|india|indian|indonesia|indonesian|australia|australian|new\s+zealand|argentina|argentinian|argentine|brazil|brazilian|mexico|mexican|south\s+africa|south\s+african|colombia|colombian|chile|chilean|peru|peruvian|turkey|turkish|russia|russian|saudi|uae|israel|israeli|nigeria|nigerian|egypt|egyptian|singapore|singaporean|taiwan|taiwanese|greece|greek|romania|romanian|denmark|danish|ireland|irish|hong\s+kong|vietnam|vietnamese|thailand|thai|philippines|philippine|filipino|malaysia|malaysian|pakistan|pakistani|ukraine|ukrainian|venezuela|venezuelan|jolts|recession|trump|up[\s/-]*down)\b|(?:^|[^a-z0-9])u\.k\.(?![a-z0-9])|(?:^|[^a-z0-9])(?:non|ex)[\s-]*(?:u\.?s\.?a?\.?|usa|united\s+states)(?![a-z0-9])/i;

const YOY_TOPIC_RE =
	/\b(?:yoy|y\/y|annual|year[\s-]+over[\s-]+year|12[\s-]+month)\b/i;
const MOM_TOPIC_RE =
	/\b(?:mom|m\/m|monthly|month[\s-]+over[\s-]+month|1[\s-]+month)\b/i;

const MONTH_NAME_MAP: Readonly<Record<string, string>> = Object.freeze({
	january: "01",
	jan: "01",
	february: "02",
	feb: "02",
	march: "03",
	mar: "03",
	april: "04",
	apr: "04",
	may: "05",
	june: "06",
	jun: "06",
	july: "07",
	jul: "07",
	august: "08",
	aug: "08",
	september: "09",
	sept: "09",
	sep: "09",
	october: "10",
	oct: "10",
	november: "11",
	nov: "11",
	december: "12",
	dec: "12",
});

const ISO_YM_RE = /\b(20\d{2})-(0[1-9]|1[0-2])\b/g;
const MONTH_YEAR_RE =
	/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\b[^0-9]{0,40}\b(20\d{2})(?!\d)/gi;
const IN_MONTH_OPT_YEAR_RE =
	/\bin-(january|february|march|april|may|june|july|august|september|october|november|december)(?:-(20\d{2})(?!\d))?\b/gi;

const GammaMacroMarketSchema = z.object({
	conditionId: z.string().optional(),
	slug: z.string().optional(),
	question: z.string().optional(),
	groupItemTitle: z.string().optional(),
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
	endDate: z.string().optional(),
	endDateIso: z.string().optional(),
});

const GammaMacroEventSchema = z.object({
	id: z.union([z.string(), z.number()]).optional(),
	slug: z.string().optional(),
	title: z.string().optional(),
	endDate: z.string().optional(),
	markets: z.array(GammaMacroMarketSchema).optional(),
});

export interface MacroFeeDescriptor {
	readonly r: number;
	readonly e: number;
	readonly to: boolean;
}

export interface MacroParityUniverseItem {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly eventTitle: string;
	readonly seriesTicker: KalshiMacroSeriesTicker;
	readonly ym: string;
	readonly pairKey: string;
	readonly bracketLabel: string;
	readonly question: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly closed: boolean | null;
	readonly acceptingOrders: boolean | null;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly polyCloseUtcMs: number;
	readonly liquidityUsd: number | null;
	readonly spreadCents: number | null;
}

export interface MacroParityRankedCandidate {
	readonly rank: number;
	readonly closeDeltaHours: number | null;
	readonly hoursToClose: number | null;
	readonly held: boolean;
	readonly seriesTicker: KalshiMacroSeriesTicker;
	readonly kalshiEventTicker: string;
	readonly kalshiCloseUtcMs: number;
	readonly parsedBracket: ParsedMacroBracket;
	readonly feeDescriptor: MacroFeeDescriptor | null;
	readonly item: MacroParityUniverseItem;
}

export interface MacroParityScannerSnapshot {
	readonly selectorVersion: string;
	readonly scanComplete: boolean;
	readonly candidates: readonly MacroParityRankedCandidate[];
	readonly readAtMs: number;
	readonly warnings: readonly string[];
	readonly pagesFetched: number;
	readonly eventsScanned: number;
}

export interface MacroParityScannerService {
	getCandidates(args: {
		readonly version?: string | undefined;
		readonly held: readonly MacroParityHeldMarket[];
		readonly liveSlots: number;
		readonly limit: number;
	}): Promise<
		| { readonly ok: true; readonly snapshot: MacroParityScannerSnapshot }
		| { readonly ok: false; readonly reason: string }
	>;
}

/**
 * Classifies a Polymarket macro event strictly into one of the 7 verified
 * BLS/BEA series tickers. Hard-rejects ethics-banned topics, `KXGDP`/GDP,
 * `KXFED`/FOMC/rate decisions, foreign countries, `jolts`, `recession`, and
 * `trump`.
 */
export function classifyPolyMacroSeries(args: {
	readonly eventSlug: string;
	readonly eventTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
}): KalshiMacroSeriesTicker | null {
	const text = [args.eventSlug, args.eventTitle ?? "", args.question ?? ""]
		.join(" ")
		.replace(/[-_]+/g, " ");
	if (isMacroEthicsBanned(text)) return null;
	if (BLOCKED_TOPIC_RE.test(text)) return null;

	const isCore = /\bcore\b/i.test(text);
	const isYoy = YOY_TOPIC_RE.test(text);
	const isMom = MOM_TOPIC_RE.test(text);

	if (/\b(?:core\s+pce|pce\s+core)\b/i.test(text)) {
		if (isYoy || !isMom) return null;
		return "KXPCECORE";
	}
	if (
		/\b(?:how\s+many\s+jobs\s+added|non[\s-]?farm\s+payrolls?)\b/i.test(text)
	) {
		if (/\bunemployment\b/i.test(text)) return null;
		return "KXPAYROLLS";
	}
	if (/\b(?:unemployment\s+rate|u\s*3)\b/i.test(text)) {
		return "KXU3";
	}
	const hasCpi = /\bcpi\b/i.test(text);
	const hasUsInflation =
		/\binflation\b/i.test(text) &&
		/(?:^|[^a-z0-9])(?:u\.s\.a?\.?|usa?|united\s+states)(?![a-z0-9])/i.test(
			text,
		);
	if (hasCpi || hasUsInflation) {
		if (isYoy && isMom) return null;
		if (isCore) {
			if (isYoy) return "KXCPICOREYOY";
			if (isMom) return "KXCPICORE";
			return null;
		}
		if (isYoy) return "KXCPIYOY";
		if (isMom) return "KXCPI";
		return null;
	}
	return null;
}

/**
 * Extracts canonical release-period `YYYY-MM` from event title/slug/question.
 * Explicit 4-digit years always win over `endDate`. Uses anchored
 * `in-<month>(?:-(20\d{2})(?!\d))?` so 8-digit release suffixes like
 * `-20270108` never parse as year `2027`. Falls back to `endDate` solely when
 * a bare month appears with no explicit year (`mo === "12" && endMonth === "01"
 * ? endYear - 1 : endYear`). Returns `null` when missing or ambiguous.
 */
export function parsePolyMacroEventYm(args: {
	readonly eventSlug: string;
	readonly eventTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
	readonly endDate?: string | null | undefined;
}): string | null {
	const sources = [args.eventTitle ?? "", args.eventSlug, args.question ?? ""];
	for (const raw of sources) {
		const normalized = raw.replace(/[-_]+/g, " ").trim();
		if (!normalized) continue;
		const found = new Set<string>();
		for (const m of raw.matchAll(ISO_YM_RE)) {
			if (m[1] && m[2]) found.add(`${m[1]}-${m[2]}`);
		}
		for (const m of normalized.matchAll(MONTH_YEAR_RE)) {
			const monthName = m[1]?.toLowerCase();
			const year = m[2];
			const mm = monthName ? MONTH_NAME_MAP[monthName] : undefined;
			if (mm && year) found.add(`${year}-${mm}`);
		}
		const hyphenated = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-");
		for (const m of hyphenated.matchAll(IN_MONTH_OPT_YEAR_RE)) {
			const monthName = m[1]?.toLowerCase();
			const year = m[2];
			const mm = monthName ? MONTH_NAME_MAP[monthName] : undefined;
			if (mm && year) found.add(`${year}-${mm}`);
		}
		if (found.size === 1) return [...found][0] ?? null;
		if (found.size > 1) return null;
	}

	const endDateRaw = args.endDate?.trim() ?? "";
	if (!endDateRaw) return null;
	const endMs = Date.parse(endDateRaw);
	if (!Number.isFinite(endMs)) return null;
	const end = new Date(endMs);
	const endYear = end.getUTCFullYear();
	if (!Number.isInteger(endYear) || endYear < 2000 || endYear > 2100) {
		return null;
	}
	const endMonth = String(end.getUTCMonth() + 1).padStart(2, "0");

	const bareMonths = new Set<string>();
	for (const raw of sources) {
		const hyphenated = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-");
		if (!hyphenated) continue;
		for (const m of hyphenated.matchAll(IN_MONTH_OPT_YEAR_RE)) {
			if (m[2]) continue;
			const monthName = m[1]?.toLowerCase();
			const mm = monthName ? MONTH_NAME_MAP[monthName] : undefined;
			if (mm) bareMonths.add(mm);
		}
	}
	if (bareMonths.size !== 1) return null;
	const mo = [...bareMonths][0];
	if (!mo) return null;
	const resolvedYear = mo === "12" && endMonth === "01" ? endYear - 1 : endYear;
	return `${resolvedYear}-${mo}`;
}

function toFiniteNumber(value: unknown): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string" && value.trim().length > 0) {
		const n = Number(value.trim());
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

export interface CachedClobFeeDescriptorReader {
	read(conditionId: string): Promise<MacroFeeDescriptor | null>;
}

/**
 * Fetches and caches live CLOB `/clob-markets/{conditionId}` `fd` fee
 * descriptors (`{ r, e, to }`). Fails closed (`null`) on HTTP error, timeout,
 * mismatched condition ID, missing `fd` key, or malformed `fd` fields.
 */
export function createCachedClobFeeDescriptorReader(args?: {
	readonly clobBaseUrl?: string;
	readonly fetchFn?: typeof fetch;
	readonly timeoutMs?: number;
	readonly ttlMs?: number;
	readonly now?: () => number;
}): CachedClobFeeDescriptorReader {
	const clobBaseUrl = (args?.clobBaseUrl ?? DEFAULT_CLOB_BASE_URL).replace(
		/\/+$/,
		"",
	);
	const fetchFn = args?.fetchFn ?? fetch;
	const timeoutMs = args?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const ttlMs = args?.ttlMs ?? DEFAULT_FEE_CACHE_TTL_MS;
	const now = args?.now ?? Date.now;

	const cache = new Map<
		string,
		{ readonly descriptor: MacroFeeDescriptor; readonly cachedAtMs: number }
	>();
	const inFlight = new Map<string, Promise<MacroFeeDescriptor | null>>();

	return {
		async read(conditionId: string): Promise<MacroFeeDescriptor | null> {
			const trimmed = conditionId.trim();
			if (!CONDITION_ID_RE.test(trimmed)) return null;
			const key = trimmed.toLowerCase();
			const cached = cache.get(key);
			if (cached && now() - cached.cachedAtMs < ttlMs) {
				return cached.descriptor;
			}
			const pending = inFlight.get(key);
			if (pending) return pending;

			const load = (async (): Promise<MacroFeeDescriptor | null> => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), timeoutMs);
				try {
					const url = `${clobBaseUrl}/clob-markets/${encodeURIComponent(trimmed)}`;
					const res = await fetchFn(url, {
						method: "GET",
						signal: controller.signal,
						headers: { accept: "application/json" },
					});
					if (!res.ok) {
						await res.body?.cancel().catch(() => undefined);
						return null;
					}
					const text = await readResponseTextBounded(res, 1024 * 1024);
					if (text === null) return null;
					const body = JSON.parse(text) as unknown;
					if (
						body === null ||
						typeof body !== "object" ||
						Array.isArray(body)
					) {
						return null;
					}
					const rec = body as Record<string, unknown>;
					if (typeof rec.c !== "string" || rec.c.toLowerCase() !== key) {
						return null;
					}
					if (!("fd" in rec)) return null;
					let descriptor: MacroFeeDescriptor;
					if (rec.fd === null) {
						descriptor = { r: 0, e: 1, to: false };
					} else {
						const fd = rec.fd as Record<string, unknown>;
						if (
							typeof fd !== "object" ||
							fd === null ||
							typeof fd.r !== "number" ||
							!Number.isFinite(fd.r) ||
							fd.r < 0 ||
							typeof fd.e !== "number" ||
							!Number.isFinite(fd.e) ||
							fd.e < 0 ||
							typeof fd.to !== "boolean"
						) {
							return null;
						}
						descriptor = { r: fd.r, e: fd.e, to: fd.to };
					}
					cache.set(key, { descriptor, cachedAtMs: now() });
					return descriptor;
				} catch {
					return null;
				} finally {
					clearTimeout(timer);
					inFlight.delete(key);
				}
			})();
			inFlight.set(key, load);
			return load;
		},
	};
}

export interface MacroParityUniverseReadResult {
	readonly items: readonly MacroParityUniverseItem[];
	readonly scanComplete: boolean;
	readonly readAtMs: number;
	readonly warnings: readonly string[];
	readonly pagesFetched: number;
	readonly eventsScanned: number;
}

export interface MacroParityUniverseSource {
	read(): Promise<MacroParityUniverseReadResult>;
}

export function createMacroParityUniverseSource(args?: {
	readonly fetchFn?: typeof fetch;
	readonly gammaBaseUrl?: string;
	readonly tagSlugs?: readonly string[];
	readonly pageSize?: number;
	readonly maxPages?: number;
	readonly timeoutMs?: number;
	readonly totalTimeoutMs?: number;
	readonly maxPageBytes?: number;
	readonly now?: () => number;
}): MacroParityUniverseSource {
	const fetchFn = args?.fetchFn ?? fetch;
	const gammaBaseUrl = (args?.gammaBaseUrl ?? DEFAULT_GAMMA_BASE_URL).replace(
		/\/+$/,
		"",
	);
	const tagSlugs = args?.tagSlugs ?? DEFAULT_TAG_SLUGS;
	const pageSize = Math.min(
		MAX_GAMMA_PAGE_SIZE,
		Math.max(1, Math.floor(args?.pageSize ?? DEFAULT_PAGE_SIZE)),
	);
	const maxPages = Math.max(1, Math.floor(args?.maxPages ?? DEFAULT_MAX_PAGES));
	const timeoutMs = args?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const totalTimeoutMs = Math.max(
		args?.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS,
		timeoutMs,
	);
	const maxPageBytes = args?.maxPageBytes ?? DEFAULT_MAX_PAGE_BYTES;
	const now = args?.now ?? Date.now;

	return {
		async read(): Promise<MacroParityUniverseReadResult> {
			const readAtMs = now();
			const deadlineMs = readAtMs + totalTimeoutMs;
			const warnings: string[] = [];
			const items: MacroParityUniverseItem[] = [];
			const seenConditions = new Set<string>();
			let pagesFetched = 0;
			let eventsScanned = 0;
			let scanComplete = true;

			for (const tagSlug of tagSlugs) {
				let offset = 0;
				let tagCompleted = false;
				for (let page = 0; page < maxPages; page += 1) {
					const remainingMs = deadlineMs - now();
					if (remainingMs <= 0) {
						warnings.push("gamma_macro_timeout");
						scanComplete = false;
						break;
					}
					const controller = new AbortController();
					const timer = setTimeout(
						() => controller.abort(),
						Math.max(1, Math.min(timeoutMs, remainingMs)),
					);
					let raw: unknown;
					try {
						const params = new URLSearchParams({
							active: "true",
							closed: "false",
							tag_slug: tagSlug,
							limit: String(pageSize),
							offset: String(offset),
						});
						const url = `${gammaBaseUrl}/events?${params.toString()}`;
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
							warnings.push(`gamma_macro_http_${res.status}`);
							scanComplete = false;
							break;
						}
						const text = await readResponseTextBounded(res, maxPageBytes);
						if (text === null) {
							warnings.push("gamma_macro_page_too_large");
							scanComplete = false;
							break;
						}
						raw = JSON.parse(text) as unknown;
					} catch (err) {
						warnings.push(
							`gamma_macro_${err instanceof Error ? err.name : "error"}`,
						);
						scanComplete = false;
						break;
					} finally {
						clearTimeout(timer);
					}

					// Strict array guard for Gamma `/events` (reject envelopes / errors).
					if (!Array.isArray(raw)) {
						warnings.push("gamma_macro_invalid_envelope");
						scanComplete = false;
						break;
					}

					pagesFetched += 1;
					eventsScanned += raw.length;

					for (const entry of raw) {
						const parsed = GammaMacroEventSchema.safeParse(entry);
						if (!parsed.success) continue;
						const ev = parsed.data;
						const eventId =
							ev.id !== undefined
								? String(ev.id).trim()
								: (ev.slug?.trim() ?? "");
						const eventSlug = ev.slug?.trim() ?? "";
						const eventTitle = ev.title?.trim() ?? "";
						if (!eventId || !eventSlug) continue;

						const eventSeries = classifyPolyMacroSeries({
							eventSlug,
							eventTitle,
						});
						if (!eventSeries || !isAllowedKalshiMacroSeries(eventSeries)) {
							continue;
						}
						const eventYm = parsePolyMacroEventYm({ eventSlug, eventTitle });

						for (const m of ev.markets ?? []) {
							const conditionId = m.conditionId?.trim() ?? "";
							const condKey = conditionId.toLowerCase();
							if (!conditionId || seenConditions.has(condKey)) continue;
							const question = m.question?.trim() ?? "";
							const marketSeries = classifyPolyMacroSeries({
								eventSlug,
								eventTitle,
								question,
							});
							if (marketSeries !== eventSeries) continue;
							const closeRaw = m.endDate ?? m.endDateIso ?? ev.endDate ?? "";
							const polyCloseUtcMs = Date.parse(closeRaw);
							if (!Number.isFinite(polyCloseUtcMs)) continue;

							const ym =
								eventYm ??
								parsePolyMacroEventYm({
									eventSlug,
									eventTitle,
									question,
									endDate: closeRaw,
								});
							if (!ym) continue;

							const tokenIds = parseTokenIds(m.clobTokenIds);
							if (!tokenIds) continue;

							const bestBid = toFiniteNumber(m.bestBid);
							const bestAsk = toFiniteNumber(m.bestAsk);
							const spreadCents =
								bestBid !== null &&
								bestAsk !== null &&
								bestBid > 0 &&
								bestAsk < 1 &&
								bestAsk > bestBid
									? Math.round((bestAsk - bestBid) * 10_000) / 100
									: null;
							const umaMany = parseUmaStatuses(m.umaResolutionStatuses);
							const liquidityUsd =
								toFiniteNumber(m.liquidityNum) ?? toFiniteNumber(m.liquidity);
							seenConditions.add(condKey);
							items.push({
								conditionId,
								eventId,
								eventSlug,
								eventTitle,
								seriesTicker: eventSeries,
								ym,
								pairKey: kalshiMacroPairKey(eventSeries, ym),
								bracketLabel: m.groupItemTitle?.trim() ?? "",
								question,
								yesTokenId: tokenIds[0],
								noTokenId: tokenIds[1],
								tickSize: toFiniteNumber(m.orderPriceMinTickSize),
								minOrderShares: toFiniteNumber(m.orderMinSize),
								closed: typeof m.closed === "boolean" ? m.closed : null,
								acceptingOrders:
									typeof m.acceptingOrders === "boolean"
										? m.acceptingOrders
										: null,
								umaDisputed: isDisputedStatus(m.umaResolutionStatus, umaMany),
								pendingReview: isPendingReviewStatus(
									m.umaResolutionStatus,
									umaMany,
								),
								polyCloseUtcMs,
								liquidityUsd,
								spreadCents,
							});
						}
					}

					if (raw.length < pageSize) {
						tagCompleted = true;
						break;
					}
					offset += raw.length;
				}
				if (!tagCompleted && scanComplete) {
					warnings.push("gamma_macro_truncated");
					scanComplete = false;
				}
			}

			return {
				items,
				scanComplete,
				readAtMs,
				warnings,
				pagesFetched,
				eventsScanned,
			};
		},
	};
}

export function createMacroParityScannerService(args: {
	readonly source: MacroParityUniverseSource;
	readonly kalshiFeed: KalshiMacroFeed;
	readonly feeReader?: CachedClobFeeDescriptorReader;
	readonly cacheTtlMs?: number;
	readonly now?: () => number;
}): MacroParityScannerService {
	const now = args.now ?? Date.now;
	const cacheTtlMs = args.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const feeReader =
		args.feeReader ?? createCachedClobFeeDescriptorReader({ now });

	let cachedUniverse: MacroParityUniverseReadResult | null = null;
	let inFlightRead: Promise<MacroParityUniverseReadResult> | null = null;

	const readUniverse = async (): Promise<MacroParityUniverseReadResult> => {
		const ts = now();
		if (cachedUniverse && ts - cachedUniverse.readAtMs < cacheTtlMs) {
			return cachedUniverse;
		}
		if (inFlightRead) return inFlightRead;
		inFlightRead = args.source
			.read()
			.then((res) => {
				if (res.items.length > 0 || cachedUniverse === null) {
					cachedUniverse = res;
				}
				return res;
			})
			.finally(() => {
				inFlightRead = null;
			});
		return inFlightRead;
	};

	return {
		async getCandidates(req) {
			const resolved = resolveMacroParityRankerVersion(
				req.version ?? MACRO_PARITY_RANKER_ABSENT_VERSION,
			);
			if (!resolved) {
				return { ok: false, reason: "unknown_selector_version" };
			}
			const universe = await readUniverse();
			const neededSeries = [
				...new Set(universe.items.map((item) => item.seriesTicker)),
			];
			const kalshiByPair: ReadonlyMap<string, KalshiMacroCurveSnapshot> =
				neededSeries.length > 0
					? await args.kalshiFeed.refreshSeries(neededSeries)
					: args.kalshiFeed.getCachedEventsByPairKey();

			const byId = new Map<string, MacroParityUniverseItem>();
			for (const item of universe.items) {
				byId.set(item.conditionId.toLowerCase(), item);
			}

			const ranked = rankMacroParityAtVersion(resolved, {
				markets: universe.items.map((item) => {
					const paired = kalshiByPair.get(item.pairKey) ?? null;
					return {
						conditionId: item.conditionId,
						eventId: item.eventId,
						eventSlug: item.eventSlug,
						eventTitle: item.eventTitle,
						seriesTicker: item.seriesTicker,
						bracketLabel: item.bracketLabel,
						question: item.question,
						yesTokenId: item.yesTokenId,
						noTokenId: item.noTokenId,
						tickSize: item.tickSize,
						minOrderShares: item.minOrderShares,
						closed: item.closed,
						acceptingOrders: item.acceptingOrders,
						umaDisputed: item.umaDisputed,
						pendingReview: item.pendingReview,
						polyCloseUtcMs: item.polyCloseUtcMs,
						kalshiCloseUtcMs: paired ? paired.kalshiCloseUtcMs : null,
						liquidityUsd: item.liquidityUsd,
						spreadCents: item.spreadCents,
					};
				}),
				held: req.held,
				nowMs: now(),
				scanComplete: universe.scanComplete,
				liveSlots: Math.max(0, Math.floor(req.liveSlots)),
				paperSlots: Math.max(0, Math.floor(req.limit)),
			});

			const candidates: MacroParityRankedCandidate[] = [];
			for (const entry of ranked.ranked.slice(0, Math.max(0, req.limit))) {
				const item = byId.get(entry.conditionId.toLowerCase());
				if (!item) continue;
				const paired = kalshiByPair.get(item.pairKey);
				if (!paired) continue;
				const parsedBracket =
					entry.parsedBracket ??
					parseMacroBracketOp(
						item.bracketLabel,
						item.question,
						item.seriesTicker,
					);
				if (!parsedBracket) continue;
				if (
					item.seriesTicker === "KXPAYROLLS" &&
					parsedBracket.unit !== "jobs"
				) {
					continue;
				}
				const feeDescriptor = await feeReader.read(item.conditionId);
				candidates.push({
					rank: entry.rank,
					closeDeltaHours: entry.closeDeltaHours,
					hoursToClose: entry.hoursToClose,
					held: entry.held,
					seriesTicker: item.seriesTicker,
					kalshiEventTicker: paired.eventTicker,
					kalshiCloseUtcMs: paired.kalshiCloseUtcMs,
					parsedBracket,
					feeDescriptor,
					item,
				});
			}

			return {
				ok: true,
				snapshot: {
					selectorVersion: ranked.version,
					scanComplete: ranked.scanComplete,
					candidates,
					readAtMs: universe.readAtMs,
					warnings: universe.warnings,
					pagesFetched: universe.pagesFetched,
					eventsScanned: universe.eventsScanned,
				},
			};
		},
	};
}

export function getSharedKalshiMacroFeed(logger: LoggerPort): KalshiMacroFeed {
	return processSingleton(POLY_KALSHI_MACRO_FEED_KEY, () =>
		createKalshiMacroFeed({ logger }),
	);
}

export function getMacroParityScannerService(
	logger: LoggerPort,
): MacroParityScannerService {
	const kalshiFeed = getSharedKalshiMacroFeed(logger);
	const source = createMacroParityUniverseSource();
	return processSingleton(POLY_MACRO_PARITY_SCANNER_SERVICE_KEY, () =>
		createMacroParityScannerService({ source, kalshiFeed }),
	);
}
