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
	type PolyAccountAlgorithmNetPnlResponse,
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
	runMakerFleetStatus,
} from "@/features/capability-plane";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_2 = "22222222-2222-4222-8222-222222222222";
const READ_AT = "2026-12-21T12:34:56.000Z";
const dialect = new PgDialect();

type Rows = Record<string, unknown[] | Error>;

/** A fake transaction that answers by a fragment of the SQL text; `transaction` is a savepoint. */
function fakeTx(rows: Rows) {
	const execute = vi.fn(
		async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
			const text = dialect.sqlToQuery(query).sql;
			for (const [fragment, answer] of Object.entries(rows)) {
				if (!text.includes(fragment)) continue;
				if (answer instanceof Error) throw answer;
				return answer;
			}
			return [];
		},
	);
	const tx = {
		execute,
		transaction: async (fn: (sp: unknown) => Promise<unknown>) => fn(tx),
	};
	return { tx: tx as unknown as AgentGrantTransaction, execute };
}

const inventoryRow = (over: Record<string, unknown> = {}) => ({
	assignmentId: "market-maker:test",
	algorithmId: MARKET_MAKER_ALGORITHM_ID,
	desiredEnabled: true,
	revision: 7,
	observation: {
		observedRevision: 7,
		buildSha: "abc",
		status: "ENABLED",
		observedAt: READ_AT,
		slate: { counts: { candidates: 5, eligible: 5, prepared: 5, active: 4 } },
	},
	...over,
});
const copyRow = {
	assignmentId: "copy-trade:0xabc",
	algorithmId: "poly.copy-trade.mirror",
	desiredEnabled: true,
	revision: 1,
	observation: null,
};

const netPnl = (placed: number, hash: string | null) =>
	({
		orders: { placed, taker: 0, unproven: 0 },
		activity: { filled_orders: 0 },
		settled: {
			fills: 0,
			buy_cost_usdc: 0,
			markets: 0,
			net_pnl_usdc: null,
			lookback_complete: true,
		},
		open: { markets: 0, cost_usdc: 0 },
		lineage: { config_hash: hash },
	}) as unknown as PolyAccountAlgorithmNetPnlResponse;

function handlerWith(opts: {
	inventory?: unknown[];
	inventoryError?: Error;
	netPnl?: () => Promise<PolyAccountAlgorithmNetPnlResponse>;
}) {
	return makerStatusAccountReadHandler({
		environment: "test",
		inventory: async () => {
			if (opts.inventoryError) throw opts.inventoryError;
			return { algorithms: opts.inventory ?? [inventoryRow()] } as never;
		},
		readNetPnl: opts.netPnl ?? (async () => netPnl(0, null)),
	});
}

const healthyRows: Rows = {
	"select now()": [{ t: READ_AT }],
	"from billing_accounts": [{ one: 1 }],
	"from poly_algorithm_controls": [{ updated_at: "2026-12-21T10:00:00.000Z" }],
	"from poly_wallet_connections": [{ kind: "paper" }],
	"from poly_copy_trade_decisions": [
		{ outcome: "placed", reason: null, n: 2 },
		{ outcome: "skipped", reason: "a", n: 9 },
		{ outcome: "skipped", reason: "b", n: 3 },
	],
};

const query = { billing_account_id: ACCOUNT, window_minutes: 60 };

