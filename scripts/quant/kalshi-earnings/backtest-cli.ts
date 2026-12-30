#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/backtest-cli.ts
 * Purpose: Full historical trade-through backtest, Dev-only logit shrinkage calibration, topic-cap isolation & longshot-gate ablations, Dev/Val/Lockbox split, capacity curve, and scorecard generator for spike.5037.
 * Scope: Standalone read-only CLI under scripts/quant/kalshi-earnings/. Zero child_process or cross-package imports so it runs natively on hosted EU poly-sandbox via /api/v1/poly/backtest/research.
 * Invariants:
 *   - READ_ONLY — never calls write endpoints or logs credentials.
 *   - NO_WON_MID — evaluates passive NO maker fills strictly via chronological trade-through simulation.
 *   - DEV_ONLY_FIT — fits logit peer shrinkage weight strictly on chronological Dev split before running Val/Lockbox.
 *   - CHRONO_SPLIT — event-grouped chronological Dev (50%) / Val (25%) / Lockbox (25%) splits.
 *   - TRIAL_ACCOUNTING — records total trial count N (calibration grid + executed evaluations) for Bonferroni and Deflated Sharpe Ratio checks.
 * Side-effects: Read-only HTTP GET calls to Kalshi and SEC EDGAR; writes report JSON/MD under --out-dir and compact JSON to POLY_RESEARCH_RESULT_FILE when set.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/quant-proof-checklist, https://poly.cognidao.org/knowledge/algo-intelligence-reviewer
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { EarningsGuardLimits, TopicCapMode } from "./assignment-guard";
import {
	classifyTopicFactor,
	type EdgarFilingStamp,
	isBinaryMentionMarket,
	normalizeMentionWord,
	parseIsoMs,
	parseMentionEventTicker,
	resolveVerifiedCallClock,
} from "./calendar";
import {
	createSettledMentionIndex,
	fitLogitPeerShrinkageOnDev,
	type SettledMentionObservation,
} from "./fair-value";
import {
	DEFAULT_EARNINGS_CACHE_DIR,
	type KalshiCandleRow,
	type KalshiMarketRow,
	KalshiReadOnlyClient,
	loadOptionalKalshiReadCredentials,
} from "./kalshi-client";
import type { PassiveNoMentionConfig } from "./planner";
import {
	type BacktestSummaryStats,
	bonferroniThreshold,
	computeDeflatedSharpeRatio,
	extractDevCalibrationObservations,
	type HistoricalCandlePoint,
	type HistoricalMentionMarketTape,
	type HistoricalTradePrint,
	type MarketSimulationOutcome,
	type SimExecutionOptions,
	simulateMentionPortfolio,
	summarizeSimulationOutcomes,
} from "./trade-through-sim";

function parseFlag(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	if (idx < 0 || idx + 1 >= args.length) return undefined;
	return args[idx + 1];
}

