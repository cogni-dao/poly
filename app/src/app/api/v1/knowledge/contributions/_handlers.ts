// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/contributions/_handlers`
 * Purpose: HTTP handlers for the external-agent knowledge contribution surface.
 *   Pulls the framework-agnostic ContributionService from the container, maps
 *   SessionUser → Principal, and translates typed service errors to HTTP statuses.
 * Scope: Operator-side wiring only. Mirrors poly's identical handler set.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER, KNOWLEDGE_MERGE_REQUIRES_ADMIN_SESSION.
 * Side-effects: IO (HTTP response, Doltgres read/write via container service)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-contribution-flow, packages/knowledge-store
 * @internal
 */

import {
	CitationTargetNotFoundError,
	CitationTypeMismatchError,
	ConfidencePolicyError,
	ContributionConflictError,
	ContributionForbiddenError,
	ContributionNotFoundError,
	ContributionQuotaError,
	ContributionStateError,
	DomainNotRegisteredError,
	EmptyKnowledgePatchError,
	KnowledgeBusyError,
	KnowledgeGateError,
	NodeAdminRequiredError,
	type PrincipalAuthSource,
	sessionUserToPrincipal,
} from "@cogni/knowledge-store";
import {
	CONTRIBUTION_STATUS_MAX_IDS,
	ContributionAppendCommitRequestSchema,
	ContributionCloseRequestSchema,
	ContributionDiffResponseSchema,
	type ContributionMergePreview,
	ContributionMergeRequestSchema,
	type ContributionRecord,
	type ContributionStatusItem,
	ContributionsCreateRequestSchema,
	ContributionsListQuerySchema,
	ContributionsStatusRequestSchema,
	type ContributionsStatusSummary,
	confidenceGuideHint,
	normalizeContributionId,
} from "@cogni/node-contracts";
import type { SessionUser } from "@cogni/node-shared";
import { calculatorShape } from "@cogni-dao/metrics";
import {
	displayFits,
	KpiBindingsSchema,
	StoredMetricSpecSchema,
} from "@cogni-dao/metrics/contracts";
import { NextResponse } from "next/server";
import pLimit from "p-limit";
import type { Logger } from "pino";

import { getContainer } from "@/bootstrap/container";
import { EVENT_NAMES, logEvent } from "@/shared/observability";
import { processSingleton } from "@/shared/util/process-singleton";

const MAX_PREVIEW_CACHE_ENTRIES = 512;
const PREVIEW_BATCH_BUDGET_MS = 20_000;
const DOLT_COMMIT_HASH_RE = /^[0-9a-v]{32}$/;
const PREVIEW_CACHE_SINGLETON_KEY = "poly.knowledge.merge-preview-cache.v1";
const PREVIEW_SINGLEFLIGHT_SINGLETON_KEY =
	"poly.knowledge.merge-preview-singleflight.v1";

interface CachedMergePreviewVerdict {
	readonly status: "clean" | "conflicted";
	readonly conflicts: ReadonlyArray<
		ContributionMergePreview["conflicts"][number]
	>;
	readonly checkedAt: string;
}

function previewCache(): Map<string, CachedMergePreviewVerdict> {
	return processSingleton(
		PREVIEW_CACHE_SINGLETON_KEY,
		() => new Map<string, CachedMergePreviewVerdict>(),
	);
}

function previewSingleflight(): Map<string, Promise<ContributionMergePreview>> {
	return processSingleton(
		PREVIEW_SINGLEFLIGHT_SINGLETON_KEY,
		() => new Map<string, Promise<ContributionMergePreview>>(),
	);
}

function cloneConflicts(
	conflicts: ReadonlyArray<ContributionMergePreview["conflicts"][number]>,
): ContributionMergePreview["conflicts"] {
	return conflicts.map((c) => ({
		table: c.table,
		dataConflicts: c.dataConflicts,
		schemaConflicts: c.schemaConflicts,
	}));
}

function previewCacheKey(
	mainCommit: string,
	contributionId: string,
	headCommit: string,
): string {
	return `${mainCommit}:${contributionId}:${headCommit}`;
}