describe("poly.account.maker-status.v1 handler", () => {
	it("is false for quoting_now with a healthy slate and zero orders, and ignores copy rows", async () => {
		const { tx } = fakeTx(healthyRows);
		const out = await handlerWith({ inventory: [copyRow, inventoryRow()] })(
			tx,
			query,
			ACCOUNT,
		);
		expect(out).not.toBeNull();
		const status = PolyMakerStatusSchema.parse(out);
		expect(status.quoting_now?.value).toBe(false);
		expect(status.orders?.placed).toBe(0);
		expect(status.algorithm?.id).toBe(MARKET_MAKER_ALGORITHM_ID);
		expect(status.algorithm?.control_state).toBe("enabled");
		expect(status.algorithm?.config_hash).toBeNull();
		expect(status.algorithm?.config_hash_basis).toBe("no_order_in_window");
		expect(status.slate?.value).toMatchObject({ counts: { active: 4 } });
		expect(status.mode?.value).toBe("paper");
		expect(status.account?.access).toBe("owner");
		expect(status.errors).toEqual([]);
		expect(status.window).toEqual({
			from: "2026-12-21T11:34:00.000Z",
			to: "2026-12-21T12:34:00.000Z",
		});
		expect(status.decisions).toMatchObject({
			place_decided: 2,
			skip_decided: 12,
			top_skip_reasons: [
				{ reason: "a", n: 9 },
				{ reason: "b", n: 3 },
			],
		});
	});

	it("is true for quoting_now only when orders were placed, and reads the lineage hash", async () => {
		const { tx } = fakeTx(healthyRows);
		const status = (await handlerWith({
			netPnl: async () => netPnl(3, "cfg1"),
		})(tx, query, ACCOUNT)) as PolyMakerStatus;
		expect(status.quoting_now?.value).toBe(true);
		expect(status.algorithm?.config_hash).toBe("cfg1");
		expect(status.algorithm?.config_hash_basis).toBe("lineage");
	});

	it("makes a failed source a named error and a null block while the others stay", async () => {
		const { tx } = fakeTx(healthyRows);
		const status = (await handlerWith({
			netPnl: async () => {
				throw new Error("canceling statement due to statement timeout");
			},
		})(tx, query, ACCOUNT)) as PolyMakerStatus;
		expect(PolyMakerStatusSchema.safeParse(status).success).toBe(true);
		for (const block of [
			"orders",
			"fills",
			"open",
			"settled",
			"quoting_now",
		] as const) {
			expect(status[block]).toBeNull();
		}
		expect(status.errors).toContainEqual({
			source: "net_pnl",
			code: "source_failed",
		});
		expect(status.algorithm).not.toBeNull();
		expect(status.mode).not.toBeNull();
		expect(status.decisions).not.toBeNull();
	});

	it("keeps the other blocks when the decisions query fails", async () => {
		const { tx } = fakeTx({
			...healthyRows,
			"from poly_copy_trade_decisions": new Error("boom"),
		});
		const status = (await handlerWith({})(
			tx,
			query,
			ACCOUNT,
		)) as PolyMakerStatus;
		expect(status.decisions).toBeNull();
		expect(status.errors).toEqual([
			{ source: "decisions", code: "source_failed" },
		]);
		expect(status.orders).not.toBeNull();
	});

	it("names an unreadable mode and skips net P&L instead of guessing", async () => {
		const readNetPnl = vi.fn();
		const { tx } = fakeTx({
			...healthyRows,
			"from poly_wallet_connections": [],
		});
		const status = (await makerStatusAccountReadHandler({
			environment: "test",
			inventory: async () => ({ algorithms: [inventoryRow()] }) as never,
			readNetPnl,
		})(tx, query, ACCOUNT)) as PolyMakerStatus;
		expect(readNetPnl).not.toHaveBeenCalled();
		expect(status.mode).toBeNull();
		expect(status.errors).toContainEqual({
			source: "mode",
			code: "mode_unavailable",
		});
		expect(status.quoting_now).toBeNull();
	});

	it("lets live win when both connections are active", async () => {
		const { tx } = fakeTx({
			...healthyRows,
			"from poly_wallet_connections": [
				{ kind: "paper" },
				{ kind: "privy_live" },
			],
		});
		const status = (await handlerWith({})(
			tx,
			query,
			ACCOUNT,
		)) as PolyMakerStatus;
		expect(status.mode?.value).toBe("live");
	});

	it("reports an account with no maker row as absent, with an error, reading nothing else", async () => {
		const { tx, execute } = fakeTx(healthyRows);
		const status = (await handlerWith({ inventory: [copyRow] })(
			tx,
			query,
			ACCOUNT,
		)) as PolyMakerStatus;
		expect(PolyMakerStatusSchema.safeParse(status).success).toBe(true);
		expect(status.algorithm?.control_state).toBe("absent");
		expect(status.errors).toContainEqual({
			source: "algorithm",
			code: "no_maker_control",
		});
		const texts = execute.mock.calls.map((c) => dialect.sqlToQuery(c[0]).sql);
		expect(texts.some((t) => t.includes("poly_copy_trade_decisions"))).toBe(
			false,
		);
	});

	it("sets its own statement_timeout in every savepoint before the source query", async () => {
		const { tx, execute } = fakeTx(healthyRows);
		await handlerWith({})(tx, query, ACCOUNT);
		const texts = execute.mock.calls.map((c) => dialect.sqlToQuery(c[0]).sql);
		const timeouts = texts.filter((t) => t.includes("statement_timeout"));
		expect(timeouts.length).toBe(5);
		for (const [i, text] of texts.entries()) {
			if (text.includes("from billing_accounts")) {
				expect(texts[i - 1]).toContain("statement_timeout");
			}
		}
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
		fills: null,
		open: null,
		settled: null,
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
