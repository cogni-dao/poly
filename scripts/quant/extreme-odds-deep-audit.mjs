#!/usr/bin/env node
/**
 * Extreme-Odds Deep PIT Audit & Peak-EV-vs-Price Sweep (story.5064).
 * Zero external dependencies, ZERO HTTP calls — reads cached Stage A/B JSON & raw trades.
 *
 * Computes:
 *  - Cent-by-cent (1c..20c) standing pre-placed limit-bid Peak-EV-vs-Price curves
 *  - Multi-rung standing ladders (6+9, 9+12, 8+10+12, 10+15)
 *  - PIT elapsed-minute & estRem curves vs ex-post look-ahead clock
 *  - 3 Trap Audits: reactive adverse selection, leaky lifetime vol vs PIT pre-t0/pre-game vol,
 *    lastNonExtremeTradeTs vs closedSec
 *  - Full PIT segmented scorecard (geography/league, structure, pre-game prob, UTC session, drop speed)
 *  - Inverse favorite-fade (91c..95c) execution test with live fee 0.05*p*(1-p)
 *  - 832-market Soccer Draw census (all draws + strictly non-overlapping OOS draws + Disc/Hold)
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const HOLDOUT_CUTOFF_SEC = Date.parse("2026-12-19T14:53:32Z") / 1000;
const TAKER_FEE_RATE = 0.05;

const EXP_MIN = {
	soccer: 115,
	nba: 150,
	"cbb/cwbb": 135,
	"basketball-other": 130,
	football: 195,
	hockey: 165,
	"tennis-itf": 110,
	"tennis-atp": 140,
	"tennis-wta": 120,
	"tennis-other": 120,
	esports: 120,
	cricket: 240,
	darts: 60,
	"mma-boxing": 60,
	"table-tennis": 40,
	rugby: 110,
	volleyball: 105,
	chess: 240,
};

const SOCCER_PREFIXES = new Set([
	"epl",
	"ucl",
	"uel",
	"uecl",
	"sea",
	"bun",
	"fl1",
	"lal",
	"mls",
	"spl",
	"tur2",
	"gre1",
	"tha1",
	"ere",
	"por",
	"arg",
	"bra",
	"mex",
	"aus",
	"jpn",
	"kor",
	"sau",
	"sco",
	"bel",
	"aut",
	"sui",
	"den",
	"nor",
	"swe",
	"pol",
	"cze",
	"cro",
	"srb",
	"ukr",
	"isr",
	"egy",
	"mar",
	"rsa",
	"ind",
	"chn",
	"idn1",
	"serc",
	"uae1",
	"nls",
	"wsl2",
	"bl3",
	"es3",
	"pt2",
	"ja3",
	"chl2",
	"aze1",
	"aze2",
	"uzb1",
	"ecu1",
	"ven1",
	"bol1",
	"tpe1",
	"cafcl",
]);

const EU_TOP_SOCCER = new Set([
	"premier-league-2025",
	"la-liga-2025",
	"bundesliga-2025",
	"serie-a-2025",
	"ligue-1-2025",
	"champions-league",
	"europa-league",
	"europa-conference-league",
	"efl-championship",
	"bundesliga-2",
	"copa-del-rey",
	"eredivisie",
	"primeira-liga",
	"epl",
	"lal",
	"bun",
	"sea",
	"fl1",
	"ucl",
	"uel",
	"uecl",
	"ere",
	"por",
	"efl",
]);

const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

function normSport(m) {
	const sp = String(m.sport || "").toLowerCase();
	const lg = String(m.league || "").toLowerCase();
	const pfx = String(m.eventSlug || m.slug || "")
		.toLowerCase()
		.split("-")[0];
	if (lg === "itf" || pfx === "itf") return "tennis-itf";
	if (lg === "atp" || pfx === "atp") return "tennis-atp";
	if (lg === "wta" || pfx === "wta") return "tennis-wta";
	if (sp === "tennis") return "tennis-other";
	if (lg === "nba" || lg === "nba-2026" || pfx === "nba") return "nba";
	if (["cbb", "cwbb", "ncaa-cbb"].includes(lg) || ["cbb", "cwbb"].includes(pfx))
		return "cbb/cwbb";
	if (sp === "basketball") return "basketball-other";
	if (sp === "soccer" || SOCCER_PREFIXES.has(lg) || SOCCER_PREFIXES.has(pfx))
		return "soccer";
	if (["nfl", "cfb"].includes(lg) || ["nfl", "cfb"].includes(pfx) || sp === "football")
		return "football";
	if (["nhl", "khl", "shl", "ahl", "cehl-2026"].includes(lg) || sp === "hockey")
		return "hockey";
	if (
		["cs2", "lol", "dota2", "val", "cod", "rl", "sc2", "r6", "counter-strike", "dota-2", "call-of-duty"].includes(lg) ||
		["cs2", "lol", "dota2", "val"].includes(pfx) ||
		sp === "esports"
	)
		return "esports";
	if (sp === "cricket" || lg === "cricket") return "cricket";
	if (sp === "chess" || lg.includes("chess") || pfx === "chess") return "chess";
	if (sp === "darts" || lg === "darts" || pfx === "darts" || lg === "pdcdarts" || lg === "modus")
		return "darts";
	if (sp === "table-tennis") return "table-tennis";
	if (sp === "mma-boxing" || lg === "zuffa" || lg === "ufc") return "mma-boxing";
	return sp || lg || "other";
}

function geoBucket(m, sp) {
	const lg = String(m.league || "").toLowerCase();
	const pfx = String(m.eventSlug || m.slug || "")
		.toLowerCase()
		.split("-")[0];
	if (["nba", "cbb/cwbb", "football", "hockey"].includes(sp)) return "US-major";
	if (EU_TOP_SOCCER.has(lg) || EU_TOP_SOCCER.has(pfx)) return "EU-top-soccer";
	if (sp === "soccer") {
		if (
			["saudi-professional-league", "tur-2025", "tur2", "gre1", "isr", "uae1"].includes(lg) ||
			["spl", "tur2", "gre1", "sau", "uae1"].includes(pfx)
		)
			return "MENA/SE-EU-soccer";
		if (
			["idn1-games", "japan-j-league", "tha1-games", "tha1", "aus", "kor", "chn", "indian-super-league"].includes(lg) ||
			["idn1", "tha1", "jpn", "kor", "aus"].includes(pfx)
		)
			return "APAC-soccer";
		if (
			["arg", "bra", "mex", "serc-games", "primera-a", "ecu1-games", "ven1-games"].includes(lg) ||
			["arg", "bra", "mex", "serc"].includes(pfx)
		)
			return "LATAM-soccer";
		return "Other-soccer";
	}
	if (sp.startsWith("tennis")) return sp;
	return sp;
}

function isDrawMarket(m) {
	const slug = String(m.slug || "").toLowerCase();
	const q = String(m.question || m.title || "").toLowerCase();
	return slug.endsWith("-draw") || /\bend in a draw\b|\bdraw\b/.test(q);
}

function loadRawTrades(tradesDir, cid) {
	const fp = path.join(tradesDir, `${String(cid).toLowerCase()}.json`);
	if (!fs.existsSync(fp)) return null;
	try {
		const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
		const arr = Array.isArray(raw) ? raw : raw.data || [];
		const out = [];
		for (const tr of arr) {
			const t = Number(tr.t);
			const oi = Number(tr.oi);
			const p = Number(tr.p);
			const sz = Number(tr.sz);
			if (!Number.isFinite(t) || !Number.isFinite(p) || (oi !== 0 && oi !== 1)) continue;
			const p0 = oi === 0 ? p : 1 - p;
			if (p0 < 0 || p0 > 1) continue;
			out.push({ t, p0, usd: Number.isFinite(sz) ? sz * p : 0 });
		}
		out.sort((a, b) => a.t - b.t);
		return out;
	} catch {
		return null;
	}
}

function eventStats(items, bidPrice, totalEligibleOpps = null) {
	const n = items.length;
	if (n === 0) {
		return {
			n: 0,
			events: 0,
			wins: 0,
			eligibleOpps: totalEligibleOpps,
			fillRate: totalEligibleOpps ? 0 : null,
			winRate: null,
			roi: null,
			evPerOpp: totalEligibleOpps ? 0 : null,
			avgPnlPer10Fill: null,
			avgPnlPer10Opp: totalEligibleOpps ? 0 : null,
			tStat: null,
			exBest3Roi: null,
		};
	}
	let wins = 0;
	let sumRet = 0;
	const rets = [];
	const evMap = new Map();
	for (const it of items) {
		wins += it.won;
		const ret = it.ret !== undefined ? it.ret : it.won / bidPrice - 1;
		sumRet += ret;
		rets.push(ret);
		evMap.set(it.ev, (evMap.get(it.ev) || 0) + ret);
	}
	const roi = sumRet / n;
	const evVals = [...evMap.values()];
	const K = evVals.length;
	const meanEv = evVals.reduce((a, b) => a + b, 0) / K;
	const variance = K > 1 ? evVals.reduce((a, b) => a + (b - meanEv) ** 2, 0) / (K - 1) : 0;
	const tStat = variance > 0 ? (meanEv * K) / Math.sqrt(K * variance) : 0;
	const sorted = rets.slice().sort((a, b) => b - a);
	const exBest3Roi = n > 3 ? sorted.slice(3).reduce((a, b) => a + b, 0) / (n - 3) : null;
	const fillRate = totalEligibleOpps && totalEligibleOpps > 0 ? n / totalEligibleOpps : null;
	const evPerOpp = fillRate !== null ? roi * fillRate : null;
	return {
		n,
		events: K,
		wins,
		eligibleOpps: totalEligibleOpps,
		fillRate: fillRate !== null ? r4(fillRate) : null,
		winRate: r4(wins / n),
		roi: r4(roi),
		evPerOpp: evPerOpp !== null ? r4(evPerOpp) : null,
		avgPnlPer10Fill: r2(roi * 10),
		avgPnlPer10Opp: evPerOpp !== null ? r2(evPerOpp * 10) : null,
		tStat: r2(tStat),
		exBest3Roi: exBest3Roi !== null ? r4(exBest3Roi) : null,
	};
}

/**
 * Scan one market's raw trades to extract first touch (<=p) & first strict-through (<p)
 * timestamps for every integer cent p in [0.01 .. 0.20] while a time gate holds.
 */
