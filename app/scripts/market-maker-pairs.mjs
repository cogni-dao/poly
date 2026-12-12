#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * market-maker pair accounting (story.5036 slice 2, task.1791071065).
 * Reads one wallet's BUY fills from the public Data API v2 `/v2/activity` (type TRADE)
 * and reports, per condition, what the two-sided maker actually paid: matched pairs,
 * pair cost, unmatched shares. Not `/v2/trades`: it lists TAKER fills only
 * (`taker_only` defaults to true), so a post-only maker shows 0 fills there while
 * `/v2/activity` shows every one (2026-12-11: 0 vs 7 on the candidate flagship).
 * Hub atom market-maker-pricing-engine §Calibration defines the terms:
 *   pair cost      = our VWAP on outcome A + our VWAP on outcome B
 *   pairs          = min(shares bought on A, shares bought on B)
 *   unmatched      = |shares A − shares B| and its cost at the heavier side's VWAP
 * The pass rule on a window: median pair cost ≤ 0.985, unmatched cost < 20% of total.
 *
 * This is the evidence oracle for the in-repo SQL read that slice 2 adds over the
 * order ledger. Neither reports fees: Data API activity has no fee field, and live
 * CLOB order responses carry none, so live ledger rows hold fees_usdc NULL. Prove
 * "0 fees" from the CLOB trades of our own orders. It is read-only and public: no
 * key, no wallet, no order.
 *
 * Usage (repo root):
 *   node app/scripts/market-maker-pairs.mjs <wallet> [--condition 0x…] [--since <unix s | ISO>] [--json]
 * Default wallet window: fills in the last 24 h.
 */

const DATA_API = "https://data-api.polymarket.com/v2/activity";
const PAGE = 500;
const MAX_PAGES = 40;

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

/** Activity rows of type TRADE, newest first, back to `since` (unix seconds). */
async function fetchTradeActivity(wallet, since) {
	const out = [];
	let cursor;
	for (let page = 0; page < MAX_PAGES; page++) {
		const url = new URL(DATA_API);
		url.searchParams.set("user", wallet);
		url.searchParams.set("type", "TRADE");
		url.searchParams.set("start", String(since));
		url.searchParams.set("limit", String(PAGE));
		if (cursor) url.searchParams.set("cursor", cursor);
		const res = await fetch(url);
		if (!res.ok) throw new Error(`data-api ${res.status}: ${await res.text()}`);
		const body = await res.json();
		const rows = body.data ?? [];
		for (const t of rows) {
			if (t.timestamp < since) return out;
			if (t.type === "TRADE") out.push(t);
		}
		if (!body.pagination?.has_more || !body.pagination?.next_cursor) break;
		cursor = body.pagination.next_cursor;
	}
	return out;
}

function vwap(fills) {
	let shares = 0;
	let cost = 0;
	for (const f of fills) {
		shares += f.size;
		cost += f.size * f.price;
	}
	return { shares, cost, vwap: shares > 0 ? cost / shares : null };
}

/**
 * Pair accounting over `/v2/activity` rows. Only TRADE rows with side BUY count;
 * a leg is one outcome token (`token_id`).
 */
