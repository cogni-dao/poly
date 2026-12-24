// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * story.5052 byte-identical selection: three real Gamma sports-universe
 * snapshots (captured locally from public Gamma by
 * scripts/quant/market-selector-snapshot.ts at 0ddd88df7; selection hashes
 * re-recorded under market-ranker/v1.1 at 57e21895d, before the ranker moved)
 * replay to the recorded selection bytes. The maker planner digest is one
 * name-keyed git tree hash over the planner and market-ranker rule files,
 * and the ranker's move kept its value.
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hashCanonical } from "@/features/algorithms/contract";
import {
	type MarketRankInput,
	type MarketRankRequest,
	rankMarkets,
	scoreMarket,
} from "@/features/algorithms/market-maker";
import { MARKET_MAKER_PLANNER_DIGEST } from "@/features/algorithms/market-maker/runtime/planner-digest";
import {
	filterMarketTypes,
	MARKET_RANKER_ABSENT_VERSION,
	MARKET_RANKER_CONFIG,
	MARKET_RANKER_MARKET_TYPES,
	MARKET_RANKER_VERSION,
	MARKET_RANKER_VERSIONS,
	rankMarketsAtVersion,
	resolveMarketRankerVersion,
} from "@/features/algorithms/selectors";

const FIXTURE_DIR = path.resolve("tests/fixtures/market-selector");
const PLANNER_DIR = path.resolve(
	"src/features/algorithms/market-maker/planner",
);
const RANKER_RULES_DIR = path.resolve(
	"src/features/algorithms/selectors/market-ranker/rules",
);

/**
 * The git tree hash (`git mktree`) of one flat tree holding every file of
 * the given flat directories by name. Throws on a subdirectory or a name
 * that appears twice, so the name-keyed digest stays unambiguous.
 */
function logicalTreeHash(dirs: readonly string[]): string {
	const seen = new Set<string>();
	const entries = dirs.flatMap((dir) =>
		readdirSync(dir).map((name) => {
			const file = path.join(dir, name);
			const stat = statSync(file);
			if (!stat.isFile()) throw new Error(`digest dir must stay flat: ${file}`);
			if (seen.has(name))
				throw new Error(`duplicate digest file name: ${name}`);
			seen.add(name);
			const data = readFileSync(file);
			const blob = createHash("sha1")
				.update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]))
				.digest();
			const mode = stat.mode & 0o111 ? "100755" : "100644";
			return {
				name,
				bytes: Buffer.concat([Buffer.from(`${mode} ${name}\0`), blob]),
			};
		}),
	);
	entries.sort((a, b) =>
		Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
	);
	const body = Buffer.concat(entries.map((entry) => entry.bytes));
	return createHash("sha1")
		.update(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]))
		.digest("hex");
}

describe("maker planner digest covers the market-ranker rules by name (story.5052)", () => {
	it("the committed digest is the logical tree hash of planner and selector rule files", () => {
		// On drift, paste this value into runtime/planner-digest.ts.
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			logicalTreeHash([PLANNER_DIR, RANKER_RULES_DIR]),
		);
	});

	it("the selector rules directory holds only the ranker", () => {
		expect(readdirSync(RANKER_RULES_DIR)).toEqual(["rank-markets.ts"]);
	});
});

interface Snapshot {
	readonly capturedAt: string;
	readonly requests: readonly {
		readonly name: string;
		readonly request: MarketRankRequest;
		readonly outputSha256: string;
	}[];
}

const snapshots = readdirSync(FIXTURE_DIR)
	.filter((name) => name.endsWith(".json"))
	.sort()
	.map(
		(name) =>
			[
				name,
				JSON.parse(
					readFileSync(path.join(FIXTURE_DIR, name), "utf8"),
				) as Snapshot,
			] as const,
	);

describe("market selector golden replay (story.5052)", () => {
	it("replays at least three real universe snapshots", () => {
		expect(snapshots.length).toBeGreaterThanOrEqual(3);
	});

	for (const [name, snapshot] of snapshots) {
		for (const {
			name: requestName,
			request,
			outputSha256,
		} of snapshot.requests) {
			it(`${name} ${requestName}: selection bytes match the pinned ranker version (fixture rankerVersion)`, () => {
				const output = rankMarkets(request);
				expect(output.ranked.length).toBeGreaterThan(0);
				expect(
					createHash("sha256").update(JSON.stringify(output)).digest("hex"),
				).toBe(outputSha256);
			});
		}
	}
});

