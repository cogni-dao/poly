// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `scripts/quant/rn1-vs-poly-game.ts` (task.1791071258):
 *   - RN1 `/v2/activity` throttling (<= 60 req/min), intra-page duplicate preservation,
 *     cross-page dedupe, and hard refusal of `/v2/trades`
 *   - Sequential Gamma `closed=true` matching (concurrency === 1) and index-preserving
 *     `outcomePrices` parsing (`["bad", "1"]`, `["", "1"]`, `[1, 0]`)
 *   - Real `capture-game.mjs` JSONL parsing (`header`, `ws` single/array, `gap` `fromMs`/`toMs`)
 *   - Silent gap lookup & gap-crossing reset (no stale books, no false jumps)
 *   - BUY vs SELL fill polarity, sub-cent spread tolerance, missing-L2 honesty
 *   - `fill_print` jump strict `>` (no self-suppression), end-of-window censoring, paper-mode `n/a`
 *   - Pairing %, `med_pc`, and ROI delta tables in Markdown and JSON
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	assertActivityEndpointOnly,
	classifyRn1Fill,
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

describe("rn1-vs-poly-game endpoint guards, throttling, and Gamma parsing", () => {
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

	it("throttles RN1 /v2/activity to <= 60 req/min, dedupes across pages, and preserves distinct intra-page fills", async () => {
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
		const fetchFn: FetchJsonFn = async <T>(url: string) => {
			urls.push(url);
			const page = urls.length;
			return {
				ok: true,
				status: 200,
				data: {
					// Page 1 has two identical fills; page 2 repeats the first one (overlap).
					data: page === 1 ? [row, row] : [row],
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
			maxRpm: 120,
			fetchFn,
			nowFn: () => now,
			sleepFn: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
		});
		expect(res.status.status).toBe("ok");
		expect(res.fills).toHaveLength(2);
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
		const fetchFn: FetchJsonFn = async <T>(url: string) => {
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
					{ conditionId: ids[1], closed: false },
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

	it("preserves outcomePrices indices on malformed, blank, and numeric entries", () => {
		const bad = parseGammaClosedRow({
			conditionId: COND_1,
			closed: true,
			clobTokenIds: ["tok-0", "tok-1"],
			outcomePrices: ["bad", "1"],
		});
		expect(bad?.payoutByToken).toEqual({ "tok-0": null, "tok-1": 1 });

		const blank = parseGammaClosedRow({
			conditionId: COND_1,
			closed: true,
			clobTokenIds: ["tok-0", "tok-1"],
			outcomePrices: ["", "1"],
		});
		expect(blank?.payoutByToken).toEqual({ "tok-0": null, "tok-1": 1 });

		const numeric = parseGammaClosedRow({
			conditionId: COND_1,
			closed: true,
			clobTokenIds: ["tok-0", "tok-1"],
			outcomePrices: [1, 0],
		});
		expect(numeric?.payoutByToken).toEqual({ "tok-0": 1, "tok-1": 0 });
	});

	it("marks maker-order-lifecycle unavailable for paper mode and windows > 7d, and rejects '..' boot-id", async () => {
		const paper = await fetchMakerOrderLifecycle({
			nodeUrl: "https://poly.cognidao.org",
			billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			sinceMs: START_MS,
			untilMs: START_MS + 3_600_000,
			mode: "paper",
			nodeKey: "k",
		});
		expect(paper.status.reason).toBe("live_only_capability");

		const tooWide = await fetchMakerOrderLifecycle({
			nodeUrl: "https://poly.cognidao.org",
			billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			sinceMs: START_MS,
			untilMs: START_MS + 8 * 86_400_000,
			mode: "live",
			nodeKey: "k",
		});
		expect(tooWide.status.reason).toBe("window_exceeds_7d");

		expect(() => parseCliArgs(["--boot-id", ".."], {}, START_MS)).toThrow(
			/Invalid --boot-id/,
		);
	});
});

describe("rn1-vs-poly-game capture-game.mjs L2 alignment, bucketing, and delta tables", () => {
	it("inverts BUY vs SELL polarity, respects sub-cent spreads, and keeps missing L2 explicit", () => {
		const book = {
			timestampMs: START_MS,
			bestBid: 0.45,
			bestAsk: 0.48,
			spread: 0.03,
			lastPrint: 0.46,
			tapeGap: false,
		};
		expect(classifyRn1Fill("BUY", 0.45, book)).toBe("predicted_passive");
		expect(classifyRn1Fill("BUY", 0.48, book)).toBe("predicted_taker");
		expect(classifyRn1Fill("SELL", 0.45, book)).toBe("predicted_taker");
		expect(classifyRn1Fill("SELL", 0.48, book)).toBe("predicted_passive");

		// Sub-cent spread (0.002): tolerance must shrink below spread/2 so bid stays passive.
		const tight = {
			timestampMs: START_MS,
			bestBid: 0.5,
			bestAsk: 0.502,
			spread: 0.002,
			lastPrint: 0.5,
			tapeGap: false,
		};
		expect(classifyRn1Fill("BUY", 0.5, tight)).toBe("predicted_passive");
		expect(classifyRn1Fill("BUY", 0.502, tight)).toBe("predicted_taker");

		expect(classifyRn1Fill("BUY", 0.5, null)).toBe("no_l2");
		expect(classifyRn1Fill("BUY", 0.5, { ...book, tapeGap: true })).toBe(
			"tape_gap",
		);
	});

	it("parses real capture-game.mjs ws/gap lines, resets state across gaps, and computes delta tables", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn1-l2-"));
		try {
			const lines = [
				JSON.stringify({
					kind: "header",
					startedAtMs: START_MS,
					event: { slug: "nba-test-1", id: "1" },
					markets: [
						{
							conditionId: COND_1,
							slug: "nba-test-1",
							tokenIds: ["tok-yes", "tok-no"],
							outcomes: ["Yes", "No"],
						},
					],
				}),
				// Array WS frame with book + trade
				JSON.stringify({
					kind: "ws",
					recvMs: START_MS + 10_000,
					monoMs: 100,
					frame: [
						{
							event_type: "book",
							asset_id: "tok-yes",
							bids: [{ price: "0.45", size: "100" }],
							asks: [{ price: "0.48", size: "100" }],
						},
						{
							event_type: "last_trade_price",
							asset_id: "tok-yes",
							price: "0.45",
							size: "10",
							side: "SELL",
						},
					],
				}),
				// Single WS frame: +5c jump at +25s; no fills in (25s, 55s] => unexplained_absence
				JSON.stringify({
					kind: "ws",
					recvMs: START_MS + 25_000,
					monoMs: 250,
					frame: {
						event_type: "last_trade_price",
						asset_id: "tok-yes",
						price: "0.50",
						size: "20",
						side: "BUY",
					},
				}),
				// Disconnect gap [70s, 90s], then jump across gap to 0.70 at +95s (MUST NOT fire a non-gap jump)
				JSON.stringify({
					kind: "gap",
					fromMs: START_MS + 70_000,
					toMs: START_MS + 90_000,
					reason: "ws_disconnect",
				}),
				JSON.stringify({
					kind: "ws",
					recvMs: START_MS + 95_000,
					monoMs: 950,
					frame: {
						event_type: "last_trade_price",
						asset_id: "tok-yes",
						price: "0.70",
						size: "5",
						side: "BUY",
					},
				}),
			];
			fs.writeFileSync(path.join(tmp, "game1.jsonl"), `${lines.join("\n")}\n`);
			const l2 = loadL2TapeDir(tmp, {});
			expect(l2.status.status).toBe("ok");

			const rn1Fills: Rn1Fill[] = [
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
				// Inside silent gap [70s, 90s] => unclassified:tape_gap (NOT stale pre-gap book!)
				{
					dedupeKey: "r-gap",
					conditionId: COND_1,
					tokenId: "tok-yes",
					side: "BUY",
					shares: 5,
					price: 0.5,
					notionalUsd: 2.5,
					timestampMs: START_MS + 80_000,
					title: "Game 1",
					slug: "nba-test-1",
					transactionHash: "0xgap",
				},
				// Complement tok-no has no L2 book => unclassified:no_l2 (NOT unexplained_passive!)
				{
					dedupeKey: "r3",
					conditionId: COND_1,
					tokenId: "tok-no",
					side: "BUY",
					shares: 25,
					price: 0.5,
					notionalUsd: 12.5,
					timestampMs: START_MS + 60_000,
					title: "Game 1",
					slug: "nba-test-1",
					transactionHash: "0x3",
				},
				// Game 2 (no L2): fill_print jump at +105s (0.40 -> 0.55) with only 1 fill => censored at +120s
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

			const g1 = report.games.find((g) => g.conditionId === COND_1);
			const g2 = report.games.find((g) => g.conditionId === COND_2);
			expect(g1?.l2Present).toBe(true);
			expect(g1?.jumpSource).toBe("l2_trade");
			// Only the +25s jump fires (gap jump 0.50 -> 0.70 across [70s, 90s] was reset!).
			expect(g1?.jumps).toHaveLength(1);
			expect(g1?.rn1Buckets).toEqual({
				predicted_passive: 1,
				predicted_taker: 1,
				unexplained_passive: 0,
				unexplained_taker: 0,
				unexplained_absence: 1,
			});
			expect(g1?.rn1NoL2Fills).toBe(1);
			expect(g1?.rn1TapeGapFills).toBe(1);
			const gapEntry = g1?.timeline.find(
				(e) => e.timestampMs === START_MS + 80_000,
			);
			expect(gapEntry?.tapeGap).toBe(true);
			expect(gapEntry?.bestBid).toBeNull();
			expect(g2?.timeline.every((e) => e.relSec === null)).toBe(true);

			const md = formatMarkdownReport(report);
			expect(md).toContain("unclassified_no_l2");
			expect(md).toContain("unclassified_tape_gap");
			expect(md).toContain("price_velocity_pause");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("does not self-suppress fill_print absence, censors end-of-window jumps, and reports n/a in paper mode", () => {
		const gammaClosed = new Map<string, GammaClosedMarket>([
			[COND_1, gammaMarket(COND_1, "nba-fp", START_MS, [1, 0])],
		]);
		const rn1Fills: Rn1Fill[] = [
			{
				dedupeKey: "a",
				conditionId: COND_1,
				tokenId: "tok-yes",
				side: "BUY",
				shares: 10,
				price: 0.4,
				notionalUsd: 4,
				timestampMs: START_MS + 10_000,
				title: "G",
				slug: "nba-fp",
				transactionHash: "0xa",
			},
			// +10c fill_print jump at +20s -> triggers unexplained_absence (strict `>` excludes self)
			{
				dedupeKey: "b",
				conditionId: COND_1,
				tokenId: "tok-yes",
				side: "BUY",
				shares: 10,
				price: 0.5,
				notionalUsd: 5,
				timestampMs: START_MS + 20_000,
				title: "G",
				slug: "nba-fp",
				transactionHash: "0xb",
			},
			// +10c fill_print jump at +95s with untilMs = +100s and absenceWindow = 30s -> censored
			{
				dedupeKey: "c",
				conditionId: COND_1,
				tokenId: "tok-yes",
				side: "BUY",
				shares: 10,
				price: 0.6,
				notionalUsd: 6,
				timestampMs: START_MS + 95_000,
				title: "G",
				slug: "nba-fp",
				transactionHash: "0xc",
			},
		];
		const ok = { status: "ok" as const, reason: null, count: 1 };
		const unavail = {
			status: "unavailable" as const,
			reason: "live_only_capability",
			count: 0,
		};
		const report = reconstructRn1VsPoly({
			env: "candidate-a",
			nodeUrl: "https://poly-test.cognidao.org",
			billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			mode: "paper",
			bootId: null,
			rn1Wallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
			sinceMs: START_MS,
			untilMs: START_MS + 100_000,
			generatedAtIso: "2026-12-24T00:00:00.000Z",
			jumpCents: 5,
			absenceWindowMs: 30_000,
			rn1Rpm: 60,
			gammaDelayMs: 250,
			polyLegs: [
				{
					conditionId: COND_1,
					tokenId: "tok-yes",
					side: "BUY",
					fillsCount: 1,
					shares: 10,
					notionalUsd: 5,
					vwap: 0.5,
				},
			],
			polyConditionStats: [],
			polyOrders: [],
			rn1Fills,
			gammaClosed,
			l2Tapes: new Map(),
			sources: {
				polyLedgerSnapshot: ok,
				polyOrderLifecycle: unavail,
				rn1Activity: ok,
				gammaClosed: ok,
				l2Tape: unavail,
			},
		});
		expect(report.totalJumps).toBe(2);
		expect(report.censoredJumps).toBe(1);
		expect(report.rn1Buckets.unexplained_absence).toBe(1);
		expect(report.polyUnexplainedAbsenceTotal).toBeNull();
		expect(report.rn1NoL2Fills).toBe(3);
		expect(report.rn1Buckets.unexplained_passive).toBe(0);
		expect(formatMarkdownReport(report)).toContain("censored=1) | 1 | n/a |");
	});

	it("computes medians and clamps --rn1-rpm", () => {
		expect(median([])).toBeNull();
		expect(median([0.99, 0.95, 0.97])).toBe(0.97);
		expect(median([0.94, 0.98])).toBe(0.96);
		const opts = parseCliArgs(
			[
				"--since",
				"48h",
				"--rn1-rpm",
				"500",
				"--format",
				"json",
				"--boot-id",
				"b-1",
			],
			{},
			START_MS,
		);
		expect(opts.rn1Rpm).toBe(60);
		expect(opts.format).toBe("json");
		expect(opts.bootId).toBe("b-1");
		expect(opts.untilMs - opts.sinceMs).toBe(48 * 3_600_000);
	});
});
