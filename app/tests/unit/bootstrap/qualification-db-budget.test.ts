// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5093 — the app role is CONNECTION LIMIT 2 on candidate-a/preview. A refusal
 * (SQLSTATE 53300) while the qualification backend is first established is retried
 * inside the action deadline; it never re-runs a body that already started.
 */

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	scope: vi.fn(),
	end: vi.fn(async () => {}),
}));

vi.mock("@cogni/db-client", () => ({
	createAppDbClient: () => ({ $client: { end: h.end } }),
	withTenantScope: h.scope,
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => {
		const log: Record<string, unknown> = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		};
		log.child = () => log;
		return { log, getBoundedPaperExecutor: vi.fn() };
	},
}));
vi.mock("@/shared/env", () => ({
	serverEnv: () => ({ DATABASE_URL: "postgresql://u@h/db" }),
}));

import { resolveQualificationDependencies } from "@/bootstrap/qualification";

const refusal = () =>
	Object.assign(new Error('too many connections for role "app_poly"'), {
		code: "53300",
	});

function resolve(deadlineAt: number, signal = new AbortController().signal) {
	return resolveQualificationDependencies(
		{ accountId: "a", ownerId: "00000000-0000-4000-8000-000000000001" } as never,
		"http://paper-trader:9100",
		signal,
		deadlineAt,
	);
}

afterEach(() => {
	vi.useRealTimers();
	h.scope.mockReset();
	h.end.mockClear();
});

describe("qualification app-role budget", () => {
	it("retries a connection refusal before the body ran, then proceeds", async () => {
		h.scope
			.mockRejectedValueOnce(refusal())
			.mockRejectedValueOnce(refusal())
			.mockResolvedValueOnce(undefined);
		const deps = resolve(Date.now() + 19000);
		try {
			await expect(deps.checkFixture()).resolves.toBeUndefined();
			expect(h.scope).toHaveBeenCalledTimes(3);
		} finally {
			await deps.dispose();
		}
	});

	it("surfaces the refusal once the retry window is spent (no endless wait)", async () => {
		h.scope.mockRejectedValue(refusal());
		const deps = resolve(Date.now() + 2600);
		try {
			await expect(deps.checkFixture()).rejects.toMatchObject({
				code: "53300",
			});
			expect(h.scope.mock.calls.length).toBeGreaterThan(0);
			expect(h.scope.mock.calls.length).toBeLessThan(5);
		} finally {
			await deps.dispose();
		}
	});

	it("never re-runs a body that already started", async () => {
		h.scope.mockImplementation(async (_db, _actor, fn) => {
			await fn({}).catch(() => {});
			throw refusal();
		});
		const deps = resolve(Date.now() + 19000);
		try {
			await expect(deps.checkFixture()).rejects.toMatchObject({ code: "53300" });
			expect(h.scope).toHaveBeenCalledTimes(1);
		} finally {
			await deps.dispose();
		}
	});

	it("stops waiting when the action aborts", async () => {
		const controller = new AbortController();
		h.scope.mockRejectedValue(refusal());
		const deps = resolve(Date.now() + 19000, controller.signal);
		try {
			const pending = deps.checkFixture();
			const settled = expect(pending).rejects.toThrow();
			controller.abort(new Error("aborted"));
			await settled;
		} finally {
			await deps.dispose();
		}
	});

	it("supersedes another release's stale active fixture row before claiming", async () => {
		const where = vi.fn(async (_predicate: SQL) => undefined);
		const set = vi.fn(() => ({ where }));
		const tx = { update: vi.fn(() => ({ set })) };
		h.scope
			.mockImplementationOnce(async (_db, _actor, fn) => fn(tx))
			.mockRejectedValue(new Error("stop after supersede"));
		const deps = resolve(Date.now() + 19000);
		try {
			await expect(
				deps.claim({} as never, { targetId: "t", fillId: "f", clientOrderId: "c" }, new Date()),
			).rejects.toThrow();
			expect(tx.update).toHaveBeenCalledTimes(1);
			expect(set).toHaveBeenCalledWith(
				expect.objectContaining({ status: "canceled" }),
			);
			// SUPERSEDE_SCOPE: fixture account + fixture target, never our own fill, only open
			// statuses, only rows older than the 60s reservation validity.
			const predicate = where.mock.calls[0]?.[0];
			expect(predicate).toBeDefined();
			const q = new PgDialect().sqlToQuery(predicate as SQL);
			expect(q.sql).toMatch(/"billing_account_id" = \$\d+/);
			expect(q.sql).toMatch(/"target_id" = \$\d+/);
			expect(q.sql).toMatch(/"fill_id" <> \$\d+/);
			expect(q.sql).toMatch(/"status" in \(/);
			expect(q.sql).toMatch(/"created_at" < \$\d+/);
			expect(q.params).toEqual(expect.arrayContaining(["t", "f"]));
		} finally {
			await deps.dispose();
		}
	});
});
