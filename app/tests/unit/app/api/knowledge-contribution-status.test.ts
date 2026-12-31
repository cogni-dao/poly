// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/knowledge-contribution-status`
 * Purpose: Unit tests for `normalizeContributionId`, `handleMergeCheck`, and
 *   `handleBatchStatus` (refusals, batch `list` fallback, immutable LRU cache,
 *   write-key TOCTOU safety, `contributionId` isolation, singleflight, abort
 *   handling, batch preview budget, sequential `previewMerge`, race reconciliation).
 * Scope: Mocked container services (`knowledgeContributionService`, `knowledgeStorePort`).
 * Side-effects: none
 * @internal
 */

import {
	CONTRIBUTION_STATUS_MAX_IDS,
	type ContributionMergePreview,
	type ContributionRecord,
	normalizeContributionId,
} from "@cogni/node-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getById = vi.fn();
const list = vi.fn();
const previewMerge = vi.fn();
const currentCommit = vi.fn();
const logInfo = vi.fn();
const logWarn = vi.fn();

let serviceAvailable = true;

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		knowledgeContributionService: serviceAvailable
			? { getById, list, previewMerge }
			: undefined,
		knowledgeStorePort: { currentCommit },
		log: { info: logInfo, warn: logWarn },
	}),
}));

import {
	clearMergePreviewCacheForTest,
	handleBatchStatus,
	handleMergeCheck,
} from "@/app/api/v1/knowledge/contributions/_handlers";

const MAIN_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MAIN_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MAIN_D = "dddddddddddddddddddddddddddddddd";
const HEAD_1 = "11111111111111111111111111111111";
const HEAD_2 = "22222222222222222222222222222222";
const BASE_0 = "00000000000000000000000000000000";

const session = {
	id: "agent-1",
	walletAddress: "0x070075F1389Ae1182aBac722B36CA12285d0c949",
	displayName: null,
} as never;

const logger = {
	info: logInfo,
	warn: logWarn,
	error: vi.fn(),
	debug: vi.fn(),
	child: () => logger,
} as never;

function makeRecord(
	id: string,
	overrides: Partial<ContributionRecord> = {},
): ContributionRecord {
	return {
		contributionId: id,
		branch: `contrib/${id}`,
		baseCommit: BASE_0,
		headCommit: HEAD_1,
		commitCount: 2,
		state: "open",
		principalKind: "agent",
		principalId: "agent-1",
		message: `Inbox ${id}`,
		mergedCommit: null,
		closedReason: null,
		idempotencyKey: null,
		createdAt: "2026-12-30T10:00:00.000Z",
		resolvedAt: null,
		resolvedBy: null,
		...overrides,
	};
}

function makePreview(
	id: string,
	overrides: Partial<ContributionMergePreview> = {},
): ContributionMergePreview {
	return {
		contributionId: id,
		status: "clean",
		mainCommit: MAIN_A,
		contributionCommit: HEAD_1,
		checkedAt: "2026-12-30T20:00:00.000Z",
		reason: null,
		conflicts: [],
		...overrides,
	};
}

function statusRequest(body: unknown, signal?: AbortSignal): Request {
	return new Request(
		"https://poly.example/api/v1/knowledge/contributions/status",
		{
			method: "POST",
			headers: {
				authorization: "Bearer tok",
				"content-type": "application/json",
			},
			body: typeof body === "string" ? body : JSON.stringify(body),
			...(signal ? { signal } : {}),
		},
	);
}

beforeEach(() => {
	clearMergePreviewCacheForTest();
	serviceAvailable = true;
	getById.mockReset();
	list.mockReset();
	list.mockResolvedValue([]);
	previewMerge.mockReset();
	currentCommit.mockReset();
	currentCommit.mockResolvedValue(MAIN_A);
	logInfo.mockReset();
	logWarn.mockReset();
});

