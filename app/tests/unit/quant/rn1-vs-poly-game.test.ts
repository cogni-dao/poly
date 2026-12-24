// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `scripts/quant/rn1-vs-poly-game.ts` (task.1791071258):
 *   - RN1 `/v2/activity` throttling (<= 60 req/min) and hard refusal of `/v2/trades`
 *   - Sequential Gamma `closed=true` matching (concurrency === 1)
 *   - `t - gameStartTime` alignment and missing-startTime `null` handling
 *   - L2 `book`/`change`/`trade`/`gap` alignment & `M_RN1` / `unexplained_absence` bucketing
 *   - Pairing %, `med_pc`, and ROI delta tables in both JSON and Markdown outputs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	assertActivityEndpointOnly,
	type FetchJsonFn,
	fetchGammaClosedMetadata,
	fetchMakerOrderLifecycle,
	fetchRn1Activity,
	formatMarkdownReport,
	type GammaClosedMarket,
	loadL2TapeDir,
	median,
	type PolyLifecycleOrder,
	parseCliArgs,
	parseGammaClosedRow,
	type Rn1Fill,
	reconstructRn1VsPoly,
} from "../../../../scripts/quant/rn1-vs-poly-game";

const START_MS = Date.parse("2026-12-23T01:00:00.000Z");
const COND_1 = `0x${"a".repeat(64)}`;
const COND_2 = `0x${"b".repeat(64)}`;
const COND_OPEN = `0x${"c".repeat(64)}`;

const gammaMarket = (
	conditionId: string,
	slug: string,
	gameStartTimeMs: number | null,
	payouts: [number | null, number | null] = [1, 0],
): GammaClosedMarket => ({
	conditionId,
	closed: true,
	gameStartTimeMs,
	startTimeSource: gameStartTimeMs !== null ? "gameStartTime" : "missing",
	eventSlug: slug,
	title: `Game ${slug}`,
	clobTokenIds: ["tok-yes", "tok-no"],
	outcomePrices: [payouts[0] ?? 0.5, payouts[1] ?? 0.5],
	payoutByToken: { "tok-yes": payouts[0], "tok-no": payouts[1] },
});