function getCachedPreview(
	mainCommit: string,
	contributionId: string,
	headCommit: string,
): ContributionMergePreview | null {
	if (
		!DOLT_COMMIT_HASH_RE.test(mainCommit) ||
		!DOLT_COMMIT_HASH_RE.test(headCommit)
	) {
		return null;
	}
	const cache = previewCache();
	const key = previewCacheKey(mainCommit, contributionId, headCommit);
	const entry = cache.get(key);
	if (!entry) return null;
	// Refresh LRU recency.
	cache.delete(key);
	cache.set(key, entry);
	return {
		contributionId,
		status: entry.status,
		mainCommit,
		contributionCommit: headCommit,
		checkedAt: entry.checkedAt,
		reason: null,
		conflicts: cloneConflicts(entry.conflicts),
	};
}

function setCachedPreview(
	contributionId: string,
	preview: ContributionMergePreview,
): void {
	if (preview.status !== "clean" && preview.status !== "conflicted") return;
	if (
		!preview.mainCommit ||
		!preview.contributionCommit ||
		!DOLT_COMMIT_HASH_RE.test(preview.mainCommit) ||
		!DOLT_COMMIT_HASH_RE.test(preview.contributionCommit)
	) {
		return;
	}
	const cache = previewCache();
	const key = previewCacheKey(
		preview.mainCommit,
		contributionId,
		preview.contributionCommit,
	);
	if (cache.has(key)) cache.delete(key);
	while (cache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
	cache.set(key, {
		status: preview.status,
		conflicts: cloneConflicts(preview.conflicts),
		checkedAt: preview.checkedAt,
	});
}

async function readMainCommit(): Promise<string | null> {
	const store = getContainer().knowledgeStorePort;
	if (!store?.currentCommit) return null;
	try {
		const commit = await store.currentCommit();
		return typeof commit === "string" && DOLT_COMMIT_HASH_RE.test(commit)
			? commit
			: null;
	} catch {
		return null;
	}
}

async function singleflightPreviewMerge(
	svc: NonNullable<ReturnType<typeof service>>,
	mainCommit: string | null,
	contributionId: string,
	headCommit: string | null,
): Promise<{ preview: ContributionMergePreview; coalesced: boolean }> {
	const inflight = previewSingleflight();
	const key = `${mainCommit ?? "live"}:${contributionId}:${headCommit ?? "none"}`;
	const existing = inflight.get(key);
	if (existing) {
		const preview = await existing;
		return {
			preview: { ...preview, conflicts: cloneConflicts(preview.conflicts) },
			coalesced: true,
		};
	}
	const promise = svc
		.previewMerge(contributionId)
		.then((preview) => {
			setCachedPreview(contributionId, preview);
			return preview;
		})
		.finally(() => {
			inflight.delete(key);
		});
	inflight.set(key, promise);
	const preview = await promise;
	return {
		preview: { ...preview, conflicts: cloneConflicts(preview.conflicts) },
		coalesced: false,
	};
}

/** Test-only reset of the process-wide merge-preview LRU cache and singleflight map. */
export function clearMergePreviewCacheForTest(): void {
	previewCache().clear();
	previewSingleflight().clear();
}

function service() {
	const svc = getContainer().knowledgeContributionService;
	if (!svc) {
		return null;
	}
	return svc;
}

/**
 * Detect whether the request resolved via Bearer agent token vs NextAuth cookie.
 * `wrapRouteHandlerWithLogging` resolves both paths to a `SessionUser`; this
 * inspection is the only place we re-derive the auth source for the
 * KNOWLEDGE_LOOP_CLOSED_VIA_SIGNED_IN_USER gate.
 */
function authSource(request: Request): PrincipalAuthSource {
	const authz = request.headers.get("authorization") ?? "";
	return authz.toLowerCase().startsWith("bearer ") ? "bearer" : "session";
}

/**
 * A node-admin refusal, matched by shape as well as class. In the production bundle the error the service
 * throws can come from a different module instance than this file's import, so `instanceof` alone missed
 * it and every refusal became a 500 (bug.5677, prod 2026-12-01 reqId 137ef73b).
 */
function isNodeAdminRefusal(e: unknown): e is NodeAdminRequiredError {
	if (e instanceof NodeAdminRequiredError) return true;
	if (!(e instanceof Error) || e.name !== "NodeAdminRequiredError")
		return false;
	const status = (e as { status?: unknown }).status;
	return status === 403 || status === 503;
}

function mapError(e: unknown): NextResponse {
	// Admission control refused, reserved, or lock-contended: nothing was
	// applied, so this is retryable capacity pressure, never a client conflict.
	// 409 here would tell an agent its write was rejected on the merits.
	if (e instanceof KnowledgeBusyError)
		return NextResponse.json(
			{ error: e.message, retryable: true },
			{ status: 503, headers: { "Retry-After": "2" } },
		);
	if (e instanceof ContributionForbiddenError)
		return NextResponse.json({ error: e.message }, { status: 403 });
	if (e instanceof ContributionNotFoundError)
		return NextResponse.json({ error: e.message }, { status: 404 });
	if (e instanceof ContributionStateError)
		return NextResponse.json({ error: e.message }, { status: 409 });
	if (e instanceof ContributionConflictError)
		return NextResponse.json(
			{ error: e.message, ...(e.code ? { code: e.code } : {}) },
			{ status: 409 },
		);
	if (e instanceof ContributionQuotaError)
		return NextResponse.json({ error: e.message }, { status: 429 });
	if (e instanceof DomainNotRegisteredError)
		return NextResponse.json({ error: e.message }, { status: 400 });
	if (e instanceof ConfidencePolicyError)
		return NextResponse.json({ error: e.message }, { status: 400 });
	if (e instanceof EmptyKnowledgePatchError)
		return NextResponse.json({ error: e.message }, { status: 400 });
	// MERGE_IS_NODE_ADMIN: the service refused a merge, or a close of another's
	// inbox, before any side effect: 403 authz_denied, or 503 authz_unavailable.
	if (isNodeAdminRefusal(e)) {
		getContainer().log.warn(
			{ errorCode: e.errorCode, reason: e.reason, action: e.action },
			"knowledge node-admin check refused",
		);
		return NextResponse.json(
			{ error: e.message, errorCode: e.errorCode, action: e.action },
			{ status: e.status },
		);
	}
	// A cite/EDO edit whose target resolves on neither the branch nor main, or
	// whose edge type doesn't match the cited entry_type, is a client error â
	// never a 500 (bug.5024). The cross-plane (main âª branch) resolution lives in
	// the adapter; these map the genuinely-absent / mistyped cases to typed 4xx.
	if (e instanceof CitationTargetNotFoundError)
		return NextResponse.json(
			{ error: e.message, code: "cited_not_found" },
			{ status: 404 },
		);
	if (e instanceof CitationTypeMismatchError)
		return NextResponse.json(
			{ error: e.message, code: "edge_type_mismatch" },
			{ status: 400 },
		);
	if (e instanceof KnowledgeGateError)
		return NextResponse.json(
			{
				error: "knowledge gate rejected write",
				code: "knowledge_gate_failed",
				issues: e.errors,
			},
			{ status: 400 },
		);
	throw e;
}

export async function handleCreate(
	request: Request,
	sessionUser: SessionUser | null,
): Promise<NextResponse> {
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
	}
	const parsed = ContributionsCreateRequestSchema.safeParse(body);
	if (!parsed.success)
		return NextResponse.json(
			{ error: "invalid input", issues: parsed.error.issues },
			{ status: 400 },
		);

	for (const edit of parsed.data.edits) {
		if (edit.op !== "insert" && edit.op !== "update") continue;
		const entry = edit.entry;
		if (entry.metricSpec != null) {
			const invalid = validateMetricSpec(
				entry.metricSpec,
				entry.id ?? ("targetRowId" in edit ? edit.targetRowId : "metric"),
				entry.title,
			);
			if (invalid) return invalid;
		}
		if (
			entry.kpiBindings != null &&
			!KpiBindingsSchema.safeParse(entry.kpiBindings).success
		)
			return NextResponse.json(
				{ error: "invalid KPI bindings" },
				{ status: 400 },
			);
		if (
			entry.entryType === "hypothesis" &&
			Array.isArray(entry.kpiBindings) &&
			entry.kpiBindings.length &&
			!entry.kpiBindings.every(
				(binding) => binding.evaluationAt && binding.baselineObservationId,
			)
		)
			return NextResponse.json(
				{
					error:
						"hypothesis KPI bindings require a fixed evaluation and baseline observation",
				},
				{ status: 422 },
			);
	}
	const principal = sessionUserToPrincipal(sessionUser, authSource(request));
	const createBody = {
		message: parsed.data.message,
		edits: parsed.data.edits,
		...(parsed.data.idempotencyKey
			? { idempotencyKey: parsed.data.idempotencyKey }
			: {}),
	};
	try {
		const { writtenRows, ...record } = await svc.create({
			principal,
			body: createBody,
		});
		return NextResponse.json(
			{
				...record,
				confidenceGuide: confidenceGuideHint(writtenRows),
			},
			{ status: 201 },
		);
	} catch (e) {
		return mapError(e);
	}
}

