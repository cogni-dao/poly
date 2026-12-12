#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * market-maker broad canary read (task.1791071078, story.5036).
 * For every finished NBA moneyline or total market our wallet filled in since
 * `--since`, compare our fills with RN1's fills in the same market and mark
 * each of our fills 30 s and 60 s later. Rules and terms come from hub atom
 * market-maker-pricing-engine §Calibration:
 *   pair cost   = VWAP of BUYs on outcome A + VWAP of BUYs on outcome B
 *   pairs       = min(shares bought on A, shares bought on B)
 *   control     = RN1's BUY fills in the same market from the game's start
 *   markout(Δ)  = the outcome's price Δ after the fill minus the fill price
 *   rule 1      = our pair-weighted pair cost <= RN1's same-market pair-weighted
 *                 cost + 2 cents, over markets where both bought both outcomes
 *   rule 2      = fails only when the mean 60 s markout per fill is below
 *                 -1 cent with t >= 2
 *   first look  = 10 or more games and 150 or more fills at one planner digest
 *
 * Sources, all public and read-only (no key, no wallet, no order):
 *   - fills: Data API `/v2/activity` (type TRADE, filtered by `condition`). Never
 *     `/v2/trades` for a wallet's fills: it lists taker fills only, so a
 *     post-only maker shows none (see app/scripts/market-maker-pairs.mjs).
 *   - markouts: the market's public trade tape, `/v2/trades?condition=…&
 *     taker_only=false`. The price Δ after a fill is the last trade at or
 *     before fill + Δ on our outcome, or 1 minus the last trade on the other
 *     outcome, whichever is later. Trade prints sit at the bid or the ask, so
 *     one markout carries up to half a spread of noise; the mean over many
 *     fills does not. `/v2/prices-history` buckets are 60 s at the finest and
 *     cannot give a 30 s markout.
 *   - finished: Gamma `/markets` with `closed=true`.
 * Our wallet also copies RN1, so the read keeps only NBA moneylines and totals
 * (copy trades in those markets would show as ours; the maker refuses a market
 * where another algorithm holds a position). One planner digest per read: pass
 * `--since` at the serving build's first quote.
 *
 * Bounded: at most 40 activity pages per wallet and market and 100 trade-tape
 * pages per market (500 rows each); a truncated tape is flagged per market.
 *
 * Usage (repo root):
 *   node app/scripts/market-maker-canary-read.mjs [--wallet 0x…] [--since <unix s | ISO>]
 *     [--condition 0x…] [--json] [--fills]
 * Defaults: the candidate flagship wallet, the last 24 h.
 */

const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
/** Candidate flagship (billing account cbc751e0), the canary's quoting wallet. */
const FLAGSHIP_WALLET = "0xf710cb588758515216aed92faa0190a188ccb410";
/** RN1, the same-market control. */
const RN1_WALLET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const PAGE = 500;
const ACTIVITY_MAX_PAGES = 40;
const TAPE_MAX_PAGES = 100;
const MARKOUT_SECONDS = [30, 60];

function arg(name) {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

function parseSince(raw) {
	if (!raw) return Math.floor(Date.now() / 1000) - 24 * 3600;
	if (/^\d+$/.test(raw)) return Number(raw);
	const t = Date.parse(raw);
	if (Number.isNaN(t)) throw new Error(`bad --since: ${raw}`);
	return Math.floor(t / 1000);
}

async function getJson(url) {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${url.pathname} ${res.status}: ${await res.text()}`);
	return res.json();
}

/** BUY and SELL TRADE rows of one wallet back to `since`, optionally in one condition. */
async function fetchTrades(wallet, since, condition) {
	const out = [];
	let cursor;
	for (let page = 0; page < ACTIVITY_MAX_PAGES; page++) {
		const url = new URL("/v2/activity", DATA_API);
		url.searchParams.set("user", wallet);
		url.searchParams.set("type", "TRADE");
		url.searchParams.set("start", String(since));
		url.searchParams.set("limit", String(PAGE));
		if (condition) url.searchParams.set("condition", condition);
		if (cursor) url.searchParams.set("cursor", cursor);
		const body = await getJson(url);
		for (const t of body.data ?? []) {
			if (t.timestamp < since) return out;
			if (t.type === "TRADE") out.push(t);
		}
		if (!body.pagination?.has_more || !body.pagination?.next_cursor) break;
		cursor = body.pagination.next_cursor;
	}
	return out;
}

