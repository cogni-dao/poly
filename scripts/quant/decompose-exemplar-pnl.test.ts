// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/decompose-exemplar-pnl.test.ts
 * Purpose: Offline unit tests for Stage A/B exemplar P&L attribution helpers.
 * Scope: Pure node:test assertions (zero external network calls).
 * Invariants: Verifies market-family classification (separating daily vs hourly above,
 *   barrier, bucket, intraday up/down), price-band bucketing, Trap #12 reconciliation
 *   (CLOSED realized_pnl without double-subtracting fees, REDEEMABLE + OPEN cost basis),
 *   live-fd repricing math, faithfulness overlap shares, H1/H2 curve splitting, and verdict gates.
 * Side-effects: None.
 * Links: https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/knowledge/polymarket-data-api-v2,
 *   https://poly.cognidao.org/work/items/spike.5046
 * @internal
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	aggregateBucket,
	type ClassifiedPosition,
	classifyMarketFamily,
	classifyPositionRow,
	classifyPriceBand,
	computeActiveMidpointTsSec,
	computeCurveMetrics,
	computeFaithfulnessSlice,
	dedupePositions,
	evaluateAttributionVerdict,
	extractNextCursor,
	feeSubtypeKey,
	isMultiPeriodDegenerate,
	type MarketFamily,
	parseDecomposeArgs,
} from "./decompose-exemplar-pnl";
import type { FeeDescriptor } from "./polymarket-research-lib";

test("parseDecomposeArgs validates wallet address and defaults", () => {
	const parsed = parseDecomposeArgs([
		"--wallet",
		"0x20F35464CB70C0A0B1C4BAA512C119875B1737F8",
		"--max-closed-pages",
		"50",
	]);
	assert.equal(parsed.wallet, "0x20f35464cb70c0a0b1c4baa512c119875b1737f8");
	assert.equal(parsed.maxClosedPages, 50);
	assert.throws(() => parseDecomposeArgs(["--wallet", "not-a-wallet"]));
	assert.throws(() => parseDecomposeArgs(["--max-closed-pages", "0"]));
});

test("extractNextCursor supports nested pagination and top-level next_cursor", () => {
	assert.equal(
		extractNextCursor({ pagination: { next_cursor: "abc123" } }),
		"abc123",
	);
	assert.equal(extractNextCursor({ next_cursor: "top456" }), "top456");
	assert.equal(extractNextCursor({ pagination: { next_cursor: "  " } }), null);
	assert.equal(extractNextCursor({}), null);
});

test("classifyMarketFamily separates daily above, hourly above, intraday, barrier, and bucket", () => {
	assert.equal(
		classifyMarketFamily({
			title: "Will the price of Bitcoin be above $78,000 on December 29?",
			slug: "bitcoin-above-78000-on-december-29-2026",
		}),
		"crypto_daily_above",
	);
	assert.equal(
		classifyMarketFamily({
			title: "Bitcoin above 47,400 on December 29, 3PM ET?",
			slug: "bitcoin-above-47400-on-december-29-2026-3pm-et",
		}),
		"crypto_hourly_above",
	);
	assert.equal(
		classifyMarketFamily({
			title: "Ethereum above 1,370 on December 11, 2AM ET?",
			slug: "ethereum-above-1370-on-december-11-2026-2am-et",
		}),
		"crypto_hourly_above",
	);
	assert.equal(
		classifyMarketFamily({
			title: "Bitcoin Up or Down - December 29, 10:00AM-10:15AM ET",
			slug: "btc-updown-15m-1798556400",
		}),
		"crypto_intraday_updown",
	);
	assert.equal(
		classifyMarketFamily({
			title: "Will Bitcoin dip to $42,500 in December?",
			slug: "will-bitcoin-dip-to-42pt5k-in-december-2026",
		}),
		"crypto_barrier",
	);
	assert.equal(
		classifyMarketFamily({
			title: "Will the price of Bitcoin be between $50,000 and $52,000?",
			slug: "bitcoin-50k-52k",
		}),
		"crypto_bucket",
	);
	assert.equal(
		classifyMarketFamily({
			title: "Highest temperature in NYC on December 29?",
		}),
		"weather",
	);
	assert.equal(
		classifyMarketFamily({
			title: "Lakers vs. Celtics Spread -4.5",
		}),
		"sports",
	);
});