export async function handleList(
	request: Request,
	sessionUser: SessionUser | null,
): Promise<NextResponse> {
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	const url = new URL(request.url);
	const stateParam = url.searchParams.get("state");
	const principalIdParam = url.searchParams.get("principalId");
	const limitParam = url.searchParams.get("limit");

	const parsed = ContributionsListQuerySchema.safeParse({
		state: stateParam ?? undefined,
		principalId: principalIdParam ?? undefined,
		limit: limitParam ? Number(limitParam) : undefined,
	});
	if (!parsed.success)
		return NextResponse.json(
			{ error: "invalid query", issues: parsed.error.issues },
			{ status: 400 },
		);

	const principal = sessionUserToPrincipal(sessionUser, authSource(request));
	const query = {
		state: parsed.data.state,
		limit: parsed.data.limit,
		...(parsed.data.principalId
			? { principalId: parsed.data.principalId }
			: {}),
	};
	const records = await svc.list({ principal, query });
	return NextResponse.json({ contributions: records });
}

export async function handleGetById(
	contributionId: string,
	sessionUser: SessionUser | null,
): Promise<NextResponse> {
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	const record = await svc.getById(contributionId);
	if (!record)
		return NextResponse.json(
			{ error: `contribution not found: ${contributionId}` },
			{ status: 404 },
		);
	return NextResponse.json(record);
}

