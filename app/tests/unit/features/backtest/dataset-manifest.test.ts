// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/backtest/dataset-manifest`
 * Purpose: Unit tests for `DatasetManifestSchema`, event-grouped chronological
 *   `dev`/`val`/`lockbox` splitting, mixed `eventSlug` untimed safety,
 *   `O_NOFOLLOW` / traversal / duplicate-family lookup refusal, `confirmLockbox`
 *   on both `lockbox` and `all`, `classifySportClass()`, `computeRequestDigest`
 *   backwards compatibility, and `build-backtest-dataset.ts` selection guards
 *   (`task.1791071316`).
 * Scope: Uses temporary dirs with `source: "synthetic_fixture_test_only"`.
 * Links: app/src/features/backtest/dataset-manifest.ts,
 *   app/src/features/backtest/contract.ts,
 *   scripts/quant/build-backtest-dataset.ts
 * @internal
 */

import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BacktestManifestSchema,
	BacktestStartInputSchema,
	buildBacktestManifest,
	computeRequestDigest,
} from "@/features/backtest/contract";
import {
	assertRootsCompatibility,
	assignEventGroupedSplits,
	buildConditionsFilePayload,
	buildDatasetManifest,
	classifyOpeningMidBucket,
	classifySportClass,
	DatasetManifestError,
	DatasetManifestSchema,
	loadVerifiedDatasetManifest,
	type RawDatasetConditionInput,
} from "@/features/backtest/dataset-manifest";
import {
	assertActivityEndpointOnly,
	selectConditionsForFamily,
} from "../../../../../scripts/quant/build-backtest-dataset";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "poly-ds-test-"));
	tempDirs.push(dir);
	return dir;
}

function makeCid(n: number): string {
	return `0x${n.toString(16).padStart(64, "0")}`;
}

function makeTimedItems(eventCount: number): RawDatasetConditionInput[] {
	const items: RawDatasetConditionInput[] = [];
	let seq = 1;
	for (let e = 0; e < eventCount; e++) {
		const slug = `nba-ev-${String(e).padStart(2, "0")}-2026-12-20`;
		const start = new Date(Date.UTC(2026, 11, 20, e, 0, 0)).toISOString();
		// Two sibling markets per event to test event-grouped split isolation.
		items.push({
			conditionId: makeCid(seq++),
			eventSlug: slug,
			gameStartTime: start,
			marketType: "moneyline",
			sportClass: "us_major",
			openingMid: 0.5,
			statusTags: [e % 2 === 0 ? "settled" : "unsettled"],
			bootIds: ["boot-a"],
		});
		items.push({
			conditionId: makeCid(seq++),
			eventSlug: slug,
			gameStartTime: start,
			marketType: "totals",
			sportClass: "us_major",
			openingMid: 0.25,
			statusTags: ["settled"],
			bootIds: ["boot-a"],
		});
	}
	return items;
}

function makeSyntheticManifest(
	items: RawDatasetConditionInput[],
	datasetId = "synthetic-test-v1",
) {
	return buildDatasetManifest({
		datasetId,
		family: "custom-cohort",
		version: 1,
		createdAt: "2026-12-25T08:00:00Z",
		roots: [{ envPrefix: "preview/", bootId: "boot-a" }],
		provenance: {
			source: "synthetic_fixture_test_only",
			windowStartIso: "2026-12-20T00:00:00Z",
			windowEndIso: "2026-12-21T00:00:00Z",
			truncated: false,
			samplingSeed: 42,
			selectionRule: "synthetic unit test fixture",
			pnlFiltering: false,
		},
		items,
	});
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		rmSync(d, { recursive: true, force: true });
	}
});

