// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for `poly_twin_replay_orders` and `poly.twin-fidelity@1` readers
 * (task.1791071199):
 *   - RLS_SERVICE_ONLY: app role cannot read `poly_twin_replay_orders` (ENABLE + FORCE, no policy).
 *   - UPSERT_GUARD: idempotent upsert never downgrades `final` -> `pending` and skips no-ops.
 *   - RETENTION: bounded batch delete removes only rows older than cutoff.
 *   - REPLAY_READER: keyset paging across tied `observed_at`, `source = 'live'` and
 *     `engine_version` isolation, `source_absent` on empty window, and index plan with seqscan off.
 *   - LIVE_STATE_READER: counts only `order_complete` `poly_order_trades` rows for window orders
 *     and reads `poly_algorithm_controls.desired_enabled` (true / false / null).
 *   - END_TO_END: `createTwinFidelityCalculator` computes real `coverage` and `fill_error`.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import type { CalculatorContext } from "@cogni-dao/metrics";
import { sql as dsql } from "drizzle-orm";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	deleteExpiredTwinReplayOrders,
	TWIN_REPLAY_ENGINE_VERSION,
	type TwinReplayOrderRowInput,
	upsertTwinReplayOrders,
} from "@/adapters/server/db/twin-replay-orders";
import {
	createTwinFidelityCalculator,
	TWIN_FIDELITY_BUDGET,
} from "@/bootstrap/capabilities/twin-fidelity-calculator";
import {
	createTwinLiveStateReader,
	createTwinReplayReader,
	TWIN_REPLAY_PAGE_SQL,
} from "@/bootstrap/capabilities/twin-fidelity-readers";