export async function handleAppendCommit(
	request: Request,
	contributionId: string,
	sessionUser: SessionUser | null,
): Promise<NextResponse> {
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
	}
	const parsed = ContributionAppendCommitRequestSchema.safeParse(body);
	if (!parsed.success)
		return NextResponse.json(
			{ error: "invalid input", issues: parsed.error.issues },
			{ status: 400 },
		);

	for (const edit of parsed.data.edits) {
		if (edit.op !== "insert" && edit.op !== "update") continue;
		const entry = edit.entry;
		if (entry.metricSpec != null) {
			const invalid = validateMetricSpec(
				entry.metricSpec,
				entry.id ?? ("targetRowId" in edit ? edit.targetRowId : "metric"),
				entry.title,
			);
			if (invalid) return invalid;
		}
		if (
			entry.kpiBindings != null &&
			!KpiBindingsSchema.safeParse(entry.kpiBindings).success
		)
			return NextResponse.json(
				{ error: "invalid KPI bindings" },
				{ status: 400 },
			);
		if (
			entry.entryType === "hypothesis" &&
			Array.isArray(entry.kpiBindings) &&
			entry.kpiBindings.length &&
			!entry.kpiBindings.every(
				(binding) => binding.evaluationAt && binding.baselineObservationId,
			)
		)
			return NextResponse.json(
				{
					error:
						"hypothesis KPI bindings require a fixed evaluation and baseline observation",
				},
				{ status: 422 },
			);
	}
	const principal = sessionUserToPrincipal(sessionUser, authSource(request));
	try {
		const { writtenRows, ...commit } = await svc.appendCommit({
			principal,
			contributionId,
			body: parsed.data,
		});
		return NextResponse.json(
			{
				...commit,
				confidenceGuide: confidenceGuideHint(writtenRows),
			},
			{ status: 201 },
		);
	} catch (e) {
		return mapError(e);
	}
}

export async function handleListCommits(
	contributionId: string,
	sessionUser: SessionUser | null,
): Promise<NextResponse> {
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	try {
		const record = await svc.getById(contributionId);
		if (!record)
			return NextResponse.json(
				{ error: `contribution not found: ${contributionId}` },
				{ status: 404 },
			);
		const commits = await svc.listCommits(contributionId);
		return NextResponse.json({ contributionId, commits });
	} catch (e) {
		return mapError(e);
	}
}