function prepareMarketEntry(m, tradesDir, extraMeta = {}) {
	if (m.isCaseStudy || !m.closed || (m.winner !== 0 && m.winner !== 1)) return null;
	if (!Number.isFinite(m.gameStartSec) || !Number.isFinite(m.closedSec)) return null;
	const sp = normSport(m);
	const geo = geoBucket(m, sp);
	const mt = String(m.sportsMarketType || "").toLowerCase();
	const draw = isDrawMarket(m);
	const isUS = ["nba", "cbb/cwbb", "football", "hockey"].includes(sp);
	const expMin = EXP_MIN[sp] || 150;
	const split = m.closedSec >= HOLDOUT_CUTOFF_SEC ? "hold" : "disc";
	const ev = m.eventSlug || m.conditionId;
	const lifeVol = Number(m.volumeUsd || 0);
	const trades = loadRawTrades(tradesDir, m.conditionId);
	if (!trades || trades.length === 0) return null;

	// Pre-game anchor: last trade <= gameStartSec, else Stage A pregameP0
	let pg0 = null;
	let preGameVol = 0;
	for (const tr of trades) {
		if (tr.t <= m.gameStartSec) {
			pg0 = tr.p0;
			preGameVol += tr.usd;
		} else break;
	}
	if (pg0 === null && typeof m.stageA?.pregameP0 === "number") {
		pg0 = m.stageA.pregameP0;
	}

	// Cumulative trade volume prefix for O(log n) PIT volume queries
	const liveTrades = [];
	let cumVol = preGameVol;
	for (const tr of trades) {
		if (tr.t <= m.gameStartSec) continue;
		cumVol += tr.usd;
		liveTrades.push({ t: tr.t, p0: tr.p0, cumVol });
	}
	if (liveTrades.length === 0) return null;

	// Compute first touch (<= bid) and first strict-through (< bid) per side & per cent 1..20
	// Also store the exact cumVol and elapsedMin / estRem / minsToClose at that print!
	const sideTouch = [new Array(21).fill(null), new Array(21).fill(null)];
	const sideThrough = [new Array(21).fill(null), new Array(21).fill(null)];
	for (const lt of liveTrades) {
		const elapsedMin = (lt.t - m.gameStartSec) / 60;
		const estRem = Math.max(0, 1 - elapsedMin / expMin);
		const minsToClose = (m.closedSec - lt.t) / 60;
		const p1 = 1 - lt.p0;
		for (let c = 1; c <= 20; c++) {
			const bp = c / 100;
			if (!sideTouch[0][c] && lt.p0 <= bp) {
				sideTouch[0][c] = { t: lt.t, elapsedMin, estRem, minsToClose, preCutVol: lt.cumVol, utcHour: new Date(lt.t * 1000).getUTCHours() };
			}
			if (!sideThrough[0][c] && lt.p0 < bp) {
				sideThrough[0][c] = { t: lt.t, elapsedMin, estRem, minsToClose, preCutVol: lt.cumVol, utcHour: new Date(lt.t * 1000).getUTCHours() };
			}
			if (!sideTouch[1][c] && p1 <= bp) {
				sideTouch[1][c] = { t: lt.t, elapsedMin, estRem, minsToClose, preCutVol: lt.cumVol, utcHour: new Date(lt.t * 1000).getUTCHours() };
			}
			if (!sideThrough[1][c] && p1 < bp) {
				sideThrough[1][c] = { t: lt.t, elapsedMin, estRem, minsToClose, preCutVol: lt.cumVol, utcHour: new Date(lt.t * 1000).getUTCHours() };
			}
		}
	}

	const lastNonExtremeTs = m.stageB?.lastNonExtremeTradeTs ?? m.stageA?.lastNonExtremeTs ?? null;

	return {
		cid: m.conditionId.toLowerCase(),
		slug: m.slug,
		ev,
		sp,
		geo,
		mt,
		draw,
		isUS,
		negRisk: Boolean(m.negRisk),
		lifeVol,
		preGameVol,
		pg0,
		winner: m.winner,
		closedSec: m.closedSec,
		gameStartSec: m.gameStartSec,
		expMin,
		split,
		lastNonExtremeTs,
		truncated: Boolean(m.stageB?.tradesTruncated),
		liveTrades,
		sideTouch,
		sideThrough,
		...extraMeta,
	};
}

