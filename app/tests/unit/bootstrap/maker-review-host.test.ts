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
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		goalMetrics: { read: h.metric },
		knowledgeStorePort: { getKnowledge: h.knowledge },
		workItemQuery: { list: h.work },
		log: {},
	}),
	resolveAppDb: vi.fn(),
}));
vi.mock("@/bootstrap/algorithm-net-pnl-node-ai-reader", () => ({
	createNodeAiAlgorithmNetPnlReader: () => h.read,
}));
vi.mock("@/bootstrap/ai/maker-review-store", () => ({
	createMakerReviewStore: () => ({
		claim: h.claim,
		save: h.save,
		release: h.release,
	}),
}));
vi.mock(
	"@/bootstrap/capabilities/algorithm-net-pnl-calculator",
	async (importOriginal) => {
		const original =
			await importOriginal<
				typeof import("@/bootstrap/capabilities/algorithm-net-pnl-calculator")
			>();
		return { ...original, algorithmNetPnlRefusal: () => null };
	},
);
vi.mock("@cogni/poly-graphs", () => ({
	prepareMakerReview: h.prepare,
	buildMakerReviewMessage: () => "server packet",
	finishMakerReview: h.finish,
}));

import { beginMakerReview, isMakerReview } from "@/bootstrap/ai/maker-review";

const accountId = "00000000-0000-4000-8000-000000000001";
const args = { accountId, userId: "user", runId: "run" };
const row = {
	conditionId: "c",
	version: "v1",
	config: "a",
	plannerDigest: "46037dc0cb10916235b0bf6daabd09145b240b58",
	fills: 1,
	netUsdc: -1,
	buyCostUsdc: 2,
	feesUsdc: 0,
	pairedNetUsdc: null,
	residualNetUsdc: null,
	oneSided: true,
};
beforeEach(() => {
	vi.resetAllMocks();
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
	h.knowledge.mockResolvedValue({ content: "maker research evidence" });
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
		await expect(beginMakerReview(args)).rejects.toThrow();
		h.read.mockResolvedValueOnce({ status: "authority_unavailable" });
		await expect(beginMakerReview(args)).rejects.toThrow();
		expect(h.claim).not.toHaveBeenCalled();
	});
	it("skips unchanged evidence without knowledge or model preparation", async () => {
		h.prepare.mockReturnValue({ kind: "skip", reason: "unchanged" });
		const result = await beginMakerReview(args);
		expect(result.kind).toBe("skip");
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
		await expect(beginMakerReview(args)).rejects.toThrow("unreconciled");
		expect(h.claim).not.toHaveBeenCalled();
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.finish.mockImplementationOnce(() => {
			throw Error("malformed");
		});
		const result = await beginMakerReview(args);
		if (result.kind !== "review") throw Error("expected review");
		await expect(result.finish("bad")).rejects.toThrow("malformed");
		expect(h.save).not.toHaveBeenCalled();
		await result.release();
	});
	it("saves validated review under the acquired lease and propagates fence failure", async () => {
		h.prepare.mockReturnValue({ kind: "review", packet: {}, state: {} });
		h.finish.mockReturnValue({ state: { version: 2 }, verdict: "proposal" });
		const result = await beginMakerReview(args);
		if (result.kind !== "review") throw Error("expected review");
		expect(await result.finish("valid")).toEqual({
			state: { version: 2 },
			verdict: "proposal",
		});
		expect(h.save).toHaveBeenCalledWith("lease", { version: 2 });
		h.save.mockRejectedValueOnce(Error("lease_lost"));
		await expect(result.finish("valid")).rejects.toThrow("lease_lost");
		await result.release();
	});
});
