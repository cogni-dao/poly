#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/replicate-non-rn1-archetypes.ts
 * Purpose: Independent empirical replication harness for non-RN1 Polymarket specialist archetypes (BP1 BeefSlayer weather post-peak certainty, BP2a blind pairing negative control, BP2b live cross-event binary-vs-NegRisk parity, BP3 go1000 causal Binance z-score near-expiry carry, BP4 0xDB5 baseline).
 * Scope: Read-only CLI under scripts/quant/ only; never copies target-wallet fills or executes orders.
 * Invariants: BP1 separates allowed [0.87,0.95] from banned [0.96,1.00]; BP3 restricts to daily `above` markets and separates [0.90,0.95), [0.95,0.995], and banned >0.995 plus z<1.5 vs z>=2.5; BP4 notes 0xDB5 resolved profits came from one-touch barriers while above/bucket lost; makers pay $0 while taker EV is diagnostic only.
 * Side-effects: Performs rate-limited GET requests to Polymarket and Binance public APIs, caches responses under `--cache-dir`, and writes JSON report to `--out`.
 * Links: https://poly.cognidao.org/work/items/spike.5046, https://poly.cognidao.org/work/items/spike.5047, https://poly.cognidao.org/knowledge/non-rn1-specialist-archetypes
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	cachedFetchJson,
	computeTakerFeePerShare,
	DEFAULT_CACHE_ROOT,
	type GammaEventLike,
	type GammaMarketLike,
	getActiveEvents,
	getBinanceSpotAndVol7d,
	getBook,
	getClobMarket,
	getMarketTradesV2,
	isEthicsBlocked,
	logNon404,
	mean,
	parseCliFlag,
	parseJsonArray,
	parseStrikeFromQuestion,
	saveJson,
	stddev,
} from "./polymarket-research-lib";
import { buildUpcomingCryptoDailySlugs } from "./shadow-crypto-near-expiry-carry";

interface TradeRow {
	eventId: string;
	ret: number;
	pnl: number;
}

interface SummaryStats {
	nEvents: number;
	nTrades: number;
	meanEvRetPct: number;
	tEv: number;
	totalPnlPerSh: number;
	exBest3: number;
	exBest5: number;
	h1MeanRetPct: number;
	h2MeanRetPct: number;
}

interface Bp1TradeRow extends TradeRow {
	won: boolean;
	side: "YES" | "NO";
	entryP: number;
	favP: number;
	band: "87_95_allowed" | "95_96_edge" | "96_100_banned" | "other";
}

interface Bp3Row {
	eventId: string;
	asset: "bitcoin" | "ethereum";
	endSec: number;
	strike: number;
	spot: number;
	zScore: number;
	side: "YES" | "NO";
	favP: number;
	askP: number;
	won: boolean;
	takerRet: number;
	takerPnl: number;
	makerFilled: boolean;
	makerRet: number | null;
	makerPnl: number | null;
}

export interface ReplicateArgs {
	outPath: string;
	cacheDir: string;
	bps: Set<string>;
	weatherEvents: number;
	cryptoDays: number;
}

const MONTH_NAMES = [
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
] as const;

export function parseReplicateArgs(args: string[]): ReplicateArgs {
	const bpsFlag = parseCliFlag(args, "--bps") ?? "bp1,bp2a,bp2b,bp3,bp4";
	const bps = new Set(
		bpsFlag
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean),
	);
	const weatherEvents = Number(parseCliFlag(args, "--weather-events") ?? 65);
	const cryptoDays = Number(parseCliFlag(args, "--crypto-days") ?? 70);
	if (
		!Number.isFinite(weatherEvents) ||
		weatherEvents < 1 ||
		weatherEvents > 500
	) {
		throw new Error(
			`Invalid --weather-events: ${weatherEvents} (expected 1..500)`,
		);
	}
	if (!Number.isFinite(cryptoDays) || cryptoDays < 1 || cryptoDays > 365) {
		throw new Error(`Invalid --crypto-days: ${cryptoDays} (expected 1..365)`);
	}
	const outPath = resolve(
		process.cwd(),
		parseCliFlag(args, "--out") ??
			".context/tmp/quant-replications/stage4-replication.json",
	);
	const cacheDir = resolve(
		process.cwd(),
		parseCliFlag(args, "--cache-dir") ?? DEFAULT_CACHE_ROOT,
	);
	return {
		outPath,
		cacheDir,
		bps,
		weatherEvents: Math.floor(weatherEvents),
		cryptoDays: Math.floor(cryptoDays),
	};
}

