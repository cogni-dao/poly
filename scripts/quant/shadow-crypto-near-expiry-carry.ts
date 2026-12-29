#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/shadow-crypto-near-expiry-carry.ts
 * Purpose: Read-only live shadow collector for maker-only causal Binance z-score BTC/ETH daily `above` near-expiry carry (BP3 `go1000` narrow capped variant).
 * Scope: Standalone CLI under scripts/quant/ only; emits JSONL observations for forward OOS scoring without placing orders or touching accounts.
 * Invariants: Strictly `above` markets only (no barrier/bucket markets); tags `>0.995` steamroller zone and `z < 1.5` danger zone explicitly; safeGate requires `z >= 2.5` and price in `[0.95, 0.995]`; makers pay $0 while taker EV is diagnostic only and jump risk is unpriced.
 * Side-effects: Performs read-only GET requests to Binance and Polymarket public APIs and appends JSONL rows to `--out`.
 * Links: https://poly.cognidao.org/work/items/spike.5046, https://poly.cognidao.org/knowledge/trader-go1000
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	appendJsonl,
	cachedFetchJson,
	computeTakerFee,
	DEFAULT_CACHE_ROOT,
	type GammaEventLike,
	getBinanceSpotAndVol7d,
	getBook,
	getClobMarket,
	logNon404,
	parseCliFlag,
	parseJsonArray,
	parseStrikeFromQuestion,
	sleep,
} from "./polymarket-research-lib";

export type CarryPriceBand = "90_95" | "95_995" | "gt_995_banned";

export interface CarryShadowArgs {
	cycles: number;
	intervalSec: number;
	outPath: string;
	cacheDir: string;
	daysAhead: number;
}

export interface CryptoDailySlug {
	asset: "bitcoin" | "ethereum";
	sym: "BTCUSDT" | "ETHUSDT";
	slug: string;
}

