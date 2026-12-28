// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/route`
 * Purpose: GET /api/v1/cognition — the node's session-start cognition substrate
 *   bundle. Composes the irreducible session invariants (code-owned)
 *   with a live skills index + domain pointers from the knowledge hub, plus a
 *   rendered markdown bundle a SessionStart hook echoes into agent context.
 * Scope: Single authed GET (any principal: cookie-session human OR bearer
 *   agent). Reads via container.knowledgeStorePort. Index-first for skills +
 *   domains — their full bodies stay behind the same authed read routes
 *   (KNOWLEDGE_READ_REQUIRES_PRINCIPAL); the current-node orientation entry is
 *   rendered IN FULL so the bootstrap IS the agent's operating map.
 *   The public bootstrap seam stays /api/v1/agent/register: register → key → cognition.
 * Invariants:
 *   - INDEX_FIRST: returns skill/domain pointers; the current-node orientation
 *     entry is the one full body (ORIENTATION_LOADED_IN_FULL).
 *   - IRREDUCIBLE_INVARIANTS_ALWAYS_PRESENT: invariants + markdown render even
 *     when the hub is unconfigured or empty.
 *   - NO_INTERNAL_BIND_ADDR: origin derived from forwarded headers first.
 *   - MEMO_SERVES_SESSIONS (task.1791071187, task.1791071384): GET serves a
 *     process-wide stale-while-revalidate memo per origin (`_memo.ts`), with
 *     narrow `degradedFreshMs` fast refresh and bounded background joins so
 *     session-cognition.sh's 4 s fetch bound holds even on slow goalProgress.
 * Side-effects: IO (HTTP response, Doltgres reads via container port)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract, https://poly.cognidao.org/knowledge/poly-cognition-expert, work/items/task.1791071384
 * @public
 */

import { resolveGoals } from "@cogni/knowledge-store";
import {
	CognitionBundleResponseSchema,
	type CognitionDomainPointer,
	type CognitionSkillPointer,
} from "@cogni/node-contracts";
import { rankScore } from "@cogni/work-items";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { getNodeMission, getNodeName } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import {
	EVENT_NAMES,
	logEvent,
	type RequestContext,
} from "@/shared/observability";
import {
	isCognitionEntry,
	type OrientationEntry,
	renderBundleMarkdown,
	resolveOrientation,
	SESSION_BOOTSTRAP_INVARIANTS,
} from "./_bundle";
import { cognitionBundleMemo, type MemoComputeContext } from "./_memo";
import {
	GOAL_PROGRESS_BACKGROUND_BUDGET_MS,
	GOAL_PROGRESS_FOREGROUND_BUDGET_MS,
	OPEN_WORK_ITEM_STATUSES,
	parseActiveResearchStrategyRows,
	parseRoadmapPhases,
	parseTopStrategyRows,
	type QueueItemSummary,
	renderPolyFoundationalSnapshot,
	SNAPSHOT_READ_BUDGET_MS,
	type SnapshotSlice,
	type StrategyRowSummary,
} from "./_snapshot";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PER_DOMAIN_LIMIT = 50;
// Authed but principal-agnostic (index-only, identical for every caller) + does
// N+1 Doltgres reads; cache privately so repeated session starts collapse to one
// DB pass per window instead of hammering the hub.
const CACHE_CONTROL = "private, max-age=60, stale-while-revalidate=300";

/** External origin this request reached us through (forwarded headers first). */
function publicOrigin(request: Request): string {
	const url = new URL(request.url);
	const host =
		request.headers.get("x-forwarded-host") ??
		request.headers.get("host") ??
		url.host;
	const proto =
		request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
	return `${proto}://${host}`;
}

function safeErrorReason(error: unknown): string {
	if (error instanceof Error && error.name) {
		return error.name.slice(0, 64);
	}
	return "read_failed";
}

/**
 * Bound a supplemental cognition read to `deadlineMs` so slow hub or DB
 * backends degrade explicitly to `unavailable` without tripping the loader timeout.
 */
