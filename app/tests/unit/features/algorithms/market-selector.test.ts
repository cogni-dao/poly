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
	countDroppedMarketTypes,
	filterMarketTypes,
	MARKET_RANKER_ABSENT_VERSION,
	MARKET_RANKER_CONFIG,
	MARKET_RANKER_MARKET_TYPES,
	MARKET_RANKER_MAX_MARKETS_PER_EVENT,
	MARKET_RANKER_V1_6,
	MARKET_RANKER_V1_7,
	MARKET_RANKER_V1_8,
	MARKET_RANKER_V1_9,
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
	// task.1791071301: v1.5 adds sport-calibrated expectedGameMinutes (NFL/CFB/NHL/CBB)
	// and maxMarketsPerEvent=1 (opt-in RN1-O3 falsifier).
	"market-ranker/v1.5": {
		config:
			"sha256:17469cec87ecf61b6cf75a646d6884c85e47d63258aceefd9ab7937fb4bd6b1b",
		selection: [
			"543886e656a009408ef0174dd95a9516334a95b417df502fcfab4d3dab4ada5b",
			"37b8a441d4e3b7a1966883be00b2cff56b10c0c86b5e637677fd27183a53d0fe",
			"102081b08d3a907b0b40d7e0f461ef2bfae3bc44c299e8dbf0d2e6a562275473",
			"10a04c8dd507d477c6571ed60fdbf7c1e032a3567128cffd060c046d34b08140",
			"dd982fc371b87c5cac6a27cac07909d14a2da762e94f669d2dca1757023d2877",
			"b24ac65b5b868c8d2dc8085d3a84635c6c8aaf8220acb83849ba1ceef1b2ab28",
		],
	},
	// task.1791071305: v1.6 removes megaWall penalty (liquidityCapUsd=1M,
	// megaWallPenaltyPerDecade=0), turnover vol/liq distortion (turnoverWeight=0),
	// and 0.50 coin-flip centrality bias (oddsCentralityWeight=0).
	"market-ranker/v1.6": {
		config:
			"sha256:b95a0f0bf830a18f6a691c7256147b92ea7281dc758433b5a090a3eedb689403",
		selection: [
			"b298453b30f9f120f18fb0cb272850192a6a6e7735b31c5354827202f83fd2b3",
			"1d5714c9826876e5faa90939ecc0fb69c9b8a4cf548f4b5d883f898fadcbc8fe",
			"754624a7dd12c663c5187731f7e327bd9e93f00f8e3b2f383ee267a6cf59e182",
			"83d41d27789a1b6f96f3d6539e1b5a35d46d7a9e58fb4bf532fa644ba11167f6",
			"e63d76e1d890cf1abce5f7d65141dccf6fdd18028c9c988ced696754168d8b63",
			"c60358ae84177bebfffe24dd36b1e8bc592e995a1d3051a25731232dee34c4a7",
		],
	},
	// task.1791071307: v1.7 reuses v1.6's config while restricting marketTypes
	// to ["moneyline", "totals"] (dropping spreads).
	"market-ranker/v1.7": {
		config:
			"sha256:b95a0f0bf830a18f6a691c7256147b92ea7281dc758433b5a090a3eedb689403",
		selection: [
			"b89fee08ad3eb78f522f0b563a95a39f4ad298ceaa2faf679373ca81e575c386",
			"28a574459747fa884aa864f491d00ab2576f91da14bfc8d90f56bc688839cc43",
			"60f16da120c295cf28e3cd35cffba275c53b0c859f64961729d837c00a225112",
			"502d77003da3a8bf79891277d6a32977e521a1f535381d810a7940d24eaa63ac",
			"56cd078f9cb0a64ff7fea052c3ac3b20fb20c0a0777559f183c9d453db382aff",
			"7eba5d2ddbed32b0debe3396e2801dcfd6445f4e46bf6b6609a3c6b25df6cbf7",
		],
	},
	// task.1791071315: v1.8 extends v1.7 with blockedSports: ["soccer"] (config-only).
	"market-ranker/v1.8": {
		config:
			"sha256:607e48b790bdd1d1812e68972f6d7260b0e8058c3bc5195b03aaf55958afe5df",
		selection: [
			"915e540b33361bc5b3875ca649051754d4bb3e7fd4f26a3b670e874c1f562b97",
			"93b94b6600a633434c1282c4f221d328daa339506dc74a1cfd8ad9c1432cb740",
			"22036b194141a0c6976cca37b81aabbc1c28e16c728286eb6a61d9bc4c59bf8c",
			"fc894fca025de807b32e8f6296f20f33fe22130cda0707d655ea95571d72241c",
			"8f5bb265c42bba69f91a44fb7e25453c26c0525e8a6949d254dc9ce6827bddd6",
			"e8a382275722757cf0527a89ef3929bfba5b691edecb55f87f67b39f40591188",
		],
	},
	// task.1791071325: v1.9 reuses v1.8's config hash while restricting marketTypes
	// to ["moneyline"] (dropping totals as well as spreads and Gamma-tagged soccer).
	"market-ranker/v1.9": {
		config:
			"sha256:607e48b790bdd1d1812e68972f6d7260b0e8058c3bc5195b03aaf55958afe5df",
		selection: [
			"874487e18507880ec855d734f7a20b66d5932fad31424817f33213b036b22444",
			"0d54d5ea6bdad34c7a3271992a73231f16680251d90b9c3363cbdf64be77f90c",
			"0b45b27114517271101e61c116ac23409bba3c09df8b50f27705704ed6895411",
			"786a042348128aa09abe50316911d9ba41998154f68915806835532c80553923",
			"4680664bca183c189f5cbf8098e63ac15fd35d4c828940880db988520894d7f6",
			"2333a40d901a3f2f9d31a9fb452b28f6ad18ea310cf0f155daddf4070fee0c8f",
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
	"market-ranker/v1.5": ["moneyline", "spreads", "totals"],
	"market-ranker/v1.6": ["moneyline", "spreads", "totals"],
	"market-ranker/v1.7": ["moneyline", "totals"],
	"market-ranker/v1.8": ["moneyline", "totals"],
	"market-ranker/v1.9": ["moneyline"],
};

/**
 * task.1791071301: per-version maxMarketsPerEvent cap pin (absent = uncapped).
 * Protects MARKET_RANKER_MAX_MARKETS_PER_EVENT, which sits outside version.config.
 */
const MAX_MARKETS_PER_EVENT_PINS: Readonly<Record<string, number | undefined>> =
	{
		"market-ranker/v1": undefined,
		"market-ranker/v1.1": undefined,
		"market-ranker/v1.2": undefined,
		"market-ranker/v1.3": undefined,
		"market-ranker/v1.4": undefined,
		"market-ranker/v1.5": 1,
		"market-ranker/v1.6": 1,
		"market-ranker/v1.7": 1,
		"market-ranker/v1.8": 1,
		"market-ranker/v1.9": 1,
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

	it("v1.5 pins maxMarketsPerEvent, calibrates multi-sport expectedGameMinutes, enforces HELD_PRESERVATION & determinism, and keeps digest unchanged (task.1791071301)", () => {
		expect(Object.keys(MAX_MARKETS_PER_EVENT_PINS)).toEqual(
			Object.keys(VERSION_PINS),
		);
		for (const [id, cap] of Object.entries(MAX_MARKETS_PER_EVENT_PINS)) {
			expect(resolveMarketRankerVersion(id)?.maxMarketsPerEvent).toBe(cap);
		}
		expect(
			resolveMarketRankerVersion(undefined)?.maxMarketsPerEvent,
		).toBeUndefined();
		for (const id of Object.keys(MARKET_RANKER_MAX_MARKETS_PER_EVENT)) {
			expect(Object.keys(MARKET_RANKER_VERSIONS)).toContain(id);
		}

		const v14 = resolveMarketRankerVersion("market-ranker/v1.4");
		const v15 = resolveMarketRankerVersion("market-ranker/v1.5");
		if (!v14 || !v15) throw new Error("v1.4 and v1.5 must resolve");

		// Sport-calibrated expectedGameMinutes vs v1.4 default (150m).
		const nowMs = Date.parse("2026-12-25T00:30:00Z");
		const baseMarket = (
			id: string,
			eventSlug: string,
			sport: string,
			marketType: string,
			liquidityUsd: number,
			bestBid = 0.48,
			bestAsk = 0.52,
		): MarketRankInput => ({
			conditionId: `0x${id.padStart(64, "0")}`,
			eventSlug,
			sport,
			marketType,
			negRisk: false,
			volumeUsd: 50_000,
			liquidityUsd,
			bestBid,
			bestAsk,
			startedAtMs: nowMs - 30 * 60_000,
		});
		const rem = (v: NonNullable<typeof v14>, sport: string) =>
			rankMarketsAtVersion(v, {
				markets: [
					baseMarket(
						"1",
						`${sport}-a-b-2026-12-25`,
						sport,
						"moneyline",
						25_000,
					),
				],
				nowMs,
				liveSlots: 1,
				paperSlots: 0,
				held: [],
			}).ranked[0]?.minutesRemaining;
		expect((rem(v15, "cfb") ?? 0) - (rem(v14, "cfb") ?? 0)).toBe(60);
		expect((rem(v15, "nfl") ?? 0) - (rem(v14, "nfl") ?? 0)).toBe(50);
		expect((rem(v15, "nhl") ?? 0) - (rem(v14, "nhl") ?? 0)).toBe(10);
		expect((rem(v15, "cbb") ?? 0) - (rem(v14, "cbb") ?? 0)).toBe(-15);

		// maxMarketsPerEvent=1 across 3 markets on eventA + 1 on eventB (incl. Gate 5 sub-cent spread 0.485/0.515).
		const evAMl = baseMarket(
			"a1",
			"cfb-sdst-unlv-2026-12-24",
			"cfb",
			"moneyline",
			40_000,
			0.485,
			0.515,
		);
		const evASp = baseMarket(
			"a2",
			"cfb-sdst-unlv-2026-12-24",
			"cfb",
			"spreads",
			35_000,
			0.48,
			0.52,
		);
		const evATo = baseMarket(
			"a3",
			"cfb-sdst-unlv-2026-12-24",
			"cfb",
			"totals",
			30_000,
			0.48,
			0.52,
		);
		const evBMl = baseMarket(
			"b1",
			"nba-bos-lal-2026-12-25",
			"nba",
			"moneyline",
			20_000,
			0.48,
			0.52,
		);
		const capped = rankMarketsAtVersion(v15, {
			markets: [evAMl, evASp, evATo, evBMl],
			nowMs,
			liveSlots: 2,
			paperSlots: 1,
			held: [],
		});
		expect(capped.admit).toHaveLength(2);
		expect(new Set(capped.ranked.map((m) => m.eventSlug)).size).toBe(2);
		expect(capped.paper).toEqual([]);
		expect(capped.ranked.map((m) => m.rank)).toEqual([1, 2]);

		// HELD_PRESERVATION: holding 2 markets on eventA keeps BOTH in keep/live and blocks a 3rd non-held line on eventA.
		const cutover = rankMarketsAtVersion(v15, {
			markets: [evAMl, evASp, evATo, evBMl],
			nowMs,
			liveSlots: 3,
			paperSlots: 1,
			held: [
				{ conditionId: evASp.conditionId },
				{ conditionId: evATo.conditionId },
			],
		});
		expect(cutover.keep.map((k) => k.conditionId).sort()).toEqual(
			[evASp.conditionId, evATo.conditionId].sort(),
		);
		expect(cutover.live).toContain(evASp.conditionId);
		expect(cutover.live).toContain(evATo.conditionId);
		expect(cutover.live).toContain(evBMl.conditionId);
		expect(cutover.live).not.toContain(evAMl.conditionId);

		// Unranked held market (filtered-out marketType) still occupies its event slot.
		const evAExact = baseMarket(
			"a9",
			"cfb-sdst-unlv-2026-12-24",
			"cfb",
			"exact_score",
			40_000,
		);
		const unrankedHeld = rankMarketsAtVersion(v15, {
			markets: [evAExact, evAMl, evBMl],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [{ conditionId: evAExact.conditionId }],
		});
		expect(unrankedHeld.keep).toEqual([
			{ conditionId: evAExact.conditionId, rank: null },
		]);
		expect(unrankedHeld.admit).toEqual([evBMl.conditionId]);

		// Determinism on duplicate conflicting unranked held rows (reversed input orders give byte-identical output).
		const dupEmpty = { ...evAExact, eventSlug: "" };
		const dupNamed = { ...evAExact, eventSlug: "cfb-sdst-unlv-2026-12-24" };
		const order1 = rankMarketsAtVersion(v15, {
			markets: [dupEmpty, dupNamed, evAMl, evBMl],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [{ conditionId: evAExact.conditionId }],
		});
		const order2 = rankMarketsAtVersion(v15, {
			markets: [dupNamed, dupEmpty, evAMl, evBMl],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [{ conditionId: evAExact.conditionId }],
		});
		expect(JSON.stringify(order1)).toBe(JSON.stringify(order2));

		// Empty / whitespace eventSlug markets never collide.
		const empty1 = baseMarket("e1", "", "nba", "moneyline", 25_000);
		const empty2 = baseMarket("e2", "   ", "nba", "moneyline", 24_000);
		const emptyOut = rankMarketsAtVersion(v15, {
			markets: [empty1, empty2],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [],
		});
		expect(emptyOut.admit).toHaveLength(2);
		expect(emptyOut.admit).toContain(empty1.conditionId);
		expect(emptyOut.admit).toContain(empty2.conditionId);

		expect(MARKET_RANKER_ABSENT_VERSION).toBe("market-ranker/v1.2");
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			logicalTreeHash([PLANNER_DIR, RANKER_RULES_DIR]),
		);
	});

	it("v1.6 removes megaWall penalty and 0.50 coin-flip centrality bias while keeping v1.5 and digest unchanged (task.1791071305)", () => {
		const v15 = resolveMarketRankerVersion("market-ranker/v1.5");
		const v16 = resolveMarketRankerVersion(MARKET_RANKER_V1_6);
		if (!v15 || !v16) throw new Error("v1.5 and v1.6 must resolve");

		expect(v16.config.liquidityCapUsd).toBe(1_000_000);
		expect(v16.config.megaWallPenaltyPerDecade).toBe(0);
		expect(v16.config.oddsCentralityWeight).toBe(0);
		expect(v16.config.turnoverWeight).toBe(0);
		expect(v16.marketTypes).toEqual(["moneyline", "spreads", "totals"]);
		expect(v16.maxMarketsPerEvent).toBe(1);
		expect(v16.config.expectedGameMinutes).toEqual(
			v15.config.expectedGameMinutes,
		);
		// v1.5 remains byte-identical.
		expect(v15.config.liquidityCapUsd).toBe(75_000);
		expect(v15.config.megaWallPenaltyPerDecade).toBe(0.75);
		expect(v15.config.oddsCentralityWeight).toBe(1.5);
		expect(v15.config.turnoverWeight).toBe(0.6);

		const nowMs = Date.parse("2026-12-25T01:15:00Z");
		const mk = (
			id: string,
			eventSlug: string,
			sport: string,
			marketType: string,
			liquidityUsd: number,
			volumeUsd: number,
			bestBid = 0.49,
			bestAsk = 0.51,
		): MarketRankInput => ({
			conditionId: `0x${id.padStart(64, "0")}`,
			eventSlug,
			sport,
			marketType,
			bestBid,
			bestAsk,
			liquidityUsd,
			volumeUsd,
			startedAtMs: nowMs - 30 * 60_000,
			negRisk: false,
		});

		// Controlled equal volume/spread/mid: $2.01M NFL ML beats both $713k total on the
		// same event (winning maxMarketsPerEvent=1) and $13.3k ITF tennis under v1.6.
		// Under v1.5, megaWall penalizes the $2.01M market below the $13.3k market.
		const nflMl = mk(
			"1",
			"nfl-hou-phi-2026-12-25",
			"nfl",
			"moneyline",
			2_010_000,
			500_000,
		);
		const nflTot = mk(
			"2",
			"nfl-hou-phi-2026-12-25",
			"nfl",
			"totals",
			713_000,
			500_000,
		);
		const itfMl = mk(
			"3",
			"itf-weber1-prihod1-2026-12-25",
			"itf",
			"moneyline",
			13_300,
			500_000,
		);
		const s15Ml = scoreMarket(nflMl, nowMs, v15.config).score;
		const s15Itf = scoreMarket(itfMl, nowMs, v15.config).score;
		expect(s15Ml).toBeLessThan(s15Itf);

		const v16Ranked = rankMarketsAtVersion(v16, {
			markets: [nflTot, itfMl, nflMl],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [],
		});
		expect(v16Ranked.ranked.map((m) => m.conditionId)).toEqual([
			nflMl.conditionId,
			itfMl.conditionId,
		]);
		expect(v16Ranked.admit).toEqual([nflMl.conditionId, itfMl.conditionId]);

		// Under equal liquidity/volume/spread, v1.6 gives zero centrality bonus to mid=0.50
		// over 0.25 or 0.75 (while v1.5 rewards 0.50 by +0.375 over 0.25/0.75).
		const m50 = mk(
			"4",
			"nba-a-b-2026-12-25",
			"nba",
			"moneyline",
			50_000,
			100_000,
			0.49,
			0.51,
		);
		const m25 = mk(
			"5",
			"nba-c-d-2026-12-25",
			"nba",
			"moneyline",
			50_000,
			100_000,
			0.24,
			0.26,
		);
		const m75 = mk(
			"6",
			"nba-e-f-2026-12-25",
			"nba",
			"moneyline",
			50_000,
			100_000,
			0.74,
			0.76,
		);
		expect(scoreMarket(m50, nowMs, v16.config).score).toBe(
			scoreMarket(m25, nowMs, v16.config).score,
		);
		expect(scoreMarket(m50, nowMs, v16.config).score).toBe(
			scoreMarket(m75, nowMs, v16.config).score,
		);
		expect(
			scoreMarket(m50, nowMs, v15.config).score -
				scoreMarket(m25, nowMs, v15.config).score,
		).toBeCloseTo(0.375, 6);

		expect(MARKET_RANKER_ABSENT_VERSION).toBe("market-ranker/v1.2");
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			logicalTreeHash([PLANNER_DIR, RANKER_RULES_DIR]),
		);
	});

	it("v1.7 drops spreads while keeping moneyline/totals, v1.6 intact, HELD_PRESERVATION, and digest unchanged (task.1791071307)", () => {
		const v16 = resolveMarketRankerVersion(MARKET_RANKER_V1_6);
		const v17 = resolveMarketRankerVersion(MARKET_RANKER_V1_7);
		if (!v16 || !v17) throw new Error("v1.6 and v1.7 must resolve");

		// v1.7 reuses v1.6's config and event cap while restricting marketTypes.
		expect(v17.config).toBe(v16.config);
		expect(v17.marketTypes).toEqual(["moneyline", "totals"]);
		expect(v17.maxMarketsPerEvent).toBe(1);
		// v1.6 stays byte-identical.
		expect(v16.marketTypes).toEqual(["moneyline", "spreads", "totals"]);
		expect(v16.maxMarketsPerEvent).toBe(1);

		// Real snapshots: v1.7 ranks 0 spreads while v1.6 ranks > 0.
		const spreadsAt = (version: typeof v16) =>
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
		expect(spreadsAt(v16)).toBeGreaterThan(0);
		expect(spreadsAt(v17)).toBe(0);

		// filterMarketTypes handles case-insensitivity, junk types, and null.
		const rows = [
			{ sportsMarketType: "moneyline" },
			{ sportsMarketType: "Spreads" },
			{ sportsMarketType: "TOTALS" },
			{ sportsMarketType: "first_half_totals" },
			{ sportsMarketType: "soccer_exact_score" },
			{ sportsMarketType: null },
		];
		expect(filterMarketTypes(v17, rows).map((r) => r.sportsMarketType)).toEqual(
			["moneyline", "TOTALS"],
		);

		// HELD_PRESERVATION: a held spreads market stays in keep/live and consumes its eventSlug slot.
		const nowMs = Date.parse("2026-12-25T01:15:00Z");
		const mk = (
			id: string,
			eventSlug: string,
			marketType: string,
			liquidityUsd: number,
			volumeUsd: number,
		): MarketRankInput => ({
			conditionId: `0x${id.padStart(64, "0")}`,
			eventSlug,
			sport: "nfl",
			marketType,
			bestBid: 0.49,
			bestAsk: 0.51,
			liquidityUsd,
			volumeUsd,
			startedAtMs: nowMs - 30 * 60_000,
			negRisk: false,
		});
		const evASpread = mk(
			"1",
			"nfl-hou-phi-2026-12-25",
			"spreads",
			500_000,
			500_000,
		);
		const evAMl = mk(
			"2",
			"nfl-hou-phi-2026-12-25",
			"moneyline",
			800_000,
			500_000,
		);
		const evBMl = mk(
			"3",
			"nba-bos-lal-2026-12-25",
			"moneyline",
			100_000,
			200_000,
		);
		const heldOut = rankMarketsAtVersion(v17, {
			markets: [evASpread, evAMl, evBMl],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [{ conditionId: evASpread.conditionId }],
		});
		expect(heldOut.keep).toEqual([
			{ conditionId: evASpread.conditionId, rank: null },
		]);
		expect(heldOut.live).toEqual([evASpread.conditionId, evBMl.conditionId]);
		expect(heldOut.admit).toEqual([evBMl.conditionId]);

		expect(MARKET_RANKER_ABSENT_VERSION).toBe("market-ranker/v1.2");
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			logicalTreeHash([PLANNER_DIR, RANKER_RULES_DIR]),
		);
	});

	it("v1.8 blocks soccer while preserving v1.7, non-soccer/unknown sports, HELD_PRESERVATION, and digest (task.1791071315)", () => {
		const v17 = resolveMarketRankerVersion(MARKET_RANKER_V1_7);
		const v18 = resolveMarketRankerVersion(MARKET_RANKER_V1_8);
		if (!v17 || !v18) throw new Error("v1.7 and v1.8 must resolve");

		expect(v18.config.blockedSports).toEqual(["soccer"]);
		expect({ ...v18.config, blockedSports: [] }).toEqual(v17.config);
		expect(v18.marketTypes).toEqual(["moneyline", "totals"]);
		expect(v18.maxMarketsPerEvent).toBe(1);
		// v1.7 stays byte-identical.
		expect(v17.config.blockedSports).toEqual([]);

		// Real snapshots: v1.8 ranks 0 soccer rows while v1.7 ranks > 0.
		const soccerAt = (version: typeof v17) =>
			snapshotRequests.reduce(
				(n, request) =>
					n +
					rankMarketsAtVersion(version, request).ranked.filter(
						(m) => m.sport.trim().toLowerCase() === "soccer",
					).length,
				0,
			);
		expect(soccerAt(v17)).toBe(25);
		expect(soccerAt(v18)).toBe(0);

		const nowMs = Date.parse("2026-12-25T18:00:00Z");
		const mk = (
			id: string,
			eventSlug: string,
			sport: string,
			marketType = "moneyline",
			liquidityUsd = 100_000,
			volumeUsd = 100_000,
		): MarketRankInput => ({
			conditionId: `0x${id.padStart(64, "0")}`,
			eventSlug,
			sport,
			marketType,
			bestBid: 0.49,
			bestAsk: 0.51,
			liquidityUsd,
			volumeUsd,
			startedAtMs: nowMs - 30 * 60_000,
			negRisk: false,
		});

		const blocked = [
			mk("1", "idn1-mau-per-2026-12-25", "soccer"),
			mk("2", "tha1-ras-pra-2026-12-25", "SOCCER", "totals"),
			mk("3", "uae1-itt-bny-2026-12-25", " soccer "),
			mk("4", "grc-ari-gnv-2026-12-25", "soccer"),
		];
		const allowed = [
			mk("5", "nba-bos-lal-2026-12-25", "nba"),
			mk("6", "cbb-kan-duk-2026-12-25", "cbb"),
			mk("7", "itf-a-b-2026-12-25", "itf"),
			mk("8", "cs2-navi-faze-2026-12-25", "cs2"),
			mk("9", "dota2-spirit-gg-2026-12-25", "dota2"),
			mk("10", "utr-x-y-2026-12-25", "utr"),
			mk("11", "khl-sib-adm-2026-12-25", "khl"),
		];
		const emptySport = mk("12", "unknown-a-b-2026-12-25", "");

		const out = rankMarketsAtVersion(v18, {
			markets: [...blocked, ...allowed, emptySport],
			nowMs,
			liveSlots: 20,
			paperSlots: 0,
			held: [],
		});
		expect(out.ranked.map((m) => m.conditionId).sort()).toEqual(
			allowed.map((m) => m.conditionId).sort(),
		);
		expect(
			out.ranked.some((m) => m.conditionId === emptySport.conditionId),
		).toBe(false);

		// HELD_PRESERVATION: a held soccer market stays in keep/live and consumes its eventSlug slot.
		const heldSoccer = mk(
			"13",
			"idn1-held-ev-2026-12-25",
			"soccer",
			"moneyline",
		);
		const sameEvNonSoc = mk(
			"14",
			"idn1-held-ev-2026-12-25",
			"idn1",
			"totals",
			500_000,
			500_000,
		);
		const otherNba = mk("15", "nba-okc-den-2026-12-25", "nba", "moneyline");
		const heldOut = rankMarketsAtVersion(v18, {
			markets: [heldSoccer, sameEvNonSoc, otherNba],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [{ conditionId: heldSoccer.conditionId }],
		});
		expect(heldOut.keep).toEqual([
			{ conditionId: heldSoccer.conditionId, rank: 2 },
		]);
		expect(heldOut.live).toEqual([
			heldSoccer.conditionId,
			otherNba.conditionId,
		]);
		expect(heldOut.admit).toEqual([otherNba.conditionId]);

		expect(MARKET_RANKER_ABSENT_VERSION).toBe("market-ranker/v1.2");
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			logicalTreeHash([PLANNER_DIR, RANKER_RULES_DIR]),
		);
	});

	it("v1.9 restricts to moneyline + blockedSports soccer, preserves HELD_PRESERVATION, v1.8, and digest (task.1791071325)", () => {
		const v17 = resolveMarketRankerVersion(MARKET_RANKER_V1_7);
		const v18 = resolveMarketRankerVersion(MARKET_RANKER_V1_8);
		const v19 = resolveMarketRankerVersion(MARKET_RANKER_V1_9);
		if (!v17 || !v18 || !v19) {
			throw new Error("v1.7, v1.8, and v1.9 must resolve");
		}

		// v1.9 reuses v1.8's exact config object and hash while narrowing marketTypes.
		expect(v19.config).toBe(v18.config);
		expect(hashCanonical(v19.config)).toBe(hashCanonical(v18.config));
		expect(v19.config.blockedSports).toEqual(["soccer"]);
		expect(v19.marketTypes).toEqual(["moneyline"]);
		expect(v19.maxMarketsPerEvent).toBe(1);
		// v1.8 stays byte-identical.
		expect(v18.marketTypes).toEqual(["moneyline", "totals"]);
		expect(v18.maxMarketsPerEvent).toBe(1);

		// Real snapshots: v1.9 ranks 0 totals, 0 spreads, and 0 Gamma-tagged soccer rows.
		const countAt = (
			version: typeof v18,
			pred: (
				m: ReturnType<typeof rankMarketsAtVersion>["ranked"][number],
				req: MarketRankRequest,
			) => boolean,
		) =>
			snapshotRequests.reduce(
				(n, request) =>
					n +
					rankMarketsAtVersion(version, request).ranked.filter((m) =>
						pred(m, request),
					).length,
				0,
			);
		const typeOf = (id: string, req: MarketRankRequest) =>
			req.markets.find((r) => r.conditionId === id)?.marketType;
		expect(countAt(v18, (m, r) => typeOf(m.conditionId, r) === "totals")).toBe(
			67,
		);
		expect(countAt(v19, (m, r) => typeOf(m.conditionId, r) === "totals")).toBe(
			0,
		);
		expect(countAt(v19, (m, r) => typeOf(m.conditionId, r) === "spreads")).toBe(
			0,
		);
		expect(countAt(v17, (m) => m.sport.trim().toLowerCase() === "soccer")).toBe(
			25,
		);
		expect(countAt(v19, (m) => m.sport.trim().toLowerCase() === "soccer")).toBe(
			0,
		);

		// filterMarketTypes and countDroppedMarketTypes handle casing, whitespace, junk, and null.
		const rows = [
			{ sportsMarketType: "moneyline" },
			{ sportsMarketType: " Moneyline " },
			{ sportsMarketType: "TOTALS" },
			{ sportsMarketType: "spreads" },
			{ sportsMarketType: "first_half_totals" },
			{ sportsMarketType: null },
		];
		expect(filterMarketTypes(v19, rows).map((r) => r.sportsMarketType)).toEqual(
			["moneyline", " Moneyline "],
		);
		expect(countDroppedMarketTypes(v19, rows)).toEqual({
			totals: 1,
			spreads: 1,
			first_half_totals: 1,
			"": 1,
		});

		const nowMs = Date.parse("2026-12-25T21:30:00Z");
		const mk = (
			id: string,
			eventSlug: string,
			sport: string,
			marketType = "moneyline",
			liquidityUsd = 100_000,
			volumeUsd = 100_000,
		): MarketRankInput => ({
			conditionId: `0x${id.padStart(64, "0")}`,
			eventSlug,
			sport,
			marketType,
			bestBid: 0.49,
			bestAsk: 0.51,
			liquidityUsd,
			volumeUsd,
			startedAtMs: nowMs - 30 * 60_000,
			negRisk: false,
		});

		const excluded = [
			mk("1", "nba-tot-ev-2026-12-25", "nba", "totals"),
			mk("2", "nfl-spr-ev-2026-12-25", "nfl", "spreads"),
			mk("3", "idn1-soc-ml-2026-12-25", "soccer", "moneyline"),
			mk("4", "tha1-soc-ml-2026-12-25", " SOCCER ", "moneyline"),
			mk("5", "unknown-sport-2026-12-25", "", "moneyline"),
		];
		// Untagged league prefixes (sport !== "soccer") stay outside blockedSports: ["soccer"].
		const allowed = [
			mk("6", "nba-bos-lal-2026-12-25", "nba", "moneyline"),
			mk("7", "cbb-kan-duk-2026-12-25", "cbb", "moneyline"),
			mk("8", "epl-ars-che-2026-12-25", "epl", "moneyline"),
		];
		const out = rankMarketsAtVersion(v19, {
			markets: [...excluded, ...allowed],
			nowMs,
			liveSlots: 20,
			paperSlots: 0,
			held: [],
		});
		expect(out.ranked.map((m) => m.conditionId).sort()).toEqual(
			allowed.map((m) => m.conditionId).sort(),
		);

		// HELD_PRESERVATION (totals/spreads): unranked held row stays keep rank=null and consumes its event slot.
		for (const [idx, heldType] of (["totals", "spreads"] as const).entries()) {
			const heldMkt = mk(
				String(20 + idx * 3),
				`nba-held-${heldType}-2026-12-25`,
				"nba",
				heldType,
				500_000,
				500_000,
			);
			const sameEvMl = mk(
				String(21 + idx * 3),
				`nba-held-${heldType}-2026-12-25`,
				"nba",
				"moneyline",
				800_000,
				500_000,
			);
			const otherEvMl = mk(
				String(22 + idx * 3),
				`cbb-other-${heldType}-2026-12-25`,
				"cbb",
				"moneyline",
				100_000,
				200_000,
			);
			const heldTypeOut = rankMarketsAtVersion(v19, {
				markets: [heldMkt, sameEvMl, otherEvMl],
				nowMs,
				liveSlots: 2,
				paperSlots: 0,
				held: [{ conditionId: heldMkt.conditionId }],
			});
			expect(heldTypeOut.keep).toEqual([
				{ conditionId: heldMkt.conditionId, rank: null },
			]);
			expect(heldTypeOut.live).toEqual([
				heldMkt.conditionId,
				otherEvMl.conditionId,
			]);
			expect(heldTypeOut.admit).toEqual([otherEvMl.conditionId]);
		}

		// HELD_PRESERVATION (Gamma-tagged soccer ML): stays ranked and consumes its event slot.
		const heldSoccer = mk(
			"30",
			"idn1-held-ev-2026-12-25",
			"soccer",
			"moneyline",
		);
		const sameEvUntaggedMl = mk(
			"31",
			"idn1-held-ev-2026-12-25",
			"idn1",
			"moneyline",
			500_000,
			500_000,
		);
		const otherNba = mk("32", "nba-okc-den-2026-12-25", "nba", "moneyline");
		const heldSocOut = rankMarketsAtVersion(v19, {
			markets: [heldSoccer, sameEvUntaggedMl, otherNba],
			nowMs,
			liveSlots: 2,
			paperSlots: 0,
			held: [{ conditionId: heldSoccer.conditionId }],
		});
		expect(heldSocOut.keep).toEqual([
			{ conditionId: heldSoccer.conditionId, rank: 2 },
		]);
		expect(heldSocOut.live).toEqual([
			heldSoccer.conditionId,
			otherNba.conditionId,
		]);
		expect(heldSocOut.admit).toEqual([otherNba.conditionId]);

		expect(MARKET_RANKER_ABSENT_VERSION).toBe("market-ranker/v1.2");
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			logicalTreeHash([PLANNER_DIR, RANKER_RULES_DIR]),
		);
	});
});
