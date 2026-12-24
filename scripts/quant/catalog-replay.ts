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
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashCanonical } from "../../app/src/features/algorithms/contract";
import { MarketMakerConfigSchema } from "../../app/src/features/algorithms/market-maker/definition";
import {
	type MarketMakerConfig,
	marketMakerGameStateKey,
	planTwoSidedQuotes,
} from "../../app/src/features/algorithms/market-maker/planner/plan";
import { getMarketMakerPreset } from "../../app/src/features/algorithms/market-maker/presets";
import { MARKET_MAKER_PLANNER_DIGEST } from "../../app/src/features/algorithms/market-maker/runtime/planner-digest";
import {
	type CatalogArmResult,
	type CatalogReplayMeta,
	type CatalogReplayReport,
	createHttpCatalogReplayClient,
	DEFAULT_CATALOG_REPLAY_OPTIONS,
	REPLAY_CHOOSES_NEVER_JUDGES,
	runCatalogReplay,
} from "./catalog-replay-lib";
import {
	mean,
	pairedDifference,
	pairingLine,
	parseConfigSpec,
} from "./planner-replay-lib";

const CATALOG_NEUTRAL_FACTS = Object.freeze([
	"account.foreignExposure = [] (no other algorithm in the replay)",
	"game.requiresLivePeriod / openingLive left unset; period = null and no score is known",
	"metadata.minOrderUsdc comes from tape info (else null, planner floor $1); feeRateBps comes from BinaryOption.maker_fee * 10_000",
]);

interface Args {
	sidecarUrl: string | null;
	roots: string | null;
	meta: string | null;
	gammaCache: string | null;
	config: string | null;
	versus: string | null;
	cycleMs: number;
	startingBalanceUsdc: number;
	sidecarPython: string | null;
	jsonOut: string | null;
}

export function parseArgs(argv: readonly string[]): Args {
	const a: Args = {
		sidecarUrl: null,
		roots: null,
		meta: null,
		gammaCache: null,
		config: null,
		versus: null,
		cycleMs: DEFAULT_CATALOG_REPLAY_OPTIONS.cycleMs,
		startingBalanceUsdc: DEFAULT_CATALOG_REPLAY_OPTIONS.startingBalanceUsdc,
		sidecarPython: null,
		jsonOut: null,
	};
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		const v = (): string => {
			const x = argv[++i];
			if (x === undefined) throw new Error(`${k} needs a value`);
			return x;
		};
		if (k === "--sidecar-url") a.sidecarUrl = v();
		else if (k === "--roots") a.roots = v();
		else if (k === "--meta") a.meta = v();
		else if (k === "--gamma-cache") a.gammaCache = v();
		else if (k === "--config") a.config = v();
		else if (k === "--versus") a.versus = v();
		else if (k === "--cycle-ms") a.cycleMs = Number(v());
		else if (k === "--starting-balance-usdc")
			a.startingBalanceUsdc = Number(v());
		else if (k === "--sidecar-python") a.sidecarPython = v();
		else if (k === "--json-out") a.jsonOut = v();
		else throw new Error(`unknown argument ${k}`);
	}
	if (a.jsonOut !== null && a.jsonOut.trim() === "") {
		throw new Error("--json-out must be a non-empty file path");
	}
	return a;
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
	readonly feesUsdc: number | null;
	readonly makerRebateUsdc: number | null;
	readonly finalBalance: CatalogArmResult["finalBalance"];
	readonly marketsWithFills: number;
	readonly settledMarkets: number;
	readonly totalMarkets: number;
	readonly settledNetUsdc: number | null;
	readonly unsettledMarkets: number;
	readonly markout60sMeanCents: number | null;
	readonly markout300sMeanCents: number | null;
	readonly eventNets: readonly Record<string, unknown>[];
	readonly markets: readonly Record<string, unknown>[];
}

