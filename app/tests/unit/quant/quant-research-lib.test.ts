// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit & bundler-parity tests for `scripts/quant/lib/` and `polymarket-research-lib.ts` shim.
 * Links: scripts/quant/lib/index.ts, scripts/quant/sandbox_bundle_research.mjs, work/items/task.1791071439
 */

import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	bonferroniTThreshold,
	brierScore,
	clusterEventStats,
	computeCscvPbo,
	computeFiveTermMarkout,
	computeTakerFee,
	computeTakerFeePerShare,
	computeUserPnlSummary,
	dedupeTradePages,
	deflatedSharpeRatio,
	findMidAt60s,
	floorToTick,
	hasCompleteCounterpartyEcology,
	isEthicsBlocked,
	isSportsEvent,
	logLoss,
	normCdf,
	normInv,
	resolveTickSize,
	simulatePassiveMakerFill,
	simulateTakerDiagnostic,
	studentTBonfThreshold,
	studentTCdf,
	tickSizeForPrice,
} from "../../../../scripts/quant/lib";
import * as shim from "../../../../scripts/quant/polymarket-research-lib";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const BUNDLER = path.join(
	REPO_ROOT,
	"scripts/quant/sandbox_bundle_research.mjs",
);

const tempDirs: string[] = [];
afterAll(() => {
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("scripts/quant/lib/stats", () => {
	it("preserves exact telescoping 5-term markout identity for BUY and SELL", () => {
		const buy = computeFiveTermMarkout({
			side: 1,
			midAtDecision: 0.96,
			fillPrice: 0.955,
			midAt60s: 0.95,
			settlementOutcome: 1,
			feePerShare: 0.0004,
			incentivesPerShare: 0.001,
		});
		expect(buy.identityError).toBeLessThan(1e-12);
		expect(buy.m60).toBeCloseTo(-0.005, 10);
		expect(buy.netPerShare).toBeCloseTo(1 - 0.955 + 0.001 - 0.0004, 12);

		const sell = computeFiveTermMarkout({
			side: -1,
			midAtDecision: 0.4,
			fillPrice: 0.41,
			midAt60s: 0.43,
			settlementOutcome: 0,
			feePerShare: 0.002,
		});
		expect(sell.identityError).toBeLessThan(1e-12);
		expect(sell.netPerShare).toBeCloseTo(0.41 - 0.002, 12);
	});

	it("inverts normal CDF accurately and matches Student-t critical values", () => {
		for (const p of [0.001, 0.025, 0.5, 0.975, 0.999]) {
			expect(normCdf(normInv(p))).toBeCloseTo(p, 6);
		}
		expect(studentTCdf(0, 10)).toBeCloseTo(0.5, 8);
		expect(studentTCdf(1.96, 10_000)).toBeCloseTo(0.975, 3);
		expect(studentTBonfThreshold(10, 20)).toBeGreaterThan(
			bonferroniTThreshold(20, 1),
		);
		expect(studentTBonfThreshold(500, 1)).toBeGreaterThanOrEqual(2);
		expect(normInv(Number.NaN)).toBeNaN();
		expect(studentTBonfThreshold(1, 200)).toBeGreaterThan(1200);
		expect(studentTBonfThreshold(Number.NaN, 10)).toBeNaN();
	});

	it("computes DSR, CSCV PBO, calibration metrics, and event-clustered stats", () => {
		const wins = Array.from({ length: 40 }, (_, i) =>
			i % 7 === 0 ? -0.02 : 0.05,
		);
		const dsrRes = deflatedSharpeRatio(wins, 10);
		expect(dsrRes.dsr).not.toBeNull();
		expect(dsrRes.dsr ?? 0).toBeGreaterThan(0.5);
		expect(deflatedSharpeRatio([0.1, 0.2], 5).dsr).toBeNull();
		expect(deflatedSharpeRatio([0.1, Number.NaN, 0.2, 0.3, 0.4], 10)).toEqual({
			dsr: null,
			sr: null,
			sr0: null,
			skew: null,
			kurt: null,
		});
		expect(
			deflatedSharpeRatio([0.1, 0.2, 0.15, 0.05, 0.3], Number.NaN),
		).toEqual({
			dsr: null,
			sr: null,
			sr0: null,
			skew: null,
			kurt: null,
		});
		expect(deflatedSharpeRatio([0.2, 0.2, 0.2, 0.2, 0.2], 2)).toEqual({
			dsr: null,
			sr: null,
			sr0: null,
			skew: null,
			kurt: null,
		});

		const stratA = Array.from({ length: 16 }, () => 0.1);
		const stratB = Array.from({ length: 16 }, () => -0.1);
		const pbo = computeCscvPbo([stratA, stratB], 8);
		expect(pbo.nCombos).toBe(70);
		expect(pbo.pbo).toBe(0);
		expect(computeCscvPbo([stratA, stratB.slice(0, 4)], 8).pbo).toBeNull();

		expect(brierScore([0.8, 0.2], [1, 0])).toBeCloseTo(0.04, 12);
		expect(logLoss([0.5], [1])).toBeCloseTo(Math.LN2, 10);

		const cl = clusterEventStats([
			{ eventId: "e1", ret: 0.02, pnlUsd: 2 },
			{ eventId: "e1", ret: 0.04, pnlUsd: 4 },
			{ eventId: "e2", ret: 0.01, pnlUsd: 1 },
			{ eventId: "e3", ret: -0.01, pnlUsd: -1 },
			{ eventId: "e4", ret: 0.03, pnlUsd: 3 },
		]);
		expect(cl.nEvents).toBe(4);
		expect(cl.nTrades).toBe(5);
		expect(cl.totalPnl).toBe(9);
		expect(cl.exBest3).toBe(-1);
	});
});

describe("scripts/quant/lib/polymarket-data", () => {
	it("computes fees, ticks, Trap #2 dedupe, Trap #12 summary, and filters", () => {
		expect(computeTakerFee(100, 0.5, { r: 0.05, e: 1, to: true })).toBe(1.25);
		expect(computeTakerFeePerShare(0.5, null)).toBe(0);
		expect(tickSizeForPrice(0.96)).toBe(0.001);
		expect(tickSizeForPrice(0.5)).toBe(0.01);
		expect(floorToTick(0.9589, 0.001)).toBe(0.958);
		expect(floorToTick(Number.NaN, 0.001)).toBeNaN();
		expect(floorToTick(-0.05, 0.01)).toBe(0);
		expect(resolveTickSize(0.96, 0.01, "market")).toBe(0.01);
		expect(resolveTickSize(0.96, 0.01, "fine_001")).toBe(0.001);
		expect(resolveTickSize(0.96, 0.001, "coarse_010")).toBe(0.01);

		const t1 = {
			proxy_wallet: "0xa",
			side: "BUY" as const,
			token_id: "tok1",
			condition_id: "0xc1",
			size: 10,
			price: 0.5,
			timestamp: 100,
			transaction_hash: "0xh1",
		};
		const deduped = dedupeTradePages([
			[t1, t1],
			[t1, { ...t1, timestamp: 105 }],
		]);
		expect(deduped).toHaveLength(3);

		const pnl = computeUserPnlSummary([
			{
				timestamp: 1000,
				position_pnl: 10,
				realized_pnl: 10,
				unrealized_pnl: 0,
			},
			{
				timestamp: 87400,
				position_pnl: 15,
				realized_pnl: 20,
				unrealized_pnl: -5,
			},
			{
				timestamp: 173800,
				position_pnl: 12,
				realized_pnl: 18,
				unrealized_pnl: -6,
			},
		]);
		expect(pnl.finalPositionPnlUsd).toBe(12);
		expect(pnl.identityResidualUsd).toBe(0);
		expect(pnl.maxDrawdownUsd).toBe(3);

		expect(isEthicsBlocked("US ceasefire agreement")).toBe(true);
		expect(isSportsEvent({ slug: "nba-lal-bos-2026" })).toBe(true);
	});

	it("re-exports shim functions identically from polymarket-research-lib.ts", () => {
		expect(shim.computeTakerFee).toBe(computeTakerFee);
		expect(shim.dedupeTradePages).toBe(dedupeTradePages);
		expect(shim.computeFiveTermMarkout).toBe(computeFiveTermMarkout);
		expect(shim.normInv).toBe(normInv);
	});
});

describe("scripts/quant/lib/sim-fills", () => {
	const market = {
		eventId: "ev-1",
		marketId: "m-1",
		asOfMs: 0,
		endMs: 600_000,
		tickSize: 0.001,
		fd: { r: 0.01, e: 1, to: true },
	};
	const prints = [
		{ tsMs: 30_000, price: 0.94, size: 500 }, // inside latency, ignored
		{ tsMs: 90_000, price: 0.955, size: 100 }, // touch only
		{ tsMs: 120_000, price: 0.952, size: 60 }, // strict through
		{ tsMs: 150_000, price: 0.95, size: 160 }, // reaches queue200
		{ tsMs: 190_000, price: 0.96, size: 20 }, // +60s mid
	];

	it("enforces latency, strict-through, and queue200 depth rules", () => {
		const strict = simulatePassiveMakerFill(market, 0.96, 0.98, 1, prints, {
			makerOffset: 0.005,
			minEdge: 0.01,
			latencyMs: 60_000,
			strictThrough: true,
		});
		expect(strict.quoted).toBe(true);
		expect(strict.fill?.fillTsMs).toBe(120_000);
		expect(strict.fill?.markout.identityError).toBeLessThan(1e-12);
		expect(strict.fill?.feePerShare).toBe(0);

		const q200 = simulatePassiveMakerFill(market, 0.96, 0.98, 1, prints, {
			makerOffset: 0.005,
			minEdge: 0.01,
			latencyMs: 60_000,
			strictThrough: true,
			minFillShares: 200,
		});
		expect(q200.fill?.fillTsMs).toBe(150_000);

		const taker = simulateTakerDiagnostic(market, 0.96, 0.985, 1, prints, {
			halfSpread: 0.005,
			minNetEdge: 0.005,
			latencyMs: 60_000,
		});
		expect(taker.fill?.executionMode).toBe("taker_diagnostic");
		expect(taker.fill?.feePerShare).toBeGreaterThan(0);
		expect(taker.fill?.markout.identityError).toBeLessThan(1e-12);

		expect(findMidAt60s(prints, 120_000, 0.9).hasRealM60).toBe(true);
		expect(
			hasCompleteCounterpartyEcology({
				whoIsOnOtherSide: "retail early sellers",
				whyNegativeEvAccepted: "impatience",
				whyFasterDesksLeaveIt: "thin depth",
			}),
		).toBe(true);
		expect(hasCompleteCounterpartyEcology({ whoIsOnOtherSide: "x" })).toBe(
			false,
		);

		// NaN / negative guards, zero-size ignore, duplicate print dedupe, fallback consistency
		expect(
			simulatePassiveMakerFill(market, 0.96, Number.NaN, 1, prints, {
				makerOffset: 0.005,
				minEdge: 0.01,
			}),
		).toEqual({ quoted: false, fill: null });
		expect(
			simulatePassiveMakerFill(
				market,
				0.96,
				0.98,
				1,
				[{ tsMs: 120_000, price: 0.95, size: 0 }],
				{
					makerOffset: 0.005,
					minEdge: 0.01,
					minFillShares: 0,
				},
			).fill,
		).toBeNull();
		const dupPrint = { tsMs: 120_000, price: 0.95, size: 10 };
		expect(
			simulatePassiveMakerFill(market, 0.96, 0.98, 1, [dupPrint, dupPrint], {
				makerOffset: 0.005,
				minEdge: 0.01,
				minDistinctPrints: 2,
			}).fill,
		).toBeNull();
		const noM60 = simulatePassiveMakerFill(
			market,
			0.96,
			0.98,
			1,
			[{ tsMs: 120_000, price: 0.91, size: 50 }],
			{ makerOffset: 0.005, minEdge: 0.01 },
		);
		expect(noM60.fill?.hasRealM60).toBe(false);
		expect(noM60.fill?.markout.m60).toBeCloseTo(0.91 - 0.955, 10);

		expect(
			simulateTakerDiagnostic(market, 0.96, 0.985, 1, prints, {
				halfSpread: -0.01,
				minNetEdge: 0.005,
			}),
		).toEqual({ quoted: false, fill: null });
		const adverseTakerPrints = [{ tsMs: 120_000, price: 0.985, size: 100 }];
		expect(
			simulateTakerDiagnostic(market, 0.96, 0.985, 1, adverseTakerPrints, {
				halfSpread: 0.005,
				minNetEdge: 0.005,
				latencyMs: 60_000,
			}).fill,
		).toBeNull();
		expect(
			simulateTakerDiagnostic(market, 0.96, 0.985, 1, adverseTakerPrints, {
				halfSpread: 0.005,
				minNetEdge: 0.005,
				latencyMs: 60_000,
				enforceBreakEvenLimit: false,
			}).fill,
		).not.toBeNull();
	});

	it("bundles an inline probe importing ./lib/index under sandbox_bundle_research.mjs", () => {
		const workRoot = realpathSync(
			mkdtempSync(path.join(tmpdir(), "quant-lib-bundle-")),
		);
		tempDirs.push(workRoot);
		const repo = path.join(workRoot, "repo");
		const libDir = path.join(repo, "scripts/quant/lib");
		mkdirSync(libDir, { recursive: true });
		for (const f of [
			"index.ts",
			"polymarket-data.ts",
			"sim-fills.ts",
			"stats.ts",
		]) {
			writeFileSync(
				path.join(libDir, f),
				readFileSync(path.join(REPO_ROOT, "scripts/quant/lib", f)),
			);
		}
		const featuresBtDir = path.join(repo, "app/src/features/backtest");
		mkdirSync(featuresBtDir, { recursive: true });
		writeFileSync(
			path.join(featuresBtDir, "quant-metrics.ts"),
			readFileSync(
				path.join(REPO_ROOT, "app/src/features/backtest/quant-metrics.ts"),
			),
		);
		writeFileSync(
			path.join(repo, "scripts/quant/__inline_research__.ts"),
			`import { writeFileSync } from "node:fs";
import { computeFiveTermMarkout, studentTBonfThreshold } from "./lib/index";
const m = computeFiveTermMarkout({ side: 1, midAtDecision: 0.96, fillPrice: 0.955, midAt60s: 0.95, settlementOutcome: 1, feePerShare: 0 });
writeFileSync(process.env.POLY_RESEARCH_RESULT_FILE!, JSON.stringify({ identityError: m.identityError, tBonf: studentTBonfThreshold(100, 10) }));
`,
		);
		const outBundle = path.join(workRoot, "out.mjs");
		const outResult = path.join(workRoot, "result.json");
		const nodeCache = path.join(REPO_ROOT, "app");
		const bRes = spawnSync(
			process.execPath,
			[
				BUNDLER,
				"--repo",
				repo,
				"--node-cache",
				nodeCache,
				"--entry",
				"scripts/quant/__inline_research__.ts",
				"--out",
				outBundle,
			],
			{ encoding: "utf8" },
		);
		expect(bRes.status, bRes.stderr).toBe(0);
		const rRes = spawnSync(
			process.execPath,
			[
				"--permission",
				`--allow-fs-read=${workRoot}`,
				`--allow-fs-write=${workRoot}`,
				outBundle,
			],
			{ encoding: "utf8", env: { POLY_RESEARCH_RESULT_FILE: outResult } },
		);
		expect(rRes.status, rRes.stderr).toBe(0);
		const parsed = JSON.parse(readFileSync(outResult, "utf8")) as {
			identityError: number;
			tBonf: number;
		};
		expect(parsed.identityError).toBe(0);
		expect(parsed.tBonf).toBeGreaterThan(2.5);
	});
});
