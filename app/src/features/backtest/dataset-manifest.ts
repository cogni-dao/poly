// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/dataset-manifest`
 * Purpose: Zod v4 schema, canonical SHA-256 sealing, event-grouped chronological
 *   `dev`/`val`/`lockbox` splitter, sport-class classifier, `--conditions-file`
 *   payload builder, and safe `O_NOFOLLOW` manifest loader for curated Rung 1
 *   backtest datasets (`task.1791071316`).
 * Scope: Pure validation/splitting helpers plus read-only disk lookup helpers
 *   strictly contained inside `<repoRoot>/datasets/manifests/`. Zero network,
 *   zero DB, zero env reads, zero writes.
 * Invariants:
 *   - ZERO_PNL_FILTERING: `provenance.pnlFiltering` is locked to `false`.
 *   - ZERO_EVENT_LEAKAGE: every `eventSlug` belongs to exactly one split.
 *   - UNTIMED_NEVER_LOCKBOX: `missing_start_time` groups route deterministically
 *     to `dev` and are excluded from `val`/`lockbox` ratio counts.
 *   - LOCKBOX_GUARD: `split: "lockbox"` and `split: "all"` require `confirmLockbox: true`.
 *   - SAFE_LOOKUP: `datasetId` matches `^[a-z0-9][a-z0-9-]{0,63}$`, opens with
 *     `O_NOFOLLOW`, verifies regular file + canonical containment, refuses 0 or >1 matches.
 * Links: https://poly.cognidao.org/knowledge/backtest-dataset-architecture,
 *   https://poly.cognidao.org/knowledge/backtest-ml-validation-protocol,
 *   https://poly.cognidao.org/work/items/task.1791071316
 * @public
 */

import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { canonicalJson, sha256Hex } from "./contract";

export const DATASET_MANIFEST_SCHEMA_VERSION = 1 as const;
export const DATASET_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const CONDITION_ID_RE = /^0x[0-9a-f]{64}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const MAX_DATASET_MANIFEST_BYTES = 16 * 1024 * 1024;
export const DATASET_MANIFESTS_REL_DIR = "datasets/manifests";

export const SPLIT_RATIOS = Object.freeze({
	dev: 0.55 as const,
	val: 0.25 as const,
	lockbox: 0.2 as const,
});

export const DatasetSplitSchema = z.enum(["dev", "val", "lockbox"]);
export type DatasetSplit = z.infer<typeof DatasetSplitSchema>;

export const DatasetSplitRequestSchema = z.enum([
	"dev",
	"val",
	"lockbox",
	"all",
]);
export type DatasetSplitRequest = z.infer<typeof DatasetSplitRequestSchema>;

export const DatasetFamilySchema = z.enum([
	"rn1-overlap",
	"regime-close-games",
	"regime-underdog",
	"regime-sport-strata",
	"volatility-shocks",
	"custom-cohort",
]);
export type DatasetFamily = z.infer<typeof DatasetFamilySchema>;

export const DatasetMarketTypeSchema = z.enum([
	"moneyline",
	"totals",
	"spreads",
	"other",
]);
export type DatasetMarketType = z.infer<typeof DatasetMarketTypeSchema>;

export const DatasetSportClassSchema = z.enum([
	"us_major",
	"tennis_itf",
	"soccer",
	"esports",
	"other",
]);
export type DatasetSportClass = z.infer<typeof DatasetSportClassSchema>;

export const OpeningMidBucketSchema = z.enum([
	"close",
	"underdog",
	"extreme",
	"unknown",
]);
export type OpeningMidBucket = z.infer<typeof OpeningMidBucketSchema>;

export const MarketStatusTagSchema = z.enum([
	"settled",
	"unsettled",
	"gap_affected",
	"missing_start_time",
	"zero_fill",
]);
export type MarketStatusTag = z.infer<typeof MarketStatusTagSchema>;

