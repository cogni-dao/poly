// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomUUID } from "node:crypto";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { verifyMakerEntryWriter } from "@tests/ports/harness/maker-entry.port.harness";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { makerEntryWriter } from "@/adapters/server/maker-entry";
import { pruneExpiredMakerState } from "@/adapters/server/maker-runtime-retention";

it("bounds recovery expiry and preserves unexpired and foreign state", async () => {
	const db = getSeedDb();
	const id = randomUUID();
	try {
		await db.execute(sql`insert into poly_maker_runtime_state
			(billing_account_id,environment,algorithm_id,condition_id,control_revision,config_hash,planner_digest,phase,expires_at)
			select ${id}, case when n=503 then 'elsewhere' else ${id} end, 'maker', n::text, 1, 'config', 'planner', 'spent',
				now() + case when n=502 then interval '1 hour' else interval '-1 hour' end
			from generate_series(1,503) as n`);
		await expect(pruneExpiredMakerState(db, id, () => false)).rejects.toThrow(
			"maker_expiry_demoted",
		);
		expect(await pruneExpiredMakerState(db, id, () => true)).toBe(500);
		expect(await pruneExpiredMakerState(db, id, () => true)).toBe(1);
		expect(await pruneExpiredMakerState(db, id, () => true)).toBe(0);
		expect(
			await db.execute(
				sql`select condition_id from poly_maker_runtime_state where billing_account_id=${id} order by condition_id`,
			),
		).toEqual([{ condition_id: "502" }, { condition_id: "503" }]);
	} finally {
		await db.execute(
			sql`delete from poly_maker_runtime_state where billing_account_id=${id}`,
		);
	}
});

it("commits first admission once and refuses stale or spent entries", async () => {
	const db = getSeedDb();
	const id = randomUUID();
	const scope = {
		billingAccountId: id,
		algorithmId: "poly.market-maker.two-sided",
		environment: "local",
		configHash: "config",
		plannerDigest: "planner",
	};
	try {
		await db.execute(sql`insert into poly_algorithm_controls (billing_account_id,environment,algorithm_id,desired_enabled,revision,risk_start,config)
 values (${id},'local',${scope.algorithmId},1,1,now(),'{}')`);
		await verifyMakerEntryWriter(makerEntryWriter(db, scope), async () => {
			await db.execute(
				sql`update poly_algorithm_controls set desired_enabled=0 where billing_account_id=${id}`,
			);
		});
	} finally {
		await db.execute(
			sql`delete from poly_maker_runtime_state where billing_account_id=${id}`,
		);
		await db.execute(
			sql`delete from poly_algorithm_controls where billing_account_id=${id}`,
		);
	}
});
