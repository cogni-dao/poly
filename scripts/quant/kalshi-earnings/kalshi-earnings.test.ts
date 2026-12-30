// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/kalshi-earnings.test.ts
 * Purpose: Offline unit, contract, AST purity, component isolation, naming gate, scale=100/1000 parity, PIT hygiene, and trade-through fill simulator tests for spike.5037.
 * Scope: Runs offline with node:test and node:assert/strict (zero external network calls).
 * Invariants: Verifies hashCanonical byte parity with app/src/features/algorithms/contract.ts, zero I/O in pure modules, NO_BLEED imports, 5-term telescoping markout identity, zombie/scalar exclusions, and sequential e-process stops.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/poly-algorithm-contract, https://poly.cognidao.org/knowledge/poly-naming-structure-standard
 * @internal
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hashCanonical as appHashCanonical } from "../../../app/src/features/algorithms/contract";
import {
	type EarningsGuardLimits,
	evaluateEarningsAssignmentGuard,
	evaluateSequentialEProcess,
	resolveTopicCapBucket,
} from "./assignment-guard";
import {
	classifyTopicFactor,
	isBinaryMentionMarket,
	isCorrelatedTopicFactor,
	isEthicsBlockedMention,
	parseMentionEventTicker,
	resolveVerifiedCallClock,
} from "./calendar";
import {
	computeNamedContentSha256,
	deriveEarningsAssignmentIds,
	evaluateEarningsAlgorithm,
	hashCanonical,
} from "./contract";
import {
	buildPeerMentionBaseRate,
	buildPeerMentionBaseRateIndexed,
	computeMentionFairValue,
	createSettledMentionIndex,
	fitLogitPeerShrinkageOnDev,
	type LogitShrinkageCalibrationObservation,
	type SettledMentionObservation,
} from "./fair-value";
import {
	joinPassiveNoInput,
	PASSIVE_NO_MENTION_DEFINITION,
	type PassiveNoMentionConfig,
	type PassiveNoMentionInput,
	parsePassiveNoMentionConfig,
	planPassiveNoMention,
	splitPassiveNoInput,
} from "./planner";
import { PASSIVE_NO_MENTION_PLANNER_DIGEST } from "./planner-digest";
import {
	type MentionSelectorCandidate,
	selectEligibleMentionMarkets,
} from "./selector";
import {
	bonferroniThreshold,
	computeKalshiTakerFee,
	type HistoricalMentionMarketTape,
	simulateHistoricalMentionMarket,
	simulateMentionPortfolio,
	summarizeSimulationOutcomes,
} from "./trade-through-sim";

const HERE = dirname(fileURLToPath(import.meta.url));
const VALID_SHA = "a815906f99d048491426e1e17a16f782937fc38f";

function baseConfig(
	overrides?: Partial<PassiveNoMentionConfig>,
): PassiveNoMentionConfig {
	return {
		wordCapUsd: 50,
		minNoEdgeCents: 0,
		maxSpreadCents: 18,
		minBookDepthShares: 25,
		maxBookAgeMs: 60_000,
		maxShieldAgeMs: 60_000,
		preCallCancelHours: 1,
		entryWindowMaxHours: 168,
		exitMode: "hold_to_settlement",
		flattenBeforeCallHours: 12,
		quoteMode: "join_best_no_bid",
		fairMarginCents: 0,
		peerWeight: 0.25,
		structuralYesBiasLogit: 0,
		toxicYesFlowShares: 1_000,
		toxicMidJumpCents: 15,
		tickSize: 0.01,
		...overrides,
	};
}

function baseInput(
	overrides?: Partial<PassiveNoMentionInput>,
): PassiveNoMentionInput {
	const nowMs = Date.parse("2027-01-10T12:00:00Z");
	return {
		ticker: "KXEARNINGSMENTIONJPM-27JAN14-TARI",
		eventTicker: "KXEARNINGSMENTIONJPM-27JAN14",
		symbol: "JPM",
		word: "Tariff",
		callStartMs: Date.parse("2027-01-14T13:30:00Z"),
		guardStatus: "allow",
		guardEffectiveWordCapUsd: 50,
		edgarFilingTriggered: false,
		heldNoShares: 0,
		ownOrders: [],
		peerEstimate: {
			normalizedWord: "tariff",
			windowDays: 90,
			peerSampleCount: 20,
			peerHitCount: 4,
			shrunkPeerRateYes: 0.25,
			globalPriorRateYes: 0.4,
			priorCompanySampleCount: 1,
			priorCompanyMentioned: false,
		},
		recentYesTakerShares: 0,
		recentYesMidJumpCents: 0,
		nowMs,
		book: {
			bestNoBid: 0.62,
			bestNoAsk: 0.7,
			bestYesBidSize: 80,
			bestNoBidSize: 60,
			visibleNoBidDepthShares: 120,
		},
		bookObservedAtMs: nowMs - 5_000,
		shieldObservedAtMs: nowMs - 1_000,
		...overrides,
	};
}

const BASE_GUARD: EarningsGuardLimits = {
	perWordCapUsd: 50,
	perCallCapUsd: 300,
	perTopicFactorCapUsd: 500,
	maxPortfolioExposureUsd: 5_000,
	maxDrawdownUsd: 500,
	maxFeedStaleMs: 60_000,
	eProcess: {
		alpha: 0.05,
		rMin: 0.02,
		minSettledCalls: 5,
		betFraction: 0.25,
	},
};