export const DatasetTapeRootSchema = z
	.object({
		envPrefix: z
			.string()
			.regex(/^[A-Za-z0-9._-]+\/$/, "envPrefix must look like preview/")
			.refine(
				(v) => v !== "./" && !v.includes(".."),
				"envPrefix must not be './' or contain '..'",
			),
		bootId: z
			.string()
			.min(1)
			.regex(/^[A-Za-z0-9._-]+$/, "bootId has invalid characters")
			.refine(
				(v) => v !== "." && v !== ".." && !v.includes(".."),
				"bootId must not contain '..'",
			),
		objectCount: z.number().int().nonnegative().optional(),
		bytes: z.number().int().nonnegative().optional(),
		newestAt: z.string().datetime().optional(),
	})
	.strict();

export type DatasetTapeRoot = z.infer<typeof DatasetTapeRootSchema>;

export const DatasetProvenanceSchema = z
	.object({
		source: z.enum([
			"r2_catalog_meta",
			"r2_plus_data_api_activity",
			"synthetic_fixture_test_only",
		]),
		targetWallet: z
			.string()
			.regex(/^0x[0-9a-f]{40}$/, "targetWallet must be lowercase 0x 40-hex")
			.optional(),
		windowStartIso: z.string().datetime().nullable(),
		windowEndIso: z.string().datetime().nullable(),
		truncated: z.boolean(),
		samplingSeed: z.number().int().nonnegative(),
		selectionRule: z.string().min(1).max(256),
		pnlFiltering: z.literal(false),
	})
	.strict();

export type DatasetProvenance = z.infer<typeof DatasetProvenanceSchema>;

export const DatasetSplitSpecSchema = z
	.object({
		strategy: z.literal("event_grouped_chronological"),
		groupKey: z.literal("eventSlug"),
		orderKey: z.literal("gameStartTime"),
		ratios: z
			.object({
				dev: z.literal(0.55),
				val: z.literal(0.25),
				lockbox: z.literal(0.2),
			})
			.strict(),
		underSplit: z.boolean().default(false),
	})
	.strict();

export type DatasetSplitSpec = z.infer<typeof DatasetSplitSpecSchema>;

export const DatasetConditionEntrySchema = z
	.object({
		conditionId: z
			.string()
			.regex(CONDITION_ID_RE, "conditionId must be lowercase 0x + 64 hex"),
		eventSlug: z.string().min(1).max(160),
		split: DatasetSplitSchema,
		gameStartTime: z.string().datetime().nullable(),
		marketType: DatasetMarketTypeSchema,
		sportClass: DatasetSportClassSchema,
		openingMid: z.number().min(0).max(1).finite().nullable(),
		openingMidBucket: OpeningMidBucketSchema,
		statusTags: z.array(MarketStatusTagSchema).min(1),
		bootIds: z.array(z.string().min(1)).min(1),
	})
	.strict();

export type DatasetConditionEntry = z.infer<typeof DatasetConditionEntrySchema>;

export const DatasetSplitSummarySchema = z
	.object({
		conditions: z.number().int().nonnegative(),
		events: z.number().int().nonnegative(),
		settled: z.number().int().nonnegative(),
		unsettled: z.number().int().nonnegative(),
		missingStartTime: z.number().int().nonnegative(),
	})
	.strict();

export const DatasetSummarySchema = z
	.object({
		totalConditions: z.number().int().positive(),
		totalEvents: z.number().int().positive(),
		bySplit: z
			.object({
				dev: DatasetSplitSummarySchema,
				val: DatasetSplitSummarySchema,
				lockbox: DatasetSplitSummarySchema,
			})
			.strict(),
		byBucket: z
			.object({
				close: z.number().int().nonnegative(),
				underdog: z.number().int().nonnegative(),
				extreme: z.number().int().nonnegative(),
				unknown: z.number().int().nonnegative(),
			})
			.strict(),
	})
	.strict();

export type DatasetSummary = z.infer<typeof DatasetSummarySchema>;

/** Classify point-in-time opening mid into regime bucket (null -> "unknown"). */
export function classifyOpeningMidBucket(
	openingMid: number | null,
): OpeningMidBucket {
	if (openingMid === null || !Number.isFinite(openingMid)) return "unknown";
	if (openingMid < 0 || openingMid > 1) return "unknown";
	if (openingMid >= 0.35 && openingMid <= 0.65) return "close";
	if (
		(openingMid >= 0.15 && openingMid < 0.35) ||
		(openingMid > 0.65 && openingMid <= 0.85)
	) {
		return "underdog";
	}
	return "extreme";
}

