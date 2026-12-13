#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * market-maker broad canary read (task.1791071078, story.5036).
 * For every finished canary market (soccer team-wins and spreads, NBA
 * moneylines and totals) our wallet filled in since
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
 *   first look  = 10 or more games and 150 or more fills at one planner identity
 *
 * Sources:
 *   - fills: Data API `/v2/activity` (type TRADE, filtered by `condition`). Never
 *     `/v2/trades` for a wallet's fills: it lists taker fills only, so a
 *     post-only maker shows none (see app/scripts/market-maker-pairs.mjs).
 *   - writer guard and planner identity: the account also runs copy targets
 *     and other algorithms, so another writer's order in a maker market would
 *     read as a maker fill. With a candidate agent key in
 *     `COGNI_NODE_API_KEY_CANDIDATE`, the read pages the account's order
 *     ledger (`/api/v1/poly/account/recent-attempts`, candidate-a, every
 *     placed attempt since `--since`, any target) and drops from the rules
 *     every market where a target other than that market's maker target placed
 *     (listed as `other_writer_markets`). It reports each market's maker
 *     algorithm version ids and config hashes. Version ids change with every
 *     build, so they identify the build, not only the planner: confirm one
 *     planner digest from the decision rows' `planner_digest` log field or the
 *     serving build before citing a read that spans builds. Without the key
 *     the guard is `unavailable` and both rules print `not_final`.
 *   - markouts: the market's public trade tape, `/v2/trades?condition=…&
 *     taker_only=false`, without our own wallet's prints. The price Δ after a
 *     fill is the VWAP of prints in fill + Δ ± 5 s (strictly after the fill),
 *     else the last print after the fill and at or before fill + Δ, else none
 *     (counted in `markouts_missing`, never as 0). A print on the other outcome
 *     counts at 1 minus its price. Prints sit at the bid and the ask, so the
 *     window VWAP approximates the mid. The session's book frames are not
 *     persisted and `/v2/prices-history` buckets are 60 s at the finest, so
 *     the public tape is the 1-s source.
 *   - finished: Gamma `/markets` with `closed=true`.
 *
 * Bounded: at most 40 activity pages per wallet and market, 100 trade-tape
 * pages per market and 20 ledger pages (500 or 200 rows each); a truncated
 * tape is flagged per market. Read-only: no wallet, no order.
 *
 * Usage (repo root):
 *   node app/scripts/market-maker-canary-read.mjs [--wallet 0x…] [--since <unix s | ISO>]
 *     [--condition 0x…] [--json] [--fills]
 * Defaults: the candidate flagship wallet and account, the last 24 h.
 */

import { createHash } from "node:crypto";

const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const LEDGER_ORIGIN = "https://poly-test.cognidao.org";
/** Candidate flagship (billing account cbc751e0), the canary's quoting wallet. */
const FLAGSHIP_WALLET = "0xf710cb588758515216aed92faa0190a188ccb410";
const FLAGSHIP_BILLING_ACCOUNT = "cbc751e0-e86f-48bb-9655-891e2be67ba5";
/** RN1, the same-market control and the flagship's copy target. */
const RN1_WALLET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
/** `app/src/shared/util/poly-target-id.ts` namespace. */
const TARGET_NAMESPACE = "e2a38b91-7b7d-5f8e-9c0d-4a1e6f8b2c3d";
const PAGE = 500;
const ACTIVITY_MAX_PAGES = 40;
const TAPE_MAX_PAGES = 100;
const LEDGER_PAGE = 200;
const LEDGER_MAX_PAGES = 20;
const MARKOUT_SECONDS = [30, 60];
const MARKOUT_WINDOW_SECONDS = 5;

/** RFC 4122 version-5 UUID, as the `uuid` package's `v5`. */
export function uuidV5(name, namespace) {
	const ns = Buffer.from(namespace.replaceAll("-", ""), "hex");
	const hash = createHash("sha1").update(ns).update(name, "utf8").digest();
	hash[6] = (hash[6] & 0x0f) | 0x50;
	hash[8] = (hash[8] & 0x3f) | 0x80;
	const hex = hash.subarray(0, 16).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Ledger target id of the copy mirror of `wallet`. */
export function copyTargetId(wallet) {
	return uuidV5(wallet.toLowerCase(), TARGET_NAMESPACE);
}

/** Ledger target id of the maker in one condition. */
export function makerTargetId(conditionId) {
	return uuidV5(`poly.market-maker:${conditionId.toLowerCase()}`, TARGET_NAMESPACE);
}

/**
 * The canary's universe: soccer "team wins" moneylines (never the draw) and
 * soccer spreads, then NBA moneylines and totals. Soccer reads from the slug
 * shape: a team-win slug is its event slug plus a team code with a "Will … win"
 * title; a spread sits under the event's `-more-markets` slug.
 */
export function isCanaryMarket(t) {
	const slug = t.slug ?? "";
	const event = t.event_slug ?? "";
	if (slug.startsWith("nba-")) return slug === event || /-total-\d/.test(slug);
	if (event.endsWith("-more-markets")) return /-spread-(home|away)-\d/.test(slug);
	return (
		slug.startsWith(`${event}-`) &&
		!slug.endsWith("-draw") &&
		/^Will .+ win/.test(t.title ?? "")
	);
}

/** The game a market belongs to (a soccer spread's `-more-markets` event is its game's). */
export function gameOf(eventSlug) {
	return (eventSlug ?? "").replace(/-more-markets$/, "");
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
 * The price of `tokenId` `deltaSec` after a fill at `fillSec`, from a tape
 * that excludes our own prints: the size-weighted price of prints in
 * `fillSec + deltaSec ± 5 s` strictly after the fill, else the last print in
 * `(fillSec, fillSec + deltaSec]`, else null. A print on the other outcome
 * counts at 1 minus its price.
 */
export function markoutPrice(tape, tokenId, fillSec, deltaSec) {
	const at = fillSec + deltaSec;
	const aligned = (t) => (String(t.token_id) === String(tokenId) ? t.price : 1 - t.price);
	let shares = 0;
	let cost = 0;
	let last = null;
	for (const t of tape) {
		if (t.timestamp <= fillSec) continue;
		if (Math.abs(t.timestamp - at) <= MARKOUT_WINDOW_SECONDS) {
			const size = t.size > 0 ? t.size : 1;
			shares += size;
			cost += size * aligned(t);
		}
		if (t.timestamp <= at && (last === null || t.timestamp >= last.timestamp)) last = t;
	}
	if (shares > 0) return cost / shares;
	return last === null ? null : aligned(last);
}

/** Mean and t statistic (mean over its standard error). */
export function meanT(values) {
	const n = values.length;
	if (n === 0) return { n, mean: null, t: null };
	const mean = values.reduce((s, v) => s + v, 0) / n;
	if (n < 2) return { n, mean, t: null };
	const sd = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
	return { n, mean, t: sd === 0 ? null : mean / (sd / Math.sqrt(n)) };
}

/**
 * The canary verdict over finished, uncontaminated markets and their fill
 * lines (`markout_30s`, `markout_60s`; null = no print).
 */
export function canaryVerdict(markets, fillLines) {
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
	return {
		games,
		finished_markets: markets.length,
		fills: fillLines.length,
		markouts_missing_60s: fillLines.filter((l) => l.markout_60s === null).length,
		markets_both_two_sided: both.length,
		our_pair_weighted_cost: ourCost,
		rn1_pair_weighted_cost: rn1Cost,
		mean_markout_30s: m30.mean,
		mean_markout_60s: m60.mean,
		t_markout_60s: m60.t,
		rule1_pair_cost:
			ourCost === null || rn1Cost === null ? "no_data" : ourCost <= rn1Cost + 0.02 ? "pass" : "fail",
		rule2_markout:
			m60.mean === null
				? "no_data"
				: m60.mean < -0.01 && m60.t !== null && m60.t <= -2
					? "fail"
					: "pass",
		first_look_floor_met: games >= 10 && fillLines.length >= 150,
	};
}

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

async function getJson(url, headers = {}) {
	const res = await fetch(url, { headers });
	if (!res.ok) throw new Error(`${url.pathname} ${res.status}: ${await res.text()}`);
	return res.json();
}

/** TRADE rows of one wallet back to `since`, optionally in one condition. */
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
		if (rows.some((t) => t.timestamp < since) || !body.pagination?.has_more || !body.pagination?.next_cursor) {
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

/**
 * Placed attempts on the flagship account since `sinceIso`, of one ledger
 * target or (targetId null) of every target; null without a key. The
 * account-wide view omits lineage, so planner identity reads per target.
 */
async function fetchPlacedAttempts(sinceIso, key, targetId = null) {
	if (!key) return null;
	const out = [];
	let cursor;
	let capturedAt;
	for (let page = 0; page < LEDGER_MAX_PAGES; page++) {
		const url = new URL("/api/v1/poly/account/recent-attempts", LEDGER_ORIGIN);
		url.searchParams.set("billing_account_id", FLAGSHIP_BILLING_ACCOUNT);
		url.searchParams.set("outcome", "placed");
		url.searchParams.set("since", sinceIso);
		if (targetId) url.searchParams.set("target_id", targetId);
		url.searchParams.set("limit", String(LEDGER_PAGE));
		if (cursor) {
			url.searchParams.set("cursor", cursor);
			url.searchParams.set("captured_at", capturedAt);
		}
		const body = await getJson(url, { authorization: `Bearer ${key}` });
		out.push(...(body.attempts ?? []));
		capturedAt ??= body.captured_at;
		if (!body.next_cursor) return out;
		cursor = body.next_cursor;
	}
	throw new Error(`ledger read exceeded ${LEDGER_MAX_PAGES} pages; narrow --since`);
}

/** The condition id of a ledger `market_id` (`prediction-market:polymarket:<id>`). */
function conditionOf(marketId) {
	return (marketId ?? "").replace(/^prediction-market:polymarket:/, "").toLowerCase();
}

/**
 * Pure: per condition, the placed attempts split into the maker's and other
 * writers'. A market with any other writer cannot be read as maker fills.
 */
export function splitWriters(attempts) {
	const byCondition = new Map();
	for (const a of attempts) {
		const condition = conditionOf(a.market_id);
		if (!condition) continue;
		const entry = byCondition.get(condition) ?? { maker: [], others: [] };
		if (a.target_id === makerTargetId(condition)) entry.maker.push(a);
		else entry.others.push(a);
		byCondition.set(condition, entry);
	}
	return byCondition;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (isMain) {
	const wallet = (arg("--wallet") ?? FLAGSHIP_WALLET).toLowerCase();
	if (!/^0x[0-9a-f]{40}$/.test(wallet)) {
		console.error("usage: market-maker-canary-read.mjs [--wallet 0x…] [--since <unix s|ISO>] [--condition 0x…] [--json] [--fills]");
		process.exit(2);
	}
	const since = parseSince(arg("--since"));
	const sinceIso = new Date(since * 1000).toISOString();
	const key = process.env.COGNI_NODE_API_KEY_CANDIDATE;
	const only = arg("--condition")?.toLowerCase();
	const ours = (await fetchTrades(wallet, since, only)).filter(isCanaryMarket);
	const byCondition = new Map();
	for (const t of ours) {
		const k = t.condition_id.toLowerCase();
		byCondition.set(k, [...(byCondition.get(k) ?? []), t]);
	}
	const closed = await fetchClosed([...byCondition.keys()]);
	const attempts = await fetchPlacedAttempts(sinceIso, key);
	const writers = attempts === null ? null : splitWriters(attempts);
	const markets = [];
	const contaminated = [];
	const fillLines = [];
	const versions = new Set();
	const configs = new Set();
	for (const [condition, fills] of byCondition) {
		if (!closed.has(condition)) continue; // finished markets only
		const slug = fills[0].slug;
		const written = writers?.get(condition);
		if (written && written.others.length > 0) {
			contaminated.push(slug);
			continue;
		}
		const makerAttempts =
			writers === null ? null : await fetchPlacedAttempts(sinceIso, key, makerTargetId(condition));
		const marketVersions = makerAttempts === null
			? null
			: [...new Set(makerAttempts.map((a) => a.algorithm?.algorithm_version_id).filter(Boolean))];
		for (const v of marketVersions ?? []) versions.add(v);
		for (const a of makerAttempts ?? []) if (a.algorithm?.config_hash) configs.add(a.algorithm.config_hash);
		const first = Math.min(...fills.map((f) => f.timestamp));
		// RN1's in-game fills only: from the game's start (pre-game is out of scope).
		const startMs = Date.parse(closed.get(condition)?.events?.[0]?.startTime ?? "");
		const gameStart = Number.isFinite(startMs) ? Math.floor(startMs / 1000) : first - 3600;
		const rn1 = await fetchTrades(RN1_WALLET, gameStart, condition);
		const { tape, truncated } = await fetchTape(condition, first);
		const others = tape.filter((t) => (t.proxy_wallet ?? "").toLowerCase() !== wallet);
		const lines = [];
		for (const f of fills) {
			if (f.side !== "BUY") continue;
			const line = {
				condition_id: condition,
				slug,
				outcome: f.outcome,
				timestamp: new Date(f.timestamp * 1000).toISOString(),
				price: f.price,
				size: f.size,
			};
			for (const s of MARKOUT_SECONDS) {
				const later = markoutPrice(others, f.token_id, f.timestamp, s);
				line[`markout_${s}s`] = later === null ? null : later - f.price;
			}
			lines.push(line);
		}
		fillLines.push(...lines);
		const our = pairOf(fills);
		const theirs = pairOf(rn1);
		markets.push({
			condition_id: condition,
			slug,
			event_slug: gameOf(fills[0].event_slug),
			algorithm_version_ids: marketVersions,
			our_fills: lines.length,
			our_sells: fills.filter((f) => f.side === "SELL").length,
			our_pairs: our.pairs,
			our_pair_cost: our.pair_cost,
			rn1_fills: rn1.filter((f) => f.side === "BUY").length,
			rn1_pairs: theirs.pairs,
			rn1_pair_cost: theirs.pair_cost,
			mean_markout_30s: meanT(lines.map((l) => l.markout_30s).filter((v) => v !== null)).mean,
			mean_markout_60s: meanT(lines.map((l) => l.markout_60s).filter((v) => v !== null)).mean,
			tape_truncated: truncated,
		});
	}
	const verdict = canaryVerdict(markets, fillLines);
	const summary = {
		wallet,
		since: sinceIso,
		...verdict,
		...(writers === null ? { rule1_pair_cost: "not_final", rule2_markout: "not_final" } : {}),
		writer_guard: writers === null ? "unavailable" : "applied",
		other_writer_markets: contaminated,
		algorithm_version_ids: writers === null ? "unavailable" : [...versions],
		config_hashes: writers === null ? "unavailable" : [...configs],
		truncated_tapes: markets.filter((m) => m.tape_truncated).length,
	};
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify({ summary, markets, ...(process.argv.includes("--fills") ? { fills: fillLines } : {}) }, null, 2));
	} else {
		const c = (v) => (v === null ? "—" : v.toFixed(4));
		const cents = (v) => (v === null ? "—" : `${(v * 100).toFixed(2)}c`);
		const s = summary;
		console.log(`canary read ${s.wallet} since ${s.since}: ${s.games} games, ${s.finished_markets} finished markets, ${s.fills} fills (first-look floor ${s.first_look_floor_met ? "met" : "not met"}: 10 games, 150 fills)`);
		const list = (v) =>
			Array.isArray(v) ? v.join(", ") || "none with lineage (confirm planner_digest from the serving build)" : v;
		console.log(`writer guard ${s.writer_guard}${s.other_writer_markets.length ? `, dropped ${s.other_writer_markets.join(", ")}` : ""}; maker algorithm versions ${list(s.algorithm_version_ids)}; config hashes ${list(s.config_hashes)}`);
		console.log(`pair-weighted pair cost: ours ${c(s.our_pair_weighted_cost)} vs RN1 ${c(s.rn1_pair_weighted_cost)} over ${s.markets_both_two_sided} markets -> rule 1 ${s.rule1_pair_cost}`);
		console.log(`mean markout: 30 s ${cents(s.mean_markout_30s)}, 60 s ${cents(s.mean_markout_60s)} (t ${s.t_markout_60s?.toFixed(2) ?? "—"}, ${s.markouts_missing_60s} fills with no print) -> rule 2 ${s.rule2_markout}${s.truncated_tapes ? `; ${s.truncated_tapes} truncated tapes` : ""}`);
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
