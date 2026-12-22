// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/capability-plane/maker-fleet-status`
 * Purpose: Falsifiers for `poly.account.maker-status.v1` and `poly.fleet-status.v1`
 *   (task.1791071233) over a fake transaction: a failed source is a named error with a null
 *   block while the other blocks stay; copy rows are ignored; `quoting_now` is orders only;
 *   a control disabled over 24 h is skipped; the deadline is checked between accounts; the
 *   graph tool's model-facing spec lists `window_minutes`.
 * Side-effects: none
 * Links: work/items/task.1791071233
 */

import { type ToolContract, toToolSpec } from "@cogni/ai-tools";
import { polyFleetStatusToolContract } from "@cogni/poly-graphs";
import {
	MARKET_MAKER_ALGORITHM_ID,
	PolyFleetStatusSchema,
	type PolyMakerStatus,
	PolyMakerStatusSchema,
} from "@cogni/poly-node-contracts";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import { runPolyFleetStatusTool } from "@/features/agent-tools";
import {
	type AccountReadOutcome,
	type MakerFleetStatusDeps,
	makerStatusAccountReadHandler,
	makerStatusExtra,
	runMakerFleetStatus,
} from "@/features/capability-plane";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_2 = "22222222-2222-4222-8222-222222222222";
const READ_AT = "2026-12-21T12:34:56.000Z";
const dialect = new PgDialect();

/** A fake transaction: SET LOCAL answers [], the one read statement answers `row` or throws. */
function fakeTx(row: unknown | Error) {
	const execute = vi.fn(
		async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
			const text = dialect.sqlToQuery(query).sql;
			if (text.includes("statement_timeout")) return [];
			if (row instanceof Error) throw row;
			return [row];
		},
	);
	const tx = { execute };
	return { tx: tx as unknown as AgentGrantTransaction, execute };
}

const NOW_MS = Date.parse(READ_AT);
const controlRow = (over: Record<string, unknown> = {}) => ({
	environment: "test",
	algorithm_id: MARKET_MAKER_ALGORITHM_ID,
	desired_enabled: 1,
	revision: 7,
	config: {},
	risk_start: "2026-12-01T00:00:00.000Z",
	updated_at: "2026-12-21T10:00:00.000Z",
	observed_revision: 7,
	leader_epoch: 1,
	build_sha: "abc",
	planner_digest: null,
	stop_status: "ENABLED",
	observed_at: new Date(NOW_MS).toISOString(),
	slate: {
		changedAt: READ_AT,
		counts: { candidates: 5, eligible: 5, prepared: 5, active: 4 },
		items: [],
	},
	...over,
});

/** The statement's one row, healthy paper account with no orders. */
const statusRow = (over: Record<string, unknown> = {}) => ({
	read_at: READ_AT,
	win_from: "2026-12-21T11:34:00.000Z",
	win_to: "2026-12-21T12:34:00.000Z",
	is_owner: true,
	control: controlRow(),
	mode: "paper",
	placed: 0,
	taker: 0,
	unproven: 0,
	hashed: 0,
	distinct_hashes: 0,
	config_hash: null,
	decisions: [
		{ outcome: "placed", reason: null, n: 2 },
		{ outcome: "skipped", reason: "a", n: 9 },
		{ outcome: "skipped", reason: "b", n: 3 },
	],
	decisions_scanned: 14,
	decisions_oldest: "2026-12-21T11:40:00.000Z",
	server_ms: 12,
	...over,
});

/** The read statement's text with whitespace collapsed. */
const readSql = (execute: { mock: { calls: unknown[][] } }) =>
	dialect
		.sqlToQuery(execute.mock.calls[1]?.[0] as never)
		.sql.replace(/\s+/g, " ");

const handler = makerStatusAccountReadHandler({ environment: "test" });
const query = { billing_account_id: ACCOUNT, window_minutes: 60 };
const run = async (row: unknown | Error) =>
	(await handler(fakeTx(row).tx, { ...query }, ACCOUNT)) as PolyMakerStatus;