/** The market's trade tape back to `since`, oldest first. */
async function fetchTape(condition, since) {
	const out = [];
	let cursor;
	let truncated = true;
	for (let page = 0; page < TAPE_MAX_PAGES; page++) {
		const url = new URL("/v2/trades", DATA_API);
		url.searchParams.set("condition", condition);
		url.searchParams.set("taker_only", "false");
		url.searchParams.set("limit", String(PAGE));
		if (cursor) url.searchParams.set("cursor", cursor);
		const body = await getJson(url);
		const rows = body.data ?? [];
		out.push(...rows);
		if (rows.some((t) => t.timestamp < since)) {
			truncated = false;
			break;
		}
		if (!body.pagination?.has_more || !body.pagination?.next_cursor) {
			truncated = false;
			break;
		}
		cursor = body.pagination.next_cursor;
	}
	out.sort((a, b) => a.timestamp - b.timestamp);
	return { tape: out, truncated };
}

/** Gamma rows of these conditions that are closed. */
async function fetchClosed(conditions) {
	const closed = new Map();
	for (let i = 0; i < conditions.length; i += 50) {
		const url = new URL("/markets", GAMMA_API);
		for (const c of conditions.slice(i, i + 50)) url.searchParams.append("condition_ids", c);
		url.searchParams.set("closed", "true");
		url.searchParams.set("limit", "100");
		for (const m of await getJson(url)) closed.set(m.conditionId.toLowerCase(), m);
	}
	return closed;
}

/** NBA moneylines and totals: the canary's universe. */
export function isCanaryMarket(t) {
	const slug = t.slug ?? "";
	if (!slug.startsWith("nba-")) return false;
	return slug === t.event_slug || /-total-\d/.test(slug);
}

/** Pair accounting over BUY fills of one market. */
export function pairOf(fills) {
	const legs = new Map();
	for (const f of fills) {
		if (f.side !== "BUY") continue;
		const leg = legs.get(String(f.token_id)) ?? { shares: 0, cost: 0, fills: 0 };
		leg.shares += f.size;
		leg.cost += f.size * f.price;
		leg.fills += 1;
		legs.set(String(f.token_id), leg);
	}
	const sides = [...legs.values()];
	if (sides.length < 2) {
		return { two_sided: false, pairs: 0, pair_cost: null, legs: sides.length };
	}
	const [a, b] = sides;
	return {
		two_sided: true,
		pairs: Math.min(a.shares, b.shares),
		pair_cost: a.cost / a.shares + b.cost / b.shares,
		legs: 2,
	};
}

/**
 * The price of `tokenId` at `atSec` from the tape: the latest trade at or before
 * it on the token (price) or on the other outcome (1 − price). Null when none.
 */
export function tapePriceAt(tape, tokenId, atSec) {
	for (let i = tape.length - 1; i >= 0; i--) {
		const t = tape[i];
		if (t.timestamp > atSec) continue;
		return String(t.token_id) === String(tokenId) ? t.price : 1 - t.price;
	}
	return null;
}

