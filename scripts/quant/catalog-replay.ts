#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Direct Nautilus AccountEngine catalog replay CLI (task.1791071267).
 *
 *   pnpm exec tsx scripts/quant/catalog-replay.ts \
 *     --roots /path/to/root1,/path/to/root2 \
 *     --config R --versus "R,velocityPauseCents=20;R,requoteTicks=4" \
 *     --cycle-ms 5000 --starting-balance-usdc 1000
 *
 *   pnpm exec tsx scripts/quant/catalog-replay.ts \
 *     --sidecar-url http://127.0.0.1:8080 --meta /path/to/meta.json \
 *     --config R
 *
 * Output is stdout by default (optional `--json-out <file>` writes structured
 * JSON atomically). It writes no hub item, touches no config, and makes
 * zero live venue/network calls when running against local `--roots`.
 * A replay may CHOOSE an experiment; it NEVER JUDGES a preset.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type MarketMakerConfig,
	marketMakerGameStateKey,
	planTwoSidedQuotes,
} from "../../app/src/features/algorithms/market-maker/planner/plan";
import {
	MARKET_MAKER_PLANNER_DIGEST,
	MARKET_MAKER_REWARDS_PLANNER_DIGEST,
} from "../../app/src/features/algorithms/market-maker/runtime/planner-digest";
import { METAR_LOCK_PLANNER_DIGEST } from "../../app/src/features/algorithms/metar-lock/runtime/planner-digest";
import { METAR_LOCK_POST_TROUGH_PLANNER_DIGEST } from "../../app/src/features/algorithms/metar-lock/runtime/post-trough-digest";
import { resolveRewardsRankerVersion } from "../../app/src/features/algorithms/selectors";
import type {
	PboResult,
	QuantEvaluationMetrics,
} from "../../app/src/features/backtest/quant-metrics";
import {
	armHasRewardsBand,
	type CatalogAlgorithmId,
	type CatalogArmMetarSelectorSummary,
	type CatalogArmResult,
	type CatalogArmRewardsSelectorSummary,
	type CatalogBootMode,
	type CatalogExecutionModel,
	type CatalogReplayClient,
	type CatalogReplayMeta,
	type CatalogReplayProfile,
	type CatalogReplayReport,
	computeShardStartingBalanceUsdc,
	createHttpCatalogReplayClient,
	DEFAULT_CATALOG_CANCEL_LATENCY_MS,
	DEFAULT_CATALOG_FRAME_CHECK_MS,
	DEFAULT_CATALOG_PLACE_LATENCY_MS,
	DEFAULT_CATALOG_REPLAY_OPTIONS,
	MAX_CATALOG_LATENCY_MS,
	mergeCatalogReplayReports,
	normalizeCatalogBootMode,
	planEventShards,
	REPLAY_CHOOSES_NEVER_JUDGES,
	runCatalogReplay,
} from "./catalog-replay-lib";
import { mean, pairedDifference, pairingLine } from "./planner-replay-lib";
import {
	normalizeAndResolveMetarSelectorVersion,
	normalizeAndResolveRewardsSelectorVersion,
	normalizeCryptoFairMode,
	parseConfigSpec,
	resolveMetarDailyLowReplayConfig,
	resolveMetarLockReplayConfig,
	resolveReplayConfig,
	resolveRewardsMakerReplayConfig,
} from "./replay-config";

const CATALOG_NEUTRAL_FACTS = Object.freeze([
	"account.foreignExposure = [] (no other algorithm in the replay)",
	"game.requiresLivePeriod / openingLive left unset; period = null and no score is known",
	"metadata.minOrderUsdc comes from tape info (else null, planner floor $1); feeRateBps comes from BinaryOption.maker_fee * 10_000",
]);

interface Args {
	algorithmId: CatalogAlgorithmId;
	sidecarUrl: string | null;
	sidecarUrls: string | null;
	shardConditionsFiles: string | null;
	conditionsFile: string | null;
	workers: number | null;
	roots: string | null;
	meta: string | null;
	gammaCache: string | null;
	config: string | null;
	versus: string | null;
	cycleMs: number;
	placeLatencyMs: number;
	cancelLatencyMs: number;
	frameCheckMs: number;
	startingBalanceUsdc: number | null;
	sidecarPython: string | null;
	jsonOut: string | null;
	simMerge: boolean;
	simMergeMinShares: number;
	simMergeBufferShares: number;
	simMergeGasUsd: number;
	rewardsSelector: string | null;
	metarSelector: string | null;
	cryptoFairMode: string | null;
	bootMode: CatalogBootMode;
	skippedOverBudgetRoots: number;
}

const COND_HEX_RE = /^0x[0-9a-f]{64}$/;
const MAX_CONDITIONS_FILE_BYTES = 8 * 1024 * 1024;

export function loadConditionsFile(filePath: string): string[] {
	const st = lstatSync(filePath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(
			`conditions file must be a regular non-symlink file: ${filePath}`,
		);
	}
	if (st.size > MAX_CONDITIONS_FILE_BYTES) {
		throw new Error(
			`conditions file exceeds ${MAX_CONDITIONS_FILE_BYTES} bytes: ${filePath}`,
		);
	}
	const raw = readFileSync(filePath, "utf8");
	const trimmed = raw.trimStart();
	if (trimmed === "") {
		throw new Error(`conditions file is empty: ${filePath}`);
	}
	const normalize = (value: unknown, src: string): string => {
		if (typeof value !== "string") {
			throw new Error(`${src}: conditionId must be a string`);
		}
		const v = value.trim().toLowerCase();
		if (!COND_HEX_RE.test(v)) {
			throw new Error(`${src}: invalid conditionId ${value}`);
		}
		return v;
	};
	const out = new Set<string>();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		const parsed = JSON.parse(trimmed) as unknown;
		if (
			parsed === null ||
			typeof parsed !== "object" ||
			Array.isArray(parsed)
		) {
			throw new Error(
				`${filePath}: JSON must be a schemaVersion 1 object envelope`,
			);
		}
		const rec = parsed as Record<string, unknown>;
		if ("schemaVersion" in rec && rec.schemaVersion !== 1) {
			throw new Error(
				`${filePath}: unsupported schemaVersion ${String(rec.schemaVersion)} (expected 1)`,
			);
		}
		if (!Array.isArray(rec.conditions) || rec.conditions.length === 0) {
			throw new Error(
				`${filePath}: must contain a non-empty 'conditions' array`,
			);
		}
		for (let i = 0; i < rec.conditions.length; i++) {
			out.add(normalize(rec.conditions[i], `${filePath}[${i}]`));
		}
	} else {
		const lines = raw.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const s = (lines[i] ?? "").trim();
			if (s === "" || s.startsWith("#")) continue;
			out.add(normalize(s, `${filePath}:${i + 1}`));
		}
	}
	if (out.size === 0) {
		throw new Error(`conditions file contains no conditions: ${filePath}`);
	}
	return [...out].sort();
}

