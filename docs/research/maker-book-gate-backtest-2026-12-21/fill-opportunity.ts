#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * B-series (task.1791071222, PREREGISTRATION addendum 1): every taker print in
 * the captures that would fill production's one-tick-under-fair bid, scored at
 * 60 s and 300 s mid markout, with and without each candidate leg gate read on
 * the book 1,000 ms before the print. Stdout only. CHOOSES; never judges.
 *
 *   pnpm exec tsx docs/research/maker-book-gate-backtest-2026-12-21/fill-opportunity.ts <captureDir>
 */

import { createReadStream, readdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import {
	type CaptureHeader,
	finishCapture,
	parseCaptureLine,
	type ReplayEvent,
} from "../../../scripts/quant/planner-replay-lib";

const LAG_MS = 1_000;
const HORIZONS = [60_000, 300_000] as const;
/** Addendum 3: one fill per leg per 5 s (the planner cycle). DEDUPE=0 reproduces results-b1.txt. */
const DEDUPE = process.env.DEDUPE !== "0";
const DEDUPE_MS = 5_000;
/** K4 (addendum 2): PRICE=ceil rounds the bid toward the touch; default floor is production. */
const ROUND = process.env.PRICE === "ceil" ? Math.ceil : Math.floor;

interface Snap {
	t: number;
	bb: number;
	bbSz: number;
	ba: number;
	baSz: number;
	mid: number;
	sizeAt: Map<number, number>;
}

interface Opp {
	event: string;
	token: string;
	split: "FIT" | "TEST";
	t: number;
	q: number;
	spreadTicks: number;
	imb: number;
	down: number;
	touch: number;
	through: boolean;
	mk: (number | null)[];
}

type Gate = (o: Opp) => boolean; // true = withhold
const GATES: Record<string, Gate | null> = {
	P: null,
	"K1 imb<0.2": (o) => o.imb < 0.2,
	"K1 imb<0.33": (o) => o.imb < 0.33,
	"K1 imb<0.5": (o) => o.imb < 0.5,
	"K2 down>=0.5t": (o) => o.down >= 0.5 - 1e-9,
	"K2 down>=1t": (o) => o.down >= 1 - 1e-9,
	"K3 touch<50": (o) => o.touch < 50,
	"K3 touch<200": (o) => o.touch < 200,
	"K3 touch<1000": (o) => o.touch < 1000,
};

async function load(file: string) {
	let header: CaptureHeader | null = null;
	const events: ReplayEvent[] = [];
	for await (const line of createInterface({
		input: createReadStream(file),
		crlfDelay: Infinity,
	})) {
		if (line === "") continue;
		const r = parseCaptureLine(line);
		if (r.header) header = r.header;
		for (const e of r.events) events.push(e);
	}
	if (!header) throw new Error(`${file}: no header`);
	return finishCapture(header, events);
}

function lastAtOrBefore<T extends { t: number }>(xs: T[], t: number): T | null {
	let lo = 0;
	let hi = xs.length - 1;
	let ans: T | null = null;
	while (lo <= hi) {
		const m = (lo + hi) >> 1;
		const x = xs[m] as T;
		if (x.t <= t) {
			ans = x;
			lo = m + 1;
		} else hi = m - 1;
	}
	return ans;
}

async function oneCapture(file: string): Promise<Opp[]> {
	const cap = await load(file);
	const split: "FIT" | "TEST" = file.endsWith("-b.jsonl") ? "TEST" : "FIT";
	const other = new Map<string, string>();
	const condOf = new Map<string, string>();
	for (const m of cap.header.markets) {
		const [a, b] = m.tokenIds as [string, string];
		other.set(a, b);
		other.set(b, a);
		condOf.set(a, m.conditionId);
		condOf.set(b, m.conditionId);
	}
	const bids = new Map<string, Map<number, number>>();
	const asks = new Map<string, Map<number, number>>();
	const snaps = new Map<string, Snap[]>();
	const tick = new Map<string, number>();
	const live = new Map<string, boolean>();
	const prints: { t: number; token: string; price: number; size: number }[] =
		[];
	const snap = (token: string, t: number) => {
		const b = bids.get(token);
		const a = asks.get(token);
		if (!b || !a || b.size === 0 || a.size === 0) return;
		const bb = Math.max(...b.keys());
		const ba = Math.min(...a.keys());
		if (!(ba > bb)) return;
		const s = snaps.get(token) ?? [];
		s.push({
			t,
			bb,
			bbSz: b.get(bb) ?? 0,
			ba,
			baSz: a.get(ba) ?? 0,
			mid: (bb + ba) / 2,
			sizeAt: new Map(b),
		});
		snaps.set(token, s);
	};
	for (const e of cap.events) {
		if (e.kind === "meta") tick.set(e.conditionId, e.tickSize);
		else if (e.kind === "game")
			live.set(
				e.conditionId,
				e.ended !== true &&
					(e.live || (e.startedAtMs !== null && e.startedAtMs <= e.t)),
			);
		else if (e.kind === "book") {
			bids.set(e.tokenId, new Map(e.bids.map((l) => [l.price, l.size])));
			asks.set(e.tokenId, new Map(e.asks.map((l) => [l.price, l.size])));
			snap(e.tokenId, e.t);
		} else if (e.kind === "change") {
			const side = (e.side === "BUY" ? bids : asks).get(e.tokenId);
			if (!side) continue;
			if (e.size > 0) side.set(e.price, e.size);
			else side.delete(e.price);
			snap(e.tokenId, e.t);
		} else if (e.kind === "gap") {
			bids.clear();
			asks.clear();
		} else if (e.kind === "trade") {
			const cond = condOf.get(e.tokenId);
			if (!cond || live.get(cond) !== true) continue;
			if (e.side === "SELL")
				prints.push({ t: e.t, token: e.tokenId, price: e.price, size: e.size });
			else {
				const o = other.get(e.tokenId) as string;
				prints.push({
					t: e.t,
					token: o,
					price: Math.round((1 - e.price) * 1000) / 1000,
					size: e.size,
				});
			}
		}
	}
	const endMs = cap.events.length
		? (cap.events[cap.events.length - 1] as ReplayEvent).t
		: 0;
	const out: Opp[] = [];
	for (const p of prints) {
		const s = snaps.get(p.token) ?? [];
		const lag = lastAtOrBefore(s, p.t - LAG_MS);
		if (!lag) continue;
		const ts = tick.get(condOf.get(p.token) as string) ?? 0.01;
		const scale = Math.round(1 / ts);
		const spreadTicks = Math.round((lag.ba - lag.bb) * scale);
		if (lag.mid < 0.2 || lag.mid > 0.8 || lag.ba - lag.bb > 0.1 + 1e-9)
			continue;
		const q =
			ROUND(lag.mid * scale - 1 + (ROUND === Math.ceil ? -1e-6 : 1e-6)) / scale;
		if (q >= lag.ba - 1e-9 || q <= 0) continue;
		const through = p.price < q - 1e-9;
		const atLevel =
			Math.abs(p.price - q) < 1e-9 &&
			p.size > (lag.sizeAt.get(Math.round(q * 1000) / 1000) ?? 0);
		if (!through && !atLevel) continue;
		// 5 s history before the lagged instant for the downtick gate
		const hist = s
			.filter((x) => x.t <= lag.t && x.t > lag.t - 5_000)
			.map((x) => x.mid)
			.sort((a, b) => a - b);
		const k = Math.floor(hist.length / 2);
		const med =
			hist.length >= 3
				? hist.length % 2
					? (hist[k] as number)
					: ((hist[k - 1] as number) + (hist[k] as number)) / 2
				: lag.mid;
		out.push({
			event: cap.header.eventSlug,
			token: p.token,
			split,
			t: p.t,
			q,
			spreadTicks,
			imb: lag.bbSz / (lag.bbSz + lag.baSz),
			down: (med - lag.mid) * scale,
			touch: lag.bbSz,
			through,
			mk: HORIZONS.map((h) => {
				if (p.t + h > endMs) return null;
				const m = lastAtOrBefore(s, p.t + h);
				return m ? 100 * (m.mid - q) : null;
			}),
		});
	}
	// Addendum 3 (review of PR #664): a resting 5-share bid fills once. Keep the
	// first opportunity per leg and drop later ones within DEDUPE_MS, so one sweep
	// (several prints, or a SELL on A plus the mirrored BUY on B) counts once.
	const lastKept = new Map<string, number>();
	return out.filter((o) => {
		const prev = lastKept.get(o.token);
		if (DEDUPE && prev !== undefined && o.t - prev < DEDUPE_MS) return false;
		lastKept.set(o.token, o.t);
		return true;
	});
}

function stats(xs: Opp[], h: 0 | 1) {
	const v = xs.filter((o) => o.mk[h] !== null);
	const mean = v.length
		? v.reduce((a, o) => a + (o.mk[h] as number), 0) / v.length
		: NaN;
	const by = new Map<string, number[]>();
	for (const o of v)
		by.set(o.event, [...(by.get(o.event) ?? []), o.mk[h] as number]);
	const em = [...by.values()].map(
		(a) => a.reduce((x, y) => x + y, 0) / a.length,
	);
	const m = em.length ? em.reduce((a, b) => a + b, 0) / em.length : NaN;
	const sd =
		em.length > 1
			? Math.sqrt(em.reduce((a, b) => a + (b - m) ** 2, 0) / (em.length - 1))
			: NaN;
	return {
		n: v.length,
		mean,
		events: em.length,
		em: m,
		t: m / (sd / Math.sqrt(em.length)),
		by,
	};
}

async function main() {
	const dir = process.argv[2];
	if (!dir) throw new Error("usage: fill-opportunity.ts <captureDir>");
	const all: Opp[] = [];
	for (const f of readdirSync(dir)
		.filter((x) => x.endsWith(".jsonl"))
		.sort()) {
		all.push(...(await oneCapture(path.join(dir, f))));
		console.error(`read ${f}`);
	}
	const fmt = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "–");
	console.log(
		`B-SERIES: CHOOSES AN EXPERIMENT, NEVER JUDGES A PRESET (bid rounding ${process.env.PRICE === "ceil" ? "ceil (K4)" : "floor (production)"}; ${DEDUPE ? "one fill per leg per 5 s" : "every print, no dedupe"})`,
	);
	for (const split of ["FIT", "TEST"] as const) {
		const s = all.filter((o) => o.split === split);
		const base = s.length;
		console.log(
			`\n== ${split}: gate | fills kept (share) | 60s c/sh (n) | 300s c/sh (n) | 300s by event (t, events) | withheld fills 300s`,
		);
		for (const [name, g] of Object.entries(GATES)) {
			const kept = g ? s.filter((o) => !g(o)) : s;
			const dropped = g ? s.filter((o) => g(o)) : [];
			const a = stats(kept, 0);
			const b = stats(kept, 1);
			const d = stats(dropped, 1);
			console.log(
				`${name.padEnd(15)} | ${String(kept.length).padStart(4)} (${(kept.length / base).toFixed(2)}) | ${fmt(a.mean).padStart(6)} (${a.n}) | ${fmt(b.mean).padStart(6)} (${b.n}) | ${fmt(b.em)} (t ${fmt(b.t)}, ${b.events}) | ${fmt(d.mean)} (${d.n})`,
			);
		}
		for (const [name, g] of Object.entries(GATES)) {
			if (!g) continue;
			const kept = s.filter((o) => !g(o));
			const ev = [...new Set(s.map((o) => o.event))];
			const diffs = ev.map((e) => {
				const pe = stats(
					s.filter((o) => o.event === e),
					1,
				);
				const ke = stats(
					kept.filter((o) => o.event === e),
					1,
				);
				return `${e.replace("-2026-12-21", "")} ${fmt(ke.mean - pe.mean)}`;
			});
			console.log(`  ${name} minus P at 300s by event: ${diffs.join("; ")}`);
		}
		const p = stats(s, 1);
		console.log(
			`  P per event 300s: ${[...p.by.entries()].map(([e, v]) => `${e.replace("-2026-12-21", "")} ${fmt(v.reduce((x, y) => x + y, 0) / v.length)} (${v.length})`).join("; ")}`,
		);
		const thr = s.filter((o) => o.through);
		console.log(
			`  descriptive: through-prints ${thr.length} 300s ${fmt(stats(thr, 1).mean)}; at-level ${s.length - thr.length} 300s ${fmt(
				stats(
					s.filter((o) => !o.through),
					1,
				).mean,
			)}; spread 1 tick ${s.filter((o) => o.spreadTicks === 1).length} 300s ${fmt(
				stats(
					s.filter((o) => o.spreadTicks === 1),
					1,
				).mean,
			)}; spread >=2 ${s.filter((o) => o.spreadTicks >= 2).length} 300s ${fmt(
				stats(
					s.filter((o) => o.spreadTicks >= 2),
					1,
				).mean,
			)}`,
		);
	}
}

main().catch((e: unknown) => {
	console.error(e);
	process.exit(1);
});