describe("poly.account.maker-status.v1 handler", () => {
	it("is false for quoting_now with a healthy slate and zero orders, and carries no net numbers", async () => {
		const status = PolyMakerStatusSchema.parse(await run(statusRow()));
		expect(status.quoting_now?.value).toBe(false);
		expect(status.orders).toMatchObject({ placed: 0, taker: 0, unproven: 0 });
		expect(status.algorithm?.control_state).toBe("enabled");
		expect(status.algorithm?.control_updated_at).toBe(
			"2026-12-21T10:00:00.000Z",
		);
		expect(status.algorithm?.config_hash).toBeNull();
		expect(status.algorithm?.config_hash_basis).toBe("no_order_in_window");
		expect(status.slate?.value).toMatchObject({ counts: { active: 4 } });
		expect(status.mode?.value).toBe("paper");
		expect(status.account?.access).toBe("owner");
		expect(status.errors).toEqual([]);
		expect(status.net_pnl_read).toEqual({
			path: "/api/v1/poly/account/algorithm-net-pnl",
			billing_account_id: ACCOUNT,
			mode: "paper",
			window_start: "2026-12-21T11:34:00.000Z",
			window_end: "2026-12-21T12:34:00.000Z",
		});
		for (const gone of ["settled", "fills", "open"])
			expect(gone in status).toBe(false);
		expect(status.window).toEqual({
			from: "2026-12-21T11:34:00.000Z",
			to: "2026-12-21T12:34:00.000Z",
		});
		expect(status.decisions).toMatchObject({
			place_decided: 2,
			skip_decided: 12,
			complete: true,
			scanned_since: null,
			top_skip_reasons: [
				{ reason: "a", n: 9 },
				{ reason: "b", n: 3 },
			],
		});
	});

	it("runs exactly two statements on the happy path: SET LOCAL, then the one read", async () => {
		const { tx, execute } = fakeTx(statusRow());
		await handler(tx, { ...query }, ACCOUNT);
		expect(execute).toHaveBeenCalledTimes(2);
		const texts = execute.mock.calls.map((c) => dialect.sqlToQuery(c[0]).sql);
		expect(texts[0]).toMatch(/SET LOCAL statement_timeout = 1000$/);
		expect(texts[1]).toContain("with t as");
	});

	it("is true for quoting_now only when orders were placed, and reads one shared hash", async () => {
		const status = await run(
			statusRow({
				placed: 3,
				taker: 1,
				hashed: 3,
				distinct_hashes: 1,
				config_hash: "cfg1",
			}),
		);
		expect(status.quoting_now?.value).toBe(true);
		expect(status.orders).toMatchObject({ placed: 3, taker: 1 });
		expect(status.algorithm?.config_hash).toBe("cfg1");
		expect(status.algorithm?.config_hash_basis).toBe("orders_in_window");
	});

	it("counts a NULL post_only as unproven in the SQL, with the net read's predicates", async () => {
		const { tx, execute } = fakeTx(
			statusRow({
				placed: 2,
				unproven: 1,
				hashed: 2,
				distinct_hashes: 1,
				config_hash: "c",
			}),
		);
		const status = (await handler(
			tx,
			{ ...query },
			ACCOUNT,
		)) as PolyMakerStatus;
		expect(status.orders?.unproven).toBe(1);
		const text = readSql(execute);
		expect(text).toContain(
			"post_only' is null or f.attributes->>'post_only' not in ('true', 'false')",
		);
		expect(text).toContain("post_only' = 'false'");
		expect(text).toContain("f.order_id is not null");
		expect(text).toContain("f.algorithm_id =");
		expect(text).toContain("f.mode = conn.mode");
		expect(text).toContain("exists (select 1 from ctl)");
	});

	it("gives unstamped_rows when any order row has no hash, never skipping the NULL", async () => {
		const status = await run(
			statusRow({
				placed: 3,
				hashed: 2,
				distinct_hashes: 1,
				config_hash: "cfg1",
			}),
		);
		expect(status.algorithm?.config_hash).toBeNull();
		expect(status.algorithm?.config_hash_basis).toBe("unstamped_rows");
	});

	it("gives several_configs when two hashes appear", async () => {
		const status = await run(
			statusRow({ placed: 4, hashed: 4, distinct_hashes: 2, config_hash: "a" }),
		);
		expect(status.algorithm?.config_hash).toBeNull();
		expect(status.algorithm?.config_hash_basis).toBe("several_configs");
	});

	it("sets complete false and scanned_since when the decisions cap is hit, counting the first 20,000", async () => {
		const status = await run(
			statusRow({
				decisions: [
					{ outcome: "skipped", reason: "a", n: 19_990 },
					{ outcome: "placed", reason: null, n: 10 },
					{ outcome: "skipped", reason: "z", n: 0 },
				],
				decisions_scanned: 20_001,
				decisions_oldest: "2026-12-21T12:00:00.000Z",
			}),
		);
		expect(status.decisions).toMatchObject({
			complete: false,
			scanned_since: "2026-12-21T12:00:00.000Z",
			place_decided: 10,
			skip_decided: 19_990,
		});
		expect(status.decisions?.top_skip_reasons).toEqual([
			{ reason: "a", n: 19_990 },
		]);
	});

	it("a null mode gives null orders, quoting_now, hash and basis, never a fabricated zero", async () => {
		// The statement reads no orders without a mode; even a zero-filled aggregate must not surface.
		const status = await run(statusRow({ mode: null, placed: 0 }));
		expect(PolyMakerStatusSchema.safeParse(status).success).toBe(true);
		expect(status.mode).toBeNull();
		expect(status.net_pnl_read).toBeNull();
		expect(status.orders).toBeNull();
		expect(status.quoting_now).toBeNull();
		expect(status.algorithm?.config_hash).toBeNull();
		expect(status.algorithm?.config_hash_basis).toBeNull();
		expect(status.errors).toEqual([
			{ source: "mode", code: "mode_unavailable" },
			{ source: "orders", code: "no_mode" },
		]);
		expect(status.decisions).not.toBeNull();
	});

	it("derives live-wins-over-paper from active connections in SQL", async () => {
		const { tx, execute } = fakeTx(statusRow());
		await handler(tx, { ...query }, ACCOUNT);
		const text = readSql(execute);
		expect(text).toContain("when bool_or(kind <> 'paper') then 'live'");
		expect(text).toContain("when count(*) > 0 then 'paper'");
		expect(text).toContain("revoked_at is null");
	});

	it("reports an account with no maker row as absent, with the error and no other blocks", async () => {
		const status = await run(statusRow({ control: null, placed: 0 }));
		expect(PolyMakerStatusSchema.safeParse(status).success).toBe(true);
		expect(status.algorithm?.control_state).toBe("absent");
		expect(status.errors).toEqual([
			{ source: "algorithm", code: "no_maker_control" },
		]);
		for (const block of [
			"mode",
			"orders",
			"quoting_now",
			"decisions",
			"slate",
		] as const)
			expect(status[block]).toBeNull();
	});

	it("throws when the statement fails, and the extra still carries readMs and statementMs", async () => {
		const input = { ...query };
		const { tx } = fakeTx(
			new Error("canceling statement due to statement timeout"),
		);
		await expect(handler(tx, input, ACCOUNT)).rejects.toThrow(
			/statement timeout/,
		);
		const extra = makerStatusExtra({ status: "failed", input, data: null });
		expect(Number.isInteger(extra.readMs)).toBe(true);
		expect(Number.isInteger(extra.statementMs)).toBe(true);
		expect("serverMs" in extra).toBe(false);
	});

	it("puts readMs, statementMs and serverMs in the extra on ok, never in the body, and none on a cache hit", async () => {
		const input = { ...query };
		const data = (await handler(
			fakeTx(statusRow()).tx,
			input,
			ACCOUNT,
		)) as PolyMakerStatus;
		expect(JSON.stringify(data)).not.toMatch(
			/readMs|statementMs|serverMs|sourceMs/,
		);
		const extra = makerStatusExtra({ status: "ok", input, data });
		expect(Number.isInteger(extra.readMs)).toBe(true);
		expect(Number.isInteger(extra.statementMs)).toBe(true);
		expect(extra.serverMs).toBe(12);
		expect("sourceMs" in extra).toBe(false);
		const hit = makerStatusExtra({ status: "ok", input: { ...query }, data });
		expect("readMs" in hit).toBe(false);
	});
});

