// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/negrisk-ecosystem.test.ts
 * Purpose: Unit tests for full-book drawdown/reconciliation math, Cross-Event Binary<->NegRisk Direction A/B parity & clause-equivalence audit, tick snapping, strict trade-through fill checks, and MERGE/CONVERSION cashflow conservation (`spike.5044`).
 * Scope: Pure deterministic tests only; zero network I/O.
 * Links: https://poly.cognidao.org/work/items/spike.5044
 * @internal
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	computeCurveSummary,
	computeDrawdown,
	dedupePositions,
	hasClosedOverlap,
	reconcilePositions,
} from "./negrisk-ecosystem-audit";
import {
	NegRiskPortfolio,
	studentTQuantile,
	tradeThroughFillShares,
} from "./negrisk-multiday-replay";
import {
	applyShadowFill,
	auditClauseEquivalence,
	type CrossEventCandidate,
	computeParityMetrics,
	computeShadowReconError,
	computeTakerFee,
	evaluatePairDirection,
	type NormalizedBook,
	type ParsedBinaryMilestone,
	type ParsedNegRiskEvent,
	type ShadowBookState,
	type ShadowFillLedgerEntry,
	snapToTick,
	sortedQuantile,
} from "./negrisk-surface-matcher";

function makeBook(
	tokenId: string,
	bestBid: number,
	bestAsk: number,
	size = 100,
	tickSize = 0.01,
): NormalizedBook {
	return {
		tokenId,
		conditionId: `cid-${tokenId}`,
		bids: [{ price: bestBid, size }],
		asks: [{ price: bestAsk, size }],
		bestBid,
		bestAsk,
		spread: bestAsk - bestBid,
		tickSize,
		tsMs: 1_700_000_000_000,
	};
}

describe("negrisk-ecosystem-audit math", () => {
	it("computes peak-based and final-based drawdowns accurately across curves", () => {
		const dd = computeDrawdown([
			{ ts: 1, val: 100 },
			{ ts: 2, val: 200 },
			{ ts: 3, val: 180 },
			{ ts: 4, val: 300 },
			{ ts: 5, val: 285 },
		]);
		assert.equal(dd.maxDdUsd, 20);
		assert.ok(Math.abs(dd.maxDdPctOfPeak - 10) < 1e-9);
		assert.ok(Math.abs(dd.maxDdPctOfFinal - (20 / 285) * 100) < 1e-9);
	});

	it("reconciles OPEN+REDEEMABLE+CLOSED without double-counting overlapping tokens or entry fees", () => {
		const curve = computeCurveSummary([
			{
				timestamp: 1_700_000_000,
				position_pnl: 100,
				economic_pnl: 105,
				trade_pnl: 110,
				realized_pnl: 100,
				unrealized_pnl: 0,
				wallet_income: 5,
				volume_usdc: 1000,
				trade_count: 10,
			},
			{
				timestamp: 1_700_000_000 + 86_400 * 60,
				position_pnl: 1000,
				economic_pnl: 1050,
				trade_pnl: 1100,
				realized_pnl: 800,
				unrealized_pnl: 200,
				wallet_income: 50,
				volume_usdc: 10_000,
				trade_count: 100,
			},
		]);
		const { rows, duplicateCount } = dedupePositions([
			{
				proxy_wallet: "0xabc",
				token_id: "t1",
				condition_id: "c1",
				status: "OPEN",
				realized_pnl: 50,
				unrealized_pnl: 210,
				total_pnl: 260,
				total_cost_usdc: 500,
				entry_fees_usdc: 10,
				current_value: 700,
				negative_risk: true,
			},
			// Duplicate REDEEMABLE row returned by OPEN fetch
			{
				proxy_wallet: "0xabc",
				token_id: "t2",
				condition_id: "c2",
				status: "OPEN",
				realized_pnl: -10,
				unrealized_pnl: -90,
				total_pnl: -100,
				total_cost_usdc: 100,
				current_value: 0,
				negative_risk: true,
			},
			{
				proxy_wallet: "0xabc",
				token_id: "t2",
				condition_id: "c2",
				status: "REDEEMABLE",
				realized_pnl: -10,
				unrealized_pnl: -90,
				total_pnl: -100,
				total_cost_usdc: 100,
				current_value: 0,
				negative_risk: true,
			},
			{
				proxy_wallet: "0xabc",
				token_id: "t3",
				condition_id: "c3",
				status: "CLOSED",
				realized_pnl: 840,
				unrealized_pnl: 0,
				total_pnl: 840,
				negative_risk: false,
			},
		]);
		assert.equal(duplicateCount, 1);
		assert.equal(rows.length, 3);
		const rec = reconcilePositions(rows, curve);
		assert.equal(rec.sumTotalPnl, 1000);
		assert.equal(rec.diffVsPositionPnl, 0);
		assert.equal(rec.splitConversionCostBasisDistorted, false);
		assert.equal(rec.openUnrealizedNetFees, 200);
		assert.equal(rec.diffOpenUnrealVsCurve, 0);
		assert.equal(rec.negRiskCount, 2);
		assert.equal(rec.negRiskPnl, 160);
		// Trigger Trap #12 flag when SPLIT/CONVERSION distorts positions sum > 5% vs user-pnl curve.
		const distorted = reconcilePositions(rows, { ...curve, positionPnl: 400 });
		assert.equal(distorted.splitConversionCostBasisDistorted, true);
	});

	it("detects meet-in-the-middle overlap between DESC and ASC realized-PnL walks", () => {
		assert.equal(hasClosedOverlap(Number.POSITIVE_INFINITY, -10), false);
		assert.equal(hasClosedOverlap(5, Number.NEGATIVE_INFINITY), false);
		assert.equal(hasClosedOverlap(4.32, -1768.32), false);
		assert.equal(hasClosedOverlap(0.0, 0.0), true);
		assert.equal(hasClosedOverlap(-0.15, 0.02), true);
	});
});

