// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/sports-feed-latency-benchmark.ts
 * Purpose: Hosted EU poly-sandbox benchmark measuring t_feed_arrival - t_poly_ask_reprice
 *   across live NBA/NHL/NFL public PBP JSON feeds, Gamma (plain vs &_cb), Kalshi public REST
 *   orderbook (sd=1s vs sd=0s), and live RN1 /v2/activity overlap reconciliation.
 * Scope: Read-only public endpoints; zero secrets, zero heavy local runs.
 *   Stays <= 45 KiB for inline upload and enforces result.json <= 11,000 B.
 * Links: work/items/spike.5026, knowledge/hosted-research-runner, knowledge/quant-proof-checklist
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI benchmark output
// biome-ignore-all lint/style/noProcessEnv: POLY_RESEARCH_RESULT_FILE contract

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";
const CLOB_WS = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const DATA_API = "https://data-api.polymarket.com";
const KALSHI_REST = "https://api.elections.kalshi.com/trade-api/v2";
const KALSHI_WS = "wss://api.elections.kalshi.com/trade-api/ws/v2";
const ESPN = "https://site.api.espn.com/apis/site/v2/sports";
const RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const MAX_RESULT_BYTES = 11_000;
const MAX_BOOK_HIST = 25_000;
const FETCH_MS = 8_000;
const NFL_PROBE_ID = "401873155";
const UA = {
	"user-agent":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	accept: "application/json,text/plain,*/*",
};
const NBA_HDR = {
	...UA,
	referer: "https://www.nba.com/",
	origin: "https://www.nba.com",
};

export type SportCode = "nba" | "nhl";
export type PlayKind =
	| "SC_3PT"
	| "TURNOVER"
	| "SC_2PT"
	| "FREE_THROW"
	| "GOAL"
	| "PENALTY"
	| "SHOT"
	| "SCORE_CHANGE"
	| "OTHER";
export interface ClassifiedPlay {
	playKey: string;
	kind: PlayKind;
	teamAbbrev: string | null;
	teamId: string | null;
	favoredTeamAbbrev: string | null;
	favoredSide: "away" | "home" | null;
	awayScore: number | null;
	homeScore: number | null;
	period: number | null;
	clock: string | null;
	wallclockMs: number | null;
	scoreDelta: number;
}
export interface CacheHeaderInfo {
	cacheControl: string | null;
	maxAgeSec: number | null;
	sMaxAgeSec: number | null;
	ageSec: number | null;
	etag: string | null;
	xCache: string | null;
	cfCacheStatus: string | null;
	dateMs: number | null;
}
export interface BookPoint {
	recvMs: number;
	tokenIdx: 0 | 1;
	bestBid: number | null;
	bestAsk: number | null;
	mid: number | null;
	lastTrade: number | null;
}
export interface PlayMatchInput {
	feedArrivalMs: number;
	prevPollMs: number;
	wallclockMs: number | null;
	favoredOutcomeIdx: 0 | 1;
}
export interface PlayRepriceMatch {
	matched1c: boolean;
	matched2c: boolean;
	matched3c: boolean;
	reprice1cMs: number | null;
	reprice2cMs: number | null;
	reprice3cMs: number | null;
	midReprice1cMs: number | null;
	oppBidDrop1cMs: number | null;
	peakMoveCents: number;
	dtRawMs: number | null;
	dtPollAdjMs: number | null;
	dtBestCaseMs: number | null;
	dtVsWallclockMs: number | null;
	feedBeatPoly1c: boolean | null;
}
export interface LatencyCdf {
	n: number;
	p10: number | null;
	p25: number | null;
	p50: number | null;
	p75: number | null;
	p90: number | null;
	p95: number | null;
	min: number | null;
	max: number | null;
	mean: number | null;
	pctFeedFirst: number | null;
	pctPolyFirst: number | null;
}
export interface Rn1ActivityFill {
	conditionId: string;
	tokenId: string;
	side: "BUY" | "SELL";
	price: number;
	size: number;
	usdcSize: number;
	timestampMs: number;
	txHash: string;
	eventSlug: string | null;
	outcome: string | null;
}
export interface ObservedPlayForRecon {
	gameKey: string;
	conditionId: string;
	kind: PlayKind;
	feedArrivalMs: number;
	wallclockMs: number | null;
	polyReprice1cMs: number | null;
}
export interface ScopedFeedVerdictInput {
	feedId: string;
	testedScope: string;
	httpStatuses: Readonly<Record<string, number>>;
	nMatched1c: number;
	dtRawCdf: LatencyCdf;
	dtBestCaseCdf: LatencyCdf;
	notTested: readonly string[];
}
export interface ScopedFeedVerdict {
	feedId: string;
	verdict: "BASELINE_REJECTED" | "PASS_CANDIDATE" | "UNPROVEN";
	reason: string;
	testedScope: string;
	notTested: readonly string[];
	p1bQuotePullDirection: "INSUFFICIENT" | "VIABLE_CANDIDATE" | "UNKNOWN";
	p5TakerSnipeDirection: "REJECT_THIS_MODE" | "VIABLE_CANDIDATE" | "UNKNOWN";
}
export interface BenchmarkConfig {
	durationS: number;
	maxGames: number;
	sports: SportCode[];
	pollMs: number;
	kalshiPollMs: number;
	probeNfl: boolean;
	reconcileRn1: boolean;
	includeCacheBust: boolean;
}

type TeamCtx = {
	awayAbbrev?: string | null;
	homeAbbrev?: string | null;
	awayTeamId?: string | null;
	homeTeamId?: string | null;
};
type Obj = Record<string, unknown>;
type Side = "away" | "home" | null;

const NBA_ALIAS: Obj = {
	BRK: "BKN",
	NJN: "BKN",
	CHO: "CHA",
	GS: "GSW",
	NO: "NOP",
	NY: "NYK",
	PHO: "PHX",
	SA: "SAS",
	UTAH: "UTA",
	WSH: "WAS",
};
const NHL_ALIAS: Obj = {
	CAL: "CGY",
	LA: "LAK",
	MON: "MTL",
	NJ: "NJD",
	NAS: "NSH",
	SJ: "SJS",
	TB: "TBL",
	UTAH: "UTA",
	LAS: "VGK",
	WAS: "WSH",
};
const POLY_NBA: Record<string, string[]> = {
	SAS: ["sas", "sa"],
	GSW: ["gsw", "gs"],
	NOP: ["nop", "no"],
	NYK: ["nyk", "ny"],
	UTA: ["uta", "utah"],
	WAS: ["was", "wsh"],
	PHX: ["phx", "pho"],
};
const POLY_NHL: Record<string, string[]> = {
	MTL: ["mon", "mtl"],
	TBL: ["tb", "tbl"],
	VGK: ["las", "vgk"],
	CGY: ["cal", "cgy"],
	SJS: ["sj", "sjs"],
	UTA: ["utah", "uta"],
	NJD: ["nj", "njd"],
	LAK: ["lak", "la"],
	NSH: ["nsh", "nas"],
	WSH: ["wsh", "was"],
};
const MONTHS = [
	"JAN",
	"FEB",
	"MAR",
	"APR",
	"MAY",
	"JUN",
	"JUL",
	"AUG",
	"SEP",
	"OCT",
	"NOV",
	"DEC",
];

const asObj = (v: unknown): Obj | null =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asStr = (v: unknown): string | null =>
	typeof v === "string" && v.trim() !== "" ? v.trim() : null;
const asNum = (v: unknown): number | null => {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
};
const parseMs = (v: unknown): number | null => {
	const s = asStr(v);
	if (!s) return null;
	const ms = Date.parse(s);
	return Number.isFinite(ms) && ms > 0 ? ms : null;
};
const oppSide = (s: Side): Side =>
	s === "away" ? "home" : s === "home" ? "away" : null;
const inc = (m: Record<string, number>, k: string) => {
	m[k] = (m[k] ?? 0) + 1;
};

export function canonicalTeamCode(
	sport: SportCode,
	raw: string | null | undefined,
): string | null {
	if (!raw) return null;
	const k = raw.trim().toUpperCase();
	const mapped = (sport === "nba" ? NBA_ALIAS : NHL_ALIAS)[k];
	if (typeof mapped === "string") return mapped;
	return k.length >= 2 && k.length <= 4 ? k : null;
}

function resolveSide(
	id: string | null,
	canon: string | null,
	away: string | null,
	home: string | null,
	ctx?: TeamCtx,
): Side {
	if (id && ctx?.awayTeamId && id === ctx.awayTeamId) return "away";
	if (id && ctx?.homeTeamId && id === ctx.homeTeamId) return "home";
	if (canon && away && canon === away) return "away";
	if (canon && home && canon === home) return "home";
	return null;
}