function meanT(values) {
	const n = values.length;
	if (n === 0) return { n, mean: null, t: null };
	const mean = values.reduce((s, v) => s + v, 0) / n;
	if (n < 2) return { n, mean, t: null };
	const sd = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
	return { n, mean, t: sd === 0 ? null : mean / (sd / Math.sqrt(n)) };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (isMain) {
	const wallet = (arg("--wallet") ?? FLAGSHIP_WALLET).toLowerCase();
	if (!/^0x[0-9a-f]{40}$/.test(wallet)) {
		console.error("usage: market-maker-canary-read.mjs [--wallet 0x…] [--since <unix s|ISO>] [--condition 0x…] [--json] [--fills]");
		process.exit(2);
	}
	const since = parseSince(arg("--since"));
	const only = arg("--condition")?.toLowerCase();
	const ours = (await fetchTrades(wallet, since, only)).filter(isCanaryMarket);
	const byCondition = new Map();
	for (const t of ours) {
		const key = t.condition_id.toLowerCase();
		const list = byCondition.get(key) ?? [];
		list.push(t);
		byCondition.set(key, list);
	}
	const closed = await fetchClosed([...byCondition.keys()]);
	const markets = [];
	const fillLines = [];
	for (const [condition, fills] of byCondition) {
		if (!closed.has(condition)) continue; // finished markets only
		const first = Math.min(...fills.map((f) => f.timestamp));
		// RN1's in-game fills only: from the game's start (pre-game is out of scope).
		const startMs = Date.parse(closed.get(condition)?.events?.[0]?.startTime ?? "");
		const gameStart = Number.isFinite(startMs) ? Math.floor(startMs / 1000) : first - 3600;
		const rn1 = await fetchTrades(RN1_WALLET, gameStart, condition);
		const { tape, truncated } = await fetchTape(condition, first);
		const markouts = Object.fromEntries(MARKOUT_SECONDS.map((s) => [s, []]));
		for (const f of fills) {
			if (f.side !== "BUY") continue;
			const line = {
				condition_id: condition,
				slug: f.slug,
				outcome: f.outcome,
				timestamp: new Date(f.timestamp * 1000).toISOString(),
				price: f.price,
				size: f.size,
			};
			for (const s of MARKOUT_SECONDS) {
				const later = tapePriceAt(tape, f.token_id, f.timestamp + s);
				line[`markout_${s}s`] = later === null ? null : later - f.price;
				if (later !== null) markouts[s].push(later - f.price);
			}
			fillLines.push(line);
		}
		const our = pairOf(fills);
		const theirs = pairOf(rn1);
		markets.push({
			condition_id: condition,
			slug: fills[0].slug,
			event_slug: fills[0].event_slug,
			our_fills: fills.filter((f) => f.side === "BUY").length,
			our_sells: fills.filter((f) => f.side === "SELL").length,
			our_pairs: our.pairs,
			our_pair_cost: our.pair_cost,
			rn1_fills: rn1.filter((f) => f.side === "BUY").length,
			rn1_pairs: theirs.pairs,
			rn1_pair_cost: theirs.pair_cost,
			mean_markout_30s: meanT(markouts[30]).mean,
			mean_markout_60s: meanT(markouts[60]).mean,
			tape_truncated: truncated,
		});
	}
	const both = markets.filter((m) => m.our_pair_cost !== null && m.rn1_pair_cost !== null);
	const weighted = (cost, pairs) => {
		const w = both.reduce((s, m) => s + m[pairs], 0);
		return w > 0 ? both.reduce((s, m) => s + m[cost] * m[pairs], 0) / w : null;
	};
	const ourCost = weighted("our_pair_cost", "our_pairs");
	const rn1Cost = weighted("rn1_pair_cost", "rn1_pairs");
	const m30 = meanT(fillLines.map((l) => l.markout_30s).filter((v) => v !== null));
	const m60 = meanT(fillLines.map((l) => l.markout_60s).filter((v) => v !== null));
	const games = new Set(markets.map((m) => m.event_slug)).size;
	const summary = {
		wallet,
		since: new Date(since * 1000).toISOString(),
		finished_markets: markets.length,
		games,
		fills: fillLines.length,
		markets_both_two_sided: both.length,
		our_pair_weighted_cost: ourCost,
		rn1_pair_weighted_cost: rn1Cost,
		mean_markout_30s: m30.mean,
		mean_markout_60s: m60.mean,
		t_markout_60s: m60.t,
		rule1_pair_cost: ourCost === null || rn1Cost === null ? "no_data" : ourCost <= rn1Cost + 0.02 ? "pass" : "fail",
		rule2_markout: m60.mean === null ? "no_data" : m60.mean < -0.01 && m60.t !== null && m60.t <= -2 ? "fail" : "pass",
		first_look_floor_met: games >= 10 && fillLines.length >= 150,
		truncated_tapes: markets.filter((m) => m.tape_truncated).length,
	};
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify({ summary, markets, ...(process.argv.includes("--fills") ? { fills: fillLines } : {}) }, null, 2));
	} else {
		const c = (v) => (v === null ? "—" : v.toFixed(4));
		const cents = (v) => (v === null ? "—" : `${(v * 100).toFixed(2)}c`);
		const s = summary;
		console.log(`canary read ${s.wallet} since ${s.since}: ${s.games} games, ${s.finished_markets} finished markets, ${s.fills} fills (first-look floor ${s.first_look_floor_met ? "met" : "not met"}: 10 games, 150 fills)`);
		console.log(`pair-weighted pair cost: ours ${c(s.our_pair_weighted_cost)} vs RN1 ${c(s.rn1_pair_weighted_cost)} over ${s.markets_both_two_sided} markets -> rule 1 ${s.rule1_pair_cost}`);
		console.log(`mean markout: 30 s ${cents(s.mean_markout_30s)}, 60 s ${cents(s.mean_markout_60s)} (t ${s.t_markout_60s?.toFixed(2) ?? "—"}) -> rule 2 ${s.rule2_markout}${s.truncated_tapes ? `; ${s.truncated_tapes} truncated tapes` : ""}`);
		for (const m of markets) {
			console.log(`- ${m.slug}: ours ${m.our_fills} fills, ${m.our_pairs} pairs @ ${c(m.our_pair_cost)} | RN1 ${m.rn1_fills} fills, ${m.rn1_pairs} pairs @ ${c(m.rn1_pair_cost)} | markout 30 s ${cents(m.mean_markout_30s)}, 60 s ${cents(m.mean_markout_60s)}`);
		}
		if (process.argv.includes("--fills")) {
			for (const l of fillLines) {
				console.log(`  fill ${l.timestamp} ${l.slug} ${l.outcome} ${l.size}@${l.price} markout 30 s ${cents(l.markout_30s)} 60 s ${cents(l.markout_60s)}`);
			}
		}
	}
}