describe("negrisk-surface-matcher math", () => {
	it("snaps BUY floor and SELL ceil conservatively and sorts quantiles properly", () => {
		assert.equal(snapToTick(0.456, 0.01, "BUY"), 0.45);
		assert.equal(snapToTick(0.451, 0.01, "SELL"), 0.46);
		assert.equal(snapToTick(0.4567, 0.001, "BUY"), 0.456);
		assert.equal(sortedQuantile([10, 1, 5, 2, 9], 0.5), 5);
		assert.equal(sortedQuantile([10, 1, 5, 2, 9], 0.0), 1);
	});

	it("computes exact Polymarket taker fee and rejects sentinel rates", () => {
		assert.equal(computeTakerFee(100, 0.5, { r: 0.05, e: 1, to: true }), 1.25);
		assert.equal(computeTakerFee(100, 0.5, { r: 0, e: 1, to: true }), 0);
		assert.ok(
			Number.isNaN(computeTakerFee(10, 0.5, { r: 1000, e: 1, to: true })),
		);
	});

	it("computes Direction A ($1 payoff) and Direction B ($k payoff / $1 locked with CONVERSION)", () => {
		const m = computeParityMetrics({
			shares: 25,
			daysToExpiry: 36.5,
			polarityNegated: false,
			binYesBook: makeBook("binY", 0.58, 0.62),
			binNoBook: makeBook("binN", 0.36, 0.4),
			binFd: { r: 0.01, e: 1, to: true },
			nrYesBooks: [makeBook("nrY1", 0.25, 0.28), makeBook("nrY2", 0.3, 0.33)],
			nrNoBooks: [makeBook("nrN1", 0.7, 0.74), makeBook("nrN2", 0.65, 0.69)],
			nrFds: [
				{ r: 0.01, e: 1, to: true },
				{ r: 0.01, e: 1, to: true },
			],
		});
		// Dir A bid-bid: 1 - (0.36 + 0.25 + 0.30) = +0.09
		assert.ok(Math.abs((m.dirABidBidGross ?? 0) - 0.09) < 1e-6);
		// Dir B bid-bid (k=2): 2 - (0.58 + 0.70 + 0.65) = +0.07
		assert.ok(Math.abs((m.dirBBidBidGross ?? 0) - 0.07) < 1e-6);
		// Dir B APR with CONVERSION ($1 lock) should be k=2x higher than without CONVERSION ($2 lock)
		assert.ok(
			Math.abs(
				(m.dirBTakerAprWithConvPct ?? 0) - 2 * (m.dirBTakerAprNoConvPct ?? 0),
			) < 1e-6,
		);
	});

	it("flags CLAUSE_MISMATCH on timezone or resolution domain discrepancy", () => {
		const bin: ParsedBinaryMilestone = {
			eventId: "1",
			eventSlug: "grok-dec-31",
			eventTitle: "Grok 4.8 released by Dec 31?",
			conditionId: "c1",
			question: "Grok 4.8 released by December 31, 2026?",
			description: "Resolves via https://x.ai/blog at 11:59 PM ET.",
			yesTokenId: "y1",
			noTokenId: "n1",
			endDateIso: "2026-12-31",
			endDateMs: Date.parse("2026-12-31T23:59:59Z"),
			targetDateIso: "2026-12-31",
			targetDateMs: Date.parse("2026-12-31T23:59:59Z"),
			polarityNegated: false,
			subjectTokens: ["grok", "4.8", "release"],
			volume: 1000,
		};
		const nr: ParsedNegRiskEvent = {
			eventId: "2",
			eventSlug: "grok-when",
			eventTitle: "When will Grok 4.8 be released?",
			description: "Resolves via https://twitter.com at 23:59 UTC.",
			taxonomy: "INCOMPLETE_AUGMENTED",
			taxonomyReason: "test",
			endDateIso: "2027-01-31",
			endDateMs: Date.parse("2027-01-31T23:59:59Z"),
			volume: 2000,
			subjectTokens: ["grok", "4.8", "release"],
			isDateLadder: true,
			buckets: [
				{
					conditionId: "nb1",
					question: "by Dec 31, 2026",
					groupItemTitle: "Dec 31, 2026",
					description: "Resolves via https://twitter.com at 23:59 UTC.",
					yesTokenId: "ny1",
					noTokenId: "nn1",
					endDateIso: "2026-12-31",
					endDateMs: Date.parse("2026-12-31T23:59:59Z"),
					bucketEndMs: Date.parse("2026-12-31T23:59:59Z"),
					bucketEndIso: "2026-12-31",
					isOtherOrCatchAll: false,
					volume: 500,
				},
			],
		};
		const res = auditClauseEquivalence(bin, nr, nr.buckets);
		assert.equal(res.status, "CLAUSE_MISMATCH");
		assert.ok(res.reasons.some((r) => r.includes("timezone")));
		assert.ok(res.reasons.some((r) => r.includes("domain")));
	});

	it("evaluates Dir A and Dir B parity with polarityNegated and per-market tickSize", () => {
		const makeShadowBook = (
			bestBid: number,
			bestAsk: number,
			tickSize: number,
		): ShadowBookState => ({
			bestBid,
			bestAsk,
			tickSize,
			bids: new Map([[bestBid, 50]]),
			asks: new Map([[bestAsk, 50]]),
		});
		const mkCand = (polarityNegated: boolean): CrossEventCandidate => ({
			pairId: "p1",
			status: "CLEAN",
			mismatchReasons: [],
			binary: {
				eventSlug: "bin",
				eventTitle: "Bin",
				conditionId: "cb",
				question: "Q",
				yesTokenId: "by",
				noTokenId: "bn",
				polarityNegated,
				targetDateIso: "2026-12-31",
				endDateIso: "2026-12-31",
				volume: 1000,
			},
			negRisk: {
				eventSlug: "nr",
				eventTitle: "NR",
				taxonomy: "INCOMPLETE_AUGMENTED",
				bucketCountTotal: 5,
				coveredBuckets: [
					{
						conditionId: "c1",
						groupItemTitle: "b1",
						yesTokenId: "ny1",
						noTokenId: "nn1",
						bucketEndIso: "2026-12-30",
					},
					{
						conditionId: "c2",
						groupItemTitle: "b2",
						yesTokenId: "ny2",
						noTokenId: "nn2",
						bucketEndIso: "2026-12-31",
					},
				],
			},
			sharedTokens: ["foo", "bar"],
			jaccard: 0.8,
			daysToExpiry: 2,
		});
		const books = new Map<string, ShadowBookState>([
			["by", makeShadowBook(0.583, 0.623, 0.001)],
			["bn", makeShadowBook(0.367, 0.407, 0.001)],
			["ny1", makeShadowBook(0.256, 0.286, 0.01)],
			["nn1", makeShadowBook(0.706, 0.746, 0.01)],
			["ny2", makeShadowBook(0.306, 0.336, 0.01)],
			["nn2", makeShadowBook(0.656, 0.696, 0.01)],
		]);
		const fd = { r: 0.01, e: 1, to: true };
		// Normal polarity: Dir A = bn (0.367 @ 0.001 tick) + ny1 (0.25) + ny2 (0.30) = 0.917 -> +0.083
		const dirA = evaluatePairDirection({
			candidate: mkCand(false),
			direction: "dirA",
			books,
			binFd: fd,
			nrFds: [fd, fd],
		});
		assert.equal(dirA.valid, true);
		assert.equal(dirA.payoff, 1);
		assert.equal(dirA.binTokenId, "bn");
		assert.ok(Math.abs(dirA.edgeBidBid - (1 - 0.917)) < 1e-6);

		// Normal polarity: Dir B = by (0.583 @ 0.001 tick) + nn1 (0.70) + nn2 (0.65) = 1.933 -> +0.067
		// Widest spread is bn/by/nn1/nn2 tied at 0.04 -> first widest is by with tickSize 0.001
		const dirB = evaluatePairDirection({
			candidate: mkCand(false),
			direction: "dirB",
			books,
			binFd: fd,
			nrFds: [fd, fd],
		});
		assert.equal(dirB.valid, true);
		assert.equal(dirB.payoff, 2);
		assert.equal(dirB.binTokenId, "by");
		assert.equal(dirB.widestTokenId, "by");
		assert.equal(dirB.widestTickSize, 0.001);
		assert.equal(dirB.widestBid, 0.583);
		assert.ok(Math.abs(dirB.edgeBidBid - (2 - 1.933)) < 1e-6);
		assert.ok(dirB.estTakerUnwindFee > 0);

		// Negated polarity swaps bin leg for Dir A and Dir B
		const dirBNeg = evaluatePairDirection({
			candidate: mkCand(true),
			direction: "dirB",
			books,
			binFd: fd,
			nrFds: [fd, fd],
		});
		assert.equal(dirBNeg.binTokenId, "bn");

		// One-sided dead NO leg (bestAsk=null) still computes bid-bid edge without selecting dead leg as widest
		books.set("nn2", {
			bestBid: 0.999,
			bestAsk: null,
			tickSize: 0.001,
			bids: new Map([[0.999, 100]]),
			asks: new Map(),
		});
		const oneSided = evaluatePairDirection({
			candidate: mkCand(false),
			direction: "dirB",
			books,
			binFd: fd,
			nrFds: [fd, fd],
		});
		assert.equal(oneSided.valid, true);
		assert.notEqual(oneSided.widestTokenId, "nn2");
		assert.ok(oneSided.widestTokenId !== null);

		// Missing bestBid returns valid=false
		books.delete("nn2");
		const miss = evaluatePairDirection({
			candidate: mkCand(false),
			direction: "dirB",
			books,
			binFd: fd,
			nrFds: [fd, fd],
		});
		assert.equal(miss.valid, false);
	});

	it("accumulates repeat shadow fills additively with zero cash conservation drift", () => {
		const startCash = 1000;
		const state = {
			cash: startCash,
			inventory: new Map<string, number>(),
			pairLegLedger: new Map<string, Map<string, ShadowFillLedgerEntry>>(),
		};
		applyShadowFill(state, {
			pairKey: "dirB:p1",
			tokenId: "nn1",
			price: 0.42,
			shares: 5,
		});
		applyShadowFill(state, {
			pairKey: "dirB:p1",
			tokenId: "nn1",
			price: 0.41,
			shares: 10,
		});
		applyShadowFill(state, {
			pairKey: "dirB:p1",
			tokenId: "nn1",
			price: 0.405,
			shares: 4,
		});
		const entry = state.pairLegLedger.get("dirB:p1")?.get("nn1");
		assert.ok(entry);
		assert.equal(entry.fillCount, 3);
		assert.equal(entry.totalShares, 19);
		assert.equal(state.inventory.get("nn1"), 19);
		const expectedCost = 5 * 0.42 + 10 * 0.41 + 4 * 0.405;
		assert.ok(Math.abs(entry.totalCost - expectedCost) < 1e-9);
		const recon = computeShadowReconError(
			startCash,
			state.cash,
			state.pairLegLedger,
			0,
		);
		assert.ok(Math.abs(recon.invCost - expectedCost) < 1e-9);
		assert.ok(recon.reconMaxErr < 1e-9);
	});
});

