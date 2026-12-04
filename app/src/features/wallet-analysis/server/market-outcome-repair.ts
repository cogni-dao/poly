// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-outcome-repair`
 * Purpose: Boot-time repair (two passes around a leader takeover) for `poly_market_outcomes` rows an earlier CLOB
 *          writer froze as `loser` on a 50-50 (void) market (bug.5086). Resets
 *          them to `unknown` so the corrected writer or the chain writer can
 *          record the real outcome.
 * Scope: Feature service. Caller injects DB/logger; `market-outcome-repair.job`
 *        runs it at job-leader takeover and once more after the old leader's
 *        writer retires. Not a migration.
 * Invariants:
 *   - PROVENANCE_SELECTOR: a row matches only when the CLOB writer stored it
 *     (`raw` is the CLOB market: `closed` true, at least two tokens) as `loser`
 *     with no payout while no token in that same `raw` is a winner. Chain-written
 *     rows, rows with a payout, and unique-winner rows never match.
 *   - IDEMPOTENT: a repaired row is `unknown`, so a second run matches 0.
 *   - BOUNDED: at most `MAX_BATCHES` updates of `BATCH_SIZE` rows; leftovers
 *     wait for the next leader boot.
 *   - NEVER_BLOCKS_BOOT: a failure is logged and returned, never thrown.
 *   - NOT_WINNER_HALF: the reset leaves `unknown`, never a 0.5 winner, because
 *     readers value any winner at $1 a share (bug.5088).
 * Side-effects: IO via injected DB (UPDATE poly_market_outcomes).
 * Links: work/items/bug.5086
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { EVENT_NAMES } from "@/shared/observability/events";

type Db =
	| NodePgDatabase<Record<string, unknown>>
	| PostgresJsDatabase<Record<string, unknown>>;

export const CLOB_REPAIR_BATCH_SIZE = 1_000;
export const CLOB_REPAIR_MAX_BATCHES = 20;

export interface ClobOutcomeRepairResult {
	matched: number;
	updated: number;
	batches: number;
	ok: boolean;
}

// `raw->'closed' = 'true'::jsonb` and the CASE keep the predicate total on
// rows whose `raw` is not a CLOB market (chain writer rows, NULL, scalars).
const CLOB_TIE_SELECTOR = sql`
  outcome = 'loser'
  AND payout IS NULL
  AND raw->'closed' = 'true'::jsonb
  AND CASE WHEN jsonb_typeof(raw->'tokens') = 'array'
        THEN jsonb_array_length(raw->'tokens') ELSE 0 END >= 2
  AND NOT jsonb_path_exists(raw, '$.tokens[*] ? (@.winner == true)')
`;

function rowsOf(result: unknown): Array<Record<string, unknown>> {
	if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
	const rows = (result as { rows?: unknown } | null)?.rows;
	return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

export async function repairClobTiedOutcomes(deps: {
	db: Db;
	logger: LoggerPort;
	/** Which scheduled pass this is; logged so the follow-up's matched:0 is findable. */
	pass?: "boot" | "followup";
}): Promise<ClobOutcomeRepairResult> {
	const log = deps.logger.child({ component: "market-outcome-repair" });
	const startedAt = Date.now();
	let matched = 0;
	let updated = 0;
	let batches = 0;
	try {
		const counted = rowsOf(
			await deps.db.execute(
				sql`SELECT count(*)::int AS matched FROM poly_market_outcomes WHERE ${CLOB_TIE_SELECTOR}`,
			),
		);
		matched = Number(counted[0]?.matched ?? 0);

		while (updated < matched && batches < CLOB_REPAIR_MAX_BATCHES) {
			const changed = rowsOf(
				await deps.db.execute(sql`
          UPDATE poly_market_outcomes o
          SET outcome = 'unknown', payout = NULL, resolved_at = NULL, updated_at = now()
          WHERE (o.condition_id, o.token_id) IN (
            SELECT condition_id, token_id FROM poly_market_outcomes
            WHERE ${CLOB_TIE_SELECTOR}
            LIMIT ${CLOB_REPAIR_BATCH_SIZE}
          )
          AND ${CLOB_TIE_SELECTOR}
          RETURNING 1
        `),
			);
			batches += 1;
			updated += changed.length;
			if (changed.length === 0) break;
		}

		log.info(
			{
				event: EVENT_NAMES.POLY_MARKET_OUTCOME_CLOB_REPAIR,
				phase: "ok",
				pass: deps.pass ?? "boot",
				matched,
				updated,
				batches,
				remaining: Math.max(0, matched - updated),
				duration_ms: Date.now() - startedAt,
			},
			"market outcome CLOB tie repair complete",
		);
		return { matched, updated, batches, ok: true };
	} catch (err: unknown) {
		log.error(
			{
				event: EVENT_NAMES.POLY_MARKET_OUTCOME_CLOB_REPAIR,
				phase: "error",
				pass: deps.pass ?? "boot",
				matched,
				updated,
				batches,
				err: err instanceof Error ? err.message : String(err),
				duration_ms: Date.now() - startedAt,
			},
			"market outcome CLOB tie repair failed — continuing boot",
		);
		return { matched, updated, batches, ok: false };
	}
}
