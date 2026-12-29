// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/dataset-overlap-audit`
 * Purpose: Pure zero-leakage split overlap, chronological ordering, untimed-row,
 *   provenance, SHA-256, and cross-manifest lockbox auditor for curated
 *   `datasets/manifests/<family>/<dataset-id>.json` manifests
 *   (story.5071 / task.1791071414).
 * Scope: Pure validation helpers only. Zero filesystem I/O, zero network,
 *   zero DB, zero env reads.
 * Invariants:
 *   - ZERO_CONDITION_OVERLAP — every `conditionId` appears once in one split.
 *   - ZERO_EVENT_OVERLAP — every normalized `eventSlug` (`trim().toLowerCase()`)
 *     belongs to exactly one split.
 *   - STRICT_CHRONOLOGY — `max(dev timed) <= min(val timed)` AND
 *     `max(val timed) <= min(lockbox timed)` AND (when `val` is empty)
 *     `max(dev timed) <= min(lockbox timed)`. `missing_start_time`-tagged rows
 *     are excluded from `dev`'s timed upper bound and forbidden in `val`/`lockbox`.
 *   - CROSS_MANIFEST_LOCKBOX_GUARD — no manifest's `dev`/`val` split may contain
 *     any `conditionId` or normalized `eventSlug` sealed in any manifest's `lockbox`.
 *   - ZERO_PNL_FILTERING — `provenance.pnlFiltering === false`.
 * Links: https://poly.cognidao.org/knowledge/backtest-dataset-architecture,
 *   https://poly.cognidao.org/work/items/story.5071,
 *   https://poly.cognidao.org/work/items/task.1791071414
 * @public
 */

import {
	type DatasetManifest,
	DatasetManifestSchema,
	type DatasetSplit,
} from "./dataset-manifest";

export const MIN_SPLIT_POWER_EVENTS = 10;

export type DatasetAuditSeverity = "error" | "warning";

