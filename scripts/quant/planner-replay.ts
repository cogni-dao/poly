#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Planner replay CLI (task.1791071211, story.5055): runs the real
 * `planTwoSidedQuotes` over recorded live frames and prints per-fill markout
 * and net per market for a named config, or two configs side by side.
 *
 *   pnpm exec tsx scripts/quant/planner-replay.ts \
 *     --capture /path/to/captures --config R --versus R,velocityPauseCents=20
 *   ... --config R,inventoryCapShares=5 --fills fills.json   (calibration against real fills; fills.json is the
 *       `data` array of the public Data API /v2/activity for the production maker wallet, saved with curl)
 *   ... --versus "R,a=1;R,b=2" --delete-captures   (several arms in one pass, base replayed once; each capture file
 *       is deleted after every arm has replayed it, so a runner with little disk holds one capture at a time)
 *
 *   ... --delete-captures --save-runs runs.json      (a wave: replay these captures, keep their results, print no report)
 *   ... --delete-captures --load-runs runs.json      (the last wave: add the saved results, print the one report)
 *       A small runner converts a batch of captures at a time (planner-replay-tape.py --wave-mb) and carries
 *       only results between waves; see planner-replay-runs.ts.
 *
 * Output is stdout only. It writes no hub item, touches no config, places no order.
 * A replay may CHOOSE an experiment; it NEVER JUDGES a preset (poly-algo-experiments).
 */

import { execFileSync } from "node:child_process";
import {
	createReadStream,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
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
	CALIBRATION_MIN_REAL_FILLS,
	type Capture,
	type CaptureHeader,
	calibrate,
	DEFAULT_REPLAY_OPTIONS,
	type EventNet,
	eventNet,
	finishCapture,
	type MarketResult,
	mean,
	NEUTRAL_FACTS,
	pairedDifference,
	pairingStats,
	parseCaptureLine,
	parseConfigSpec,
	type RealFill,
	type ReplayEvent,
	type ReplayResult,
	realFillsFromActivity,
	realFillsInWindows,
	replayWarnings,
	runReplay,
} from "./planner-replay-lib";
import { loadRuns, runsKey, saveRuns } from "./planner-replay-runs";

const LABEL = "REPLAY: CHOOSES AN EXPERIMENT, NEVER JUDGES A PRESET";

interface Args {
	capture: string[];
	config: string | null;
	versus: string | null;
	cycleMs: number;
	placeLatencyMs: number;
	fills: string | null;
	deleteCaptures: boolean;
	saveRuns: string | null;
	loadRuns: string | null;
}

function parseArgs(argv: readonly string[]): Args {
	const a: Args = {
		capture: [],
		config: null,
		versus: null,
		cycleMs: DEFAULT_REPLAY_OPTIONS.cycleMs,
		placeLatencyMs: DEFAULT_REPLAY_OPTIONS.placeLatencyMs,
		fills: null,
		deleteCaptures: false,
		saveRuns: null,
		loadRuns: null,
	};
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		const v = (): string => {
			const x = argv[++i];
			if (x === undefined) throw new Error(`${k} needs a value`);
			return x;
		};
		if (k === "--capture") a.capture.push(v());
		else if (k === "--config") a.config = v();
		else if (k === "--versus") a.versus = v();
		else if (k === "--cycle-ms") a.cycleMs = Number(v());
		else if (k === "--place-latency-ms") a.placeLatencyMs = Number(v());
		else if (k === "--fills") a.fills = v();
		else if (k === "--delete-captures") a.deleteCaptures = true;
		else if (k === "--save-runs") a.saveRuns = v();
		else if (k === "--load-runs") a.loadRuns = v();
		else throw new Error(`unknown argument ${k}`);
	}
	return a;
}

export function resolveConfig(spec: string): {
	config: MarketMakerConfig;
	hash: string;
} {
	const { presetId, overrides } = parseConfigSpec(spec);
	const preset = getMarketMakerPreset(presetId);
	if (!preset)
		throw new Error(`no preset "${presetId}" in market-maker/presets.ts`);
	const parsed = MarketMakerConfigSchema.parse({
		...preset.config,
		...overrides,
	});
	return { config: parsed as MarketMakerConfig, hash: hashCanonical(parsed) };
}

async function readCapture(file: string): Promise<Capture> {
	let header: CaptureHeader | null = null;
	const events: ReplayEvent[] = [];
	const rl = createInterface({
		input: createReadStream(file),
		crlfDelay: Infinity,
	});
	for await (const line of rl) {
		if (line === "") continue;
		const r = parseCaptureLine(line);
		if (r.header) header = r.header;
		for (const e of r.events) events.push(e);
	}
	if (!header) throw new Error(`${file}: no header record`);
	return finishCapture(header, events);
}