export function classifyNbaPlay(
	rawPlay: unknown,
	ctx?: TeamCtx,
): ClassifiedPlay {
	const p = asObj(rawPlay) ?? {};
	const awayC = canonicalTeamCode("nba", ctx?.awayAbbrev);
	const homeC = canonicalTeamCode("nba", ctx?.homeAbbrev);
	const teamO = asObj(p.team);
	const rawId =
		asStr(teamO?.id) ??
		(typeof p.teamId === "number" ? String(p.teamId) : asStr(p.teamId));
	const teamC = canonicalTeamCode(
		"nba",
		asStr(teamO?.abbreviation) ?? asStr(p.teamTricode) ?? asStr(p.teamAbbrev),
	);
	const side = resolveSide(rawId, teamC, awayC, homeC, ctx);
	const act = (asStr(p.actionType) ?? "").toLowerCase();
	const tTxt = (
		asStr(asObj(p.type)?.text) ??
		asStr(p.subType) ??
		""
	).toLowerCase();
	const txt = (asStr(p.text) ?? asStr(p.description) ?? "").toLowerCase();
	const scoring = p.scoringPlay === true;
	const sVal =
		asNum(p.scoreValue) ??
		(txt.includes("three point") || txt.includes("3pt") ? 3 : 0);
	const awayScore = asNum(p.awayScore ?? p.scoreAway);
	const homeScore = asNum(p.homeScore ?? p.scoreHome);
	const isTov =
		act === "turnover" ||
		tTxt.includes("turnover") ||
		txt.includes("turnover") ||
		txt.includes("bad pass") ||
		txt.includes("steal");
	const isFt =
		act === "freethrow" ||
		tTxt.includes("free throw") ||
		txt.includes("free throw");
	const is3 =
		act === "3pt" ||
		(scoring && sVal === 3) ||
		((scoring || act === "made") &&
			(tTxt.includes("three point") ||
				tTxt.includes("3-pt") ||
				tTxt.includes("3pt") ||
				txt.includes("three point") ||
				txt.includes("3pt")));
	const is2 = act === "2pt" || (scoring && sVal === 2);
	const kind: PlayKind = is3
		? "SC_3PT"
		: isTov && !scoring
			? "TURNOVER"
			: isFt
				? "FREE_THROW"
				: is2
					? "SC_2PT"
					: "OTHER";
	// RN1-A8: TURNOVER committed by team A favors gaining opponent team B.
	const favSide = kind === "TURNOVER" ? oppSide(side) : side;
	const favAbbrev =
		favSide === "away"
			? awayC
			: favSide === "home"
				? homeC
				: kind === "TURNOVER"
					? null
					: teamC;
	const pd = asNum(asObj(p.period)?.number ?? p.period);
	const clk = asStr(asObj(p.clock)?.displayValue ?? p.clock);
	const idPart =
		asStr(p.id) ??
		(typeof p.actionNumber === "number" ? String(p.actionNumber) : null) ??
		asStr(p.sequenceNumber) ??
		`${pd ?? ""}:${clk ?? ""}:${kind}:${awayScore ?? ""}-${homeScore ?? ""}:${txt.slice(0, 24)}`;
	return {
		playKey: `nba:${idPart}`,
		kind,
		teamAbbrev: teamC,
		teamId: rawId,
		favoredTeamAbbrev: favAbbrev,
		favoredSide: favSide,
		awayScore,
		homeScore,
		period: pd,
		clock: clk,
		wallclockMs: parseMs(p.wallclock ?? p.timeActual ?? p.edited),
		scoreDelta: scoring && sVal > 0 ? sVal : kind === "SC_3PT" ? 3 : 0,
	};
}

export function classifyNhlPlay(
	rawPlay: unknown,
	source: "nhl_official" | "espn",
	ctx?: TeamCtx,
): ClassifiedPlay {
	const p = asObj(rawPlay) ?? {};
	const awayC = canonicalTeamCode("nhl", ctx?.awayAbbrev);
	const homeC = canonicalTeamCode("nhl", ctx?.homeAbbrev);
	if (source === "nhl_official") {
		const det = asObj(p.details) ?? {};
		const tk = (asStr(p.typeDescKey) ?? "").toLowerCase();
		const oid =
			typeof det.eventOwnerTeamId === "number"
				? String(det.eventOwnerTeamId)
				: asStr(det.eventOwnerTeamId);
		const side = resolveSide(oid, null, awayC, homeC, ctx);
		const tc = side === "away" ? awayC : side === "home" ? homeC : null;
		const kind: PlayKind =
			tk === "goal"
				? "GOAL"
				: tk === "penalty"
					? "PENALTY"
					: tk === "shot-on-goal"
						? "SHOT"
						: "OTHER";
		const pd = asNum(asObj(p.periodDescriptor)?.number);
		return {
			playKey: `nhl:${typeof p.eventId === "number" ? p.eventId : (asStr(p.eventId) ?? `${pd ?? ""}:${asStr(p.timeInPeriod) ?? ""}:${tk}`)}`,
			kind,
			teamAbbrev: tc,
			teamId: oid,
			favoredTeamAbbrev: tc,
			favoredSide: side,
			awayScore: asNum(det.awayScore),
			homeScore: asNum(det.homeScore),
			period: pd,
			clock: asStr(p.timeRemaining ?? p.timeInPeriod),
			wallclockMs: parseMs(p.wallclock),
			scoreDelta: kind === "GOAL" ? 1 : 0,
		};
	}
	const to = asObj(p.team);
	const oid = asStr(to?.id);
	const tc = canonicalTeamCode("nhl", asStr(to?.abbreviation));
	const side = resolveSide(oid, tc, awayC, homeC, ctx);
	const tTxt = (asStr(asObj(p.type)?.text) ?? "").toLowerCase();
	const txt = (asStr(p.text) ?? "").toLowerCase();
	const kind: PlayKind =
		p.scoringPlay === true || tTxt.includes("goal")
			? "GOAL"
			: tTxt.includes("penalty") || txt.includes("penalty")
				? "PENALTY"
				: tTxt.includes("shot")
					? "SHOT"
					: "OTHER";
	const pd = asNum(asObj(p.period)?.number);
	const clk = asStr(asObj(p.clock)?.displayValue);
	return {
		playKey: `espn_nhl:${asStr(p.id) ?? `${pd ?? ""}:${clk ?? ""}:${kind}`}`,
		kind,
		teamAbbrev: tc,
		teamId: oid,
		favoredTeamAbbrev: tc,
		favoredSide: side,
		awayScore: asNum(p.awayScore),
		homeScore: asNum(p.homeScore),
		period: pd,
		clock: clk,
		wallclockMs: parseMs(p.wallclock),
		scoreDelta: kind === "GOAL" ? 1 : 0,
	};
}

export function parseCacheHeaders(
	headers: Headers | Readonly<Record<string, string | undefined>>,
): CacheHeaderInfo {
	const get = (k: string): string | null => {
		if (headers instanceof Headers) return headers.get(k);
		const t = k.toLowerCase();
		for (const [hk, hv] of Object.entries(headers))
			if (hk.toLowerCase() === t && typeof hv === "string") return hv;
		return null;
	};
	const cc = get("cache-control");
	const m1 = cc ? /max-age=(\d+)/i.exec(cc) : null;
	const m2 = cc ? /s-maxage=(\d+)/i.exec(cc) : null;
	const age = get("age");
	return {
		cacheControl: cc,
		maxAgeSec: m1?.[1] ? Number(m1[1]) : null,
		sMaxAgeSec: m2?.[1] ? Number(m2[1]) : null,
		ageSec: age && /^\d+$/.test(age.trim()) ? Number(age.trim()) : null,
		etag: get("etag"),
		xCache: get("x-cache"),
		cfCacheStatus: get("cf-cache-status"),
		dateMs: parseMs(get("date")),
	};
}

export function matchPolyAskReprice(
	history: readonly BookPoint[],
	event: PlayMatchInput,
): PlayRepriceMatch {
	const favIdx = event.favoredOutcomeIdx;
	const anchor = event.wallclockMs ?? event.feedArrivalMs;
	const winLo = Math.min(event.feedArrivalMs - 90_000, anchor - 15_000);
	const winHi = event.feedArrivalMs + 15_000;
	const gap = Math.max(0, event.feedArrivalMs - event.prevPollMs);
	let baseAsk: number | null = null;
	let baseMid: number | null = null;
	let baseOpp: number | null = null;
	const fav: BookPoint[] = [];
	const opp: BookPoint[] = [];
	for (const pt of history) {
		if (pt.recvMs < winLo) {
			if (pt.tokenIdx === favIdx) {
				if (pt.bestAsk !== null) baseAsk = pt.bestAsk;
				if (pt.mid !== null) baseMid = pt.mid;
			} else if (pt.bestBid !== null) baseOpp = pt.bestBid;
		} else if (pt.recvMs <= winHi) {
			if (pt.tokenIdx === favIdx) fav.push(pt);
			else opp.push(pt);
		}
	}
	baseAsk ??= fav.find((s) => s.bestAsk !== null)?.bestAsk ?? null;
	baseMid ??= fav.find((s) => s.mid !== null)?.mid ?? null;
	baseOpp ??= opp.find((s) => s.bestBid !== null)?.bestBid ?? null;
	let r1: number | null = null;
	let r2: number | null = null;
	let r3: number | null = null;
	let rm: number | null = null;
	let ro: number | null = null;
	let d1 = Number.POSITIVE_INFINITY;
	let d2 = Number.POSITIVE_INFINITY;
	let d3 = Number.POSITIVE_INFINITY;
	let peak = 0;
	let pAsk = baseAsk;
	let pMid = baseMid;
	let pOpp = baseOpp;
	// Use nearest move to wallclockMs when available; otherwise require earliest directional move (never nearest ambient 1c tick to feedArrivalMs).
	const hasW = event.wallclockMs !== null;
	for (const pt of fav) {
		if (pt.bestAsk !== null && baseAsk !== null) {
			const mv = (pt.bestAsk - baseAsk) * 100;
			const eff = Math.max(mv, pAsk !== null ? (pt.bestAsk - pAsk) * 100 : 0);
			if (mv > peak) peak = mv;
			const d = Math.abs(pt.recvMs - anchor);
			if (eff >= 0.99 && (hasW ? d < d1 : r1 === null)) {
				r1 = pt.recvMs;
				d1 = d;
			}
			if (eff >= 1.99 && (hasW ? d < d2 : r2 === null)) {
				r2 = pt.recvMs;
				d2 = d;
			}
			if (eff >= 2.99 && (hasW ? d < d3 : r3 === null)) {
				r3 = pt.recvMs;
				d3 = d;
			}
			pAsk = pt.bestAsk;
		}
		if (pt.mid !== null && baseMid !== null && rm === null) {
			const eff = Math.max(
				(pt.mid - baseMid) * 100,
				pMid !== null ? (pt.mid - pMid) * 100 : 0,
			);
			if (eff >= 0.99) rm = pt.recvMs;
			pMid = pt.mid;
		}
	}
	for (const pt of opp) {
		if (pt.bestBid !== null && baseOpp !== null && ro === null) {
			const eff = Math.max(
				(baseOpp - pt.bestBid) * 100,
				pOpp !== null ? (pOpp - pt.bestBid) * 100 : 0,
			);
			if (eff >= 0.99) ro = pt.recvMs;
			pOpp = pt.bestBid;
		}
	}
	const ref = r1 ?? rm;
	const raw = ref !== null ? Math.round(event.feedArrivalMs - ref) : null;
	return {
		matched1c: r1 !== null,
		matched2c: r2 !== null,
		matched3c: r3 !== null,
		reprice1cMs: r1,
		reprice2cMs: r2,
		reprice3cMs: r3,
		midReprice1cMs: rm,
		oppBidDrop1cMs: ro,
		peakMoveCents: Math.round(peak * 100) / 100,
		dtRawMs: raw,
		dtPollAdjMs:
			ref !== null ? Math.round(event.feedArrivalMs - gap / 2 - ref) : null,
		dtBestCaseMs: ref !== null ? Math.round(event.prevPollMs - ref) : null,
		dtVsWallclockMs:
			event.wallclockMs !== null
				? Math.round(event.feedArrivalMs - event.wallclockMs)
				: null,
		feedBeatPoly1c: raw !== null ? raw < 0 : null,
	};
}