test("classifyPriceBand buckets exact boundaries including >0.995", () => {
	assert.equal(classifyPriceBand(0.49), "lt_0.50");
	assert.equal(classifyPriceBand(0.5), "0.50_to_0.85");
	assert.equal(classifyPriceBand(0.849), "0.50_to_0.85");
	assert.equal(classifyPriceBand(0.85), "0.85_to_0.95");
	assert.equal(classifyPriceBand(0.9499), "0.85_to_0.95");
	assert.equal(classifyPriceBand(0.95), "0.95_to_0.995");
	assert.equal(classifyPriceBand(0.995), "0.95_to_0.995");
	assert.equal(classifyPriceBand(0.996), "gt_0.995");
});

test("classifyPositionRow applies polymarket-data-api-v2 CLOSED, REDEEMABLE, and OPEN rules", () => {
	// CLOSED: entry_cost_usdc is 0, total_cost_usdc holds only fees; realized_pnl is already net.
	const closed = classifyPositionRow({
		token_id: "t1",
		condition_id: "c1",
		status: "CLOSED",
		avg_price: 0.999,
		total_size: 10,
		current_size: 0,
		current_price: 1,
		entry_cost_usdc: 0,
		entry_fees_usdc: 0.000099,
		total_cost_usdc: 0.000099,
		realized_pnl: 0.0099,
		title: "Bitcoin above 46,400 on December 29, 2PM ET?",
		end_date: "2026-12-29",
	});
	assert.ok(closed);
	assert.equal(closed.economicPnlUsd, 0.0099);
	assert.ok(Math.abs(closed.notionalUsd - 9.99) < 1e-9);
	assert.equal(closed.family, "crypto_hourly_above");
	assert.equal(closed.priceBand, "gt_0.995");
	assert.equal(closed.won, true);

	// REDEEMABLE loser at $0: current_value=0 minus total_cost_usdc.
	const redeemableLoss = classifyPositionRow({
		token_id: "t2",
		condition_id: "c2",
		status: "REDEEMABLE",
		redeemable: true,
		avg_price: 0.96,
		total_size: 100,
		current_size: 100,
		current_price: 0,
		entry_cost_usdc: 96,
		entry_fees_usdc: 0.04,
		total_cost_usdc: 96.04,
		realized_pnl: -96.04, // must NOT be summed alongside mark-to-market
		title: "Bitcoin above 80,000 on December 20?",
		end_date: "2026-12-20",
	});
	assert.ok(redeemableLoss);
	assert.ok(Math.abs(redeemableLoss.economicPnlUsd - -96.04) < 1e-9);
	assert.equal(redeemableLoss.won, false);

	// OPEN: current_size * current_price - total_cost_usdc.
	const openRow = classifyPositionRow({
		token_id: "t3",
		condition_id: "c3",
		status: "OPEN",
		avg_price: 0.0435,
		total_size: 2755.111,
		current_size: 2755.111,
		current_price: 0.9545,
		entry_cost_usdc: 119.9059,
		entry_fees_usdc: 1.14674,
		total_cost_usdc: 121.05264,
		title: "Will Bitcoin dip to $42,500 in December?",
		end_date: "2026-12-31",
	});
	assert.ok(openRow);
	const expectedOpen = 2755.111 * 0.9545 - 121.05264;
	assert.ok(Math.abs(openRow.economicPnlUsd - expectedOpen) < 1e-4);
	assert.equal(openRow.won, null);
});

test("dedupePositions keeps latest row per token_id:condition_id", () => {
	const deduped = dedupePositions([
		{ token_id: "a", condition_id: "1", status: "CLOSED", realized_pnl: 1 },
		{ token_id: "b", condition_id: "1", status: "CLOSED", realized_pnl: 2 },
		{ token_id: "a", condition_id: "1", status: "CLOSED", realized_pnl: 5 },
	]);
	assert.equal(deduped.length, 2);
	const a = deduped.find((r) => r.token_id === "a");
	assert.equal(a?.realized_pnl, 5);
});

