// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { rankScore } from "@cogni/work-items";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	read: vi.fn(),
	metric: vi.fn(),
	knowledge: vi.fn(),
	work: vi.fn(),
	summaries: vi.fn(),
	claim: vi.fn(),
	save: vi.fn(),
	release: vi.fn(),
	prepare: vi.fn(),
	finish: vi.fn(),
	authorize: vi.fn(),
	resolve: vi.fn(),
}));
vi.mock("@/bootstrap/maker-review.factory", () => ({
	resolveMakerReviewDeps: h.resolve,
}));
vi.mock("@/features/agent-grants/authorization", () => ({
	authorize: h.authorize,
}));
vi.mock("@cogni/poly-graphs", async (original) => ({
	...(await original<typeof import("@cogni/poly-graphs")>()),
	prepareMakerReview: h.prepare,
	buildMakerReviewMessage: (_review: unknown, sources: unknown) =>
		JSON.stringify(sources),
	finishMakerReview: h.finish,
}));

import { beginMakerReview } from "@/app/_facades/ai/maker-review.server";
import {
	isMakerReview,
	type MakerReviewDeps,
	makerReceiptDecision,
	makerReviewFailure,
} from "@/features/capability-plane/maker-review";
import { createMakerReviewStore } from "@/features/capability-plane/maker-review-store";
import { makeTestCtx } from "../../_fakes/test-context";

