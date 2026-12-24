// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `twin-fidelity-readers.ts` (task.1791071199): pure row mapping, live-state
 * parsing, microsecond keyset paging, `source_absent` on empty window, `complete: false` over
 * `maxRows`, pending orders staying in the coverage denominator, and timeout/abort behavior.
 * Fake SQL handle, no Postgres.
 */
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import { TWIN_FIDELITY_BUDGET } from "@/bootstrap/capabilities/twin-fidelity-calculator";
import {
	createTwinLiveStateReader,
	createTwinReplayReader,
	mapTwinReplayRow,
	parseTwinLiveStateRow,
	type TwinReplayDbRow,
} from "@/bootstrap/capabilities/twin-fidelity-readers";

const ACCOUNT = "9d6b6c9e-6a3b-4b36-8a2e-2f6f9c7d1a01";
const ALGO = "poly.market-maker.two-sided";
const START_MS = Date.parse("2026-12-14T00:00:00.000Z");
const END_MS = Date.parse("2026-12-21T00:00:00.000Z");

function dbRow(over: Partial<TwinReplayDbRow> = {}): TwinReplayDbRow {
	return {
		order_id: "o1",
		state: "final",
		observed_at_cursor: "2026-12-15T00:00:00.123456Z",
		condition_id: "0xabc",
		token_id: "123",
		side: "BUY",
		limit_price: 0.5,
		size_shares: 10,
		placed_ms: String(START_MS + 1000),
		cancel_ms: null,
		algorithm_id: ALGO,
		planner_digest: "planner-1",
		config_hash: "entry-hash-1",
		tape_id: "tape-1",
		tape_gap_free: true,
		live_filled_shares: 10,
		live_fill_count: 1,
		live_fee_usdc: 0,
		live_markout_30s: null,
		twin_filled_shares_queue_on: 8,
		twin_filled_shares_queue_off: null,
		twin_fill_count_queue_on: 1,
		twin_fee_queue_on: 0,
		twin_markout_30s_queue_on: null,
		order_class: "rest",
		exclusion_reason: null,
		updated_at: new Date("2026-12-15T00:05:00.000Z"),
		...over,
	};
}

function fakeSql(handler: (query: string, params: unknown[]) => unknown): Sql {
	const unsafe = vi.fn(async (query: string, params: unknown[] = []) => {
		if (query.startsWith("SET LOCAL")) return [];
		return handler(query, params);
	});
	return {
		begin: async (fn: (tx: { unsafe: typeof unsafe }) => Promise<unknown>) =>
			fn({ unsafe }),
	} as unknown as Sql;
}

describe("mapTwinReplayRow", () => {
	it("maps numeric strings, preserves nulls, and never coerces unknown values to zero", () => {
		const mapped = mapTwinReplayRow(
			dbRow({
				live_filled_shares: "10.5",
				twin_filled_shares_queue_on: null,
				live_fee_usdc: null,
				twin_fee_queue_on: null,
				cancel_ms: "1797206405000",
			}),
		);
		expect(mapped.live_filled_shares).toBe(10.5);
		expect(mapped.twin_filled_shares_queue_on).toBeNull();
		expect(mapped.live_fee_usdc).toBeNull();
		expect(mapped.twin_fee_queue_on).toBeNull();
		expect(mapped.cancel_ms).toBe(1797206405000);
	});

	it("keeps pending rows in the coverage denominator as unreplayed", () => {
		const mapped = mapTwinReplayRow(
			dbRow({
				state: "pending",
				placed_ms: null,
				tape_gap_free: true,
				twin_filled_shares_queue_on: 10,
				exclusion_reason: "no_tape",
			}),
		);
		expect(mapped.tape_gap_free).toBe(false);
		expect(mapped.twin_filled_shares_queue_on).toBeNull();
		expect(mapped.exclusion_reason).toBeNull();
		expect(mapped.placed_ms).toBe(Date.parse("2026-12-15T00:00:00.123456Z"));
	});

	it("rejects invalid side and exclusion_reason values", () => {
		expect(() => mapTwinReplayRow(dbRow({ side: "HOLD" }))).toThrow(
			"twin_replay_invalid_side",
		);
		expect(() =>
			mapTwinReplayRow(dbRow({ exclusion_reason: "made_up" })),
		).toThrow("twin_replay_invalid_exclusion_reason");
	});
});

