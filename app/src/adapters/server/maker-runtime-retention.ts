// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";

/** Hourly maintenance only. Bound the expiry statement without changing
 * timeout settings for other users of the shared service pool. */
export async function pruneExpiredMakerState(
	db: Database,
	environment: string,
) {
	return db.transaction(async (tx) => {
		await tx.execute(sql`set local statement_timeout = '2500ms'`);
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