export function parseArgs(argv: readonly string[]): Args {
	const a: Args = {
		algorithmId: "poly.market-maker.two-sided",
		sidecarUrl: null,
		sidecarUrls: null,
		shardConditionsFiles: null,
		conditionsFile: null,
		workers: null,
		roots: null,
		meta: null,
		gammaCache: null,
		config: null,
		versus: null,
		cycleMs: DEFAULT_CATALOG_REPLAY_OPTIONS.cycleMs,
		placeLatencyMs: DEFAULT_CATALOG_PLACE_LATENCY_MS,
		cancelLatencyMs: DEFAULT_CATALOG_CANCEL_LATENCY_MS,
		frameCheckMs: DEFAULT_CATALOG_FRAME_CHECK_MS,
		startingBalanceUsdc: null,
		sidecarPython: null,
		jsonOut: null,
		simMerge: false,
		simMergeMinShares: 20,
		simMergeBufferShares: 0.1,
		simMergeGasUsd: 0,
		rewardsSelector: null,
		metarSelector: null,
		cryptoFairMode: null,
		bootMode: "reset",
		skippedOverBudgetRoots: 0,
	};
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		const v = (): string => {
			const x = argv[++i];
			if (x === undefined) throw new Error(`${k} needs a value`);
			return x;
		};
		if (k === "--algorithm-id") {
			const val = v();
			if (
				val !== "poly.market-maker.two-sided" &&
				val !== "poly.rewards-maker" &&
				val !== "poly.metar-lock"
			) {
				throw new Error(
					`invalid --algorithm-id "${val}" (expected poly.market-maker.two-sided, poly.rewards-maker, or poly.metar-lock)`,
				);
			}
			a.algorithmId = val;
		} else if (k === "--sidecar-url") a.sidecarUrl = v();
		else if (k === "--sidecar-urls") a.sidecarUrls = v();
		else if (k === "--shard-conditions-files") a.shardConditionsFiles = v();
		else if (k === "--conditions-file") a.conditionsFile = v();
		else if (k === "--workers") a.workers = Number(v());
		else if (k === "--roots") a.roots = v();
		else if (k === "--meta") a.meta = v();
		else if (k === "--gamma-cache") a.gammaCache = v();
		else if (k === "--config") a.config = v();
		else if (k === "--versus") a.versus = v();
		else if (k === "--cycle-ms") a.cycleMs = Number(v());
		else if (k === "--place-latency-ms") a.placeLatencyMs = Number(v());
		else if (k === "--cancel-latency-ms") a.cancelLatencyMs = Number(v());
		else if (k === "--frame-check-ms") a.frameCheckMs = Number(v());
		else if (k === "--starting-balance-usdc")
			a.startingBalanceUsdc = Number(v());
		else if (k === "--sidecar-python") a.sidecarPython = v();
		else if (k === "--json-out") a.jsonOut = v();
		else if (k === "--sim-merge") a.simMerge = true;
		else if (k === "--sim-merge-min-shares") a.simMergeMinShares = Number(v());
		else if (k === "--sim-merge-buffer-shares")
			a.simMergeBufferShares = Number(v());
		else if (k === "--sim-merge-gas-usd") a.simMergeGasUsd = Number(v());
		else if (k === "--rewards-selector") a.rewardsSelector = v();
		else if (k === "--metar-selector") a.metarSelector = v();
		else if (k === "--crypto-fair-mode") a.cryptoFairMode = v();
		else if (k === "--boot-mode") a.bootMode = normalizeCatalogBootMode(v());
		else if (k === "--skipped-over-budget-roots") {
			const rawSkipped = v();
			if (!/^[0-9]+$/.test(rawSkipped)) {
				throw new Error(
					`--skipped-over-budget-roots must be a non-negative integer (got "${rawSkipped}")`,
				);
			}
			const parsedSkipped = Number(rawSkipped);
			if (!Number.isSafeInteger(parsedSkipped)) {
				throw new Error(
					`--skipped-over-budget-roots is out of safe integer range: "${rawSkipped}"`,
				);
			}
			a.skippedOverBudgetRoots = parsedSkipped;
		} else throw new Error(`unknown argument ${k}`);
	}
	if (a.jsonOut !== null && a.jsonOut.trim() === "") {
		throw new Error("--json-out must be a non-empty file path");
	}
	if (
		!Number.isFinite(a.placeLatencyMs) ||
		!Number.isInteger(a.placeLatencyMs) ||
		a.placeLatencyMs < 0 ||
		a.placeLatencyMs > MAX_CATALOG_LATENCY_MS
	) {
		throw new Error(
			`--place-latency-ms must be an integer between 0 and ${MAX_CATALOG_LATENCY_MS}`,
		);
	}
	if (
		!Number.isFinite(a.cancelLatencyMs) ||
		!Number.isInteger(a.cancelLatencyMs) ||
		a.cancelLatencyMs < 0 ||
		a.cancelLatencyMs > MAX_CATALOG_LATENCY_MS
	) {
		throw new Error(
			`--cancel-latency-ms must be an integer between 0 and ${MAX_CATALOG_LATENCY_MS}`,
		);
	}
	if (
		!Number.isFinite(a.frameCheckMs) ||
		!Number.isInteger(a.frameCheckMs) ||
		a.frameCheckMs < 0 ||
		a.frameCheckMs > a.cycleMs
	) {
		throw new Error(
			`--frame-check-ms must be an integer between 0 and --cycle-ms (${a.cycleMs})`,
		);
	}
	if (a.simMerge) {
		if (!(a.simMergeMinShares > 0) || !Number.isFinite(a.simMergeMinShares)) {
			throw new Error(
				"--sim-merge-min-shares must be a positive finite number",
			);
		}
		if (
			!(a.simMergeBufferShares >= 0) ||
			!Number.isFinite(a.simMergeBufferShares)
		) {
			throw new Error(
				"--sim-merge-buffer-shares must be a non-negative finite number",
			);
		}
		if (!(a.simMergeGasUsd >= 0) || !Number.isFinite(a.simMergeGasUsd)) {
			throw new Error(
				"--sim-merge-gas-usd must be a non-negative finite number",
			);
		}
	}
	return a;
}

export interface CatalogReplayJsonFill {
	readonly t: number;
	readonly conditionId: string;
	readonly tokenId: string;
	readonly price: number;
	readonly shares: number;
	readonly markout60sCents: number | null;
	readonly markout300sCents: number | null;
}

export interface CatalogReplayJsonArm {
	readonly spec: string;
	readonly hash: string;
	readonly accountId: string;
	readonly cycles: number;
	readonly fillsCount: number;
	readonly postOnlyRejects: number;
	readonly refusedByReason: Readonly<Record<string, number>>;
	readonly hedgeCapBound: number;
	readonly hedgeLotsUnknown: number;
	readonly frameCancelsSent?: number;
	readonly frameCancelsRaced?: number;
	readonly feesUsdc: number | null;
	readonly makerRebateUsdc: number | null;
	readonly modeledRewardsUsdc?: number | null;
	readonly modeledGrossRewardsUsdc?: number | null;
	readonly scoringMinutes?: number;
	readonly quotedMinutes?: number;
	readonly simulatedMergesCount?: number;
	readonly simulatedMergedPairs?: number;
	readonly simulatedMergeCostRetiredUsdc?: number;
	readonly simulatedMergeGasUsdc?: number;
	readonly simulatedRecycledUsdc?: number;
	readonly rewardsSelector?: CatalogArmRewardsSelectorSummary;
	readonly metarSelector?: CatalogArmMetarSelectorSummary;
	/** Internal per-UTC-day gross rewards map... omitted on wire. */
	readonly finalBalance: CatalogArmResult["finalBalance"];
	readonly marketsWithFills: number;
	readonly settledMarkets: number;
	readonly totalMarkets: number;
	readonly settledNetUsdc: number | null;
	readonly unsettledMarkets: number;
	readonly markout60sMeanCents: number | null;
	readonly markout300sMeanCents: number | null;
	readonly quantMetrics?: QuantEvaluationMetrics | null;
	readonly eventNets: readonly Record<string, unknown>[];
	readonly markets: readonly Record<string, unknown>[];
	readonly fills: readonly CatalogReplayJsonFill[];
}

export interface CatalogReplayJsonOutput {
	readonly schemaVersion: 1;
	readonly note: typeof REPLAY_CHOOSES_NEVER_JUDGES;
	readonly plannerDigest: string | null;
	readonly queueMode: string;
	readonly cycleMs: number;
	readonly executionModel: CatalogExecutionModel;
	readonly startingBalanceUsdc: number;
	readonly warnings: readonly string[];
	readonly health: CatalogReplayReport["health"];
	readonly cscvPbo?: PboResult | null;
	readonly arms: readonly CatalogReplayJsonArm[];
}

