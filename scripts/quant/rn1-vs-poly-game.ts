#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Read-only daily RN1-vs-Poly overlapping-game L2 micro-reconstruction CLI (task.1791071258).
 *
 * - Pulls Poly `maker-ledger-snapshot` + cursor-paged `maker-order-lifecycle` via documented
 *   node APIs (zero DB bypasses, zero writes).
 * - Pulls RN1 Data API `/v2/activity` throttled (<= 60 req/min, strictly NEVER `/v2/trades`).
 * - Matches Gamma `/markets?closed=true` sequentially (never parallel, avoids 429).
 * - Aligns overlapping closed games onto `t - gameStartTime` (+ optional local
 *   `capture-game.mjs` / `planner-replay-tape` JSONL L2 captures via `--tape-dir`; note raw R2
 *   `ParquetDataCatalog` directories are not parsed directly here).
 * - Classifies fills and jump silences into `rn1-research-specialist` `M_RN1` buckets while
 *   keeping missing-L2, tape-gap, and end-of-window-censored events explicit (never mislabeled
 *   as `unexplained_passive` or `unexplained_absence`).
 * - Emits Markdown or JSON with side-by-side timeline and pairing / `med_pc` / ROI deltas.
 *
 * Never logs API keys or `POLY_TAPE_S3_*` secret values.
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script
// biome-ignore-all lint/style/noProcessEnv: CLI entrypoint

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeConditionKey } from "../../app/src/features/algorithms/market-maker/quant-health";
import { RN1_WALLET_ADDRESS } from "../../app/src/features/algorithms/market-maker/v0-v1-comparison";
import {
	asArray,
	asNonEmptyString,
	asRecord,
	buildGammaMarketsUrl,
	fetchJsonWithTimeout,
	getEnvOrFallback,
	loadDotEnvCogniFallback,
	parseDurationMs,
	parseTsMs,
} from "./maker-quant-health-read";
import { parseCaptureLine, type ReplayEvent } from "./planner-replay-lib";

export const MAKER_ALGORITHM_ID = "poly.market-maker.two-sided";
export const PROD_BILLING_ACCOUNT_ID = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
export const DATA_API_BASE = "https://data-api.polymarket.com";
export const MAX_RN1_RPM = 60;
export const DEFAULT_RN1_RPM = 60;
export const DEFAULT_GAMMA_DELAY_MS = 250;
export const GAMMA_BATCH_SIZE = 50;
export const ACTIVITY_PAGE_LIMIT = 500;
export const ACTIVITY_MAX_PAGES = 40;
export const LIFECYCLE_PAGE_LIMIT = 200;
export const LIFECYCLE_MAX_PAGES = 50;
export const MAX_LIFECYCLE_WINDOW_MS = 7 * 86_400_000;
export const DEFAULT_JUMP_CENTS = 3;
export const DEFAULT_ABSENCE_WINDOW_MS = 30_000;
const PASSIVE_TICK_TOL = 0.005;

export const R2_TAPE_ENV_VARS = [
	"POLY_TAPE_S3_ENDPOINT",
	"POLY_TAPE_S3_BUCKET",
	"POLY_TAPE_S3_READ_KEY_ID",
	"POLY_TAPE_S3_READ_SECRET",
] as const;

export type DeployEnv = "production" | "candidate-a" | "preview";
export type OutputFormat = "markdown" | "json";
export type LedgerMode = "live" | "paper";

export type Mrn1Bucket =
	| "predicted_passive"
	| "predicted_taker"
	| "unexplained_passive"
	| "unexplained_taker"
	| "unexplained_absence";

export interface CliOptions {
	readonly env: DeployEnv;
	readonly nodeUrl: string;
	readonly billingAccountId: string;
	readonly mode: LedgerMode;
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly bootId: string | null;
	readonly rn1Wallet: string;
	readonly tapeDir: string | null;
	readonly outPath: string | null;
	readonly format: OutputFormat;
	readonly jumpCents: number;
	readonly absenceWindowMs: number;
	readonly rn1Rpm: number;
	readonly gammaDelayMs: number;
}

export interface PolyLedgerLeg {
	readonly conditionId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL" | string;
	readonly fillsCount: number;
	readonly shares: number;
	readonly notionalUsd: number;
	readonly vwap: number;
}

export interface PolyConditionStats {
	readonly conditionId: string;
	readonly eventSlug: string | null;
	readonly marketTitle: string | null;
	readonly fillsCount: number;
	readonly openOrdersCount: number;
	readonly latestDecisionAt: string | null;
	readonly latestDecisionOutcome: string | null;
	readonly latestPlanStatus: string | null;
	readonly waitingReason: string | null;
	readonly waitingDetail: string | null;
}

export interface PolyLifecycleOrder {
	readonly orderId: string;
	readonly conditionId: string;
	readonly tokenId: string | null;
	readonly side: "BUY" | "SELL" | null;
	readonly limitPrice: number | null;
	readonly sizeShares: number | null;
	readonly ledgerFilledShares: number | null;
	readonly placement: string | null;
	readonly quoteLevel: number | null;
	readonly status: string;
	readonly observedAtMs: number;
	readonly updatedAtMs: number;
}

export interface Rn1Fill {
	readonly dedupeKey: string;
	readonly conditionId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly shares: number;
	readonly price: number;
	readonly notionalUsd: number;
	readonly timestampMs: number;
	readonly title: string | null;
	readonly slug: string | null;
	readonly transactionHash: string | null;
}

export interface GammaClosedMarket {
	readonly conditionId: string;
	readonly closed: true;
	readonly gameStartTimeMs: number | null;
	readonly startTimeSource: "gameStartTime" | "event_startTime" | "missing";
	readonly eventSlug: string | null;
	readonly title: string | null;
	readonly clobTokenIds: readonly string[];
	readonly outcomePrices: ReadonlyArray<number | null>;
	readonly payoutByToken: Readonly<Record<string, number | null>>;
}

export interface L2BookPoint {
	readonly timestampMs: number;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly spread: number | null;
	readonly lastPrint: number | null;
	readonly tapeGap: boolean;
}

export interface L2ConditionTape {
	readonly conditionId: string;
	readonly tokenIds: readonly string[];
	readonly events: readonly ReplayEvent[];
}

export interface SourceStatus {
	readonly status: "ok" | "partial" | "unavailable";
	readonly reason: string | null;
	readonly count: number;
	readonly pages?: number;
}

export interface ActorEconomics {
	readonly buyFillsCount: number;
	readonly sellLegCount: number;
	readonly sellShares: number;
	readonly matchedShares: number;
	readonly totalBuyShares: number;
	readonly totalBuyCostUsd: number;
	readonly pairingPct: number | null;
	readonly pairCost: number | null;
	readonly payoutUsd: number | null;
	readonly netPnlUsd: number | null;
	readonly roiPct: number | null;
}

export interface PriceJumpEvent {
	readonly timestampMs: number;
	readonly relSec: number | null;
	readonly tokenId: string;
	readonly fromPrice: number;
	readonly toPrice: number;
	readonly jumpCents: number;
	readonly source: "l2_trade" | "fill_print";
	readonly tapeGap: boolean;
	readonly censored: boolean;
	readonly rn1PriorActive: boolean;
	readonly rn1PostFillCount: number;
	readonly rn1UnexplainedAbsence: boolean;
	readonly polyPriorActive: boolean | null;
	readonly polyPostEventCount: number | null;
	readonly polyUnexplainedAbsence: boolean | null;
	readonly polyWaitingReason: string | null;
}

export interface TimelineEntry {
	readonly timestampMs: number;
	readonly relSec: number | null;
	readonly actor: "RN1" | "POLY" | "JUMP";
	readonly tokenId: string | null;
	readonly action: string;
	readonly side: "BUY" | "SELL" | null;
	readonly price: number | null;
	readonly shares: number | null;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly lastPrint: number | null;
	readonly fillMinusBestBidCents: number | null;
	readonly fillMinusLastPrintCents: number | null;
	readonly tapeGap: boolean;
	readonly runningPairVwap: number | null;
	readonly runningUnmatchedShares: number | null;
	readonly bucket: Mrn1Bucket | null;
	readonly detail: string | null;
}

export type BucketCounts = Record<Mrn1Bucket, number>;

export interface GameComparison {
	readonly conditionId: string;
	readonly eventSlug: string | null;
	readonly title: string | null;
	readonly gameStartTimeIso: string | null;
	readonly startTimeSource: GammaClosedMarket["startTimeSource"];
	readonly l2Present: boolean;
	readonly jumpSource: "l2_trade" | "fill_print";
	readonly polyWaitingReason: string | null;
	readonly polyWaitingDetail: string | null;
	readonly polyMetricsSource: "ledger_snapshot" | "order_lifecycle" | "none";
	readonly poly: ActorEconomics;
	readonly rn1: ActorEconomics;
	readonly deltaPairingPct: number | null;
	readonly deltaPairCost: number | null;
	readonly deltaRoiPct: number | null;
	readonly rn1Buckets: BucketCounts;
	readonly rn1NoL2Fills: number;
	readonly rn1TapeGapFills: number;
	readonly censoredJumps: number;
	readonly polyUnexplainedAbsenceCount: number | null;
	readonly jumps: readonly PriceJumpEvent[];
	readonly timeline: readonly TimelineEntry[];
}

export interface CohortEconomicsSummary {
	readonly games: number;
	readonly twoSidedGames: number;
	readonly settledGames: number;
	readonly totalMatchedShares: number;
	readonly totalBuyShares: number;
	readonly totalBuyCostUsd: number;
	readonly pairingPct: number | null;
	readonly medPc: number | null;
	readonly netPnlUsd: number | null;
	readonly roiPct: number | null;
}

export interface Rn1VsPolyReport {
	readonly generatedAt: string;
	readonly env: DeployEnv;
	readonly nodeUrl: string;
	readonly billingAccountId: string;
	readonly mode: LedgerMode;
	readonly bootId: string | null;
	readonly rn1Wallet: string;
	readonly window: {
		readonly sinceIso: string;
		readonly untilIso: string;
	};
	readonly params: {
		readonly jumpCents: number;
		readonly absenceWindowMs: number;
		readonly rn1Rpm: number;
		readonly gammaDelayMs: number;
	};
	readonly sources: {
		readonly polyLedgerSnapshot: SourceStatus;
		readonly polyOrderLifecycle: SourceStatus;
		readonly rn1Activity: SourceStatus;
		readonly gammaClosed: SourceStatus;
		readonly l2Tape: SourceStatus;
	};
	readonly coverage: {
		readonly polyConditions: number;
		readonly rn1Conditions: number;
		readonly overlapAll: number;
		readonly overlappingClosedGames: number;
		readonly polyOnlyClosed: number;
		readonly rn1OnlyClosed: number;
		readonly unclosedOverlap: number;
		readonly missingGamma: number;
	};
	readonly summary: {
		readonly poly: CohortEconomicsSummary;
		readonly rn1: CohortEconomicsSummary;
		readonly deltaPairingPct: number | null;
		readonly deltaMedPc: number | null;
		readonly deltaRoiPct: number | null;
	};
	readonly rn1Buckets: BucketCounts;
	readonly rn1NoL2Fills: number;
	readonly rn1TapeGapFills: number;
	readonly censoredJumps: number;
	readonly polyUnexplainedAbsenceTotal: number | null;
	readonly totalJumps: number;
	readonly games: readonly GameComparison[];
}