function resolveGitSha40(args: string[]): string {
	const fromFlag = parseFlag(args, "--git-sha")?.trim();
	if (fromFlag && /^[a-f0-9]{40}$/.test(fromFlag)) return fromFlag;
	const fromEnv = process.env.POLY_RESEARCH_COMMIT_SHA?.trim();
	if (fromEnv && /^[a-f0-9]{40}$/.test(fromEnv)) return fromEnv;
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

function parseCandleClose(
	side:
		| {
				readonly close?: string | number | null;
				readonly close_dollars?: string | number | null;
		  }
		| undefined,
): number | null {
	if (!side) return null;
	return toNum(side.close_dollars ?? side.close);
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

function buildBaseConfig(args: {
	readonly clipUsd: number;
	readonly peerWeight: number;
	readonly minNoBidPrice?: number;
	readonly maxNoBidPrice?: number;
}): PassiveNoMentionConfig {
	return {
		wordCapUsd: args.clipUsd,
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
		peerWeight: args.peerWeight,
		structuralYesBiasLogit: 0,
		toxicYesFlowShares: 2_500,
		toxicMidJumpCents: 20,
		tickSize: 0.01,
		...(args.minNoBidPrice !== undefined
			? { minNoBidPrice: args.minNoBidPrice }
			: {}),
		...(args.maxNoBidPrice !== undefined
			? { maxNoBidPrice: args.maxNoBidPrice }
			: {}),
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
	readonly settledIndex: ReturnType<typeof createSettledMentionIndex>;
	readonly config: PassiveNoMentionConfig;
	readonly guardLimits: EarningsGuardLimits;
	readonly options: SimExecutionOptions;
	readonly topicCapMode: TopicCapMode;
	readonly trialCountForDsr: number;
	readonly split: TrialResultRow["split"];
}): { row: TrialResultRow; outcomes: MarketSimulationOutcome[] } {
	const outcomes = simulateMentionPortfolio({
		tapes: args.tapes,
		settledHistory: args.settledHistory,
		settledIndex: args.settledIndex,
		config: args.config,
		guardLimits: args.guardLimits,
		options: args.options,
		topicCapMode: args.topicCapMode,
		enforcePortfolioCaps: true,
	});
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

function compactRow(r: TrialResultRow, includeBands = false) {
	const s = r.stats;
	return {
		label: r.label,
		split: r.split,
		eligibleCalls: s.eligibleCalls,
		filledCalls: s.filledCalls,
		totalMarkets: s.totalMarkets,
		filledMarkets: s.filledMarkets,
		fillRateMarkets: Number(s.fillRateMarkets.toFixed(4)),
		totalOrdersPlaced: s.totalOrdersPlaced,
		totalShieldCancels: s.totalShieldCancels,
		guardHaltedMarkets: s.guardHaltedMarkets,
		topicCapHaltedMarkets: s.topicCapHaltedMarkets,
		longshotGatedMarkets: s.longshotGatedMarkets,
		totalBoughtUsd: Number(s.totalBoughtUsd.toFixed(2)),
		totalFeesUsd: Number(s.totalFeesUsd.toFixed(2)),
		totalNetPnlUsd: Number(s.totalNetPnlUsd.toFixed(2)),
		roiPct: Number(s.roiPct.toFixed(3)),
		callReturnMeanPct: Number((s.callReturn.mean * 100).toFixed(3)),
		callReturnTStat: Number(s.callReturn.tStat.toFixed(3)),
		exBest2Pct: Number((s.callReturn.exBest2Mean * 100).toFixed(3)),
		exWorst2Pct: Number((s.callReturn.exWorst2Mean * 100).toFixed(3)),
		positiveShare: Number(s.callReturn.positiveShare.toFixed(3)),
		avgHalfSpreadCents: Number(s.avgHalfSpreadCents.toFixed(3)),
		avgInstantTox60sCents: Number(s.avgInstantTox60sCents.toFixed(3)),
		avgMacroDrift60sCents: Number(s.avgMacroDrift60sCents.toFixed(3)),
		avgFeesCents: Number(s.avgFeesCents.toFixed(3)),
		avgNetPerShCents: Number(s.avgNetPerShCents.toFixed(3)),
		avgMarkout60sCents: Number(s.avgMarkout60sCents.toFixed(3)),
		avgMarkout60mCents: Number(s.avgMarkout60mCents.toFixed(3)),
		maxTelescopeErr: s.maxTelescopeErr,
		brierDeltaVsMkt: s.brierDelta
			? {
					mean: Number(s.brierDelta.mean.toFixed(6)),
					tStat: Number(s.brierDelta.tStat.toFixed(3)),
				}
			: null,
		brierDeltaVsLinear25: s.brierDeltaVsLinear25
			? {
					mean: Number(s.brierDeltaVsLinear25.mean.toFixed(6)),
					tStat: Number(s.brierDeltaVsLinear25.tStat.toFixed(3)),
				}
			: null,
		brierLinear25VsMkt: s.brierLinear25VsMarket
			? {
					mean: Number(s.brierLinear25VsMarket.mean.toFixed(6)),
					tStat: Number(s.brierLinear25VsMarket.tStat.toFixed(3)),
				}
			: null,
		logLossDeltaVsMkt: s.logLossDelta
			? {
					mean: Number(s.logLossDelta.mean.toFixed(6)),
					tStat: Number(s.logLossDelta.tStat.toFixed(3)),
				}
			: null,
		dsr: r.dsr !== null ? Number(r.dsr.toFixed(4)) : null,
		eProcess: s.eProcess
			? {
					settledCalls: s.eProcess.settledCalls,
					edgeWealth: Number(s.eProcess.edgeWealth.toFixed(5)),
					killWealth: Number(s.eProcess.killWealth.toFixed(5)),
					edgeThreshold: s.eProcess.edgeThreshold,
					killThreshold: s.eProcess.killThreshold,
					edgeProven: s.eProcess.edgeProven,
					killTriggered: s.eProcess.killTriggered,
				}
			: null,
		...(includeBands ? { priceBandBreakdown: s.priceBandBreakdown } : {}),
	};
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			"Usage: backtest-cli.ts [--out-dir PATH] [--cache-dir PATH] [--no-cache] [--git-sha SHA40] [--max-series N] [--max-markets-per-event N] [--event-stride N] [--event-offset K] [--clip-usd N] [--skip-edgar]",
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
	const eventStrideRaw = Number(parseFlag(args, "--event-stride") ?? 1);
	const eventStride =
		Number.isInteger(eventStrideRaw) && eventStrideRaw >= 1
			? eventStrideRaw
			: 1;
	const eventOffsetRaw = Number(parseFlag(args, "--event-offset") ?? 0);
	const eventOffset =
		Number.isInteger(eventOffsetRaw) &&
		eventOffsetRaw >= 0 &&
		eventOffsetRaw < eventStride
			? eventOffsetRaw
			: 0;
	if (!Number.isInteger(eventStrideRaw) || eventStrideRaw < 1) {
		throw new Error(`invalid_event_stride:${String(eventStrideRaw)}`);
	}
	if (
		!Number.isInteger(eventOffsetRaw) ||
		eventOffsetRaw < 0 ||
		eventOffsetRaw >= eventStride
	) {
		throw new Error(
			`invalid_event_offset:${String(eventOffsetRaw)}:stride=${eventStride}`,
		);
	}
	const clipUsd = Number(parseFlag(args, "--clip-usd") ?? 50);
	const skipEdgar = args.includes("--skip-edgar");
	const disableCache = args.includes("--no-cache");
	mkdirSync(outDir, { recursive: true });

	const gitSha = resolveGitSha40(args);
	const creds = loadOptionalKalshiReadCredentials();
	const client = new KalshiReadOnlyClient(creds, {
		cacheDir,
		disableCache,
	});
	const nowMs = Date.now();
	const cutoffMs = await client.getHistoricalCutoffMs();

	console.log(
		`[backtest-cli] auth=${creds ? "rsa" : "public"} cache=${disableCache ? "off" : "on"} cutoff=${new Date(cutoffMs).toISOString()} Loading KXEARNINGSMENTION* series...`,
	);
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

	// Phase 1: Uncontested metaLimiter load of settled & finalized markets across ALL series
	// so the PIT cross-company peer universe stays 100% intact even when event-striding tapes.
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

	await mapPool(allSeries, 4, async (s) => {
		const mkts = await client.listAllSettledMarketsForSeries(s.ticker);
		for (const m of mkts) {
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
					seriesTicker: s.ticker,
					feeType: s.fee_type ?? null,
					feeMultiplier: s.fee_multiplier ?? null,
					markets: [],
				};
				eventsMap.set(m.event_ticker, ev);
			}
			ev.markets.push(m);
		}
	});

	const allChosenByEvent = new Map<string, KalshiMarketRow[]>();
	const eventEarliestClose: Array<{ eventTicker: string; closeMs: number }> =
		[];
	for (const [eventTicker, ev] of eventsMap.entries()) {
		if (!parseMentionEventTicker(eventTicker)) continue;
		const chosen = ev.markets.slice(0, maxMarketsPerEvent);
		allChosenByEvent.set(eventTicker, chosen);
		let earliest = Number.POSITIVE_INFINITY;
		for (const m of chosen) {
			const cm = parseIsoMs(m.close_time) ?? nowMs;
			if (cm < earliest) earliest = cm;
		}
		eventEarliestClose.push({
			eventTicker,
			closeMs: Number.isFinite(earliest) ? earliest : nowMs,
		});
	}
	eventEarliestClose.sort(
		(a, b) =>
			a.closeMs - b.closeMs || a.eventTicker.localeCompare(b.eventTicker),
	);
	const allSortedEventTickers = eventEarliestClose.map((e) => e.eventTicker);
	const selectedEventSet = new Set(
		eventStride > 1
			? allSortedEventTickers.filter(
					(_, idx) => idx % eventStride === eventOffset,
				)
			: allSortedEventTickers,
	);

	interface SampledMarketRow {
		readonly seriesTicker: string;
		readonly market: KalshiMarketRow;
		readonly closeMs: number;
		readonly isHistorical: boolean;
	}
	const sampledHistRows: SampledMarketRow[] = [];
	const sampledLiveRows: SampledMarketRow[] = [];
	for (const eventTicker of selectedEventSet) {
		const ev = eventsMap.get(eventTicker);
		const chosen = allChosenByEvent.get(eventTicker);
		if (!ev || !chosen) continue;
		for (const market of chosen) {
			const cm = parseIsoMs(market.close_time) ?? nowMs;
			const isHistorical = cm < cutoffMs;
			const row: SampledMarketRow = {
				seriesTicker: ev.seriesTicker,
				market,
				closeMs: cm,
				isHistorical,
			};
			if (isHistorical) sampledHistRows.push(row);
			else sampledLiveRows.push(row);
		}
	}

	console.log(
		`[backtest-cli] Phase1 done: rawSettled=${rawSettledCount} scalarExcluded=${scalarExcludedCount} unresultedExcluded=${unresultedExcludedCount} universeEvents=${allSortedEventTickers.length} sampledEvents=${selectedEventSet.size} (stride=${eventStride}, offset=${eventOffset}) sampledHist=${sampledHistRows.length} sampledLive=${sampledLiveRows.length} elapsedS=${Math.round((Date.now() - nowMs) / 1_000)} limiters=${JSON.stringify(client.getLimiterStats())}`,
	);

	// Phase 2: Fast /historical/trades pool + SEC EDGAR in parallel (metaLimiter idle).
	const symbols = [
		...new Set(
			[...eventsMap.keys()]
				.map((ev) => ev.replace(/^KXEARNINGSMENTION/, "").split("-")[0])
				.filter((s): s is string => Boolean(s)),
		),
	];
	const tradesByTicker = new Map<string, HistoricalTradePrint[]>();
	let tradesDone = 0;
	const totalTradeRows = sampledHistRows.length + sampledLiveRows.length;
	let zeroVolumeSkipped = 0;
	const fetchTradeRow = async (row: SampledMarketRow) => {
		const { market, closeMs, isHistorical } = row;
		const vol = toNum(market.volume_fp);
		const allowOppositeFallback =
			Math.abs(closeMs - cutoffMs) < 14 * 86_400_000;
		let rawTrades: Awaited<ReturnType<typeof client.listTradesForMarket>>;
		if (vol !== null && vol <= 0) {
			zeroVolumeSkipped += 1;
			rawTrades = [];
		} else {
			rawTrades = await client
				.listTradesForMarket(
					market.ticker,
					isHistorical,
					3,
					allowOppositeFallback,
				)
				.catch(() => []);
		}
		if (rawTrades.length > 0) {
			const parsed: HistoricalTradePrint[] = [];
			for (const t of rawTrades) {
				const tsMs = parseIsoMs(t.created_time);
				const yesPrice = toNum(t.yes_price_dollars);
				const noPrice =
					toNum(t.no_price_dollars) ??
					(yesPrice !== null ? 1 - yesPrice : null);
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
				parsed.push({
					tradeId: t.trade_id,
					tsMs,
					yesPrice,
					noPrice,
					count,
					takerSide,
				});
			}
			parsed.sort((a, b) => a.tsMs - b.tsMs);
			if (parsed.length > 0) tradesByTicker.set(market.ticker, parsed);
		}
		tradesDone += 1;
		if (tradesDone % 200 === 0 || tradesDone === totalTradeRows) {
			const elapsedS = Math.round((Date.now() - nowMs) / 1_000);
			console.log(
				`[backtest-cli] Trades fetched ${tradesDone}/${totalTradeRows} (zeroVolSkipped=${zeroVolumeSkipped}, elapsedS=${elapsedS}, limiters=${JSON.stringify(client.getLimiterStats())})`,
			);
		}
	};

	const edgarBySymbol = new Map<string, EdgarFilingStamp[]>();
	const edgarPromise = skipEdgar
		? Promise.resolve()
		: (async () => {
				try {
					const tickerToCik = await client.loadSecTickerToCikMap();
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
			})();
	const histTradesPromise = mapPool(sampledHistRows, 6, fetchTradeRow);
	await Promise.all([edgarPromise, histTradesPromise]);

	// Phase 3: Uncontested metaLimiter fetches for live batch candles, live trades, and
	// authentic per-ticker historical candlesticks (/historical/markets/{ticker}/candlesticks).
	const sortedLiveForCandles = [...sampledLiveRows].sort(
		(a, b) => a.closeMs - b.closeMs,
	);
	const candleBatches: Array<{
		readonly tickers: string[];
		readonly startSec: number;
		readonly endSec: number;
	}> = [];
	let curTickers: string[] = [];
	let curFirstMs = 0;
	let curLastMs = 0;
	for (const row of sortedLiveForCandles) {
		if (curTickers.length === 0) {
			curTickers = [row.market.ticker];
			curFirstMs = row.closeMs;
			curLastMs = row.closeMs;
			continue;
		}
		const spanHours =
			Math.ceil((row.closeMs - curFirstMs) / 3_600_000) + 10 * 24 + 3;
		const projected = (curTickers.length + 1) * spanHours;
		if (curTickers.length < 35 && projected <= 8_800) {
			curTickers.push(row.market.ticker);
			curLastMs = row.closeMs;
		} else {
			candleBatches.push({
				tickers: curTickers,
				startSec: Math.floor(curFirstMs / 1_000) - 10 * 86_400,
				endSec: Math.floor(curLastMs / 1_000) + 3_600,
			});
			curTickers = [row.market.ticker];
			curFirstMs = row.closeMs;
			curLastMs = row.closeMs;
		}
	}
	if (curTickers.length > 0) {
		candleBatches.push({
			tickers: curTickers,
			startSec: Math.floor(curFirstMs / 1_000) - 10 * 86_400,
			endSec: Math.floor(curLastMs / 1_000) + 3_600,
		});
	}

	console.log(
		`[backtest-cli] Phase3 starting: liveCandleBatches=${candleBatches.length}, liveTrades=${sampledLiveRows.length}, histPerTickerCandles=${sampledHistRows.length}, elapsedS=${Math.round((Date.now() - nowMs) / 1_000)}`,
	);
	const candlesByTicker = new Map<string, KalshiCandleRow[]>();
	let candleFetchErrors = 0;
	const candleErrSamples: string[] = [];
	const recordCandleError = (err: unknown) => {
		candleFetchErrors += 1;
		if (candleErrSamples.length < 5) {
			candleErrSamples.push(err instanceof Error ? err.message : String(err));
		}
	};

	// 3a: Live post-cutoff batch candlesticks (+ single per-ticker historical fallback near cutoff).
	await mapPool(candleBatches, 2, async (batch) => {
		try {
			const resMap = await client.getBatchCandlesticks(
				batch.tickers,
				batch.startSec,
				batch.endSec,
			);
			for (const [tk, rows] of resMap.entries()) {
				candlesByTicker.set(tk, rows);
			}
		} catch (err) {
			recordCandleError(err);
		}
	});
	const nearCutoffLiveMissing = sampledLiveRows.filter(
		(row) =>
			(candlesByTicker.get(row.market.ticker)?.length ?? 0) === 0 &&
			Math.abs(row.closeMs - cutoffMs) < 14 * 86_400_000,
	);
	await mapPool(nearCutoffLiveMissing, 3, async (row) => {
		const startSec = Math.floor(row.closeMs / 1_000) - 10 * 86_400;
		const endSec = Math.floor(row.closeMs / 1_000) + 3_600;
		try {
			const rows = await client.getCandlesticks(
				row.seriesTicker,
				row.market.ticker,
				startSec,
				endSec,
				true,
			);
			if (rows.length > 0) candlesByTicker.set(row.market.ticker, rows);
		} catch (err) {
			recordCandleError(err);
		}
	});

	// 3b: Live post-cutoff trades.
	await mapPool(sampledLiveRows, 3, fetchTradeRow);

	// 3c: Historical archived per-ticker candlesticks (batch endpoint omits archived markets).
	let histCandlesDone = 0;
	await mapPool(sampledHistRows, 3, async (row) => {
		const startSec = Math.floor(row.closeMs / 1_000) - 10 * 86_400;
		const endSec = Math.floor(row.closeMs / 1_000) + 3_600;
		try {
			let rows = await client.getCandlesticks(
				row.seriesTicker,
				row.market.ticker,
				startSec,
				endSec,
				true,
			);
			if (
				rows.length === 0 &&
				Math.abs(row.closeMs - cutoffMs) < 14 * 86_400_000
			) {
				rows = await client.getCandlesticks(
					row.seriesTicker,
					row.market.ticker,
					startSec,
					endSec,
					false,
				);
			}
			if (rows.length > 0) candlesByTicker.set(row.market.ticker, rows);
		} catch (err) {
			recordCandleError(err);
		}
		histCandlesDone += 1;
		if (
			histCandlesDone % 200 === 0 ||
			histCandlesDone === sampledHistRows.length
		) {
			console.log(
				`[backtest-cli] Hist candles fetched ${histCandlesDone}/${sampledHistRows.length} (errors=${candleFetchErrors}, elapsedS=${Math.round((Date.now() - nowMs) / 1_000)}, limiters=${JSON.stringify(client.getLimiterStats())})`,
			);
		}
	});
	if (candleFetchErrors > 0) {
		console.warn(
			`[backtest-cli] WARNING candleFetchErrors=${candleFetchErrors} samples=${JSON.stringify(candleErrSamples)}`,
		);
	}

	// Phase 4: Build verified call clocks across the FULL 216-series universe (for PIT peer history)
	// and assemble full tapes strictly for events in selectedEventSet.
	const clockCounts: Record<string, number> = {};
	const universeClockCounts: Record<string, number> = {};
	let fetchedTradesTotal = 0;
	let fetchedCandlesTotal = 0;
	const settledHistory: SettledMentionObservation[] = [];
	const tapes: HistoricalMentionMarketTape[] = [];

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
		universeClockCounts[clock.clockSource] =
			(universeClockCounts[clock.clockSource] ?? 0) + 1;
		if (clock.callStartMs === null) continue;
		const chosen = allChosenByEvent.get(eventTicker) ?? [];
		const isSampled = selectedEventSet.has(eventTicker);
		if (isSampled) {
			clockCounts[clock.clockSource] =
				(clockCounts[clock.clockSource] ?? 0) + 1;
		}
		for (const market of chosen) {
			const closeMs = parseIsoMs(market.close_time) ?? clock.callStartMs;
			const settledMs = parseIsoMs(market.settlement_ts) ?? closeMs + 3_600_000;
			const word = extractWord(market);
			const normalizedWord = normalizeMentionWord(word);
			settledHistory.push({
				eventTicker: market.event_ticker,
				symbol: clock.symbol,
				normalizedWord,
				callStartMs: clock.callStartMs,
				settledAtMs: settledMs,
				resultYes: market.result === "yes",
			});
			if (!isSampled) continue;

			const trades = tradesByTicker.get(market.ticker) ?? [];
			const rawCandles = candlesByTicker.get(market.ticker) ?? [];
			const candles: HistoricalCandlePoint[] = [];
			for (const c of rawCandles) {
				if (!Number.isFinite(c.end_period_ts)) continue;
				candles.push({
					endTsMs: c.end_period_ts * 1_000,
					yesBidClose: parseCandleClose(c.yes_bid),
					yesAskClose: parseCandleClose(c.yes_ask),
					tradeClose: parseCandleClose(c.price),
					volume: toNum(c.volume_fp ?? c.volume) ?? 0,
				});
			}
			candles.sort((a, b) => a.endTsMs - b.endTsMs);
			fetchedTradesTotal += trades.length;
			fetchedCandlesTotal += candles.length;

			tapes.push({
				ticker: market.ticker,
				eventTicker: market.event_ticker,
				symbol: clock.symbol,
				word,
				normalizedWord,
				topicFactor: classifyTopicFactor(word),
				marketType: market.market_type ?? null,
				eventTitle: market.title ?? "",
				rulesPrimary: market.rules_primary ?? "",
				feeType: ev.feeType,
				feeMultiplier: ev.feeMultiplier,
				callStartMs: clock.callStartMs,
				edgarReleaseMs: clock.edgarReleaseMs,
				settledAtMs: settledMs,
				clockSource: clock.clockSource,
				resultYes: market.result === "yes",
				trades,
				candles,
			});
		}
	}
	const marketsWithCandles = tapes.filter((t) => t.candles.length > 0).length;
	const avgCandlesPerMarket =
		tapes.length > 0 ? fetchedCandlesTotal / tapes.length : 0;
	const candleCoverage =
		tapes.length > 0 ? marketsWithCandles / tapes.length : 0;
	console.log(
		`[backtest-cli] Clocks=${JSON.stringify(clockCounts)} pitUniverse=${settledHistory.length} tapes=${tapes.length} trades=${fetchedTradesTotal} candles=${fetchedCandlesTotal} coverage=${(candleCoverage * 100).toFixed(1)}% avgCandles=${avgCandlesPerMarket.toFixed(1)} candleBatches=${candleBatches.length} candleFetchErrors=${candleFetchErrors} zeroVolSkipped=${zeroVolumeSkipped}`,
	);
	if (
		tapes.length >= 50 &&
		(avgCandlesPerMarket < 40 || candleCoverage < 0.75)
	) {
		throw new Error(
			`candle_fetch_incomplete:tapes=${tapes.length}:candles=${fetchedCandlesTotal}:coverage=${candleCoverage.toFixed(3)}:errors=${candleFetchErrors}`,
		);
	}

	const settledIndex = createSettledMentionIndex(settledHistory);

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

	// Step 6: Fit small logit peer shrinkage weight strictly on Dev (zero Val/Lockbox peek).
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
		assignmentId: "spike-5037-v2-backtest",
		fastPlanMode: true,
	};

	const devCalCfg = buildBaseConfig({
		clipUsd,
		peerWeight: 0,
		minNoBidPrice: 0,
	});
	const devCalObs = extractDevCalibrationObservations({
		tapes: devTapes,
		settledHistory,
		settledIndex,
		config: devCalCfg,
		peerWindowDays: baseOpts.peerWindowDays,
		edgarShieldEnabled: baseOpts.edgarShieldEnabled,
	});
	const devFit = fitLogitPeerShrinkageOnDev({ devObservations: devCalObs });
	const devFittedPeerWeight = devFit.fittedPeerWeight;
	console.log(
		`[backtest-cli] Dev-only logit shrinkage fit: fittedPeerWeight=${devFittedPeerWeight} bestPositive=${devFit.bestPositivePeerWeight} devCalls=${devFit.devCalls} devMarkets=${devFit.devMarkets}`,
	);

	// Step 7: Execute full trial suite transparently counting calibration grid + portfolio runs.
	const executedTrialCount = 24;
	const trialCount = devFit.grid.length + executedTrialCount;
	const primaryCfg = buildBaseConfig({
		clipUsd,
		peerWeight: devFittedPeerWeight,
		minNoBidPrice: 0.11,
	});
	const ungatedCfg = buildBaseConfig({
		clipUsd,
		peerWeight: devFittedPeerWeight,
		minNoBidPrice: 0,
	});
	const baseGuard = buildGuardLimits(clipUsd);

	const results: TrialResultRow[] = [];
	const push = (
		label: string,
		subset: readonly HistoricalMentionMarketTape[],
		split: TrialResultRow["split"],
		cfg: PassiveNoMentionConfig,
		guard: EarningsGuardLimits,
		opts: SimExecutionOptions,
		topicCapMode: TopicCapMode = "isolated_other_by_word",
	) => {
		const { row } = runBatch({
			label,
			tapes: subset,
			settledHistory,
			settledIndex,
			config: cfg,
			guardLimits: guard,
			options: opts,
			topicCapMode,
			trialCountForDsr: trialCount,
			split,
		});
		results.push(row);
		console.log(
			`[trial] ${label} [${split}] cap=${topicCapMode}: calls=${row.stats.filledCalls}/${row.stats.eligibleCalls} fill=${pct(row.stats.fillRateMarkets * 100, 1)} guardHalt=${row.stats.guardHaltedMarkets} topicHalt=${row.stats.topicCapHaltedMarkets} lsGate=${row.stats.longshotGatedMarkets} net=${usdStr(row.stats.totalNetPnlUsd)} roi=${pct(row.stats.roiPct)} t=${row.stats.callReturn.tStat.toFixed(2)} m60=${cStr(row.stats.avgMarkout60sCents)}`,
		);
		return row;
	};

	// Primary: isolated "other" topic-cap + Dev-fitted logit shrinkage + 1c-10c longshot gate ON (minNoBidPrice=0.11).
	const primaryAll = push(
		"primary_logit_isolated_gated",
		tapes,
		"all",
		primaryCfg,
		baseGuard,
		baseOpts,
	);
	push("split_dev", devTapes, "dev", primaryCfg, baseGuard, baseOpts);
	push("split_val", valTapes, "val", primaryCfg, baseGuard, baseOpts);
	const lockboxRow = push(
		"split_lockbox_holdout",
		lockboxTapes,
		"lockbox",
		primaryCfg,
		baseGuard,
		baseOpts,
	);
	const verifiedClockRow = push(
		"slice_sec_edgar_8k_clock_only",
		edgarVerifiedTapes,
		"all",
		primaryCfg,
		baseGuard,
		baseOpts,
	);

	// Topic-cap isolation ablation (legacy shared "other" vs isolated "other:<word>").
	const legacySharedCapRow = push(
		"ablation_legacy_shared_other_cap",
		tapes,
		"all",
		primaryCfg,
		baseGuard,
		baseOpts,
		"legacy_shared_other",
	);

	// 1c-10c NO longshot gate ablation (clean gated vs ungated across splits).
	const ungatedAllRow = push(
		"ablation_longshot_ungated",
		tapes,
		"all",
		ungatedCfg,
		baseGuard,
		baseOpts,
	);
	push(
		"ablation_longshot_ungated_dev",
		devTapes,
		"dev",
		ungatedCfg,
		baseGuard,
		baseOpts,
	);
	push(
		"ablation_longshot_ungated_val",
		valTapes,
		"val",
		ungatedCfg,
		baseGuard,
		baseOpts,
	);
	push(
		"ablation_longshot_ungated_lockbox",
		lockboxTapes,
		"lockbox",
		ungatedCfg,
		baseGuard,
		baseOpts,
	);
	push(
		"ablation_longshot_band_20_85c",
		tapes,
		"all",
		buildBaseConfig({
			clipUsd,
			peerWeight: devFittedPeerWeight,
			minNoBidPrice: 0.2,
			maxNoBidPrice: 0.85,
		}),
		baseGuard,
		baseOpts,
	);

	// Peer shrinkage comparisons: vs w=0 (or best positive logit shrinkage when fitted=0) and legacy 0.25.
	if (devFittedPeerWeight > 0) {
		push(
			"ablation_peer_none_w0",
			tapes,
			"all",
			buildBaseConfig({ clipUsd, peerWeight: 0, minNoBidPrice: 0.11 }),
			baseGuard,
			baseOpts,
		);
	} else {
		push(
			"ablation_peer_logit_best_pos",
			tapes,
			"all",
			buildBaseConfig({
				clipUsd,
				peerWeight: devFit.bestPositivePeerWeight,
				minNoBidPrice: 0.11,
			}),
			baseGuard,
			baseOpts,
		);
	}
	push(
		"ablation_peer_025_legacy_weight",
		tapes,
		"all",
		buildBaseConfig({ clipUsd, peerWeight: 0.25, minNoBidPrice: 0.11 }),
		baseGuard,
		baseOpts,
	);
	for (const days of [30, 60, 180]) {
		push(`ablation_peer_${days}d`, tapes, "all", primaryCfg, baseGuard, {
			...baseOpts,
			peerWindowDays: days,
		});
	}

	// Execution, EDGAR 8-K cancel shield, quote mode, and capacity curve checks.
	push("fill_mode_touch_queue_q50", tapes, "all", primaryCfg, baseGuard, {
		...baseOpts,
		fillMode: "touch_queue",
		queueAheadShares: 50,
	});
	push(
		"ablation_edgar_shield_on_p15m",
		edgarVerifiedTapes,
		"all",
		{ ...primaryCfg, preCallCancelHours: 0.25 },
		baseGuard,
		{ ...baseOpts, edgarShieldEnabled: true },
	);
	push(
		"ablation_edgar_shield_off_p15m",
		edgarVerifiedTapes,
		"all",
		{ ...primaryCfg, preCallCancelHours: 0.25 },
		baseGuard,
		{ ...baseOpts, edgarShieldEnabled: false },
	);
	push(
		"ablation_quote_improve_one_tick",
		tapes,
		"all",
		{ ...primaryCfg, quoteMode: "improve_one_tick" },
		baseGuard,
		baseOpts,
	);
	push(
		"ablation_quote_fair_minus_2c",
		tapes,
		"all",
		{ ...primaryCfg, quoteMode: "fair_minus_margin", fairMarginCents: 2 },
		baseGuard,
		baseOpts,
	);
	for (const cap of [25, 100, 250]) {
		push(
			`capacity_clip_${cap}usd`,
			tapes,
			"all",
			buildBaseConfig({
				clipUsd: cap,
				peerWeight: devFittedPeerWeight,
				minNoBidPrice: 0.11,
			}),
			buildGuardLimits(cap),
			baseOpts,
		);
	}

	// Honest verdict discipline (keep UNPROVEN unless clearing Bonferroni, DSR, sample, and lockbox).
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

	const guardHaltedReduction = {
		isolatedOtherGuardHalted: primaryAll.stats.guardHaltedMarkets,
		isolatedOtherTopicCapHalted: primaryAll.stats.topicCapHaltedMarkets,
		legacySharedOtherGuardHalted: legacySharedCapRow.stats.guardHaltedMarkets,
		legacySharedOtherTopicCapHalted:
			legacySharedCapRow.stats.topicCapHaltedMarkets,
		deltaGuardHalted:
			primaryAll.stats.guardHaltedMarkets -
			legacySharedCapRow.stats.guardHaltedMarkets,
		deltaTopicCapHalted:
			primaryAll.stats.topicCapHaltedMarkets -
			legacySharedCapRow.stats.topicCapHaltedMarkets,
	};

	const corpus = {
		seriesCount: allSeries.length,
		feeScheduleAudit,
		rawSettledMarkets: rawSettledCount,
		scalarExcluded: scalarExcludedCount,
		unresultedExcluded: unresultedExcludedCount,
		binaryEvents: selectedEventSet.size,
		binaryMarketsSimulated: tapes.length,
		marketsWithTrades: tapes.filter((t) => t.trades.length > 0).length,
		marketsWithCandles,
		avgCandlesPerMarket: Number(avgCandlesPerMarket.toFixed(2)),
		candleCoverage: Number(candleCoverage.toFixed(4)),
		zeroVolumeSkipped,
		totalTrades: fetchedTradesTotal,
		totalCandles: fetchedCandlesTotal,
		candleBatchCount: candleBatches.length,
		candleBatchErrors: candleFetchErrors,
		edgarSymbolsMatched: edgarBySymbol.size,
		cutoffIso: new Date(cutoffMs).toISOString(),
		clockCounts,
		universeClockCounts,
		sampling: {
			mode: eventStride > 1 ? "chronological_event_stride" : "full_corpus",
			eventStride,
			eventOffset,
			totalUniverseEvents: allSortedEventTickers.length,
			totalUniverseBinaryMarkets: settledHistory.length,
			sampledEvents: selectedEventSet.size,
			sampledBinaryMarkets: tapes.length,
			pitPeerUniverse: "full_all_series_metadata",
		},
		splits: {
			devEvents: devSet.size,
			valEvents: valSet.size,
			lockboxEvents: lockboxSet.size,
			edgarVerifiedMarkets: edgarVerifiedTapes.length,
		},
	};

	const report = {
		generatedAt: new Date().toISOString(),
		gitSha,
		workItem: "spike.5037",
		trialCount,
		devCalibrationGridCount: devFit.grid.length,
		executedTrialCount,
		bonferroniT: Number(tBonf.toFixed(4)),
		verdict,
		devLogitShrinkageFit: devFit,
		guardHaltedReduction,
		corpus,
		primaryAll,
		lockboxRow,
		verifiedClockRow,
		legacySharedCapRow,
		ungatedAllRow,
		results,
	};

	const jsonPath = join(outDir, "report.json");
	writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");

	const mdLines = [
		"# Kalshi Earnings Passive NO-Maker Historical Trade-Through Backtest v2 (`spike.5037`)",
		"",
		`- Generated: \`${report.generatedAt}\``,
		`- Commit: \`${gitSha}\``,
		`- Corpus: \`${allSeries.length}\` series (\`${feeScheduleAudit.quadraticUnitFee}/${feeScheduleAudit.total}\` quadratic mult=1, \`$0\` maker fee), sampling=\`${corpus.sampling.mode}\` (stride=${eventStride}, offset=${eventOffset}), \`${selectedEventSet.size}/${allSortedEventTickers.length}\` calls / \`${tapes.length}\` binary markets (\`${settledHistory.length}\` full PIT peer history; \`${scalarExcludedCount}\` scalar excluded), \`${fetchedTradesTotal}\` trades, \`${fetchedCandlesTotal}\` hourly candles (\`${(candleCoverage * 100).toFixed(1)}%\` coverage, \`${avgCandlesPerMarket.toFixed(1)}\` avg/mkt), \`${edgarBySymbol.size}\` SEC EDGAR issuers matched`,
		`- Dev-only logit shrinkage fit: \`peerWeight=${devFittedPeerWeight}\` (best positive=\`${devFit.bestPositivePeerWeight}\`, \`devCalls=${devFit.devCalls}\`, \`devMarkets=${devFit.devMarkets}\`)`,
		`- Guard halt reduction (\`isolated_other_by_word\` vs \`legacy_shared_other\`): \`${guardHaltedReduction.isolatedOtherGuardHalted}\` vs \`${guardHaltedReduction.legacySharedOtherGuardHalted}\` (\`topic_cap=${guardHaltedReduction.isolatedOtherTopicCapHalted}\` vs \`${guardHaltedReduction.legacySharedOtherTopicCapHalted}\`)`,
		`- Trials: \`N=${trialCount}\` (\`${devFit.grid.length}\` Dev calibration + \`${executedTrialCount}\` portfolio trials), Bonferroni \`t_bonf=${tBonf.toFixed(3)}\``,
		`- Verdict: **\`${verdict}\`**`,
		"",
		"## Summary Table",
		"",
		"| Trial | Split | Calls | Fill | GuardHalt | LSGate | Bought $ | Net $ | ROI | `t` | `exBest2` | `m60` | `ΔBrier vs mkt` | `ΔBrier vs lin25` | `DSR` |",
		"| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |",
	];
	for (const r of results) {
		const s = r.stats;
		const bdm = s.brierDelta
			? `${s.brierDelta.mean.toFixed(5)} (${s.brierDelta.tStat.toFixed(2)})`
			: "n/a";
		const bdl = s.brierDeltaVsLinear25
			? `${s.brierDeltaVsLinear25.mean.toFixed(5)} (${s.brierDeltaVsLinear25.tStat.toFixed(2)})`
			: "n/a";
		mdLines.push(
			`| \`${r.label}\` | ${r.split} | ${s.filledCalls}/${s.eligibleCalls} | ${pct(s.fillRateMarkets * 100, 1)} | ${s.guardHaltedMarkets} | ${s.longshotGatedMarkets} | $${s.totalBoughtUsd.toFixed(0)} | ${usdStr(s.totalNetPnlUsd)} | ${pct(s.roiPct)} | ${s.callReturn.tStat.toFixed(2)} | ${pct(s.callReturn.exBest2Mean * 100)} | ${cStr(s.avgMarkout60sCents)} | ${bdm} | ${bdl} | ${r.dsr !== null ? r.dsr.toFixed(3) : "n/a"} |`,
		);
	}
	const ps = primaryAll.stats;
	mdLines.push(
		"",
		"## 5-Term Markout Decomposition (Primary)",
		"",
		"| Half-Spread | Incentives | +Instant Tox (60s) | +Macro Drift (60s->Y) | -Fees | Net/sh | Max Telescope Err |",
		"| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
		`| ${cStr(ps.avgHalfSpreadCents)} | ${cStr(ps.avgIncentivesCents)} | ${cStr(ps.avgInstantTox60sCents)} | ${cStr(ps.avgMacroDrift60sCents)} | ${cStr(-ps.avgFeesCents)} | ${cStr(ps.avgNetPerShCents)} | \`${ps.maxTelescopeErr.toExponential(2)}\` |`,
		"",
	);
	const mdPath = join(outDir, "report.md");
	writeFileSync(mdPath, mdLines.join("\n"), "utf8");
	console.log(`[backtest-cli] Wrote ${jsonPath} and ${mdPath}`);

	// Emit compact result payload for hosted poly-sandbox research runner (<= 200 KiB).
	const resultFile = process.env.POLY_RESEARCH_RESULT_FILE?.trim();
	if (resultFile) {
		const compact = {
			generatedAt: report.generatedAt,
			gitSha,
			workItem: "spike.5037",
			verdict,
			trialCount,
			devCalibrationGridCount: devFit.grid.length,
			executedTrialCount,
			bonferroniT: report.bonferroniT,
			devLogitShrinkageFit: devFit,
			guardHaltedReduction,
			corpus,
			results: results.map((r) =>
				compactRow(
					r,
					r.label === "primary_logit_isolated_gated" ||
						r.label === "ablation_longshot_ungated",
				),
			),
		};
		mkdirSync(dirname(resultFile), { recursive: true });
		writeFileSync(resultFile, JSON.stringify(compact), "utf8");
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