test("aggregateBucket reprices live fd fees and splits H1/H2 chronologically", () => {
	const fdMap = {
		crypto_daily_above: { r: 0.01, e: 1, to: true },
		crypto_hourly_above: { r: 0.01, e: 1, to: true },
		crypto_intraday_updown: { r: 0.05, e: 1, to: true },
		crypto_bucket: null,
		crypto_barrier: null,
		crypto_other: null,
		sports: null,
		weather: null,
		politics_macro: null,
		other: null,
	} satisfies Record<MarketFamily, FeeDescriptor | null>;

	const rows: ClassifiedPosition[] = [
		{
			tokenId: "1",
			conditionId: "c1",
			eventId: "e1",
			status: "CLOSED",
			family: "crypto_intraday_updown",
			priceBand: "0.50_to_0.85",
			title: "BTC up/down",
			slug: "btc-updown",
			endDate: "2026-10-01",
			monthKey: "2026-10",
			eventTsSec: 100,
			avgPrice: 0.5,
			shares: 100,
			notionalUsd: 50,
			recordedEntryFeeUsd: 0,
			economicPnlUsd: 2.0,
			returnPct: 4.0,
			won: true,
			negativeRisk: false,
		},
		{
			tokenId: "2",
			conditionId: "c2",
			eventId: "e2",
			status: "CLOSED",
			family: "crypto_intraday_updown",
			priceBand: "0.50_to_0.85",
			title: "ETH up/down",
			slug: "eth-updown",
			endDate: "2026-12-01",
			monthKey: "2026-12",
			eventTsSec: 300,
			avgPrice: 0.5,
			shares: 100,
			notionalUsd: 50,
			recordedEntryFeeUsd: 0,
			economicPnlUsd: 3.0,
			returnPct: 6.0,
			won: true,
			negativeRisk: false,
		},
	];

	// Fee per row under fd={r:0.05,e:1}: 100 * 0.05 * 0.25 = 1.25 USDC => total 2.50 USDC
	// H1/H2 use repricedPnl basis consistently: H1 = 2.0 - 1.25 = 0.75, H2 = 3.0 - 1.25 = 1.75.
	const stats = aggregateBucket(rows, 200, fdMap);
	assert.equal(stats.economicPnlUsd, 5);
	assert.equal(stats.liveFdRepricedFeeUsd, 2.5);
	assert.equal(stats.liveFdRepricedPnlUsd, 2.5);
	assert.equal(stats.h1PnlUsd, 0.75);
	assert.equal(stats.h2PnlUsd, 1.75);
	assert.equal(stats.winRatePct, 100);
});

test("computeCurveMetrics and computeFaithfulnessSlice report accurate shares and H1/H2", () => {
	const curve = computeCurveMetrics([
		{ timestamp: 1_700_000_000, position_pnl: 0 },
		{ timestamp: 1_700_086_400, position_pnl: 100 },
		{ timestamp: 1_700_172_800, position_pnl: 60 },
		{ timestamp: 1_700_259_200, position_pnl: 150 },
		{ timestamp: 1_700_345_600, position_pnl: 200 },
	]);
	assert.equal(curve.finalPositionPnlUsd, 200);
	assert.equal(curve.maxDrawdownUsd, 40);
	assert.equal(curve.h1PnlUsd, 60);
	assert.equal(curve.h2PnlUsd, 140);

	const mk = (
		family: MarketFamily,
		priceBand: ClassifiedPosition["priceBand"],
		pnl: number,
	): ClassifiedPosition => ({
		tokenId: `${family}-${priceBand}-${pnl}`,
		conditionId: "c",
		eventId: "e",
		status: "CLOSED",
		family,
		priceBand,
		title: "",
		slug: "",
		endDate: "",
		monthKey: "2026-12",
		eventTsSec: 1,
		avgPrice: 0.97,
		shares: 10,
		notionalUsd: 100,
		recordedEntryFeeUsd: 0,
		economicPnlUsd: pnl,
		returnPct: pnl,
		won: pnl > 0,
		negativeRisk: false,
	});
	const rows = [
		mk("crypto_daily_above", "0.95_to_0.995", 10),
		mk("crypto_hourly_above", "gt_0.995", 90),
	];
	const slice = computeFaithfulnessSlice(
		rows,
		"daily",
		(r) => r.family === "crypto_daily_above",
		"note",
	);
	assert.equal(slice.positionSharePct, 50);
	assert.equal(slice.notionalSharePct, 50);
	assert.equal(slice.pnlSharePctOfNet, 10);
});

