// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/polymarket-research-lib.test.ts
 * Purpose: Unit tests for Polymarket research helpers, HTTP caching, fee math, event clustering, and shadow CLI gate logic.
 * Scope: Runs offline with node:test and node:assert/strict; uses a local loopback HTTP stub for cache verification (zero external network calls).
 * Invariants: Verifies $0 maker / exact rounded taker fees, strict depth-walk refusal, banned >0.995 carry gate, and default econ_finance,politics FLB categories.
 * Side-effects: Creates and deletes a temporary directory under os.tmpdir() and binds an ephemeral 127.0.0.1 HTTP server during one test.
 * Links: https://poly.cognidao.org/work/items/spike.5045, https://poly.cognidao.org/work/items/spike.5046, https://poly.cognidao.org/work/items/spike.5047
 * @internal
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	brierScore,
	cachedFetchJson,
	classifyNonSportsCategory,
	clusterEventStats,
	computeTakerFee,
	computeTakerFeePerShare,
	getPriceHistory,
	HostLimiter,
	isEthicsBlocked,
	isSportsEvent,
	logit,
	logLoss,
	normalizeBook,
	normCdf,
	normPdf,
	parseJsonArray,
	parseStrikeFromQuestion,
	sigmoid,
	sleep,
	walkBookVwap,
} from "./polymarket-research-lib";
import { parseReplicateArgs } from "./replicate-non-rn1-archetypes";
import {
	buildUpcomingCryptoDailySlugs,
	classifyCarryGate,
	parseCarryArgs,
} from "./shadow-crypto-near-expiry-carry";
import {
	DEFAULT_CATEGORIES,
	DEFAULT_SLOPE_B,
	parseFlbArgs,
} from "./shadow-non-sports-flb";

test("computeTakerFee matches exact formula and 5dp rounding", () => {
	assert.equal(computeTakerFee(100, 0.5, null), 0);
	assert.equal(computeTakerFee(100, 0.5, { r: 0, e: 1, to: true }), 0);
	assert.equal(computeTakerFee(100, 0, { r: 0.01, e: 1, to: true }), 0);
	assert.equal(computeTakerFee(100, 1, { r: 0.01, e: 1, to: true }), 0);
	assert.equal(
		computeTakerFee(Number.NaN, 0.5, { r: 0.01, e: 1, to: true }),
		0,
	);
	assert.equal(
		computeTakerFee(100, Number.POSITIVE_INFINITY, { r: 0.01, e: 1, to: true }),
		0,
	);
	assert.equal(computeTakerFee(100, 0.5, { r: Number.NaN, e: 1, to: true }), 0);
	assert.equal(
		computeTakerFeePerShare(0.5, { r: 0.01, e: 1, to: true }),
		0.0025,
	);
	assert.equal(
		computeTakerFeePerShare(0.95, { r: 0.01, e: 1, to: true }),
		0.00048,
	);
	assert.equal(computeTakerFee(10, 0.5, { r: 0.04, e: 2, to: true }), 0.025);
});

test("normalizeBook sorts levels and walkBookVwap enforces depth", () => {
	const bk = normalizeBook({
		market: "0xm",
		asset_id: "tok1",
		timestamp: "1700000000000",
		bids: [
			{ price: "0.48", size: "15" },
			{ price: "0.49", size: "20" },
			{ price: "0.47", size: "0" },
		],
		asks: [
			{ price: "0.52", size: "15" },
			{ price: "0.51", size: "15" },
		],
	});
	assert.equal(bk.bestBid, 0.49);
	assert.equal(bk.bestAsk, 0.51);
	assert.ok(Math.abs((bk.mid ?? 0) - 0.5) < 1e-9);
	assert.ok(Math.abs((bk.spread ?? 0) - 0.02) < 1e-9);
	assert.equal(bk.bidDepth25, 0.48);
	assert.equal(bk.askDepth25, 0.52);
	assert.ok(Number.isNaN(bk.bidDepth50));
	assert.ok(Math.abs((walkBookVwap(bk.asks, 25) ?? 0) - 0.514) < 1e-9);
	assert.equal(walkBookVwap(bk.asks, 31), null);
});

test("clusterEventStats aggregates event means and exBest3/5", () => {
	const stats = clusterEventStats([
		{ eventId: "e1", ret: 0.1, pnlUsd: 10 },
		{ eventId: "e1", ret: 0.2, pnlUsd: 10 },
		{ eventId: "e2", ret: 0.05, pnlUsd: 8 },
		{ eventId: "e3", ret: 0.04, pnlUsd: 6 },
		{ eventId: "e4", ret: 0.03, pnlUsd: 4 },
		{ eventId: "e5", ret: 0.02, pnlUsd: 2 },
		{ eventId: "e6", ret: -0.01, pnlUsd: -1 },
	]);
	assert.equal(stats.nEvents, 6);
	assert.equal(stats.nTrades, 7);
	assert.equal(stats.totalPnl, 39);
	assert.equal(stats.exBest3, 5);
	assert.equal(stats.exBest5, -1);
	assert.ok(stats.tEv > 0);
	assert.ok(stats.n95 !== null && stats.n95 > 0);
});