export interface CatalogReplayJsonOutput {
	readonly schemaVersion: 1;
	readonly note: typeof REPLAY_CHOOSES_NEVER_JUDGES;
	readonly plannerDigest: string;
	readonly queueMode: string;
	readonly cycleMs: number;
	readonly startingBalanceUsdc: number;
	readonly warnings: readonly string[];
	readonly health: CatalogReplayReport["health"];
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
		plannerDigest?: string;
	},
): CatalogReplayJsonOutput {
	const raw = {
		schemaVersion: 1 as const,
		note: REPLAY_CHOOSES_NEVER_JUDGES,
		plannerDigest: context.plannerDigest ?? MARKET_MAKER_PLANNER_DIGEST,
		queueMode: context.queueMode,
		cycleMs: context.cycleMs,
		startingBalanceUsdc: context.startingBalanceUsdc,
		warnings: [...report.warnings],
		health: report.health,
		arms: report.arms.map((arm) => {
			const r = arm.result;
			const m60 = r.fills
				.map((f) => f.markoutCents[0])
				.filter((x): x is number => x !== null && x !== undefined);
			const m300 = r.fills
				.map((f) => f.markoutCents[1])
				.filter((x): x is number => x !== null && x !== undefined);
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
				feesUsdc: arm.feesUsdc,
				makerRebateUsdc: arm.makerRebateUsdc,
				finalBalance: arm.finalBalance,
				marketsWithFills: r.markets.filter((m) => m.fills > 0).length,
				settledMarkets: settled.length,
				totalMarkets: r.markets.length,
				settledNetUsdc: settledNet,
				unsettledMarkets: r.markets.length - settled.length,
				markout60sMeanCents: m60.length > 0 ? mean(m60) : null,
				markout300sMeanCents: m300.length > 0 ? mean(m300) : null,
				eventNets: arm.eventNets,
				markets: r.markets,
			};
		}),
	};
	return sanitizeJsonValue(raw) as CatalogReplayJsonOutput;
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
		writeFileSync(
			tmp,
			`${JSON.stringify(sanitizeJsonValue(payload), null, 2)}\n`,
			{ encoding: "utf8", flag: "wx" },
		);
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

