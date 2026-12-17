// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	read: vi.fn(),
	metric: vi.fn(),
	knowledge: vi.fn(),
	work: vi.fn(),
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
	buildMakerReviewMessage: () => "server packet",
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
		workItems: { list: h.work } as never,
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
	h.release.mockResolvedValue(undefined);
	h.save.mockResolvedValue(undefined);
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
	h.work.mockResolvedValue({ items: [] });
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
		expect(h.release).toHaveBeenCalledWith("lease");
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
		expect(h.resolve).toHaveBeenCalledOnce();
		expect(h.resolve.mock.calls[0]?.[0]).toBe(args);
		expect(h.resolve.mock.calls[0]?.[1]).toBe(ctx);
		expect(h.knowledge).not.toHaveBeenCalled();
		await result.release();
		expect(h.release).toHaveBeenCalledWith("lease");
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
		expect(h.release).toHaveBeenCalledWith("lease");
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.finish.mockImplementationOnce(() => {
			throw Error("malformed");
		});
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		await expect(result.finish("bad")).rejects.toThrow("malformed");
		expect(h.save).not.toHaveBeenCalled();
		await result.release();
	});
	it("saves validated review under the acquired lease and propagates fence failure", async () => {
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.finish.mockReturnValue({ state: { version: 2 }, verdict: "proposal" });
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		const completed = await result.finish("valid");
		expect(completed.verdict).toBe("proposal");
		expect(h.save).toHaveBeenCalledWith(
			"lease",
			expect.objectContaining({
				version: 2,
				pendingReceipt: expect.objectContaining({
					runId: "run",
					userId: "user",
					receipt: completed.receipt,
				}),
			}),
		);
		await completed.ack();
		expect(h.save).toHaveBeenLastCalledWith("lease", { version: 2 });
		h.save.mockRejectedValueOnce(Error("lease_lost"));
		await expect(result.finish("valid")).rejects.toThrow("lease_lost");
		await result.release();
	});
	it("rejects oversized receipts before saving and releases the lease", async () => {
		h.prepare.mockReturnValueOnce({ kind: "review", packet: {}, state: {} });
		h.finish.mockReturnValue({ state: { version: 2 }, report: { claim: "x".repeat(32768) } });
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "review") throw Error("expected review");
		await expect(result.finish("valid")).rejects.toThrow("maker_review_invalid_pending");
		expect(h.save).not.toHaveBeenCalled();
		await result.release();
		expect(h.release).toHaveBeenCalledWith("lease");

		h.prepare.mockReturnValueOnce({ kind: "skip", reason: "x".repeat(32768), state: {} });
		await expect(beginMakerReview(args, ctx)).rejects.toThrow("maker_review_invalid_pending");
		expect(h.save).not.toHaveBeenCalled();
		expect(h.release).toHaveBeenCalledTimes(2);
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
		const result = await beginMakerReview(args, ctx);
		if (result.kind !== "replay") throw Error("expected replay");
		expect(result.receipt).toBe("saved receipt");
		expect(h.prepare).not.toHaveBeenCalled();
		expect(h.metric).not.toHaveBeenCalled();
		await result.ack();
		expect(h.save).toHaveBeenCalledWith("lease", { version: 2 });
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
	it("refuses a missing P3 gate", async () => {
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.knowledge.mockResolvedValue({ content: "unrelated" });
		await expect(beginMakerReview(args, ctx)).rejects.toThrow(
			"knowledge_unavailable",
		);
		expect(h.release).toHaveBeenCalledWith("lease");
	});
	it("authorizes inside each injected transaction before the store operation", async () => {
		const tx = {};
		const persistence = {
			transaction: async (fn: (value: never) => Promise<unknown>) =>
				fn(tx as never),
			claim: h.claim,
			save: h.save,
			release: h.release,
		};
		const store = createMakerReviewStore({
			persistence: persistence as never,
			accountId,
			principalId: "principal",
		});
		h.authorize.mockResolvedValueOnce(null);
		await expect(store.claim()).rejects.toThrow("authority_unavailable");
		expect(h.claim).not.toHaveBeenCalled();
		h.authorize.mockResolvedValueOnce({});
		await store.claim();
		expect(h.claim).toHaveBeenCalledWith(tx);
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
		expect(h.prepare).toHaveBeenCalledWith(
			expect.objectContaining({
				windowStart: "2026-12-10T00:00:00Z",
				rows: [row],
			}),
		);
		if (result.kind !== "replay") throw Error("expected durable receipt");
		expect(h.save).toHaveBeenCalledWith(
			"lease",
			expect.objectContaining({
				pendingReceipt: expect.objectContaining({
					userId: "user",
					runId: "run",
				}),
			}),
		);
		await result.ack();
		expect(h.save).toHaveBeenLastCalledWith("lease", state);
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
		expect(h.save).toHaveBeenCalledWith("lease", {
			...state,
			pendingReceipt: { runId: args.runId, userId: args.userId, receipt: result.receipt },
		});
		h.claim.mockResolvedValueOnce({
			token: "lease",
			state: { ...state, pendingReceipt: { runId: args.runId, userId: args.userId, receipt: result.receipt } },
		});
		const replay = await beginMakerReview(args, ctx);
		if (replay.kind !== "replay") throw Error("expected replay");
		expect(replay.receipt).toBe(result.receipt);
		await replay.ack();
		expect(h.save).toHaveBeenLastCalledWith("lease", state);
		await replay.release();
	});
	it("does not checkpoint a gap without state", async () => {
		h.prepare.mockReturnValueOnce({ kind: "gap", reason: "invalid evidence or prior state" });
		const result = await beginMakerReview(args, ctx);
		expect(result.kind).toBe("gap");
		expect(h.save).not.toHaveBeenCalled();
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
