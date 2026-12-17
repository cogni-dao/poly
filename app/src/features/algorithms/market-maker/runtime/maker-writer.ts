// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomUUID } from "node:crypto";
import type { Database } from "@cogni/db-client";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type {
	MakerControlKey,
	MakerControlRecord,
} from "./maker-control-store";

// SET LOCAL stays on the existing service connection for just one
// mutation. A caller-side drain timeout alone cannot release a row lock.
export function executeMakerStatement(
	db: Database,
	statement: SQL,
	followUp?: (rows: readonly Record<string, unknown>[]) => SQL | undefined,
) {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select set_config('statement_timeout','2000ms',true),
			set_config('lock_timeout','1000ms',true)`);
		const rows = await tx.execute(statement);
		const next = followUp?.(rows);
		if (next) await tx.execute(next);
		return rows;
	});
}

/**
 * One identity per election, independent of pod clocks and process-local epochs.
 * The existing advisory lock elects the writer. This marker only fences maker
 * state and records whether the elected writer finished its persistence drain.
 */
export function createMakerWriter(
	db: Database,
	environment: string,
	current: () => boolean,
) {
	const id = randomUUID();
	const claimed = new Set<string>();
	let retired = false;
	let claiming: Promise<unknown> | undefined;
	return {
		id,
		async ownedControls(load: () => Promise<MakerControlRecord[]>) {
			let rows = await load();
			if (retired || !current()) return [];
			const incoming = rows.filter(
				(row) =>
					row.environment === environment &&
					row.writerId !== id &&
					!claimed.has(row.billingAccountId),
			);
			if (incoming.length) {
				// Compare against the identity actually read. A delayed boot cannot
				// displace a successor that already changed the control row.
				const expected = incoming.map((row) => ({
					account: row.billingAccountId,
					prior: row.writerId ?? null,
				}));
				const work = Promise.resolve(
					executeMakerStatement(
						db,
						sql`update poly_algorithm_controls c
          set maker_writer_id = ${id}::uuid,
              maker_handover_unconfirmed = c.maker_handover_unconfirmed or c.maker_risk_check is not null,
              maker_risk_check = case when c.maker_risk_check is not null and not c.maker_handover_unconfirmed
                then c.maker_risk_check || jsonb_build_object('inherited', clock_timestamp())
                else c.maker_risk_check end
          from jsonb_to_recordset(${JSON.stringify(expected)}::jsonb) as e(account text, prior uuid)
          where c.billing_account_id = e.account and c.environment = ${environment}
            and c.algorithm_id = 'poly.market-maker.two-sided'
            and c.maker_writer_id is not distinct from e.prior
          returning c.billing_account_id, e.prior`,
						(rows) => {
							// A clean drain clears the old ID. After an interrupted drain,
							// the last saved witness may have been spent or disarmed.
							// Use a second snapshot under the claim's lock to include
							// writes committed while the claim waited. Roll back together.
							const interrupted = rows
								.filter((row) => row.prior != null)
								.map((row) => row.billing_account_id);
							if (!interrupted.length) return;
							return sql`update poly_maker_runtime_state
                      set armed_at_ms = null, entered_at_ms = null,
                        phase = case when phase = 'active' then 'spent' else phase end,
                        spent_until_ms = case when phase = 'active'
                          then greatest(spent_until_ms, (extract(epoch from expires_at)*1000)::bigint)
                          else spent_until_ms end,
                        updated_at = now()
                      where billing_account_id in (select jsonb_array_elements_text(${JSON.stringify(interrupted)}::jsonb))
                        and environment = ${environment} and algorithm_id = 'poly.market-maker.two-sided'
                        and phase in ('active','prepared') and expires_at > now()`;
						},
					),
				);
				claiming = work;
				try {
					for (const row of await work)
						claimed.add(String(row.billing_account_id));
				} finally {
					claiming = undefined;
				}
				rows = await load();
			}
			// Only admit on a subsequent fresh read, behind every old writer's
			// row lock. Never hydrate using the snapshot from before the claim.
			// Never return a partial list: orphan cleanup would cancel warm orders.
			if (rows.some((row) => row.writerId !== id))
				throw new Error("maker_writer_ownership_lost");
			return rows;
		},
		async retire() {
			retired = true;
			await claiming;
			await executeMakerStatement(
				db,
				sql`update poly_algorithm_controls set maker_writer_id = null
        where environment = ${environment} and algorithm_id = 'poly.market-maker.two-sided'
          and maker_writer_id = ${id}::uuid`,
			);
		},
	};
}

// Observations share the service pool. Use one guarded auto-commit statement,
// and only cancel a driver query on an active backend (never a connecting socket).
const dialect = new PgDialect();
async function writeObservation(db: Database, statement: SQL) {
	const { sql: text, params } = dialect.sqlToQuery(statement);
	const values = params.map((value) => {
		if (
			value === null ||
			typeof value === "number" ||
			typeof value === "string"
		)
			return value;
		throw new Error("invalid_maker_observation_parameter");
	});
	const query = db.$client.unsafe(text, values);
	const deadline = setInterval(() => {
		const driver = query as { state?: unknown; active?: boolean };
		if (driver.state && driver.active) {
			clearInterval(deadline);
			query.cancel();
		}
	}, 2_000);
	deadline.unref?.();
	try {
		return await query;
	} finally {
		clearInterval(deadline);
	}
}

/**
 * The mutation must consume the locked owner CTE. FOR SHARE serializes it
 * against retirement, takeover and account commands, including a statement
 * queued before takeover that only reaches the backend afterwards.
 */
export async function writeMakerState(
	db: Database,
	writerId: string | null,
	key: MakerControlKey,
	revision: number | undefined,
	mutation: SQL,
	mode: "requireChange" | "observation" | "conditional" = "conditional",
) {
	const execute =
		mode === "observation" ? writeObservation : executeMakerStatement;
	const rows = await execute(
		db,
		sql`with owner as materialized (
      select billing_account_id, environment, algorithm_id, revision
      from poly_algorithm_controls
      where billing_account_id = ${key.billingAccountId}
        and environment = ${key.environment} and algorithm_id = ${key.algorithmId}
        ${revision === undefined ? sql`` : sql`and revision = ${revision}`}
        and maker_writer_id = ${writerId}::uuid
        ${mode === "observation" ? sql`and (select set_config('lock_timeout','1000ms',true)) is not null` : sql``}
      for share
    ), written as (${mutation} returning 1)
    select exists(select 1 from owner) as owned, exists(select 1 from written) as changed`,
	);
	if (!rows[0]?.owned || (mode === "requireChange" && !rows[0]?.changed))
		throw new Error("maker_state_write_unconfirmed");
	return rows[0].changed === true;
}