export type FetchJsonFn = <T>(
	url: string,
	options?: {
		readonly headers?: Record<string, string>;
		readonly timeoutMs?: number;
	},
) => Promise<{
	readonly ok: boolean;
	readonly status: number;
	readonly data: T | null;
	readonly error: string | null;
}>;

export type SleepFn = (ms: number) => Promise<void>;

const defaultSleep: SleepFn = (ms) =>
	new Promise((resolve) => {
		if (ms <= 0) {
			resolve();
			return;
		}
		setTimeout(resolve, ms);
	});

function roundTo(value: number, dp: number): number {
	const factor = 10 ** dp;
	return Math.round(value * factor) / factor;
}

const escapeCell = (raw: string): string =>
	raw.replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");

export function median(values: readonly number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[mid] ?? null;
	const lo = sorted[mid - 1];
	const hi = sorted[mid];
	return lo === undefined || hi === undefined ? null : (lo + hi) / 2;
}

export function emptyBuckets(): BucketCounts {
	return {
		predicted_passive: 0,
		predicted_taker: 0,
		unexplained_passive: 0,
		unexplained_taker: 0,
		unexplained_absence: 0,
	};
}

/** Guard: Data API `/v2/trades` drops maker fills; RN1 reads MUST use `/v2/activity`. */
export function assertActivityEndpointOnly(rawUrl: string): void {
	const parsed = new URL(rawUrl);
	if (parsed.pathname !== "/v2/activity") {
		throw new Error(
			`Refusing non-/v2/activity Data API endpoint: ${parsed.pathname}`,
		);
	}
}

export function defaultNodeUrlForEnv(env: DeployEnv): string {
	if (env === "production") return "https://poly.cognidao.org";
	if (env === "candidate-a") return "https://poly-test.cognidao.org";
	return "https://poly-preview.cognidao.org";
}

function parseInstantOrDuration(raw: string, nowMs: number): number {
	const trimmed = raw.trim();
	if (/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/.test(trimmed)) {
		const parsedIso = Date.parse(trimmed);
		if (Number.isFinite(parsedIso)) return parsedIso;
	}
	return nowMs - parseDurationMs(trimmed);
}

export function parseCliArgs(
	argv: readonly string[],
	fallbackEnv: Record<string, string>,
	nowMs: number = Date.now(),
): CliOptions {
	let env: DeployEnv = "production";
	let nodeUrlOverride: string | null = null;
	let accountOverride: string | null = null;
	let modeOverride: LedgerMode | null = null;
	let sinceRaw = "24h";
	let untilRaw: string | null = null;
	let bootId: string | null = null;
	let rn1Wallet = RN1_WALLET_ADDRESS;
	let tapeDir: string | null = null;
	let outPath: string | null = null;
	let format: OutputFormat = "markdown";
	let jumpCents = DEFAULT_JUMP_CENTS;
	let absenceWindowMs = DEFAULT_ABSENCE_WINDOW_MS;
	let rn1Rpm = DEFAULT_RN1_RPM;
	let gammaDelayMs = DEFAULT_GAMMA_DELAY_MS;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			console.log(
				[
					"Usage: tsx scripts/quant/rn1-vs-poly-game.ts [options]",
					"  --since <24h|ISO>                       Window start (default: 24h; max 7d for order lifecycle)",
					"  --until <ISO>                           Window end (default: now)",
					"  --boot-id <id>                          Optional metadata label only (does not filter API reads)",
					"  --env <production|candidate-a|preview>  Target environment (default: production)",
					"  --node-url <url>                        Override node URL",
					"  --account <uuid>                        Billing account UUID (default prod flagship)",
					"  --mode <live|paper>                     Ledger snapshot mode (lifecycle is live-only)",
					"  --rn1-wallet <0x...>                    Target RN1 wallet (default canonical RN1)",
					"  --tape-dir <dir>                        Optional local dir of capture-game.mjs JSONL files (not raw R2 Parquet)",
					"  --out <path>                            Write output to file instead of stdout",
					"  --format <markdown|json>                Output format (default: markdown)",
					"  --jump-cents <n>                        Jump threshold in cents (default: 3)",
					"  --absence-window-ms <ms>                Post-jump silence window (default: 30000)",
					"  --rn1-rpm <1..60>                       Data API /v2/activity rate cap (hard max: 60)",
					"  --gamma-delay-ms <ms>                   Sequential delay between Gamma batches (default: 250)",
				].join("\n"),
			);
			process.exit(0);
		}
		const next = argv[i + 1];
		if (arg === "--env" && next) {
			if (
				next !== "production" &&
				next !== "candidate-a" &&
				next !== "preview"
			) {
				throw new Error(`Invalid --env "${next}"`);
			}
			env = next;
			i += 1;
		} else if (arg === "--node-url" && next) {
			nodeUrlOverride = next;
			i += 1;
		} else if (arg === "--account" && next) {
			accountOverride = next;
			i += 1;
		} else if (arg === "--mode" && next) {
			if (next !== "live" && next !== "paper") {
				throw new Error(`Invalid --mode "${next}"`);
			}
			modeOverride = next;
			i += 1;
		} else if (arg === "--since" && next) {
			sinceRaw = next;
			i += 1;
		} else if (arg === "--until" && next) {
			untilRaw = next;
			i += 1;
		} else if (arg === "--boot-id" && next) {
			if (next === "." || next === ".." || !/^[A-Za-z0-9._-]+$/.test(next)) {
				throw new Error(`Invalid --boot-id "${next}"`);
			}
			bootId = next;
			i += 1;
		} else if (arg === "--rn1-wallet" && next) {
			if (!/^0x[a-fA-F0-9]{40}$/.test(next)) {
				throw new Error(`Invalid --rn1-wallet "${next}"`);
			}
			rn1Wallet = next.toLowerCase();
			i += 1;
		} else if (arg === "--tape-dir" && next) {
			tapeDir = next;
			i += 1;
		} else if (arg === "--out" && next) {
			outPath = next;
			i += 1;
		} else if (arg === "--format" && next) {
			if (next !== "markdown" && next !== "json") {
				throw new Error(`Invalid --format "${next}"`);
			}
			format = next;
			i += 1;
		} else if (arg === "--jump-cents" && next) {
			const val = Number(next);
			if (!Number.isFinite(val) || val <= 0) {
				throw new Error(`Invalid --jump-cents "${next}"`);
			}
			jumpCents = val;
			i += 1;
		} else if (arg === "--absence-window-ms" && next) {
			const val = Number(next);
			if (!Number.isFinite(val) || !Number.isInteger(val) || val <= 0) {
				throw new Error(`Invalid --absence-window-ms "${next}"`);
			}
			absenceWindowMs = val;
			i += 1;
		} else if (arg === "--rn1-rpm" && next) {
			const val = Number(next);
			if (!Number.isFinite(val) || val <= 0) {
				throw new Error(`Invalid --rn1-rpm "${next}"`);
			}
			rn1Rpm = Math.min(MAX_RN1_RPM, Math.max(1, Math.floor(val)));
			i += 1;
		} else if (arg === "--gamma-delay-ms" && next) {
			const val = Number(next);
			if (!Number.isFinite(val) || val < 0) {
				throw new Error(`Invalid --gamma-delay-ms "${next}"`);
			}
			gammaDelayMs = Math.floor(val);
			i += 1;
		} else {
			throw new Error(`Unknown or incomplete argument: ${arg}`);
		}
	}

	const untilMs = untilRaw ? Date.parse(untilRaw) : nowMs;
	if (!Number.isFinite(untilMs)) {
		throw new Error(`Invalid --until timestamp "${untilRaw}"`);
	}
	const sinceMs = parseInstantOrDuration(sinceRaw, untilMs);
	if (!Number.isFinite(sinceMs) || sinceMs >= untilMs) {
		throw new Error("Window must satisfy since < until");
	}

	const billingAccountId =
		accountOverride ??
		(env === "production"
			? (getEnvOrFallback(fallbackEnv, "COGNI_PROD_BILLING_ACCOUNT_ID") ??
				PROD_BILLING_ACCOUNT_ID)
			: getEnvOrFallback(
					fallbackEnv,
					env === "candidate-a"
						? "COGNI_CANDIDATE_BILLING_ACCOUNT_ID"
						: "COGNI_PREVIEW_BILLING_ACCOUNT_ID",
				)) ??
		"";
	if (!billingAccountId) {
		throw new Error(
			`--account <uuid> is required for --env ${env} (no env billing account set)`,
		);
	}

	return {
		env,
		nodeUrl: (nodeUrlOverride ?? defaultNodeUrlForEnv(env)).replace(/\/+$/, ""),
		billingAccountId,
		mode: modeOverride ?? (env === "production" ? "live" : "paper"),
		sinceMs,
		untilMs,
		bootId,
		rn1Wallet: rn1Wallet.toLowerCase(),
		tapeDir,
		outPath,
		format,
		jumpCents,
		absenceWindowMs,
		rn1Rpm,
		gammaDelayMs,
	};
}

export function parseMakerLedgerSnapshot(raw: unknown): {
	readonly legs: readonly PolyLedgerLeg[];
	readonly conditionStats: readonly PolyConditionStats[];
	readonly truncated: boolean;
} {
	const root = asRecord(raw);
	const legs: PolyLedgerLeg[] = [];
	for (const item of asArray(root?.legs)) {
		const rec = asRecord(item);
		if (!rec) continue;
		const cid = asNonEmptyString(rec.condition_id);
		const tokenId = asNonEmptyString(rec.token_id);
		const shares = Number(rec.shares);
		const notionalUsd = Number(rec.notional_usd);
		const vwap = Number(rec.vwap);
		const fillsCount = Number(rec.fills_count);
		if (
			!cid ||
			!tokenId ||
			!Number.isFinite(shares) ||
			!Number.isFinite(notionalUsd) ||
			!Number.isFinite(vwap)
		) {
			continue;
		}
		legs.push({
			conditionId: normalizeConditionKey(cid),
			tokenId,
			side: String(rec.side ?? "").toUpperCase(),
			fillsCount: Number.isFinite(fillsCount) ? fillsCount : 0,
			shares,
			notionalUsd,
			vwap,
		});
	}

	const conditionStats: PolyConditionStats[] = [];
	for (const item of asArray(root?.condition_stats)) {
		const rec = asRecord(item);
		if (!rec) continue;
		const cid = asNonEmptyString(rec.conditionId);
		if (!cid) continue;
		conditionStats.push({
			conditionId: normalizeConditionKey(cid),
			eventSlug: asNonEmptyString(rec.eventSlug),
			marketTitle: asNonEmptyString(rec.marketTitle),
			fillsCount: Number(rec.fillsCount ?? 0),
			openOrdersCount: Number(rec.openOrdersCount ?? 0),
			latestDecisionAt: asNonEmptyString(rec.latestDecisionAt),
			latestDecisionOutcome: asNonEmptyString(rec.latestDecisionOutcome),
			latestPlanStatus: asNonEmptyString(rec.latestPlanStatus),
			waitingReason: asNonEmptyString(rec.waitingReason),
			waitingDetail: asNonEmptyString(rec.waitingDetail),
		});
	}

	return {
		legs,
		conditionStats,
		truncated: root?.fills_truncated === true,
	};
}