describe("dataset-manifest splitting and anti-leakage (task.1791071316)", () => {
	it("splits chronologically by eventSlug (55/25/20) with zero sibling leakage", () => {
		const items = makeTimedItems(20);
		const manifest = makeSyntheticManifest(items);

		expect(manifest.splitSpec.underSplit).toBe(false);
		expect(manifest.summary.bySplit.dev.events).toBe(11);
		expect(manifest.summary.bySplit.val.events).toBe(5);
		expect(manifest.summary.bySplit.lockbox.events).toBe(4);

		const seen = new Map<string, string>();
		for (const c of manifest.conditions) {
			const prev = seen.get(c.eventSlug);
			if (prev !== undefined) expect(prev).toBe(c.split);
			seen.set(c.eventSlug, c.split);
		}
		// Chronology: oldest event in dev, newest event in lockbox.
		const devMaxStart = Math.max(
			...manifest.conditions
				.filter((c) => c.split === "dev")
				.map((c) => Date.parse(c.gameStartTime ?? "")),
		);
		const valMinStart = Math.min(
			...manifest.conditions
				.filter((c) => c.split === "val")
				.map((c) => Date.parse(c.gameStartTime ?? "")),
		);
		const lockboxMinStart = Math.min(
			...manifest.conditions
				.filter((c) => c.split === "lockbox")
				.map((c) => Date.parse(c.gameStartTime ?? "")),
		);
		expect(devMaxStart).toBeLessThan(valMinStart);
		expect(valMinStart).toBeLessThan(lockboxMinStart);
	});

	it("routes mixed missing_start_time eventSlug groups wholly to dev and excludes from val/lockbox ratios", () => {
		const timed = makeTimedItems(10);
		const mixed: RawDatasetConditionInput[] = [
			...timed,
			{
				conditionId: makeCid(901),
				eventSlug: "mixed-ev-2026-12-25",
				gameStartTime: "2026-12-25T23:00:00Z", // newest timestamp if timed!
				marketType: "moneyline",
				sportClass: "soccer",
				openingMid: 0.45,
				statusTags: ["settled"],
				bootIds: ["boot-a"],
			},
			{
				conditionId: makeCid(902),
				eventSlug: "mixed-ev-2026-12-25",
				gameStartTime: null,
				marketType: "totals",
				sportClass: "soccer",
				openingMid: null,
				statusTags: ["unsettled"],
				bootIds: ["boot-a"],
			},
		];

		const manifest = makeSyntheticManifest(mixed);
		const mixedRows = manifest.conditions.filter(
			(c) => c.eventSlug === "mixed-ev-2026-12-25",
		);
		expect(mixedRows).toHaveLength(2);
		for (const row of mixedRows) {
			expect(row.split).toBe("dev");
			expect(row.statusTags).toContain("missing_start_time");
		}
		expect(manifest.summary.bySplit.val.missingStartTime).toBe(0);
		expect(manifest.summary.bySplit.lockbox.missingStartTime).toBe(0);
		// Ratio counts use only the 10 timed events: 5 dev + 1 mixed = 6, 2 val, 3 lockbox.
		expect(manifest.summary.bySplit.dev.events).toBe(6);
		expect(manifest.summary.bySplit.val.events).toBe(2);
		expect(manifest.summary.bySplit.lockbox.events).toBe(3);

		// Reject tampered manifest trying to place missing_start_time into lockbox.
		const tampered = {
			...manifest,
			conditions: manifest.conditions.map((c) =>
				c.eventSlug === "mixed-ev-2026-12-25" ? { ...c, split: "lockbox" } : c,
			),
		};
		expect(DatasetManifestSchema.safeParse(tampered).success).toBe(false);
	});

	it("produces deterministic manifestSha256 regardless of input order and rejects pnlFiltering=true", () => {
		const items = makeTimedItems(10);
		const m1 = makeSyntheticManifest(items);
		const m2 = makeSyntheticManifest([...items].reverse());
		expect(m1.manifestSha256).toBe(m2.manifestSha256);

		const badPnl = {
			...m1,
			provenance: { ...m1.provenance, pnlFiltering: true },
		};
		expect(DatasetManifestSchema.safeParse(badPnl).success).toBe(false);
	});

	it("flags underSplit when fewer than 10 timed events exist", () => {
		const res = assignEventGroupedSplits(makeTimedItems(4));
		expect(res.underSplit).toBe(true);
	});

	it("classifies opening-mid buckets and sport classes purely", () => {
		expect(classifyOpeningMidBucket(0.5)).toBe("close");
		expect(classifyOpeningMidBucket(0.35)).toBe("close");
		expect(classifyOpeningMidBucket(0.65)).toBe("close");
		expect(classifyOpeningMidBucket(0.2)).toBe("underdog");
		expect(classifyOpeningMidBucket(0.8)).toBe("underdog");
		expect(classifyOpeningMidBucket(0.14)).toBe("extreme");
		expect(classifyOpeningMidBucket(0.86)).toBe("extreme");
		expect(classifyOpeningMidBucket(null)).toBe("unknown");

		expect(classifySportClass("nba", "nba-lal-bos-2026-12-25")).toBe(
			"us_major",
		);
		expect(classifySportClass(null, "itf-player-a-b-2026-12-25")).toBe(
			"tennis_itf",
		);
		expect(classifySportClass(null, "egy1-team-a-b-2026-12-25")).toBe("soccer");
		for (const prefix of ["uae1", "grc", "isp", "aze1", "bel1", "itsb"]) {
			expect(classifySportClass(null, `${prefix}-team-a-b-2026-12-25`)).toBe(
				"soccer",
			);
			expect(classifySportClass(prefix, "misc-team-a-b-2026-12-25")).toBe(
				"soccer",
			);
		}
		expect(classifySportClass("cs2", "cs2-a-b-2026-12-25")).toBe("esports");
		expect(classifySportClass("curl", "curl-a-b-2026-12-25")).toBe("other");
	});
});

