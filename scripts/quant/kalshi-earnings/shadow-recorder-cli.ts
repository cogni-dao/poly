#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/shadow-recorder-cli.ts
 * Purpose: Read-only live Q1 2027 Kalshi earnings passive NO-maker shadow recorder and virtual paper-preview ledger.
 * Scope: Standalone CLI under scripts/quant/kalshi-earnings/. Zero write endpoints, zero capital, zero child_process or cross-package imports.
 * Invariants:
 *   - READ_ONLY — subscribes strictly to GET REST endpoints and authenticated WS v2 orderbook_delta + trade streams (or clean --rest-only mode without credentials on poly-sandbox).
 *   - SAME_PLANNER — runs exact evaluateEarningsAlgorithm, selectEligibleMentionMarkets, resolveTopicCapBucket, and evaluateEarningsAssignmentGuard used by backtest-cli.ts.
 *   - VERIFIED_CLOCK — filters out zombie past events and scalar markets before recording or virtual quoting.
 *   - PIT_ARCHIVE — stamps receiptTimeMs on every recorded snapshot, trade, decision, and simulated fill JSONL line.
 * Side-effects: Read-only HTTPS/WSS connections to Kalshi and SEC EDGAR; appends JSONL logs and summary.json under --out-dir and compact JSON to POLY_RESEARCH_RESULT_FILE when set.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/kalshi-market-data-grant
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	type EarningsGuardLimits,
	evaluateEarningsAssignmentGuard,
	resolveTopicCapBucket,
} from "./assignment-guard";
import {
	classifyTopicFactor,
	type EdgarFilingStamp,
	isBinaryMentionMarket,
	normalizeMentionWord,
	parseIsoMs,
	resolveVerifiedCallClock,
} from "./calendar";
import { evaluateEarningsAlgorithm } from "./contract";
import {
	buildPeerMentionBaseRateIndexed,
	computeMentionFairValue,
	createSettledMentionIndex,
	type SettledMentionObservation,
} from "./fair-value";
import {
	DEFAULT_EARNINGS_CACHE_DIR,
	type KalshiMarketRow,
	type KalshiOrderbookFp,
	KalshiReadOnlyClient,
	LiveKalshiOrderbook,
	loadOptionalKalshiReadCredentials,
	openReadOnlyKalshiWs,
} from "./kalshi-client";
import {
	PASSIVE_NO_MENTION_DEFINITION,
	type PassiveNoMentionConfig,
} from "./planner";
import {
	type MentionSelectorCandidate,
	selectEligibleMentionMarkets,
} from "./selector";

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

function appendJsonl(path: string, row: unknown): void {
	appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8");
}

function toNum(raw: unknown): number | null {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
	if (typeof raw === "string") {
		const v = Number(raw.trim());
		return Number.isFinite(v) ? v : null;
	}
	return null;
}

function summarizeRestBook(ob: KalshiOrderbookFp | null): {
	bestNoBid: number | null;
	bestNoAsk: number | null;
	bestYesBidSize: number;
	bestNoBidSize: number;
	visibleNoBidDepthShares: number;
} {
	if (!ob) {
		return {
			bestNoBid: null,
			bestNoAsk: null,
			bestYesBidSize: 0,
			bestNoBidSize: 0,
			visibleNoBidDepthShares: 0,
		};
	}
	const yesLevels = (ob.yes_dollars_fp ?? ob.yes_dollars ?? [])
		.map(([p, q]) => [Number(p), Number(q)] as const)
		.filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && q > 0)
		.sort((a, b) => b[0] - a[0]);
	const noLevels = (ob.no_dollars_fp ?? ob.no_dollars ?? [])
		.map(([p, q]) => [Number(p), Number(q)] as const)
		.filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && q > 0)
		.sort((a, b) => b[0] - a[0]);

	const bestYesBid = yesLevels[0]?.[0] ?? null;
	const bestNoBid = noLevels[0]?.[0] ?? null;
	const bestNoAsk =
		bestYesBid !== null ? Number((1 - bestYesBid).toFixed(4)) : null;
	const visibleNoBidDepthShares = noLevels.reduce((acc, [, q]) => acc + q, 0);
	return {
		bestNoBid,
		bestNoAsk,
		bestYesBidSize: yesLevels[0]?.[1] ?? 0,
		bestNoBidSize: noLevels[0]?.[1] ?? 0,
		visibleNoBidDepthShares,
	};
}

function extractWord(m: KalshiMarketRow): string {
	const w =
		m.custom_strike && typeof m.custom_strike.Word === "string"
			? m.custom_strike.Word
			: null;
	return (w ?? m.yes_sub_title ?? m.no_sub_title ?? m.ticker).trim();
}