export function sanitizeJsonValue(value: unknown): unknown {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeJsonValue(item));
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = sanitizeJsonValue(v);
		}
		return out;
	}
	return value;
}

export function buildCatalogReplayJson(
	report: CatalogReplayReport,
	context: {
		queueMode: string;
		cycleMs: number;
		startingBalanceUsdc: number;
		executionModel?: CatalogExecutionModel;
		plannerDigest?: string | null;
		markoutsMs?: readonly number[];
	},
): CatalogReplayJsonOutput {
	const markoutsMs =
		context.markoutsMs ?? DEFAULT_CATALOG_REPLAY_OPTIONS.markoutsMs;
	const idx60 = markoutsMs.indexOf(60_000);
	const idx300 = markoutsMs.indexOf(300_000);
	const executionModel: CatalogExecutionModel = report.executionModel ??
		context.executionModel ?? {
			placeLatencyMs: 0,
			cancelLatencyMs: 0,
			frameCheckMs: 0,
		};
	const raw = {
		schemaVersion: 1 as const,
		note: REPLAY_CHOOSES_NEVER_JUDGES,
		plannerDigest:
			context.plannerDigest !== undefined
				? context.plannerDigest
				: MARKET_MAKER_PLANNER_DIGEST,
		queueMode: context.queueMode,
		cycleMs: context.cycleMs,
		executionModel,
		startingBalanceUsdc: context.startingBalanceUsdc,
		warnings: [...report.warnings],
		health: report.health,
		cscvPbo: report.cscvPbo ?? null,
		arms: report.arms.map((arm) => {
			const r = arm.result;
			const m60 =
				idx60 >= 0
					? r.fills
							.map((f) => f.markoutCents[idx60])
							.filter((x): x is number => x !== null && x !== undefined)
					: [];
			const m300 =
				idx300 >= 0
					? r.fills
							.map((f) => f.markoutCents[idx300])
							.filter((x): x is number => x !== null && x !== undefined)
					: [];
			const settled = r.markets.filter((m) => m.settled);
			const settledPriced = settled.filter((m) => Number.isFinite(m.netUsdc));
			const settledNet =
				settled.length > 0 && settledPriced.length < settled.length
					? null
					: settledPriced.reduce((a, m) => a + m.netUsdc, 0);
			return {
				spec: arm.spec,
				hash: arm.hash,
				accountId: arm.accountId,
				cycles: r.cycles,
				fillsCount: r.fills.length,
				postOnlyRejects: r.postOnlyRejects,
				refusedByReason: r.refusedByReason,
				hedgeCapBound: r.hedgeCapBound,
				hedgeLotsUnknown: r.hedgeLotsUnknown,
				...(arm.frameCancelsSent !== undefined
					? { frameCancelsSent: arm.frameCancelsSent }
					: {}),
				...(arm.frameCancelsRaced !== undefined
					? { frameCancelsRaced: arm.frameCancelsRaced }
					: {}),
				feesUsdc: arm.feesUsdc,
				makerRebateUsdc: arm.makerRebateUsdc,
				...(arm.modeledRewardsUsdc !== undefined
					? { modeledRewardsUsdc: arm.modeledRewardsUsdc }
					: {}),
				...(arm.modeledGrossRewardsUsdc !== undefined
					? { modeledGrossRewardsUsdc: arm.modeledGrossRewardsUsdc }
					: {}),
				...(arm.scoringMinutes !== undefined
					? { scoringMinutes: arm.scoringMinutes }
					: {}),
				...(arm.quotedMinutes !== undefined
					? { quotedMinutes: arm.quotedMinutes }
					: {}),
				...(arm.simulatedMergesCount !== undefined
					? { simulatedMergesCount: arm.simulatedMergesCount }
					: {}),
				...(arm.simulatedMergedPairs !== undefined
					? { simulatedMergedPairs: arm.simulatedMergedPairs }
					: {}),
				...(arm.simulatedMergeCostRetiredUsdc !== undefined
					? {
							simulatedMergeCostRetiredUsdc: arm.simulatedMergeCostRetiredUsdc,
						}
					: {}),
				...(arm.simulatedMergeGasUsdc !== undefined
					? { simulatedMergeGasUsdc: arm.simulatedMergeGasUsdc }
					: {}),
				...(arm.simulatedRecycledUsdc !== undefined
					? { simulatedRecycledUsdc: arm.simulatedRecycledUsdc }
					: {}),
				...(arm.rewardsSelector !== undefined
					? { rewardsSelector: arm.rewardsSelector }
					: {}),
				...(arm.metarSelector !== undefined
					? { metarSelector: arm.metarSelector }
					: {}),
				finalBalance: arm.finalBalance,
				marketsWithFills: r.markets.filter((m) => m.fills > 0).length,
				settledMarkets: settled.length,
				totalMarkets: r.markets.length,
				settledNetUsdc: settledNet,
				unsettledMarkets: r.markets.length - settled.length,
				markout60sMeanCents: m60.length > 0 ? mean(m60) : null,
				markout300sMeanCents: m300.length > 0 ? mean(m300) : null,
				quantMetrics: arm.quantMetrics ?? null,
				eventNets: arm.eventNets,
				markets: r.markets,
				fills: r.fills.map((f) => ({
					t: f.t,
					conditionId: f.conditionId,
					tokenId: f.tokenId,
					price: f.price,
					shares: f.shares,
					markout60sCents: idx60 >= 0 ? (f.markoutCents[idx60] ?? null) : null,
					markout300sCents:
						idx300 >= 0 ? (f.markoutCents[idx300] ?? null) : null,
				})),
			};
		}),
	};
	return sanitizeJsonValue(raw) as CatalogReplayJsonOutput;
}

function writeFileExclusive(filePath: string, content: string): void {
	writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
}

