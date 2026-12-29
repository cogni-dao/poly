#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/backtest-cli.ts
 * Purpose: Full historical trade-through backtest, Dev/Val/Lockbox split, ablations, capacity curve, and 3-layer intelligence scorecard generator for spike.5037.
 * Scope: Standalone read-only CLI under scripts/quant/kalshi-earnings/. Fetches and caches Kalshi historical/settled markets, tick-by-tick trades, hourly candlesticks, and SEC EDGAR 8-K/6-K timestamps.
 * Invariants:
 *   - READ_ONLY — never calls write endpoints or logs credentials.
 *   - NO_WON_MID — evaluates passive NO maker fills strictly via chronological trade-through simulation.
 *   - CHRONO_SPLIT — event-grouped chronological Dev (50%) / Val (25%) / Lockbox (25%) splits.
 *   - TRIAL_ACCOUNTING — records total trial count N for Bonferroni and Deflated Sharpe Ratio checks.
 * Side-effects: Read-only HTTP GET calls to Kalshi and SEC EDGAR; writes cache under --cache-dir and report JSON/MD under --out-dir.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/quant-proof-checklist, https://poly.cognidao.org/knowledge/algo-intelligence-reviewer
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script

import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EarningsGuardLimits } from "./assignment-guard";
import {
	classifyTopicFactor,
	type EdgarFilingStamp,
	isBinaryMentionMarket,
	normalizeMentionWord,
	parseIsoMs,
	resolveVerifiedCallClock,
} from "./calendar";
import type { SettledMentionObservation } from "./fair-value";
import {
	DEFAULT_EARNINGS_CACHE_DIR,
	type KalshiMarketRow,
	KalshiReadOnlyClient,
	loadKalshiReadCredentials,
} from "./kalshi-client";
import type { PassiveNoMentionConfig } from "./planner";
import {
	type BacktestSummaryStats,
	bonferroniThreshold,
	computeDeflatedSharpeRatio,
	type HistoricalCandlePoint,
	type HistoricalMentionMarketTape,
	type HistoricalTradePrint,
	type MarketSimulationOutcome,
	type SimExecutionOptions,
	simulateHistoricalMentionMarket,
	summarizeSimulationOutcomes,
} from "./trade-through-sim";

function parseFlag(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	if (idx < 0 || idx + 1 >= args.length) return undefined;
	return args[idx + 1];
}

function getGitSha40(): string {
	try {
		const out = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
		if (/^[a-f0-9]{40}$/.test(out)) return out;
	} catch {
		// fall through
	}
	return "0".repeat(40);
}

function toNum(raw: unknown): number | null {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
	if (typeof raw === "string") {
		const v = Number(raw.trim());
		return Number.isFinite(v) ? v : null;
	}
	return null;
}

function extractWord(m: KalshiMarketRow): string {
	const customWord =
		m.custom_strike && typeof m.custom_strike.Word === "string"
			? m.custom_strike.Word
			: null;
	return (customWord ?? m.yes_sub_title ?? m.no_sub_title ?? m.ticker).trim();
}

async function mapPool<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let cursor = 0;
	const workers = Array.from(
		{ length: Math.min(concurrency, items.length) },
		async () => {
			while (true) {
				const idx = cursor++;
				if (idx >= items.length) break;
				out[idx] = await fn(items[idx] as T, idx);
			}
		},
	);
	await Promise.all(workers);
	return out;
}

interface TrialResultRow {
	readonly label: string;
	readonly split: "all" | "dev" | "val" | "lockbox";
	readonly stats: BacktestSummaryStats;
	readonly dsr: number | null;
}

function buildBaseConfig(clipUsd: number): PassiveNoMentionConfig {
	return {
		wordCapUsd: clipUsd,
		minNoEdgeCents: 0,
		maxSpreadCents: 18,
		minBookDepthShares: 25,
		maxBookAgeMs: 6 * 3_600_000,
		maxShieldAgeMs: 60_000,
		preCallCancelHours: 1,
		entryWindowMaxHours: 168,
		exitMode: "hold_to_settlement",
		flattenBeforeCallHours: 12,
		quoteMode: "join_best_no_bid",
		fairMarginCents: 0,
		peerWeight: 0.25,
		structuralYesBiasLogit: 0,
		toxicYesFlowShares: 2_500,
		toxicMidJumpCents: 20,
		tickSize: 0.01,
	};
}