export interface DatasetAuditFinding {
	readonly code: string;
	readonly severity: DatasetAuditSeverity;
	readonly message: string;
	readonly datasetId?: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

export interface DatasetSplitCount {
	readonly conditions: number;
	readonly events: number;
}

export interface DatasetSplitTimeBounds {
	readonly minMs: number | null;
	readonly maxMs: number | null;
}

export interface DatasetAuditReport {
	readonly ok: boolean;
	readonly datasetId: string;
	readonly family: string;
	readonly findings: readonly DatasetAuditFinding[];
	readonly splitCounts: Readonly<Record<DatasetSplit, DatasetSplitCount>>;
	readonly timedBoundsMs: Readonly<
		Record<DatasetSplit, DatasetSplitTimeBounds>
	>;
}

export interface DatasetDirectoryAuditReport {
	readonly ok: boolean;
	readonly manifestCount: number;
	readonly reports: readonly DatasetAuditReport[];
	readonly findings: readonly DatasetAuditFinding[];
}

export function normalizeEventSlug(slug: string): string {
	return slug.trim().toLowerCase();
}

function emptyCounts(): Record<DatasetSplit, DatasetSplitCount> {
	return {
		dev: { conditions: 0, events: 0 },
		val: { conditions: 0, events: 0 },
		lockbox: { conditions: 0, events: 0 },
	};
}

function emptyBounds(): Record<DatasetSplit, DatasetSplitTimeBounds> {
	return {
		dev: { minMs: null, maxMs: null },
		val: { minMs: null, maxMs: null },
		lockbox: { minMs: null, maxMs: null },
	};
}

function parseIsoMs(raw: string | null | undefined): number | null {
	if (typeof raw !== "string" || raw.trim().length === 0) return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : null;
}

/**
 * Audit a single manifest for schema/SHA-256 validity, unbiased provenance,
 * zero conditionId/eventSlug overlap, strict chronological ordering across
 * `dev`/`val`/`lockbox`, and zero untimed rows in `val`/`lockbox`.
 */
export function auditDatasetManifest(
	manifest: DatasetManifest,
): DatasetAuditReport {
	const findings: DatasetAuditFinding[] = [];
	const datasetId =
		typeof manifest?.datasetId === "string" ? manifest.datasetId : "<unknown>";
	const family =
		typeof manifest?.family === "string" ? manifest.family : "<unknown>";

	const parsed = DatasetManifestSchema.safeParse(manifest);
	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			findings.push({
				code: "SCHEMA_OR_HASH_INVALID",
				severity: "error",
				datasetId,
				message: `${issue.path.join(".") || "manifest"}: ${issue.message}`,
			});
		}
		if (!Array.isArray(manifest?.conditions)) {
			return {
				ok: false,
				datasetId,
				family,
				findings,
				splitCounts: emptyCounts(),
				timedBoundsMs: emptyBounds(),
			};
		}
	}

	const m = parsed.success ? parsed.data : manifest;
	if (m.provenance?.pnlFiltering !== false) {
		findings.push({
			code: "PNL_FILTERING_FORBIDDEN",
			severity: "error",
			datasetId: m.datasetId,
			message: "provenance.pnlFiltering must be false",
		});
	}

	const cidSplit = new Map<string, DatasetSplit>();
	const eventSplit = new Map<string, DatasetSplit>();
	const splitEvents: Record<DatasetSplit, Set<string>> = {
		dev: new Set(),
		val: new Set(),
		lockbox: new Set(),
	};
	const splitConditions: Record<DatasetSplit, number> = {
		dev: 0,
		val: 0,
		lockbox: 0,
	};
	const bounds: Record<
		DatasetSplit,
		{ minMs: number | null; maxMs: number | null }
	> = {
		dev: { minMs: null, maxMs: null },
		val: { minMs: null, maxMs: null },
		lockbox: { minMs: null, maxMs: null },
	};

	const duplicateCids = new Set<string>();
	const overlapCids = new Set<string>();
	const overlapEvents = new Set<string>();
	const untimedLeakCids: string[] = [];

	for (const row of m.conditions) {
		const cid = row.conditionId.trim().toLowerCase();
		const normEvent = normalizeEventSlug(row.eventSlug);
		const split = row.split;

		splitConditions[split] += 1;
		splitEvents[split].add(normEvent);

		const prevCidSplit = cidSplit.get(cid);
		if (prevCidSplit !== undefined) {
			if (prevCidSplit === split) {
				duplicateCids.add(cid);
			} else {
				overlapCids.add(cid);
			}
		} else {
			cidSplit.set(cid, split);
		}

		const prevEventSplit = eventSplit.get(normEvent);
		if (prevEventSplit !== undefined && prevEventSplit !== split) {
			overlapEvents.add(normEvent);
		} else if (prevEventSplit === undefined) {
			eventSplit.set(normEvent, split);
		}

		const isTaggedMissing = row.statusTags.includes("missing_start_time");
		const startMs = parseIsoMs(row.gameStartTime);

		if (split === "val" || split === "lockbox") {
			if (isTaggedMissing || startMs === null) {
				untimedLeakCids.push(cid);
			} else {
				const b = bounds[split];
				if (b.minMs === null || startMs < b.minMs) b.minMs = startMs;
				if (b.maxMs === null || startMs > b.maxMs) b.maxMs = startMs;
			}
		} else {
			// dev: exclude missing_start_time-tagged rows (including mixed sibling
			// groups routed to dev per dataset-manifest.ts:656-657) from timed upper bound.
			if (!isTaggedMissing && startMs !== null) {
				const b = bounds.dev;
				if (b.minMs === null || startMs < b.minMs) b.minMs = startMs;
				if (b.maxMs === null || startMs > b.maxMs) b.maxMs = startMs;
			}
		}
	}

	if (duplicateCids.size > 0) {
		findings.push({
			code: "DUPLICATE_CONDITION_ID",
			severity: "error",
			datasetId: m.datasetId,
			message: `${duplicateCids.size} duplicate conditionId(s) found within the same split`,
			details: { sample: [...duplicateCids].sort().slice(0, 5) },
		});
	}
	if (overlapCids.size > 0) {
		findings.push({
			code: "CONDITION_ID_SPLIT_OVERLAP",
			severity: "error",
			datasetId: m.datasetId,
			message: `${overlapCids.size} conditionId(s) appear in multiple splits`,
			details: { sample: [...overlapCids].sort().slice(0, 5) },
		});
	}
	if (overlapEvents.size > 0) {
		findings.push({
			code: "EVENT_SLUG_SPLIT_OVERLAP",
			severity: "error",
			datasetId: m.datasetId,
			message: `${overlapEvents.size} normalized eventSlug(s) appear in multiple splits`,
			details: { sample: [...overlapEvents].sort().slice(0, 5) },
		});
	}
	if (untimedLeakCids.length > 0) {
		findings.push({
			code: "UNTIMED_ROW_IN_VAL_OR_LOCKBOX",
			severity: "error",
			datasetId: m.datasetId,
			message: `${untimedLeakCids.length} missing_start_time or null/unparseable row(s) found in val/lockbox`,
			details: { sample: [...untimedLeakCids].sort().slice(0, 5) },
		});
	}

	if (
		bounds.dev.maxMs !== null &&
		bounds.val.minMs !== null &&
		bounds.dev.maxMs > bounds.val.minMs
	) {
		findings.push({
			code: "CHRONOLOGY_DEV_AFTER_VAL",
			severity: "error",
			datasetId: m.datasetId,
			message: `max(dev timed) ${new Date(bounds.dev.maxMs).toISOString()} > min(val timed) ${new Date(bounds.val.minMs).toISOString()}`,
			details: { devMaxMs: bounds.dev.maxMs, valMinMs: bounds.val.minMs },
		});
	}
	if (
		bounds.val.maxMs !== null &&
		bounds.lockbox.minMs !== null &&
		bounds.val.maxMs > bounds.lockbox.minMs
	) {
		findings.push({
			code: "CHRONOLOGY_VAL_AFTER_LOCKBOX",
			severity: "error",
			datasetId: m.datasetId,
			message: `max(val timed) ${new Date(bounds.val.maxMs).toISOString()} > min(lockbox timed) ${new Date(bounds.lockbox.minMs).toISOString()}`,
			details: {
				valMaxMs: bounds.val.maxMs,
				lockboxMinMs: bounds.lockbox.minMs,
			},
		});
	}
	if (
		bounds.dev.maxMs !== null &&
		bounds.lockbox.minMs !== null &&
		bounds.dev.maxMs > bounds.lockbox.minMs
	) {
		findings.push({
			code: "CHRONOLOGY_DEV_AFTER_LOCKBOX",
			severity: "error",
			datasetId: m.datasetId,
			message: `max(dev timed) ${new Date(bounds.dev.maxMs).toISOString()} > min(lockbox timed) ${new Date(bounds.lockbox.minMs).toISOString()}`,
			details: {
				devMaxMs: bounds.dev.maxMs,
				lockboxMinMs: bounds.lockbox.minMs,
			},
		});
	}

	const splitCounts: Record<DatasetSplit, DatasetSplitCount> = {
		dev: { conditions: splitConditions.dev, events: splitEvents.dev.size },
		val: { conditions: splitConditions.val, events: splitEvents.val.size },
		lockbox: {
			conditions: splitConditions.lockbox,
			events: splitEvents.lockbox.size,
		},
	};

	for (const split of ["dev", "val", "lockbox"] as const) {
		if (splitCounts[split].events < MIN_SPLIT_POWER_EVENTS) {
			findings.push({
				code: "LOW_SPLIT_POWER",
				severity: "warning",
				datasetId: m.datasetId,
				message: `split '${split}' has ${splitCounts[split].events} event(s) (< ${MIN_SPLIT_POWER_EVENTS})`,
				details: { split, events: splitCounts[split].events },
			});
		}
	}

	const hasError = findings.some((f) => f.severity === "error");
	return {
		ok: !hasError,
		datasetId: m.datasetId,
		family: m.family,
		findings,
		splitCounts,
		timedBoundsMs: bounds,
	};
}