/**
 * Evaluate a fixed standing limit bid at integer cent `c` (1..20) on prepared markets.
 * A side is eligible if `pg >= minPg` (default max(0.05, bid+0.03) so we rest BEFORE a drop)
 * AND `filter(m, side, pg)` passes. Fill occurs iff the side trades `< bid` (strict) or `<= bid` (touch)
 * while `timeCheck(hit, m)` holds. First-side-only per market if both sides ever qualify!
 */
function evalStandingCent(prepared, c, opts = {}) {
	const bp = c / 100;
	const strict = opts.strict !== false;
	const minPgDefault = opts.minPg ?? Math.max(0.12, bp + 0.03);
	const maxPg = opts.maxPg ?? 1.01;

	const eligAll = [];
	const eligDisc = [];
	const eligHold = [];
	const fillsAll = [];
	const fillsDisc = [];
	const fillsHold = [];

	for (const pm of prepared) {
		if (opts.marketFilter && !opts.marketFilter(pm)) continue;
		const eligibleSides = [];
		const filledSides = [];
		for (const side of opts.sides || [0, 1]) {
			const pg = pm.pg0 === null ? null : side === 0 ? pm.pg0 : 1 - pm.pg0;
			if (opts.requirePg !== false && (pg === null || pg < minPgDefault || pg >= maxPg)) continue;
			if (opts.sideFilter && !opts.sideFilter(pm, side, pg)) continue;
			eligibleSides.push(side);
			const h = (strict ? pm.sideThrough : pm.sideTouch)[side][c];
			if (!h) continue;
			if (opts.timeCheck && !opts.timeCheck(h, pm)) continue;
			if (opts.hitFilter && !opts.hitFilter(h, pm, pg)) continue;
			filledSides.push({
				side,
				pg,
				h,
				won: (side === 0 ? pm.winner === 0 : pm.winner === 1) ? 1 : 0,
				ev: pm.ev,
			});
		}
		if (eligibleSides.length === 0) continue;
		eligAll.push(pm);
		if (pm.split === "disc") eligDisc.push(pm);
		else eligHold.push(pm);

		if (filledSides.length > 0) {
			filledSides.sort((a, b) => a.h.t - b.h.t);
			const chosen = filledSides[0]; // first-side-only
			fillsAll.push(chosen);
			if (pm.split === "disc") fillsDisc.push(chosen);
			else fillsHold.push(chosen);
		}
	}

	return {
		bidCents: c,
		bidPrice: bp,
		all: eventStats(fillsAll, bp, eligAll.length),
		disc: eventStats(fillsDisc, bp, eligDisc.length),
		hold: eventStats(fillsHold, bp, eligHold.length),
	};
}

