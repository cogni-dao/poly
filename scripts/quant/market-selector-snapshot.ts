#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/market-selector-snapshot`
 * Purpose: Capture one real Gamma sports-universe snapshot as market-selector
 *   requests, or replay a saved snapshot, and print each selection's sha256
 *   under the running build's ranker (story.5052 byte-identical proof).
 * Scope: `--capture` reads public Gamma through the maker lane's own adapter
 *   and universe builder; `--replay` reads only the file. Replaying one file at
 *   two SHAs compares their selections byte for byte. `--rerecord` rewrites
 *   the file's recorded hashes and ranker version under the running build's
 *   ranker (use only before a byte-identical move, at the pre-move SHA).
 * Usage (from repo root):
 *   pnpm exec tsx --tsconfig app/tsconfig.app.json scripts/quant/market-selector-snapshot.ts --capture <out.json>
 *   pnpm exec tsx --tsconfig app/tsconfig.app.json scripts/quant/market-selector-snapshot.ts --replay <in.json>
 *   pnpm exec tsx --tsconfig app/tsconfig.app.json scripts/quant/market-selector-snapshot.ts --rerecord <file.json>
 * Links: https://poly.cognidao.org/work/items/story.5052,
 *   https://poly.cognidao.org/knowledge/market-selector-contract
 * @internal
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { GammaLiveGameClient } from "../../app/src/adapters/server/market-data/gamma-live-game";
import {
	MARKET_RANKER_VERSION,
	type MarketRankRequest,
	rankMarkets,
} from "../../app/src/features/algorithms/market-maker";
import { buildMarketMakerUniverse } from "../../app/src/features/algorithms/market-maker/runtime/lane/facts-feed";

interface SnapshotRequest {
	readonly name: string;
	readonly request: MarketRankRequest;
	readonly outputSha256: string;
}

const LOOKBACK_MS = 4 * 60 * 60 * 1000;
const LOOKAHEAD_MS = 4 * 60 * 60 * 1000;

const sha256 = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

function arg(name: string): string | null {
	const index = process.argv.indexOf(`--${name}`);
	const value = index >= 0 ? process.argv[index + 1] : undefined;
	return value && !value.startsWith("--") ? value : null;
}

async function capture(out: string): Promise<void> {
	const nowMs = Date.now();
	const read = await new GammaLiveGameClient().readSportsUniverse({
		endDateMin: new Date(nowMs - LOOKBACK_MS),
		endDateMax: new Date(nowMs + LOOKAHEAD_MS),
	});
	if (Object.keys(read.truncatedByType).length > 0)
		throw new Error(`incomplete scan: ${JSON.stringify(read.truncatedByType)}`);
	const live = buildMarketMakerUniverse(read.markets, nowMs).eligible;
	const preStart = buildMarketMakerUniverse(read.markets, nowMs, {
		admissionStage: "pre_start",
	}).eligible.map((m) => ({ ...m, startedAtMs: nowMs }));
	const liveRanked = rankMarkets({
		markets: live,
		nowMs,
		liveSlots: 0,
		paperSlots: 0,
		held: [],
	}).ranked;
	// Hold the second-ranked and the last-ranked live market plus one that
	// left the universe, so `keep` covers ranked, low-ranked and null ranks.
	const held = [
		liveRanked[1]?.conditionId,
		liveRanked.at(-1)?.conditionId,
		"0xheld-outside-universe",
	]
		.filter((id): id is string => typeof id === "string")
		.map((conditionId) => ({ conditionId }));
	const requests: MarketRankRequest[] = [
		{ markets: live, nowMs, liveSlots: 4, paperSlots: 2, held },
		{
			markets: preStart,
			nowMs,
			liveSlots: 20,
			paperSlots: 0,
			held: [],
			admissionStage: "pre_start",
		},
	];
	const named = ["live_rerank", "pre_start_entry_scan"];
	const snapshot = {
		source: "gamma readSportsUniverse via GammaLiveGameClient",
		capturedAt: new Date(nowMs).toISOString(),
		rankerVersion: MARKET_RANKER_VERSION,
		universeRows: read.markets.length,
		requests: requests.map(
			(request, i): SnapshotRequest => ({
				name: named[i] ?? `request_${i}`,
				request,
				outputSha256: sha256(rankMarkets(request)),
			}),
		),
	};
	writeFileSync(out, `${JSON.stringify(snapshot, null, "\t")}\n`);
	for (const r of snapshot.requests)
		console.log(
			`${r.name} markets=${r.request.markets.length} sha256=${r.outputSha256}`,
		);
}

function replay(input: string): void {
	const snapshot = JSON.parse(readFileSync(input, "utf8")) as {
		requests: SnapshotRequest[];
	};
	for (const r of snapshot.requests) {
		const now = sha256(rankMarkets(r.request));
		console.log(
			`${r.name} version=${MARKET_RANKER_VERSION} sha256=${now} recorded=${r.outputSha256} ${now === r.outputSha256 ? "MATCH" : "DIFF"}`,
		);
	}
}

function rerecord(file: string): void {
	const snapshot = JSON.parse(readFileSync(file, "utf8")) as {
		rankerVersion: string;
		requests: SnapshotRequest[];
	};
	const next = {
		...snapshot,
		rankerVersion: MARKET_RANKER_VERSION,
		requests: snapshot.requests.map((r) => ({
			...r,
			outputSha256: sha256(rankMarkets(r.request)),
		})),
	};
	writeFileSync(file, `${JSON.stringify(next, null, "\t")}\n`);
	for (const r of next.requests)
		console.log(
			`${r.name} version=${MARKET_RANKER_VERSION} sha256=${r.outputSha256}`,
		);
}

const out = arg("capture");
const input = arg("replay");
const again = arg("rerecord");
async function main(): Promise<void> {
	if (out) await capture(out);
	else if (input) replay(input);
	else if (again) rerecord(again);
	else
		throw new Error(
			"pass --capture <out.json>, --replay <in.json> or --rerecord <file.json>",
		);
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