function buildGuardLimits(clipUsd: number): EarningsGuardLimits {
	return {
		perWordCapUsd: clipUsd,
		perCallCapUsd: clipUsd * 10,
		perTopicFactorCapUsd: clipUsd * 15,
		maxPortfolioExposureUsd: clipUsd * 200,
		maxDrawdownUsd: clipUsd * 40,
		maxFeedStaleMs: 6 * 3_600_000,
		eProcess: {
			alpha: 0.05,
			rMin: 0.02,
			minSettledCalls: 25,
			betFraction: 0.25,
		},
	};
}

function runBatch(args: {
	readonly label: string;
	readonly tapes: readonly HistoricalMentionMarketTape[];
	readonly settledHistory: readonly SettledMentionObservation[];
	readonly config: PassiveNoMentionConfig;
	readonly guardLimits: EarningsGuardLimits;
	readonly options: SimExecutionOptions;
	readonly trialCountForDsr: number;
	readonly split: TrialResultRow["split"];
}): { row: TrialResultRow; outcomes: MarketSimulationOutcome[] } {
	const outcomes = args.tapes.map((tape) =>
		simulateHistoricalMentionMarket({
			tape,
			settledHistory: args.settledHistory,
			config: args.config,
			guardLimits: args.guardLimits,
			options: args.options,
		}),
	);
	const stats = summarizeSimulationOutcomes({
		outcomes,
		guardLimits: args.guardLimits,
		peerBlendWeight: args.config.peerWeight,
	});
	const callReturnsByEvent = new Map<string, { pnl: number; cost: number }>();
	for (const o of outcomes) {
		if (o.notionalBoughtUsd <= 0) continue;
		const cur = callReturnsByEvent.get(o.eventTicker) ?? { pnl: 0, cost: 0 };
		cur.pnl += o.realizedNetPnlUsd;
		cur.cost += o.notionalBoughtUsd;
		callReturnsByEvent.set(o.eventTicker, cur);
	}
	const callReturns = [...callReturnsByEvent.values()]
		.filter((c) => c.cost > 0)
		.map((c) => c.pnl / c.cost);
	const dsr = computeDeflatedSharpeRatio(callReturns, args.trialCountForDsr);
	return {
		row: { label: args.label, split: args.split, stats, dsr },
		outcomes,
	};
}

function pct(v: number, digits = 2): string {
	return `${v.toFixed(digits)}%`;
}

function cStr(v: number, digits = 2): string {
	return `${v >= 0 ? "+" : ""}${v.toFixed(digits)}¢`;
}