const qSort = (s: readonly number[], q: number) => {
	const pos = (s.length - 1) * q;
	const lo = Math.floor(pos);
	const a = s[lo] ?? 0;
	return Math.round(a + ((s[Math.ceil(pos)] ?? a) - a) * (pos - lo));
};

export function computeLatencyCdf(samples: readonly number[]): LatencyCdf {
	const s = samples.filter(Number.isFinite).sort((a, b) => a - b);
	const n = s.length;
	if (!n)
		return {
			n: 0,
			p10: null,
			p25: null,
			p50: null,
			p75: null,
			p90: null,
			p95: null,
			min: null,
			max: null,
			mean: null,
			pctFeedFirst: null,
			pctPolyFirst: null,
		};
	const ff = s.filter((v) => v < 0).length;
	const pf = s.filter((v) => v > 0).length;
	return {
		n,
		p10: qSort(s, 0.1),
		p25: qSort(s, 0.25),
		p50: qSort(s, 0.5),
		p75: qSort(s, 0.75),
		p90: qSort(s, 0.9),
		p95: qSort(s, 0.95),
		min: Math.round(s[0] ?? 0),
		max: Math.round(s[n - 1] ?? 0),
		mean: Math.round(s.reduce((a, b) => a + b, 0) / n),
		pctFeedFirst: Math.round((ff / n) * 1000) / 10,
		pctPolyFirst: Math.round((pf / n) * 1000) / 10,
	};
}

export function reconcileRn1Fills(
	fills: readonly Rn1ActivityFill[],
	bookByTok: ReadonlyMap<string, readonly BookPoint[]>,
	playsByCid: ReadonlyMap<string, readonly ObservedPlayForRecon[]>,
) {
	let overlapFills = 0;
	let proxyTakerCount = 0;
	let proxyMakerCount = 0;
	let unknownBookCount = 0;
	let nearPlayCount = 0;
	const dtRP: number[] = [];
	const dtRW: number[] = [];
	const dtFR: number[] = [];
	const pBb: number[] = [];
	const pBa: number[] = [];
	const samples: Obj[] = [];
	for (const f of fills) {
		const plays = playsByCid.get(f.conditionId.toLowerCase());
		const hist = bookByTok.get(f.tokenId);
		if (!plays && !hist) continue;
		overlapFills += 1;
		let role: "TAKER" | "MAKER" | "UNKNOWN" = "UNKNOWN";
		const snap = hist
			? [...hist].reverse().find((pt) => pt.recvMs <= f.timestampMs + 500)
			: undefined;
		if (snap && snap.bestBid !== null && snap.bestAsk !== null) {
			pBb.push((f.price - snap.bestBid) * 100);
			pBa.push((f.price - snap.bestAsk) * 100);
			if (
				(f.side === "BUY" && f.price >= snap.bestAsk - 0.005) ||
				(f.side === "SELL" && f.price <= snap.bestBid + 0.005)
			)
				role = "TAKER";
			else if (
				(f.side === "BUY" && f.price <= snap.bestBid + 0.005) ||
				(f.side === "SELL" && f.price >= snap.bestAsk - 0.005)
			)
				role = "MAKER";
		}
		if (role === "TAKER") proxyTakerCount += 1;
		else if (role === "MAKER") proxyMakerCount += 1;
		else unknownBookCount += 1;
		let near: ObservedPlayForRecon | null = null;
		let bestAbs = Number.POSITIVE_INFINITY;
		for (const pl of plays ?? []) {
			const dt =
				f.timestampMs -
				(pl.wallclockMs ?? pl.polyReprice1cMs ?? pl.feedArrivalMs);
			if (dt >= -5_000 && dt <= 15_000 && Math.abs(dt) < bestAbs) {
				bestAbs = Math.abs(dt);
				near = pl;
			}
		}
		let dtRn1PolyMs: number | null = null;
		if (near) {
			nearPlayCount += 1;
			if (near.polyReprice1cMs !== null) {
				dtRn1PolyMs = Math.round(f.timestampMs - near.polyReprice1cMs);
				dtRP.push(dtRn1PolyMs);
			}
			if (near.wallclockMs !== null)
				dtRW.push(Math.round(f.timestampMs - near.wallclockMs));
			dtFR.push(Math.round(near.feedArrivalMs - f.timestampMs));
		}
		if (samples.length < 8)
			samples.push({
				slug: f.eventSlug,
				kind: near?.kind ?? null,
				role,
				px: Math.round(f.price * 1000) / 1000,
				size: Math.round(f.size * 10) / 10,
				dtRn1PolyMs,
			});
	}
	return {
		totalFillsSeen: fills.length,
		overlapFills,
		proxyTakerCount,
		proxyMakerCount,
		unknownBookCount,
		nearPlayCount,
		dtRn1MinusPolyReprice: computeLatencyCdf(dtRP),
		dtRn1MinusWallclock: computeLatencyCdf(dtRW),
		dtFeedMinusRn1: computeLatencyCdf(dtFR),
		pxMinusBbCents: computeLatencyCdf(pBb),
		pxMinusBaCents: computeLatencyCdf(pBa),
		samples,
	};
}

export function buildScopedVerdict(
	i: ScopedFeedVerdictInput,
): ScopedFeedVerdict {
	if (i.nMatched1c === 0 && Object.hasOwn(i.httpStatuses, "403")) {
		return {
			feedId: i.feedId,
			verdict: "UNPROVEN",
			reason: "http_403_access_denied_no_bypass_attempted",
			testedScope: i.testedScope,
			notTested: i.notTested,
			p1bQuotePullDirection: "UNKNOWN",
			p5TakerSnipeDirection: "UNKNOWN",
		};
	}
	if (i.nMatched1c < 10) {
		return {
			feedId: i.feedId,
			verdict: "UNPROVEN",
			reason: `insufficient_matched_plays_n=${i.nMatched1c}_lt_10`,
			testedScope: i.testedScope,
			notTested: i.notTested,
			p1bQuotePullDirection: "UNKNOWN",
			p5TakerSnipeDirection: "UNKNOWN",
		};
	}
	const pf = i.dtRawCdf.pctPolyFirst ?? 0;
	const ff = i.dtRawCdf.pctFeedFirst ?? 0;
	const bp = i.dtBestCaseCdf.p50 ?? 0;
	const rp = i.dtRawCdf.p50 ?? 0;
	if (pf >= 80 && bp > 0)
		return {
			feedId: i.feedId,
			verdict: "BASELINE_REJECTED",
			reason: `poly_first=${pf}%_bestCase_p50=+${bp}ms_for_tested_polling_mode`,
			testedScope: i.testedScope,
			notTested: i.notTested,
			p1bQuotePullDirection: "INSUFFICIENT",
			p5TakerSnipeDirection: "REJECT_THIS_MODE",
		};
	if (ff >= 50 && rp < 0)
		return {
			feedId: i.feedId,
			verdict: "PASS_CANDIDATE",
			reason: `feed_first=${ff}%_raw_p50=${rp}ms`,
			testedScope: i.testedScope,
			notTested: i.notTested,
			p1bQuotePullDirection: "VIABLE_CANDIDATE",
			p5TakerSnipeDirection: "VIABLE_CANDIDATE",
		};
	return {
		feedId: i.feedId,
		verdict: "UNPROVEN",
		reason: `mixed_or_poll_bound_polyFirst=${pf}%_rawP50=${rp}ms_bestCaseP50=${bp}ms`,
		testedScope: i.testedScope,
		notTested: i.notTested,
		p1bQuotePullDirection: "UNKNOWN",
		p5TakerSnipeDirection: "UNKNOWN",
	};
}

const compactCdf = (c: LatencyCdf) =>
	c.n === 0
		? null
		: [
				c.n,
				c.p10,
				c.p25,
				c.p50,
				c.p75,
				c.p90,
				c.p95,
				c.min,
				c.max,
				c.pctFeedFirst,
				c.pctPolyFirst,
			];