/**
 * Evaluate a multi-rung standing ladder (e.g. [6, 9] or [8, 10, 12]) with equal USD per rung.
 * Each filled rung buys $1/K notional at its own cent price; unfilled rungs return $1/K cash (0 PnL).
 * Reports blended ROI on *filled capital*, EV per eligible opportunity (on full $1 allocation),
 * and avg PnL per $10 allocated / per $10 filled!
 */
function evalStandingLadder(prepared, cents, opts = {}) {
	const strict = opts.strict !== false;
	const maxC = Math.max(...cents);
	const minPgDefault = opts.minPg ?? Math.max(0.12, maxC / 100 + 0.03);
	const maxPg = opts.maxPg ?? 1.01;
	const w = 1 / cents.length;

	const tally = {
		all: { elig: 0, filled: [], filledOpps: [] },
		disc: { elig: 0, filled: [], filledOpps: [] },
		hold: { elig: 0, filled: [], filledOpps: [] },
	};

	for (const pm of prepared) {
		if (opts.marketFilter && !opts.marketFilter(pm)) continue;
		const eligSides = [];
		const sideFills = [];
		for (const side of opts.sides || [0, 1]) {
			const pg = pm.pg0 === null ? null : side === 0 ? pm.pg0 : 1 - pm.pg0;
			if (opts.requirePg !== false && (pg === null || pg < minPgDefault || pg >= maxPg)) continue;
			if (opts.sideFilter && !opts.sideFilter(pm, side, pg)) continue;
			eligSides.push(side);
			let firstT = Infinity;
			let cost = 0;
			let payoff = 0;
			const won = (side === 0 ? pm.winner === 0 : pm.winner === 1) ? 1 : 0;
			let rungsFilled = 0;
			for (const c of cents) {
				const h = (strict ? pm.sideThrough : pm.sideTouch)[side][c];
				if (!h) continue;
				if (opts.timeCheck && !opts.timeCheck(h, pm)) continue;
				rungsFilled++;
				firstT = Math.min(firstT, h.t);
				cost += w;
				payoff += won ? w / (c / 100) : 0;
			}
			if (rungsFilled > 0) {
				sideFills.push({ side, firstT, cost, payoff, won, rungsFilled, ev: pm.ev });
			}
		}
		if (eligSides.length === 0) continue;
		tally.all.elig++;
		tally[pm.split].elig++;
		if (sideFills.length > 0) {
			sideFills.sort((a, b) => a.firstT - b.firstT);
			const chosen = sideFills[0];
			tally.all.filled.push(chosen);
			tally[pm.split].filled.push(chosen);
		}
	}

	function sumLadder(b) {
		const n = b.filled.length;
		if (n === 0) return { n: 0, elig: b.elig, fillRate: 0, wins: 0, winRate: null, avgRungs: null, roiFilled: null, evPerOpp: 0, avgPnl10Filled: null, avgPnl10Opp: 0, tStat: null };
		let sumCost = 0;
		let sumPnl = 0;
		let wins = 0;
		let sumRungs = 0;
		const evMap = new Map();
		for (const x of b.filled) {
			const pnl = x.payoff - x.cost;
			sumCost += x.cost;
			sumPnl += pnl;
			wins += x.won;
			sumRungs += x.rungsFilled;
			evMap.set(x.ev, (evMap.get(x.ev) || 0) + pnl);
		}
		const roiFilled = sumPnl / sumCost;
		const evPerOpp = b.elig > 0 ? sumPnl / b.elig : 0;
		const evVals = [...evMap.values()];
		const K = evVals.length;
		const meanEv = evVals.reduce((a, c) => a + c, 0) / K;
		const vr = K > 1 ? evVals.reduce((a, c) => a + (c - meanEv) ** 2, 0) / (K - 1) : 0;
		const tStat = vr > 0 ? (meanEv * K) / Math.sqrt(K * vr) : 0;
		return {
			n,
			events: K,
			elig: b.elig,
			fillRate: r4(n / Math.max(1, b.elig)),
			wins,
			winRate: r4(wins / n),
			avgRungs: r2(sumRungs / n),
			roiFilled: r4(roiFilled),
			evPerOpp: r4(evPerOpp),
			avgPnl10Filled: r2(roiFilled * 10),
			avgPnl10Opp: r2(evPerOpp * 10),
			tStat: r2(tStat),
		};
	}

	return {
		ladder: cents.map((c) => `${c}c`).join("+"),
		rungs: cents,
		all: sumLadder(tally.all),
		disc: sumLadder(tally.disc),
		hold: sumLadder(tally.hold),
	};
}