export function writeCatalogReplayJsonAtomic(
	filePath: string,
	payload: CatalogReplayJsonOutput,
): void {
	const abs = path.resolve(filePath);
	const dir = path.dirname(abs);
	mkdirSync(dir, { recursive: true });
	const tmp = path.join(
		dir,
		`.${path.basename(abs)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
	);
	try {
		writeFileExclusive(tmp, `${JSON.stringify(sanitizeJsonValue(payload))}\n`);
		renameSync(tmp, abs);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort temp cleanup.
		}
		throw err;
	}
}

function resolvePythonBin(explicit: string | null): string {
	const candidate = explicit || process.env.PAPER_SIDECAR_PYTHON || "python3";
	try {
		execFileSync(
			candidate,
			["-c", "import uvicorn, fastapi, nautilus_trader, pyarrow"],
			{ stdio: "ignore" },
		);
		return candidate;
	} catch {
		throw new Error(
			`Python interpreter "${candidate}" lacks uvicorn/fastapi/nautilus_trader/pyarrow; set --sidecar-python or PAPER_SIDECAR_PYTHON`,
		);
	}
}

async function allocateLoopbackPort(): Promise<number> {
	return await new Promise((resolve, reject) => {
		const server = net.createServer();
		server.unref();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				server.close();
				reject(new Error("failed to allocate loopback port"));
				return;
			}
			const port = addr.port;
			server.close((err) => (err ? reject(err) : resolve(port)));
		});
	});
}

async function waitForReady(
	url: string,
	child: ChildProcess,
	stderrTail: () => string,
	hasSpawnError: () => boolean,
	timeoutMs = 30_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (
			hasSpawnError() ||
			child.exitCode !== null ||
			child.signalCode !== null
		) {
			throw new Error(
				`catalog sidecar failed to start (code=${child.exitCode}, signal=${child.signalCode}): ${stderrTail()}`,
			);
		}
		try {
			const res = await fetch(`${url}/readyz`);
			if (res.ok) return;
		} catch {
			// Still booting.
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(
		`catalog sidecar failed /readyz within ${timeoutMs}ms: ${stderrTail()}`,
	);
}

async function stopChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
			resolve();
		}, 3_000);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

function f2(x: number | null): string {
	return x === null ? "  None" : x.toFixed(2).padStart(6);
}

function printArm(
	arm: CatalogArmResult,
	config: MarketMakerConfig | undefined,
	isRewardsMaker: boolean,
	isMetarLock: boolean,
): void {
	const r = arm.result;
	console.log(`\n=== config ${arm.spec}  ${arm.hash}  (${arm.accountId})`);
	console.log(
		`-- cycles ${r.cycles}  post-only/admission rejects ${r.postOnlyRejects}${(arm.frameCancelsSent ?? 0) > 0 || (arm.frameCancelsRaced ?? 0) > 0 ? `  frameCancels sent ${arm.frameCancelsSent ?? 0} raced ${arm.frameCancelsRaced ?? 0}` : ""}  plan reasons ${JSON.stringify(r.refusedByReason)}`,
	);
	for (const f of r.fills) {
		const qLabel = Number.isFinite(f.queueAheadAtPlacement)
			? f.queueAheadAtPlacement.toFixed(0)
			: "n/a";
		console.log(
			`  fill ${new Date(f.t).toISOString().slice(11, 19)}Z ${f.tokenId.slice(-6)} @${f.price.toFixed(3)} x${f.shares.toFixed(2)} queue ${qLabel} | markout c/sh 60s ${f2(f.markoutCents[0] ?? null)} 300s ${f2(f.markoutCents[1] ?? null)}`,
		);
	}
	for (const m of r.markets) {
		const netLabel = Number.isFinite(m.netUsdc) ? m.netUsdc.toFixed(2) : "NaN";
		const valLabel = Number.isFinite(m.valueUsdc)
			? m.valueUsdc.toFixed(2)
			: "NaN";
		console.log(
			`  market ${m.slug.slice(0, 40)} fills ${m.fills} cost ${m.costUsdc.toFixed(2)} value ${valLabel} net ${netLabel} USDC held [${m.held.map((h) => `${h.outcome} ${h.shares.toFixed(1)}sh @${(h.costUsdc / h.shares).toFixed(3)}`).join("; ") || "none"}] ${m.settled ? "SETTLED" : "UNSETTLED (marked to last mid)"}`,
		);
	}
	if (arm.finalBalance !== null) {
		const modeSuffix =
			arm.finalBalance.balanceMode === "sharded_sum" ? " mode=sharded_sum" : "";
		console.log(
			`  balance (raw Nautilus cash, incl. rebates) cash ${arm.finalBalance.cash.toFixed(4)} free ${(arm.finalBalance.free ?? arm.finalBalance.cash).toFixed(4)} locked ${(arm.finalBalance.locked ?? 0).toFixed(4)} fees ${arm.feesUsdc.toFixed(4)} rebates ${arm.makerRebateUsdc.toFixed(4)} USDC${modeSuffix}`,
		);
	}
	const m60 = r.fills
		.map((f) => f.markoutCents[0])
		.filter((x): x is number => x !== null && x !== undefined);
	const m300 = r.fills
		.map((f) => f.markoutCents[1])
		.filter((x): x is number => x !== null && x !== undefined);
	const settled = r.markets.filter((m) => m.settled);
	const settledPriced = settled.filter((m) => Number.isFinite(m.netUsdc));
	if (
		!isRewardsMaker &&
		!isMetarLock &&
		config &&
		(arm.spec.includes("hedgeCapBasis") || config.hedgeCapBasis !== undefined)
	) {
		console.log(
			`\nhedge-cap ${arm.spec}: hedgeCapBound ${r.hedgeCapBound} of ${r.plans} plans (${r.plans > 0 ? ((100 * r.hedgeCapBound) / r.plans).toFixed(1) : "0.0"}%), hedgeLotsUnknown ${r.hedgeLotsUnknown}; SIMULATED LOTS (Nautilus fills), not production's`,
		);
	}
	if (
		isRewardsMaker ||
		(!isMetarLock && arm.modeledRewardsUsdc !== undefined)
	) {
		console.log(
			`  modeled-rewards ${arm.spec}: net ${(arm.modeledRewardsUsdc ?? 0).toFixed(4)} USDC (gross ${(arm.modeledGrossRewardsUsdc ?? 0).toFixed(4)} USDC, $1/day UTC cliff) | scoringMinutes ${arm.scoringMinutes ?? 0} quotedMinutes ${arm.quotedMinutes ?? 0} (separate from settledNetUsdc)`,
		);
	}
	if (arm.simulatedMergesCount !== undefined) {
		console.log(
			`  sim-merge ${arm.spec}: merges ${arm.simulatedMergesCount} pairs ${(arm.simulatedMergedPairs ?? 0).toFixed(2)} retired ${(arm.simulatedMergeCostRetiredUsdc ?? 0).toFixed(2)} gas ${(arm.simulatedMergeGasUsdc ?? 0).toFixed(4)} recycled ${(arm.simulatedRecycledUsdc ?? 0).toFixed(2)} USDC`,
		);
	}
	if (arm.rewardsSelector !== undefined) {
		const rs = arm.rewardsSelector;
		console.log(
			`  rewards-selector ${arm.spec}: ${rs.version} slotCap $${rs.scoringSlotCapUsd} maxMarkets ${rs.maxMarkets ?? "unbounded"} | evals ${rs.evaluations} uniqueAdmitted ${rs.uniqueAdmittedMarkets} admittedMin ${rs.totalAdmittedMarketMinutes} preselectFiltered ${rs.preselectFiltered} excluded ${JSON.stringify(rs.excludedByReason)}`,
		);
	}
	if (arm.metarSelector !== undefined) {
		const ms = arm.metarSelector;
		console.log(
			`  metar-selector ${arm.spec}: ${ms.version} maxMarkets ${ms.maxMarkets ?? "unbounded"} | evals ${ms.evaluations} uniqueAdmitted ${ms.uniqueAdmittedMarkets} admittedMin ${ms.totalAdmittedMarketMinutes} excluded ${JSON.stringify(ms.excludedByReason)}`,
		);
	}
	console.log(
		`\nsummary ${arm.spec}: fills ${r.fills.length}; markout 60s mean ${m60.length > 0 ? mean(m60).toFixed(2) : "n/a"} c/sh (n ${m60.length}); 300s mean ${m300.length > 0 ? mean(m300).toFixed(2) : "n/a"} c/sh (n ${m300.length}); markets with fills ${r.markets.filter((m) => m.fills > 0).length}; settled ${settled.length} net ${settledPriced.reduce((a, m) => a + m.netUsdc, 0).toFixed(2)} USDC; unsettled ${r.markets.length - settled.length} (mark, not a result)`,
	);
	console.log(pairingLine("", arm.spec, r.markets));
	console.log(pairingLine("-settled", arm.spec, settled));
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (!args.config) {
		throw new Error("--config <presetId>[,key=value...] is required");
	}
	const hasSingleUrl = args.sidecarUrl !== null;
	const hasMultiUrl =
		args.sidecarUrls !== null || args.shardConditionsFiles !== null;
	const hasRoots = args.roots !== null;
	const modeCount =
		(hasSingleUrl ? 1 : 0) + (hasMultiUrl ? 1 : 0) + (hasRoots ? 1 : 0);
	if (modeCount !== 1) {
		throw new Error(
			"provide exactly one of --sidecar-url, --sidecar-urls/--shard-conditions-files, or --roots",
		);
	}
	if (hasMultiUrl) {
		if (args.sidecarUrls === null || args.shardConditionsFiles === null) {
			throw new Error(
				"--sidecar-urls and --shard-conditions-files must be provided together",
			);
		}
		if (args.meta === null) {
			throw new Error("--meta <file> is required when using --sidecar-urls");
		}
	}
	if (hasSingleUrl && args.meta === null) {
		throw new Error("--meta <file> is required when using --sidecar-url");
	}
	if (args.workers !== null) {
		if (
			!Number.isInteger(args.workers) ||
			args.workers < 1 ||
			args.workers > 16
		) {
			throw new Error("--workers must be an integer between 1 and 16");
		}
		if (hasSingleUrl && args.workers > 1) {
			throw new Error(
				"--sidecar-url forces workers=1 and cannot be combined with --workers > 1",
			);
		}
		if (hasMultiUrl) {
			throw new Error(
				"--workers cannot be combined with --sidecar-urls (shard count is determined by the URL list)",
			);
		}
	}
	if (args.meta !== null && args.gammaCache !== null) {
		throw new Error("--gamma-cache cannot be combined with --meta");
	}
	if (
		!Number.isFinite(args.cycleMs) ||
		!Number.isInteger(args.cycleMs) ||
		args.cycleMs < 1_000 ||
		args.cycleMs > 60_000
	) {
		throw new Error("--cycle-ms must be an integer between 1000 and 60000");
	}
	if (
		args.startingBalanceUsdc !== null &&
		(!(args.startingBalanceUsdc > 0) ||
			!Number.isFinite(args.startingBalanceUsdc))
	) {
		throw new Error("--starting-balance-usdc must be a positive number");
	}

	const isRewardsMaker = args.algorithmId === "poly.rewards-maker";
	const isMetarLock = args.algorithmId === "poly.metar-lock";
	if (isMetarLock && args.rewardsSelector !== null) {
		throw new Error(
			"--rewards-selector cannot be used with --algorithm-id poly.metar-lock",
		);
	}
	if (!isMetarLock && args.metarSelector !== null) {
		throw new Error("--metar-selector requires --algorithm-id poly.metar-lock");
	}
	if ((isRewardsMaker || isMetarLock) && args.cryptoFairMode !== null) {
		throw new Error(
			"--crypto-fair-mode requires --algorithm-id poly.market-maker.two-sided",
		);
	}
	const cliCryptoFairMode =
		args.cryptoFairMode !== null
			? normalizeCryptoFairMode(args.cryptoFairMode)
			: null;
	const cliMetarSelectorDefault =
		isMetarLock && args.metarSelector !== null
			? (() => {
					const trimmed = args.metarSelector.trim();
					if (trimmed === "none" || trimmed === "off") return trimmed;
					return normalizeAndResolveMetarSelectorVersion(trimmed);
				})()
			: undefined;
	const versusArms = (args.versus ?? "")
		.split(";")
		.map((x) => x.trim())
		.filter((x) => x !== "");
	const specs = [args.config, ...versusArms];
	const cliRewardsSelectorVersion =
		args.rewardsSelector !== null
			? normalizeAndResolveRewardsSelectorVersion(args.rewardsSelector)
			: null;
	const deprecationWarnings: string[] = [];
	const seenDeprecationAliases = new Set<string>();
	const arms = specs.map((spec) => {
		if (isMetarLock) {
			const { presetId } = parseConfigSpec(spec);
			const selectorOpts =
				cliMetarSelectorDefault !== undefined
					? { defaultMetarSelector: cliMetarSelectorDefault }
					: undefined;
			const resolved =
				presetId === "DAILY_LOW"
					? resolveMetarDailyLowReplayConfig(spec, selectorOpts)
					: resolveMetarLockReplayConfig(spec, selectorOpts);
			return {
				spec,
				...resolved,
			};
		}
		if (isRewardsMaker) {
			const resolved = resolveRewardsMakerReplayConfig(spec);
			const rewardsSelector =
				resolved.rewardsSelector ??
				(cliRewardsSelectorVersion
					? { versionId: cliRewardsSelectorVersion }
					: undefined);
			return {
				spec,
				...resolved,
				...(rewardsSelector ? { rewardsSelector } : {}),
			};
		}
		const resolved = resolveReplayConfig(spec);
		if (
			resolved.deprecatedAlias &&
			resolved.profileName &&
			resolved.semver &&
			!seenDeprecationAliases.has(resolved.deprecatedAlias)
		) {
			seenDeprecationAliases.add(resolved.deprecatedAlias);
			deprecationWarnings.push(
				`deprecated preset alias "${resolved.deprecatedAlias}" resolved to "${resolved.profileName}@${resolved.semver}" (read-only alias; migrate callers to "${resolved.profileName}")`,
			);
		}
		const rewardsSelector =
			resolved.rewardsSelector ??
			(cliRewardsSelectorVersion
				? { versionId: cliRewardsSelectorVersion }
				: undefined);
		if (rewardsSelector && !armHasRewardsBand(resolved.config)) {
			throw new Error(
				`arm "${spec}" requires rewardsBand when using --rewards-selector`,
			);
		}
		const cryptoFairMode =
			resolved.cryptoFairMode ?? cliCryptoFairMode ?? undefined;
		if (
			cryptoFairMode !== undefined &&
			(resolved.config as { engineVersion?: unknown }).engineVersion !== "v3"
		) {
			throw new Error(
				`arm "${spec}" requires engineVersion="v3" when using --crypto-fair-mode`,
			);
		}
		return {
			spec,
			...resolved,
			...(rewardsSelector ? { rewardsSelector } : {}),
			...(cryptoFairMode !== undefined ? { cryptoFairMode } : {}),
		};
	});
	const anyRewardsBand =
		!isRewardsMaker &&
		!isMetarLock &&
		arms.some((a) => armHasRewardsBand(a.config));
	const allRewardsBand =
		!isRewardsMaker &&
		!isMetarLock &&
		arms.length > 0 &&
		arms.every((a) => armHasRewardsBand(a.config));
	const anyDailyLowMetar =
		isMetarLock &&
		arms.some(
			(a) =>
				(a.config as { temperatureMode?: unknown }).temperatureMode ===
				"daily_low",
		);
	const allDailyLowMetar =
		isMetarLock &&
		arms.length > 0 &&
		arms.every(
			(a) =>
				(a.config as { temperatureMode?: unknown }).temperatureMode ===
				"daily_low",
		);
	const activePlannerDigest = isRewardsMaker
		? null
		: isMetarLock
			? allDailyLowMetar
				? METAR_LOCK_POST_TROUGH_PLANNER_DIGEST
				: METAR_LOCK_PLANNER_DIGEST
			: anyRewardsBand
				? MARKET_MAKER_REWARDS_PLANNER_DIGEST
				: MARKET_MAKER_PLANNER_DIGEST;

	const scriptDir = path.dirname(fileURLToPath(import.meta.url));
	const repoDir = path.resolve(scriptDir, "../..");
	const sidecarDir = path.join(repoDir, "sidecars/paper-trader");
	const metaScript = path.join(scriptDir, "catalog_replay_meta.py");

	let pythonBin: string | null = null;
	if (hasRoots) {
		pythonBin = resolvePythonBin(args.sidecarPython);
	}

	let meta: CatalogReplayMeta;
	if (args.meta !== null) {
		meta = JSON.parse(readFileSync(args.meta, "utf8")) as CatalogReplayMeta;
	} else {
		const pyArgs = [metaScript, "--roots", args.roots as string];
		if (args.gammaCache) pyArgs.push("--gamma-cache", args.gammaCache);
		if (args.conditionsFile) {
			pyArgs.push("--conditions-file", args.conditionsFile);
		}
		const raw = execFileSync(pythonBin as string, pyArgs, {
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
		});
		meta = JSON.parse(raw) as CatalogReplayMeta;
	}
	if (args.conditionsFile && args.meta !== null) {
		const allow = new Set(loadConditionsFile(args.conditionsFile));
		meta = {
			...meta,
			markets: meta.markets.filter((m) =>
				allow.has(m.conditionId.toLowerCase()),
			),
		};
	}

	const children: ChildProcess[] = [];
	let tempShardDir: string | null = null;
	let shuttingDown = false;
	const stopAllChildren = async (): Promise<void> => {
		await Promise.all(children.map((c) => stopChild(c)));
		children.length = 0;
	};
	const onSignal = (sig: NodeJS.Signals): void => {
		if (shuttingDown) return;
		shuttingDown = true;
		const code = sig === "SIGINT" ? 130 : 143;
		void stopAllChildren().finally(() => {
			if (tempShardDir) {
				try {
					rmSync(tempShardDir, { recursive: true, force: true });
				} catch {
					// Best-effort temp cleanup.
				}
			}
			process.exit(code);
		});
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	try {
		const shardSpecs: { url: string; meta: CatalogReplayMeta }[] = [];
		const extraWarnings: string[] = [...deprecationWarnings];
		if (args.skippedOverBudgetRoots > 0) {
			extraWarnings.push(
				`tape sync skipped ${args.skippedOverBudgetRoots} root(s) due to maxTapeMb budget; replay window is incomplete`,
			);
		}

		if (hasSingleUrl) {
			shardSpecs.push({ url: args.sidecarUrl as string, meta });
		} else if (hasMultiUrl) {
			const rawUrls = (args.sidecarUrls as string).split(",");
			const rawCondFiles = (args.shardConditionsFiles as string).split(",");
			const urls = rawUrls.map((s) => s.trim());
			const condFiles = rawCondFiles.map((s) => s.trim());
			if (urls.some((s) => s === "") || condFiles.some((s) => s === "")) {
				throw new Error(
					"--sidecar-urls and --shard-conditions-files must not contain empty entries",
				);
			}
			if (urls.length === 0 || urls.length !== condFiles.length) {
				throw new Error(
					"--sidecar-urls and --shard-conditions-files must be non-empty lists of equal length",
				);
			}
			const seenUrls = new Set<string>();
			for (const u of urls) {
				const norm = u.replace(/\/+$/, "");
				if (seenUrls.has(norm)) {
					throw new Error(`duplicate URL in --sidecar-urls: ${u}`);
				}
				seenUrls.add(norm);
			}
			const seenConds = new Set<string>();
			const marketsByCond = new Map<
				string,
				CatalogReplayMeta["markets"][number][]
			>();
			for (const m of meta.markets) {
				const ck = m.conditionId.toLowerCase();
				const list = marketsByCond.get(ck) ?? [];
				list.push(m);
				marketsByCond.set(ck, list);
			}
			for (let i = 0; i < urls.length; i++) {
				const conds = loadConditionsFile(condFiles[i] as string);
				const shardMarkets: CatalogReplayMeta["markets"][number][] = [];
				for (const ck of conds) {
					if (seenConds.has(ck)) {
						throw new Error(
							`duplicate conditionId ${ck} across shard conditions files`,
						);
					}
					seenConds.add(ck);
					const matched = marketsByCond.get(ck);
					if (matched) shardMarkets.push(...matched);
				}
				shardSpecs.push({
					url: urls[i] as string,
					meta: { ...meta, markets: shardMarkets },
				});
			}
			for (const ck of marketsByCond.keys()) {
				if (!seenConds.has(ck)) {
					throw new Error(
						`meta.markets conditionId ${ck} is not covered by any shard conditions file`,
					);
				}
			}
		} else {
			const requestedWorkers =
				args.workers ?? Math.min(2, Math.max(1, os.availableParallelism()));
			const plan = planEventShards(meta, requestedWorkers);
			if (plan.exceedsLimit) {
				throw new Error(plan.warning ?? "catalog replay exceeds RSS budget");
			}
			if (plan.warning) extraWarnings.push(plan.warning);
			const useCondFiles = plan.workers > 1 || args.conditionsFile !== null;
			if (plan.workers > 1) {
				tempShardDir = mkdtempSync(
					path.join(os.tmpdir(), "poly-catalog-shards-"),
				);
			}
			const spawnShard = async (
				condFilePath: string | null,
			): Promise<string> => {
				const port = await allocateLoopbackPort();
				const url = `http://127.0.0.1:${port}`;
				const stderrChunks: string[] = [];
				let childError: Error | null = null;
				const env: NodeJS.ProcessEnv = {
					...process.env,
					PAPER_FEED: "catalog",
					PAPER_CATALOG_BOOT_MODE: args.bootMode,
					PAPER_CATALOG_ROOTS: args.roots as string,
					PAPER_CATALOG_STORAGE_OPTIONS: "",
					PAPER_RECORD_URI: "",
				};
				if (condFilePath) {
					env.PAPER_CATALOG_CONDITIONS_FILE = condFilePath;
				} else {
					delete env.PAPER_CATALOG_CONDITIONS_FILE;
					delete env.PAPER_CATALOG_CONDITIONS;
				}
				const c = spawn(
					pythonBin as string,
					[
						"-m",
						"uvicorn",
						"server:app",
						"--host",
						"127.0.0.1",
						"--port",
						String(port),
						"--log-level",
						"warning",
					],
					{
						cwd: sidecarDir,
						env,
						stdio: ["ignore", "ignore", "pipe"],
					},
				);
				children.push(c);
				c.once("error", (err) => {
					childError = err;
				});
				c.stderr?.on("data", (buf: Buffer) => {
					stderrChunks.push(buf.toString("utf8"));
					if (stderrChunks.length > 40) stderrChunks.shift();
				});
				await waitForReady(
					url,
					c,
					() => (childError ? childError.message : stderrChunks.join("")),
					() => childError !== null,
				);
				return url;
			};

			if (!useCondFiles || plan.workers === 1) {
				const url = await spawnShard(args.conditionsFile);
				shardSpecs.push({ url, meta });
			} else {
				const launched = await Promise.all(
					plan.shards.map(async (shard) => {
						const sf = path.join(
							tempShardDir as string,
							`shard-conditions-${shard.index}.json`,
						);
						writeFileExclusive(
							sf,
							`${JSON.stringify({ schemaVersion: 1, conditions: shard.conditions })}\n`,
						);
						const url = await spawnShard(sf);
						return { url, meta: { ...meta, markets: shard.markets } };
					}),
				);
				shardSpecs.push(...launched);
			}
		}

		const firstUrl = (shardSpecs[0] as (typeof shardSpecs)[number]).url;
		let queueMode = "unknown";
		try {
			const vRes = await fetch(`${firstUrl.replace(/\/+$/, "")}/version`);
			if (vRes.ok) {
				const v = (await vRes.json()) as { queueMode?: string };
				if (typeof v.queueMode === "string") queueMode = v.queueMode;
			}
		} catch {
			// Leave queueMode as unknown if /version is unreachable.
		}

		const shardMarketCounts = shardSpecs.map((s) => s.meta.markets.length);
		const totalMarkets = shardMarketCounts.reduce((a, b) => a + b, 0);
		const shardBalances = shardSpecs.map((s, idx) =>
			computeShardStartingBalanceUsdc({
				startingBalanceUsdc: args.startingBalanceUsdc,
				totalMarkets,
				shardMarkets: s.meta.markets.length,
				shardIndex: idx,
				shardMarketCounts,
			}),
		);
		const totalStartingBalanceUsdc = shardBalances.reduce((a, b) => a + b, 0);
		const needsDepthCollapse =
			!isRewardsMaker &&
			!isMetarLock &&
			arms.some(
				(a) =>
					((a.config as MarketMakerConfig).depthCollapsePauseMs ?? 0) > 0 ||
					(a.config as { cycleMode?: unknown }).cycleMode ===
						"logit_oscillator",
			);
		const wallStartMs = Date.now();
		const shardProfiles: CatalogReplayProfile[] = [];
		const shardSidecarProfiles: Record<string, number>[] = [];
		const shardReportsRaw = await Promise.all(
			shardSpecs.map(async (s, idx) => {
				const shardBal = shardBalances[idx] as number;
				if (s.meta.markets.length === 0 && shardBal === 0) {
					return null;
				}
				const client = createHttpCatalogReplayClient(s.url, {
					startingBalanceUsdc: shardBal,
				});
				const shardRep = await runCatalogReplay(
					client,
					s.meta,
					arms,
					{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
					{
						cycleMs: args.cycleMs,
						placeLatencyMs: args.placeLatencyMs,
						cancelLatencyMs: args.cancelLatencyMs,
						frameCheckMs: args.frameCheckMs,
						startingBalanceUsdc: shardBal,
						markoutsMs: DEFAULT_CATALOG_REPLAY_OPTIONS.markoutsMs,
						depthSampleMs: needsDepthCollapse ? 500 : null,
						algorithmId: args.algorithmId,
						bootMode: args.bootMode,
						onProfile: (p) => {
							shardProfiles.push(p);
						},
						...(args.simMerge
							? {
									mergeSim: {
										enabled: true,
										minMergeShares: args.simMergeMinShares,
										safetyBufferShares: args.simMergeBufferShares,
										gasUsdPerMerge: args.simMergeGasUsd,
									},
								}
							: {}),
					},
				);
				try {
					const sp = await (client as CatalogReplayClient).replayProfile?.();
					if (sp) shardSidecarProfiles.push(sp);
				} catch {
					// Profiling is strictly best-effort diagnostics.
				}
				return shardRep;
			}),
		);
		const sumTs = (k: keyof CatalogReplayProfile) =>
			Math.round(shardProfiles.reduce((acc, p) => acc + (p[k] ?? 0), 0));
		const sumPy = (k: string) =>
			shardSidecarProfiles.reduce(
				(acc, p) => acc + (typeof p[k] === "number" ? (p[k] as number) : 0),
				0,
			);
		console.error(
			`[catalog-profile] wallMs=${Date.now() - wallStartMs} shards=${shardSpecs.length} depthSample=${needsDepthCollapse ? 500 : "off"} advCalls=${sumTs("advanceCalls")} advHttpMs=${sumTs("advanceHttpMs")} cmdCalls=${sumTs("commandsCalls")} cmdHttpMs=${sumTs("commandsHttpMs")} jsPlanMs=${sumTs("jsPlanMs")} jsFrameMs=${sumTs("jsFrameCheckMs")} jsBooksMs=${sumTs("jsRecordBooksMs")} interBootSkips=${sumTs("interBootSkips")} pyQueryMs=${Math.round(sumPy("query_s") * 1000)} pyApplyMs=${Math.round(sumPy("apply_deltas_s") * 1000)} pyEngMs=${Math.round(sumPy("engine_run_s") * 1000)} pyEngRuns=${sumPy("engine_run_calls")} pySnaps=${sumPy("ensure_snaps")} pySkips=${sumPy("ensure_skips")} pySnapMs=${Math.round(sumPy("snapshot_s") * 1000)} pyOoMs=${Math.round(sumPy("open_orders_s") * 1000)} pyCpSkips=${sumPy("checkpoint_skips")} pyCpStops=${sumPy("checkpoint_stops")}`,
		);
		const activeReports = shardReportsRaw.filter(
			(r): r is CatalogReplayReport => r !== null,
		);
		const hasActiveHealthDetails = activeReports.some(
			(r) => r.healthDetails !== undefined,
		);
		const hasActiveStitched = activeReports.some(
			(r) =>
				r.health.bootHandoffsSeamless !== undefined ||
				r.healthDetails?.bootMode === "stitched",
		);
		const synthStartMs =
			activeReports.length > 0
				? Math.min(...activeReports.map((r) => r.startMs))
				: (meta.startMs ?? 0);
		const synthEndMs =
			activeReports.length > 0
				? Math.max(...activeReports.map((r) => r.endMs))
				: (meta.endMs ?? 0);
		const shardReports: CatalogReplayReport[] = shardReportsRaw.map((r) => {
			if (r !== null) return r;
			return {
				banner: REPLAY_CHOOSES_NEVER_JUDGES,
				startMs: synthStartMs,
				endMs: synthEndMs,
				cycles: 0,
				warnings: [],
				health: {
					bootChanges: 0,
					tapeGaps: 0,
					feedGapUnknownEvents: 0,
					readErrors: 0,
					instrumentUpdates: 0,
					bookResets: 0,
					stateLostEvents: 0,
					accountFaults: 0,
					placeRefused: 0,
					freeBalanceRejects: 0,
					...(hasActiveStitched
						? {
								bootHandoffsSeamless: 0,
								bootHandoffsGapped: 0,
								bootGapCanceledOrders: 0,
							}
						: {}),
					placeRefusedByReason: {},
					historyTruncated: false,
				},
				...(hasActiveHealthDetails
					? {
							healthDetails: {
								...(hasActiveStitched
									? {
											bootMode: "stitched" as const,
											bootHandoffSeamlessKeys: [],
											bootHandoffGappedKeys: [],
											bootGapCanceledOrders: 0,
										}
									: {}),
								bootChangeKeys: [],
								tapeGapKeys: [],
								globalReadErrors: [],
								shardReadErrors: 0,
							},
						}
					: {}),
				shardStartingBalanceUsdc: 0,
				executionModel: {
					placeLatencyMs: args.placeLatencyMs,
					cancelLatencyMs: args.cancelLatencyMs,
					frameCheckMs: args.frameCheckMs,
				},
				arms: arms.map((arm, armIdx) => ({
					accountId: `catalog-arm-${armIdx}`,
					spec: arm.spec,
					hash: arm.hash,
					result: {
						fills: [],
						markets: [],
						cycles: 0,
						refusedByReason: {},
						postOnlyRejects: 0,
						endMs: synthEndMs,
						plans: 0,
						hedgeCapBound: 0,
						hedgeLotsUnknown: 0,
					},
					feesUsdc: 0,
					makerRebateUsdc: 0,
					finalBalance: {
						cash: 0,
						free: 0,
						locked: 0,
						starting_balance: 0,
					},
					unpricedMarkets: [],
					eventNets: [],
					...(isRewardsMaker || (!isMetarLock && armHasRewardsBand(arm.config))
						? {
								modeledRewardsUsdc: 0,
								modeledGrossRewardsUsdc: 0,
								scoringMinutes: 0,
								quotedMinutes: 0,
								dailyGrossRewardsByUtcDay: {},
							}
						: {}),
					...(args.simMerge
						? {
								simulatedMergesCount: 0,
								simulatedMergedPairs: 0,
								simulatedMergeCostRetiredUsdc: 0,
								simulatedMergeGasUsdc: 0,
								simulatedRecycledUsdc: 0,
							}
						: {}),
					...("rewardsSelector" in arm && arm.rewardsSelector
						? {
								rewardsSelector: {
									version: arm.rewardsSelector.versionId,
									scoringSlotCapUsd:
										arm.rewardsSelector.scoringSlotCapUsd ??
										resolveRewardsRankerVersion(arm.rewardsSelector.versionId)
											?.config.defaultScoringSlotCapUsd ??
										50,
									maxMarkets: arm.rewardsSelector.maxMarkets ?? null,
									evaluations: 0,
									uniqueAdmittedMarkets: 0,
									totalAdmittedMarketMinutes: 0,
									preselectFiltered: 0,
									excludedByReason: {},
								},
							}
						: {}),
					...("metarSelector" in arm && arm.metarSelector
						? {
								metarSelector: {
									version: arm.metarSelector.versionId,
									maxMarkets: arm.metarSelector.maxMarkets ?? null,
									evaluations: 0,
									uniqueAdmittedMarkets: 0,
									totalAdmittedMarketMinutes: 0,
									excludedByReason: {},
								},
							}
						: {}),
				})),
			};
		});
		const merged = mergeCatalogReplayReports(shardReports, {
			startingBalanceUsdc: totalStartingBalanceUsdc,
			meta,
		});
		const report: CatalogReplayReport =
			extraWarnings.length > 0
				? { ...merged, warnings: [...extraWarnings, ...merged.warnings] }
				: merged;

		console.log(REPLAY_CHOOSES_NEVER_JUDGES);
		for (const w of report.warnings) console.log(`WARNING: ${w}`);
		if (isRewardsMaker) {
			console.log(`algorithm: ${args.algorithmId} (planner digest n/a)`);
		} else if (isMetarLock && anyDailyLowMetar && !allDailyLowMetar) {
			console.log(
				`planner digest (mixed-arm metar-lock sweep; daily_low arms use ${METAR_LOCK_POST_TROUGH_PLANNER_DIGEST}; daily_high arms use ${METAR_LOCK_PLANNER_DIGEST})`,
			);
		} else if (isMetarLock && allDailyLowMetar) {
			console.log(
				`planner digest (committed constant, metar-lock daily_low) ${METAR_LOCK_POST_TROUGH_PLANNER_DIGEST}`,
			);
		} else if (isMetarLock) {
			console.log(
				`planner digest (committed constant, metar-lock) ${METAR_LOCK_PLANNER_DIGEST}`,
			);
		} else if (anyRewardsBand && !allRewardsBand) {
			console.log(
				`planner digest (mixed-arm sweep; rewardsBand arms use ${MARKET_MAKER_REWARDS_PLANNER_DIGEST}; sports arms use ${MARKET_MAKER_PLANNER_DIGEST})`,
			);
		} else if (allRewardsBand) {
			console.log(
				`planner digest (committed constant, rewards overlay) ${MARKET_MAKER_REWARDS_PLANNER_DIGEST}`,
			);
		} else {
			console.log(
				`planner digest (committed constant, not recomputed) ${MARKET_MAKER_PLANNER_DIGEST}`,
			);
		}
		console.log(
			`driver: NautilusTrader AccountEngine over PAPER_FEED=catalog (queueMode=${queueMode}); single forward pass (${report.arms.length} arm(s)); cycle ${args.cycleMs} ms; latency place=${args.placeLatencyMs}ms cancel=${args.cancelLatencyMs}ms frameCheck=${args.frameCheckMs}ms; starting balance ${totalStartingBalanceUsdc} USDC; fill timestamps attributed to polling cycle`,
		);
		console.log(`neutral facts: ${CATALOG_NEUTRAL_FACTS.join("; ")}`);
		const fbrPart =
			typeof report.health.freeBalanceRejects === "number"
				? `, freeBalanceRejects ${report.health.freeBalanceRejects}`
				: "";
		const stitchedParts: string[] = [];
		if (typeof report.health.bootHandoffsSeamless === "number") {
			stitchedParts.push(
				`bootHandoffsSeamless ${report.health.bootHandoffsSeamless}`,
			);
		}
		if (typeof report.health.bootHandoffsGapped === "number") {
			stitchedParts.push(
				`bootHandoffsGapped ${report.health.bootHandoffsGapped}`,
			);
		}
		if (typeof report.health.bootGapCanceledOrders === "number") {
			stitchedParts.push(
				`bootGapCanceledOrders ${report.health.bootGapCanceledOrders}`,
			);
		}
		const stitchedPart =
			stitchedParts.length > 0 ? `, ${stitchedParts.join(", ")}` : "";
		console.log(
			`catalog health: bootChanges ${report.health.bootChanges}, tapeGaps ${report.health.tapeGaps}, feedGapUnknownEvents ${report.health.feedGapUnknownEvents}, readErrors ${report.health.readErrors}, instrumentUpdates ${report.health.instrumentUpdates}, bookResets ${report.health.bookResets}, stateLostEvents ${report.health.stateLostEvents}, accountFaults ${report.health.accountFaults}, placeRefused ${report.health.placeRefused}${fbrPart}${stitchedPart} ${JSON.stringify(report.health.placeRefusedByReason)}`,
		);
		if (typeof report.health.gammaRefreshOk === "boolean") {
			console.log(
				`gamma refresh: ok=${report.health.gammaRefreshOk} errors=${report.health.gammaRefreshErrors ?? 0}`,
			);
		}

		for (const [i, arm] of report.arms.entries()) {
			const cfg =
				isRewardsMaker || isMetarLock
					? undefined
					: (arms[i]?.config as MarketMakerConfig | undefined);
			printArm(arm, cfg, isRewardsMaker, isMetarLock);
		}

		if (report.arms.length >= 2) {
			const base = report.arms[0] as CatalogArmResult;
			for (let i = 1; i < report.arms.length; i++) {
				const vs = report.arms[i] as CatalogArmResult;
				console.log(
					`\nper event: ${base.spec} | ${vs.spec} | diff (net USDC; fills; settled/markets)`,
				);
				for (const v of vs.eventNets) {
					const r = base.eventNets.find((x) => x.eventSlug === v.eventSlug);
					if (r) {
						const rNet = Number.isFinite(r.net) ? r.net.toFixed(2) : "NaN";
						const vNet = Number.isFinite(v.net) ? v.net.toFixed(2) : "NaN";
						const diff =
							Number.isFinite(v.net) && Number.isFinite(r.net)
								? (v.net - r.net).toFixed(2)
								: "NaN";
						console.log(
							`  ${v.eventSlug.slice(0, 34)}  ${rNet} (${r.fills}f ${r.settledMarkets}/${r.markets}) | ${vNet} (${v.fills}f ${v.settledMarkets}/${v.markets}) | ${diff}`,
						);
					}
				}
				const refPriced = base.eventNets.filter((e) => Number.isFinite(e.net));
				const vsPriced = vs.eventNets.filter((e) => Number.isFinite(e.net));
				const d = pairedDifference(refPriced, vsPriced);
				const settledTotal = vsPriced.reduce((a, e) => a + e.settledMarkets, 0);
				console.log(
					`\npaired ${vs.spec} minus ${base.spec}: net per event n ${d.n} mean ${d.mean.toFixed(3)} USDC t ${d.t.toFixed(2)}; events with no fill in either arm ${d.noFillEvents}. ${d.n < 50 ? "n < 50: DIRECTION ONLY, no size" : ""} Settled markets in the versus arm: ${settledTotal}; the rest are marks, not results. (${REPLAY_CHOOSES_NEVER_JUDGES})`,
				);
			}
		}
		if (args.jsonOut !== null) {
			const jsonPayload = buildCatalogReplayJson(report, {
				queueMode,
				cycleMs: args.cycleMs,
				startingBalanceUsdc: totalStartingBalanceUsdc,
				executionModel: {
					placeLatencyMs: args.placeLatencyMs,
					cancelLatencyMs: args.cancelLatencyMs,
					frameCheckMs: args.frameCheckMs,
				},
				plannerDigest: activePlannerDigest,
			});
			writeCatalogReplayJsonAtomic(args.jsonOut, jsonPayload);
		}
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await stopAllChildren();
		if (tempShardDir) {
			try {
				rmSync(tempShardDir, { recursive: true, force: true });
			} catch {
				// Best-effort temp cleanup.
			}
		}
	}
}

function resolveEntryPath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

const isEntrypoint =
	process.argv[1] !== undefined &&
	resolveEntryPath(process.argv[1]) ===
		resolveEntryPath(fileURLToPath(import.meta.url));
if (isEntrypoint) {
	main().catch((e: unknown) => {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	});
}