export function parseLifecycleOrderRow(
	raw: unknown,
): PolyLifecycleOrder | null {
	const rec = asRecord(raw);
	if (!rec) return null;
	const orderId = asNonEmptyString(rec.order_id);
	const rawCid = asNonEmptyString(rec.condition_id);
	const observedAtMs = parseTsMs(rec.observed_at);
	const updatedAtMs = parseTsMs(rec.updated_at);
	if (!orderId || !rawCid || observedAtMs === null) return null;
	const rawSide = asNonEmptyString(rec.side)?.toUpperCase();
	const numOrNull = (v: unknown): number | null => {
		if (v === null || v === undefined || v === "") return null;
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	};
	return {
		orderId,
		conditionId: normalizeConditionKey(rawCid),
		tokenId: asNonEmptyString(rec.token_id),
		side: rawSide === "BUY" ? "BUY" : rawSide === "SELL" ? "SELL" : null,
		limitPrice: numOrNull(rec.limit_price),
		sizeShares: numOrNull(rec.size_shares),
		ledgerFilledShares: numOrNull(rec.ledger_filled_shares),
		placement: asNonEmptyString(rec.placement),
		quoteLevel: numOrNull(rec.quote_level),
		status: asNonEmptyString(rec.status) ?? "unknown",
		observedAtMs,
		updatedAtMs: updatedAtMs ?? observedAtMs,
	};
}

export function parseRn1ActivityRow(
	raw: unknown,
	pageOccurrence = 0,
): Rn1Fill | null {
	const rec = asRecord(raw);
	if (!rec) return null;
	if (rec.type && rec.type !== "TRADE") return null;
	const ts = parseTsMs(rec.timestamp);
	const rawCid =
		asNonEmptyString(rec.condition_id) ?? asNonEmptyString(rec.conditionId);
	const tokenId = asNonEmptyString(rec.token_id) ?? asNonEmptyString(rec.asset);
	const rawSide = asNonEmptyString(rec.side)?.toUpperCase();
	const shares = Number(rec.size ?? Number.NaN);
	const price = Number(rec.price ?? Number.NaN);
	if (
		ts === null ||
		!rawCid ||
		!tokenId ||
		(rawSide !== "BUY" && rawSide !== "SELL") ||
		!Number.isFinite(shares) ||
		shares <= 0 ||
		!Number.isFinite(price) ||
		price < 0
	) {
		return null;
	}
	const conditionId = normalizeConditionKey(rawCid);
	const txHash =
		asNonEmptyString(rec.transaction_hash) ??
		asNonEmptyString(rec.transactionHash);
	const dedupeKey = [
		txHash ?? "notx",
		conditionId,
		tokenId,
		rawSide,
		String(ts),
		String(shares),
		String(price),
		String(pageOccurrence),
	].join("|");
	return {
		dedupeKey,
		conditionId,
		tokenId,
		side: rawSide,
		shares,
		price,
		notionalUsd: shares * price,
		timestampMs: ts,
		title: asNonEmptyString(rec.title),
		slug:
			asNonEmptyString(rec.slug) ?? asNonEmptyString(rec.market_slug) ?? null,
		transactionHash: txHash,
	};
}

function parseJsonArrayRaw(raw: unknown): unknown[] {
	if (Array.isArray(raw)) return raw;
	if (typeof raw === "string") {
		try {
			const parsed: unknown = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed : [];
		} catch {
			return [];
		}
	}
	return [];
}

