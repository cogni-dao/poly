// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/wallet-analysis/market-outcome-repair`
 * Purpose: Prove the one-shot CLOB 50-50 repair (bug.5086) selects by raw
 *   provenance, resets to unknown (never a winner), is bounded and idempotent,
 *   logs the registered event with counts, and never throws.
 * Scope: Unit — fake `db.execute` captures rendered SQL; no Postgres.
 * Side-effects: none
 * Links: src/features/wallet-analysis/server/market-outcome-repair.ts
 * @internal
 */

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
	CLOB_REPAIR_BATCH_SIZE,
	CLOB_REPAIR_MAX_BATCHES,
	repairClobTiedOutcomes,
} from "@/features/wallet-analysis/server/market-outcome-repair";
import { EVENT_NAMES } from "@/shared/observability/events";

function makeLogger() {
	const info = vi.fn();
	const error = vi.fn();
	const logger = { child: () => logger, info, warn: vi.fn(), error };
	return { logger, info, error };
}

/** First call answers the count, later calls answer one UPDATE batch each. */
function scriptedDb(matched: number, batches: number[]) {
	const sqls: string[] = [];
	let call = 0;
	const db = {
		execute: async (query: unknown) => {
			sqls.push(new PgDialect().sqlToQuery(query as never).sql);
			call += 1;
			if (call === 1) return { rows: [{ matched }] };
			const n = batches[call - 2] ?? 0;
			return { rows: Array.from({ length: n }, () => ({ "?column?": 1 })) };
		},
	};
	return { db, sqls };
}

describe("repairClobTiedOutcomes", () => {
	it("selects by raw provenance and resets to unknown, never to a winner", async () => {
		const { db, sqls } = scriptedDb(3, [3]);
		const { logger } = makeLogger();
		await repairClobTiedOutcomes({ db: db as never, logger: logger as never });

		const update = sqls[1] ?? "";
		expect(update).toContain(
			"SET outcome = 'unknown', payout = NULL, resolved_at = NULL",
		);
		expect(update).not.toContain("'winner'");
		for (const statement of sqls) {
			expect(statement).toContain("outcome = 'loser'");
			expect(statement).toContain("payout IS NULL");
			expect(statement).toContain("raw->'closed' = 'true'::jsonb");
			expect(statement).toContain("jsonb_array_length(raw->'tokens')");
			expect(statement).toContain(
				"NOT jsonb_path_exists(raw, '$.tokens[*] ? (@.winner == true)')",
			);
		}
	});

	it("logs the registered event with matched and updated counts", async () => {
		const { db } = scriptedDb(26, [26]);
		const { logger, info } = makeLogger();
		const result = await repairClobTiedOutcomes({
			db: db as never,
			logger: logger as never,
		});
		expect(result).toMatchObject({ matched: 26, updated: 26, ok: true });
		expect(info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.POLY_MARKET_OUTCOME_CLOB_REPAIR,
				matched: 26,
				updated: 26,
			}),
			expect.any(String),
		);
	});

	it("is idempotent: a clean table matches 0 and issues no UPDATE", async () => {
		const { db, sqls } = scriptedDb(0, []);
		const { logger, info } = makeLogger();
		const result = await repairClobTiedOutcomes({
			db: db as never,
			logger: logger as never,
		});
		expect(result).toMatchObject({ matched: 0, updated: 0, batches: 0 });
		expect(sqls).toHaveLength(1);
		expect(info).toHaveBeenCalledWith(
			expect.objectContaining({ matched: 0, updated: 0 }),
			expect.any(String),
		);
	});

	it("is bounded: stops after the maximum number of batches", async () => {
		const full = Array.from(
			{ length: CLOB_REPAIR_MAX_BATCHES + 5 },
			() => CLOB_REPAIR_BATCH_SIZE,
		);
		const { db, sqls } = scriptedDb(10_000_000, full);
		const { logger } = makeLogger();
		const result = await repairClobTiedOutcomes({
			db: db as never,
			logger: logger as never,
		});
		expect(result.batches).toBe(CLOB_REPAIR_MAX_BATCHES);
		expect(sqls).toHaveLength(1 + CLOB_REPAIR_MAX_BATCHES);
	});

	it("logs an error and returns ok:false instead of throwing", async () => {
		const db = {
			execute: async () => {
				throw new Error("db down");
			},
		};
		const { logger, error } = makeLogger();
		const result = await repairClobTiedOutcomes({
			db: db as never,
			logger: logger as never,
		});
		expect(result.ok).toBe(false);
		expect(error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.POLY_MARKET_OUTCOME_CLOB_REPAIR,
				phase: "error",
			}),
			expect.any(String),
		);
	});
});