function simFavoriteFade(prepared, favThresh, delaySec, extraSlip, minElapsedFrac) {
	const taker = { disc: [], hold: [] };
	const maker = { disc: [], hold: [] };
	for (const pm of prepared) {
		let trigger = null;
		for (const lt of pm.liveTrades) {
			const elapsedFrac = (lt.t - pm.gameStartSec) / 60 / pm.expMin;
			if (elapsedFrac < minElapsedFrac) continue;
			if (lt.p0 >= favThresh && lt.p0 < 0.995) {
				trigger = { side: 0, t0: lt.t, pFav0: lt.p0 };
				break;
			}
			if (1 - lt.p0 >= favThresh && 1 - lt.p0 < 0.995) {
				trigger = { side: 1, t0: lt.t, pFav0: 1 - lt.p0 };
				break;
			}
		}
		if (!trigger) continue;
		const favWon = (trigger.side === 0 ? pm.winner === 0 : pm.winner === 1) ? 1 : 0;
		const tEntry = trigger.t0 + delaySec;

		for (const lt of pm.liveTrades) {
			if (lt.t < tEntry) continue;
			const pf = trigger.side === 0 ? lt.p0 : 1 - lt.p0;
			if (pf >= 0.995) break;
			const execP = Math.min(0.999, pf + extraSlip);
			const fee = TAKER_FEE_RATE * execP * (1 - execP);
			const cost = execP + fee;
			if (cost < 1) taker[pm.split].push({ ev: pm.ev, ret: favWon / cost - 1, won: favWon, cost });
			break;
		}
		for (const lt of pm.liveTrades) {
			if (lt.t < tEntry) continue;
			const pf = trigger.side === 0 ? lt.p0 : 1 - lt.p0;
			if (pf < trigger.pFav0) {
				maker[pm.split].push({ ev: pm.ev, ret: favWon / trigger.pFav0 - 1, won: favWon, cost: trigger.pFav0 });
				break;
			}
		}
	}
	const stat = (arr) => {
		if (!arr.length) return { n: 0, wins: 0, winRate: null, avgCost: null, roi: null, tStat: null };
		const s = eventStats(arr, 1);
		return {
			n: s.n,
			wins: s.wins,
			winRate: s.winRate,
			avgCost: r4(arr.reduce((a, x) => a + x.cost, 0) / arr.length),
			roi: s.roi,
			avgPnlPer10Fill: s.avgPnlPer10Fill,
			tStat: s.tStat,
		};
	};
	return {
		favThresh,
		minElapsedFrac,
		takerAll: stat([...taker.disc, ...taker.hold]),
		takerHold: stat(taker.hold),
		makerAll: stat([...maker.disc, ...maker.hold]),
		makerHold: stat(maker.hold),
	};
}

