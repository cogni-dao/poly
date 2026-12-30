// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/sports-feed-latency-benchmark.test.ts
 * Purpose: Offline unit tests for spike.5026 latency benchmark parsers,
 *   cache-header extraction, directional ask-reprice matching, CDF math,
 *   RN1 fill reconciliation, Type-II scoped verdicts, and 11 KiB payload cap.
 * Scope: Zero network I/O; runs with `pnpm exec tsx --test`.
 * Links: scripts/quant/sports-feed-latency-benchmark.ts, work/items/spike.5026
 * @internal
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildScopedVerdict,
	canonicalTeamCode,
	classifyNbaPlay,
	classifyNhlPlay,
	compactResultToBudget,
	computeLatencyCdf,
	matchPolyAskReprice,
	parseCacheHeaders,
	reconcileRn1Fills,
} from "./sports-feed-latency-benchmark";

test("classifyNbaPlay classifies SC_3PT (scoring team), TURNOVER (gaining opponent), SC_2PT, FREE_THROW", () => {
	const ctx = {
		awayAbbrev: "CHI",
		homeAbbrev: "ATL",
		awayTeamId: "4",
		homeTeamId: "1",
	};

	const three = classifyNbaPlay(
		{
			id: "101",
			scoringPlay: true,
			scoreValue: 3,
			team: { id: "4", abbreviation: "CHI" },
			type: { text: "Three Point Jump Shot" },
			awayScore: 10,
			homeScore: 8,
			period: { number: 1 },
			clock: { displayValue: "8:12" },
			wallclock: "2026-12-30T00:05:10Z",
		},
		ctx,
	);
	assert.equal(three.kind, "SC_3PT");
	assert.equal(three.favoredSide, "away");
	assert.equal(three.favoredTeamAbbrev, "CHI");
	assert.equal(three.scoreDelta, 3);
	assert.equal(three.wallclockMs, Date.parse("2026-12-30T00:05:10Z"));

	// TURNOVER by CHI must favor ATL (gaining team per RN1-A8).
	const tov = classifyNbaPlay(
		{
			id: "102",
			scoringPlay: false,
			team: { id: "4", abbreviation: "CHI" },
			type: { text: "Bad Pass Turnover" },
			text: "Coby White bad pass turnover (Trae Young steals)",
		},
		ctx,
	);
	assert.equal(tov.kind, "TURNOVER");
	assert.equal(tov.teamAbbrev, "CHI");
	assert.equal(tov.favoredSide, "home");
	assert.equal(tov.favoredTeamAbbrev, "ATL");

	// cdn.nba.com schema
	const cdnThree = classifyNbaPlay(
		{
			actionNumber: 44,
			actionType: "3pt",
			subType: "Jump Shot",
			teamTricode: "ATL",
			scoreAway: "10",
			scoreHome: "11",
			timeActual: "2026-12-30T00:05:30Z",
		},
		ctx,
	);
	assert.equal(cdnThree.kind, "SC_3PT");
	assert.equal(cdnThree.favoredSide, "home");
	assert.equal(cdnThree.favoredTeamAbbrev, "ATL");

	const ft = classifyNbaPlay(
		{
			id: "103",
			scoringPlay: true,
			scoreValue: 1,
			team: { id: "1" },
			type: { text: "Free Throw 1 of 2" },
		},
		ctx,
	);
	assert.equal(ft.kind, "FREE_THROW");

	const two = classifyNbaPlay(
		{
			id: "104",
			scoringPlay: true,
			scoreValue: 2,
			team: { id: "1" },
			type: { text: "Layup Shot" },
		},
		ctx,
	);
	assert.equal(two.kind, "SC_2PT");
	assert.equal(two.favoredSide, "home");
});

test("classifyNhlPlay handles NHL official and ESPN schemas", () => {
	const ctx = {
		awayAbbrev: "CBJ",
		homeAbbrev: "MTL",
		awayTeamId: "29",
		homeTeamId: "8",
	};

	const goal = classifyNhlPlay(
		{
			eventId: 500,
			typeDescKey: "goal",
			periodDescriptor: { number: 1 },
			timeRemaining: "12:14",
			details: { eventOwnerTeamId: 8, awayScore: 0, homeScore: 1 },
		},
		"nhl_official",
		ctx,
	);
	assert.equal(goal.kind, "GOAL");
	assert.equal(goal.favoredSide, "home");
	assert.equal(goal.favoredTeamAbbrev, "MTL");
	assert.equal(goal.homeScore, 1);

	const pen = classifyNhlPlay(
		{ eventId: 501, typeDescKey: "penalty", details: { eventOwnerTeamId: 29 } },
		"nhl_official",
		ctx,
	);
	assert.equal(pen.kind, "PENALTY");
	assert.equal(pen.favoredSide, "away");

	const espnGoal = classifyNhlPlay(
		{
			id: "g1",
			scoringPlay: true,
			team: { id: "29", abbreviation: "CBJ" },
			type: { text: "Goal" },
			awayScore: 1,
			homeScore: 1,
		},
		"espn",
		ctx,
	);
	assert.equal(espnGoal.kind, "GOAL");
	assert.equal(espnGoal.favoredSide, "away");
});

