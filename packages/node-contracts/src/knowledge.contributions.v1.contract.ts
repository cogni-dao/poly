// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@contracts/knowledge.contributions.v1.contract`
 * Purpose: HTTP request/response contract for the external-agent knowledge contribution flow.
 *   Mounted per-node at /api/v1/knowledge/contributions on every knowledge-capable node.
 * Scope: Zod schemas and types for the wire format. Does not contain business logic.
 * Invariants:
 *   - Contract remains stable; breaking changes require new version
 *   - All consumers use z.infer types
 *   - Server stamps branch edits with source_ref='contribution:<id>:<seq>'
 *   - confidencePct is optional (1-95) on insert/update edits; an agent's new row is capped at 30;
 *     an update that omits it keeps the stored value (see knowledge-confidence-policy)
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-contribution-flow, https://node-template.cognidao.org/knowledge/knowledge-confidence-guide, https://node-template.cognidao.org/knowledge/expertise-hosted-once, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/knowledge-data-plane.md
 * @internal
 */

import { TocCitationParityReportSchema } from "@cogni/knowledge-store/contracts";
import {
	ContributionCitationDiffEntrySchema,
	ContributionCommitRecordSchema,
	ContributionDiffEntrySchema,
	ContributionMergePreviewSchema,
	ContributionMessageSchema,
	ContributionRecordSchema,
	KnowledgeContributionEditSchema,
	WrittenRowConfidenceSchema,
} from "@cogni/knowledge-store/contribution-schemas";
import { z } from "zod";

export { ContributionMergePreviewSchema, ContributionMessageSchema };
export type ContributionMergePreview = z.infer<
	typeof ContributionMergePreviewSchema
>;

export const ContributionsCreateRequestSchema = z.object({
	message: ContributionMessageSchema,
	edits: z.array(KnowledgeContributionEditSchema).min(1).max(50),
	idempotencyKey: z.string().min(8).max(64).optional(),
});
export type ContributionsCreateRequest = z.infer<
	typeof ContributionsCreateRequestSchema
>;

export const ContributionAppendCommitRequestSchema = z.object({
	message: ContributionMessageSchema,
	edits: z.array(KnowledgeContributionEditSchema).min(1).max(50),
});
export type ContributionAppendCommitRequest = z.infer<
	typeof ContributionAppendCommitRequestSchema
>;

/** The hub guide that says how to choose confidencePct. */
export const CONFIDENCE_GUIDE_ID = "knowledge-confidence-guide";

/**
 * The one hosted copy of the guide. Forks link to it and never serve their own
 * (expertise-hosted-once), so the hint is the same URL on every node.
 */
export const CONFIDENCE_GUIDE_URL = `https://node-template.cognidao.org/knowledge/${CONFIDENCE_GUIDE_ID}`;

/**
 * Carried by the 2xx response of a contribution create or commit: the guide to
 * follow and the confidence each written row actually stored, so the writer can
 * check the value against the guide.
 */
export const ConfidenceGuideHintSchema = z.object({
	id: z.literal(CONFIDENCE_GUIDE_ID),
	url: z.string(),
	rows: z.array(WrittenRowConfidenceSchema),
});
export type ConfidenceGuideHint = z.infer<typeof ConfidenceGuideHintSchema>;

export function confidenceGuideHint(
	rows: ConfidenceGuideHint["rows"] | undefined,
): ConfidenceGuideHint {
	return {
		id: CONFIDENCE_GUIDE_ID,
		url: CONFIDENCE_GUIDE_URL,
		rows: rows ?? [],
	};
}

export const ContributionCreateResponseSchema = ContributionRecordSchema.extend(
	{ confidenceGuide: ConfidenceGuideHintSchema },
);
export type ContributionCreateResponse = z.infer<
	typeof ContributionCreateResponseSchema
>;

export const ContributionAppendCommitResponseSchema =
	ContributionCommitRecordSchema.extend({
		confidenceGuide: ConfidenceGuideHintSchema,
	});
export type ContributionAppendCommitResponse = z.infer<
	typeof ContributionAppendCommitResponseSchema
>;

export const ContributionsListQuerySchema = z.object({
	state: z.enum(["open", "merged", "closed", "all"]).optional().default("open"),
	principalId: z.string().optional(),
	limit: z.number().int().min(1).max(100).optional().default(20),
});
export type ContributionsListQuery = z.infer<
	typeof ContributionsListQuerySchema
>;

export const ContributionMergeRequestSchema = z.object({
	confidencePct: z.number().int().min(30).max(95).optional(),
});
export type ContributionMergeRequest = z.infer<
	typeof ContributionMergeRequestSchema
>;

export const ContributionCloseRequestSchema = z.object({
	reason: z.string().min(1).max(512),
});
export type ContributionCloseRequest = z.infer<
	typeof ContributionCloseRequestSchema
>;

export type ContributionRecord = z.infer<typeof ContributionRecordSchema>;

export type ContributionCommitRecord = z.infer<
	typeof ContributionCommitRecordSchema
>;

export type ContributionDiffEntry = z.infer<typeof ContributionDiffEntrySchema>;

export type ContributionCitationDiffEntry = z.infer<
	typeof ContributionCitationDiffEntrySchema
