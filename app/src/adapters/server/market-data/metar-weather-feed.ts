// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/metar-weather-feed`
 * Purpose: Pure Polymarket daily-temperature METAR parser/floor reducer and
 *   shared 60s batched `aviationweather.gov` poller feeding `poly.rewards-maker`
 *   v1's `weather_floor_eliminated` cancel shield.
 * Scope: Adapter I/O isolated here. Zero planner imports, zero config knobs.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071354, work/items/spike.5030
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { EVENT_NAMES } from "@/shared/observability/events";

const DEFAULT_AWC_BASE_URL = "https://aviationweather.gov/api/data/metar";
const DEFAULT_POLL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_REGISTER_COALESCE_MS = 50;
const RESOLUTION_DATE_OFFSET_MS = 3 * 3_600_000;
const LOCAL_DAY_MS = 24 * 3_600_000;
const GLITCH_JUMP_TENTHS_C = 50;

export type WeatherTempUnit = "C" | "F";

export interface WeatherLocalDayWindow {
	readonly icao: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
}

export interface WeatherMarketSpec extends WeatherLocalDayWindow {
	readonly unit: WeatherTempUnit;
	readonly bracketMaxInclusive: number;
}

export interface RawMetarRecord {
	readonly icaoId?: string | null;
	readonly obsTime?: number | null;
	readonly temp?: number | null;
	readonly metarType?: string | null;
	readonly rawOb?: string | null;
}

export interface WeatherFloorState {
	readonly unit: WeatherTempUnit;
	readonly bracketMaxInclusive: number;
	readonly observedHigh: number;
	readonly observedAtMs: number | null;
}

export interface MetarSlotSubscription {
	current(): WeatherFloorState | null;
	stop(): void;
}

export interface MetarWeatherFeed {
	register(
		spec: WeatherMarketSpec,
		onUpdate: (observedAtMs: number) => void,
	): MetarSlotSubscription;
	close(): void;
}

const ICAO_RE = /^[A-Z]{4}$/;
const SPECI_PREFIX_RE = /^\s*SPECI\b/i;
const RMK_SPLIT_RE = /\bRMK\b/i;
const HOURLY_T_GROUP_RE = /\bT([01])(\d{3})\d{4}\b/;
const BODY_TEMP_GROUP_RE = /(?:^|\s)(M?\d{2})\/(?:M?\d{2}|\/\/)(?=\s|$)/;

const TOP_TAIL_RE =
	/\b(?:or\s+higher|or\s+above|or\s+more|above|higher|over)\b|\+/i;
const BETWEEN_RANGE_RE =
	/\bbetween\s+(-?\d+)(?:\s*°?\s*([CF]))?\s+and\s+(-?\d+)\s*°?\s*([CF])\b/i;
const TO_RANGE_RE =
	/(-?\d+)(?:\s*°?\s*([CF]))?\s*(?:to|–|-)\s*(-?\d+)\s*°?\s*([CF])\b/i;
const STRICT_BELOW_RE = /\b(?:below|under)\s+(-?\d+)\s*°?\s*([CF])\b/i;
const INCLUSIVE_BELOW_RE =
	/(-?\d+)\s*°?\s*([CF])\s*(?:or\s+(?:below|less|lower))\b/i;
const STANDALONE_TEMP_RE =
	/^\s*(-?\d+)\s*°?\s*([CF])\s*$|(?:\bbe\s+)(-?\d+)\s*°?\s*([CF])\b/i;

function normalizeMinus(text: string): string {
	return text.replace(/[−–—]/g, "-");
}

