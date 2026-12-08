// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/redeem-reaper-funder-scope.int.test`
 * Purpose: bug.5085 — prove `claimReaperCandidates(funder, ...)` returns only
 *   that funder's `submitted` rows past finality, against a real Postgres.
 * Scope: DrizzleRedeemJobsAdapter.claimReaperCandidates only. Worker decision
 *   logic is covered by the unit test redeem-worker.reaper-funder-scope.
 * Invariants:
 *   - REAPER_IS_FUNDER_SCOPED: candidates for funder A never include funder B's
 *     rows (exact `funder_address` match), for the same finality cut-off.
 * Side-effects: IO (database operations via testcontainers)
 * Links: work/items/bug.5085,
 *        src/adapters/server/redeem/drizzle-redeem-jobs.adapter.ts
 * @public
 */

import { polyRedeemJobs } from "@cogni/poly-db-schema/poly-redeem-jobs";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DrizzleRedeemJobsAdapter } from "@/adapters/server/redeem";

const FUNDER_A = `0x${"5a".repeat(20)}` as `0x${string}`;
const FUNDER_B = `0x${"5b".repeat(20)}` as `0x${string}`;
const HEAD = 1_000n;
const FINALITY = 5n;

const cond = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

function row(
	funder: string,
	n: number,
	overrides: Partial<typeof polyRedeemJobs.$inferInsert> = {},
): typeof polyRedeemJobs.$inferInsert {
	return {
		funderAddress: funder,
		conditionId: cond(n),
		positionId: `${n}`,
		outcomeIndex: 0,
		status: "submitted",
		flavor: "binary",
		indexSet: ["1", "2"],
		expectedShares: "1000000",
		expectedPayoutUsdc: "1000000",
		submittedAtBlock: 100n,
		...overrides,
	};
}

describe("claimReaperCandidates funder scope (bug.5085)", () => {
	const db = getSeedDb();
	const adapter = new DrizzleRedeemJobsAdapter(db as never);

	beforeAll(async () => {
		await db.insert(polyRedeemJobs).values([
			row(FUNDER_A, 1),
			row(FUNDER_A, 2),
			row(FUNDER_B, 3),
			row(FUNDER_B, 4),
			// Not candidates, even for their own funder.
			row(FUNDER_A, 5, { submittedAtBlock: 998n }), // inside finality window
			row(FUNDER_A, 6, { status: "pending", submittedAtBlock: null }),
		]);
	});

	afterAll(async () => {
		await db
			.delete(polyRedeemJobs)
			.where(inArray(polyRedeemJobs.funderAddress, [FUNDER_A, FUNDER_B]));
	});

	it("returns only funder A's submitted rows past finality", async () => {
		const rows = await adapter.claimReaperCandidates(FUNDER_A, HEAD, FINALITY);
		expect(rows.map((r) => r.conditionId).sort()).toEqual([cond(1), cond(2)]);
		expect(rows.every((r) => r.funderAddress === FUNDER_A)).toBe(true);
	});

	it("returns only funder B's rows for funder B", async () => {
		const rows = await adapter.claimReaperCandidates(FUNDER_B, HEAD, FINALITY);
		expect(rows.map((r) => r.conditionId).sort()).toEqual([cond(3), cond(4)]);
	});

	it("returns nothing for a funder with no submitted rows", async () => {
		const other = `0x${"5c".repeat(20)}` as `0x${string}`;
		expect(await adapter.claimReaperCandidates(other, HEAD, FINALITY)).toEqual(
			[],
		);
	});
});
