// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5293 (poly-service-pool-design, "Maker control read isolation"): the 1 s
 * maker control poll runs on the job-leader lock session, falls back to the
 * read pool, never cancels on the session, and logs its connection per minute.
 * The lock-session half (refuse when broken, a read error never breaks the
 * session, 2 s statement_timeout) runs against a mocked postgres client.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => ({
	options: undefined as Record<string, unknown> | undefined,
	calls: [] as string[],
	next: [] as Array<() => Promise<unknown[]>>,
}));

vi.mock("postgres", () => ({
	default: (_url: string, options: Record<string, unknown>) => {
		pg.options = options;
		const sql = (strings: TemplateStringsArray) => {
			pg.calls.push(strings.join("?"));
			const step = pg.next.shift();
			return step ? step() : Promise.resolve([{ acquired: true }]);
		};
		return Object.assign(sql, { end: async () => {} });
	},
}));

import {
	createJobLeaderLockSession,
	LEADER_SESSION_STATEMENT_TIMEOUT_MS,
} from "@/adapters/server/db/job-leader-lock.client";
import {
	createMakerControlStore,
	MAKER_CONTROL_LEADER_RETRY_MS,
	type MakerControlLeaderReader,
} from "@/features/algorithms/market-maker/runtime/maker-control-store";
import { SERVICE_READ_TIMEOUT_SINK } from "@/shared/db/service-read-stall";

const ROW = {
	billing_account_id: "acct",
	environment: "preview",
	algorithm_id: "poly.market-maker.two-sided",
	prior_enabled: false,
	desired_enabled: 1,
	revision: 3,
	config: {},
	risk_start: new Date(0),
	updated_at: new Date(0),
};

type Pending = Promise<unknown[]> & {
	cancel?: () => void;
	state?: unknown;
	active?: boolean;
};

function readPool(impl: () => Pending = () => Promise.resolve([ROW])) {
	const client = vi.fn(impl);
	const sink = vi.fn();
	const db = { $client: client, [SERVICE_READ_TIMEOUT_SINK]: sink };
	return { db, client, sink };
}

function leaderOf(impl: () => Pending = () => Promise.resolve([ROW])) {
	const sql = vi.fn(impl);
	const reader: MakerControlLeaderReader & { broken: boolean } = {
		broken: false,
		readMakerControls(query) {
			if (reader.broken)
				throw Object.assign(new Error("leader_session_broken"), {
					code: "leader_session_broken",
				});
			return query(sql as never);
		},
	};
	return { reader, sql };
}

function storeWith(opts: {
	readDb: ReturnType<typeof readPool>["db"];
	leader: () => MakerControlLeaderReader | null;
	emit?: (fields: Record<string, unknown>, message: string) => void;
}) {
	return createMakerControlStore({} as never, opts.readDb as never, {
		leaderSession: opts.leader,
		emit: opts.emit ?? (() => {}),
		nowMs: () => Date.now(),
	});
}