function parseBracketUpperBound(
	rawText: string,
): { unit: WeatherTempUnit; maxInclusive: number } | null {
	const text = normalizeMinus(rawText).trim();
	if (!text) return null;
	if (TOP_TAIL_RE.test(text)) return null;

	const betweenMatch = BETWEEN_RANGE_RE.exec(text);
	if (betweenMatch) {
		const low = Number(betweenMatch[1]);
		const unit1 = betweenMatch[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(betweenMatch[3]);
		const unit2 = betweenMatch[4]?.toUpperCase() as WeatherTempUnit;
		if (unit1 && unit1 !== unit2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return { unit: unit2, maxInclusive: high };
	}

	const toMatch = TO_RANGE_RE.exec(text);
	if (toMatch) {
		const low = Number(toMatch[1]);
		const unit1 = toMatch[2]?.toUpperCase() as WeatherTempUnit | undefined;
		const high = Number(toMatch[3]);
		const unit2 = toMatch[4]?.toUpperCase() as WeatherTempUnit;
		if (unit1 && unit1 !== unit2) return null;
		if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
			return null;
		}
		return { unit: unit2, maxInclusive: high };
	}

	const strictBelow = STRICT_BELOW_RE.exec(text);
	if (strictBelow) {
		const val = Number(strictBelow[1]);
		const unit = strictBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, maxInclusive: val - 1 };
	}

	const inclusiveBelow = INCLUSIVE_BELOW_RE.exec(text);
	if (inclusiveBelow) {
		const val = Number(inclusiveBelow[1]);
		const unit = inclusiveBelow[2]?.toUpperCase() as WeatherTempUnit;
		if (!Number.isFinite(val)) return null;
		return { unit, maxInclusive: val };
	}

	const standalone = STANDALONE_TEMP_RE.exec(text);
	if (standalone) {
		const rawVal = standalone[1] ?? standalone[3];
		const rawUnit = (standalone[2] ?? standalone[4])?.toUpperCase() as
			| WeatherTempUnit
			| undefined;
		const val = Number(rawVal);
		if (!Number.isFinite(val) || !rawUnit) return null;
		return { unit: rawUnit, maxInclusive: val };
	}

	return null;
}

export function parseWeatherLocalDayWindow(
	resolutionSource?: string | null | undefined,
): WeatherLocalDayWindow | null {
	const rawUrl = resolutionSource?.trim();
	if (!rawUrl) return null;
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(rawUrl);
	} catch {
		return null;
	}
	const host = parsedUrl.hostname.toLowerCase();
	if (
		parsedUrl.protocol !== "https:" ||
		(host !== "aviationweather.gov" && host !== "www.aviationweather.gov") ||
		parsedUrl.pathname !== "/api/data/metar"
	) {
		return null;
	}
	const icao = parsedUrl.searchParams.get("ids")?.trim().toUpperCase() ?? "";
	if (!ICAO_RE.test(icao)) return null;
	const dateParam = parsedUrl.searchParams.get("date")?.trim() ?? "";
	if (!dateParam) return null;
	const dateMs = Date.parse(dateParam);
	if (!Number.isFinite(dateMs)) return null;

	// Polymarket's resolutionSource uses date = local day end + 3h.
	// Note: upgrade dayStartUtcMs to station local midnight before March 2027
	// DST spring-forward so a 23h local day cannot include prior evening 23:00-23:59.
	const dayEndUtcMs = dateMs - RESOLUTION_DATE_OFFSET_MS;
	const dayStartUtcMs = dayEndUtcMs - LOCAL_DAY_MS;
	return { icao, dayStartUtcMs, dayEndUtcMs };
}

export function parseWeatherMarketSpec(args: {
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
}): WeatherMarketSpec | null {
	const dayWindow = parseWeatherLocalDayWindow(args.resolutionSource);
	if (!dayWindow) return null;

	const title = args.groupItemTitle?.trim();
	const bracket = title
		? parseBracketUpperBound(title)
		: args.question
			? parseBracketUpperBound(args.question)
			: null;
	if (!bracket) return null;

	return {
		...dayWindow,
		unit: bracket.unit,
		bracketMaxInclusive: bracket.maxInclusive,
	};
}