function incCount(map: Record<string, number>, key: string): void {
	map[key] = (map[key] ?? 0) + 1;
}

interface VirtualOrder {
	readonly orderId: string;
	readonly ticker: string;
	readonly eventTicker: string;
	readonly limitPriceNo: number;
	remainingShares: number;
	readonly placedAtMs: number;
	readonly configHash: string;
	readonly algorithmVersionId: string;
	readonly inputSnapshotId: string;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			"Usage: shadow-recorder-cli.ts [--duration-sec N] [--max-days-ahead N] [--ws-max-tickers N] [--max-rest-books N] [--peer-weight W] [--min-no-bid P] [--max-no-bid P] [--rest-only] [--no-cache] [--skip-pit-history] [--skip-edgar] [--git-sha SHA40] [--out-dir PATH] [--cache-dir PATH] [--clip-usd N]",
		);
		return;
	}
	const durationSec = Math.max(
		5,
		Math.min(3_600, Number(parseFlag(args, "--duration-sec") ?? 60)),
	);
	const maxDaysAhead = Math.max(
		1,
		Math.min(90, Number(parseFlag(args, "--max-days-ahead") ?? 35)),
	);
	const wsMaxTickers = Math.max(
		1,
		Math.min(400, Number(parseFlag(args, "--ws-max-tickers") ?? 120)),
	);
	const maxRestBooks = Math.max(
		10,
		Math.min(400, Number(parseFlag(args, "--max-rest-books") ?? 250)),
	);
	const clipUsd = Math.max(
		5,
		Math.min(500, Number(parseFlag(args, "--clip-usd") ?? 50)),
	);
	const peerWeight = Math.max(
		0,
		Math.min(0.6, Number(parseFlag(args, "--peer-weight") ?? 0.12)),
	);
	const minNoBidRaw = parseFlag(args, "--min-no-bid");
	const minNoBidPrice =
		minNoBidRaw !== undefined
			? Math.max(0, Math.min(0.95, Number(minNoBidRaw)))
			: 0.11;
	const maxNoBidRaw = parseFlag(args, "--max-no-bid");
	const maxNoBidPrice =
		maxNoBidRaw !== undefined
			? Math.max(0.05, Math.min(1, Number(maxNoBidRaw)))
			: undefined;
	const restOnly = args.includes("--rest-only");
	const disableCache = args.includes("--no-cache");
	const skipPitHistory = args.includes("--skip-pit-history");
	const skipEdgar = args.includes("--skip-edgar");

	const outDir = resolve(
		process.cwd(),
		parseFlag(args, "--out-dir") ?? ".context/tmp/kalshi-earnings-shadow",
	);
	const cacheDir = resolve(
		process.cwd(),
		parseFlag(args, "--cache-dir") ?? DEFAULT_EARNINGS_CACHE_DIR,
	);
	mkdirSync(outDir, { recursive: true });

	const gitSha = resolveGitSha40(args);
	const runStartedAtMs = Date.now();
	const creds = loadOptionalKalshiReadCredentials();
	const client = new KalshiReadOnlyClient(creds, {
		cacheDir,
		disableCache,
	});

	const booksLogPath = join(outDir, "l2-snapshots.jsonl");
	const wsLogPath = join(outDir, "ws-events.jsonl");
	const decisionsLogPath = join(outDir, "paper-preview-decisions.jsonl");
	const fillsLogPath = join(outDir, "paper-preview-fills.jsonl");
	const summaryPath = join(outDir, "summary.json");

	const series = await client.listEarningsMentionSeries();
	console.log(
		`[shadow-recorder] auth=${creds ? "rsa" : "public"} restOnly=${restOnly} peerWeight=${peerWeight} minNoBid=${minNoBidPrice} Discovered ${series.length} mention series.`,
	);

	// Load upcoming open events and optionally historical settled rows for PIT peer rates.
	const settledHistory: SettledMentionObservation[] = [];
	const openEvents: Array<{
		eventTicker: string;
		symbol: string;
		eventTitle: string;
		feeType: string | null;
		feeMultiplier: number | null;
		callStartMs: number;
		edgarReleaseMs: number | null;
		clockSource: string;
		markets: KalshiMarketRow[];
	}> = [];
	let zombiesExcluded = 0;
	let scalarsExcluded = 0;
	let farFutureExcluded = 0;

	const batchSize = creds ? 16 : 4;
	for (let i = 0; i < series.length; i += batchSize) {
		const chunk = series.slice(i, i + batchSize);
		await Promise.all(
			chunk.map(async (s) => {
				const evs = await client.listOpenEventsForSeries(s.ticker);
				for (const ev of evs) {
					const rawMkts = ev.markets ?? [];
					const binaryMkts = rawMkts.filter((m) => {
						if (isBinaryMentionMarket(m)) return true;
						scalarsExcluded += 1;
						return false;
					});
					const clock = resolveVerifiedCallClock({
						eventTicker: ev.event_ticker,
						mode: "open",
						markets: binaryMkts,
						nowMs: runStartedAtMs,
					});
					if (clock.isZombie) {
						zombiesExcluded += 1;
						continue;
					}
					if (clock.callStartMs === null) continue;
					const daysOut = (clock.callStartMs - runStartedAtMs) / 86_400_000;
					if (daysOut > maxDaysAhead) {
						farFutureExcluded += 1;
						continue;
					}
					openEvents.push({
						eventTicker: ev.event_ticker,
						symbol: clock.symbol,
						eventTitle: ev.title ?? "",
						feeType: s.fee_type ?? null,
						feeMultiplier: s.fee_multiplier ?? null,
						callStartMs: clock.callStartMs,
						edgarReleaseMs: clock.edgarReleaseMs,
						clockSource: clock.clockSource,
						markets: binaryMkts,
					});
				}
				if (!skipPitHistory) {
					const hist = await client.getJson<{ markets?: KalshiMarketRow[] }>(
						`/historical/markets?series_ticker=${encodeURIComponent(s.ticker)}&limit=1000`,
						{
							namespace: "historical-markets",
							ttlMs: 30 * 86_400_000,
							allow404Null: true,
						},
					);
					for (const hm of hist?.markets ?? []) {
						if (!isBinaryMentionMarket(hm)) continue;
						if (hm.result !== "yes" && hm.result !== "no") continue;
						const callStartMs =
							parseIsoMs(hm.close_time) ?? parseIsoMs(hm.occurrence_datetime);
						const settledMs = parseIsoMs(hm.settlement_ts) ?? callStartMs;
						if (callStartMs === null || settledMs === null) continue;
						const sym =
							hm.event_ticker.replace(/^KXEARNINGSMENTION/, "").split("-")[0] ??
							"";
						settledHistory.push({
							eventTicker: hm.event_ticker,
							symbol: sym,
							normalizedWord: normalizeMentionWord(extractWord(hm)),
							callStartMs: callStartMs - 4 * 3_600_000,
							settledAtMs: settledMs,
							resultYes: hm.result === "yes",
						});
					}
				}
			}),
		);
	}

	const settledIndex = createSettledMentionIndex(settledHistory);
	openEvents.sort((a, b) => a.callStartMs - b.callStartMs);
	const upcomingMarkets = openEvents.flatMap((ev) =>
		ev.markets.map((m) => ({ ev, m })),
	);
	console.log(
		`[shadow-recorder] Upcoming calls=${openEvents.length} (${upcomingMarkets.length} binary mkts), zombiesExcluded=${zombiesExcluded}, scalarsExcluded=${scalarsExcluded}, farFutureExcluded=${farFutureExcluded}, pitHistoryRows=${settledHistory.length}`,
	);

	// Check live SEC EDGAR 8-K status for upcoming issuers.
	const edgarBySymbol = new Map<string, EdgarFilingStamp[]>();
	if (!skipEdgar) {
		try {
			const cikMap = await client.loadSecTickerToCikMap();
			const syms = [...new Set(openEvents.map((e) => e.symbol))];
			for (const sym of syms) {
				const cik = cikMap.get(sym);
				if (!cik) continue;
				const filings = await client.getEdgarEarningsFilings(cik, 3_600_000);
				edgarBySymbol.set(sym, filings);
			}
		} catch (err) {
			console.warn(
				`[shadow-recorder] EDGAR check skipped: ${err instanceof Error ? err.message : "unknown"}`,
			);
		}
	}

	// Capture live REST L2 orderbooks across upcoming calls and build selector candidates.
	const selectorCandidates: MentionSelectorCandidate[] = [];
	const metaByTicker = new Map<
		string,
		{
			ev: (typeof openEvents)[number];
			m: KalshiMarketRow;
			word: string;
			topicFactor: ReturnType<typeof classifyTopicFactor>;
			topicCapBucket: string;
			peerEstimate: ReturnType<typeof buildPeerMentionBaseRateIndexed>;
		}
	>();
	const liveBooksByTicker = new Map<string, LiveKalshiOrderbook>();
	const restBookState = new Map<
		string,
		{
			bestNoBid: number | null;
			bestNoAsk: number | null;
			bestYesBidSize: number;
			bestNoBidSize: number;
			visibleNoBidDepthShares: number;
			observedAtMs: number;
		}
	>();

	const pollLimit = Math.min(upcomingMarkets.length, maxRestBooks);
	const targetsForRest = upcomingMarkets.slice(0, pollLimit);
	const restBatch = 10;
	for (let i = 0; i < targetsForRest.length; i += restBatch) {
		const chunk = targetsForRest.slice(i, i + restBatch);
		await Promise.all(
			chunk.map(async ({ ev, m }) => {
				const ob = await client.getOrderbook(m.ticker).catch(() => null);
				const obsMs = Date.now();
				const sum = summarizeRestBook(ob);
				restBookState.set(m.ticker, { ...sum, observedAtMs: obsMs });
				const word = extractWord(m);
				const topicFactor = classifyTopicFactor(word);
				const topicCapBucket = resolveTopicCapBucket({
					topicFactor,
					word,
					eventTicker: ev.eventTicker,
					ticker: m.ticker,
					mode: "isolated_other_by_word",
				});
				const peerEstimate = buildPeerMentionBaseRateIndexed({
					index: settledIndex,
					word,
					companySymbol: ev.symbol,
					excludeEventTicker: ev.eventTicker,
					nowMs: obsMs,
					windowDays: 90,
				});
				metaByTicker.set(m.ticker, {
					ev,
					m,
					word,
					topicFactor,
					topicCapBucket,
					peerEstimate,
				});
				const yesMid =
					sum.bestNoBid !== null && sum.bestNoAsk !== null
						? 1 - (sum.bestNoBid + sum.bestNoAsk) / 2
						: 0.5;
				const refNoPrice =
					sum.bestNoBid !== null && sum.bestNoAsk !== null
						? (sum.bestNoBid + sum.bestNoAsk) / 2
						: 0.5;
				const spreadCents =
					sum.bestNoBid !== null && sum.bestNoAsk !== null
						? (sum.bestNoAsk - sum.bestNoBid) * 100
						: 0;
				const fv = computeMentionFairValue({
					yesMid,
					refNoPrice,
					peerEstimate,
					peerWeight,
					structuralYesBiasLogit: 0,
					bestYesBidSize: sum.bestYesBidSize,
					bestNoBidSize: sum.bestNoBidSize,
					spreadCents,
					recentYesTakerShares: 0,
					recentYesMidJumpCents: 0,
				});
				const rankEdgeCents = fv.noEdgeCents;

				appendJsonl(booksLogPath, {
					receiptTimeMs: obsMs,
					eventTicker: ev.eventTicker,
					ticker: m.ticker,
					word,
					topicFactor,
					topicCapBucket,
					callStartMs: ev.callStartMs,
					clockSource: ev.clockSource,
					bestNoBid: sum.bestNoBid,
					bestNoAsk: sum.bestNoAsk,
					bestYesBidSize: sum.bestYesBidSize,
					bestNoBidSize: sum.bestNoBidSize,
					visibleNoBidDepthShares: sum.visibleNoBidDepthShares,
					peerCount90d: peerEstimate.peerSampleCount,
					shrunkPeerRateYes: Number(peerEstimate.shrunkPeerRateYes.toFixed(4)),
					pHatNo: Number(fv.pHatNo.toFixed(4)),
					volumeFp: m.volume_fp ?? "0",
				});

				selectorCandidates.push({
					ticker: m.ticker,
					eventTicker: ev.eventTicker,
					symbol: ev.symbol,
					word,
					topicFactor,
					marketType: m.market_type ?? null,
					eventTitle: ev.eventTitle,
					rulesPrimary: m.rules_primary ?? "",
					feeType: ev.feeType,
					feeMultiplier: ev.feeMultiplier,
					callStartMs: ev.callStartMs,
					clockSource:
						ev.clockSource as MentionSelectorCandidate["clockSource"],
					isZombie: false,
					bestNoBid: sum.bestNoBid,
					bestNoAsk: sum.bestNoAsk,
					visibleNoBidDepthShares: sum.visibleNoBidDepthShares,
					rankEdgeCents,
				});
			}),
		);
	}

	const selected = selectEligibleMentionMarkets({
		candidates: selectorCandidates,
		config: {
			minHoursToCall: 1,
			maxHoursToCall: maxDaysAhead * 24,
			maxSpreadCents: 20,
			minVisibleDepthShares: 25,
			maxMarkets: wsMaxTickers,
			requireQuadraticUnitFee: true,
			allowUnverifiedClock: false,
		},
		nowMs: Date.now(),
		universeComplete: targetsForRest.length === upcomingMarkets.length,
	});

	console.log(
		`[shadow-recorder] Selector eligible=${selected.eligible.length} rejected=${JSON.stringify(selected.rejectedByReason)}`,
	);

	// Evaluate exact pure planner across eligible markets with isolated "other" topic caps
	// and measure counterfactual legacy shared-"other" guard halts on the same stream.
	// Unauthenticated --rest-only EU sweeps fetch ~180 books sequentially over ~90s;
	// keep strict 60s staleness guard for live authenticated WS v2 runs.
	const effectiveMaxBookAgeMs = restOnly || !creds ? 300_000 : 60_000;

	const plannerConfig: PassiveNoMentionConfig = {
		wordCapUsd: clipUsd,
		minNoEdgeCents: 0,
		maxSpreadCents: 20,
		minBookDepthShares: 25,
		maxBookAgeMs: effectiveMaxBookAgeMs,
		maxShieldAgeMs: 60_000,
		preCallCancelHours: 1,
		entryWindowMaxHours: maxDaysAhead * 24,
		exitMode: "hold_to_settlement",
		flattenBeforeCallHours: 12,
		quoteMode: "join_best_no_bid",
		fairMarginCents: 0,
		peerWeight,
		structuralYesBiasLogit: 0,
		toxicYesFlowShares: 2_500,
		toxicMidJumpCents: 20,
		tickSize: 0.01,
		minNoBidPrice,
		...(maxNoBidPrice !== undefined ? { maxNoBidPrice } : {}),
	};
	const guardLimits: EarningsGuardLimits = {
		perWordCapUsd: clipUsd,
		perCallCapUsd: clipUsd * 6,
		perTopicFactorCapUsd: clipUsd * 10,
		maxPortfolioExposureUsd: clipUsd * 80,
		maxDrawdownUsd: clipUsd * 20,
		maxFeedStaleMs: effectiveMaxBookAgeMs,
		eProcess: {
			alpha: 0.05,
			rMin: 0.02,
			minSettledCalls: 25,
			betFraction: 0.25,
		},
	};

	const virtualOrdersByTicker = new Map<string, VirtualOrder[]>();
	const callExposure = new Map<string, number>();
	const topicExposure = new Map<string, number>();
	const legacyCallExposure = new Map<string, number>();
	const legacyTopicExposure = new Map<string, number>();
	let portfolioExposure = 0;
	let legacyPortfolioExposure = 0;
	let decisionsReady = 0;
	let decisionsSkipped = 0;
	let decisionsBlocked = 0;
	const decisionsByReason: Record<string, number> = {};
	const guardHaltsByReason: Record<string, number> = {};
	const legacyGuardHaltsByReason: Record<string, number> = {};
	const legacyDecisionsByReason: Record<string, number> = {};
	const topicBucketCounts: Record<string, number> = {};
	let actualGuardHalted = 0;
	let legacySharedOtherGuardHalts = 0;
	let legacySharedOtherOrdersPlaced = 0;
	let legacySharedOtherTopicDustBlocked = 0;
	let virtualOrdersPlaced = 0;
	let virtualFills = 0;

	for (const sel of selected.eligible) {
		const meta = metaByTicker.get(sel.candidate.ticker);
		const bk = restBookState.get(sel.candidate.ticker);
		if (!meta || !bk) continue;
		const nowMs = Date.now();
		incCount(topicBucketCounts, meta.topicCapBucket);
		const edgarFilings = edgarBySymbol.get(meta.ev.symbol) ?? [];
		const recent8k = edgarFilings.some(
			(f) =>
				f.items.some((i) => i.startsWith("2.02")) &&
				f.acceptanceMs >= meta.ev.callStartMs - 3 * 86_400_000 &&
				f.acceptanceMs <= nowMs,
		);
		const feedAgeMs = Math.max(0, nowMs - bk.observedAtMs);
		const bookObj =
			bk.bestNoBid !== null && bk.bestNoAsk !== null
				? {
						bestNoBid: bk.bestNoBid,
						bestNoAsk: bk.bestNoAsk,
						bestYesBidSize: bk.bestYesBidSize,
						bestNoBidSize: bk.bestNoBidSize,
						visibleNoBidDepthShares: bk.visibleNoBidDepthShares,
					}
				: null;

		const guard = evaluateEarningsAssignmentGuard(
			{
				eventTicker: meta.ev.eventTicker,
				topicFactor: meta.topicFactor,
				topicCapBucket: meta.topicCapBucket,
				currentWordExposureUsd: 0,
				currentCallExposureUsd: callExposure.get(meta.ev.eventTicker) ?? 0,
				currentTopicExposureUsd: topicExposure.get(meta.topicCapBucket) ?? 0,
				currentPortfolioExposureUsd: portfolioExposure,
				realizedDrawdownUsd: 0,
				feedAgeMs,
				settledCallReturns: [],
			},
			guardLimits,
		);
		if (guard.status === "halt") {
			actualGuardHalted += 1;
			incCount(guardHaltsByReason, guard.haltReason);
		}

		const evalOut = evaluateEarningsAlgorithm({
			definition: PASSIVE_NO_MENTION_DEFINITION,
			config: plannerConfig,
			implementationRevision: gitSha,
			assignmentId: "spike-5037-v2-shadow-preview",
			correlationId: `${meta.m.ticker}:${nowMs}`,
			input: {
				ticker: meta.m.ticker,
				eventTicker: meta.ev.eventTicker,
				symbol: meta.ev.symbol,
				word: meta.word,
				callStartMs: meta.ev.callStartMs,
				guardStatus: guard.status,
				guardEffectiveWordCapUsd: guard.effectiveWordCapUsd,
				edgarFilingTriggered: recent8k,
				heldNoShares: 0,
				ownOrders: [],
				peerEstimate: meta.peerEstimate,
				recentYesTakerShares: 0,
				recentYesMidJumpCents: 0,
				nowMs,
				book: bookObj,
				bookObservedAtMs: bk.observedAtMs,
				shieldObservedAtMs: nowMs,
			},
		});

		// Counterfactual legacy shared-"other" check for apples-to-apples reduction read.
		const legacyGuard = evaluateEarningsAssignmentGuard(
			{
				eventTicker: meta.ev.eventTicker,
				topicFactor: meta.topicFactor,
				topicCapBucket: meta.topicFactor,
				currentWordExposureUsd: 0,
				currentCallExposureUsd:
					legacyCallExposure.get(meta.ev.eventTicker) ?? 0,
				currentTopicExposureUsd: legacyTopicExposure.get(meta.topicFactor) ?? 0,
				currentPortfolioExposureUsd: legacyPortfolioExposure,
				realizedDrawdownUsd: 0,
				feedAgeMs,
				settledCallReturns: [],
			},
			guardLimits,
		);
		if (legacyGuard.status === "halt") {
			legacySharedOtherGuardHalts += 1;
			incCount(legacyGuardHaltsByReason, legacyGuard.haltReason);
			incCount(legacyDecisionsByReason, "guard_halted");
		} else {
			const legacyEval = evaluateEarningsAlgorithm({
				definition: PASSIVE_NO_MENTION_DEFINITION,
				config: plannerConfig,
				implementationRevision: gitSha,
				assignmentId: "spike-5037-shadow-legacy-counterfactual",
				correlationId: `${meta.m.ticker}:${nowMs}:legacy`,
				input: {
					ticker: meta.m.ticker,
					eventTicker: meta.ev.eventTicker,
					symbol: meta.ev.symbol,
					word: meta.word,
					callStartMs: meta.ev.callStartMs,
					guardStatus: legacyGuard.status,
					guardEffectiveWordCapUsd: legacyGuard.effectiveWordCapUsd,
					edgarFilingTriggered: recent8k,
					heldNoShares: 0,
					ownOrders: [],
					peerEstimate: meta.peerEstimate,
					recentYesTakerShares: 0,
					recentYesMidJumpCents: 0,
					nowMs,
					book: bookObj,
					bookObservedAtMs: bk.observedAtMs,
					shieldObservedAtMs: nowMs,
				},
			});
			incCount(legacyDecisionsByReason, legacyEval.decision.reason);
			if (
				legacyEval.decision.orders.length === 0 &&
				legacyGuard.remainingTopicUsd < 1.0 &&
				evalOut.decision.status === "ready"
			) {
				legacySharedOtherTopicDustBlocked += 1;
			}
			for (const ord of legacyEval.decision.orders) {
				legacySharedOtherOrdersPlaced += 1;
				legacyCallExposure.set(
					ord.event_ticker,
					(legacyCallExposure.get(ord.event_ticker) ?? 0) + ord.size_usd,
				);
				legacyTopicExposure.set(
					meta.topicFactor,
					(legacyTopicExposure.get(meta.topicFactor) ?? 0) + ord.size_usd,
				);
				legacyPortfolioExposure += ord.size_usd;
			}
		}

		if (evalOut.decision.status === "ready") decisionsReady += 1;
		else if (evalOut.decision.status === "blocked") decisionsBlocked += 1;
		else decisionsSkipped += 1;
		incCount(decisionsByReason, evalOut.decision.reason);

		appendJsonl(decisionsLogPath, {
			receiptTimeMs: nowMs,
			ticker: meta.m.ticker,
			eventTicker: meta.ev.eventTicker,
			word: meta.word,
			topicFactor: meta.topicFactor,
			topicCapBucket: meta.topicCapBucket,
			status: evalOut.decision.status,
			reason: evalOut.decision.reason,
			guardStatus: guard.status,
			guardHaltReason: guard.haltReason,
			orders: evalOut.decision.orders,
			diagnostics: evalOut.decision.diagnostics,
			lineage: evalOut.lineage,
		});

		for (const ord of evalOut.decision.orders) {
			virtualOrdersPlaced += 1;
			const vord: VirtualOrder = {
				orderId: `shadow-${virtualOrdersPlaced}`,
				ticker: ord.ticker,
				eventTicker: ord.event_ticker,
				limitPriceNo: ord.limit_price,
				remainingShares: ord.shares,
				placedAtMs: nowMs,
				configHash: evalOut.lineage.config_hash,
				algorithmVersionId: evalOut.lineage.algorithm_version_id,
				inputSnapshotId: evalOut.lineage.input_snapshot_id,
			};
			const arr = virtualOrdersByTicker.get(ord.ticker) ?? [];
			arr.push(vord);
			virtualOrdersByTicker.set(ord.ticker, arr);
			callExposure.set(
				ord.event_ticker,
				(callExposure.get(ord.event_ticker) ?? 0) + ord.size_usd,
			);
			topicExposure.set(
				meta.topicCapBucket,
				(topicExposure.get(meta.topicCapBucket) ?? 0) + ord.size_usd,
			);
			portfolioExposure += ord.size_usd;
		}
	}

	const wsTickers = [
		...new Set([
			...selected.eligible.map((s) => s.candidate.ticker),
			...upcomingMarkets.map((x) => x.m.ticker),
		]),
	].slice(0, wsMaxTickers);

	let wsSnapshots = 0;
	let wsDeltas = 0;
	let wsTrades = 0;
	let wsErrors = 0;
	let wsMode: "authenticated_ws_v2" | "rest_only" | "skipped_no_credentials" =
		"rest_only";

	if (restOnly) {
		wsMode = "rest_only";
		console.log("[shadow-recorder] --rest-only set; skipping WS v2 stream.");
	} else if (!creds) {
		wsMode = "skipped_no_credentials";
		console.log(
			"[shadow-recorder] No Kalshi RSA credentials present; skipping WS v2 stream cleanly.",
		);
	} else {
		wsMode = "authenticated_ws_v2";
		const ws = openReadOnlyKalshiWs({
			creds,
			marketTickers: wsTickers,
			onError: () => {
				wsErrors += 1;
			},
			onMessage: (frame) => {
				if (frame.type === "orderbook_snapshot") {
					wsSnapshots += 1;
					const ticker = String(frame.msg.market_ticker ?? "");
					if (ticker) {
						const book = new LiveKalshiOrderbook();
						book.applySnapshot(frame.msg);
						liveBooksByTicker.set(ticker, book);
						const top = book.topOfBook();
						appendJsonl(wsLogPath, {
							type: "orderbook_snapshot",
							receiptTimeMs: frame.receiptTimeMs,
							ticker,
							sid: frame.sid,
							seq: frame.seq,
							yesBestBid: top?.bestBid ?? null,
							yesBestAsk: top?.bestAsk ?? null,
							spreadCents: top?.spreadCents ?? null,
						});
					}
				} else if (frame.type === "orderbook_delta") {
					wsDeltas += 1;
					const ticker = String(frame.msg.market_ticker ?? "");
					const book = liveBooksByTicker.get(ticker);
					if (book) book.applyDelta(frame.msg);
					appendJsonl(wsLogPath, {
						type: "orderbook_delta",
						receiptTimeMs: frame.receiptTimeMs,
						ticker,
						sid: frame.sid,
						seq: frame.seq,
						side: frame.msg.side ?? null,
						priceDollars: frame.msg.price_dollars ?? null,
						deltaFp: frame.msg.delta_fp ?? null,
					});
				} else if (frame.type === "trade") {
					wsTrades += 1;
					const ticker = String(frame.msg.market_ticker ?? "");
					const noPrice = toNum(frame.msg.no_price_dollars);
					const yesPrice = toNum(frame.msg.yes_price_dollars);
					const count = toNum(frame.msg.count_fp ?? frame.msg.count);
					appendJsonl(wsLogPath, {
						type: "trade",
						receiptTimeMs: frame.receiptTimeMs,
						ticker,
						sid: frame.sid,
						seq: frame.seq,
						yesPrice,
						noPrice,
						count,
						takerSide: frame.msg.taker_side ?? null,
					});
					if (ticker && noPrice !== null && count !== null && count > 0) {
						const orders = virtualOrdersByTicker.get(ticker) ?? [];
						for (const o of orders) {
							if (o.remainingShares <= 0) continue;
							if (noPrice < o.limitPriceNo - 1e-9) {
								const qty = Math.min(o.remainingShares, count);
								o.remainingShares -= qty;
								virtualFills += 1;
								appendJsonl(fillsLogPath, {
									receiptTimeMs: frame.receiptTimeMs,
									orderId: o.orderId,
									ticker,
									eventTicker: o.eventTicker,
									fillType: "live_trade_through",
									fillPriceNo: o.limitPriceNo,
									printNoPrice: noPrice,
									shares: qty,
									configHash: o.configHash,
									algorithmVersionId: o.algorithmVersionId,
									inputSnapshotId: o.inputSnapshotId,
								});
							}
						}
					}
				}
			},
		});

		console.log(
			`[shadow-recorder] Streaming Kalshi WS v2 (${wsTickers.length} tickers) for ${durationSec}s...`,
		);
		await new Promise((r) => setTimeout(r, durationSec * 1_000));
		ws.close();
	}

	const nextUpcomingCalls = openEvents.slice(0, 10).map((e) => ({
		eventTicker: e.eventTicker,
		symbol: e.symbol,
		callStartIso: new Date(e.callStartMs).toISOString(),
		daysOut: Number(((e.callStartMs - runStartedAtMs) / 86_400_000).toFixed(2)),
		binaryMarkets: e.markets.length,
		clockSource: e.clockSource,
	}));

	const summary = {
		generatedAt: new Date().toISOString(),
		gitSha,
		workItem: "spike.5037",
		durationSec: wsMode === "authenticated_ws_v2" ? durationSec : 0,
		maxDaysAhead,
		peerWeight,
		minNoBidPrice,
		maxNoBidPrice: maxNoBidPrice ?? 1,
		effectiveMaxBookAgeMs,
		topicCapMode: "isolated_other_by_word",
		seriesCount: series.length,
		upcomingCalls: openEvents.length,
		upcomingBinaryMarkets: upcomingMarkets.length,
		nextUpcomingCalls,
		zombiesExcluded,
		scalarsExcluded,
		farFutureExcluded,
		edgarIssuersChecked: edgarBySymbol.size,
		pitHistoryRows: settledHistory.length,
		restBooksCaptured: targetsForRest.length,
		selectorEligible: selected.eligible.length,
		selectorRejectedByReason: selected.rejectedByReason,
		decisionsReady,
		decisionsSkipped,
		decisionsBlocked,
		decisionsByReason,
		actualGuardHalted,
		guardHaltsByReason,
		legacySharedOtherGuardHalts,
		legacyGuardHaltsByReason,
		legacySharedOtherOrdersPlaced,
		legacySharedOtherExposureUsd: Number(legacyPortfolioExposure.toFixed(2)),
		legacySharedOtherTopicDustBlocked,
		legacySharedOtherEffectiveBlocked:
			legacySharedOtherGuardHalts + legacySharedOtherTopicDustBlocked,
		legacyDecisionsByReason,
		topicBucketCountUnique: Object.keys(topicBucketCounts).length,
		virtualOrdersPlaced,
		virtualPortfolioExposureUsd: Number(portfolioExposure.toFixed(2)),
		virtualFills,
		wsMode,
		wsSubscribedTickers:
			wsMode === "authenticated_ws_v2" ? wsTickers.length : 0,
		wsSnapshots,
		wsDeltas,
		wsTrades,
		wsErrors,
		outputs: {
			booksLogPath,
			wsLogPath,
			decisionsLogPath,
			fillsLogPath,
		},
	};
	writeFileSync(summaryPath, JSON.stringify(summary, null, 2), "utf8");
	console.log(`[shadow-recorder] Summary: ${JSON.stringify(summary)}`);

	const resultFile = process.env.POLY_RESEARCH_RESULT_FILE?.trim();
	if (resultFile) {
		mkdirSync(dirname(resultFile), { recursive: true });
		writeFileSync(resultFile, JSON.stringify(summary), "utf8");
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