describe("maker control poll on the leader session (bug.5293)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("reads on the leader session while it is available and never on the read pool", async () => {
		const pool = readPool();
		const { reader, sql } = leaderOf();
		const store = storeWith({ readDb: pool.db, leader: () => reader });
		const rows = await store.listMakerControls("preview");
		expect(rows).toHaveLength(1);
		expect(sql).toHaveBeenCalledTimes(1);
		expect(pool.client).not.toHaveBeenCalled();
	});

	it("falls back to the read pool when no session is available", async () => {
		const pool = readPool();
		const store = storeWith({ readDb: pool.db, leader: () => null });
		expect(await store.listMakerControls("preview")).toHaveLength(1);
		expect(pool.client).toHaveBeenCalledTimes(1);
	});

	it("a broken session refuses without a query and the same poll reads on the pool", async () => {
		const pool = readPool();
		const { reader, sql } = leaderOf();
		reader.broken = true;
		const store = storeWith({ readDb: pool.db, leader: () => reader });
		expect(await store.listMakerControls("preview")).toHaveLength(1);
		expect(sql).not.toHaveBeenCalled();
		expect(pool.client).toHaveBeenCalledTimes(1);
	});

	it("falls back after 2 failed leader polls, retries the session after one heartbeat, and one success returns it", async () => {
		const pool = readPool();
		let fail = true;
		const { reader, sql } = leaderOf(() =>
			fail
				? Promise.reject(Object.assign(new Error("x"), { code: "57014" }))
				: Promise.resolve([ROW]),
		);
		const store = storeWith({ readDb: pool.db, leader: () => reader });
		for (let i = 0; i < 2; i++) {
			await expect(store.listMakerControls("preview")).rejects.toMatchObject({
				connection: "leader",
			});
			vi.advanceTimersByTime(1_000);
		}
		expect(sql).toHaveBeenCalledTimes(2);
		expect(await store.listMakerControls("preview")).toHaveLength(1);
		expect(pool.client).toHaveBeenCalledTimes(1);
		expect(sql).toHaveBeenCalledTimes(2);

		fail = false;
		vi.advanceTimersByTime(MAKER_CONTROL_LEADER_RETRY_MS);
		expect(await store.listMakerControls("preview")).toHaveLength(1);
		expect(sql).toHaveBeenCalledTimes(3);
		vi.advanceTimersByTime(1_000);
		await store.listMakerControls("preview");
		expect(sql).toHaveBeenCalledTimes(4);
		expect(pool.client).toHaveBeenCalledTimes(1);
	});

	it("a slow leader read rejects the caller at the deadline but never cancels and never feeds the pool watchdog", async () => {
		const pool = readPool();
		const cancel = vi.fn();
		const { reader } = leaderOf(() =>
			Object.assign(new Promise<unknown[]>(() => {}), {
				cancel,
				state: { pid: 1 },
				active: true,
			}),
		);
		const store = storeWith({ readDb: pool.db, leader: () => reader });
		const read = store.listMakerControls("preview");
		const settled = expect(read).rejects.toMatchObject({
			code: "57014",
			connection: "leader",
		});
		await vi.advanceTimersByTimeAsync(2_500);
		await settled;
		expect(cancel).not.toHaveBeenCalled();
		expect(pool.sink).not.toHaveBeenCalled();
	});

	it("keys pending reads per connection: a fallback poll never joins a pending session read", async () => {
		const pool = readPool();
		let available = true;
		const { reader } = leaderOf(() => new Promise<unknown[]>(() => {}));
		const store = storeWith({
			readDb: pool.db,
			leader: () => (available ? reader : null),
		});
		void store.listMakerControls("preview").catch(() => {});
		available = false;
		expect(await store.listMakerControls("preview")).toHaveLength(1);
		expect(pool.client).toHaveBeenCalledTimes(1);
	});

	it("logs one connection line per minute with poll counts per connection", async () => {
		const pool = readPool();
		const { reader } = leaderOf();
		let available = true;
		const lines: Record<string, unknown>[] = [];
		const store = storeWith({
			readDb: pool.db,
			leader: () => (available ? reader : null),
			emit: (fields) => lines.push(fields),
		});
		for (let i = 0; i < 58; i++) {
			await store.listMakerControls("preview");
			vi.advanceTimersByTime(1_000);
		}
		available = false;
		await store.listMakerControls("preview");
		vi.advanceTimersByTime(1_000);
		await store.listMakerControls("preview");
		expect(lines).toHaveLength(0);
		vi.advanceTimersByTime(1_000);
		await store.listMakerControls("preview");
		expect(lines).toEqual([
			expect.objectContaining({
				event: "poly.maker_control.connection",
				connection: "read",
				leader_polls: 58,
				read_polls: 2,
				fallback_no_session: 2,
				leader_failed: 0,
			}),
		]);
	});
});

describe("leader lock session control read (bug.5293)", () => {
	beforeEach(() => {
		pg.options = undefined;
		pg.calls = [];
		pg.next = [];
	});

	it("bounds every statement at 2 s on the server", async () => {
		await createJobLeaderLockSession({ connectionString: "postgres://x" });
		expect(LEADER_SESSION_STATEMENT_TIMEOUT_MS).toBe(2_000);
		const connection = (pg.options ?? {}).connection as Record<string, unknown>;
		expect(connection.statement_timeout).toBe(2_000);
	});

	it("a 57014 on the control read leaves the session usable for the lock probe", async () => {
		const session = await createJobLeaderLockSession({
			connectionString: "postgres://x",
		});
		pg.next.push(() =>
			Promise.reject(Object.assign(new Error("timeout"), { code: "57014" })),
		);
		await expect(
			session.readMakerControls?.((sql) => sql`select 1`),
		).rejects.toMatchObject({ code: "57014" });
		await expect(session.tryAcquire()).resolves.toBe(true);
	});

	it("refuses with leader_session_broken after the connection closed, without a statement", async () => {
		const session = await createJobLeaderLockSession({
			connectionString: "postgres://x",
		});
		const onclose = (pg.options ?? {}).onclose as () => void;
		onclose();
		const before = pg.calls.length;
		expect(() => session.readMakerControls?.((sql) => sql`select 1`)).toThrow(
			expect.objectContaining({ code: "leader_session_broken" }),
		);
		expect(pg.calls.length).toBe(before);
	});
});