function expandCaptures(inputs: readonly string[]): string[] {
	const out: string[] = [];
	for (const p of inputs) {
		if (!statSync(p).isDirectory()) {
			out.push(p);
			continue;
		}
		for (const f of readdirSync(p).sort())
			if (f.endsWith(".jsonl")) out.push(path.join(p, f));
	}
	return out;
}

const f2 = (x: number | null): string =>
	x === null ? "  None" : x.toFixed(2).padStart(6);

function printRun(
	name: string,
	hash: string,
	results: { slug: string; r: ReplayResult }[],
): void {
	console.log(`\n=== config ${name}  ${hash}`);
	for (const { slug, r } of results) {
		console.log(
			`\n-- ${slug}  cycles ${r.cycles}  post-only rejects ${r.postOnlyRejects}  plan reasons ${JSON.stringify(r.refusedByReason)}`,
		);
		for (const f of r.fills)
			console.log(
				`  fill ${new Date(f.t).toISOString().slice(11, 19)}Z ${f.tokenId.slice(-6)} @${f.price.toFixed(3)} x${f.shares.toFixed(2)} queue ${f.queueAheadAtPlacement.toFixed(0)} | markout c/sh 60s ${f2(f.markoutCents[0] ?? null)} 300s ${f2(f.markoutCents[1] ?? null)}`,
			);
		for (const m of r.markets)
			console.log(
				`  market ${m.slug.slice(0, 40)} fills ${m.fills} cost ${m.costUsdc.toFixed(2)} value ${m.valueUsdc.toFixed(2)} net ${m.netUsdc.toFixed(2)} USDC held [${m.held.map((h) => `${h.outcome} ${h.shares.toFixed(1)}sh @${(h.costUsdc / h.shares).toFixed(3)}`).join("; ") || "none"}] ${m.settled ? "SETTLED" : "UNSETTLED (marked to last mid)"}`,
			);
	}
	const all = results.flatMap((x) => x.r.fills);
	const m60 = all
		.map((f) => f.markoutCents[0])
		.filter((x): x is number => x !== null && x !== undefined);
	const m300 = all
		.map((f) => f.markoutCents[1])
		.filter((x): x is number => x !== null && x !== undefined);
	const markets = results.flatMap((x) => x.r.markets);
	const settled = markets.filter((m) => m.settled);
	const plans = results.reduce((a, x) => a + x.r.plans, 0);
	const bound = results.reduce((a, x) => a + x.r.hedgeCapBound, 0);
	const lotsUnknown = results.reduce((a, x) => a + x.r.hedgeLotsUnknown, 0);
	if (name.includes("hedgeCapBasis"))
		console.log(
			`\nhedge-cap ${name}: hedgeCapBound ${bound} of ${plans} plans (${plans > 0 ? ((100 * bound) / plans).toFixed(1) : "0.0"}%), hedgeLotsUnknown ${lotsUnknown}; SIMULATED LOTS (the replay's own fills), not production's`,
		);
	console.log(
		`\nsummary ${name}: fills ${all.length}; markout 60s mean ${mean(m60).toFixed(2)} c/sh (n ${m60.length}); 300s mean ${mean(m300).toFixed(2)} c/sh (n ${m300.length}); markets with fills ${markets.filter((m) => m.fills > 0).length}; settled ${settled.length} net ${settled.reduce((a, m) => a + m.netUsdc, 0).toFixed(2)} USDC; unsettled ${markets.length - settled.length} (mark, not a result)`,
	);
	// Reads, never judges: stdout only (REPLAY_CHOOSES_NEVER_JUDGES). Under 10 markets with fills is unreadable, the experiment board's floor.
	const pairLine = (label: string, ms: readonly MarketResult[]): string => {
		const p = pairingStats(ms);
		const fills = ms.reduce((a, m) => a + m.fills, 0);
		return `summary-pairing${label} ${name}: both-outcomes markets ${p.marketsPaired} of ${p.marketsWithFills} with fills (${p.bothOutcomesPct.toFixed(1)}%), n ${p.marketsWithFills} markets, ${fills} fills${p.marketsWithFills < 10 ? " UNREADABLE (under 10 markets with fills)" : ""}; matched-share ${p.matchedSharePct.toFixed(1)}% (${p.matchedShares.toFixed(1)} of ${p.heldShares.toFixed(1)} held shares); median pair cost ${p.medianPairCost === null ? "n/a (no market paired)" : p.medianPairCost.toFixed(4)} (whole-token VWAP, simulated lots, includes unmatched lots)`;
	};
	console.log(pairLine("", markets));
	console.log(pairLine("-settled", settled));
}

