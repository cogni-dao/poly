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
import {
	type MarketRankRequest,
	rankMarkets,
} from "@/features/algorithms/market-maker";
import { MARKET_MAKER_PLANNER_DIGEST } from "@/features/algorithms/market-maker/runtime/planner-digest";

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