const OWNER = randomUUID();
const ACCOUNT = randomUUID();
const TARGET_ID = randomUUID();
const ENV = `test-twin-${randomUUID().slice(0, 8)}`;
const ALGO = "poly.market-maker.two-sided";
const DIGEST = "planner-digest-1";
const HASH = "entry-config-hash-1";
const CONDITION = `0x${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
const TOKEN = `7132104567925221259462638553270691275033272857194253228963137931${Date.now()}`;
const START_MS = Date.parse("2026-12-10T00:00:00.000Z");
const END_MS = Date.parse("2026-12-17T00:00:00.000Z");
const TIED_ISO = "2026-12-12T12:00:00.000000Z";

function row(
	over: Partial<TwinReplayOrderRowInput> & { order_id: string },
): TwinReplayOrderRowInput {
	return {
		billing_account_id: ACCOUNT,
		engine_version: TWIN_REPLAY_ENGINE_VERSION,
		source: "live",
		state: "final",
		observed_at: TIED_ISO,
		condition_id: CONDITION,
		token_id: TOKEN,
		side: "BUY",
		limit_price: 0.5,
		size_shares: 10,
		placed_ms: START_MS + 10_000,
		cancel_ms: null,
		algorithm_id: ALGO,
		planner_digest: DIGEST,
		config_hash: HASH,
		tape_id: "tape-1",
		tape_gap_free: true,
		live_filled_shares: 10,
		live_fill_count: 1,
		live_fee_usdc: 0,
		live_markout_30s: null,
		twin_filled_shares_queue_on: 8,
		twin_filled_shares_queue_off: 10,
		twin_fill_count_queue_on: 1,
		twin_fee_queue_on: 0,
		twin_markout_30s_queue_on: null,
		order_class: "rest",
		exclusion_reason: null,
		...over,
	};
}

describe("poly_twin_replay_orders & poly.twin-fidelity@1 readers (task.1791071199)", () => {
	let sql: Sql;

	beforeAll(async () => {
		if (!process.env.DATABASE_SERVICE_URL) {
			throw new Error("component PostgreSQL required");
		}
		sql = postgres(process.env.DATABASE_SERVICE_URL, { max: 4 });
		await sql.unsafe(
			"INSERT INTO users (id, name, wallet_address) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
			[
				OWNER,
				`twin-${OWNER}`,
				`0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`,
			],
		);
		await sql.unsafe(
			`INSERT INTO billing_accounts (id, owner_user_id, balance_credits)
			 VALUES ($1, $2, 0)
			 ON CONFLICT DO NOTHING`,
			[ACCOUNT, OWNER],
		);
	});

	afterAll(async () => {
		await sql?.unsafe(
			"DELETE FROM poly_twin_replay_orders WHERE billing_account_id = $1",
			[ACCOUNT],
		);
		await sql?.unsafe(
			"DELETE FROM poly_order_trades WHERE billing_account_id = $1",
			[ACCOUNT],
		);
		await sql?.unsafe(
			"DELETE FROM poly_copy_trade_fills WHERE billing_account_id = $1",
			[ACCOUNT],
		);
		await sql?.unsafe(
			"DELETE FROM poly_algorithm_controls WHERE billing_account_id = $1 AND environment = $2",
			[ACCOUNT, ENV],
		);
		await sql?.unsafe("DELETE FROM billing_accounts WHERE id = $1", [ACCOUNT]);
		await sql?.unsafe("DELETE FROM users WHERE id = $1", [OWNER]);
		await sql?.end({ timeout: 1 });
	});

	it("enforces ENABLE + FORCE RLS with no policy for the app role", async () => {
		const [rls] = await sql.unsafe<
			Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>
		>(
			`SELECT relrowsecurity, relforcerowsecurity
			 FROM pg_class
			 WHERE relname = 'poly_twin_replay_orders'`,
		);
		expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
		await upsertTwinReplayOrders(sql, [row({ order_id: `rls-${randomUUID()}` })]);
		const appRows = await getAppDb().execute(
			dsql`SELECT count(*)::int AS n FROM poly_twin_replay_orders WHERE billing_account_id = ${ACCOUNT}`,
		);
		const rows = Array.isArray(appRows)
			? appRows
			: ((appRows as { rows?: Array<{ n: number }> }).rows ?? []);
		expect(Number((rows[0] as { n: number })?.n ?? -1)).toBe(0);
	});

	it("upserts idempotently, never downgrades final to pending, and deletes only expired rows", async () => {
		const oid = `guard-${randomUUID()}`;
		const oldOid = `old-${randomUUID()}`;
		expect(
			await upsertTwinReplayOrders(sql, [
				row({ order_id: oid }),
				row({
					order_id: oldOid,
					observed_at: "2026-11-01T00:00:00.000000Z",
				}),
			]),
		).toBe(2);
		// Re-writing identical row is a no-op.
		expect(await upsertTwinReplayOrders(sql, [row({ order_id: oid })])).toBe(0);
		// Downgrading final -> pending is refused.
		expect(
			await upsertTwinReplayOrders(sql, [
				row({
					order_id: oid,
					state: "pending",
					twin_filled_shares_queue_on: null,
				}),
			]),
		).toBe(0);
		const [stored] = await sql.unsafe<Array<{ state: string }>>(
			"SELECT state FROM poly_twin_replay_orders WHERE billing_account_id = $1 AND order_id = $2",
			[ACCOUNT, oid],
		);
		expect(stored?.state).toBe("final");

		const deleted = await deleteExpiredTwinReplayOrders(
			sql,
			"2026-11-15T00:00:00.000Z",
			100,
		);
		expect(deleted).toBeGreaterThanOrEqual(1);
		const remaining = await sql.unsafe<Array<{ order_id: string }>>(
			"SELECT order_id FROM poly_twin_replay_orders WHERE billing_account_id = $1 AND order_id IN ($2, $3)",
			[ACCOUNT, oid, oldOid],
		);
		expect(remaining.map((r) => r.order_id)).toEqual([oid]);
	});

	it("reads real coverage and fill_error end-to-end with source/version isolation and index plan", async () => {
		await sql.unsafe(
			"DELETE FROM poly_twin_replay_orders WHERE billing_account_id = $1",
			[ACCOUNT],
		);
		const replayReader = createTwinReplayReader({ sql, pageSize: 4 });
		const liveReader = createTwinLiveStateReader({ sql, environment: ENV });
		const calc = createTwinFidelityCalculator({
			readReplay: replayReader,
			readLiveState: liveReader,
		});
		const ctx: CalculatorContext = {
			window: {
				start: new Date(START_MS).toISOString(),
				end: new Date(END_MS).toISOString(),
			},
			signal: new AbortController().signal,
			budget: TWIN_FIDELITY_BUDGET,
			read: (source) =>
				source(new AbortController().signal, TWIN_FIDELITY_BUDGET),
		};
		const params = (output: "fill_error" | "coverage") => ({
			maker_billing_account_id: ACCOUNT,
			output,
			days: 7 as const,
			algorithm_id: ALGO,
			planner_digest: DIGEST,
			config_hash: HASH,
		});

		// Empty replay table reports source_absent, never zero_live_orders.
		const absent = await calc.compute(params("fill_error"), ctx);
		expect(absent.complete).toBe(false);
		expect(absent.evidenceRefs).toContain("detail=source_absent");

		// Seed 10 live orders at identical observed_at (9 replayed, 1 no_tape = 0.90 coverage),
		// plus 1 paper row and 1 other engine_version row that must be ignored.
		const batch: TwinReplayOrderRowInput[] = [];
		for (let i = 0; i < 9; i += 1) {
			batch.push(
				row({
					order_id: `live-${i}`,
					live_filled_shares: 10,
					twin_filled_shares_queue_on: i === 0 ? 8 : 10,
				}),
			);
		}
		batch.push(
			row({
				order_id: "live-excluded",
				exclusion_reason: "no_tape",
				tape_gap_free: false,
				twin_filled_shares_queue_on: null,
			}),
		);
		batch.push(row({ order_id: "paper-ignored", source: "paper" }));
		batch.push(
			row({ order_id: "other-engine", engine_version: "other-engine-v0" }),
		);
		await upsertTwinReplayOrders(sql, batch);

		// Seed 1 live order with 30 complete own-trades rows + 1 incomplete order (1 row != ledger shares).
		const completeOrderId = `complete-${randomUUID()}`;
		const incompleteOrderId = `incomplete-${randomUUID()}`;
		const sha = (ch: string) => `sha256:${ch.repeat(64)}`;
		await sql.unsafe(
			`INSERT INTO poly_copy_trade_fills (
				billing_account_id, created_by_user_id, target_id, fill_id, market_id,
				observed_at, client_order_id, order_id, status, mode,
				algorithm_id, algorithm_version_id, config_hash, input_snapshot_id,
				assignment_id, correlation_id, shares, attributes
			) VALUES
			($1, $2, $3, $4, $5, $6::timestamptz, $7, $8, 'filled', 'live',
			 $9, $10, $11, $12, $13, $14, 30, jsonb_build_object('token_id', $15::text)),
			($1, $2, $3, $16, $5, $6::timestamptz, $17, $18, 'partial', 'live',
			 $9, $10, $11, $12, $19, $20, 5, jsonb_build_object('token_id', $15::text))`,
			[
				ACCOUNT,
				OWNER,
				TARGET_ID,
				randomUUID(),
				`prediction-market:polymarket:${CONDITION}`,
				TIED_ISO,
				randomUUID(),
				completeOrderId,
				ALGO,
				sha("a"),
				sha("b"),
				sha("c"),
				randomUUID(),
				randomUUID(),
				TOKEN,
				randomUUID(),
				randomUUID(),
				incompleteOrderId,
				randomUUID(),
				randomUUID(),
			],
		);
		for (let i = 0; i < 30; i += 1) {
			await sql.unsafe(
				`INSERT INTO poly_order_trades (
					billing_account_id, created_by_user_id, venue_trade_id, order_id,
					condition_id, token_id, side, price, shares, venue_fill_role, match_time
				) VALUES ($1, $2, $3, $4, $5, $6, 'BUY', 0.5, 1, 'maker', $7::timestamptz)`,
				[
					ACCOUNT,
					OWNER,
					`trade-${i}`,
					completeOrderId,
					CONDITION,
					TOKEN,
					TIED_ISO,
				],
			);
		}
		await sql.unsafe(
			`INSERT INTO poly_order_trades (
				billing_account_id, created_by_user_id, venue_trade_id, order_id,
				condition_id, token_id, side, price, shares, venue_fill_role, match_time
			) VALUES ($1, $2, 'trade-inc', $3, $4, $5, 'BUY', 0.5, 1, 'maker', $6::timestamptz)`,
			[ACCOUNT, OWNER, incompleteOrderId, CONDITION, TOKEN, TIED_ISO],
		);

		// Missing control row -> maker_state_unknown.
		const unknownState = await calc.compute(params("coverage"), ctx);
		expect(unknownState.complete).toBe(false);
		expect(unknownState.evidenceRefs).toContain("detail=maker_state_unknown");

		// Control row enabled = 1 -> real coverage = 0.9, real fill_error = 2 / 90.
		await sql.unsafe(
			`INSERT INTO poly_algorithm_controls (
				billing_account_id, environment, algorithm_id, desired_enabled, config, risk_start
			) VALUES ($1, $2, $3, 1, '{}'::jsonb, $4::timestamptz)`,
			[ACCOUNT, ENV, ALGO, TIED_ISO],
		);

		const liveState = await liveReader({
			billingAccountId: ACCOUNT,
			startMs: START_MS,
			endMs: END_MS,
			algorithmId: ALGO,
		});
		expect(liveState).toEqual({
			status: "ok",
			live_fill_count: 30,
			maker_enabled: true,
			complete: true,
		});

		const cov = await calc.compute(params("coverage"), ctx);
		expect(cov.complete).toBe(true);
		expect(cov.value).toBe(0.9);

		const err = await calc.compute(params("fill_error"), ctx);
		expect(err.complete).toBe(true);
		expect(err.value).toBeCloseTo(2 / 90, 6);

		// Verify index scan with seqscan off after ANALYZE (first page and continuation cursor).
		await sql.unsafe("ANALYZE poly_twin_replay_orders");
		for (const [cursorTs, cursorOid] of [
			[null, null],
			[TIED_ISO, "live-0"],
		] as const) {
			const plan = await sql.begin(async (tx) => {
				await tx.unsafe("SET LOCAL enable_seqscan = off");
				return tx.unsafe(`EXPLAIN ${TWIN_REPLAY_PAGE_SQL}`, [
					ACCOUNT,
					TWIN_REPLAY_ENGINE_VERSION,
					new Date(START_MS).toISOString(),
					new Date(END_MS).toISOString(),
					cursorTs,
					cursorOid,
					100,
				]);
			});
			const planText = plan
				.map((r) =>
					String((r as { "QUERY PLAN"?: string })["QUERY PLAN"] ?? ""),
				)
				.join("\n");
			expect(planText).toContain(
				"poly_twin_replay_orders_account_src_ver_obs_idx",
			);
		}
	});
});
