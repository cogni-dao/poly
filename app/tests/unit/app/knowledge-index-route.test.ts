// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/knowledge-index-route`
 * Purpose: Prove GET /api/v1/knowledge/index uses cached body-free
 *   port.listKnowledgeIndex (never listKnowledge when available), computes exact
 *   `total` before slicing `limit`, omits `content` and `title`, skips row reads
 *   for unknown domains, maps KnowledgeBusyError to 503 Retry-After: 2 across
 *   all store reads, and logs metadata-only `knowledge.index_success`.
 * Scope: Route shell with auth + container mocked; store port stubbed.
 * Invariants: INDEX_CARRIES_NO_CONTENT, Q_MATCHES_USEWHEN_ONLY
 */

import { KnowledgeBusyError } from "@cogni/knowledge-store";
import { beforeEach, describe, expect, it, vi } from "vitest";

const port = vi.hoisted(() => ({
	listDomains: vi.fn(),
	listKnowledge: vi.fn(),
	listKnowledgeIndex: vi.fn() as ReturnType<typeof vi.fn> | undefined,
}));
const log = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(),
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({ knowledgeStorePort: port }),
}));
vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(
			_options: unknown,
			handler: (
				ctx: { log: typeof log },
				request: Request,
				user: { userId: string },
			) => Promise<Response>,
		) =>
		(request: Request) =>
			handler({ log }, request, { userId: "agent-1" }),
}));

import { GET } from "@/app/api/v1/knowledge/index/route";

function indexRow(overrides: Record<string, unknown> = {}) {
	return {
		id: "ai-capability-registry-standard",
		domain: "build-agents",
		entryType: "guide",
		title: "Secret Title Never Projected",
		useWhen: "adding or reviewing any poly AI capability",
		content: "B".repeat(4000),
		...overrides,
	};
}

function req(query = ""): Request {
	return new Request(
		`https://poly-test.cognidao.org/api/v1/knowledge/index${query}`,
	);
}

describe("GET /api/v1/knowledge/index", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		port.listKnowledgeIndex = vi.fn();
	});

	it("prefers listKnowledgeIndex, passes Number.MAX_SAFE_INTEGER for exact total, omits content/title, and logs zero raw q", async () => {
		port.listDomains.mockResolvedValue(["build-agents", "strategy"]);
		port.listKnowledgeIndex?.mockResolvedValue([
			indexRow({ id: "a" }),
			indexRow({ id: "b" }),
			indexRow({ id: "c", useWhen: null }),
		]);

		const res = await GET(
			req("?domain=build-agents&q=secret-query-term&limit=2"),
		);
		expect(res.status).toBe(200);
		expect(port.listKnowledgeIndex).toHaveBeenCalledWith({
			domain: "build-agents",
			q: "secret-query-term",
			limit: Number.MAX_SAFE_INTEGER,
			useWhenOnly: true,
		});
		expect(port.listKnowledge).not.toHaveBeenCalled();

		const raw = await res.text();
		expect(raw).not.toContain("BBBB");
		expect(raw).not.toContain("Secret Title Never Projected");

		const body = JSON.parse(raw) as {
			items: Array<Record<string, unknown>>;
			domains: string[];
			total: number;
		};
		expect(body.total).toBe(3);
		expect(body.items).toHaveLength(2);
		expect(Object.keys(body.items[0] ?? {}).sort()).toEqual([
			"domain",
			"entryType",
			"id",
			"useWhen",
		]);
		expect(body.domains).toEqual(["build-agents", "strategy"]);

		expect(log.info).toHaveBeenCalledTimes(1);
		const [logFields, logEvent] = log.info.mock.calls[0] ?? [];
		expect(logEvent).toBe("knowledge.index_success");
		expect(logFields).toMatchObject({
			domainScoped: true,
			qPresent: true,
			source: "index",
			total: 3,
			returned: 2,
		});
		expect(JSON.stringify(logFields)).not.toContain("secret-query-term");
	});

	it("returns empty 200 without calling listKnowledgeIndex or listKnowledge for unknown domain", async () => {
		port.listDomains.mockResolvedValue(["build-agents", "strategy"]);

		const res = await GET(req("?domain=does-not-exist"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			items: unknown[];
			domains: string[];
			total: number;
		};
		expect(body).toEqual({
			items: [],
			domains: ["build-agents", "strategy"],
			total: 0,
		});
		expect(port.listKnowledgeIndex).not.toHaveBeenCalled();
		expect(port.listKnowledge).not.toHaveBeenCalled();
		expect(log.info).toHaveBeenCalledWith(
			expect.objectContaining({
				domainScoped: true,
				qPresent: false,
				source: "index",
				total: 0,
				returned: 0,
			}),
			"knowledge.index_success",
		);
	});

	it("rejects invalid limit and over-long q with 400", async () => {
		expect((await GET(req("?limit=0"))).status).toBe(400);
		expect((await GET(req("?limit=1001"))).status).toBe(400);
		expect((await GET(req(`?q=${"x".repeat(321)}`))).status).toBe(400);
	});

	it("maps KnowledgeBusyError to 503 Retry-After: 2 from listDomains, listKnowledgeIndex, and fallback listKnowledge", async () => {
		port.listDomains.mockRejectedValueOnce(new KnowledgeBusyError("busy-dom"));
		const r1 = await GET(req());
		expect(r1.status).toBe(503);
		expect(r1.headers.get("Retry-After")).toBe("2");
		expect(await r1.json()).toEqual({ error: "busy-dom", retryable: true });

		port.listDomains.mockResolvedValueOnce(["build-agents"]);
		port.listKnowledgeIndex?.mockRejectedValueOnce(
			new KnowledgeBusyError("busy-idx"),
		);
		const r2 = await GET(req("?domain=build-agents"));
		expect(r2.status).toBe(503);
		expect(r2.headers.get("Retry-After")).toBe("2");
		expect(await r2.json()).toEqual({ error: "busy-idx", retryable: true });

		port.listKnowledgeIndex = undefined;
		port.listDomains.mockResolvedValueOnce(["build-agents"]);
		port.listKnowledge.mockRejectedValueOnce(new KnowledgeBusyError("busy-fb"));
		const r3 = await GET(req("?domain=build-agents"));
		expect(r3.status).toBe(503);
		expect(r3.headers.get("Retry-After")).toBe("2");
		expect(await r3.json()).toEqual({ error: "busy-fb", retryable: true });
	});

	it("falls back to listKnowledge only when listKnowledgeIndex is absent", async () => {
		port.listKnowledgeIndex = undefined;
		port.listDomains.mockResolvedValue(["build-agents"]);
		port.listKnowledge.mockResolvedValue([indexRow({ id: "fb-1" })]);

		const res = await GET(req("?domain=build-agents&limit=5&q=poly"));
		expect(res.status).toBe(200);
		expect(port.listKnowledge).toHaveBeenCalledWith("build-agents", {
			limit: 5,
			q: "poly",
		});
		const raw = await res.text();
		expect(raw).not.toContain("BBBB");
		expect(raw).not.toContain("Secret Title Never Projected");
		expect(JSON.parse(raw)).toEqual({
			items: [
				{
					id: "fb-1",
					domain: "build-agents",
					entryType: "guide",
					useWhen: "adding or reviewing any poly AI capability",
				},
			],
			domains: ["build-agents"],
			total: 1,
		});
		expect(log.info).toHaveBeenCalledWith(
			expect.objectContaining({
				domainScoped: true,
				qPresent: true,
				source: "fallback",
				total: 1,
				returned: 1,
			}),
			"knowledge.index_success",
		);
	});
});