test("canonicalTeamCode normalizes Polymarket/ESPN/NHL aliases", () => {
	assert.equal(canonicalTeamCode("nba", "SA"), "SAS");
	assert.equal(canonicalTeamCode("nba", "NY"), "NYK");
	assert.equal(canonicalTeamCode("nba", "GS"), "GSW");
	assert.equal(canonicalTeamCode("nhl", "MON"), "MTL");
	assert.equal(canonicalTeamCode("nhl", "LAS"), "VGK");
	assert.equal(canonicalTeamCode("nhl", "CAL"), "CGY");
	assert.equal(canonicalTeamCode("nhl", "SJ"), "SJS");
	assert.equal(canonicalTeamCode("nhl", "TB"), "TBL");
});

test("parseCacheHeaders extracts max-age, s-maxage, Age, and cf-cache-status", () => {
	const hdrs = parseCacheHeaders({
		"Cache-Control": "no-transform, max-age=10, s-maxage=19",
		Age: "18",
		ETag: 'W/"abc"',
		"CF-Cache-Status": "HIT",
		Date: "Tue, 29 Dec 2026 23:55:00 GMT",
	});
	assert.equal(hdrs.maxAgeSec, 10);
	assert.equal(hdrs.sMaxAgeSec, 19);
	assert.equal(hdrs.ageSec, 18);
	assert.equal(hdrs.cfCacheStatus, "HIT");
	assert.equal(hdrs.etag, 'W/"abc"');
	assert.ok(hdrs.dateMs !== null);
});

test("matchPolyAskReprice computes negative dt when feed beats Poly and positive when Poly leads", () => {
	const base = 1_700_000_000_000;
	const history = [
		{
			recvMs: base - 10_000,
			tokenIdx: 0 as const,
			bestBid: 0.49,
			bestAsk: 0.5,
			mid: 0.495,
			lastTrade: null,
		},
		{
			recvMs: base - 10_000,
			tokenIdx: 1 as const,
			bestBid: 0.5,
			bestAsk: 0.51,
			mid: 0.505,
			lastTrade: null,
		},
		{
			recvMs: base + 5_000,
			tokenIdx: 0 as const,
			bestBid: 0.52,
			bestAsk: 0.53,
			mid: 0.525,
			lastTrade: 0.52,
		},
		{
			recvMs: base + 5_000,
			tokenIdx: 1 as const,
			bestBid: 0.47,
			bestAsk: 0.48,
			mid: 0.475,
			lastTrade: null,
		},
	];

	// Poly repriced at base+5000; feed arrived at base+2000 (beat Poly by 3s!)
	const lead = matchPolyAskReprice(history, {
		feedArrivalMs: base + 2_000,
		prevPollMs: base,
		wallclockMs: base,
		favoredOutcomeIdx: 0,
	});
	assert.equal(lead.matched1c, true);
	assert.equal(lead.matched2c, true);
	assert.equal(lead.matched3c, true);
	assert.equal(lead.dtRawMs, -3_000);
	assert.equal(lead.dtPollAdjMs, -4_000);
	assert.equal(lead.dtBestCaseMs, -5_000);
	assert.equal(lead.feedBeatPoly1c, true);

	// Feed arrived at base+20000 (lagged Poly by 15s!)
	const lag = matchPolyAskReprice(history, {
		feedArrivalMs: base + 20_000,
		prevPollMs: base + 17_000,
		wallclockMs: base,
		favoredOutcomeIdx: 0,
	});
	assert.equal(lag.matched1c, true);
	assert.equal(lag.dtRawMs, 15_000);
	assert.equal(lag.dtBestCaseMs, 12_000);
	assert.equal(lag.dtVsWallclockMs, 20_000);
	assert.equal(lag.feedBeatPoly1c, false);

	// Opposing outcome check should not match wrong-side ask move.
	const wrongSide = matchPolyAskReprice(history, {
		feedArrivalMs: base + 20_000,
		prevPollMs: base + 17_000,
		wallclockMs: base,
		favoredOutcomeIdx: 1,
	});
	assert.equal(wrongSide.matched1c, false);
});

test("computeLatencyCdf returns exact quantiles and empty safety", () => {
	const empty = computeLatencyCdf([]);
	assert.equal(empty.n, 0);
	assert.equal(empty.p50, null);
	assert.equal(empty.pctFeedFirst, null);

	const cdf = computeLatencyCdf([-1000, 0, 1000, 2000, 5000]);
	assert.equal(cdf.n, 5);
	assert.equal(cdf.p50, 1000);
	assert.equal(cdf.min, -1000);
	assert.equal(cdf.max, 5000);
	assert.equal(cdf.pctFeedFirst, 20);
	assert.equal(cdf.pctPolyFirst, 60);
});