describe("negrisk-multiday-replay conservation & fill realism", () => {
	it("requires strict trade-through for passive BUY and SELL fills", () => {
		const buyOrd = {
			conditionId: "c1",
			side: "BUY" as const,
			outcome: "YES" as const,
			price: 0.4,
			shares: 10,
			placedAtTs: 100,
			tag: "t",
		};
		// Equal price must NOT fill
		assert.equal(
			tradeThroughFillShares(buyOrd, {
				ts: 105,
				conditionId: "c1",
				tokenId: "y",
				outcomeIndex: 0,
				yesPrice: 0.4,
				price: 0.4,
				size: 20,
				side: "SELL",
			}),
			0,
		);
		// Strictly lower print fills capped at print size
		assert.equal(
			tradeThroughFillShares(buyOrd, {
				ts: 105,
				conditionId: "c1",
				tokenId: "y",
				outcomeIndex: 0,
				yesPrice: 0.39,
				price: 0.39,
				size: 6,
				side: "SELL",
			}),
			6,
		);
		// SELL order requires strictly higher print
		const sellOrd = { ...buyOrd, side: "SELL" as const, price: 0.5 };
		assert.equal(
			tradeThroughFillShares(sellOrd, {
				ts: 105,
				conditionId: "c1",
				tokenId: "y",
				outcomeIndex: 0,
				yesPrice: 0.5,
				price: 0.5,
				size: 10,
				side: "BUY",
			}),
			0,
		);
		assert.equal(
			tradeThroughFillShares(sellOrd, {
				ts: 105,
				conditionId: "c1",
				tokenId: "y",
				outcomeIndex: 0,
				yesPrice: 0.51,
				price: 0.51,
				size: 15,
				side: "BUY",
			}),
			10,
		);
	});

	it("conserves cash and state-by-state payoff identically across MERGE and CONVERSION (including unlisted winner)", () => {
		// Case 1: winner is listed bucket B
		const p1 = new NegRiskPortfolio(
			100,
			[
				{ conditionId: "A", yesPayout: 0, noPayout: 1 },
				{ conditionId: "B", yesPayout: 1, noPayout: 0 },
				{ conditionId: "C", yesPayout: 0, noPayout: 1 },
			],
			false,
			0,
		);
		// Buy 10 NO on A ($0.55) and 10 NO on B ($0.55) -> sum YES equiv = 0.45+0.45 = 0.90, wait use locked 1.05:
		// Buy 10 NO on A ($0.45) and 10 NO on B ($0.50) -> cost $9.50, payout >= $10.00 (+$0.50 min locked)
		p1.buy("A", "NO", 10, 0.45, 0, 1);
		p1.buy("B", "NO", 10, 0.5, 0, 2);
		const conv1 = p1.convertNoBasket(3);
		assert.equal(conv1, 10);
		// Cash released: 10*(2-1) = $10.00 -> cash = 100 - 9.50 + 10.00 = $100.50
		assert.ok(Math.abs(p1.cash - 100.5) < 1e-9);
		const s1 = p1.settle(10);
		assert.ok(Math.abs(s1.netPnl - 0.5) < 1e-9);
		assert.ok(s1.reconErr < 1e-9);

		// Case 2: unlisted outcome wins -> minted unlistedYes pays $10.00, total profit = $10.50!
		const p2 = new NegRiskPortfolio(
			100,
			[
				{ conditionId: "A", yesPayout: 0, noPayout: 1 },
				{ conditionId: "B", yesPayout: 0, noPayout: 1 },
				{ conditionId: "C", yesPayout: 0, noPayout: 1 },
			],
			true,
			0,
		);
		p2.buy("A", "NO", 10, 0.45, 0, 1);
		p2.buy("B", "NO", 10, 0.5, 0, 2);
		p2.convertNoBasket(3);
		const s2 = p2.settle(10);
		assert.ok(Math.abs(s2.netPnl - 10.5) < 1e-9);
		assert.ok(s2.reconErr < 1e-9);

		// Case 3: MERGE YES+NO on same condition releases $1/share immediately
		const p3 = new NegRiskPortfolio(
			100,
			[{ conditionId: "A", yesPayout: 1, noPayout: 0 }],
			false,
			0,
		);
		p3.buy("A", "YES", 10, 0.47, 0, 1);
		p3.buy("A", "NO", 10, 0.5, 0, 2);
		assert.equal(p3.mergeAll(3), 10);
		const s3 = p3.settle(10);
		assert.ok(Math.abs(s3.netPnl - 0.3) < 1e-9);
		assert.ok(s3.reconErr < 1e-9);
	});

	it("returns sensible Student-t Bonferroni thresholds", () => {
		const t12 = studentTQuantile(12, 0.05 / 5);
		assert.ok(t12 > 2.5 && t12 < 3.0, `unexpected t12=${t12}`);
		const t100 = studentTQuantile(100, 0.05 / 5);
		assert.ok(t100 > 2.2 && t100 < 2.5, `unexpected t100=${t100}`);
	});
});
