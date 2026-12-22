#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Book-state gate backtest (task.1791071222). Runs the real planner through
 * runReplay over recorded games, with one candidate leg-withhold rule wrapped
 * around its output, and prints pooled and per-event markout for production's
 * config and each candidate. Stdout only. A backtest CHOOSES; it never judges.
 *
 *   pnpm exec tsx docs/research/maker-book-gate-backtest-2026-12-21/backtest.ts <captureDir>
 */

import { createReadStream, readdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { hashCanonical } from "../../../app/src/features/algorithms/contract";
import { MarketMakerConfigSchema } from "../../../app/src/features/algorithms/market-maker/definition";
import {
	type MarketMakerCancel,
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerPlan,
	type MarketMakerTokenFacts,
	marketMakerGameStateKey,
	planTwoSidedQuotes,
} from "../../../app/src/features/algorithms/market-maker/planner/plan";
import { MARKET_MAKER_REFERENCE_CONFIG } from "../../../app/src/features/algorithms/market-maker/presets";
import {
	type Capture,
	type CaptureHeader,
	DEFAULT_REPLAY_OPTIONS,
	finishCapture,
	parseCaptureLine,
	type ReplayEvent,
	type ReplayFill,
	runReplay,
} from "../../../scripts/quant/planner-replay-lib";

type Gate = (t: MarketMakerTokenFacts, scale: number) => boolean; // true = withhold

const P: MarketMakerConfig = MarketMakerConfigSchema.parse({
	...MARKET_MAKER_REFERENCE_CONFIG,
	minHalfSpreadCents: 1,
	pairSum: 0.98,
	maxHedgePairSum: 0.05,
	maxUnhedgedCostUsd: 2,
	inventoryCapShares: 5,
}) as MarketMakerConfig;
const U: MarketMakerConfig = {
	...P,
	inventoryCapShares: 1000,
	maxUnhedgedCostUsd: 1000,
	marketCapUsd: 10000,
};

const imbalance = (t: MarketMakerTokenFacts): number | null => {
	const b = t.book;
	if (!b || b.bestBidShares === null || b.bestAskShares === null) return null;
	const s = b.bestBidShares + b.bestAskShares;
	return s > 0 ? b.bestBidShares / s : null;
};
const downticks = (t: MarketMakerTokenFacts, scale: number): number => {
	const b = t.book;
	const h = t.bookHistory ?? [];
	if (!b || b.bestBid === null || b.bestAsk === null || h.length < 3) return 0;
	const mids = h.map((f) => (f.bestBid + f.bestAsk) / 2).sort((x, y) => x - y);
	const k = Math.floor(mids.length / 2);
	const med =
		mids.length % 2
			? (mids[k] as number)
			: ((mids[k - 1] as number) + (mids[k] as number)) / 2;
	return (med - (b.bestBid + b.bestAsk) / 2) * scale;
};

const CANDIDATES: Record<string, Gate | null> = {
	P: null,
	"K1 imb<0.2": (t) => (imbalance(t) ?? 1) < 0.2,
	"K1 imb<0.33": (t) => (imbalance(t) ?? 1) < 0.33,
	"K1 imb<0.5": (t) => (imbalance(t) ?? 1) < 0.5,
	"K2 down>=0.5t": (t, s) => downticks(t, s) >= 0.5 - 1e-9,
	"K2 down>=1t": (t, s) => downticks(t, s) >= 1 - 1e-9,
	"K3 touch<50": (t) => (t.book?.bestBidShares ?? 0) < 50,
	"K3 touch<200": (t) => (t.book?.bestBidShares ?? 0) < 200,
	"K3 touch<1000": (t) => (t.book?.bestBidShares ?? 0) < 1000,
};

function gated(gate: Gate | null) {
	return (
		input: MarketMakerInput,
		config: MarketMakerConfig,
	): MarketMakerPlan => {
		const plan = planTwoSidedQuotes(input, config);
		if (!gate || plan.takes.length > 0 || plan.quotes.length === 0) return plan;
		const scale = Math.round(1 / (input.tokens[0]?.metadata?.tickSize ?? 0.01));
		const withheld = new Set(
			input.tokens.filter((t) => gate(t, scale)).map((t) => t.tokenId),
		);
		if (withheld.size === 0) return plan;
		const cancelled = new Set(plan.cancels.map((c) => c.orderId));
		const extra: MarketMakerCancel[] = input.ownOrders
			.filter((o) => withheld.has(o.tokenId) && !cancelled.has(o.orderId))
			.map((o) => ({
				orderId: o.orderId,
				tokenId: o.tokenId,
				level: o.level,
				reason: "stale_bid",
			}));
		return {
			...plan,
			quotes: plan.quotes.filter((q) => !withheld.has(q.tokenId)),
			intents: plan.intents.filter((q) => !withheld.has(q.tokenId)),
			cancels: [...plan.cancels, ...extra],
		};
	};
}

async function readCapture(file: string): Promise<Capture> {
	let header: CaptureHeader | null = null;
	const events: ReplayEvent[] = [];
	const rl = createInterface({
		input: createReadStream(file),
		crlfDelay: Infinity,
	});
	for await (const line of rl) {
		if (line === "") continue;
		const r = parseCaptureLine(line);
		if (r.header) header = r.header;
		for (const e of r.events) events.push(e);
	}
	if (!header) throw new Error(`${file}: no header`);
	return finishCapture(header, events);
}

type Row = { fills: (ReplayFill & { event: string; split: string })[] };

function summarize(fills: Row["fills"], h: 0 | 1) {
	const xs = fills.filter(
		(f) => f.markoutCents[h] !== null && f.markoutCents[h] !== undefined,
	);
	const sh = xs.reduce((a, f) => a + f.shares, 0);
	const pooled =
		sh > 0
			? xs.reduce((a, f) => a + f.shares * (f.markoutCents[h] as number), 0) /
				sh
			: NaN;
	const byEvent = new Map<string, number[]>();
	for (const f of xs) {
		const v = byEvent.get(f.event) ?? [];
		v.push(f.markoutCents[h] as number);
		byEvent.set(f.event, v);
	}
	const em = [...byEvent.values()].map(
		(v) => v.reduce((a, b) => a + b, 0) / v.length,
	);
	const m = em.length ? em.reduce((a, b) => a + b, 0) / em.length : NaN;
	const sd =
		em.length > 1
			? Math.sqrt(em.reduce((a, b) => a + (b - m) ** 2, 0) / (em.length - 1))
			: NaN;
	return {
		n: xs.length,
		pooled,
		events: em.length,
		eventMean: m,
		t: m / (sd / Math.sqrt(em.length)),
	};
}

async function main(): Promise<void> {
	const dir = process.argv[2];
	if (!dir) throw new Error("usage: backtest.ts <captureDir>");
	const files = readdirSync(dir)
		.filter((f) => f.endsWith(".jsonl"))
		.sort();
	console.log("BACKTEST: CHOOSES AN EXPERIMENT, NEVER JUDGES A PRESET");
	console.log(`P hash ${hashCanonical(P)}`);
	const regimes = { P, U } as const;
	const out = new Map<string, Row>();
	for (const file of files) {
		const cap = await readCapture(path.join(dir, file));
		const split = file.endsWith("-b.jsonl") ? "TEST" : "FIT";
		for (const [rn, cfg] of Object.entries(regimes))
			for (const [cn, gate] of Object.entries(CANDIDATES)) {
				const r = runReplay(
					cap,
					cfg,
					{ plan: gated(gate), gameStateKey: marketMakerGameStateKey },
					DEFAULT_REPLAY_OPTIONS,
				);
				const key = `${rn}|${cn}`;
				const row = out.get(key) ?? { fills: [] };
				for (const f of r.fills)
					row.fills.push({ ...f, event: cap.header.eventSlug, split });
				out.set(key, row);
			}
		console.error(`replayed ${file}`);
	}
	const fmt = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "–");
	for (const split of ["FIT", "TEST"]) {
		console.log(
			`\n== ${split}: regime | candidate | fills | 60s pooled c/sh (n) | 300s pooled c/sh (n) | 300s by event mean (t, events)`,
		);
		for (const [key, row] of out) {
			const fs = row.fills.filter((f) => f.split === split);
			const a = summarize(fs, 0);
			const b = summarize(fs, 1);
			console.log(
				`${key.padEnd(20)} | ${String(fs.length).padStart(4)} | ${fmt(a.pooled).padStart(6)} (${a.n}) | ${fmt(b.pooled).padStart(6)} (${b.n}) | ${fmt(b.eventMean)} (t ${fmt(b.t)}, ${b.events})`,
			);
		}
		for (const key of ["U|P"]) {
			const fs = (out.get(key)?.fills ?? []).filter((f) => f.split === split);
			const ev = [...new Set(fs.map((f) => f.event))];
			console.log(
				`  ${key} per event 300s: ${ev
					.map(
						(e) =>
							`${e} ${fmt(
								summarize(
									fs.filter((f) => f.event === e),
									1,
								).pooled,
							)} (${fs.filter((f) => f.event === e).length})`,
					)
					.join("; ")}`,
			);
		}
	}
}

main().catch((e: unknown) => {
	console.error(e);
	process.exit(1);
});