export function compactResultToBudget(
	payload: Obj,
	maxBytes = MAX_RESULT_BYTES,
) {
	let cur: Obj = { ...payload };
	const size = (s: string) => Buffer.byteLength(s, "utf8");
	let json = JSON.stringify(cur);
	if (size(json) <= maxBytes)
		return { json, bytes: size(json), truncated: false };
	const rn1 = asObj(cur.rn1);
	if (rn1 && Array.isArray(rn1.samples))
		cur = { ...cur, rn1: { ...rn1, samples: rn1.samples.slice(0, 3) } };
	if (Array.isArray(cur.games))
		cur = {
			...cur,
			games: (cur.games as unknown[]).map((g) => {
				const r = asObj(g);
				return r
					? {
							s: r.s ?? r.slug,
							sd: r.sd,
							k: Boolean(r.k ?? r.kalshiTicker),
							w: r.w ?? r.wsPts,
						}
					: g;
			}),
		};
	if (Array.isArray(cur.verdicts))
		cur = {
			...cur,
			verdicts: (cur.verdicts as unknown[]).map((v) => {
				const r = asObj(v);
				return r
					? {
							id: r.feedId ?? r.id,
							v: r.verdict ?? r.v,
							p1b: r.p1bQuotePullDirection ?? r.p1b,
							p5: r.p5TakerSnipeDirection ?? r.p5,
						}
					: v;
			}),
		};
	const feeds = asObj(cur.feeds);
	if (feeds) {
		const compact: Obj = {};
		for (const [k, v] of Object.entries(feeds)) {
			const r = asObj(v);
			if (
				r &&
				((asNum(r.p ?? r.polls) ?? 0) > 0 ||
					(asNum(r.ev ?? r.nEvents) ?? 0) > 0)
			)
				compact[k] = r;
		}
		cur = { ...cur, feeds: compact };
	}
	cur.truncatedForSizeCap = true;
	json = JSON.stringify(cur);
	if (size(json) > maxBytes) {
		delete cur.nfl;
		json = JSON.stringify(cur);
	}
	while (
		size(json) > maxBytes &&
		Array.isArray(cur.games) &&
		cur.games.length
	) {
		cur = { ...cur, games: cur.games.slice(0, -1) };
		json = JSON.stringify(cur);
	}
	return { json, bytes: size(json), truncated: true };
}

export function parseBenchmarkArgs(argv: readonly string[]): BenchmarkConfig {
	let durationS = 600;
	let maxGames = 16;
	let sports: SportCode[] = ["nba", "nhl"];
	let pollMs = 2_500;
	let kalshiPollMs = 2_500;
	let probeNfl = true;
	let reconcileRn1 = true;
	let includeCacheBust = true;
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i] ?? "";
		const nxt = () => argv[++i] ?? "";
		if (a === "--duration-s") durationS = Number(nxt());
		else if (a === "--max-games") maxGames = Number(nxt());
		else if (a === "--sports")
			sports = nxt()
				.split(",")
				.map((x) => x.trim().toLowerCase())
				.filter((x): x is SportCode => x === "nba" || x === "nhl");
		else if (a === "--poll-ms") pollMs = Number(nxt());
		else if (a === "--kalshi-poll-ms") kalshiPollMs = Number(nxt());
		else if (a === "--no-nfl") probeNfl = false;
		else if (a === "--no-rn1") reconcileRn1 = false;
		else if (a === "--no-cb") includeCacheBust = false;
	}
	return {
		durationS: Math.min(720, Math.max(60, Math.round(durationS) || 600)),
		maxGames: Math.min(20, Math.max(1, Math.round(maxGames) || 16)),
		sports: sports.length ? sports : ["nba", "nhl"],
		pollMs: Math.min(10_000, Math.max(1_500, Math.round(pollMs) || 2_500)),
		kalshiPollMs: Math.min(
			10_000,
			Math.max(1_500, Math.round(kalshiPollMs) || 2_500),
		),
		probeNfl,
		reconcileRn1,
		includeCacheBust,
	};
}

interface Game {
	key: string;
	sport: SportCode;
	slug: string;
	cid: string;
	toks: [string, string];
	awayC: string;
	homeC: string;
	startMs: number;
	live: boolean;
	espnId: string;
	espnA: string | null;
	espnH: string | null;
	nhlId: string | null;
	nhlA: string | null;
	nhlH: string | null;
	nbaId: string | null;
	kalshiA: string | null;
	sd: number | null;
	fdR: number | null;
	st: [
		{ b: number | null; a: number | null; l: number | null },
		{ b: number | null; a: number | null; l: number | null },
	];
	hist: BookPoint[];
	tHist: [BookPoint[], BookPoint[]];
	recon: ObservedPlayForRecon[];
}
interface FStat {
	polls: number;
	ok: number;
	st: Record<string, number>;
	rtts: number[];
	ages: number[];
	mAges: Set<number>;
	cf: Record<string, number>;
	xc: Record<string, number>;
	gaps: number[];
	nEv: number;
	nTgt: number;
	nRef: number;
	m1: number;
	m2: number;
	m3: number;
	dtRaw: number[];
	dtAdj: number[];
	dtBest: number[];
	dtWall: number[];
	dtByK: Record<string, number[]>;
	bkB: Record<string, number[]>;
	nByK: Record<string, number>;
	lastP: Map<string, number>;
	seeded: Set<string>;
	seen: Map<string, Set<string>>;
	lastSc: Map<string, string>;
	n403: number;
	last403: number;
	stop: boolean;
}
const mkStat = (): FStat => ({
	polls: 0,
	ok: 0,
	st: {},
	rtts: [],
	ages: [],
	mAges: new Set(),
	cf: {},
	xc: {},
	gaps: [],
	nEv: 0,
	nTgt: 0,
	nRef: 0,
	m1: 0,
	m2: 0,
	m3: 0,
	dtRaw: [],
	dtAdj: [],
	dtBest: [],
	dtWall: [],
	dtByK: {},
	bkB: {},
	nByK: {},
	lastP: new Map(),
	seeded: new Set(),
	seen: new Map(),
	lastSc: new Map(),
	n403: 0,
	last403: 0,
	stop: false,
});

async function getRaw(url: string, hdr: Record<string, string> = UA) {
	const t0 = Date.now();
	try {
		const res = await fetch(url, {
			headers: hdr,
			redirect: "follow",
			signal: AbortSignal.timeout(FETCH_MS),
		});
		const recvMs = Date.now();
		const h = parseCacheHeaders(res.headers);
		if (res.status !== 200)
			return {
				ok: false,
				status: res.status,
				rtt: recvMs - t0,
				recvMs,
				h,
				json: null,
			};
		const txt = await res.text();
		return {
			ok: true,
			status: res.status,
			rtt: recvMs - t0,
			recvMs,
			h,
			json: txt ? (JSON.parse(txt) as unknown) : null,
		};
	} catch {
		const recvMs = Date.now();
		return {
			ok: false,
			status: 0,
			rtt: recvMs - t0,
			recvMs,
			h: parseCacheHeaders({}),
			json: null,
		};
	}
}

function recMeta(fs: FStat, r: Awaited<ReturnType<typeof getRaw>>) {
	fs.polls += 1;
	inc(fs.st, String(r.status));
	fs.rtts.push(r.rtt);
	if (r.h.ageSec !== null) fs.ages.push(r.h.ageSec);
	if (r.h.maxAgeSec !== null) fs.mAges.add(r.h.maxAgeSec);
	if (r.h.cfCacheStatus) inc(fs.cf, r.h.cfCacheStatus);
	if (r.h.xCache) inc(fs.xc, r.h.xCache.split(" ")[0] ?? r.h.xCache);
	if (r.ok) {
		fs.ok += 1;
		fs.n403 = 0;
	} else if (r.status === 403 || r.status === 401) {
		fs.n403 += 1;
		fs.last403 = r.recvMs;
		if (fs.n403 >= 3) fs.stop = true;
	}
}