function summarizeCluster(rows: TradeRow[]): SummaryStats {
	if (!rows.length) {
		return {
			nEvents: 0,
			nTrades: 0,
			meanEvRetPct: 0,
			tEv: 0,
			totalPnlPerSh: 0,
			exBest3: 0,
			exBest5: 0,
			h1MeanRetPct: 0,
			h2MeanRetPct: 0,
		};
	}
	const byEv = new Map<string, { rets: number[]; pnl: number }>();
	for (const r of rows) {
		const g = byEv.get(r.eventId) ?? { rets: [], pnl: 0 };
		g.rets.push(r.ret);
		g.pnl += r.pnl;
		byEv.set(r.eventId, g);
	}
	const evRets = [...byEv.values()].map((g) => mean(g.rets));
	const evPnls = [...byEv.values()].map((g) => g.pnl).sort((a, b) => b - a);
	const sd = stddev(evRets);
	const t =
		evRets.length >= 2 && sd > 0
			? mean(evRets) / (sd / Math.sqrt(evRets.length))
			: 0;
	const mid = Math.floor(rows.length / 2);
	return {
		nEvents: byEv.size,
		nTrades: rows.length,
		meanEvRetPct: Number((mean(evRets) * 100).toFixed(3)),
		tEv: Number(t.toFixed(2)),
		totalPnlPerSh: Number(evPnls.reduce((a, b) => a + b, 0).toFixed(4)),
		exBest3: Number(
			evPnls
				.slice(3)
				.reduce((a, b) => a + b, 0)
				.toFixed(4),
		),
		exBest5: Number(
			evPnls
				.slice(5)
				.reduce((a, b) => a + b, 0)
				.toFixed(4),
		),
		h1MeanRetPct:
			mid > 0
				? Number((mean(rows.slice(0, mid).map((x) => x.ret)) * 100).toFixed(3))
				: 0,
		h2MeanRetPct:
			mid > 0
				? Number((mean(rows.slice(mid).map((x) => x.ret)) * 100).toFixed(3))
				: 0,
	};
}

function classifyBp1Band(favP: number): Bp1TradeRow["band"] {
	if (favP >= 0.96) return "96_100_banned";
	if (favP > 0.95) return "95_96_edge";
	if (favP >= 0.87) return "87_95_allowed";
	return "other";
}

function tokenWords(s: string): Set<string> {
	const stop = new Set([
		"will",
		"the",
		"next",
		"model",
		"released",
		"release",
		"there",
		"before",
		"december",
		"january",
		"february",
		"2026",
		"2027",
		"have",
		"what",
		"when",
		"with",
		"that",
		"from",
		"this",
		"been",
		"into",
	]);
	return new Set(
		s
			.toLowerCase()
			.replace(/[^a-z0-9 ]/g, " ")
			.split(/\s+/)
			.filter((w) => w.length >= 3 && !stop.has(w)),
	);
}

