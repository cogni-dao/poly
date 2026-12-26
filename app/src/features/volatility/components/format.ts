// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/format`
 * Purpose: Pure display formatters for Maximum Volatility Radar UI.
 * Side-effects: none
 * @internal
 */

import type { PolyVolatilityMarket } from "@cogni/poly-node-contracts";

export function formatPct(prob: number): string {
	const pct = Math.round(prob * 100);
	return `${pct}%`;
}

export function formatCents(prob: number): string {
	const cents = Math.round(prob * 100);
	return `${cents}¢`;
}

export function formatCompactUsd(value: number | null): string {
	if (value === null || !Number.isFinite(value)) return "—";
	if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
	if (value >= 1_000)
		return `$${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
	return `$${Math.round(value)}`;
}

export function formatTau(
	minutes: number,
	endDateIso: string | null,
	nowMs: number,
	marketClass?: PolyVolatilityMarket["marketClass"],
): string {
	// Live sports `endDateIso` from Gamma reflects start time, not resolution time.
	if (endDateIso && marketClass !== "sports_esports") {
		const endMs = Date.parse(endDateIso);
		if (
			Number.isFinite(endMs) &&
			endMs > nowMs &&
			minutes <= 240 &&
			endMs - nowMs <= 4 * 3_600_000
		) {
			const diffSec = Math.max(0, Math.floor((endMs - nowMs) / 1_000));
			const h = Math.floor(diffSec / 3_600);
			const m = Math.floor((diffSec % 3_600) / 60);
			const s = diffSec % 60;
			if (h > 0) return `${h}h ${m}m`;
			return `${m}:${String(s).padStart(2, "0")}`;
		}
	}
	if (!Number.isFinite(minutes)) return "—";
	if (minutes <= 0) return "<1m";
	if (minutes >= 60) {
		const roundedMinutes = Math.round(minutes);
		const h = Math.floor(roundedMinutes / 60);
		const m = roundedMinutes % 60;
		return `${h}h ${m}m`;
	}
	return `${minutes.toFixed(minutes < 10 ? 1 : 0)}m`;
}

export function formatMarketType(marketType: string): string {
	switch (marketType) {
		case "updown_5m":
			return "5m Up/Down";
		case "updown_15m":
			return "15m Up/Down";
		case "updown_1h":
			return "1h Up/Down";
		case "updown_4h":
			return "4h Up/Down";
		case "crypto_strike":
			return "Price Target";
		case "moneyline":
			return "Moneyline";
		case "spreads":
			return "Spread";
		case "totals":
			return "Total";
		default:
			return marketType.replace(/_/g, " ");
	}
}

export function formatShortMarketType(marketType: string): string {
	switch (marketType) {
		case "moneyline":
			return "ML";
		case "spreads":
			return "Spread";
		case "totals":
			return "Total";
		case "updown_5m":
			return "5m";
		case "updown_15m":
			return "15m";
		case "updown_1h":
			return "1h";
		case "updown_4h":
			return "4h";
		case "crypto_strike":
			return "Strike";
		default:
			return marketType.replace(/_/g, " ");
	}
}

export function isEsportsMarket(
	sportOrAsset: string | null | undefined,
): boolean {
	const key = sportOrAsset?.trim().toLowerCase() ?? "";
	return ESPORTS_SLUGS.has(key);
}

const ESPORTS_SLUGS = new Set([
	"dota2",
	"dota",
	"cs2",
	"csgo",
	"lol",
	"valorant",
	"val",
	"rl",
	"r6",
	"cod",
	"ow",
	"esports",
]);

const SHORT_CRYPTO_DURATION_MS: Readonly<Record<string, number>> = {
	updown_5m: 5 * 60_000,
	updown_15m: 15 * 60_000,
	updown_1h: 60 * 60_000,
	updown_4h: 4 * 60 * 60_000,
};

const SPORT_PREFIX_RE =
	/^(?:dota\s*2|cs2|cs:go|league of legends|lol|valorant|rocket league|rainbow six|call of duty|overwatch|nba|wnba|nfl|nhl|mlb|cfb|cbb|cwbb|big bash league|w\d+\s+[a-z]+|m\d+\s+[a-z]+|atp|wta|itf)\s*:\s*/i;

export interface DisplayScore {
	readonly primary: string;
	readonly secondary: string | null;
}

export interface HumanMarketTitle {
	readonly title: string;
	readonly subtitle: string | null;
}

export interface RampPoint {
	readonly tsMs: number;
	readonly mid: number;
}

function parseMapRatio(
	raw: string | null | undefined,
): { current: number; total: number } | null {
	const trimmed = raw?.trim() ?? "";
	const match = trimmed.match(/^(\d+)\s*\/\s*(\d+)$/);
	if (!match) return null;
	const current = Number(match[1]);
	const total = Number(match[2]);
	if (
		!Number.isInteger(current) ||
		!Number.isInteger(total) ||
		current < 1 ||
		total < 1 ||
		current > total
	) {
		return null;
	}
	return { current, total };
}

/**
 * Human-readable clock/period label; converts raw `"3/3"` ratios into
 * `"Map 3 of 3"` only in explicit esports context.
 */
export function formatDisplayClock(
	period: string | null,
	clock?: string | null,
	isEsports = false,
): string | null {
	const p = period?.trim() ?? "";
	const rawClock = clock?.trim() ?? "";
	const c = rawClock.includes("|") ? "" : rawClock;
	if (isEsports) {
		const ratio = parseMapRatio(p);
		if (ratio) {
			const mapLabel = `Map ${ratio.current} of ${ratio.total}`;
			return c ? `${mapLabel} · ${c}` : mapLabel;
		}
	}
	const tennisSet = /^S([1-5])$/i.exec(p);
	if (tennisSet?.[1]) {
		const setLabel = `Set ${tennisSet[1]}`;
		return c ? `${setLabel} · ${c}` : setLabel;
	}
	if (p.includes("|")) return c || null;
	return formatLiveClock(p || null, c || null);
}

/**
 * Parse raw Polymarket / esports wire scores (including `000-000|1-1|Bo3`) into
 * concise human output. Returns `null` for malformed or unparseable pipe
 * strings so callers fall back cleanly to the `Est. left` countdown.
 */
export function formatDisplayScore(
	score: string | null,
	period: string | null,
	clock?: string | null,
	isEsports = false,
): DisplayScore | null {
	const raw = score?.trim() ?? "";
	if (!raw) return null;

	if (raw.includes("|")) {
		const match = raw.match(
			/^(\d+)\s*-\s*(\d+)\s*\|\s*(\d+)\s*-\s*(\d+)\s*\|\s*bo\s*(\d+)$/i,
		);
		if (!match) return null;
		const mapA = Number(match[1]);
		const mapB = Number(match[2]);
		const seriesA = Number(match[3]);
		const seriesB = Number(match[4]);
		const bestOf = Number(match[5]);
		if (
			![mapA, mapB, seriesA, seriesB, bestOf].every((n) => Number.isFinite(n))
		) {
			return null;
		}
		const ratio = parseMapRatio(period);
		const mapNumber = ratio ? ratio.current : seriesA + seriesB + 1;
		const totalMaps = ratio ? ratio.total : bestOf;
		const mapInfo =
			totalMaps >= mapNumber && totalMaps > 0
				? `Map ${mapNumber} of ${totalMaps}`
				: `Map ${mapNumber}`;
		const rawClock = clock?.trim() ?? "";
		const clockText = rawClock.includes("|") ? "" : rawClock;
		const suffix = clockText ? ` · ${clockText}` : "";

		if (mapA === 0 && mapB === 0) {
			return {
				primary: `${seriesA} – ${seriesB}`,
				secondary: `${mapInfo}${suffix}`,
			};
		}
		return {
			primary: `${mapA} – ${mapB}`,
			secondary: `Series ${seriesA}–${seriesB} · ${mapInfo}${suffix}`,
		};
	}

	// Multi-set tennis / racket scores (e.g. "6-3, 1-2", "6-4, 3-6, 5-4", "7-6(4), 3-2")
	if (raw.includes(",")) {
		const rawSegments = raw.split(",").map((s) => s.trim());
		if (rawSegments.some((s) => s.length === 0)) return null;
		if (rawSegments.length >= 2) {
			const parsedSets: Array<{
				readonly a: number;
				readonly b: number;
				readonly tb: string | null;
			}> = [];
			let allValid = true;
			for (const seg of rawSegments) {
				const m = /^(\d+)\s*[-–]\s*(\d+)(?:\((\d+)\))?$/.exec(seg);
				if (!m?.[1] || !m[2]) {
					allValid = false;
					break;
				}
				parsedSets.push({
					a: Number(m[1]),
					b: Number(m[2]),
					tb: m[3] ?? null,
				});
			}
			if (allValid && parsedSets.length >= 2) {
				const current = parsedSets[parsedSets.length - 1] as {
					a: number;
					b: number;
					tb: string | null;
				};
				const prior = parsedSets.slice(0, -1);
				const primary = current.tb
					? `${current.a} – ${current.b}(${current.tb})`
					: `${current.a} – ${current.b}`;
				const priorText = prior
					.map((s) => (s.tb ? `${s.a}–${s.b}(${s.tb})` : `${s.a}–${s.b}`))
					.join(", ");
				const setLabel =
					formatDisplayClock(period, clock, false) ??
					`Set ${parsedSets.length}`;
				return {
					primary,
					secondary: `${setLabel} · ${priorText}`,
				};
			}
		}
	}

	const simple = raw.match(/^(\d+)\s*[-–]\s*(\d+)(?:\((\d+)\))?$/);
	if (simple) {
		const tb = simple[3];
		return {
			primary: tb
				? `${Number(simple[1])} – ${Number(simple[2])}(${tb})`
				: `${Number(simple[1])} – ${Number(simple[2])}`,
			secondary: formatDisplayClock(period, clock, isEsports),
		};
	}

	return null;
}

/**
 * Strip redundant sport prefixes and split verbose tournament or crypto
 * date/time suffixes into a crisp subtitle while keeping concurrent windows
 * visually distinct.
 */
export function formatHumanMarketTitle(
	question: string,
	sportOrAsset?: string | null,
): HumanMarketTitle {
	let working = question.trim().replace(/\s+/g, " ");
	if (!working) return { title: question, subtitle: null };

	// Short crypto Up or Down: "Bitcoin Up or Down - December 26, 2:50AM-2:55AM ET"
	const cryptoMatch = working.match(
		/^(.+?\bUp or Down)\s*[-–]\s*(?:[A-Za-z]+\s+\d{1,2},?\s+)?(\d{1,2}:\d{2})\s*([AP]M)\s*[-–]\s*(\d{1,2}:\d{2})\s*([AP]M)(?:\s+([A-Z]{2,4}))?$/i,
	);
	if (cryptoMatch) {
		const baseTitle = (cryptoMatch[1] ?? "").trim();
		const start = cryptoMatch[2] ?? "";
		const startMer = (cryptoMatch[3] ?? "").toUpperCase();
		const end = cryptoMatch[4] ?? "";
		const endMer = (cryptoMatch[5] ?? "").toUpperCase();
		const tz = cryptoMatch[6] ? ` ${cryptoMatch[6].toUpperCase()}` : "";
		const windowLabel =
			startMer === endMer
				? `${start}–${end} ${endMer}${tz}`
				: `${start} ${startMer}–${end} ${endMer}${tz}`;
		return { title: baseTitle, subtitle: windowLabel };
	}

	working = working.replace(SPORT_PREFIX_RE, "");
	if (sportOrAsset) {
		const escaped = sportOrAsset.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		working = working.replace(new RegExp(`^${escaped}\\s*:\\s*`, "i"), "");
	}
	working = working.replace(/\s*\(BO\s*\d+\)\s*/gi, " ").trim();

	const dashParts = working.split(/\s+[-–]\s+/);
	if (dashParts.length >= 2) {
		const head = (dashParts[0] ?? "").trim();
		const tail = dashParts.slice(1).join(" · ").trim();
		if (head.length >= 6 && tail.length > 0) {
			return { title: head, subtitle: tail };
		}
	}

	return { title: working, subtitle: null };
}

export function computeShortCryptoStartMs(
	marketType: string,
	endDateIso: string | null,
): number | null {
	const durationMs = SHORT_CRYPTO_DURATION_MS[marketType];
	if (durationMs === undefined || !endDateIso) return null;
	const endMs = Date.parse(endDateIso);
	if (!Number.isFinite(endMs)) return null;
	return endMs - durationMs;
}

export function computeAvailableTimeframes(
	market: {
		readonly marketClass: string;
		readonly marketType: string;
		readonly startedAtIso: string | null;
		readonly endDateIso: string | null;
	},
	nowMs: number,
): readonly ("ALL" | "GAME" | "LIVE")[] {
	if (market.marketType === "updown_5m" || market.marketType === "updown_15m") {
		return ["LIVE"];
	}
	if (market.marketType === "updown_1h") {
		const startMs = computeShortCryptoStartMs(
			market.marketType,
			market.endDateIso,
		);
		if (startMs !== null && nowMs - startMs <= 65 * 60_000) {
			return ["LIVE"];
		}
		return ["ALL", "LIVE"];
	}
	if (market.marketClass === "sports_esports" && market.startedAtIso !== null) {
		const startedMs = Date.parse(market.startedAtIso);
		if (Number.isFinite(startedMs) && nowMs - startedMs < 65 * 60_000) {
			return ["ALL", "LIVE"];
		}
		return ["ALL", "GAME", "LIVE"];
	}
	return ["ALL", "LIVE"];
}

/**
 * Remove pre-open 50% placeholders and stale anchors separated by a wide gap
 * from the first real price move so the canvas never draws a misleading
 * diagonal startup line into live WebSocket ticks.
 */
export function trimStartupRampPoints<T extends RampPoint>(
	points: readonly T[],
	liveTicks: readonly T[],
	opts: {
		readonly contractStartMs: number | null;
		readonly isShortCrypto: boolean;
	},
): T[] {
	if (
		opts.isShortCrypto &&
		liveTicks.length >= 2 &&
		points.length > 0 &&
		liveTicks[0] !== undefined
	) {
		const firstLiveTs = liveTicks[0].tsMs;
		const preLive = points.filter((p) => p.tsMs < firstLiveTs);
		if (preLive.length > 0) {
			let lastHistTs = Number.NEGATIVE_INFINITY;
			for (const p of preLive) {
				if (p.tsMs > lastHistTs) lastHistTs = p.tsMs;
			}
			if (firstLiveTs - lastHistTs > 45_000) {
				return [...liveTicks];
			}
		}
	}

	const contractStartMs = opts.contractStartMs;
	let base: T[] =
		contractStartMs !== null
			? points.filter((p) => p.tsMs >= contractStartMs - 15_000)
			: [...points];

	if (base.length === 0 && liveTicks.length > 0) {
		base = [...liveTicks];
	}

	if (base.length === 2) {
		const first = base[0] as T;
		const second = base[1] as T;
		if (
			Math.abs(first.mid - 0.5) <= 0.015 &&
			Math.abs(second.mid - first.mid) > 0.008 &&
			second.tsMs - first.tsMs > 20_000
		) {
			return [second];
		}
	}

	if (base.length >= 3) {
		const firstMid = (base[0] as T).mid;
		const nearHalf = Math.abs(firstMid - 0.5) <= 0.015;
		const tolerance = nearHalf ? 0.008 : 1e-4;
		let firstMove = 0;
		while (
			firstMove < base.length - 1 &&
			Math.abs((base[firstMove] as T).mid - firstMid) <= tolerance
		) {
			firstMove += 1;
		}
		if (firstMove >= 1) {
			const movePt = base[firstMove] as T;
			const anchorPt = base[firstMove - 1] as T;
			// Drop stale pre-open anchor if separated by >20s from first active tick.
			if (movePt.tsMs - anchorPt.tsMs > 20_000) {
				return base.slice(firstMove);
			}
			if (firstMove >= 2) {
				return base.slice(firstMove - 1);
			}
		}
	}

	return base;
}

export function formatLiveClock(
	period: string | null,
	clock?: string | null,
): string | null {
	const rawP = period?.trim() ?? "";
	const rawC = clock?.trim() ?? "";
	const p = rawP.includes("|") ? "" : rawP;
	const c = rawC.includes("|") ? "" : rawC;
	if (p && c) return `${p} · ${c}`;
	if (p) return p;
	if (c) return c;
	return null;
}

export function formatClassBadge(market: PolyVolatilityMarket): string {
	return market.sportOrAsset.toUpperCase();
}

export function regimeBadgeStyle(
	regime: PolyVolatilityMarket["metrics"]["regime"],
): string {
	switch (regime) {
		case "chop":
			return "border-sky-500/40 bg-sky-500/15 text-sky-300";
		case "jump":
			return "border-amber-500/40 bg-amber-500/15 text-amber-300";
		case "balanced":
			return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
		case "quiet":
			return "border-slate-500/40 bg-slate-500/15 text-slate-300";
	}
}

export function shortOutcomeLabel(label: string, max = 10): string {
	const clean = label.trim();
	return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}
