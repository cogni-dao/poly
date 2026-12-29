#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/shadow-non-sports-flb.ts
 * Purpose: Read-only live shadow collector for H9b non-sports scheduled-expiry favorite-longshot temperature scaling (`p_hat = sigmoid(slopeB * logit(mid))`) focused on econ_finance and politics.
 * Scope: Standalone CLI under scripts/quant/ only; logs passive $0-fee maker edge and diagnostic taker edge to JSONL without placing orders.
 * Invariants: Default `--categories` is `econ_finance,politics` (weather excluded); enforces ethics blocklist and sports exclusion; `slopeB = 1.14` is frozen from the H9b dev split; makers pay $0 while taker EV is diagnostic only.
 * Side-effects: Performs read-only GET requests to Polymarket Gamma/CLOB APIs and appends JSONL rows to `--out`.
 * Links: https://poly.cognidao.org/work/items/spike.5045, https://poly.cognidao.org/knowledge/scheduled-expiry-flb-edge
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	appendJsonl,
	classifyNonSportsCategory,
	computeTakerFeePerShare,
	DEFAULT_CACHE_ROOT,
	type GammaEventLike,
	type GammaMarketLike,
	getActiveEvents,
	getBook,
	getClobMarket,
	isEthicsBlocked,
	isSportsEvent,
	logit,
	parseCliFlag,
	parseJsonArray,
	sigmoid,
	sleep,
	walkBookVwap,
} from "./polymarket-research-lib";

export const DEFAULT_SLOPE_B = 1.14;
export const DEFAULT_CATEGORIES = ["econ_finance", "politics"] as const;

export interface FlbShadowArgs {
	cycles: number;
	intervalSec: number;
	outPath: string;
	cacheDir: string;
	categories: Set<string>;
	slopeB: number;
	maxMarkets: number;
}

export function parseFlbArgs(args: string[]): FlbShadowArgs {
	const cycles = Number(parseCliFlag(args, "--cycles") ?? 1);
	const intervalSec = Number(parseCliFlag(args, "--interval-sec") ?? 0);
	const slopeB = Number(parseCliFlag(args, "--slope-b") ?? DEFAULT_SLOPE_B);
	const maxMarkets = Number(parseCliFlag(args, "--max-markets") ?? 25);
	const catFlag = parseCliFlag(args, "--categories");
	const categories = new Set(
		(catFlag ?? DEFAULT_CATEGORIES.join(","))
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean),
	);
	const outPath = resolve(
		process.cwd(),
		parseCliFlag(args, "--out") ??
			".context/tmp/quant-shadows/non-sports-flb.jsonl",
	);
	const cacheDir = resolve(
		process.cwd(),
		parseCliFlag(args, "--cache-dir") ?? DEFAULT_CACHE_ROOT,
	);
	if (!Number.isFinite(cycles) || cycles < 1) {
		throw new Error(`Invalid --cycles: ${cycles}`);
	}
	if (!Number.isFinite(intervalSec) || intervalSec < 0) {
		throw new Error(`Invalid --interval-sec: ${intervalSec}`);
	}
	if (!Number.isFinite(slopeB) || slopeB <= 0) {
		throw new Error(`Invalid --slope-b: ${slopeB}`);
	}
	if (!Number.isFinite(maxMarkets) || maxMarkets < 1) {
		throw new Error(`Invalid --max-markets: ${maxMarkets}`);
	}
	return {
		cycles: Math.floor(cycles),
		intervalSec,
		outPath,
		cacheDir,
		categories,
		slopeB,
		maxMarkets: Math.floor(maxMarkets),
	};
}