export function runDeepAudit({
	datasetPath = ".context/tmp/extreme-odds-cache/dataset.json",
	drawCensusPath = ".context/tmp/extreme-odds-cache/soccer-draws-census.json",
	tradesDir = ".context/tmp/extreme-odds-cache/raw/trades",
} = {}) {
	const t0 = Date.now();
	const ds = JSON.parse(fs.readFileSync(datasetPath, "utf8"));
	const baseCids = new Set();
	const prepared = [];
	for (const m of ds.markets) {
		if (m.isCaseStudy || !m.closed) continue;
		baseCids.add(String(m.conditionId).toLowerCase());
		const pm = prepareMarketEntry(m, tradesDir, { inBaseSample: true });
		if (pm) prepared.push(pm);
	}

	// Load 832-market Soccer Draw census (zero overlap check vs original 3,200!)
	let drawMeta = null;
	const preparedDraws = [];
	if (drawCensusPath && fs.existsSync(drawCensusPath)) {
		const drawDs = JSON.parse(fs.readFileSync(drawCensusPath, "utf8"));
		drawMeta = {
			totalInCensus: drawDs.markets.length,
			stageAOk: drawDs.meta?.stageAStats?.ok ?? 0,
			stageBEligible: drawDs.meta?.stageBStats?.eligible ?? 0,
			stageBOk: drawDs.meta?.stageBStats?.ok ?? 0,
			apiRequests: drawDs.meta?.apiStats?.requests ?? 0,
			http429: drawDs.meta?.apiStats?.http429 ?? 0,
			errors:
				(drawDs.meta?.apiStats?.http5xx ?? 0) +
				(drawDs.meta?.apiStats?.http4xx ?? 0) +
				(drawDs.meta?.apiStats?.netErrors ?? 0),
		};
		let excludedNonSoccer = 0;
		for (const m of drawDs.markets) {
			if (["cricket", "chess"].includes(normSport(m))) {
				excludedNonSoccer++;
				continue; // exclude cricket and chess draws so census is pure soccer draws
			}
			const cid = String(m.conditionId).toLowerCase();
			const pm = prepareMarketEntry(m, tradesDir, { inBaseSample: baseCids.has(cid) });
			if (pm) preparedDraws.push(pm);
		}
		drawMeta.excludedNonSoccer = excludedNonSoccer;
		drawMeta.pureSoccerInCensus = drawMeta.totalInCensus - excludedNonSoccer;
		drawMeta.preparedWithStageBTrades = preparedDraws.length;
		drawMeta.overlapWithBase = preparedDraws.filter((x) => x.inBaseSample).length;
		drawMeta.nonOverlapOos = preparedDraws.filter((x) => !x.inBaseSample).length;
	}

	// 1. Standing bid PIT Time Curve at 6c, 9c, 12c
	const timeCurveDefs = [
		{ key: "0-15m", fn: (h) => h.elapsedMin >= 0 && h.elapsedMin < 15 },
		{ key: "15-30m", fn: (h) => h.elapsedMin >= 15 && h.elapsedMin < 30 },
		{ key: "30-60m", fn: (h) => h.elapsedMin >= 30 && h.elapsedMin < 60 },
		{ key: "60-90m", fn: (h) => h.elapsedMin >= 60 && h.elapsedMin < 90 },
		{ key: "90-120m", fn: (h) => h.elapsedMin >= 90 && h.elapsedMin < 120 },
		{ key: ">120m", fn: (h) => h.elapsedMin >= 120 },
		{ key: "estRem>=75%", fn: (h) => h.estRem >= 0.75 },
		{ key: "estRem 50-75%", fn: (h) => h.estRem >= 0.5 && h.estRem < 0.75 },
		{ key: "estRem 25-50%", fn: (h) => h.estRem >= 0.25 && h.estRem < 0.5 },
		{ key: "estRem <25%", fn: (h) => h.estRem < 0.25 },
		{ key: "EX-POST close>=60m", fn: (h) => h.minsToClose >= 60, exPost: true },
		{ key: "EX-POST lastNonExt>=60m", fn: (h, pm) => pm.lastNonExtremeTs !== null && (pm.lastNonExtremeTs - h.t) / 60 >= 60, exPost: true },
	];
	const timeCurves = {};
	for (const c of [6, 9, 12]) {
		timeCurves[`${c}c`] = timeCurveDefs.map((tc) => ({
			bucket: tc.key,
			exPost: Boolean(tc.exPost),
			...evalStandingCent(prepared, c, { timeCheck: tc.fn, strict: true }),
		}));
	}

	// 2. Peak-EV-vs-Price Sweep (1c..20c) across 5 regimes
	const cents = Array.from({ length: 20 }, (_, i) => i + 1);
	const regimes = [
		{ id: "unfiltered_all", label: "Unfiltered All Live", pool: prepared, opts: {} },
		{ id: "pit_rem75_all", label: "All Sports · PIT estRem >= 75%", pool: prepared, opts: { timeCheck: (h) => h.estRem >= 0.75 } },
		{ id: "pit_rem75_non_us_ml", label: "Non-US Moneyline · PIT estRem >= 75%", pool: prepared, opts: { marketFilter: (pm) => pm.mt === "moneyline" && !pm.isUS, timeCheck: (h) => h.estRem >= 0.75 } },
		{ id: "heavy_fav_ge65_rem50", label: "Heavy Fav (pg>=65%) · PIT estRem >= 50%", pool: prepared, opts: { minPg: 0.65, timeCheck: (h) => h.estRem >= 0.5 } },
		{ id: "soccer_draw_census_rem50", label: "Soccer DRAW Census · PIT estRem >= 50%", pool: preparedDraws, opts: { sides: [0], timeCheck: (h) => h.estRem >= 0.5 } },
		{ id: "soccer_draw_oos_rem50", label: "Soccer DRAW Non-Overlap OOS · rem >= 50%", pool: preparedDraws.filter((x) => !x.inBaseSample), opts: { sides: [0], timeCheck: (h) => h.estRem >= 0.5 } },
	];
	const peakEvCurves = {};
	const ladderScorecards = {};
	const LADDER_SETS = [[6, 9], [9, 12], [8, 10, 12], [10, 15], [12, 16]];
	for (const rg of regimes) {
		peakEvCurves[rg.id] = {
			label: rg.label,
			poolSize: rg.pool.length,
			strict: cents.map((c) => evalStandingCent(rg.pool, c, { ...rg.opts, strict: true })),
			touch: cents.map((c) => evalStandingCent(rg.pool, c, { ...rg.opts, strict: false })),
		};
		ladderScorecards[rg.id] = LADDER_SETS.map((ls) => evalStandingLadder(rg.pool, ls, { ...rg.opts, strict: true }));
	}

	// 3. Volume Look-Ahead Trap Audit (9c & 12c, rem>=50% & rem>=75%)
	const volAudit = {};
	for (const c of [9, 12]) {
		const baseRem50 = [];
		for (const pm of prepared) {
			const cands = [];
			for (const side of [0, 1]) {
				const pg = pm.pg0 === null ? null : side === 0 ? pm.pg0 : 1 - pm.pg0;
				if (pg === null || pg < Math.max(0.12, c / 100 + 0.03)) continue;
				const h = pm.sideThrough[side][c];
				if (!h || h.estRem < 0.5) continue;
				cands.push({ won: (side === 0 ? pm.winner === 0 : pm.winner === 1) ? 1 : 0, ev: pm.ev, split: pm.split, lifeVol: pm.lifeVol, preGameVol: pm.preGameVol, preCutVol: h.preCutVol, postCutVol: Math.max(0, pm.lifeVol - h.preCutVol), estRem: h.estRem });
			}
			if (cands.length) {
				cands.sort((a, b) => a.preCutVol - b.preCutVol);
				baseRem50.push(cands[0]);
			}
		}
		const med = (arr, fn) => {
			const v = arr.map(fn).sort((a, b) => a - b);
			return v.length ? r2(v[Math.floor(v.length / 2)]) : null;
		};
		const wins = baseRem50.filter((x) => x.won === 1);
		const losses = baseRem50.filter((x) => x.won === 0);
		volAudit[`${c}c`] = {
			winnersMedian: { n: wins.length, lifeVol: med(wins, (x) => x.lifeVol), preGameVol: med(wins, (x) => x.preGameVol), preCutVol: med(wins, (x) => x.preCutVol), postCutVol: med(wins, (x) => x.postCutVol) },
			losersMedian: { n: losses.length, lifeVol: med(losses, (x) => x.lifeVol), preGameVol: med(losses, (x) => x.preGameVol), preCutVol: med(losses, (x) => x.preCutVol), postCutVol: med(losses, (x) => x.postCutVol) },
			comparisons: [
				{ label: "[LEAKY] Lifetime vol >= $25k (rem>=50%)", fn: (x) => x.lifeVol >= 25000 },
				{ label: "[PIT] Pre-t0 vol >= $25k (rem>=50%)", fn: (x) => x.preCutVol >= 25000 },
				{ label: "[PIT] Pre-t0 vol >= $10k (rem>=50%)", fn: (x) => x.preCutVol >= 10000 },
				{ label: "[PIT] Pre-game vol >= $5k (rem>=50%)", fn: (x) => x.preGameVol >= 5000 },
				{ label: "[PIT] Pre-game vol >= $1k (rem>=50%)", fn: (x) => x.preGameVol >= 1000 },
				{ label: "[LEAKY] Lifetime vol >= $25k (rem>=75%)", fn: (x) => x.lifeVol >= 25000 && x.estRem >= 0.75 },
				{ label: "[PIT] Pre-t0 vol >= $10k (rem>=75%)", fn: (x) => x.preCutVol >= 10000 && x.estRem >= 0.75 },
				{ label: "[PIT] Pre-t0 vol >= $5k (rem>=75%)", fn: (x) => x.preCutVol >= 5000 && x.estRem >= 0.75 },
				{ label: "[PIT] Pre-game vol >= $2k (rem>=75%)", fn: (x) => x.preGameVol >= 2000 && x.estRem >= 0.75 },
			].map((row) => {
				const sub = baseRem50.filter(row.fn);
				return {
					label: row.label,
					all: eventStats(sub, c / 100),
					disc: eventStats(sub.filter((x) => x.split === "disc"), c / 100),
					hold: eventStats(sub.filter((x) => x.split === "hold"), c / 100),
				};
			}),
		};
	}

	// 4. Full PIT Segmented Scorecard at 9c & 12c (estRem >= 50%, started >= bid+3c)
	const segScorecards = {};
	for (const c of [9, 12, 6]) {
		const geoList = ["US-major", "EU-top-soccer", "MENA/SE-EU-soccer", "APAC-soccer", "LATAM-soccer", "Other-soccer", "esports", "tennis-atp", "tennis-itf", "basketball-other", "cricket"];
		const structDefs = [
			{ key: "2-way moneyline", fn: (pm) => pm.mt === "moneyline" && !pm.negRisk },
			{ key: "3-way negRisk", fn: (pm) => pm.mt === "moneyline" && pm.negRisk },
			{ key: "Soccer DRAW (base)", fn: (pm) => pm.draw },
			{ key: "Soccer non-draw 3-way", fn: (pm) => pm.mt === "moneyline" && pm.negRisk && !pm.draw },
			{ key: "spreads", fn: (pm) => pm.mt === "spreads" },
			{ key: "totals", fn: (pm) => pm.mt === "totals" },
		];
		const pgDefs = [
			{ key: "0.12-0.25", lo: 0.12, hi: 0.25 },
			{ key: "0.25-0.35", lo: 0.25, hi: 0.35 },
			{ key: "0.35-0.50", lo: 0.35, hi: 0.5 },
			{ key: "0.50-0.65", lo: 0.5, hi: 0.65 },
			{ key: ">=0.65", lo: 0.65, hi: 1.01 },
		];
		const sessionDefs = [
			{ key: "US prime (UTC 22-05)", fn: (h) => h.utcHour >= 22 || h.utcHour < 5 },
			{ key: "EU prime (UTC 12-21)", fn: (h) => h.utcHour >= 12 && h.utcHour < 22 },
			{ key: "APAC (UTC 05-12)", fn: (h) => h.utcHour >= 5 && h.utcHour < 12 },
		];
		segScorecards[`${c}c`] = {
			byGeo: geoList.map((g) => ({ key: g, ...evalStandingCent(prepared, c, { marketFilter: (pm) => pm.geo === g, timeCheck: (h) => h.estRem >= 0.5 }) })).filter((x) => x.all.n >= 5),
			byStructure: structDefs.map((s) => ({ key: s.key, ...evalStandingCent(prepared, c, { marketFilter: s.fn, timeCheck: (h) => h.estRem >= 0.5 }) })).filter((x) => x.all.n >= 5),
			byPregame: pgDefs.map((b) => ({ key: b.key, ...evalStandingCent(prepared, c, { minPg: b.lo, maxPg: b.hi, timeCheck: (h) => h.estRem >= 0.5 }) })),
			bySession: sessionDefs.map((s) => ({ key: s.key, ...evalStandingCent(prepared, c, { timeCheck: (h) => h.estRem >= 0.5 && s.fn(h) }) })),
		};
	}

	// 5. Soccer Draw Census Deep Breakdown
	let soccerDrawCensus = null;
	if (drawMeta && preparedDraws.length > 0) {
		const nonOverlap = preparedDraws.filter((x) => !x.inBaseSample);
		const evalDrawSlice = (name, pool, opts) => ({
			name,
			c09: evalStandingCent(pool, 9, { sides: [0], ...opts }),
			c12: evalStandingCent(pool, 12, { sides: [0], ...opts }),
			c15: evalStandingCent(pool, 15, { sides: [0], ...opts }),
			c06: evalStandingCent(pool, 6, { sides: [0], ...opts }),
		});
		soccerDrawCensus = {
			meta: drawMeta,
			slices: [
				evalDrawSlice("All Pure Soccer Draws · rem>=50%", preparedDraws, { timeCheck: (h) => h.estRem >= 0.5 }),
				evalDrawSlice("All Pure Soccer Draws · rem>=75%", preparedDraws, { timeCheck: (h) => h.estRem >= 0.75 }),
				evalDrawSlice("Non-Overlap OOS Draws · rem>=50%", nonOverlap, { timeCheck: (h) => h.estRem >= 0.5 }),
				evalDrawSlice("Non-Overlap OOS Draws · rem>=75%", nonOverlap, { timeCheck: (h) => h.estRem >= 0.75 }),
				evalDrawSlice("Base-Sample Draws · rem>=50%", preparedDraws.filter((x) => x.inBaseSample), { timeCheck: (h) => h.estRem >= 0.5 }),
				evalDrawSlice("Draws · EU-top-soccer · rem>=50%", preparedDraws.filter((x) => x.geo === "EU-top-soccer"), { timeCheck: (h) => h.estRem >= 0.5 }),
				evalDrawSlice("Draws · Non-EU-top soccer · rem>=50%", preparedDraws.filter((x) => x.geo !== "EU-top-soccer"), { timeCheck: (h) => h.estRem >= 0.5 }),
				evalDrawSlice("Draws · pre-game >= 25% · rem>=50%", preparedDraws, { minPg: 0.25, timeCheck: (h) => h.estRem >= 0.5 }),
				evalDrawSlice("Draws · pre-game < 25% · rem>=50%", preparedDraws, { maxPg: 0.25, timeCheck: (h) => h.estRem >= 0.5 }),
				evalDrawSlice("Draws · PIT pre-game vol >= $1k · rem>=50%", preparedDraws.filter((x) => x.preGameVol >= 1000), { timeCheck: (h) => h.estRem >= 0.5 }),
			],
		};
	}

	// 6. Inverse Favorite-Fade Execution Test
	const favoriteFade = [
		simFavoriteFade(prepared, 0.91, 30, 0.005, 0.0),
		simFavoriteFade(prepared, 0.91, 30, 0.005, 0.5),
		simFavoriteFade(prepared, 0.94, 30, 0.005, 0.0),
		simFavoriteFade(prepared, 0.94, 30, 0.005, 0.5),
		simFavoriteFade(prepared, 0.95, 30, 0.005, 0.5),
	];

	// 7. Exact Market Entry Criteria & Thresholds Scorecard (Discovery-selected peak vs Holdout!)
	function pickPeak(curveArr, minFillN = 20) {
		const eligible = curveArr.filter((x) => x.disc.n >= minFillN && x.disc.evPerOpp !== null);
		if (eligible.length === 0) return curveArr.find((x) => x.bidCents === 9) || null;
		return eligible.slice().sort((a, b) => (b.disc.evPerOpp ?? -99) - (a.disc.evPerOpp ?? -99))[0];
	}
	const entryCriteriaTable = [
		{
			regimeId: "soccer_draw_census_rem50",
			name: "Soccer DRAW Early Collapse",
			filters: "negRisk soccer draw, tok0 (Draw YES), PIT estRem >= 50%, pre-game >= bid+3¢",
			peakDisc: pickPeak(peakEvCurves.soccer_draw_census_rem50.strict, 20),
			at09: peakEvCurves.soccer_draw_census_rem50.strict.find((x) => x.bidCents === 9),
			at12: peakEvCurves.soccer_draw_census_rem50.strict.find((x) => x.bidCents === 12),
			nonOverlapOos09: peakEvCurves.soccer_draw_oos_rem50.strict.find((x) => x.bidCents === 9),
			nonOverlapOos12: peakEvCurves.soccer_draw_oos_rem50.strict.find((x) => x.bidCents === 12),
		},
		{
			regimeId: "heavy_fav_ge65_rem50",
			name: "Heavy Pre-Game Favorite Early Collapse",
			filters: "All binary sports, pre-game prob >= 65%, PIT estRem >= 50%",
			peakDisc: pickPeak(peakEvCurves.heavy_fav_ge65_rem50.strict, 10),
			at09: peakEvCurves.heavy_fav_ge65_rem50.strict.find((x) => x.bidCents === 9),
			at12: peakEvCurves.heavy_fav_ge65_rem50.strict.find((x) => x.bidCents === 12),
		},
		{
			regimeId: "pit_rem75_non_us_ml",
			name: "Non-US Moneyline Early Panic",
			filters: "moneyline, exclude US-major (NBA/CBB/NFL/NHL), PIT estRem >= 75%, pre-game >= bid+3¢",
			peakDisc: pickPeak(peakEvCurves.pit_rem75_non_us_ml.strict, 30),
			at09: peakEvCurves.pit_rem75_non_us_ml.strict.find((x) => x.bidCents === 9),
			at12: peakEvCurves.pit_rem75_non_us_ml.strict.find((x) => x.bidCents === 12),
		},
	];

	return {
		generatedAt: new Date().toISOString(),
		elapsedSec: r2((Date.now() - t0) / 1000),
		basePreparedMarkets: prepared.length,
		holdoutCutoffIso: new Date(HOLDOUT_CUTOFF_SEC * 1000).toISOString(),
		timeCurves,
		peakEvCurves,
		ladderScorecards,
		volAudit,
		segScorecards,
		soccerDrawCensus,
		favoriteFade,
		entryCriteriaTable,
	};
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
	const res = runDeepAudit();
	console.log(`[deep-audit] base=${res.basePreparedMarkets}, draws=${res.soccerDrawCensus?.meta?.preparedWithStageBTrades ?? 0}, elapsed=${res.elapsedSec}s`);
	if (res.soccerDrawCensus) {
		console.log("\n=== 832 SOCCER DRAW CENSUS ===");
		console.log(JSON.stringify(res.soccerDrawCensus.meta, null, 2));
		for (const sl of res.soccerDrawCensus.slices) {
			const fmt = (x) => (x.all.n ? `${x.all.wins}/${x.all.n} (${(x.all.winRate * 100).toFixed(1)}%, ROI ${(x.all.roi * 100).toFixed(1)}%, t=${x.all.tStat}, H:${x.hold.wins}/${x.hold.n} ${(x.hold.roi !== null ? x.hold.roi * 100 : 0).toFixed(1)}%)` : "0/0");
			console.log(`  ${sl.name.padEnd(42)} | 9c: ${fmt(sl.c09)} | 12c: ${fmt(sl.c12)}`);
		}
	}
	console.log("\n=== PEAK EV VS PRICE (STRICT<, Discovery peak) ===");
	for (const ec of res.entryCriteriaTable) {
		const p = ec.peakDisc;
		console.log(`  ${ec.name}: discPeak=${p?.bidCents}c (D:${p?.disc.wins}/${p?.disc.n} ROI=${((p?.disc.roi??0)*100).toFixed(1)}% EV/opp=${((p?.disc.evPerOpp??0)*100).toFixed(2)}% | H:${p?.hold.wins}/${p?.hold.n} ROI=${((p?.hold.roi??0)*100).toFixed(1)}% t=${p?.all.tStat})`);
	}
}
