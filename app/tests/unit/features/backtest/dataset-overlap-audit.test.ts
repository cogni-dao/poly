// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `dataset-overlap-audit.ts` and fail-closed
 * `scripts/quant/verify-dataset-manifests.ts` (story.5071 / task.1791071414).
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
	buildDatasetManifest,
	computeDatasetManifestDigest,
	type DatasetManifest,
	type DatasetManifestBody,
	type RawDatasetConditionInput,
} from "@/features/backtest/dataset-manifest";
import {
	auditDatasetManifest,
	auditDatasetManifestDirectory,
	normalizeEventSlug,
} from "@/features/backtest/dataset-overlap-audit";
import { verifyDatasetManifestsDir } from "../../../../../scripts/quant/verify-dataset-manifests";

function cid(n: number): string {
	return `0x${n.toString(16).padStart(64, "0")}`;
}

function makeRaw(
	idx: number,
	eventSlug: string,
	iso: string | null,
	extraTags: RawDatasetConditionInput["statusTags"] = [],
): RawDatasetConditionInput {
	return {
		conditionId: cid(idx),
		eventSlug,
		gameStartTime: iso,
		marketType: "moneyline",
		sportClass: "us_major",
		openingMid: 0.5,
		statusTags:
			iso === null
				? ["settled", "missing_start_time", ...extraTags]
				: ["settled", ...extraTags],
		bootIds: ["boot-1"],
	};
}

function resign(manifest: DatasetManifest): DatasetManifest {
	const { manifestSha256: _ignored, ...body } = manifest;
	return {
		...(body as DatasetManifestBody),
		manifestSha256: computeDatasetManifestDigest(body as DatasetManifestBody),
	};
}

function makeValidManifest(
	datasetId: string,
	items: readonly RawDatasetConditionInput[],
	family: DatasetManifest["family"] = "regime-close-games",
): DatasetManifest {
	return buildDatasetManifest({
		datasetId,
		family,
		version: 1,
		createdAt: "2026-12-28T00:00:00Z",
		roots: [{ envPrefix: "preview/", bootId: "boot-1" }],
		provenance: {
			source: "synthetic_fixture_test_only",
			windowStartIso: "2026-12-01T00:00:00Z",
			windowEndIso: "2026-12-28T00:00:00Z",
			truncated: false,
			samplingSeed: 0,
			selectionRule: "unit-test",
			pnlFiltering: false,
		},
		items,
	});
}

function makeTimelineItems(
	count: number,
	startId = 1,
): RawDatasetConditionInput[] {
	const items: RawDatasetConditionInput[] = [];
	const baseMs = Date.parse("2026-12-01T00:00:00Z");
	for (let i = 0; i < count; i++) {
		const iso = new Date(baseMs + i * 3_600_000).toISOString();
		items.push(makeRaw(startId + i, `nba-game-${startId + i}`, iso));
	}
	return items;
}

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "poly-manifest-audit-"));
	tempDirs.push(dir);
	return dir;
}

