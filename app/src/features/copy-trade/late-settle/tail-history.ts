// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Feature-owned saved-fact read. No writer, settlement policy or extra pool.
 * SQL groups actual execution identities before returning at most 1001 tokens.
 * Saturation means unavailable, never a partial safe ratio. One service-pool
 * transaction, 1s statement timeout. Ledger facts are retained; outcomes are
 * cached resolution facts owned by the outcome writers. Their current
 * resolved_at is observation time, NOT chain resolution time. Consequently
 * existing entered history cannot establish an exact trailing window and
 * refuses entry. Do not silently promote that stamp when writers change.
 */
import type { Database } from "@cogni/db-client";
import { type SQL, sql } from "drizzle-orm";
import type { LateSettleTailHistory } from "./plan";

export const TAIL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_TAIL_IDENTITIES = 1000;

/** A bounded complete read of executed condition/token identities. Resolution
 * time must come from the resolution authority, not lifecycle or observation.
 * Unknown facts include executions whose terminal payout is not established.
 */
export interface LateSettleTailFact {
	readonly conditionId: string;
	readonly tokenId: string;
	readonly payout: number | null;
	readonly resolvedAtMs: number | null;
	readonly authoritative: boolean;
	readonly protocol: "ctf" | null;
}

export function summarizeLateSettleTailFacts(
	facts: readonly LateSettleTailFact[],
	complete: boolean,
	nowMs: number,
): LateSettleTailHistory | null {
	if (
		!complete ||
		facts.length > MAX_TAIL_IDENTITIES ||
		!Number.isFinite(nowMs)
	)
		return null;
	const tokens = new Map<string, LateSettleTailFact>();
	for (const f of facts) {
		if (
			!f.conditionId ||
			!f.tokenId ||
			!f.authoritative ||
			f.protocol !== "ctf" ||
			f.payout === null ||
			!Number.isFinite(f.payout) ||
			f.payout < 0 ||
			f.payout > 1 ||
			f.resolvedAtMs === null ||
			!Number.isFinite(f.resolvedAtMs) ||
			f.resolvedAtMs < 0 ||
			f.resolvedAtMs > nowMs
		)
			return null;
		const key = `${f.conditionId.toLowerCase()}:${f.tokenId}`;
		const previous = tokens.get(key);
		if (
			previous &&
			(previous.payout !== f.payout || previous.resolvedAtMs !== f.resolvedAtMs)
		)
			return null;
		tokens.set(key, f);
	}
	const conditions = new Map<string, { resolvedAtMs: number; loss: boolean }>();
	for (const f of tokens.values()) {
		const time = f.resolvedAtMs as number;
		const key = f.conditionId.toLowerCase();
		const previous = conditions.get(key);
		if (previous && previous.resolvedAtMs !== time) return null;
		conditions.set(key, {
			resolvedAtMs: time,
			loss: (previous?.loss ?? false) || (f.payout as number) < 1,
		});
	}
	const window = [...conditions.values()].filter(
		(f) => f.resolvedAtMs >= nowMs - TAIL_WINDOW_MS,
	);
	return {
		entered: window.length,
		toZero: window.filter((f) => f.loss).length,
	};
}

/** Account/owner/family clamps, across assignments and ladder levels: resetting
 * an assignment or changing its ladder cannot erase historical execution risk.
 * Condition/token identities use the canonical ledger translation. No lifecycle
 * label or requested size is execution evidence. Ambiguous execution is retained
 * as unavailable rather than becoming an empty canary history.
 */
export function lateSettleTailHistoryStatement(scope: {
	billingAccountId: string;
	createdByUserId: string;
}): SQL {
	return sql`WITH executions AS (
  SELECT lower(COALESCE(NULLIF(attributes->>'condition_id',''),
    NULLIF(regexp_replace(market_id, '^prediction-market:polymarket:', ''),''))) AS condition_id,
    NULLIF(attributes->>'token_id','') AS token_id
  FROM poly_copy_trade_fills
  WHERE billing_account_id = ${scope.billingAccountId}
    AND created_by_user_id = ${scope.createdByUserId}
    AND algorithm_id = 'poly.late-settle'
    AND (COALESCE(shares,0) > 0 OR status IN ('filled','partial')
      OR CASE WHEN attributes->>'filled_size_usdc' ~ '^[0-9]+([.][0-9]+)?$'
        THEN (attributes->>'filled_size_usdc')::numeric > 0 ELSE false END)
  GROUP BY 1,2
  LIMIT ${MAX_TAIL_IDENTITIES + 1}
 ) SELECT e.condition_id, e.token_id,
    o.payout, o.physical_rows
 FROM executions e
 LEFT JOIN LATERAL (
   SELECT min(payout) AS payout, count(*)::int AS physical_rows
   FROM poly_market_outcomes
   WHERE lower(condition_id) = e.condition_id AND token_id = e.token_id
 ) o ON true`;
}

export function createLateSettleTailHistoryReader(
	db: Database,
	scope: {
		billingAccountId: string;
		createdByUserId: string;
	},
): (nowMs: number) => Promise<LateSettleTailHistory | null> {
	return (nowMs) =>
		db.transaction(async (tx) => {
			await tx.execute(sql`SET LOCAL statement_timeout = '1000ms'`);
			const result = await tx.execute(lateSettleTailHistoryStatement(scope));
			const rows = (
				Array.isArray(result)
					? result
					: (result as unknown as { rows: unknown[] }).rows
			) as {
				condition_id: string | null;
				token_id: string | null;
				payout: string | null;
				physical_rows: number;
			}[];
			return summarizeLateSettleTailFacts(
				rows.map((row) => ({
					conditionId: row.condition_id ?? "",
					tokenId: row.token_id ?? "",
					payout: row.payout === null ? null : Number(row.payout),
					// Both current writers set resolved_at = new Date() at observation. The
					// chain writer proves CTF payout, but persists neither protocol provenance
					// nor the resolution block time. No authoritative time is available here.
					resolvedAtMs: null,
					authoritative: false,
					protocol: null,
				})),
				rows.length <= MAX_TAIL_IDENTITIES,
				nowMs,
			);
		});
}