export function parseRoutineMetarTenthsC(obs: RawMetarRecord): number | null {
	if (obs.metarType?.trim().toUpperCase() === "SPECI") return null;
	const rawOb = obs.rawOb ?? "";
	if (rawOb && SPECI_PREFIX_RE.test(rawOb)) return null;

	if (rawOb) {
		const rmkIdx = rawOb.search(RMK_SPLIT_RE);
		const body = rmkIdx >= 0 ? rawOb.slice(0, rmkIdx) : rawOb;
		const rmk = rmkIdx >= 0 ? rawOb.slice(rmkIdx) : "";

		if (rmk) {
			const tMatch = HOURLY_T_GROUP_RE.exec(rmk);
			if (tMatch) {
				const sign = tMatch[1] === "1" ? -1 : 1;
				const mag = Number(tMatch[2]);
				if (Number.isFinite(mag)) {
					const val = sign * mag;
					return val === 0 ? 0 : val;
				}
			}
		}

		const bodyMatch = BODY_TEMP_GROUP_RE.exec(body);
		if (bodyMatch?.[1]) {
			const tok = bodyMatch[1];
			const neg = tok.startsWith("M");
			const mag = Number(neg ? tok.slice(1) : tok);
			if (Number.isFinite(mag)) {
				const wholeC = neg ? -mag : mag;
				return wholeC === 0 ? 0 : wholeC * 10;
			}
		}
		return null;
	}

	if (typeof obs.temp === "number" && Number.isFinite(obs.temp)) {
		const tenths = Math.round(obs.temp * 10);
		return tenths === 0 ? 0 : tenths;
	}
	return null;
}

/**
 * Exact integer half-up-toward-+Infinity rounding matching Polymarket's
 * daily airport-METAR contract with zero floating-point drift.
 */
export function roundTenthsToWhole(
	tenthsC: number,
	unit: WeatherTempUnit,
): number {
	const intTenths = Math.trunc(tenthsC);
	if (unit === "C") {
		return Math.floor((intTenths + 5) / 10);
	}
	// F = tenthsC * 9 / 50 + 32 => floor(F + 0.5) = floor((tenthsC * 9 + 1600 + 25) / 50)
	return Math.floor((intTenths * 9 + 1600 + 25) / 50);
}

/**
 * Computes the monotonic daily routine METAR high rounded to `unit` with the
 * unambiguous adjacent >5.0°C single-report glitch filter (`spike.5030`).
 */
export function computeRoutineMetarHigh(args: {
	readonly records: readonly RawMetarRecord[];
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly unit: WeatherTempUnit;
}): number | null {
	const byObsTime = new Map<number, number>();
	for (const rec of args.records) {
		if (typeof rec.obsTime !== "number" || !Number.isFinite(rec.obsTime)) {
			continue;
		}
		if (rec.obsTime <= 0) continue;
		const obsMs = rec.obsTime * 1_000;
		if (obsMs < args.dayStartUtcMs || obsMs >= args.dayEndUtcMs) continue;
		const tenthsC = parseRoutineMetarTenthsC(rec);
		if (tenthsC === null) continue;
		const prev = byObsTime.get(rec.obsTime);
		if (prev === undefined || tenthsC < prev) {
			byObsTime.set(rec.obsTime, tenthsC);
		}
	}
	if (byObsTime.size === 0) return null;

	const valid = [...byObsTime.entries()]
		.map(([obsTime, tenthsC]) => ({ obsTime, tenthsC }))
		.sort((a, b) => a.obsTime - b.obsTime);

	let hasAccepted = false;
	let acceptedHighTenthsC = 0;

	for (let i = 0; i < valid.length; i += 1) {
		const cur = valid[i];
		if (!cur) continue;
		const normalRise =
			hasAccepted && cur.tenthsC <= acceptedHighTenthsC + GLITCH_JUMP_TENTHS_C;
		const next = valid[i + 1];
		const adjacentConfirmed =
			next !== undefined && next.tenthsC >= cur.tenthsC - GLITCH_JUMP_TENTHS_C;

		if (normalRise || adjacentConfirmed) {
			if (!hasAccepted || cur.tenthsC > acceptedHighTenthsC) {
				acceptedHighTenthsC = cur.tenthsC;
			}
			hasAccepted = true;
		}
	}

	if (!hasAccepted) return null;
	return roundTenthsToWhole(acceptedHighTenthsC, args.unit);
}