describe("dataset-overlap-audit & verify-dataset-manifests (story.5071 / task.1791071414)", () => {
	it("normalizes event slugs by trimming and lowercasing", () => {
		expect(normalizeEventSlug("  NBA-LAL-BOS  ")).toBe("nba-lal-bos");
	});

	it("passes clean event-grouped manifest including mixed missing_start_time sibling group routed to dev", () => {
		const timed = makeTimelineItems(20, 1);
		// Mixed sibling group: one timed later than lockbox, one null start time -> both routed to dev with missing_start_time tag.
		const mixedGroup = [
			makeRaw(901, "mixed-event", "2027-01-15T00:00:00Z"),
			makeRaw(902, "mixed-event", null),
		];
		const manifest = makeValidManifest("clean-cohort-v1", [
			...timed,
			...mixedGroup,
		]);
		const report = auditDatasetManifest(manifest);
		expect(report.ok).toBe(true);
		expect(report.findings.filter((f) => f.severity === "error")).toEqual([]);
		// Non-blocking warning emitted cleanly when val/lockbox have < 10 events.
		expect(
			report.findings.some(
				(f) => f.code === "LOW_SPLIT_POWER" && f.severity === "warning",
			),
		).toBe(true);
	});

	it("rejects conditionId overlap across splits", () => {
		const base = makeValidManifest("cid-overlap-v1", makeTimelineItems(15, 1));
		const devRow = base.conditions.find((c) => c.split === "dev");
		const valRow = base.conditions.find((c) => c.split === "val");
		expect(devRow).toBeDefined();
		expect(valRow).toBeDefined();
		const mutated = resign({
			...base,
			conditions: base.conditions.map((c) =>
				c.conditionId === valRow?.conditionId
					? { ...c, conditionId: devRow?.conditionId as string }
					: c,
			),
		});
		const report = auditDatasetManifest(mutated);
		expect(report.ok).toBe(false);
		expect(
			report.findings.some((f) => f.code === "CONDITION_ID_SPLIT_OVERLAP"),
		).toBe(true);
	});

	it("rejects case/whitespace eventSlug overlap across splits", () => {
		const base = makeValidManifest("ev-overlap-v1", makeTimelineItems(15, 1));
		const devRow = base.conditions.find((c) => c.split === "dev");
		const valRow = base.conditions.find((c) => c.split === "val");
		expect(devRow).toBeDefined();
		expect(valRow).toBeDefined();
		const devSlug = (devRow as NonNullable<typeof devRow>).eventSlug;
		const mutated = resign({
			...base,
			conditions: base.conditions.map((c) =>
				c.conditionId === valRow?.conditionId
					? {
							...c,
							eventSlug: `  ${devSlug.toUpperCase()}  `,
						}
					: c,
			),
		});
		const report = auditDatasetManifest(mutated);
		expect(report.ok).toBe(false);
		expect(
			report.findings.some((f) => f.code === "EVENT_SLUG_SPLIT_OVERLAP"),
		).toBe(true);
	});

	it("rejects dev>val, val>lockbox, and empty-val dev>lockbox chronology inversions", () => {
		const base = makeValidManifest("chrono-v1", makeTimelineItems(15, 1));
		const devRow = base.conditions.find((c) => c.split === "dev");
		const valRow = base.conditions.find((c) => c.split === "val");
		const lockRow = base.conditions.find((c) => c.split === "lockbox");

		// 1. dev > val
		const devAfterVal = resign({
			...base,
			conditions: base.conditions.map((c) =>
				c.conditionId === devRow?.conditionId
					? { ...c, gameStartTime: valRow?.gameStartTime as string }
					: c,
			),
		});
		// Ensure strictly greater than val min
		const devAfterValStrict = resign({
			...devAfterVal,
			conditions: devAfterVal.conditions.map((c) =>
				c.conditionId === devRow?.conditionId
					? { ...c, gameStartTime: "2026-12-30T00:00:00.000Z" }
					: c,
			),
		});
		expect(
			auditDatasetManifest(devAfterValStrict).findings.some(
				(f) => f.code === "CHRONOLOGY_DEV_AFTER_VAL",
			),
		).toBe(true);

		// 2. val > lockbox
		const valAfterLock = resign({
			...base,
			conditions: base.conditions.map((c) =>
				c.conditionId === valRow?.conditionId
					? { ...c, gameStartTime: "2026-12-30T00:00:00.000Z" }
					: c,
			),
		});
		expect(
			auditDatasetManifest(valAfterLock).findings.some(
				(f) => f.code === "CHRONOLOGY_VAL_AFTER_LOCKBOX",
			),
		).toBe(true);

		// 3. empty val with dev > lockbox
		const emptyValLeak = resign({
			...base,
			conditions: base.conditions
				.filter((c) => c.split !== "val")
				.map((c) =>
					c.conditionId === devRow?.conditionId
						? { ...c, gameStartTime: "2026-12-30T00:00:00.000Z" }
						: c.conditionId === lockRow?.conditionId
							? { ...c, gameStartTime: "2026-12-10T00:00:00.000Z" }
							: c,
				),
		});
		const emptyValReport = auditDatasetManifest(emptyValLeak);
		expect(emptyValReport.ok).toBe(false);
		expect(
			emptyValReport.findings.some(
				(f) => f.code === "CHRONOLOGY_DEV_AFTER_LOCKBOX",
			),
		).toBe(true);
	});

	it("rejects untimed rows inside val or lockbox", () => {
		const base = makeValidManifest("untimed-v1", makeTimelineItems(15, 1));
		const lockRow = base.conditions.find((c) => c.split === "lockbox");
		const mutated = resign({
			...base,
			conditions: base.conditions.map((c) =>
				c.conditionId === lockRow?.conditionId
					? { ...c, gameStartTime: null }
					: c,
			),
		});
		const report = auditDatasetManifest(mutated);
		expect(report.ok).toBe(false);
		expect(
			report.findings.some((f) => f.code === "UNTIMED_ROW_IN_VAL_OR_LOCKBOX"),
		).toBe(true);
	});

	it("blocks cross-manifest lockbox leakage across BOTH conditionId and normalized eventSlug", () => {
		const m1 = makeValidManifest("manifest-a-v1", makeTimelineItems(15, 1));
		const sealed = m1.conditions.find((c) => c.split === "lockbox");
		expect(sealed).toBeDefined();
		const sealedRow = sealed as NonNullable<typeof sealed>;

		const m2CidLeak = makeValidManifest(
			"manifest-b-v1",
			[
				makeRaw(
					Number.parseInt(sealedRow.conditionId.slice(2), 16),
					"unrelated-new-event",
					"2026-11-01T00:00:00Z",
				),
				...makeTimelineItems(12, 100),
			],
			"regime-underdog",
		);
		const r1 = auditDatasetManifestDirectory([m1, m2CidLeak]);
		expect(r1.ok).toBe(false);
		expect(
			r1.findings.some((f) => f.code === "CROSS_MANIFEST_LOCKBOX_LEAK_CID"),
		).toBe(true);

		const m2EventLeak = makeValidManifest(
			"manifest-c-v1",
			[
				makeRaw(
					500,
					`  ${sealedRow.eventSlug.toUpperCase()}  `,
					"2026-11-01T00:00:00Z",
				),
				...makeTimelineItems(12, 200),
			],
			"regime-underdog",
		);
		const r2 = auditDatasetManifestDirectory([m1, m2EventLeak]);
		expect(r2.ok).toBe(false);
		expect(
			r2.findings.some((f) => f.code === "CROSS_MANIFEST_LOCKBOX_LEAK_EVENT"),
		).toBe(true);
	});

	it("verifyDatasetManifestsDir passes README-only dir and fails closed on symlinks, unexpected files, bad JSON, or tampered SHA-256", () => {
		const dir = makeTempDir();
		writeFileSync(path.join(dir, "README.md"), "# manifests\n", "utf8");
		expect(verifyDatasetManifestsDir(dir).ok).toBe(true);

		// Unexpected root file fails closed
		const strayPath = path.join(dir, "notes.txt");
		writeFileSync(strayPath, "stray", "utf8");
		expect(verifyDatasetManifestsDir(dir).ok).toBe(false);
		expect(
			verifyDatasetManifestsDir(dir).scanErrors.some(
				(e) => e.code === "UNEXPECTED_ROOT_FILE",
			),
		).toBe(true);
		rmSync(strayPath);

		// Valid manifest in family dir passes
		const famDir = path.join(dir, "regime-close-games");
		mkdirSync(famDir, { recursive: true });
		const valid = makeValidManifest("ok-v1", makeTimelineItems(15, 1));
		writeFileSync(
			path.join(famDir, "ok-v1.json"),
			JSON.stringify(valid, null, 2),
			"utf8",
		);
		expect(verifyDatasetManifestsDir(dir).ok).toBe(true);

		// Symlink fails closed
		const targetFile = path.join(makeTempDir(), "ext.json");
		writeFileSync(targetFile, JSON.stringify(valid), "utf8");
		const linkPath = path.join(famDir, "link-v1.json");
		symlinkSync(targetFile, linkPath);
		expect(
			verifyDatasetManifestsDir(dir).scanErrors.some(
				(e) => e.code === "SYMLINK_FORBIDDEN",
			),
		).toBe(true);
		rmSync(linkPath);

		// Tampered SHA-256 fails closed
		const tampered = { ...valid, manifestSha256: "0".repeat(64) };
		writeFileSync(
			path.join(famDir, "tampered-v1.json"),
			JSON.stringify(tampered),
			"utf8",
		);
		expect(
			verifyDatasetManifestsDir(dir).scanErrors.some(
				(e) => e.code === "SCHEMA_OR_HASH_INVALID",
			),
		).toBe(true);
		rmSync(path.join(famDir, "tampered-v1.json"));

		// Unparseable JSON fails closed
		writeFileSync(path.join(famDir, "broken-v1.json"), "{not-json", "utf8");
		expect(
			verifyDatasetManifestsDir(dir).scanErrors.some(
				(e) => e.code === "INVALID_JSON",
			),
		).toBe(true);
	});
});