async function readBoundedSlice<T>(
	run: () => Promise<SnapshotSlice<T>>,
	deadlineMs: number,
	onTimeout?: () => void,
): Promise<SnapshotSlice<T>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const work = run().catch(
		(error): SnapshotSlice<T> => ({
			status: "unavailable",
			reason: safeErrorReason(error),
		}),
	);
	const timeout = new Promise<SnapshotSlice<T>>((resolve) => {
		timer = setTimeout(() => {
			onTimeout?.();
			resolve({ status: "unavailable", reason: "timeout" });
		}, deadlineMs);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

// The knowledge Doltgres client uses postgres.js `max: 5` (default in
// @cogni/knowledge-store buildDoltgresClient). Lowering domain scan concurrency
// to 2 cuts peak concurrent callers from 8 to 7 (queueing drops from 3 to 2)
// alongside exactOrientation, resolveGoals, strategy, roadmap, and goalProgress.
const DOMAIN_READ_CONCURRENCY = 2;

interface HubScan {
	readonly skillsIndex: CognitionSkillPointer[];
	readonly domainPointers: CognitionDomainPointer[];
	/** A `*-agent-orientation` entry found in the scan, the exact id preferred. */
	readonly orientationId: string | null;
}

type HubScanPort = NonNullable<
	ReturnType<typeof getContainer>["knowledgeStorePort"]
>;

/**
 * Map `items` with at most `limit` calls in flight, keeping input order. The
 * first failure stops new calls and rejects.
 */
async function mapBounded<T, R>(
	items: readonly T[],
	limit: number,
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	let failed = false;
	const worker = async (): Promise<void> => {
		while (!failed && next < items.length) {
			const index = next++;
			try {
				results[index] = await run(items[index] as T);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, () => worker()),
	);
	return results;
}

/**
 * Index-first hub scan: domain pointers plus skill/guide pointers. Domains read
 * concurrently (bounded, so the knowledge pool keeps headroom) in domain order.
 */
async function scanHub(
	port: HubScanPort,
	exactOrientationId: string,
): Promise<HubScan> {
	const skillsIndex: CognitionSkillPointer[] = [];
	const domainPointers: CognitionDomainPointer[] = [];
	let orientationId: string | null = null;
	// Suppress empty domains (e.g. a placeholder `nodes` with 0 entries):
	// a bare count is noise in a precious index.
	const domains = (await port.listDomainsFull()).filter(
		(d) => d.entryCount !== 0,
	);
	const rowsByDomain = await mapBounded(domains, DOMAIN_READ_CONCURRENCY, (d) =>
		port.listKnowledge(d.id, { limit: PER_DOMAIN_LIMIT }),
	);
	domains.forEach((d, i) => {
		domainPointers.push({
			domain: d.id,
			description: d.description,
			entryCount: d.entryCount,
		});
		for (const r of rowsByDomain[i] ?? []) {
			if (r.id === exactOrientationId) {
				orientationId = r.id;
			} else if (!orientationId && r.id.endsWith("-agent-orientation")) {
				orientationId = r.id;
			}
			if (!isCognitionEntry(r.entryType)) continue;
			skillsIndex.push({
				id: r.id,
				title: r.title,
				entryType: r.entryType ?? "guide",
				domain: r.domain,
			});
		}
	});
	return { skillsIndex, domainPointers, orientationId };
}

type CognitionBundleResponse = ReturnType<
	typeof CognitionBundleResponseSchema.parse
>;

interface MemoizedBundle {
	readonly bundle: CognitionBundleResponse;
	readonly goalProgressDegraded: boolean;
}

/**
 * Compose the bundle from live hub and store reads. The memo in GET decides when
 * this runs; its `cognition.bundle_success` line marks each real compose.
 */
async function composeBundle(
	ctx: RequestContext,
	origin: string,
	computeContext: MemoComputeContext,
): Promise<MemoizedBundle> {
	const container = getContainer();
	const node = container.nodeId;
	const name = getNodeName();
	const mission = getNodeMission();
	const buildSha = serverEnv().APP_BUILD_SHA ?? "unknown";
	const generatedAt = new Date().toISOString();

	const exactOrientationId = `${name}-agent-orientation`;
	// Cognition is delivered live from the hub; the irreducible invariants below
	// are the only piece that must survive an unconfigured/empty hub.
	const port = container.knowledgeStorePort;
	// bug.5220: the hub scan and the supplemental snapshot reads run concurrently,
	// and the per-domain reads run DOMAIN_READ_CONCURRENCY at a time, so the
	// route answers inside session-cognition.sh's 4 s fetch bound.
	const scanPromise = port
		? scanHub(port, exactOrientationId)
		: Promise.resolve<HubScan>({
				skillsIndex: [],
				domainPointers: [],
				orientationId: null,
			});
	// Observed below; this keeps a scan failure during the concurrent reads
	// from surfacing as an unhandled rejection before that await.
	scanPromise.catch(() => undefined);

	const queueAbort = new AbortController();
	const goalProgressBudgetMs = computeContext.isBackgroundRefresh
		? GOAL_PROGRESS_BACKGROUND_BUDGET_MS
		: GOAL_PROGRESS_FOREGROUND_BUDGET_MS;

	// Direct lookup, not scan-dependent: the scan above is capped at
	// PER_DOMAIN_LIMIT rows per domain and misses older entries (bug.5280).
	// Supplemental Poly context reads run concurrently within bounded budgets;
	// only `queue` takes an AbortSignal (`goalProgress` relies on
	// createGoalProgressReader's internal deadline and built-in lastGood cache).
	const [
		exactOrientation,
		goals,
		strategyBundleSlice,
		goalProgressSlice,
		roadmapSlice,
		queueSlice,
	] = await Promise.all([
		// Exact id only here; the scanned id and the generic seed are the
		// fallbacks below, in resolveOrientation's order.
		port
			? port
					.getKnowledge(exactOrientationId)
					.then((entry): OrientationEntry | null =>
						entry ? { id: entry.id, content: entry.content } : null,
					)
			: Promise.resolve<OrientationEntry | null>(null),
		resolveGoals(port),
		// Single `poly-strategy-index` read feeds both top open rows and active score-0 research priors.
		readBoundedSlice<{
			readonly top: readonly StrategyRowSummary[];
			readonly researchPriors: readonly StrategyRowSummary[];
		}>(async () => {
			if (!port) return { status: "unavailable", reason: "hub_unconfigured" };
			const entry = await port.getKnowledge("poly-strategy-index");
			if (!entry?.content) {
				return { status: "unavailable", reason: "strategy_index_missing" };
			}
			const top = parseTopStrategyRows(entry.content, 3);
			if (top.length === 0) {
				return { status: "unavailable", reason: "strategy_table_unparseable" };
			}
			const researchPriors = parseActiveResearchStrategyRows(entry.content, 3);
			return { status: "ok", data: { top, researchPriors } };
		}, SNAPSHOT_READ_BUDGET_MS),
		readBoundedSlice(async () => {
			if (!container.goalProgress) {
				return { status: "unavailable", reason: "goal_progress_unconfigured" };
			}
			const rawProgress = container.goalProgress();
			// Belt-and-suspenders: keep detached post-timeout rejections handled.
			rawProgress.catch(() => undefined);
			const progress = await rawProgress;
			return { status: "ok", data: progress };
		}, goalProgressBudgetMs),
		readBoundedSlice<readonly string[]>(async () => {
			if (!port) return { status: "unavailable", reason: "hub_unconfigured" };
			const entry = await port.getKnowledge("poly-profitability-roadmap");
			if (!entry?.content) {
				return { status: "unavailable", reason: "roadmap_missing" };
			}
			const phases = parseRoadmapPhases(entry.content, 4);
			return phases.length > 0
				? { status: "ok", data: phases }
				: { status: "unavailable", reason: "roadmap_phases_missing" };
		}, SNAPSHOT_READ_BUDGET_MS),
		readBoundedSlice<readonly QueueItemSummary[]>(
			async () => {
				const workStore = container.doltgresWorkItems;
				if (!workStore?.listSummaries) {
					return { status: "unavailable", reason: "work_store_unconfigured" };
				}
				const page = await workStore.listSummaries(
					{
						statuses: [...OPEN_WORK_ITEM_STATUSES],
						sortBy: "rankScore",
						sortDirection: "desc",
						limit: 8,
					},
					{ signal: queueAbort.signal },
				);
				return {
					status: "ok",
					data: page.items.map((item) => ({
						id: item.id,
						status: item.status,
						rankScore: item.scores ? (rankScore(item.scores) ?? null) : null,
						title: item.title,
					})),
				};
			},
			SNAPSHOT_READ_BUDGET_MS,
			() => queueAbort.abort(),
		),
	]);

	const strategySlice: SnapshotSlice<readonly StrategyRowSummary[]> =
		strategyBundleSlice.status === "ok"
			? { status: "ok", data: strategyBundleSlice.data.top }
			: strategyBundleSlice;
	const researchPriorsSlice: SnapshotSlice<readonly StrategyRowSummary[]> =
		strategyBundleSlice.status === "ok"
			? { status: "ok", data: strategyBundleSlice.data.researchPriors }
			: strategyBundleSlice;

	const { skillsIndex, domainPointers, orientationId } = await scanPromise;
	// The exact lookup missed: resolve the scanned id, then the generic seed.
	const orientation =
		exactOrientation ??
		(port
			? await resolveOrientation(port, exactOrientationId, orientationId)
			: null);

	if (goals.status === "unavailable") {
		ctx.log.warn({ reason: goals.reason }, "cognition.goals_unavailable");
	}
	for (const [slice, result] of [
		["strategy", strategySlice],
		["researchPriors", researchPriorsSlice],
		["goalProgress", goalProgressSlice],
		["roadmap", roadmapSlice],
		["queue", queueSlice],
	] as const) {
		if (result.status === "unavailable") {
			logEvent(ctx.log, EVENT_NAMES.COGNITION_SNAPSHOT_DEGRADED, {
				reqId: ctx.reqId,
				slice,
				reason: result.reason,
			});
		}
	}

	const toolingInvariants = [...SESSION_BOOTSTRAP_INVARIANTS];
	const recallProtocol =
		`RECALL both planes before writing: merged via GET ${origin}/api/v1/knowledge?domain=<domain>, ` +
		`and your open contribution branch via GET ${origin}/api/v1/knowledge/contributions/{id}/diff. ` +
		"Refine in place over writing new (REFINE_OVER_EXTEND).";

	const baseMarkdown = renderBundleMarkdown({
		node,
		name,
		mission,
		generatedAt,
		origin,
		buildSha,
		toolingInvariants,
		skillsIndex,
		domainPointers,
		orientation,
		goals,
	});
	const snapshot = renderPolyFoundationalSnapshot({
		strategy: strategySlice,
		researchPriors: researchPriorsSlice,
		goalProgress: goalProgressSlice,
		roadmapPhases: roadmapSlice,
		queue: queueSlice,
	});
	const markdown = `${baseMarkdown.trimEnd()}\n\n${snapshot.markdown}`;

	const goalProgressDegraded =
		goalProgressSlice.status === "unavailable" &&
		goalProgressSlice.reason !== "goal_progress_unconfigured";

	ctx.log.info(
		{
			node,
			name,
			skills: skillsIndex.length,
			domains: domainPointers.length,
			orientation: orientation?.id ?? null,
			goalsStatus: goals.status,
			goals: goals.status === "ok" ? goals.goals.map((g) => g.id) : [],
			strategyStatus: strategySlice.status,
			researchPriorsStatus: researchPriorsSlice.status,
			goalProgressStatus: goalProgressSlice.status,
			goalProgressStale:
				goalProgressSlice.status === "ok" &&
				Boolean(goalProgressSlice.data.stale),
			roadmapStatus: roadmapSlice.status,
			queueStatus: queueSlice.status,
			snapshotBytes: snapshot.bytes,
			snapshotTruncated: snapshot.truncated,
			isBackgroundRefresh: computeContext.isBackgroundRefresh,
			hub: Boolean(port),
		},
		"cognition.bundle_success",
	);

	return {
		bundle: CognitionBundleResponseSchema.parse({
			node,
			name,
			mission,
			version: "v1",
			buildSha,
			generatedAt,
			toolingInvariants,
			skillsIndex,
			domainPointers,
			recallProtocol,
			markdown,
		}),
		goalProgressDegraded,
	};
}

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "cognition.bundle",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		if (!sessionUser) {
			return NextResponse.json({ error: "unauthorized" }, { status: 401 });
		}
		const origin = publicOrigin(request);
		// task.1791071187: session starts read a process-wide memo, so hub read
		// latency never reaches session-cognition.sh's 4 s fetch bound.
		const { value, served, ageMs } = await cognitionBundleMemo<MemoizedBundle>({
			isDegraded: (entry) => entry.goalProgressDegraded,
		}).get(
			origin,
			(computeContext) => composeBundle(ctx, origin, computeContext),
			(error) =>
				ctx.log.warn(
					{ reason: safeErrorReason(error) },
					"cognition.memo_refresh_failed",
				),
		);
		ctx.log.info(
			{ served, ageMs: Number.isFinite(ageMs) ? Math.round(ageMs) : null },
			"cognition.bundle_served",
		);
		const response = NextResponse.json(value.bundle);
		response.headers.set("Cache-Control", CACHE_CONTROL);
		return response;
	},
);
