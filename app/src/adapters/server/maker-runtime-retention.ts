// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";

/** Hourly maintenance only. Bound the expiry statement without changing
 * timeout settings for other users of the shared service pool. */
export async function pruneExpiredMakerState(
	db: Database,
	environment: string,
	current: () => boolean,
) {
	return db.transaction(async (tx) => {
		await tx.execute(sql`set local statement_timeout = '2500ms'`);
		// Different builds can have independent pools. Only one expiry
		// statement may run for this environment, even across a handoff.
		const [lock] = await tx.execute(sql`select pg_try_advisory_xact_lock(
			hashtextextended('poly:maker:expiry:' || ${environment}::text, 0)
		) as acquired`);
		if (!lock?.acquired) throw new Error("maker_expiry_busy");
		// Recheck after the pool wait, immediately before submitting DELETE.
		if (!current()) throw new Error("maker_expiry_demoted");
		const rows = await tx.execute(sql`
			with expired as (
				select ctid from poly_maker_runtime_state
				where environment = ${environment} and expires_at <= statement_timestamp()
				order by expires_at limit 500 for update skip locked
			)
			delete from poly_maker_runtime_state s using expired
			where s.ctid = expired.ctid returning 1
		`);
		return rows.length;
	});
}