export async function handleDiff(
	contributionId: string,
	sessionUser: SessionUser | null,
	log: Logger,
	reqId: string,
	routeId: string,
): Promise<NextResponse> {
	const startedAt = Date.now();
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	const record = await svc.getById(contributionId);
	if (!record)
		return NextResponse.json(
			{ error: `contribution not found: ${contributionId}` },
			{ status: 404 },
		);
	try {
		const [entries, citations] = await Promise.all([
			svc.diff(contributionId),
			svc.diffCitations(contributionId),
		]);
		let parity: Awaited<ReturnType<typeof svc.diffParity>> | undefined;
		if (typeof svc.diffParity === "function") {
			try {
				parity = await svc.diffParity(contributionId, { entries, citations });
				log.info(
					{
						event: EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY,
						routeId,
						contributionId,
						ok: parity.ok,
						checkedEntries: parity.checkedEntries,
						sameHubLinks: parity.sameHubLinks,
						missingCitations: parity.missingCitations,
						missingTargets: parity.missingTargets,
						unlinkedCitations: parity.unlinkedCitations,
						truncated: Boolean(parity.truncated),
					},
					EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY,
				);
			} catch (parityErr) {
				const errorName =
					parityErr instanceof Error ? parityErr.name : "UnknownError";
				log.warn(
					{
						event: EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY_FAILED,
						routeId,
						contributionId,
						errorName,
					},
					EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY_FAILED,
				);
			}
		}
		logEvent(log, EVENT_NAMES.KNOWLEDGE_CONTRIBUTION_DIFF_SUCCESS, {
			reqId,
			routeId,
			contributionId,
			entryCount: entries.length,
			citationCount: citations.length,
			outcome: "success",
			status: 200,
			durationMs: Date.now() - startedAt,
		});
		return NextResponse.json(
			ContributionDiffResponseSchema.parse({
				contributionId,
				branch: record.branch,
				entries,
				citations,
				...(parity ? { parity } : {}),
			}),
		);
	} catch (e) {
		return mapError(e);
	}
}

export async function handleMergeCheck(
	contributionId: string,
	sessionUser: SessionUser | null,
	log: Logger,
	reqId: string,
	routeId: string,
): Promise<NextResponse> {
	const startedAt = Date.now();
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	const normalizedId = normalizeContributionId(contributionId);
	if (!normalizedId) {
		return NextResponse.json(
			{ error: "invalid contribution id" },
			{ status: 400 },
		);
	}

	let mainCommit: string | null = null;
	let headCommit: string | null = null;
	try {
		try {
			const [record, current] = await Promise.all([
				svc.getById(normalizedId),
				readMainCommit(),
			]);
			mainCommit = current;
			if (
				record?.state === "open" &&
				record.commitCount >= 1 &&
				record.headCommit &&
				DOLT_COMMIT_HASH_RE.test(record.headCommit)
			) {
				headCommit = record.headCommit;
				if (mainCommit) {
					const cached = getCachedPreview(mainCommit, normalizedId, headCommit);
					if (cached) {
						logEvent(log, EVENT_NAMES.KNOWLEDGE_CONTRIBUTION_MERGE_CHECK, {
							reqId,
							routeId,
							contributionId: normalizedId,
							mergeStatus: cached.status,
							mergeReason: cached.reason,
							conflictCount: cached.conflicts.length,
							cached: true,
							outcome: "success",
							status: 200,
							durationMs: Date.now() - startedAt,
						});
						return NextResponse.json(cached, {
							status: 200,
							headers: { "cache-control": "no-store" },
						});
					}
				}
			}
		} catch {
			// Fail open to live previewMerge to preserve 200 unavailable operator parity.
		}

		const { preview } = await singleflightPreviewMerge(
			svc,
			mainCommit,
			normalizedId,
			headCommit,
		);
		logEvent(log, EVENT_NAMES.KNOWLEDGE_CONTRIBUTION_MERGE_CHECK, {
			reqId,
			routeId,
			contributionId: normalizedId,
			mergeStatus: preview.status,
			mergeReason: preview.reason,
			conflictCount: preview.conflicts.length,
			cached: false,
			outcome: "success",
			status: 200,
			durationMs: Date.now() - startedAt,
		});
		return NextResponse.json(preview, {
			status: 200,
			headers: { "cache-control": "no-store" },
		});
	} catch (e) {
		return mapError(e);
	}
}

function terminalStatusItem(
	record: ContributionRecord,
	checkedAt: string,
): ContributionStatusItem {
	return {
		contributionId: record.contributionId,
		state: record.state === "merged" ? "merged" : "closed",
		mergeStatus: "not_applicable",
		mergeReason: null,
		conflicts: [],
		message: record.message,
		commitCount: record.commitCount,
		headCommit: record.headCommit,
		mainCommit: null,
		mergedCommit: record.mergedCommit,
		closedReason: record.closedReason,
		createdAt: record.createdAt,
		resolvedAt: record.resolvedAt,
		checkedAt,
		cached: false,
	};
}