test("ethics, sports, category, strike, and math helpers", () => {
	assert.equal(isEthicsBlocked("Will there be a military strike?"), true);
	assert.equal(isEthicsBlocked("Fed rate cut in January?"), false);
	assert.equal(
		isSportsEvent({ slug: "nba-lal-bos-2026-12-29", title: "LAL vs BOS" }),
		true,
	);
	assert.equal(
		classifyNonSportsCategory({ title: "FOMC interest rate decision" }),
		"econ_finance",
	);
	assert.equal(
		classifyNonSportsCategory({ title: "US Senate election winner" }),
		"politics",
	);
	assert.equal(
		classifyNonSportsCategory({ title: "Highest temperature in Denver" }),
		"weather",
	);
	assert.equal(
		parseStrikeFromQuestion("Will Bitcoin be above $95,000 on Dec 29?"),
		95_000,
	);
	assert.equal(parseStrikeFromQuestion("BTC above $95.5k?"), 95_500);
	assert.deepEqual(parseJsonArray<string>('["a","b"]'), ["a", "b"]);
	assert.deepEqual(parseJsonArray<string>("bad-json"), []);
	assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-6);
	assert.ok(Math.abs(normPdf(0) - 1 / Math.sqrt(2 * Math.PI)) < 1e-9);
	assert.ok(Math.abs(sigmoid(logit(0.73)) - 0.73) < 1e-9);
	assert.ok(Math.abs(brierScore([0.8, 0.2], [1, 0]) - 0.04) < 1e-9);
	assert.ok(logLoss([0.9], [1]) < logLoss([0.5], [1]));
});

test("cachedFetchJson hits disk cache without repeating requests and skips write on bypassCache", async () => {
	const dir = mkdtempSync(join(tmpdir(), "poly-research-cache-"));
	let hits = 0;
	const server = createServer((_req, res) => {
		hits++;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true, hit: hits }));
	});
	server.on("error", () => {});
	try {
		await new Promise<void>((resolveFn, rejectFn) => {
			server.once("error", rejectFn);
			server.listen(0, "127.0.0.1", resolveFn);
		});
		const port = (server.address() as AddressInfo).port;
		const url = `http://127.0.0.1:${port}/sample`;
		const first = await cachedFetchJson<{ ok: boolean; hit: number }>(url, {
			namespace: "unit",
			cacheDir: dir,
			ttlMs: 60_000,
		});
		const second = await cachedFetchJson<{ ok: boolean; hit: number }>(url, {
			namespace: "unit",
			cacheDir: dir,
			ttlMs: 60_000,
		});
		assert.deepEqual(first, { ok: true, hit: 1 });
		assert.deepEqual(second, { ok: true, hit: 1 });
		assert.equal(hits, 1);

		const bypassUrl = `http://127.0.0.1:${port}/bypass`;
		await cachedFetchJson(bypassUrl, {
			namespace: "bypass-ns",
			cacheDir: dir,
			bypassCache: true,
			ttlMs: 60_000,
		});
		assert.equal(hits, 2);
		assert.equal(readdirSync(dir).includes("bypass-ns"), false);
	} finally {
		server.closeAllConnections?.();
		await new Promise<void>((resolveFn) => server.close(() => resolveFn()));
		rmSync(dir, { recursive: true, force: true });
	}
});

test("HostLimiter enforces concurrent spacing, bounds checks, and length mismatches", async () => {
	const limiter = new HostLimiter(2, 40);
	const starts: number[] = [];
	await Promise.all(
		[0, 1, 2].map(() =>
			limiter.run(async () => {
				starts.push(Date.now());
				await sleep(5);
			}),
		),
	);
	assert.equal(starts.length, 3);
	assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) >= 35);
	assert.ok((starts[2] ?? 0) - (starts[1] ?? 0) >= 35);

	assert.deepEqual(
		await getPriceHistory("tok", Number.NEGATIVE_INFINITY, 100),
		[],
	);
	assert.deepEqual(await getPriceHistory("tok", Number.NaN, 100), []);
	assert.deepEqual(await getPriceHistory("tok", 200, 100), []);

	assert.throws(() => brierScore([0.5], [1, 0]), /Length mismatch/);
	assert.throws(() => logLoss([0.5, 0.2], [1]), /Length mismatch/);

	assert.throws(
		() => parseReplicateArgs(["--crypto-days", "Infinity"]),
		/Invalid --crypto-days/,
	);
	assert.throws(
		() => parseReplicateArgs(["--crypto-days", "abc"]),
		/Invalid --crypto-days/,
	);
	assert.throws(
		() => parseReplicateArgs(["--weather-events", "0"]),
		/Invalid --weather-events/,
	);
	assert.throws(
		() => parseReplicateArgs(["--weather-events", "9999"]),
		/Invalid --weather-events/,
	);
});

test("shadow carry gate bans >0.995 and flags z<1.5; FLB defaults match audit", () => {
	assert.deepEqual(classifyCarryGate(3.0, 0.998), {
		priceBand: "gt_995_banned",
		bannedGt995: true,
		dangerZoneZLt15: false,
		safeGateZ25P95Cap995: false,
	});
	assert.deepEqual(classifyCarryGate(1.2, 0.96), {
		priceBand: "95_995",
		bannedGt995: false,
		dangerZoneZLt15: true,
		safeGateZ25P95Cap995: false,
	});
	assert.deepEqual(classifyCarryGate(2.8, 0.97), {
		priceBand: "95_995",
		bannedGt995: false,
		dangerZoneZLt15: false,
		safeGateZ25P95Cap995: true,
	});
	const slugs = buildUpcomingCryptoDailySlugs(Date.UTC(2026, 11, 29), 1);
	assert.equal(slugs.length, 4);
	assert.equal(slugs[0]?.slug, "bitcoin-above-on-december-29-2026");
	assert.equal(slugs[3]?.slug, "ethereum-above-on-december-30-2026");
	assert.equal(parseCarryArgs(["--cycles", "2"]).cycles, 2);

	const flb = parseFlbArgs([]);
	assert.deepEqual([...flb.categories], [...DEFAULT_CATEGORIES]);
	assert.equal(flb.slopeB, DEFAULT_SLOPE_B);
	assert.deepEqual(
		[...parseFlbArgs(["--categories", "politics,tech"]).categories],
		["politics", "tech"],
	);
});