async function runOneCycle(cycle: number, opts: FlbShadowArgs): Promise<void> {
	const tsIso = new Date().toISOString();
	const nowMs = Date.now();
	const events = await getActiveEvents(400, 600_000, opts.cacheDir);

	const candidates: Array<{
		ev: GammaEventLike;
		m: GammaMarketLike;
		cat: string;
		hToEnd: number;
		pYes: number;
	}> = [];

	for (const ev of events) {
		if (isSportsEvent(ev)) continue;
		if (
			isEthicsBlocked(
				`${ev.title ?? ""} ${ev.description ?? ""} ${ev.slug ?? ""}`,
			)
		) {
			continue;
		}
		const cat = classifyNonSportsCategory(ev);
		if (!opts.categories.has(cat)) continue;
		for (const m of ev.markets ?? []) {
			if (!m.active || m.closed || m.enableOrderBook === false) continue;
			if (Number(m.volumeNum ?? m.volume ?? 0) < 15_000) continue;
			const endMs = Date.parse(m.endDate || "");
			const hToEnd = (endMs - nowMs) / 3_600_000;
			if (!Number.isFinite(hToEnd) || hToEnd < 12 || hToEnd > 180) continue;
			const ops = parseJsonArray<string>(m.outcomePrices).map(Number);
			if (ops.length !== 2 || !Number.isFinite(ops[0])) continue;
			const pYes = ops[0] as number;
			if ((pYes >= 0.75 && pYes <= 0.95) || (pYes >= 0.05 && pYes <= 0.25)) {
				candidates.push({ ev, m, cat, hToEnd, pYes });
			}
		}
	}

	candidates.sort(
		(a, b) =>
			Number(b.m.volumeNum ?? b.m.volume ?? 0) -
			Number(a.m.volumeNum ?? a.m.volume ?? 0),
	);

	let logged = 0;
	let makerEligible = 0;
	for (const { ev, m, cat, hToEnd, pYes } of candidates.slice(
		0,
		opts.maxMarkets,
	)) {
		const toks = parseJsonArray<string>(m.clobTokenIds);
		if (toks.length !== 2 || !toks[0] || !toks[1] || !m.conditionId) continue;
		const yb = await getBook(toks[0], 0, true, opts.cacheDir);
		const nb = await getBook(toks[1], 0, true, opts.cacheDir);
		const cm = await getClobMarket(m.conditionId, 3_600_000, opts.cacheDir);
		if (!yb || !nb || yb.mid === null || (yb.spread ?? 1) > 0.04) continue;

		const pHat = sigmoid(opts.slopeB * logit(yb.mid));
		const buySide = pYes >= 0.75 ? "BUY_YES" : "BUY_NO";
		const sideBook = buySide === "BUY_YES" ? yb : nb;
		const fairSide = buySide === "BUY_YES" ? pHat : 1 - pHat;
		const ask25 = walkBookVwap(sideBook.asks, 25);
		const feeLookupFailed = cm === null;
		const fdR = cm ? (cm.fd?.r ?? 0) : null;
		const fee =
			cm && ask25 !== null ? computeTakerFeePerShare(ask25, cm.fd) : null;
		const edgeTakerDiag =
			ask25 !== null && fee !== null ? fairSide - ask25 - fee : null;
		const passiveBid = sideBook.bestBid;
		const edgeMakerZeroFee = passiveBid !== null ? fairSide - passiveBid : null;
		const action =
			edgeMakerZeroFee !== null && edgeMakerZeroFee >= 0.01
				? "SHADOW_MAKER_ELIGIBLE"
				: edgeTakerDiag !== null && edgeTakerDiag >= 0.01
					? "SHADOW_TAKER_DIAG_1C"
					: "SKIP_BELOW_1C";
		if (action === "SHADOW_MAKER_ELIGIBLE") makerEligible++;

		appendJsonl(opts.outPath, {
			cycle,
			tsIso,
			eventId: String(ev.id),
			conditionId: m.conditionId,
			slug: m.slug,
			category: cat,
			question: String(m.question ?? "").slice(0, 80),
			endDate: m.endDate,
			hoursToEnd: Number(hToEnd.toFixed(1)),
			slopeB: opts.slopeB,
			feeLookupFailed,
			fdR,
			midYes: Number(yb.mid.toFixed(4)),
			spread: Number((yb.spread ?? 0).toFixed(4)),
			pHatTempScaled: Number(pHat.toFixed(4)),
			side: buySide,
			bestBidSide: passiveBid !== null ? Number(passiveBid.toFixed(4)) : null,
			estMakerZeroFeeEdge:
				edgeMakerZeroFee !== null ? Number(edgeMakerZeroFee.toFixed(4)) : null,
			ask25: ask25 !== null ? Number(ask25.toFixed(4)) : null,
			bidQueueTop3Sh: Number(
				sideBook.bids
					.slice(0, 3)
					.reduce((s, l) => s + l.size, 0)
					.toFixed(0),
			),
			askAvailTop3Sh: Number(
				sideBook.asks
					.slice(0, 3)
					.reduce((s, l) => s + l.size, 0)
					.toFixed(0),
			),
			feePerShDiag: fee !== null ? Number(fee.toFixed(5)) : null,
			estTakerEdgeAfterFeeDiag:
				edgeTakerDiag !== null ? Number(edgeTakerDiag.toFixed(4)) : null,
			action,
		});
		logged++;
	}
	console.log(
		`[shadow-non-sports-flb] cycle=${cycle} logged=${logged} makerEligible=${makerEligible} eligible=${candidates.length} categories=${[...opts.categories].join(",")} out=${opts.outPath}`,
	);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			"Usage: shadow-non-sports-flb.ts [--cycles N] [--interval-sec N] [--categories econ_finance,politics] [--slope-b 1.14] [--max-markets N] [--out PATH] [--cache-dir PATH]",
		);
		return;
	}
	const opts = parseFlbArgs(args);
	for (let c = 1; c <= opts.cycles; c++) {
		await runOneCycle(c, opts);
		if (c < opts.cycles && opts.intervalSec > 0) {
			await sleep(opts.intervalSec * 1000);
		}
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