async function runBp1(opts: ReplicateArgs, nowSec: number) {
	console.log(
		`[BP1] BeefSlayer post-peak weather certainty (scanning up to ${opts.weatherEvents} city-days; separating [0.87,0.95] vs banned [0.96,1.00])...`,
	);
	const weatherEvs = await cachedFetchJson<GammaEventLike[]>(
		"https://gamma-api.polymarket.com/events?closed=true&tag_slug=weather&limit=100&offset=0&order=closedTime&ascending=false",
		{ namespace: "rep-weather", cacheDir: opts.cacheDir, ttlMs: 86_400_000 },
	);
	const tempEvents = (Array.isArray(weatherEvs) ? weatherEvs : [])
		.filter(
			(e) =>
				/highest temperature|lowest temperature/i.test(e.title ?? "") &&
				(e.markets?.length ?? 0) >= 5,
		)
		.slice(0, opts.weatherEvents);

	const takerRows: Bp1TradeRow[] = [];
	const makerRows: Bp1TradeRow[] = [];
	for (const ev of tempEvents) {
		const endSec = Math.floor(
			Date.parse(ev.endDate || ev.closedTime || "") / 1000,
		);
		if (!Number.isFinite(endSec) || endSec > nowSec) continue;
		const decSec = endSec - 4 * 3600;
		for (const m of (ev.markets ?? []).filter((x) => x.closed)) {
			const toks = parseJsonArray<string>(m.clobTokenIds);
			const ops = parseJsonArray<string>(m.outcomePrices).map(Number);
			if (toks.length !== 2 || ops.length !== 2 || !toks[0]) continue;
			const y = ops[0];
			if (y !== 0 && y !== 1) continue;
			const h = await cachedFetchJson<{
				data?: Array<{ timestamp: number; price: number }>;
			}>(
				`https://data-api.polymarket.com/v2/prices-history?token_id=${toks[0]}&start=${decSec - 4 * 3600}&end=${endSec}&bucket_seconds=300`,
				{
					namespace: "rep-ph-w5m",
					cacheDir: opts.cacheDir,
					ttlMs: 86_400_000,
				},
			).catch((err) => {
				logNon404(`bp1.pricesHistory(${toks[0]})`, err);
				return { data: [] };
			});
			const pts = h?.data ?? [];
			if (pts.length < 6) continue;
			let pDec: number | null = null;
			for (const pt of pts) {
				if (pt.timestamp <= decSec) pDec = pt.price;
			}
			if (pDec === null) continue;
			const isFavYes = pDec >= 0.87 && pDec <= 0.999;
			const isFavNo = pDec <= 0.13 && pDec >= 0.001;
			if (!isFavYes && !isFavNo) continue;

			const favP = isFavYes ? pDec : 1 - pDec;
			const won = isFavYes ? y === 1 : y === 0;
			const band = classifyBp1Band(favP);
			const buyAsk = Math.min(0.999, favP + 0.002);
			const fee = computeTakerFeePerShare(buyAsk, { r: 0.01, e: 1, to: true });
			const tPnl = (won ? 1 : 0) - buyAsk - fee;
			takerRows.push({
				eventId: String(ev.id),
				ret: tPnl / buyAsk,
				pnl: tPnl,
				won,
				side: isFavYes ? "YES" : "NO",
				entryP: buyAsk,
				favP,
				band,
			});

			const after = pts.filter(
				(pt) => pt.timestamp > decSec && pt.timestamp < endSec - 600,
			);
			const lim = Math.max(0.01, favP - 0.005);
			const filled = isFavYes
				? after.some((pt) => pt.price < lim - 0.001)
				: after.some((pt) => pt.price > 1 - lim + 0.001);
			if (filled) {
				const mPnl = (won ? 1 : 0) - lim;
				makerRows.push({
					eventId: String(ev.id),
					ret: mPnl / lim,
					pnl: mPnl,
					won,
					side: isFavYes ? "YES" : "NO",
					entryP: lim,
					favP,
					band,
				});
			}
		}
	}

	const bandSlices = [
		{
			label: "ALLOWED_[0.87,0.95]",
			fn: (r: Bp1TradeRow) => r.band === "87_95_allowed",
		},
		{
			label: "EDGE_(0.95,0.96)",
			fn: (r: Bp1TradeRow) => r.band === "95_96_edge",
		},
		{
			label: "BANNED_[0.96,1.00]",
			fn: (r: Bp1TradeRow) => r.band === "96_100_banned",
		},
		{
			label: "LEGACY_[0.88,0.985]",
			fn: (r: Bp1TradeRow) => r.favP >= 0.88 && r.favP <= 0.985,
		},
	].map((b) => {
		const tSub = takerRows.filter(b.fn);
		const mSub = makerRows.filter(b.fn);
		return {
			band: b.label,
			takerUpsets: tSub.filter((x) => !x.won).length,
			makerUpsets: mSub.filter((x) => !x.won).length,
			takerDiagFd001: summarizeCluster(tSub),
			makerStrictZeroFee: summarizeCluster(mSub),
		};
	});

	return {
		sourceWallet: "0x331bf91c132af9d921e1908ca0979363fc47193f",
		auditNote:
			"Full-book 2,000-position audit showed profits across every band below 96c and -$249 (-1.0% ROI) loss in 96-100c (hard ban).",
		eventsScanned: tempEvents.length,
		byBand: bandSlices,
	};
}

