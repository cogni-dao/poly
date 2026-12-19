// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * story.5052 byte-identical selection: three real Gamma sports-universe
 * snapshots (captured locally from public Gamma by
 * scripts/quant/market-selector-snapshot.ts at 0ddd88df7; selection hashes
 * re-recorded under market-ranker/v1.1 at 57e21895d, before the ranker moved)
 * replay to the recorded selection bytes.
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	type MarketRankRequest,
	rankMarkets,
} from "@/features/algorithms/market-maker";

const FIXTURE_DIR = path.resolve("tests/fixtures/market-selector");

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
			it(`${name} ${requestName}: selection bytes match the pre-move ranker`, () => {
				const output = rankMarkets(request);
				expect(output.ranked.length).toBeGreaterThan(0);
				expect(
					createHash("sha256").update(JSON.stringify(output)).digest("hex"),
				).toBe(outputSha256);
			});
		}
	}
});
