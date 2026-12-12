// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Assignment stop state in canonical decisions; no execution rows or new pool.
 * State: one small marker per stopped assignment, written through recordDecision.
 * Retention: decisions are append-only and current lineage retention never deletes
 * them. Expiring replay snapshots do not expire this typed decision evidence.
 * Keep stop markers if decision-observation retention is introduced later.
 * Reads: existing target/fill index for markers; billing-account index for legacy
 * tail_stop evidence. Two EXISTS probes, one returned row, 1s statement timeout.
 * Historical lookup has no time cutoff: a ratio/window change cannot reset state.
 * Links: late-settle-algorithm, poly-storage-retention, task.1791071063.
 */
import type { Database } from "@cogni/db-client";
import { type SQL, sql } from "drizzle-orm";
import { lateSettleTargetId } from "@/shared/util/poly-target-id";

export const LATE_SETTLE_STOP_TARGET = lateSettleTargetId("tail-stop");
export const lateSettleStopFillId = (assignmentId: string): string =>
	`late-settle:tail-stop:${assignmentId}`;

/** Exported SQL seam for the existing CI DB/retention owner to exercise. */
export function lateSettleStopExistsStatement(
	scope: {
		billingAccountId: string;
		createdByUserId: string;
	},
	assignmentId: string,
): SQL {
	return sql`SELECT CASE WHEN
    EXISTS (SELECT 1 FROM poly_copy_trade_decisions
      WHERE target_id = ${LATE_SETTLE_STOP_TARGET}::uuid
        AND fill_id = ${lateSettleStopFillId(assignmentId)}
        AND billing_account_id = ${scope.billingAccountId}
        AND created_by_user_id = ${scope.createdByUserId}
        AND algorithm_id = 'poly.late-settle'
        AND assignment_id = ${assignmentId} AND reason = 'tail_stop')
    THEN true ELSE EXISTS (SELECT 1 FROM poly_copy_trade_decisions
      WHERE billing_account_id = ${scope.billingAccountId}
        AND created_by_user_id = ${scope.createdByUserId}
        AND algorithm_id = 'poly.late-settle'
        AND assignment_id = ${assignmentId} AND reason = 'tail_stop')
  END AS stopped`;
}

/** Uses the existing service pool, with both tenant and owner clamps. */
export function createLateSettleStopReader(
	db: Database,
	scope: {
		billingAccountId: string;
		createdByUserId: string;
	},
): (assignmentId: string) => Promise<boolean> {
	return (assignmentId) =>
		db.transaction(async (tx) => {
			await tx.execute(sql`SET LOCAL statement_timeout = '1000ms'`);
			const result = await tx.execute(
				lateSettleStopExistsStatement(scope, assignmentId),
			);
			const rows = Array.isArray(result)
				? result
				: (result as unknown as { rows: unknown[] }).rows;
			const stopped = (rows[0] as { stopped?: unknown } | undefined)?.stopped;
			if (rows.length !== 1 || typeof stopped !== "boolean")
				throw new Error("tail_stop_read_invalid");
			return stopped;
		});
}