test("reconcileRn1Fills tags proxy TAKER vs MAKER and measures dt vs reprice", () => {
	const t = 1_700_000_000_000;
	const tokenHistory = new Map([
		[
			"tokA",
			[
				{
					recvMs: t - 2_000,
					tokenIdx: 0 as const,
					bestBid: 0.49,
					bestAsk: 0.51,
					mid: 0.5,
					lastTrade: null,
				},
			],
		],
	]);
	const plays = new Map([
		[
			"0xcid1",
			[
				{
					gameKey: "nba:CHI_ATL",
					conditionId: "0xcid1",
					kind: "SC_3PT" as const,
					feedArrivalMs: t + 12_000,
					wallclockMs: t,
					polyReprice1cMs: t + 4_000,
				},
			],
		],
	]);
	const recon = reconcileRn1Fills(
		[
			{
				conditionId: "0xCID1",
				tokenId: "tokA",
				side: "BUY",
				price: 0.51,
				size: 100,
				usdcSize: 51,
				timestampMs: t + 2_000,
				txHash: "0x1",
				eventSlug: "nba-chi-atl-2026-12-29",
				outcome: "Bulls",
			},
			{
				conditionId: "0xCID1",
				tokenId: "tokA",
				side: "BUY",
				price: 0.49,
				size: 50,
				usdcSize: 24.5,
				timestampMs: t + 3_000,
				txHash: "0x2",
				eventSlug: "nba-chi-atl-2026-12-29",
				outcome: "Bulls",
			},
		],
		tokenHistory,
		plays,
	);
	assert.equal(recon.overlapFills, 2);
	assert.equal(recon.proxyTakerCount, 1);
	assert.equal(recon.proxyMakerCount, 1);
	assert.equal(recon.nearPlayCount, 2);
	assert.equal(recon.dtRn1MinusPolyReprice.p50, -1_500);
	assert.equal(recon.dtFeedMinusRn1.p50, 9_500);
});

test("buildScopedVerdict enforces Type-II Epistemic Symmetry", () => {
	const v403 = buildScopedVerdict({
		feedId: "cdn_nba_scoreboard",
		testedScope: "EU REST GET",
		httpStatuses: { "403": 3 },
		nMatched1c: 0,
		dtRawCdf: computeLatencyCdf([]),
		dtBestCaseCdf: computeLatencyCdf([]),
		notTested: ["residential_proxy"],
	});
	assert.equal(v403.verdict, "UNPROVEN");

	const vSmall = buildScopedVerdict({
		feedId: "espn_nba_summary_plain",
		testedScope: "EU REST GET",
		httpStatuses: { "200": 10 },
		nMatched1c: 5,
		dtRawCdf: computeLatencyCdf([5000, 6000, 7000, 8000, 9000]),
		dtBestCaseCdf: computeLatencyCdf([3000, 4000, 5000, 6000, 7000]),
		notTested: ["push_ws"],
	});
	assert.equal(vSmall.verdict, "UNPROVEN");

	const vRej = buildScopedVerdict({
		feedId: "espn_nba_summary_plain",
		testedScope: "EU REST poll 2.5s",
		httpStatuses: { "200": 40 },
		nMatched1c: 12,
		dtRawCdf: computeLatencyCdf([
			5000, 8000, 9000, 12000, 15000, 16000, 17000, 18000, 19000, 20000, 21000,
			22000,
		]),
		dtBestCaseCdf: computeLatencyCdf([
			2000, 5000, 6000, 9000, 12000, 13000, 14000, 15000, 16000, 17000, 18000,
			19000,
		]),
		notTested: ["paid_push"],
	});
	assert.equal(vRej.verdict, "BASELINE_REJECTED");
	assert.equal(vRej.p5TakerSnipeDirection, "REJECT_THIS_MODE");
	assert.deepEqual(vRej.notTested, ["paid_push"]);

	const vPass = buildScopedVerdict({
		feedId: "hypothetical_arena_ws",
		testedScope: "WS push",
		httpStatuses: { "101": 1 },
		nMatched1c: 10,
		dtRawCdf: computeLatencyCdf([
			-4000, -3000, -2500, -2000, -1500, -1000, -500, 100, 200, 300,
		]),
		dtBestCaseCdf: computeLatencyCdf([
			-4000, -3000, -2500, -2000, -1500, -1000, -500, 100, 200, 300,
		]),
		notTested: [],
	});
	assert.equal(vPass.verdict, "PASS_CANDIDATE");
});

test("compactResultToBudget enforces <= 11,000 byte cap on oversized payloads", () => {
	const bigGames = Array.from({ length: 40 }, (_, i) => ({
		slug: `nba-team-a-team-b-very-long-slug-${i}`,
		sport: "nba",
		sd: 0,
		kalshiTicker: `KXNBAGAME-26DEC29-${i}`,
		extra: "x".repeat(300),
	}));
	const packed = compactResultToBudget(
		{ games: bigGames, verdicts: [], feeds: {} },
		11_000,
	);
	assert.equal(packed.truncated, true);
	assert.ok(
		packed.bytes <= 11_000,
		`expected <= 11000 bytes, got ${packed.bytes}`,
	);
});