async function runBp2a(opts: ReplicateArgs) {
	console.log("[BP2a] Passive two-sided pairing negative control...");
	const seedEvs = await getActiveEvents(200, 3_600_000, opts.cacheDir);
	const candidates: Array<{ ev: GammaEventLike; m: GammaMarketLike }> = [];
	const seen = new Set<string>();
	for (const ev of seedEvs) {
		if (isEthicsBlocked(`${ev.title ?? ""} ${ev.slug ?? ""}`)) continue;
		const isTargetCat =
			/openai|anthropic|grok|gemini|claude|gpt|ai|fed|fomc|inflation|cpi|gdp|rate|recession|tariff|election|president|senate|mayor|tech|crypto/i.test(
				`${ev.title ?? ""} ${ev.slug ?? ""}`,
			);
		if (!isTargetCat) continue;
		for (const m of (ev.markets ?? []).filter(
			(x) => x.active && !x.closed && x.enableOrderBook !== false,
		)) {
			if (!m.conditionId || seen.has(m.conditionId)) continue;
			const p = parseJsonArray<string>(m.outcomePrices).map(Number)[0] ?? 0;
			if (p < 0.12 || p > 0.88) continue;
			if (Number(m.volume24hr ?? m.volumeNum ?? 0) < 500) continue;
			seen.add(m.conditionId);
			candidates.push({ ev, m });
		}
	}
	candidates.sort(
		(a, b) =>
			Number(b.m.volume24hr ?? b.m.volumeNum ?? 0) -
			Number(a.m.volume24hr ?? a.m.volumeNum ?? 0),
	);

	const results: Array<
		TradeRow & { slug?: string; pairShare: number; spread: number }
	> = [];
	for (const { ev, m } of candidates.slice(0, 65)) {
		if (results.length >= 40) break;
		const toks = parseJsonArray<string>(m.clobTokenIds);
		if (toks.length !== 2 || !toks[0] || !m.conditionId) continue;
		const tr = await getMarketTradesV2(
			m.conditionId,
			500,
			true,
			1_800_000,
			opts.cacheDir,
		);
		if (tr.length < 80) continue;
		const book = await getBook(toks[0], 300_000, false, opts.cacheDir);
		if (!book || book.spread === null) continue;
		const h = Math.max(0.01, Math.min(0.025, book.spread / 2));
		const sorted = tr
			.map((t) => ({
				ts: t.timestamp,
				pYes: t.token_id === toks[0] ? Number(t.price) : 1 - Number(t.price),
			}))
			.sort((a, b) => a.ts - b.ts);

		let qYes = 0;
		let qNo = 0;
		let cost = 0;
		let fills = 0;
		let i = 0;
		while (i < sorted.length - 10) {
			const ref = sorted[i]?.pYes ?? 0.5;
			if (ref < 0.08 || ref > 0.92) {
				i++;
				continue;
			}
			const yesBid = ref - h;
			const noBid = 1 - ref - h;
			let filled = false;
			for (let j = i + 1; j < Math.min(sorted.length, i + 25); j++) {
				const pt = sorted[j];
				const base = sorted[i];
				if (!pt || !base) break;
				if (pt.ts - base.ts > 7200) break;
				if (pt.pYes < yesBid - 0.001 && qYes - qNo < 4) {
					qYes++;
					cost += yesBid;
					fills++;
					i = j;
					filled = true;
					break;
				}
				if (pt.pYes > 1 - noBid + 0.001 && qNo - qYes < 4) {
					qNo++;
					cost += noBid;
					fills++;
					i = j;
					filled = true;
					break;
				}
			}
			if (!filled) i += 2;
		}
		if (fills < 4 || cost <= 0) continue;
		const pairs = Math.min(qYes, qNo);
		const endP = sorted.at(-1)?.pYes ?? 0.5;
		const val = pairs + (qYes - pairs) * endP + (qNo - pairs) * (1 - endP);
		const pnl = val - cost;
		results.push({
			eventId: String(ev.id),
			slug: m.slug,
			spread: Number(book.spread.toFixed(3)),
			pairShare: Number(((2 * pairs) / (qYes + qNo)).toFixed(3)),
			ret: pnl / cost,
			pnl,
		});
	}

	return {
		note: "Negative control: blind two-sided pairing without fair-value p_hat or +10c passive SELL exits.",
		marketsSimulated: results.length,
		meanPairShare: results.length
			? Number(mean(results.map((x) => x.pairShare)).toFixed(3))
			: 0,
		stats: summarizeCluster(results),
	};
}