function resolveConfig(spec: string): {
	config: MarketMakerConfig;
	hash: string;
	overrides: Record<string, unknown>;
} {
	const { presetId, overrides } = parseConfigSpec(spec);
	const preset = getMarketMakerPreset(presetId);
	if (!preset) {
		throw new Error(`no preset "${presetId}" in market-maker/presets.ts`);
	}
	const parsed = MarketMakerConfigSchema.parse({
		...preset.config,
		...overrides,
	});
	return {
		config: parsed as MarketMakerConfig,
		hash: hashCanonical(parsed),
		overrides,
	};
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

function printArm(arm: CatalogArmResult): void {
	const r = arm.result;
	console.log(`\n=== config ${arm.spec}  ${arm.hash}  (${arm.accountId})`);
	console.log(
		`-- cycles ${r.cycles}  post-only/admission rejects ${r.postOnlyRejects}  plan reasons ${JSON.stringify(r.refusedByReason)}`,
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
		console.log(
			`  balance cash ${arm.finalBalance.cash.toFixed(4)} free ${(arm.finalBalance.free ?? arm.finalBalance.cash).toFixed(4)} locked ${(arm.finalBalance.locked ?? 0).toFixed(4)} fees ${arm.feesUsdc.toFixed(4)} rebates ${arm.makerRebateUsdc.toFixed(4)} USDC`,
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
	if (arm.spec.includes("hedgeCapBasis")) {
		console.log(
			`\nhedge-cap ${arm.spec}: hedgeCapBound ${r.hedgeCapBound} of ${r.plans} plans (${r.plans > 0 ? ((100 * r.hedgeCapBound) / r.plans).toFixed(1) : "0.0"}%), hedgeLotsUnknown ${r.hedgeLotsUnknown}; SIMULATED LOTS (Nautilus fills), not production's`,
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
	if ((args.sidecarUrl === null) === (args.roots === null)) {
		throw new Error("provide exactly one of --sidecar-url or --roots");
	}
	if (args.sidecarUrl !== null && args.meta === null) {
		throw new Error("--meta <file> is required when using --sidecar-url");
	}
	if (args.meta !== null && args.gammaCache !== null) {
		throw new Error("--gamma-cache cannot be combined with --meta");
	}
	if (
		!Number.isFinite(args.cycleMs) ||
		!Number.isInteger(args.cycleMs) ||
		args.cycleMs < 1
	) {
		throw new Error("--cycle-ms must be a positive integer >= 1");
	}
	if (
		!(args.startingBalanceUsdc > 0) ||
		!Number.isFinite(args.startingBalanceUsdc)
	) {
		throw new Error("--starting-balance-usdc must be a positive number");
	}

	const versusArms = (args.versus ?? "")
		.split(";")
		.map((x) => x.trim())
		.filter((x) => x !== "");
	const specs = [args.config, ...versusArms];
	const arms = specs.map((spec) => ({ spec, ...resolveConfig(spec) }));

	const scriptDir = path.dirname(fileURLToPath(import.meta.url));
	const repoDir = path.resolve(scriptDir, "../..");
	const sidecarDir = path.join(repoDir, "sidecars/paper-trader");
	const metaScript = path.join(scriptDir, "catalog_replay_meta.py");

	let pythonBin: string | null = null;
	if (args.roots !== null) {
		pythonBin = resolvePythonBin(args.sidecarPython);
	}

	let meta: CatalogReplayMeta;
	if (args.meta !== null) {
		meta = JSON.parse(readFileSync(args.meta, "utf8")) as CatalogReplayMeta;
	} else {
		const pyArgs = [metaScript, "--roots", args.roots as string];
		if (args.gammaCache) pyArgs.push("--gamma-cache", args.gammaCache);
		const raw = execFileSync(pythonBin as string, pyArgs, {
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
		});
		meta = JSON.parse(raw) as CatalogReplayMeta;
	}

	let child: ChildProcess | null = null;
	let childError: Error | null = null;
	let sidecarUrl = args.sidecarUrl ?? "";
	let shuttingDown = false;
	const onSignal = (sig: NodeJS.Signals): void => {
		if (shuttingDown) return;
		shuttingDown = true;
		const code = sig === "SIGINT" ? 130 : 143;
		if (child) {
			void stopChild(child).finally(() => process.exit(code));
		} else {
			process.exit(code);
		}
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	try {
		if (args.roots !== null) {
			const port = await allocateLoopbackPort();
			sidecarUrl = `http://127.0.0.1:${port}`;
			const stderrChunks: string[] = [];
			child = spawn(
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
					env: {
						...process.env,
						PAPER_FEED: "catalog",
						PAPER_CATALOG_ROOTS: args.roots,
						PAPER_CATALOG_STORAGE_OPTIONS: "",
						PAPER_RECORD_URI: "",
					},
					stdio: ["ignore", "ignore", "pipe"],
				},
			);
			child.once("error", (err) => {
				childError = err;
			});
			child.stderr?.on("data", (buf: Buffer) => {
				stderrChunks.push(buf.toString("utf8"));
				if (stderrChunks.length > 40) stderrChunks.shift();
			});
			await waitForReady(
				sidecarUrl,
				child,
				() => {
					if (childError) return childError.message;
					return stderrChunks.join("");
				},
				() => childError !== null,
			);
		}

		let queueMode = "unknown";
		try {
			const vRes = await fetch(`${sidecarUrl.replace(/\/+$/, "")}/version`);
			if (vRes.ok) {
				const v = (await vRes.json()) as { queueMode?: string };
				if (typeof v.queueMode === "string") queueMode = v.queueMode;
			}
		} catch {
			// Leave queueMode as unknown if /version is unreachable.
		}

		const client = createHttpCatalogReplayClient(sidecarUrl, {
			startingBalanceUsdc: args.startingBalanceUsdc,
		});
		const report = await runCatalogReplay(
			client,
			meta,
			arms,
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: args.cycleMs,
				startingBalanceUsdc: args.startingBalanceUsdc,
				markoutsMs: DEFAULT_CATALOG_REPLAY_OPTIONS.markoutsMs,
			},
		);

		console.log(REPLAY_CHOOSES_NEVER_JUDGES);
		for (const w of report.warnings) console.log(`WARNING: ${w}`);
		console.log(
			`planner digest (committed constant, not recomputed) ${MARKET_MAKER_PLANNER_DIGEST}`,
		);
		console.log(
			`driver: NautilusTrader AccountEngine over PAPER_FEED=catalog (queueMode=${queueMode}); single forward pass (${report.arms.length} arm(s)); cycle ${args.cycleMs} ms; starting balance ${args.startingBalanceUsdc} USDC; fill timestamps attributed to polling cycle`,
		);
		console.log(`neutral facts: ${CATALOG_NEUTRAL_FACTS.join("; ")}`);
		console.log(
			`catalog health: bootChanges ${report.health.bootChanges}, tapeGaps ${report.health.tapeGaps}, feedGapUnknownEvents ${report.health.feedGapUnknownEvents}, readErrors ${report.health.readErrors}, instrumentUpdates ${report.health.instrumentUpdates}, bookResets ${report.health.bookResets}, stateLostEvents ${report.health.stateLostEvents}, accountFaults ${report.health.accountFaults}, placeRefused ${report.health.placeRefused} ${JSON.stringify(report.health.placeRefusedByReason)}`,
		);

		for (const arm of report.arms) printArm(arm);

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
				startingBalanceUsdc: args.startingBalanceUsdc,
			});
			writeCatalogReplayJsonAtomic(args.jsonOut, jsonPayload);
		}
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		if (child) await stopChild(child);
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