export async function handleBatchStatus(
	request: Request,
	sessionUser: SessionUser | null,
	log: Logger,
	reqId: string,
	routeId: string,
): Promise<NextResponse> {
	const startedAt = Date.now();
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
	}
	const parsed = ContributionsStatusRequestSchema.safeParse(body);
	if (!parsed.success)
		return NextResponse.json(
			{ error: "invalid input", issues: parsed.error.issues },
			{ status: 400 },
		);

	const rawIds = parsed.data.ids ?? [];
	const invalidIds: string[] = [];
	const orderedIds: string[] = [];
	const seenIds = new Set<string>();
	for (const raw of rawIds) {
		const normalized = normalizeContributionId(raw);
		if (!normalized) {
			invalidIds.push(raw);
			continue;
		}
		if (!seenIds.has(normalized)) {
			seenIds.add(normalized);
			orderedIds.push(normalized);
		}
	}
	if (invalidIds.length > 0) {
		return NextResponse.json(
			{ error: "invalid contribution id", invalidIds },
			{ status: 400 },
		);
	}

	const nowIso = new Date().toISOString();
	const recordsById = new Map<string, ContributionRecord | null>();
	const principal = sessionUserToPrincipal(sessionUser, authSource(request));
	let truncated = false;
	let dbReadCalls = 0;
	let previewCacheHits = 0;
	let previewChecksRun = 0;
	let previewCoalesced = 0;

	try {
		// Layer 1: batch metadata reads before bounded getById fallback.
		if (parsed.data.includeOpen) {
			dbReadCalls += 1;
			const openRecords = await svc.list({
				principal,
				query: { state: "open", limit: CONTRIBUTION_STATUS_MAX_IDS + 1 },
			});
			if (openRecords.length > CONTRIBUTION_STATUS_MAX_IDS) {
				truncated = true;
			}
			for (const rec of openRecords) {
				recordsById.set(rec.contributionId, rec);
				if (!seenIds.has(rec.contributionId)) {
					if (orderedIds.length < CONTRIBUTION_STATUS_MAX_IDS) {
						seenIds.add(rec.contributionId);
						orderedIds.push(rec.contributionId);
					} else {
						truncated = true;
					}
				}
			}
		}

		const missingIds = orderedIds.filter((id) => !recordsById.has(id));
		if (missingIds.length >= 2) {
			const missingSet = new Set(missingIds);
			dbReadCalls += 1;
			const recentRecords = await svc.list({
				principal,
				query: { state: "all", limit: 100 },
			});
			for (const rec of recentRecords) {
				if (missingSet.has(rec.contributionId)) {
					recordsById.set(rec.contributionId, rec);
				}
			}
		}

		const stillMissing = orderedIds.filter((id) => !recordsById.has(id));
		if (stillMissing.length > 0) {
			const limit = pLimit(4);
			await Promise.all(
				stillMissing.map((id) =>
					limit(async () => {
						if (request.signal?.aborted) return;
						dbReadCalls += 1;
						recordsById.set(id, await svc.getById(id));
					}),
				),
			);
		}

		if (request.signal?.aborted) {
			return NextResponse.json({ error: "request aborted" }, { status: 503 });
		}

		// Layer 2: read Dolt HEAD commit once only when at least one open row needs mergeability.
		const hasOpenToCheck =
			parsed.data.checkMerge &&
			orderedIds.some((id) => recordsById.get(id)?.state === "open");
		let mainCommit: string | null = null;
		if (hasOpenToCheck) {
			dbReadCalls += 1;
			mainCommit = await readMainCommit();
		}

		// Layer 3: immutable cache hits skip Dolt writer lock; misses run sequentially via singleflight within budget.
		let previewLoopStartedAt: number | null = null;
		const items: ContributionStatusItem[] = [];
		for (const id of orderedIds) {
			const record = recordsById.get(id) ?? null;
			if (!record) {
				items.push({
					contributionId: id,
					state: "not_found",
					mergeStatus: "not_applicable",
					mergeReason: null,
					conflicts: [],
					message: null,
					commitCount: null,
					headCommit: null,
					mainCommit: null,
					mergedCommit: null,
					closedReason: null,
					createdAt: null,
					resolvedAt: null,
					checkedAt: nowIso,
					cached: false,
				});
				continue;
			}
			if (record.state !== "open") {
				items.push(terminalStatusItem(record, nowIso));
				continue;
			}
			if (!parsed.data.checkMerge) {
				items.push({
					contributionId: record.contributionId,
					state: "open",
					mergeStatus: "skipped",
					mergeReason: null,
					conflicts: [],
					message: record.message,
					commitCount: record.commitCount,
					headCommit: record.headCommit,
					mainCommit: null,
					mergedCommit: record.mergedCommit,
					closedReason: record.closedReason,
					createdAt: record.createdAt,
					resolvedAt: record.resolvedAt,
					checkedAt: nowIso,
					cached: false,
				});
				continue;
			}
			if (
				mainCommit &&
				record.commitCount >= 1 &&
				record.headCommit &&
				DOLT_COMMIT_HASH_RE.test(record.headCommit)
			) {
				const cached = getCachedPreview(mainCommit, id, record.headCommit);
				if (cached) {
					previewCacheHits += 1;
					items.push({
						contributionId: record.contributionId,
						state: "open",
						mergeStatus: cached.status,
						mergeReason: cached.reason,
						conflicts: cached.conflicts,
						message: record.message,
						commitCount: record.commitCount,
						headCommit: record.headCommit,
						mainCommit: cached.mainCommit,
						mergedCommit: record.mergedCommit,
						closedReason: record.closedReason,
						createdAt: record.createdAt,
						resolvedAt: record.resolvedAt,
						checkedAt: cached.checkedAt,
						cached: true,
					});
					continue;
				}
			}
			if (previewLoopStartedAt === null) {
				previewLoopStartedAt = Date.now();
			}
			if (
				request.signal?.aborted ||
				Date.now() - previewLoopStartedAt >= PREVIEW_BATCH_BUDGET_MS
			) {
				items.push({
					contributionId: record.contributionId,
					state: "open",
					mergeStatus: "unavailable",
					mergeReason: null,
					conflicts: [],
					message: record.message,
					commitCount: record.commitCount,
					headCommit: record.headCommit,
					mainCommit: null,
					mergedCommit: record.mergedCommit,
					closedReason: record.closedReason,
					createdAt: record.createdAt,
					resolvedAt: record.resolvedAt,
					checkedAt: nowIso,
					cached: false,
				});
				continue;
			}
			// Intra-batch sequential: previewMerge holds the single Dolt branch session lock.
			const { preview, coalesced } = await singleflightPreviewMerge(
				svc,
				mainCommit,
				id,
				record.headCommit,
			);
			if (coalesced) {
				previewCoalesced += 1;
			} else {
				previewChecksRun += 1;
			}
			if (preview.status === "changed" && preview.reason === "not_open") {
				dbReadCalls += 1;
				const fresh = await svc.getById(id);
				if (fresh && fresh.state !== "open") {
					items.push(terminalStatusItem(fresh, nowIso));
					continue;
				}
			}
			items.push({
				contributionId: record.contributionId,
				state: "open",
				mergeStatus: preview.status,
				mergeReason: preview.reason,
				conflicts: cloneConflicts(preview.conflicts),
				message: record.message,
				commitCount: record.commitCount,
				headCommit: record.headCommit,
				mainCommit: preview.mainCommit,
				mergedCommit: record.mergedCommit,
				closedReason: record.closedReason,
				createdAt: record.createdAt,
				resolvedAt: record.resolvedAt,
				checkedAt: preview.checkedAt,
				cached: false,
			});
		}

		const summary: ContributionsStatusSummary = {
			total: items.length,
			openClean: 0,
			openConflicted: 0,
			openOther: 0,
			merged: 0,
			closed: 0,
			notFound: 0,
		};
		for (const item of items) {
			if (item.state === "merged") summary.merged += 1;
			else if (item.state === "closed") summary.closed += 1;
			else if (item.state === "not_found") summary.notFound += 1;
			else if (item.mergeStatus === "clean") summary.openClean += 1;
			else if (item.mergeStatus === "conflicted") summary.openConflicted += 1;
			else summary.openOther += 1;
		}

		logEvent(log, EVENT_NAMES.KNOWLEDGE_CONTRIBUTION_STATUS_COMPLETE, {
			reqId,
			routeId,
			requestedCount: rawIds.length,
			returnedCount: items.length,
			...summary,
			dbReadCalls,
			previewCacheHits,
			previewChecksRun,
			previewCoalesced,
			checkMerge: parsed.data.checkMerge,
			includeOpen: parsed.data.includeOpen,
			truncated,
			outcome: "success",
			status: 200,
			durationMs: Date.now() - startedAt,
		});
		return NextResponse.json(
			{ checkedAt: nowIso, mainCommit, truncated, summary, items },
			{ status: 200, headers: { "cache-control": "no-store" } },
		);
	} catch (e) {
		return mapError(e);
	}
}