async function runBp2b(opts: ReplicateArgs) {
	console.log(
		"[BP2b] Live cross-event binary-vs-NegRisk combinatorial parity check...",
	);
	const allActive = await getActiveEvents(400, 600_000, opts.cacheDir);
	const negRiskEvents = allActive.filter(
		(e) =>
			e.negRisk &&
			!isEthicsBlocked(`${e.title ?? ""} ${e.slug ?? ""}`) &&
			(e.markets?.length ?? 0) >= 3,
	);
	const binaryEvents = allActive.filter(
		(e) =>
			!e.negRisk &&
			!isEthicsBlocked(`${e.title ?? ""} ${e.slug ?? ""}`) &&
			(e.markets?.length ?? 0) >= 1 &&
			(e.markets?.length ?? 0) <= 6,
	);

	const matches: Array<{
		noneLeg: GammaMarketLike;
		bm: GammaMarketLike;
		matchedTokens: string[];
	}> = [];
	for (const nr of negRiskEvents) {
		const noneLeg = (nr.markets ?? []).find(
			(m) =>
				m.active &&
				!m.closed &&
				/\bno\s+.*\brelease|\bnone\b|\bno\s+change|\bnothing\b/i.test(
					m.question ?? "",
				),
		);
		if (!noneLeg) continue;
		const nrWords = tokenWords(nr.title ?? "");
		if (nrWords.size < 1) continue;
		const nrDate = (noneLeg.question ?? "")
			.match(/(december|january|february|march)\s+\d{1,2}/i)?.[0]
			?.toLowerCase();
		if (!nrDate) continue;

		for (const bin of binaryEvents) {
			if (bin.id === nr.id) continue;
			for (const bm of (bin.markets ?? []).filter(
				(x) => x.active && !x.closed,
			)) {
				const bmDate = (bm.question ?? "")
					.match(/(december|january|february|march)\s+\d{1,2}/i)?.[0]
					?.toLowerCase();
				if (!bmDate || nrDate !== bmDate) continue;
				const bw = tokenWords(`${bin.title ?? ""} ${bm.question ?? ""}`);
				const inter = [...nrWords].filter((w) => bw.has(w));
				if (inter.length < 2) continue;
				matches.push({ noneLeg, bm, matchedTokens: inter });
			}
		}
	}

	const audited: Array<Record<string, unknown>> = [];
	let feeLookupFailures = 0;
	const dedup = new Set<string>();
	for (const p of matches.slice(0, 25)) {
		if (!p.noneLeg.conditionId || !p.bm.conditionId) continue;
		const key = `${p.noneLeg.conditionId}:${p.bm.conditionId}`;
		if (dedup.has(key)) continue;
		dedup.add(key);
		const nToks = parseJsonArray<string>(p.noneLeg.clobTokenIds);
		const bToks = parseJsonArray<string>(p.bm.clobTokenIds);
		if (nToks.length !== 2 || bToks.length !== 2) continue;
		if (!nToks[0] || !nToks[1] || !bToks[0] || !bToks[1]) continue;

		const [nYes, nNo, bYes, bNo, nCm, bCm] = await Promise.all([
			getBook(nToks[0], 60_000, true, opts.cacheDir),
			getBook(nToks[1], 60_000, true, opts.cacheDir),
			getBook(bToks[0], 60_000, true, opts.cacheDir),
			getBook(bToks[1], 60_000, true, opts.cacheDir),
			getClobMarket(p.noneLeg.conditionId, 3_600_000, opts.cacheDir),
			getClobMarket(p.bm.conditionId, 3_600_000, opts.cacheDir),
		]);
		if (
			!nYes ||
			!nNo ||
			!bYes ||
			!bNo ||
			nYes.bestAsk === null ||
			bYes.bestAsk === null ||
			nNo.bestAsk === null ||
			bNo.bestAsk === null
		) {
			continue;
		}
		if (!nCm || !bCm) {
			feeLookupFailures++;
			continue;
		}
		const nFd = nCm.fd ?? null;
		const bFd = bCm.fd ?? null;
		const costA =
			nYes.bestAsk +
			bYes.bestAsk +
			computeTakerFeePerShare(nYes.bestAsk, nFd) +
			computeTakerFeePerShare(bYes.bestAsk, bFd);
		const costB =
			nNo.bestAsk +
			bNo.bestAsk +
			computeTakerFeePerShare(nNo.bestAsk, nFd) +
			computeTakerFeePerShare(bNo.bestAsk, bFd);
		const passCostA = (nYes.bestBid ?? 1) + (bYes.bestBid ?? 1);
		const passCostB = (nNo.bestBid ?? 1) + (bNo.bestBid ?? 1);

		audited.push({
			matchedTokens: p.matchedTokens,
			negRiskQ: p.noneLeg.question,
			binaryQ: p.bm.question,
			takerYesYesEdge: Number((1 - costA).toFixed(4)),
			takerNoNoEdge: Number((1 - costB).toFixed(4)),
			passiveBidYesYesEdge: Number((1 - passCostA).toFixed(4)),
			passiveBidNoNoEdge: Number((1 - passCostB).toFixed(4)),
		});
	}

	return {
		rawPairsMatched: matches.length,
		livePairsAudited: audited.length,
		feeLookupFailures,
		pairs: audited,
	};
}

