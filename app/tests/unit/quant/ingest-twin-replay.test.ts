// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `scripts/quant/ingest-twin-replay.ts` (bug.5351 R2 review B1).
 */
import { describe, expect, it } from "vitest";
import {
	parseArgs,
	processTwinReplayLines,
} from "../../../../scripts/quant/ingest-twin-replay";

const BILLING_ID = "00000000-0000-4000-8000-000000000001";

const VALID_ROW = {
	order_id: "ord-valid",
	observed_at: "2026-12-25T10:00:00.000Z",
	condition_id: "0xabc123",
	token_id: "111",
	side: "BUY",
	limit_price: 0.45,
	size_shares: 10,
	placed_ms: 1766656800000,
	cancel_ms: null,
	algorithm_id: "poly.market-maker.two-sided",
	planner_digest: "pd-1",
	config_hash: "sha256:entry-real",
	tape_id: "boot-1",
	tape_gap_free: true,
	live_filled_shares: 10,
	live_fill_count: 1,
	live_fee_usdc: 0,
	live_markout_30s: null,
	twin_filled_shares_queue_on: 10,
	twin_filled_shares_queue_off: 10,
	twin_fill_count_queue_on: 1,
	twin_fee_queue_on: 0,
	twin_markout_30s_queue_on: null,
	order_class: "rest",
	exclusion_reason: null,
};

const NULL_GEOM_ALL = {
	...VALID_ROW,
	order_id: "ord-null-all",
	condition_id: null,
	token_id: null,
	side: null,
	limit_price: null,
	size_shares: null,
	tape_gap_free: false,
	live_filled_shares: 0,
	live_fill_count: 0,
	twin_filled_shares_queue_on: null,
	twin_filled_shares_queue_off: null,
	twin_fill_count_queue_on: null,
	exclusion_reason: "no_tape",
};

const NULL_GEOM_PARTIAL = {
	...VALID_ROW,
	order_id: "ord-null-price",
	limit_price: null,
	planner_digest: null,
	exclusion_reason: null,
};

describe("ingest-twin-replay null geometry handling", () => {
	it("fails closed by default and reports uningestible_null_geometry count and order_ids", () => {
		const args = parseArgs([
			"--input",
			"records.jsonl",
			"--billing-account-id",
			BILLING_ID,
			"--source",
			"live",
		]);
		expect(args.skipNullGeometry).toBe(false);
		const lines = [VALID_ROW, NULL_GEOM_ALL, NULL_GEOM_PARTIAL].map((r) =>
			JSON.stringify(r),
		);
		expect(() => processTwinReplayLines(lines, args)).toThrowError(
			/uningestible_null_geometry.*2.*ord-null-all.*ord-null-price/,
		);
	});

	it("skips excluded null-geometry rows with --skip-null-geometry and ingests valid rows", () => {
		const args = parseArgs([
			"--input",
			"records.jsonl",
			"--billing-account-id",
			BILLING_ID,
			"--source",
			"live",
			"--skip-null-geometry",
		]);
		expect(args.skipNullGeometry).toBe(true);
		const lines = [VALID_ROW, NULL_GEOM_ALL, NULL_GEOM_PARTIAL].map((r) =>
			JSON.stringify(r),
		);
		const batch = processTwinReplayLines(lines, args);
		expect(batch.rows).toHaveLength(1);
		expect(batch.rows[0]?.order_id).toBe("ord-valid");
		expect(batch.breakdown).toEqual({ replayed: 1 });
		expect(batch.uningestible_null_geometry_count).toBe(2);
		expect(batch.uningestible_null_geometry_order_ids).toEqual([
			"ord-null-all",
			"ord-null-price",
		]);
	});

	it("still rejects non-excluded null geometry, fabricated values, and duplicate order_ids even with --skip-null-geometry", () => {
		const args = parseArgs([
			"--input",
			"records.jsonl",
			"--billing-account-id",
			BILLING_ID,
			"--source",
			"live",
			"--skip-null-geometry",
		]);
		expect(() =>
			processTwinReplayLines(
				[JSON.stringify({ ...VALID_ROW, limit_price: null })],
				args,
			),
		).toThrowError(/limit_price must be a positive finite number/);
		expect(() =>
			processTwinReplayLines(
				[JSON.stringify({ ...NULL_GEOM_ALL, condition_id: "" })],
				args,
			),
		).toThrowError(/condition_id must be a non-empty string/);
		expect(() =>
			processTwinReplayLines(
				[
					JSON.stringify(VALID_ROW),
					JSON.stringify({ ...NULL_GEOM_ALL, order_id: VALID_ROW.order_id }),
				],
				args,
			),
		).toThrowError(/duplicate order_id: ord-valid/);
	});
});