>;

export const ContributionsListResponseSchema = z.object({
	contributions: z.array(ContributionRecordSchema),
});
export type ContributionsListResponse = z.infer<
	typeof ContributionsListResponseSchema
>;

export const ContributionDiffResponseSchema = z.object({
	contributionId: z.string(),
	branch: z.string(),
	entries: z.array(ContributionDiffEntrySchema),
	/** Every citation edge the contribution adds, removes or re-contexts. */
	citations: z.array(ContributionCitationDiffEntrySchema),
	/** Bounded same-hub Markdown ToC-to-citations parity report for the diff. */
	parity: TocCitationParityReportSchema.optional(),
});
export type ContributionDiffResponse = z.infer<
	typeof ContributionDiffResponseSchema
>;

export const ContributionCommitsResponseSchema = z.object({
	contributionId: z.string(),
	commits: z.array(ContributionCommitRecordSchema),
});
export type ContributionCommitsResponse = z.infer<
	typeof ContributionCommitsResponseSchema
>;

export const ContributionMergeResponseSchema = z.object({
	contributionId: z.string(),
	commitHash: z.string(),
});
export type ContributionMergeResponse = z.infer<
	typeof ContributionMergeResponseSchema
>;

export const CONTRIBUTION_STATUS_MAX_IDS = 50;

const CONTRIBUTION_PATH_RE =
	/^\/knowledge\/(?:inbox|contributions)\/([^/]+)\/?$/;
const CONTRIBUTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

/**
 * Normalize a bare contribution id or `/knowledge/{inbox|contributions}/{id}` path/URL
 * to its validated contribution id, returning `null` for malformed inputs.
 */
export function normalizeContributionId(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;

	let segment: string;
	if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
		let url: URL;
		try {
			url = new URL(trimmed);
		} catch {
			return null;
		}
		const match = CONTRIBUTION_PATH_RE.exec(url.pathname);
		if (!match?.[1]) return null;
		segment = match[1];
	} else if (trimmed.startsWith("/")) {
		const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? "";
		const match = CONTRIBUTION_PATH_RE.exec(pathOnly);
		if (!match?.[1]) return null;
		segment = match[1];
	} else {
		segment = trimmed;
	}

	let decoded: string;
	try {
		decoded = decodeURIComponent(segment);
	} catch {
		return null;
	}
	return CONTRIBUTION_ID_RE.test(decoded) ? decoded : null;
}

export const ContributionsStatusRequestSchema = z
	.object({
		ids: z
			.array(z.string().trim().min(1).max(512))
			.max(CONTRIBUTION_STATUS_MAX_IDS)
			.optional(),
		includeOpen: z.boolean().optional().default(false),
		checkMerge: z.boolean().optional().default(true),
	})
	.refine((d) => (d.ids !== undefined && d.ids.length > 0) || d.includeOpen, {
		message: "provide at least one id in ids or set includeOpen: true",
		path: ["ids"],
	});
export type ContributionsStatusRequest = z.infer<
	typeof ContributionsStatusRequestSchema
>;

export const ContributionStatusStateSchema = z.enum([
	"open",
	"merged",
	"closed",
	"not_found",
]);
export type ContributionStatusState = z.infer<
	typeof ContributionStatusStateSchema
>;

export const ContributionStatusMergeSchema = z.enum([
	"clean",
	"conflicted",
	"changed",
	"unavailable",
	"skipped",
	"not_applicable",
]);
export type ContributionStatusMerge = z.infer<
	typeof ContributionStatusMergeSchema
>;

export const ContributionStatusItemSchema = z.object({
	contributionId: z.string(),
	state: ContributionStatusStateSchema,
	mergeStatus: ContributionStatusMergeSchema,
	mergeReason: ContributionMergePreviewSchema.shape.reason,
	conflicts: ContributionMergePreviewSchema.shape.conflicts,
	message: z.string().nullable(),
	commitCount: z.number().int().nullable(),
	headCommit: z.string().nullable(),
	mainCommit: z.string().nullable(),
	mergedCommit: z.string().nullable(),
	closedReason: z.string().nullable(),
	createdAt: z.string().nullable(),
	resolvedAt: z.string().nullable(),
	checkedAt: z.string(),
	cached: z.boolean(),
});
export type ContributionStatusItem = z.infer<
	typeof ContributionStatusItemSchema
>;

export const ContributionsStatusSummarySchema = z.object({
	total: z.number().int().nonnegative(),
	openClean: z.number().int().nonnegative(),
	openConflicted: z.number().int().nonnegative(),
	openOther: z.number().int().nonnegative(),
	merged: z.number().int().nonnegative(),
	closed: z.number().int().nonnegative(),
	notFound: z.number().int().nonnegative(),
});
export type ContributionsStatusSummary = z.infer<
	typeof ContributionsStatusSummarySchema
>;

export const ContributionsStatusResponseSchema = z.object({
	checkedAt: z.string(),
	mainCommit: z.string().nullable(),
	truncated: z.boolean(),
	summary: ContributionsStatusSummarySchema,
	items: z.array(ContributionStatusItemSchema),
});
export type ContributionsStatusResponse = z.infer<
	typeof ContributionsStatusResponseSchema
>;