describe("parseTwinLiveStateRow", () => {
	it("parses both postgres-js array and node-postgres { rows } shapes", () => {
		expect(
			parseTwinLiveStateRow([
				{ order_count: "42", live_fill_count: "35", desired_enabled: 1 },
			]),
		).toEqual({
			status: "ok",
			live_fill_count: 35,
			maker_enabled: true,
			complete: true,
		});
		expect(
			parseTwinLiveStateRow({
				rows: [
					{ order_count: 20_001, live_fill_count: 50, desired_enabled: 0 },
				],
			}),
		).toEqual({
			status: "ok",
			live_fill_count: 50,
			maker_enabled: false,
			complete: false,
		});
		expect(
			parseTwinLiveStateRow([
				{ order_count: 0, live_fill_count: 0, desired_enabled: null },
			]),
		).toEqual({
			status: "ok",
			live_fill_count: 0,
			maker_enabled: null,
			complete: true,
		});
	});
});

describe("createTwinReplayReader", () => {
	it("returns source_absent when no replay rows exist in the window", async () => {
		const reader = createTwinReplayReader({ sql: fakeSql(() => []) });
		const out = await reader({
			billingAccountId: ACCOUNT,
			startMs: START_MS,
			endMs: END_MS,
			algorithmId: ALGO,
		});
		expect(out).toEqual({ status: "source_absent" });
	});

	it("pages using the exact microsecond observed_at_cursor", async () => {
		const seenCursors: Array<[unknown, unknown]> = [];
		const sql = fakeSql((_q, params) => {
			seenCursors.push([params[4], params[5]]);
			if (params[4] === null) {
				return [
					dbRow({
						order_id: "o1",
						observed_at_cursor: "2026-12-15T00:00:00.000100Z",
						updated_at: "2026-12-15T00:01:00.000Z",
					}),
					dbRow({
						order_id: "o2",
						observed_at_cursor: "2026-12-15T00:00:00.000250Z",
						updated_at: "2026-12-15T00:02:00.000Z",
					}),
				];
			}
			return [
				dbRow({
					order_id: "o3",
					observed_at_cursor: "2026-12-15T00:00:00.000500Z",
					updated_at: "2026-12-15T00:03:00.000Z",
				}),
			];
		});
		const reader = createTwinReplayReader({ sql, pageSize: 2 });
		const out = await reader({
			billingAccountId: ACCOUNT,
			startMs: START_MS,
			endMs: END_MS,
		});
		expect(seenCursors).toEqual([
			[null, null],
			["2026-12-15T00:00:00.000250Z", "o2"],
		]);
		expect(out.status).toBe("ok");
		if (out.status === "ok") {
			expect(out.complete).toBe(true);
			expect(out.records.map((r) => r.order_id)).toEqual(["o1", "o2", "o3"]);
			expect(out.read_at).toBe("2026-12-15T00:03:00.000Z");
		}
	});

	it("marks complete: false when more than maxRows exist", async () => {
		let next = 0;
		const sql = fakeSql((_q, params) => {
			const limit = Number(params[6]);
			return Array.from({ length: limit }, () => {
				next += 1;
				return dbRow({
					order_id: `o${next}`,
					observed_at_cursor: "2026-12-15T00:00:00.000001Z",
				});
			});
		});
		const reader = createTwinReplayReader({ sql, pageSize: 1_000 });
		const out = await reader({
			billingAccountId: ACCOUNT,
			startMs: START_MS,
			endMs: END_MS,
		});
		expect(out.status).toBe("ok");
		if (out.status === "ok") {
			expect(out.complete).toBe(false);
			expect(out.records.length).toBe(TWIN_FIDELITY_BUDGET.maxRows);
		}
	});
});

describe("createTwinLiveStateReader", () => {
	it("passes algorithmId and environment, and rejects on abort", async () => {
		const captured: unknown[][] = [];
		const sql = fakeSql((_q, params) => {
			captured.push(params);
			return [{ order_count: 10, live_fill_count: 31, desired_enabled: 1 }];
		});
		const reader = createTwinLiveStateReader({
			sql,
			environment: "production",
		});
		const out = await reader({
			billingAccountId: ACCOUNT,
			startMs: START_MS,
			endMs: END_MS,
			algorithmId: ALGO,
		});
		expect(out).toEqual({
			status: "ok",
			live_fill_count: 31,
			maker_enabled: true,
			complete: true,
		});
		expect(captured[0]).toEqual([
			ACCOUNT,
			new Date(START_MS).toISOString(),
			new Date(END_MS).toISOString(),
			ALGO,
			TWIN_FIDELITY_BUDGET.maxRows + 1,
			"production",
		]);

		const abort = new AbortController();
		abort.abort();
		await expect(
			reader(
				{
					billingAccountId: ACCOUNT,
					startMs: START_MS,
					endMs: END_MS,
					algorithmId: ALGO,
				},
				abort.signal,
			),
		).rejects.toThrow("twin_live_state_read_aborted");
	});
});