function plannerTreeState(): string {
	// The committed digest constant does not prove the tree that ran; ask git.
	try {
		const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			encoding: "utf8",
		}).trim();
		const head = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
		const dirty = execFileSync(
			"git",
			[
				"status",
				"--porcelain",
				"--",
				"app/src/features/algorithms/market-maker/planner",
				"app/src/features/algorithms/selectors/market-ranker/rules",
			],
			{ cwd: root, encoding: "utf8" },
		).trim();
		return dirty === ""
			? `planner and ranker-rule files unmodified at HEAD ${head}`
			: `MISMATCH: planner or ranker-rule files MODIFIED vs HEAD ${head}: ${dirty.split("\n").join("; ")}`;
	} catch {
		return "git unavailable: tree state UNKNOWN";
	}
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const files = expandCaptures(args.capture);
	if (!args.config)
		throw new Error("--config <presetId>[,key=value...] is required");
	if (files.length === 0 && !args.loadRuns)
		throw new Error("--capture <file|dir> is required");
	if (!(args.placeLatencyMs >= 0))
		throw new Error("--place-latency-ms must be zero or positive");
	if (!(args.cycleMs > 0))
		throw new Error("--cycle-ms must be a positive number");
	const options = {
		...DEFAULT_REPLAY_OPTIONS,
		cycleMs: args.cycleMs,
		placeLatencyMs: args.placeLatencyMs,
	};
	// `--versus` takes one arm, or several joined by ";" (a config spec holds no ";").
	const versusArms = (args.versus ?? "")
		.split(";")
		.map((x) => x.trim())
		.filter((x) => x !== "");
	const specs = [args.config, ...versusArms];
	const resolved = specs.map((s) => ({ spec: s, ...resolveConfig(s) }));
	const warnings = resolved.flatMap((c) =>
		replayWarnings(c.spec, c.config, parseConfigSpec(c.spec).overrides),
	);
	// A later wave (--load-runs) continues one report; the first wave printed the preamble.
	if (!args.loadRuns) {
		console.log(LABEL);
		for (const w of warnings) console.log(`WARNING: ${w}`);
		console.log(
			`planner digest (committed constant, not recomputed) ${MARKET_MAKER_PLANNER_DIGEST}; ${plannerTreeState()}`,
		);
		console.log(
			`fill model: queue-behind (queuesim arm B) plus partial fills; replay clock = capture recvMs; cycle ${options.cycleMs} ms, place latency ${options.placeLatencyMs} ms, cancel latency 0, order refresh ${options.orderRefreshMs} ms (queuesim used 60 s), quiet books re-stamped each cycle (production heartbeat 2.5 s), takes not simulated, maker fee 0`,
		);
		console.log(`neutral facts: ${NEUTRAL_FACTS.join("; ")}`);
		console.log(
			"unmodelled: market ranker, maxMarkets, assignment guards, lane session lifecycle (not_live_at_start), stale-bids eager cancel timing",
		);
		console.log(
			"biases: queue never improves from cancels ahead (pessimistic); a BUY print on a token also presses its complement at 1-q as in queuesim, which counts an ask-lift as a mint-match (optimistic); our orders never move the book (optimistic); cancel latency 0 against production's measured 93 ms p95 (optimistic); fixed cycle vs production's event-driven planning (either way); captures are 15-60 min windows so most markets are UNSETTLED marks",
		);
	}

	const key = runsKey(
		resolved.map((c) => c.spec),
		options,
	);
	const runs: { slug: string; r: ReplayResult; header: CaptureHeader }[][] =
		args.loadRuns ? loadRuns(args.loadRuns, key) : resolved.map(() => []);
	if (runs.length !== resolved.length)
		throw new Error(
			`${args.loadRuns}: results for ${runs.length} arms, expected ${resolved.length}`,
		);
	for (const file of files) {
		const cap = await readCapture(file);
		for (const [i, c] of resolved.entries())
			runs[i]?.push({
				slug: cap.header.eventSlug,
				r: runReplay(
					cap,
					c.config,
					{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
					options,
				),
				header: cap.header,
			});
		console.log(
			`replayed ${path.basename(file)} (${cap.events.length} events)`,
		);
		// Every arm has replayed this capture; nothing reads it again.
		if (args.deleteCaptures) rmSync(file);
	}
	if (args.saveRuns) {
		// Not the last wave: keep the results, print no report.
		saveRuns(args.saveRuns, key, runs);
		console.log(
			`saved ${runs[0]?.length ?? 0} capture results to ${path.basename(args.saveRuns)}`,
		);
		return;
	}
	for (const [i, c] of resolved.entries())
		printRun(c.spec, c.hash, runs[i] as { slug: string; r: ReplayResult }[]);

	if (resolved.length >= 2) {
		// Segments of one event (a -b continuation shares the event slug) sum into one event; a no-fill event counts 0.
		const nets = runs.map((rs) => {
			const byEvent = new Map<string, EventNet>();
			for (const x of rs) {
				const n = eventNet(x.slug, x.r);
				const prev = byEvent.get(x.slug);
				byEvent.set(
					x.slug,
					prev
						? {
								...n,
								net: prev.net + n.net,
								settledMarkets: prev.settledMarkets + n.settledMarkets,
								markets: prev.markets + n.markets,
								fills: prev.fills + n.fills,
							}
						: n,
				);
			}
			return [...byEvent.values()];
		});
		const refNets = nets[0] as EventNet[];
		// One block per versus arm, each against the base; with one arm the output is what it always was.
		for (let vi = 1; vi < resolved.length; vi++) {
			const vsNets = nets[vi] as EventNet[];
			console.log(
				`\nper event: ${resolved[0]?.spec} | ${resolved[vi]?.spec} | diff (net USDC; fills; settled/markets)`,
			);
			for (const v of vsNets) {
				const r = refNets.find((x) => x.eventSlug === v.eventSlug);
				if (r)
					console.log(
						`  ${v.eventSlug.slice(0, 34)}  ${r.net.toFixed(2)} (${r.fills}f ${r.settledMarkets}/${r.markets}) | ${v.net.toFixed(2)} (${v.fills}f ${v.settledMarkets}/${v.markets}) | ${(v.net - r.net).toFixed(2)}`,
					);
			}
			const d = pairedDifference(refNets, vsNets);
			const settledTotal = vsNets.reduce((a, e) => a + e.settledMarkets, 0);
			console.log(
				`\npaired ${resolved[vi]?.spec} minus ${resolved[0]?.spec}: net per event n ${d.n} mean ${d.mean.toFixed(3)} USDC t ${d.t.toFixed(2)}; events with no fill in either arm ${d.noFillEvents}. ${d.n < 50 ? "n < 50: DIRECTION ONLY, no size" : ""} Settled markets in the versus arm: ${settledTotal}; the rest are marks, not results. (${LABEL})`,
			);
		}
	}

	if (args.fills) {
		const real: RealFill[] = realFillsFromActivity(
			JSON.parse(readFileSync(args.fills, "utf8")) as Record<string, unknown>[],
		);
		const inCaptured = realFillsInWindows(
			real,
			(runs[0] ?? []).map((x) => ({
				tokenIds: x.header.markets.flatMap((m) => [...m.tokenIds]),
				startMs: x.header.startedAtMs,
				endMs: x.r.endMs,
			})),
		);
		const replayFills = (runs[0] ?? []).flatMap((x) => x.r.fills);
		const rep = calibrate(inCaptured, replayFills, 0.01);
		console.log(
			`\nCALIBRATION (recall only) vs production real BUY fills, replay config ${resolved[0]?.spec}; the replay config must be the config production held at those fills`,
		);
		console.log(
			`  real fills in captured legs ${rep.realInCaptured}; replay fills ${rep.replayFills}; recall ${rep.recallHits}/${rep.realInCaptured} = ${rep.recall.toFixed(2)} (95% ${rep.recallInterval[0].toFixed(2)}..${rep.recallInterval[1].toFixed(2)}); window +/-30 s and +/-1 tick`,
		);
		console.log(
			rep.underpowered
				? `  UNDERPOWERED: ${rep.realInCaptured} real fills is under ${CALIBRATION_MIN_REAL_FILLS}; no tolerance can pass or fail; the replay ranks experiments by direction only, never by size. About 4 h of production-quoted captured legs (~6 fills an hour) would reach 20.`
				: "  powered: 20 or more real fills; compare markout and net per market on the shared markets by hand on the item",
		);
		if (rep.recall < 0.5 && !rep.underpowered)
			console.log("  CALIBRATION FAILED: recall under 0.5");
	}
}

main().catch((e: unknown) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