async function runBp3(opts: ReplicateArgs, nowSec: number) {
	console.log(
		`[BP3] go1000 above-only causal Binance z-score (${opts.cryptoDays}d lookback; splitting [0.90,0.95), [0.95,0.995], banned >0.995)...`,
	);
	const dates: Array<{ month: string; day: number; year: number }> = [];
	const endMs = (nowSec - 86_400) * 1000;
	for (let i = opts.cryptoDays - 1; i >= 0; i--) {
		const dt = new Date(endMs - i * 86_400_000);
		dates.push({
			month: MONTH_NAMES[dt.getUTCMonth()] ?? "january",
			day: dt.getUTCDate(),
			year: dt.getUTCFullYear(),
		});
	}

	const rows: Bp3Row[] = [];
	for (const asset of ["bitcoin", "ethereum"] as const) {
		const sym = asset === "bitcoin" ? "BTCUSDT" : "ETHUSDT";
		for (const { month, day, year } of dates) {
			const slug = `${asset}-above-on-${month}-${day}-${year}`;
			const es = await cachedFetchJson<GammaEventLike[]>(
				`https://gamma-api.polymarket.com/events?slug=${slug}`,
				{
					namespace: "rep-crypto-daily",
					cacheDir: opts.cacheDir,
					ttlMs: 86_400_000,
				},
			).catch((err) => {
				logNon404(`bp3.event(${slug})`, err);
				return [] as GammaEventLike[];
			});
			const ev = es?.[0];
			if (!ev) continue;
			const sampleEndSec = Math.floor(Date.parse(ev.endDate || "") / 1000);
			if (!Number.isFinite(sampleEndSec) || sampleEndSec > nowSec) continue;
			const causal30m = await getBinanceSpotAndVol7d(
				sym,
				(sampleEndSec - 1800) * 1000,
				{ cacheDir: opts.cacheDir, ttlMs: 86_400_000 },
			);
			if (!causal30m) continue;

			for (const m of (ev.markets ?? []).filter((x) => x.closed)) {
				const strike = parseStrikeFromQuestion(String(m.question ?? ""));
				if (!strike) continue;
				const toks = parseJsonArray<string>(m.clobTokenIds);
				const ops = parseJsonArray<string>(m.outcomePrices).map(Number);
				if (toks.length !== 2 || ops.length !== 2 || !toks[0]) continue;
				const y = ops[0];
				if (y !== 0 && y !== 1) continue;
				const endSec = Math.floor(
					Date.parse(m.endDate || ev.endDate || "") / 1000,
				);
				if (!Number.isFinite(endSec) || endSec <= 0) continue;
				const h = await cachedFetchJson<{
					data?: Array<{ timestamp: number; price: number }>;
				}>(
					`https://data-api.polymarket.com/v2/prices-history?token_id=${toks[0]}&start=${endSec - 3 * 3600}&end=${endSec}&bucket_seconds=300`,
					{
						namespace: "rep-ph-5m",
						cacheDir: opts.cacheDir,
						ttlMs: 86_400_000,
					},
				).catch((err) => {
					logNon404(`bp3.pricesHistory(${toks[0]})`, err);
					return { data: [] };
				});
				const pts = h?.data ?? [];
				let p30m: number | null = null;
				for (const pt of pts) {
					if (pt.timestamp <= endSec - 1800) p30m = pt.price;
				}
				if (p30m === null) continue;
				const isFavYes = p30m >= 0.9;
				const isFavNo = p30m <= 0.1;
				if (!isFavYes && !isFavNo) continue;

				const tRem = 1800 / (365 * 86_400);
				const zScore =
					Math.abs(Math.log(causal30m.spot / strike)) /
					Math.max(1e-6, causal30m.annVol7d * Math.sqrt(tRem));
				const favP = isFavYes ? p30m : 1 - p30m;
				const won = isFavYes ? y === 1 : y === 0;
				const askP = Math.min(0.999, favP + 0.002);
				const fee = computeTakerFeePerShare(askP, { r: 0.01, e: 1, to: true });
				const tPnl = (won ? 1 : 0) - askP - fee;

				const limP = Math.max(0.01, favP - 0.002);
				const after = pts.filter(
					(pt) => pt.timestamp > endSec - 1800 && pt.timestamp < endSec - 60,
				);
				const makerFilled = isFavYes
					? after.some((pt) => pt.price < limP - 0.001)
					: after.some((pt) => pt.price > 1 - limP + 0.001);
				const mPnl = makerFilled ? (won ? 1 : 0) - limP : null;

				rows.push({
					eventId: `${asset}-${year}-${month}-${day}`,
					asset,
					endSec,
					strike,
					spot: Number(causal30m.spot.toFixed(2)),
					zScore,
					side: isFavYes ? "YES" : "NO",
					favP,
					askP,
					won,
					takerRet: tPnl / askP,
					takerPnl: tPnl,
					makerFilled,
					makerRet: mPnl !== null ? mPnl / limP : null,
					makerPnl: mPnl,
				});
			}
		}
	}
	rows.sort((a, b) => a.endSec - b.endSec);

	const buckets = [
		{ label: "DANGER_z<1.5", fn: (x: Bp3Row) => x.zScore < 1.5 },
		{
			label: "1.5<=z<2.5",
			fn: (x: Bp3Row) => x.zScore >= 1.5 && x.zScore < 2.5,
		},
		{
			label: "2.5<=z<3.5",
			fn: (x: Bp3Row) => x.zScore >= 2.5 && x.zScore < 3.5,
		},
		{ label: "z>=3.5", fn: (x: Bp3Row) => x.zScore >= 3.5 },
		{
			label: "BAND_[0.90,0.95)",
			fn: (x: Bp3Row) => x.favP >= 0.9 && x.favP < 0.95,
		},
		{
			label: "BAND_[0.95,0.995]",
			fn: (x: Bp3Row) => x.favP >= 0.95 && x.favP <= 0.995,
		},
		{ label: "BANNED_gt_0.995", fn: (x: Bp3Row) => x.favP > 0.995 },
		{
			label: "SAFE_z>=2.5_[0.95,0.995]",
			fn: (x: Bp3Row) => x.zScore >= 2.5 && x.favP >= 0.95 && x.favP <= 0.995,
		},
	].map((b) => {
		const sub = rows.filter(b.fn);
		const mSub = sub.filter(
			(x) => x.makerFilled && x.makerRet !== null && x.makerPnl !== null,
		);
		return {
			bucket: b.label,
			nMarkets: sub.length,
			upsets: sub.filter((x) => !x.won).length,
			winRatePct: sub.length
				? Number(
						((sub.filter((x) => x.won).length / sub.length) * 100).toFixed(2),
					)
				: 0,
			takerDiagFd001: summarizeCluster(
				sub.map((x) => ({
					eventId: x.eventId,
					ret: x.takerRet,
					pnl: x.takerPnl,
				})),
			),
			makerFillRatePct: sub.length
				? Number(((mSub.length / sub.length) * 100).toFixed(1))
				: 0,
			makerStrictZeroFee: summarizeCluster(
				mSub.map((x) => ({
					eventId: x.eventId,
					ret: x.makerRet ?? 0,
					pnl: x.makerPnl ?? 0,
				})),
			),
		};
	});

	const liveQueues: Array<Record<string, unknown>> = [];
	for (const s of buildUpcomingCryptoDailySlugs(nowSec * 1000, 1)) {
		const es = await cachedFetchJson<GammaEventLike[]>(
			`https://gamma-api.polymarket.com/events?slug=${s.slug}`,
			{
				namespace: "shadow",
				cacheDir: opts.cacheDir,
				bypassCache: true,
				ttlMs: 1,
			},
		).catch((err) => {
			logNon404(`bp3.liveEvent(${s.slug})`, err);
			return [] as GammaEventLike[];
		});
		for (const m of es?.[0]?.markets ?? []) {
			const ops = parseJsonArray<string>(m.outcomePrices).map(Number);
			if (ops.length !== 2 || !Number.isFinite(ops[0])) continue;
			const p = ops[0] as number;
			const favYes = p >= 0.92;
			const favNo = p <= 0.08;
			if (!favYes && !favNo) continue;
			const toks = parseJsonArray<string>(m.clobTokenIds);
			const favTok = favYes ? toks[0] : toks[1];
			if (!favTok) continue;
			const bk = await getBook(favTok, 0, true, opts.cacheDir);
			if (!bk) continue;
			liveQueues.push({
				slug: m.slug,
				side: favYes ? "YES" : "NO",
				bestBid: bk.bestBid,
				bidQueueAheadSh: Number((bk.bids[0]?.size ?? 0).toFixed(0)),
				bestAsk: bk.bestAsk,
				askAvailSh: Number((bk.asks[0]?.size ?? 0).toFixed(0)),
				bannedGt995: (bk.bestAsk ?? bk.bestBid ?? 0) > 0.995,
			});
		}
	}

	return {
		sourceWallet: "0x20f35464cb70c0a0b1c4baa512c119875b1737f8",
		auditNote:
			"Full-book audit found 45.2% of go1000 trades >99.5c (median 99.8c) and 998/$0 unredeemed bags; strictly ban >99.5c and barrier/bucket markets.",
		windowDays: dates.length,
		totalExpiriesEvaluated: rows.length,
		byBucket: buckets,
		liveQueues,
	};
}