function status(
	accountId: string,
	state: "enabled" | "disabled" | "absent" | "unknown",
	updatedAt: string | null,
): PolyMakerStatus {
	return {
		schema: "poly.maker-status.v1",
		window: { from: READ_AT, to: READ_AT },
		read_at: READ_AT,
		account: { billing_account_id: accountId, access: "owner", as_of: READ_AT },
		mode: null,
		algorithm: {
			id: MARKET_MAKER_ALGORITHM_ID,
			config_hash: null,
			config_hash_basis: null,
			control_state: state,
			control_revision: 1,
			control_updated_at: updatedAt,
			observed_revision: null,
			build_sha: null,
			stop_status: null,
			observed_at: null,
			as_of: READ_AT,
		},
		quoting_now: null,
		orders: null,
		net_pnl_read: null,
		slate: null,
		decisions: null,
		errors: [{ source: "mode", code: "mode_unavailable" }],
	};
}

function fleet(
	outcomes: Record<string, AccountReadOutcome<PolyMakerStatus>>,
	over: Partial<MakerFleetStatusDeps> = {},
) {
	const execute = vi.fn(
		async (args: { rawInput: { billing_account_id: string } }) => {
			const outcome = outcomes[args.rawInput.billing_account_id];
			if (!outcome) throw new Error("unexpected account");
			return outcome;
		},
	);
	const deps = {
		db: {} as never,
		ctx: {} as never,
		principalId: "principal",
		environment: "test",
		servedBuild: "sha1",
		status: {} as never,
		listAccounts: async () => ({
			accountIds: Object.keys(outcomes),
			dbNow: new Date(READ_AT),
		}),
		execute: execute as never,
		...over,
	} satisfies MakerFleetStatusDeps;
	return { deps, execute };
}