describe("normalizeContributionId", () => {
	it("accepts bare ids and inbox/contributions URLs and relative paths", () => {
		expect(normalizeContributionId("contrib-abc-123")).toBe("contrib-abc-123");
		expect(normalizeContributionId("  contrib_abc.1  ")).toBe("contrib_abc.1");
		expect(
			normalizeContributionId(
				"https://poly.cognidao.org/knowledge/inbox/contrib-abc-123",
			),
		).toBe("contrib-abc-123");
		expect(
			normalizeContributionId(
				"https://poly.cognidao.org/knowledge/inbox/contrib-abc-123/?tab=diff#top",
			),
		).toBe("contrib-abc-123");
		expect(
			normalizeContributionId(
				"http://localhost:3200/knowledge/contributions/contrib-xyz-9/",
			),
		).toBe("contrib-xyz-9");
		expect(
			normalizeContributionId("/knowledge/inbox/contrib-rel-1?x=1#y"),
		).toBe("contrib-rel-1");
		expect(
			normalizeContributionId("/knowledge/contributions/contrib-rel-2"),
		).toBe("contrib-rel-2");
	});

	it("rejects traversal, whitespace, unrelated paths, and malformed encodings", () => {
		for (const bad of [
			"",
			"   ",
			".",
			"..",
			"../secret",
			"has space",
			"a/b",
			"contrib-%ZZ",
			"contrib%2Fslash",
			"https://poly.cognidao.org/work/items/task.123",
			"https://poly.cognidao.org/knowledge/inbox/",
			"https://poly.cognidao.org/knowledge/inbox/a/b",
			"/knowledge/other/contrib-1",
			"http://[invalid",
		]) {
			expect(
				normalizeContributionId(bad),
				`expected null for ${bad}`,
			).toBeNull();
		}
	});
});

describe("handleMergeCheck", () => {
	it("returns 401 without session, 503 when absent, and 400 for malformed id", async () => {
		expect(
			(
				await handleMergeCheck(
					"contrib-1",
					null,
					logger,
					"req-1",
					"knowledge.contributions.merge_check",
				)
			).status,
		).toBe(401);

		serviceAvailable = false;
		expect(
			(
				await handleMergeCheck(
					"contrib-1",
					session,
					logger,
					"req-1",
					"knowledge.contributions.merge_check",
				)
			).status,
		).toBe(503);

		serviceAvailable = true;
		expect(
			(
				await handleMergeCheck(
					"../bad",
					session,
					logger,
					"req-1",
					"knowledge.contributions.merge_check",
				)
			).status,
		).toBe(400);
		expect(previewMerge).not.toHaveBeenCalled();
	});

	it("caches clean preview across repeat call and fails open when getById throws", async () => {
		const clean = makePreview("contrib-clean");
		getById.mockResolvedValue(makeRecord("contrib-clean"));
		previewMerge.mockResolvedValueOnce(clean);

		const res1 = await handleMergeCheck(
			"contrib-clean",
			session,
			logger,
			"req-1",
			"knowledge.contributions.merge_check",
		);
		expect(res1.status).toBe(200);
		expect(res1.headers.get("cache-control")).toBe("no-store");
		expect(await res1.json()).toEqual(clean);
		expect(logInfo).toHaveBeenLastCalledWith(
			expect.objectContaining({
				event: "knowledge.contribution.merge_check",
				contributionId: "contrib-clean",
				mergeStatus: "clean",
				cached: false,
			}),
			"knowledge.contribution.merge_check",
		);

		const res2 = await handleMergeCheck(
			"contrib-clean",
			session,
			logger,
			"req-2",
			"knowledge.contributions.merge_check",
		);
		expect(res2.status).toBe(200);
		expect(await res2.json()).toEqual(clean);
		expect(previewMerge).toHaveBeenCalledTimes(1);
		expect(logInfo).toHaveBeenLastCalledWith(
			expect.objectContaining({
				event: "knowledge.contribution.merge_check",
				cached: true,
			}),
			"knowledge.contribution.merge_check",
		);

		// Read-pool failure on pre-check fails open to live previewMerge (200 unavailable).
		getById.mockRejectedValueOnce(new Error("read pool busy"));
		previewMerge.mockResolvedValueOnce(
			makePreview("contrib-unavail", {
				status: "unavailable",
				mainCommit: null,
				contributionCommit: null,
				reason: "dirty_main",
			}),
		);
		const res3 = await handleMergeCheck(
			"contrib-unavail",
			session,
			logger,
			"req-3",
			"knowledge.contributions.merge_check",
		);
		expect(res3.status).toBe(200);
		expect((await res3.json()).status).toBe("unavailable");
	});
});

