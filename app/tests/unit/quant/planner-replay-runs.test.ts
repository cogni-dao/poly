// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// task.1791071242: waves carry replay RESULTS between processes, never captures. Hand-built frames
// prove arithmetic and code paths only, never venue behaviour. No result uses them.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type PlanFn,
	pairingLine,
	pairingStats,
	parseCaptureText,
	type ReplayOptions,
	runReplay,
} from "../../../../scripts/quant/planner-replay-lib";
import {
	type ArmRun,
	loadRuns,
	runsKey,
	saveRuns,
} from "../../../../scripts/quant/planner-replay-runs";
import type { MarketMakerConfig } from "../../../src/features/algorithms/market-maker/planner/plan";
import {
	type MarketMakerInput,
	type MarketMakerPlan,
	marketMakerGameStateKey,
} from "../../../src/features/algorithms/market-maker/planner/plan";
import { MARKET_MAKER_REFERENCE_CONFIG } from "../../../src/features/algorithms/market-maker/presets";

const SCRIPT = join(__dirname, "../../../../scripts/quant/planner-replay.ts");
const REPO = join(__dirname, "../../../..");
const CFG = MARKET_MAKER_REFERENCE_CONFIG as MarketMakerConfig;
const OPTS: ReplayOptions = {
	cycleMs: 1_000,
	placeLatencyMs: 100,
	orderRefreshMs: 300_000,
	markoutsMs: [60_000, 300_000],
};
const A = "A";
const B = "B";
const line = (o: unknown): string => JSON.stringify(o);
const book = (t: number, token: string, bid: string, ask: string) =>
	line({
		kind: "ws",
		recvMs: t,
		frame: [
			{
				event_type: "book",
				asset_id: token,
				timestamp: String(t),
				bids: [{ price: bid, size: "10" }],
				asks: [{ price: ask, size: "10" }],
			},
		],
	});
const trade = (t: number, token: string, price: string, size: string) =>
	line({
		kind: "ws",
		recvMs: t,
		frame: [
			{
				event_type: "last_trade_price",
				asset_id: token,
				timestamp: String(t),
				price,
				size,
				side: "SELL",
			},
		],
	});
function capture(slug: string, extra: string[]): string {
	return [
		line({
			kind: "header",
			startedAtMs: 0,
			event: { slug },
			eventSlug: slug,
			markets: [
				{
					conditionId: `c-${slug}`,
					slug: `m-${slug}`,
					tokenIds: [A, B],
					outcomes: ["Aa", "Bb"],
				},
			],
		}),
		line({
			kind: "metadata",
			recvMs: 0,
			key: `c-${slug}`,
			body: {
				minimum_tick_size: 0.01,
				minimum_order_size: 5,
				neg_risk: false,
				accepting_orders: true,
				maker_base_fee: 0,
			},
		}),
		line({
			kind: "game",
			recvMs: 0,
			key: `c-${slug}`,
			body: [
				{
					closed: false,
					outcomePrices: '["0.5","0.5"]',
					events: {
						startTime: "1970-01-01T00:00:00Z",
						ended: false,
						live: true,
						period: "Q1",
					},
				},
			],
		}),
		book(1_000, A, "0.40", "0.60"),
		book(1_000, B, "0.40", "0.60"),
		...extra,
	].join("\n");
}

// A stub planner: one BUY of A at 0.40 x5 whenever the market holds no own order.
const stub: PlanFn = (input: MarketMakerInput) => {
	const intents =
		input.ownOrders.length === 0
			? [
					{
						tokenId: A,
						outcome: "Aa",
						level: 0,
						limitPrice: 0.4,
						shares: 5,
						sizeUsdc: 2,
					},
				]
			: [];
	return {
		status: "ready",
		reason: "quoted",
		detail: null,
		quotes: intents,
		intents,
		cancels: [],
		takes: [],
		diagnostics: { fairA: 0.5 },
	} as unknown as MarketMakerPlan;
};
const planner = { plan: stub, gameStateKey: marketMakerGameStateKey };

function armRun(slug: string): ArmRun {
	const cap = parseCaptureText(
		capture(slug, [
			trade(3_000, A, "0.39", "50"),
			book(400_000, A, "0.40", "0.60"),
		]),
	);
	return { slug, r: runReplay(cap, CFG, planner, OPTS), header: cap.header };
}