const parseArr = (v: unknown): string[] => {
	if (Array.isArray(v)) return v.map(String);
	if (typeof v === "string") {
		try {
			const p: unknown = JSON.parse(v);
			return Array.isArray(p) ? p.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
};
const kTag = (ms: number) => {
	const d = new Date(ms - 5 * 3_600_000);
	return `${String(d.getUTCFullYear()).slice(-2)}${MONTHS[d.getUTCMonth()] ?? "DEC"}${String(d.getUTCDate()).padStart(2, "0")}`;
};
const kBbo = (body: unknown) => {
	const ob = asObj(asObj(body)?.orderbook_fp) ?? asObj(asObj(body)?.orderbook);
	const best = (raw: unknown): number | null => {
		let m = -1;
		for (const lv of Array.isArray(raw) ? raw : []) {
			if (!Array.isArray(lv) || lv.length < 2) continue;
			const px = asNum(lv[0]);
			const sz = asNum(lv[1]);
			if (px === null || sz === null || sz <= 0) continue;
			const p = px > 1 ? px / 100 : px;
			if (p > 0 && p < 1 && p > m) m = p;
		}
		return m > 0 ? m : null;
	};
	const y = best(ob?.yes_dollars ?? ob?.yes_dollars_fp ?? ob?.yes);
	const n = best(ob?.no_dollars ?? ob?.no_dollars_fp ?? ob?.no);
	const b = y;
	const a = n !== null ? Math.round((1 - n) * 10_000) / 10_000 : null;
	return { b, a, mid: b !== null && a !== null ? (b + a) / 2 : (b ?? a) };
};

function parseEspnSb(sport: SportCode, body: unknown) {
	const root = asObj(body);
	const day = asStr(asObj(root?.day)?.date);
	const out: Array<{
		id: string;
		a: string;
		h: string;
		aid: string | null;
		hid: string | null;
		as: number | null;
		hs: number | null;
		st: string;
		ms: number;
		ds: string;
	}> = [];
	for (const ev of Array.isArray(root?.events) ? root.events : []) {
		const e = asObj(ev);
		const id = asStr(e?.id);
		const ms = parseMs(e?.date);
		const comp = Array.isArray(e?.competitions)
			? asObj(e.competitions[0])
			: null;
		const cs = (Array.isArray(comp?.competitors) ? comp.competitors : []).map(
			asObj,
		);
		const ao = cs.find((c) => c?.homeAway === "away");
		const ho = cs.find((c) => c?.homeAway === "home");
		const a = canonicalTeamCode(sport, asStr(asObj(ao?.team)?.abbreviation));
		const h = canonicalTeamCode(sport, asStr(asObj(ho?.team)?.abbreviation));
		if (!id || !ms || !a || !h) continue;
		out.push({
			id,
			a,
			h,
			aid: asStr(asObj(ao?.team)?.id),
			hid: asStr(asObj(ho?.team)?.id),
			as: asNum(ao?.score),
			hs: asNum(ho?.score),
			st: asStr(asObj(asObj(e?.status)?.type)?.name) ?? "",
			ms,
			ds: day ?? new Date(ms - 5 * 3_600_000).toISOString().slice(0, 10),
		});
	}
	return out;
}

async function discover(cfg: BenchmarkConfig): Promise<Game[]> {
	const now = Date.now();
	const kMaps: Record<SportCode, string[]> = { nba: [], nhl: [] };
	for (const sp of cfg.sports) {
		const r = await getRaw(
			`${KALSHI_REST}/events?series_ticker=${sp === "nba" ? "KXNBAGAME" : "KXNHLGAME"}&status=open&with_nested_markets=true&limit=30`,
		);
		for (const ev of asArr(asObj(r.json)?.events))
			for (const mk of asArr(asObj(ev)?.markets)) {
				const tk = asStr(asObj(mk)?.ticker);
				if (tk) kMaps[sp].push(tk);
			}
	}
	const nhlMap = new Map<
		string,
		{ id: string; aid: string | null; hid: string | null }
	>();
	if (cfg.sports.includes("nhl")) {
		const r = await getRaw("https://api-web.nhle.com/v1/score/now");
		for (const gv of asArr(asObj(r.json)?.games)) {
			const g = asObj(gv);
			const id = typeof g?.id === "number" ? String(g.id) : asStr(g?.id);
			const ao = asObj(g?.awayTeam);
			const ho = asObj(g?.homeTeam);
			const a = canonicalTeamCode("nhl", asStr(ao?.abbrev));
			const h = canonicalTeamCode("nhl", asStr(ho?.abbrev));
			if (id && a && h)
				nhlMap.set(`${a}_${h}`, {
					id,
					aid: typeof ao?.id === "number" ? String(ao.id) : null,
					hid: typeof ho?.id === "number" ? String(ho.id) : null,
				});
		}
	}
	const cands: Array<
		ReturnType<typeof parseEspnSb>[number] & { sp: SportCode; live: boolean }
	> = [];
	for (const sp of cfg.sports) {
		const r = await getRaw(
			`${ESPN}/${sp === "nba" ? "basketball/nba" : "hockey/nhl"}/scoreboard`,
		);
		for (const g of parseEspnSb(sp, r.json)) {
			if (g.st.includes("FINAL")) continue;
			const live =
				g.st.includes("IN_PROGRESS") ||
				g.st.includes("HALFTIME") ||
				g.st.includes("END_PERIOD");
			const m = (g.ms - now) / 60_000;
			if (!live && (m < -180 || m > 25)) continue;
			cands.push({ ...g, sp, live });
		}
	}
	cands.sort((x, y) => Number(y.live) - Number(x.live) || x.ms - y.ms);
	const games: Game[] = [];
	for (const c of cands) {
		if (games.length >= cfg.maxGames) break;
		const pm = c.sp === "nba" ? POLY_NBA : POLY_NHL;
		let evObj: Obj | null = null;
		for (const ac of pm[c.a] ?? [c.a.toLowerCase()]) {
			for (const hc of pm[c.h] ?? [c.h.toLowerCase()]) {
				const r = await getRaw(
					`${GAMMA}/events?slug=${encodeURIComponent(`${c.sp}-${ac}-${hc}-${c.ds}`)}`,
				);
				if (r.ok && Array.isArray(r.json) && r.json[0]) {
					evObj = asObj(r.json[0]);
					break;
				}
			}
			if (evObj) break;
		}
		const slug = asStr(evObj?.slug);
		const ml = (Array.isArray(evObj?.markets) ? evObj.markets : [])
			.map(asObj)
			.find(
				(m) =>
					m?.sportsMarketType === "moneyline" &&
					m.closed !== true &&
					m.enableOrderBook !== false,
			);
		const cid = asStr(ml?.conditionId);
		const toks = parseArr(ml?.clobTokenIds);
		if (!slug || !cid || !toks[0] || !toks[1]) continue;
		const cm = await getRaw(`${CLOB}/clob-markets/${encodeURIComponent(cid)}`);
		const ser = c.sp === "nba" ? "KXNBAGAME" : "KXNHLGAME";
		const tag = kTag(c.ms);
		const kalshiA =
			kMaps[c.sp].find((tk) => {
				if (!tk.startsWith(`${ser}-${tag}`)) return false;
				const ps = tk.split("-");
				const mid = ps[1] ?? "";
				const suf = canonicalTeamCode(c.sp, ps[ps.length - 1]);
				return (
					suf === c.a &&
					(mid.includes(c.a) || (c.a === "SAS" && mid.includes("SA"))) &&
					(mid.includes(c.h) || (c.h === "SAS" && mid.includes("SA")))
				);
			}) ?? null;
		const nm = c.sp === "nhl" ? nhlMap.get(`${c.a}_${c.h}`) : undefined;
		games.push({
			key: `${c.sp}:${c.a}_${c.h}`,
			sport: c.sp,
			slug,
			cid,
			toks: [toks[0], toks[1]],
			awayC: c.a,
			homeC: c.h,
			startMs: c.ms,
			live: c.live,
			espnId: c.id,
			espnA: c.aid,
			espnH: c.hid,
			nhlId: nm?.id ?? null,
			nhlA: nm?.aid ?? null,
			nhlH: nm?.hid ?? null,
			nbaId: null,
			kalshiA,
			sd: asNum(asObj(cm.json)?.sd),
			fdR: asNum(asObj(asObj(cm.json)?.fd)?.r),
			st: [
				{ b: null, a: null, l: null },
				{ b: null, a: null, l: null },
			],
			hist: [],
			tHist: [[], []],
			recon: [],
		});
	}
	return games;
}

function pushBk(
	g: Game,
	idx: 0 | 1,
	recvMs: number,
	b: number | null,
	a: number | null,
	l: number | null,
) {
	const s = g.st[idx];
	if (b !== null) s.b = b;
	if (a !== null) s.a = a;
	if (l !== null) s.l = l;
	const mid =
		s.b !== null && s.a !== null && s.b <= s.a
			? Math.round(((s.b + s.a) / 2) * 10_000) / 10_000
			: null;
	const pt: BookPoint = {
		recvMs,
		tokenIdx: idx,
		bestBid: s.b,
		bestAsk: s.a,
		mid,
		lastTrade: s.l,
	};
	g.hist.push(pt);
	if (g.hist.length > MAX_BOOK_HIST) g.hist.shift();
	const th = g.tHist[idx];
	const prev = th[th.length - 1];
	// Downsample per-token reconciliation history to 1 update/sec (or on BBO change) so 15m games never evict.
	if (
		!prev ||
		recvMs - prev.recvMs >= 1_000 ||
		prev.bestBid !== pt.bestBid ||
		prev.bestAsk !== pt.bestAsk
	) {
		th.push(pt);
		if (th.length > MAX_BOOK_HIST / 2) th.shift();
	}
}

function recPlay(
	fs: FStat,
	g: Game,
	pl: ClassifiedPlay,
	arrMs: number,
	prevMs: number,
) {
	fs.nEv += 1;
	if (
		pl.kind !== "SC_3PT" &&
		pl.kind !== "TURNOVER" &&
		pl.kind !== "GOAL" &&
		pl.kind !== "SC_2PT" &&
		pl.kind !== "SCORE_CHANGE"
	)
		return;
	fs.nTgt += 1;
	if (pl.favoredSide === null) return;
	const m = matchPolyAskReprice(g.hist, {
		feedArrivalMs: arrMs,
		prevPollMs: prevMs,
		wallclockMs: pl.wallclockMs,
		favoredOutcomeIdx: pl.favoredSide === "away" ? 0 : 1,
	});
	if (m.dtVsWallclockMs !== null) fs.dtWall.push(m.dtVsWallclockMs);
	inc(fs.nByK, pl.kind);
	if (m.matched1c) {
		fs.m1 += 1;
		if (m.dtRawMs !== null) {
			fs.dtRaw.push(m.dtRawMs);
			const arr = fs.dtByK[pl.kind] ?? [];
			arr.push(m.dtRawMs);
			fs.dtByK[pl.kind] = arr;
		}
		if (m.dtPollAdjMs !== null) fs.dtAdj.push(m.dtPollAdjMs);
		if (m.dtBestCaseMs !== null) {
			fs.dtBest.push(m.dtBestCaseMs);
			const arr = fs.bkB[pl.kind] ?? [];
			arr.push(m.dtBestCaseMs);
			fs.bkB[pl.kind] = arr;
		}
	}
	if (m.matched2c) fs.m2 += 1;
	if (m.matched3c) fs.m3 += 1;
	g.recon.push({
		gameKey: g.key,
		conditionId: g.cid.toLowerCase(),
		kind: pl.kind,
		feedArrivalMs: arrMs,
		wallclockMs: pl.wallclockMs,
		polyReprice1cMs: m.reprice1cMs,
	});
	if (g.recon.length > 500) g.recon.shift();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const gapOf = (fs: FStat, k: string, ms: number) => {
	const prev = fs.lastP.get(k) ?? ms;
	if (fs.lastP.has(k)) fs.gaps.push(ms - prev);
	fs.lastP.set(k, ms);
	return prev;
};

async function probeKalshiWs() {
	return new Promise<Obj>((resolve) => {
		let done = false;
		const fin = (o: Obj) => {
			if (!done) {
				done = true;
				resolve(o);
			}
		};
		const t = setTimeout(() => fin({ ok: false, r: "timeout_4s" }), 4_000);
		try {
			const ws = new WebSocket(KALSHI_WS);
			ws.addEventListener("open", () => {
				clearTimeout(t);
				try {
					ws.close();
				} catch {}
				fin({ ok: true, r: "opened" });
			});
			ws.addEventListener("close", (ev) => {
				clearTimeout(t);
				fin({ ok: false, r: "closed", code: ev.code });
			});
			ws.addEventListener("error", () => {
				clearTimeout(t);
				fin({ ok: false, r: "error_auth_required" });
			});
		} catch {
			clearTimeout(t);
			fin({ ok: false, r: "ctor_err" });
		}
	});
}

async function main(): Promise<void> {
	const cfg = parseBenchmarkArgs(process.argv.slice(2));
	const t0 = Date.now();
	const endMs = t0 + cfg.durationS * 1_000;
	const games = await discover(cfg);
	const byTok = new Map<string, { g: Game; i: 0 | 1 }>();
	for (const g of games) {
		byTok.set(g.toks[0], { g, i: 0 });
		byTok.set(g.toks[1], { g, i: 1 });
	}
	const toks = [...byTok.keys()];
	let wsFrames = 0;
	let wsEv = 0;
	let wsGaps = 0;
	let wsOpen = false;
	let done = false;
	let wsRef: WebSocket | null = null;
	let pingT: ReturnType<typeof setInterval> | null = null;

	const connect = () => {
		if (done || !toks.length) return;
		const ws = new WebSocket(CLOB_WS);
		wsRef = ws;
		let closed = false;
		const lost = () => {
			if (closed || done) return;
			closed = true;
			wsOpen = false;
			wsGaps += 1;
			if (pingT) clearInterval(pingT);
			setTimeout(connect, 1_000);
		};
		ws.addEventListener("open", () => {
			if (done || closed) return;
			wsOpen = true;
			ws.send(JSON.stringify({ assets_ids: toks, type: "market" }));
			if (pingT) clearInterval(pingT);
			pingT = setInterval(() => {
				try {
					ws.send("PING");
				} catch {
					lost();
				}
			}, 10_000);
		});
		ws.addEventListener("message", (ev) => {
			if (done || closed) return;
			const ms = Date.now();
			const txt = typeof ev.data === "string" ? ev.data : "";
			if (!txt || txt === "PONG" || txt === "pong") return;
			try {
				const raw: unknown = JSON.parse(txt);
				wsFrames += 1;
				for (const it of Array.isArray(raw) ? raw : [raw]) {
					const f = asObj(it);
					const et = asStr(f?.event_type);
					if (!f || !et) continue;
					if (et === "book") {
						const h = byTok.get(asStr(f.asset_id) ?? "");
						if (!h) continue;
						let bb: number | null = null;
						let ba: number | null = null;
						for (const b of Array.isArray(f.bids) ? f.bids : []) {
							const p = asNum(asObj(b)?.price);
							if (p !== null && (bb === null || p > bb)) bb = p;
						}
						for (const a of Array.isArray(f.asks) ? f.asks : []) {
							const p = asNum(asObj(a)?.price);
							if (p !== null && (ba === null || p < ba)) ba = p;
						}
						pushBk(h.g, h.i, ms, bb, ba, null);
						wsEv += 1;
					} else if (et === "price_change") {
						const pcs = Array.isArray(f.price_changes) ? f.price_changes : [f];
						for (const pc of pcs) {
							const r = asObj(pc);
							const h = byTok.get(asStr(r?.asset_id) ?? "");
							if (!h) continue;
							pushBk(
								h.g,
								h.i,
								ms,
								asNum(r?.best_bid),
								asNum(r?.best_ask),
								null,
							);
							wsEv += 1;
						}
					} else if (et === "best_bid_ask") {
						const h = byTok.get(asStr(f.asset_id) ?? "");
						if (h) {
							pushBk(h.g, h.i, ms, asNum(f.best_bid), asNum(f.best_ask), null);
							wsEv += 1;
						}
					} else if (et === "last_trade_price") {
						const h = byTok.get(asStr(f.asset_id) ?? "");
						if (h) {
							pushBk(h.g, h.i, ms, null, null, asNum(f.price));
							wsEv += 1;
						}
					}
				}
			} catch {}
		});
		ws.addEventListener("close", lost);
		ws.addEventListener("error", lost);
	};
	connect();

	const fNames = [
		"cdn_nba_scoreboard",
		"cdn_nba_pbp",
		"espn_nba_summary_plain",
		"espn_nba_summary_cb",
		"espn_nba_core_plays",
		"espn_nba_cdn_pbp",
		"espn_nba_scoreboard",
		"nhl_official_pbp_plain",
		"nhl_official_pbp_cb",
		"nhl_official_landing",
		"nhl_official_score",
		"espn_nhl_summary_plain",
		"espn_nhl_summary_cb",
		"espn_nhl_scoreboard",
		"gamma_plain",
		"gamma_cb",
		"kalshi_rest_sd1s_nhl",
		"kalshi_rest_sd0s_nba",
	] as const;
	const F: Record<string, FStat> = Object.fromEntries(
		fNames.map((n) => [n, mkStat()]),
	);
	const rn1Map = new Map<string, Rn1ActivityFill>();
	const kPrev = new Map<
		string,
		{ b: number | null; a: number | null; mid: number | null }
	>();
	const kalshiWsProbe = await probeKalshiWs();

	const procPlays = (
		fs: FStat,
		g: Game,
		arr: unknown[],
		src: "nba_espn" | "nba_cdn" | "nhl_official" | "nhl_espn",
		ms: number,
		prev: number,
	) => {
		let seen = fs.seen.get(g.key);
		if (!seen) {
			seen = new Set();
			fs.seen.set(g.key, seen);
		}
		const seeded = fs.seeded.has(g.key);
		for (const rp of arr) {
			const o = asObj(rp);
			if (o && typeof o.$ref === "string" && Object.keys(o).length === 1) {
				fs.nRef += 1;
				continue;
			}
			const pl =
				src === "nba_espn" || src === "nba_cdn"
					? classifyNbaPlay(rp, {
							awayAbbrev: g.awayC,
							homeAbbrev: g.homeC,
							awayTeamId: g.espnA,
							homeTeamId: g.espnH,
						})
					: classifyNhlPlay(
							rp,
							src === "nhl_official" ? "nhl_official" : "espn",
							{
								awayAbbrev: g.awayC,
								homeAbbrev: g.homeC,
								awayTeamId: src === "nhl_official" ? g.nhlA : g.espnA,
								homeTeamId: src === "nhl_official" ? g.nhlH : g.espnH,
							},
						);
			if (seen.has(pl.playKey)) continue;
			seen.add(pl.playKey);
			if (seeded) recPlay(fs, g, pl, ms, prev);
		}
		if (!seeded) fs.seeded.add(g.key);
	};

	const procScore = (
		fs: FStat,
		g: Game,
		aS: number | null,
		hS: number | null,
		ms: number,
		prev: number,
	) => {
		if (aS === null || hS === null) return;
		const sig = `${aS}-${hS}`;
		const old = fs.lastSc.get(g.key);
		fs.lastSc.set(g.key, sig);
		if (!old || old === sig) return;
		const [pa = 0, ph = 0] = old.split("-").map(Number);
		const dA = aS - pa;
		const dH = hS - ph;
		if (dA <= 0 && dH <= 0) return;
		const side: "away" | "home" = dA >= dH ? "away" : "home";
		recPlay(
			fs,
			g,
			{
				playKey: `sc:${g.key}:${sig}`,
				kind:
					g.sport === "nhl"
						? "GOAL"
						: Math.max(dA, dH) === 3
							? "SC_3PT"
							: "SCORE_CHANGE",
				teamAbbrev: side === "away" ? g.awayC : g.homeC,
				teamId: null,
				favoredTeamAbbrev: side === "away" ? g.awayC : g.homeC,
				favoredSide: side,
				awayScore: aS,
				homeScore: hS,
				period: null,
				clock: null,
				wallclockMs: null,
				scoreDelta: Math.max(dA, dH),
			},
			ms,
			prev,
		);
	};

	const pollRn1 = async () => {
		if (!cfg.reconcileRn1) return;
		const r = await getRaw(`${DATA_API}/v2/activity?user=${RN1}&limit=200`);
		const arr = Array.isArray(r.json)
			? r.json
			: Array.isArray(asObj(r.json)?.data)
				? (asObj(r.json)?.data as unknown[])
				: [];
		for (const it of arr) {
			const o = asObj(it);
			if (!o || asStr(o.type) !== "TRADE") continue;
			const cid = asStr(o.condition_id) ?? asStr(o.conditionId);
			const tid = asStr(o.token_id) ?? asStr(o.tokenId);
			const px = asNum(o.price);
			const sz = asNum(o.size);
			const ts = asNum(o.timestamp);
			const sd = asStr(o.side);
			if (
				!cid ||
				!tid ||
				px === null ||
				sz === null ||
				ts === null ||
				(sd !== "BUY" && sd !== "SELL")
			)
				continue;
			const tx = asStr(o.transaction_hash) ?? "";
			const k = `${tx}:${tid}:${sz}:${px}:${ts}`;
			if (!rn1Map.has(k))
				rn1Map.set(k, {
					conditionId: cid.toLowerCase(),
					tokenId: tid,
					side: sd,
					price: px,
					size: sz,
					usdcSize: asNum(o.usdc_size) ?? px * sz,
					timestampMs: ts > 1e12 ? ts : ts * 1_000,
					txHash: tx,
					eventSlug: asStr(o.event_slug),
					outcome: asStr(o.outcome),
				});
		}
	};

	const nba = games.filter((g) => g.sport === "nba");
	const nhl = games.filter((g) => g.sport === "nhl");
	const kalshiG = games.filter((g) => g.kalshiA !== null);
	const gammaG = [nba[0], nhl[0]].filter((g): g is Game => Boolean(g));
	const nflSpecs: [string, string][] = [
		["espn_nfl_scoreboard", `${ESPN}/football/nfl/scoreboard`],
		["espn_nfl_summary", `${ESPN}/football/nfl/summary?event=${NFL_PROBE_ID}`],
		[
			"espn_nfl_core_plays",
			`https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/events/${NFL_PROBE_ID}/competitions/${NFL_PROBE_ID}/plays?limit=10`,
		],
		[
			"espn_nfl_cdn_pbp",
			`https://cdn.espn.com/core/nfl/playbyplay?xhr=1&gameId=${NFL_PROBE_ID}`,
		],
		[
			"nfl_static_scores",
			"https://static.www.nfl.com/liveupdate/scores/scores.json",
		],
	];
	const nflOut = nflSpecs.map(([f]) => ({
		feed: f,
		st: {} as Record<string, number>,
		ma: [] as number[],
		ages: [] as number[],
		rtts: [] as number[],
		cf: {} as Record<string, number>,
	}));

	const tasks: Promise<void>[] = [];
	if (cfg.probeNfl)
		tasks.push(
			(async () => {
				for (let i = 0; i < 3 && Date.now() < endMs; i += 1) {
					for (let j = 0; j < nflSpecs.length; j += 1) {
						const sp = nflSpecs[j];
						const row = nflOut[j];
						if (!sp || !row) continue;
						const r = await getRaw(sp[1]);
						inc(row.st, String(r.status));
						row.rtts.push(r.rtt);
						if (r.h.maxAgeSec !== null && !row.ma.includes(r.h.maxAgeSec))
							row.ma.push(r.h.maxAgeSec);
						if (r.h.ageSec !== null) row.ages.push(r.h.ageSec);
						if (r.h.cfCacheStatus) inc(row.cf, r.h.cfCacheStatus);
					}
					if (i < 2)
						await sleep(Math.min(30_000, Math.max(500, endMs - Date.now())));
				}
			})(),
		);
	if (cfg.reconcileRn1)
		tasks.push(
			(async () => {
				while (Date.now() < endMs) {
					await pollRn1();
					await sleep(Math.min(30_000, Math.max(500, endMs - Date.now())));
				}
			})(),
		);
	// Scoreboards + Gamma + cdn.nba.com
	tasks.push(
		(async () => {
			let it = 0;
			while (Date.now() < endMs) {
				const ts = Date.now();
				if (nba.length && F.espn_nba_scoreboard) {
					const fs = F.espn_nba_scoreboard;
					const r = await getRaw(`${ESPN}/basketball/nba/scoreboard`);
					recMeta(fs, r);
					if (r.ok) {
						const ps = parseEspnSb("nba", r.json);
						for (const g of nba) {
							const h = ps.find((x) => x.id === g.espnId);
							if (h)
								procScore(
									fs,
									g,
									h.as,
									h.hs,
									r.recvMs,
									gapOf(fs, g.key, r.recvMs),
								);
						}
					}
				}
				if (nhl.length && F.espn_nhl_scoreboard) {
					const fs = F.espn_nhl_scoreboard;
					const r = await getRaw(`${ESPN}/hockey/nhl/scoreboard`);
					recMeta(fs, r);
					if (r.ok) {
						const ps = parseEspnSb("nhl", r.json);
						for (const g of nhl) {
							const h = ps.find((x) => x.id === g.espnId);
							if (h)
								procScore(
									fs,
									g,
									h.as,
									h.hs,
									r.recvMs,
									gapOf(fs, g.key, r.recvMs),
								);
						}
					}
				}
				if (nhl.length && F.nhl_official_score) {
					const fs = F.nhl_official_score;
					const r = await getRaw("https://api-web.nhle.com/v1/score/now");
					recMeta(fs, r);
					if (r.ok) {
						const gs = asArr(asObj(r.json)?.games).map(asObj);
						for (const g of nhl) {
							const h = gs.find((x) => String(x?.id ?? "") === g.nhlId);
							if (h)
								procScore(
									fs,
									g,
									asNum(asObj(h.awayTeam)?.score),
									asNum(asObj(h.homeTeam)?.score),
									r.recvMs,
									gapOf(fs, g.key, r.recvMs),
								);
						}
					}
				}
				if (nba.length && F.cdn_nba_scoreboard && !F.cdn_nba_scoreboard.stop) {
					const fs = F.cdn_nba_scoreboard;
					const r = await getRaw(
						"https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json",
						NBA_HDR,
					);
					recMeta(fs, r);
					if (r.ok) {
						const gs = asObj(asObj(r.json)?.scoreboard)?.games;
						for (const gv of Array.isArray(gs) ? gs : []) {
							const go = asObj(gv);
							const a = canonicalTeamCode(
								"nba",
								asStr(asObj(go?.awayTeam)?.teamTricode),
							);
							const h = canonicalTeamCode(
								"nba",
								asStr(asObj(go?.homeTeam)?.teamTricode),
							);
							const mg = nba.find((x) => x.awayC === a && x.homeC === h);
							if (mg) {
								mg.nbaId = asStr(go?.gameId);
								procScore(
									fs,
									mg,
									asNum(asObj(go?.awayTeam)?.score),
									asNum(asObj(go?.homeTeam)?.score),
									r.recvMs,
									gapOf(fs, mg.key, r.recvMs),
								);
							}
						}
					}
				}
				if (it % 2 === 0)
					for (const gg of gammaG)
						for (const cb of cfg.includeCacheBust ? [false, true] : [false]) {
							const fs = F[cb ? "gamma_cb" : "gamma_plain"];
							if (!fs) continue;
							const r = await getRaw(
								`${GAMMA}/events?slug=${encodeURIComponent(gg.slug)}${cb ? `&_cb=${Date.now()}` : ""}`,
							);
							recMeta(fs, r);
							const p = gapOf(fs, gg.key, r.recvMs);
							const sc =
								r.ok && Array.isArray(r.json)
									? asStr(asObj(r.json[0])?.score)
									: null;
							const m = sc ? /(\d+)\s*-\s*(\d+)/.exec(sc) : null;
							if (m?.[1] && m[2])
								procScore(fs, gg, Number(m[1]), Number(m[2]), r.recvMs, p);
						}
				it += 1;
				await sleep(
					Math.min(
						Math.max(500, cfg.pollMs * 2 - (Date.now() - ts)),
						Math.max(0, endMs - Date.now()),
					),
				);
			}
		})(),
	);
	// NBA PBP loop
	if (nba.length)
		tasks.push(
			(async () => {
				let i = 0;
				while (Date.now() < endMs) {
					const g = nba[i % nba.length];
					i += 1;
					if (!g) break;
					for (const cb of cfg.includeCacheBust ? [false, true] : [false]) {
						const fs = F[cb ? "espn_nba_summary_cb" : "espn_nba_summary_plain"];
						if (!fs) continue;
						const r = await getRaw(
							`${ESPN}/basketball/nba/summary?event=${g.espnId}${cb ? `&_cb=${Date.now()}` : ""}`,
						);
						recMeta(fs, r);
						const p = gapOf(fs, g.key, r.recvMs);
						const pls = asObj(r.json)?.plays;
						if (r.ok && Array.isArray(pls))
							procPlays(fs, g, pls, "nba_espn", r.recvMs, p);
					}
					if (F.espn_nba_core_plays) {
						const fs = F.espn_nba_core_plays;
						const r = await getRaw(
							`https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/events/${g.espnId}/competitions/${g.espnId}/plays?limit=400`,
						);
						recMeta(fs, r);
						const p = gapOf(fs, g.key, r.recvMs);
						const its = asObj(r.json)?.items;
						if (r.ok && Array.isArray(its))
							procPlays(fs, g, its, "nba_espn", r.recvMs, p);
					}
					if (i % 3 === 1 && F.espn_nba_cdn_pbp) {
						const fs = F.espn_nba_cdn_pbp;
						const r = await getRaw(
							`https://cdn.espn.com/core/nba/playbyplay?xhr=1&gameId=${g.espnId}`,
						);
						recMeta(fs, r);
						const p = gapOf(fs, g.key, r.recvMs);
						const pls = asObj(asObj(r.json)?.gamepackageJSON)?.plays;
						if (r.ok && Array.isArray(pls))
							procPlays(fs, g, pls, "nba_espn", r.recvMs, p);
					}
					if (
						g.nbaId &&
						F.cdn_nba_pbp &&
						(!F.cdn_nba_pbp.stop ||
							Date.now() - F.cdn_nba_pbp.last403 >= 30_000)
					) {
						const fs = F.cdn_nba_pbp;
						const r = await getRaw(
							`https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_${g.nbaId}.json`,
							NBA_HDR,
						);
						recMeta(fs, r);
						const p = gapOf(fs, g.key, r.recvMs);
						const acts = asObj(asObj(r.json)?.game)?.actions;
						if (r.ok && Array.isArray(acts))
							procPlays(fs, g, acts, "nba_cdn", r.recvMs, p);
					}
					await sleep(
						Math.min(
							Math.max(400, Math.floor(cfg.pollMs / nba.length)),
							Math.max(0, endMs - Date.now()),
						),
					);
				}
			})(),
		);
	if (nhl.length)
		tasks.push(
			(async () => {
				let i = 0;
				while (Date.now() < endMs) {
					const g = nhl[i % nhl.length];
					i += 1;
					if (!g?.nhlId) {
						await sleep(500);
						continue;
					}
					for (const cb of cfg.includeCacheBust ? [false, true] : [false]) {
						const fs = F[cb ? "nhl_official_pbp_cb" : "nhl_official_pbp_plain"];
						if (!fs) continue;
						const r = await getRaw(
							`https://api-web.nhle.com/v1/gamecenter/${g.nhlId}/play-by-play${cb ? `?_cb=${Date.now()}` : ""}`,
						);
						recMeta(fs, r);
						const p = gapOf(fs, g.key, r.recvMs);
						const pls = asObj(r.json)?.plays;
						if (r.ok && Array.isArray(pls))
							procPlays(fs, g, pls, "nhl_official", r.recvMs, p);
					}
					if (i % 2 === 1 && F.nhl_official_landing) {
						const fs = F.nhl_official_landing;
						const r = await getRaw(
							`https://api-web.nhle.com/v1/gamecenter/${g.nhlId}/landing`,
						);
						recMeta(fs, r);
						const p = gapOf(fs, g.key, r.recvMs);
						const rt = asObj(r.json);
						if (r.ok)
							procScore(
								fs,
								g,
								asNum(asObj(rt?.awayTeam)?.score),
								asNum(asObj(rt?.homeTeam)?.score),
								r.recvMs,
								p,
							);
					}
					await sleep(
						Math.min(
							Math.max(400, Math.floor(cfg.pollMs / nhl.length)),
							Math.max(0, endMs - Date.now()),
						),
					);
				}
			})(),
		);
	if (nhl.length)
		tasks.push(
			(async () => {
				let i = 0;
				while (Date.now() < endMs) {
					const g = nhl[i % nhl.length];
					i += 1;
					if (!g) break;
					for (const cb of cfg.includeCacheBust ? [false, true] : [false]) {
						const fs = F[cb ? "espn_nhl_summary_cb" : "espn_nhl_summary_plain"];
						if (!fs) continue;
						const r = await getRaw(
							`${ESPN}/hockey/nhl/summary?event=${g.espnId}${cb ? `&_cb=${Date.now()}` : ""}`,
						);
						recMeta(fs, r);
						const p = gapOf(fs, g.key, r.recvMs);
						const pls = asObj(r.json)?.plays;
						if (r.ok && Array.isArray(pls))
							procPlays(fs, g, pls, "nhl_espn", r.recvMs, p);
					}
					await sleep(
						Math.min(
							Math.max(450, Math.floor(cfg.pollMs / nhl.length)),
							Math.max(0, endMs - Date.now()),
						),
					);
				}
			})(),
		);
	// Kalshi public REST orderbook (sd=1s NHL vs sd=0s NBA)
	if (kalshiG.length)
		tasks.push(
			(async () => {
				let i = 0;
				while (Date.now() < endMs) {
					const g = kalshiG[i % kalshiG.length];
					i += 1;
					const tk = g?.kalshiA;
					const fs = g
						? F[
								g.sport === "nhl"
									? "kalshi_rest_sd1s_nhl"
									: "kalshi_rest_sd0s_nba"
							]
						: undefined;
					if (!g || !tk || !fs) break;
					const r = await getRaw(
						`${KALSHI_REST}/markets/${encodeURIComponent(tk)}/orderbook?depth=3`,
					);
					recMeta(fs, r);
					const p = gapOf(fs, g.key, r.recvMs);
					if (r.ok) {
						const cur = kBbo(r.json);
						const prev = kPrev.get(tk);
						kPrev.set(tk, cur);
						const d =
							prev && cur.mid !== null && prev.mid !== null
								? cur.mid - prev.mid
								: prev && cur.b !== null && prev.b !== null
									? cur.b - prev.b
									: 0;
						if (Math.abs(d) >= 0.02)
							recPlay(
								fs,
								g,
								{
									playKey: `k:${tk}:${r.recvMs}`,
									kind: "SCORE_CHANGE",
									teamAbbrev: d > 0 ? g.awayC : g.homeC,
									teamId: null,
									favoredTeamAbbrev: d > 0 ? g.awayC : g.homeC,
									favoredSide: d > 0 ? "away" : "home",
									awayScore: null,
									homeScore: null,
									period: null,
									clock: null,
									wallclockMs: null,
									scoreDelta: Math.round(Math.abs(d) * 100),
								},
								r.recvMs,
								p,
							);
					}
					await sleep(
						Math.min(
							Math.max(550, Math.floor(cfg.kalshiPollMs / kalshiG.length)),
							Math.max(0, endMs - Date.now()),
						),
					);
				}
			})(),
		);

	await Promise.all(tasks);
	if (cfg.reconcileRn1) {
		await sleep(5_000);
		await pollRn1();
	}
	done = true;
	if (pingT) clearInterval(pingT);
	try {
		wsRef?.close();
	} catch {}

	const tokH = new Map<string, readonly BookPoint[]>();
	const pCid = new Map<string, readonly ObservedPlayForRecon[]>();
	for (const g of games) {
		tokH.set(g.toks[0], g.tHist[0]);
		tokH.set(g.toks[1], g.tHist[1]);
		pCid.set(g.cid.toLowerCase(), g.recon);
	}
	const rn1 = reconcileRn1Fills([...rn1Map.values()], tokH, pCid);
	const feeds: Obj = {};
	for (const [k, s] of Object.entries(F)) {
		if (!s.polls && !s.nEv) continue;
		const byK: Obj = {};
		for (const [pk, a] of Object.entries(s.dtByK))
			if (a.length) byK[pk] = compactCdf(computeLatencyCdf(a));
		feeds[k] = {
			p: s.polls,
			ok: s.ok,
			st: s.st,
			rtt: computeLatencyCdf(s.rtts).p50,
			gap: computeLatencyCdf(s.gaps).p50,
			...(s.mAges.size
				? { ma: [...s.mAges].sort((a, b) => a - b).slice(0, 4) }
				: {}),
			...(s.ages.length
				? {
						age: computeLatencyCdf(s.ages).p50,
						age90: computeLatencyCdf(s.ages).p90,
					}
				: {}),
			...(Object.keys(s.cf).length ? { cf: s.cf } : {}),
			...(Object.keys(s.xc).length ? { xc: s.xc } : {}),
			ev: s.nEv,
			tgt: s.nTgt,
			...(s.nRef ? { ref: s.nRef } : {}),
			...(Object.keys(s.nByK).length ? { nk: s.nByK } : {}),
			m: [s.m1, s.m2, s.m3],
			raw: compactCdf(computeLatencyCdf(s.dtRaw)),
			best: compactCdf(computeLatencyCdf(s.dtBest)),
			...(s.dtWall.length
				? { wall: compactCdf(computeLatencyCdf(s.dtWall)) }
				: {}),
			...(Object.keys(byK).length ? { byK } : {}),
		};
	}
	const notTested = [
		"auth_kalshi_ws_v2_on_poly_sandbox",
		"paid_push_arena_feeds",
		"live_nfl_games_2026-12-29",
	];
	const vKeys = [
		"cdn_nba_scoreboard",
		"cdn_nba_pbp",
		"espn_nba_summary_plain",
		"espn_nba_summary_cb",
		"espn_nba_core_plays",
		"espn_nba_cdn_pbp",
		"nhl_official_pbp_plain",
		"nhl_official_pbp_cb",
		"espn_nhl_summary_plain",
		"espn_nhl_summary_cb",
		"gamma_plain",
		"gamma_cb",
		"kalshi_rest_sd1s_nhl",
		"kalshi_rest_sd0s_nba",
	];
	const verdicts = vKeys.map((fk) => {
		const s = F[fk] as FStat;
		const v = buildScopedVerdict({
			feedId: fk,
			testedScope: `EU REST (${cfg.durationS}s,${games.length}g)`,
			httpStatuses: s.st,
			nMatched1c: s.m1,
			dtRawCdf: computeLatencyCdf(s.dtRaw),
			dtBestCaseCdf: computeLatencyCdf(s.dtBest),
			notTested,
		});
		return {
			id: v.feedId,
			v: v.verdict,
			p1b: v.p1bQuotePullDirection,
			p5: v.p5TakerSnipeDirection,
			r: v.reason,
		};
	});
	const sha = createHash("sha256")
		.update(
			JSON.stringify({
				t0,
				d: cfg.durationS,
				g: games.map((x) => x.slug).sort(),
				wsFrames,
				feeds,
			}),
		)
		.digest("hex");
	const packed = compactResultToBudget(
		{
			meta: {
				start: new Date(t0).toISOString(),
				end: new Date().toISOString(),
				durS: Math.round((Date.now() - t0) / 1000),
				sha,
				gN: games.length,
				nbaN: nba.length,
				nhlN: nhl.length,
				kN: kalshiG.length,
				wsFrames,
				wsEv,
				wsGaps,
				wsOpen,
				cdf: "[n,p10,p25,p50,p75,p90,p95,min,max,pctFF,pctPF]",
				notTested,
			},
			games: games.map((g) => ({
				s: g.slug,
				sd: g.sd,
				fd: g.fdR,
				k: g.kalshiA,
				w: g.hist.length,
			})),
			kWs: kalshiWsProbe,
			feeds,
			nfl: nflOut,
			rn1: {
				seen: rn1.totalFillsSeen,
				ov: rn1.overlapFills,
				tkr: rn1.proxyTakerCount,
				mkr: rn1.proxyMakerCount,
				unk: rn1.unknownBookCount,
				np: rn1.nearPlayCount,
				dtRP: compactCdf(rn1.dtRn1MinusPolyReprice),
				dtRW: compactCdf(rn1.dtRn1MinusWallclock),
				dtFR: compactCdf(rn1.dtFeedMinusRn1),
				pBb: compactCdf(rn1.pxMinusBbCents),
				pBa: compactCdf(rn1.pxMinusBaCents),
				smp: rn1.samples.slice(0, 5),
			},
			verdicts,
		},
		MAX_RESULT_BYTES,
	);
	const outPath = process.env.POLY_RESEARCH_RESULT_FILE;
	if (outPath) writeFileSync(outPath, packed.json, "utf8");
	console.log(
		`spike5026 g=${games.length}(nba=${nba.length},nhl=${nhl.length},k=${kalshiG.length}) ws=${wsFrames} rn1=${rn1.overlapFills} b=${packed.bytes} tr=${packed.truncated} sha=${sha.slice(0, 12)}`,
	);
}

const isMain =
	process.argv[1] !== undefined &&
	path.resolve(process.argv[1]) ===
		path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
	main().catch((err) => {
		console.error(
			`spike5026_err=${err instanceof Error ? err.message.slice(0, 120) : "err"}`,
		);
		process.exitCode = 1;
	});
}
