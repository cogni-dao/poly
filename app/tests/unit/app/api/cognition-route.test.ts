// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/cognition-route`
 * Purpose: Route unit tests for GET /api/v1/cognition live Poly snapshot integration.
 * Scope: Real GET route over stubbed container + auth/logging wrapper. No DB, no network.
 * Invariants: Bundle preserves <agent-contract>/<status-contract>, filters open queue statuses,
 *   bounds supplemental reads, and logs EVENT_NAMES.COGNITION_SNAPSHOT_DEGRADED on failures.
 * Side-effects: none
 * Links: src/app/api/v1/cognition/route.ts, src/app/api/v1/cognition/_snapshot.ts
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const container = vi.hoisted(() => ({
	nodeId: "4b06359a-a859-4399-888e-a8c7a6696f7e",
	knowledgeStorePort: {
		listDomainsFull: vi.fn(),
		listKnowledge: vi.fn(),
		getKnowledge: vi.fn(),
		listActiveGoals: vi.fn(),
	},
	goalProgress: vi.fn(),
	doltgresWorkItems: {
		listSummaries: vi.fn(),
	},
}));

const log = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
}));

vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/bootstrap/container", () => ({ getContainer: () => container }));
vi.mock("@/shared/config", () => ({
	getNodeName: () => "poly",
	getNodeMission: () => "Poly mission",
}));
vi.mock("@/shared/env", () => ({
	serverEnv: () => ({ APP_BUILD_SHA: "deadbeef" }),
}));
vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(
			_options: unknown,
			handler: (
				ctx: { log: typeof log; reqId: string; routeId: string },
				request: Request,
				user: { userId: string },
			) => Promise<Response>,
		) =>
		(request: Request) =>
			handler({ log, reqId: "req-cognition-1", routeId: "cognition.bundle" }, request, {
				userId: "agent-1",
			}),
}));

import { GET } from "@/app/api/v1/cognition/route";
import { OPEN_WORK_ITEM_STATUSES } from "@/app/api/v1/cognition/_snapshot";
import { EVENT_NAMES } from "@/shared/observability";

function callRoute(): Promise<Response> {
	return (GET as unknown as (request: Request) => Promise<Response>)(
		new Request("https://poly.cognidao.org/api/v1/cognition"),
	);
}

const ORIENTATION =
	"Orientation map.\n<agent-contract>\nRule 1.\n</agent-contract>\n<status-contract>\nFollowing:\n</status-contract>";

const STRATEGY_MD = `## The index
| rank | strategy | proof level | score | research / dev items |
|---|---|---|---|---|
| 1 | **Two-sided sports market making**: live quote loop. | 1 | 6.25 | [story.5036](https://poly.cognidao.org/work/items/story.5036) |
`;

const ROADMAP_MD = `### P1 — Trustworthy economics
### P2 — Strategy decision proof
`;

