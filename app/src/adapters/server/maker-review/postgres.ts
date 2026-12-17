// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** App-role tenant transaction and fenced checkpoint persistence. */
import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import { sql } from "drizzle-orm";
import type { MakerReviewPersistence } from "@/ports/maker-review.port";

const ALGORITHM = "poly.market-maker.two-sided";
const PURPOSE = "maker-review-v2";
const RUN_KIND = "system_scheduled";
const rowsOf = <T>(r: unknown): T[] =>
	Array.isArray(r) ? (r as T[]) : ((r as { rows?: T[] }).rows ?? []);

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export function createMakerReviewPersistence(deps: {
	db: () => Database;
	accountId: string;
	userId: string;
	runId: string;
	principalId: string;
}): MakerReviewPersistence<Tx> {
	const run = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
		withTenantScope(deps.db(), userActor(toUserId(deps.principalId)), fn);
	const ops: MakerReviewPersistence<Tx> = {
		transaction: (fn) => run(fn),
		async claim(tx): Promise<{ token: string; state: unknown } | null> {
			const token = crypto.randomUUID();

			const rows = rowsOf<{ state: unknown }>(
				await tx.execute(sql`
     INSERT INTO poly_maker_review_state (billing_account_id, algorithm_id, purpose, created_by_user_id, run_id, acting_principal, run_kind, lease_token, lease_until)
     VALUES (${deps.accountId}, ${ALGORITHM}, ${PURPOSE}, ${deps.userId}, ${deps.runId}, ${deps.principalId}, ${RUN_KIND}, ${token}, now() + interval '10 minutes')
     ON CONFLICT (billing_account_id, algorithm_id, purpose) DO UPDATE SET
      lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until, run_id = EXCLUDED.run_id, created_by_user_id = EXCLUDED.created_by_user_id, acting_principal = EXCLUDED.acting_principal, run_kind = EXCLUDED.run_kind, updated_at = now()
     WHERE poly_maker_review_state.lease_until IS NULL OR poly_maker_review_state.lease_until <= now()
     RETURNING state`),
			);
			return rows[0] ? { token, state: rows[0].state } : null;
		},
		async save(tx, token: string, state: unknown): Promise<void> {
			const rows = rowsOf(
				await tx.execute(sql`UPDATE poly_maker_review_state SET state = ${JSON.stringify(state)}::jsonb, updated_at = now()
     WHERE billing_account_id = ${deps.accountId} AND algorithm_id = ${ALGORITHM} AND purpose = ${PURPOSE}
      AND lease_token = ${token} AND lease_until > now() RETURNING lease_token`),
			);
			if (!rows.length) throw new Error("maker_review_lease_lost");
		},
		async release(tx, token: string): Promise<void> {
			const rows = rowsOf(
				await tx.execute(sql`UPDATE poly_maker_review_state SET lease_token = NULL, lease_until = NULL, updated_at = now()
     WHERE billing_account_id = ${deps.accountId} AND algorithm_id = ${ALGORITHM} AND purpose = ${PURPOSE}
      AND lease_token = ${token} AND lease_until > now() RETURNING lease_token`),
			);
			if (!rows.length) throw new Error("maker_review_lease_lost");
		},
	};
	return ops;
}