async function runBp4(opts: ReplicateArgs) {
	console.log("[BP4] 0xDB5 baseline active crypto passive maker check...");
	const cryptoEvs = await cachedFetchJson<GammaEventLike[]>(
		"https://gamma-api.polymarket.com/events?active=true&closed=false&tag_slug=crypto-prices&limit=40",
		{
			namespace: "rep-crypto-active",
			cacheDir: opts.cacheDir,
			ttlMs: 1_800_000,
		},
	).catch((err) => {
		logNon404("bp4.activeCryptoEvents", err);
		return [] as GammaEventLike[];
	});

	const rows: Array<
		TradeRow & { slug?: string; fills: number; pairs: number }
	> = [];
	for (const ev of Array.isArray(cryptoEvs) ? cryptoEvs : []) {
		for (const m of (ev.markets ?? []).filter(
			(x) => x.active && !x.closed && x.enableOrderBook !== false,
		)) {
			if (rows.length >= 25) break;
			const p = parseJsonArray<string>(m.outcomePrices).map(Number)[0] ?? 0;
			if (p < 0.08 || p > 0.92) continue;
			const toks = parseJsonArray<string>(m.clobTokenIds);
			if (toks.length !== 2 || !toks[0] || !m.conditionId) continue;
			const tr = await getMarketTradesV2(
				m.conditionId,
				400,
				true,
				1_800_000,
				opts.cacheDir,
			);
			if (tr.length < 60) continue;
			const sorted = tr
				.map((t) => ({
					ts: t.timestamp,
					p: t.token_id === toks[0] ? Number(t.price) : 1 - Number(t.price),
				}))
				.sort((a, b) => a.ts - b.ts);
			const book = await getBook(toks[0], 300_000, false, opts.cacheDir);
			const h = Math.max(0.01, Math.min(0.025, (book?.spread ?? 0.02) / 2));
			let qY = 0;
			let qN = 0;
			let cost = 0;
			let fills = 0;
			for (let i = 0; i < sorted.length - 10; i += 2) {
				const base = sorted[i];
				if (!base) continue;
				const ref = base.p;
				if (ref < 0.06 || ref > 0.94) continue;
				for (let j = i + 1; j < Math.min(sorted.length, i + 20); j++) {
					const pt = sorted[j];
					if (!pt) break;
					if (pt.ts - base.ts > 7200) break;
					if (pt.p < ref - h - 0.001 && qY - qN < 4) {
						qY++;
						cost += ref - h;
						fills++;
						i = j;
						break;
					}
					if (pt.p > ref + h + 0.001 && qN - qY < 4) {
						qN++;
						cost += 1 - ref - h;
						fills++;
						i = j;
						break;
					}
				}
			}
			if (fills < 4 || cost <= 0) continue;
			const pairs = Math.min(qY, qN);
			const endP = sorted.at(-1)?.p ?? 0.5;
			const pnl =
				pairs + (qY - pairs) * endP + (qN - pairs) * (1 - endP) - cost;
			rows.push({
				eventId: String(ev.id),
				slug: m.slug,
				fills,
				pairs,
				ret: pnl / cost,
				pnl,
			});
		}
	}

	return {
		sourceWallet: "0xdb5ad26b",
		auditNote:
			"Full-book audit showed >100% of resolved profit came from crypto one-touch barriers (+$40,991) while above (-$2,509) and bucket (-$5,171) lost.",
		marketsSimulated: rows.length,
		stats: summarizeCluster(rows),
	};
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			"Usage: replicate-non-rn1-archetypes.ts [--bps bp1,bp2a,bp2b,bp3,bp4] [--weather-events N] [--crypto-days N] [--out PATH] [--cache-dir PATH]",
		);
		return;
	}
	const opts = parseReplicateArgs(args);
	const nowSec = Math.floor(Date.now() / 1000);
	const report: Record<string, unknown> = {
		timestamp: new Date().toISOString(),
		bpsRun: [...opts.bps],
	};
	if (opts.bps.has("bp1"))
		report.bp1BeefSlayerWeather = await runBp1(opts, nowSec);
	if (opts.bps.has("bp2a"))
		report.bp2aPassivePairingControl = await runBp2a(opts);
	if (opts.bps.has("bp2b")) report.bp2bCrossEventParity = await runBp2b(opts);
	if (opts.bps.has("bp3"))
		report.bp3Go1000AboveOnly = await runBp3(opts, nowSec);
	if (opts.bps.has("bp4")) report.bp4Db5CryptoBaseline = await runBp4(opts);

	saveJson(opts.outPath, report);
	console.log(`[replicate-non-rn1-archetypes] Wrote ${opts.outPath}`);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main().catch((err) => {
		console.error("[replicate-non-rn1-archetypes] FAILED:", err);
		process.exit(1);
	});
}