export function pairAccounting(activity) {
	const byCondition = new Map();
	for (const t of activity) {
		if (t.type !== "TRADE" || t.side !== "BUY") continue;
		const c = byCondition.get(t.condition_id) ?? { title: t.title, slug: t.slug, sides: new Map(), first: t.timestamp, last: t.timestamp };
		const key = String(t.token_id);
		const side = c.sides.get(key) ?? { outcome: t.outcome, fills: [] };
		side.fills.push(t);
		c.sides.set(key, side);
		c.first = Math.min(c.first, t.timestamp);
		c.last = Math.max(c.last, t.timestamp);
		byCondition.set(t.condition_id, c);
	}
	const rows = [];
	for (const [conditionId, c] of byCondition) {
		const legs = [...c.sides.values()].map((s) => ({ outcome: s.outcome, fills: s.fills.length, ...vwap(s.fills) }));
		legs.sort((a, b) => b.shares - a.shares);
		const [heavy, light] = [legs[0], legs[1] ?? { outcome: null, fills: 0, shares: 0, cost: 0, vwap: null }];
		const pairs = Math.min(heavy.shares, light.shares);
		const pairCost = heavy.vwap !== null && light.vwap !== null ? heavy.vwap + light.vwap : null;
		const unmatchedShares = heavy.shares - light.shares;
		const unmatchedCost = heavy.vwap !== null ? unmatchedShares * heavy.vwap : 0;
		const totalCost = heavy.cost + light.cost;
		rows.push({
			condition_id: conditionId,
			title: c.title,
			slug: c.slug,
			first_fill: new Date(c.first * 1000).toISOString(),
			last_fill: new Date(c.last * 1000).toISOString(),
			legs,
			pairs,
			pair_cost: pairCost,
			pair_edge_cents: pairCost === null ? null : (1 - pairCost) * 100,
			unmatched_shares: unmatchedShares,
			unmatched_cost: unmatchedCost,
			unmatched_share_of_cost: totalCost > 0 ? unmatchedCost / totalCost : null,
			total_cost: totalCost,
		});
	}
	rows.sort((a, b) => (a.first_fill < b.first_fill ? 1 : -1));
	const paired = rows.filter((r) => r.pair_cost !== null).map((r) => r.pair_cost).sort((a, b) => a - b);
	const summary = {
		conditions: rows.length,
		conditions_with_both_legs: paired.length,
		pairs: rows.reduce((s, r) => s + r.pairs, 0),
		median_pair_cost: paired.length ? paired[Math.floor(paired.length / 2)] : null,
		total_cost: rows.reduce((s, r) => s + r.total_cost, 0),
		unmatched_cost: rows.reduce((s, r) => s + r.unmatched_cost, 0),
	};
	summary.unmatched_share_of_cost = summary.total_cost > 0 ? summary.unmatched_cost / summary.total_cost : null;
	return { summary, rows };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (isMain) {
	const wallet = process.argv[2];
	if (!wallet || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
		console.error("usage: market-maker-pairs.mjs <wallet> [--condition 0x…] [--since <unix s|ISO>] [--json]");
		process.exit(2);
	}
	const since = parseSince(arg("--since"));
	const condition = arg("--condition")?.toLowerCase();
	const trades = (await fetchTradeActivity(wallet, since)).filter((t) => !condition || t.condition_id.toLowerCase() === condition);
	const result = pairAccounting(trades);
	result.summary.wallet = wallet.toLowerCase();
	result.summary.since = new Date(since * 1000).toISOString();
	result.summary.buy_fills = trades.filter((t) => t.side === "BUY").length;
	result.summary.sell_fills = trades.filter((t) => t.side === "SELL").length;
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		const s = result.summary;
		console.log(`wallet ${s.wallet} since ${s.since}: ${s.buy_fills} BUY fills, ${s.sell_fills} SELL fills, ${s.conditions} conditions, ${s.conditions_with_both_legs} with both legs`);
		console.log(`pairs ${s.pairs}  median pair cost ${s.median_pair_cost ?? "—"}  total cost ${s.total_cost.toFixed(2)}  unmatched ${s.unmatched_cost.toFixed(2)} (${s.unmatched_share_of_cost === null ? "—" : (s.unmatched_share_of_cost * 100).toFixed(0) + "%"})`);
		for (const r of result.rows) {
			const legs = r.legs.map((l) => `${l.outcome}: ${l.shares} sh @ ${l.vwap?.toFixed(3)} (${l.fills} fills)`).join(" | ");
			console.log(`- ${r.slug ?? r.condition_id} pairs=${r.pairs} pair_cost=${r.pair_cost?.toFixed(3) ?? "—"} unmatched=${r.unmatched_shares} sh ${legs}`);
		}
	}
}