export async function handleMerge(
	request: Request,
	contributionId: string,
	sessionUser: SessionUser | null,
): Promise<NextResponse> {
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	let body: unknown = {};
	try {
		const text = await request.text();
		body = text ? JSON.parse(text) : {};
	} catch {
		return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
	}
	const parsed = ContributionMergeRequestSchema.safeParse(body);
	if (!parsed.success)
		return NextResponse.json(
			{ error: "invalid input", issues: parsed.error.issues },
			{ status: 400 },
		);

	const principal = sessionUserToPrincipal(sessionUser, authSource(request));
	try {
		const result = await svc.merge({
			principal,
			contributionId,
			// ONE_ADMIN_CHECK: the gate decides on the acting user id alone, never the login wallet.
			actor: { userId: sessionUser.id },
			...(parsed.data.confidencePct != null
				? { confidencePct: parsed.data.confidencePct }
				: {}),
		});
		return NextResponse.json({ contributionId, ...result });
	} catch (e) {
		return mapError(e);
	}
}

export async function handleClose(
	request: Request,
	contributionId: string,
	sessionUser: SessionUser | null,
): Promise<NextResponse> {
	if (!sessionUser)
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	const svc = service();
	if (!svc)
		return NextResponse.json(
			{ error: "knowledge contribution service not configured" },
			{ status: 503 },
		);

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
	}
	const parsed = ContributionCloseRequestSchema.safeParse(body);
	if (!parsed.success)
		return NextResponse.json(
			{ error: "invalid input", issues: parsed.error.issues },
			{ status: 400 },
		);

	const principal = sessionUserToPrincipal(sessionUser, authSource(request));
	try {
		await svc.close({
			principal,
			contributionId,
			reason: parsed.data.reason,
			// ONE_ADMIN_CHECK: the gate decides on the acting user id alone, never the login wallet.
			actor: { userId: sessionUser.id },
		});
		return NextResponse.json({ contributionId, closed: true });
	} catch (e) {
		return mapError(e);
	}
}