function cacheKey(spec: WeatherMarketSpec): string {
	return `${spec.icao}:${spec.dayStartUtcMs}:${spec.dayEndUtcMs}:${spec.unit}`;
}

export function createMetarWeatherFeed(args: {
	readonly logger: LoggerPort;
	readonly fetchFn?: typeof fetch;
	readonly baseUrl?: string;
	readonly pollMs?: number;
	readonly timeoutMs?: number;
	readonly registerCoalesceMs?: number;
	readonly now?: () => number;
}): MetarWeatherFeed {
	const fetchFn = args.fetchFn ?? fetch;
	const baseUrl = args.baseUrl ?? DEFAULT_AWC_BASE_URL;
	const pollMs = args.pollMs ?? DEFAULT_POLL_MS;
	const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const registerCoalesceMs =
		args.registerCoalesceMs ?? DEFAULT_REGISTER_COALESCE_MS;
	const now = args.now ?? Date.now;

	type SubEntry = {
		readonly spec: WeatherMarketSpec;
		readonly key: string;
		readonly onUpdate: (observedAtMs: number) => void;
	};

	const subs = new Set<SubEntry>();
	const monotonicHigh = new Map<string, number>();
	const lastObservedAtMs = new Map<string, number>();
	const knownIcaos = new Set<string>();
	const polledIcaos = new Set<string>();
	let closed = false;
	let polling = false;
	let pendingPoll = false;
	let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;

	const poll = async (): Promise<void> => {
		if (closed || polling || subs.size === 0) return;
		const icaos = [...new Set([...subs].map((s) => s.spec.icao))].sort();
		if (icaos.length === 0) return;
		polling = true;
		const startedAtMs = now();
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const url = `${baseUrl}?ids=${encodeURIComponent(icaos.join(","))}&format=json&hours=30`;
			const res = await fetchFn(url, {
				method: "GET",
				signal: controller.signal,
				headers: {
					accept: "application/json",
					"user-agent": "CogniPoly-RewardsMaker/1.0",
				},
			});
			if (!res.ok) {
				args.logger.warn(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_failed",
						icaos,
						error_code: `http_${res.status}`,
					},
					"rewards-maker METAR poll failed",
				);
				return;
			}
			const json: unknown = await res.json();
			if (!Array.isArray(json)) {
				args.logger.warn(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_failed",
						icaos,
						error_code: "invalid_payload",
					},
					"rewards-maker METAR poll failed",
				);
				return;
			}
			const byIcao = new Map<string, RawMetarRecord[]>();
			for (const item of json) {
				if (!item || typeof item !== "object") continue;
				const rec = item as RawMetarRecord;
				const id = rec.icaoId?.trim().toUpperCase();
				if (!id) continue;
				const list = byIcao.get(id);
				if (list) list.push(rec);
				else byIcao.set(id, [rec]);
			}

			const atMs = now();
			const changedKeys = new Set<string>();
			const activeKeys = new Set([...subs].map((s) => s.key));

			for (const sub of subs) {
				const records = byIcao.get(sub.spec.icao) ?? [];
				const computed = computeRoutineMetarHigh({
					records,
					dayStartUtcMs: sub.spec.dayStartUtcMs,
					dayEndUtcMs: sub.spec.dayEndUtcMs,
					unit: sub.spec.unit,
				});
				lastObservedAtMs.set(sub.key, atMs);
				if (computed === null) continue;
				const prev = monotonicHigh.get(sub.key);
				if (prev === undefined || computed > prev) {
					monotonicHigh.set(sub.key, computed);
					changedKeys.add(sub.key);
				}
			}

			// Prune cache entries no longer referenced by any active subscription.
			for (const k of monotonicHigh.keys()) {
				if (!activeKeys.has(k)) monotonicHigh.delete(k);
			}
			for (const k of lastObservedAtMs.keys()) {
				if (!activeKeys.has(k)) lastObservedAtMs.delete(k);
			}

			const firstPollIcaos = icaos.filter((id) => !polledIcaos.has(id));
			for (const id of icaos) {
				polledIcaos.add(id);
			}
			if (!closed && (firstPollIcaos.length > 0 || changedKeys.size > 0)) {
				args.logger.info(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_ok",
						icaos,
						records_count: json.length,
						updated_keys: changedKeys.size,
						elapsed_ms: Math.max(0, now() - startedAtMs),
					},
					"rewards-maker METAR poll succeeded",
				);
			}

			if (!closed && changedKeys.size > 0) {
				for (const sub of subs) {
					if (changedKeys.has(sub.key)) sub.onUpdate(atMs);
				}
			}
		} catch (error) {
			if (!closed) {
				args.logger.warn(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
						phase: "metar_poll_failed",
						icaos,
						error_code: error instanceof Error ? error.name : "unknown",
					},
					"rewards-maker METAR poll failed",
				);
			}
		} finally {
			clearTimeout(timeout);
			polling = false;
			if (!closed && pendingPoll && subs.size > 0) {
				pendingPoll = false;
				void poll();
			}
		}
	};

	const scheduleImmediatePoll = () => {
		if (closed || subs.size === 0) return;
		if (registerCoalesceMs <= 0) {
			if (polling) {
				pendingPoll = true;
			} else {
				void poll();
			}
			return;
		}
		if (coalesceTimer !== null) return;
		coalesceTimer = setTimeout(() => {
			coalesceTimer = null;
			if (closed || subs.size === 0) return;
			if (polling) {
				pendingPoll = true;
			} else {
				void poll();
			}
		}, registerCoalesceMs);
		(coalesceTimer as { unref?: () => void }).unref?.();
	};

	const ensureTimer = () => {
		if (timer !== null || closed) return;
		timer = setInterval(() => {
			void poll();
		}, pollMs);
		(timer as { unref?: () => void }).unref?.();
	};

	return {
		register(spec, onUpdate) {
			const entry: SubEntry = { spec, key: cacheKey(spec), onUpdate };
			subs.add(entry);
			ensureTimer();
			if (!knownIcaos.has(spec.icao)) {
				knownIcaos.add(spec.icao);
				scheduleImmediatePoll();
			}
			let stopped = false;
			return {
				current() {
					const observedHigh = monotonicHigh.get(entry.key);
					if (observedHigh === undefined) return null;
					return {
						unit: spec.unit,
						bracketMaxInclusive: spec.bracketMaxInclusive,
						observedHigh,
						observedAtMs: lastObservedAtMs.get(entry.key) ?? null,
					};
				},
				stop() {
					if (stopped) return;
					stopped = true;
					subs.delete(entry);
					const remainingIcaos = new Set([...subs].map((s) => s.spec.icao));
					for (const icao of [...knownIcaos]) {
						if (!remainingIcaos.has(icao)) {
							knownIcaos.delete(icao);
							polledIcaos.delete(icao);
						}
					}
					if (subs.size === 0) {
						pendingPoll = false;
						if (coalesceTimer !== null) {
							clearTimeout(coalesceTimer);
							coalesceTimer = null;
						}
						if (timer !== null) {
							clearInterval(timer);
							timer = null;
						}
					}
				},
			};
		},
		close() {
			if (closed) return;
			closed = true;
			pendingPoll = false;
			if (coalesceTimer !== null) {
				clearTimeout(coalesceTimer);
				coalesceTimer = null;
			}
			if (timer !== null) {
				clearInterval(timer);
				timer = null;
			}
			subs.clear();
			knownIcaos.clear();
			polledIcaos.clear();
		},
	};
}