const US_MAJOR_PREFIXES = new Set([
	"nba",
	"wnba",
	"nfl",
	"nhl",
	"mlb",
	"cfb",
	"cbb",
	"cwbb",
	"ncaa",
	"ncaab",
	"ncaaf",
	"bknbl",
	"bkkbl",
]);
const TENNIS_PREFIXES = new Set(["atp", "wta", "itf", "tennis", "ch"]);
const ESPORTS_PREFIXES = new Set([
	"cs2",
	"csgo",
	"dota",
	"dota2",
	"lol",
	"val",
	"valorant",
	"mlbb",
	"esports",
	"rl",
	"cod",
]);
const SOCCER_PREFIXES = new Set([
	"epl",
	"ucl",
	"uel",
	"mls",
	"lal",
	"bun",
	"sea",
	"fl1",
	"soccer",
	"fifa",
	"caf",
	"afc",
	"egy1",
	"idn1",
	"tha1",
	"mar1",
	"clf",
	"bra1",
	"mex1",
	"arg1",
	"jpn1",
	"kor1",
	"uae1",
	"grc",
	"isp",
	"aze1",
	"bel1",
	"itsb",
]);

/**
 * Pure sport-class mapper avoiding non-exported `marketSportLabel` in
 * `app/src/features/algorithms/market-maker/runtime/lane/slate.ts`.
 */
export function classifySportClass(
	rawTag: string | null | undefined,
	eventSlug: string | null | undefined,
): DatasetSportClass {
	const candidates = [
		rawTag?.trim().toLowerCase() ?? "",
		eventSlug?.split("-")[0]?.trim().toLowerCase() ?? "",
	].filter((s) => s.length > 0);
	for (const token of candidates) {
		if (US_MAJOR_PREFIXES.has(token)) return "us_major";
		if (TENNIS_PREFIXES.has(token) || token.startsWith("itf")) {
			return "tennis_itf";
		}
		if (ESPORTS_PREFIXES.has(token)) return "esports";
		if (SOCCER_PREFIXES.has(token) || token.includes("soccer")) {
			return "soccer";
		}
	}
	return "other";
}

/** Pure market-type classifier for Gamma/Polymarket slugs. */
export function classifyMarketType(
	rawType: string | null | undefined,
	marketSlug: string | null | undefined,
	eventSlug: string | null | undefined,
): DatasetMarketType {
	const normalized = rawType?.trim().toLowerCase();
	if (
		normalized === "moneyline" ||
		normalized === "totals" ||
		normalized === "spreads"
	) {
		return normalized;
	}
	const s = marketSlug?.trim().toLowerCase() ?? "";
	const e = eventSlug?.trim().toLowerCase() ?? "";
	if (s && e && s === e) return "moneyline";
	if (s.includes("-total-") || s.includes("-totals-")) return "totals";
	if (s.includes("-spread-") || s.includes("-spreads-")) return "spreads";
	return "other";
}