describe("rn1-vs-poly-game endpoint guards and throttling", () => {
	it("rejects /v2/trades and any endpoint other than /v2/activity", () => {
		expect(() =>
			assertActivityEndpointOnly(
				"https://data-api.polymarket.com/v2/activity?user=0x1",
			),
		).not.toThrow();
		expect(() =>
			assertActivityEndpointOnly(
				"https://data-api.polymarket.com/v2/trades?user=0x1",
			),
		).toThrow(/Refusing non-\/v2\/activity/);
	});

	it("throttles RN1 /v2/activity to <= 60 req/min, dedupes fills, and never calls /v2/trades", async () => {
		let now = 1_000_000;
		const sleeps: number[] = [];
		const urls: string[] = [];
		const row = {
			type: "TRADE",
			timestamp: Math.floor(START_MS / 1_000) + 10,
			condition_id: COND_1,
			token_id: "tok-yes",
			side: "BUY",
			size: "10",
			price: "0.45",
			transaction_hash: "0xdup",
		};
		const fetchFn: FetchJsonFn = async <T,>(url: string) => {
			urls.push(url);
			const page = urls.length;
			return {
				ok: true,
				status: 200,
				data: {
					data: [row],
					pagination:
						page === 1
							? { has_more: true, next_cursor: "cur-2" }
							: { has_more: false, next_cursor: null },
				} as unknown as T,
				error: null,
			};
		};
		const res = await fetchRn1Activity({
			wallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
			sinceMs: START_MS - 60_000,
			untilMs: START_MS + 60_000,
			maxRpm: 120, // must hard-cap to 60 rpm => >= 1000ms spacing
			fetchFn,
			nowFn: () => now,
			sleepFn: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
		});
		expect(res.status.status).toBe("ok");
		expect(res.fills).toHaveLength(1);
		expect(urls).toHaveLength(2);
		for (const u of urls) {
			expect(new URL(u).pathname).toBe("/v2/activity");
			expect(u).not.toContain("/v2/trades");
		}
		expect(sleeps).toEqual([1_000]);
	});

	it("matches Gamma closed=true metadata strictly sequentially", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const seenUrls: string[] = [];
		const sleeps: number[] = [];
		const ids = Array.from(
			{ length: 55 },
			(_, i) => `0x${i.toString(16).padStart(64, "0")}`,
		);
		const fetchFn: FetchJsonFn = async <T,>(url: string) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			seenUrls.push(url);
			await Promise.resolve();
			inFlight -= 1;
			return {
				ok: true,
				status: 200,
				data: [
					{
						conditionId: ids[0],
						closed: true,
						gameStartTime: "2026-12-23T01:00:00Z",
						clobTokenIds: JSON.stringify(["t0", "t1"]),
						outcomePrices: JSON.stringify(["1", "0"]),
						question: "Q0",
						events: [{ slug: "ev-0" }],
					},
					{
						conditionId: ids[1],
						closed: false, // must be ignored
					},
				] as unknown as T,
				error: null,
			};
		};
		const res = await fetchGammaClosedMetadata({
			conditionIds: ids,
			delayMs: 250,
			fetchFn,
			sleepFn: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(maxInFlight).toBe(1);
		expect(seenUrls).toHaveLength(2);
		for (const u of seenUrls) {
			expect(new URL(u).searchParams.get("closed")).toBe("true");
		}
		expect(sleeps).toEqual([250]);
		expect(res.markets.size).toBe(1);
		expect(res.markets.get(ids[0] ?? "")?.eventSlug).toBe("ev-0");
	});

	it("marks maker-order-lifecycle unavailable for paper mode and windows > 7d", async () => {
		const paper = await fetchMakerOrderLifecycle({
			nodeUrl: "https://poly.cognidao.org",
			billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			sinceMs: START_MS,
			untilMs: START_MS + 3_600_000,
			mode: "paper",
			nodeKey: "k",
		});
		expect(paper.status).toEqual({
			status: "unavailable",
			reason: "live_only_capability",
			count: 0,
		});
		const tooWide = await fetchMakerOrderLifecycle({
			nodeUrl: "https://poly.cognidao.org",
			billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			sinceMs: START_MS,
			untilMs: START_MS + 8 * 86_400_000,
			mode: "live",
			nodeKey: "k",
		});
		expect(tooWide.status).toEqual({
			status: "unavailable",
			reason: "window_exceeds_7d",
			count: 0,
		});
	});
});