describe("confirmLockbox, safe O_NOFOLLOW lookup, and roots compatibility", () => {
	it("requires confirmLockbox=true for BOTH split='lockbox' and split='all'", () => {
		const manifest = makeSyntheticManifest(makeTimedItems(10));
		expect(buildConditionsFilePayload(manifest, "dev").conditions.length).toBe(
			10,
		);
		expect(buildConditionsFilePayload(manifest, "val").conditions.length).toBe(
			4,
		);
		expect(() => buildConditionsFilePayload(manifest, "lockbox")).toThrow(
			DatasetManifestError,
		);
		expect(() => buildConditionsFilePayload(manifest, "all")).toThrow(
			DatasetManifestError,
		);
		expect(
			buildConditionsFilePayload(manifest, "lockbox", { confirmLockbox: true })
				.conditions.length,
		).toBe(6);
		expect(
			buildConditionsFilePayload(manifest, "all", { confirmLockbox: true })
				.conditions.length,
		).toBe(20);
	});

	it("rejects bad datasetId slugs, symlinks, missing manifests, and duplicate families", () => {
		const root = makeTempDir();
		const famA = path.join(root, "custom-cohort");
		const famB = path.join(root, "rn1-overlap");
		mkdirSync(famA, { recursive: true });
		mkdirSync(famB, { recursive: true });
		const manifest = makeSyntheticManifest(makeTimedItems(10), "valid-ds-1");
		const fileA = path.join(famA, "valid-ds-1.json");
		writeFileSync(fileA, JSON.stringify(manifest), "utf8");

		// Valid load succeeds.
		const loaded = loadVerifiedDatasetManifest(root, "valid-ds-1");
		expect(loaded.manifest.manifestSha256).toBe(manifest.manifestSha256);

		// Invalid slug (dot, underscore, slash, traversal) rejected.
		for (const bad of ["../escape", "bad_id", "bad.id", "Upper", ""]) {
			expect(() => loadVerifiedDatasetManifest(root, bad)).toThrow(
				DatasetManifestError,
			);
		}

		// Missing manifest -> not_found.
		try {
			loadVerifiedDatasetManifest(root, "missing-ds");
			expect.unreachable();
		} catch (err) {
			expect(err).toBeInstanceOf(DatasetManifestError);
			expect((err as DatasetManifestError).code).toBe("not_found");
		}

		// Symlink manifest -> invalid_request (O_NOFOLLOW).
		const outside = path.join(makeTempDir(), "outside.json");
		writeFileSync(outside, JSON.stringify(manifest), "utf8");
		symlinkSync(outside, path.join(famA, "sym-ds.json"));
		expect(() => loadVerifiedDatasetManifest(root, "sym-ds")).toThrow(
			DatasetManifestError,
		);

		// Duplicate datasetId across two families -> invalid_request.
		writeFileSync(path.join(famB, "valid-ds-1.json"), JSON.stringify(manifest));
		try {
			loadVerifiedDatasetManifest(root, "valid-ds-1");
			expect.unreachable();
		} catch (err) {
			expect(err).toBeInstanceOf(DatasetManifestError);
			expect((err as DatasetManifestError).code).toBe("invalid_request");
		}
	});

	it("checks explicit envPrefix/bootId conflicts against manifest roots[] pairs and rejects duplicate roots[]", () => {
		const manifest = makeSyntheticManifest(makeTimedItems(10));
		expect(() => assertRootsCompatibility(manifest, {})).not.toThrow();
		expect(() =>
			assertRootsCompatibility(manifest, {
				envPrefix: "preview/",
				bootId: "boot-a",
			}),
		).not.toThrow();
		expect(() =>
			assertRootsCompatibility(manifest, { envPrefix: "candidate-a/" }),
		).toThrow(DatasetManifestError);
		expect(() =>
			assertRootsCompatibility(manifest, { bootId: "other-boot" }),
		).toThrow(DatasetManifestError);

		// Cross-paired (envPrefix from root 1, bootId from root 2) must be rejected.
		const multiRoot = buildDatasetManifest({
			datasetId: "multi-root-v1",
			family: "custom-cohort",
			version: 1,
			createdAt: "2026-12-25T08:00:00Z",
			roots: [
				{ envPrefix: "preview/", bootId: "boot-a" },
				{ envPrefix: "candidate-a/", bootId: "boot-b" },
			],
			provenance: manifest.provenance,
			items: makeTimedItems(10),
		});
		expect(() =>
			assertRootsCompatibility(multiRoot, {
				envPrefix: "preview/",
				bootId: "boot-b",
			}),
		).toThrow(DatasetManifestError);

		// Duplicate (envPrefix, bootId) entries rejected structurally.
		const dupRoots = {
			...manifest,
			roots: [
				{ envPrefix: "preview/", bootId: "boot-a" },
				{ envPrefix: "preview/", bootId: "boot-a" },
			],
		};
		expect(DatasetManifestSchema.safeParse(dupRoots).success).toBe(false);
	});

	it("enforces /v2/activity-only guard and unbiased family selection in build-backtest-dataset.ts", () => {
		expect(() =>
			assertActivityEndpointOnly(
				"https://data-api.polymarket.com/v2/activity?user=0x1",
			),
		).not.toThrow();
		expect(() =>
			assertActivityEndpointOnly(
				"https://data-api.polymarket.com/v2/trades?user=0x1",
			),
		).toThrow();
		const cid1 = makeCid(1);
		const cid2 = makeCid(2);
		const selected = selectConditionsForFamily({
			family: "rn1-overlap",
			meta: {
				markets: [
					{
						conditionId: cid1,
						eventSlug: "nba-a-b-2026-12-20",
						gameStartTime: "2026-12-20T01:00:00Z",
						winnerTokenId: "1",
					},
					{
						conditionId: cid2,
						eventSlug: "nba-c-d-2026-12-20",
						gameStartTime: "2026-12-20T02:00:00Z",
						winnerTokenId: null,
					},
				],
			},
			defaultBootIds: ["boot-a"],
			rn1OverlapCids: new Set([cid1]),
		});
		expect(selected.map((s) => s.conditionId)).toEqual([cid1]);
	});
});