function asciiCmp(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Recompute summary counters deterministically from `conditions[]`. */
export function computeDatasetSummary(
	conditions: readonly DatasetConditionEntry[],
): DatasetSummary {
	const splitEvents: Record<DatasetSplit, Set<string>> = {
		dev: new Set(),
		val: new Set(),
		lockbox: new Set(),
	};
	const allEvents = new Set<string>();
	const bySplit = {
		dev: {
			conditions: 0,
			events: 0,
			settled: 0,
			unsettled: 0,
			missingStartTime: 0,
		},
		val: {
			conditions: 0,
			events: 0,
			settled: 0,
			unsettled: 0,
			missingStartTime: 0,
		},
		lockbox: {
			conditions: 0,
			events: 0,
			settled: 0,
			unsettled: 0,
			missingStartTime: 0,
		},
	};
	const byBucket = {
		close: 0,
		underdog: 0,
		extreme: 0,
		unknown: 0,
	};

	for (const c of conditions) {
		allEvents.add(c.eventSlug);
		splitEvents[c.split].add(c.eventSlug);
		const slot = bySplit[c.split];
		slot.conditions += 1;
		if (c.statusTags.includes("settled")) slot.settled += 1;
		if (c.statusTags.includes("unsettled")) slot.unsettled += 1;
		if (
			c.statusTags.includes("missing_start_time") ||
			c.gameStartTime === null
		) {
			slot.missingStartTime += 1;
		}
		byBucket[c.openingMidBucket] += 1;
	}

	bySplit.dev.events = splitEvents.dev.size;
	bySplit.val.events = splitEvents.val.size;
	bySplit.lockbox.events = splitEvents.lockbox.size;

	return {
		totalConditions: conditions.length,
		totalEvents: allEvents.size,
		bySplit,
		byBucket,
	};
}

export const DatasetManifestBodySchema = z
	.object({
		schemaVersion: z.literal(DATASET_MANIFEST_SCHEMA_VERSION),
		datasetId: z
			.string()
			.regex(DATASET_ID_RE, "datasetId must match ^[a-z0-9][a-z0-9-]{0,63}$"),
		family: DatasetFamilySchema,
		version: z.number().int().positive(),
		createdAt: z.string().datetime(),
		roots: z.array(DatasetTapeRootSchema).min(1),
		provenance: DatasetProvenanceSchema,
		splitSpec: DatasetSplitSpecSchema,
		conditions: z.array(DatasetConditionEntrySchema).min(1),
		summary: DatasetSummarySchema,
	})
	.strict()
	.superRefine((manifest, ctx) => {
		const seenRootPairs = new Set<string>();
		for (let i = 0; i < manifest.roots.length; i++) {
			const r = manifest.roots[i] as DatasetTapeRoot;
			const pairKey = `${r.envPrefix}${r.bootId}`;
			if (seenRootPairs.has(pairKey)) {
				ctx.addIssue({
					code: "custom",
					path: ["roots", i],
					message: `duplicate tape root entry: ${pairKey}`,
				});
			}
			seenRootPairs.add(pairKey);
		}

		const declaredBoots = new Set(manifest.roots.map((r) => r.bootId));
		const seenConditions = new Set<string>();
		const eventToSplit = new Map<string, DatasetSplit>();
		let prevCid = "";

		for (let i = 0; i < manifest.conditions.length; i++) {
			const c = manifest.conditions[i] as DatasetConditionEntry;
			if (seenConditions.has(c.conditionId)) {
				ctx.addIssue({
					code: "custom",
					path: ["conditions", i, "conditionId"],
					message: `duplicate conditionId: ${c.conditionId}`,
				});
			}
			seenConditions.add(c.conditionId);

			if (prevCid !== "" && c.conditionId < prevCid) {
				ctx.addIssue({
					code: "custom",
					path: ["conditions", i, "conditionId"],
					message: "conditions must be sorted lexicographically by conditionId",
				});
			}
			prevCid = c.conditionId;

			const prevSplit = eventToSplit.get(c.eventSlug);
			if (prevSplit !== undefined && prevSplit !== c.split) {
				ctx.addIssue({
					code: "custom",
					path: ["conditions", i, "split"],
					message: `eventSlug '${c.eventSlug}' leaks across splits (${prevSplit} and ${c.split})`,
				});
			} else {
				eventToSplit.set(c.eventSlug, c.split);
			}

			const expectedBucket = classifyOpeningMidBucket(c.openingMid);
			if (c.openingMidBucket !== expectedBucket) {
				ctx.addIssue({
					code: "custom",
					path: ["conditions", i, "openingMidBucket"],
					message: `openingMidBucket '${c.openingMidBucket}' does not match openingMid (${expectedBucket})`,
				});
			}

			const isUntimed =
				c.gameStartTime === null || c.statusTags.includes("missing_start_time");
			if (isUntimed && c.split !== "dev") {
				ctx.addIssue({
					code: "custom",
					path: ["conditions", i, "split"],
					message:
						"missing_start_time conditions must route to 'dev' (never 'val' or 'lockbox')",
				});
			}

			for (const b of c.bootIds) {
				if (!declaredBoots.has(b)) {
					ctx.addIssue({
						code: "custom",
						path: ["conditions", i, "bootIds"],
						message: `bootId '${b}' is not declared in roots[]`,
					});
				}
			}
		}

		const expected = computeDatasetSummary(manifest.conditions);
		if (canonicalJson(manifest.summary) !== canonicalJson(expected)) {
			ctx.addIssue({
				code: "custom",
				path: ["summary"],
				message: "summary does not match recomputed counts from conditions[]",
			});
		}
	});

export type DatasetManifestBody = z.infer<typeof DatasetManifestBodySchema>;

export const DatasetManifestSchema = DatasetManifestBodySchema.extend({
	manifestSha256: z.string().regex(SHA256_HEX_RE),
}).superRefine((manifest, ctx) => {
	const { manifestSha256, ...body } = manifest;
	const computed = computeDatasetManifestDigest(body);
	if (manifestSha256 !== computed) {
		ctx.addIssue({
			code: "custom",
			path: ["manifestSha256"],
			message: `manifestSha256 mismatch (expected ${computed})`,
		});
	}
});

export type DatasetManifest = z.infer<typeof DatasetManifestSchema>;

/** Compute canonical key-sorted SHA-256 over a manifest body (excluding `manifestSha256`). */
export function computeDatasetManifestDigest(
	body: DatasetManifestBody,
): string {
	return sha256Hex(canonicalJson(body));
}

export interface RawDatasetConditionInput {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly gameStartTime: string | null;
	readonly marketType: DatasetMarketType;
	readonly sportClass: DatasetSportClass;
	readonly openingMid: number | null;
	readonly statusTags: readonly MarketStatusTag[];
	readonly bootIds: readonly string[];
}

/**
 * Deterministic event-grouped chronological 55/25/20 splitter (`dev`/`val`/`lockbox`).
 * Mixed `eventSlug` groups where ANY sibling lacks a valid `gameStartTime` are
 * classified as `untimed` and routed deterministically to `dev` (excluding them
 * from `val`/`lockbox` ratio counts so zero `missing_start_time` rows enter `val`/`lockbox`).
 */
export function assignEventGroupedSplits(
	items: readonly RawDatasetConditionInput[],
): {
	readonly conditions: DatasetConditionEntry[];
	readonly underSplit: boolean;
} {
	const byEvent = new Map<string, RawDatasetConditionInput[]>();
	for (const item of items) {
		const cid = item.conditionId.trim().toLowerCase();
		if (!CONDITION_ID_RE.test(cid)) {
			throw new Error(`Invalid conditionId: ${item.conditionId}`);
		}
		const group = byEvent.get(item.eventSlug) ?? [];
		group.push({ ...item, conditionId: cid });
		byEvent.set(item.eventSlug, group);
	}

	const timedEvents: Array<{ eventSlug: string; earliestMs: number }> = [];
	const untimedEvents = new Set<string>();

	for (const [eventSlug, group] of byEvent.entries()) {
		let hasMissing = false;
		let earliest = Number.POSITIVE_INFINITY;
		for (const row of group) {
			if (
				row.gameStartTime === null ||
				row.statusTags.includes("missing_start_time")
			) {
				hasMissing = true;
				break;
			}
			const parsed = Date.parse(row.gameStartTime);
			if (!Number.isFinite(parsed)) {
				hasMissing = true;
				break;
			}
			if (parsed < earliest) earliest = parsed;
		}
		if (hasMissing || !Number.isFinite(earliest)) {
			untimedEvents.add(eventSlug);
		} else {
			timedEvents.push({ eventSlug, earliestMs: earliest });
		}
	}

	timedEvents.sort((a, b) =>
		a.earliestMs !== b.earliestMs
			? a.earliestMs - b.earliestMs
			: asciiCmp(a.eventSlug, b.eventSlug),
	);

	const splitByEvent = new Map<string, DatasetSplit>();
	for (const ev of untimedEvents) {
		splitByEvent.set(ev, "dev");
	}
	const timedCount = timedEvents.length;
	const devCount = Math.floor(timedCount * SPLIT_RATIOS.dev);
	const valCount = Math.floor(timedCount * SPLIT_RATIOS.val);
	for (let i = 0; i < timedCount; i++) {
		const ev = timedEvents[i]?.eventSlug;
		if (!ev) continue;
		if (i < devCount) {
			splitByEvent.set(ev, "dev");
		} else if (i < devCount + valCount) {
			splitByEvent.set(ev, "val");
		} else {
			splitByEvent.set(ev, "lockbox");
		}
	}

	const conditions: DatasetConditionEntry[] = [];
	for (const [eventSlug, group] of byEvent.entries()) {
		const split = splitByEvent.get(eventSlug) ?? "dev";
		const isUntimed = untimedEvents.has(eventSlug);
		for (const row of group) {
			const tagSet = new Set<MarketStatusTag>(row.statusTags);
			if (isUntimed) {
				tagSet.add("missing_start_time");
			}
			const sortedTags = [...tagSet].sort(asciiCmp);
			const sortedBoots = [...new Set(row.bootIds)].sort(asciiCmp);
			conditions.push({
				conditionId: row.conditionId,
				eventSlug,
				split,
				gameStartTime:
					isUntimed && row.gameStartTime === null ? null : row.gameStartTime,
				marketType: row.marketType,
				sportClass: row.sportClass,
				openingMid: row.openingMid,
				openingMidBucket: classifyOpeningMidBucket(row.openingMid),
				statusTags: sortedTags,
				bootIds: sortedBoots,
			});
		}
	}

	conditions.sort((a, b) => asciiCmp(a.conditionId, b.conditionId));
	return { conditions, underSplit: timedCount < 10 };
}

/** Build and seal a validated immutable DatasetManifest v1. */
export function buildDatasetManifest(params: {
	readonly datasetId: string;
	readonly family: DatasetFamily;
	readonly version: number;
	readonly createdAt: string;
	readonly roots: readonly DatasetTapeRoot[];
	readonly provenance: DatasetProvenance;
	readonly items: readonly RawDatasetConditionInput[];
}): DatasetManifest {
	const { conditions, underSplit } = assignEventGroupedSplits(params.items);
	const sortedRoots = [...params.roots].sort((a, b) =>
		a.envPrefix !== b.envPrefix
			? asciiCmp(a.envPrefix, b.envPrefix)
			: asciiCmp(a.bootId, b.bootId),
	);
	const body: DatasetManifestBody = {
		schemaVersion: DATASET_MANIFEST_SCHEMA_VERSION,
		datasetId: params.datasetId,
		family: params.family,
		version: params.version,
		createdAt: params.createdAt,
		roots: sortedRoots,
		provenance: params.provenance,
		splitSpec: {
			strategy: "event_grouped_chronological",
			groupKey: "eventSlug",
			orderKey: "gameStartTime",
			ratios: { ...SPLIT_RATIOS },
			underSplit,
		},
		conditions,
		summary: computeDatasetSummary(conditions),
	};
	const validatedBody = DatasetManifestBodySchema.parse(body);
	return DatasetManifestSchema.parse({
		...validatedBody,
		manifestSha256: computeDatasetManifestDigest(validatedBody),
	});
}

export const ConditionsFilePayloadSchema = z
	.object({
		schemaVersion: z.literal(1),
		datasetId: z.string().regex(DATASET_ID_RE),
		split: DatasetSplitRequestSchema,
		manifestSha256: z.string().regex(SHA256_HEX_RE),
		conditions: z.array(z.string().regex(CONDITION_ID_RE)).min(1),
	})
	.strict();

export type ConditionsFilePayload = z.infer<typeof ConditionsFilePayloadSchema>;

/**
 * Emit the exact `--conditions-file` JSON payload shared with `catalog-replay.ts`
 * and `PAPER_CATALOG_CONDITIONS_FILE`. Enforces `confirmLockbox: true` for BOTH
 * `split: "lockbox"` and `split: "all"`.
 */
export function buildConditionsFilePayload(
	manifest: DatasetManifest,
	split: DatasetSplitRequest,
	options: { readonly confirmLockbox?: boolean } = {},
): ConditionsFilePayload {
	if (
		(split === "lockbox" || split === "all") &&
		options.confirmLockbox !== true
	) {
		throw new DatasetManifestError(
			"invalid_request",
			`confirmLockbox=true is required for split='${split}'`,
		);
	}
	const filtered = manifest.conditions
		.filter((c) => split === "all" || c.split === split)
		.map((c) => c.conditionId)
		.sort();
	if (filtered.length === 0) {
		throw new DatasetManifestError(
			"invalid_request",
			`dataset '${manifest.datasetId}' split '${split}' contains zero conditions`,
		);
	}
	return ConditionsFilePayloadSchema.parse({
		schemaVersion: 1,
		datasetId: manifest.datasetId,
		split,
		manifestSha256: manifest.manifestSha256,
		conditions: filtered,
	});
}

export class DatasetManifestError extends Error {
	readonly code: "invalid_request" | "not_found";

	constructor(code: "invalid_request" | "not_found", message: string) {
		super(message);
		this.name = "DatasetManifestError";
		this.code = code;
	}
}

function readRegularFileNoFollowBounded(
	filePath: string,
	maxBytes: number,
): string {
	const flags =
		constants.O_RDONLY |
		(constants.O_NOFOLLOW ?? 0) |
		(constants.O_NONBLOCK ?? 0);
	let fd: number;
	try {
		fd = openSync(filePath, flags);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ELOOP") {
			throw new DatasetManifestError(
				"invalid_request",
				`refusing symlink manifest path: ${path.basename(filePath)}`,
			);
		}
		throw new DatasetManifestError(
			"invalid_request",
			`unable to open manifest file: ${path.basename(filePath)}`,
		);
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) {
			throw new DatasetManifestError(
				"invalid_request",
				"manifest path is not a regular file",
			);
		}
		if (st.size > maxBytes) {
			throw new DatasetManifestError(
				"invalid_request",
				`manifest exceeds max size of ${maxBytes} bytes`,
			);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const buf = Buffer.allocUnsafe(Math.min(65_536, maxBytes + 1));
		while (true) {
			const read = readSync(fd, buf, 0, buf.length, null);
			if (read === 0) break;
			total += read;
			if (total > maxBytes) {
				throw new DatasetManifestError(
					"invalid_request",
					`manifest exceeds max size of ${maxBytes} bytes`,
				);
			}
			chunks.push(Buffer.from(buf.subarray(0, read)));
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * Safely resolve and validate one unique `<datasetId>.json` across
 * `<manifestsDir>/<family>/<datasetId>.json` using `O_NOFOLLOW` + canonical path
 * containment. Refuses 0 matches (`not_found`) and >1 matches (`invalid_request`).
 */
export function resolveDatasetManifestPath(
	manifestsDir: string,
	datasetId: string,
): string {
	if (!DATASET_ID_RE.test(datasetId)) {
		throw new DatasetManifestError(
			"invalid_request",
			`datasetId '${datasetId}' must match ^[a-z0-9][a-z0-9-]{0,63}$`,
		);
	}
	let rootReal: string;
	try {
		rootReal = realpathSync(manifestsDir);
	} catch {
		throw new DatasetManifestError(
			"not_found",
			`manifests directory does not exist for dataset '${datasetId}'`,
		);
	}

	const entries = readdirSync(rootReal, { withFileTypes: true }).sort((a, b) =>
		asciiCmp(a.name, b.name),
	);
	const matches: string[] = [];
	for (const entry of entries) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
		const familyDir = path.join(rootReal, entry.name);
		let familyReal: string;
		try {
			familyReal = realpathSync(familyDir);
		} catch {
			continue;
		}
		if (!familyReal.startsWith(`${rootReal}${path.sep}`)) continue;
		const candidate = path.join(familyReal, `${datasetId}.json`);
		const famFiles = new Set(readdirSync(familyReal));
		if (!famFiles.has(`${datasetId}.json`)) continue;
		let candReal: string;
		try {
			candReal = realpathSync(candidate);
		} catch {
			throw new DatasetManifestError(
				"invalid_request",
				`manifest path for '${datasetId}' cannot be resolved safely`,
			);
		}
		if (!candReal.startsWith(`${rootReal}${path.sep}`)) {
			throw new DatasetManifestError(
				"invalid_request",
				`manifest path for '${datasetId}' escaped manifests root`,
			);
		}
		matches.push(candidate);
	}

	if (matches.length === 0) {
		throw new DatasetManifestError(
			"not_found",
			`dataset manifest '${datasetId}' not found`,
		);
	}
	if (matches.length > 1) {
		throw new DatasetManifestError(
			"invalid_request",
			`datasetId '${datasetId}' is ambiguous across multiple families`,
		);
	}
	return matches[0] as string;
}

/** Load, verify `O_NOFOLLOW`, parse Zod schema, and verify `manifestSha256`. */
export function loadVerifiedDatasetManifest(
	manifestsDir: string,
	datasetId: string,
): { readonly manifestPath: string; readonly manifest: DatasetManifest } {
	const manifestPath = resolveDatasetManifestPath(manifestsDir, datasetId);
	const raw = readRegularFileNoFollowBounded(
		manifestPath,
		MAX_DATASET_MANIFEST_BYTES,
	);
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw);
	} catch {
		throw new DatasetManifestError(
			"invalid_request",
			`dataset manifest '${datasetId}' is not valid JSON`,
		);
	}
	const parsed = DatasetManifestSchema.safeParse(parsedJson);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new DatasetManifestError(
			"invalid_request",
			`invalid dataset manifest '${datasetId}': ${issue?.message ?? "schema error"}`,
		);
	}
	if (parsed.data.datasetId !== datasetId) {
		throw new DatasetManifestError(
			"invalid_request",
			`datasetId mismatch inside '${datasetId}.json'`,
		);
	}
	return { manifestPath, manifest: parsed.data };
}