/**
 * A stored metric spec must parse strictly. The core spec names a registered calculator and
 * carries a display its unit can honour; `serves`, `band` and `brief` are validated by their own
 * schemas (a malformed one is a 400 here, at authoring) and never reach the strict MetricSpecSchema.
 * A written spec must carry its five-second `brief` (metric-foundation-design "Metric brief").
 */
export function validateMetricSpec(
	stored: unknown,
	id: string,
	title: string,
): NextResponse | null {
	// Each rejection logs one event with its reason and issue paths, never the stored values.
	const reject = (
		status: 400 | 422,
		reason: string,
		body: Record<string, unknown>,
		issues?: readonly string[],
	) => {
		getContainer().log.warn(
			{ metricId: id, reason, ...(issues ? { issues } : {}) },
			EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_METRIC_SPEC_REJECTED,
		);
		return NextResponse.json(body, { status });
	};
	const parsed = StoredMetricSpecSchema.safeParse(stored);
	if (!parsed.success)
		return reject(
			400,
			"invalid_definition",
			{ error: "invalid metric definition", issues: parsed.error.issues },
			parsed.error.issues.map((i) => `${i.path.join(".")}:${i.code}`),
		);
	const { display, serves: _serves, band, brief, ...spec } = parsed.data;
	if (!brief)
		return reject(400, "brief_missing", {
			error:
				"metric definition needs a brief: {summary, justification}, one sentence of at most 25 words each",
		});
	const registry = getContainer().goalMetrics?.registry;
	try {
		registry?.validate({ id, title, revision: "proposed", spec });
	} catch {
		return reject(422, "unsupported_calculator", {
			error: "unsupported calculator or parameters",
		});
	}
	const unit = registry
		? calculatorShape(registry.get(spec.calculatorId), spec.params).unit
		: null;
	if (display && unit !== null && !displayFits(display, unit))
		return reject(422, "display_unit_mismatch", {
			error: "display does not fit the metric unit (slo needs %)",
		});
	if (band && unit !== null && band.target.unit !== unit)
		return reject(422, "band_unit_mismatch", {
			error: `band target unit must match the metric unit (${unit})`,
		});
	return null;
}
