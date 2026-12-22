// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomUUID } from "node:crypto";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { verifyMakerEntryWriter } from "@tests/ports/harness/maker-entry.port.harness";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import {
	makerEntryWriter,
	readMakerEntries,
} from "@/adapters/server/maker-entry";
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

// bug.5299: a new planner version inherits an active record and re-stamps it.
it("returns an active record from an older planner digest, not an armed one, and lets the new digest re-stamp it", async () => {
	const db = getSeedDb();
	const id = randomUUID();
	const base = {
		billingAccountId: id,
		algorithmId: "poly.market-maker.two-sided",
		environment: "local",
		configHash: "config",
	};
	const older = { ...base, plannerDigest: "older" };
	const newer = { ...base, plannerDigest: "newer" };
	const now = Date.now();
	const entry = (conditionId: string) => ({
		conditionId,
		revision: 1,
		eventId: `event-${conditionId}`,
		eventSlug: `slug-${conditionId}`,
		sport: "soccer",
		requiresLivePeriod: false,
		startMs: now - 600_000,
		endMs: now + 3_600_000,
		tokens: [
			{ tokenId: `${conditionId}-a`, outcome: "A" },
			{ tokenId: `${conditionId}-b`, outcome: "B" },
		],
		armedAtMs: now - 900_000,
		expiresAtMs: now + 7_200_000,
	});
	try {
		await db.execute(sql`insert into poly_algorithm_controls (billing_account_id,environment,algorithm_id,desired_enabled,revision,risk_start,config)
 values (${id},'local',${base.algorithmId},1,1,now(),'{}')`);
		const writeOlder = makerEntryWriter(db, older);
		const live = entry("live-game");
		const enteredAtMs = now - 500_000;
		expect(
			await writeOlder({ ...live, phase: "entering", enteredAtMs }, () => true),
		).toBe("written");
		expect(
			await writeOlder({ ...live, phase: "active", enteredAtMs }, () => true),
		).toBe("written");
		expect(
			await writeOlder(
				{ ...entry("pregame"), phase: "armed", enteredAtMs: null },
				() => true,
			),
		).toBe("written");

		const offered = await readMakerEntries(db, newer, 1);
		expect(offered).toEqual([
			expect.objectContaining({
				conditionId: "live-game",
				phase: "active",
				plannerDigest: "older",
				enteredAtMs,
			}),
		]);

		const writeNewer = makerEntryWriter(db, newer);
		expect(
			await writeNewer(
				{ ...live, phase: "active", enteredAtMs: enteredAtMs + 1 },
				() => true,
			),
		).toBe(false);
		expect(
			await writeNewer({ ...live, phase: "active", enteredAtMs }, () => true),
		).toBe("written");
		expect(await readMakerEntries(db, newer, 1)).toEqual([
			expect.objectContaining({
				conditionId: "live-game",
				plannerDigest: "newer",
			}),
		]);
	} finally {
		await db.execute(
			sql`delete from poly_maker_runtime_state where billing_account_id=${id}`,
		);
		await db.execute(
			sql`delete from poly_algorithm_controls where billing_account_id=${id}`,
		);
	}
});

// bug.5306 (algorithm-account-lifecycle, Config while On, step 5 (a)): a revision
// change while On stops the lane through disable(), which revokes every session as
// spent at the old revision. The writer's control CTE selects the control row only
// at revision = e.revision, so those writes land 0 rows and the active row survives
// for the next lane to restore. Grounding: maker-restore-in-play.
it("a spent write at the old revision after a revision bump lands nothing; the active row stays", async () => {
	const db = getSeedDb();
	const id = randomUUID();
	const scope = {
		billingAccountId: id,
		algorithmId: "poly.market-maker.two-sided",
		environment: "local",
		configHash: "config",
		plannerDigest: "planner",
	};
	const now = Date.now();
	const entering = {
		conditionId: "held",
		revision: 1,
		phase: "entering" as const,
		eventId: "1",
		eventSlug: "event",
		sport: "nba",
		requiresLivePeriod: false,
		startMs: now,
		endMs: now + 60000,
		tokens: [
			{ tokenId: "a", outcome: "Home" },
			{ tokenId: "b", outcome: "Away" },
		],
		armedAtMs: now - 1000,
		enteredAtMs: now,
		expiresAtMs: now + 3600000,
	};
	try {
		await db.execute(sql`insert into poly_algorithm_controls (billing_account_id,environment,algorithm_id,desired_enabled,revision,risk_start,config)
 values (${id},'local',${scope.algorithmId},1,1,now(),'{}')`);
		const write = makerEntryWriter(db, scope);
		expect(await write(entering, () => true)).toBe("written");
		expect(await write({ ...entering, phase: "active" }, () => true)).toBe(
			"written",
		);
		// A configure while On: same account, still On, revision 1 -> 2.
		await db.execute(
			sql`update poly_algorithm_controls set revision=2 where billing_account_id=${id}`,
		);
		expect(await write({ ...entering, phase: "spent" }, () => true)).toBe(
			false,
		);
		expect(
			await db.execute(
				sql`select phase, control_revision from poly_maker_runtime_state where billing_account_id=${id}`,
			),
		).toEqual([{ phase: "active", control_revision: 1 }]);
	} finally {
		await db.execute(
			sql`delete from poly_maker_runtime_state where billing_account_id=${id}`,
		);
		await db.execute(
			sql`delete from poly_algorithm_controls where billing_account_id=${id}`,
		);
	}
});