function usdStr(v: number): string {
	return `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			"Usage: backtest-cli.ts [--out-dir PATH] [--cache-dir PATH] [--max-series N] [--max-markets-per-event N] [--clip-usd N] [--skip-edgar]",
		);
		return;
	}
	const outDir = resolve(
		process.cwd(),
		parseFlag(args, "--out-dir") ?? ".context/tmp/kalshi-earnings-backtest",
	);
	const cacheDir = resolve(
		process.cwd(),
		parseFlag(args, "--cache-dir") ?? DEFAULT_EARNINGS_CACHE_DIR,
	);
	const maxSeries = Number(parseFlag(args, "--max-series") ?? 300);
	const maxMarketsPerEvent = Number(
		parseFlag(args, "--max-markets-per-event") ?? 100,
	);
	const clipUsd = Number(parseFlag(args, "--clip-usd") ?? 50);
	const skipEdgar = args.includes("--skip-edgar");
	mkdirSync(outDir, { recursive: true });

	const gitSha = getGitSha40();
	const creds = loadKalshiReadCredentials();
	const client = new KalshiReadOnlyClient(creds, {
		cacheDir,
		minIntervalMs: 12,
	});
	const nowMs = Date.now();
	const cutoffMs = Date.parse("2026-11-23T00:00:00Z");

	console.log("[backtest-cli] Loading KXEARNINGSMENTION* series...");
	const allSeries = (await client.listEarningsMentionSeries()).slice(
		0,
		maxSeries,
	);
	const feeScheduleAudit = {
		total: allSeries.length,
		quadraticUnitFee: allSeries.filter(
			(s) => s.fee_type === "quadratic" && s.fee_multiplier === 1,
		).length,
		other: allSeries.filter(
			(s) => !(s.fee_type === "quadratic" && s.fee_multiplier === 1),
		).length,
	};
	console.log(
		`[backtest-cli] Series=${allSeries.length} quadraticMult1=${feeScheduleAudit.quadraticUnitFee}`,
	);

	// Step 1: Load all settled & finalized markets across both live and historical endpoints.
	const seriesMarketLists = await mapPool(allSeries, 10, async (s) => {
		const mkts = await client.listAllSettledMarketsForSeries(s.ticker);
		return { series: s, markets: mkts };
	});

	let rawSettledCount = 0;
	let scalarExcludedCount = 0;
	let unresultedExcludedCount = 0;
	const eventsMap = new Map<
		string,
		{
			seriesTicker: string;
			feeType: string | null;
			feeMultiplier: number | null;
			markets: KalshiMarketRow[];
		}
	>();

	for (const { series, markets } of seriesMarketLists) {
		for (const m of markets) {
			rawSettledCount += 1;
			if (!isBinaryMentionMarket(m)) {
				scalarExcludedCount += 1;
				continue;
			}
			if (m.result !== "yes" && m.result !== "no") {
				unresultedExcludedCount += 1;
				continue;
			}
			let ev = eventsMap.get(m.event_ticker);
			if (!ev) {
				ev = {
					seriesTicker: series.ticker,
					feeType: series.fee_type ?? null,
					feeMultiplier: series.fee_multiplier ?? null,
					markets: [],
				};
				eventsMap.set(m.event_ticker, ev);
			}
			ev.markets.push(m);
		}
	}

	console.log(
		`[backtest-cli] Raw settled=${rawSettledCount} scalarExcluded=${scalarExcludedCount} unresultedExcluded=${unresultedExcludedCount} binaryEvents=${eventsMap.size}`,
	);

	// Step 2: Fetch SEC EDGAR 8-K / 6-K release timestamps by issuer ticker.
	const edgarBySymbol = new Map<string, EdgarFilingStamp[]>();
	if (!skipEdgar) {
		try {
			const tickerToCik = await client.loadSecTickerToCikMap();
			const symbols = [
				...new Set(
					[...eventsMap.keys()]
						.map((ev) => ev.replace(/^KXEARNINGSMENTION/, "").split("-")[0])
						.filter((s): s is string => Boolean(s)),
				),
			];
			console.log(
				`[backtest-cli] Fetching SEC EDGAR 8-K/6-K filings for ${symbols.length} symbols...`,
			);
			await mapPool(symbols, 4, async (sym) => {
				const cik = tickerToCik.get(sym);
				if (!cik) return;
				const filings = await client.getEdgarEarningsFilings(cik);
				if (filings.length > 0) edgarBySymbol.set(sym, filings);
			});
			console.log(
				`[backtest-cli] EDGAR filings loaded for ${edgarBySymbol.size}/${symbols.length} symbols`,
			);
		} catch (err) {
			console.warn(
				`[backtest-cli] EDGAR load warning: ${err instanceof Error ? err.message : "unknown"}`,
			);
		}
	}

	// Step 3: Build verified call clocks and settled history table.
	const marketJobs: Array<{
		market: KalshiMarketRow;
		seriesTicker: string;
		feeType: string | null;
		feeMultiplier: number | null;
		clock: ReturnType<typeof resolveVerifiedCallClock>;
		isHistorical: boolean;
	}> = [];
	const clockCounts: Record<string, number> = {};

	for (const [eventTicker, ev] of eventsMap.entries()) {
		const sym =
			eventTicker.replace(/^KXEARNINGSMENTION/, "").split("-")[0] ?? "";
		const clock = resolveVerifiedCallClock({
			eventTicker,
			mode: "historical",
			markets: ev.markets,
			nowMs,
			edgarFilings: edgarBySymbol.get(sym),
		});
		clockCounts[clock.clockSource] = (clockCounts[clock.clockSource] ?? 0) + 1;
		if (clock.callStartMs === null) continue;
		const chosen = ev.markets.slice(0, maxMarketsPerEvent);
		for (const m of chosen) {
			const closeMs = parseIsoMs(m.close_time) ?? clock.callStartMs;
			marketJobs.push({
				market: m,
				seriesTicker: ev.seriesTicker,
				feeType: ev.feeType,
				feeMultiplier: ev.feeMultiplier,
				clock,
				isHistorical: closeMs < cutoffMs,
			});
		}
	}

	console.log(
		`[backtest-cli] Clocks=${JSON.stringify(clockCounts)} marketJobs=${marketJobs.length}. Fetching trades + hourly candlesticks...`,
	);

	// Step 4: Fetch tick-by-tick trades + hourly candlesticks (cached, bounded concurrency).
	let fetchedTradesTotal = 0;
	let fetchedCandlesTotal = 0;
	let doneCount = 0;

	const tapes = await mapPool(marketJobs, 12, async (job) => {
		const {
			market,
			clock,
			seriesTicker,
			feeType,
			feeMultiplier,
			isHistorical,
		} = job;
		const closeMs = parseIsoMs(market.close_time) ?? clock.callStartMs ?? nowMs;
		const settledMs = parseIsoMs(market.settlement_ts) ?? closeMs + 3_600_000;
		const endSec = Math.floor(closeMs / 1_000) + 3_600;
		const startSec = endSec - 10 * 86_400;

		const [rawTrades, rawCandles] = await Promise.all([
			client
				.listTradesForMarket(market.ticker, isHistorical, 3)
				.catch(() => []),
			client
				.getCandlesticks(
					seriesTicker,
					market.ticker,
					startSec,
					endSec,
					isHistorical,
				)
				.catch(() => []),
		]);

		const trades: HistoricalTradePrint[] = [];
		for (const t of rawTrades) {
			const tsMs = parseIsoMs(t.created_time);
			const yesPrice = toNum(t.yes_price_dollars);
			const noPrice =
				toNum(t.no_price_dollars) ?? (yesPrice !== null ? 1 - yesPrice : null);
			const count = toNum(t.count_fp ?? t.count);
			if (
				tsMs === null ||
				yesPrice === null ||
				noPrice === null ||
				count === null ||
				count <= 0
			) {
				continue;
			}
			const takerSide: "yes" | "no" =
				t.taker_side?.toLowerCase() === "no" ? "no" : "yes";
			trades.push({
				tradeId: t.trade_id,
				tsMs,
				yesPrice,
				noPrice,
				count,
				takerSide,
			});
		}
		trades.sort((a, b) => a.tsMs - b.tsMs);

		const candles: HistoricalCandlePoint[] = [];
		for (const c of rawCandles) {
			if (!Number.isFinite(c.end_period_ts)) continue;
			candles.push({
				endTsMs: c.end_period_ts * 1_000,
				yesBidClose: toNum(c.yes_bid?.close),
				yesAskClose: toNum(c.yes_ask?.close),
				tradeClose: toNum(c.price?.close),
				volume: toNum(c.volume) ?? 0,
			});
		}
		candles.sort((a, b) => a.endTsMs - b.endTsMs);

		fetchedTradesTotal += trades.length;
		fetchedCandlesTotal += candles.length;
		doneCount += 1;
		if (doneCount % 500 === 0 || doneCount === marketJobs.length) {
			console.log(
				`[backtest-cli] Fetched ${doneCount}/${marketJobs.length} markets (trades=${fetchedTradesTotal}, candles=${fetchedCandlesTotal})`,
			);
		}

		const word = extractWord(market);
		return {
			ticker: market.ticker,
			eventTicker: market.event_ticker,
			symbol: clock.symbol,
			word,
			normalizedWord: normalizeMentionWord(word),
			topicFactor: classifyTopicFactor(word),
			marketType: market.market_type ?? null,
			eventTitle: market.title ?? "",
			rulesPrimary: market.rules_primary ?? "",
			feeType,
			feeMultiplier,
			callStartMs: clock.callStartMs as number,
			edgarReleaseMs: clock.edgarReleaseMs,
			settledAtMs: settledMs,
			clockSource: clock.clockSource,
			resultYes: market.result === "yes",
			trades,
			candles,
		} satisfies HistoricalMentionMarketTape;
	});

	const settledHistory: SettledMentionObservation[] = tapes.map((t) => ({
		eventTicker: t.eventTicker,
		symbol: t.symbol,
		normalizedWord: t.normalizedWord,
		callStartMs: t.callStartMs,
		settledAtMs: t.settledAtMs,
		resultYes: t.resultYes,
	}));

	// Step 5: Event-grouped chronological Dev (50%) / Val (25%) / Lockbox (25%) split.
	const eventDates = new Map<string, number>();
	for (const t of tapes) {
		const prev = eventDates.get(t.eventTicker);
		if (prev === undefined || t.callStartMs < prev) {
			eventDates.set(t.eventTicker, t.callStartMs);
		}
	}
	const sortedEvents = [...eventDates.entries()]
		.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
		.map(([ev]) => ev);
	const devCut = Math.floor(sortedEvents.length * 0.5);
	const valCut = Math.floor(sortedEvents.length * 0.75);
	const devSet = new Set(sortedEvents.slice(0, devCut));
	const valSet = new Set(sortedEvents.slice(devCut, valCut));
	const lockboxSet = new Set(sortedEvents.slice(valCut));

	const devTapes = tapes.filter((t) => devSet.has(t.eventTicker));
	const valTapes = tapes.filter((t) => valSet.has(t.eventTicker));
	const lockboxTapes = tapes.filter((t) => lockboxSet.has(t.eventTicker));
	const edgarVerifiedTapes = tapes.filter(
		(t) => t.clockSource === "sec_edgar_8k_release",
	);

	// Step 6: Run pre-registered trials (exact trial count N recorded).
	const baseOpts: SimExecutionOptions = {
		fillMode: "strict_trade_through",
		queueAheadShares: 50,
		placeLatencyMs: 170,
		cancelLatencyMs: 40,
		edgarShieldEnabled: true,
		peerWindowDays: 90,
		feeRounding: "centicent",
		flattenMode: "hold_to_settlement",
		flattenHoursBeforeCall: 12,
		implementationRevision: gitSha,
		assignmentId: "spike-5037-backtest",
	};

	// Total planned variants counted transparently for Bonferroni / DSR.
	const trialCount = 17;
	const baseCfg = buildBaseConfig(clipUsd);
	const baseGuard = buildGuardLimits(clipUsd);

	const results: TrialResultRow[] = [];
	const push = (
		label: string,
		subset: readonly HistoricalMentionMarketTape[],
		split: TrialResultRow["split"],
		cfg: PassiveNoMentionConfig,
		guard: EarningsGuardLimits,
		opts: SimExecutionOptions,
	) => {
		const { row } = runBatch({
			label,
			tapes: subset,
			settledHistory,
			config: cfg,
			guardLimits: guard,
			options: opts,
			trialCountForDsr: trialCount,
			split,
		});
		results.push(row);
		console.log(
			`[trial] ${label} [${split}]: calls=${row.stats.filledCalls}/${row.stats.eligibleCalls} fillRate=${pct(row.stats.fillRateMarkets * 100, 1)} net=${usdStr(row.stats.totalNetPnlUsd)} roi=${pct(row.stats.roiPct)} t=${row.stats.callReturn.tStat.toFixed(2)} m60=${cStr(row.stats.avgMarkout60sCents)}`,
		);
		return row;
	};

	// Primary baseline (strict trade-through, join best NO bid, 90d peer, EDGAR shield ON, hold to settlement).
	const primaryAll = push(
		"primary_strict_join_peer90_edgar_on",
		tapes,
		"all",
		baseCfg,
		baseGuard,
		baseOpts,
	);
	push("split_dev", devTapes, "dev", baseCfg, baseGuard, baseOpts);
	push("split_val", valTapes, "val", baseCfg, baseGuard, baseOpts);
	const lockboxRow = push(
		"split_lockbox_holdout",
		lockboxTapes,
		"lockbox",
		baseCfg,
		baseGuard,
		baseOpts,
	);

	// Verified 8-K clock slice only (zero conservative-bound calls).
	const verifiedClockRow = push(
		"slice_sec_edgar_8k_clock_only",
		edgarVerifiedTapes,
		"all",
		baseCfg,
		baseGuard,
		baseOpts,
	);

	// Touch-queue fill assumption comparison.
	push("fill_mode_touch_queue_q50", tapes, "all", baseCfg, baseGuard, {
		...baseOpts,
		fillMode: "touch_queue",
		queueAheadShares: 50,
	});

	// 8-K cancel-shield ablation (on verified-8K subset so delta is apples-to-apples).
	push(
		"ablation_edgar_shield_off",
		edgarVerifiedTapes,
		"all",
		baseCfg,
		baseGuard,
		{ ...baseOpts, edgarShieldEnabled: false },
	);
	push(
		"ablation_edgar_shield_on_p15m",
		edgarVerifiedTapes,
		"all",
		{ ...baseCfg, preCallCancelHours: 0.25 },
		baseGuard,
		{ ...baseOpts, edgarShieldEnabled: true },
	);
	push(
		"ablation_edgar_shield_off_p15m",
		edgarVerifiedTapes,
		"all",
		{ ...baseCfg, preCallCancelHours: 0.25 },
		baseGuard,
		{ ...baseOpts, edgarShieldEnabled: false },
	);

	// Exit ablation: T-12h taker flatten (centicent fee) vs passive T-12h vs hold-to-settlement.
	push("ablation_flatten_taker_t12h", tapes, "all", baseCfg, baseGuard, {
		...baseOpts,
		flattenMode: "taker_t12h",
		flattenHoursBeforeCall: 12,
	});
	push("ablation_flatten_passive_t12h", tapes, "all", baseCfg, baseGuard, {
		...baseOpts,
		flattenMode: "passive_t12h",
		flattenHoursBeforeCall: 12,
	});

	// Rolling PIT peer window ablation (30/60/90/180d).
	for (const days of [30, 60, 180]) {
		push(`ablation_peer_${days}d`, tapes, "all", baseCfg, baseGuard, {
			...baseOpts,
			peerWindowDays: days,
		});
	}

	// Quote placement ablation.
	push(
		"ablation_quote_improve_one_tick",
		tapes,
		"all",
		{ ...baseCfg, quoteMode: "improve_one_tick" },
		baseGuard,
		baseOpts,
	);
	push(
		"ablation_quote_fair_minus_2c",
		tapes,
		"all",
		{ ...baseCfg, quoteMode: "fair_minus_margin", fairMarginCents: 2 },
		baseGuard,
		baseOpts,
	);

	// Capacity curve ($25 / $50 / $100 / $250 per word).
	for (const cap of [25, 100, 250]) {
		push(
			`capacity_clip_${cap}usd`,
			tapes,
			"all",
			buildBaseConfig(cap),
			buildGuardLimits(cap),
			baseOpts,
		);
	}

	// Compute verdict gates.
	const tBonf = bonferroniThreshold(trialCount, 0.05);
	const lockboxPass =
		lockboxRow.stats.filledCalls >= 30 &&
		lockboxRow.stats.totalNetPnlUsd > 0 &&
		lockboxRow.stats.callReturn.tStat >= tBonf &&
		lockboxRow.stats.callReturn.exBest2Mean > 0;
	const fullPass =
		primaryAll.stats.filledCalls >= 100 &&
		primaryAll.stats.totalNetPnlUsd > 0 &&
		primaryAll.stats.callReturn.tStat >= tBonf &&
		(primaryAll.dsr ?? 0) >= 0.95 &&
		lockboxPass;
	const verdict = fullPass
		? "PASS_HISTORICAL_PENDING_LIVE_SHADOW"
		: primaryAll.stats.totalNetPnlUsd <= 0
			? "BASELINE_REJECTED"
			: "UNPROVEN";

	const report = {
		generatedAt: new Date().toISOString(),
		gitSha,
		workItem: "spike.5037",
		trialCount,
		bonferroniT: tBonf,
		verdict,
		corpus: {
			seriesCount: allSeries.length,
			feeScheduleAudit,
			rawSettledMarkets: rawSettledCount,
			scalarExcluded: scalarExcludedCount,
			unresultedExcluded: unresultedExcludedCount,
			binaryEvents: eventsMap.size,
			binaryMarketsSimulated: tapes.length,
			marketsWithTrades: tapes.filter((t) => t.trades.length > 0).length,
			marketsWithCandles: tapes.filter((t) => t.candles.length > 0).length,
			totalTrades: fetchedTradesTotal,
			totalCandles: fetchedCandlesTotal,
			edgarSymbolsMatched: edgarBySymbol.size,
			clockCounts,
			splits: {
				devEvents: devSet.size,
				valEvents: valSet.size,
				lockboxEvents: lockboxSet.size,
				edgarVerifiedMarkets: edgarVerifiedTapes.length,
			},
		},
		primaryAll,
		lockboxRow,
		verifiedClockRow,
		results,
	};

	const jsonPath = join(outDir, "report.json");
	writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");

	const mdLines = [
		"# Kalshi Earnings Passive NO-Maker Historical Trade-Through Backtest (`spike.5037`)",
		"",
		`- Generated: \`${report.generatedAt}\``,
		`- Commit: \`${gitSha}\``,
		`- Corpus: \`${allSeries.length}\` series (\`${feeScheduleAudit.quadraticUnitFee}/${feeScheduleAudit.total}\` quadratic mult=1, \`$0\` maker fee), \`${tapes.length}\` settled binary markets (\`${eventsMap.size}\` calls; \`${scalarExcludedCount}\` scalar excluded), \`${fetchedTradesTotal}\` tick-by-tick trades, \`${fetchedCandlesTotal}\` hourly candles, \`${edgarBySymbol.size}\` SEC EDGAR issuers matched`,
		`- Clocks: \`${JSON.stringify(clockCounts)}\``,
		`- Splits (event-grouped chronological): Dev \`${devSet.size}\` calls / Val \`${valSet.size}\` calls / Lockbox \`${lockboxSet.size}\` calls`,
		`- Trials: \`N=${trialCount}\`, Bonferroni \`t_bonf=${tBonf.toFixed(2)}\``,
		`- Verdict: **\`${verdict}\`**`,
		"",
		"## Summary Table",
		"",
		"| Trial | Split | Calls (Fill/Elig) | Fill Rate | Bought $ | Net $ | ROI | Call `t` | `exBest2` | `exWorst2` | `m60` | `m60m` | `ΔBrier` (`t`) | `DSR` |",
		"| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |",
	];
	for (const r of results) {
		const s = r.stats;
		const bd = s.brierDelta
			? `${s.brierDelta.mean.toFixed(5)} (${s.brierDelta.tStat.toFixed(2)})`
			: "n/a";
		mdLines.push(
			`| \`${r.label}\` | ${r.split} | ${s.filledCalls}/${s.eligibleCalls} | ${pct(s.fillRateMarkets * 100, 1)} | $${s.totalBoughtUsd.toFixed(0)} | ${usdStr(s.totalNetPnlUsd)} | ${pct(s.roiPct)} | ${s.callReturn.tStat.toFixed(2)} | ${pct(s.callReturn.exBest2Mean * 100)} | ${pct(s.callReturn.exWorst2Mean * 100)} | ${cStr(s.avgMarkout60sCents)} | ${cStr(s.avgMarkout60mCents)} | ${bd} | ${r.dsr !== null ? r.dsr.toFixed(3) : "n/a"} |`,
		);
	}
	const ps = primaryAll.stats;
	mdLines.push(
		"",
		"## 5-Term Markout Decomposition (Primary Strict Trade-Through)",
		"",
		"| Half-Spread | Incentives | +Instant Tox (60s) | +Macro Drift (60s->Y) | -Fees | Net/sh | Max Telescope Err |",
		"| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
		`| ${cStr(ps.avgHalfSpreadCents)} | ${cStr(ps.avgIncentivesCents)} | ${cStr(ps.avgInstantTox60sCents)} | ${cStr(ps.avgMacroDrift60sCents)} | ${cStr(-ps.avgFeesCents)} | ${cStr(ps.avgNetPerShCents)} | \`${ps.maxTelescopeErr.toExponential(2)}\` |`,
		"",
	);

	const mdPath = join(outDir, "report.md");
	writeFileSync(mdPath, mdLines.join("\n"), "utf8");
	console.log(`[backtest-cli] Wrote ${jsonPath} and ${mdPath}`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
