// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/paper-accounts/execution-venue.test`
 * Purpose: Prove the venue DECISION the resolver makes from a set of active
 *   connection kinds — LIVE_WINS_DISPATCH and NO_DEFAULT_VENUE.
 * Scope: Unit. Rows are stubbed with the shared chainable Drizzle stand-in, so
 *   this asserts nothing about the emitted SQL (SHAPE_IS_NOT_ASSERTED). The
 *   predicate itself — kind, `revoked_at IS NULL`, tenant scoping — is proven
 *   against real Postgres in `tests/component/db/execution-venue.int.test.ts`.
 * Invariants: LIVE_WINS_DISPATCH, NO_DEFAULT_VENUE
 * Side-effects: none
 * Links: src/features/paper-accounts/server/execution-venue.ts
 * @internal
 */

import { fakeSelectDb } from "@tests/_fakes/drizzle-query-chain";
import { describe, expect, it } from "vitest";

import {
	createExecutionVenueResolver,
	createPaperVenue,
	ExecutionVenueUnresolvedError,
} from "@/features/paper-accounts";
import { runInPlacementStage } from "@/shared/observability/placement-stage";

function resolverOver(kinds: string[]) {
	return createExecutionVenueResolver({
		db: fakeSelectDb(kinds.map((kind) => ({ kind }))),
	});
}

function trackDb(
	label: string,
	hits: string[],
	rows: readonly Record<string, unknown>[],
) {
	const inner = fakeSelectDb(rows) as unknown as {
		select: (...args: unknown[]) => unknown;
	};
	return {
		select: (...args: unknown[]) => {
			hits.push(label);
			return inner.select(...args);
		},
	} as never;
}

describe("execution venue resolution", () => {
	it("resolves a live-only account to the live venue", async () => {
		expect(await resolverOver(["privy_live"])("acct")).toBe("live");
	});

	it("resolves a paper-only account to the paper venue", async () => {
		expect(await resolverOver(["paper"])("acct")).toBe("paper");
	});

	it("LIVE_WINS_DISPATCH — both kinds active dispatches live", async () => {
		expect(await resolverOver(["paper", "privy_live"])("acct")).toBe("live");
		expect(await resolverOver(["privy_live", "paper"])("acct")).toBe("live");
	});

	it("NO_DEFAULT_VENUE — no active connection throws, never guesses", async () => {
		const err = await resolverOver([])("acct").then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(ExecutionVenueUnresolvedError);
		expect((err as ExecutionVenueUnresolvedError).reason).toBe("no_connection");
	});

	it("routes resolveAccount to db and authorizeIntent to hotPathDb (story.5041)", async () => {
		const hits: string[] = [];
		const venue = createPaperVenue({
			db: trackDb("service", hits, [
				{
					id: "conn-1",
					funderAddress: "0x1111111111111111111111111111111111111111",
					paperSeedUsdc: "100",
					tradingApprovalsReadyAt: new Date(0),
				},
			]),
			hotPathDb: trackDb("trading", hits, []),
		});

		await expect(venue.resolveAccount("acct-1")).resolves.toMatchObject({
			connectionId: "conn-1",
		});
		expect(hits).toEqual(["service"]);

		hits.length = 0;
		await expect(
			venue.authorizeIntent("acct-1", {
				side: "BUY",
				usdcAmount: 5,
				marketConditionId: "0xc0ffee",
			}),
		).resolves.toEqual({ ok: false, reason: "no_connection" });
		expect(hits).toEqual(["trading"]);
	});
});

// ONE_STATEMENT (bug.5129 live shape, ported to paper): one hot-path statement
// decides, and place_timing gets the same authorize_db split live writes.
describe("paper authorize: one statement", () => {
	const grant = {
		id: "grant-1",
		scopes: ["poly:trade:buy"],
		perOrderUsdcCap: "10",
		dailyUsdcCap: "100",
		hourlyFillsCap: 10,
		expiresAt: null,
	};
	const row = (over: Record<string, unknown>) => ({
		connectionId: "conn-1",
		tradingApprovalsReadyAt: new Date(0),
		grant,
		enrolled: false,
		ordinarySpent24h: "0",
		ordinaryFillsLastHour: null,
		experimentSpent24h: null,
		experimentFillsLastHour: null,
		dbExecMs: "3.4",
		...over,
	});
	const buy = {
		side: "BUY" as const,
		usdcAmount: 10,
		marketConditionId: "0xc0ffee",
	};

	it("authorizes an ordinary account from one statement and records the authorize_db split", async () => {
		const hits: string[] = [];
		const venue = createPaperVenue({
			db: trackDb("service", hits, []),
			hotPathDb: trackDb("trading", hits, [row({})]),
		});
		const stage: Record<string, number> = {};
		await expect(
			runInPlacementStage(stage, () => venue.authorizeIntent("acct-1", buy)),
		).resolves.toEqual({ ok: true, grantId: "grant-1" });
		expect(hits).toEqual(["trading"]);
		expect(stage.authorize_db_exec_ms).toBe(3);
		expect(stage.authorize_db_wall_ms).toBeGreaterThanOrEqual(0);
	});

	it("an enrolled caller with a client order id is judged on the experiment counters, not the ordinary ones", async () => {
		const hits: string[] = [];
		const venue = createPaperVenue({
			db: trackDb("service", hits, []),
			hotPathDb: trackDb("trading", hits, [
				row({
					enrolled: true,
					ordinarySpent24h: "0",
					experimentSpent24h: "95",
					experimentFillsLastHour: "0",
				}),
			]),
			experiments: {} as never,
		});
		await expect(
			venue.authorizeIntent("acct-1", buy, { clientOrderId: "coid-1" }),
		).resolves.toEqual({ ok: false, reason: "cap_exceeded_daily" });
		expect(hits).toEqual(["trading"]);
	});

	it("an enrolled caller without a client order id is judged on the ordinary counters", async () => {
		const venue = createPaperVenue({
			db: trackDb("service", [], []),
			hotPathDb: trackDb(
				"trading",
				[],
				[
					row({
						enrolled: true,
						ordinarySpent24h: "0",
						ordinaryFillsLastHour: "10",
					}),
				],
			),
			experiments: {} as never,
		});
		await expect(venue.authorizeIntent("acct-1", buy)).resolves.toEqual({
			ok: false,
			reason: "cap_exceeded_hourly_fills",
		});
	});

	it("a grant precondition still denies first, and a DB error still fails closed", async () => {
		const venue = createPaperVenue({
			db: trackDb("service", [], []),
			hotPathDb: trackDb("trading", [], [row({ grant: null })]),
		});
		await expect(venue.authorizeIntent("acct-1", buy)).resolves.toEqual({
			ok: false,
			reason: "no_active_grant",
		});
		const broken = createPaperVenue({
			db: trackDb("service", [], []),
			hotPathDb: {
				select: () => {
					throw new Error("pool closed");
				},
			} as never,
		});
		await expect(broken.authorizeIntent("acct-1", buy)).resolves.toEqual({
			ok: false,
			reason: "backend_unreachable",
		});
	});
});
