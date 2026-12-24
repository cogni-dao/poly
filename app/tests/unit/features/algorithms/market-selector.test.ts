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
	type MarketRankRequest,
	rankMarkets,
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
	"market-ranker/v1.4": {
		config:
			"sha256:332f58880709aa2c45f11734a8634f7824959da6e50db0b5aaada8dcf4fa73f6",
		selection: [
			"ac81443b10fe8ac6becce81cef5035af62529d13bcc211c2dfed57cb90084435",
			"9662f912332727efab437fd8e04d210cf2eb039335fac5f836509087e1cd9ce5",
			"4e77328e1b16d0f294fde738428b79939ca9d6f6f1454cb69e7fc57d98103598",
			"fb924c366d7443a2b61197d087ee9c5accb3e4fb3142e84328843f9da9972e5f",
			"e0d23124588beafdae6ba6e75a84103b8334cbace8451aa5ffa407bc5fef31e9",
			"91e0c8c04d10c74c0cc6b266d62894737cf4ae6bb2aecca5d52b55114d36d27c",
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
	"market-ranker/v1.4": undefined,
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
});

/**
 * task.1791071179 weight rule: on full taker tapes maker edge per dollar
 * turns negative past |mid−0.5| 0.10. v1.4's entry slate stays below that on
 * every real snapshot, where v1.2's does not; v1.4 differs from v1.2 only in
 * `oddsCentralityWeight`.
 */
describe("market-ranker/v1.4 weights price balance (task.1791071179)", () => {
	const v12 = resolveMarketRankerVersion("market-ranker/v1.2");
	const v14 = resolveMarketRankerVersion("market-ranker/v1.4");
	const entryScans = snapshots.flatMap(([, snapshot]) =>
		snapshot.requests
			.filter((r) => r.name === "pre_start_entry_scan")
			.map((r) => r.request),
	);
	const meanOffCenter = (
		version: NonNullable<typeof v12>,
		request: MarketRankRequest,
	) => {
		const byId = new Map(request.markets.map((m) => [m.conditionId, m]));
		const out = rankMarketsAtVersion(version, request);
		const off = [...out.live, ...out.paper].flatMap((id) => {
			const m = byId.get(id);
			return m && m.bestBid !== null && m.bestAsk !== null
				? [Math.abs((m.bestBid + m.bestAsk) / 2 - 0.5)]
				: [];
		});
		return off.reduce((sum, value) => sum + value, 0) / off.length;
	};

	it("changes only oddsCentralityWeight against v1.2", () => {
		if (!v12 || !v14) throw new Error("versions must resolve");
		expect({ ...v14.config, oddsCentralityWeight: 1.5 }).toEqual(v12.config);
		expect(v14.config.oddsCentralityWeight).toBe(6);
	});

	it("keeps the entry slate mean |mid-0.5| below 0.10 on every snapshot; v1.2 does not", () => {
		if (!v12 || !v14) throw new Error("versions must resolve");
		expect(entryScans).toHaveLength(3);
		for (const request of entryScans) {
			expect(meanOffCenter(v14, request)).toBeLessThan(0.1);
			expect(meanOffCenter(v12, request)).toBeGreaterThan(0.1);
		}
	});
});