describe("GET /api/v1/cognition", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		container.knowledgeStorePort.listDomainsFull.mockResolvedValue([
			{ id: "meta", description: "Meta", entryCount: 1 },
		]);
		container.knowledgeStorePort.listKnowledge.mockResolvedValue([
			{
				id: "poly-agent-orientation",
				title: "Orientation",
				entryType: "reference",
				domain: "meta",
			},
		]);
		container.knowledgeStorePort.listActiveGoals.mockResolvedValue([]);
	});

	it("renders live strategy, goal statuses, and open queue alongside agent-contract", async () => {
		container.knowledgeStorePort.getKnowledge.mockImplementation(async (id: string) => {
			if (id === "poly-agent-orientation") return { id, content: ORIENTATION };
			if (id === "poly-strategy-index") return { id, content: STRATEGY_MD };
			if (id === "poly-profitability-roadmap") return { id, content: ROADMAP_MD };
			if (id === "goal-dao-profit") return null;
			return null;
		});
		container.goalProgress.mockResolvedValue({
			asOf: "2026-12-15T00:00:00.000Z",
			environment: "production",
			goals: [
				{
					id: "goal-dao-profit",
					title: "Goal",
					evaluateAt: "2026-12-20T00:00:00.000Z",
					configurationError: false,
					kpis: [],
					hypotheses: [],
					moreHypotheses: false,
					hypothesesUnavailable: false,
				},
			],
		});
		container.doltgresWorkItems.listSummaries.mockResolvedValue({
			items: [
				{
					id: "bug.5138",
					status: "needs_design",
					scores: {
						goal: { v: 3 },
						time: { v: 4 },
						unblocks: { v: 4 },
						ease: { v: 5 },
						confidence: { v: 5 },
						agent: { v: 5 },
					},
					title: "Fix mirror log noise",
				},
			],
			pageInfo: { hasMore: false, nextCursor: null },
		});

		const res = await callRoute();
		expect(res.status).toBe(200);
		const body = await res.json();

		expect(body.markdown).toContain("<agent-contract>");
		expect(body.markdown).toContain("<status-contract>");
		expect(body.markdown).toContain("## Live Poly context");
		expect(body.markdown).toContain("Two-sided sports market making");
		expect(body.markdown).toContain("`goal-dao-profit` (by 2026-12-20): `kpis: []` (no bound KPI)");
		expect(body.markdown).toContain("`bug.5138` [needs_design, rank 11]: Fix mirror log noise");
		expect(container.doltgresWorkItems.listSummaries).toHaveBeenCalledWith(
			expect.objectContaining({
				statuses: [...OPEN_WORK_ITEM_STATUSES],
				sortBy: "rankScore",
				sortDirection: "desc",
				limit: 8,
			}),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(log.info).toHaveBeenCalledWith(
			expect.objectContaining({
				strategyStatus: "ok",
				goalProgressStatus: "ok",
				roadmapStatus: "ok",
				queueStatus: "ok",
			}),
			"cognition.bundle_success",
		);
	});

	it("degrades failed or timed-out slices to unavailable and emits registered event", async () => {
		vi.useFakeTimers();
		try {
			container.knowledgeStorePort.getKnowledge.mockImplementation(async (id: string) => {
				if (id === "poly-agent-orientation") return { id, content: ORIENTATION };
				if (id === "poly-strategy-index") return { id, content: "malformed" };
				return null;
			});
			container.goalProgress.mockImplementation(() => new Promise(() => {}));
			container.doltgresWorkItems.listSummaries.mockRejectedValue(
				new Error("db down"),
			);

			const pending = callRoute();
			await vi.advanceTimersByTimeAsync(2000);
			const res = await pending;
			expect(res.status).toBe(200);
			const body = await res.json();

			expect(body.markdown).toContain("<agent-contract>");
			expect(body.markdown).toContain("unavailable (strategy_table_unparseable)");
			expect(body.markdown).toContain("unavailable (timeout)");
			expect(body.markdown).toContain("Roadmap phases: unavailable (roadmap_missing)");
			expect(body.markdown).toContain("Open queue: unavailable (Error)");
			expect(log.info).toHaveBeenCalledWith(
				expect.objectContaining({
					event: EVENT_NAMES.COGNITION_SNAPSHOT_DEGRADED,
					slice: "goalProgress",
					reason: "timeout",
				}),
				EVENT_NAMES.COGNITION_SNAPSHOT_DEGRADED,
			);
		} finally {
			vi.useRealTimers();
		}
	});
	it("runs the domain scan concurrently with the snapshot reads (bug.5220)", async () => {
		vi.useFakeTimers();
		try {
			const domains = ["meta", "strategy", "build-agents", "build-algorithms", "build-trading", "mission", "use-service"];
			container.knowledgeStorePort.listDomainsFull.mockResolvedValue(
				domains.map((id) => ({ id, description: id, entryCount: 1 })),
			);
			let inFlight = 0;
			let peak = 0;
			container.knowledgeStorePort.listKnowledge.mockImplementation(async (domain: string) => {
				inFlight += 1;
				peak = Math.max(peak, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 500));
				inFlight -= 1;
				return domain === "meta"
					? [{ id: "poly-agent-orientation", title: "Orientation", entryType: "reference", domain }]
					: [{ id: `${domain}-guide`, title: domain, entryType: "guide", domain }];
			});
			container.knowledgeStorePort.getKnowledge.mockImplementation(async (id: string) =>
				id === "poly-agent-orientation" ? { id, content: ORIENTATION } : null,
			);
			container.goalProgress.mockImplementation(() => new Promise(() => {}));
			container.doltgresWorkItems.listSummaries.mockResolvedValue({
				items: [],
				pageInfo: { hasMore: false, nextCursor: null },
			});

			const pending = callRoute();
			// Serial: 7 x 500 ms scan + 1800 ms snapshot = 5300 ms. Concurrent: 3 waves of 3 = 1500 ms, overlapped with the 1800 ms snapshot budget.
			await vi.advanceTimersByTimeAsync(1900);
			const res = await pending;
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(peak).toBe(3);
			expect(body.domainPointers.map((d: { domain: string }) => d.domain)).toEqual(domains);
			expect(body.skillsIndex.map((s: { id: string }) => s.id)).toEqual(
				domains.filter((d) => d !== "meta").map((d) => `${d}-guide`),
			);
			expect(body.markdown).toContain("<agent-contract>");
		} finally {
			vi.useRealTimers();
		}
	});
	it("falls back to the scanned orientation before the generic seed", async () => {
		container.knowledgeStorePort.listKnowledge.mockResolvedValue([
			{ id: "legacy-agent-orientation", title: "Legacy", entryType: "reference", domain: "meta" },
		]);
		container.knowledgeStorePort.getKnowledge.mockImplementation(async (id: string) => {
			if (id === "legacy-agent-orientation") return { id, content: `Scanned. ${ORIENTATION}` };
			if (id === "cogni-agent-orientation") return { id, content: "Generic seed." };
			return null;
		});
		container.goalProgress.mockResolvedValue({ asOf: "2026-12-20T00:00:00.000Z", environment: "production", goals: [] });
		container.doltgresWorkItems.listSummaries.mockResolvedValue({
			items: [],
			pageInfo: { hasMore: false, nextCursor: null },
		});

		const res = await callRoute();
		const body = await res.json();
		expect(body.markdown).toContain("Scanned.");
		expect(body.markdown).not.toContain("Generic seed.");
	});

	it("still fails the request when the hub scan fails", async () => {
		container.knowledgeStorePort.listDomainsFull.mockRejectedValue(new Error("hub down"));
		container.knowledgeStorePort.getKnowledge.mockResolvedValue(null);
		container.goalProgress.mockResolvedValue({ asOf: "2026-12-20T00:00:00.000Z", environment: "production", goals: [] });
		container.doltgresWorkItems.listSummaries.mockResolvedValue({
			items: [],
			pageInfo: { hasMore: false, nextCursor: null },
		});

		await expect(callRoute()).rejects.toThrow("hub down");
	});
	it("serves a second session start from the memo without re-reading the hub (task.1791071187)", async () => {
		container.knowledgeStorePort.getKnowledge.mockImplementation(async (id: string) =>
			id === "poly-agent-orientation" ? { id, content: ORIENTATION } : null,
		);
		container.goalProgress.mockResolvedValue({
			asOf: "2026-12-20T00:00:00.000Z",
			environment: "production",
			goals: [],
		});
		container.doltgresWorkItems.listSummaries.mockResolvedValue({
			items: [],
			pageInfo: { hasMore: false, nextCursor: null },
		});

		const first = await (await callRoute()).json();
		const second = await (await callRoute()).json();

		expect(second.markdown).toBe(first.markdown);
		expect(container.knowledgeStorePort.listDomainsFull).toHaveBeenCalledTimes(1);
		expect(log.info).toHaveBeenCalledWith(
			expect.objectContaining({ served: "miss" }),
			"cognition.bundle_served",
		);
		expect(log.info).toHaveBeenCalledWith(
			expect.objectContaining({ served: "fresh" }),
			"cognition.bundle_served",
		);
	});
});