/**
 * Audit a collection of manifests together, enforcing per-manifest invariants,
 * unique `(family, datasetId)`, and cross-manifest lockbox sealing across BOTH
 * `conditionId` and normalized `eventSlug`.
 */
export function auditDatasetManifestDirectory(
	manifests: readonly DatasetManifest[],
): DatasetDirectoryAuditReport {
	const reports: DatasetAuditReport[] = [];
	const findings: DatasetAuditFinding[] = [];

	const seenKeys = new Set<string>();
	const sealedLockboxCids = new Map<string, Set<string>>();
	const sealedLockboxEvents = new Map<string, Set<string>>();

	for (const manifest of manifests) {
		const report = auditDatasetManifest(manifest);
		reports.push(report);
		findings.push(...report.findings);

		const key = `${report.family}/${report.datasetId}`;
		if (seenKeys.has(key)) {
			findings.push({
				code: "DUPLICATE_MANIFEST_KEY",
				severity: "error",
				datasetId: report.datasetId,
				message: `duplicate manifest key '${key}'`,
			});
		} else {
			seenKeys.add(key);
		}

		if (!Array.isArray(manifest?.conditions)) continue;
		for (const row of manifest.conditions) {
			if (row?.split !== "lockbox") continue;
			const cid = row.conditionId.trim().toLowerCase();
			const normEvent = normalizeEventSlug(row.eventSlug);
			let cidOwners = sealedLockboxCids.get(cid);
			if (!cidOwners) {
				cidOwners = new Set();
				sealedLockboxCids.set(cid, cidOwners);
			}
			cidOwners.add(report.datasetId);

			let evOwners = sealedLockboxEvents.get(normEvent);
			if (!evOwners) {
				evOwners = new Set();
				sealedLockboxEvents.set(normEvent, evOwners);
			}
			evOwners.add(report.datasetId);
		}
	}

	for (const manifest of manifests) {
		if (!Array.isArray(manifest?.conditions)) continue;
		const datasetId =
			typeof manifest.datasetId === "string" ? manifest.datasetId : "<unknown>";
		const leakedCids: Array<{ cid: string; owners: string[] }> = [];
		const leakedEvents: Array<{ eventSlug: string; owners: string[] }> = [];
		const seenLeakedEvents = new Set<string>();

		for (const row of manifest.conditions) {
			if (row?.split !== "dev" && row?.split !== "val") continue;
			const cid = row.conditionId.trim().toLowerCase();
			const normEvent = normalizeEventSlug(row.eventSlug);

			const cidOwners = sealedLockboxCids.get(cid);
			if (cidOwners && cidOwners.size > 0) {
				leakedCids.push({ cid, owners: [...cidOwners].sort() });
			}
			const evOwners = sealedLockboxEvents.get(normEvent);
			if (evOwners && evOwners.size > 0 && !seenLeakedEvents.has(normEvent)) {
				seenLeakedEvents.add(normEvent);
				leakedEvents.push({
					eventSlug: normEvent,
					owners: [...evOwners].sort(),
				});
			}
		}

		if (leakedCids.length > 0) {
			findings.push({
				code: "CROSS_MANIFEST_LOCKBOX_LEAK_CID",
				severity: "error",
				datasetId,
				message: `${leakedCids.length} dev/val conditionId(s) appear in a sealed lockbox`,
				details: { sample: leakedCids.slice(0, 5) },
			});
		}
		if (leakedEvents.length > 0) {
			findings.push({
				code: "CROSS_MANIFEST_LOCKBOX_LEAK_EVENT",
				severity: "error",
				datasetId,
				message: `${leakedEvents.length} dev/val normalized eventSlug(s) appear in a sealed lockbox`,
				details: { sample: leakedEvents.slice(0, 5) },
			});
		}
	}

	const hasError = findings.some((f) => f.severity === "error");
	return {
		ok: !hasError,
		manifestCount: manifests.length,
		reports,
		findings,
	};
}