describe("rn1-vs-poly-game alignment, bucketing, and delta tables", () => {
	it("aligns on t - gameStartTime, buckets unexplained_absence on >= 3c jumps, and computes pairing/med_pc/ROI deltas", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn1-l2-"));
		try {
			const lines = [
				JSON.stringify({
					startedAtMs: START_MS,
					eventSlug: "nba-test-1",
					markets: [
						{
							conditionId: COND_1,
							slug: "nba-test-1",
							tokenIds: ["tok-yes", "tok-no"],
							outcomes: ["Yes", "No"],
						},
					],
				}),
				// t=+10s: book 0.45 / 0.48, last print 0.45
				JSON.stringify({
					t: START_MS + 10_000,
					kind: "book",
					tokenId: "tok-yes",
					bids: [{ price: 0.45, size: 100 }],
					asks: [{ price: 0.48, size: 100 }],
				}),
				JSON.stringify({
					t: START_MS + 10_500,
					kind: "trade",
					tokenId: "tok-yes",
					side: "SELL",
					price: 0.45,
					size: 10,
				}),
				// t=+25s: +5c jump to 0.50 (above >= 3c threshold); neither RN1 nor Poly fills in [25s, 55s]
				JSON.stringify({
					t: START_MS + 25_000,
					kind: "trade",
					tokenId: "tok-yes",
					side: "BUY",
					price: 0.5,
					size: 20,
				}),
			];
			fs.writeFileSync(path.join(tmp, "game1.jsonl"), `${lines.join("\n")}\n`);
			const l2 = loadL2TapeDir(tmp, {});
			expect(l2.status.status).toBe("ok");

			const rn1Fills: Rn1Fill[] = [
				// t=+11s: passive BUY at best_bid 0.45 => predicted_passive
				{
					dedupeKey: "r1",
					conditionId: COND_1,
					tokenId: "tok-yes",
					side: "BUY",
					shares: 10,
					price: 0.45,
					notionalUsd: 4.5,
					timestampMs: START_MS + 11_000,
					title: "Game 1",
					slug: "nba-test-1",
					transactionHash: "0x1",
				},
				// t=+12s: taker BUY at best_ask 0.48 (on tok-yes) => predicted_taker
				{
					dedupeKey: "r2",
					conditionId: COND_1,
					tokenId: "tok-yes",
					side: "BUY",
					shares: 10,
					price: 0.48,
					notionalUsd: 4.8,
					timestampMs: START_MS + 12_000,
					title: "Game 1",
					slug: "nba-test-1",
					transactionHash: "0x2",
				},
				// t=+60s: complement BUY 20 shares @ 0.50 (outside jump absence window)
				{
					dedupeKey: "r3",
					conditionId: COND_1,
					tokenId: "tok-no",
					side: "BUY",
					shares: 20,
					price: 0.5,
					notionalUsd: 10.0,
					timestampMs: START_MS + 60_000,
					title: "Game 1",
					slug: "nba-test-1",
					transactionHash: "0x3",
				},
				// Game 2 (no L2): missing startTime => relSec null; 10 yes @ 0.40 + 10 no @ 0.55 => pc=0.95
				{
					dedupeKey: "r4",
					conditionId: COND_2,
					tokenId: "tok-yes",
					side: "BUY",
					shares: 10,
					price: 0.4,
					notionalUsd: 4.0,
					timestampMs: START_MS + 100_000,
					title: "Game 2",
					slug: "nba-test-2",
					transactionHash: "0x4",
				},
				{
					dedupeKey: "r5",
					conditionId: COND_2,
					tokenId: "tok-no",
					side: "BUY",
					shares: 10,
					price: 0.55,
					notionalUsd: 5.5,
					timestampMs: START_MS + 105_000,
					title: "Game 2",
					slug: "nba-test-2",
					transactionHash: "0x5",
				},
				// Unclosed overlap (must be excluded from closed game table)
				{
					dedupeKey: "r6",
					conditionId: COND_OPEN,
					tokenId: "tok-yes",
					side: "BUY",
					shares: 5,
					price: 0.5,
					notionalUsd: 2.5,
					timestampMs: START_MS + 1_000,
					title: "Open",
					slug: "open-1",
					transactionHash: "0x6",
				},
			];

			const polyOrders: PolyLifecycleOrder[] = [
				{
					orderId: "po1",
					conditionId: COND_1,
					tokenId: "tok-yes",
					side: "BUY",
					limitPrice: 0.46,
					sizeShares: 10,
					ledgerFilledShares: 10,
					placement: "limit",
					quoteLevel: 0,
					status: "filled",
					observedAtMs: START_MS + 11_500,
					updatedAtMs: START_MS + 11_500,
				},
			];

			const gammaClosed = new Map<string, GammaClosedMarket>([
				[COND_1, gammaMarket(COND_1, "nba-test-1", START_MS, [1, 0])],
				[COND_2, gammaMarket(COND_2, "nba-test-2", null, [0, 1])],
			]);

			const ok = { status: "ok" as const, reason: null, count: 1 };
			const report = reconstructRn1VsPoly({
				env: "production",
				nodeUrl: "https://poly.cognidao.org",
				billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
				mode: "live",
				bootId: "boot-1",
				rn1Wallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
				sinceMs: START_MS - 60_000,
				untilMs: START_MS + 300_000,
				generatedAtIso: "2026-12-24T00:00:00.000Z",
				jumpCents: 3,
				absenceWindowMs: 30_000,
				rn1Rpm: 60,
				gammaDelayMs: 250,
				polyLegs: [
					// Game 1: 10 yes @ 0.46 + 5 no @ 0.50 => matched=5, pairing=10/15=66.67%, pc=0.96, cost=7.10, payout=10, net=+2.90
					{
						conditionId: COND_1,
						tokenId: "tok-yes",
						side: "BUY",
						fillsCount: 1,
						shares: 10,
						notionalUsd: 4.6,
						vwap: 0.46,
					},
					{
						conditionId: COND_1,
						tokenId: "tok-no",
						side: "BUY",
						fillsCount: 1,
						shares: 5,
						notionalUsd: 2.5,
						vwap: 0.5,
					},
					// Game 2: 10 yes @ 0.44 + 10 no @ 0.54 => matched=10, pairing=100%, pc=0.98, cost=9.80, payout=10, net=+0.20
					{
						conditionId: COND_2,
						tokenId: "tok-yes",
						side: "BUY",
						fillsCount: 1,
						shares: 10,
						notionalUsd: 4.4,
						vwap: 0.44,
					},
					{
						conditionId: COND_2,
						tokenId: "tok-no",
						side: "BUY",
						fillsCount: 1,
						shares: 10,
						notionalUsd: 5.4,
						vwap: 0.54,
					},
					{
						conditionId: COND_OPEN,
						tokenId: "tok-yes",
						side: "BUY",
						fillsCount: 1,
						shares: 5,
						notionalUsd: 2.5,
						vwap: 0.5,
					},
				],
				polyConditionStats: [
					{
						conditionId: COND_1,
						eventSlug: "nba-test-1",
						marketTitle: "Game 1",
						fillsCount: 2,
						openOrdersCount: 0,
						latestDecisionAt: null,
						latestDecisionOutcome: "skipped",
						latestPlanStatus: "no_action",
						waitingReason: "price_velocity_pause",
						waitingDetail: "5c_jump",
					},
				],
				polyOrders,
				rn1Fills,
				gammaClosed,
				l2Tapes: l2.tapes,
				sources: {
					polyLedgerSnapshot: ok,
					polyOrderLifecycle: ok,
					rn1Activity: ok,
					gammaClosed: ok,
					l2Tape: l2.status,
				},
			});

			expect(report.coverage.overlappingClosedGames).toBe(2);
			expect(report.coverage.unclosedOverlap).toBe(1);

			const g1 = report.games.find((g) => g.conditionId === COND_1);
			const g2 = report.games.find((g) => g.conditionId === COND_2);
			expect(g1?.l2Present).toBe(true);
			expect(g1?.jumpSource).toBe("l2_trade");
			expect(g1?.rn1Buckets).toEqual({
				predicted_passive: 1,
				predicted_taker: 1,
				unexplained_passive: 1, // tok-no has no L2 book
				unexplained_taker: 0,
				unexplained_absence: 1, // jump at +25s with prior RN1 fills & 0 in [25s, 55s]
			});
			expect(g1?.polyUnexplainedAbsenceCount).toBe(1);
			expect(g1?.timeline.find((e) => e.actor === "RN1")?.relSec).toBe(11);
			expect(g2?.timeline.every((e) => e.relSec === null)).toBe(true);

			// RN1 game1 pc = (4.5+4.8)/20 + 0.50 = 0.965; game2 pc = 0.95 => med_pc = 0.9575
			// Poly game1 pc = 0.96; game2 pc = 0.98 => med_pc = 0.97
			expect(report.summary.rn1.medPc).toBe(0.9575);
			expect(report.summary.poly.medPc).toBe(0.97);
			expect(report.summary.deltaMedPc).toBe(0.0125);
			expect(report.summary.deltaPairingPct).not.toBeNull();
			expect(report.summary.deltaRoiPct).not.toBeNull();

			const md = formatMarkdownReport(report);
			expect(md).toContain("## Pairing, Median Pair Cost, and ROI Delta");
			expect(md).toContain("## M_RN1 Buckets & Unexplained Absence");
			expect(md).toContain("unexplained_absence");
			expect(md).toContain("price_velocity_pause");
			expect(md).toContain("+11");
			expect(md).toContain("n/a");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("parses Gamma fallback startTime, computes even/odd medians, and clamps --rn1-rpm", () => {
		expect(median([])).toBeNull();
		expect(median([0.99, 0.95, 0.97])).toBe(0.97);
		expect(median([0.94, 0.98])).toBe(0.96);

		const gm = parseGammaClosedRow({
			conditionId: COND_1,
			closed: true,
			clobTokenIds: ["a", "b"],
			outcomePrices: ["0.5", "0.5"],
			events: [{ slug: "ev-1", startTime: "2026-12-23T02:00:00Z" }],
		});
		expect(gm?.startTimeSource).toBe("event_startTime");
		expect(gm?.payoutByToken).toEqual({ a: null, b: null });

		const opts = parseCliArgs(
			["--since", "48h", "--rn1-rpm", "500", "--format", "json", "--boot-id", "b-1"],
			{},
			START_MS,
		);
		expect(opts.rn1Rpm).toBe(60);
		expect(opts.format).toBe("json");
		expect(opts.bootId).toBe("b-1");
		expect(opts.untilMs - opts.sinceMs).toBe(48 * 3_600_000);
	});
});