const accountId = "00000000-0000-4000-8000-000000000001";
const args = { accountId, userId: "user", runId: "run" };
const ctx = makeTestCtx({ routeId: "graphs.run.internal" });
let savedState: unknown;
let released: boolean;
const row = {
	conditionId: "c",
	resolvedAt: "2026-12-16T00:00:00.000000Z",
	version: "v1",
	config: "a",
	plannerDigest: "46037dc0cb10916235b0bf6daabd09145b240b58",
	fills: 1,
	netUsdc: "-1",
	buyCostUsdc: "2",
	feesUsdc: "0",
	pairedNetUsdc: null,
	residualNetUsdc: null,
	oneSided: true,
};
beforeEach(() => {
	vi.resetAllMocks();
	h.resolve.mockReturnValue({
		metrics: { read: h.metric } as never,
		knowledge: { getKnowledge: h.knowledge } as never,
		workItems: { list: h.work, listSummaries: h.summaries } as never,
		store: { claim: h.claim, save: h.save, release: h.release },
		plannerDigest: "46037dc0cb10916235b0bf6daabd09145b240b58",
		parseParams: (p) => p as never,
		invalidAggregate: () => false,
		readAggregate: h.read,
	} satisfies MakerReviewDeps);
	h.metric.mockResolvedValue({
		viewState: "ok",
		definition: {
			spec: {
				params: {
					billing_account_id: accountId,
					algorithm_id: "poly.market-maker.two-sided",
					days: 7,
					output: "net_pnl",
				},
			},
		},
		latestAttempt: {
			id: "obs",
			status: "ok",
			unit: "usdc",
			value: -1,
			window: { start: "2026-12-10T00:00:00Z", end: "2026-12-17T00:00:00Z" },
			evidenceRefs: ["settled:markets=1,fills=1,buy_cost=2"],
		},
	});
	h.read.mockResolvedValue({
		status: "ok",
		aggregate: {
			settled: { markets: 1, fills: 1, net_pnl_usdc: -1 },
			markets: { overflow: false, rows: [row] },
		},
	});
	h.claim.mockResolvedValue({ token: "lease", state: null });
	released = false;
	h.release.mockImplementation(async () => {
		released = true;
	});
	savedState = null;
	h.save.mockImplementation(async (_token: string, state: unknown) => {
		savedState = state;
	});
	h.knowledge.mockImplementation(async (id: string) => ({
		content: (
			{
				"poly-strategy-index":
					"| 1 | Two-sided sports market making | edge | p | dollar | days | level | score | evidence |",
				"market-making-roadmap":
					"### P3 — gate\nP3.R2\nExit — proof\n### P4 — next",
				"quant-mm-research-canon":
					"## Empirical Polymarket microstructure\nevidence\n## Classical LOB",
				"quant-proof-checklist": "## Before the test\nchecks\n## Sizing",
				"poly-capital-allocation":
					"## The ladder\nlimits\n## Authorized measurement scope",
			} as Record<string, string>
		)[id],
	}));
	h.work.mockResolvedValue({
		items: [],
		pageInfo: { hasMore: false, endCursor: null },
	});
	h.summaries.mockResolvedValue({
		items: [],
		pageInfo: { hasMore: false, endCursor: null },
	});
});
describe("maker review host", () => {
	it("requires exact opt-in and grant", () => {
		const input = { _meta: { purpose: "poly-maker-review-v2", version: 2 } };
		expect(
			isMakerReview("langgraph:poly-algorithm-evaluation", input, "grant"),
		).toBe(true);
		expect(
			isMakerReview("langgraph:poly-algorithm-evaluation", input, null),
		).toBe(false);
		expect(isMakerReview("langgraph:cogni", input, "grant")).toBe(false);
		expect(
			isMakerReview("langgraph:poly-algorithm-evaluation", {}, "grant"),
		).toBe(false);
	});
	it("refuses stale metrics and revoked account access before private state", async () => {
		h.metric.mockResolvedValueOnce({
			viewState: "stale",
			definition: { spec: { params: {} } },
			latestAttempt: null,
		});
		await expect(beginMakerReview(args, ctx)).rejects.toThrow();
		h.read.mockResolvedValueOnce({ status: "authority_unavailable" });
		await expect(beginMakerReview(args, ctx)).rejects.toThrow();
		expect(released).toBe(true);
	});
	it.each([
		"maker_review_authority_unavailable",
		"maker_review_metric_unavailable",
		"maker_review_knowledge_unavailable",
		"maker_review_authority_or_data_unavailable",
	])("reports %s as a failed operation with a private diagnostic", (reason) => {
		const failure = makerReviewFailure(new Error(reason));
		expect(failure.request).toEqual({ ok: false, errorCode: "internal" });
		expect(failure.status).toBe("error");
		expect(JSON.parse(failure.receipt)).toMatchObject({
			verdict: "gap",
			reason,
		});
	});
	it("keeps unexpected reader details out of failure receipts", () => {
		const failure = makerReviewFailure(new Error("sensitive reader detail"));
		expect(failure.reason).toBe("maker_review_preflight_failed");
		expect(failure.receipt).not.toContain("sensitive");
	});
	it("skips unchanged evidence without knowledge or model preparation", async () => {
		h.prepare.mockReturnValue({ kind: "skip", reason: "unchanged" });
		const result = await beginMakerReview(args, ctx);
		expect(result.kind).toBe("skip");
		await result.release();
		expect(released).toBe(true);
	});
	it("rejects unreconciled counts and fences malformed results", async () => {
		h.read.mockResolvedValueOnce({
			status: "ok",
			aggregate: {
				settled: { markets: 2, fills: 1, net_pnl_usdc: -1 },
				markets: { overflow: false, rows: [row] },
			},
		});
		await expect(beginMakerReview(args, ctx)).rejects.toThrow("unreconciled");
		expect(released).toBe(true);
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.finish.mockImplementationOnce(() => {
			throw Error("malformed");
		});
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		await expect(result.finish("bad")).rejects.toThrow("malformed");
		expect(savedState).toBeNull();
		await result.release();
	});
	it("saves validated review under the acquired lease and propagates fence failure", async () => {
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.finish.mockReturnValue({ state: { version: 2 }, verdict: "proposal" });
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		const completed = await result.finish("valid");
		expect(completed.verdict).toBe("proposal");
		expect(savedState).toMatchObject({
			version: 2,
			pendingReceipt: {
				runId: "run",
				userId: "user",
				receipt: completed.receipt,
			},
		});
		await completed.ack();
		expect(savedState).toEqual({ version: 2 });
		h.save.mockRejectedValueOnce(Error("lease_lost"));
		await expect(result.finish("valid")).rejects.toThrow("lease_lost");
		await result.release();
	});
	it("rejects oversized receipts before saving and releases the lease", async () => {
		h.prepare.mockReturnValueOnce({ kind: "review", packet: {}, state: {} });
		h.finish.mockReturnValue({
			state: { version: 2 },
			report: { claim: "x".repeat(32768) },
		});
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		await expect(result.finish("valid")).rejects.toThrow(
			"maker_review_invalid_pending",
		);
		expect(savedState).toBeNull();
		await result.release();
		expect(released).toBe(true);

		h.prepare.mockReturnValueOnce({
			kind: "skip",
			reason: "x".repeat(32768),
			state: {},
		});
		await expect(beginMakerReview(args, ctx)).rejects.toThrow(
			"maker_review_invalid_pending",
		);
		expect(savedState).toBeNull();
	});
	it("replays a pending receipt for its owner and fences acknowledgement", async () => {
		const pendingReceipt = {
			runId: "old",
			userId: "user",
			receipt: "saved receipt",
		};
		h.claim.mockResolvedValue({
			token: "lease",
			state: { version: 2, pendingReceipt },
		});
		h.metric.mockRejectedValue(new Error("unavailable"));
		h.prepare.mockImplementation(() => {
			throw Error("unavailable");
		});
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "replay") throw Error("expected replay");
		expect(result.receipt).toBe("saved receipt");
		await result.ack();
		expect(savedState).toEqual({ version: 2 });
		await result.release();
		h.claim.mockResolvedValue({
			token: "lease",
			state: {
				version: 2,
				pendingReceipt: { ...pendingReceipt, userId: "other" },
			},
		});
		await expect(beginMakerReview(args, ctx)).rejects.toThrow(
			"pending_owner_mismatch",
		);
	});
	it("includes ranked open maker incidents and bounded evidence in the review packet", async () => {
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		const incident = {
			id: "bug.9901",
			title:
				"Matched maker orders can escape inventory controls when CLOB trade details lag",
			status: "needs_implement",
			priority: 0,
			scores: Object.fromEntries(
				["ease", "goal", "time", "agent", "unblocks", "confidence"].map(
					(axis) => [axis, { v: 5 }],
				),
			),
			summary: `Delayed fills ${"x".repeat(500)}`,
			outcome: `Protect matched fills. ${"x".repeat(2000)}`,
		};
		const closed = { ...incident, id: "bug.9902", status: "done" };
		const lower = {
			...incident,
			id: "task.9903",
			priority: 2,
			scores: Object.fromEntries(
				["ease", "goal", "time", "agent", "unblocks", "confidence"].map(
					(axis) => [axis, { v: 2 }],
				),
			),
		};
		h.summaries.mockImplementation(
			async (query: {
				text: string;
				statuses: string[];
				limit: number;
				sortBy: string;
				sortDirection: string;
			}) => ({
				items: [lower, incident, closed]
					.filter(
						(item) =>
							item.title.toLowerCase().includes(query.text.toLowerCase()) &&
							query.statuses.includes(item.status),
					)
					.sort((a, b) =>
						query.sortBy === "rankScore" && query.sortDirection === "desc"
							? (rankScore(b.scores) ?? 0) - (rankScore(a.scores) ?? 0)
							: 0,
					)
					.slice(0, query.limit),
				nextCursor: "more",
				pageInfo: { hasMore: true, endCursor: "more" },
			}),
		);
		h.work.mockImplementation(
			async (query: { ids?: string[]; limit?: number; text?: string }) => {
				if (
					query.text ||
					!query.ids ||
					query.limit !== query.ids.length ||
					query.ids.length > 5
				)
					throw Error("unbounded hydration");
				return {
					items: [incident, lower].filter((item) =>
						query.ids?.includes(item.id),
					),
					pageInfo: { hasMore: false, endCursor: null },
				};
			},
		);
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		const sources = JSON.parse(result.message);
		const work = JSON.parse(sources["matching-work"]);
		expect(work.incomplete).toBe(true);
		expect(work.items).toHaveLength(2);
		expect(work.items[0]).toMatchObject({
			id: incident.id,
			priority: 0,
			rankScore: rankScore(incident.scores),
			summary: incident.summary.slice(0, 400),
		});
		expect(work.items[0].summary.length).toBeLessThanOrEqual(400);
		await result.release();
	});
	it("marks changed or missing hydrated items incomplete without using stale summaries", async () => {
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		const items = Array.from({ length: 7 }, (_, index) => ({
			id: `bug.${9901 + index}`,
			title: `maker issue ${index}`,
			status: "needs_implement",
			priority: 0,
		}));
		h.summaries.mockResolvedValue({
			items,
			pageInfo: { hasMore: false, endCursor: null },
		});
		h.work.mockImplementation(
			async (query: { ids?: string[]; limit?: number; text?: string }) => {
				if (query.text || query.ids?.length !== 5 || query.limit !== 5)
					throw Error("unbounded hydration");
				return {
					items: [{ ...items[0], title: "changed", summary: "stale evidence" }],
					pageInfo: { hasMore: false, endCursor: null },
				};
			},
		);
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		const packet = JSON.parse(JSON.parse(result.message)["matching-work"]);
		expect(packet.incomplete).toBe(true);
		expect(packet.items[0].summary).toBeUndefined();
		expect(packet.items[5].summary).toBeUndefined();
		expect(JSON.stringify(packet).length).toBeLessThanOrEqual(5000);
		await result.release();
	});
	it("reviews an empty work page without hydrating it", async () => {
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.work.mockRejectedValue(Error("unexpected hydration"));
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		expect(JSON.parse(JSON.parse(result.message)["matching-work"])).toEqual({
			items: [],
			incomplete: false,
		});
		await result.release();
	});
	it("refuses a missing P3 gate", async () => {
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.knowledge.mockResolvedValue({ content: "unrelated" });
		await expect(beginMakerReview(args, ctx)).rejects.toThrow(
			"knowledge_unavailable",
		);
		expect(released).toBe(true);
	});
	it("authorizes inside each injected transaction before the store operation", async () => {
		const tx = {};
		let claimed = false;
		const persistence = {
			transaction: async (fn: (value: never) => Promise<unknown>) =>
				fn(tx as never),
			claim: async () => {
				claimed = true;
				return { token: "lease", state: null };
			},
			save: h.save,
			release: h.release,
		};
		const store = createMakerReviewStore({
			persistence: persistence as never,
			accountId,
			principalId: "principal",
		});
		h.authorize.mockResolvedValue(null);
		await expect(store.claim()).rejects.toThrow("authority_unavailable");
		expect(claimed).toBe(false);
		h.authorize.mockResolvedValue({});
		expect(await store.claim()).toEqual({ token: "lease", state: null });
		expect(claimed).toBe(true);
	});
	it("checkpoints expired settlement changes with a recoverable receipt before acknowledgement", async () => {
		const state = {
			version: 2,
			fingerprints: {},
			resolvedAtByCondition: {},
			windowStart: "2026-12-10T00:00:00Z",
			pending: [],
			predictions: [],
		};
		h.prepare.mockReturnValue({
			kind: "skip",
			reason: "settlement provenance updated",
			state,
		});
		const result = await beginMakerReview(args, ctx);

		if (result.kind !== "replay") throw Error("expected durable receipt");
		expect(savedState).toMatchObject({
			pendingReceipt: { userId: "user", runId: "run" },
		});
		await result.ack();
		expect(savedState).toEqual(state);
	});
	it("checkpoints and replays a gap that retires corrected findings", async () => {
		const state = { version: 2, pending: [], predictions: [] };
		const reason = "no comparable conditions with matching planner digest";
		h.prepare.mockReturnValueOnce({ kind: "gap", reason, state });
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "replay") throw Error("expected durable receipt");
		expect(makerReceiptDecision(result.receipt)).toEqual({
			verdict: "gap",
			reason: "no_comparable_conditions",
		});
		expect(savedState).toEqual({
			...state,
			pendingReceipt: {
				runId: args.runId,
				userId: args.userId,
				receipt: result.receipt,
			},
		});
		h.claim.mockResolvedValueOnce({
			token: "lease",
			state: {
				...state,
				pendingReceipt: {
					runId: args.runId,
					userId: args.userId,
					receipt: result.receipt,
				},
			},
		});
		const replay = await beginMakerReview(args, ctx);
		if (replay.kind !== "replay") throw Error("expected replay");
		expect(replay.receipt).toBe(result.receipt);
		await replay.ack();
		expect(savedState).toEqual(state);
		await replay.release();
	});
	it("does not checkpoint a gap without state", async () => {
		h.prepare.mockReturnValueOnce({
			kind: "gap",
			reason: "invalid evidence or prior state",
		});
		const result = await beginMakerReview(args, ctx);
		expect(result.kind).toBe("gap");
		expect(savedState).toBeNull();
		await result.release();
	});
});

describe("maker receipt telemetry", () => {
	it("classifies replayed model and unchanged receipts without private content", () => {
		expect(
			makerReceiptDecision(
				JSON.stringify({
					report: { verdict: "proposal", claim: "private evidence" },
					accountId: "secret",
				}),
			),
		).toEqual({ verdict: "proposal", reason: "model_decision" });
		expect(
			makerReceiptDecision(
				JSON.stringify({
					verdict: "no_change",
					reason: "no changed conditions or due predictions",
				}),
			),
		).toEqual({ verdict: "no_change", reason: "unchanged_evidence" });
		expect(
			makerReceiptDecision(
				JSON.stringify({
					verdict: "gap",
					reason: "settlement disappeared before expiry",
				}),
			),
		).toEqual({
			verdict: "gap",
			reason: "settlement_disappeared_before_expiry",
		});
	});
	it("does not log untrusted verdicts or reasons", () => {
		expect(
			makerReceiptDecision(
				JSON.stringify({ verdict: "private verdict", reason: "__proto__" }),
			),
		).toEqual({ verdict: "unknown", reason: "unknown" });
		expect(makerReceiptDecision("private invalid JSON")).toEqual({
			verdict: "unknown",
			reason: "invalid_receipt",
		});
	});
});