/** List all valid manifests inside `<manifestsDir>/<family>/<datasetId>.json` sorted deterministically. */
export function listDatasetManifestIds(manifestsDir: string): string[] {
	let rootReal: string;
	try {
		rootReal = realpathSync(manifestsDir);
	} catch {
		return [];
	}
	const ids: string[] = [];
	for (const entry of readdirSync(rootReal, { withFileTypes: true })) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
		const famDir = path.join(rootReal, entry.name);
		for (const file of readdirSync(famDir)) {
			if (!file.endsWith(".json")) continue;
			ids.push(file.slice(0, -".json".length));
		}
	}
	return ids.sort(asciiCmp);
}

/** Validate explicit caller `envPrefix`/`bootId` against manifest `roots[]` pairs. */
export function assertRootsCompatibility(
	manifest: DatasetManifest,
	caller: {
		readonly envPrefix?: string;
		readonly bootId?: string;
	},
): void {
	const hasEnv = caller.envPrefix !== undefined;
	const hasBoot = caller.bootId !== undefined && caller.bootId !== "";
	if (hasEnv && hasBoot) {
		const matched = manifest.roots.some(
			(r) => r.envPrefix === caller.envPrefix && r.bootId === caller.bootId,
		);
		if (!matched) {
			throw new DatasetManifestError(
				"invalid_request",
				`root pair '${caller.envPrefix}${caller.bootId}' conflicts with manifest roots[]`,
			);
		}
		return;
	}
	if (hasEnv) {
		const envSet = new Set(manifest.roots.map((r) => r.envPrefix));
		if (!envSet.has(caller.envPrefix as string)) {
			throw new DatasetManifestError(
				"invalid_request",
				`envPrefix '${caller.envPrefix}' conflicts with manifest roots[]`,
			);
		}
	}
	if (hasBoot) {
		const bootSet = new Set(manifest.roots.map((r) => r.bootId));
		if (!bootSet.has(caller.bootId as string)) {
			throw new DatasetManifestError(
				"invalid_request",
				`bootId '${caller.bootId}' conflicts with manifest roots[]`,
			);
		}
	}
}