test("hashCanonical matches app/src/features/algorithms/contract.ts byte-for-byte", () => {
	const samples: unknown[] = [
		{ b: 1, a: [1, undefined, null, -0, Number.POSITIVE_INFINITY] },
		{ z: undefined, k: "v", nested: { d: new Date("2026-01-01T00:00:00Z") } },
		{
			a01: 1,
			a02: 2,
			a03: 3,
			a04: 4,
			a05: 5,
			a06: 6,
			a07: 7,
			a08: 8,
			a09: 9,
			a10: 10,
			a11: 11,
			a12: 12,
			a13: 13,
			a14: 14,
			a15: 15,
			a16: 16,
			a17: 17,
		},
		"plain-string",
		42,
		null,
	];
	for (const sample of samples) {
		assert.equal(hashCanonical(sample), appHashCanonical(sample));
	}
	assert.throws(() => hashCanonical(undefined));
	assert.throws(() => hashCanonical(123n));
});

test("pure modules have zero I/O, NO_BLEED component isolation, and naming standard compliance", () => {
	const pureFiles = [
		"contract.ts",
		"calendar.ts",
		"selector.ts",
		"assignment-guard.ts",
		"fair-value.ts",
		"planner.ts",
	];
	const forbiddenRuntimeTokens = [
		/\bDate\.now\s*\(/,
		/\bnew\s+Date\s*\(/,
		/\bMath\.random\s*\(/,
		/\bprocess\.env\b/,
		/\bfetch\s*\(/,
		/\bconsole\./,
		/\bsetTimeout\s*\(/,
		/\bsetInterval\s*\(/,
		/node:fs/,
		/node:http/,
		/node:net/,
	];
	const bannedNamingFiles =
		/(?:^|[-_])(v\d+|intelligent|smart|super|advanced|better|new|final|next|pro|rn1|mm-[a-e])(?:[-_.]|$)/i;

	for (const file of pureFiles) {
		assert.equal(
			bannedNamingFiles.test(file),
			false,
			`naming gate failed on ${file}`,
		);
		const src = readFileSync(resolve(HERE, file), "utf8");
		for (const re of forbiddenRuntimeTokens) {
			assert.equal(
				re.test(src),
				false,
				`pure module ${file} matched forbidden token ${re}`,
			);
		}
	}

	const selectorSrc = readFileSync(resolve(HERE, "selector.ts"), "utf8");
	assert.equal(
		/from\s+["']\.\/(planner|assignment-guard)/.test(selectorSrc),
		false,
	);

	const guardSrc = readFileSync(resolve(HERE, "assignment-guard.ts"), "utf8");
	assert.equal(/from\s+["']\.\/(planner|selector)/.test(guardSrc), false);

	const plannerSrc = readFileSync(resolve(HERE, "planner.ts"), "utf8");
	assert.equal(
		/from\s+["']\.\/(selector|assignment-guard)/.test(plannerSrc),
		false,
	);
});

test("PASSIVE_NO_MENTION_PLANNER_DIGEST matches real content hash format", () => {
	assert.match(PASSIVE_NO_MENTION_PLANNER_DIGEST, /^sha256:[a-f0-9]{64}$/);
	const computed = computeNamedContentSha256(
		["calendar.ts", "fair-value.ts", "planner.ts", "selector.ts"].map(
			(name) => ({
				name,
				content: readFileSync(resolve(HERE, name), "utf8"),
			}),
		),
	);
	assert.equal(PASSIVE_NO_MENTION_PLANNER_DIGEST, computed);
});

test("calendar excludes zombies, scalar markets, and uses SEC 8-K timestamp over min(close_time)", () => {
	const nowMs = Date.parse("2026-12-29T18:30:00Z");

	// Zombie past open event (Zscaler Nov 24 still listed open)
	const zombie = resolveVerifiedCallClock({
		eventTicker: "KXEARNINGSMENTIONZS-26NOV24",
		mode: "open",
		markets: [
			{
				market_type: "binary",
				close_time: "2027-02-22T21:30:00Z",
				expected_expiration_time: "2027-02-22T21:30:00Z",
			},
		],
		nowMs,
	});
	assert.equal(zombie.isZombie, true);
	assert.equal(zombie.clockSource, "zombie_past_event");
	assert.equal(zombie.callStartMs, null);

	// Upcoming JPM open schedule (uses date from ticker + UTC time from close_time)
	const jpm = resolveVerifiedCallClock({
		eventTicker: "KXEARNINGSMENTIONJPM-27JAN14",
		mode: "open",
		markets: [
			{
				market_type: "binary",
				close_time: "2027-04-14T13:30:00Z",
				expected_expiration_time: "2027-01-14T19:30:00Z",
			},
		],
		nowMs,
	});
	assert.equal(jpm.isZombie, false);
	assert.equal(jpm.clockSource, "kalshi_open_schedule");
	assert.equal(jpm.callStartMs, Date.parse("2027-01-14T13:30:00Z"));

	// Historical call with verified SEC EDGAR Item 2.02 8-K
	const hist8k = resolveVerifiedCallClock({
		eventTicker: "KXEARNINGSMENTIONNVDA-26NOV18",
		mode: "historical",
		markets: [
			{
				market_type: "binary",
				close_time: "2026-11-18T13:50:07Z",
				occurrence_datetime: "2026-11-18T13:25:33Z",
			},
		],
		nowMs,
		edgarFilings: [
			{
				form: "8-K",
				items: ["2.02", "9.01"],
				acceptanceMs: Date.parse("2026-11-18T11:20:00Z"),
			},
		],
	});
	assert.equal(hist8k.clockSource, "sec_edgar_8k_release");
	assert.equal(hist8k.edgarReleaseMs, Date.parse("2026-11-18T11:20:00Z"));
	assert.ok(
		hist8k.callStartMs !== null &&
			hist8k.callStartMs >= Date.parse("2026-11-18T11:20:00Z") &&
			hist8k.callStartMs < Date.parse("2026-11-18T13:50:07Z"),
	);

	// Historical call fallback (never uses raw min(close_time))
	const fallback = resolveVerifiedCallClock({
		eventTicker: "KXEARNINGSMENTIONNVDA-26NOV18",
		mode: "historical",
		markets: [
			{
				market_type: "binary",
				close_time: "2026-11-18T13:50:07Z",
				occurrence_datetime: "2026-11-18T13:25:33Z",
			},
		],
		nowMs,
	});
	assert.equal(fallback.clockSource, "conservative_close_bound");
	assert.ok(
		fallback.callStartMs !== null &&
			fallback.callStartMs < Date.parse("2026-11-18T10:00:00Z"),
	);

	// Scalar exclusion (GOOGL-25NOV04 defect)
	assert.equal(isBinaryMentionMarket({ market_type: "scalar" }), false);
	assert.equal(isBinaryMentionMarket({ market_type: "binary" }), true);
	assert.equal(
		parseMentionEventTicker("KXEARNINGSMENTIONJPM-27JAN14")?.symbol,
		"JPM",
	);
	assert.equal(classifyTopicFactor("Reciprocal Tariff"), "tariff");
	assert.equal(classifyTopicFactor("Agentic AI"), "ai");
	assert.equal(
		isEthicsBlockedMention("Earnings Call", "If said", "Airstrike"),
		true,
	);
});

test("selector enforces binary-only, fee schedule, dust depth, ethics, and deterministic ranking", () => {
	const nowMs = Date.parse("2027-01-10T12:00:00Z");
	const base: MentionSelectorCandidate = {
		ticker: "T1",
		eventTicker: "KXEARNINGSMENTIONJPM-27JAN14",
		symbol: "JPM",
		word: "Tariff",
		topicFactor: "tariff",
		marketType: "binary",
		eventTitle: "JPM Earnings",
		rulesPrimary: "If Tariff is said",
		feeType: "quadratic",
		feeMultiplier: 1,
		callStartMs: Date.parse("2027-01-14T13:30:00Z"),
		clockSource: "kalshi_open_schedule",
		isZombie: false,
		bestNoBid: 0.6,
		bestNoAsk: 0.68,
		visibleNoBidDepthShares: 100,
		rankEdgeCents: 4,
	};
	const res = selectEligibleMentionMarkets({
		nowMs,
		universeComplete: true,
		config: {
			minHoursToCall: 1,
			maxHoursToCall: 240,
			maxSpreadCents: 12,
			minVisibleDepthShares: 25,
			maxMarkets: 10,
			requireQuadraticUnitFee: true,
			allowUnverifiedClock: false,
		},
		candidates: [
			base,
			{ ...base, ticker: "T_SCALAR", marketType: "scalar" },
			{ ...base, ticker: "T_THIN", visibleNoBidDepthShares: 10 },
			{ ...base, ticker: "T_ZOMBIE", isZombie: true },
			{ ...base, ticker: "T_FEE", feeMultiplier: 2 },
			{ ...base, ticker: "T_ETHICS", word: "Missile" },
		],
	});
	assert.deepEqual(
		res.eligible.map((e) => e.candidate.ticker),
		["T1"],
	);
	assert.equal(res.rejectedByReason.non_binary_market, 1);
	assert.equal(res.rejectedByReason.insufficient_visible_depth, 1);
	assert.equal(res.rejectedByReason.zombie_past_event, 1);
	assert.equal(res.rejectedByReason.fee_schedule_mismatch, 1);
	assert.equal(res.rejectedByReason.ethics_blocked, 1);
});

test("splitInput/joinInput parity and scale=100 / scale=1000 tick clamping", () => {
	const input = baseInput();
	const cfg100 = baseConfig({ tickSize: 0.01 });
	const cfg1000 = baseConfig({ tickSize: 0.001 });

	const split = splitPassiveNoInput(input);
	const joined = joinPassiveNoInput(split.facts, split.runFacts);
	assert.deepEqual(joined, input);

	const direct100 = planPassiveNoMention(input, cfg100);
	const eval100 = evaluateEarningsAlgorithm({
		definition: PASSIVE_NO_MENTION_DEFINITION,
		input,
		config: cfg100,
		implementationRevision: VALID_SHA,
		assignmentId: "test-assign",
		correlationId: "corr-1",
	});
	assert.deepEqual(eval100.decision, direct100);
	assert.equal(eval100.decision.status, "ready");
	assert.equal(eval100.decision.orders.length, 1);
	const firstOrder = eval100.decision.orders[0];
	assert.ok(firstOrder);
	assert.ok(firstOrder.limit_price <= 0.7 - 0.01 + 1e-9);
	assert.ok(firstOrder.shares * firstOrder.limit_price <= 50 + 1e-9);

	// Changing run facts alone keeps input_snapshot_id identical.
	assert.ok(input.book);
	const evalMovedBook = evaluateEarningsAlgorithm({
		definition: PASSIVE_NO_MENTION_DEFINITION,
		input: baseInput({
			nowMs: input.nowMs + 1_000,
			bookObservedAtMs: input.nowMs,
			book: { ...input.book, bestNoBid: 0.63 },
		}),
		config: cfg100,
		implementationRevision: VALID_SHA,
		assignmentId: "test-assign",
		correlationId: "corr-2",
	});
	assert.equal(
		evalMovedBook.inputSnapshot.input_snapshot_id,
		eval100.inputSnapshot.input_snapshot_id,
	);

	// scale=1000 parity: improve_one_tick places 0.621 <= 0.7 - 0.001.
	const imp1000 = planPassiveNoMention(
		baseInput({
			book: {
				bestNoBid: 0.62,
				bestNoAsk: 0.622,
				bestYesBidSize: 80,
				bestNoBidSize: 60,
				visibleNoBidDepthShares: 120,
			},
		}),
		baseConfig({ tickSize: 0.001, quoteMode: "improve_one_tick" }),
	);
	assert.equal(imp1000.status, "ready");
	const impOrder = imp1000.orders[0];
	assert.ok(impOrder);
	assert.equal(impOrder.limit_price, 0.621);
	assert.ok(impOrder.limit_price < 0.622);

	// Stale book fails closed and cancels owned resting orders.
	const stale = planPassiveNoMention(
		baseInput({
			bookObservedAtMs: input.nowMs - 120_000,
			ownOrders: [{ orderId: "o1", side: "BUY", limitPrice: 0.62, shares: 50 }],
		}),
		cfg1000,
	);
	assert.equal(stale.status, "blocked");
	assert.equal(stale.reason, "stale_or_missing_fact");
	assert.equal(stale.cancellations.length, 1);

	// EDGAR 8-K cancel shield immediately cancels resting orders.
	const shield = planPassiveNoMention(
		baseInput({
			edgarFilingTriggered: true,
			ownOrders: [{ orderId: "o1", side: "BUY", limitPrice: 0.62, shares: 50 }],
		}),
		cfg100,
	);
	assert.equal(shield.reason, "shield_edgar_filing_cancel");
	assert.equal(shield.cancellations.length, 1);
	assert.equal(shield.orders.length, 0);
});

test("buildPeerMentionBaseRate is strictly point-in-time (zero look-ahead)", () => {
	const nowMs = Date.parse("2026-10-01T00:00:00Z");
	const history: SettledMentionObservation[] = [
		{
			eventTicker: "KXEARNINGSMENTIONA-26SEP01",
			symbol: "A",
			normalizedWord: "tariff",
			callStartMs: Date.parse("2026-09-01T12:00:00Z"),
			settledAtMs: Date.parse("2026-09-01T15:00:00Z"),
			resultYes: false,
		},
		{
			// Future settled observation must be ignored.
			eventTicker: "KXEARNINGSMENTIONB-26OCT05",
			symbol: "B",
			normalizedWord: "tariff",
			callStartMs: Date.parse("2026-10-05T12:00:00Z"),
			settledAtMs: Date.parse("2026-10-05T15:00:00Z"),
			resultYes: true,
		},
		{
			// Call started earlier but settled AFTER nowMs must be ignored.
			eventTicker: "KXEARNINGSMENTIONC-26SEP30",
			symbol: "C",
			normalizedWord: "tariff",
			callStartMs: Date.parse("2026-09-30T22:00:00Z"),
			settledAtMs: Date.parse("2026-10-01T02:00:00Z"),
			resultYes: true,
		},
	];
	const est = buildPeerMentionBaseRate({
		settledHistory: history,
		word: "Tariff",
		companySymbol: "D",
		excludeEventTicker: "KXEARNINGSMENTIOND-26OCT02",
		nowMs,
		windowDays: 90,
	});
	assert.equal(est.peerSampleCount, 1);
	assert.equal(est.peerHitCount, 0);

	const fv = computeMentionFairValue({
		yesMid: 0.4,
		refNoPrice: 0.6,
		peerEstimate: { ...est, peerSampleCount: 20, shrunkPeerRateYes: 0.2 },
		peerWeight: 0.25,
		structuralYesBiasLogit: 0,
		bestYesBidSize: 50,
		bestNoBidSize: 150,
		spreadCents: 4,
		recentYesTakerShares: 0,
		recentYesMidJumpCents: 0,
	});
	assert.ok(fv.pHatYes < 0.4);
	assert.ok(fv.noEdgeCents > 0);
	assert.equal(fv.bookImbalance, -0.5);
});

test("assignment guard enforces caps and Ramdas sequential e-process kill trigger", () => {
	const eKill = evaluateSequentialEProcess(
		[
			-0.8, -0.7, -0.9, -0.8, -0.8, -0.9, -0.8, -0.9, -0.8, -0.9, -0.8, -0.9,
			-0.8, -0.9, -0.8, -0.9, -0.8, -0.9,
		],
		{ alpha: 0.05, rMin: 0.02, minSettledCalls: 5, betFraction: 0.25 },
	);
	assert.equal(eKill.killTriggered, true);

	const gHalted = evaluateEarningsAssignmentGuard(
		{
			eventTicker: "E1",
			topicFactor: "tariff",
			currentWordExposureUsd: 0,
			currentCallExposureUsd: 0,
			currentTopicExposureUsd: 0,
			currentPortfolioExposureUsd: 0,
			realizedDrawdownUsd: 0,
			feedAgeMs: 1_000,
			settledCallReturns: Array(18).fill(-0.85),
		},
		BASE_GUARD,
	);
	assert.equal(gHalted.status, "halt");
	assert.equal(gHalted.haltReason, "e_process_kill");

	const gTopicCap = evaluateEarningsAssignmentGuard(
		{
			eventTicker: "E2",
			topicFactor: "tariff",
			currentWordExposureUsd: 0,
			currentCallExposureUsd: 100,
			currentTopicExposureUsd: 480,
			currentPortfolioExposureUsd: 480,
			realizedDrawdownUsd: 0,
			feedAgeMs: 1_000,
			settledCallReturns: [],
		},
		BASE_GUARD,
	);
	assert.equal(gTopicCap.status, "allow");
	assert.equal(gTopicCap.effectiveWordCapUsd, 20);
});

test("trade-through simulator enforces strict fills, EDGAR shield, Kalshi fees, and telescoping markout", () => {
	const callStartMs = Date.parse("2026-10-15T14:00:00Z");
	const edgarMs = callStartMs - 18 * 3_600_000;
	const tape: HistoricalMentionMarketTape = {
		ticker: "KXEARNINGSMENTIONX-26OCT15-TARI",
		eventTicker: "KXEARNINGSMENTIONX-26OCT15",
		symbol: "X",
		word: "Tariff",
		normalizedWord: "tariff",
		topicFactor: "tariff",
		marketType: "binary",
		eventTitle: "X Earnings",
		rulesPrimary: "If Tariff is said",
		feeType: "quadratic",
		feeMultiplier: 1,
		callStartMs,
		edgarReleaseMs: edgarMs,
		settledAtMs: callStartMs + 3_600_000,
		clockSource: "sec_edgar_8k_release",
		resultYes: false,
		candles: [
			{
				endTsMs: callStartMs - 24 * 3_600_000,
				yesBidClose: 0.35,
				yesAskClose: 0.45,
				tradeClose: 0.4,
				volume: 100,
			},
			{
				endTsMs: edgarMs - 5 * 60_000,
				yesBidClose: 0.35,
				yesAskClose: 0.45,
				tradeClose: 0.4,
				volume: 100,
			},
		],
		trades: [
			// Strict trade-through below passive bid (0.55) happens BEFORE 8-K
			{
				tradeId: "t1",
				tsMs: callStartMs - 23 * 3_600_000,
				yesPrice: 0.48,
				noPrice: 0.52,
				count: 40,
				takerSide: "yes",
			},
			// Print AFTER 8-K must be shielded when edgarShieldEnabled=true
			{
				tradeId: "t2",
				tsMs: edgarMs + 5 * 60_000,
				yesPrice: 0.58,
				noPrice: 0.42,
				count: 100,
				takerSide: "yes",
			},
		],
	};

	const simCfg = baseConfig({
		maxBookAgeMs: 6 * 3_600_000,
		preCallCancelHours: 0.25,
	});
	const simGuard: EarningsGuardLimits = {
		...BASE_GUARD,
		maxFeedStaleMs: 6 * 3_600_000,
	};
	const withShield = simulateHistoricalMentionMarket({
		tape,
		settledHistory: [],
		config: simCfg,
		guardLimits: simGuard,
		options: {
			fillMode: "strict_trade_through",
			queueAheadShares: 50,
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			edgarShieldEnabled: true,
			peerWindowDays: 90,
			feeRounding: "centicent",
			flattenMode: "hold_to_settlement",
			flattenHoursBeforeCall: 12,
			implementationRevision: VALID_SHA,
			assignmentId: "test-sim",
		},
	});
	const withoutShield = simulateHistoricalMentionMarket({
		tape,
		settledHistory: [],
		config: simCfg,
		guardLimits: simGuard,
		options: {
			fillMode: "strict_trade_through",
			queueAheadShares: 50,
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			edgarShieldEnabled: false,
			peerWindowDays: 90,
			feeRounding: "centicent",
			flattenMode: "hold_to_settlement",
			flattenHoursBeforeCall: 12,
			implementationRevision: VALID_SHA,
			assignmentId: "test-sim",
		},
	});

	assert.equal(withShield.filledBuyShares, 40);
	assert.ok(withoutShield.filledBuyShares > withShield.filledBuyShares);
	const withShieldFast = simulateHistoricalMentionMarket({
		tape,
		settledHistory: [],
		config: simCfg,
		guardLimits: simGuard,
		options: {
			fillMode: "strict_trade_through",
			queueAheadShares: 50,
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			edgarShieldEnabled: true,
			peerWindowDays: 90,
			feeRounding: "centicent",
			flattenMode: "hold_to_settlement",
			flattenHoursBeforeCall: 12,
			implementationRevision: VALID_SHA,
			assignmentId: "test-sim",
			fastPlanMode: true,
		},
	});
	assert.deepEqual(withShieldFast, withShield);
	const stats = summarizeSimulationOutcomes({ outcomes: [withShield] });
	assert.ok(stats.maxTelescopeErr < 1e-9);
	assert.equal(computeKalshiTakerFee(100, 0.5, "centicent"), 1.75);
	assert.equal(computeKalshiTakerFee(10, 0.5, "whole_cent"), 0.18);
	assert.ok(bonferroniThreshold(15, 0.05) > 2.6);
});

test("topic-cap narrowing isolates unrelated other words while preserving correlated macro caps", () => {
	const unrelatedWords = [
		"Dimon",
		"Jensen",
		"iPhone",
		"Cybertruck",
		"Prime Day",
		"AWS",
		"Azure",
		"YouTube",
		"Pixel",
		"Blackstone",
		"Fidelity",
		"Starbucks",
		"Boeing",
		"Disney",
		"Netflix",
	];
	const isoExposure = new Map<string, number>();
	const legacyExposure = new Map<string, number>();
	let isoTopicHalts = 0;
	let legacyTopicHalts = 0;

	for (const word of unrelatedWords) {
		const factor = classifyTopicFactor(word);
		assert.equal(factor, "other");
		assert.equal(isCorrelatedTopicFactor(factor), false);

		const isoBucket = resolveTopicCapBucket({
			topicFactor: factor,
			word,
			eventTicker: `KXEARNINGSMENTION${word.replace(/\s+/g, "").toUpperCase()}-27JAN14`,
			mode: "isolated_other_by_word",
		});
		const gIso = evaluateEarningsAssignmentGuard(
			{
				eventTicker: `EV-${word}`,
				topicFactor: factor,
				topicCapBucket: isoBucket,
				currentWordExposureUsd: 0,
				currentCallExposureUsd: 0,
				currentTopicExposureUsd: isoExposure.get(isoBucket) ?? 0,
				currentPortfolioExposureUsd: 0,
				realizedDrawdownUsd: 0,
				feedAgeMs: 1_000,
				settledCallReturns: [],
			},
			BASE_GUARD,
		);
		assert.equal(gIso.status, "allow");
		assert.equal(gIso.topicCapBucket, isoBucket);
		if (gIso.haltReason === "topic_factor_cap_exhausted") isoTopicHalts += 1;
		isoExposure.set(isoBucket, (isoExposure.get(isoBucket) ?? 0) + 50);

		const legBucket = resolveTopicCapBucket({
			topicFactor: factor,
			word,
			mode: "legacy_shared_other",
		});
		assert.equal(legBucket, "other");
		const gLeg = evaluateEarningsAssignmentGuard(
			{
				eventTicker: `EV-${word}`,
				topicFactor: factor,
				topicCapBucket: legBucket,
				currentWordExposureUsd: 0,
				currentCallExposureUsd: 0,
				currentTopicExposureUsd: legacyExposure.get(legBucket) ?? 0,
				currentPortfolioExposureUsd: 0,
				realizedDrawdownUsd: 0,
				feedAgeMs: 1_000,
				settledCallReturns: [],
			},
			BASE_GUARD,
		);
		if (gLeg.haltReason === "topic_factor_cap_exhausted") {
			legacyTopicHalts += 1;
		} else {
			legacyExposure.set(legBucket, (legacyExposure.get(legBucket) ?? 0) + 50);
		}
	}
	assert.equal(isoTopicHalts, 0);
	assert.equal(legacyTopicHalts, 5);

	// Same uncategorized word across different companies shares "other:<word>".
	assert.equal(
		resolveTopicCapBucket({
			topicFactor: classifyTopicFactor("Cloud"),
			word: "Cloud",
			eventTicker: "KXEARNINGSMENTIONMSFT-27JAN28",
		}),
		resolveTopicCapBucket({
			topicFactor: classifyTopicFactor("cloud!"),
			word: "cloud!",
			eventTicker: "KXEARNINGSMENTIONORCL-27JAN28",
		}),
	);

	// Empty word falls back to event-scoped isolation.
	const emptyA = resolveTopicCapBucket({
		topicFactor: "other",
		word: "   ",
		eventTicker: "KXEARNINGSMENTIONA-27JAN14",
	});
	const emptyB = resolveTopicCapBucket({
		topicFactor: "other",
		word: "   ",
		eventTicker: "KXEARNINGSMENTIONB-27JAN14",
	});
	assert.notEqual(emptyA, emptyB);

	// Correlated macro factors continue sharing one $500 cap across synonyms & calls.
	const tariffWords = ["Reciprocal Tariff", "Section 301", "Tariffs"];
	for (const w of tariffWords) {
		const f = classifyTopicFactor(w);
		assert.equal(f, "tariff");
		assert.equal(isCorrelatedTopicFactor(f), true);
		assert.equal(resolveTopicCapBucket({ topicFactor: f, word: w }), "tariff");
	}
	const aiWords = ["Agentic AI", "Blackwell"];
	for (const w of aiWords) {
		const f = classifyTopicFactor(w);
		assert.equal(f, "ai");
		assert.equal(resolveTopicCapBucket({ topicFactor: f, word: w }), "ai");
	}
	const gTariffHalted = evaluateEarningsAssignmentGuard(
		{
			eventTicker: "KXEARNINGSMENTIONF-27JAN20",
			topicFactor: "tariff",
			topicCapBucket: resolveTopicCapBucket({
				topicFactor: classifyTopicFactor("Section 301"),
				word: "Section 301",
			}),
			currentWordExposureUsd: 0,
			currentCallExposureUsd: 0,
			currentTopicExposureUsd: 500,
			currentPortfolioExposureUsd: 500,
			realizedDrawdownUsd: 0,
			feedAgeMs: 1_000,
			settledCallReturns: [],
		},
		BASE_GUARD,
	);
	assert.equal(gTariffHalted.status, "halt");
	assert.equal(gTariffHalted.haltReason, "topic_factor_cap_exhausted");
});

test("buildPeerMentionBaseRateIndexed matches buildPeerMentionBaseRate bit-for-bit across PIT edge cases", () => {
	const baseMs = Date.parse("2026-09-01T12:00:00Z");
	const history: SettledMentionObservation[] = [
		{
			eventTicker: "KXEARNINGSMENTIONA-26SEP01",
			symbol: "A",
			normalizedWord: "tariff",
			callStartMs: baseMs,
			settledAtMs: baseMs + 2 * 3_600_000,
			resultYes: true,
		},
		{
			// Early call with very late settlement tests prefixMaxSettled tail scan.
			eventTicker: "KXEARNINGSMENTIONLATE-26SEP02",
			symbol: "LATE",
			normalizedWord: "cloud",
			callStartMs: baseMs + 86_400_000,
			settledAtMs: baseMs + 80 * 86_400_000,
			resultYes: false,
		},
		{
			eventTicker: "KXEARNINGSMENTIONB-26SEP15",
			symbol: "B",
			normalizedWord: "tariff",
			callStartMs: baseMs + 14 * 86_400_000,
			settledAtMs: baseMs + 14 * 86_400_000 + 3_600_000,
			resultYes: false,
		},
		{
			eventTicker: "KXEARNINGSMENTIONA-26OCT01",
			symbol: "A",
			normalizedWord: "tariff",
			callStartMs: baseMs + 30 * 86_400_000,
			settledAtMs: baseMs + 30 * 86_400_000 + 3_600_000,
			resultYes: true,
		},
		{
			eventTicker: "KXEARNINGSMENTIONC-26OCT20",
			symbol: "C",
			normalizedWord: "cloud",
			callStartMs: baseMs + 49 * 86_400_000,
			settledAtMs: baseMs + 50 * 86_400_000,
			resultYes: true,
		},
	];
	// Add 25 more observations so globalCount >= 20 branch is exercised too.
	for (let i = 0; i < 25; i++) {
		history.push({
			eventTicker: `KXEARNINGSMENTIONP${i}-26SEP20`,
			symbol: `P${i}`,
			normalizedWord: i % 3 === 0 ? "tariff" : "margin",
			callStartMs: baseMs + (15 + i) * 86_400_000,
			settledAtMs: baseMs + (15 + i) * 86_400_000 + 7_200_000,
			resultYes: i % 2 === 0,
		});
	}

	const index = createSettledMentionIndex(history);
	const probeTimes = [
		baseMs + 20 * 86_400_000,
		baseMs + 45 * 86_400_000,
		baseMs + 95 * 86_400_000,
	];
	for (const nowMs of probeTimes) {
		for (const excl of [
			"KXEARNINGSMENTIONA-26OCT01",
			"KXEARNINGSMENTIOND-26NOV01",
			"KXEARNINGSMENTIONLATE-26SEP02",
		]) {
			const expected = buildPeerMentionBaseRate({
				settledHistory: history,
				word: "Tariff",
				companySymbol: "A",
				excludeEventTicker: excl,
				nowMs,
				windowDays: 90,
			});
			const actual = buildPeerMentionBaseRateIndexed({
				index,
				word: "Tariff",
				companySymbol: "A",
				excludeEventTicker: excl,
				nowMs,
				windowDays: 90,
			});
			assert.deepEqual(actual, expected);
		}
	}
});

test("fitLogitPeerShrinkageOnDev minimizes call-clustered Brier and beats legacy linear-0.25 on extreme words", () => {
	// Extreme company words where market mid is sharply calibrated (0.08 or 0.92)
	// while the pooled peer rate sits near 0.50: linear-0.25 drags predictions toward 0.50 and degrades Brier.
	const devObs: LogitShrinkageCalibrationObservation[] = [];
	for (let i = 0; i < 40; i++) {
		const isYes = i % 2 === 0;
		devObs.push({
			eventTicker: `EV-${i}`,
			yesMid: isYes ? 0.92 : 0.08,
			resultYes: isYes,
			peerEstimate: {
				normalizedWord: `word-${i % 5}`,
				windowDays: 90,
				peerSampleCount: 25,
				peerHitCount: 12,
				shrunkPeerRateYes: 0.48,
				globalPriorRateYes: 0.48,
				priorCompanySampleCount: 0,
				priorCompanyMentioned: null,
			},
		});
	}
	const fit = fitLogitPeerShrinkageOnDev({ devObservations: devObs });
	assert.equal(fit.fittedPeerWeight, 0);
	const row0 = fit.grid.find((r) => r.peerWeight === 0);
	const row02 = fit.grid.find((r) => r.peerWeight === 0.02);
	assert.ok(row0 && row02);
	assert.ok(row0.brierDeltaVsLinear25 < -0.005);
	assert.ok(row02.brierDeltaVsLinear25 < -0.004);
});

test("planner longshot gate enforces minNoBidPrice/maxNoBidPrice with ABSENT_IS_OLD and scale=100/1000 parity", () => {
	const cfgOmitted = baseConfig();
	const cfgParsedOmitted = parsePassiveNoMentionConfig(cfgOmitted);
	assert.equal(cfgParsedOmitted.success, true);
	if (!cfgParsedOmitted.success) return;
	assert.equal("minNoBidPrice" in cfgParsedOmitted.data, false);
	assert.equal("maxNoBidPrice" in cfgParsedOmitted.data, false);

	const idsOmitted = deriveEarningsAssignmentIds({
		definition: PASSIVE_NO_MENTION_DEFINITION as never,
		config: cfgOmitted,
		implementationRevision: VALID_SHA,
	});
	assert.equal(idsOmitted.parsedConfig.success, true);

	// 1c-10c longshot gated when minNoBidPrice=0.11, and resting order cancelled.
	const gatedCfg = baseConfig({ minNoBidPrice: 0.11 });
	const lowInput = baseInput({
		book: {
			bestNoBid: 0.08,
			bestNoAsk: 0.12,
			bestYesBidSize: 80,
			bestNoBidSize: 60,
			visibleNoBidDepthShares: 120,
		},
		ownOrders: [
			{ orderId: "o-low", side: "BUY", limitPrice: 0.08, shares: 500 },
		],
	});
	const gatedOut = planPassiveNoMention(lowInput, gatedCfg);
	assert.equal(gatedOut.status, "skipped");
	assert.equal(gatedOut.reason, "no_price_out_of_band");
	assert.equal(gatedOut.orders.length, 0);
	assert.equal(gatedOut.cancellations.length, 1);

	// Exact boundary 0.11 is admitted on scale=100 and scale=1000.
	const boundaryInput = baseInput({
		peerEstimate: null,
		book: {
			bestNoBid: 0.11,
			bestNoAsk: 0.13,
			bestYesBidSize: 80,
			bestNoBidSize: 60,
			visibleNoBidDepthShares: 120,
		},
	});
	const adm100 = planPassiveNoMention(
		boundaryInput,
		baseConfig({ minNoBidPrice: 0.11, tickSize: 0.01 }),
	);
	const adm1000 = planPassiveNoMention(
		boundaryInput,
		baseConfig({ minNoBidPrice: 0.11, tickSize: 0.001 }),
	);
	assert.equal(adm100.status, "ready");
	assert.equal(adm1000.status, "ready");

	// [0.20, 0.85] band gates high-price 0.88 NO bid too.
	const highOut = planPassiveNoMention(
		baseInput({
			peerEstimate: null,
			book: {
				bestNoBid: 0.88,
				bestNoAsk: 0.92,
				bestYesBidSize: 80,
				bestNoBidSize: 60,
				visibleNoBidDepthShares: 120,
			},
		}),
		baseConfig({ minNoBidPrice: 0.2, maxNoBidPrice: 0.85 }),
	);
	assert.equal(highOut.reason, "no_price_out_of_band");

	// Invalid inverted band fails closed.
	assert.equal(
		parsePassiveNoMentionConfig(
			baseConfig({ minNoBidPrice: 0.5, maxNoBidPrice: 0.5 }),
		).success,
		false,
	);
});

test("simulateMentionPortfolio proves isolated other-cap reduces guard_halted and populates priceBandBreakdown", () => {
	const callStartMs = Date.parse("2026-10-15T14:00:00Z");
	const words = [
		"Dimon",
		"Jensen",
		"iPhone",
		"Cybertruck",
		"Prime Day",
		"AWS",
		"Azure",
		"YouTube",
		"Pixel",
		"Blackstone",
		"Fidelity",
		"Starbucks",
	];
	const tapes: HistoricalMentionMarketTape[] = words.map((word, idx) => ({
		ticker: `KXEARNINGSMENTIONC${idx}-26OCT15-W${idx}`,
		eventTicker: `KXEARNINGSMENTIONC${idx}-26OCT15`,
		symbol: `C${idx}`,
		word,
		normalizedWord: word.toLowerCase(),
		topicFactor: "other",
		marketType: "binary",
		eventTitle: `C${idx} Earnings`,
		rulesPrimary: `If ${word} is said`,
		feeType: "quadratic",
		feeMultiplier: 1,
		callStartMs: callStartMs + idx * 60_000,
		edgarReleaseMs: null,
		settledAtMs: callStartMs + 5 * 86_400_000,
		clockSource: "conservative_close_bound",
		resultYes: false,
		candles: [
			{
				endTsMs: callStartMs - 24 * 3_600_000,
				yesBidClose: idx === 0 ? 0.9 : 0.46,
				yesAskClose: idx === 0 ? 0.94 : 0.5,
				tradeClose: idx === 0 ? 0.92 : 0.48,
				volume: 100,
			},
		],
		trades: [
			{
				tradeId: `tr-${idx}`,
				tsMs: callStartMs - 20 * 3_600_000,
				yesPrice: idx === 0 ? 0.95 : 0.55,
				noPrice: idx === 0 ? 0.05 : 0.45,
				count: 100,
				takerSide: "yes",
			},
		],
	}));
	const simCfg = baseConfig({
		maxBookAgeMs: 6 * 3_600_000,
		peerWeight: 0.02,
		minNoBidPrice: 0.11,
	});
	const simGuard: EarningsGuardLimits = {
		...BASE_GUARD,
		perTopicFactorCapUsd: 200,
		maxFeedStaleMs: 6 * 3_600_000,
	};
	const opts = {
		fillMode: "strict_trade_through" as const,
		queueAheadShares: 50,
		placeLatencyMs: 170,
		cancelLatencyMs: 40,
		edgarShieldEnabled: true,
		peerWindowDays: 90,
		feeRounding: "centicent" as const,
		flattenMode: "hold_to_settlement" as const,
		flattenHoursBeforeCall: 12,
		implementationRevision: VALID_SHA,
		assignmentId: "test-portfolio",
	};

	const isoOutcomes = simulateMentionPortfolio({
		tapes,
		settledHistory: [],
		config: simCfg,
		guardLimits: simGuard,
		options: opts,
		topicCapMode: "isolated_other_by_word",
	});
	const legOutcomes = simulateMentionPortfolio({
		tapes,
		settledHistory: [],
		config: simCfg,
		guardLimits: simGuard,
		options: opts,
		topicCapMode: "legacy_shared_other",
	});
	const isoStats = summarizeSimulationOutcomes({
		outcomes: isoOutcomes,
		guardLimits: simGuard,
		peerBlendWeight: simCfg.peerWeight,
	});
	const legStats = summarizeSimulationOutcomes({
		outcomes: legOutcomes,
		guardLimits: simGuard,
		peerBlendWeight: simCfg.peerWeight,
	});

	assert.equal(isoStats.guardHaltedMarkets, 0);
	assert.ok(legStats.guardHaltedMarkets > 0);
	assert.equal(isoStats.longshotGatedMarkets, 1);
	const band10 = isoStats.priceBandBreakdown.find((b) => b.band === "1c-10c");
	assert.ok(band10 && band10.markets === 1 && band10.filledMarkets === 0);
	assert.ok(isoStats.brierDeltaVsLinear25 !== null);
});

test("CLI entrypoints are sandbox-bundle safe (no child_process, no imports outside scripts/quant or app/src/features)", () => {
	const cliFiles = ["backtest-cli.ts", "shadow-recorder-cli.ts"];
	for (const file of cliFiles) {
		const src = readFileSync(resolve(HERE, file), "utf8");
		assert.equal(
			/from\s+["'](?:node:)?child_process["']/.test(src),
			false,
			`${file} must not import child_process`,
		);
		assert.equal(
			/from\s+["']\.\.\/\.\.\/\.\.\/packages\//.test(src),
			false,
			`${file} must not import from packages/`,
		);
		assert.equal(
			/execSync|spawnSync|\bspawn\s*\(/.test(src),
			false,
			`${file} must not spawn subprocesses`,
		);
	}
});