describe("saved wave results", () => {
	const key = runsKey(["R", "R,a=1"], OPTS);

	it("keeps what held means: the pairing read of a loaded wave equals the read before saving", () => {
		const dir = mkdtempSync(join(tmpdir(), "runs-"));
		const file = join(dir, "runs.json");
		const before = armRun("ev1").r;
		expect(pairingStats(before.markets).heldShares).toBeGreaterThan(0);
		saveRuns(file, key, [
			[{ slug: "ev1", r: before, header: armRun("ev1").header }],
		]);
		const after = loadRuns(file, key)[0]?.[0]?.r;
		expect(after).toBeDefined();
		expect(pairingStats(after?.markets ?? [])).toEqual(
			pairingStats(before.markets),
		);
		expect(pairingLine("", "arm", after?.markets ?? [])).toBe(
			pairingLine("", "arm", before.markets),
		);
		rmSync(dir, { recursive: true });
	});

	it("round-trips a replay result exactly, fills and markouts included", () => {
		const dir = mkdtempSync(join(tmpdir(), "runs-"));
		const file = join(dir, "runs.json");
		const runs = [[armRun("ev1")], [armRun("ev1")]];
		expect(runs[0]?.[0]?.r.fills.length).toBeGreaterThan(0);
		saveRuns(file, key, runs);
		expect(loadRuns(file, key)).toEqual(runs);
		rmSync(dir, { recursive: true });
	});

	it("keeps NaN and infinities, which JSON would turn into null", () => {
		const dir = mkdtempSync(join(tmpdir(), "runs-"));
		const file = join(dir, "runs.json");
		const base = armRun("ev1");
		const odd: ArmRun = {
			...base,
			r: {
				...base.r,
				markets: [
					{
						conditionId: "c",
						slug: "m",
						fills: 0,
						costUsdc: Number.NaN,
						valueUsdc: Number.POSITIVE_INFINITY,
						netUsdc: Number.NEGATIVE_INFINITY,
						settled: false,
						held: [],
					},
				],
			},
		};
		saveRuns(file, key, [[odd]]);
		const back = loadRuns(file, key)[0]?.[0]?.r.markets[0];
		expect(Number.isNaN(back?.costUsdc)).toBe(true);
		expect(back?.valueUsdc).toBe(Number.POSITIVE_INFINITY);
		expect(back?.netUsdc).toBe(Number.NEGATIVE_INFINITY);
		rmSync(dir, { recursive: true });
	});

	it("refuses results made with other arms or other replay options", () => {
		const dir = mkdtempSync(join(tmpdir(), "runs-"));
		const file = join(dir, "runs.json");
		saveRuns(file, key, [[armRun("ev1")]]);
		expect(() => loadRuns(file, runsKey(["R", "R,b=2"], OPTS))).toThrow(
			/other arms or options/,
		);
		expect(() =>
			loadRuns(file, runsKey(["R", "R,a=1"], { ...OPTS, cycleMs: 500 })),
		).toThrow(/other arms or options/);
		rmSync(dir, { recursive: true });
	});
});

describe("planner-replay waves", () => {
	function cli(args: string[]): string {
		return execFileSync("pnpm", ["exec", "tsx", SCRIPT, ...args], {
			cwd: REPO,
			encoding: "utf8",
		});
	}
	/** The report: everything after the last per-capture `replayed` line. */
	const report = (out: string): string[] => {
		const lines = out.split("\n");
		let last = -1;
		for (const [i, l] of lines.entries())
			if (l.startsWith("replayed ")) last = i;
		return lines.slice(last + 1);
	};

	it("three waves, the middle one loading and saving, print the report one pass over all captures prints, and delete what they replayed", () => {
		const dir = mkdtempSync(join(tmpdir(), "waves-"));
		const slugs = ["ev1", "ev2", "ev3"];
		const text = (s: string) =>
			capture(s, [
				trade(3_000, A, "0.39", "50"),
				book(400_000, A, "0.40", "0.60"),
			]);
		const one = join(dir, "one");
		for (const d of [one, ...slugs.map((s) => join(dir, s))])
			execFileSync("mkdir", ["-p", d]);
		for (const s of slugs) {
			writeFileSync(join(one, `${s}.jsonl`), text(s));
			writeFileSync(join(dir, s, `${s}.jsonl`), text(s));
		}
		const arms = ["--config", "R", "--versus", "R,velocityPauseCents=20"];
		const whole = cli(["--capture", one, ...arms]);
		const runs = join(dir, "runs.json");
		const first = cli([
			"--capture",
			join(dir, "ev1"),
			...arms,
			"--delete-captures",
			"--save-runs",
			runs,
		]);
		expect(first).toContain("saved 1 capture results");
		expect(first).not.toContain("summary R:"); // not the last wave: no report
		const middle = cli([
			"--capture",
			join(dir, "ev2"),
			...arms,
			"--delete-captures",
			"--load-runs",
			runs,
			"--save-runs",
			runs,
		]);
		expect(middle).toContain("saved 2 capture results");
		expect(middle).not.toContain("summary R:");
		expect(middle).not.toContain("planner digest"); // the preamble printed once, by wave 1
		const last = cli([
			"--capture",
			join(dir, "ev3"),
			...arms,
			"--delete-captures",
			"--load-runs",
			runs,
		]);
		expect(report(last)).toEqual(report(whole));
		expect(report(last).join("\n")).toContain(
			"paired R,velocityPauseCents=20 minus R: net per event n 3",
		);
		for (const s of slugs)
			expect(execFileSync("ls", [join(dir, s)], { encoding: "utf8" })).toBe("");
		rmSync(dir, { recursive: true });
	}, 180_000);

	it("a wave refuses saved results made with other arms", () => {
		const dir = mkdtempSync(join(tmpdir(), "waves-"));
		const w = join(dir, "w");
		execFileSync("mkdir", ["-p", w]);
		writeFileSync(join(w, "ev1.jsonl"), capture("ev1", []));
		const runs = join(dir, "runs.json");
		cli([
			"--capture",
			w,
			"--config",
			"R",
			"--delete-captures",
			"--save-runs",
			runs,
		]);
		writeFileSync(join(w, "ev2.jsonl"), capture("ev2", []));
		expect(() =>
			execFileSync(
				"pnpm",
				[
					"exec",
					"tsx",
					SCRIPT,
					"--capture",
					w,
					"--config",
					"R",
					"--versus",
					"R,velocityPauseCents=20",
					"--load-runs",
					runs,
				],
				{ cwd: REPO, encoding: "utf8", stdio: "pipe" },
			),
		).toThrow();
		rmSync(dir, { recursive: true });
	}, 120_000);
});