describe("BacktestStartInputSchema & BacktestManifestSchema dataset wiring", () => {
	it("enforces replayEngine=catalog and confirmLockbox on both lockbox and all", () => {
		// Default replayEngine='catalog' now accepts datasetId; explicit 'legacy' is refused.
		expect(
			BacktestStartInputSchema.safeParse({ datasetId: "rn1-overlap-v1" })
				.success,
		).toBe(true);
		expect(
			BacktestStartInputSchema.safeParse({
				datasetId: "rn1-overlap-v1",
				replayEngine: "legacy",
			}).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({
				datasetId: "rn1-overlap-v1",
				replayEngine: "catalog",
				split: "dev",
			}).success,
		).toBe(true);
		expect(
			BacktestStartInputSchema.safeParse({
				datasetId: "rn1-overlap-v1",
				replayEngine: "catalog",
				split: "lockbox",
			}).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({
				datasetId: "rn1-overlap-v1",
				replayEngine: "catalog",
				split: "all",
			}).success,
		).toBe(false);
		expect(
			BacktestStartInputSchema.safeParse({
				datasetId: "rn1-overlap-v1",
				replayEngine: "catalog",
				split: "all",
				confirmLockbox: true,
			}).success,
		).toBe(true);
		expect(BacktestStartInputSchema.safeParse({ split: "dev" }).success).toBe(
			false,
		);
		expect(
			BacktestStartInputSchema.safeParse({
				datasetId: "rn1_invalid",
				replayEngine: "catalog",
			}).success,
		).toBe(false);
	});

	it("preserves computeRequestDigest and pre-PR3 BacktestManifestSchema compatibility when datasetId is absent", () => {
		const baseInput = BacktestStartInputSchema.parse({
			replayEngine: "catalog",
		});
		const dsInput = BacktestStartInputSchema.parse({
			replayEngine: "catalog",
			datasetId: "rn1-overlap-v1",
			split: "dev",
		});
		const dBase = computeRequestDigest(baseInput, null);
		const dDs = computeRequestDigest(dsInput, null);
		// Golden SHA-256 computed from origin/main (pre-PR3) fields when datasetId is omitted.
		expect(dBase).toBe(
			"92e6a9b178b950f57573100c7bda992fbf4aea2aa0d359ff0ce0787f3eaf7556",
		);
		expect(dBase).not.toBe(dDs);

		const m = buildBacktestManifest({
			runId: "11111111-2222-4333-8444-555555555555",
			createdAt: "2026-12-25T08:00:00Z",
			input: baseInput,
			patchSha256: null,
			patchedFiles: [],
			requestDigest: dBase,
		});
		// Pre-PR3 manifest without dataset* fields parses cleanly.
		expect(BacktestManifestSchema.parse(m).datasetId).toBeUndefined();
	});
});
