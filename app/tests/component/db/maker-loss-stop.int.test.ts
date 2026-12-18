// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomUUID } from "node:crypto";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { createMakerControlStore } from "@/adapters/server/maker-control-store";
import type { MakerLossStop } from "@/shared/maker-control";

it("recovers a lost stop receipt without a rewrite and refuses stale clears", async () => {
	const db = getSeedDb();
	const id = randomUUID();
	const stop: MakerLossStop = {
		reason: "night_loss_stop",
		riskStartMs: 1000,
		nightStartMs: 5000,
		lossBudgetUsd: 50,
		nightLossStopUsd: 10,
	};
	const store = createMakerControlStore(db);
	const read = async () => {
		const [row] = await createMakerControlStore(db).listMakerControls(id);
		if (!row) throw new Error("control not found");
		return row;
	};
	const version = async () =>
		(
			await db.execute(sql`select xmin::text as version
	  from poly_algorithm_observations where billing_account_id = ${id}`)
		)[0]?.version;
	try {
		await db.execute(sql`insert into poly_algorithm_controls
			(billing_account_id,environment,algorithm_id,desired_enabled,revision,config,risk_start)
			values (${id},${id},'poly.market-maker.two-sided',1,34,'{}',to_timestamp(1))`);
		const initial = await read();
		await store.changeLossStop(initial, null, stop, 1, "test");
		const first = await version();
		expect(first).toBeTruthy();
		await store.changeLossStop(initial, null, stop, 1, "test");
		expect(await version()).toEqual(first);
		await store.setObservation(initial, {
			observedRevision: 34,
			leaderEpoch: 1,
			buildSha: "test",
			stopStatus: "ENABLED",
			observedAt: new Date("2099-01-01T00:00:00Z"),
		});
		await db.execute(
			sql`update poly_algorithm_controls set revision=35,desired_enabled=0 where billing_account_id=${id}`,
		);
		await expect(
			store.changeLossStop(initial, stop, null, 1, "test"),
		).rejects.toThrow("fenced");
		await db.execute(
			sql`update poly_algorithm_controls set revision=36,desired_enabled=1 where billing_account_id=${id}`,
		);
		const current = await read();
		expect(current.lossStop).toEqual(stop);
		expect(current.lossStopRevision).toBe(34);
		await expect(
			store.changeLossStop(current, null, stop, 2, "new"),
		).rejects.toThrow("fenced");
		const cumulative = {
			...stop,
			reason: "loss_budget_spent" as const,
			nightStartMs: null,
			nightLossStopUsd: null,
		};
		await store.changeLossStop(current, stop, cumulative, 2, "new");
		await expect(
			store.changeLossStop(current, stop, null, 1, "old"),
		).rejects.toThrow("fenced");
		expect((await read()).lossStop).toEqual(cumulative);
	} finally {
		await db.execute(
			sql`delete from poly_algorithm_observations where billing_account_id = ${id}`,
		);
		await db.execute(
			sql`delete from poly_algorithm_controls where billing_account_id = ${id}`,
		);
	}
});