/**
 * task.1791071176 FROZEN_VERSIONS: each shipped market-ranker version pins its
 * canonical config hash and its selection sha256 on every real snapshot
 * request. v1 and v1.1 were cross-checked once against the historical rule
 * files (git 57e21895^ and 57e21895, planner/rank-markets.ts): byte-identical
 * output on all six requests. An edit to a shipped version fails here; a new
 * selection rule is a new version.
 */
const VERSION_PINS: Readonly<
	Record<string, { config: string; selection: readonly string[] }>
> = {
	"market-ranker/v1": {
		config:
			"sha256:999927c843f9d9fff9755a4fc5e9d74d690c1d04ab5a2098463f102c96b4eac2",
		selection: [
			"b31d0cca67506d2d7da52f91e0664fe3ea33c14e91c6ace6f5323059088b060c",
			"8d4c8857ac8c9c613dfac2d14bc6e03c8e8b9c976f54ebd8acc7aa9bb50f474d",
			"939a78a4ee7c7e6bc8d42dbf18816be9fbc74e96692547068f754f383af9f021",
			"432f0df937e11f6eaeb52b46ed475a613ab0c8ee431d703d80e7b161d528a53c",
			"4545eab2c14ce4b4355f4a6892942f704d3a54e27e5c29913131e735f88f8691",
			"d04505031227219e989076f0b230cb2f0db3ac42fa5202b9180afa0386cc0727",
		],
	},
	"market-ranker/v1.1": {
		config:
			"sha256:7722281c01af9ab811f07cec3fe5fbbf265895a322c99d8baa7c0f7028a74110",
		selection: [
			"a325f532c521851836509d45c3fb5d1c4008dc4e4673c62edb788265a5428e18",
			"a706ff6c07dc04538dd1b29d94ed75cc8628105a0b2fbc039866b7a0f5951229",
			"496a51b518f2c7ae2b055ae0b4b245c4d68aa88ed0d4b4514ced705caf89e448",
			"833841f25fd2f1f8cda79bd01016006ce4ecb9735f844c7eb8316cbf6ea1f810",
			"493a787e07d5f0b890b66d9e29fe24ba092f245711b4cb178914b2e94340a212",
			"c374282f9d1f059c4104f1f85736c0448125b3037c815ffa26b6dd1c6d03d458",
		],
	},
	"market-ranker/v1.2": {
		config:
			"sha256:999927c843f9d9fff9755a4fc5e9d74d690c1d04ab5a2098463f102c96b4eac2",
		selection: [
			"5cead60483d597474d894ebed6b2d88530b803780024da482a3877aa62a89185",
			"0c664c8dfbadc3a6a8425adb5b7a1f9f5d25d0a339cfdd997d7cb17e17ee915b",
			"e1b2b7ed23f90b3b2fc75b41013cd95a60c98cd72f603d95d262a2a1fc9fa5bb",
			"58e1d069c7223bbfe1899af1ccf85c55d999d1b52e1b8cd2ee29cdc8432c10c1",
			"5150c88532b2e44b6c50bb58a8ea7593e8fb0f19109a2c7056c4cce6daa61936",
			"2327d0361687faafe8501c6bfac233136d3e4e0985dcece6f0508301aaf70460",
		],
	},
	// task.1791071235: v1.3 ranks as v1.2 (same config hash) over its own
	// types. These golden hashes rank the real snapshots through v1.3's type
	// filter (no spreads), so they differ from v1.2's; MARKET_TYPE_PINS pins
	// the list itself.
	"market-ranker/v1.3": {
		config:
			"sha256:999927c843f9d9fff9755a4fc5e9d74d690c1d04ab5a2098463f102c96b4eac2",
		selection: [
			"b3cd97c62c8828b36af341246811cca8a84389f3d8f8c64bb5f7cb1f379d7efc",
			"8cc71fab8d27a24fa394bc14d7f34a5e08da4565382eae2f151087c4ad9fff25",
			"d954df1e8dd8fb9710b3d4af29511f4a67730e39000051865aadb6041b08f71e",
			"67fbd11399ca62facb6e9b05fcd2e42f6def74cd5a4c674944eb53659a871051",
			"3e723876cfd33ad64bf4489046cb054aa1a9a097bca6935c6784e5fe17e53c05",
			"b2c47885579f4ebdf667b9b076ffe02303a59c55ed50d3f4ab75b90e92c4f891",
		],
	},
	// task.1791071266: v1.4 updates leaguePriorCents, spreadCurveKnots,
	// maxElapsedMinutesForAdmission (120m), and marketTypes (moneyline, spreads, totals).
	"market-ranker/v1.4": {
		config:
			"sha256:ca3838d5770f509542d579b487ddf945338312ce54006177084ee78b7aa76c36",
		selection: [
			"43085037da23788b3985a22c6fd8518f35ef2b6478240a0d1b805c09e0000f6f",
			"6fb52d593a96879e55e4b019a1b3765a3ba2fa9a71a96f47a5f9f514f3f220ab",
			"739586c30e43247ad305aba33b6f9db094a00b00abee87bdf24a55cce9913888",
			"53978914cf61f3d34a34b69b429a0866470de68d38d41712109c6babd0e4247a",
			"2d6752ee2e8db8fb0b33451e9f88629ad95831612994085de5f1ca9f30b447c7",
			"86947d3dbac30912209e88520e3e56f94244883755c59de85fa51679f99f7e72",
		],
	},
};