test("evaluateAttributionVerdict distinguishes incomplete, non-transferable, and uncovered buckets", () => {
	const baseStats = {
		count: 50,
		nEvents: 25,
		closedCount: 50,
		redeemableCount: 0,
		openCount: 0,
		upsetCount: 1,
		winRatePct: 98,
		notionalUsd: 5000,
		recordedEntryFeeUsd: 1,
		economicPnlUsd: 500,
		meanRetPct: 1,
		roiPct: 9.98,
		liveFdRepricedFeeUsd: 2,
		liveFdDeltaVsRecordedUsd: 1,
		liveFdRepricedPnlUsd: 499,
		feeDivergenceWarning: null,
		eventTStat: 2.5,
		exBest3Usd: 350,
		exBest5Usd: 250,
		h1PnlUsd: 220,
		h2PnlUsd: 280,
		liveFdUsed: { r: 0.01, e: 1, to: true },
	};

	const inc = evaluateAttributionVerdict(
		{ a: baseStats },
		22.5,
		false,
		true,
		1000,
	);
	assert.equal(inc.code, "INCOMPLETE_DATA");

	const uncovered = evaluateAttributionVerdict(
		{ crypto_barrier__lt_0_50: baseStats },
		0.4,
		false,
		true,
		1000,
	);
	assert.equal(uncovered.code, "TRANSFERABLE_MECHANISM_UNCOVERED");
	assert.equal(uncovered.survivingBuckets.length, 1);
	assert.equal(uncovered.transferableUntestedUsd, 499);

	const nonTrans = evaluateAttributionVerdict(
		{
			expired_bucket: { ...baseStats, h2PnlUsd: -10, liveFdRepricedPnlUsd: 20 },
		},
		0.4,
		false,
		true,
		1000,
	);
	assert.equal(nonTrans.code, "EXEMPLAR_EXPLAINED_NON_TRANSFERABLE");
	assert.equal(nonTrans.transferableUntestedUsd, 0);

	// Unified 10% drift gate (no 10%-15% dead zone) + redeemable/open truncation + degenerate halves.
	assert.equal(
		evaluateAttributionVerdict({ a: baseStats }, 12, false, true, 1000).code,
		"INCOMPLETE_DATA",
	);
	assert.equal(
		evaluateAttributionVerdict({ a: baseStats }, 0.4, false, true, 1000, {
			redeemableTruncated: true,
		}).code,
		"INCOMPLETE_DATA",
	);
	assert.equal(
		evaluateAttributionVerdict({ a: baseStats }, 0.4, false, true, 1000, {
			openTruncated: true,
		}).code,
		"INCOMPLETE_DATA",
	);
	assert.equal(
		evaluateAttributionVerdict({ a: baseStats }, 0.4, false, true, 1000, {
			multiPeriodDegenerate: true,
		}).code,
		"MULTI_PERIOD_UNPROVEN",
	);
});

test("regression: feeSubtypeKey, OPEN missing current_price, active midpoint, and barrier wording", () => {
	assert.equal(
		feeSubtypeKey({
			family: "crypto_intraday_updown",
			slug: "btc-updown-5m-1798556400",
		}),
		"crypto_intraday_updown:5m",
	);
	assert.equal(
		feeSubtypeKey({
			family: "crypto_intraday_updown",
			slug: "btc-updown-4h-1798563600",
		}),
		"crypto_intraday_updown:4h",
	);
	assert.equal(
		feeSubtypeKey({
			family: "crypto_intraday_updown",
			slug: "btc-updown-1d-1798563600",
		}),
		"crypto_intraday_updown:1d",
	);
	assert.equal(
		classifyMarketFamily({
			title: "XRP all time high by December 31?",
		}),
		"crypto_barrier",
	);

	// OPEN row missing current_price must fall back to current_value (not silently 0).
	const openNoPrice = classifyPositionRow({
		token_id: "t-open",
		condition_id: "c-open",
		status: "OPEN",
		avg_price: 0.5,
		total_size: 100,
		current_size: 100,
		current_value: 80,
		total_cost_usdc: 50,
		title: "Bitcoin above $50,000 on December 30?",
	});
	assert.ok(openNoPrice);
	assert.equal(openNoPrice.economicPnlUsd, 30);

	// Active-notional midpoint shifts to December ramp rather than tiny Nov dust.
	const mkRow = (ts: number, notionalUsd: number): ClassifiedPosition => ({
		tokenId: `t-${ts}-${notionalUsd}`,
		conditionId: "c",
		eventId: `e-${ts}`,
		status: "CLOSED",
		family: "crypto_daily_above",
		priceBand: "0.95_to_0.995",
		title: "",
		slug: "",
		endDate: "",
		monthKey: "2026-12",
		eventTsSec: ts,
		avgPrice: 0.96,
		shares: 10,
		notionalUsd,
		recordedEntryFeeUsd: 0,
		economicPnlUsd: 1,
		returnPct: 1,
		won: true,
		negativeRisk: false,
	});
	const rows = [mkRow(100, 10), mkRow(200, 10), mkRow(300, 1000)];
	assert.equal(computeActiveMidpointTsSec(rows), 300);
	assert.equal(isMultiPeriodDegenerate(rows, 300), true);
});