function parseOutcomePrice(raw: unknown): number | null {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		const n = Number(trimmed);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

export function parseGammaClosedRow(raw: unknown): GammaClosedMarket | null {
	const rec = asRecord(raw);
	if (rec?.closed !== true) return null;
	const rawCid = asNonEmptyString(rec.conditionId);
	if (!rawCid) return null;
	const conditionId = normalizeConditionKey(rawCid);
	const clobTokenIds = parseJsonArrayRaw(rec.clobTokenIds).filter(
		(x): x is string => typeof x === "string" && x.length > 0,
	);
	// Preserve indices verbatim — never `.filter()` before matching to `clobTokenIds[i]`.
	const outcomePrices = parseJsonArrayRaw(rec.outcomePrices).map(
		parseOutcomePrice,
	);
	const payoutByToken: Record<string, number | null> = {};
	for (let i = 0; i < clobTokenIds.length; i += 1) {
		const tokenId = clobTokenIds[i];
		const px = outcomePrices[i];
		if (!tokenId) continue;
		if (px === null || px === undefined) {
			payoutByToken[tokenId] = null;
		} else if (px >= 0.99) {
			payoutByToken[tokenId] = 1;
		} else if (px <= 0.01) {
			payoutByToken[tokenId] = 0;
		} else {
			payoutByToken[tokenId] = null;
		}
	}
	const events = asArray(rec.events);
	const firstEvent = asRecord(events[0]);
	const rawGameStart = parseTsMs(rec.gameStartTime);
	const rawEventStart = parseTsMs(firstEvent?.startTime);
	const gameStartTimeMs = rawGameStart ?? rawEventStart;
	const startTimeSource: GammaClosedMarket["startTimeSource"] =
		rawGameStart !== null
			? "gameStartTime"
			: rawEventStart !== null
				? "event_startTime"
				: "missing";
	return {
		conditionId,
		closed: true,
		gameStartTimeMs,
		startTimeSource,
		eventSlug: asNonEmptyString(firstEvent?.slug) ?? asNonEmptyString(rec.slug),
		title: asNonEmptyString(rec.question),
		clobTokenIds,
		outcomePrices,
		payoutByToken,
	};
}

export async function fetchMakerLedgerSnapshot(deps: {
	readonly nodeUrl: string;
	readonly billingAccountId: string;
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly mode: LedgerMode;
	readonly nodeKey: string | null;
	readonly fetchFn?: FetchJsonFn;
}): Promise<{
	readonly status: SourceStatus;
	readonly legs: readonly PolyLedgerLeg[];
	readonly conditionStats: readonly PolyConditionStats[];
}> {
	if (!deps.nodeKey) {
		return {
			status: { status: "unavailable", reason: "missing_node_key", count: 0 },
			legs: [],
			conditionStats: [],
		};
	}
	const url = new URL(
		"/api/v1/poly/account/maker-ledger-snapshot",
		deps.nodeUrl,
	);
	url.searchParams.set("billing_account_id", deps.billingAccountId);
	url.searchParams.set("since", new Date(deps.sinceMs).toISOString());
	url.searchParams.set("until", new Date(deps.untilMs).toISOString());
	url.searchParams.set("mode", deps.mode);
	const fetchFn = deps.fetchFn ?? fetchJsonWithTimeout;
	const res = await fetchFn<Record<string, unknown>>(url.toString(), {
		headers: {
			Authorization: `Bearer ${deps.nodeKey}`,
			"User-Agent": "curl/8.7.1",
		},
		timeoutMs: 20_000,
	});
	if (!res.ok || !res.data) {
		return {
			status: {
				status: "unavailable",
				reason: res.error ?? `status_${res.status}`,
				count: 0,
			},
			legs: [],
			conditionStats: [],
		};
	}
	const parsed = parseMakerLedgerSnapshot(res.data);
	return {
		status: {
			status: parsed.truncated ? "partial" : "ok",
			reason: parsed.truncated ? "fills_truncated" : null,
			count: parsed.legs.length,
			pages: 1,
		},
		legs: parsed.legs,
		conditionStats: parsed.conditionStats,
	};
}

export async function fetchMakerOrderLifecycle(deps: {
	readonly nodeUrl: string;
	readonly billingAccountId: string;
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly mode: LedgerMode;
	readonly nodeKey: string | null;
	readonly maxPages?: number;
	readonly fetchFn?: FetchJsonFn;
}): Promise<{
	readonly status: SourceStatus;
	readonly orders: readonly PolyLifecycleOrder[];
}> {
	if (deps.mode !== "live") {
		return {
			status: {
				status: "unavailable",
				reason: "live_only_capability",
				count: 0,
			},
			orders: [],
		};
	}
	if (!deps.nodeKey) {
		return {
			status: { status: "unavailable", reason: "missing_node_key", count: 0 },
			orders: [],
		};
	}
	if (deps.untilMs - deps.sinceMs > MAX_LIFECYCLE_WINDOW_MS) {
		return {
			status: { status: "unavailable", reason: "window_exceeds_7d", count: 0 },
			orders: [],
		};
	}
	const fetchFn = deps.fetchFn ?? fetchJsonWithTimeout;
	const maxPages = deps.maxPages ?? LIFECYCLE_MAX_PAGES;
	const byOrderId = new Map<string, PolyLifecycleOrder>();
	let cursor: string | null = null;
	let pages = 0;

	for (let page = 0; page < maxPages; page += 1) {
		pages += 1;
		const url = new URL(
			"/api/v1/poly/account/maker-order-lifecycle",
			deps.nodeUrl,
		);
		url.searchParams.set("billing_account_id", deps.billingAccountId);
		url.searchParams.set("algorithm_id", MAKER_ALGORITHM_ID);
		url.searchParams.set("since", new Date(deps.sinceMs).toISOString());
		url.searchParams.set("until", new Date(deps.untilMs).toISOString());
		url.searchParams.set("limit", String(LIFECYCLE_PAGE_LIMIT));
		if (cursor) url.searchParams.set("cursor", cursor);

		const res = await fetchFn<Record<string, unknown>>(url.toString(), {
			headers: {
				Authorization: `Bearer ${deps.nodeKey}`,
				"User-Agent": "curl/8.7.1",
			},
			timeoutMs: 20_000,
		});
		if (!res.ok || !res.data) {
			return {
				status: {
					status: byOrderId.size > 0 ? "partial" : "unavailable",
					reason: res.error ?? `status_${res.status}`,
					count: byOrderId.size,
					pages,
				},
				orders: [...byOrderId.values()],
			};
		}
		for (const item of asArray(res.data.orders)) {
			const parsed = parseLifecycleOrderRow(item);
			if (parsed) byOrderId.set(parsed.orderId, parsed);
		}
		const nextCursor = asNonEmptyString(res.data.next_cursor);
		if (res.data.complete === true || !nextCursor) {
			return {
				status: { status: "ok", reason: null, count: byOrderId.size, pages },
				orders: [...byOrderId.values()],
			};
		}
		cursor = nextCursor;
	}
	return {
		status: {
			status: "partial",
			reason: "max_pages_reached",
			count: byOrderId.size,
			pages,
		},
		orders: [...byOrderId.values()],
	};
}

/** Throttled RN1 `/v2/activity` fetch (<= 60 req/min, strictly NEVER `/v2/trades`). */
export async function fetchRn1Activity(deps: {
	readonly wallet: string;
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly maxRpm?: number;
	readonly maxPages?: number;
	readonly baseUrl?: string;
	readonly fetchFn?: FetchJsonFn;
	readonly sleepFn?: SleepFn;
	readonly nowFn?: () => number;
}): Promise<{
	readonly status: SourceStatus;
	readonly fills: readonly Rn1Fill[];
}> {
	const fetchFn = deps.fetchFn ?? fetchJsonWithTimeout;
	const sleepFn = deps.sleepFn ?? defaultSleep;
	const nowFn = deps.nowFn ?? Date.now;
	const rawRpm = deps.maxRpm ?? DEFAULT_RN1_RPM;
	const cappedRpm = Number.isFinite(rawRpm)
		? Math.min(MAX_RN1_RPM, Math.max(1, Math.floor(rawRpm)))
		: DEFAULT_RN1_RPM;
	const minIntervalMs = Math.ceil(60_000 / cappedRpm);
	const maxPages = deps.maxPages ?? ACTIVITY_MAX_PAGES;
	const baseUrl = deps.baseUrl ?? DATA_API_BASE;
	const startSec = Math.floor(deps.sinceMs / 1_000);
	const endSec = Math.ceil(deps.untilMs / 1_000);

	const deduped = new Map<string, Rn1Fill>();
	let cursor: string | null = null;
	let lastReqMs: number | null = null;
	let pages = 0;

	for (let page = 0; page < maxPages; page += 1) {
		if (lastReqMs !== null) {
			const elapsed = nowFn() - lastReqMs;
			if (elapsed < minIntervalMs) {
				await sleepFn(minIntervalMs - elapsed);
			}
		}
		const url = new URL("/v2/activity", baseUrl);
		url.searchParams.set("user", deps.wallet);
		url.searchParams.set("type", "TRADE");
		url.searchParams.set("start", String(startSec));
		url.searchParams.set("end", String(endSec));
		url.searchParams.set("limit", String(ACTIVITY_PAGE_LIMIT));
		if (cursor) url.searchParams.set("cursor", cursor);
		assertActivityEndpointOnly(url.toString());

		lastReqMs = nowFn();
		pages += 1;
		const res = await fetchFn<Record<string, unknown>>(url.toString(), {
			headers: { "User-Agent": "curl/8.7.1" },
			timeoutMs: 20_000,
		});
		if (!res.ok || !res.data) {
			return {
				status: {
					status: deduped.size > 0 ? "partial" : "unavailable",
					reason: res.error ?? `status_${res.status}`,
					count: deduped.size,
					pages,
				},
				fills: [...deduped.values()],
			};
		}

		// Preserve distinct identical fills within one page while deduping across cursor overlaps.
		const pageCounts = new Map<string, number>();
		let stopPaging = false;
		for (const item of asArray(res.data.data)) {
			const rec = asRecord(item);
			const ts = rec ? parseTsMs(rec.timestamp) : null;
			if (ts !== null && ts < deps.sinceMs) {
				stopPaging = true;
				continue;
			}
			if (ts !== null && ts >= deps.untilMs) continue;
			const probe = parseRn1ActivityRow(item, 0);
			if (!probe) continue;
			const baseKey = probe.dedupeKey.slice(
				0,
				probe.dedupeKey.lastIndexOf("|"),
			);
			const occ = pageCounts.get(baseKey) ?? 0;
			pageCounts.set(baseKey, occ + 1);
			const parsed =
				occ === 0 ? probe : { ...probe, dedupeKey: `${baseKey}|${occ}` };
			deduped.set(parsed.dedupeKey, parsed);
		}
		const pagination = asRecord(res.data.pagination);
		const nextCursor = asNonEmptyString(pagination?.next_cursor);
		if (stopPaging || pagination?.has_more !== true || !nextCursor) {
			return {
				status: { status: "ok", reason: null, count: deduped.size, pages },
				fills: [...deduped.values()],
			};
		}
		cursor = nextCursor;
	}

	return {
		status: {
			status: "partial",
			reason: "max_pages_reached",
			count: deduped.size,
			pages,
		},
		fills: [...deduped.values()],
	};
}

/** Sequential Gamma `/markets?closed=true` metadata matcher (never parallel -> avoids 429). */
export async function fetchGammaClosedMetadata(deps: {
	readonly conditionIds: readonly string[];
	readonly delayMs?: number;
	readonly fetchFn?: FetchJsonFn;
	readonly sleepFn?: SleepFn;
}): Promise<{
	readonly status: SourceStatus;
	readonly markets: ReadonlyMap<string, GammaClosedMarket>;
}> {
	const uniqueIds = [
		...new Set(deps.conditionIds.map((c) => normalizeConditionKey(c))),
	].filter(Boolean);
	const markets = new Map<string, GammaClosedMarket>();
	if (uniqueIds.length === 0) {
		return {
			status: { status: "ok", reason: null, count: 0, pages: 0 },
			markets,
		};
	}
	const fetchFn = deps.fetchFn ?? fetchJsonWithTimeout;
	const sleepFn = deps.sleepFn ?? defaultSleep;
	const delayMs = Math.max(0, deps.delayMs ?? DEFAULT_GAMMA_DELAY_MS);
	let pages = 0;
	let errors = 0;

	for (let i = 0; i < uniqueIds.length; i += GAMMA_BATCH_SIZE) {
		if (i > 0 && delayMs > 0) await sleepFn(delayMs);
		const batch = uniqueIds.slice(i, i + GAMMA_BATCH_SIZE);
		const url = buildGammaMarketsUrl(batch, true);
		pages += 1;
		const res = await fetchFn<unknown[]>(url, {
			headers: { "User-Agent": "curl/8.7.1" },
			timeoutMs: 15_000,
		});
		if (!res.ok || !Array.isArray(res.data)) {
			errors += 1;
			continue;
		}
		for (const row of res.data) {
			const parsed = parseGammaClosedRow(row);
			if (parsed) markets.set(parsed.conditionId, parsed);
		}
	}

	const status: SourceStatus =
		errors === 0
			? { status: "ok", reason: null, count: markets.size, pages }
			: errors === pages
				? {
						status: "unavailable",
						reason: `gamma_failed_${errors}_batches`,
						count: 0,
						pages,
					}
				: {
						status: "partial",
						reason: `gamma_failed_${errors}_of_${pages}_batches`,
						count: markets.size,
						pages,
					};
	return { status, markets };
}

/**
 * Load local `capture-game.mjs` / `planner-replay-tape` JSONL captures (NOT raw R2 Parquet).
 * Reuses `parseCaptureLine` from `./planner-replay-lib`.
 */
export function loadL2TapeDir(
	tapeDir: string | null,
	env: Record<string, string>,
): {
	readonly status: SourceStatus;
	readonly tapes: ReadonlyMap<string, L2ConditionTape>;
} {
	const tapes = new Map<string, L2ConditionTape>();
	if (!tapeDir) {
		const presentCount = R2_TAPE_ENV_VARS.filter((k) =>
			Boolean(env[k]?.trim()),
		).length;
		const reason =
			presentCount === R2_TAPE_ENV_VARS.length
				? "s3_env_present_no_local_tape_dir"
				: presentCount > 0
					? "partial_s3_env_no_local_tape_dir"
					: "no_tape_dir";
		return {
			status: { status: "unavailable", reason, count: 0 },
			tapes,
		};
	}
	const resolved = path.resolve(tapeDir);
	if (!fs.existsSync(resolved)) {
		return {
			status: { status: "unavailable", reason: "tape_dir_missing", count: 0 },
			tapes,
		};
	}
	const files = fs
		.readdirSync(resolved)
		.filter((f) => f.endsWith(".jsonl"))
		.sort();
	if (files.length === 0) {
		return {
			status: {
				status: "unavailable",
				reason: "no_jsonl_files_in_tape_dir",
				count: 0,
			},
			tapes,
		};
	}

	let badLines = 0;
	let parsedEvents = 0;
	for (const file of files) {
		const lines = fs
			.readFileSync(path.join(resolved, file), "utf8")
			.split(/\r?\n/)
			.filter((l) => l.trim().length > 0);
		const tokenToCid = new Map<string, string>();
		const eventsByCid = new Map<string, ReplayEvent[]>();
		const tokensByCid = new Map<string, string[]>();

		for (const line of lines) {
			try {
				JSON.parse(line);
			} catch {
				badLines += 1;
				continue;
			}
			const parsed = parseCaptureLine(line);
			if (parsed.header) {
				for (const m of parsed.header.markets) {
					const cid = normalizeConditionKey(m.conditionId);
					tokensByCid.set(cid, [...m.tokenIds]);
					if (!eventsByCid.has(cid)) eventsByCid.set(cid, []);
					for (const tid of m.tokenIds) tokenToCid.set(tid, cid);
				}
				continue;
			}
			for (const ev of parsed.events) {
				if (ev.kind === "gap") {
					if (!Number.isFinite(ev.t) || !Number.isFinite(ev.toMs)) continue;
					for (const list of eventsByCid.values()) list.push(ev);
					parsedEvents += 1;
				} else if (
					ev.kind === "book" ||
					ev.kind === "change" ||
					ev.kind === "trade"
				) {
					const cid = tokenToCid.get(ev.tokenId);
					if (!cid) continue;
					eventsByCid.get(cid)?.push(ev);
					parsedEvents += 1;
				}
			}
		}

		for (const [cid, evs] of eventsByCid.entries()) {
			evs.sort((a, b) => a.t - b.t);
			const existing = tapes.get(cid);
			if (existing) {
				tapes.set(cid, {
					conditionId: cid,
					tokenIds: [
						...new Set([...existing.tokenIds, ...(tokensByCid.get(cid) ?? [])]),
					],
					events: [...existing.events, ...evs].sort((a, b) => a.t - b.t),
				});
			} else {
				tapes.set(cid, {
					conditionId: cid,
					tokenIds: tokensByCid.get(cid) ?? [],
					events: evs,
				});
			}
		}
	}

	if (tapes.size === 0 || parsedEvents === 0) {
		return {
			status: {
				status: "unavailable",
				reason:
					badLines > 0
						? `no_l2_events_parsed_malformed_${badLines}`
						: "no_l2_events_parsed",
				count: 0,
			},
			tapes,
		};
	}
	return {
		status: {
			status: badLines > 0 ? "partial" : "ok",
			reason: badLines > 0 ? `malformed_lines_${badLines}` : null,
			count: tapes.size,
		},
		tapes,
	};
}

interface GapInterval {
	readonly start: number;
	readonly end: number;
}

interface TokenBookState {
	bids: Map<number, number>;
	asks: Map<number, number>;
	lastPrint: number | null;
}

function mergeGapIntervals(raw: readonly GapInterval[]): GapInterval[] {
	if (raw.length === 0) return [];
	const sorted = [...raw].sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: GapInterval[] = [];
	for (const g of sorted) {
		const prev = merged[merged.length - 1];
		if (!prev || g.start > prev.end) {
			merged.push({ start: g.start, end: Math.max(g.start, g.end) });
		} else {
			merged[merged.length - 1] = {
				start: prev.start,
				end: Math.max(prev.end, g.end),
			};
		}
	}
	return merged;
}

function isInGap(gaps: readonly GapInterval[], t: number): boolean {
	return gaps.some((g) => t >= g.start && t <= g.end);
}

function crossesGap(
	gaps: readonly GapInterval[],
	prevT: number | null,
	t: number,
): boolean {
	if (prevT === null) return false;
	return gaps.some((g) => g.start <= t && g.end >= prevT);
}

function topOfBook(state: TokenBookState | undefined): {
	bestBid: number | null;
	bestAsk: number | null;
	spread: number | null;
	lastPrint: number | null;
} {
	if (!state) {
		return { bestBid: null, bestAsk: null, spread: null, lastPrint: null };
	}
	let bestBid: number | null = null;
	for (const [px, sz] of state.bids) {
		if (sz > 0 && (bestBid === null || px > bestBid)) bestBid = px;
	}
	let bestAsk: number | null = null;
	for (const [px, sz] of state.asks) {
		if (sz > 0 && (bestAsk === null || px < bestAsk)) bestAsk = px;
	}
	const spread =
		bestBid !== null && bestAsk !== null ? roundTo(bestAsk - bestBid, 4) : null;
	return { bestBid, bestAsk, spread, lastPrint: state.lastPrint };
}

function buildL2Index(tape: L2ConditionTape | undefined): {
	readonly pointsByToken: Map<string, L2BookPoint[]>;
	readonly gapIntervals: readonly GapInterval[];
	readonly tradePrints: Array<{
		t: number;
		tokenId: string;
		price: number;
		tapeGap: boolean;
		resetBefore: boolean;
	}>;
} {
	const pointsByToken = new Map<string, L2BookPoint[]>();
	const tradePrints: Array<{
		t: number;
		tokenId: string;
		price: number;
		tapeGap: boolean;
		resetBefore: boolean;
	}> = [];
	if (!tape) return { pointsByToken, gapIntervals: [], tradePrints };

	const rawGaps: GapInterval[] = [];
	for (const ev of tape.events) {
		if (ev.kind === "gap") rawGaps.push({ start: ev.t, end: ev.toMs });
	}
	const gapIntervals = mergeGapIntervals(rawGaps);

	const books = new Map<string, TokenBookState>();
	const ensure = (tokenId: string): TokenBookState => {
		let s = books.get(tokenId);
		if (!s) {
			s = { bids: new Map(), asks: new Map(), lastPrint: null };
			books.set(tokenId, s);
		}
		return s;
	};

	let prevEventT: number | null = null;
	const pendingResetTokens = new Set<string>();
	for (const ev of tape.events) {
		if (ev.kind === "gap") continue;
		if (crossesGap(gapIntervals, prevEventT, ev.t)) {
			// Clear stale book and lastPrint state across any disconnect gap.
			for (const tid of books.keys()) pendingResetTokens.add(tid);
			books.clear();
		}
		prevEventT = ev.t;

		const st = ensure(ev.tokenId);
		const tapeGap = isInGap(gapIntervals, ev.t);
		if (ev.kind === "book") {
			st.bids = new Map(
				ev.bids.filter((l) => l.size > 0).map((l) => [l.price, l.size]),
			);
			st.asks = new Map(
				ev.asks.filter((l) => l.size > 0).map((l) => [l.price, l.size]),
			);
		} else if (ev.kind === "change") {
			const sideMap = ev.side === "BUY" ? st.bids : st.asks;
			if (ev.size <= 0) sideMap.delete(ev.price);
			else sideMap.set(ev.price, ev.size);
		} else if (ev.kind === "trade") {
			const resetBefore = pendingResetTokens.delete(ev.tokenId);
			st.lastPrint = ev.price;
			tradePrints.push({
				t: ev.t,
				tokenId: ev.tokenId,
				price: ev.price,
				tapeGap: tapeGap || resetBefore,
				resetBefore,
			});
		} else {
			continue;
		}
		const tob = topOfBook(st);
		const list = pointsByToken.get(ev.tokenId) ?? [];
		list.push({
			timestampMs: ev.t,
			bestBid: tob.bestBid,
			bestAsk: tob.bestAsk,
			spread: tob.spread,
			lastPrint: tob.lastPrint,
			tapeGap,
		});
		pointsByToken.set(ev.tokenId, list);
	}
	return { pointsByToken, gapIntervals, tradePrints };
}

function lookupL2At(
	points: readonly L2BookPoint[] | undefined,
	gapIntervals: readonly GapInterval[],
	tsMs: number,
): L2BookPoint | null {
	if (isInGap(gapIntervals, tsMs)) {
		return {
			timestampMs: tsMs,
			bestBid: null,
			bestAsk: null,
			spread: null,
			lastPrint: null,
			tapeGap: true,
		};
	}
	if (!points || points.length === 0) return null;
	let lo = 0;
	let hi = points.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const pt = points[mid];
		if (pt && pt.timestampMs <= tsMs) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	const point = ans >= 0 ? (points[ans] ?? null) : null;
	if (!point) return null;
	if (crossesGap(gapIntervals, point.timestampMs, tsMs)) {
		return {
			timestampMs: tsMs,
			bestBid: null,
			bestAsk: null,
			spread: null,
			lastPrint: null,
			tapeGap: true,
		};
	}
	return point;
}

function computeEconomicsFromLegs(
	legs: ReadonlyArray<{
		tokenId: string;
		side: string;
		shares: number;
		notionalUsd: number;
		fillsCount: number;
	}>,
	gamma: GammaClosedMarket,
): ActorEconomics {
	const buyByToken = new Map<
		string,
		{ shares: number; costUsd: number; fillsCount: number }
	>();
	let sellLegCount = 0;
	let sellShares = 0;
	let buyFillsCount = 0;
	for (const leg of legs) {
		if (leg.shares <= 0) continue;
		if (leg.side.toUpperCase() === "SELL") {
			sellLegCount += 1;
			sellShares += leg.shares;
			continue;
		}
		const prev = buyByToken.get(leg.tokenId) ?? {
			shares: 0,
			costUsd: 0,
			fillsCount: 0,
		};
		prev.shares += leg.shares;
		prev.costUsd += leg.notionalUsd;
		prev.fillsCount += leg.fillsCount;
		buyByToken.set(leg.tokenId, prev);
		buyFillsCount += leg.fillsCount;
	}
	const tokenEntries = [...buyByToken.entries()];
	const totalBuyShares = tokenEntries.reduce((s, [, v]) => s + v.shares, 0);
	const totalBuyCostUsd = tokenEntries.reduce((s, [, v]) => s + v.costUsd, 0);
	const [first, second] = tokenEntries;
	const matchedShares =
		first && second && tokenEntries.length === 2
			? Math.min(first[1].shares, second[1].shares)
			: 0;
	const pairingPct =
		totalBuyShares > 0
			? roundTo(((2 * matchedShares) / totalBuyShares) * 100, 2)
			: null;
	const pairCost =
		first && second && tokenEntries.length === 2
			? roundTo(
					first[1].costUsd / first[1].shares +
						second[1].costUsd / second[1].shares,
					4,
				)
			: null;

	let payoutUsd: number | null = null;
	if (tokenEntries.length > 0 && sellLegCount === 0) {
		let totalPayout = 0;
		let allResolved = true;
		for (const [tokenId, v] of tokenEntries) {
			const payout = gamma.payoutByToken[tokenId];
			if (payout === null || payout === undefined) {
				allResolved = false;
				break;
			}
			totalPayout += v.shares * payout;
		}
		if (allResolved) payoutUsd = totalPayout;
	}
	const netPnlUsd =
		payoutUsd !== null ? roundTo(payoutUsd - totalBuyCostUsd, 4) : null;
	const roiPct =
		netPnlUsd !== null && totalBuyCostUsd > 0
			? roundTo((netPnlUsd / totalBuyCostUsd) * 100, 2)
			: null;

	return {
		buyFillsCount,
		sellLegCount,
		sellShares: roundTo(sellShares, 4),
		matchedShares: roundTo(matchedShares, 4),
		totalBuyShares: roundTo(totalBuyShares, 4),
		totalBuyCostUsd: roundTo(totalBuyCostUsd, 4),
		pairingPct,
		pairCost,
		payoutUsd: payoutUsd !== null ? roundTo(payoutUsd, 4) : null,
		netPnlUsd,
		roiPct,
	};
}

function summarizeCohort(
	items: readonly ActorEconomics[],
): CohortEconomicsSummary {
	let twoSidedGames = 0;
	let settledGames = 0;
	let totalMatchedShares = 0;
	let totalBuyShares = 0;
	let totalBuyCostUsd = 0;
	let settledCostUsd = 0;
	let settledNetPnlUsd = 0;
	const pairCosts: number[] = [];

	for (const a of items) {
		totalMatchedShares += a.matchedShares;
		totalBuyShares += a.totalBuyShares;
		totalBuyCostUsd += a.totalBuyCostUsd;
		if (a.pairCost !== null) {
			twoSidedGames += 1;
			pairCosts.push(a.pairCost);
		}
		if (a.netPnlUsd !== null && a.totalBuyCostUsd > 0) {
			settledGames += 1;
			settledCostUsd += a.totalBuyCostUsd;
			settledNetPnlUsd += a.netPnlUsd;
		}
	}

	const medPc = median(pairCosts);
	return {
		games: items.length,
		twoSidedGames,
		settledGames,
		totalMatchedShares: roundTo(totalMatchedShares, 4),
		totalBuyShares: roundTo(totalBuyShares, 4),
		totalBuyCostUsd: roundTo(totalBuyCostUsd, 4),
		pairingPct:
			totalBuyShares > 0
				? roundTo(((2 * totalMatchedShares) / totalBuyShares) * 100, 2)
				: null,
		medPc: medPc !== null ? roundTo(medPc, 4) : null,
		netPnlUsd: settledGames > 0 ? roundTo(settledNetPnlUsd, 4) : null,
		roiPct:
			settledGames > 0 && settledCostUsd > 0
				? roundTo((settledNetPnlUsd / settledCostUsd) * 100, 2)
				: null,
	};
}

function runningState(
	acc: Map<string, { shares: number; cost: number }>,
	tokenId: string | null,
	shares: number | null,
	price: number | null,
): { pairVwap: number | null; unmatchedShares: number | null } {
	if (tokenId && shares !== null && shares > 0 && price !== null) {
		const prev = acc.get(tokenId) ?? { shares: 0, cost: 0 };
		prev.shares += shares;
		prev.cost += shares * price;
		acc.set(tokenId, prev);
	}
	const entries = [...acc.values()];
	if (entries.length === 0) return { pairVwap: null, unmatchedShares: null };
	if (entries.length === 1) {
		return {
			pairVwap: null,
			unmatchedShares: roundTo(entries[0]?.shares ?? 0, 4),
		};
	}
	const sorted = [...entries].sort((a, b) => b.shares - a.shares);
	const a = sorted[0];
	const b = sorted[1];
	if (!a || !b) return { pairVwap: null, unmatchedShares: null };
	return {
		pairVwap: roundTo(a.cost / a.shares + b.cost / b.shares, 4),
		unmatchedShares: roundTo(Math.abs(a.shares - b.shares), 4),
	};
}

/**
 * Classify an RN1 fill against L2 top-of-book, respecting BUY vs SELL polarity.
 * Returns `no_l2` or `tape_gap` when L2 cannot classify the fill honestly (never dumps
 * missing-L2 fills into `unexplained_passive`). `unexplained_taker` stays 0 until external
 * sharp/score feeds exist to separate unexpected taker fills from predicted ones.
 */
export function classifyRn1Fill(
	side: "BUY" | "SELL",
	price: number,
	l2: L2BookPoint | null,
): Mrn1Bucket | "no_l2" | "tape_gap" {
	if (!l2) return "no_l2";
	if (l2.tapeGap) return "tape_gap";
	if (l2.bestBid === null && l2.bestAsk === null) return "no_l2";
	const tol =
		l2.spread !== null && l2.spread > 0
			? Math.min(PASSIVE_TICK_TOL, Math.max(0, l2.spread / 2 - 1e-6))
			: PASSIVE_TICK_TOL;
	if (side === "BUY") {
		if (l2.bestAsk !== null && price >= l2.bestAsk - tol) {
			return "predicted_taker";
		}
		if (l2.bestBid !== null && price <= l2.bestBid + tol) {
			return "predicted_passive";
		}
		return "unexplained_passive";
	}
	if (l2.bestBid !== null && price <= l2.bestBid + tol) {
		return "predicted_taker";
	}
	if (l2.bestAsk !== null && price >= l2.bestAsk - tol) {
		return "predicted_passive";
	}
	return "unexplained_passive";
}

function detectJumps(
	prints: ReadonlyArray<{
		t: number;
		tokenId: string;
		price: number;
		tapeGap: boolean;
		resetBefore: boolean;
	}>,
	jumpCents: number,
): ReadonlyArray<{
	t: number;
	tokenId: string;
	fromPrice: number;
	toPrice: number;
	jumpCents: number;
	tapeGap: boolean;
}> {
	const threshold = jumpCents / 100;
	const lastByToken = new Map<string, number>();
	const jumps: Array<{
		t: number;
		tokenId: string;
		fromPrice: number;
		toPrice: number;
		jumpCents: number;
		tapeGap: boolean;
	}> = [];
	const sorted = [...prints].sort((a, b) => a.t - b.t);
	for (const p of sorted) {
		if (p.resetBefore) {
			// Reset anchor across a disconnect gap so pre/post prints never create a false jump.
			lastByToken.set(p.tokenId, p.price);
			continue;
		}
		const prev = lastByToken.get(p.tokenId);
		if (prev !== undefined) {
			const diff = Math.abs(p.price - prev);
			if (diff >= threshold - 1e-9) {
				jumps.push({
					t: p.t,
					tokenId: p.tokenId,
					fromPrice: roundTo(prev, 4),
					toPrice: roundTo(p.price, 4),
					jumpCents: roundTo(diff * 100, 2),
					tapeGap: p.tapeGap,
				});
			}
		}
		lastByToken.set(p.tokenId, p.price);
	}
	return jumps;
}

/** Pure reconstruction across overlapping closed games (no I/O, deterministic). */
export function reconstructRn1VsPoly(input: {
	readonly env: DeployEnv;
	readonly nodeUrl: string;
	readonly billingAccountId: string;
	readonly mode: LedgerMode;
	readonly bootId: string | null;
	readonly rn1Wallet: string;
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly generatedAtIso: string;
	readonly jumpCents: number;
	readonly absenceWindowMs: number;
	readonly rn1Rpm: number;
	readonly gammaDelayMs: number;
	readonly polyLegs: readonly PolyLedgerLeg[];
	readonly polyConditionStats: readonly PolyConditionStats[];
	readonly polyOrders: readonly PolyLifecycleOrder[];
	readonly rn1Fills: readonly Rn1Fill[];
	readonly gammaClosed: ReadonlyMap<string, GammaClosedMarket>;
	readonly l2Tapes: ReadonlyMap<string, L2ConditionTape>;
	readonly sources: Rn1VsPolyReport["sources"];
}): Rn1VsPolyReport {
	const polyLegsByCid = new Map<string, PolyLedgerLeg[]>();
	for (const leg of input.polyLegs) {
		const list = polyLegsByCid.get(leg.conditionId) ?? [];
		list.push(leg);
		polyLegsByCid.set(leg.conditionId, list);
	}
	const polyStatsByCid = new Map<string, PolyConditionStats>();
	for (const st of input.polyConditionStats) {
		polyStatsByCid.set(st.conditionId, st);
	}
	const polyOrdersByCid = new Map<string, PolyLifecycleOrder[]>();
	for (const ord of input.polyOrders) {
		const list = polyOrdersByCid.get(ord.conditionId) ?? [];
		list.push(ord);
		polyOrdersByCid.set(ord.conditionId, list);
	}
	const rn1ByCid = new Map<string, Rn1Fill[]>();
	for (const fill of input.rn1Fills) {
		const list = rn1ByCid.get(fill.conditionId) ?? [];
		list.push(fill);
		rn1ByCid.set(fill.conditionId, list);
	}

	const polyConditions = new Set<string>([
		...polyLegsByCid.keys(),
		...polyStatsByCid.keys(),
		...polyOrdersByCid.keys(),
	]);
	const rn1Conditions = new Set<string>(rn1ByCid.keys());
	const allUnion = new Set<string>([...polyConditions, ...rn1Conditions]);
	const polyLifecycleAvailable =
		input.sources.polyOrderLifecycle.status !== "unavailable";

	let overlapAll = 0;
	let polyOnlyClosed = 0;
	let rn1OnlyClosed = 0;
	let unclosedOverlap = 0;
	let missingGamma = 0;
	const overlapClosedCids: string[] = [];

	for (const cid of allUnion) {
		const inPoly = polyConditions.has(cid);
		const inRn1 = rn1Conditions.has(cid);
		const gamma = input.gammaClosed.get(cid);
		if (inPoly && inRn1) overlapAll += 1;
		if (!gamma) {
			missingGamma += 1;
			if (inPoly && inRn1) unclosedOverlap += 1;
			continue;
		}
		if (inPoly && inRn1) overlapClosedCids.push(cid);
		else if (inPoly) polyOnlyClosed += 1;
		else if (inRn1) rn1OnlyClosed += 1;
	}

	const games: GameComparison[] = [];
	const totalRn1Buckets = emptyBuckets();
	let totalRn1NoL2Fills = 0;
	let totalRn1TapeGapFills = 0;
	let totalCensoredJumps = 0;
	let polyUnexplainedAbsenceTotal = 0;
	let totalJumps = 0;

	for (const cid of overlapClosedCids) {
		const gamma = input.gammaClosed.get(cid);
		if (!gamma) continue;
		const polyLegs = polyLegsByCid.get(cid) ?? [];
		const polyStat = polyStatsByCid.get(cid) ?? null;
		const polyOrders = [...(polyOrdersByCid.get(cid) ?? [])].sort(
			(a, b) => a.observedAtMs - b.observedAtMs,
		);
		const rn1Fills = [...(rn1ByCid.get(cid) ?? [])].sort(
			(a, b) => a.timestampMs - b.timestampMs,
		);
		const tape = input.l2Tapes.get(cid);
		const l2Index = buildL2Index(tape);
		const l2Present = tape !== undefined && tape.events.length > 0;
		const jumpSource: "l2_trade" | "fill_print" =
			l2Index.tradePrints.length > 0 ? "l2_trade" : "fill_print";

		const printSeries =
			jumpSource === "l2_trade"
				? l2Index.tradePrints
				: [
						...rn1Fills.map((f) => ({
							t: f.timestampMs,
							tokenId: f.tokenId,
							price: f.price,
							tapeGap: false,
							resetBefore: false,
						})),
						...polyOrders
							.filter(
								(o) =>
									o.tokenId !== null &&
									o.limitPrice !== null &&
									(o.ledgerFilledShares ?? 0) > 0,
							)
							.map((o) => ({
								t: o.observedAtMs,
								tokenId: o.tokenId ?? "",
								price: o.limitPrice ?? 0,
								tapeGap: false,
								resetBefore: false,
							})),
					];

		const relOf = (tsMs: number): number | null =>
			gamma.gameStartTimeMs !== null
				? roundTo((tsMs - gamma.gameStartTimeMs) / 1_000, 2)
				: null;

		const rawJumps = detectJumps(printSeries, input.jumpCents);
		const rn1Buckets = emptyBuckets();
		let rn1NoL2Fills = 0;
		let rn1TapeGapFills = 0;
		let censoredJumps = 0;
		let polyUnexplainedAbsenceCount = 0;

		const jumps: PriceJumpEvent[] = rawJumps.map((j) => {
			const censored = j.t + input.absenceWindowMs > input.untilMs;
			if (censored) censoredJumps += 1;

			const rn1PriorActive = rn1Fills.some((f) => f.timestampMs < j.t);
			// Strict `>` so the fill that printed a `fill_print` jump does not self-suppress absence.
			const rn1PostFillCount = rn1Fills.filter(
				(f) =>
					f.timestampMs > j.t && f.timestampMs <= j.t + input.absenceWindowMs,
			).length;
			const rn1UnexplainedAbsence =
				!j.tapeGap && !censored && rn1PriorActive && rn1PostFillCount === 0;
			if (rn1UnexplainedAbsence) rn1Buckets.unexplained_absence += 1;

			let polyPriorActive: boolean | null = null;
			let polyPostEventCount: number | null = null;
			let polyUnexplainedAbsence: boolean | null = null;
			if (polyLifecycleAvailable) {
				polyPriorActive = polyOrders.some((o) => o.observedAtMs < j.t);
				polyPostEventCount = polyOrders.filter(
					(o) =>
						o.observedAtMs > j.t &&
						o.observedAtMs <= j.t + input.absenceWindowMs,
				).length;
				polyUnexplainedAbsence =
					!j.tapeGap &&
					!censored &&
					polyPriorActive &&
					polyPostEventCount === 0;
				if (polyUnexplainedAbsence) polyUnexplainedAbsenceCount += 1;
			}

			return {
				timestampMs: j.t,
				relSec: relOf(j.t),
				tokenId: j.tokenId,
				fromPrice: j.fromPrice,
				toPrice: j.toPrice,
				jumpCents: j.jumpCents,
				source: jumpSource,
				tapeGap: j.tapeGap,
				censored,
				rn1PriorActive,
				rn1PostFillCount,
				rn1UnexplainedAbsence,
				polyPriorActive,
				polyPostEventCount,
				polyUnexplainedAbsence,
				polyWaitingReason: polyStat?.waitingReason ?? null,
			};
		});

		const timeline: TimelineEntry[] = [];
		const rn1Acc = new Map<string, { shares: number; cost: number }>();
		const polyAcc = new Map<string, { shares: number; cost: number }>();

		type RawItem =
			| { t: number; rank: 0; kind: "jump"; data: PriceJumpEvent }
			| { t: number; rank: 1; kind: "rn1"; data: Rn1Fill }
			| { t: number; rank: 2; kind: "poly"; data: PolyLifecycleOrder };
		const merged: RawItem[] = [
			...jumps.map(
				(data): RawItem => ({
					t: data.timestampMs,
					rank: 0,
					kind: "jump",
					data,
				}),
			),
			...rn1Fills.map(
				(data): RawItem => ({
					t: data.timestampMs,
					rank: 1,
					kind: "rn1",
					data,
				}),
			),
			...polyOrders.map(
				(data): RawItem => ({
					t: data.observedAtMs,
					rank: 2,
					kind: "poly",
					data,
				}),
			),
		].sort((a, b) => a.t - b.t || a.rank - b.rank);

		for (const item of merged) {
			if (item.kind === "jump") {
				const j = item.data;
				timeline.push({
					timestampMs: j.timestampMs,
					relSec: j.relSec,
					actor: "JUMP",
					tokenId: j.tokenId,
					action: `${j.source}_jump_${j.jumpCents}c`,
					side: null,
					price: j.toPrice,
					shares: null,
					bestBid: null,
					bestAsk: null,
					lastPrint: j.toPrice,
					fillMinusBestBidCents: null,
					fillMinusLastPrintCents: null,
					tapeGap: j.tapeGap,
					runningPairVwap: null,
					runningUnmatchedShares: null,
					bucket: j.rn1UnexplainedAbsence ? "unexplained_absence" : null,
					detail: `from=${j.fromPrice} to=${j.toPrice} rn1_post=${j.rn1PostFillCount} poly_post=${j.polyPostEventCount ?? "n/a"}${j.censored ? " censored=true" : ""}${j.polyWaitingReason ? ` poly_wait=${j.polyWaitingReason}` : ""}`,
				});
			} else if (item.kind === "rn1") {
				const f = item.data;
				const l2 = lookupL2At(
					l2Index.pointsByToken.get(f.tokenId),
					l2Index.gapIntervals,
					f.timestampMs,
				);
				const cls = classifyRn1Fill(f.side, f.price, l2);
				let bucket: Mrn1Bucket | null = null;
				let detail: string | null = null;
				if (cls === "no_l2") {
					rn1NoL2Fills += 1;
					detail = "unclassified:no_l2";
				} else if (cls === "tape_gap") {
					rn1TapeGapFills += 1;
					detail = "unclassified:tape_gap";
				} else {
					bucket = cls;
					rn1Buckets[cls] += 1;
				}
				const rs =
					f.side === "BUY"
						? runningState(rn1Acc, f.tokenId, f.shares, f.price)
						: runningState(rn1Acc, null, null, null);
				timeline.push({
					timestampMs: f.timestampMs,
					relSec: relOf(f.timestampMs),
					actor: "RN1",
					tokenId: f.tokenId,
					action: "fill",
					side: f.side,
					price: roundTo(f.price, 4),
					shares: roundTo(f.shares, 4),
					bestBid: l2?.bestBid ?? null,
					bestAsk: l2?.bestAsk ?? null,
					lastPrint: l2?.lastPrint ?? null,
					fillMinusBestBidCents:
						l2?.bestBid !== null && l2?.bestBid !== undefined
							? roundTo((f.price - l2.bestBid) * 100, 2)
							: null,
					fillMinusLastPrintCents:
						l2?.lastPrint !== null && l2?.lastPrint !== undefined
							? roundTo((f.price - l2.lastPrint) * 100, 2)
							: null,
					tapeGap: l2?.tapeGap ?? false,
					runningPairVwap: rs.pairVwap,
					runningUnmatchedShares: rs.unmatchedShares,
					bucket,
					detail,
				});
			} else {
				const o = item.data;
				const l2 = o.tokenId
					? lookupL2At(
							l2Index.pointsByToken.get(o.tokenId),
							l2Index.gapIntervals,
							o.observedAtMs,
						)
					: null;
				const filled = o.ledgerFilledShares ?? 0;
				const rs =
					o.side === "BUY" && filled > 0 && o.limitPrice !== null
						? runningState(polyAcc, o.tokenId, filled, o.limitPrice)
						: runningState(polyAcc, null, null, null);
				const price = o.limitPrice;
				timeline.push({
					timestampMs: o.observedAtMs,
					relSec: relOf(o.observedAtMs),
					actor: "POLY",
					tokenId: o.tokenId,
					action: `${o.placement ?? "order"}:${o.status}`,
					side: o.side,
					price: price !== null ? roundTo(price, 4) : null,
					shares:
						filled > 0
							? roundTo(filled, 4)
							: o.sizeShares !== null
								? roundTo(o.sizeShares, 4)
								: null,
					bestBid: l2?.bestBid ?? null,
					bestAsk: l2?.bestAsk ?? null,
					lastPrint: l2?.lastPrint ?? null,
					fillMinusBestBidCents:
						price !== null && l2?.bestBid !== null && l2?.bestBid !== undefined
							? roundTo((price - l2.bestBid) * 100, 2)
							: null,
					fillMinusLastPrintCents:
						price !== null &&
						l2?.lastPrint !== null &&
						l2?.lastPrint !== undefined
							? roundTo((price - l2.lastPrint) * 100, 2)
							: null,
					tapeGap: l2?.tapeGap ?? false,
					runningPairVwap: rs.pairVwap,
					runningUnmatchedShares: rs.unmatchedShares,
					bucket: null,
					detail:
						[
							o.quoteLevel !== null ? `lvl=${o.quoteLevel}` : null,
							polyStat?.waitingReason ? `wait=${polyStat.waitingReason}` : null,
						]
							.filter(Boolean)
							.join(" ") || null,
				});
			}
		}

		const polyMetricsSource: GameComparison["polyMetricsSource"] =
			polyLegs.length > 0
				? "ledger_snapshot"
				: polyOrders.some((o) => (o.ledgerFilledShares ?? 0) > 0)
					? "order_lifecycle"
					: "none";
		const polyEconInput =
			polyMetricsSource === "ledger_snapshot"
				? polyLegs
				: polyOrders
						.filter(
							(o) =>
								o.tokenId !== null &&
								o.side !== null &&
								(o.ledgerFilledShares ?? 0) > 0 &&
								o.limitPrice !== null,
						)
						.map((o) => ({
							tokenId: o.tokenId ?? "",
							side: o.side ?? "BUY",
							shares: o.ledgerFilledShares ?? 0,
							notionalUsd: (o.ledgerFilledShares ?? 0) * (o.limitPrice ?? 0),
							fillsCount: 1,
						}));
		const polyEcon = computeEconomicsFromLegs(polyEconInput, gamma);
		const rn1Econ = computeEconomicsFromLegs(
			rn1Fills.map((f) => ({
				tokenId: f.tokenId,
				side: f.side,
				shares: f.shares,
				notionalUsd: f.notionalUsd,
				fillsCount: 1,
			})),
			gamma,
		);

		for (const k of Object.keys(rn1Buckets) as Mrn1Bucket[]) {
			totalRn1Buckets[k] += rn1Buckets[k];
		}
		totalRn1NoL2Fills += rn1NoL2Fills;
		totalRn1TapeGapFills += rn1TapeGapFills;
		totalCensoredJumps += censoredJumps;
		if (polyLifecycleAvailable) {
			polyUnexplainedAbsenceTotal += polyUnexplainedAbsenceCount;
		}
		totalJumps += jumps.length;

		games.push({
			conditionId: cid,
			eventSlug: gamma.eventSlug ?? polyStat?.eventSlug ?? null,
			title: gamma.title ?? polyStat?.marketTitle ?? rn1Fills[0]?.title ?? null,
			gameStartTimeIso:
				gamma.gameStartTimeMs !== null
					? new Date(gamma.gameStartTimeMs).toISOString()
					: null,
			startTimeSource: gamma.startTimeSource,
			l2Present,
			jumpSource,
			polyWaitingReason: polyStat?.waitingReason ?? null,
			polyWaitingDetail: polyStat?.waitingDetail ?? null,
			polyMetricsSource,
			poly: polyEcon,
			rn1: rn1Econ,
			deltaPairingPct:
				polyEcon.pairingPct !== null && rn1Econ.pairingPct !== null
					? roundTo(polyEcon.pairingPct - rn1Econ.pairingPct, 2)
					: null,
			deltaPairCost:
				polyEcon.pairCost !== null && rn1Econ.pairCost !== null
					? roundTo(polyEcon.pairCost - rn1Econ.pairCost, 4)
					: null,
			deltaRoiPct:
				polyEcon.roiPct !== null && rn1Econ.roiPct !== null
					? roundTo(polyEcon.roiPct - rn1Econ.roiPct, 2)
					: null,
			rn1Buckets,
			rn1NoL2Fills,
			rn1TapeGapFills,
			censoredJumps,
			polyUnexplainedAbsenceCount: polyLifecycleAvailable
				? polyUnexplainedAbsenceCount
				: null,
			jumps,
			timeline,
		});
	}

	games.sort((a, b) => {
		const ta = a.gameStartTimeIso
			? Date.parse(a.gameStartTimeIso)
			: Number.MAX_SAFE_INTEGER;
		const tb = b.gameStartTimeIso
			? Date.parse(b.gameStartTimeIso)
			: Number.MAX_SAFE_INTEGER;
		return ta - tb || a.conditionId.localeCompare(b.conditionId);
	});

	const polySummary = summarizeCohort(games.map((g) => g.poly));
	const rn1Summary = summarizeCohort(games.map((g) => g.rn1));

	return {
		generatedAt: input.generatedAtIso,
		env: input.env,
		nodeUrl: input.nodeUrl,
		billingAccountId: input.billingAccountId,
		mode: input.mode,
		bootId: input.bootId,
		rn1Wallet: input.rn1Wallet,
		window: {
			sinceIso: new Date(input.sinceMs).toISOString(),
			untilIso: new Date(input.untilMs).toISOString(),
		},
		params: {
			jumpCents: input.jumpCents,
			absenceWindowMs: input.absenceWindowMs,
			rn1Rpm: input.rn1Rpm,
			gammaDelayMs: input.gammaDelayMs,
		},
		sources: input.sources,
		coverage: {
			polyConditions: polyConditions.size,
			rn1Conditions: rn1Conditions.size,
			overlapAll,
			overlappingClosedGames: games.length,
			polyOnlyClosed,
			rn1OnlyClosed,
			unclosedOverlap,
			missingGamma,
		},
		summary: {
			poly: polySummary,
			rn1: rn1Summary,
			deltaPairingPct:
				polySummary.pairingPct !== null && rn1Summary.pairingPct !== null
					? roundTo(polySummary.pairingPct - rn1Summary.pairingPct, 2)
					: null,
			deltaMedPc:
				polySummary.medPc !== null && rn1Summary.medPc !== null
					? roundTo(polySummary.medPc - rn1Summary.medPc, 4)
					: null,
			deltaRoiPct:
				polySummary.roiPct !== null && rn1Summary.roiPct !== null
					? roundTo(polySummary.roiPct - rn1Summary.roiPct, 2)
					: null,
		},
		rn1Buckets: totalRn1Buckets,
		rn1NoL2Fills: totalRn1NoL2Fills,
		rn1TapeGapFills: totalRn1TapeGapFills,
		censoredJumps: totalCensoredJumps,
		polyUnexplainedAbsenceTotal: polyLifecycleAvailable
			? polyUnexplainedAbsenceTotal
			: null,
		totalJumps,
		games,
	};
}

const fmtNum = (n: number | null, suffix = ""): string =>
	n === null ? "n/a" : `${n}${suffix}`;
const fmtSigned = (n: number | null, suffix = ""): string =>
	n === null ? "n/a" : `${n >= 0 ? "+" : ""}${n}${suffix}`;
const fmtSource = (s: SourceStatus): string =>
	`${s.status} (n=${s.count}${s.pages !== undefined ? `, pages=${s.pages}` : ""}${s.reason ? `, reason=${s.reason}` : ""})`;

export function formatMarkdownReport(report: Rn1VsPolyReport): string {
	const netPnlDelta =
		report.summary.poly.netPnlUsd !== null &&
		report.summary.rn1.netPnlUsd !== null
			? roundTo(report.summary.poly.netPnlUsd - report.summary.rn1.netPnlUsd, 4)
			: null;
	const lines: string[] = [
		`# RN1 vs Poly Overlapping-Game Reconstruction (${report.env} / ${report.mode})`,
		"",
		`- Window: \`${report.window.sinceIso}\` .. \`${report.window.untilIso}\`${report.bootId ? ` · Boot label: \`${report.bootId}\`` : ""}`,
		`- RN1 wallet: \`${report.rn1Wallet}\` (\`/v2/activity\` capped at \`${report.params.rn1Rpm}\` req/min; never \`/v2/trades\`)`,
		`- Jump threshold: \`>= ${report.params.jumpCents}¢\` · Absence window: \`${report.params.absenceWindowMs} ms\` · Gamma delay: \`${report.params.gammaDelayMs} ms\``,
		`- Sources: ledger=\`${fmtSource(report.sources.polyLedgerSnapshot)}\` · lifecycle=\`${fmtSource(report.sources.polyOrderLifecycle)}\` · rn1=\`${fmtSource(report.sources.rn1Activity)}\` · gamma=\`${fmtSource(report.sources.gammaClosed)}\` · l2=\`${fmtSource(report.sources.l2Tape)}\``,
		`- Coverage: poly=${report.coverage.polyConditions}, rn1=${report.coverage.rn1Conditions}, overlap_all=${report.coverage.overlapAll}, overlapping_closed=${report.coverage.overlappingClosedGames}, poly_only_closed=${report.coverage.polyOnlyClosed}, rn1_only_closed=${report.coverage.rn1OnlyClosed}, unclosed_overlap=${report.coverage.unclosedOverlap}, missing_gamma=${report.coverage.missingGamma}`,
		"",
		"## Pairing, Median Pair Cost, and ROI Delta",
		"",
		"| metric | Poly | RN1 | Delta (Poly - RN1) |",
		"| --- | ---: | ---: | ---: |",
		`| Overlapping closed games | ${report.summary.poly.games} | ${report.summary.rn1.games} | 0 |`,
		`| Two-sided games | ${report.summary.poly.twoSidedGames} | ${report.summary.rn1.twoSidedGames} | ${fmtSigned(report.summary.poly.twoSidedGames - report.summary.rn1.twoSidedGames)} |`,
		`| Settled games | ${report.summary.poly.settledGames} | ${report.summary.rn1.settledGames} | ${fmtSigned(report.summary.poly.settledGames - report.summary.rn1.settledGames)} |`,
		`| Pairing % | ${fmtNum(report.summary.poly.pairingPct, "%")} | ${fmtNum(report.summary.rn1.pairingPct, "%")} | ${fmtSigned(report.summary.deltaPairingPct, "%")} |`,
		`| med_pc | ${fmtNum(report.summary.poly.medPc)} | ${fmtNum(report.summary.rn1.medPc)} | ${fmtSigned(report.summary.deltaMedPc)} |`,
		`| ROI % (settled) | ${fmtNum(report.summary.poly.roiPct, "%")} | ${fmtNum(report.summary.rn1.roiPct, "%")} | ${fmtSigned(report.summary.deltaRoiPct, "%")} |`,
		`| Buy cost (USD) | ${report.summary.poly.totalBuyCostUsd} | ${report.summary.rn1.totalBuyCostUsd} | ${fmtSigned(roundTo(report.summary.poly.totalBuyCostUsd - report.summary.rn1.totalBuyCostUsd, 4))} |`,
		`| Net P&L (settled USD) | ${fmtNum(report.summary.poly.netPnlUsd)} | ${fmtNum(report.summary.rn1.netPnlUsd)} | ${fmtSigned(netPnlDelta)} |`,
		"",
		"## M_RN1 Buckets & Unexplained Absence",
		"",
		"| bucket | RN1 | Poly |",
		"| --- | ---: | ---: |",
		`| predicted_passive | ${report.rn1Buckets.predicted_passive} | n/a |`,
		`| predicted_taker | ${report.rn1Buckets.predicted_taker} | n/a |`,
		`| unexplained_passive | ${report.rn1Buckets.unexplained_passive} | n/a |`,
		`| unexplained_taker | ${report.rn1Buckets.unexplained_taker} | n/a |`,
		`| unclassified_no_l2 | ${report.rn1NoL2Fills} | n/a |`,
		`| unclassified_tape_gap | ${report.rn1TapeGapFills} | n/a |`,
		`| unexplained_absence (>=${report.params.jumpCents}c jumps, n=${report.totalJumps}, censored=${report.censoredJumps}) | ${report.rn1Buckets.unexplained_absence} | ${fmtNum(report.polyUnexplainedAbsenceTotal)} |`,
		"",
		"## Overlapping Closed Games",
		"",
		"| slug / condition | gameStartTime | L2 | jumpSrc | Poly pair% | RN1 pair% | Poly pc | RN1 pc | Poly ROI | RN1 ROI | RN1 abs | Poly abs | Poly wait |",
		"| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
	];

	if (report.games.length === 0) {
		lines.push("| _(none)_ | — | — | — | — | — | — | — | — | — | — | — | — |");
	} else {
		for (const g of report.games) {
			lines.push(
				`| ${escapeCell(g.eventSlug ?? g.conditionId.slice(0, 12))} | ${g.gameStartTimeIso ?? "missing"} | ${g.l2Present ? "yes" : "no"} | ${g.jumpSource} | ${fmtNum(g.poly.pairingPct, "%")} | ${fmtNum(g.rn1.pairingPct, "%")} | ${fmtNum(g.poly.pairCost)} | ${fmtNum(g.rn1.pairCost)} | ${fmtNum(g.poly.roiPct, "%")} | ${fmtNum(g.rn1.roiPct, "%")} | ${g.rn1Buckets.unexplained_absence} | ${fmtNum(g.polyUnexplainedAbsenceCount)} | ${escapeCell(g.polyWaitingReason ?? "—")} |`,
			);
		}
	}

	for (const g of report.games) {
		lines.push(
			"",
			`### ${escapeCell(g.eventSlug ?? g.conditionId)} (${escapeCell(g.title ?? "untitled")})`,
			"",
			`- condition_id: \`${g.conditionId}\` · start: \`${g.gameStartTimeIso ?? "missing"}\` (${g.startTimeSource}) · L2: \`${g.l2Present ? "yes" : "no"}\` · poly_src: \`${g.polyMetricsSource}\`${g.polyWaitingReason ? ` · poly_wait: \`${escapeCell(g.polyWaitingReason)}\`` : ""}`,
			"",
			"| t - start (s) | actor | action | side | px | sh | bid/ask/last | run pc | bucket | detail |",
			"| ---: | --- | --- | --- | ---: | ---: | --- | ---: | --- | --- |",
		);
		for (const e of g.timeline.slice(0, 200)) {
			const book = `${fmtNum(e.bestBid)}/${fmtNum(e.bestAsk)}/${fmtNum(e.lastPrint)}${e.tapeGap ? " (GAP)" : ""}`;
			lines.push(
				`| ${e.relSec === null ? "n/a" : e.relSec >= 0 ? `+${e.relSec}` : String(e.relSec)} | ${e.actor} | ${escapeCell(e.action)} | ${e.side ?? "—"} | ${fmtNum(e.price)} | ${fmtNum(e.shares)} | ${book} | ${fmtNum(e.runningPairVwap)} | ${e.bucket ?? "—"} | ${escapeCell(e.detail ?? "—")} |`,
			);
		}
		if (g.timeline.length > 200) {
			lines.push(
				`| ... | — | _(${g.timeline.length - 200} more events in JSON)_ | — | — | — | — | — | — | — |`,
			);
		}
	}
	return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
	const fallbackEnv = loadDotEnvCogniFallback();
	const opts = parseCliArgs(process.argv.slice(2), fallbackEnv);
	const nodeKey =
		opts.env === "production"
			? getEnvOrFallback(fallbackEnv, "COGNI_NODE_API_KEY")
			: getEnvOrFallback(
					fallbackEnv,
					opts.env === "candidate-a"
						? "COGNI_NODE_API_KEY_CANDIDATE"
						: "COGNI_NODE_API_KEY_PREVIEW",
					"COGNI_NODE_API_KEY",
				);

	const [ledgerRes, lifecycleRes, rn1Res] = await Promise.all([
		fetchMakerLedgerSnapshot({
			nodeUrl: opts.nodeUrl,
			billingAccountId: opts.billingAccountId,
			sinceMs: opts.sinceMs,
			untilMs: opts.untilMs,
			mode: opts.mode,
			nodeKey,
		}),
		fetchMakerOrderLifecycle({
			nodeUrl: opts.nodeUrl,
			billingAccountId: opts.billingAccountId,
			sinceMs: opts.sinceMs,
			untilMs: opts.untilMs,
			mode: opts.mode,
			nodeKey,
		}),
		fetchRn1Activity({
			wallet: opts.rn1Wallet,
			sinceMs: opts.sinceMs,
			untilMs: opts.untilMs,
			maxRpm: opts.rn1Rpm,
		}),
	]);

	const candidateCids = [
		...new Set([
			...ledgerRes.legs.map((l) => l.conditionId),
			...ledgerRes.conditionStats.map((s) => s.conditionId),
			...lifecycleRes.orders.map((o) => o.conditionId),
			...rn1Res.fills.map((f) => f.conditionId),
		]),
	];
	const gammaRes = await fetchGammaClosedMetadata({
		conditionIds: candidateCids,
		delayMs: opts.gammaDelayMs,
	});
	const mergedEnv: Record<string, string> = { ...fallbackEnv };
	for (const key of R2_TAPE_ENV_VARS) {
		if (Object.hasOwn(process.env, key)) {
			mergedEnv[key] = process.env[key] ?? "";
		}
	}
	const l2Res = loadL2TapeDir(opts.tapeDir, mergedEnv);

	const report = reconstructRn1VsPoly({
		env: opts.env,
		nodeUrl: opts.nodeUrl,
		billingAccountId: opts.billingAccountId,
		mode: opts.mode,
		bootId: opts.bootId,
		rn1Wallet: opts.rn1Wallet,
		sinceMs: opts.sinceMs,
		untilMs: opts.untilMs,
		generatedAtIso: new Date().toISOString(),
		jumpCents: opts.jumpCents,
		absenceWindowMs: opts.absenceWindowMs,
		rn1Rpm: opts.rn1Rpm,
		gammaDelayMs: opts.gammaDelayMs,
		polyLegs: ledgerRes.legs,
		polyConditionStats: ledgerRes.conditionStats,
		polyOrders: lifecycleRes.orders,
		rn1Fills: rn1Res.fills,
		gammaClosed: gammaRes.markets,
		l2Tapes: l2Res.tapes,
		sources: {
			polyLedgerSnapshot: ledgerRes.status,
			polyOrderLifecycle: lifecycleRes.status,
			rn1Activity: rn1Res.status,
			gammaClosed: gammaRes.status,
			l2Tape: l2Res.status,
		},
	});

	const rendered =
		opts.format === "json"
			? `${JSON.stringify(report, null, 2)}\n`
			: formatMarkdownReport(report);
	if (opts.outPath) {
		const outAbs = path.resolve(opts.outPath);
		fs.mkdirSync(path.dirname(outAbs), { recursive: true });
		fs.writeFileSync(outAbs, rendered, "utf8");
	} else {
		process.stdout.write(rendered);
	}
}

const isEntrypoint =
	typeof process.argv[1] === "string" &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
	main().catch((err) => {
		console.error(
			"[rn1-vs-poly-game] failed:",
			err instanceof Error ? err.message : String(err),
		);
		process.exit(1);
	});
}