export interface CarryGateClassification {
	priceBand: CarryPriceBand;
	bannedGt995: boolean;
	dangerZoneZLt15: boolean;
	safeGateZ25P95Cap995: boolean;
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

export function parseCarryArgs(args: string[]): CarryShadowArgs {
	const cycles = Number(parseCliFlag(args, "--cycles") ?? 1);
	const intervalSec = Number(parseCliFlag(args, "--interval-sec") ?? 30);
	const daysAhead = Number(parseCliFlag(args, "--days-ahead") ?? 2);
	const outPath = resolve(
		process.cwd(),
		parseCliFlag(args, "--out") ??
			".context/tmp/quant-shadows/crypto-near-expiry-carry.jsonl",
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
	if (!Number.isFinite(daysAhead) || daysAhead < 0 || daysAhead > 7) {
		throw new Error(`Invalid --days-ahead: ${daysAhead}`);
	}
	return {
		cycles: Math.floor(cycles),
		intervalSec,
		outPath,
		cacheDir,
		daysAhead: Math.floor(daysAhead),
	};
}

export function buildUpcomingCryptoDailySlugs(
	nowMs: number,
	daysAhead = 2,
): CryptoDailySlug[] {
	const slugs: CryptoDailySlug[] = [];
	for (let d = 0; d <= daysAhead; d++) {
		const dt = new Date(nowMs + d * 86_400_000);
		const month = MONTH_NAMES[dt.getUTCMonth()] ?? "january";
		const day = dt.getUTCDate();
		const year = dt.getUTCFullYear();
		slugs.push({
			asset: "bitcoin",
			sym: "BTCUSDT",
			slug: `bitcoin-above-on-${month}-${day}-${year}`,
		});
		slugs.push({
			asset: "ethereum",
			sym: "ETHUSDT",
			slug: `ethereum-above-on-${month}-${day}-${year}`,
		});
	}
	return slugs;
}

export function classifyCarryGate(
	zScore: number,
	refPrice: number,
): CarryGateClassification {
	const priceBand: CarryPriceBand =
		refPrice > 0.995 ? "gt_995_banned" : refPrice >= 0.95 ? "95_995" : "90_95";
	const bannedGt995 = refPrice > 0.995;
	const dangerZoneZLt15 = zScore < 1.5;
	const safeGateZ25P95Cap995 =
		zScore >= 2.5 && refPrice >= 0.95 && refPrice <= 0.995;
	return {
		priceBand,
		bannedGt995,
		dangerZoneZLt15,
		safeGateZ25P95Cap995,
	};
}

async function runCycle(cycle: number, opts: CarryShadowArgs): Promise<void> {
	const nowMs = Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	const tsIso = new Date(nowMs).toISOString();

	const [btc, eth] = await Promise.all([
		getBinanceSpotAndVol7d("BTCUSDT", nowMs, {
			cacheDir: opts.cacheDir,
			bypassCache: true,
			ttlMs: 1,
			liveTicker: true,
		}),
		getBinanceSpotAndVol7d("ETHUSDT", nowMs, {
			cacheDir: opts.cacheDir,
			bypassCache: true,
			ttlMs: 1,
			liveTicker: true,
		}),
	]);
	const spotMap = { BTCUSDT: btc, ETHUSDT: eth };

	const slugs = buildUpcomingCryptoDailySlugs(nowMs, opts.daysAhead);
	let logged = 0;
	let safeCount = 0;
	let bannedGt995Count = 0;

	for (const s of slugs) {
		const sv = spotMap[s.sym];
		if (!sv) continue;
		const evs = await cachedFetchJson<GammaEventLike[]>(
			`https://gamma-api.polymarket.com/events?slug=${s.slug}`,
			{
				namespace: "shadow",
				cacheDir: opts.cacheDir,
				bypassCache: true,
				ttlMs: 1,
			},
		).catch((err) => {
			logNon404(`carry.event(${s.slug})`, err);
			return [] as GammaEventLike[];
		});
		const ev = evs?.[0];
		if (!ev || ev.closed) continue;

		for (const m of (ev.markets ?? []).filter((x) => x.active && !x.closed)) {
			const strike = parseStrikeFromQuestion(String(m.question ?? ""));
			if (!strike) continue;
			const endSec = Math.floor(
				Date.parse(m.endDate || ev.endDate || "") / 1000,
			);
			const secRem = endSec - nowSec;
			if (!Number.isFinite(secRem) || secRem <= 0) continue;

			const ops = parseJsonArray<string>(m.outcomePrices).map(Number);
			if (ops.length !== 2 || !Number.isFinite(ops[0])) continue;
			const pYes = ops[0] as number;
			const isFavYes = pYes >= 0.9;
			const isFavNo = pYes <= 0.1;
			if (!isFavYes && !isFavNo) continue;

			const toks = parseJsonArray<string>(m.clobTokenIds);
			if (toks.length !== 2) continue;
			const favTok = isFavYes ? toks[0] : toks[1];
			if (!favTok || !m.conditionId) continue;

			const [bk, cm] = await Promise.all([
				getBook(favTok, 0, true, opts.cacheDir),
				getClobMarket(m.conditionId, 3_600_000, opts.cacheDir),
			]);
			if (!bk) continue;

			const tRemYr = secRem / (365 * 86_400);
			const zScore =
				Math.abs(Math.log(sv.spot / strike)) /
				Math.max(1e-6, sv.annVol7d * Math.sqrt(tRemYr));
			const feeLookupFailed = cm === null;
			const fdR = cm ? (cm.fd?.r ?? 0) : null;
			const takerAsk = bk.bestAsk;
			const refPrice = takerAsk ?? bk.bestBid ?? (isFavYes ? pYes : 1 - pYes);
			const gate = classifyCarryGate(zScore, refPrice);
			if (gate.safeGateZ25P95Cap995) safeCount++;
			if (gate.bannedGt995) bannedGt995Count++;

			const takerFee =
				cm && takerAsk !== null ? computeTakerFee(1, takerAsk, cm.fd) : null;
			const rawCarryPct =
				takerAsk !== null && takerAsk > 0 && takerFee !== null
					? ((1 - takerAsk - takerFee) / takerAsk) * 100
					: null;

			appendJsonl(opts.outPath, {
				cycle,
				tsIso,
				asset: s.asset,
				slug: m.slug,
				side: isFavYes ? "YES" : "NO",
				strike,
				spot: Number(sv.spot.toFixed(2)),
				annVol7dPct: Number((sv.annVol7d * 100).toFixed(2)),
				hoursToEnd: Number((secRem / 3600).toFixed(2)),
				zScore: Number(zScore.toFixed(2)),
				priceBand: gate.priceBand,
				bannedGt995: gate.bannedGt995,
				dangerZoneZLt15: gate.dangerZoneZLt15,
				safeGateZ25P95Cap995: gate.safeGateZ25P95Cap995,
				feeLookupFailed,
				fdR,
				bestBid: bk.bestBid,
				bidQueueTopSh: Number((bk.bids[0]?.size ?? 0).toFixed(0)),
				bidQueueTop3Sh: Number(
					bk.bids
						.slice(0, 3)
						.reduce((a, b) => a + b.size, 0)
						.toFixed(0),
				),
				bestAsk: takerAsk,
				askAvailTopSh: Number((bk.asks[0]?.size ?? 0).toFixed(0)),
				askAvailTop3Sh: Number(
					bk.asks
						.slice(0, 3)
						.reduce((a, b) => a + b.size, 0)
						.toFixed(0),
				),
				spread: bk.spread !== null ? Number(bk.spread.toFixed(4)) : null,
				takerFeePerSh: takerFee !== null ? Number(takerFee.toFixed(5)) : null,
				diagTakerCarryIfWinPct:
					rawCarryPct !== null ? Number(rawCarryPct.toFixed(3)) : null,
				passiveBidCarryIfWinPct:
					bk.bestBid !== null && bk.bestBid > 0
						? Number((((1 - bk.bestBid) / bk.bestBid) * 100).toFixed(3))
						: null,
			});
			logged++;
		}
	}
	console.log(
		`[shadow-crypto-near-expiry-carry] cycle=${cycle} ts=${tsIso} logged=${logged} safeZ25P95Cap995=${safeCount} bannedGt995=${bannedGt995Count} out=${opts.outPath}`,
	);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			"Usage: shadow-crypto-near-expiry-carry.ts [--cycles N] [--interval-sec N] [--days-ahead N] [--out PATH] [--cache-dir PATH]",
		);
		return;
	}
	const opts = parseCarryArgs(args);
	for (let c = 1; c <= opts.cycles; c++) {
		await runCycle(c, opts);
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