/**
 * task.1791071235: the market types a version keeps are pinned too. A version
 * absent here has no type filter. An edit to a shipped set fails here.
 */
const MARKET_TYPE_PINS: Readonly<
	Record<string, readonly string[] | undefined>
> = {
	"market-ranker/v1": undefined,
	"market-ranker/v1.1": undefined,
	"market-ranker/v1.2": undefined,
	"market-ranker/v1.3": ["moneyline", "totals"],
	"market-ranker/v1.4": ["moneyline", "spreads", "totals"],
};

const snapshotRequests = snapshots.flatMap(([, snapshot]) =>
	snapshot.requests.map((r) => r.request),
);

describe("market-ranker frozen versions (task.1791071176)", () => {
	it("ships exactly the pinned versions, append-only", () => {
		expect(Object.keys(MARKET_RANKER_VERSIONS)).toEqual(
			Object.keys(VERSION_PINS),
		);
	});

	it("each version's market types are pinned; versions without a set have no type filter", () => {
		expect(Object.keys(MARKET_TYPE_PINS)).toEqual(Object.keys(VERSION_PINS));
		for (const [id, types] of Object.entries(MARKET_TYPE_PINS))
			expect(resolveMarketRankerVersion(id)?.marketTypes).toEqual(types);
		expect(resolveMarketRankerVersion(undefined)?.marketTypes).toBeUndefined();
		for (const id of Object.keys(MARKET_RANKER_MARKET_TYPES)) {
			expect(Object.keys(MARKET_RANKER_VERSIONS)).toContain(id);
			expect(MARKET_RANKER_MARKET_TYPES[id]?.length).toBeGreaterThan(0);
		}
	});

	it("ranking a stored snapshot at v1.3 drops spreads; v1.2 ranks them (replay matches the lane)", () => {
		const v12 = resolveMarketRankerVersion("market-ranker/v1.2");
		const v13 = resolveMarketRankerVersion("market-ranker/v1.3");
		if (!v12 || !v13) throw new Error("versions must resolve");
		const spreadsAt = (version: typeof v12) =>
			snapshotRequests.reduce(
				(n, request) =>
					n +
					rankMarketsAtVersion(version, request).ranked.filter(
						(m) =>
							request.markets.find((r) => r.conditionId === m.conditionId)
								?.marketType === "spreads",
					).length,
				0,
			);
		expect(spreadsAt(v12)).toBeGreaterThan(0);
		expect(spreadsAt(v13)).toBe(0);
	});

	it("filterMarketTypes hands a version without a set its input untouched, and removes a type from one with a set", () => {
		const rows = [
			{ sportsMarketType: "moneyline" },
			{ sportsMarketType: "Spreads" },
			{ sportsMarketType: "totals" },
			{ sportsMarketType: null },
		];
		const v12 = resolveMarketRankerVersion("market-ranker/v1.2");
		const v13 = resolveMarketRankerVersion("market-ranker/v1.3");
		if (!v12 || !v13) throw new Error("versions must resolve");
		expect(filterMarketTypes(v12, rows)).toBe(rows);
		expect(filterMarketTypes(v13, rows).map((r) => r.sportsMarketType)).toEqual(
			["moneyline", "totals"],
		);
	});

	it("absent market.version resolves to the frozen pin, never the latest", () => {
		expect(MARKET_RANKER_ABSENT_VERSION).toBe("market-ranker/v1.2");
		expect(resolveMarketRankerVersion(undefined)?.id).toBe(
			MARKET_RANKER_ABSENT_VERSION,
		);
		// The rule file's own id and config are the absent pin, so an account
		// that names no version ranks exactly as before this change.
		expect(MARKET_RANKER_VERSION).toBe(MARKET_RANKER_ABSENT_VERSION);
		expect(resolveMarketRankerVersion(undefined)?.config).toBe(
			MARKET_RANKER_CONFIG,
		);
	});

	it("an unknown version resolves to null (callers refuse config_invalid)", () => {
		expect(resolveMarketRankerVersion("market-ranker/v9")).toBeNull();
		expect(resolveMarketRankerVersion("toString")).toBeNull();
	});

	for (const [id, pin] of Object.entries(VERSION_PINS)) {
		it(`${id}: config hash and golden selection on every snapshot are pinned`, () => {
			const version = resolveMarketRankerVersion(id);
			expect(version).not.toBeNull();
			if (!version) return;
			expect(hashCanonical(version.config)).toBe(pin.config);
			expect(snapshotRequests).toHaveLength(pin.selection.length);
			snapshotRequests.forEach((request, index) => {
				const output = rankMarketsAtVersion(version, request);
				expect(output.version).toBe(id);
				expect(
					createHash("sha256").update(JSON.stringify(output)).digest("hex"),
				).toBe(pin.selection[index]);
			});
		});
	}

	it("the absent pin selects the same bytes as the rule file's default", () => {
		const version = resolveMarketRankerVersion(undefined);
		if (!version) throw new Error("absent pin must resolve");
		for (const request of snapshotRequests) {
			expect(rankMarketsAtVersion(version, request)).toEqual(
				rankMarkets(request),
			);
		}
	});

	it("v1.1 ranks a line market below where v1 ranks it on a real snapshot", () => {
		const v1 = resolveMarketRankerVersion("market-ranker/v1");
		const v11 = resolveMarketRankerVersion("market-ranker/v1.1");
		if (!v1 || !v11) throw new Error("versions must resolve");
		const moved = snapshotRequests.some((request) => {
			const a = rankMarketsAtVersion(v1, request).ranked;
			const b = new Map(
				rankMarketsAtVersion(v11, request).ranked.map((m) => [
					m.conditionId,
					m.rank,
				]),
			);
			return a.some(
				(m) =>
					m.marketType !== "moneyline" && (b.get(m.conditionId) ?? 0) > m.rank,
			);
		});
		expect(moved).toBe(true);
	});

	it("v1.4 keeps moneyline, spreads, and totals and drops exact-score and sub-period totals (task.1791071266)", () => {
		const v14 = resolveMarketRankerVersion("market-ranker/v1.4");
		if (!v14) throw new Error("v1.4 must resolve");
		expect(MARKET_RANKER_MARKET_TYPES["market-ranker/v1.4"]).toEqual([
			"moneyline",
			"spreads",
			"totals",
		]);
		const rows = [
			{ sportsMarketType: "moneyline" },
			{ sportsMarketType: "Spreads" },
			{ sportsMarketType: "TOTALS" },
			{ sportsMarketType: "soccer_exact_score" },
			{ sportsMarketType: "first_half_totals" },
			{ sportsMarketType: "q3_totals" },
			{ sportsMarketType: null },
		];
		expect(filterMarketTypes(v14, rows).map((r) => r.sportsMarketType)).toEqual(
			["moneyline", "Spreads", "TOTALS"],
		);
	});

	it("v1.4 does not penalize tight 1c (scale=100) or 0.1c (scale=1000) spreads vs 4c (task.1791071266)", () => {
		const v12 = resolveMarketRankerVersion("market-ranker/v1.2");
		const v14 = resolveMarketRankerVersion("market-ranker/v1.4");
		if (!v12 || !v14) throw new Error("versions must resolve");
		const nowMs = Date.parse("2026-12-24T20:00:00Z");
		const base: MarketRankInput = {
			conditionId: `0x${"1".padStart(64, "0")}`,
			eventSlug: "nba-bos-lal-2026-12-24",
			sport: "nba",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 50_000,
			liquidityUsd: 25_000,
			bestBid: 0.495,
			bestAsk: 0.505, // 1c spread, mid 0.50 (scale=100)
			startedAtMs: nowMs,
		};
		const subCent: MarketRankInput = {
			...base,
			conditionId: `0x${"2".padStart(64, "0")}`,
			bestBid: 0.499,
			bestAsk: 0.5, // 0.1c spread (scale=1000)
		};
		const fourCent: MarketRankInput = {
			...base,
			conditionId: `0x${"3".padStart(64, "0")}`,
			bestBid: 0.48,
			bestAsk: 0.52, // 4c spread, mid 0.50
		};
		const v14One = scoreMarket(base, nowMs, v14.config);
		const v14Sub = scoreMarket(subCent, nowMs, v14.config);
		const v14Four = scoreMarket(fourCent, nowMs, v14.config);
		expect(v14One.spreadCents).toBe(1);
		expect(v14Sub.spreadCents).toBe(0.1);
		expect(v14Four.spreadCents).toBe(4);
		expect(v14One.score).toBeGreaterThanOrEqual(v14Four.score);
		expect(v14One.score - v14Four.score).toBeCloseTo(0.5, 6);
		expect(v14Sub.score).toBeGreaterThanOrEqual(v14Four.score);
		expect(v14Sub.score - v14Four.score).toBeCloseTo(0.5, 5);

		const v12One = scoreMarket(base, nowMs, v12.config);
		const v12Four = scoreMarket(fourCent, nowMs, v12.config);
		expect(v12One.score - v12Four.score).toBeCloseTo(-4.75, 6);
	});

	it("v1.4 admits 90m elapsed games refused by v1.2 (task.1791071266)", () => {
		const v12 = resolveMarketRankerVersion("market-ranker/v1.2");
		const v14 = resolveMarketRankerVersion("market-ranker/v1.4");
		if (!v12 || !v14) throw new Error("versions must resolve");
		const nowMs = Date.parse("2026-12-24T20:00:00Z");
		const elapsed90m: MarketRankInput = {
			conditionId: `0x${"a".padStart(64, "0")}`,
			eventSlug: "nba-bos-lal-2026-12-24",
			sport: "nba",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 50_000,
			liquidityUsd: 25_000,
			bestBid: 0.48,
			bestAsk: 0.52,
			startedAtMs: nowMs - 90 * 60_000,
		};
		const req: MarketRankRequest = {
			markets: [
				elapsed90m,
				{
					...elapsed90m,
					conditionId: `0x${"b".padStart(64, "0")}`,
					startedAtMs: nowMs - 121 * 60_000,
				},
			],
			nowMs,
			liveSlots: 5,
			paperSlots: 0,
			held: [],
		};
		expect(rankMarketsAtVersion(v12, req).admit).toEqual([]);
		expect(rankMarketsAtVersion(v14, req).admit).toEqual([
			elapsed90m.conditionId,
		]);
	});

	it("v1.4 orders leaguePriorCents monotonically within maxPriorScoreAbs and leaves absent pin and planner digest unchanged (task.1791071266)", () => {
		const v14 = resolveMarketRankerVersion("market-ranker/v1.4");
		if (!v14) throw new Error("v1.4 must resolve");
		const orderedKeys = [
			"nba:moneyline",
			"nba:spreads",
			"nba:totals",
			"soccer:moneyline",
			"soccer:totals",
			"soccer:spreads",
		] as const;
		const priors = orderedKeys.map((key) => {
			const value = v14.config.leaguePriorCents[key];
			if (value === undefined) throw new Error(`missing prior ${key}`);
			expect(Math.abs(value * v14.config.priorWeight)).toBeLessThanOrEqual(
				v14.config.maxPriorScoreAbs,
			);
			return value;
		});
		for (let i = 1; i < priors.length; i++) {
			expect(priors[i - 1]).toBeGreaterThan(priors[i] as number);
		}

		const nowMs = Date.parse("2026-12-24T20:00:00Z");
		const shared = {
			negRisk: false,
			volumeUsd: 50_000,
			liquidityUsd: 25_000,
			bestBid: 0.48,
			bestAsk: 0.52,
			startedAtMs: nowMs,
		};
		const nbaMl: MarketRankInput = {
			...shared,
			conditionId: `0x${"c".padStart(64, "0")}`,
			eventSlug: "nba-bos-lal-2026-12-24",
			sport: "nba",
			marketType: "moneyline",
		};
		const soccerSpreads: MarketRankInput = {
			...shared,
			conditionId: `0x${"d".padStart(64, "0")}`,
			eventSlug: "epl-ars-che-2026-12-24",
			sport: "soccer",
			marketType: "spreads",
		};
		const ranked = rankMarketsAtVersion(v14, {
			markets: [soccerSpreads, nbaMl],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [],
		}).ranked;
		expect(ranked.map((m) => m.conditionId)).toEqual([
			nbaMl.conditionId,
			soccerSpreads.conditionId,
		]);
		expect((ranked[0]?.score ?? 0) - (ranked[1]?.score ?? 0)).toBeCloseTo(
			1.5,
			6,
		);
		expect(MARKET_RANKER_ABSENT_VERSION).toBe("market-ranker/v1.2");
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			logicalTreeHash([PLANNER_DIR, RANKER_RULES_DIR]),
		);
	});
});