describe("handleBatchStatus", () => {
	it("enforces auth, availability, and request validation before any DB read", async () => {
		expect(
			(
				await handleBatchStatus(
					statusRequest({ includeOpen: true }),
					null,
					logger,
					"req-1",
					"knowledge.contributions.status",
				)
			).status,
		).toBe(401);

		serviceAvailable = false;
		expect(
			(
				await handleBatchStatus(
					statusRequest({ includeOpen: true }),
					session,
					logger,
					"req-1",
					"knowledge.contributions.status",
				)
			).status,
		).toBe(503);

		serviceAvailable = true;
		for (const badBody of [
			"{not-json",
			{},
			{ ids: [] },
			{ ids: [], includeOpen: false },
			{
				ids: Array.from(
					{ length: CONTRIBUTION_STATUS_MAX_IDS + 1 },
					(_, i) => `contrib-${i}`,
				),
			},
			{ ids: ["contrib-ok", "https://poly.cognidao.org/work/items/task.1"] },
		]) {
			const res = await handleBatchStatus(
				statusRequest(badBody),
				session,
				logger,
				"req-bad",
				"knowledge.contributions.status",
			);
			expect(res.status, `expected 400 for ${JSON.stringify(badBody)}`).toBe(
				400,
			);
		}
		expect(getById).not.toHaveBeenCalled();
		expect(list).not.toHaveBeenCalled();
		expect(currentCommit).not.toHaveBeenCalled();
		expect(previewMerge).not.toHaveBeenCalled();
	});

	it("batches metadata via list(all, 100), deduplicates, runs previews sequentially, and tallies summary", async () => {
		const recent: ContributionRecord[] = [
			makeRecord("contrib-clean", { state: "open" }),
			makeRecord("contrib-conflict", { state: "open" }),
			makeRecord("contrib-unavail", { state: "open" }),
			makeRecord("contrib-merged", {
				state: "merged",
				mergedCommit: MAIN_B,
				resolvedAt: "2026-12-30T12:00:00.000Z",
			}),
		];
		list.mockResolvedValueOnce(recent);
		const olderFallback: Record<string, ContributionRecord | null> = {
			"contrib-closed": makeRecord("contrib-closed", {
				state: "closed",
				closedReason: "superseded",
				resolvedAt: "2026-12-30T13:00:00.000Z",
			}),
			"contrib-missing": null,
		};
		getById.mockImplementation(async (id: string) => olderFallback[id] ?? null);

		let active = 0;
		let maxConcurrent = 0;
		const previewOrder: string[] = [];
		previewMerge.mockImplementation(async (id: string) => {
			active += 1;
			maxConcurrent = Math.max(maxConcurrent, active);
			previewOrder.push(id);
			await new Promise((r) => setTimeout(r, 5));
			active -= 1;
			if (id === "contrib-conflict") {
				return makePreview(id, {
					status: "conflicted",
					conflicts: [
						{ table: "knowledge", dataConflicts: "2", schemaConflicts: "0" },
					],
				});
			}
			if (id === "contrib-unavail") {
				return makePreview(id, {
					status: "unavailable",
					mainCommit: null,
					contributionCommit: null,
					reason: "dirty_main",
				});
			}
			return makePreview(id);
		});

		const res = await handleBatchStatus(
			statusRequest({
				ids: [
					"https://poly.cognidao.org/knowledge/inbox/contrib-clean",
					"contrib-merged",
					"contrib-clean",
					"contrib-conflict",
					"/knowledge/contributions/contrib-closed",
					"contrib-unavail",
					"contrib-missing",
				],
			}),
			session,
			logger,
			"req-mix",
			"knowledge.contributions.status",
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const json = await res.json();

		expect(list).toHaveBeenCalledTimes(1);
		expect(list).toHaveBeenCalledWith(
			expect.objectContaining({ query: { state: "all", limit: 100 } }),
		);
		// Only rows absent from the recent-100 list fall back to getById.
		expect(getById.mock.calls.map((c) => c[0]).sort()).toEqual([
			"contrib-closed",
			"contrib-missing",
		]);
		expect(json.mainCommit).toBe(MAIN_A);
		expect(json.truncated).toBe(false);
		expect(json.summary).toEqual({
			total: 6,
			openClean: 1,
			openConflicted: 1,
			openOther: 1,
			merged: 1,
			closed: 1,
			notFound: 1,
		});
		expect(
			json.items.map((i: { contributionId: string }) => i.contributionId),
		).toEqual([
			"contrib-clean",
			"contrib-merged",
			"contrib-conflict",
			"contrib-closed",
			"contrib-unavail",
			"contrib-missing",
		]);
		expect(maxConcurrent).toBe(1);
		expect(previewOrder).toEqual([
			"contrib-clean",
			"contrib-conflict",
			"contrib-unavail",
		]);
		expect(json.items[0].cached).toBe(false);
		expect(json.items[1]).toMatchObject({
			state: "merged",
			mergeStatus: "not_applicable",
			mergedCommit: MAIN_B,
			cached: false,
		});
		expect(json.items[2]).toMatchObject({
			state: "open",
			mergeStatus: "conflicted",
			conflicts: [
				{ table: "knowledge", dataConflicts: "2", schemaConflicts: "0" },
			],
			cached: false,
		});
		expect(logInfo).toHaveBeenLastCalledWith(
			expect.objectContaining({
				event: "knowledge.contribution.status_complete",
				dbReadCalls: 4, // 1 list(all) + 2 getById + 1 currentCommit
				previewCacheHits: 0,
				previewChecksRun: 3,
				previewCoalesced: 0,
			}),
			"knowledge.contribution.status_complete",
		);
	});

	it("hits immutable cache for clean/conflicted, retries transient unavailable, and invalidates on main/head move", async () => {
		let records = [
			makeRecord("contrib-clean", { headCommit: HEAD_1 }),
			makeRecord("contrib-conflict", { headCommit: HEAD_1 }),
			makeRecord("contrib-unavail", { headCommit: HEAD_1 }),
		];
		list.mockImplementation(async () => records);
		previewMerge.mockImplementation(async (id: string) => {
			if (id === "contrib-conflict") {
				return makePreview(id, {
					status: "conflicted",
					mainCommit: MAIN_A,
					contributionCommit: HEAD_1,
					conflicts: [
						{ table: "knowledge", dataConflicts: "1", schemaConflicts: "0" },
					],
				});
			}
			if (id === "contrib-unavail") {
				return makePreview(id, {
					status: "unavailable",
					mainCommit: null,
					contributionCommit: null,
					reason: "dirty_main",
				});
			}
			return makePreview(id, {
				mainCommit: MAIN_A,
				contributionCommit: HEAD_1,
			});
		});

		// Call 1: cold cache -> 3 live checks.
		await handleBatchStatus(
			statusRequest({
				ids: ["contrib-clean", "contrib-conflict", "contrib-unavail"],
			}),
			session,
			logger,
			"req-c1",
			"knowledge.contributions.status",
		);
		expect(previewMerge).toHaveBeenCalledTimes(3);

		// Call 2: identical (mainCommit, headCommit) -> clean & conflicted cached, unavailable retried.
		const res2 = await handleBatchStatus(
			statusRequest({
				ids: ["contrib-clean", "contrib-conflict", "contrib-unavail"],
			}),
			session,
			logger,
			"req-c2",
			"knowledge.contributions.status",
		);
		const json2 = await res2.json();
		expect(previewMerge).toHaveBeenCalledTimes(4);
		expect(json2.items[0].cached).toBe(true);
		expect(json2.items[1].cached).toBe(true);
		expect(json2.items[2].cached).toBe(false);
		expect(logInfo).toHaveBeenLastCalledWith(
			expect.objectContaining({
				previewCacheHits: 2,
				previewChecksRun: 1,
			}),
			"knowledge.contribution.status_complete",
		);

		// Call 3: headCommit moves on contrib-clean -> invalidated.
		records = [makeRecord("contrib-clean", { headCommit: HEAD_2 })];
		getById.mockResolvedValue(
			makeRecord("contrib-clean", { headCommit: HEAD_2 }),
		);
		previewMerge.mockResolvedValueOnce(
			makePreview("contrib-clean", {
				mainCommit: MAIN_A,
				contributionCommit: HEAD_2,
			}),
		);
		const res3 = await handleBatchStatus(
			statusRequest({ ids: ["contrib-clean"] }),
			session,
			logger,
			"req-c3",
			"knowledge.contributions.status",
		);
		expect((await res3.json()).items[0].cached).toBe(false);
		expect(previewMerge).toHaveBeenCalledTimes(5);

		// Call 4: mainCommit advances -> invalidated even for previously cached HEAD_1.
		currentCommit.mockResolvedValue(MAIN_B);
		records = [makeRecord("contrib-clean", { headCommit: HEAD_1 })];
		getById.mockResolvedValue(
			makeRecord("contrib-clean", { headCommit: HEAD_1 }),
		);
		previewMerge.mockResolvedValueOnce(
			makePreview("contrib-clean", {
				mainCommit: MAIN_B,
				contributionCommit: HEAD_1,
			}),
		);
		const res4 = await handleBatchStatus(
			statusRequest({ ids: ["contrib-clean"] }),
			session,
			logger,
			"req-c4",
			"knowledge.contributions.status",
		);
		expect((await res4.json()).items[0].cached).toBe(false);
		expect(previewMerge).toHaveBeenCalledTimes(6);
	});

	it("keys cache writes strictly on preview hashes and isolates verdicts per contributionId", async () => {
		getById.mockImplementation(async (id: string) =>
			makeRecord(id, { headCommit: HEAD_1 }),
		);
		// Pre-read sees (MAIN_A, HEAD_1), but preview ran on (MAIN_D, HEAD_2).
		previewMerge.mockResolvedValueOnce(
			makePreview("contrib-x", {
				mainCommit: MAIN_D,
				contributionCommit: HEAD_2,
			}),
		);

		await handleBatchStatus(
			statusRequest({ ids: ["contrib-x"] }),
			session,
			logger,
			"req-w1",
			"knowledge.contributions.status",
		);

		// Pre-read (MAIN_A, HEAD_1) must NOT hit the entry written under (MAIN_D, HEAD_2).
		previewMerge.mockResolvedValueOnce(
			makePreview("contrib-x", {
				mainCommit: MAIN_A,
				contributionCommit: HEAD_1,
			}),
		);
		const resMiss = await handleBatchStatus(
			statusRequest({ ids: ["contrib-x"] }),
			session,
			logger,
			"req-w2",
			"knowledge.contributions.status",
		);
		expect((await resMiss.json()).items[0].cached).toBe(false);
		expect(previewMerge).toHaveBeenCalledTimes(2);

		// Different contributionId with identical (MAIN_D, HEAD_2) must NOT reuse contrib-x's entry.
		currentCommit.mockResolvedValue(MAIN_D);
		getById.mockResolvedValue(makeRecord("contrib-y", { headCommit: HEAD_2 }));
		previewMerge.mockResolvedValueOnce(
			makePreview("contrib-y", {
				mainCommit: MAIN_D,
				contributionCommit: HEAD_2,
				status: "conflicted",
				conflicts: [
					{ table: "citations", dataConflicts: "1", schemaConflicts: "0" },
				],
			}),
		);
		const resOtherId = await handleBatchStatus(
			statusRequest({ ids: ["contrib-y"] }),
			session,
			logger,
			"req-w3",
			"knowledge.contributions.status",
		);
		const jsonOtherId = await resOtherId.json();
		expect(jsonOtherId.items[0]).toMatchObject({
			contributionId: "contrib-y",
			mergeStatus: "conflicted",
			cached: false,
		});
		expect(previewMerge).toHaveBeenCalledTimes(3);

		// Same contributionId at (MAIN_D, HEAD_2) DOES hit.
		getById.mockResolvedValue(makeRecord("contrib-x", { headCommit: HEAD_2 }));
		const resHit = await handleBatchStatus(
			statusRequest({ ids: ["contrib-x"] }),
			session,
			logger,
			"req-w4",
			"knowledge.contributions.status",
		);
		expect((await resHit.json()).items[0]).toMatchObject({
			contributionId: "contrib-x",
			mergeStatus: "clean",
			cached: true,
		});
		expect(previewMerge).toHaveBeenCalledTimes(3);
	});

	it("coalesces concurrent previewMerge calls via singleflight", async () => {
		getById.mockResolvedValue(makeRecord("contrib-sf"));
		let resolvePreview!: (value: ContributionMergePreview) => void;
		previewMerge.mockImplementationOnce(
			() =>
				new Promise<ContributionMergePreview>((resolve) => {
					resolvePreview = resolve;
				}),
		);

		const p1 = handleBatchStatus(
			statusRequest({ ids: ["contrib-sf"] }),
			session,
			logger,
			"req-sf1",
			"knowledge.contributions.status",
		);
		const p2 = handleBatchStatus(
			statusRequest({ ids: ["contrib-sf"] }),
			session,
			logger,
			"req-sf2",
			"knowledge.contributions.status",
		);
		await new Promise((r) => setTimeout(r, 10));
		resolvePreview(makePreview("contrib-sf"));
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1.status).toBe(200);
		expect(r2.status).toBe(200);
		expect(previewMerge).toHaveBeenCalledTimes(1);

		const statusLogs = logInfo.mock.calls.filter(
			(call) => call[1] === "knowledge.contribution.status_complete",
		);
		const totalRuns = statusLogs.reduce(
			(sum, call) => sum + Number(call[0].previewChecksRun),
			0,
		);
		const totalCoalesced = statusLogs.reduce(
			(sum, call) => sum + Number(call[0].previewCoalesced),
			0,
		);
		expect(totalRuns).toBe(1);
		expect(totalCoalesced).toBe(1);
	});

	it("returns 503 when aborted before metadata finishes, never not_found", async () => {
		const controller = new AbortController();
		controller.abort();
		const res = await handleBatchStatus(
			statusRequest({ ids: ["contrib-aborted"] }, controller.signal),
			session,
			logger,
			"req-abort",
			"knowledge.contributions.status",
		);
		expect(res.status).toBe(503);
		expect(getById).not.toHaveBeenCalled();
		expect(previewMerge).not.toHaveBeenCalled();
	});

	it("stops starting new previews once batch preview budget elapses", async () => {
		list.mockResolvedValueOnce([
			makeRecord("contrib-b1"),
			makeRecord("contrib-b2"),
		]);
		const realNow = Date.now;
		let fakeNow = 1_000_000;
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
		try {
			previewMerge.mockImplementationOnce(async (id: string) => {
				fakeNow += 25_000;
				return makePreview(id);
			});
			const res = await handleBatchStatus(
				statusRequest({ ids: ["contrib-b1", "contrib-b2"] }),
				session,
				logger,
				"req-budget",
				"knowledge.contributions.status",
			);
			const json = await res.json();
			expect(previewMerge).toHaveBeenCalledTimes(1);
			expect(json.items[0].mergeStatus).toBe("clean");
			expect(json.items[1]).toMatchObject({
				contributionId: "contrib-b2",
				state: "open",
				mergeStatus: "unavailable",
				mergeReason: null,
				cached: false,
			});
		} finally {
			nowSpy.mockRestore();
			Date.now = realNow;
		}
	});

	it("reconciles a race where an open inbox merges before previewMerge runs", async () => {
		getById
			.mockResolvedValueOnce(makeRecord("contrib-race", { state: "open" }))
			.mockResolvedValueOnce(
				makeRecord("contrib-race", {
					state: "merged",
					mergedCommit: "cccccccccccccccccccccccccccccccc",
				}),
			);
		previewMerge.mockResolvedValueOnce(
			makePreview("contrib-race", {
				status: "changed",
				reason: "not_open",
				contributionCommit: null,
			}),
		);

		const res = await handleBatchStatus(
			statusRequest({ ids: ["contrib-race"] }),
			session,
			logger,
			"req-race",
			"knowledge.contributions.status",
		);
		const json = await res.json();
		expect(getById).toHaveBeenCalledTimes(2);
		expect(json.summary).toEqual({
			total: 1,
			openClean: 0,
			openConflicted: 0,
			openOther: 0,
			merged: 1,
			closed: 0,
			notFound: 0,
		});
		expect(json.items[0]).toMatchObject({
			contributionId: "contrib-race",
			state: "merged",
			mergeStatus: "not_applicable",
			mergedCommit: "cccccccccccccccccccccccccccccccc",
			cached: false,
		});
	});

	it("supports includeOpen with truncation and skips currentCommit/previewMerge on checkMerge: false", async () => {
		const manyOpen = Array.from(
			{ length: CONTRIBUTION_STATUS_MAX_IDS + 1 },
			(_, i) => makeRecord(`contrib-open-${i}`, { state: "open" }),
		);
		list.mockResolvedValueOnce(manyOpen);
		getById.mockResolvedValueOnce(
			makeRecord("contrib-explicit-merged", { state: "merged" }),
		);

		const res = await handleBatchStatus(
			statusRequest({
				ids: ["contrib-explicit-merged"],
				includeOpen: true,
				checkMerge: false,
			}),
			session,
			logger,
			"req-open",
			"knowledge.contributions.status",
		);
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(list).toHaveBeenCalledWith(
			expect.objectContaining({
				query: { state: "open", limit: CONTRIBUTION_STATUS_MAX_IDS + 1 },
			}),
		);
		expect(currentCommit).not.toHaveBeenCalled();
		expect(previewMerge).not.toHaveBeenCalled();
		expect(json.mainCommit).toBeNull();
		expect(json.truncated).toBe(true);
		expect(json.items).toHaveLength(CONTRIBUTION_STATUS_MAX_IDS);
		expect(json.items[0]).toMatchObject({
			contributionId: "contrib-explicit-merged",
			state: "merged",
			mergeStatus: "not_applicable",
			cached: false,
		});
		expect(json.items[1]).toMatchObject({
			contributionId: "contrib-open-0",
			state: "open",
			mergeStatus: "skipped",
			cached: false,
		});
	});
});