const ok = (data: PolyMakerStatus): AccountReadOutcome<PolyMakerStatus> => ({
	status: "ok",
	data,
	access: { accessKind: "owner", grantId: null },
});

describe("poly.fleet-status.v1", () => {
	it("lists enabled and recently disabled accounts, and skips the rest with a reason", async () => {
		const accounts = [
			"00000000-0000-4000-8000-000000000001",
			"00000000-0000-4000-8000-000000000002",
			"00000000-0000-4000-8000-000000000003",
			"00000000-0000-4000-8000-000000000004",
			"00000000-0000-4000-8000-000000000005",
			"00000000-0000-4000-8000-000000000006",
		];
		const { deps } = fleet({
			[accounts[0] as string]: ok(
				status(accounts[0] as string, "enabled", "2026-12-01T00:00:00.000Z"),
			),
			[accounts[1] as string]: ok(
				status(accounts[1] as string, "disabled", "2026-12-21T01:00:00.000Z"),
			),
			[accounts[2] as string]: ok(
				status(accounts[2] as string, "disabled", "2026-12-20T10:00:00.000Z"),
			),
			[accounts[3] as string]: ok(
				status(accounts[3] as string, "absent", null),
			),
			[accounts[4] as string]: { status: "denied" },
			[accounts[5] as string]: { status: "failed" },
		});
		const out = await runMakerFleetStatus(deps, { window_minutes: 60 });
		expect(PolyFleetStatusSchema.safeParse(out).success).toBe(true);
		expect(out.accounts.map((a) => a.account?.billing_account_id)).toEqual([
			accounts[0],
			accounts[1],
		]);
		expect(out.skipped).toEqual([
			{ billing_account_id: accounts[2], reason: "disabled_over_24h" },
			{ billing_account_id: accounts[3], reason: "no_maker_control" },
			{ billing_account_id: accounts[4], reason: "denied" },
			{ billing_account_id: accounts[5], reason: "failed" },
		]);
		expect(out).toMatchObject({
			schema: "poly.fleet-status.v1",
			environment: "test",
			served_build: "sha1",
			read_at: READ_AT,
			window: {
				from: "2026-12-21T11:34:00.000Z",
				to: "2026-12-21T12:34:00.000Z",
			},
		});
	});

	it("checks the deadline between accounts and skips the rest as deadline", async () => {
		let clock = 0;
		const { deps, execute } = fleet({
			[ACCOUNT]: ok(status(ACCOUNT, "enabled", null)),
			[ACCOUNT_2]: ok(status(ACCOUNT_2, "enabled", null)),
		});
		deps.execute = (async (args: never) => {
			const out = await (execute as never as (a: never) => Promise<unknown>)(
				args,
			);
			clock += 16_000; // the first account used the whole budget
			return out;
		}) as never;
		deps.now = () => clock;
		const out = await runMakerFleetStatus(deps, { window_minutes: 60 });
		expect(out.accounts).toHaveLength(1);
		expect(out.skipped).toEqual([
			{ billing_account_id: ACCOUNT_2, reason: "deadline" },
		]);
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it("caps accounts at 20 and names the rest", async () => {
		const ids = Array.from(
			{ length: 22 },
			(_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
		);
		const { deps } = fleet(
			Object.fromEntries(
				ids.map((id) => [id, ok(status(id, "enabled", null))]),
			),
		);
		const out = await runMakerFleetStatus(deps, { window_minutes: 5 });
		expect(out.accounts).toHaveLength(20);
		expect(out.skipped.map((s) => s.reason)).toEqual([
			"over_account_cap",
			"over_account_cap",
		]);
	});

	it("a tool read returns the fleet value unchanged, and a failed read carries no numbers", async () => {
		const { deps } = fleet({ [ACCOUNT]: ok(status(ACCOUNT, "enabled", null)) });
		const direct = await runMakerFleetStatus(deps, { window_minutes: 30 });
		const viaTool = await runPolyFleetStatusTool(
			{ run: (q) => runMakerFleetStatus(deps, q) },
			{ window_minutes: 30 },
		);
		expect(JSON.stringify(viaTool)).toBe(JSON.stringify(direct));
		expect(polyFleetStatusToolContract.outputSchema.parse(viaTool)).toEqual(
			viaTool,
		);

		const failed = await runPolyFleetStatusTool(
			{ run: async () => Promise.reject(new Error("pool")) },
			{},
		);
		expect(failed).toMatchObject({ status: "unavailable" });
		expect(failed.accounts).toBeUndefined();
	});
});

describe("core__poly_fleet_status tool contract", () => {
	it("compiles window_minutes into the model-facing spec, optional", () => {
		const { spec } = toToolSpec(
			polyFleetStatusToolContract as unknown as ToolContract<
				string,
				unknown,
				unknown,
				unknown
			>,
		);
		const schema = spec.inputSchema as {
			properties: Record<string, unknown>;
			required?: string[];
		};
		// Positive control: a schema compiled empty (a zod-major mismatch) would have no property.
		expect(Object.keys(schema.properties)).toEqual(["window_minutes"]);
		expect(schema.required ?? []).toEqual([]);
		expect(spec.name).toBe("core__poly_fleet_status");
		expect(polyFleetStatusToolContract.effect).toBe("read_only");
		expect(
			polyFleetStatusToolContract.inputSchema.safeParse({ window_minutes: 361 })
				.success,
		).toBe(false);
	});
});
